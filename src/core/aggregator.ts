import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  type AgentSnapshot,
  type Mode,
  type TurnOk,
  type Verdict,
  type VoteBreakdown,
  type Abstention,
} from "./events";
import { SYSTEM_PROMPT } from "./protocol";
import type { ChatRequest, Transport } from "./transport";

/**
 * Aggregator layer (FR-010): all verdict logic lives here, never in Rust.
 *
 * US1 baseline:
 * - vote: parse `Answer:` lines, majority, pre-registered numeric tie-break.
 * - synthesis: one independent judge call over anonymized answers.
 * Retry/rejudge refinements belong to US3.
 */

/** `Answer: 4`, `Answer: -1,234.56.` */
export const ANSWER_PATTERN =
  /^Answer:\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\.?$/;

/** `\boxed{4}` and `$\boxed{4}$` */
export const BOXED_PATTERN =
  /^\$?\\boxed\{(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\}\$?$/;

const emptyAbstention = (agentId: string, reason: string): Abstention => ({
  agent_id: agentId,
  reason,
});

/**
 * Extract a normalized numeric answer from the last non-empty line.
 * Thousands separators and trailing periods are removed; the value is
 * canonicalized through Number so `04` and `4.0` vote identically.
 */
export function parseVoteAnswer(content: string): string | null {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines.at(-1);
  if (last === undefined) return null;

  const match = ANSWER_PATTERN.exec(last) ?? BOXED_PATTERN.exec(last);
  const raw = match?.[1];
  if (raw === undefined) return null;

  const value = Number(raw.replace(/,/g, "").replace(/\.$/, ""));
  return Number.isFinite(value) ? String(value) : null;
}

/** Pre-registered tie order: smaller normalized number, then lexicographic. */
export function compareVoteKeys(left: string, right: string): number {
  const leftValue = Number(left);
  const rightValue = Number(right);
  if (Number.isFinite(leftValue) && Number.isFinite(rightValue)) {
    return leftValue - rightValue;
  }
  return left.localeCompare(right);
}

function aggregateVote(
  agents: readonly AgentSnapshot[],
  turns: ReadonlyMap<string, TurnOk>,
  earlyStop: boolean,
): Verdict {
  const votes: Record<string, string> = {};
  const abstained: Abstention[] = [];

  for (const agent of agents) {
    const turn = turns.get(agent.agent_id);
    if (!turn) {
      abstained.push(emptyAbstention(agent.agent_id, "no_terminal_turn"));
      continue;
    }
    const answer = parseVoteAnswer(turn.content);
    if (answer === null) {
      abstained.push(emptyAbstention(agent.agent_id, "no_parseable_answer"));
    } else {
      votes[agent.agent_id] = answer;
    }
  }

  const counts = new Map<string, number>();
  for (const value of Object.values(votes)) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  let bestCount = 0;
  for (const count of counts.values()) bestCount = Math.max(bestCount, count);
  const winners = [...counts.entries()]
    .filter(([, count]) => count === bestCount)
    .map(([value]) => value);
  const tie = winners.length > 1;
  // Pre-registered tie-break: smallest normalized number, then lexicographic.
  const finalAnswer =
    bestCount === 0 ? null : winners.sort(compareVoteKeys)[0] ?? null;

  const breakdown: VoteBreakdown = { votes, abstained, tie };
  return {
    mode: "vote",
    final_answer: finalAnswer,
    vote_breakdown: breakdown,
    judge_model: null,
    judge_fallback: false,
    tie_broken: tie && finalAnswer !== null,
    early_stop: earlyStop,
    sources: agents
      .filter((agent) => turns.has(agent.agent_id))
      .map((agent) => agent.agent_id),
  };
}

export type AggregateDeps = {
  transport: Transport;
  judgeModel?: string | null;
  /** Endpoint used for the judge; defaults to the first participating seat. */
  judgeEndpointAlias?: string;
  temperature?: number;
  maxTokens?: number;
};

export type AggregateInput = {
  mode: Mode;
  question: string;
  agents: readonly AgentSnapshot[];
  /** Terminal successful turn per seat (last one wins on duplicates). */
  terminalTurns: readonly TurnOk[];
  earlyStop?: boolean;
};

export const JUDGE_INSTRUCTION =
  'Review the following answers from agent 1..N. Produce a synthesis with two sections: "Consensus" (what they agree on) and "Genuine disagreements" (where they differ). Do not add new arguments.';

function buildJudgeUser(
  question: string,
  participants: readonly AgentSnapshot[],
  turns: ReadonlyMap<string, TurnOk>,
): string {
  const sections = participants.map(
    (agent, index) =>
      `Answer from Agent ${index + 1}:\n${turns.get(agent.agent_id)!.content}`,
  );
  return `Question:\n${question}\n\n${sections.join("\n\n")}\n\n${JUDGE_INSTRUCTION}`;
}

async function synthesize(
  input: AggregateInput,
  deps: AggregateDeps,
  participants: readonly AgentSnapshot[],
  turns: ReadonlyMap<string, TurnOk>,
): Promise<Verdict> {
  const configuredJudge = deps.judgeModel ?? null;
  const judgeFallback = configuredJudge === null;
  const first = participants[0] ?? null;
  const judgeModel = configuredJudge ?? first?.model ?? null;

  if (participants.length === 0 || judgeModel === null) {
    return {
      mode: "synthesis",
      final_answer: null,
      vote_breakdown: null,
      judge_model: judgeModel,
      judge_fallback: judgeFallback,
      tie_broken: false,
      early_stop: input.earlyStop ?? false,
      sources: [],
    };
  }

  const request: ChatRequest = {
    request_id: `judge-${crypto.randomUUID()}`,
    endpoint_alias: deps.judgeEndpointAlias ?? first!.endpoint_alias,
    model: judgeModel,
    system: SYSTEM_PROMPT,
    user: buildJudgeUser(input.question, participants, turns),
    temperature: deps.temperature ?? DEFAULT_TEMPERATURE,
    max_tokens: deps.maxTokens ?? DEFAULT_MAX_TOKENS,
  };

  const result = await deps.transport.chat(request);
  if (!result.ok) {
    throw new Error(
      `judge request failed: ${result.category}: ${result.detail}`,
    );
  }

  return {
    mode: "synthesis",
    final_answer: result.content,
    vote_breakdown: null,
    judge_model: result.model || judgeModel,
    judge_fallback: judgeFallback,
    tie_broken: false,
    early_stop: input.earlyStop ?? false,
    sources: participants.map((agent) => agent.agent_id),
  };
}

export async function aggregate(
  input: AggregateInput,
  deps: AggregateDeps,
): Promise<Verdict> {
  const turns = new Map<string, TurnOk>();
  for (const turn of input.terminalTurns) {
    turns.set(turn.agent_id, turn);
  }

  if (input.mode === "vote") {
    return aggregateVote(input.agents, turns, input.earlyStop ?? false);
  }

  const participants = input.agents.filter((agent) =>
    turns.has(agent.agent_id),
  );
  return synthesize(input, deps, participants, turns);
}