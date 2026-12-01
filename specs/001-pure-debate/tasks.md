# Tasks: Debate Studio（纯辩论桌面工作台）

**Feature**: `001-pure-debate`
**Input**: Design documents from `specs/001-pure-debate/`
**Prerequisites**: [plan.md](plan.md)（必需）、[spec.md](spec.md)（用户故事）、[research.md](research.md)、[data-model.md](data-model.md)、[contracts/](contracts/)、[quickstart.md](quickstart.md)

**Tests**: 必选。SC-004 与宪法原则 IV 明确要求 FakeTransport 覆盖 ≥10 个核心用例、`bun run core:test` 全绿、Rust 壳跑 `cargo test --manifest-path src-tauri/Cargo.toml`；每个故事先写测试再实现。

**Organization**: 按用户故事分阶段，每个故事可独立实现与验证；故事标签 `[US1]`–`[US4]` 对应 [spec.md](spec.md) 的 P1–P4。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可并行（不同文件、不依赖未完成任务）
- **[Story]**: 仅用户故事阶段使用（US1–US4）；Setup / Foundational / Polish 不带故事标签
- 每个任务都带精确文件路径

## Path Conventions

- 核心逻辑：`src/core/`（框架无关 TS，只被 webview 与 `bun test` 消费）
- 桌面壳：`src-tauri/src/`（Rust；单次 HTTP + 安全存储 + 事件落盘）
- 前端：`web/src/`（Preact + Vite；`views.ts` 纯投影，`components/` 视图组件）
- 测试与源码同目录（`*.test.ts`）；Rust 用 `#[cfg(test)]` 模块

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: 初始化 Tauri 2 + Bun + Preact 工程骨架与运行脚本。

- [X] T001 建立工程骨架：根 `package.json`（bun 脚本 `dev` / `core:test`=`bun test src/core web/src` / `typecheck` / `tauri`）、`web/package.json`、`src-tauri/Cargo.toml`、`src-tauri/src/main.rs`，创建 `src/core/`、`web/src/`、`src-tauri/src/` 目录，按 [plan.md](plan.md) 的 Structure Decision 放置四层职责。
- [X] T002 [P] 配置 Rust 壳依赖与窗口：`src-tauri/Cargo.toml` 引入 `tauri` 2.x、`reqwest`、`keyring`、`tokio-util`、`serde`/`serde_json`；`src-tauri/tauri.conf.json` 设置独立原生窗口与 `devUrl`；`src-tauri/capabilities/default.json` 声明最小权限。不得引入 `tauri-plugin-stronghold`、OpenAI SDK 或重型编排框架（宪法 Additional Constraints）。
- [X] T003 [P] 配置 TS/前端构建：`web/vite.config.ts` 启用 Preact 与 `@core` → `src/core` 别名；根 `tsconfig.json` 开启 `strict`；`web/package.json` 依赖 `preact`、`zod`、`@tauri-apps/api`，不引入 React/Vue。
- [X] T004 [P] 建立基础文档与忽略规则：`README.md` 写明 `bun run dev`、`bun run core:test`、`bun run tauri build`、`cargo test --manifest-path src-tauri/Cargo.toml`；`.gitignore` 忽略 `node_modules/`、`dist/`、`src-tauri/target/` 与本地 `runs/`。

**Checkpoint**: 工程可 `bun install` 与 `cargo build --manifest-path src-tauri/Cargo.toml`。

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: 事件 schema、传输接口、Rust 机制层（网络/凭据/落盘/设置/端点）与 IPC 骨架。所有用户故事共用。

**⚠️ CRITICAL**: 本阶段完成前不能开始任何用户故事。

