import { aggregate } from "./aggregator";
import {
  DEFAULT_MAX_CONTEXT_CHARS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  SCHEMA_VERSION,
  TEMPLATE_VER,
  type DebateEvent,
  type ErrorCode,
  type EventSink,
  type Mode,
  type TurnError,
  type TurnOk,
  type Usage,
  type Verdict,
} from "./events";
import {
  buildPrompt,
  type AgentSeat,
  type BuiltPrompt,
  type VisibleTurn,
} from "./protocol";
import type { ChatRequest, ChatResult, Transport } from "./transport";
import { parseVoteAnswer } from "./aggregator";

/**
 * Orchestrator layer (FR-010, T019 + US4 T048).
 *
 * Owns the run state machine and every policy decision that spans turns:
 * seat/round validation, the round barrier, event emission order, the
 * hand-off to the aggregator, and — added in US4 — retry with exponential
 * backoff, seat lifecycle (skipped / dropped), early termination, user cancel
 * and single-point retry. Rust only performs single requests.
 *
 * Retry policy is deliberately the orchestrator's exclusive responsibility
 * (data-model.md `EndpointConfig.max_retries`); the transport never retries.
 */

export type DebateConfig = {
  run_id: string;
  question: string;
  mode: Mode;
  /** Revision rounds; speaking rounds are 0..rounds. */
  rounds: number;
  agents: readonly AgentSeat[];
  maxContextChars?: number;
  judgeModel?: string | null;
  judgeEndpointAlias?: string;
  temperature?: number;
  maxTokens?: number;
  /** Exponential-backoff retry ceiling, default 3 (data-model.md). */
  maxRetries?: number;
  /** When true, turn.ok rows carry the full user prompt (prompt_text). */
  saveFullPrompt?: boolean;
};

export type RetryProgress = {
  /** Grid-cell key (`turn_id` without the run prefix) being retried, so the
   *  UI can paint the retry badge on one specific card. */
  turnId: string;
  /** 1-based ordinal of the retry being attempted (1..maxRetries). */
  attempt: number;
  maxAttempts: number;
  category: string;
  /** Backoff being awaited before this retry fires. */
  nextDelayMs: number;
};

export type OrchestratorDeps = {
  transport: Transport;
  sink: EventSink;
  /** Injectable wall clock for `ts` values (defaults to ISO now). */
  clock?: {
    sleep?: (ms: number) => Promise<void>;
  };
};

export type DebateResult = {
  verdict: Verdict;
  /** True when the run ended early because < 2 seats remained active. */
  earlyStop: boolean;
  /** Set to true after `stop()` has been requested. */
  stopped?: boolean;
};

/** Re-judge the stored terminal turns without re-running any debate turn. */
export type RejudgeInput = {
  mode: Mode;
  judgeModel?: string | null;
  judgeEndpointAlias?: string;
};

const MIN_SEATS = 2;
const MAX_SEATS = 6;
const MAX_ROUNDS = 5;

/** Backoff between retries in ms: 0.5s, 1s, 2s, … (US4 T045). */
const BACKOFF_BASE_MS = 500;

/** Retryable error categories per data-model turn.error (retryable subset). */
const RETRYABLE: ReadonlySet<string> = new Set([
  "timeout",
  "rate_limit",
  "network",
  "http_error",
  "empty_content",
]);
/** These fail fast and are never retried. */
const NON_RETRYABLE: ReadonlySet<string> = new Set(["auth_or_model", "bad_request"]);

type SeatStatus = {
  /** Consecutive rounds this seat failed at (resets on a success). */
  failures: number;
  dropped: boolean;
};

type RetryStore = {
  prompt: BuiltPrompt;
  agent: AgentSeat;
};

export class Orchestrator {
  /**
   * Terminal successful turn per seat, kept after `run()` so `rejudge()` can
   * re-aggregate without replaying any debate request (US3 T041).
   */
  private latestTurns = new Map<string, TurnOk>();
  /**
   * Prompts built for each requested turn, kept so `retryTurn()` can re-fire a
   * single failed turn without touching its peers (US4 T048).
   */
  private retryPrompts = new Map<string, RetryStore>();
  /** Live progress signal for the retry badge; never an event (US4 T045). */
  private onRetryProgress?: (progress: RetryProgress) => void;
  private stopped = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => string;

  constructor(
    private readonly config: DebateConfig,
    private readonly deps: OrchestratorDeps,
  ) {
    this.sleep = deps.clock?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = () => new Date().toISOString();
  }

