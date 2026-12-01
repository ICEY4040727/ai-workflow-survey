import { describe, expect, test } from "bun:test";
import {
  MemoryEventSink,
  type DebateEvent,
  type RunStart,
  type RunVerdict,
  type TurnOk,
} from "./events";
import type { AgentSeat } from "./protocol";
import { FakeTransport, okResult } from "./transport";
import { Orchestrator, type DebateConfig } from "./orchestrator";

const RUN_ID = "20261129-100000Z";
const QUESTION = "What is 2 + 2?";

const DISPLAY_NAMES = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta"];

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
    rounds: 2,
    agents: seats,
    ...overrides,
  };
}

function turnOks(events: DebateEvent[]): TurnOk[] {
  return events.filter((event): event is TurnOk => event.type === "turn.ok");
}

describe("full debate run", () => {
  test("3 seats x 2 rounds emits run.start, 9 turn.ok and one run.verdict", async () => {
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: (request, index) =>
        okResult(request, `call-${index}\nAnswer: 4`, {
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
    });

    const orchestrator = new Orchestrator(config(), { transport, sink });
    const result = await orchestrator.run();
    const events = sink.events;

    expect(events).toHaveLength(11);
    expect(events[0]?.type).toBe("run.start");
    expect(events.at(-1)?.type).toBe("run.verdict");
    expect(turnOks(events)).toHaveLength(9);

    // run.start carries the run configuration and contract metadata.
    const start = events[0] as RunStart;
    expect(start.run_id).toBe(RUN_ID);
    expect(start.question).toBe(QUESTION);
    expect(start.mode).toBe("vote");
    expect(start.rounds).toBe(2);
    expect(start.agents).toHaveLength(3);
    expect(start.max_context_chars).toBe(24_000);
    expect(start.template_ver).toBe("du2023-selfrevise-v1");
    expect(start.schema).toBe(2);
    expect(Object.keys(start.agents[0]!).sort()).toEqual([
      "agent_id",
      "display_name",
      "endpoint_alias",
      "model",
      "persona",
    ]);

    // Turn events are emitted in seat order, round by round.
    const expectedIds = [0, 1, 2].flatMap((round) =>
      seats.map((seat) => `${seat.agent_id}-r${round}`),
    );
    expect(turnOks(events).map((event) => event.turn_id)).toEqual(expectedIds);

    for (const turn of turnOks(events)) {
      expect(turn.run_id).toBe(RUN_ID);
      expect(turn.turn_id).toBe(`${turn.agent_id}-r${turn.round}`);
      expect(turn.prompt_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(turn.prompt_chars).toBeGreaterThan(0);
      expect(turn.parsed_answer).toBe("4");
      expect(turn.usage?.total_tokens).toBe(2);
      expect(turn.truncated).toBe(false);
      if (turn.round === 0) {
        expect(turn.seen_turn_ids).toBeNull();
      } else {
        expect(turn.seen_turn_ids).toHaveLength(3);
      }
    }

    const last = events.at(-1) as RunVerdict;
    expect(last.verdict.mode).toBe("vote");
    expect(last.verdict.final_answer).toBe("4");
    expect(last.verdict.vote_breakdown?.votes).toEqual({
      "seat-1": "4",
      "seat-2": "4",
      "seat-3": "4",
    });
    expect(last.verdict.vote_breakdown?.tie).toBe(false);
    expect(last.verdict.tie_broken).toBe(false);
    expect(last.verdict.judge_model).toBeNull();
    expect(last.verdict.sources).toEqual(["seat-1", "seat-2", "seat-3"]);
    expect(result.verdict).toEqual(last.verdict);
  });

  test("seats within a round run concurrently and rounds meet at a barrier", async () => {
    let active = 0;
    let maxActive = 0;
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: async (request, index) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return okResult(request, `call-${index}\nAnswer: 4`);
      },
    });

    await new Orchestrator(config(), { transport, sink }).run();

    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(transport.calls).toHaveLength(9);

    const callAt = (index: number) => transport.calls[index]!;
    // seat-1's round-1 prompt sees the round-0 answers, never its own in-flight turn.
    expect(callAt(3).user).toContain("call-0");
    expect(callAt(3).user).not.toContain("call-3");
    // seat-1's round-2 prompt sees round 1, but not round 0 any more.
    expect(callAt(6).user).toContain("call-3");
    expect(callAt(6).user).not.toContain("call-0");
  });

  test("rounds=0 runs a single independent round", async () => {
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: (request) => okResult(request, "Answer: 4"),
    });

    await new Orchestrator(config({ rounds: 0 }), { transport, sink }).run();

    expect(sink.events).toHaveLength(5); // start + 3 turns + verdict
    expect(turnOks(sink.events)).toHaveLength(3);
    expect(transport.calls).toHaveLength(3);
  });
});

describe("config validation", () => {
  const cases: Array<{ label: string; overrides: Partial<DebateConfig>; message: string }> = [
    {
      label: "one seat",
      overrides: { agents: [makeSeat(1)] },
      message: "between 2 and 6",
    },
    {
      label: "seven seats",
      overrides: {
        agents: [1, 2, 3, 4, 5, 6, 7].map(makeSeat),
      },
      message: "between 2 and 6",
    },
    { label: "too many rounds", overrides: { rounds: 6 }, message: "between 0 and 5" },
    { label: "negative rounds", overrides: { rounds: -1 }, message: "between 0 and 5" },
  ];

  for (const { label, overrides, message } of cases) {
    test(`rejects ${label} before emitting any event`, async () => {
      const sink = new MemoryEventSink();
      const transport = new FakeTransport({
        respond: (request) => okResult(request, "Answer: 4"),
      });

      await expect(
        new Orchestrator(config(overrides), { transport, sink }).run(),
      ).rejects.toThrow(message);
      expect(sink.events).toHaveLength(0);
      expect(transport.calls).toHaveLength(0);
    });
  }
});

describe("synthesis mode", () => {
  test("uses the configured judge once with anonymized agents", async () => {
    const sink = new MemoryEventSink();
    const transport = new FakeTransport({
      respond: (request, index) =>
        request.user.includes("Review the following answers")
          ? okResult(request, "Consensus: 4\nGenuine disagreements: none")
          : okResult(request, `call-${index}\nAnswer: 4`),
    });

    const result = await new Orchestrator(
      config({ rounds: 0, mode: "synthesis", judgeModel: "judge-model" }),
      { transport, sink },
    ).run();

    expect(transport.calls).toHaveLength(4); // 3 debate turns + 1 judge
    const judgeCall = transport.calls[3]!;
    expect(judgeCall.model).toBe("judge-model");
    expect(judgeCall.user).toContain("Agent 1");
    expect(judgeCall.user).toContain("Answer from Agent 3");
    // Judge output is anonymized: display names and model ids never leak in.
    expect(judgeCall.user).not.toContain("Alpha");
    expect(judgeCall.user).not.toContain("model-1");
    expect(judgeCall.user).toContain('"Consensus"');
    expect(judgeCall.user).toContain('"Genuine disagreements"');
    expect(judgeCall.user).toContain("Do not add new arguments.");

    expect(result.verdict.mode).toBe("synthesis");
    expect(result.verdict.judge_model).toBe("judge-model");
    expect(result.verdict.judge_fallback).toBe(false);
    expect(result.verdict.final_answer).toContain("Consensus: 4");
    expect(result.verdict.vote_breakdown).toBeNull();
    expect(result.verdict.sources).toEqual(["seat-1", "seat-2", "seat-3"]);

    const last = sink.events.at(-1);
    expect(last?.type).toBe("run.verdict");
  });
});