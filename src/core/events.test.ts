import { describe, expect, test } from "bun:test";
import {
  DebateEvent,
  MemoryEventSink,
  parseEventLine,
  parseEventLines,
  sanitizeEvent,
  serializeEvent,
  type RunStart,
  type TurnError,
  type TurnOk,
  type RunVerdict,
} from "./events";

const TS = "2026-11-29T10:00:00.000Z";
const RUN_ID = "20261129-100000";

const runStart: RunStart = {
  type: "run.start",
  run_id: RUN_ID,
  ts: TS,
  question: "What is 2 + 2?",
  mode: "vote",
  rounds: 2,
  agents: [
    { agent_id: "seat-1", display_name: "Alpha", endpoint_alias: "local", model: "model-a", persona: null },
    { agent_id: "seat-2", display_name: "Beta", endpoint_alias: "remote", model: "model-b", persona: "Skeptic" },
    { agent_id: "seat-3", display_name: "Gamma", endpoint_alias: "local", model: "model-c", persona: null },
  ],
  max_context_chars: 24_000,
  template_ver: "du2023-selfrevise-v1",
  schema: 2,
};

const turnOk: TurnOk = {
  type: "turn.ok",
  run_id: RUN_ID,
  ts: TS,
  turn_id: "seat-1-r0",
  round: 0,
  agent_id: "seat-1",
  seen_turn_ids: null,
  prompt_sha256: "a".repeat(64),
  prompt_chars: 120,
  content: "Answer: 4",
  parsed_answer: "4",
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  latency_ms: 850,
  truncated: false,
};

const turnError: TurnError = {
  type: "turn.error",
  run_id: RUN_ID,
  ts: TS,
  turn_id: "seat-2-r1",
  round: 1,
  agent_id: "seat-2",
  seen_turn_ids: ["seat-1-r0", "seat-2-r0", "seat-3-r0"],
  prompt_sha256: "b".repeat(64),
  prompt_chars: 300,
  error_code: "timeout",
  error: "timeout: request exceeded 120s",
  retries: 3,
  dropped: false,
  latency_ms: 120_000,
};

const runVerdict: RunVerdict = {
  type: "run.verdict",
  run_id: RUN_ID,
  ts: TS,
  verdict: {
    mode: "vote",
    final_answer: "4",
    vote_breakdown: {
      votes: { "seat-1": "4", "seat-2": "4", "seat-3": "5" },
      abstained: [],
      tie: false,
    },
    judge_model: null,
    judge_fallback: false,
    tie_broken: false,
    early_stop: false,
    sources: ["seat-1", "seat-2", "seat-3"],
  },
};

const ALL = [runStart, turnOk, turnError, runVerdict] as const;

describe("DebateEvent schema", () => {
  test("round-trips every variant through one JSONL line", () => {
    for (const event of ALL) {
      const line = serializeEvent(event);
      expect(line.includes("\n")).toBe(false);
      expect(parseEventLine(line)).toEqual(event);
    }
  });

  test("narrows the union by type", () => {
    for (const event of ALL) {
      if (event.type === "turn.ok") {
        expect(typeof event.content).toBe("string");
      } else if (event.type === "turn.error") {
        expect(event.error_code).toBe("timeout");
      } else if (event.type === "run.verdict") {
        expect(event.verdict.mode).toBe("vote");
      } else {
        expect(event.schema).toBe(2);
      }
    }
  });

  test("rejects an unknown event type", () => {
    const raw = JSON.stringify({ type: "run.end", run_id: RUN_ID, ts: TS });
    expect(() => parseEventLine(raw)).toThrow();
  });

  test("rejects schema version drift", () => {
    expect(() => DebateEvent.parse({ ...runStart, schema: 1 })).toThrow();
  });

  test("rejects cancelled in turn.error (cancellation is not a failure event)", () => {
    expect(() => DebateEvent.parse({ ...turnError, error_code: "cancelled" })).toThrow();
  });

  test("rejects a non-ISO timestamp", () => {
    expect(() => DebateEvent.parse({ ...turnOk, ts: "round-0" })).toThrow();
  });

  test("rejects an empty line", () => {
    expect(() => parseEventLine("   ")).toThrow(/empty event line/);
  });
});

