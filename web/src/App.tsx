import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { DebateEvent, EventSink } from "../../src/core/events";
import { DebateEvent as DebateEventSchema } from "../../src/core/events";
import {
  Orchestrator,
  type DebateConfig,
  type RejudgeInput,
  type RetryProgress,
} from "../../src/core/orchestrator";
import type { AgentSeat } from "../../src/core/protocol";
import { Canvas } from "./components/Canvas";
import { ConfigPanel } from "./components/ConfigPanel";
import { DryRun } from "./components/DryRun";
import { HistoryPanel } from "./components/HistoryPanel";
import { Inspector } from "./components/Inspector";
import { SettingsDialog } from "./components/SettingsDialog";
import { TopBar } from "./components/TopBar";
import { VerdictPanel } from "./components/VerdictPanel";
import { createDefaultDraft, type AgentDraft, type DebateDraft } from "./appTypes";
import { project, type ViewState } from "./views";
import {
  TauriTransport,
  appendEvent,
  beginRun,
  deleteEndpoint,
  getSettings,
  listEndpoints,
  saveEndpoint,
  type EndpointMeta,
  type SaveEndpointInput,
  type Settings,
} from "./tauriTransport";

/**
 * Application shell (T026 / T036).
 *
 * Live runs and replays share one `project()` path: the canvas, inspector and
 * verdict panel never know which source the events came from (FR-006).
 * Start pushes `run.start` through `begin_run` (which creates the JSONL file),
 * then the orchestrator emits every later row through `append_event`.
 */

