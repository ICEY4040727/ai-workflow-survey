import { useMemo, useState } from "preact/hooks";
import type { Mode } from "../../../src/core/events";
import type { VerdictView } from "../views";
import type { ViewState } from "../views";

/**
 * Right-hand terminal panel (T024 baseline + T043 US3).
 *
 * vote: distribution bars, abstain list, tie banner, all-abstain error with a
 * one-click switch to open synthesis.
 * synthesis: "Consensus" / "Genuine disagreements" blocks, judge picker,
 * 重新综合 / 更换裁判 — all served by `onRejudge`, which appends a new
 * `run.verdict` without re-running any debate turn.
 */

const MODE_LABEL: Record<Mode, string> = {
  vote: "数学投票",
  synthesis: "开放共识",
};

const ABSTAIN_REASON: Record<string, string> = {
  no_terminal_turn: "无终轮发言",
  no_parseable_answer: "未解析到 Answer / boxed 数值",
};

export type VerdictPanelProps = {
  view: ViewState;
  endpoints: Array<{ alias: string }>;
  busy?: boolean;
  onRejudge?: (input: { mode: Mode; judgeModel: string | null; judgeEndpointAlias?: string }) => void;
};

export function VerdictPanel(props: VerdictPanelProps) {
  const { view, endpoints, busy = false } = props;
  const verdict = view.verdictView;
  const [copied, setCopied] = useState(false);
  const [judgeModel, setJudgeModel] = useState("");
  const [judgeAlias, setJudgeAlias] = useState("");
  const [rejudgeError, setRejudgeError] = useState<string | null>(null);

  const finalAnswer = verdict?.finalAnswer ?? null;
  const isVote = verdict?.mode === "vote";
  const isSynthesis = verdict?.mode === "synthesis";

  const sections = useMemo(() => {
    if (!isSynthesis || !finalAnswer) return null;
    // Split on the two instruction headings; tolerate markdown hashes.
    const consensus = firstSection(finalAnswer, ["Consensus", "共识"]);
    const disagreements = firstSection(finalAnswer, [
      "Genuine disagreements",
      "真实分歧",
    ]);
    return { consensus, disagreements };
  }, [isSynthesis, finalAnswer]);

  const copyAnswer = async () => {
    if (finalAnswer === null) return;
    try {
      await navigator.clipboard.writeText(finalAnswer);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const exportVerdict = () => {
    if (!view.verdict) return;
    const payload = {
      run_id: view.runMeta?.runId ?? null,
      question: view.runMeta?.question ?? null,
      exported_at: new Date().toISOString(),
      verdict: view.verdict,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${view.runMeta?.runId ?? "debate"}-verdict.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const emitRejudge = (mode: Mode) => {
    setRejudgeError(null);
    if (!props.onRejudge) return;
    try {
      props.onRejudge({
        mode,
        judgeModel: judgeModel.trim() === "" ? null : judgeModel.trim(),
        judgeEndpointAlias: judgeAlias === "" ? undefined : judgeAlias,
      });
    } catch (error) {
      setRejudgeError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <aside class="verdict" aria-label="终局面板">
      <header class="verdict-head">
        <h2>终局</h2>
        {verdict && (
          <span class="verdict-mode-pill">{MODE_LABEL[verdict.mode]}</span>
        )}
      </header>

      {!verdict ? (
        <div class="verdict-empty">
          <p>辩论结束后，最终答案会显示在这里。</p>
          <p class="verdict-empty__hint">
            投票模式按多数票收敛；共识模式由独立裁判综合。
          </p>
        </div>
      ) : (
        <div class="verdict-body">
          {verdict.allAbstain && (
            <div class="verdict-alert" role="alert">
              <p>所有席位均未解析出可投票的数值答案。</p>
              <button
                type="button"
                class="btn btn--primary btn--sm"
                disabled={busy}
                onClick={() => emitRejudge("synthesis")}
              >
                改用开放模式综合
              </button>
            </div>
          )}

          {verdict.vote?.tie && (
            <div class="verdict-tie" role="status">
              平票 — 已按预注册规则（归一化数值较小者，非纯数值按字典序）裁决。
            </div>
          )}

          {isVote && verdict.vote && verdict.vote.totalVotes > 0 && (
            <div class="vote-distribution">
              {Object.entries(verdict.vote.counts).map(([answer, count]) => (
                <div class="vote-row" key={answer}>
                  <span class="vote-row__answer">{answer}</span>
                  <div class="vote-row__track">
                    <div
                      class={
                        answer === finalAnswer
                          ? "vote-row__bar vote-row__bar--win"
                          : "vote-row__bar"
                      }
                      style={`width:${(count / verdict.vote!.totalVotes) * 100}%`}
                    />
                  </div>
                  <span class="vote-row__count">{count}</span>
                </div>
              ))}
            </div>
          )}

          {verdict.vote && verdict.vote.abstained.length > 0 && (
            <div class="abstain-list">
              <p class="abstain-list__title">
                弃权 {verdict.vote.abstained.length} 席
              </p>
              <ul>
                {verdict.vote.abstained.map((item) => (
                  <li key={item.agentId}>
                    <strong>{item.agentId}</strong>
                    <span>{ABSTAIN_REASON[item.reason] ?? item.reason}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {isSynthesis ? (
            <div class="synth-blocks">
              <div class="synth-block">
                <h3>共同结论</h3>
                <pre class="synth-block__body">
                  {sections?.consensus ?? finalAnswer}
                </pre>
              </div>
              <div class="synth-block">
                <h3>真实分歧</h3>
                <pre class="synth-block__body">
                  {sections?.disagreements ?? "（裁判未单独标出分歧）"}
                </pre>
              </div>
            </div>
          ) : (
            <pre class="verdict-answer">
              {finalAnswer ?? "（无可用结论）"}
            </pre>
          )}

          <div class="verdict-flags">
            {verdict.tieBroken && <span class="tag">平票已裁决</span>}
            {verdict.earlyStop && <span class="tag">提前收敛</span>}
            {verdict.judgeFallback && (
              <span class="tag">裁判回退至首席位</span>
            )}
          </div>

          {verdict.judgeModel && (
            <p class="verdict-detail">
              裁判模型 <code>{verdict.judgeModel}</code>
            </p>
          )}
          <p class="verdict-detail">
            {verdict.sources.length} 个来源席位
            {view.runMeta ? ` · run ${view.runMeta.runId}` : ""}
          </p>

          <div class="rejudge-controls">
            <label class="field">
              <span>独立裁判模型</span>
              <input
                class="field-input"
                value={judgeModel}
                placeholder="留空使用首席位"
                onInput={(event) =>
                  setJudgeModel(event.currentTarget.value)
                }
              />
            </label>
            <label class="field">
              <span>裁判端点</span>
              <select
                class="field-input"
                value={judgeAlias}
                onChange={(event) => setJudgeAlias(event.currentTarget.value)}
              >
                <option value="">首席位端点</option>
                {endpoints.map((endpoint) => (
                  <option value={endpoint.alias} key={endpoint.alias}>
                    {endpoint.alias}
                  </option>
                ))}
              </select>
            </label>
            <div class="rejudge-actions">
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                disabled={busy}
                onClick={() =>
                  emitRejudge(isVote ? "synthesis" : "vote")
                }
              >
                {isVote ? "改用开放模式综合" : "改用数学投票"}
              </button>
              {isSynthesis && (
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  disabled={busy}
                  onClick={() => emitRejudge("synthesis")}
                >
                  重新综合 / 更换裁判
                </button>
              )}
            </div>
            {rejudgeError && <p class="form-error">{rejudgeError}</p>}
          </div>
        </div>
      )}

      <div class="verdict-actions">
        <button
          type="button"
          class="btn btn--ghost"
          disabled={finalAnswer === null}
          onClick={copyAnswer}
        >
          {copied ? "已复制" : "复制结论"}
        </button>
        <button
          type="button"
          class="btn btn--ghost"
          disabled={!view.verdict}
          onClick={exportVerdict}
        >
          导出 JSON
        </button>
      </div>
    </aside>
  );
}

/** Pull one heading's body out of a synthesis answer (case-insensitive). */
function firstSection(text: string, headings: string[]): string | null {
  for (const heading of headings) {
    const match = new RegExp(
      `^#{0,3}\\s*${heading}\\s*$`,
      "im",
    ).exec(text);
    if (!match) continue;
    const rest = text.slice(match.index + match[0].length);
    // Stop at the next markdown/quoted section heading.
    const next = /^#{0,3}\s*(Consensus|Genuine disagreements|共识|真实分歧)\s*$/im.exec(
      rest,
    );
    const body = (next ? rest.slice(0, next.index) : rest).trim();
    return body === "" ? null : body;
  }
  return null;
}