  /** Subscribe to transient retry progress (no DebateEvent is ever emitted). */
  setOnRetryProgress(callback: (progress: RetryProgress) => void): void {
    this.onRetryProgress = callback;
  }

  /**
   * Convenience: subscribe by turn_id so the UI can paint a 重试 1/3 badge on
   * one specific cell.
   */
  setOnRetryProgressFor(turnId: string, callback: (progress: RetryProgress) => void): void {
    const next = (progress: RetryProgress) => {
      if (progress.turnId === turnId) callback(progress);
    };
    this.onRetryProgress = next;
  }

  /** Cancel all in-flight requests and halt scheduling (US4 T052). */
  stop(): void {
    this.stopped = true;
    this.deps.transport.cancelAll?.();
  }

  /** True once `stop()` has been requested — distinguishes user stop from a real failure. */
  get wasStopped(): boolean {
    return this.stopped;
  }

  async run(): Promise<DebateResult> {
    this.validate();
    if (this.stopped) {
      throw new Error(`run ${this.config.run_id} stopped before start`);
    }

    const runId = this.config.run_id;
    const agents = this.config.agents;

    const runStart: DebateEvent = {
      type: "run.start",
      run_id: runId,
      ts: this.now(),
      question: this.config.question,
      mode: this.config.mode,
      rounds: this.config.rounds,
      agents: agents.map((agent) => ({
        agent_id: agent.agent_id,
        display_name: agent.display_name,
        endpoint_alias: agent.endpoint_alias,
        model: agent.model,
        persona: agent.persona,
      })),
      max_context_chars:
        this.config.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS,
      template_ver: TEMPLATE_VER,
      schema: SCHEMA_VERSION,
    };
    await this.deps.sink.append(runStart);

    const history: VisibleTurn[] = [];
    this.latestTurns.clear();
    this.retryPrompts.clear();
    const statuses = new Map<string, SeatStatus>(
      agents.map((agent) => [agent.agent_id, { failures: 0, dropped: false }]),
    );
    let earlyStop = false;

    for (let round = 0; round <= this.config.rounds; round++) {
      if (this.stopped) {
        throw new Error(`run ${runId} stopped during scheduling`);
      }

      const alive = agents.filter((agent) => !statuses.get(agent.agent_id)!.dropped);
      if (alive.length === 0) {
        // Zero active seats: nothing left to settle, abort preserving events.
        throw new Error(
          `run ${runId} aborted: zero active seats after round ${round}`,
        );
      }

      // Build prompts for alive seats first, so the transport sees requests in
      // configuration order regardless of hash latency.
      const promptEntries = await Promise.all(
        alive.map((agent) =>
          buildPrompt({
            question: this.config.question,
            mode: this.config.mode,
            round,
            agent,
            agents: alive,
            history,
            maxContextChars: this.config.maxContextChars,
          }).then((prompt) => ({ agent, prompt })),
        ),
      );
      for (const { agent, prompt } of promptEntries) {
        this.retryPrompts.set(`${agent.agent_id}-r${round}`, { prompt, agent });
      }

      // Fire each alive seat's turn with the orchestrator-owned retry loop.
      const results = await Promise.all(
        promptEntries.map(async ({ agent, prompt }) => {
          const request: ChatRequest = {
            request_id: `${runId}-${agent.agent_id}-r${round}`,
            endpoint_alias: agent.endpoint_alias,
            model: agent.model,
            system: prompt.system,
            user: prompt.user,
            temperature: this.config.temperature ?? DEFAULT_TEMPERATURE,
            max_tokens: this.config.maxTokens ?? DEFAULT_MAX_TOKENS,
          };
          return { agent, prompt, request, outcome: await this.chatWithRetries(request, `${agent.agent_id}-r${round}`) };
        }),
      );

      // Inter-round barrier: all results of this round are settled and emitted
      // in seat order before the next round starts.
      for (const { agent, prompt, request, outcome } of results) {
        const turnId = `${agent.agent_id}-r${round}`;

        if (outcome.kind === "aborted") {
          throw new Error(`run ${runId} cancelled at ${turnId}`);
        }

        if (outcome.kind === "ok") {
          const turn: TurnOk = {
            type: "turn.ok",
            run_id: runId,
            ts: this.now(),
            turn_id: turnId,
            round,
            agent_id: agent.agent_id,
            seen_turn_ids: prompt.seenTurnIds,
            prompt_sha256: prompt.promptSha256,
            prompt_chars: prompt.promptChars,
            content: outcome.content,
            parsed_answer: parseVoteAnswer(outcome.content),
            usage: outcome.usage,
            latency_ms: outcome.latency_ms,
            truncated: prompt.truncated,
            ...(this.config.saveFullPrompt ? { prompt_text: prompt.user } : {}),
          };
          await this.deps.sink.append(turn);
          history.push({
            turn_id: turnId,
            agent_id: agent.agent_id,
            round,
            content: outcome.content,
          });
          this.latestTurns.set(agent.agent_id, turn);
          this.retryPrompts.delete(turnId);
          const status = statuses.get(agent.agent_id)!;
          status.failures = 0;
          continue;
        }

        // Failure: advance the seat's consecutive-failure streak.
        const status = statuses.get(agent.agent_id)!;
        status.failures += 1;
        const dropped = status.failures >= 2;
        if (dropped) status.dropped = true;

        const failure: TurnError = {
          type: "turn.error",
          run_id: runId,
          ts: this.now(),
          turn_id: turnId,
          round,
          agent_id: agent.agent_id,
          seen_turn_ids: prompt.seenTurnIds,
          prompt_sha256: prompt.promptSha256,
          prompt_chars: prompt.promptChars,
          error_code: outcome.category,
          error: `${outcome.category}: ${outcome.detail}`.slice(0, 500),
          retries: outcome.retries,
          dropped,
          latency_ms: null,
        };
        // Only keep a failed turn retryable as long as it isn't eliminated.
        if (dropped) this.retryPrompts.delete(turnId);
        await this.deps.sink.append(failure);

        void request; // request captured for debugging / cancel; not used further.
      }

      // Post-round active check (data-model.md: active < 2 → early stop).
      const active = agents.filter((agent) => !statuses.get(agent.agent_id)!.dropped).length;
      if (active < 2) {
        if (active === 0) {
          throw new Error(`run ${runId} aborted: zero active seats after round ${round}`);
        }
        earlyStop = true;
        break;
      }
    }

    const terminalTurns = agents
      .map((agent) => this.latestTurns.get(agent.agent_id))
      .filter((turn): turn is TurnOk => turn !== undefined);

    const verdict = await aggregate(
      {
        mode: this.config.mode,
        question: this.config.question,
        agents,
        terminalTurns,
        earlyStop,
      },
      {
        transport: this.deps.transport,
        judgeModel: this.config.judgeModel ?? null,
        judgeEndpointAlias: this.config.judgeEndpointAlias,
        temperature: this.config.temperature,
        maxTokens: this.config.maxTokens,
      },
    );

    const runVerdict: DebateEvent = {
      type: "run.verdict",
      run_id: runId,
      ts: this.now(),
      verdict,
    };
    await this.deps.sink.append(runVerdict);

    return { verdict, earlyStop, stopped: this.stopped };
  }

