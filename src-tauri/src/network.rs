//! Single-shot OpenAI-compatible chat request + error classification.
//!
//! This module is the only place where the desktop shell touches the network.
//! It performs **exactly one** HTTP request per `chat` call and never retries:
//! retry, backoff and elimination live in `src/core/orchestrator.ts` (R-8).

use std::collections::HashMap;
use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::secure::clip_detail;

pub const DEFAULT_TIMEOUT_SECONDS: f64 = 120.0;
pub const MAX_DETAIL_CHARS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCategory {
    Timeout,
    RateLimit,
    Network,
    HttpError,
    AuthOrModel,
    BadRequest,
    EmptyContent,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
    #[serde(default)]
    pub total_tokens: u64,
}

#[derive(Debug, Serialize)]
pub struct ChatSuccess {
    pub ok: bool,
    pub request_id: String,
    pub content: String,
    pub usage: Option<TokenUsage>,
    pub model: String,
    pub latency_ms: u64,
}

#[derive(Debug, Serialize)]
pub struct ChatFailure {
    pub ok: bool,
    pub request_id: String,
    pub category: ErrorCategory,
    pub detail: String,
    pub status: Option<u16>,
}

/// Untagged on purpose: the frontend always receives one of the two shapes and
/// switches on `ok`, exactly like `Transport.chat` in `src/core/transport.ts`.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ChatOutcome {
    Success(ChatSuccess),
    Failure(ChatFailure),
}

impl ChatOutcome {
    fn success(
        request_id: &str,
        content: String,
        usage: Option<TokenUsage>,
        model: String,
        latency_ms: u64,
    ) -> Self {
        Self::Success(ChatSuccess {
            ok: true,
            request_id: request_id.to_string(),
            content,
            usage,
            model,
            latency_ms,
        })
    }

    fn failure(
        request_id: &str,
        category: ErrorCategory,
        detail: String,
        status: Option<u16>,
    ) -> Self {
        Self::Failure(ChatFailure {
            ok: false,
            request_id: request_id.to_string(),
            category,
            detail,
            status,
        })
    }
}

/// Resolved request data. The caller (lib.rs) has already looked up the endpoint
/// and read the API key from the OS keyring.
#[derive(Debug, Clone)]
pub struct ChatParams {
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub system: String,
    pub user: String,
    pub temperature: f32,
    pub max_tokens: u32,
    pub timeout_seconds: f64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SuccessPayload {
    pub content: String,
    pub usage: Option<TokenUsage>,
    pub model: Option<String>,
}

#[derive(Serialize)]
struct GatewayRequestBody<'a> {
    model: &'a str,
    messages: [GatewayMessageOut<'a>; 2],
    temperature: f32,
    max_tokens: u32,
}

#[derive(Serialize)]
struct GatewayMessageOut<'a> {
    role: &'a str,
    content: &'a str,
}

#[derive(Deserialize)]
struct GatewayResponse {
    #[serde(default)]
    choices: Vec<GatewayChoice>,
    #[serde(default)]
    usage: Option<TokenUsage>,
    #[serde(default)]
    model: Option<String>,
}

#[derive(Deserialize)]
struct GatewayChoice {
    #[serde(default)]
    message: Option<GatewayInMessage>,
}

#[derive(Deserialize, Default)]
struct GatewayInMessage {
    #[serde(default)]
    content: Option<String>,
}

/// Idempotent base URL normalization (data-model.md `EndpointConfig.base_url`):
/// `trim` → strip trailing `/` → strip `/v1/chat/completions` → strip `/v1` →
/// append `/v1/chat/completions`.
pub fn normalize_base_url(raw: &str) -> String {
    let mut url = raw.trim().trim_end_matches('/').to_string();
    if let Some(stripped) = url.strip_suffix("/v1/chat/completions") {
        url = stripped.to_string();
    }
    if let Some(stripped) = url.strip_suffix("/v1") {
        url = stripped.to_string();
    }
    let url = url.trim_end_matches('/');
    format!("{url}/v1/chat/completions")
}

/// HTTP status → category (gateway.md). 401/403/404 mean the key or model is
/// unusable; 400 means the request itself is wrong — neither is retryable.
pub fn classify_status(status: u16) -> ErrorCategory {
    match status {
        401 | 403 | 404 => ErrorCategory::AuthOrModel,
        400 => ErrorCategory::BadRequest,
        429 => ErrorCategory::RateLimit,
        500..=599 => ErrorCategory::HttpError,
        _ => ErrorCategory::HttpError,
    }
}

/// Connection-level failures: deadline exceeded → timeout, everything else
/// (DNS, refused connection, TLS, reset) → network.
pub fn classify_reqwest_error(error: &reqwest::Error) -> ErrorCategory {
    if error.is_timeout() {
        ErrorCategory::Timeout
    } else {
        ErrorCategory::Network
    }
}

