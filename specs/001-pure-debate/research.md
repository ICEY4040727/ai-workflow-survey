# Research: Debate Studio（纯辩论桌面工作台）

Feature: 001-pure-debate · Date: 2026-11-28

本文回答 spec 与 plan 中全部 NEEDS CLARIFICATION / 技术选型问题。每项按 Decision / Rationale / Alternatives 组织。

## R-1 协议忠实度：以哪个版本为「纯辩论」

**Decision**: 以 Du et al. 2023（*Improving Factuality and Reasoning in Language Models through Multiagent Debate*）的「自我修订」变体为准，而不是定向反驳变体。第 0 轮独立作答；第 t 轮代理 i 收到 (问题, 自己上一轮有效答案, 其他存活代理上一轮有效答案)，产出批评 + 修订。

**Rationale**: 用户明确「更喜欢纯辩论的思路」。该论文的核心机制正是「自我修订」，被 ChatEval、DebateLLM、Society of Minds 等后续工作普遍复用。

**Alternatives**:
- 定向反驳（claude-council 式）：对抗性强但偏离原论文，且其实现形态是用户嫌弃的对象。
- Du et al. 另一变体（代理互相投票淘汰）：更接近 tournament，不是「开会互辩」。
- DebateLLM 的 Society of Minds / Multi-Persona：无互辩或同人设扮演，归入「其他协议」，v1 不做。

## R-2 应用形态与运行时

**Decision**: **Tauri 2（Rust 壳 + 系统原生 WebView）+ Bun（TypeScript 前端/核心/测试）**，独立桌面应用形态，无浏览器标签栏。Windows 与 macOS 双平台（spec FR-002）。

**Rationale**: 新 spec 明确「不要 CLI、要更轻量、独立软件形态的图形化工具，不用在浏览器里切标签页」。Tauri 基于各系统自带 WebView，安装包小（SC-001 目标 < 20 MB）、冷启动快（< 2 秒）；Rust 壳顺带解决两件浏览器做不了的事：系统级安全存储放 API key（FR-011），以及从桌面进程出网绕过 WebView 的 CORS（FR-004 多端点跨网关）。Bun 提供极快的 TS 构建与 `bun test` 单测。本机 bun 1.4.4 / node 24 / Rust 1.99 已齐备。

**Alternatives**:
- Electron：生态最熟，但打包 ~100 MB+、依赖 Chromium，违反 SC-001 的轻量目标。
- Python + pywebview：spec Assumptions 认可的备选（如需纯 Python 后端可切换），但本机 JS 工具链齐备、前端生态成熟，Tauri+Bun 为首选。
- 纯 Web（浏览器开标签页）：正是用户明确不要的体验。

## R-3 依赖面

**Decision**:
- Rust 侧：`tauri` 2.x、`reqwest`（单次请求）、`keyring`（**系统凭据库**：Windows Credential Manager / macOS Keychain / Linux Secret Service）、`tokio-util`（`CancellationToken`，取消在飞请求）、`serde`/`serde_json`。
- TS 侧：`@tauri-apps/api`、`preact`（~3 KB）、`zod`、Vite；测试 `bun test`。
- **不用** `tauri-plugin-stronghold`、openai SDK、AutoGen、LangGraph、CrewAI、typer/rich；**不用** React/Vue 等重型框架，也**不手写 Vanilla DOM**。

**Rationale**: 协议与终局是纯函数，`zod` 负责运行时 schema 校验（对应旧方案里 pydantic 的角色）；核心逻辑不依赖任何 UI 框架（FR-010）。`reqwest` 是 Rust 侧标准 HTTP 客户端，天然与 Tauri async 兼容。`keyring` crate 直接读写 OS 凭据库，**零主密码、开箱即用**；stronghold 在 Tauri 2 下每次启动要求用户输入保险库主密码，对轻量小工具是负体验，因此排除。Preact 的 ~3 KB 体积与 React 语法兼容，让「三栏实时剧场 + 点击高亮引用」不必手写 DOM 操作，同时不威胁 < 20 MB 包体目标。

**Alternatives**:
- openai SDK + base_url 覆盖：错误分类、用量提取、重试被 SDK 包住，审计性差。
- tauri-plugin-store 明文 JSON：会落 key 明文，违反 FR-011。
- stronghold：每会话主密码解锁，UX 不符。
- React：可用但为同等 UI 多付几十 KB 运行时；Vanilla DOM：三栏增量渲染与高亮引用维护成本高。

## R-4 端点与鉴权约定