  /**
   * Re-fire a single failed turn (US4 T048 / T050「单点重试」). Only that seat
   * is re-requested; peers are untouched. On success a fresh `turn.ok` with the
   * same `turn_id` is appended (a later projection replaces the old card); on
   * failure a `turn.error` with `retries: 0` is appended.
   */
  async retryTurn(turnId: string): Promise<void> {
    const store = this.retryPrompts.get(turnId);
    if (!store) {
      throw new Error(`no stored prompt for failed turn ${turnId}`);
    }
    const { prompt, agent } = store;
    const runId = this.config.run_id;
    const request: ChatRequest = {
      request_id: `${runId}-${agent.agent_id}-r${promptRound(turnId)}`,
      endpoint_alias: agent.endpoint_alias,
      model: agent.model,
      system: prompt.system,
      user: prompt.user,
      temperature: this.config.temperature ?? DEFAULT_TEMPERATURE,
      max_tokens: this.config.maxTokens ?? DEFAULT_MAX_TOKENS,
    };

    const outcome = await this.chatWithRetries(request, turnId);
    if (outcome.kind === "aborted") {
      throw new Error(`run ${runId} cancelled during retry of ${turnId}`);
    }

    const round = promptRound(turnId);
    if (outcome.kind === "ok") {
      const turn: TurnOk = {
        type: "turn.ok",
        run_id: runId,
        ts: this.now(),
        turn_id: turnId,
        round,
        agent_id: agent.agent_id,
        seen_turn_ids: prompt.seenTurnIds,
        prompt_sha256: prompt.promptSha256,
        prompt_chars: prompt.promptChars,
        content: outcome.content,
        parsed_answer: parseVoteAnswer(outcome.content),
        usage: outcome.usage,
        latency_ms: outcome.latency_ms,
        truncated: prompt.truncated,
        ...(this.config.saveFullPrompt ? { prompt_text: prompt.user } : {}),
      };
      await this.deps.sink.append(turn);
      this.latestTurns.set(agent.agent_id, turn);
      this.retryPrompts.delete(turnId);
      return;
    }

    const failure: TurnError = {
      type: "turn.error",
      run_id: runId,
      ts: this.now(),
      turn_id: turnId,
      round,
      agent_id: agent.agent_id,
      seen_turn_ids: prompt.seenTurnIds,
      prompt_sha256: prompt.promptSha256,
      prompt_chars: prompt.promptChars,
      error_code: outcome.category,
      error: `${outcome.category}: ${outcome.detail}`.slice(0, 500),
      retries: outcome.retries,
      dropped: false,
      latency_ms: null,
    };
    await this.deps.sink.append(failure);
  }

