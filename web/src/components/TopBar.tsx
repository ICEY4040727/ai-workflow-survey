/**
 * Top bar (T044 + US4 T052).
 *
 * Live / replay identity lives here, plus the non-blocking self-preference
 * hint. The hint is driven only by `verdict.judge_fallback` — never inferred
 * from `judge_model` — so a replay restores it exactly as it was written.
 *
 * US4 additions: a「停止辩论」button (disabled while not running) that cancels
 * all in-flight requests through the orchestrator, and a non-blocking
 *「活跃代理不足」warning when the run ended early (`runMeta.earlyStop`).
 */

export type TopBarProps = {
  running: boolean;
  replayRunId: string | null;
  runId: string | null;
  judgeFallback: boolean;
  /** True when the run terminated early (<2 active seats). Read from runMeta
   *  so a rejudge (verdict replacement) does not change it (T052). */
  earlyStop: boolean;
  onOpenHistory: () => void;
  onOpenSettings: () => void;
  /** User-initiated stop: cancels in-flight requests, keeps completed events. */
  onStop: () => void;
};

export function TopBar(props: TopBarProps) {
  const {
    running,
    replayRunId,
    runId,
    judgeFallback,
    earlyStop,
    onStop,
  } = props;
  return (
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          DS
        </span>
        <div class="brand-text">
          <h1>Debate Studio</h1>
          <p>Multi-Agent Debate · du2023-selfrevise-v1</p>
        </div>
      </div>
      <div class="topbar-meta">
        {judgeFallback && (
          <span
            class="topbar-fallback"
            title="未指定独立裁判，使用了首个存活席位作答。回放同样按 judge_fallback 字段还原此提示。"
          >
            可能存在自我偏好
          </span>
        )}
        {earlyStop && (
          <span
            class="topbar-warn"
            title="连续两轮失败的席位已被淘汰，活跃席位不足 2 个，辩论根据规则提前终结。"
          >
            活跃代理不足，已提前终局
          </span>
        )}
        {running ? (
          <span class="running-pill">辩论进行中…</span>
        ) : replayRunId ? (
          <span class="topbar-run">回放 {replayRunId}</span>
        ) : runId ? (
          <span class="topbar-run">run {runId}</span>
        ) : (
          <span class="topbar-run topbar-run--muted">尚未运行</span>
        )}
        {running && (
          <button
            type="button"
            class="btn btn--ghost btn--sm topbar-btn topbar-btn--stop"
            onClick={onStop}
          >
            停止辩论
          </button>
        )}
        <button
          type="button"
          class="btn btn--ghost btn--sm topbar-btn"
          disabled={running}
          onClick={props.onOpenHistory}
        >
          历史
        </button>
        <button
          type="button"
          class="btn btn--ghost btn--sm topbar-btn"
          disabled={running}
          onClick={props.onOpenSettings}
        >
          设置
        </button>
      </div>
    </header>
  );
}