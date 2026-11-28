# Multi-Debate Constitution

## Core Principles

### I. 网关无关
所有模型调用走用户指定的 OpenAI 兼容端点（本机 Magpie、中转站、官方 API 均可），工具不绑定任何一家厂商，不内嵌 API key。

### II. 界面优先
功能以独立桌面界面暴露，且逻辑与 UI 框架解耦：协议/终局/事件核心是纯逻辑，可被图形界面（Tauri）与测试共同消费。不维护独立的 Python/CLI 参考实现，避免第三语言带来的文档与代码漂移。

### III. 结构化产出
每一轮每个代理的作答、批评与终局都以结构化 JSONL 落盘，可回放、可审计、可统计一致性，实时渲染与历史回放消费同一套事件流。

### IV. 测试优先
核心编排逻辑（轮次推进、可见性拼接、终局分流、重试）必须有单元测试先行；网关调用用注入的假客户端测，不打真实网络。

### V. 简单可观测
不为「通用多代理框架」过度设计：不做插件系统、不做分布式；为多模型辩论的二维交锋提供一屏可视的桌面工作台。并发、超时、token 用量都要可见。

### VI. 凭证卫生
API key 只存操作系统凭据库（`keyring`：Windows Credential Manager / macOS Keychain / Linux Secret Service），不写入日志、不进 argv、不进前端渲染层、不进落盘的对话记录。

### VII. Windows 可运行
默认目标平台含 Windows（当前开发机），路径、编码、并发都按跨平台写；软件安装位置遵循用户全局约定。

## Additional Constraints

- 默认形态：Tauri（Rust 壳）+ Bun（TypeScript 核心/前端，Preact 视图），核心逻辑框架无关、可注入离线测试；不维护独立的 Python/CLI 实现。
- 保持最小依赖面：不引入厂商 AI SDK、重型多智能体框架或重型前端框架；底层优先选用轻量原生网络、系统凭据库（keyring）与轻量视图库（Preact）；**重试与指数退避唯一归属 `src/core/orchestrator.ts`，Rust 网络层只做单次请求与错误分类**。
- 模型端点由用户在桌面壳配置（多端点并存，spec FR-004）；key 只经由 Rust 壳安全存储，不进前端、不进 event 流、不进 argv。
- 辩论逻辑忠实于 Du et al. 2023：第 0 轮独立作答，后续轮自我修订，数学题多数投票、开放题合成终局。

## Development Workflow

- 中大型改动先过 Spec-Kit（spec → plan → tasks）。
- 交付前跑 `bun run core:test` + `cargo test --manifest-path src-tauri/Cargo.toml`，并至少完成一条 quickstart 里的真实端点冒烟（或注入 FakeTransport 的等价场景）。
- 复杂度要有理由：每个模块回答「为什么需要它」。

**Version**: 1.0.1 | **Ratified**: 2026-11-28 | **Last Amended**: 2026-11-28