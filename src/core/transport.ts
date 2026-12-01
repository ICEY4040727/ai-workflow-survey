import type { Usage } from "./events";

/** Categories returned by the Rust single-shot request layer (gateway.md). */
export const ERROR_CATEGORIES = [
  "timeout",
  "rate_limit",
  "network",
  "http_error",
  "auth_or_model",
  "bad_request",
  "empty_content",
  "cancelled",
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export type ChatRequest = {
  request_id: string;
  endpoint_alias: string;
  model: string;
  system: string;
  user: string;
  temperature: number;
  max_tokens: number;
};

export type ChatSuccess = {
  ok: true;
  request_id: string;
  content: string;
  usage: Usage | null;
  /** Model id actually served by the gateway. */
  model: string;
  latency_ms: number;
};

export type ChatFailure = {
  ok: false;
  request_id: string;
  category: ErrorCategory;
  /** Human-readable, secret-stripped, at most 500 chars. */
  detail: string;
  status: number | null;
};

export type ChatResult = ChatSuccess | ChatFailure;

/**
 * One logical turn = one `chat` call. The transport never retries; all retry
 * policy belongs to `orchestrator.ts` (R-8).
 */
export interface Transport {
  chat(request: ChatRequest): Promise<ChatResult>;
  /**
   * Optional (US4 T051): cancel all in-flight requests. The orchestrator calls
   * it when the user stops the run; in-flight requests then settle as
   * `cancelled`, which the orchestrator treats as an abort signal.
   */
  cancelAll?(): void | Promise<void>;
}

export type FakeTransportOptions = {
  respond: (request: ChatRequest, callIndex: number) => ChatResult | Promise<ChatResult>;
  /** Simulated round-trip latency in ms (constant or derived per call). */
  latencyMs?: number | ((request: ChatRequest, callIndex: number) => number);
  /**
   * Optional controllable gate: when set, every `chat` parks here before
   * answering, so the test can hold requests "in flight" deterministically
   * (no real timers). Resolve the gate's promise to let a request proceed.
   */
  gate?: (request: ChatRequest, callIndex: number) => Promise<void> | void;
};

/**
 * Deterministic, network-free transport for tests and Dry Run flows.
 * It records every request, supports injected latency and errors, and can
 * simulate a global cancellation.
 */
export class FakeTransport implements Transport {
  readonly calls: ChatRequest[] = [];
  private callIndex = 0;
  private cancelled = false;

  constructor(private readonly options: FakeTransportOptions) {}

  cancelAll(): void {
    this.cancelled = true;
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    const index = this.callIndex++;
    this.calls.push(request);

    const latency =
      typeof this.options.latencyMs === "function"
        ? this.options.latencyMs(request, index)
        : (this.options.latencyMs ?? 0);
    if (latency > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, latency));
    }
    await this.options.gate?.(request, index);

    if (this.cancelled) {
      return errorResult(request, "cancelled", { detail: "cancelled by FakeTransport.cancelAll()" });
    }
    return this.options.respond(request, index);
  }
}

export function okResult(
  request: ChatRequest,
  content: string,
  options: { usage?: Usage | null; model?: string; latencyMs?: number } = {},
): ChatSuccess {
  return {
    ok: true,
    request_id: request.request_id,
    content,
    usage: options.usage ?? null,
    model: options.model ?? request.model,
    latency_ms: options.latencyMs ?? 0,
  };
}

export function errorResult(
  request: ChatRequest,
  category: ErrorCategory,
  options: { detail?: string; status?: number | null } = {},
): ChatFailure {
  return {
    ok: false,
    request_id: request.request_id,
    category,
    detail: options.detail ?? category,
    status: options.status ?? null,
  };
}