# Frontend 契约（Rust IPC → 视图投影 → 回放）

spec FR-006：真实渲染与历史回放必须消费同一事件流。本文件定义两条链路：(1) 前端与 Rust 壳的 IPC 契约；(2) 事件 → 视图的纯投影（实时与回放共用）。前端框架定为 **Preact**（`web/src/App.tsx`）。

## 架构原则

- **前端不持有任何端点 secret**（FR-011）：api_key 只在 Rust 壳的 `keyring` 系统凭据库，不出现在 IPC 返回体、渲染层、日志。
- **前端不识辩论协议**：不做提示词拼接、不做抽票/平票、不做合成。这些在 `src/core/`（TS 纯函数），前端只见 `DebateEvent[]`。
- **编排在主窗口进程内**：`src/core/orchestrator.ts` 随 webview 一起打包，负责重试/退避/淘汰/提前终局/停止；Rust 只是单次请求、取消、落盘的机制层。因此 IPC 面里**没有** `retry_turn` / `rejudge` 这类会隐含编排的命令。
- 实时与回放共用同一投影函数 `project(events) → ViewState`（`web/src/views.ts`），从结构上保证 SC-003。`run.verdict` 可多条，投影**取最后一条**作为当前终局。

## IPC（Tauri 2 commands，前端 → Rust 壳）

### 服务端（invoke）调用

| Command | 入参 | 返回 | 说明 |
|---|---|---|---|
| `list_endpoints` | – | `EndpointMeta[]`（**不含 key**） | 端点列表（别名/base_url/mask） |
| `save_endpoint` | `{alias, base_url, api_key?, timeout, max_retries}` | `EndpointMeta` | api_key 存 `keyring`；base_url 保存时归一化；返回体剥 key |
| `delete_endpoint` | `{alias}` | `bool` | 同时删除 keyring 条目 |
| `begin_run` | `{run_id, run_start_event}` | `{path}` | 在 `{runs_dir}`（默认 `app_data_dir()/runs/`）创建 JSONL 并写首行 |
| `chat` | `{request_id, endpoint_alias, model, system, user, temperature, max_tokens}` | `ChatResult \| ClassifiedError` | **单次请求**；不重试；key 由 Rust 注入 |
| `append_event` | `{run_id, event}` | `bool` | 追加一行；Rust 侧再跑 `strip_secrets` |
| `cancel_request` | `{request_id}` | `bool` | 立即中断在飞 HTTP（Story 4「停止辩论」） |
| `list_runs` | – | `RunMeta[]` | 扫描 `{runs_dir}/*.jsonl` |
| `open_replay` | `{path}` | `DebateEvent[]` | 选择/拖入 `.jsonl` 回放（路径限定 `{runs_dir}` 内） |
| `open_runs_folder` | – | `bool` | 系统文件管理器打开 `{runs_dir}`（「打开记录文件夹」按钮） |
| `get_settings` | – | `Settings` | 应用设置（`runs_dir` / `save_full_prompt`） |
| `save_settings` | `{runs_dir?, save_full_prompt?}` | `Settings` | 保存设置；`runs_dir` 变更后落盘/列表/打开目录全部跟随 |

