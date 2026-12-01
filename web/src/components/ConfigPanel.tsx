import { useState } from "preact/hooks";
import type { AgentDraft, DebateDraft } from "../appTypes";
import type { EndpointMeta, SaveEndpointInput } from "../tauriTransport";

/**
 * Left configuration panel (T022).
 *
 * Every value is held in an editable draft. Nothing here talks to a model:
 * endpoint list/save/delete are the only IPC calls, and the primary button is
 * disabled (zero requests) whenever the draft is not runnable.
 */

export type ConfigPanelProps = {
  draft: DebateDraft;
  endpoints: EndpointMeta[];
  running: boolean;
  disabledReason: string | null;
  onDraftChange: (patch: Partial<DebateDraft>) => void;
  /** Apply an updater against the latest agents, never a rendered snapshot. */
  onAgentsUpdate: (update: (previous: AgentDraft[]) => AgentDraft[]) => void;
  onSaveEndpoint: (input: SaveEndpointInput) => Promise<void>;
  onDeleteEndpoint: (alias: string) => Promise<void>;
  onPrimaryAction: () => void;
};

type EndpointFormState = {
  alias: string;
  base_url: string;
  api_key: string;
  timeout: string;
  max_retries: string;
  editing: boolean;
};

const EMPTY_FORM: EndpointFormState = {
  alias: "",
  base_url: "",
  api_key: "",
  timeout: "120",
  max_retries: "3",
  editing: false,
};

