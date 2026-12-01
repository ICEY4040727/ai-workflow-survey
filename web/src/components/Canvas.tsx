import { Fragment } from "preact";
import type { AgentSnapshot } from "../../../src/core/events";
import type { RetryProgress } from "../../../src/core/orchestrator";
import type { TurnView, ViewState } from "../views";

/**
 * Round x seat matrix (T023 / T036, US4 T050).
 *
 * Renders purely from `ViewState`; a live push and a replay row produce
 * identical cards. Clicking a card selects it for the Inspector; cards cited
 * by the selected turn are highlighted.
 *
 * US4 additions — all painted from read-only inputs, never fabricated here:
 * - error cards are red with the retry count, and get a「单点重试」button unless
 *   dropped ("已淘汰", greyed).
 * - the「重试 1/3」badge is transient UI driven by `retryProgress[turnId]`,
 *   delivered over the retry-progress channel (never a DebateEvent), so it
 *   disappears the moment the turn settles.
 */

function TurnCard({
  agent,
  turn,
  running,
  retry,
  selected,
  cited,
  canRetry,
  onSelect,
  onRetry,
}: {
  agent: AgentSnapshot;
  turn: TurnView | undefined;
  running: boolean;
  /** Transient retry badge for this cell; null when not retrying (T050). */
  retry: RetryProgress | null;
  selected: boolean;
  cited: boolean;
  /** True when the user may retry this (non-dropped) failed turn. */
  canRetry: boolean;
  onSelect: (turnId: string) => void;
  onRetry: () => void;
}) {
  if (!turn) {
    return (
      <div class="turn-card turn-card--pending">
        <span class="turn-agent">{agent.display_name}</span>
        <span class="turn-pending">{running ? "等待发言…" : "无记录"}</span>
      </div>
    );
  }

  const classes = ["turn-card"];
  if (turn.type === "error") classes.push("turn-card--error");
  if (turn.type === "error" && turn.dropped) classes.push("turn-card--dropped");
  if (selected) classes.push("turn-card--selected");
  if (cited) classes.push("turn-card--cited");

  if (turn.type === "error") {
    return (
      <article
        class={classes.join(" ")}
        role="button"
        tabindex={0}
        data-turn-id={turn.turnId}
        onClick={() => onSelect(turn.turnId)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect(turn.turnId);
          }
        }}
      >
        <header class="turn-card__head">
          <span class="turn-agent">{agent.display_name}</span>
          <span class="turn-tag turn-tag--error">
            {turn.errorCode ?? "error"}
          </span>
        </header>
        {retry && (
          <span class="turn-tag turn-tag--retry">
            重试 {retry.attempt}/{retry.maxAttempts}
          </span>
        )}
        <p class="turn-error">{turn.error ?? "请求失败"}</p>
        <footer class="turn-card__foot">
          {turn.dropped && (
            <span class="turn-tag turn-tag--dropped">已淘汰</span>
          )}
          {!turn.dropped && turn.retries !== null && (
            <span class="turn-tag turn-tag--retry-count">
              已重试 {turn.retries} 次
            </span>
          )}
          {!turn.dropped && canRetry && (
            <button
              type="button"
              class="btn btn--ghost btn--sm turn-retry"
              onClick={(event) => {
                event.stopPropagation();
                onRetry();
              }}
            >
              单点重试
            </button>
          )}
        </footer>
      </article>
    );
  }

  return (
    <article
      class={classes.join(" ")}
      role="button"
      tabindex={0}
      data-turn-id={turn.turnId}
      onClick={() => onSelect(turn.turnId)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(turn.turnId);
        }
      }}
    >
      <header class="turn-card__head">
        <span class="turn-agent">{agent.display_name}</span>
        <span class="turn-round">R{turn.round}</span>
      </header>
      <div class="turn-content">{turn.content}</div>
      <footer class="turn-card__foot">
        {turn.parsedAnswer !== null && (
          <span class="turn-tag turn-tag--answer">
            Answer {turn.parsedAnswer}
          </span>
        )}
        {turn.changedPosition && (
          <span class="turn-tag turn-tag--warn">改票</span>
        )}
        {turn.truncated && <span class="turn-tag turn-tag--warn">已截断</span>}
        {turn.latencyMs !== null && (
          <span class="turn-latency">{Math.round(turn.latencyMs)} ms</span>
        )}
      </footer>
    </article>
  );
}

export function Canvas({
  view,
  running,
  retryProgress,
  canRetry,
  selectedTurnId,
  citedTurnIds,
  onSelectTurn,
  onRetryTurn,
}: {
  view: ViewState;
  running: boolean;
  /** turnId -> in-progress retry, driving the transient badge (T050). */
  retryProgress: Readonly<Record<string, RetryProgress>>;
  /** When false, error cards show no「单点重试」button (T050). */
  canRetry: boolean;
  selectedTurnId: string | null;
  citedTurnIds: readonly string[];
  onSelectTurn: (turnId: string) => void;
  onRetryTurn: (turnId: string) => void;
}) {
  const meta = view.runMeta;

  if (!meta) {
    return (
      <section class="canvas canvas--empty" aria-label="辩论画布">
        <div class="canvas-empty">
          <h2>辩论画布</h2>
          <p>
            配置左侧的端点与席位，点击「开始辩论」后，每一轮的发言会在这里实时展开。
          </p>
          <p class="canvas-empty__hint">
            3 个席位 · 2 轮修订 = 3 × 3 共 9 次发言
          </p>
        </div>
      </section>
    );
  }

  const rounds = Array.from(
    { length: meta.rounds + 1 },
    (_, index) => index,
  );
  const modeLabel = meta.mode === "vote" ? "数学投票" : "开放共识";

  return (
    <section class="canvas" aria-label="辩论画布">
      <header class="canvas-head">
        <div class="canvas-head__text">
          <h2>{meta.question}</h2>
          <p class="canvas-sub">
            <span class={`mode-dot mode-dot--${meta.mode}`} />
            {modeLabel} · {meta.rounds} 轮修订（共 {rounds.length} 轮发言） ·{" "}
            {meta.agents.length} 席位
          </p>
        </div>
        {running && <span class="running-pill">进行中</span>}
      </header>

      <div class="canvas-scroll">
        <div
          class="canvas-grid"
          style={{
            gridTemplateColumns: `64px repeat(${meta.agents.length}, minmax(210px, 1fr))`,
          }}
        >
          <div class="canvas-corner" />
          {meta.agents.map((agent) => (
            <div class="canvas-agent" key={agent.agent_id}>
              <strong>{agent.display_name}</strong>
              <span>{agent.model}</span>
            </div>
          ))}
          {rounds.map((round) => (
            <Fragment key={round}>
              <div class="canvas-round">R{round}</div>
              {meta.agents.map((agent) => {
                const turn = view.grid.get(round)?.get(agent.agent_id);
                return (
                  <TurnCard
                    key={`${round}-${agent.agent_id}`}
                    agent={agent}
                    turn={turn}
                    running={running}
                    retry={
                      turn !== undefined && turn.type === "error"
                        ? (retryProgress[turn.turnId] ?? null)
                        : null
                    }
                    selected={
                      turn !== undefined && turn.turnId === selectedTurnId
                    }
                    cited={
                      turn !== undefined && citedTurnIds.includes(turn.turnId)
                    }
                    canRetry={canRetry}
                    onSelect={onSelectTurn}
                    onRetry={() => {
                      if (turn) onRetryTurn(turn.turnId);
                    }}
                  />
                );
              })}
            </Fragment>
          ))}
        </div>
      </div>
    </section>
  );
}