import { useState } from "preact/hooks";
import { saveSettings, type Settings } from "../tauriTransport";

/**
 * Settings dialog (T035, US2).
 *
 * `save_full_prompt` only affects future runs (prompt_text is written at
 * turn.ok construction time). Changing `runs_dir` never migrates old files.
 */

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SettingsDialog({
  settings,
  onClose,
  onSaved,
  onError,
}: {
  settings: Settings;
  onClose: () => void;
  onSaved: (next: Settings) => void;
  onError: (message: string) => void;
}) {
  const [runsDir, setRunsDir] = useState(settings.runs_dir);
  const [saveFullPrompt, setSaveFullPrompt] = useState(
    settings.save_full_prompt,
  );
  const [saving, setSaving] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const submit = async (event: Event) => {
    event.preventDefault();
    setSaving(true);
    setLocalError(null);
    try {
      const next = await saveSettings({
        runs_dir: runsDir.trim(),
        save_full_prompt: saveFullPrompt,
      });
      onSaved(next);
    } catch (error) {
      const message = errorMessage(error);
      setLocalError(message);
      onError(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      class="overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        class="settings"
        role="dialog"
        aria-modal="true"
        aria-label="应用设置"
      >
        <header class="dryrun-head">
          <div>
            <h2>设置</h2>
            <p>只影响后续新运行；不会迁移或改写既有 JSONL。</p>
          </div>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            onClick={onClose}
          >
            关闭
          </button>
        </header>

        <form class="settings-body" onSubmit={(event) => void submit(event)}>
          <label class="toggle">
            <input
              type="checkbox"
              checked={saveFullPrompt}
              onChange={(event) =>
                setSaveFullPrompt(event.currentTarget.checked)
              }
            />
            <span class="toggle-track" aria-hidden="true">
              <span class="toggle-thumb" />
            </span>
            <span>保存完整提示词（prompt_text）</span>
          </label>
          <p class="field-hint">
            关闭时，每条 <code>turn.ok</code> 只记录
            <code>prompt_sha256</code> 与 <code>prompt_chars</code>。
            开启后才会写入完整 user prompt，便于逐字溯源。只对之后的新运行生效。
          </p>

          <label class="field">
            <span>运行记录目录（runs_dir）</span>
            <input
              class="field-input"
              value={runsDir}
              placeholder="D:\Programs\DebateStudio\runs"
              onInput={(event) => setRunsDir(event.currentTarget.value)}
            />
          </label>
          <p class="field-hint">
            修改目录不会移动旧文件；已有记录仍留在原位置，可在历史面板拖入
            .jsonl 回放。
          </p>

          {localError && <p class="form-error">{localError}</p>}

          <div class="form-actions">
            <button
              type="submit"
              class="btn btn--primary btn--sm"
              disabled={saving}
            >
              {saving ? "保存中…" : "保存设置"}
            </button>
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              onClick={onClose}
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
