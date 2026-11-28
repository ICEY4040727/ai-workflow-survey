# Quickstart: 001-pure-debate（Debate Studio）

从零到跑通第一场辩论的验证指南。实现细节见 [plan.md](plan.md)、[contracts/](contracts/)。

## 前置

- Rust 工具链（本机 rustc/cargo 1.99.1）+ Bun（1.4.4）+ Node（24）
- 至少一个 OpenAI 兼容端点：本机 Magpie `http://127.0.0.1:3425`（无鉴权）、Ollama 或任意云端中转站
- Windows：保证 WebView2（Win11 自带）；macOS 用系统 WebView

## 安装与自检

```bash
bun install          # web/ + src/core/ 依赖
cargo build --manifest-path src-tauri/Cargo.toml   # src-tauri/ 壳（首次较慢，出本地二进制）
bun run dev          # Tauri dev 窗口打开（前端 + 壳）
```

预期：无浏览器标签栏的独立窗口出现；顶栏显示版本与「端点未配置」提示。

## 触发打磨

`✶ Insight ─────────────────────────────────────`
桌面应用的验证是「**可用性验证 + 离线协议验证**」两条腿：quickstart 场景 1–2 是配置与启动门槛，3 是 FakeTransport 离线全流程（不打真网关），4–7 是真网关冒烟与回放一致性，8 是单测全绿（SC-004）。核心协议验证全靠 FakeTransport 落盘 JSONL 后重开验证，等价于「注入假客户端等效场景」。记录文件默认写到 `app_data_dir()/runs/`（Windows：`%APPDATA%\<app>\runs\`；设置里可把 `runs_dir` 一键改到 D 盘，如 `D:\Programs\DebateStudio\runs`），因此场景 4/7 需要点「打开记录文件夹」定位，而不是在安装目录找。
`─────────────────────────────────────────────────`

## 场景 1：零配置门槛（不发请求）

打开桌面应用，未配置端点时：

- 预期：「开始辩论」置灰；左栏提示「至少配置 1 个可用端点 / 至少 2 个代理席位」（US1 场景 3）。
- 在左栏端点管理中添加一个本机无鉴权端点（base_url 填 `http://127.0.0.1:3425`；填 `...:3425/v1` 或 `.../v1/chat/completions` 也一样，保存时自动归一化），不填 key。

## 场景 2：配置后拖动滑杆 / 勾选席位

- 勾选 3 个席位（可同模型多席、各配人设），轮数选 2，模式「数学投票」。
- 打开「预览提示词（Dry Run）」（US1 场景 4 / FR-009）。

预期：不发起真实模型调用；直接展示席位表 + 每席第 0 轮提示词模板（由 `src/core/protocol.ts` 生成）；「开始辩论」变为可点。

## 场景 3：FakeTransport 离线全流程（SC-004 核心）

注入 FakeTransport（TS 测试内）跑 3 代理 2 轮，校验：

```bash
bun run core:test
```

预期：全绿；覆盖可见性隔离（R0 seen=null）、R1+ 引用拼接、math 抽票容忍（`Answer: 4.`、`Answer: 1,234.56`、`\boxed{4}`、`$\boxed{4}$` 均归一化）、平票打破、全弃权、独立裁判与回退（未指定回退首个存活席）、**orchestrator 独占的重试/指数退避与「重试 1/3」进度（transient）**、单轮失败恢复、连败淘汰、活跃不足提前终局、取消（`cancelled` 不产生 `turn.error`）、API key 零泄漏（events.test）。

## 场景 4：真实一场（math 投票）

确认 Magpie/Ollama 已启动，且席位模型 id 在 `/v1/models` 存在：

1. 端点 + 席位配置好，模式「数学投票」、轮数 2。
2. 点击「开始辩论」；主画布逐栏实时刷新 3 席 × 3 轮。
3. 右侧终局面板显示票型分布条 + 弃权标注。