**Decision**: 端点配置成为**一等实体**（spec Key Entities 的 `EndpointConfig`）：支持多个端点并存（本机无鉴权网关如 Magpie `http://127.0.0.1:3425`、Ollama、任意远端中转站），每个端点含别名、base_url、可选 api_key。**base_url 在保存与发请求前自动归一化**：`trim` → 去末尾 `/` → 去末尾 `/v1/chat/completions` → 去末尾 `/v1`，再统一拼接 `/v1/chat/completions`；用户贴带不带 `/v1` 的地址都直接可用、不报错。key 经 Rust 壳从 `keyring` 取出、`Authorization: Bearer` 本地注入，为空则不带该头。

**Rationale**: spec FR-004 明确「支持配置多个远端端点与可选 API Key，实现跨网关同场辩论」。key 不读 `OPENAI_API_KEY` 等通用变量（避免与用户系统里其他配置互相污染），不落前端不落盘。

**Alternatives**:
- 复用 OPENAI_* 变量：污染面大，且无法表达「多端点」。
- 前端配置 + 浏览器直连网关：必撞 CORS，key 必然暴露给渲染层，违反 FR-011。

## R-5 可见性拼接的精确规则

**Decision**: 第 t≥1 轮代理 i 的 user 消息 = 原问题 + 「你上一轮的答案」原文 + 「其他代理上一轮有效答案」按代理名标注的块（顺序 = 代理表顺序，固定不洗牌）。只看**上一轮**，不看全部历史。系统提示固定为「You are a careful, honest reasoning assistant.」+ 可选人设。

**Rationale**: 忠实于原论文伪码（`others_prev = [a.history[-1] ...]`）。只看上一轮控制 token 增长（全历史随轮数平方增长且引入更早的被否决答案）。单条超长按可配置上限（默认 24k 字符）截断并在该 `PeerAnswer.truncated=true`（spec Edge Cases）。

**Alternatives**:
- 全历史对话（AutoGen 式）：token 爆炸，且改变协议。
- 只看别人不重看自己：失去自我修订锚点，代理容易跟风。

## R-6 批评提示词

**Decision**:

> Carefully review the other answers. If you find a mistake in your own, correct it. If you still believe you're right, explain why and hold your position. Then give your revised answer.

数学模式每轮末尾追加 `Give your final numeric answer on the last line as 'Answer: <number>'.`；开放模式要求修订后的答案完整可读。

**Rationale**: 直接采用 imohitparkash 复现中验证过的措辞，避免自造提示词引入协议漂移。提示词指令为英文是刻意的（协议稳定），模型通常跟随问题语言作答。

## R-7 终局：投票 vs 独立裁判 的分流规则

**Decision**:
- `mode=vote`（数学投票）：对每个存活代理**最后一轮**答案取**最后一个非空行**并 `trim()`，匹配 `^Answer:\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\.?$` 或 `^\$?\\boxed\{(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\}\$?$`（`\boxed{}` 外层可选 `$...$`、末尾可选 `.`、允许千分位），归一化时去掉千分位与末尾句点再转数值；抽不到 = 弃权并明确标注（spec FR-005 / US3）。平票时按预注册确定性规则打破（**按归一化数值较小者**；出现非纯数值时退回字典序），终局面板黄色告警声明平票，绝不静默选择。全弃权 → 不合规，终局区标红提示并提供「改用开放模式综合」快捷按钮（不静默输出错误）。
- `mode=synthesis`（开放共识）：由**用户下拉指定的独立裁判模型**（避免参赛者自我偏好）收到原始问题 + 匿名化的全部存活代理终轮回答（`Agent 1..N`），输出「共同结论」与「真实分歧」两块；若未指定独立裁判，回退至首个存活席位并在顶栏显式提示可能存在自我偏好（spec US3）。
- 两种模式都支持**在不重跑辩论的情况下重新执行终局裁决**（基于已落盘的终轮回答重裁决，spec US3）。

**Rationale**: 终局是纯辩论区别于普通多模型问答的关键（spec US3「Why this priority」）。开放模式用独立裁判而非「参赛者自行合成」，是针对自我偏好修正后的更严格语义。

**Alternatives**:
- LLM 裁判打分（ChatEval / muthuspark）：另一个协议，v1 不做。
- 始终合成、从不投票：丢失 math 场景的客观性。
- 参赛代理自行合成：会叠自我偏好，spec 明确要求独立裁判优先。

## R-8 并发模型与重试归属

**Decision**:
- **并发**：轮内并发（对每个存活代理各发一个请求），轮间串行（同步栅栏，第 t 轮全部结束后才发第 t+1 轮）。
- **重试唯一归属 `src/core/orchestrator.ts`**：单次请求失败（超时 / 429 / 5xx / 空内容 / 网络错误）由 orchestrator 决定是否重试，指数退避 0.5s/1s/2s、最多 3 次；重试状态通过 transient 进度通道推给 UI（「重试 1/3」），不落 JSONL。
- **Rust `network.rs` 只做单次请求 + 错误分类**（`timeout | network | rate_limit | http_error | auth_or_model | bad_request | empty_content`），**绝不内建重试**。每次重试都是一次新的 IPC 调用。