- [X] T005 [P] 定义事件 schema 与序列化边界 `src/core/events.ts`：按 `data-model.md` 建立 `z.discriminatedUnion("type", [RunStart, TurnOk, TurnError, RunVerdict])`，逐字段对齐 `data-model.md` `DebateEvent.type`、`DebateEvent.run_id`、`DebateEvent.ts`；`DebateEvent.run.start.question`、`DebateEvent.run.start.mode`、`DebateEvent.run.start.rounds`、`DebateEvent.run.start.agents`、`DebateEvent.run.start.max_context_chars`、`DebateEvent.run.start.template_ver`、`DebateEvent.run.start.schema`（字面量 2）；`DebateEvent.turn.ok.turn_id`、`DebateEvent.turn.ok.round`、`DebateEvent.turn.ok.agent_id`、`DebateEvent.turn.ok.seen_turn_ids`、`DebateEvent.turn.ok.prompt_sha256`、`DebateEvent.turn.ok.prompt_chars`、`DebateEvent.turn.ok.prompt_text`、`DebateEvent.turn.ok.content`、`DebateEvent.turn.ok.parsed_answer`、`DebateEvent.turn.ok.usage`、`DebateEvent.turn.ok.latency_ms`、`DebateEvent.turn.ok.truncated`；`DebateEvent.turn.error.turn_id`、`DebateEvent.turn.error.round`、`DebateEvent.turn.error.agent_id`、`DebateEvent.turn.error.seen_turn_ids`、`DebateEvent.turn.error.prompt_sha256`、`DebateEvent.turn.error.prompt_chars`、`DebateEvent.turn.error.error_code`（枚举不含 `cancelled`）、`DebateEvent.turn.error.error`、`DebateEvent.turn.error.retries`、`DebateEvent.turn.error.dropped`、`DebateEvent.turn.error.latency_ms`；`DebateEvent.run.verdict.verdict`；`Usage.prompt_tokens`、`Usage.completion_tokens`、`Usage.total_tokens`；`Verdict.mode`、`Verdict.final_answer`、`Verdict.vote_breakdown`、`Verdict.judge_model`、`Verdict.judge_fallback`、`Verdict.tie_broken`、`Verdict.early_stop`、`Verdict.sources`；`VoteBreakdown.votes`、`VoteBreakdown.abstained`、`VoteBreakdown.tie`。导出 `serializeEvent`、`parseEventLine`、`EventSink` 接口与防御性 `sanitizeEvent`（剔除 `api_key` / `authorization` 字段、把 `Bearer <token>` 模式替换为 `***`；真实 key 字面量替换仅由 Rust 侧完成，前端不得持有 key，FR-011）。
- [X] T006 [P] 事件 schema 测试 `src/core/events.test.ts`：判别联合按 `type` 收窄、未知 type 被拒、`serializeEvent → parseEventLine` 往返相等、`sanitizeEvent` 清除 `Bearer ...` 模式，且任何序列化结果中不出现 `data-model.md` `EndpointConfig.api_key`。
- [X] T007 [P] 传输接口与离线假实现 `src/core/transport.ts`：定义 `Transport.chat(request)`（单次请求，返回 `ChatResult | ClassifiedError`）、`ChatRequest`（`request_id` / `endpoint_alias` / `model` / `system` / `user` / `temperature` / `max_tokens`）与 [contracts/gateway.md](contracts/gateway.md) 错误分类一致的 category；实现 `FakeTransport`（脚本化响应、延迟、错误注入、调用记录、取消模拟），不得触网。
- [X] T008 [P] Rust 网络机制 `src-tauri/src/network.rs`：实现 `normalize_base_url`（`trim` → 去末尾 `/` → 去末尾 `/v1/chat/completions` → 去末尾 `/v1` → 拼 `/v1/chat/completions`，对应 `data-model.md` `EndpointConfig.base_url`），`chat` 单次 `reqwest` 请求（超时取 `data-model.md` `EndpointConfig.timeout_seconds`，默认 120s），按 [contracts/gateway.md](contracts/gateway.md) 分类 `timeout | rate_limit | network | http_error | auth_or_model | bad_request | empty_content`；按 `request_id` 维护 `CancellationToken` 并实现 `cancel_request`；**绝不重试**。`#[cfg(test)]` 覆盖归一化幂等、状态码映射、取消断连。
- [X] T009 [P] Rust 凭据存储 `src-tauri/src/secure.rs`：`data-model.md` `EndpointConfig.api_key` 只写入 OS `keyring`（Windows Credential Manager / macOS Keychain / Linux Secret Service）；提供 set/get/delete 与 `KeyStore` trait（便于单测），任何返回体不携带 key；`detail` 级剥秘仅对长度 ≥ 8 的非空已配置 key 生效。
- [X] T010 [P] Rust 事件落盘 `src-tauri/src/eventsink.rs`：`append_event` 接收 `serde_json::Value`（或已序列化 JSON 行），按 `data-model.md` `DebateEvent.run_id`、`DebateEvent.ts`、`DebateEvent.type` 做最小读取，运行 `strip_secrets` 后原样追加到 `{runs_dir}/{run_id}.jsonl`；**不定义 TS 结构体的镜像**。`#[cfg(test)]` 用临时目录覆盖追加、剥秘、坏行拒绝与目录创建。
- [X] T011 [P] Rust 设置持久化 `src-tauri/src/settings.rs`：`Settings { runs_dir, save_full_prompt }`，`runs_dir` 默认 `app_data_dir()/runs/`，`save_full_prompt` 默认 `false`；读写 `app_config_dir()/settings.json`（不含任何 secret）；`#[cfg(test)]` 覆盖默认值与往返。
- [X] T012 Rust 端点存储 `src-tauri/src/endpoints.rs`：元数据存 `app_config_dir()/endpoints.json`，`data-model.md` `EndpointConfig.alias` 唯一、`EndpointConfig.base_url` 保存时归一化（复用 T008）、`EndpointConfig.timeout_seconds` 默认 120；api_key 委托 T009；`EndpointMeta` 只返回 `has_key` 布尔值。依赖 T008、T009。
- [X] T013 Rust IPC 骨架 `src-tauri/src/lib.rs`：注册 `list_endpoints`、`save_endpoint`、`delete_endpoint`、`begin_run`、`chat`、`append_event`、`cancel_request`、`list_runs`、`open_replay`、`open_runs_folder`、`get_settings`、`save_settings`，注入设置/端点/取消句柄状态；`begin_run` 写首行、`append_event` 走 T010、`chat`/`cancel_request` 走 T008；错误转可读字符串。依赖 T008–T012。

**Checkpoint**: `cargo test --manifest-path src-tauri/Cargo.toml` 通过；TS 侧 `bun test src/core/events.test.ts` 通过。

---

## Phase 3: User Story 1 - 一屏配置并观看完整辩论交锋 (Priority: P1) 🎯 MVP