预期：`{runs_dir}/<时间戳>.jsonl`（默认 `app_data_dir()/runs/`）落盘完整事件流（点顶栏「打开记录文件夹」定位）；每行 `JSON.parse` 不报错；行数 = 1 run.start + 9 turn + 1 verdict。
顶栏无错误告警；`runs/` 内文件和导出内容**全文检索 `api_key` / `Bearer sk-` 零命中**（US2 场景 3）。

## 场景 5：开放共识（独立裁判）+ 不重跑重裁决（US3）

1. 换模式「开放共识」；下拉指定独立裁判模型（如 `codearts/deepseek-v4.1-flash`）。
2. 终局面板显示「共同结论」与「真实分歧」两块。若未指定独立裁判而回退首个存活席，顶栏显示「可能存在自我偏好」；该提示由 `verdict.judge_fallback` 驱动，回放同样还原。
3. 点「改用开放裁判重新综合」（或换裁判），预期：直接基于同一批终轮回答生成/重合成，**不重跑辩论轮次**；新的 `run.verdict` 追加到同一 JSONL。

## 场景 6：单点重试 / 连败淘汰 / 提前终局 / 停止（US4）

FakeTransport 注入：

- 第 3 席仅第 1 轮超时（连续失败 2 轮会直接淘汰，不再参与）→ 该列显示「重试 1/3」（transient，未生效前不落盘）→ 重试耗尽后红标错误；辩论照常完成并出终局；JSONL 只写最终一条 `turn.error`；恢复后第 2 轮该席参与（沿用其第 0 轮有效答案）。
- 2 个席位连续失败 → 活跃 < 2 → 顶栏非阻塞告警「活跃代理不足，已提前终局」，用存活者走终局。
- 辩论中点「停止辩论」→ 对每个在飞 turn 调用 `cancel_request(request_id)`，**立即断开 HTTP**（不空等 120s）；已完成的发言与 JSONL 完整保留；主动取消**不写** `turn.error`。

（对应 US4 场景 1–3，均可由 `bun run core:test` 覆盖；取消的 Rust 侧断连由 `cargo test --manifest-path src-tauri/Cargo.toml` 覆盖。）

## 场景 7：回放一致性（SC-003）

debate 完成后清空画布 →「历史记录」点选或拖入该 `.jsonl` → 画布还原 run.start + turn + verdict 完整视图；点击 Round 1 卡片能高亮对应 Round 0 引用；与实时运行结果 100% 一致。回放不显示 transient 重试中间态（事件流只含最终结果）。

## 场景 8：单测 / 壳测全绿（SC-004 / SC-001/SC-002 可量化）

```bash
bun run core:test   # 协议/终局/事件/编排/transport 全绿（≥10 核心用例，含重试与取消）
cargo test --manifest-path src-tauri/Cargo.toml   # Rust 壳：network 单次请求/错误分类、cancel_request 断连、secure 剥 key、eventsink 落盘
```

- SC-001：对 `bun run tauri build` 的 release 产物测安装包体积 < 20 MB、冷启动至可输入界面 < 2 秒（dev 模式会起 Vite 且为 debug 构建，不能用于验收）。
- SC-002：一场 3 代理 2 轮同域模型 < 2 分钟；前端实时刷新无卡顿。

## 边界提醒

- 问题语言任意；提示词指令为英文是刻意的（协议稳定），模型通常跟随问题语言作答。
- 不要把 API key 写进问题文本或席位人设（写入虽剥除，但那是最后防线）。
- key 只存在桌面壳的 `keyring` 系统凭据库（Windows Credential Manager / macOS Keychain），前端、JSONL、导出、日志均零接触（FR-011）。
- 与 claude-council 插件无关：本工具不读也不写 `~/.claude/plugins/...`；Magpie 只是可选的网关之一。
- Windows 下默认 `app_data_dir()` 在 `C:\Users\<user>\AppData\Roaming\<app>`；不想把记录放 C 盘，就在设置里把 `runs_dir` 改到 D 盘。