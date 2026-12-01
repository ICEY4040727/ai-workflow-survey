import { describe, expect, test } from "bun:test";
import {
  buildPrompt,
  type AgentSeat,
  type VisibleTurn,
} from "./protocol";

const QUESTION = "What is 2 + 2?";
const SYSTEM = "You are a careful, honest reasoning assistant.";
const MATH_HINT =
  "Give your final numeric answer on the last line as 'Answer: <number>'.";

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
    persona: "You are a skeptic.",
  },
  {
    agent_id: "seat-3",
    display_name: "Gamma",
    endpoint_alias: "remote",
    model: "model-c",
    persona: null,
  },
];

function roundZeroHistory(): VisibleTurn[] {
  return [
    { turn_id: "seat-1-r0", agent_id: "seat-1", round: 0, content: "alpha r0" },
    { turn_id: "seat-2-r0", agent_id: "seat-2", round: 0, content: "beta r0" },
    { turn_id: "seat-3-r0", agent_id: "seat-3", round: 0, content: "gamma r0" },
  ];
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

describe("round 0 visibility isolation", () => {
  test("round 0 carries only the original question", async () => {
    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 0,
      agent: seats[0]!,
      agents: seats,
      history: roundZeroHistory(),
    });

    expect(prompt.user).toBe(`${QUESTION}\n\n${MATH_HINT}`);
    expect(prompt.user).not.toContain("Your previous answer");
    expect(prompt.user).not.toContain("Other agents");
    expect(prompt.user).not.toContain("[seat-2]");
    expect(prompt.seenTurnIds).toBeNull();
    expect(prompt.truncated).toBe(false);
    expect(prompt.promptChars).toBe(prompt.user.length);
  });

  test("synthesis mode appends no numeric answer instruction", async () => {
    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "synthesis",
      round: 0,
      agent: seats[0]!,
      agents: seats,
      history: [],
    });

    expect(prompt.user).toBe(QUESTION);
    expect(prompt.user).not.toContain("Answer: <number>");
  });
});

describe("revision rounds (round >= 1)", () => {
  test("seen_turn_ids lists self and peers from the previous round in seat order", async () => {
    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 1,
      agent: seats[1]!,
      agents: seats,
      history: roundZeroHistory(),
    });

    expect(prompt.seenTurnIds).toEqual([
      "seat-1-r0",
      "seat-2-r0",
      "seat-3-r0",
    ]);
  });

  test("revision prompt carries self and peer answers in configured order", async () => {
    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 1,
      agent: seats[1]!,
      agents: seats,
      history: roundZeroHistory(),
    });

    expect(prompt.user).toContain(`Question:\n${QUESTION}`);
    expect(prompt.user).toContain("Your previous answer:\nbeta r0");
    expect(prompt.user).toContain("[seat-1]\nalpha r0");
    expect(prompt.user).toContain("[seat-3]\ngamma r0");
    // The speaking seat is never listed among "other agents".
    expect(prompt.user).not.toContain("[seat-2]\n");
    // Peers follow the seat configuration order; no shuffling.
    expect(prompt.user.indexOf("[seat-1]")).toBeLessThan(
      prompt.user.indexOf("[seat-3]"),
    );
    expect(prompt.user).toContain("Carefully review the other answers.");
    expect(prompt.user.endsWith(`\n${MATH_HINT}`)).toBe(true);
  });

  test("only the latest previous round is visible, never older rounds", async () => {
    const history: VisibleTurn[] = [
      ...roundZeroHistory(),
      { turn_id: "seat-1-r1", agent_id: "seat-1", round: 1, content: "alpha r1" },
      { turn_id: "seat-2-r1", agent_id: "seat-2", round: 1, content: "beta r1" },
      { turn_id: "seat-3-r1", agent_id: "seat-3", round: 1, content: "gamma r1" },
    ];

    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 2,
      agent: seats[0]!,
      agents: seats,
      history,
    });

    expect(prompt.seenTurnIds).toEqual([
      "seat-1-r1",
      "seat-2-r1",
      "seat-3-r1",
    ]);
    expect(prompt.user).toContain("Your previous answer:\nalpha r1");
    expect(prompt.user).toContain("[seat-2]\nbeta r1");
    expect(prompt.user).toContain("[seat-3]\ngamma r1");
    expect(prompt.user).not.toContain("alpha r0");
    expect(prompt.user).not.toContain("beta r0");
  });
});

describe("system prompt", () => {
  test("persona is appended to the fixed system prompt", async () => {
    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 0,
      agent: seats[1]!,
      agents: seats,
      history: [],
    });

    expect(prompt.system).toBe(`${SYSTEM}\nYou are a skeptic.`);
  });

  test("no persona keeps the fixed system prompt alone", async () => {
    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 0,
      agent: seats[0]!,
      agents: seats,
      history: [],
    });

    expect(prompt.system).toBe(SYSTEM);
  });
});

describe("context truncation", () => {
  test("peer answers are truncated proportionally to max_context_chars", async () => {
    const longPeers: VisibleTurn[] = roundZeroHistory().map((turn) =>
      turn.agent_id === "seat-1"
        ? { ...turn, content: "self answer" }
        : { ...turn, content: "x".repeat(200) },
    );

    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 1,
      agent: seats[0]!,
      agents: seats,
      history: longPeers,
      maxContextChars: 500,
    });

    expect(prompt.user.length).toBeLessThanOrEqual(500);
    expect(prompt.truncated).toBe(true);
    expect(prompt.user).toContain("x".repeat(20));
    expect(prompt.user).not.toContain("x".repeat(200));
    expect(prompt.promptChars).toBe(prompt.user.length);
  });

  test("short prompts are not marked truncated", async () => {
    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 1,
      agent: seats[0]!,
      agents: seats,
      history: roundZeroHistory(),
      maxContextChars: 24_000,
    });

    expect(prompt.truncated).toBe(false);
  });
});

describe("prompt fingerprint", () => {
  test("prompt_sha256 and prompt_chars are recomputable from the user message", async () => {
    const prompt = await buildPrompt({
      question: QUESTION,
      mode: "vote",
      round: 1,
      agent: seats[2]!,
      agents: seats,
      history: roundZeroHistory(),
    });

    expect(prompt.promptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(prompt.promptSha256).toBe(await sha256Hex(prompt.user));
    expect(prompt.promptChars).toBe(prompt.user.length);
  });
});