/// Parse a 2xx body. Gateway contract: content trimmed to empty, or no choices,
/// is `empty_content` (retryable by the orchestrator).
pub fn parse_success_body(body: &str) -> Result<SuccessPayload, String> {
    let parsed: GatewayResponse =
        serde_json::from_str(body).map_err(|error| format!("unparseable gateway response: {error}"))?;
    let Some(choice) = parsed.choices.into_iter().next() else {
        return Err("gateway response had no choices".to_string());
    };
    let content = choice
        .message
        .and_then(|message| message.content)
        .unwrap_or_default();
    if content.trim().is_empty() {
        return Err("gateway returned empty content".to_string());
    }
    Ok(SuccessPayload {
        content,
        usage: parsed.usage,
        model: parsed.model.filter(|model| !model.trim().is_empty()),
    })
}

fn build_body(params: &ChatParams) -> GatewayRequestBody<'_> {
    GatewayRequestBody {
        model: &params.model,
        messages: [
            GatewayMessageOut {
                role: "system",
                content: &params.system,
            },
            GatewayMessageOut {
                role: "user",
                content: &params.user,
            },
        ],
        temperature: params.temperature,
        max_tokens: params.max_tokens,
    }
}

fn timeout_duration(seconds: f64) -> Duration {
    if seconds.is_finite() && seconds >= 0.1 {
        Duration::try_from_secs_f64(seconds).unwrap_or(Duration::from_secs(120))
    } else {
        Duration::from_secs_f64(DEFAULT_TIMEOUT_SECONDS)
    }
}

/// In-flight request registry. `cancel_request` looks up the token by
/// `request_id`; cancelling drops the HTTP future, which aborts the connection.
#[derive(Default)]
pub struct CancellationRegistry {
    tokens: Mutex<HashMap<String, CancellationToken>>,
}

impl CancellationRegistry {
    pub fn begin(&self, request_id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        self.lock()
            .insert(request_id.to_string(), token.clone());
        token
    }

