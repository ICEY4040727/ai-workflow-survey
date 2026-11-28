# Implementation Plan: Debate Studio（纯辩论桌面工作台）

**Branch**: `001-pure-debate` | **Date**: 2026-11-28 | **Spec**: [spec.md](spec.md)

## Summary

实现 Du et al. 2023 的 Multi-Agent Debate 作为**轻量独立桌面应用**（Debate Studio）：左栏配置端点与 2–6 个代理席位、主画布按「轮次 × 代理」多栏实时展开每一轮发言、右栏固定呈现终局（数学投票 / 开放独立裁判）与一键复制导出；`{runs_dir}/<时间戳>.jsonl`（默认 `app_data_dir()/runs/`，设置项可改到 D 盘）落盘完整事件流，前端实时渲染与历史回放消费同一套事件结构。Rust(Tauri) 负责独立窗口、安全存储（API key 只存系统凭据库）、HTTP 出网（**单次请求 + 错误分类，不做重试**）与本地注入；Bun(TypeScript) 负责协议、终局裁决、事件存储与前端构建；**重试/退避/连败淘汰的归属唯一在 `src/core/orchestrator.ts`**；协议核心与 UI 框架无依赖，注入 FakeTransport 即可离线测全流程（含重试）。

与 claude-council / imohitparkash 单文件 CLI 的差别：协议忠实（自我修订而非定向反驳）、四层职责分离（Protocol / Transport / Aggregator / EventSink，见 FR-010）、桌面形态一屏可视、可无损回放、不碰任何插件与浏览器标签栏。

## Technical Context

**应用形态**: 独立桌面应用（Tauri 2 提供系统原生 WebView 独立窗口、本地安全存储与系统图标；无浏览器标签栏）。支持 Windows 与 macOS（spec FR-002）；开发机为 Windows。

**Language/Version 双层栈**:

- 桌面壳（宿主与网络层）: **Rust**（本机 rustc/cargo 1.99.1，Tauri 2）。
- 前端 + 协议 + 终局 + 事件存储: **TypeScript + Bun**（本机 bun 1.4.4 / node v24.15.0 / npm 11.12.1）。Bun 同时承担前端构建与协议单测（`bun test`，无网络）。

**Frontend framework**: **Preact**（~3 KB，Vite 打包；三栏实时剧场 + 点击高亮引用无需手写 Vanilla DOM）。

**Primary Dependencies**:

- Rust 侧: `tauri`（2.x）、`reqwest`（出网）、`keyring`（**直接走系统凭据库** Windows Credential Manager / macOS Keychain / Linux Secret Service，零主密码）、`tokio-util`（`CancellationToken` 用于取消在飞请求）、`serde`/`serde_json`。**不用 `tauri-plugin-stronghold`**（每次要用户输主密码解锁保险库，轻量小工具体验差）。
- TS 侧: `@tauri-apps/api`、`preact`、`zod`（结构化 schema 校验，替代 Python 的 pydantic 角色）、Vite（前端构建）；测试用 `bun test`。
- **不用** AutoGen / LangGraph / CrewAI / openai SDK；不引入重型前端框架。