**Goal**: 打开独立桌面窗口，左栏配置端点与 2–6 个席位、轮数与模式，点击「开始辩论」；主画布按「轮次 × 代理」实时展开，右栏显示终局，同时向 `{runs_dir}/<run_id>.jsonl` 落盘完整事件流。

**Independent Test**: 用 FakeTransport（或本机 Magpie）跑 3 席、`rounds=2`（发言轮 0/1/2，共 9 条 turn），画布出现 3×3 卡牌、右栏显示最终答案，JSONL 恰为 1 条 `run.start` + 9 条 `turn.ok` + 1 条 `run.verdict`；未配置端点或席位 < 2 时「开始辩论」置灰且零请求。

### Tests for User Story 1 ⚠️

> **NOTE: 先写测试并确认失败，再实现。** 测试命令：`bun test src/core/protocol.test.ts src/core/orchestrator.test.ts web/src/views.test.ts`

- [X] T014 [P] [US1] 协议单测 `src/core/protocol.test.ts`：Round 0 只含原题、无他人引用；`seen_turn_ids` 在 R0 为 `null`、R≥1 恰为自己与他人上一轮 turn_id；R≥1 提示词含自身上一轮答案与他人答案（按席位配置顺序，不洗牌）；math 模式追加 `Answer: <number>` 指令；超过 `data-model.md` `DebateEvent.run.start.max_context_chars` 时截断并置 `DebateEvent.turn.ok.truncated=true`；`AgentSeat.persona` 拼入固定系统提示；`prompt_sha256` / `prompt_chars` 可复算。
- [X] T015 [P] [US1] 编排主流程单测 `src/core/orchestrator.test.ts`：FakeTransport 3 席、`rounds=2` 产生恰 9 条 `turn.ok` + 1 条 `run.start` + 1 条 `run.verdict`；轮内并发、轮间栅栏（第 t 轮全部结束前不得发 t+1）；事件顺序与 `data-model.md` `DebateEvent.turn.ok.turn_id`、`DebateEvent.turn.ok.round`、`DebateEvent.turn.ok.agent_id` 一致；席位 2–6 与 `data-model.md` `DebateEvent.run.start.rounds` 的 0–5 校验生效。
- [X] T016 [P] [US1] 视图投影单测 `web/src/views.test.ts`：由 `run.start` 生成 `runMeta`（含 `data-model.md` `DebateEvent.run.start.question`、`DebateEvent.run.start.mode`、`DebateEvent.run.start.rounds`），由 `turn.ok` 生成 3×3 网格与卡片内容（`DebateEvent.turn.ok.content`）；多条 `run.verdict` 时 `data-model.md` `DebateEvent.run.verdict.verdict` 取最后一条。

### Implementation for User Story 1

