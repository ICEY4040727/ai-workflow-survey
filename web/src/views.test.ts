import { describe, expect, test } from "bun:test";
import type {
  AgentSnapshot,
  DebateEvent,
  RunStart,
  RunVerdict,
  TurnOk,
  Usage,
  Verdict,
} from "../../src/core/events";
import { parseEventLines, serializeEvent } from "../../src/core/events";
import { project } from "./views";

const TS = "2026-11-29T10:00:00.000Z";
const RUN_ID = "20261129-100000Z";

const agents: AgentSnapshot[] = [
  { agent_id: "seat-1", display_name: "Alpha", endpoint_alias: "local", model: "model-a", persona: null },
  { agent_id: "seat-2", display_name: "Beta", endpoint_alias: "local", model: "model-b", persona: null },
  { agent_id: "seat-3", display_name: "Gamma", endpoint_alias: "remote", model: "model-c", persona: "Be skeptical." },
];

function runStart(): RunStart {
  return {
    type: "run.start",
    run_id: RUN_ID,
    ts: TS,
    question: "What is 2 + 2?",
    mode: "vote",
    rounds: 2,
    agents,
    max_context_chars: 24_000,
    template_ver: "du2023-selfrevise-v1",
    schema: 2,
  };
}

function turnOk(agentId: string, round: number): TurnOk {
  return {
    type: "turn.ok",
    run_id: RUN_ID,
    ts: TS,
    turn_id: `${agentId}-r${round}`,
    round,
    agent_id: agentId,
    seen_turn_ids:
      round === 0 ? null : agents.map((agent) => `${agent.agent_id}-r${round - 1}`),
    prompt_sha256: "a".repeat(64),
    prompt_chars: 120,
    content: `${agentId} answer at round ${round}\nAnswer: 4`,
    parsed_answer: "4",
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    latency_ms: 10,
    truncated: false,
  };
}

function verdictEvent(finalAnswer: string, ts: string): RunVerdict {
  const verdict: Verdict = {
    mode: "vote",
    final_answer: finalAnswer,
    vote_breakdown: {
      votes: { "seat-1": "4", "seat-2": "4", "seat-3": "4" },
      abstained: [],
      tie: false,
    },
    judge_model: null,
    judge_fallback: false,
    tie_broken: false,
    early_stop: false,
    sources: ["seat-1", "seat-2", "seat-3"],
  };
  return { type: "run.verdict", run_id: RUN_ID, ts, verdict };
}

function voteVerdict(patch: Partial<Verdict>): Verdict {
  return {
    mode: "vote",
    final_answer: null,
    vote_breakdown: {
      votes: {},
      abstained: [
        { agent_id: "seat-1", reason: "no_parseable_answer" },
        { agent_id: "seat-2", reason: "no_parseable_answer" },
        { agent_id: "seat-3", reason: "no_parseable_answer" },
      ],
      tie: false,
    },
    judge_model: null,
    judge_fallback: false,
    tie_broken: false,
    early_stop: false,
    sources: [],
    ...patch,
  };
}

function synthVerdict(patch: Partial<Verdict>): Verdict {
  return voteVerdict({
    mode: "synthesis",
    final_answer: "## Consensus\nThey agree.\n\n## Genuine disagreements\nThey differ.",
    vote_breakdown: null,
    judge_model: "judge-a",
    judge_fallback: false,
    sources: ["seat-1", "seat-2", "seat-3"],
    ...patch,
  });
}

function fullRun(extra: DebateEvent[] = []): DebateEvent[] {
  const turns = [0, 1, 2].flatMap((round) =>
    agents.map((agent) => turnOk(agent.agent_id, round)),
  );
  return [runStart(), ...turns, ...extra];
}