function makeRunId(date = new Date()): string {
  const iso = date.toISOString();
  // Millisecond precision keeps `begin_run`'s create_new from colliding when a
  // run is restarted within the same second.
  return `${iso.slice(0, 10).replace(/-/g, "")}-${iso
    .slice(11, 19)
    .replace(/:/g, "")}${iso.slice(20, 23)}Z`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function byAlias(left: EndpointMeta, right: EndpointMeta): number {
  return left.alias.localeCompare(right.alias);
}

function upsertEndpoint(
  endpoints: EndpointMeta[],
  saved: EndpointMeta,
): EndpointMeta[] {
  return [...endpoints.filter((item) => item.alias !== saved.alias), saved].sort(
    byAlias,
  );
}

function disabledReasonFor(
  draft: DebateDraft,
  endpoints: EndpointMeta[],
): string | null {
  if (draft.agents.length < 2) return "至少需要 2 个席位。";
  if (draft.dryRun) return null;
  if (endpoints.length === 0) return "请先保存至少一个端点。";
  if (draft.question.trim() === "") return "请先输入要辩论的问题。";
  if (draft.agents.some((agent) => agent.endpoint_alias === "")) {
    return "每个席位都需要选择端点。";
  }
  if (draft.agents.some((agent) => agent.model.trim() === "")) {
    return "每个席位都需要填写模型 ID。";
  }
  return null;
}

export function App() {
  const [draft, setDraft] = useState<DebateDraft>(createDefaultDraft);
  const [endpoints, setEndpoints] = useState<EndpointMeta[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [view, setView] = useState<ViewState>(() => project([]));
  const [running, setRunning] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Turn currently shown in the Inspector (`turn_id`). */
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  /** Set once a replay is on the canvas; a new live run clears it. */
  const [replayRunId, setReplayRunId] = useState<string | null>(null);

  const eventsRef = useRef<DebateEvent[]>([]);
  const runningRef = useRef(false);
  /** Completed-run instance kept so 重新综合 only re-aggregates (T044). */
  const orchestratorRef = useRef<Orchestrator | null>(null);
  /** True while a rejudge is in flight (rejudge buttons disabled). */
  const [rejudging, setRejudging] = useState(false);
  /** Transient retry badge per grid cell, keyed by turn_id (US4 T050). */
  const [retryProgress, setRetryProgress] = useState<Record<string, RetryProgress>>({});
  /** True while a single-point retry is in flight (debounces the button). */
  const [canRetry, setCanRetry] = useState(true);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [loadedEndpoints, loadedSettings] = await Promise.all([
          listEndpoints(),
          getSettings().catch(() => null),
        ]);
        if (!active) return;
        setEndpoints(loadedEndpoints.sort(byAlias));
        if (loadedSettings) setSettings(loadedSettings);
        const first = loadedEndpoints[0];
        if (first) {
          setDraft((previous) => ({
            ...previous,
            agents: previous.agents.map((agent) =>
              agent.endpoint_alias === ""
                ? { ...agent, endpoint_alias: first.alias }
                : agent,
            ),
          }));
        }
      } catch (error) {
        if (active) {
          setBanner(`无法读取端点列表：${errorMessage(error)}`);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const changeDraft = (patch: Partial<DebateDraft>) =>
    setDraft((previous) => ({ ...previous, ...patch }));

  // Functional updater so concurrent agent edits (autofill fires several
  // input events in one tick) compose instead of clobbering each other.
  const updateAgents = (update: (previous: AgentDraft[]) => AgentDraft[]) =>
    setDraft((previous) => ({ ...previous, agents: update(previous.agents) }));

  const handleSaveEndpoint = async (input: SaveEndpointInput) => {
    const saved = await saveEndpoint(input);
    setEndpoints((previous) => upsertEndpoint(previous, saved));
    setDraft((previous) => ({
      ...previous,
      agents: previous.agents.map((agent) =>
        agent.endpoint_alias === ""
          ? { ...agent, endpoint_alias: saved.alias }
          : agent,
      ),
    }));
  };

  const handleDeleteEndpoint = async (alias: string) => {
    await deleteEndpoint(alias);
    const remaining = (await listEndpoints()).sort(byAlias);
    setEndpoints(remaining);
    const fallback = remaining[0]?.alias ?? "";
    setDraft((previous) => ({
      ...previous,
      agents: previous.agents.map((agent) =>
        agent.endpoint_alias === alias
          ? { ...agent, endpoint_alias: fallback }
          : agent,
      ),
      judgeEndpointAlias:
        previous.judgeEndpointAlias === alias
          ? ""
          : previous.judgeEndpointAlias,
    }));
  };

  const applyEvents = (events: readonly DebateEvent[]) => {
    eventsRef.current = [...events];
    setView(project(events));
  };

  const handleReplayEvents = (rawEvents: unknown[], runId: string) => {
    // open_replay returns raw JSON; validate through the same zod schema the
    // writer used, so a drifted file fails loudly instead of rendering junk.
    const events: DebateEvent[] = [];
    for (const raw of rawEvents) {
      events.push(DebateEventSchema.parse(raw));
    }
    applyEvents(events);
    setReplayRunId(runId);
    setSelectedTurnId(null);
    setRetryProgress({});
    setHistoryOpen(false);
    setBanner(null);
  };

  const handleSelectTurn = (turnId: string) => {
    setSelectedTurnId((previous) => (previous === turnId ? null : turnId));
  };

  const selected = useMemo(() => {
    if (selectedTurnId === null) return null;
    for (const row of view.grid.values()) {
      for (const [agentId, turn] of row) {
        if (turn.turnId === selectedTurnId) {
          const agent = view.runMeta?.agents.find(
            (item) => item.agent_id === agentId,
          );
          if (agent) return { turn, agent };
        }
      }
    }
    return null;
  }, [selectedTurnId, view]);

  const citedTurnIds = useMemo(() => {
    if (selected === null) return [];
    return selected.turn.seenTurnIds ?? [];
  }, [selected]);

  const runDebate = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setBanner(null);
    setSelectedTurnId(null);
    setReplayRunId(null);
    setRetryProgress({});

    const agents: AgentSeat[] = draft.agents.map((agent, index) => ({
      agent_id: `seat-${index + 1}`,
      display_name: agent.display_name.trim() || `Seat ${index + 1}`,
      endpoint_alias: agent.endpoint_alias,
      model: agent.model.trim(),
      persona: agent.persona.trim() === "" ? null : agent.persona.trim(),
    }));

    const runId = makeRunId();
    const config: DebateConfig = {
      run_id: runId,
      question: draft.question.trim(),
      mode: draft.mode,
      rounds: draft.rounds,
      agents,
      judgeModel:
        draft.mode === "synthesis" && draft.judgeModel.trim() !== ""
          ? draft.judgeModel.trim()
          : null,
      judgeEndpointAlias:
        draft.mode === "synthesis" && draft.judgeEndpointAlias !== ""
          ? draft.judgeEndpointAlias
          : undefined,
      saveFullPrompt: settings?.save_full_prompt === true,
    };

    applyEvents([]);

    const sink: EventSink = {
      append: async (event) => {
        const next = [...eventsRef.current, event];
        eventsRef.current = next;
        // Local-first: the canvas refreshes before the row is persisted.
        setView(project(next));
        // A settled turn is the end of any retry: clear the transient badge
        // for that cell, whether the full run retried it or retryTurn did.
        if (event.type === "turn.ok" || event.type === "turn.error") {
          setRetryProgress((previous) => {
            if (!(event.turn_id in previous)) return previous;
            const nextMap = { ...previous };
            delete nextMap[event.turn_id];
            return nextMap;
          });
        }
        try {
          if (event.type === "run.start") {
            await beginRun(event.run_id, event);
          } else {
            await appendEvent(event.run_id, event);
          }
        } catch (error) {
          throw new Error(
            `事件落盘失败（${event.type}）：${errorMessage(error)}`,
          );
        }
      },
    };

    const orchestrator = new Orchestrator(config, {
      transport: new TauriTransport(),
      sink,
    });
    orchestratorRef.current = orchestrator;
    // Transient retry badge channel: never an event, so replays and live
    // pushes still project identically (US4 T045/T050).
    orchestrator.setOnRetryProgress((progress) => {
      setRetryProgress((previous) => ({
        ...previous,
        [progress.turnId]: progress,
      }));
    });
    try {
      await orchestrator.run();
    } catch (error) {
      // A user stop surfaces as a cancelled-run abort; that is the expected
      // outcome, not a failure, so no error banner.
      if (!orchestrator.wasStopped) {
        setBanner(`运行失败：${errorMessage(error)}`);
      }
    } finally {
      runningRef.current = false;
      setRunning(false);
      setCanRetry(true);
    }
  };

  const handlePrimaryAction = () => {
    if (runningRef.current) return;
    if (draft.dryRun) {
      setDryRunOpen(true);
      return;
    }
    void runDebate();
  };

  /**
   * Mode switch / 重新综合 (T041 + T044): re-aggregate the stored terminal
   * turns only. Live runs carry the Orchestrator instance; a replay has no
   * such state, so this throws and VerdictPanel shows the reason inline.
   */
  const handleRejudge = (input: RejudgeInput) => {
    const orchestrator = orchestratorRef.current;
    if (!orchestrator) {
      throw new Error("回放会话无法重裁决：没有已运行辩论的终轮状态。");
    }
    setRejudging(true);
    void (async () => {
      try {
        await orchestrator.rejudge(input);
      } catch (error) {
        setBanner(`重裁决失败：${errorMessage(error)}`);
      } finally {
        setRejudging(false);
      }
    })();
  };

  /**
   * Single-point retry (US4 T048/T050): re-fire one failed seat only. The badge
   * appears via setOnRetryProgress; a fresh turn.ok/turn.error from the
   * orchestrator clears it through the sink. Buttons are debounced by canRetry.
   */
  const handleRetryTurn = (turnId: string) => {
    const orchestrator = orchestratorRef.current;
    if (!orchestrator || !canRetry) return;
    setCanRetry(false);
    void (async () => {
      try {
        await orchestrator.retryTurn(turnId);
      } catch (error) {
        setBanner(`重试失败：${errorMessage(error)}`);
      } finally {
        setCanRetry(true);
      }
    })();
  };

  /** User stop (US4 T052): cancel in-flight requests, keep completed events. */
  const handleStop = () => {
    if (!runningRef.current || !orchestratorRef.current) return;
    orchestratorRef.current.stop();
  };

  const topRunId = replayRunId ?? view.runMeta?.runId ?? null;

  return (
    <div class="app">
      <TopBar
        running={running}
        replayRunId={replayRunId}
        runId={view.runMeta?.runId ?? null}
        judgeFallback={view.verdictView?.judgeFallback ?? false}
        earlyStop={view.runMeta?.earlyStop ?? false}
        onOpenHistory={() => setHistoryOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onStop={handleStop}
      />

      {banner && (
        <div class="banner" role="alert">
          {banner}
        </div>
      )}

      <main class="workspace">
        <ConfigPanel
          draft={draft}
          endpoints={endpoints}
          running={running}
          disabledReason={disabledReasonFor(draft, endpoints)}
          onDraftChange={changeDraft}
          onAgentsUpdate={updateAgents}
          onSaveEndpoint={handleSaveEndpoint}
          onDeleteEndpoint={handleDeleteEndpoint}
          onPrimaryAction={handlePrimaryAction}
        />
        <Canvas
          view={view}
          running={running}
          retryProgress={retryProgress}
          canRetry={canRetry}
          selectedTurnId={selectedTurnId}
          citedTurnIds={citedTurnIds}
          onSelectTurn={handleSelectTurn}
          onRetryTurn={handleRetryTurn}
        />
        <VerdictPanel
          view={view}
          endpoints={endpoints}
          busy={rejudging}
          onRejudge={handleRejudge}
        />
      </main>

      {selected && (
        <Inspector
          turn={selected.turn}
          agent={selected.agent}
          agents={view.runMeta?.agents ?? []}
          onSelectTurn={handleSelectTurn}
          onClose={() => setSelectedTurnId(null)}
        />
      )}

      {dryRunOpen && (
        <DryRun draft={draft} onClose={() => setDryRunOpen(false)} />
      )}

      {historyOpen && (
        <HistoryPanel
          activeRunId={topRunId}
          onClose={() => setHistoryOpen(false)}
          onReplayEvents={handleReplayEvents}
          onError={setBanner}
        />
      )}

      {settingsOpen && settings && (
        <SettingsDialog
          settings={settings}
          onClose={() => setSettingsOpen(false)}
          onSaved={(next) => {
            setSettings(next);
            setSettingsOpen(false);
          }}
          onError={setBanner}
        />
      )}
    </div>
  );
}
