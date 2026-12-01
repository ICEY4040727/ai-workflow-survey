import { describe, expect, test } from "bun:test";
import { aggregate } from "./aggregator";
import type { AgentSnapshot, TurnOk, Verdict } from "./events";
import { FakeTransport, okResult } from "./transport";

/**
 * T038 — 独立裁判与重裁决（data-model.md Verdict.judge_model / vote_breakdown / sources）。
 *
 * The judge prompt is anonymized (`Agent 1..N`) and asks for the two-section
 * structure ("Consensus" / "Genuine disagreements") without adding new
 * arguments. Unspecified judge falls back to the first alive seat with
 * `judge_fallback=true`; vote mode is always `false`. Rejudge consumes the
 * same terminal `turn.ok` rows — it is `aggregate()` called again — and must
 * not produce new debate requests.
 */

const seats: AgentSnapshot[] = [
  { agent_id: "seat-1", display_name: "Alpha", endpoint_alias: "local", model: "model-a", persona: null },
  { agent_id: "seat-2", display_name: "Beta", endpoint_alias: "local", model: "model-b", persona: null },
  { agent_id: "seat-3", display_name: "Gamma", endpoint_alias: "remote", model: "model-c", persona: null },
];

function turn(agentId: string, content: string, round = 2): TurnOk {
  return {
    type: "turn.ok",
    run_id: "run-synth",
    ts: "2026-11-30T00:00:00.000Z",
    turn_id: `${agentId}-r${round}`,
    round,
    agent_id: agentId,
    seen_turn_ids: null,
    prompt_sha256: "a".repeat(64),
    prompt_chars: 32,
    content,
    parsed_answer: null,
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    latency_ms: 10,
    truncated: false,
  };
}

const terminalTurns = [
  turn("seat-1", "Open-ended prose about cooperation. Answer: 4."),
  turn("seat-2", "A different framing. Answer: 4"),
  turn("seat-3", "I see it another way: the value is 5."),
];

