# Events 契约（统一 DebateEvent 事件流）

spec FR-006：**统一 JSONL 事件流格式（`run.start` / `turn.ok` / `turn.error` / `run.verdict`）实时追加写入本地 `{runs_dir}/<时间戳>.jsonl`（默认 `app_data_dir()/runs/`），前端实时渲染与历史回放必须消费完全同一套事件结构。** 本文件即该事件流的 schema；前端投影、Rust 落盘、回放重建三处皆按此结构。

## 文件

- 路径：`{runs_dir}/<时间戳>.jsonl`，默认 `app_data_dir()/runs/`（Tauri 应用数据目录；Windows 下默认 `%APPDATA%\<app>\runs\`）；`runs_dir` 是设置项，可改到其他盘（如 `D:\Programs\DebateStudio\runs`），`begin_run` / `list_runs` / `open_replay` / `open_runs_folder` 全部跟随。时间戳 = run 起始 UTC，`YYYYMMDD-HHMMSSZ`。界面提供「打开记录文件夹」按钮。
- 编码：UTF-8，无 BOM；追加写；进程被杀已写入行仍有效
- 首行固定为一条 `run.start`；其后每条 `turn.*` / `run.verdict` 各占一行（`run.verdict` 可多条：mode 切换 / 重裁决各追加一条，见下）
- 同一 JSON 结构：「实时推送 payload」=「JSONL 行」=「回放输入行」
- **重试进度不在此流**：orchestrator 的「重试 1/3」是 transient UI 状态，不落盘；事件流只记录最终 `turn.ok` / `turn.error`，保证「一行事件 = 一个结果」。

## 行类型（按 `type` 判别联合）

TS 侧定义为 `z.discriminatedUnion("type", [RunStart, TurnOk, TurnError, RunVerdict])`，**不是一张覆盖所有字段的大宽表**：每个行类型只携带自己需要的字段，`switch(event.type)` 即可收窄。所有行共用 `type`、`run_id`、`ts`（ISO-8601 UTC；文件追加顺序才是事件顺序，`ts` 仅用于展示/排序）。Rust 侧不镜像这些结构体（见文末）。

### run.start（首行）

```json
{
  "type": "run.start",
  "run_id": "20261128-120000Z",
  "ts": "2026-11-28T12:00:00Z",
  "question": "...",
  "mode": "vote",
  "rounds": 2,
  "agents": [
    {"agent_id": "seat-1", "display_name": "Gemini", "endpoint_alias": "magpie", "model": "group/gemini", "persona": null}
  ],
  "max_context_chars": 24000,
  "template_ver": "du2023-selfrevise-v1",
  "schema": 2
}
```

不含任何端点 `api_key`。`agents` 里不出现 secret。`rounds` = 总轮数（0–5）；`max_context_chars` 与 `template_ver` 让回放可复算 `prompt_sha256`；`schema` 是事件结构版本（与 `template_ver` 无关）。

### turn.ok

```json
{
  "type": "turn.ok",
  "run_id": "...",
  "ts": "2026-11-28T12:00:30Z",
  "turn_id": "seat-1-r0",
  "round": 0,
  "agent_id": "seat-1",
  "seen_turn_ids": null,
  "prompt_sha256": "a1b2...",
  "prompt_chars": 1200,
  "content": "...",
  "parsed_answer": null,
  "usage": {"prompt_tokens": 500, "completion_tokens": 300, "total_tokens": 800},
  "latency_ms": 2900,
  "truncated": false
}
```

round=0：`seen_turn_ids: null`（独立作答，未参考他人，spec US2 场景 1）。
round≥1：`seen_turn_ids: ["seat-2-r0", "seat-3-r0"]`（自身当轮引用的上一轮他人 + 自己 turn 引用，检查器高亮用）。
`parsed_answer`：math 归一化数值；open 为 null。`prompt_text` 只在「保存完整提示词」开启时出现（默认缺省），关闭时仅保留 `prompt_sha256` + `prompt_chars`。

### turn.error

```json
{
  "type": "turn.error",
  "run_id": "...",
  "ts": "2026-11-28T12:01:30Z",
  "turn_id": "seat-1-r1",
  "round": 1,
  "agent_id": "seat-1",
  "seen_turn_ids": ["seat-2-r0", "seat-3-r0", "seat-1-r0"],
  "prompt_sha256": "c3d4...",
  "prompt_chars": 1400,
  "error_code": "timeout",
  "error": "timeout: <detail≤500chars>",
  "retries": 3,
  "dropped": false,
  "latency_ms": 121000
}
```

`error_code` ∈ `timeout | rate_limit | network | http_error | auth_or_model | bad_request | empty_content`（**不含 `cancelled`**）；`error` = `<error_code>: <detail>`，detail 截断 ≤500 字符、已剥 key。`retries` = 本次失败前已执行的重试次数（不含首次尝试，0–3）；`dropped=true` 表示该次失败使该席达到连败阈值被淘汰。**用户主动取消不写 `turn.error`**（不是失败，见 gateway.md）。

### run.verdict（可多条：mode 切换 / 重裁决都会再追加一条）

```json
{
  "type": "run.verdict",
  "run_id": "...",
  "ts": "2026-11-28T12:03:00Z",
  "verdict": {
    "mode": "vote",
    "final_answer": "4",
    "vote_breakdown": {
      "votes": {"seat-1": "4", "seat-2": "4", "seat-3": "5"},
      "abstained": [{"agent_id": "seat-4", "reason": "no_parseable_answer"}],
      "tie": false
    },
    "judge_model": null,
    "judge_fallback": false,
    "tie_broken": false,
    "early_stop": false,
    "sources": ["seat-1", "seat-2", "seat-3"]
  }
}
```

synthesis 变体：`verdict.mode:"synthesis"`，`verdict.judge_model:"<独立裁判模型>"`，`verdict.judge_fallback` 表示是否因**未指定独立裁判**而回退到首个存活席位（true 时顶栏显示「可能存在自我偏好」），`vote_breakdown: null`，`final_answer` 为裁判输出的「共同结论 + 真实分歧」。
重裁决 / mode 切换时追加新的 `run.verdict` 行（`ts` 递增），不覆盖或改动旧行——回放按**最后一条** verdict 呈现终局。

## 敏感剥除（FR-011 / US2 场景 3）

- `api_key`、任何端点 secret **永不入档**；`Authorization` 头永不入档。
- 写入前 `strip_secrets`：对所有字符串字段，**仅对长度 ≥ 8 的非空已配置 key** 做字面量替换 `***`（过短 key 会误伤正文、不参与剥离；仍是最后防线，若用户把 key 误贴进问题/回答）。
- 默认`不落 prompt 全文`，仅 `prompt_sha256` + `prompt_chars`；「保存完整提示词」开关开启时才落 `prompt_text` 字段。
- 任何 `.jsonl` / 导出文件 / 日志做全文检索 `api_key`、`authorization`、`Bearer sk-` 应零命中（验收：US2 场景 3）。

## 可重放性（SC-003）

仅凭 `run.start`（含 `question` / `template_ver` / `max_context_chars`）+ 各 turn 的 `seen_turn_ids` 与 `content`，可离线重建每一轮的可见性引用与 prompt 校验（`prompt_sha256` 可复算）。清空画布后从历史列表重开该文件，渲染出的轮次矩阵 / 引用高亮 / 终局结果与实时运行 100% 一致。

## 跨语言边界（防 schema 漂移）

- TS `src/core/events.ts` 是**唯一** schema 定义（zod 判别联合 + 序列化）。
- Rust `eventsink.rs` **不镜像**四个结构体：`append_event` 直接收 `serde_json::Value`（或前端已序列化的 JSON 行），跑 `strip_secrets` 后原样追加。Rust 只保证「一行合法 JSON + 无 secret」，字段增删改只发生在 TS 一处。
- Rust 若需读取个别字段（如 `run_id` 选文件、`ts`/`type`），只做**最小反序列化**，不定义全量结构体。