**Rationale**: 若 Rust 与 orchestrator 各重试一次，一次超时会放大成 3 × 3 = 9 次请求；而且重试藏在 Rust 里，前端无法实时显示「重试 1/3」，`FakeTransport` 也无法在 TS 单测中覆盖重试/退避/淘汰逻辑。把「策略」（何时退避、退几次、何时判连败）放在 orchestrator，把「机制」（一次 I/O 与错误分类）放在 Rust 壳，职责单一且可测。

**Alternatives**:
- Rust 内建重试：UI 不可观测、FakeTransport 测不到、与 orchestrator 叠加放大请求数。
- 传输层完全无错误分类、只返回原始字符串：orchestrator 需解析 HTTP 细节，跨语言耦合更重。

## R-8b 取消在飞请求

**Decision**: Rust 壳以 `request_id` 为键维护 `abort_handle`（`tokio_util::sync::CancellationToken`），每条出网请求在 `tokio::select!` 中同时等待 HTTP future 与取消令牌；新增 IPC `cancel_request(request_id)`，前端「停止辩论」时对每个在飞 turn 调用它，立即断开连接。用户主动停止时，已完成的 `turn.ok` 与 JSONL 行保留，未完成 turn 不写 `turn.error`（属于主动中止，不是失败）。

**Rationale**: Story 4 的「停止辩论」如果只是前端不再等待，Rust 侧仍会空转到 120s 超时并占用连接；显式取消让停止即时、资源可回收，也让「停止」与「失败」在事件语义上区分开。

**Alternatives**:
- 仅前端忽略结果：后台请求继续跑满超时，浪费连接与并发配额。
- 依赖 reqwest 超时：最坏 120s 才释放。

## R-9 失败与提前终局

**Decision**: 单次请求失败由 orchestrator 重试 3 次后记为该代理该轮 `turn.error` 跳过，历史沿用其上一轮有效答案继续参与可见性（别人仍能看到它上一轮的发言）；该代理自己本轮不修订（spec US4 场景 1）。**第 0 轮即失败**的席位没有任何「上一轮有效答案」：它不出现在第 1 轮他人提示词的「其他代理上一轮有效答案」块中（不留空块），但它自己第 1 轮仍可恢复参与，user 消息退化为仅含原题的 Round 0 模板。连续失败达阈值（默认 2 轮）自动标记「已淘汰（置灰）」（FR-007）。任一轮同步栅栏结束后活跃代理 < 2，顶栏非阻塞告警「活跃代理不足，已提前终局」，用剩余存活者最新有效答案走完终局（FR-008 / US4 场景 2）；为 0 则立即中止并保留已有 JSONL。用户可随时点「停止辩论」（经 `cancel_request` 立即断连），已完成的发言与 JSONL 完整保留（US4 场景 3）。

**Rationale**: 「沿用上一轮」比「踢出局」更符合自我修订语义——失败代理的旧立场仍在场上，别人可以继续批评它。连续 2 轮失败才出局，避免一次抖动清场。图形界面让「停止 / 单点重试」成为轻量补救，这正是「顺手工具 vs 脆弱玩具」的分界（US4 Why）。

**Alternatives**:
- 一败即踢：网关抖动会过度清场。
- 一败即全场中止：玩具行为。

## R-10 事件流 schema 与敏感信息

**Decision**: 统一 `DebateEvent` 事件行（type: `run.start` / `turn.ok` / `turn.error` / `run.verdict`），实时推送与 JSONL 落盘/回放**消费完全同一套事件结构**（spec FR-006）。字段见 [contracts/events.md](contracts/events.md)。落盘路径为 `{runs_dir}/<时间戳>.jsonl`（默认 `app_data_dir()/runs/`，见 R-13）。`run.verdict` 允许出现**多条**（重裁决 / mode 切换各追加一条）；事件流严格 **append-only**——只追加、不覆盖、不改写旧行，当前终局 = **最后一条** `run.verdict`，回放/单测不得断言「只有一条」。写入前经 `strip_secrets`：**仅对长度 ≥ 8 的非空已配置 key** 做字面量替换 `***`（过短 key 会误伤正文，不参与剥离）；`Authorization` 永不入档。默认不存全量 prompt，仅 `prompt_sha256` + 字符数（他人答案已在各 `turn.ok` 的 `content` 中可重建）；「保存完整提示词」开关开启时才落全文。重试进度属于 transient UI 状态，**不写 JSONL**，避免把「第几次重试」污染成需要回放的协议事件。

**Rationale**: 可审计与凭证卫生的平衡（spec FR-011：key 严禁出现在 JSONL / 导出文件 / 调试日志）。前端事件流=JSONL 事件流，是 SC-003 一致性保证的数据基础。写入 AppData 而非安装目录，规避 Windows 打包后 Program Files 无写权限的问题，并在界面提供「打开记录文件夹」。

