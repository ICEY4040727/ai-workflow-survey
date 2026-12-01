import { describe, expect, test } from "bun:test";
import {
  aggregate,
  compareVoteKeys,
  parseVoteAnswer,
} from "./aggregator";
import type { AgentSnapshot, TurnOk, Verdict } from "./events";
import { FakeTransport } from "./transport";

/**
 * T037 — 抽票与平票（data-model.md VoteBreakdown.votes / abstained / tie）。
 *
 * Only the last non-empty line is considered; thousands separators and a
 * trailing period are stripped; the value is canonicalized through Number so
 * `04` and `4.0` vote identically. Unparseable terminal answers abstain
 * (`no_parseable_answer`); a missing terminal turn abstains
 * (`no_terminal_turn`). All-abstain never invents a result. Ties follow the
 * pre-registered rule: smaller normalized number, then lexicographic.
 */

const seats: AgentSnapshot[] = [
  { agent_id: "seat-1", display_name: "Alpha", endpoint_alias: "local", model: "model-a", persona: null },
  { agent_id: "seat-2", display_name: "Beta", endpoint_alias: "local", model: "model-b", persona: null },
  { agent_id: "seat-3", display_name: "Gamma", endpoint_alias: "remote", model: "model-c", persona: null },
];

/** Extra seats only used by the 2–2 tie tests. */
const extraSeats: AgentSnapshot[] = [
  { agent_id: "seat-4", display_name: "Delta", endpoint_alias: "remote", model: "model-d", persona: null },
];

/** Vote mode must never dial the transport — even if a judge is configured. */
const unusedTransport = new FakeTransport({
  respond: (request) => {
    throw new Error(`vote mode must not call the transport: ${request.request_id}`);
  },
});

function turn(agentId: string, content: string, round = 2): TurnOk {
  return {
    type: "turn.ok",
    run_id: "run-parse",
    ts: "2026-11-30T00:00:00.000Z",
    turn_id: `${agentId}-r${round}`,
    round,
    agent_id: agentId,
    seen_turn_ids: null,
    prompt_sha256: "a".repeat(64),
    prompt_chars: 32,
    content,
    parsed_answer: parseVoteAnswer(content),
    usage: null,
    latency_ms: 0,
    truncated: false,
  };
}

async function voteFrom(
  contents: Record<string, string>,
  options: { missing?: string[]; seats?: AgentSnapshot[] } = {},
): Promise<Verdict> {
  const missing = new Set(options.missing ?? []);
  const roster = options.seats ?? seats;
  const terminalTurns = Object.entries(contents)
    .filter(([agentId]) => !missing.has(agentId))
    .map(([agentId, content]) => turn(agentId, content));
  return aggregate(
    {
      mode: "vote",
      question: "What is 2 + 2?",
      agents: roster,
      terminalTurns,
    },
    { transport: unusedTransport },
  );
}

describe("parseVoteAnswer", () => {
  test("reads the last non-empty line and trims it", () => {
    expect(parseVoteAnswer("thinking...\n\nAnswer: 4\n\n")).toBe("4");
    expect(parseVoteAnswer("  Answer:   4  ")).toBe("4");
    expect(parseVoteAnswer("first\nsecond\nAnswer: 7")).toBe("7");
  });

  test("accepts `Answer: 4.` with the optional trailing period", () => {
    expect(parseVoteAnswer("Answer: 4.")).toBe("4");
    expect(parseVoteAnswer("Answer: 4")).toBe("4");
  });

  test("strips thousands separators", () => {
    expect(parseVoteAnswer("Answer: 1,234")).toBe("1234");
    expect(parseVoteAnswer("Answer: 1,234.56")).toBe("1234.56");
    expect(parseVoteAnswer("Answer: -1,234.56.")).toBe("-1234.56");
  });

  test("accepts \\boxed{} and $\\boxed{}$", () => {
    expect(parseVoteAnswer("\\boxed{4}")).toBe("4");
    expect(parseVoteAnswer("$\\boxed{4}$")).toBe("4");
    expect(parseVoteAnswer("\\boxed{1,234}")).toBe("1234");
    expect(parseVoteAnswer("$\\boxed{-42}$")).toBe("-42");
  });

  test("canonicalizes through Number (04 and 4.0 vote as 4)", () => {
    expect(parseVoteAnswer("Answer: 04")).toBe("4");
    expect(parseVoteAnswer("Answer: 4.0")).toBe("4");
    expect(parseVoteAnswer("Answer: 4.500")).toBe("4.5");
  });

  test("returns null for prose, empty content, or a non-numeric answer", () => {
    expect(parseVoteAnswer("The answer is four.")).toBeNull();
    expect(parseVoteAnswer("")).toBeNull();
    expect(parseVoteAnswer("Answer: four")).toBeNull();
    expect(parseVoteAnswer("answer: 4")).toBeNull(); // contract is case-sensitive `Answer:`
    expect(parseVoteAnswer("\\boxed{not-a-number}")).toBeNull();
    expect(parseVoteAnswer("Answer: 4\nThe answer is 4")).toBeNull(); // last line wins
  });
})