export function ConfigPanel(props: ConfigPanelProps) {
  const { draft, endpoints, running, disabledReason } = props;
  const [form, setForm] = useState<EndpointFormState>(EMPTY_FORM);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const [savingEndpoint, setSavingEndpoint] = useState(false);

  const updateForm = (patch: Partial<EndpointFormState>) =>
    setForm((previous) => ({ ...previous, ...patch }));

  const submitEndpoint = async (event: Event) => {
    event.preventDefault();
    const alias = form.alias.trim();
    const baseUrl = form.base_url.trim();
    if (alias === "" || baseUrl === "") {
      setEndpointError("别名与 Base URL 均不能为空。");
      return;
    }
    setEndpointError(null);
    setSavingEndpoint(true);
    try {
      await props.onSaveEndpoint({
        alias,
        base_url: baseUrl,
        // Blank means "keep the stored key"; the key never leaves the keyring.
        api_key: form.api_key.trim() === "" ? null : form.api_key,
        timeout: Number(form.timeout) || 120,
        max_retries: Number(form.max_retries) || 3,
      });
      setForm(EMPTY_FORM);
    } catch (error) {
      setEndpointError(errorMessage(error));
    } finally {
      setSavingEndpoint(false);
    }
  };

  const editEndpoint = (endpoint: EndpointMeta) => {
    setEndpointError(null);
    setForm({
      alias: endpoint.alias,
      base_url: endpoint.base_url,
      api_key: "",
      timeout: String(endpoint.timeout),
      max_retries: String(endpoint.max_retries),
      editing: true,
    });
  };

  const removeEndpoint = async (alias: string) => {
    if (!window.confirm(`删除端点「${alias}」？已保存在钥匙串中的密钥也会被移除。`)) {
      return;
    }
    setEndpointError(null);
    try {
      await props.onDeleteEndpoint(alias);
      if (form.alias === alias) setForm(EMPTY_FORM);
    } catch (error) {
      setEndpointError(errorMessage(error));
    }
  };

  // Compose on top of the latest agents via the functional updater. A rendered
  // `draft.agents` snapshot would let two input events in the same tick
  // (password-manager autofill, bulk paste) clobber each other.
  const updateAgent = (index: number, patch: Partial<AgentDraft>) => {
    props.onAgentsUpdate((previous) =>
      previous.map((agent, current) =>
        current === index ? { ...agent, ...patch } : agent,
      ),
    );
  };

  const addSeat = () => {
    if (draft.agents.length >= 6) return;
    props.onAgentsUpdate((previous) => [
      ...previous,
      {
        display_name: `Seat ${previous.length + 1}`,
        endpoint_alias: endpoints[0]?.alias ?? "",
        model: "",
        persona: "",
      },
    ]);
  };

  const removeSeat = (index: number) => {
    if (draft.agents.length <= 2) return;
    props.onAgentsUpdate((previous) =>
      previous.filter((_, current) => current !== index),
    );
  };

  const roundsHint =
    draft.rounds === 0
      ? "0 轮独立集成模式：每个席位只独立作答一次，随后直接汇聚。"
      : `共 ${draft.rounds + 1} 轮发言：R0 独立作答，随后 ${draft.rounds} 轮互评修订。`;

  return (
    <aside class="panel" aria-label="配置面板">
      <div class="panel-scroll">
        <section class="panel-section">
          <div class="section-head">
            <h2>问题</h2>
            <span class="section-index">01</span>
          </div>
          <textarea
            class="field-input question-input"
            rows={4}
            placeholder="例如：一个商店以 20% 的折扣价出售一件商品，折后价为 96 元。原价是多少？"
            value={draft.question}
            onInput={(event) =>
              props.onDraftChange({ question: event.currentTarget.value })
            }
          />
        </section>

        <section class="panel-section">
          <div class="section-head">
            <h2>端点</h2>
            <span class="section-index">02</span>
            <span class="section-note">{endpoints.length} 个</span>
          </div>

          <ul class="endpoint-list">
            {endpoints.length === 0 && (
              <li class="endpoint-empty">
                尚未配置端点。API Key 只写入系统钥匙串，不会出现在界面或日志中。
              </li>
            )}
            {endpoints.map((endpoint) => (
              <li class="endpoint-row" key={endpoint.alias}>
                <div class="endpoint-main">
                  <strong>{endpoint.alias}</strong>
                  <span class="endpoint-url">{endpoint.base_url}</span>
                </div>
                <span
                  class={
                    endpoint.has_key
                      ? "key-badge key-badge--on"
                      : "key-badge"
                  }
                  title={
                    endpoint.has_key
                      ? "已保存 API Key"
                      : "未保存 API Key"
                  }
                >
                  {endpoint.has_key ? "已存密钥" : "无密钥"}
                </span>
                <div class="endpoint-actions">
                  <button
                    type="button"
                    class="icon-btn"
                    disabled={running}
                    onClick={() => editEndpoint(endpoint)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    class="icon-btn icon-btn--danger"
                    disabled={running}
                    onClick={() => void removeEndpoint(endpoint.alias)}
                  >
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>

          <form class="endpoint-form" onSubmit={(event) => void submitEndpoint(event)}>
            <div class="form-row">
              <label class="field">
                <span>别名</span>
                <input
                  class="field-input"
                  value={form.alias}
                  readOnly={form.editing}
                  placeholder="local"
                  onInput={(event) =>
                    updateForm({ alias: event.currentTarget.value })
                  }
                />
              </label>
              <label class="field">
                <span>Base URL</span>
                <input
                  class="field-input"
                  value={form.base_url}
                  placeholder="https://api.example.com/v1"
                  onInput={(event) =>
                    updateForm({ base_url: event.currentTarget.value })
                  }
                />
              </label>
            </div>
            <label class="field">
              <span>API Key（留空则沿用已保存的密钥）</span>
              <input
                class="field-input"
                type="password"
                autocomplete="off"
                value={form.api_key}
                placeholder="sk-…"
                onInput={(event) =>
                  updateForm({ api_key: event.currentTarget.value })
                }
              />
            </label>
            <div class="form-row form-row--narrow">
              <label class="field">
                <span>超时（秒）</span>
                <input
                  class="field-input"
                  type="number"
                  min="1"
                  value={form.timeout}
                  onInput={(event) =>
                    updateForm({ timeout: event.currentTarget.value })
                  }
                />
              </label>
              <label class="field">
                <span>最大重试</span>
                <input
                  class="field-input"
                  type="number"
                  min="0"
                  value={form.max_retries}
                  onInput={(event) =>
                    updateForm({ max_retries: event.currentTarget.value })
                  }
                />
              </label>
            </div>
            {endpointError && <p class="form-error">{endpointError}</p>}
            <div class="form-actions">
              <button
                type="submit"
                class="btn btn--ghost btn--sm"
                disabled={running || savingEndpoint}
              >
                {savingEndpoint
                  ? "保存中…"
                  : form.editing
                    ? "更新端点"
                    : "保存端点"}
              </button>
              {form.editing && (
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  onClick={() => setForm(EMPTY_FORM)}
                >
                  取消编辑
                </button>
              )}
            </div>
          </form>
        </section>

        <section class="panel-section">
          <div class="section-head">
            <h2>席位</h2>
            <span class="section-index">03</span>
            <span class="section-note">{draft.agents.length} / 6</span>
          </div>

          {draft.agents.map((agent, index) => (
            <div class="seat-card" key={index}>
              <div class="seat-card__head">
                <span class="seat-chip">S{index + 1}</span>
                <input
                  class="field-input field-input--name"
                  value={agent.display_name}
                  aria-label={`席位 ${index + 1} 显示名`}
                  onInput={(event) =>
                    updateAgent(index, {
                      display_name: event.currentTarget.value,
                    })
                  }
                />
                <button
                  type="button"
                  class="icon-btn icon-btn--danger"
                  disabled={draft.agents.length <= 2}
                  aria-label={`移除席位 ${index + 1}`}
                  onClick={() => removeSeat(index)}
                >
                  移除
                </button>
              </div>
              <div class="form-row">
                <label class="field">
                  <span>端点</span>
                  <select
                    class="field-input"
                    value={agent.endpoint_alias}
                    onChange={(event) =>
                      updateAgent(index, {
                        endpoint_alias: event.currentTarget.value,
                      })
                    }
                  >
                    <option value="">选择端点…</option>
                    {endpoints.map((endpoint) => (
                      <option value={endpoint.alias} key={endpoint.alias}>
                        {endpoint.alias}
                      </option>
                    ))}
                  </select>
                </label>
                <label class="field">
                  <span>模型 ID</span>
                  <input
                    class="field-input"
                    value={agent.model}
                    placeholder="gpt-4o"
                    onInput={(event) =>
                      updateAgent(index, {
                        model: event.currentTarget.value,
                      })
                    }
                  />
                </label>
              </div>
              <label class="field">
                <span>Persona（可选，拼入系统提示）</span>
                <input
                  class="field-input"
                  value={agent.persona}
                  placeholder="例如：You are a skeptical reviewer."
                  onInput={(event) =>
                    updateAgent(index, {
                      persona: event.currentTarget.value,
                    })
                  }
                />
              </label>
            </div>
          ))}

          <div class="seat-controls">
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              disabled={draft.agents.length >= 6}
              onClick={addSeat}
            >
              + 添加席位
            </button>
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              disabled={draft.agents.length <= 2}
              onClick={() => removeSeat(draft.agents.length - 1)}
            >
              − 移除末位
            </button>
          </div>
        </section>

        <section class="panel-section">
          <div class="section-head">
            <h2>辩论参数</h2>
            <span class="section-index">04</span>
          </div>

          <div class="segmented" role="group" aria-label="终局模式">
            <button
              type="button"
              class={
                draft.mode === "vote" ? "segment segment--active" : "segment"
              }
              aria-pressed={draft.mode === "vote"}
              onClick={() => props.onDraftChange({ mode: "vote" })}
            >
              数学投票
            </button>
            <button
              type="button"
              class={
                draft.mode === "synthesis"
                  ? "segment segment--active"
                  : "segment"
              }
              aria-pressed={draft.mode === "synthesis"}
              onClick={() => props.onDraftChange({ mode: "synthesis" })}
            >
              开放共识
            </button>
          </div>
          <p class="field-hint">
            {draft.mode === "vote"
              ? "各席位在最后一行写 Answer: <number>，按多数票收敛。"
              : "由独立裁判匿名汇总「共识」与「真实分歧」。"}
          </p>

          {draft.mode === "synthesis" && (
            <div class="form-row">
              <label class="field">
                <span>裁判模型（可选）</span>
                <input
                  class="field-input"
                  value={draft.judgeModel}
                  placeholder="留空使用首席位"
                  onInput={(event) =>
                    props.onDraftChange({
                      judgeModel: event.currentTarget.value,
                    })
                  }
                />
              </label>
              <label class="field">
                <span>裁判端点（可选）</span>
                <select
                  class="field-input"
                  value={draft.judgeEndpointAlias}
                  onChange={(event) =>
                    props.onDraftChange({
                      judgeEndpointAlias: event.currentTarget.value,
                    })
                  }
                >
                  <option value="">首席位端点</option>
                  {endpoints.map((endpoint) => (
                    <option value={endpoint.alias} key={endpoint.alias}>
                      {endpoint.alias}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          <label class="field field--range">
            <span>
              修订轮数 <strong>{draft.rounds}</strong>
            </span>
            <input
              type="range"
              min={0}
              max={5}
              step={1}
              value={draft.rounds}
              onInput={(event) =>
                props.onDraftChange({
                  rounds: Number(event.currentTarget.value),
                })
              }
            />
          </label>
          <p class="field-hint">{roundsHint}</p>
        </section>

        <section class="panel-section panel-section--start">
          <label class="toggle">
            <input
              type="checkbox"
              checked={draft.dryRun}
              onChange={(event) =>
                props.onDraftChange({ dryRun: event.currentTarget.checked })
              }
            />
            <span class="toggle-track" aria-hidden="true">
              <span class="toggle-thumb" />
            </span>
            <span>Dry Run 预览</span>
          </label>

          <button
            type="button"
            class="btn btn--primary start-btn"
            disabled={running || disabledReason !== null}
            onClick={props.onPrimaryAction}
          >
            {running
              ? "辩论进行中…"
              : draft.dryRun
                ? "生成提示词预览"
                : "开始辩论"}
          </button>
          {disabledReason && <p class="start-hint">{disabledReason}</p>}
          {draft.dryRun && disabledReason === null && (
            <p class="start-hint start-hint--info">
              只渲染提示词模板，不发起模型调用，也不写入事件流。
            </p>
          )}
        </section>
      </div>
    </aside>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}