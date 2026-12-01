import type { AgentSnapshot } from "../../../src/core/events";
import type { TurnView } from "../views";

/**
 * Turn inspector (T033, US2).
 *
 * Rendered as a drawer under the canvas so the cited cards stay visible while
 * the provenance is read. Pure projection of one `TurnView`; it never talks
 * to IPC or the orchestrator.
 */

function citeLabel(turnId: string, agents: AgentSnapshot[]): string {
  // turn_id is `${agent_id}-r${round}` (see orchestrator).
  const match = /^(.+)-r(\d+)$/.exec(turnId);
  if (!match) return turnId;
  const agent = agents.find((item) => item.agent_id === match[1]);
  return `${agent?.display_name ?? match[1]} · R${match[2]}`;
}

export function Inspector({
  turn,
  agent,
  agents,
  onSelectTurn,
  onClose,
}: {
  turn: TurnView;
  agent: AgentSnapshot;
  agents: AgentSnapshot[];
  onSelectTurn: (turnId: string) => void;
  onClose: () => void;
}) {
  const seen = turn.seenTurnIds;
  const provenance =
    seen === null
      ? "独立作答（seen_turn_ids: []）"
      : seen.length === 0
        ? "引用 0 条（seen_turn_ids: []）"
        : `引用 ${seen.length} 条`;

  return (
    <aside class="inspector" aria-label="发言检查器">
      <header class="inspector-head">
        <div class="inspector-title">
          <strong>{agent.display_name}</strong>
          <span class="turn-round">R{turn.round}</span>
          {turn.type === "error" ? (
            <span class="turn-tag turn-tag--error">
              {turn.errorCode ?? "error"}
            </span>
          ) : (
            <span class="turn-tag turn-tag--answer">
              {turn.parsedAnswer !== null ? `Answer ${turn.parsedAnswer}` : "—"}
            </span>
          )}
          {turn.changedPosition && (
            <span class="turn-tag turn-tag--warn">改票 / 改立场</span>
          )}
          {turn.truncated && (
            <span class="turn-tag turn-tag--warn">已截断</span>
          )}
        </div>
        <button
          type="button"
          class="icon-btn"
          aria-label="关闭检查器"
          onClick={onClose}
        >
          关闭
        </button>
      </header>

      <div class="inspector-body">
        <section class="inspector-block">
          <h3>溯源</h3>
          <p class="inspector-provenance">{provenance}</p>
          {seen !== null && seen.length > 0 && (
            <ul class="inspector-cites">
              {seen.map((turnId) => (
                <li key={turnId}>
                  <button
                    type="button"
                    class="cite-chip"
                    onClick={() => onSelectTurn(turnId)}
                  >
                    {citeLabel(turnId, agents)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section class="inspector-block">
          <h3>指标</h3>
          <dl class="inspector-stats">
            <div>
              <dt>耗时</dt>
              <dd>
                {turn.latencyMs !== null ? `${Math.round(turn.latencyMs)} ms` : "—"}
              </dd>
            </div>
            <div>
              <dt>Prompt tokens</dt>
              <dd>{turn.usage?.prompt_tokens ?? "—"}</dd>
            </div>
            <div>
              <dt>Completion tokens</dt>
              <dd>{turn.usage?.completion_tokens ?? "—"}</dd>
            </div>
            <div>
              <dt>Total tokens</dt>
              <dd>{turn.usage?.total_tokens ?? "—"}</dd>
            </div>
          </dl>
        </section>

        {turn.type === "error" ? (
          <section class="inspector-block">
            <h3>错误</h3>
            <pre class="inspector-error">{turn.error ?? "请求失败"}</pre>
          </section>
        ) : (
          <section class="inspector-block">
            <h3>发言内容</h3>
            <pre class="inspector-content">{turn.content}</pre>
          </section>
        )}

        {turn.promptText !== null && (
          <section class="inspector-block">
            <h3>完整提示词</h3>
            <details class="prompt-block">
              <summary>展开 prompt_text</summary>
              <pre>{turn.promptText}</pre>
            </details>
          </section>
        )}
      </div>
    </aside>
  );
}