- [X] T017 [P] [US1] 提示词协议 `src/core/protocol.ts`：固定系统提示 `You are a careful, honest reasoning assistant.` + `data-model.md` `AgentSeat.persona`；按 [contracts/gateway.md](contracts/gateway.md) 生成 R0 / R≥1 模板；返回 `{ system, user, seenTurnIds, truncated, promptSha256, promptChars }`；用 Web Crypto 计算 SHA-256；引用 `data-model.md` `DebateEvent.run.start.question`、`DebateEvent.run.start.template_ver`（常量 `du2023-selfrevise-v1`）、`DebateEvent.run.start.max_context_chars`（默认 24000）、`DebateEvent.turn.ok.seen_turn_ids`、`DebateEvent.turn.ok.prompt_sha256`、`DebateEvent.turn.ok.prompt_chars`、`DebateEvent.turn.ok.truncated`。只做协议，不碰网络与 UI。
- [X] T018 [P] [US1] 终局基线 `src/core/aggregator.ts`：实现 `mode=vote` 的 `Answer:` 基础解析与多数票、`mode=synthesis` 的独立裁判调用（回答匿名化为 Agent 1..N）；产出 `data-model.md` `Verdict.mode`、`Verdict.final_answer`、`Verdict.judge_model`、`Verdict.sources`。容忍格式、平票、弃权、回退与重裁决留给 US3，本任务只保证 US1 终局可展示。
- [X] T019 [US1] 轮次编排 `src/core/orchestrator.ts`：`configuring → running → settling → verdict` 状态机；校验 2–6 席与 0–5 `data-model.md` `DebateEvent.run.start.rounds`；首条写 `run.start`（`DebateEvent.run.start.mode`、`DebateEvent.run.start.agents`、`DebateEvent.run.start.max_context_chars`、`DebateEvent.run.start.template_ver`、`DebateEvent.run.start.schema`）；轮内 `Promise.all`、轮间栅栏；每席发出 `turn.ok`（`DebateEvent.turn.ok.turn_id`、`DebateEvent.turn.ok.round`、`DebateEvent.turn.ok.agent_id`、`DebateEvent.turn.ok.content`、`DebateEvent.turn.ok.usage`、`DebateEvent.turn.ok.latency_ms`）；结束时调用 T018 并写 `run.verdict`；通过注入的 `EventSink` 输出事件。引用 `data-model.md` `AgentSeat.agent_id`、`AgentSeat.endpoint_alias`、`AgentSeat.model`。
- [X] T020 [P] [US1] 事件 → 视图投影 `web/src/views.ts`：实现纯函数 `project(events) → ViewState`（`runMeta` / `grid` / `verdict`），实时运行与历史回放共用；`runMeta.startedAt` 取 `data-model.md` `DebateEvent.ts`；多条 `run.verdict` 取最后一条。
- [X] T021 [P] [US1] Tauri 传输包装 `web/src/tauriTransport.ts`：实现 `Transport` 的 `invoke("chat", …)` 薄包装，生成 `request_id`，把 Rust `ClassifiedError` 映射为 `src/core/transport.ts` 类型；不重试、不解析协议。
- [X] T022 [P] [US1] 左侧配置面板 `web/src/components/ConfigPanel.tsx`：问题输入、端点管理（`list_endpoints` / `save_endpoint` / `delete_endpoint`，`data-model.md` `EndpointConfig.alias`，“has_key” 仅显示是否配置）、席位编辑 2–6（`AgentSeat.display_name`、`AgentSeat.endpoint_alias`、`AgentSeat.model`、`AgentSeat.persona`）、轮数滑杆 0–5（`data-model.md` `DebateEvent.run.start.rounds`，0 轮显示「0 轮独立集成模式」提示）、模式切换、Dry Run 开关；席位 < 2 或无端点时「开始辩论」置灰并提示，零网络请求。
- [X] T023 [P] [US1] 主画布 `web/src/components/Canvas.tsx`：从 `ViewState` 渲染「轮次 × 席位」多栏矩阵，轮次实时追加、卡片显示代理名与内容，不弹窗打断。
- [X] T024 [P] [US1] 右侧终局面板基线 `web/src/components/VerdictPanel.tsx`：显示 `data-model.md` `Verdict.final_answer` 与模式标签，提供复制/导出按钮；票型分布与裁判双栏留给 US3。
- [X] T025 [P] [US1] Dry Run 预览 `web/src/components/DryRun.tsx`：调用 `src/core/protocol.ts` 展示席位表与 R0/R1 提示词模板，不发起模型调用、不写事件（FR-009 / US1 场景 4）。
- [X] T026 [US1] 应用装配 `web/src/App.tsx`：组合 `ConfigPanel` / `Canvas` / `VerdictPanel` / `DryRun`；点击开始后调用 `begin_run`（写入 `run.start`），用 `TauriTransport` + `orchestrator` 运行，每条事件先更新本地事件流并 `project()` 刷新，再 `append_event` 落盘；依赖 T017–T025。

**Checkpoint**: US1 独立可验收——FakeTransport 3 席 2 轮全流程 + 真网关冒烟（quickstart 场景 1–4）。

---

## Phase 4: User Story 2 - 点击发言溯源可见性，一键回放历史辩论 (Priority: P2)

**Goal**: 点击任一发言卡片，检查器高亮该代理当轮参考过的 `seen_turn_ids`，标注「独立作答 / 引用 N 条」「改票 / 改立场」、耗时与 token；从历史列表点选或拖入 `.jsonl` 完整回放，且与实时运行 100% 一致。

**Independent Test**: 跑完 3 席 2 轮后清空画布，从历史重开该 `.jsonl`，还原 1 条 `run.start` + 9 条 turn + 1 条 `run.verdict`；点击 Round 1 卡片高亮对应 Round 0 引用；JSONL 全文检索 `api_key` / `Authorization` / `Bearer sk-` 零命中。

### Tests for User Story 2 ⚠️

- [X] T027 [P] [US2] 溯源投影单测 `web/src/views.test.ts`：R0 的 `seenTurnIds` 为 `null`、R≥1 列出引用；`parsedAnswer` 变化时 `changedPosition=true`（引用 `data-model.md` `DebateEvent.turn.ok.parsed_answer`）；`data-model.md` `Usage.prompt_tokens`、`Usage.completion_tokens`、`Usage.total_tokens` 与 `DebateEvent.turn.ok.latency_ms` 进入 `TurnView`；`DebateEvent.turn.ok.truncated` 映射为「已截断」；回放一致性：`project(parse(lines))` 与 `project(liveEvents)` 深相等。
- [X] T028 [P] [US2] 回放与凭据单测 `src/core/events.test.ts`：1 条 `run.start` + 9 条 turn + 1 条 `run.verdict` 序列化后逐行解析往返相等；`sanitizeEvent` 后任何字符串都不含 `data-model.md` `EndpointConfig.api_key`、`Authorization`；`DebateEvent.run.verdict.verdict` 多条时保持行序。

### Implementation for User Story 2

