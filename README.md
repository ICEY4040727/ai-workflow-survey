# Debate Studio

Debate Studio 是一个独立的桌面工作台，把 Du et al. 2023 的 **Multi-Agent Debate**（自我修订变体）做成一屏可视、可回放、可审计的小工具。

- Tauri 2（Rust 壳）提供原生窗口、系统凭据库与唯一出网路径。
- Bun + TypeScript + Preact 负责协议、终局裁决、事件流与界面。
- 无插件、无浏览器标签栏、无厂商 SDK。

## 架构（FR-010）

```text
Protocol   src/core/protocol.ts      提示词模板 / 可见性拼接 / 截断（纯函数）
Transport  src/core/transport.ts     Transport 接口 + FakeTransport（离线测试）
Aggregator src/core/aggregator.ts    全部终局逻辑（投票 / 合成 / 重裁决）
EventSink  src/core/events.ts        DebateEvent 判别联合 + JSONL 追加
```

重试、指数退避与连败淘汰**只在** `src/core/orchestrator.ts`。`src-tauri/src/network.rs` 只做单次请求与错误分类，绝不重试。

## 凭据边界

- API key 只存系统凭据库：Windows Credential Manager / macOS Keychain / Linux Secret Service（`src-tauri/src/secure.rs`）。
- 前端、IPC 返回体（`EndpointMeta` 无 `api_key` 字段）、JSONL 事件流与日志均不携带 key。
- `save_endpoint` 是 key 进入应用的唯一入口；key 经 IPC 写入 keyring，之后只活在 Rust 侧。
- 凭据库不可用 / 被锁定时，保存端点返回可读中文错误并透传到设置面板 `.form-error`；无鉴权端点可不填 key。
- 巡检：`bun run check:secrets` 扫描 `smoke-runs/` 与本机 `runs_dir` 样例，断言 `api_key` / `Authorization` / `Bearer sk-` 零命中。

## 命令

```sh
bun install                              # 安装根与 web workspace 依赖
bun run dev                              # 仅前端（浏览器预览；Tauri 内自动走 IPC）
bun run tauri dev                        # 启动桌面应用
bun run core:test                        # bun test src/core web/src
bun run typecheck                        # tsc --noEmit（strict）
bun run check:secrets                    # 凭据巡检（T053）
cargo test --manifest-path src-tauri/Cargo.toml
bun run tauri build                      # 打包桌面应用
```

## 数据与配置

- 事件流：`{runs_dir}/<run_id>.jsonl`，append-only。
- 默认 `runs_dir = app_data_dir()/runs/`（Windows：`%APPDATA%\com.debatestudio.desktop\runs\`）。
- 改盘：设置 → 记录目录，填绝对路径（如 `D:\Programs\DebateStudio\runs`），仅接受绝对路径；历史文件不会自动迁移。
- 端点元数据：`app_config_dir()/endpoints.json`（不含 key）。
- 设置：`app_config_dir()/settings.json`（仅 `runs_dir` 与 `save_full_prompt`）。

## 事件流

每行一个 `DebateEvent`，`z.discriminatedUnion("type", ...)`：

- `run.start`：问题、模式、轮数、席位快照、截断上限、模板版本、`schema: 2`
- `turn.ok` / `turn.error`：轮内每次发言（含 `seen_turn_ids`、prompt 指纹）
- `run.verdict`：终局；可多条，最后一条为当前终局

实时渲染、JSONL 落盘与历史回放消费同一结构（SC-003）。

## 当前范围

US1–US4 已完成：配置与首轮辩论（US1）、溯源与回放（US2）、票型与独立裁判（US3）、失败恢复 / 单点重试 / 连败淘汰 / 提前终局 / 停止（US4）。

## 验证手册

从零跑通第一场辩论的场景 1–8 与成功标准记录见 [specs/001-pure-debate/quickstart.md](specs/001-pure-debate/quickstart.md)。

## 依赖与重试审计（T059）

- `src-tauri/Cargo.toml`：tauri 2、reqwest 0.12（rustls）、tokio、keyring 3（windows-native / apple-native）。无厂商 AI SDK、无 stronghold、无重型框架。
- `web/package.json` 与根 `package.json`：preact、zod、@tauri-apps/api、vite、typescript。无 openai / anthropic / google 等厂商 SDK。
- 全局检索确认重试与指数退避只出现在 `src/core/orchestrator.ts`；`src-tauri/src/network.rs` 无重试循环（单次请求 + 错误分类）。