describe("project", () => {
  test("run.start becomes runMeta with question, mode and rounds", () => {
    const state = project(fullRun([verdictEvent("4", TS)]));
    expect(state.runMeta).not.toBeNull();
    expect(state.runMeta?.runId).toBe(RUN_ID);
    expect(state.runMeta?.startedAt).toBe(TS);
    expect(state.runMeta?.question).toBe("What is 2 + 2?");
    expect(state.runMeta?.mode).toBe("vote");
    expect(state.runMeta?.rounds).toBe(2);
    expect(state.runMeta?.agents).toHaveLength(3);
    expect(state.runMeta?.maxContextChars).toBe(24_000);
    expect(state.runMeta?.templateVer).toBe("du2023-selfrevise-v1");
  });

  test("turn.ok fills a round x seat grid with card content", () => {
    const state = project(fullRun([verdictEvent("4", TS)]));

    expect(state.grid.size).toBe(3);
    for (const round of [0, 1, 2]) {
      const row = state.grid.get(round);
      expect(row?.size).toBe(3);
      for (const agent of agents) {
        const card = row?.get(agent.agent_id);
        expect(card?.type).toBe("ok");
        expect(card?.turnId).toBe(`${agent.agent_id}-r${round}`);
        expect(card?.content).toBe(
          `${agent.agent_id} answer at round ${round}\nAnswer: 4`,
        );
        expect(card?.parsedAnswer).toBe("4");
      }
    }
  });

  test("the last run.verdict wins when the verdict is re-emitted", () => {
    const events = fullRun([
      verdictEvent("4", TS),
      verdictEvent("5", "2026-11-29T10:00:05.000Z"),
    ]);
    const state = project(events);
    expect(state.verdict?.final_answer).toBe("5");
    // The grid is unaffected by verdict rows.
    expect(state.grid.size).toBe(3);
  });

  test("VerdictView vote fields land (bars, abstain, tie) from the last verdict", () => {
    const state = project(
      fullRun([
        {
          type: "run.verdict",
          run_id: RUN_ID,
          ts: TS,
          verdict: voteVerdict({
            final_answer: "4",
            vote_breakdown: {
              votes: { "seat-1": "4", "seat-2": "4", "seat-3": "5" },
              abstained: [{ agent_id: "seat-4", reason: "no_parseable_answer" }],
              tie: false,
            },
            sources: ["seat-1", "seat-2", "seat-3"],
          }),
        },
      ]),
    );
    const v = state.verdictView;
    expect(v).not.toBeNull();
    expect(v?.mode).toBe("vote");
    expect(v?.finalAnswer).toBe("4");
    expect(v?.judgeFallback).toBe(false);
    expect(v?.tieBroken).toBe(false);
    expect(v?.vote?.counts).toEqual({ "4": 2, "5": 1 });
    expect(v?.vote?.totalVotes).toBe(3);
    expect(v?.vote?.abstained).toEqual([
      { agentId: "seat-4", reason: "no_parseable_answer" },
    ]);
    expect(v?.sources).toEqual(["seat-1", "seat-2", "seat-3"]);
  });

  test("VerdictView marks all-abstain and a broken tie", () => {
    const allAbstain = project(
      fullRun([{ type: "run.verdict", run_id: RUN_ID, ts: TS, verdict: voteVerdict({}) }]),
    ).verdictView;
    expect(allAbstain?.allAbstain).toBe(true);
    expect(allAbstain?.finalAnswer).toBeNull();
    expect(allAbstain?.vote?.totalVotes).toBe(0);

    const tie = project(
      fullRun([
        {
          type: "run.verdict",
          run_id: RUN_ID,
          ts: TS,
          verdict: voteVerdict({
            final_answer: "3",
            vote_breakdown: {
              votes: { "seat-1": "3", "seat-2": "3", "seat-3": "7", "seat-4": "7" },
              abstained: [],
              tie: true,
            },
            tie_broken: true,
            sources: ["seat-1", "seat-2", "seat-3", "seat-4"],
          }),
        },
      ]),
    ).verdictView;
    expect(tie?.vote?.tie).toBe(true);
    expect(tie?.tieBroken).toBe(true);
    expect(tie?.finalAnswer).toBe("3");
  });

  test("VerdictView synthesis carries judge model and fallback flag", () => {
    const state = project(
      fullRun([
        {
          type: "run.verdict",
          run_id: RUN_ID,
          ts: TS,
          verdict: synthVerdict({ judge_fallback: true, judge_model: "model-a" }),
        },
      ]),
    );
    const v = state.verdictView;
    expect(v?.mode).toBe("synthesis");
    expect(v?.finalAnswer).toContain("Consensus");
    expect(v?.finalAnswer).toContain("Genuine disagreements");
    expect(v?.judgeModel).toBe("model-a");
    expect(v?.judgeFallback).toBe(true);
    expect(v?.vote).toBeNull();
  });

  test("a re-emitted synthesis verdict replaces the vote verdict view", () => {
    const state = project(
      fullRun([
        { type: "run.verdict", run_id: RUN_ID, ts: TS, verdict: voteVerdict({ final_answer: "4" }) },
        {
          type: "run.verdict",
          run_id: RUN_ID,
          ts: "2026-11-29T10:00:09.000Z",
          verdict: synthVerdict({ judge_fallback: true, judge_model: "model-a" }),
        },
      ]),
    );
    expect(state.verdictView?.mode).toBe("synthesis");
    expect(state.verdictView?.judgeFallback).toBe(true);
    expect(state.verdict?.final_answer).toContain("Consensus");
  });

  test("empty input projects to an empty view", () => {
    const state = project([]);
    expect(state.runMeta).toBeNull();
    expect(state.verdict).toBeNull();
    expect(state.grid.size).toBe(0);
  });

  test("a repeated turn for the same seat and round replaces the card", () => {
    const retried: TurnOk = {
      ...turnOk("seat-2", 1),
      turn_id: "seat-2-r1-retry",
      content: "seat-2 retried\nAnswer: 5",
      parsed_answer: "5",
    };
    const state = project([runStart(), turnOk("seat-2", 1), retried]);
    const row = state.grid.get(1);
    expect(row?.size).toBe(1);
    expect(row?.get("seat-2")?.parsedAnswer).toBe("5");
  });

  test("R0 seenTurnIds is null; R>=1 lists cited turn ids", () => {
    const state = project(fullRun());
    const r0 = state.grid.get(0)?.get("seat-1");
    expect(r0?.seenTurnIds).toBeNull();
    const r1 = state.grid.get(1)?.get("seat-1");
    expect(r1?.seenTurnIds).toEqual([
      "seat-1-r0",
      "seat-2-r0",
      "seat-3-r0",
    ]);
  });

  test("changedPosition is true only when parsedAnswer flips", () => {
    const flipped: TurnOk = {
      ...turnOk("seat-2", 1),
      parsed_answer: "5",
    };
    const state = project([
      runStart(),
      turnOk("seat-2", 0),
      turnOk("seat-2", 1),
      flipped,
    ]);
    const row = state.grid.get(1)!;
    expect(row.get("seat-2")?.changedPosition).toBe(true);
    expect(row.get("seat-1")?.changedPosition ?? null).toBeNull();

    const unchanged = project(fullRun()).grid.get(2)?.get("seat-1");
    expect(unchanged?.changedPosition).toBe(false);
  });

  test("usage and latencyMs land on TurnView", () => {
    const usage: Usage = {
      prompt_tokens: 120,
      completion_tokens: 48,
      total_tokens: 168,
    };
    const state = project([
      runStart(),
      { ...turnOk("seat-1", 0), usage, latency_ms: 850 },
    ]);
    const card = state.grid.get(0)?.get("seat-1");
    expect(card?.usage).toEqual(usage);
    expect(card?.latencyMs).toBe(850);
  });

  test("truncated maps onto TurnView", () => {
    const state = project([
      runStart(),
      { ...turnOk("seat-1", 0), truncated: true },
    ]);
    expect(state.grid.get(0)?.get("seat-1")?.truncated).toBe(true);
  });

  test("turn.error carries errorCode and error text", () => {
    const state = project([
      runStart(),
      {
        type: "turn.error",
        run_id: RUN_ID,
        ts: TS,
        turn_id: "seat-1-r0",
        round: 0,
        agent_id: "seat-1",
        seen_turn_ids: null,
        prompt_sha256: "a".repeat(64),
        prompt_chars: 120,
        error_code: "timeout",
        error: "timeout: exceeded 120s",
        retries: 3,
        dropped: false,
        latency_ms: 120_000,
      },
    ]);
    const card = state.grid.get(0)?.get("seat-1");
    expect(card?.type).toBe("error");
    expect(card?.errorCode).toBe("timeout");
    expect(card?.error).toBe("timeout: exceeded 120s");
    // US4 T047: the retry count performed before giving up is visible.
    expect(card?.retries).toBe(3);
    expect(card?.dropped).toBe(false);
  });

  test("a second consecutive failure surfaces dropped=true on the card", () => {
    const state = project([
      runStart(),
      {
        type: "turn.error",
        run_id: RUN_ID,
        ts: TS,
        turn_id: "seat-2-r0",
        round: 0,
        agent_id: "seat-2",
        seen_turn_ids: null,
        prompt_sha256: "a".repeat(64),
        prompt_chars: 120,
        error_code: "network",
        error: "network: no route to host",
        retries: 3,
        dropped: false,
        latency_ms: null,
      },
      {
        type: "turn.error",
        run_id: RUN_ID,
        ts: TS,
        turn_id: "seat-2-r1",
        round: 1,
        agent_id: "seat-2",
        seen_turn_ids: ["seat-1-r0", "seat-2-r0", "seat-3-r0"],
        prompt_sha256: "a".repeat(64),
        prompt_chars: 120,
        error_code: "network",
        error: "network: gateway unreachable",
        retries: 3,
        dropped: true,
        latency_ms: null,
      },
      // A surviving peer card exists, so the dropped seat is greyed next to
      // living cells (T050 paints it from dropped).
      turnOk("seat-1", 1),
    ]);
    const r0 = state.grid.get(0)?.get("seat-2");
    expect(r0?.dropped).toBe(false);
    const r1 = state.grid.get(1)?.get("seat-2");
    expect(r1?.dropped).toBe(true);
    expect(r1?.retries).toBe(3);
    // Surviving peer is unaffected by the seat's elimination.
    expect(state.grid.get(1)?.get("seat-1")?.type).toBe("ok");
    expect(state.grid.get(1)?.get("seat-1")?.retries).toBeNull();
  });

  test("runMeta.earlyStop follows the terminal verdict's early_stop", () => {
    const normal = project(fullRun([verdictEvent("4", TS)]));
    expect(normal.runMeta?.earlyStop).toBe(false);

    const early = project(
      fullRun([
        {
          type: "run.verdict",
          run_id: RUN_ID,
          ts: TS,
          verdict: voteVerdict({
            final_answer: "4",
            vote_breakdown: {
              votes: { "seat-1": "4" },
              abstained: [{ agent_id: "seat-2", reason: "dropped" }],
              tie: false,
            },
            early_stop: true,
            sources: ["seat-1"],
          }),
        },
      ]),
    );
    expect(early.runMeta?.earlyStop).toBe(true);
    // Both projections of the same fact agree.
    expect(early.verdictView?.earlyStop).toBe(true);
  });

  test("transient retry state never enters the replay projection", () => {
    // US4 T045/T047: retries are delivered on the setOnRetryProgress channel,
    // never as DebateEvents. A seat that only succeeded after retries is
    // therefore byte-identical, event-wise, to a first-try success: exactly one
    // turn.ok, no phantom retry row that could leak into the grid or replay.
    const retriedOk: TurnOk = {
      ...turnOk("seat-1", 0),
      content: "flaky but eventually\nAnswer: 4",
    };
    const straightOk = turnOk("seat-1", 0);

    const retried = project([runStart(), retriedOk, verdictEvent("4", TS)]);
    const straight = project([runStart(), straightOk, verdictEvent("4", TS)]);

    expect(retried.grid.size).toBe(1);
    expect(retried.grid.get(0)?.size).toBe(1);
    const card = retried.grid.get(0)?.get("seat-1");
    expect(card?.type).toBe("ok");
    expect(card?.retries).toBeNull();
    // Only the answer text differs; the card structure is identical.
    expect(card?.turnId).toBe(straight.grid.get(0)?.get("seat-1")?.turnId);
    expect(card?.retries).toBe(straight.grid.get(0)?.get("seat-1")?.retries);
    expect(card?.dropped).toBe(straight.grid.get(0)?.get("seat-1")?.dropped);
  });

  test("replay consistency: project(parse(lines)) deep-equals project(liveEvents)", () => {
    const live = fullRun([verdictEvent("4", TS)]);
    const lines = live.map(serializeEvent).join("\n");
    const replayed = project(parseEventLines(lines));
    const projected = project(live);
    expect(replayed.runMeta).toEqual(projected.runMeta);
    expect(replayed.verdict).toEqual(projected.verdict);
    expect(replayed.grid.size).toBe(projected.grid.size);
    for (const [round, row] of projected.grid) {
      for (const [agentId, card] of row) {
        expect(replayed.grid.get(round)?.get(agentId)).toEqual(card);
      }
    }
  });
});