- [X] T029 [US2] 扩展投影 `web/src/views.ts`：`TurnView` 增加 `seenTurnIds`、`changedPosition`、`usage`、`latencyMs`、`truncated`、错误信息与 `type: "ok" | "error"`；引用 `data-model.md` `DebateEvent.turn.ok.seen_turn_ids`、`DebateEvent.turn.ok.usage`、`DebateEvent.turn.ok.latency_ms`、`DebateEvent.turn.ok.truncated`；保持纯函数。
- [X] T030 [US2] 完整提示词开关 `src/core/orchestrator.ts`：新增 `saveFullPrompt` 选项，仅在开启时把 `data-model.md` `DebateEvent.turn.ok.prompt_text` 写入 `turn.ok`，默认省略（只留 `prompt_sha256` + `prompt_chars`）。
- [X] T031 [P] [US2] 运行记录读取 `src-tauri/src/runs.rs`：`list_runs` 扫描 `{runs_dir}/*.jsonl`；`open_replay` 按行读取原始 JSON（不镜像 schema），路径 `canonicalize` 后必须位于 `{runs_dir}` 内；`open_runs_folder` 调系统文件管理器；`#[cfg(test)]` 覆盖路径穿越拒绝、坏行处理、文件列表；引用 `data-model.md` `DebateEvent.run_id`、`DebateEvent.type`。
- [X] T032 [US2] IPC 接线 `src-tauri/src/lib.rs`：把 `list_runs` / `open_replay` / `open_runs_folder` / `save_settings` 接到 T031 与 T011，`open_replay` 返回原始事件 JSON 数组供前端 zod 校验。
- [X] T033 [P] [US2] 检查器面板 `web/src/components/Inspector.tsx`：点击卡片显示 `seen_turn_ids` 并高亮引用卡；R0 标注「独立作答（seen_turn_ids: []）」，R≥1 标注「引用 N 条」；显示「改票 / 改立场」、耗时、token 用量、`truncated` 徽标；`save_full_prompt` 开启时可展开 `data-model.md` `DebateEvent.turn.ok.prompt_text`。
- [X] T034 [P] [US2] 历史与回放面板 `web/src/components/HistoryPanel.tsx`：挂载时 `list_runs`；点选列表或拖入 `.jsonl` 调 `open_replay`，清空画布后对同一 `project()` 渲染；提供「打开记录文件夹」按钮。
- [X] T035 [P] [US2] 设置对话框 `web/src/components/SettingsDialog.tsx`：`save_full_prompt` 开关与 `runs_dir` 路径展示/修改（示例 `D:\Programs\DebateStudio\runs`），调 `save_settings`；提示只影响后续新运行，不迁移旧文件。
- [X] T036 [US2] 应用装配 `web/src/App.tsx`：接入 `Inspector`（卡片选中态）、`HistoryPanel`（回放模式与实时模式共用 `project()`）、`SettingsDialog`；依赖 T029–T035。

**Checkpoint**: US2 独立可验收——回放与实时一致、引用高亮正确、凭据零泄漏（quickstart 场景 7）。

---

## Phase 5: User Story 3 - 数学票型视图与开放独立裁判视图（支持不重跑重裁决）(Priority: P3)

**Goal**: 数学模式展示票型分布、弃权标注、平票黄条；开放模式指定独立裁判匿名综合「共同结论 / 真实分歧」；未指定裁判时回退首个存活席并由 `judge_fallback` 驱动顶栏提示；两种模式都能基于已落盘终轮回答重新裁决，不重跑辩论轮次。

**Independent Test**: 三条终轮假回答分别以 `Answer: 4.`、`$\boxed{4}$`、无格式文本结尾 → 前两者归一化为 `4`、第三者弃权、多数票 `4`；切到开放模式并点「重新综合」后只追加一条 `run.verdict`，FakeTransport 辩论调用次数不增加。

### Tests for User Story 3 ⚠️

- [x] T037 [P] [US3] 抽票与平票单测 `src/core/aggregator.parse.test.ts`：取最后一个非空行并 `trim()`；覆盖 `Answer: 4.`、`Answer: 1,234.56`、`\boxed{4}`、`$\boxed{4}$`，归一化去千分位与末尾句点；抽不到记弃权；平票按归一化数值较小者、非纯数值退回字典序并置 `data-model.md` `Verdict.tie_broken=true`；全弃权不静默出结果；引用 `data-model.md` `VoteBreakdown.votes`、`VoteBreakdown.abstained`、`VoteBreakdown.tie`。
- [x] T038 [P] [US3] 独立裁判与重裁决单测 `src/core/aggregator.synthesis.test.ts`：裁判提示词只含匿名 `Agent 1..N` 与「Consensus / Genuine disagreements / 不加新论点」结构；未指定独立裁判时回退首个存活席并置 `data-model.md` `Verdict.judge_fallback=true`，vote 模式恒 `false`；重裁决只消费既有终轮 `turn.ok`，不产生新的辩论请求；引用 `data-model.md` `Verdict.judge_model`、`Verdict.vote_breakdown`、`Verdict.sources`。
- [x] T039 [P] [US3] 终局视图单测 `web/src/views.test.ts`：vote 票型分布条与弃权标注、tie 黄条、全弃权错误态、synthesis 的 `judgeFallback` 顶栏标志均来自最后一条 `run.verdict`；引用 `data-model.md` `Verdict.final_answer`、`Verdict.judge_model`、`Verdict.judge_fallback`、`Verdict.tie_broken`。

### Implementation for User Story 3

