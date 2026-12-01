import type {
  AgentSnapshot,
  DebateEvent,
  ErrorCode,
  Mode,
  TurnError,
  TurnOk,
  Usage,
  Verdict,
} from "../../src/core/events";

/**
 * Pure projection from the event stream to the view model (T020).
 *
 * The same function serves the live run and replay: a live push, a JSONL row
 * and a replay row are structurally identical (FR-006), so the UI never has
 * two rendering paths that could drift.
 */

export type TurnView = {
  type: "ok" | "error";
  turnId: string;
  round: number;
  agentId: string;
  /** Empty string for error cards. */
  content: string;
  parsedAnswer: string | null;
  seenTurnIds: string[] | null;
  latencyMs: number | null;
  truncated: boolean;
  errorCode: ErrorCode | null;
  error: string | null;
  /** Retries performed before this error; null on ok cards (US4 T049). */
  retries: number | null;
  /** True once a 2nd consecutive failure dropped this seat (US4 T049). */
  dropped: boolean;
  /** True when this seat's parsed answer differs from its previous round. */
  changedPosition: boolean;
  usage: Usage | null;
  /** Full prompt text, present only when save_full_prompt is on. */
  promptText: string | null;
};

export type RunMetaView = {
  runId: string;
  startedAt: string;
  question: string;
  mode: Mode;
  rounds: number;
  agents: AgentSnapshot[];
  maxContextChars: number;
  templateVer: string;
  schema: number;
  /** True when the run ended early (fewer than 2 active seats). Set once a
   *  verdict arrives; false until then (US4 T049). */
  earlyStop: boolean;
};

/** Vote distribution projected for the terminal panel (US3 T042). */
export type VoteView = {
  /** Normalized answer -> vote count. */
  counts: Record<string, number>;
  totalVotes: number;
  abstained: Array<{ agentId: string; reason: string }>;
  tie: boolean;
};

/** Terminal panel view model, always derived from the last `run.verdict`. */
export type VerdictView = {
  mode: Mode;
  finalAnswer: string | null;
  judgeModel: string | null;
  judgeFallback: boolean;
  tieBroken: boolean;
  earlyStop: boolean;
  sources: string[];
  vote: VoteView | null;
  /** vote mode and zero parseable votes — never a silent wrong answer. */
  allAbstain: boolean;
};

export type ViewState = {
  runMeta: RunMetaView | null;
  /** round -> agent_id -> card. A repeated turn for the same cell replaces it. */
  grid: Map<number, Map<string, TurnView>>;
  /** The last `run.verdict` wins. */
  verdict: Verdict | null;
  /** Shaped view of that same (last) verdict, for VerdictPanel / TopBar. */
  verdictView: VerdictView | null;
};

function toTurnView(
  event: TurnOk | TurnError,
  previousParsed: string | null,
): TurnView {
  if (event.type === "turn.ok") {
    return {
      type: "ok",
      turnId: event.turn_id,
      round: event.round,
      agentId: event.agent_id,
      content: event.content,
      parsedAnswer: event.parsed_answer,
      seenTurnIds: event.seen_turn_ids,
      latencyMs: event.latency_ms,
      truncated: event.truncated,
      errorCode: null,
      error: null,
      retries: null,
      dropped: false,
      changedPosition:
        previousParsed !== null &&
        event.parsed_answer !== null &&
        previousParsed !== event.parsed_answer,
      usage: event.usage,
      promptText: event.prompt_text ?? null,
    };
  }
  return {
    type: "error",
    turnId: event.turn_id,
    round: event.round,
    agentId: event.agent_id,
    content: "",
    parsedAnswer: null,
    seenTurnIds: event.seen_turn_ids,
    latencyMs: event.latency_ms,
    truncated: false,
    errorCode: event.error_code,
    error: event.error,
    retries: event.retries,
    dropped: event.dropped,
    changedPosition: false,
    usage: null,
    promptText: null,
  };
}

/** Shape the last `run.verdict` for the terminal panel and top bar (T042). */
function toVerdictView(verdict: Verdict): VerdictView {
  const breakdown = verdict.vote_breakdown;
  const counts: Record<string, number> = {};
  let totalVotes = 0;
  if (breakdown) {
    for (const value of Object.values(breakdown.votes)) {
      counts[value] = (counts[value] ?? 0) + 1;
      totalVotes += 1;
    }
  }
  return {
    mode: verdict.mode,
    finalAnswer: verdict.final_answer,
    judgeModel: verdict.judge_model,
    judgeFallback: verdict.judge_fallback,
    tieBroken: verdict.tie_broken,
    earlyStop: verdict.early_stop,
    sources: verdict.sources,
    vote: breakdown
      ? {
          counts,
          totalVotes,
          abstained: breakdown.abstained.map((item) => ({
            agentId: item.agent_id,
            reason: item.reason,
          })),
          tie: breakdown.tie,
        }
      : null,
    allAbstain:
      verdict.mode === "vote" &&
      verdict.vote_breakdown !== null &&
      totalVotes === 0,
  };
}

export function project(events: readonly DebateEvent[]): ViewState {
  let runMeta: RunMetaView | null = null;
  let verdict: Verdict | null = null;
  let verdictView: VerdictView | null = null;
  const grid = new Map<number, Map<string, TurnView>>();
  /** Last parsed answer per agent, for changedPosition. */
  const lastParsed = new Map<string, string | null>();

  for (const event of events) {
    switch (event.type) {
      case "run.start":
        runMeta = {
          runId: event.run_id,
          startedAt: event.ts,
          question: event.question,
          mode: event.mode,
          rounds: event.rounds,
          agents: event.agents,
          maxContextChars: event.max_context_chars,
          templateVer: event.template_ver,
          schema: event.schema,
          earlyStop: false,
        };
        break;
      case "turn.ok":
      case "turn.error": {
        const view = toTurnView(event, lastParsed.get(event.agent_id) ?? null);
        if (event.type === "turn.ok") {
          lastParsed.set(event.agent_id, event.parsed_answer);
        }
        let row = grid.get(view.round);
        if (!row) {
          row = new Map();
          grid.set(view.round, row);
        }
        row.set(view.agentId, view);
        break;
      }
      case "run.verdict":
        verdict = event.verdict;
        verdictView = toVerdictView(event.verdict);
        if (runMeta) runMeta.earlyStop = event.verdict.early_stop;
        break;
    }
  }

  return { runMeta, grid, verdict, verdictView };
}