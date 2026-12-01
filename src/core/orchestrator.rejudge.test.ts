import { describe, expect, test } from "bun:test";
import {
  MemoryEventSink,
  type DebateEvent,
  type RunVerdict,
  type TurnOk,
} from "./events";
import type { AgentSeat } from "./protocol";
import { FakeTransport, okResult } from "./transport";
import { Orchestrator, type DebateConfig } from "./orchestrator";

const RUN_ID = "20261130-rejudge";
const QUESTION = "What is 2 + 2?";

const seats: AgentSeat[] = [
  {
    agent_id: "seat-1",
    display_name: "Alpha",
    endpoint_alias: "local",
    model: "model-a",
    persona: null,
  },
  {
    agent_id: "seat-2",
    display_name: "Beta",
    endpoint_alias: "local",
    model: "model-b",
    persona: null,
  },
  {
    agent_id: "seat-3",
    display_name: "Gamma",
    endpoint_alias: "local",
    model: "model-c",
    persona: null,
  },
];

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

function turnOks(events: DebateEvent[]): TurnOk[] {
  return events.filter((event): event is TurnOk => event.type === "turn.ok");
}

describe("Orchestrator.rejudge", () => {
  test("vote run then rejudge to synthesis appends a second run.verdict without new debate calls", async () => {
    const sink = new MemoryEventSink();
    // Distinct answers per seat so vote and synthesis are both meaningful.
    const transport = new FakeTransport({
      respond: (request) => {
        if (request.request_id.includes("seat-1")) {
          return okResult(request, "reasoning one\nAnswer: 4");
        }
        if (request.request_id.includes("seat-2")) {
          return okResult(request, "reasoning two\n$\\boxed{4}$");
        }
        return okResult(request, "prose only, no format");
      },
    });

    const orchestrator = new Orchestrator(config(), { transport, sink });
    const first = await orchestrator.run();
    expect(first.verdict.mode).toBe("vote");
    expect(first.verdict.final_answer).toBe("4");
    const debateCalls = transport.calls.length;
    expect(debateCalls).toBe(3); // rounds=0 → one call per seat
    const eventsAfterRun = sink.events.length;
    expect(eventsAfterRun).toBe(5); // start + 3 turns + verdict

    // Switch to open synthesis against the SAME terminal turns.
    const second = await orchestrator.rejudge({
      mode: "synthesis",
      judgeModel: "judge-b",
    });
    expect(second.verdict.mode).toBe("synthesis");
    expect(second.verdict.judge_model).toBe("judge-b");
    expect(second.verdict.judge_fallback).toBe(false);
    expect(second.verdict.final_answer).toBeTruthy();
    expect(second.verdict.sources).toEqual(["seat-1", "seat-2", "seat-3"]);

    // No debate turn was re-run: only one extra judge request.
    expect(transport.calls).toHaveLength(debateCalls + 1);
    expect(transport.calls.at(-1)?.request_id.startsWith("judge-")).toBe(true);
    expect(transport.calls.at(-1)?.model).toBe("judge-b");

    // The JSONL (sink) gained exactly one row: a new run.verdict.
    expect(sink.events).toHaveLength(eventsAfterRun + 1);
    const last = sink.events.at(-1) as RunVerdict;
    expect(last.type).toBe("run.verdict");
    expect(last.verdict).toEqual(second.verdict);
    // The first verdict row is untouched (append, never overwrite).
    const verdicts = sink.events.filter((event) => event.type === "run.verdict");
    expect(verdicts).toHaveLength(2);
    expect((verdicts[0] as RunVerdict).verdict.final_answer).toBe("4");
  });

  test("rejudge back to vote recomputes the majority from stored terminal turns", async () => {
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: (request) => {
        if (request.request_id.includes("seat-3")) {
          return okResult(request, "no format\njust words");
        }
        return okResult(request, "Answer: 7");
      },
    });
    const orchestrator = new Orchestrator(
      config({ mode: "synthesis", judgeModel: "judge-x" }),
      { transport, sink },
    );
    await orchestrator.run();

    const back = await orchestrator.rejudge({ mode: "vote" });
    expect(back.verdict.mode).toBe("vote");
    expect(back.verdict.final_answer).toBe("7");
    expect(back.verdict.judge_fallback).toBe(false);
    expect(back.verdict.vote_breakdown?.votes).toEqual({
      "seat-1": "7",
      "seat-2": "7",
    });
    expect(back.verdict.vote_breakdown?.abstained).toEqual([
      { agent_id: "seat-3", reason: "no_parseable_answer" },
    ]);
  });

  test("rejudge before run() throws", async () => {
    const orchestrator = new Orchestrator(config(), {
      transport: new FakeTransport({ respond: (request) => okResult(request, "x") }),
      sink: new MemoryEventSink(),
    });
    await expect(orchestrator.rejudge({ mode: "vote" })).rejects.toThrow(
      /no completed run/,
    );
  });
});
