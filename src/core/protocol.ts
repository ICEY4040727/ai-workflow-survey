import {
  DEFAULT_MAX_CONTEXT_CHARS,
  type AgentSnapshot,
  type Mode,
  type TurnOk,
} from "./events";

/**
 * Protocol layer (FR-010, gateway.md).
 *
 * Owns the fixed prompt templates, visibility rules and proportional context
 * truncation. Pure except for Web Crypto (SHA-256 of the rendered user
 * message); it never touches the network.
 */

export type AgentSeat = AgentSnapshot;

/** The subset of a completed turn that can be shown to other seats. */
export type VisibleTurn = Pick<
  TurnOk,
  "turn_id" | "agent_id" | "round" | "content"
>;

export type BuildPromptInput = {
  question: string;
  mode: Mode;
  round: number;
  agent: AgentSeat;
  agents: readonly AgentSeat[];
  history: readonly VisibleTurn[];
  /** Defaults to DEFAULT_MAX_CONTEXT_CHARS (24000). */
  maxContextChars?: number;
};

export type BuiltPrompt = {
  system: string;
  user: string;
  /** null at round 0; otherwise self + peers' previous-round turn_ids. */
  seenTurnIds: string[] | null;
  truncated: boolean;
  promptSha256: string;
  /** `user.length` (UTF-16 code units). */
  promptChars: number;
};

export const SYSTEM_PROMPT = "You are a careful, honest reasoning assistant.";

export const MATH_ANSWER_INSTRUCTION =
  "Give your final numeric answer on the last line as 'Answer: <number>'.";

export const REVISION_INSTRUCTION =
  "Carefully review the other answers. If you find a mistake in your own, correct it. If you still believe you're right, explain why and hold your position. Then give your revised answer.";

type PeerContent = { agentId: string; content: string };

function systemPrompt(agent: AgentSeat): string {
  const persona = agent.persona?.trim();
  return persona ? `${SYSTEM_PROMPT}\n${persona}` : SYSTEM_PROMPT;
}

/**
 * Latest successful turn for `agentId` strictly before `round`.
 * Iteration order wins on equal rounds, so a retried turn replaces the original.
 */
function visibleTurnFor(
  history: readonly VisibleTurn[],
  agentId: string,
  round: number,
): VisibleTurn | null {
  let latest: VisibleTurn | null = null;
  for (const turn of history) {
    if (turn.agent_id !== agentId || turn.round >= round) continue;
    if (latest === null || turn.round >= latest.round) latest = turn;
  }
  return latest;
}

function renderRoundZero(question: string, mode: Mode): string {
  return mode === "vote"
    ? `${question}\n\n${MATH_ANSWER_INSTRUCTION}`
    : question;
}

function renderRevision(
  question: string,
  self: string,
  peers: readonly PeerContent[],
  mode: Mode,
): string {
  const blocks = peers
    .map((peer) => `[${peer.agentId}]\n${peer.content}`)
    .join("\n\n");
  const base =
    `Question:\n${question}\n\n` +
    `Your previous answer:\n${self}\n\n` +
    `Other agents' previous answers:\n${blocks}\n\n` +
    REVISION_INSTRUCTION;
  return mode === "vote" ? `${base}\n${MATH_ANSWER_INSTRUCTION}` : base;
}

function fitRoundZero(
  question: string,
  mode: Mode,
  maxChars: number,
): { user: string; truncated: boolean } {
  const rendered = renderRoundZero(question, mode);
  if (rendered.length <= maxChars) {
    return { user: rendered, truncated: false };
  }

  const fixed = renderRoundZero("", mode).length;
  const budget = Math.max(0, maxChars - fixed);
  let user = renderRoundZero(question.slice(0, budget), mode);
  if (user.length > maxChars) user = user.slice(0, maxChars);
  return { user, truncated: true };
}

/**
 * Proportional truncation order (data-model.md): peers share the remaining
 * budget equally, then the seat's own answer, then the question. The template
 * spine and answer instruction always win over content.
 */
function fitRevision(
  question: string,
  self: string,
  peers: readonly PeerContent[],
  mode: Mode,
  maxChars: number,
): { user: string; truncated: boolean } {
  let currentQuestion = question;
  let currentSelf = self;
  let contents = peers.map((peer) => peer.content);

  const render = () =>
    renderRevision(
      currentQuestion,
      currentSelf,
      peers.map((peer, index) => ({
        agentId: peer.agentId,
        content: contents[index]!,
      })),
      mode,
    );

  let user = render();
  if (user.length <= maxChars) return { user, truncated: false };
  let truncated = false;

  if (peers.length > 0) {
    const withoutPeers = renderRevision(
      currentQuestion,
      currentSelf,
      peers.map((peer) => ({ agentId: peer.agentId, content: "" })),
      mode,
    );
    const budget = Math.max(0, maxChars - withoutPeers.length);
    const share = Math.floor(budget / peers.length);
    const next = contents.map((content) =>
      content.length > share ? content.slice(0, share) : content,
    );
    if (next.some((content, index) => content !== contents[index])) {
      truncated = true;
    }
    contents = next;
    user = render();
  }
  if (user.length <= maxChars) return { user, truncated };

  const withoutSelf = renderRevision(
    currentQuestion,
    "",
    peers.map((peer, index) => ({
      agentId: peer.agentId,
      content: contents[index]!,
    })),
    mode,
  );
  const selfBudget = Math.max(0, maxChars - withoutSelf.length);
  if (currentSelf.length > selfBudget) {
    currentSelf = currentSelf.slice(0, selfBudget);
    truncated = true;
    user = render();
  }
  if (user.length <= maxChars) return { user, truncated };

  const withoutQuestion = renderRevision(
    "",
    currentSelf,
    peers.map((peer, index) => ({
      agentId: peer.agentId,
      content: contents[index]!,
    })),
    mode,
  );
  const questionBudget = Math.max(0, maxChars - withoutQuestion.length);
  if (currentQuestion.length > questionBudget) {
    currentQuestion = currentQuestion.slice(0, questionBudget);
    truncated = true;
    user = render();
  }
  if (user.length > maxChars) {
    user = user.slice(0, maxChars);
    truncated = true;
  }
  return { user, truncated };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function buildPrompt(input: BuildPromptInput): Promise<BuiltPrompt> {
  const { question, mode, round, agent, agents, history } = input;
  const maxChars = input.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS;
  const system = systemPrompt(agent);

  const selfTurn =
    round > 0 ? visibleTurnFor(history, agent.agent_id, round) : null;

  let seenTurnIds: string[] | null = null;
  let fitted: { user: string; truncated: boolean };

  if (round === 0 || selfTurn === null) {
    // Round 0, or a seat with no valid previous answer: degrade to the
    // independent template (data-model.md, R0-failed seat rule).
    fitted = fitRoundZero(question, mode, maxChars);
  } else {
    const ids: string[] = [];
    const peers: PeerContent[] = [];
    for (const other of agents) {
      const turn = visibleTurnFor(history, other.agent_id, round);
      if (!turn) continue;
      ids.push(turn.turn_id);
      if (other.agent_id !== agent.agent_id) {
        peers.push({ agentId: other.agent_id, content: turn.content });
      }
    }
    seenTurnIds = ids;
    fitted = fitRevision(question, selfTurn.content, peers, mode, maxChars);
  }

  return {
    system,
    user: fitted.user,
    seenTurnIds,
    truncated: fitted.truncated,
    promptSha256: await sha256Hex(fitted.user),
    promptChars: fitted.user.length,
  };
}