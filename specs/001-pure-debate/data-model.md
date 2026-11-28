# Data Model: Debate Studio（纯辩论桌面工作台）

Feature: 001-pure-debate · Date: 2026-11-28

实体来自 spec [Key Entities](spec.md#key-entities-include-if-feature-involves-data)，全部对应 spec FR-010 的四层职责。跨语言映射：

- **核心状态/会话/事件模型**：TypeScript（`src/core/`），`zod` 校验 schema。
- **网络传输与事件落盘**：Rust（`src-tauri/`），事件行按 `serde_json::Value` 接收、剥秘后原样追加（**不镜像 TS 结构体**，避免跨语言字段漂移）；只有网络请求/响应和设置做 `serde` 结构体。
- 「宿主/结构层」概念（是否有模型字段）只在运行框架出现，不进入核心数据流。

## 实体关系

```text
DebateRun 1──* AgentSeat        （一场辩论的席位配置与生命周期状态）
DebateRun 1──* DebateEvent      （统一事件流：run.start / turn.ok / turn.error / run.verdict）
DebateRun 1──* Verdict          （终局幂等产出；重裁决/模式切换追加新行，最新一条为当前终局）
EndpointConfig 1──* AgentSeat   （席位挂到某端点，可多席同端点/跨端点）
```

关键点：`DebateEvent` 是**唯一**的传递单元（实时推送 = JSONL 行 = 回放行，三者同构，FR-006）；`DebateRun` 可从纯事件流重建（SC-003）。

## EndpointConfig（网关端点）

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| alias | str | 非空、唯一 | 显示名，前端选择器 / 席位引用 |
| base_url | str | 合法 http(s) URL；保存时自动归一化 | 本机 Magpie / Ollama / 远端中转站皆可；带不带 `/v1` 都直接可用 |
| api_key | str \| null | 仅 Rust 壳持有 | **不进前端、不进事件、不进 JSONL**；空则请求不带 Authorization 头 |
| timeout_seconds | float | 默认 120 | 单请求超时 |
| max_retries | int | 默认 3 | 由 `orchestrator.ts` 消费的指数退避次数（Rust 只做单次请求，不重试） |

- 多端点并存（spec FR-004 跨网关同场辩论）。
- key 存安全存储（非 `tauri-plugin-store` 明文），经 Rust IPC 本地注入到出网请求头。
- **base_url 归一化**（保存与发请求前都执行）：`trim` → 去末尾 `/` → 去末尾 `/v1/chat/completions` → 去末尾 `/v1`，再统一拼 `/v1/chat/completions`。用户贴 `http://127.0.0.1:3425`、`.../v1`、`.../v1/chat/completions` 都能直接用，**不报错**。
- 校验：api_key 若提供不与别名/显示名重复；归一化后 base_url 必须仍是合法 http(s) URL。

## AgentSeat（代理席位）

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| agent_id | str | `seat-1`..`seat-N`，按配置顺序编号 | 稳定标识，进事件与可见性标注 |
| display_name | str | | 画布显示名，可重名 |
| endpoint_alias | str | 引用 EndpointConfig.alias | 该席走哪个端点 |
| model | str | 非空 | 给网关的模型 id |
| persona | str \| null | | 可选人设，拼在系统提示后（同模型多席可配不同人设，FR-003） |
| status | `"active" \| "skipped" \| "dropped"` | 生命周期 | active 正常；skipped 本轮失败沿用上一轮；dropped 连续失败 ≥2 已淘汰 |

校验：模型非空；席位 ∈ [2, 6]；同模型可多席；endpoint_alias 必须存在。

## DebateEvent（按 `type` 判别联合）

`type` 用 `run.start` / `turn.ok` / `turn.error` / `run.verdict` 四种（spec FR-006）。TS 侧定义为 `z.discriminatedUnion("type", [...])`，**每种行只含自己的字段**，不存在「某字段在另一行恒为 null」的宽表。所有行共用 `type`、`run_id`、`ts`（ISO-8601 UTC）；完整 JSON 示例见 [contracts/events.md](contracts/events.md)。

### 共用字段

| 字段 | 类型 | 说明 |
|---|---|---|
| type | 四类枚举 | 判别键 |
| run_id | str | 本场辩论标识，= `runs/<时间戳>` 文件前缀 |
| ts | str | ISO-8601 UTC 时间戳；文件追加顺序才是有序真相 |

### run.start

| 字段 | 类型 | 说明 |
|---|---|---|
| question | str | 原始问题 |
| mode | `"vote" \| "synthesis"` | 终局模式 |
| rounds | int | 总轮数 0–5 |
| agents | list[AgentSnapshot] | 席位快照（agent_id / display_name / endpoint_alias / model / persona） |
| max_context_chars | int | 截断上限，默认 24000 |
| template_ver | str | 提示词模板版本（复算 `prompt_sha256` 用） |
| schema | int | 事件结构版本（当前 2） |

### turn.ok

| 字段 | 类型 | 说明 |
|---|---|---|
| turn_id | str | `seat-1-r0` |
| round | int | ≥0；0 = 独立作答 |
| agent_id | str | 席位标识 |
| seen_turn_ids | list[str] \| null | round=0 为 null；≥1 = 本席可见的自己和他人上一轮 turn_id（spec US2 高亮用） |
| prompt_sha256 | str | 完整 user 消息哈希 |
| prompt_chars | int | user 消息字符数 |
| prompt_text | str? | 仅「保存完整提示词」开启时出现 |
| content | str | 答案全文 |
| parsed_answer | str \| null | math 归一化数值；open 为 null |
| usage | Usage \| null | 网关 token 用量（spec US2） |
| latency_ms | int | 本席本轮回包耗时（spec US2） |
| truncated | bool | 该席可见引文是否被截断到 `max_context_chars` |

### turn.error

| 字段 | 类型 | 说明 |
|---|---|---|
| turn_id / round / agent_id | | 同上 |
| seen_turn_ids | list[str] \| null | 失败轮已拼好的可见引用，供回放核对 |
| prompt_sha256 / prompt_chars | | 已构造但未成功发出的 prompt 指纹 |
| error_code | str | `timeout \| rate_limit \| network \| http_error \| auth_or_model \| bad_request \| empty_content`（不含 `cancelled`） |
| error | str | `<error_code>: <detail≤500>`，已剥 key |
| retries | int | 失败前已执行的重试次数（不含首次，0–3） |
| dropped | bool | 本次失败是否触发连败淘汰 |
| latency_ms | int \| null | 失败前耗时 |

### run.verdict

| 字段 | 类型 | 说明 |
|---|---|---|
| verdict | Verdict | 嵌套终局对象（见下）；可多条行，最后一条为当前终局 |

`api_key` / `Authorization` 在任何行、任何序列化路径都**永不出现**（FR-011）。

### Usage（用量，spec US2）

| 字段 | 类型 | 说明 |
|---|---|---|
| prompt_tokens / completion_tokens / total_tokens | int | |

## Verdict（终局）

职责边界：`src/core/protocol.ts` 只负责提示词模板、可见性拼接（`seen_turn_ids`）与超长截断；**所有终局逻辑（math 解析/投票/平票/弃权、open 独立裁判合成、重裁决）集中在 `src/core/aggregator.ts`**，本节字段由它产出。

| 字段 | 类型 | 说明 |
|---|---|---|
| mode | `"vote" \| "synthesis"` | 对应 spec FR-005 两种终局范式 |
| final_answer | str \| null | 要展示/导出的终局内容 |
| vote_breakdown | 见下 | 仅 vote |
| judge_model | str \| null | 仅 synthesis：实际用作独立裁判的模型（含回退情况） |
| judge_fallback | bool | 仅 synthesis：未指定独立裁判而回退到首个存活席位时为 true；回放据此还原「可能存在自我偏好」提示（vote 恒 false） |
| tie_broken | bool | 数学模式是否走了预注册平票规则 |
| early_stop | bool | 是否因活跃 < 2 提前终局 |
| sources | list[str] | 参与终局的存活席 agent_id |

### VoteBreakdown（数学票型视图，spec US3）

| 字段 | 类型 | 说明 |
|---|---|---|
| votes | dict[agent_id, str] | 归一化数值票（`Answer:` / `\boxed{}` 两格式归一化） |
| abstained | list[{agent_id, reason}] | 弃权及原因（最后一个非空行抽不到 / 本轮无有效答案） |
| tie | bool | 平票 |

### 重裁决（spec US3「不重跑重裁决」）

`Verdict` 是**幂等可重算**的：给定终轮 `turn.ok` 集合 + mode + judge_model，可随时重新产出（vote 重算票型 / synthesis 重调独立裁判），不重跑辩论轮次。重裁决事件也以 `run.verdict` 追加进同一 JSONL，**不覆盖旧行**：同一 run 可有多条 `run.verdict`，消费方（`views.ts` 投影 / 回放）取**最后一条**作为当前终局。

## 状态迁移

```text
AgentSeat: refreshed ──round0 ok──▶ active ──error(单轮重试耗尽)──▶ skipped(本次)
                        ▲            │                              │
                        └────────────┴──连续 error ≥2──▶ dropped(置灰) ──▶ 不再请求，其最后答案仍可被引用

DebateRun: configuring ──▶ running ──all rounds done 或 alive<2──▶ settling ──▶ verdict(mode自定义) | aborted

DebateRun.stop: running ──用户点「停止辩论」──▶ aborted（已完成的发言与 JSONL 保留）
```

- `skipped` 席的 `history` 仍提供其上一轮有效答案给他人可见（spec US4 场景 1）。若该席**第 0 轮**即失败（无任何有效答案），它不进他人第 1 轮的可见块；但其第 1 轮仍可恢复，仅凭原题作答（user 消息退化为 Round 0 模板）。
- `dropped` 席不再被请求，其最后有效答案仍在场上可被引用（不再更新）。
- 任一轮栅栏后活跃（非 dropped）席 < 2 → 自动提前终局（FR-008，spec US4 场景 2）。
- 活跃 = 0 → 立即中止，保留已有 JSONL（FR-008）。

## 校验规则（来自 spec FR）

- 席位 ∈ [2, 6] 才能启动；< 2 时「开始辩论」置灰并提示（spec US1 场景 3 / Edge Cases）。
- 轮数 ∈ [0, 5]；rounds=0 允许，提示「0 轮独立集成模式（无交叉修订）」，仅第 0 轮后直接终局（spec Edge Cases）。
- math 票格式：取**最后一个非空行**并 `trim()`，匹配 `^Answer:\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\.?$` 或 `^\$?\\boxed\{(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\}\$?$`；归一化时去掉千分位与末尾句点再转数值（`Answer: 4.`、`Answer: 1,234.56`、`$\boxed{4}$` 均可解析）。抽不到即弃权，不做激进模糊猜测（spec Edge Cases）。
- 平票打破规则必须**预注册**（归一化数值较小者；非纯数值时退回字典序），界面黄条声明，绝不静默挑选（spec Edge Cases）。
- 单条输入或他人回答超长：按 `max_context_chars`（默认 24k 字符）截断，记录 `truncated=true` 并在检查器标注「已截断」（spec Edge Cases）。
- 任何序列化路径不得包含 `api_key` / `Authorization`（credential 卫生由 Rust 安全存储 + 分隔层保证，FR-011）。