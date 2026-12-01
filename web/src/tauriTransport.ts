import { invoke } from "@tauri-apps/api/core";
import type {
  DebateEvent,
  RunStart,
  Usage,
} from "../../src/core/events";
import {
  ERROR_CATEGORIES,
  type ChatRequest,
  type ChatResult,
  type ErrorCategory,
  type Transport,
} from "../../src/core/transport";

/**
 * Tauri IPC boundary (T021).
 *
 * A thin wrapper only: it never retries, never parses model output, and never
 * holds a key. All retry/verdict policy lives in `src/core/*`.
 */

export type EndpointMeta = {
  alias: string;
  base_url: string;
  timeout: number;
  max_retries: number;
  has_key: boolean;
};

export type SaveEndpointInput = {
  alias: string;
  base_url: string;
  /** null/blank keeps the stored key; empty string deletes it (Rust semantics). */
  api_key?: string | null;
  timeout?: number;
  max_retries?: number;
};

export type Settings = {
  runs_dir: string;
  save_full_prompt: boolean;
};

export type RunMeta = {
  run_id: string;
  path: string;
  modified_ms: number;
  size_bytes: number;
};

type RawChatOutcome = Record<string, unknown>;

export function listEndpoints(): Promise<EndpointMeta[]> {
  return invoke<EndpointMeta[]>("list_endpoints");
}

export function saveEndpoint(input: SaveEndpointInput): Promise<EndpointMeta> {
  return invoke<EndpointMeta>("save_endpoint", {
    alias: input.alias,
    base_url: input.base_url,
    api_key: input.api_key ?? null,
    timeout: input.timeout ?? 120,
    max_retries: input.max_retries ?? 3,
  });
}

export function deleteEndpoint(alias: string): Promise<boolean> {
  return invoke<boolean>("delete_endpoint", { alias });
}

export function beginRun(
  runId: string,
  event: RunStart,
): Promise<{ path: string }> {
  return invoke<{ path: string }>("begin_run", {
    run_id: runId,
    run_start_event: event,
  });
}

export function appendEvent(
  runId: string,
  event: DebateEvent,
): Promise<boolean> {
  return invoke<boolean>("append_event", { run_id: runId, event });
}

export function cancelRequest(requestId: string): Promise<boolean> {
  return invoke<boolean>("cancel_request", { request_id: requestId });
}

export function listRuns(): Promise<RunMeta[]> {
  return invoke<RunMeta[]>("list_runs");
}

export function openReplay(path: string): Promise<DebateEvent[]> {
  return invoke<DebateEvent[]>("open_replay", { path });
}

export function openRunsFolder(): Promise<boolean> {
  return invoke<boolean>("open_runs_folder");
}

export function getSettings(): Promise<Settings> {
  return invoke<Settings>("get_settings");
}

export function saveSettings(update: {
  runs_dir?: string;
  save_full_prompt?: boolean;
}): Promise<Settings> {
  return invoke<Settings>("save_settings", {
    runs_dir: update.runs_dir ?? null,
    save_full_prompt: update.save_full_prompt ?? null,
  });
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function isErrorCategory(value: unknown): value is ErrorCategory {
  return (
    typeof value === "string" &&
    (ERROR_CATEGORIES as readonly string[]).includes(value)
  );
}

function isUsage(value: unknown): value is Usage {
  return value !== null && typeof value === "object";
}

function normalizeUsage(value: unknown): Usage | null {
  if (!isUsage(value)) return null;
  const record = value as Record<string, unknown>;
  const count = (field: unknown): number =>
    typeof field === "number" && Number.isFinite(field) ? field : 0;
  return {
    prompt_tokens: count(record.prompt_tokens),
    completion_tokens: count(record.completion_tokens),
    total_tokens: count(record.total_tokens),
  };
}

function normalizeOutcome(
  requestId: string,
  request: ChatRequest,
  raw: RawChatOutcome,
): ChatResult {
  if (raw.ok === true) {
    return {
      ok: true,
      request_id:
        typeof raw.request_id === "string" ? raw.request_id : requestId,
      content: typeof raw.content === "string" ? raw.content : "",
      usage: normalizeUsage(raw.usage),
      model: typeof raw.model === "string" ? raw.model : request.model,
      latency_ms:
        typeof raw.latency_ms === "number" && Number.isFinite(raw.latency_ms)
          ? raw.latency_ms
          : 0,
    };
  }

  return {
    ok: false,
    request_id:
      typeof raw.request_id === "string" ? raw.request_id : requestId,
    category: isErrorCategory(raw.category) ? raw.category : "network",
    detail:
      typeof raw.detail === "string" && raw.detail.length > 0
        ? clip(raw.detail, 500)
        : "chat request failed without detail",
    status: typeof raw.status === "number" ? raw.status : null,
  };
}

export class TauriTransport implements Transport {
  /** Request ids currently parked in a chat invocation, for `cancelAll()` (T051). */
  private readonly inFlight = new Set<string>();

  async chat(request: ChatRequest): Promise<ChatResult> {
    const requestId = request.request_id.trim() || crypto.randomUUID();
    this.inFlight.add(requestId);
    try {
      const raw = await invoke<RawChatOutcome>("chat", {
        request_id: requestId,
        endpoint_alias: request.endpoint_alias,
        model: request.model,
        system: request.system,
        user: request.user,
        temperature: request.temperature,
        max_tokens: request.max_tokens,
      });
      return normalizeOutcome(requestId, request, raw);
    } catch (error) {
      // A rejected invoke is a configuration/IPC problem, not a gateway
      // classification; surface it as a readable failure instead of throwing.
      return {
        ok: false,
        request_id: requestId,
        category: "bad_request",
        detail: clip(messageOf(error), 500),
        status: null,
      };
    } finally {
      this.inFlight.delete(requestId);
    }
  }

  /**
   * Cancel every in-flight request by its `request_id`. Each Rust-side
   * `cancel_request` settles the matching pending chat as `cancelled`, which
   * the orchestrator treats as an abort signal, not a failure (US4 T051).
   */
  async cancelAll(): Promise<void> {
    const ids = [...this.inFlight];
    await Promise.allSettled(ids.map((requestId) => cancelRequest(requestId)));
  }
}