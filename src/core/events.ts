import { z } from "zod";

/**
 * DebateEvent — the single transfer unit of Debate Studio.
 *
 * A live push, a JSONL line, and a replay row are structurally identical
 * (FR-006). The union is discriminated by `type`, and each variant carries
 * only its own fields; there is no wide row with "always null" columns.
 */

export const SCHEMA_VERSION = 2 as const;
export const TEMPLATE_VER = "du2023-selfrevise-v1" as const;
export const DEFAULT_MAX_CONTEXT_CHARS = 24_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const DEFAULT_TEMPERATURE = 0.7;
export const DEFAULT_MAX_TOKENS = 2_048;

/** Error codes allowed in `turn.error` (gateway.md). `cancelled` is deliberately absent. */
export const ERROR_CODES = [
  "timeout",
  "rate_limit",
  "network",
  "http_error",
  "auth_or_model",
  "bad_request",
  "empty_content",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const Mode = z.enum(["vote", "synthesis"]);
export type Mode = z.infer<typeof Mode>;

const isoTimestamp = z.string().datetime();

export const Usage = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof Usage>;

export const AgentSnapshot = z.object({
  agent_id: z.string().min(1),
  display_name: z.string().min(1),
  endpoint_alias: z.string().min(1),
  model: z.string().min(1),
  persona: z.string().nullable(),
});
export type AgentSnapshot = z.infer<typeof AgentSnapshot>;

export const Abstention = z.object({
  agent_id: z.string().min(1),
  reason: z.string().min(1),
});
export type Abstention = z.infer<typeof Abstention>;

export const VoteBreakdown = z.object({
  /** Normalized numeric vote keyed by agent_id. */
  votes: z.record(z.string()),
  abstained: z.array(Abstention),
  tie: z.boolean(),
});
export type VoteBreakdown = z.infer<typeof VoteBreakdown>;

export const Verdict = z.object({
  mode: Mode,
  final_answer: z.string().nullable(),
  vote_breakdown: VoteBreakdown.nullable(),
  /** Only synthesis: the model actually used as the independent judge. */
  judge_model: z.string().nullable(),
  /** Only synthesis: true when no judge was configured and the first alive seat was used. */
  judge_fallback: z.boolean(),
  tie_broken: z.boolean(),
  early_stop: z.boolean(),
  /** agent_ids of the seats that participated in the terminal decision. */
  sources: z.array(z.string()),
});
export type Verdict = z.infer<typeof Verdict>;

const eventBase = {
  run_id: z.string().min(1),
  ts: isoTimestamp,
};

export const RunStart = z.object({
  type: z.literal("run.start"),
  ...eventBase,
  question: z.string(),
  mode: Mode,
  /** Revision rounds; speaking rounds are 0..rounds (total = rounds + 1). */
  rounds: z.number().int().min(0).max(5),
  agents: z.array(AgentSnapshot).min(2).max(6),
  max_context_chars: z.number().int().positive(),
  template_ver: z.string().min(1),
  schema: z.literal(SCHEMA_VERSION),
});
export type RunStart = z.infer<typeof RunStart>;

export const TurnOk = z.object({
  type: z.literal("turn.ok"),
  ...eventBase,
  turn_id: z.string().min(1),
  round: z.number().int().min(0),
  agent_id: z.string().min(1),
  /** null at round 0 (independent answer); otherwise self + peers' previous-round turn_ids. */
  seen_turn_ids: z.array(z.string()).nullable(),
  prompt_sha256: z.string().min(1),
  prompt_chars: z.number().int().nonnegative(),
  /** Present only when "save full prompt" is enabled. */
  prompt_text: z.string().optional(),
  content: z.string(),
  parsed_answer: z.string().nullable(),
  usage: Usage.nullable(),
  latency_ms: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type TurnOk = z.infer<typeof TurnOk>;

export const TurnError = z.object({
  type: z.literal("turn.error"),
  ...eventBase,
  turn_id: z.string().min(1),
  round: z.number().int().min(0),
  agent_id: z.string().min(1),
  seen_turn_ids: z.array(z.string()).nullable(),
  prompt_sha256: z.string().min(1),
  prompt_chars: z.number().int().nonnegative(),
  error_code: z.enum(ERROR_CODES),
  /** `<error_code>: <detail>` — detail is capped at 500 chars and already stripped. */
  error: z.string().max(500),
  /** Retries actually performed before giving up (excludes the first attempt). */
  retries: z.number().int().min(0),
  dropped: z.boolean(),
  latency_ms: z.number().int().nullable(),
});
export type TurnError = z.infer<typeof TurnError>;

export const RunVerdict = z.object({
  type: z.literal("run.verdict"),
  ...eventBase,
  verdict: Verdict,
});
export type RunVerdict = z.infer<typeof RunVerdict>;

export const DebateEvent = z.discriminatedUnion("type", [
  RunStart,
  TurnOk,
  TurnError,
  RunVerdict,
]);
export type DebateEvent = z.infer<typeof DebateEvent>;

export type EventSink = {
  append(event: DebateEvent): void | Promise<void>;
};

/** Simple in-memory sink used by unit tests and the live UI's local stream. */
export class MemoryEventSink implements EventSink {
  readonly events: DebateEvent[] = [];

  append(event: DebateEvent): void {
    this.events.push(event);
  }
}

const SECRET_FIELD = /^(api[_-]?key|authorization)$/i;
const BEARER_PATTERN = /Bearer\s+[^\s"'`,;)\]}]+/gi;

/**
 * Defensive front-end scrubbing (FR-011):
 * - drop fields named api_key / authorization at any depth
 * - replace `Bearer <token>` with `Bearer ***`
 *
 * Literal replacement of real configured keys is the Rust side's job
 * (`strip_secrets`), because the frontend never holds a key.
 */
function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(BEARER_PATTERN, "Bearer ***");
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(source)) {
      if (SECRET_FIELD.test(key)) continue;
      out[key] = sanitizeValue(child);
    }
    return out;
  }
  return value;
}

export function sanitizeEvent(event: DebateEvent): DebateEvent {
  return sanitizeValue(event) as DebateEvent;
}

/** Serialize one event as a single JSONL line (no trailing newline). */
export function serializeEvent(event: DebateEvent): string {
  return JSON.stringify(sanitizeEvent(event));
}

/** Parse and validate one JSONL line. Throws on empty, malformed, or schema-invalid input. */
export function parseEventLine(line: string): DebateEvent {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    throw new Error("empty event line");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`invalid JSON event line: ${(error as Error).message}`);
  }
  return DebateEvent.parse(decoded);
}

/** Parse a full JSONL payload; blank lines are skipped. */
export function parseEventLines(payload: string): DebateEvent[] {
  return payload
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map(parseEventLine);
}