**Alternatives**:
- 存全文提示词：调试爽，泄漏面大（key 若被误贴进问题）。
- 只存答案不存可见性：无法验证协议。
- 重试进度也落盘：回放会看到无对应 turn 的中间态，破坏「事件=结果」的简洁性。

## R-11 前端视图契约（view 投影）

**Decision**: 前端用 **Preact** + Vite 实现，但不复制协议逻辑，只做「事件 → 视图」的纯投影（`views.ts`）：轮次 × 代理多栏画布、发言卡片（含 `seen_turn_ids` 高亮、改票/改立场标注、耗时与 token）、终局面板、检查器。实时运行与历史回放共用同一投影函数；回放仅消费 `.jsonl`，渲染出的轮次矩阵 / 引用高亮 / 终局结果与实时运行 100% 一致（SC-003）。`project()` 对 `run.verdict` 取**最后一条**作为当前终局——多条 verdict 是合法输入，投影与单测都不得假设「只有一条」。

**Rationale**: 单一数据源 + 单一投影，把 SC-003 从「努力保持一致」变成「结构上必然一致」。前端因此不需要任何辩论协议知识，也天然无法碰 key。Preact 提供组件化增量渲染，让「点击卡片高亮引用」与实时追加栏位无需手写 DOM 操作。

**Alternatives**:
- 前端各自实现实时/回放两套渲染：双份逻辑，回放极易漂移，违反 SC-003。
- Vanilla DOM：三栏 + 引用高亮的状态同步成本高，易出 bug。

## R-12 「优雅」的操作性清单（设计已落实）

**Decision**: 优雅 = 以下六条同时成立：

1. 协议是纯函数（输入问题+历史，输出提示词），不碰网络、不碰 UI。
2. 传输可整体替换（`Transport` 接口，`FakeTransport` 用于离线测试），HTTP 只在 Rust 壳发生且只做单次请求。
3. 数据用 schema 化模型：TS `zod` 判别联合是唯一事件 schema；Rust 落盘只转发 `serde_json::Value`，不定义镜像结构体。
4. 终局规则显式（票型分布、弃权、平票、独立裁判、回退都有名字），且全部集中在 `aggregator.ts`。
5. 失败语义显式（重试/退避唯一在 orchestrator、沿用上一轮、单点重试、连败淘汰、提前终局、取消断连）。
6. UI 只是一层投影（事件 → 视图），不看协议实现。

**Rationale**: 用户说「实现方式实在不是很优雅」时，指的正是单文件里协议、HTTP、IO、终局、终端 UI 全搅在一起。分层不是过度设计——每层都回答「为什么需要它」。

## R-13 与 claude-council / Magpie 的关系

**Decision**: 不集成、不打插件补丁、不读 council 的任何配置。Magpie 只是可选的网关之一（`http://127.0.0.1:3425` 无鉴权端点）。桌面应用本体源码随本 feature 提交在本仓库；安装产物按用户全局约定放 `D:\Programs`，不入 `C:\Users`；运行记录不写安装目录。**Windows 下 Tauri `app_data_dir()` 默认落在 `C:\Users\<user>\AppData\Roaming\<app>\`**；为满足「尽量不往 C 盘放数据」的偏好，`runs_dir` 做成**设置项**：默认 `app_data_dir()/runs/`，可一键改到 D 盘（如 `D:\Programs\DebateStudio\runs`），`begin_run` / `list_runs` / `open_replay` / `open_runs_folder` 全部跟随该设置；切换只影响之后的新运行，不自动迁移旧文件。

**Rationale**: 上一个 Magpie 补丁刚被用户整体撤销，插件路线已被否决。独立桌面应用才是「实现方式优雅」的载体。

## R-14 开放模式的独立裁判提示词

**Decision**：
- 匿名化显示：裁判只看到 `Agent 1..N` 标签，不暴露端点/模型名（spec US3 场景 2：匿名化的全部终轮回答）。
- 裁判提示词：

> Review the following answers from agent 1..N. Produce a synthesis with two sections: "Consensus" (what they agree on) and "Genuine disagreements" (where they differ). Do not add new arguments.

**Rationale**: 独立裁判 + 匿名化 + 两块结构，直接对应 spec US3 的要求。加「不加新论点」防止裁判变成第 N+1 个辩手。

## 未决项

- Vite 与 Tauri 2 的 dev 端口联动（`devUrl`）：实现阶段按 Tauri 2 官方 scaffold 对齐。
- Linux 下无 Secret Service daemon 时 `keyring` 的报错文案与降级提示（Windows/macOS 主路径不受影响）：实现阶段补一条可读错误。

任务阶段（/speckit-tasks）将把 R-5/R-6/R-7/R-8/R-8b/R-9 的规则转成测试用例。