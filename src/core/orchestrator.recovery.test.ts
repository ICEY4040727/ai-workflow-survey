import { describe, expect, test } from "bun:test";
import { MemoryEventSink, type DebateEvent, type TurnError } from "./events";
import type { AgentSeat } from "./protocol";
import { errorResult, FakeTransport, okResult, type ChatRequest } from "./transport";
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

/** Content of a call's user prompt, so the test can assert visibility. */
function callBy(requestId: string, calls: ChatRequest[]): ChatRequest | undefined {
  return calls.find((call) => call.request_id.endsWith(requestId));
}

function fakeClock() {
  let now = 1_700_000_000_000;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

describe("recovery, elimination, early stop and cancel (T046)", () => {
  test("a seat that fails one round is skipped, then recovers next round using its prior answer", async () => {
    const sink = new MemoryEventSink();
    const failures: Record<string, number> = {};
    const transport = new FakeTransport({
      respond: (request) => {
        if (request.request_id.endsWith("seat-2-r1")) {
          failures["seat-2-r1"] = (failures["seat-2-r1"] ?? 0) + 1;
          return errorResult(request, "timeout", { detail: "flake", status: null });
        }
        return okResult(request, `${request.request_id}\nAnswer: 48`);
      },
    });

    const orchestrator = new Orchestrator(config({ rounds: 2 }), {
      transport,
      sink,
      clock: fakeClock(),
    });
    await orchestrator.run();

    // seat-2 failed round 1 (1 initial + 3 retries).
    expect(failures["seat-2-r1"]).toBe(4);
    const errors = errorEvents(sink.events).filter((event) => event.agent_id === "seat-2");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.round).toBe(1);
    expect(errors[0]!.dropped).toBe(false);
    expect(errors[0]!.retries).toBeGreaterThan(0);

    // Round 2: seat-2 participates again (recovered), and its prompt reuses its
    // own previous VALID answer (round 0), not the failed round-1 cell.
    const seat2R2 = callBy("seat-2-r2", transport.calls)!;
    expect(transport.calls.some((call) => call.request_id.endsWith("seat-2-r2"))).toBe(true);
    expect(seat2R2.user).toContain("seat-2-r0");
    expect(seat2R2.user).toContain("Other agents' previous answers");

    // The run still completes with a verdict.
    expect(sink.events.at(-1)?.type).toBe("run.verdict");
  });

  test("a seat that fails round 0 is hidden from peers' round-1 block, but recovers on its own", async () => {
    const sink = new MemoryEventSink();
    const failures: Record<string, number> = {};
    const transport = new FakeTransport({
      respond: (request) => {
        if (request.request_id.endsWith("seat-3-r0")) {
          failures["seat-3-r0"] = (failures["seat-3-r0"] ?? 0) + 1;
          return errorResult(request, "network", { detail: "no route", status: null });
        }
        return okResult(request, `${request.request_id}\nAnswer: 48`);
      },
    });

    await new Orchestrator(config({ rounds: 1 }), {
      transport,
      sink,
      clock: fakeClock(),
    }).run();

    // seat-3 round 0 failed; peers' round-1 prompts must not show it.
    const seat1R1 = callBy("seat-1-r1", transport.calls)!;
    const seat2R1 = callBy("seat-2-r1", transport.calls)!;
    expect(seat1R1.user).not.toContain("seat-3-r0");
    expect(seat2R1.user).not.toContain("seat-3-r0");
    // Peers still show their own and the other peer's round-0 answers.
    expect(seat1R1.user).toContain("seat-2-r0");
    expect(seat2R1.user).toContain("seat-1-r0");

    // seat-3 itself degrades to the round-0 template (no self history, no peers).
    const seat3R1 = callBy("seat-3-r1", transport.calls)!;
    expect(seat3R1.user).not.toContain("Your previous answer");
    expect(seat3R1.user).not.toContain("Other agents' previous answers");

    // seat-3 recovers in round 1 with a turn.ok.
    const ok = sink.events.find(
      (event) => event.type === "turn.ok" && event.turn_id === "seat-3-r1",
    );
    expect(ok).toBeDefined();
  });

  test("two consecutive failures drop a seat (dropped=true) and it is no longer requested", async () => {
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: (request) =>
        request.request_id.endsWith("seat-2-r0") || request.request_id.endsWith("seat-2-r1")
          ? errorResult(request, "timeout", { detail: "gone forever", status: null })
          : okResult(request, `${request.request_id}\nAnswer: 48`),
    });

    await new Orchestrator(config({ rounds: 2 }), {
      transport,
      sink,
      clock: fakeClock(),
    }).run();

    const errors = errorEvents(sink.events).filter((event) => event.agent_id === "seat-2");
    // Failed twice: round 0 (dropped:false, single failure) and round 1 (dropped:true).
    expect(errors).toHaveLength(2);
    expect(errors[0]!.dropped).toBe(false);
    expect(errors[1]!.round).toBe(1);
    expect(errors[1]!.dropped).toBe(true);

    // Dropped seat is not requested again: no round-2 call exists.
    expect(transport.calls.some((call) => call.request_id.endsWith("seat-2-r2"))).toBe(false);
    // Other seats still advance to round 2.
    expect(transport.calls.some((call) => call.request_id.endsWith("seat-1-r2"))).toBe(true);
    expect(transport.calls.some((call) => call.request_id.endsWith("seat-3-r2"))).toBe(true);
  });

  test("fewer than 2 active seats triggers early stop with early_stop=true", async () => {
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: (request) =>
        /(seat-[12]-r[01])$/.test(request.request_id)
          ? errorResult(request, "timeout", { detail: "offline", status: null })
          : okResult(request, `${request.request_id}\nAnswer: 48`),
    });

    const orchestrator = new Orchestrator(config({ rounds: 2 }), {
      transport,
      sink,
      clock: fakeClock(),
    });
    const result = await orchestrator.run();

    // After round 1 both failing seats are dropped; only seat-3 stays active.
    expect(result.verdict.early_stop).toBe(true);
    expect(result.verdict.sources).toEqual(["seat-3"]);
    expect(result.verdict.vote_breakdown?.votes).toEqual({ "seat-3": "48" });
    expect(result.verdict.vote_breakdown?.abstained).toHaveLength(2);

    // No round-2 scheduling happened.
    expect(transport.calls.some((call) => call.request_id.includes("-r2"))).toBe(false);
    // Dropped events are recorded for the second consecutive failure.
    expect(errorEvents(sink.events).filter((event) => event.dropped)).toHaveLength(2);
  });

  test("zero active seats aborts the run, preserving all persisted events", async () => {
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: (request) =>
        /seat-[123]-r[01]$/.test(request.request_id)
          ? errorResult(request, "network", { detail: "gateway down", status: null })
          : okResult(request, `${request.request_id}\nAnswer: 48`),
    });

    const orchestrator = new Orchestrator(config({ rounds: 2 }), {
      transport,
      sink,
      clock: fakeClock(),
    });

    // Round 0: all three fail (single failures). Round 1: all three fail again —
    // consecutive 2 -> all dropped -> active = 0 -> abort. No round 2.
    await expect(orchestrator.run()).rejects.toThrow(/active|abort/i);

    // Every emitted event up to the abort is preserved (start + 6 turn.error).
    expect(sink.events[0]?.type).toBe("run.start");
    expect(errorEvents(sink.events)).toHaveLength(6);
    expect(sink.events.some((event) => event.type === "run.verdict")).toBe(false);
    expect(transport.calls.some((call) => call.request_id.includes("-r2"))).toBe(false);
  });

  test("cancelled in-flight results abort the run without writing turn.error", async () => {
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: (request) =>
        request.request_id.includes("-r1")
          ? errorResult(request, "cancelled", { detail: "stopped by user" })
          : okResult(request, `${request.request_id}\nAnswer: 48`),
    });

    const orchestrator = new Orchestrator(config({ rounds: 1 }), {
      transport,
      sink,
      clock: fakeClock(),
    });

    await expect(orchestrator.run()).rejects.toThrow(/cancelled/);

    // No turn.error was written — cancellation is an abort signal, not a failure.
    expect(sink.events.some((event) => event.type === "turn.error")).toBe(false);
    // Round 0 completed normally and its events are preserved.
    const r0Oks = sink.events.filter(
      (event) => event.type === "turn.ok" && event.round === 0,
    );
    expect(r0Oks).toHaveLength(3);
    // No round-2 scheduling happened.
    expect(transport.calls.some((call) => call.request_id.includes("-r2"))).toBe(false);
  });

  test("stop() cancels in-flight requests and halts scheduling without turn.error", async () => {
    const sink = new MemoryEventSink();
    // Broadcast gate: all in-flight chats park here until stop() then all are
    // released at once (faithful to cancelAll). No real timers -> deterministic.
    const gates: Array<() => void> = [];
    const transport = new FakeTransport({
      respond: (request) => okResult(request, `${request.request_id}\nAnswer: 48`),
      gate: () => new Promise<void>((resolve) => gates.push(resolve)),
    });

    const orchestrator = new Orchestrator(config({ rounds: 1 }), {
      transport,
      sink,
      clock: fakeClock(),
    });
    const runPromise = orchestrator.run();

    // Round-0 requests are now parked in-flight on the gate.
    while (transport.calls.length < 3) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
    orchestrator.stop();
    gates.forEach((resolve) => resolve());

    // The in-flight round-0 requests come back cancelled -> run aborts.
    await expect(runPromise).rejects.toThrow(/cancelled|stopped/);
    expect(sink.events.some((event) => event.type === "turn.error")).toBe(false);
    // Only the run that started was scheduled; no further turns.
    expect(sink.events.some((event) => event.type === "run.verdict")).toBe(false);
  });

  test("retryTurn on a failed turn appends a new turn.ok without re-running peers", async () => {
    const sink = new MemoryEventSink();
    let seat2Attempts = 0;
    const transport = new FakeTransport({
      respond: (request) => {
        if (request.request_id.endsWith("seat-2-r0")) {
          seat2Attempts += 1;
          if (seat2Attempts <= 4) {
            return errorResult(request, "timeout", { detail: "flake", status: null });
          }
          return okResult(request, "Answer: 48");
        }
        return okResult(request, `${request.request_id}\nAnswer: 48`);
      },
    });

    const orchestrator = new Orchestrator(config({ rounds: 0 }), {
      transport,
      sink,
      clock: fakeClock(),
    });
    await orchestrator.run();

    // Original run: seat-2-r0 failed after retries; verdict exists.
    expect(errorEvents(sink.events)).toHaveLength(1);
    expect(sink.events.at(-1)?.type).toBe("run.verdict");
    const callsBefore = transport.calls.length;

    // Single-point retry now succeeds (attempt 5).
    await orchestrator.retryTurn("seat-2-r0");

    // A new turn.ok with the same turn_id was appended; no peer was re-run.
    const appended = sink.events.find(
      (event) => event.type === "turn.ok" && event.turn_id === "seat-2-r0",
    );
    expect(appended).toBeDefined();
    expect(transport.calls.length).toBe(callsBefore + 1);
    // Only seat-2-r0 was retried (not the whole round).
    expect(transport.calls[callsBefore]?.request_id.endsWith("seat-2-r0")).toBe(true);
  });
});