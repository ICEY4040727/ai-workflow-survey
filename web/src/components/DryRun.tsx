import { useEffect, useState } from "preact/hooks";
import {
  SYSTEM_PROMPT,
  buildPrompt,
  type AgentSeat,
  type BuiltPrompt,
  type VisibleTurn,
} from "../../../src/core/protocol";
import type { DebateDraft } from "../appTypes";

/**
 * Dry Run preview (T025, FR-009).
 *
 * Renders real protocol output via `buildPrompt` for each seat, R0 and R1.
 * It performs no model call, emits no event, and requires no endpoint.
 */

type SeatPreview = {
  seat: AgentSeat;
  r0: BuiltPrompt;
  r1: BuiltPrompt | null;
};

export function DryRun({
  draft,
  onClose,
}: {
  draft: DebateDraft;
  onClose: () => void;
}) {
  const [previews, setPreviews] = useState<SeatPreview[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    const seats: AgentSeat[] = draft.agents.map((agent, index) => ({
      agent_id: `seat-${index + 1}`,
      display_name: agent.display_name.trim() || `Seat ${index + 1}`,
      endpoint_alias: agent.endpoint_alias,
      model: agent.model.trim(),
      persona: agent.persona.trim() === "" ? null : agent.persona.trim(),
    }));
    const question = draft.question.trim() || "（未填写问题）";
    const history: VisibleTurn[] = seats.map((seat) => ({
      turn_id: `${seat.agent_id}-r0`,
      agent_id: seat.agent_id,
      round: 0,
      content: `（示例）${seat.display_name} 的上一轮回答`,
    }));

    void (async () => {
      try {
        const rows = await Promise.all(
          seats.map(async (seat): Promise<SeatPreview> => {
            const r0 = await buildPrompt({
              question,
              mode: draft.mode,
              round: 0,
              agent: seat,
              agents: seats,
              history: [],
            });
            const r1 =
              draft.rounds >= 1
                ? await buildPrompt({
                    question,
                    mode: draft.mode,
                    round: 1,
                    agent: seat,
                    agents: seats,
                    history,
                  })
                : null;
            return { seat, r0, r1 };
          }),
        );
        if (active) {
          setPreviews(rows);
          setError(null);
        }
      } catch (caught) {
        if (active) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [draft]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      class="overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        class="dryrun"
        role="dialog"
        aria-modal="true"
        aria-label="Dry Run 提示词预览"
      >
        <header class="dryrun-head">
          <div>
            <h2>Dry Run · 提示词预览</h2>
            <p>只渲染协议模板；不发起模型调用，不写入事件流。</p>
          </div>
          <button type="button" class="btn btn--ghost btn--sm" onClick={onClose}>
            关闭
          </button>
        </header>

        <div class="dryrun-body">
          <p class="dryrun-system">
            <strong>固定系统提示</strong>
            <code>{SYSTEM_PROMPT}</code>
          </p>

          {error && <p class="form-error">生成预览失败：{error}</p>}

          {previews.length > 0 && (
            <table class="seat-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>显示名</th>
                  <th>端点</th>
                  <th>模型</th>
                  <th>Persona</th>
                </tr>
              </thead>
              <tbody>
                {previews.map(({ seat }, index) => (
                  <tr key={seat.agent_id}>
                    <td>{index + 1}</td>
                    <td>{seat.display_name}</td>
                    <td>{seat.endpoint_alias || "—"}</td>
                    <td>{seat.model || "—"}</td>
                    <td>{seat.persona ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {previews.map(({ seat, r0, r1 }) => (
            <article class="dryrun-seat" key={seat.agent_id}>
              <h3>{seat.display_name}</h3>
              {seat.persona && (
                <p class="dryrun-persona">
                  Persona 追加到系统提示：<code>{seat.persona}</code>
                </p>
              )}
              <details class="prompt-block">
                <summary>
                  R0 · 独立作答
                  <span>{r0.promptChars} 字符</span>
                  {r0.truncated && <em>已截断</em>}
                </summary>
                <pre>{r0.user}</pre>
              </details>
              {r1 ? (
                <details class="prompt-block">
                  <summary>
                    R1 · 互评修订
                    <span>{r1.promptChars} 字符</span>
                    {r1.truncated && <em>已截断</em>}
                  </summary>
                  <pre>{r1.user}</pre>
                </details>
              ) : (
                <p class="dryrun-note">
                  rounds = 0：不生成 R1 修订提示（独立集成模式）。
                </p>
              )}
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}