- [x] T040 [US3] 终局逻辑强化 `src/core/aggregator.ts`：按 `data-model.md` 校验规则实现容忍正则（`^Answer:\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\.?$` 与 `^\$?\\boxed\{(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\}\$?$`）、归一化、`VoteBreakdown`、预注册平票、全弃权错误、独立裁判匿名提示词、`judge_fallback`、重裁决纯函数；引用 `data-model.md` `DebateEvent.turn.ok.parsed_answer`、`Verdict.vote_breakdown`、`Verdict.judge_model`、`Verdict.judge_fallback`、`Verdict.tie_broken`、`Verdict.sources`。全部终局逻辑集中此文件。
- [x] T041 [US3] 重裁决编排 `src/core/orchestrator.ts`：新增 `rejudge(mode, judgeModel)`，从当前 run 的终轮 `turn.ok` 直接调用 T040，向同一 JSONL 追加新的 `run.verdict`（`data-model.md` `DebateEvent.run.verdict.verdict`），不重跑任何 turn、不覆盖旧行。
- [x] T042 [US3] 终局投影 `web/src/views.ts`：`VerdictView` 映射 `data-model.md` `Verdict.mode`、`Verdict.final_answer`、`Verdict.vote_breakdown`、`Verdict.judge_model`、`Verdict.judge_fallback`、`Verdict.tie_broken`、`Verdict.early_stop`、`Verdict.sources`；始终取最后一条 `run.verdict`。
- [x] T043 [US3] 终局面板完整化 `web/src/components/VerdictPanel.tsx`：vote 模式票型分布条、弃权标注、平票黄条、全弃权红标与「改用开放模式综合」；synthesis 模式「共同结论 / 真实分歧」两块、裁判模型下拉、「重新综合 / 更换裁判」按钮；引用 `data-model.md` `Verdict.final_answer`、`Verdict.judge_model`。
- [x] T044 [US3] 顶栏偏好提示与模式切换 `web/src/components/TopBar.tsx` + `web/src/App.tsx`：synthesis 且 `Verdict.judge_fallback === true` 时显示非阻塞「可能存在自我偏好」；回放依据同一字段还原，不从 `judge_model` 反推；模式切换走 T041，不重跑。

**Checkpoint**: US3 独立可验收——抽票容忍、平票声明、全弃权纠错、独立裁判与回退提示、重裁决不重跑（quickstart 场景 5）。

---

## Phase 6: User Story 4 - 单代理超时不卡全场，红标提示与单点重试 (Priority: P4)

**Goal**: 单席超时/429/空内容时由 `orchestrator` 独占重试（0.5/1/2s、最多 3 次），格子显示「重试 1/3」；仍失败则红标 `turn.error` 并可单点重试；连续 2 轮失败淘汰置灰；活跃 < 2 提前终局；「停止辩论」经 `cancel_request` 立即断连且不写 `turn.error`。

**Independent Test**: FakeTransport 让第 3 席仅第 1 轮超时 → 显示重试进度、最终 `turn.error`、辩论完成、第 2 轮该席恢复；两个席位连续失败 → 触发淘汰与 `early_stop`；点停止后所有在飞请求被取消、已落盘事件完整。

### Tests for User Story 4 ⚠️

- [x] T045 [P] [US4] 重试与退避单测 `src/core/orchestrator.retry.test.ts`：注入 `sleep` / `now` 假时钟，验证 0.5s/1s/2s 三次退避、上限取 `data-model.md` `EndpointConfig.max_retries`（默认 3）；transient 进度（`{turnId, attempt, maxAttempts, category, nextDelayMs}`）不产生任何 `DebateEvent`；最终 `turn.error` 的 `data-model.md` `DebateEvent.turn.error.retries` 为 3、`DebateEvent.turn.error.error_code` 正确；`auth_or_model` / `bad_request` 不重试。
- [x] T046 [P] [US4] 恢复、淘汰、提前终局与取消单测 `src/core/orchestrator.recovery.test.ts`：单轮失败后该席 `data-model.md` `AgentSeat.status=skipped` 且下一轮沿用上一有效答案；R0 失败不出现在他人 R1 可见块但自身可恢复；连续 2 轮失败置 `data-model.md` `DebateEvent.turn.error.dropped=true` 并转 `AgentSeat.status=dropped`；活跃 < 2 提前终局并置 `data-model.md` `Verdict.early_stop=true`；活跃 = 0 中止且保留事件；停止时取消在飞请求、**不写** `turn.error`；单点重试成功追加新的 `turn.ok`。
- [x] T047 [P] [US4] 错误态投影单测 `web/src/views.test.ts`：`turn.error` 生成红色错误卡、`retries` / `error_code` 可见、`dropped` 席位置灰、`earlyStop` 进入 `runMeta`；transient 重试态不进入回放投影；引用 `data-model.md` `DebateEvent.turn.error.error_code`、`DebateEvent.turn.error.retries`、`DebateEvent.turn.error.dropped`。

### Implementation for User Story 4