**Storage**: 事件 JSONL 写到 **`{runs_dir}/<时间戳>.jsonl`**；`runs_dir` 是设置项，**默认 `app_data_dir()/runs/`**（Windows 下默认 `%APPDATA%\<app>\runs\`），可一键改到 D 盘（如 `D:\Programs\DebateStudio\runs`）；打包后的 Program Files 目录通常无写权限，不能默认写 `runs/`。界面提供「打开记录文件夹」按钮。API key 存 `keyring`（系统凭据库）。无数据库。

**Testing**: `bun test` 覆盖协议（可见性、截断）、**重试/指数退避/连败淘汰/提前终局（唯一归属）**、终局（抽票/平票/弃权/合成）、事件序列化与剥秘；`cargo test` 覆盖 Rust 壳的单次请求与错误分类、key 注入、取消、事件 sink 边界；注入 `FakeTransport` 离线跑通全部核心流程（含重试进度）、不对真实网关打请求。

**Target Platform**: Windows 11 与 macOS；开发机为 Windows。

**Project Type**: Tauri 应用（`src-tauri/` Rust 壳 + `web/` Preact 前端 + `src/core/` 共享协议/终局/事件 TS 模块）。

**Performance Goals**: 冷启动至可输入界面 < 2 秒（SC-001）；一场 3 代理 × 2 轮辩论端到端 < 2 分钟（SC-002）；轮内代理并发请求，轮间同步栅栏（第 t 轮全部结束后才发第 t+1 轮）。

**Constraints**:
- 单机、单进程；默认超时 120s/请求。
- **重试与指数退避（默认 3 次，0.5/1/2s）唯一归属 `src/core/orchestrator.ts`**；`src-tauri/src/network.rs` 只做**单次请求 + 错误分类**（timeout / 429 / http_error / empty 等），**绝不重试**。前端通过 orchestrator 的 transient 重试进度通道显示「重试 1/3」（不落 JSONL）。
- 取消：Rust 侧按 `request_id` 维护 `abort_handle`，`cancel_request(request_id)` IPC 立即断网，不后台空等 120s。
- HTTP 只在 Rust 壳内发生，前端不直接出网；API key 不进前端、不进 argv、不进 JSONL/日志；不依赖浏览器标签栏。

**Scale/Scope**: 2–6 个席位、0–5 轮、单问题一次运行；记录文件单场通常 < 1 MB。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原则 | 状态 | 依据 |
|---|---|---|
| I. 网关无关 | ✅ | 端点与 key 由用户配置（本机/多远端/官方均可），经 Rust 壳注入，无厂商 SDK |
| II. 界面优先 | ✅ | 独立桌面界面；协议/终局/事件核心框架无关、可注入离线测试；不再维护 reference CLI |
| III. 结构化产出 | ✅ | 统一 `DebateEvent` 事件流（run.start / turn.ok / turn.error / run.verdict）逐行 JSONL，实时渲染与回放消费同一结构 |
| IV. 测试优先 | ✅ | 协议/终局/事件纯函数化；重试唯一在 orchestrator，FakeTransport 可测全程；Rust 侧 `cargo test` |
| V. 简单可观测 | ✅ | 不做插件/GUI 框架/分布式/第三语言；事件流即观测面 |
| VI. 凭证卫生 | ✅ | key 只存 `keyring` 系统凭据库，HTTP 在 Rust 侧本地注入，前端/事件流/日志零泄漏 |
| VII. Windows 可运行 | ✅ | Tauri WebView2 + Rust 跨平台依赖；runs 写 `app_data_dir()` 规避 Program Files 权限 |

无违规，无需 Complexity Tracking 豁免。

## Project Structure

### Documentation (this feature)

```text
specs/001-pure-debate/
├── plan.md              # 本文件
├── research.md          # Phase 0 输出
├── data-model.md        # Phase 1 输出
├── quickstart.md        # Phase 1 输出
├── contracts/           # Phase 1 输出
│   ├── events.md        # DebateEvent 事件流 schema（实时渲染与回放共用）
│   ├── gateway.md       # OpenAI 兼容端点契约（view-only：证据，机制在 Rust）
│   └── frontend.md      # 前端视图 ←→ Rust 壳的 IPC 契约 + 回放数据契约
└── tasks.md             # Phase 2 输出（/speckit-tasks 生成，此处不建）
```

### Source Code（仓库根）

```text
src/core/                 # 框架无关核心（TS，纯逻辑，无 UI）—— webview 与 bun test 共用同一份
├── protocol.ts           # 只做：提示词模板、可见性拼接（seen_turn_ids）、超长截断
├── aggregator.ts         # 全部终局逻辑：math 解析/投票/平票/弃权；open 独立裁判合成；重裁决
├── events.ts             # DebateEvent 判别联合（z.discriminatedUnion("type")）+ 序列化/剥秘
├── orchestrator.ts       # 轮次循环、轮内并发、栅栏、**重试与指数退避（唯一归属）**、连败淘汰、提前终局、停止/取消、单点重试
└── transport.ts          # Transport 接口（单次请求）+ FakeTransport（测试注入，含延迟/错误模拟）

src-tauri/
├── src/lib.rs            # Tauri 2 入口：IPC handlers（含 cancel_request）、状态注入
├── src/network.rs        # reqwest 单次请求 + 错误分类（timeout/429/http_error/empty…），**无重试**；按 request_id 维护 abort_handle
├── src/secure.rs         # keyring 安全存储（系统凭据库），API key 只在此层
├── src/eventsink.rs      # `runs_dir`（默认 app_data_dir()/runs/）下 JSONL 追加写、剥秘；收 serde_json::Value，不镜像 TS 结构体
├── capabilities/default.json  # Tauri 2 权限（目录小写 capabilities）
└── Cargo.toml

web/                      # Bun/TS 前端（Vite + Preact），无 key、无直接出网
├── src/App.tsx           # 左配置栏 / 主画布（轮次×代理）/ 右终局面板 / 检查器 / 历史
├── src/views.ts          # 事件→视图投影（渲染与回放共用同一投影）
└── ...
```

前端并不复制协议逻辑：`web/src/views.ts` 只做「事件 → 视图」的纯投影，实时渲染与历史回放共用同一投影函数，从根源上保证 SC-003 的「回放与实时 100% 一致」。

**Structure Decision**: 四层分离是「优雅」的关键，对应 FR-010：`Protocol`（提示词/可见性/截断，纯函数）、`Transport`（单次请求，可整体替换，FakeTransport 离线）、`Aggregator`（终局裁决全在此）、`EventSink`（只落盘事件流）。`orchestrator` 把重试/退避/淘汰/取消等**策略**集中为唯一归属，Rust 壳只保留窗口 + 单次 Outbound HTTP + 机制（abort_handle）+ 安全存储，不藏任何协议/重试逻辑。事件 schema 只在 TS `events.ts` 一处定义（`z.discriminatedUnion("type")`）；`eventsink.rs` 直接收 `serde_json::Value` 后剥秘追加，不定义镜像结构体，杜绝跨语言字段漂移。不使用 imohitparkash 式单文件，也不引入任何重型编排框架。

## Complexity Tracking

无宪法违规，无需豁免。