    /// Returns false when the request already finished or was never started.
    pub fn cancel(&self, request_id: &str) -> bool {
        match self.lock().get(request_id) {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    pub fn finish(&self, request_id: &str) {
        self.lock().remove(request_id);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, CancellationToken>> {
        self.tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Resolve as soon as either the work completes or the token fires. Dropping
/// the work future is what actually aborts the in-flight HTTP request.
pub async fn race_cancel<F, T>(token: &CancellationToken, work: F) -> Option<T>
where
    F: Future<Output = T>,
{
    tokio::select! {
        _ = token.cancelled() => None,
        output = work => Some(output),
    }
}

/// Perform one chat request. No loop, no sleep, no retry.
pub async fn chat(
    client: &reqwest::Client,
    registry: &CancellationRegistry,
    request_id: &str,
    params: ChatParams,
    secrets: &[String],
) -> ChatOutcome {
    let started = Instant::now();
    let timeout = timeout_duration(params.timeout_seconds);
    let token = registry.begin(request_id);

    let result = {
        let url = normalize_base_url(&params.base_url);
        let mut builder = client.post(&url).json(&build_body(&params));
        if let Some(api_key) = params.api_key.as_deref().filter(|key| !key.is_empty()) {
            builder = builder.bearer_auth(api_key);
        }

        let work = async {
            let response = builder.send().await?;
            let status = response.status().as_u16();
            let body = response.text().await?;
            Ok::<(u16, String), reqwest::Error>((status, body))
        };

        race_cancel(&token, tokio::time::timeout(timeout, work)).await
    };

    registry.finish(request_id);
    let latency_ms = started.elapsed().as_millis() as u64;

    match result {
        None => ChatOutcome::failure(
            request_id,
            ErrorCategory::Cancelled,
            "request cancelled".to_string(),
            None,
        ),
        Some(Err(_elapsed)) => ChatOutcome::failure(
            request_id,
            ErrorCategory::Timeout,
            format!("request timed out after {}s", timeout.as_secs_f64()),
            None,
        ),
        Some(Ok(Err(error))) => {
            let category = classify_reqwest_error(&error);
            let status = error.status().map(|status| status.as_u16());
            let detail = clip_detail(
                &format!("{error} (request_id={request_id})"),
                secrets,
                MAX_DETAIL_CHARS,
            );
            ChatOutcome::failure(request_id, category, detail, status)
        }
        Some(Ok(Ok((status, body)))) => {
            if (200..300).contains(&status) {
                match parse_success_body(&body) {
                    Ok(payload) => ChatOutcome::success(
                        request_id,
                        payload.content,
                        payload.usage,
                        payload.model.unwrap_or(params.model),
                        latency_ms,
                    ),
                    Err(detail) => ChatOutcome::failure(
                        request_id,
                        ErrorCategory::EmptyContent,
                        clip_detail(&detail, secrets, MAX_DETAIL_CHARS),
                        Some(status),
                    ),
                }
            } else {
                let detail = clip_detail(
                    &format!("HTTP {status}: {body}"),
                    secrets,
                    MAX_DETAIL_CHARS,
                );
                ChatOutcome::failure(
                    request_id,
                    classify_status(status),
                    detail,
                    Some(status),
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const SECRET: &str = "sk-1234567890abcdef";

    #[test]
    fn normalize_accepts_three_paste_forms_and_is_idempotent() {
        let expected = "http://127.0.0.1:3425/v1/chat/completions";
        for raw in [
            "http://127.0.0.1:3425",
            "http://127.0.0.1:3425/",
            "http://127.0.0.1:3425/v1",
            "http://127.0.0.1:3425/v1/",
            "http://127.0.0.1:3425/v1/chat/completions",
            "http://127.0.0.1:3425/v1/chat/completions/",
            "  http://127.0.0.1:3425/v1  ",
        ] {
            let once = normalize_base_url(raw);
            assert_eq!(once, expected, "input {raw:?}");
            assert_eq!(normalize_base_url(&once), expected, "not idempotent for {raw:?}");
        }
    }

    #[test]
    fn normalize_preserves_path_prefix() {
        assert_eq!(
            normalize_base_url("https://gw.example.com/openai/v1"),
            "https://gw.example.com/openai/v1/chat/completions"
        );
    }

    #[test]
    fn status_categories_match_gateway_contract() {
        for status in [401, 403, 404] {
            assert_eq!(classify_status(status), ErrorCategory::AuthOrModel);
        }
        assert_eq!(classify_status(400), ErrorCategory::BadRequest);
        assert_eq!(classify_status(429), ErrorCategory::RateLimit);
        for status in [500, 502, 503, 599] {
            assert_eq!(classify_status(status), ErrorCategory::HttpError);
        }
        assert_eq!(classify_status(418), ErrorCategory::HttpError);
    }

    #[test]
    fn parses_success_payload() {
        let body = r#"{
          "choices": [{"message": {"content": " Answer: 4 "}, "finish_reason": "stop"}],
          "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
          "model": "actual-model"
        }"#;
        let payload = parse_success_body(body).expect("valid body");
        assert_eq!(payload.content, " Answer: 4 ");
        assert_eq!(
            payload.usage,
            Some(TokenUsage {
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15
            })
        );
        assert_eq!(payload.model.as_deref(), Some("actual-model"));
    }

    #[test]
    fn empty_or_missing_content_is_empty_content() {
        for body in [
            r#"{"choices": [{"message": {"content": "   "}}]}"#,
            r#"{"choices": [{"message": {"content": null}}]}"#,
            r#"{"choices": []}"#,
            r#"{"choices": [{}]}"#,
        ] {
            assert!(parse_success_body(body).is_err(), "body accepted: {body}");
        }
    }

    #[test]
    fn malformed_success_body_is_an_error_not_a_panic() {
        assert!(parse_success_body("not json").unwrap_err().contains("unparseable"));
        assert!(parse_success_body(r#"{"choices": []}"#)
            .unwrap_err()
            .contains("no choices"));
    }

    #[test]
    fn details_are_redacted_and_clipped() {
        let body = format!("bad request with {SECRET} ").repeat(100);
        let detail = clip_detail(
            &format!("HTTP 400: {body}"),
            &[SECRET.to_string()],
            MAX_DETAIL_CHARS,
        );
        assert!(!detail.contains(SECRET));
        assert!(detail.chars().count() <= MAX_DETAIL_CHARS);
    }

    #[test]
    fn registry_cancel_only_hits_live_requests() {
        let registry = CancellationRegistry::default();
        assert!(!registry.cancel("missing"));

        let token = registry.begin("req-1");
        assert!(!token.is_cancelled());
        assert!(registry.cancel("req-1"));
        assert!(token.is_cancelled());

        registry.finish("req-1");
        assert!(!registry.cancel("req-1"));
    }

    #[tokio::test]
    async fn race_cancel_abandons_pending_work() {
        let registry = Arc::new(CancellationRegistry::default());
        let token = registry.begin("req-cancel");

        let canceller = Arc::clone(&registry);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(canceller.cancel("req-cancel"));
        });

        // `pending()` never resolves; only the cancellation branch can finish.
        let outcome: Option<()> = race_cancel(&token, std::future::pending()).await;
        assert_eq!(outcome, None);
    }

    #[test]
    fn outcome_serializes_to_contract_shape() {
        let success = ChatOutcome::success("req-1", "Answer: 4".into(), None, "m".into(), 12);
        let value = serde_json::to_value(&success).unwrap();
        assert_eq!(value["ok"], true);
        assert_eq!(value["request_id"], "req-1");
        assert_eq!(value["content"], "Answer: 4");
        assert_eq!(value["model"], "m");
        assert_eq!(value["latency_ms"], 12);
        assert!(value.get("category").is_none());

        let failure = ChatOutcome::failure(
            "req-2",
            ErrorCategory::AuthOrModel,
            "HTTP 401".into(),
            Some(401),
        );
        let value = serde_json::to_value(&failure).unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["category"], "auth_or_model");
        assert_eq!(value["status"], 401);
        assert!(value.get("content").is_none());
    }

    #[test]
    fn timeout_seconds_falls_back_to_default() {
        assert_eq!(timeout_duration(f64::NAN), Duration::from_secs(120));
        assert_eq!(timeout_duration(0.0), Duration::from_secs(120));
        assert_eq!(timeout_duration(45.0), Duration::from_secs(45));
    }
}