- [x] T048 [US4] 重试与恢复编排 `src/core/orchestrator.ts`：实现唯一归属的重试/指数退避（可注入时钟）、可重试与非可重试分类、transient 进度回调、失败落 `turn.error`（`data-model.md` `DebateEvent.turn.error.turn_id`、`DebateEvent.turn.error.round`、`DebateEvent.turn.error.agent_id`、`DebateEvent.turn.error.seen_turn_ids`、`DebateEvent.turn.error.prompt_sha256`、`DebateEvent.turn.error.prompt_chars`、`DebateEvent.turn.error.error` ≤500 字符、`DebateEvent.turn.error.latency_ms`）、`AgentSeat.status` 迁移、连败 2 轮淘汰、活跃 < 2 提前终局、活跃 = 0 中止、停止/取消（不写 `turn.error`）、`retryTurn(turnId)` 单点重试。Rust 网络层不重试（T008）。
- [x] T049 [US4] 错误态投影 `web/src/views.ts`：`TurnView` 支持错误类型与 `retries` / `dropped`；`AgentSeat.status` 映射为画布置灰、`ViewState.runMeta.earlyStop`；transient 重试通过独立状态通道，不混入事件流。
- [x] T050 [P] [US4] 画布错误态 `web/src/components/Canvas.tsx`：错误格红标原因、「重试 1/3」进度徽标、「单点重试」按钮（调 `retryTurn`）；`dropped` 席位置灰并标注「已淘汰」。
- [x] T051 [P] [US4] 取消支持 `web/src/tauriTransport.ts`：跟踪所有在飞 `request_id`，暴露 `cancelAll()` 逐个 `invoke("cancel_request")`；把 `cancelled` 结果当作中止信号而非失败。
- [x] T052 [US4] 停止辩论与提前终局提示 `web/src/App.tsx` + `web/src/components/TopBar.tsx`：顶栏「停止辩论」按钮调用 `cancelAll()` 并停止后续调度，已完成事件保留；活跃 < 2 时显示非阻塞告警「活跃代理不足，已提前终局」。

**Checkpoint**: US4 独立可验收——单点超时不阻塞、重试可见、淘汰与提前终局、停止即断连（quickstart 场景 6）。

---

## Phase 7: Polish & Cross-Cutting Concerns

**Purpose**: 安全审计、文档、全量验证与发布物验收。

- [x] T053 [P] 凭据巡检脚本 `scripts/check-secrets.ts` + `package.json` 的 `check:secrets` 脚本：扫描 `{runs_dir}` 样例、导出内容与序列化事件，断言 `data-model.md` `EndpointConfig.api_key`、`Authorization`、`Bearer sk-` 零命中。
- [x] T054 [P] 凭据库降级文案 `src-tauri/src/secure.rs`：Linux 无 Secret Service 等不可用场景返回可读错误并透传到 UI；补 `#[cfg(test)]` 错误分支测试（Windows/macOS 主路径不受影响）。
- [x] T055 [P] 文档更新 `README.md`：架构四层、`runs_dir` 默认与改盘方法、凭据存储边界、测试命令、与 quickstart 的链接。
- [x] T056 执行 [quickstart.md](quickstart.md) 场景 1–8（含 FakeTransport 离线全流程与真网关冒烟），把结果与缺陷记入 `specs/001-pure-debate/quickstart.md`；缺陷回填对应任务并修复。
- [x] T057 全量测试：`bun run core:test` + `cargo test --manifest-path src-tauri/Cargo.toml`（命令定义在 `package.json` / `src-tauri/Cargo.toml`），确认 SC-004 / SC-002 达标并记录到 `specs/001-pure-debate/quickstart.md`。
- [x] T058 发布物验收：`bun run tauri build` 的 release 产物测安装包 < 20 MB、冷启动至可输入界面 < 2 秒（SC-001），配置见 `src-tauri/tauri.conf.json`，结果记录到 `specs/001-pure-debate/quickstart.md`；dev 模式不作为验收依据。
- [x] T059 宪法与依赖审计：检查 `src-tauri/Cargo.toml`、`web/package.json` 无厂商 AI SDK / stronghold / 重型框架；全局检索确认重试与退避只出现在 `src/core/orchestrator.ts`，Rust `src-tauri/src/network.rs` 无重试循环；结论写入 `README.md`。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: 无依赖，可立即开始；T002–T004 在 T001 后可并行。
- **Foundational (Phase 2)**: 依赖 Setup；**阻塞所有用户故事**。T005–T011 可并行；T012 依赖 T008/T009；T013 依赖 T008–T012。
- **User Stories (Phase 3–6)**: 均依赖 Foundational。US1 先落地核心协议/编排/投影；US2–US4 在此基础上按优先级推进，但各有独立测试入口。
- **Polish (Phase 7)**: 依赖所选用户故事完成。

### User Story Dependencies

- **US1 (P1)**: Foundational 完成后即可；无其他故事依赖。T019 依赖 T017/T018；T026 依赖 T017–T025。
- **US2 (P2)**: Foundational 完成后可开始；复用 US1 的 `views.ts` / `App.tsx`（T029 依赖 T020，T036 依赖 T033–T035）；测试可独立运行。
- **US3 (P3)**: 复用 US1 的 `aggregator.ts` 基线（T040 依赖 T018）与 `orchestrator.ts`；FakeTransport 单测可完全独立。
- **US4 (P4)**: 复用 US1 的 `orchestrator.ts`（T048 依赖 T019）与画布；`retry.test.ts` / `recovery.test.ts` 独立可跑。
- **建议顺序**: US1 → US2 → US3 → US4（P1→P4）；人员充足时 US2/US3/US4 可在 Foundational + US1 骨架后并行，但不得同时修改 `src/core/orchestrator.ts`（T019/T030/T041/T048）与 `src/core/aggregator.ts`（T018/T040）。

### Within Each User Story

