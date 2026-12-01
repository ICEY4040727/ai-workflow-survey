import { useEffect, useRef, useState } from "preact/hooks";
import {
  listRuns,
  openReplay,
  openRunsFolder,
  type RunMeta,
} from "../tauriTransport";

/**
 * History & replay drawer (T034, US2).
 *
 * Lists `list_runs` on mount (newest first). Picking a row — or dropping a
 * `.jsonl` — loads the run through the same `project()` the live canvas uses,
 * so replay and live never drift (FR-006).
 */

function formatTime(modifiedMs: number): string {
  const date = new Date(modifiedMs);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

function formatSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / 1024 / 1024).toFixed(2)} MB`;
}

export function HistoryPanel({
  activeRunId,
  onClose,
  onReplayEvents,
  onError,
}: {
  /** Run currently shown on the canvas, if any. */
  activeRunId: string | null;
  onClose: () => void;
  /** Hand parsed events to App; App owns the single `project()` path. */
  onReplayEvents: (events: unknown[], runId: string) => void;
  onError: (message: string) => void;
}) {
  const [runs, setRuns] = useState<RunMeta[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = async () => {
    setLoading(true);
    try {
      const loaded = await listRuns();
      if (mountedRef.current) setRuns(loaded);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openRun = async (meta: RunMeta) => {
    setOpening(meta.run_id);
    try {
      const events = await openReplay(meta.path);
      if (!mountedRef.current) return;
      onReplayEvents(events, meta.run_id);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current) setOpening(null);
    }
  };

  const openFolder = async () => {
    try {
      await openRunsFolder();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };

  const ingestFile = async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".jsonl")) {
      onError("请拖入 .jsonl 运行记录文件。");
      return;
    }
    try {
      const text = await file.text();
      // Reuse the same line parser the sink writes; the run id is taken from
      // the first event so the topbar label stays truthful.
      const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");
      if (lines.length === 0) {
        onError("文件为空或没有有效事件行。");
        return;
      }
      const parsed = lines.map((line) => JSON.parse(line) as unknown);
      const first = parsed[0] as { run_id?: unknown } | null;
      const runId =
        typeof first?.run_id === "string" ? first.run_id : file.name;
      onReplayEvents(parsed, runId);
    } catch (error) {
      onError(
        `解析拖入文件失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return (
    <div
      class="overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        const file = event.dataTransfer?.files?.[0];
        if (file) void ingestFile(file);
      }}
    >
      <div
        class={`history ${dragOver ? "history--drop" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="历史运行与回放"
      >
        <header class="dryrun-head">
          <div>
            <h2>历史运行</h2>
            <p>点选一条记录回放；也可以把 .jsonl 拖进这个窗口。</p>
          </div>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            onClick={onClose}
          >
            关闭
          </button>
        </header>

        <div class="history-body">
          <div class="history-actions">
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              disabled={loading}
              onClick={() => void refresh()}
            >
              {loading ? "刷新中…" : "刷新列表"}
            </button>
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              onClick={() => void openFolder()}
            >
              打开记录文件夹
            </button>
          </div>

          {runs !== null && runs.length === 0 && (
            <p class="history-empty">
              还没有运行记录。完成一次辩论后，JSONL 会出现在这里。
            </p>
          )}

          {runs !== null && runs.length > 0 && (
            <ul class="history-list">
              {runs.map((meta) => (
                <li key={meta.path}>
                  <button
                    type="button"
                    class={`history-item ${
                      meta.run_id === activeRunId ? "history-item--active" : ""
                    }`}
                    disabled={opening !== null}
                    onClick={() => void openRun(meta)}
                  >
                    <span class="history-item__id">
                      {meta.run_id}
                      {meta.run_id === activeRunId && (
                        <em class="history-item__badge">当前</em>
                      )}
                    </span>
                    <span class="history-item__meta">
                      {formatTime(meta.modified_ms)} · {formatSize(meta.size_bytes)}
                    </span>
                    <span class="history-item__path">{meta.path}</span>
                    {opening === meta.run_id && (
                      <span class="history-item__loading">读取中…</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {runs === null && !loading && (
            <p class="history-empty">正在读取运行列表…</p>
          )}

          <p class="history-hint">
            回放与实时共用同一个 <code>project()</code>；画布与终局面板会切换到
            该次运行的事件流。开始新辩论会退出回放。
          </p>
        </div>
      </div>
    </div>
  );
}
