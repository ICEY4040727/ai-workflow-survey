import type { Mode } from "../../src/core/events";

/**
 * UI-only draft types. They deliberately mirror the IPC shapes but use
 * strings for editable fields; App converts them into strict AgentSeat /
 * DebateConfig values exactly once, at Start.
 */

export type AgentDraft = {
  display_name: string;
  endpoint_alias: string;
  model: string;
  persona: string;
};

export type DebateDraft = {
  question: string;
  mode: Mode;
  /** Revision rounds; speaking rounds are 0..rounds. */
  rounds: number;
  agents: AgentDraft[];
  dryRun: boolean;
  /** Optional independent judge; blank falls back to the first seat. */
  judgeModel: string;
  judgeEndpointAlias: string;
};

export function createDefaultDraft(): DebateDraft {
  return {
    question: "",
    mode: "vote",
    rounds: 2,
    agents: [
      { display_name: "Alpha", endpoint_alias: "", model: "", persona: "" },
      { display_name: "Beta", endpoint_alias: "", model: "", persona: "" },
      { display_name: "Gamma", endpoint_alias: "", model: "", persona: "" },
    ],
    dryRun: false,
    judgeModel: "",
    judgeEndpointAlias: "",
  };
}