`EndpointMeta = {alias, base_url, timeout, max_retries, has_key}`（`has_key` 只表示是否配置，不返回值本体）。`Settings = {runs_dir, save_full_prompt}`：`runs_dir` 默认 `app_data_dir()/runs/`（Windows 默认 `C:\Users\<user>\AppData\Roaming\<app>\runs\`，可一键改到 D 盘如 `D:\Programs\DebateStudio\runs`），`save_full_prompt` 默认 `false`。`ChatResult = {ok: true, request_id, content, usage, model, latency_ms}`；`ClassifiedError = {ok: false, request_id, category, detail, status}`，category 见 [gateway.md](gateway.md)。

### 事件订阅（事件推送）

`orchestrator` 每产出一条 `DebateEvent`：先推入前端本地事件流并 `project()` 刷新视图，再 `append_event` 落盘。推送 payload 与 JSONL 行同构（FR-006），Rust 的 `append_event` 只做追加与剥秘，不改结构。

### 重试进度（transient，不落盘、不经 IPC）

orchestrator 在每次重试前发出 transient UI 更新（`{turnId, attempt, maxAttempts, category, nextDelayMs}`），前端据此在该席格子上显示「重试 1/3」。它**不是** `DebateEvent`，不写 JSONL，回放时不出现（回放只看最终 `turn.ok` / `turn.error`）。

## 视图状态（`project` 输出）

```ts
interface ViewState {
  runMeta: { runId, question, mode, rounds, startedAt, earlyStop? };  // run.start: rounds / ts（startedAt）
  grid: { seatId: string; rounds: Map<number, TurnView> }[];   // 轮次 × 代理 多栏
  verdict?: VerdictView;   // 取最后一条 run.verdict（多条合法：重裁决/模式切换）；synthesis 的 judgeFallback 用于顶栏提示
}
interface TurnView {
  type: "ok" | "error";
  content: string | null;
  seenTurnIds: string[] | null;      // round0 = null（检查器显示「独立作答」）
  parsedAnswer?: string | null;      // vote 归一化数值
  usage?: Usage; latencyMs?: number; // 检查器显示耗时/token（US2）
  truncated: boolean;                //「已截断」标注
  changedPosition?: boolean;         // 相比上一轮是否「改票/改立场」（投影自 parsedAnswer + content）
  extra?: { recency: ... };          // 派生，不落盘
}
```

- 投影**只读输入 events**，纯函数、可测。
- 多条 `run.verdict` 时取**最后一条**为 `verdict`，不回滚、不合并；投影与单测不得断言「只有一条 verdict」。
- 回放时直接对 `open_replay` 读出的 `DebateEvent[]` 跑同一 `project()`，得到与实时一致的 `ViewState`（SC-003 强一致）。

## 画布与检查器（spec US1/US2）

- 主画布：轮次为列、席位为行的多栏矩阵；实时同步推进。
- 卡片点击 → 检查器：`seen_turn_ids` 高亮引用卡片；标注「独立作答（seen_turn_ids: []）」或「引用 N 条」；标注「改票 / 改立场」、耗时、token 用量。
- 终局区：vote → 票型分布条 + 弃权标注 + 平票黄条；synthesis → 独立裁判的「共同结论 + 真实分歧」两块；错误情况下醒目红标并提供「改用开放模式综合」/「重裁决」按钮（不重跑）。
- synthesis 且 `verdict.judgeFallback === true` → 顶栏常驻「可能存在自我偏好」非阻塞提示；回放依据同一字段还原，**不从 `judgeModel` 是否在席位表中反推**。
- 「保存完整提示词」开启时，检查器可展开 `prompt_text`（不在画布常显）。

## 应用设置

- `runs_dir`：运行记录目录，默认 `app_data_dir()/runs/`；Windows 下 Tauri 默认落在 `C:\Users\<user>\AppData\Roaming\<app>\runs\`，用户可在设置里一键改到 D 盘等位置（如 `D:\Programs\DebateStudio\runs`）。`begin_run` / `list_runs` / `open_replay` / `open_runs_folder` 全部跟随该值；切换只影响之后的新运行，不自动迁移旧文件。
- `save_full_prompt`：是否在事件里落 `prompt_text`（默认关，见 [events.md](events.md)）。
- 设置由 Rust 壳持久化到 `app_config_dir()/settings.json`（仅路径与开关，不含任何 secret），不写入事件流 / JSONL。

## 历史与回放

- 顶部「历史记录」列表 = `list_runs`（读取 `{runs_dir}`）；点选或拖入 `.jsonl`（`open_replay`）→ 清空画布 → `project(events)` → 完整还原（run.start + turns + verdict）。
- 「打开记录文件夹」按钮 = `open_runs_folder`，解决用户找不到 AppData 路径的问题（Windows 打包后安装目录不可写）。
- 回放渲染轮次矩阵、引用高亮、终局结果，与实时运行 100% 一致（SC-003）。

## Dry Run（FR-009 / US1 场景 4）

「预览提示词（Dry Run）」：不发起真实模型调用。前端直接调用 `src/core/protocol.ts`（随 webview 打包）生成席位表与轮 0 提示词模板视图，不经网关、不经 Rust。「开始辩论」在 < 2 席或未配置可用端点时置灰并提示（不发请求）。