describe("secret hygiene", () => {
  test("sanitizeEvent replaces Bearer tokens", () => {
    const leaked: TurnOk = {
      ...turnOk,
      content: "Use Authorization: Bearer sk-abcdefghijklmnop and continue.",
    };
    const clean = sanitizeEvent(leaked);
    expect(clean.type).toBe("turn.ok");
    if (clean.type === "turn.ok") {
      expect(clean.content).toBe("Use Authorization: Bearer *** and continue.");
    }
    expect(serializeEvent(leaked)).not.toContain("sk-abcdefghijklmnop");
  });

  test("sanitizeEvent drops api_key / authorization fields at any depth", () => {
    const leaked = {
      ...turnOk,
      api_key: "sk-1234567890abcdef",
      usage: {
        ...turnOk.usage!,
        authorization: "Bearer sk-1234567890abcdef",
      },
    } as unknown as TurnOk;

    const clean = sanitizeEvent(leaked) as unknown as Record<string, unknown>;
    expect(clean.api_key).toBeUndefined();
    expect(clean.authorization).toBeUndefined();
    expect(clean.usage).not.toHaveProperty("authorization");
    expect(JSON.stringify(clean)).not.toContain("sk-1234567890abcdef");
  });

  test("sanitizeEvent leaves ordinary text untouched", () => {
    const plain: TurnOk = { ...turnOk, content: "The answer is 4. Author: Ada." };
    const clean = sanitizeEvent(plain);
    expect(clean).toEqual(plain);
  });
});

describe("JSONL stream helpers", () => {
  test("parses multiple rows and skips blank lines", () => {
    const rerunVerdict: RunVerdict = {
      ...runVerdict,
      verdict: { ...runVerdict.verdict, final_answer: "5", tie_broken: true },
    };
    const payload = [serializeEvent(runStart), serializeEvent(turnOk), "", serializeEvent(rerunVerdict)]
      .join("\r\n");
    const events = parseEventLines(payload);
    expect(events).toHaveLength(3);
    const verdicts = events.filter((event) => event.type === "run.verdict");
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]?.type === "run.verdict" && verdicts[0].verdict.final_answer).toBe("5");
  });

  test("full 1+9+1 stream round-trips line by line", () => {
    const agents = runStart.agents;
    const stream: DebateEvent[] = [runStart];
    for (let round = 0; round <= 2; round++) {
      for (const agent of agents) {
        stream.push({
          ...turnOk,
          turn_id: `${agent.agent_id}-r${round}`,
          agent_id: agent.agent_id,
          round,
          seen_turn_ids:
            round === 0
              ? null
              : agents.map((peer) => `${peer.agent_id}-r${round - 1}`),
        });
      }
    }
    stream.push(runVerdict);
    expect(stream).toHaveLength(11);

    const lines = stream.map(serializeEvent);
    const parsed = lines.map(parseEventLine);
    expect(parsed).toEqual(stream);
    // Multiple verdicts keep line order; the last one wins downstream.
    const withRerun = [...stream, { ...runVerdict, ts: "2026-11-29T10:00:09.000Z" }];
    const reparsed = parseEventLines(withRerun.map(serializeEvent).join("\n"));
    const verdicts = reparsed.filter((event) => event.type === "run.verdict");
    expect(verdicts).toHaveLength(2);
    expect(verdicts[1]!.ts).toBe("2026-11-29T10:00:09.000Z");
  });

  test("sanitizeEvent leaves no api_key, Authorization or Bearer sk- in any string", () => {
    const poisoned: TurnOk = {
      ...turnOk,
      content: "call me with Authorization: Bearer sk-abcdefghijklmnop",
      prompt_text: "Authorization Bearer sk-1234567890abcdef remains hidden",
    } as TurnOk;
    const clean = serializeEvent(sanitizeEvent(poisoned));
    // FR-011 scrubs the token, not the word "Authorization:" in prose.
    expect(clean).not.toContain("api_key");
    expect(clean).not.toContain("sk-abcdefghijklmnop");
    expect(clean).not.toContain("sk-1234567890abcdef");
    expect(clean).not.toContain("Bearer sk-");
  });

  test("MemoryEventSink collects events in append order", async () => {
    const sink = new MemoryEventSink();
    for (const event of ALL) {
      await sink.append(event);
    }
    expect(sink.events.map((event) => event.type)).toEqual([
      "run.start",
      "turn.ok",
      "turn.error",
      "run.verdict",
    ]);
  });
});