- 测试先行并确认失败 → 核心纯逻辑 → 投影 → UI → 装配。
- `src/core/` 不依赖 UI / Tauri；`views.ts` 只读事件；Rust 只做机制（单次请求、取消、落盘、凭据）。
- 每个 checkpoint 独立验收后再进入下一优先级。

### Parallel Opportunities

- Setup: T002 / T003 / T004。
- Foundational: T005–T011（7 个不同文件）；T006 可随 T005 同步编写（测试先行）。
- US1: T014 / T015 / T016 并行；T017 / T018 / T020 / T021 / T022 / T023 / T024 / T025 不同文件可并行；T019 依赖 T017/T018，T026 最后装配。
- US2: T027 / T028 并行；T029 / T030 / T031 / T033 / T034 / T035 不同文件可并行；T032 依赖 T031，T036 最后装配。
- US3: T037 / T038 / T039 并行；T040 → T041/T042 → T043/T044。
- US4: T045 / T046 / T047 并行；T048 → T049/T050/T051 → T052。
- Polish: T053 / T054 / T055 并行；T056–T059 顺序执行。

---

## Parallel Example: User Story 1

```bash
# 测试先行（三个不同文件）
Task: "T014 [P] [US1] 协议单测 src/core/protocol.test.ts"
Task: "T015 [P] [US1] 编排主流程单测 src/core/orchestrator.test.ts"
Task: "T016 [P] [US1] 视图投影单测 web/src/views.test.ts"

# 核心与 UI 组件并行（不同文件）
Task: "T017 [P] [US1] 提示词协议 src/core/protocol.ts"
Task: "T018 [P] [US1] 终局基线 src/core/aggregator.ts"
Task: "T020 [P] [US1] 视图投影 web/src/views.ts"
Task: "T022 [P] [US1] 左侧配置面板 web/src/components/ConfigPanel.tsx"
Task: "T023 [P] [US1] 主画布 web/src/components/Canvas.tsx"
Task: "T024 [P] [US1] 终局面板 web/src/components/VerdictPanel.tsx"
```

## Parallel Example: User Story 4

```bash
Task: "T045 [P] [US4] 重试与退避单测 src/core/orchestrator.retry.test.ts"
Task: "T046 [P] [US4] 恢复/淘汰/提前终局/取消单测 src/core/orchestrator.recovery.test.ts"
Task: "T047 [P] [US4] 错误态投影单测 web/src/views.test.ts"

# 实现阶段不同文件并行
Task: "T049 [US4] 错误态投影 web/src/views.ts"
Task: "T050 [P] [US4] 画布错误态 web/src/components/Canvas.tsx"
Task: "T051 [P] [US4] 取消支持 web/src/tauriTransport.ts"
```

---

## Implementation Strategy

### MVP First (User Story 1 Only)

1. 完成 Phase 1 Setup（T001–T004）。
2. 完成 Phase 2 Foundational（T005–T013）——阻塞项，必须先全绿。
3. 完成 Phase 3 US1（T014–T026）。
4. **STOP and VALIDATE**：用 FakeTransport 跑 3 席 2 轮，核对 1 + 9 + 1 事件；再用本机 Magpie 冒烟 quickstart 场景 1–4。
5. 可交付 MVP：一屏配置、实时辩论、基础终局、JSONL 落盘。

### Incremental Delivery

1. Setup + Foundational → 骨架与机制层就绪。
2. US1 → 独立验收 → MVP。
3. US2 → 溯源与回放 → 独立验收。
4. US3 → 票型/独立裁判/重裁决 → 独立验收。
5. US4 → 重试/淘汰/停止 → 独立验收。
6. Polish → 安全巡检、quickstart、release SC-001。

### Parallel Team Strategy

1. 全员先完成 Setup + Foundational（T001–T013）。
2. US1 骨架（T017–T019、T026）优先落地，避免多人同时改 `orchestrator.ts` / `aggregator.ts`。
3. 之后：A 负责 US2（runs/回放/检查器），B 负责 US3（aggregator/终局面板），C 负责 US4（重试/取消/错误 UI）；`orchestrator.ts` 的改动按 US2→US3→US4 串行合入。

---

## Notes

- **轮数语义**：`rounds` 是修订轮数，实际发言轮为 `0..rounds`（共 `rounds+1` 轮）。`rounds=2` + 3 席 = 9 条 `turn`，与 quickstart 场景 4/7 的行数一致。
- **测试必选**：SC-004 要求 ≥10 个核心用例；每个故事先写测试并确认失败。
- **`[P]` 含义**：不同文件且不依赖未完成任务；同文件任务（如 `App.tsx`、`orchestrator.ts`、`views.ts`）不得并行。
- **凭据边界**：前端永不持有 key；TS `sanitizeEvent` 只做结构与 `Bearer` 模式清洗，真实 key 字面量替换只在 Rust `strip_secrets`。
- **事件流 append-only**：`run.verdict` 可多条，最后一条为当前终局；投影与测试不得假设只有一条。
- **Rust 不重试**：重试/退避唯一归属 `src/core/orchestrator.ts`；每次重试都是一次新的 IPC `chat`。
- 每完成一个任务或一组逻辑任务提交一次；提交信息说明对应任务 ID 与故事。