  /**
   * Re-run only the terminal decision (US3 / T041).
   */
  async rejudge(input: RejudgeInput): Promise<DebateResult> {
    if (this.latestTurns.size === 0) {
      throw new Error("no completed run to rejudge");
    }

    const agents = this.config.agents;
    const terminalTurns = agents
      .map((agent) => this.latestTurns.get(agent.agent_id))
      .filter((turn): turn is TurnOk => turn !== undefined);

    const verdict = await aggregate(
      {
        mode: input.mode,
        question: this.config.question,
        agents,
        terminalTurns,
        earlyStop: false,
      },
      {
        transport: this.deps.transport,
        judgeModel: input.judgeModel ?? null,
        judgeEndpointAlias: input.judgeEndpointAlias ?? this.config.judgeEndpointAlias,
        temperature: this.config.temperature,
        maxTokens: this.config.maxTokens,
      },
    );

    const runVerdict: DebateEvent = {
      type: "run.verdict",
      run_id: this.config.run_id,
      ts: this.now(),
      verdict,
    };
    await this.deps.sink.append(runVerdict);
    return { verdict, earlyStop: false, stopped: this.stopped };
  }

  private async chatWithRetries(
    request: ChatRequest,
    cellKey?: string,
  ): Promise<
    | { kind: "ok"; content: string; usage: Usage | null; latency_ms: number }
    | { kind: "failed"; category: ErrorCode; detail: string; retries: number }
    | { kind: "aborted" }
  > {
    const maxRetries = this.config.maxRetries ?? DEFAULT_MAX_RETRIES;
    let retries = 0;

    for (let attempt = 1; ; attempt++) {
      const result = await this.deps.transport.chat(request);
      if (result.ok) {
        return {
          kind: "ok",
          content: result.content,
          usage: result.usage,
          latency_ms: result.latency_ms,
        };
      }
      if (result.category === "cancelled") {
        return { kind: "aborted" };
      }
      const category: ErrorCode = result.category;
      const retryable = RETRYABLE.has(result.category);
      if (!retryable || retries >= maxRetries) {
        return {
          kind: "failed",
          category,
          detail: result.detail,
          retries,
        };
      }
      const delay = BACKOFF_BASE_MS * 2 ** retries;
      this.onRetryProgress?.({
        turnId: cellKey ?? request.request_id,
        attempt: retries + 1,
        maxAttempts: maxRetries,
        category: result.category,
        nextDelayMs: delay,
      });
      await this.sleep(delay);
      retries += 1;
    }
  }

  private validate(): void {
    const { agents, rounds } = this.config;
    if (agents.length < MIN_SEATS || agents.length > MAX_SEATS) {
      throw new Error(
        `debate requires between ${MIN_SEATS} and ${MAX_SEATS} agents (got ${agents.length})`,
      );
    }
    if (!Number.isInteger(rounds) || rounds < 0 || rounds > MAX_ROUNDS) {
      throw new Error(
        `rounds must be between 0 and ${MAX_ROUNDS} (got ${rounds})`,
      );
    }
  }
}

function promptRound(turnId: string): number {
  const match = /-r(\d+)$/.exec(turnId);
  return match ? Number(match[1]) : 0;
}