describe("aggregate synthesis (independent judge)", () => {
  test("anonymizes seats as Agent 1..N and asks for the two sections", async () => {
    const transport = new FakeTransport({
      respond: (request) =>
        okResult(request, "## Consensus\nThey agree.\n\n## Genuine disagreements\nSeat 3 differs."),
    });
    const verdict = await aggregate(
      {
        mode: "synthesis",
        question: "Which path should the team take?",
        agents: seats,
        terminalTurns,
      },
      {
        transport,
        judgeModel: "judge-model",
        judgeEndpointAlias: "remote",
      },
    );

    expect(transport.calls).toHaveLength(1);
    const request = transport.calls[0]!;
    expect(request.request_id.startsWith("judge-")).toBe(true);
    expect(request.model).toBe("judge-model");
    expect(request.endpoint_alias).toBe("remote");
    expect(request.user).toContain("Question:\nWhich path should the team take?");
    expect(request.user).toContain("Answer from Agent 1:");
    expect(request.user).toContain("Answer from Agent 2:");
    expect(request.user).toContain("Answer from Agent 3:");
    expect(request.user).not.toContain("seat-1");
    expect(request.user).not.toContain("seat-2");
    expect(request.user).not.toContain("seat-3");
    expect(request.user).not.toContain("Alpha");
    expect(request.user).not.toContain("model-a");
    expect(request.user).toContain("Consensus");
    expect(request.user).toContain("Genuine disagreements");
    expect(request.user).toContain("Do not add new arguments");

    expect(verdict.mode).toBe("synthesis");
    expect(verdict.final_answer).toContain("Consensus");
    expect(verdict.vote_breakdown).toBeNull();
    expect(verdict.judge_model).toBe("judge-model");
    expect(verdict.judge_fallback).toBe(false);
    expect(verdict.tie_broken).toBe(false);
    expect(verdict.sources).toEqual(["seat-1", "seat-2", "seat-3"]);
  });

  test("unspecified judge falls back to the first alive seat", async () => {
    const transport = new FakeTransport({
      respond: (request) => okResult(request, "Consensus: none.\nGenuine disagreements: all."),
    });
    const verdict = await aggregate(
      {
        mode: "synthesis",
        question: "Open question",
        agents: seats,
        terminalTurns,
      },
      { transport }, // no judgeModel
    );

    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.model).toBe("model-a");
    expect(transport.calls[0]?.endpoint_alias).toBe("local");
    expect(verdict.judge_model).toBe("model-a");
    expect(verdict.judge_fallback).toBe(true);
  });

  test("a configured judge never reports fallback; first-alive fallback does", async () => {
    const transport = new FakeTransport({
      respond: (request) => okResult(request, "ok", { model: "served-judge" }),
    });
    // Only seat-2 survived: fallback would use its model, but a configured
    // judge still wins.
    const configured = await aggregate(
      {
        mode: "synthesis",
        question: "Open question",
        agents: seats,
        terminalTurns: [turn("seat-2", "only seat-2 survived")],
      },
      { transport, judgeModel: "judge-model" },
    );
    expect(configured.judge_fallback).toBe(false);
    expect(configured.judge_model).toBe("served-judge");
    expect(transport.calls.at(-1)?.model).toBe("judge-model");

    const fallback = await aggregate(
      {
        mode: "synthesis",
        question: "Open question",
        agents: seats,
        terminalTurns: [turn("seat-2", "only seat-2 survived")],
      },
      { transport: new FakeTransport({ respond: (request) => okResult(request, "ok") }) },
    );
    expect(fallback.judge_fallback).toBe(true);
    expect(fallback.judge_model).toBe("model-b");
  });

  test("rejudge re-aggregates the same terminal turns without new debate requests", async () => {
    // Same terminal turns; a second aggregate() call = rejudge.
    const transport = new FakeTransport({
      respond: (request) =>
        okResult(request, `judge-${request.model}:${request.user.length}`),
    });
    const input = {
      mode: "synthesis" as const,
      question: "Open question",
      agents: seats,
      terminalTurns,
    };
    const deps = { transport, judgeModel: "judge-b" as string | null };

    const first = await aggregate(input, deps);
    const debateCallsAfterFirst = transport.calls.length; // 1 (judge only)
    expect(debateCallsAfterFirst).toBe(1);

    // Switch judge / mode: still only the existing terminal turns.
    const second = await aggregate(input, {
      transport,
      judgeModel: "judge-c",
    });
    // Only one more judge request; zero debate-shaped requests were added.
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls.every((call) => call.request_id.startsWith("judge-"))).toBe(true);
    expect(second.final_answer).not.toBe(first.final_answer);
    expect(second.judge_model).toBe("judge-c");
    expect(second.sources).toEqual(first.sources);
  });

  test("vote verdict never sets judge_fallback even when a judge is configured", async () => {
    const transport = new FakeTransport({
      respond: (request) => okResult(request, "should not be called"),
    });
    const verdict = await aggregate(
      {
        mode: "vote",
        question: "What is 2 + 2?",
        agents: seats,
        terminalTurns,
      },
      { transport, judgeModel: "judge-model" },
    );
    expect(verdict.judge_fallback).toBe(false);
    expect(verdict.judge_model).toBeNull();
    expect(transport.calls).toHaveLength(0);
  });

  test("no terminal turns: vote is all-abstain; synthesis is an empty verdict", async () => {
    const voteVerdict = await aggregate(
      { mode: "vote", question: "q", agents: seats, terminalTurns: [] },
      { transport: new FakeTransport({ respond: (request) => okResult(request, "x") }) },
    );
    expect(voteVerdict.final_answer).toBeNull();
    expect(voteVerdict.vote_breakdown?.abstained).toHaveLength(3);
    expect(voteVerdict.sources).toEqual([]);

    const transport = new FakeTransport({
      respond: (request) => okResult(request, "should not be called"),
    });
    const synthVerdict: Verdict = await aggregate(
      { mode: "synthesis", question: "q", agents: seats, terminalTurns: [] },
      { transport },
    );
    expect(synthVerdict.final_answer).toBeNull();
    expect(synthVerdict.judge_fallback).toBe(true);
    expect(synthVerdict.sources).toEqual([]);
    expect(transport.calls).toHaveLength(0);
  });

  test("a failed judge request throws (does not silently write a verdict)", async () => {
    const transport = new FakeTransport({
      respond: (request) => ({
        ok: false,
        request_id: request.request_id,
        category: "timeout",
        detail: "judge timed out",
        status: null,
      }),
    });
    await expect(
      aggregate(
        { mode: "synthesis", question: "q", agents: seats, terminalTurns },
        { transport, judgeModel: "judge-model" },
      ),
    ).rejects.toThrow(/judge request failed/);
  });
});