describe("compareVoteKeys (pre-registered tie order)", () => {
  test("compares numerically, not lexicographically", () => {
    expect(compareVoteKeys("4", "10")).toBeLessThan(0);
    expect(compareVoteKeys("10", "4")).toBeGreaterThan(0);
    expect(compareVoteKeys("-5", "3")).toBeLessThan(0);
    expect(compareVoteKeys("4", "4")).toBe(0);
  });

  test("falls back to lexicographic order for non-numeric keys", () => {
    expect(compareVoteKeys("apple", "apricot")).toBeLessThan(0);
    expect(compareVoteKeys("b", "a")).toBeGreaterThan(0);
  });
});

describe("aggregateVote (US3 independent test)", () => {
  test("`Answer: 4.` and `$\\boxed{4}$` merge; prose abstains; majority is 4", async () => {
    const verdict = await voteFrom({
      "seat-1": "I computed it.\nAnswer: 4.",
      "seat-2": "Same value.\n$\\boxed{4}$",
      "seat-3": "The answer is four, but I forgot the format.",
    });

    expect(verdict.mode).toBe("vote");
    expect(verdict.final_answer).toBe("4");
    expect(verdict.vote_breakdown?.votes).toEqual({
      "seat-1": "4",
      "seat-2": "4",
    });
    expect(verdict.vote_breakdown?.abstained).toEqual([
      { agent_id: "seat-3", reason: "no_parseable_answer" },
    ]);
    expect(verdict.vote_breakdown?.tie).toBe(false);
    expect(verdict.tie_broken).toBe(false);
    // vote 模式恒无裁判回退（data-model.md Verdict.judge_fallback）
    expect(verdict.judge_fallback).toBe(false);
    expect(verdict.judge_model).toBeNull();
    expect(verdict.sources).toEqual(["seat-1", "seat-2", "seat-3"]);
  });

  test("a missing terminal turn abstains with no_terminal_turn", async () => {
    const verdict = await voteFrom(
      { "seat-1": "Answer: 4", "seat-2": "Answer: 4" },
      { missing: ["seat-3"] },
    );
    expect(verdict.vote_breakdown?.votes).toEqual({
      "seat-1": "4",
      "seat-2": "4",
    });
    expect(verdict.vote_breakdown?.abstained).toEqual([
      { agent_id: "seat-3", reason: "no_terminal_turn" },
    ]);
    expect(verdict.final_answer).toBe("4");
    expect(verdict.sources).toEqual(["seat-1", "seat-2"]);
  });

  test("all-abstain does not silently produce a result", async () => {
    const verdict = await voteFrom({
      "seat-1": "I think it is four.",
      "seat-2": "No format today.",
      "seat-3": "…",
    });
    expect(verdict.final_answer).toBeNull();
    expect(verdict.vote_breakdown?.votes).toEqual({});
    expect(verdict.vote_breakdown?.abstained).toHaveLength(3);
    expect(verdict.vote_breakdown?.tie).toBe(false);
    expect(verdict.tie_broken).toBe(false);
  });

  test("2–2 tie breaks to the smaller normalized number", async () => {
    const verdict = await voteFrom(
      {
        "seat-1": "Answer: 10",
        "seat-2": "Answer: 10",
        "seat-3": "Answer: 3",
        "seat-4": "Answer: 3",
      },
      { seats: [...seats, ...extraSeats] },
    );
    expect(verdict.vote_breakdown?.tie).toBe(true);
    expect(verdict.tie_broken).toBe(true);
    expect(verdict.final_answer).toBe("3");
  });

  test("negative numbers sort before positives on a tie", async () => {
    const verdict = await voteFrom(
      {
        "seat-1": "Answer: -5",
        "seat-2": "Answer: -5",
        "seat-3": "Answer: 3",
        "seat-4": "Answer: 3",
      },
      { seats: [...seats, ...extraSeats] },
    );
    expect(verdict.tie_broken).toBe(true);
    expect(verdict.final_answer).toBe("-5");
  });

  test("equivalent spellings of the same value count as one key", async () => {
    const verdict = await voteFrom({
      "seat-1": "Answer: 1,234",
      "seat-2": "Answer: 1234",
      "seat-3": "Answer: 4",
    });
    expect(verdict.vote_breakdown?.votes).toEqual({
      "seat-1": "1234",
      "seat-2": "1234",
      "seat-3": "4",
    });
    expect(verdict.final_answer).toBe("1234");
    expect(verdict.vote_breakdown?.tie).toBe(false);
  });

  test("a single valid vote wins even with abstentions", async () => {
    const verdict = await voteFrom(
      { "seat-2": "Answer: 9" },
      { missing: ["seat-1", "seat-3"] },
    );
    expect(verdict.final_answer).toBe("9");
    expect(verdict.vote_breakdown?.abstained).toHaveLength(2);
    expect(verdict.tie_broken).toBe(false);
  });

  test("vote mode never calls the transport", async () => {
    await voteFrom({
      "seat-1": "Answer: 4",
      "seat-2": "Answer: 4",
      "seat-3": "Answer: 4",
    });
    expect(unusedTransport.calls).toHaveLength(0);
  });
});
