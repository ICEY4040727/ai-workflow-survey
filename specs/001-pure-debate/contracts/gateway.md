# Gateway 契约（OpenAI 兼容 chat/completions）【view-only：参考/证据】

> **状态说明**：本文件是真实网络层的参考证据，不是实现入口。Debate Studio 的核心形态是桌面应用：**HTTP 只发生在 Rust 壳（`src-tauri/`）内，前端（WebView）不直接出网**。Rust 壳的 `network.rs` 只做**单次请求 + 错误分类**；**重试/退避的唯一归属是 `src/core/orchestrator.ts`**。key 由 `keyring` 系统凭据库注入，不落前端。

## 请求（Rust 壳出网）

```
POST {normalized_base_url}/v1/chat/completions
Content-Type: application/json
Authorization: Bearer <endpoint.api_key>   # api_key 为 null 时省略此头（本机 Magpie / Ollama）
```

`base_url` 归一化（保存与发请求前都执行）：`trim` → 去末尾 `/` → 去末尾 `/v1/chat/completions` → 去末尾 `/v1`，再统一拼 `/v1/chat/completions`。`http://127.0.0.1:3425`、`.../v1`、`.../v1/chat/completions` 三种贴法都得到同一请求地址，不报错。

```json
{
  "model": "<seat.model>",
  "messages": [
    {"role": "system", "content": "<system prompt>"},
    {"role": "user", "content": "<round prompt>"}
  ],
  "temperature": 0.7,
  "max_tokens": 2048
}
```

- 不使用 `stream`、`tools`、`response_format`；不发送 reasoning 专用字段（网关/模型自行决定思考）。
- 超时由客户端断开（默认 120s），不是服务端字段。
- 每次 IPC `chat` 调用 = 一次 HTTP 请求；**Rust 不循环、不等待后退避**。

## 系统提示（固定模板）

```
You are a careful, honest reasoning assistant.
[可选人设一行]
```

## User 消息模板

### Round 0

```
{question}

{math 时追加: Give your final numeric answer on the last line as 'Answer: <number>'.}
```

### Round t ≥ 1

```
Question:
{question}

Your previous answer:
{seat.history[-1]}

Other agents' previous answers:
[seat-j]
{peer answer}

[seat-k]
{peer answer}

Carefully review the other answers. If you find a mistake in your own, correct it. If you still believe you're right, explain why and hold your position. Then give your revised answer.
{math 时追加 Answer 行指令}
```

他人答案按席位配置顺序；超出 `max_context_chars` 时对**每个** peer 等比截断并在该 `PeerAnswer.truncated=true`。

## 成功响应（所需字段）

```json
{
  "choices": [{"message": {"content": "..."}, "finish_reason": "stop"}],
  "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
  "model": "实际服务的 id"
}
```

`content` 去除首尾空白后为空 → `empty_content`（是否重试由 orchestrator 决定）。

## 错误分类（Rust 只分类，不重试）

Rust 把失败归入下列 category 后返回给 orchestrator；**是否重试由 orchestrator 决定**：

| 情形 | Rust 返回的 category | orchestrator 行为 |
|---|---|---|
| 连接错误 | `network` | 可重试（退避 0.5/1/2s，最多 3 次） |
| 请求超时（默认 120s） | `timeout` | 可重试（同上） |
| 429 | `rate_limit` | 可重试（同上） |
| 5xx | `http_error` | 可重试（同上） |
| 401 / 403 / 404 | `auth_or_model` | **不重试**，直接 `turn.error` |
| 400 | `bad_request` | **不重试**，`detail` 含响应体前 500 字符（已剥 key） |
| 200 但无 choices / 空 content | `empty_content` | 可重试（同上） |
| 用户取消 | `cancelled` | **不重试**，且不写 `turn.error`（主动中止） |

```json
{"ok": false, "request_id": "...", "category": "timeout", "detail": "…≤500 chars…", "status": null}
```

- `detail` 写入前经 `strip_secrets`（**长度 ≥ 8** 的已配置 key 字面量替换为 `***`；过短 key 不参与，避免误伤错误文本）。
- 重试耗尽（3 次）→ orchestrator 写该席该轮 `turn.error`，沿用该席上一轮有效答案供他人可见。

## 取消（`cancel_request`）

Rust 侧按 `request_id` 维护 `abort_handle`（`tokio_util::sync::CancellationToken`），每个请求在 `tokio::select!` 中同时等待 HTTP 与取消令牌：

```
cancel_request(request_id) -> bool
```

前端「停止辩论」时对每个在飞 turn 调用；命中则立即断连，Rust 返回 `cancelled`，orchestrator 不记失败、不写 `turn.error`。

## 与核心的边界（桌面应用）

- **Rust 壳**实现 `network.rs`：唯一出网路径；单次请求 + 错误分类 + 取消句柄；本地从 `keyring` 取 key 并注入 `Authorization`；对 Rust 侧做 `cargo test`。
- **TS 核心**（`src/core/`）的 `orchestrator.ts` 是重试/退避/淘汰/提前终局的唯一归属；`transport.ts` 定义 `Transport` 接口，其 Tauri 实现只是 `invoke('chat', …)` 的薄包装。
- **前端**不持有任何端点 secret（FR-011）。
- `FakeTransport`（TS 侧 `src/core/transport.ts`）用于 `bun test` 离线验证协议/编排/重试，不触真实网关。