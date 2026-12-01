import { describe, expect, test } from "bun:test";
import { MemoryEventSink, type DebateEvent, type TurnError, type TurnOk } from "./events";
import type { AgentSeat } from "./protocol";
import { errorResult, FakeTransport, okResult } from "./transport";
import { Orchestrator, type DebateConfig } from "./orchestrator";

const RUN_ID = "20261130-100000Z";
const QUESTION = "What is 6 × 8?";
const DISPLAY_NAMES = ["Alpha", "Beta", "Gamma"];

function makeSeat(index: number): AgentSeat {
  return {
    agent_id: `seat-${index}`,
    display_name: DISPLAY_NAMES[index - 1]!,
    endpoint_alias: "local",
    model: `model-${index}`,
    persona: null,
  };
}

const seats: AgentSeat[] = [makeSeat(1), makeSeat(2), makeSeat(3)];

function config(overrides: Partial<DebateConfig> = {}): DebateConfig {
  return {
    run_id: RUN_ID,
    question: QUESTION,
    mode: "vote",
    rounds: 0,
    agents: seats,
    ...overrides,
  };
}

function errorEvents(events: DebateEvent[]): TurnError[] {
  return events.filter((event): event is TurnError => event.type === "turn.error");
}

function okEvents(events: DebateEvent[]): TurnOk[] {
  return events.filter((event): event is TurnOk => event.type === "turn.ok");
}

/** Per-request attempt counter, keyed by request_id, order-independent. */
function attemptCounter() {
  const attempts = new Map<string, number>();
  return (requestId: string) => {
    const next = (attempts.get(requestId) ?? 0) + 1;
    attempts.set(requestId, next);
    return next;
  };
}

/**
 * Deterministic clock collecting every sleep into `advances`, so the test can
 * assert the exact backoff schedule without waiting in real time.
 */
function fakeClock() {
  let now = 1_700_000_000_000;
  const advances: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      advances.push(ms);
    },
    advances,
  };
}

describe("retry with exponential backoff (T045)", () => {
  test("rate_limit is retried at 0.5/1/2s, transient only, no DebateEvent until success", async () => {
    const clock = fakeClock();
    const sink = new MemoryEventSink();
    const attempts = attemptCounter();
    const transport = new FakeTransport({
      respond: (request) => {
        // seat-1's round-0 fails the first 3 attempts (1 initial + 2 retries),
        // then the 4th (3rd retry) succeeds.
        if (request.request_id.endsWith("seat-1-r0") && attempts(request.request_id) <= 3) {
          return errorResult(request, "rate_limit", { detail: "try again later", status: 429 });
        }
        return okResult(request, "Answer: 48");
      },
    });

    const result = await new Orchestrator(config(), {
      transport,
      sink,
      clock: { sleep: clock.sleep },
    }).run();

    // The exact backoff schedule, in order: 0.5s, 1s, 2s.
    expect(clock.advances).toEqual([500, 1000, 2000]);

    // Four chat attempts for seat-1-r0; one each for the other seats.
    const counts = transport.calls.reduce<Record<string, number>>((acc, call) => {
      const key = call.request_id.replace(/.*-(seat-\d+-r\d+)$/, "$1");
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {});
    expect(counts["seat-1-r0"]).toBe(4);
    expect(counts["seat-2-r0"]).toBe(1);
    expect(counts["seat-3-r0"]).toBe(1);

    // Transient progress emitted no event at all: start + 3 turn.ok + verdict.
    expect(sink.events).toHaveLength(5);
    expect(errorEvents(sink.events)).toHaveLength(0);
    expect(result.verdict.final_answer).toBe("48");
  });

  test("persistent failure writes one turn.error with retries=3 and the last reason", async () => {
    const clock = fakeClock();
    const sink = new MemoryEventSink();
    let attempts = 0;
    const transport = new FakeTransport({
      respond: (request) => {
        if (request.request_id.endsWith("seat-1-r0")) {
          attempts += 1;
          return errorResult(request, "timeout", {
            detail: attempts === 4 ? "deadline finally exceeded" : "interim timeout",
            status: null,
          });
        }
        return okResult(request, "Answer: 48");
      },
    });

    await new Orchestrator(config(), {
      transport,
      sink,
      clock: { sleep: clock.sleep },
    }).run();

    expect(clock.advances).toEqual([500, 1000, 2000]);
    const errors = errorEvents(sink.events);
    expect(errors).toHaveLength(1);
    const error = errors[0]!;
    expect(error.agent_id).toBe("seat-1");
    expect(error.error_code).toBe("timeout");
    expect(error.retries).toBe(3);
    // The recorded error reflects the last (4th) attempt's detail.
    expect(error.error).toContain("deadline finally exceeded");

    // The failed seat does not block the others: they still turn.ok and the
    // run settles.
    expect(okEvents(sink.events)).toHaveLength(2);
    const last = sink.events.at(-1);
    expect(last?.type).toBe("run.verdict");
  });

  test("auth_or_model / bad_request are never retried", async () => {
    const categories = ["auth_or_model", "bad_request"] as const;
    for (const category of categories) {
      const clock = fakeClock();
      const sink = new MemoryEventSink();
      const transport = new FakeTransport({
        respond: (request) =>
          request.request_id.endsWith("seat-1-r0")
            ? errorResult(request, category, { detail: "not retryable", status: 400 })
            : okResult(request, "Answer: 48"),
      });

      await new Orchestrator(config(), {
        transport,
        sink,
        clock: { sleep: clock.sleep },
      }).run();

      expect(clock.advances).toEqual([]);
      const errors = errorEvents(sink.events);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.error_code).toBe(category);
      expect(errors[0]!.retries).toBe(0);
      // Exactly one attempt per seat — nothing retried.
      expect(transport.calls).toHaveLength(3);
    }
  });

  test("a retried turn that succeeds carries the winning attempt's latency", async () => {
    const clock = fakeClock();
    const sink = new MemoryEventSink();
    const attempts = attemptCounter();
    const transport = new FakeTransport({
      respond: (request) => {
        if (request.request_id.endsWith("seat-1-r0") && attempts(request.request_id) <= 2) {
          return errorResult(request, "http_error", { detail: "500 flake", status: 500 });
        }
        return okResult(request, "Answer: 48", { latencyMs: 2_000 });
      },
    });

    await new Orchestrator(config(), {
      transport,
      sink,
      clock: { sleep: clock.sleep },
    }).run();

    const turn = okEvents(sink.events).find((event) => event.turn_id === "seat-1-r0");
    expect(turn).toBeDefined();
    expect(turn!.latency_ms).toBe(2_000);
    expect(clock.advances).toEqual([500, 1000]);
  });
});