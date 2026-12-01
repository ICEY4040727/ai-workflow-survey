//! Tauri shell entry point and IPC surface (T013).
//!
//! The desktop shell is a mechanism layer only: it manages endpoints (metadata
//! + keyring keys), settings, the append-only run sink, and one-shot HTTP chat
//! with cancellation. Orchestration, retries and debate logic live in
//! `src/core/` (TypeScript); the IPC surface deliberately has **no**
//! `retry_turn`/`rejudge` commands that would imply orchestration lives here.
//!
//! The 12 commands registered with Tauri are thin wrappers around `AppState`
//! methods, so every command is testable with an in-memory key store and temp
//! directories, without a running Tauri runtime.

pub mod endpoints;
pub mod eventsink;
pub mod network;
pub mod secure;
pub mod settings;

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use endpoints::{EndpointInput, EndpointMeta, EndpointStore};
use eventsink::{EventSink, RunMeta};
use network::{CancellationRegistry, ChatOutcome, ChatParams};
use secure::{KeyStore, KeyringStore};
use settings::{Settings, SettingsStore};
use tauri::Manager;

/// Global application state, injected via `app.manage(...)`.
pub struct AppState {
    settings: SettingsStore,
    endpoints: EndpointStore,
    keys: Arc<dyn KeyStore>,
    http: reqwest::Client,
    cancellations: CancellationRegistry,
}

/// Rust-only aggregate of the `chat` IPC payload. The frontend sends these as
/// separate top-level fields; the Tauri wrapper assembles them here.
#[derive(Debug)]
pub struct ChatInvoke {
    pub request_id: String,
    pub endpoint_alias: String,
    pub model: String,
    pub system: String,
    pub user: String,
    pub temperature: f32,
    pub max_tokens: u32,
}

/// `save_settings` accepts a partial update; omitted fields keep current values.
#[derive(Debug, Deserialize)]
pub struct SettingsUpdate {
    #[serde(default)]
    pub runs_dir: Option<String>,
    #[serde(default)]
    pub save_full_prompt: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct BeginRunOutcome {
    pub path: String,
}

impl AppState {
    #[allow(clippy::too_many_arguments)] // construction sites are few and explicit
    pub fn new(
        settings: SettingsStore,
        endpoints: EndpointStore,
        keys: Arc<dyn KeyStore>,
        http: reqwest::Client,
        cancellations: CancellationRegistry,
    ) -> Self {
        Self {
            settings,
            endpoints,
            keys,
            http,
            cancellations,
        }
    }

    /// Every configured key (length >= 8), for best-effort literal redaction.
    /// Keyring read failures never block an event write.
    fn secrets(&self) -> Vec<String> {
        self.endpoints.configured_secrets(self.keys.as_ref())
    }

    async fn save_endpoint(&self, input: EndpointInput) -> Result<EndpointMeta, String> {
        self.endpoints.upsert(input, self.keys.as_ref())
    }

    async fn list_endpoints(&self) -> Result<Vec<EndpointMeta>, String> {
        self.endpoints.meta_list(self.keys.as_ref())
    }

    async fn delete_endpoint(&self, alias: String) -> Result<bool, String> {
        self.endpoints.delete(&alias, self.keys.as_ref())
    }

    async fn begin_run(&self, run_id: String, event: Value) -> Result<BeginRunOutcome, String> {
        // The file is named after the argument, so the event header must agree.
        match event.get("run_id").and_then(Value::as_str) {
            Some(embedded) if embedded != run_id => {
                return Err(format!(
                    "event.run_id {:?} does not match begin_run run_id {:?}",
                    embedded, run_id
                ))
            }
            _ => {}
        }
        let settings = self.settings.load()?;
        let sink = EventSink::new(&settings.runs_dir);
        let path = sink.begin_run(&event, &self.secrets())?;
        Ok(BeginRunOutcome {
            path: path.to_string_lossy().into_owned(),
        })
    }

    async fn append_event(&self, run_id: String, event: Value) -> Result<bool, String> {
        let settings = self.settings.load()?;
        let sink = EventSink::new(&settings.runs_dir);
        sink.append_event(&run_id, &event, &self.secrets())?;
        Ok(true)
    }

    /// One request, resolved against the configured endpoint. A missing endpoint
    /// or a keyring failure is an `Err` (readable string); every network outcome
    /// — success or classified failure — is an `Ok(ChatOutcome)`.
    async fn chat(&self, request: ChatInvoke) -> Result<ChatOutcome, String> {
        let endpoint = self
            .endpoints
            .get(&request.endpoint_alias)?
            .ok_or_else(|| format!("endpoint {:?} is not configured", request.endpoint_alias))?;
        let endpoint_key = self.keys.get(&endpoint.alias)?;
        let params = ChatParams {
            base_url: endpoint.base_url,
            api_key: endpoint_key,
            model: request.model,
            system: request.system,
            user: request.user,
            temperature: request.temperature,
            max_tokens: request.max_tokens,
            timeout_seconds: endpoint.timeout,
        };
        let secrets = self.secrets();
        Ok(network::chat(
            &self.http,
            &self.cancellations,
            &request.request_id,
            params,
            &secrets,
        )
        .await)
    }

    async fn cancel_request(&self, request_id: String) -> bool {
        self.cancellations.cancel(&request_id)
    }

    async fn list_runs(&self) -> Result<Vec<RunMeta>, String> {
        let settings = self.settings.load()?;
        EventSink::new(&settings.runs_dir).list_runs()
    }

    async fn open_replay(&self, path: String) -> Result<Vec<Value>, String> {
        let settings = self.settings.load()?;
        let sink = EventSink::new(&settings.runs_dir);
        sink.read_events(std::path::Path::new(&path))
    }

    async fn open_runs_folder(&self) -> Result<bool, String> {
        let settings = self.settings.load()?;
        open_folder(&settings.runs_dir)?;
        Ok(true)
    }

    async fn get_settings(&self) -> Result<Settings, String> {
        self.settings.load()
    }

    async fn save_settings(&self, update: SettingsUpdate) -> Result<Settings, String> {
        let current = self.settings.load()?;
        let merged = Settings {
            runs_dir: update.runs_dir.unwrap_or(current.runs_dir),
            save_full_prompt: update.save_full_prompt.unwrap_or(current.save_full_prompt),
        };
        self.settings.save(&merged)
    }
}

/// Open a folder in the system file manager. Dependency-free so we do not pull
/// `tauri-plugin-opener` into the MVP shell.
fn open_folder(path: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("failed to open runs folder: {error}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let command = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(command)
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("failed to open runs folder: {error}"))
    }
}

// ---------------------------------------------------------------------------
// Tauri command wrappers. Each decomposes the IPC payload and forwards to the
// testable `AppState` method above. `State` derefs to `&AppState`, so the
// wrappers stay one-liners.
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "snake_case")]
async fn list_endpoints(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<EndpointMeta>, String> {
    state.list_endpoints().await
}

#[tauri::command(rename_all = "snake_case")]
async fn save_endpoint(
    state: tauri::State<'_, AppState>,
    alias: String,
    base_url: String,
    api_key: Option<String>,
    timeout: f64,
    max_retries: u32,
) -> Result<EndpointMeta, String> {
    state
        .save_endpoint(EndpointInput {
            alias,
            base_url,
            api_key,
            timeout,
            max_retries,
        })
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn delete_endpoint(
    state: tauri::State<'_, AppState>,
    alias: String,
) -> Result<bool, String> {
    state.delete_endpoint(alias).await
}

#[tauri::command(rename_all = "snake_case")]
async fn begin_run(
    state: tauri::State<'_, AppState>,
    run_id: String,
    run_start_event: Value,
) -> Result<BeginRunOutcome, String> {
    state.begin_run(run_id, run_start_event).await
}

#[tauri::command(rename_all = "snake_case")]
async fn chat(
    state: tauri::State<'_, AppState>,
    request_id: String,
    endpoint_alias: String,
    model: String,
    system: String,
    user: String,
    temperature: f32,
    max_tokens: u32,
) -> Result<ChatOutcome, String> {
    state
        .chat(ChatInvoke {
            request_id,
            endpoint_alias,
            model,
            system,
            user,
            temperature,
            max_tokens,
        })
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn append_event(
    state: tauri::State<'_, AppState>,
    run_id: String,
    event: Value,
) -> Result<bool, String> {
    state.append_event(run_id, event).await
}

#[tauri::command(rename_all = "snake_case")]
async fn cancel_request(
    state: tauri::State<'_, AppState>,
    request_id: String,
) -> Result<bool, String> {
    Ok(state.cancel_request(request_id).await)
}

#[tauri::command(rename_all = "snake_case")]
async fn list_runs(state: tauri::State<'_, AppState>) -> Result<Vec<RunMeta>, String> {
    state.list_runs().await
}

#[tauri::command(rename_all = "snake_case")]
async fn open_replay(
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<Vec<Value>, String> {
    state.open_replay(path).await
}

#[tauri::command(rename_all = "snake_case")]
async fn open_runs_folder(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    state.open_runs_folder().await
}

#[tauri::command(rename_all = "snake_case")]
async fn get_settings(state: tauri::State<'_, AppState>) -> Result<Settings, String> {
    state.get_settings().await
}

#[tauri::command(rename_all = "snake_case")]
async fn save_settings(
    state: tauri::State<'_, AppState>,
    runs_dir: Option<String>,
    save_full_prompt: Option<bool>,
) -> Result<Settings, String> {
    state
        .save_settings(SettingsUpdate {
            runs_dir,
            save_full_prompt,
        })
        .await
}

/// Desktop entry point. Paths come from Tauri's resolver; keys come from the OS
/// keyring; every command registered here is testable via `AppState`.
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let config_dir = app
                .handle()
                .path()
                .app_config_dir()
                .unwrap_or_else(|error| {
                    panic!("no app config dir available: {error}");
                });
            let data_dir = app.handle().path().app_data_dir().unwrap_or_else(|error| {
                panic!("no app data dir available: {error}");
            });

            let state = AppState::new(
                SettingsStore::new(&config_dir, &data_dir),
                EndpointStore::new(&config_dir),
                Arc::new(KeyringStore::default()),
                reqwest::Client::new(),
                CancellationRegistry::default(),
            );
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_endpoints,
            save_endpoint,
            delete_endpoint,
            begin_run,
            chat,
            append_event,
            cancel_request,
            list_runs,
            open_replay,
            open_runs_folder,
            get_settings,
            save_settings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Debate Studio");
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use secure::MemoryKeyStore;

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "debate-studio-shell-{label}-{}-{unique}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn config_dir(&self) -> PathBuf {
            self.0.join("config")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn test_app(temp: &TempDir) -> AppState {
        AppState::new(
            SettingsStore::new(temp.config_dir(), temp.0.join("data")),
            EndpointStore::new(temp.config_dir()),
            Arc::new(MemoryKeyStore::default()),
            reqwest::Client::new(),
            CancellationRegistry::default(),
        )
    }

    fn input(alias: &str, base_url: &str) -> EndpointInput {
        EndpointInput {
            alias: alias.to_string(),
            base_url: base_url.to_string(),
            api_key: None,
            timeout: 120.0,
            max_retries: 3,
        }
    }

    fn run_start() -> Value {
        json!({
            "type": "run.start",
            "run_id": "20261129-100000Z",
            "ts": "2026-11-29T10:00:00.000Z",
            "question": "What is 2 + 2?",
            "mode": "vote",
            "rounds": 2,
            "agents": [],
            "max_context_chars": 24000,
            "template_ver": "du2023-selfrevise-v1",
            "schema": 2
        })
    }

    fn turn_ok(run_id: &str) -> Value {
        json!({
            "type": "turn.ok",
            "run_id": run_id,
            "ts": "2026-11-29T10:00:01.000Z",
            "turn_id": "seat-1-r0",
            "round": 0,
            "agent_id": "seat-1",
            "seen_turn_ids": null,
            "prompt_sha256": "a".repeat(64),
            "prompt_chars": 100,
            "content": "Answer: 4",
            "parsed_answer": "4",
            "usage": null,
            "latency_ms": 10,
            "truncated": false
        })
    }

    #[tokio::test]
    async fn endpoint_lifecycle_round_trips_through_app_state() {
        let temp = TempDir::new("endpoints");
        let app = test_app(&temp);

        assert!(app.list_endpoints().await.unwrap().is_empty());

        let mut payload = input("local", "http://127.0.0.1:3425/v1");
        payload.api_key = Some("sk-1234567890abcdef".into());
        let meta = app.save_endpoint(payload).await.unwrap();
        assert!(meta.has_key);
        assert_eq!(meta.base_url, "http://127.0.0.1:3425/v1/chat/completions");

        // meta_list strips keys; serialization must never leak one.
        let listed = app.list_endpoints().await.unwrap();
        assert_eq!(listed.len(), 1);
        let serialized = serde_json::to_string(&listed).unwrap();
        assert!(!serialized.contains("sk-1234567890abcdef"));

        assert!(app.delete_endpoint("local".into()).await.unwrap());
        assert!(app.list_endpoints().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn begin_append_list_replay_round_trip() {
        let temp = TempDir::new("runs");
        let app = test_app(&temp);
        let run_id = "20261129-100000Z";

        let outcome = app
            .begin_run(run_id.to_string(), run_start())
            .await
            .unwrap();
        assert!(std::path::Path::new(&outcome.path).exists());

        assert!(app
            .append_event(run_id.to_string(), turn_ok(run_id))
            .await
            .unwrap());

        let runs = app.list_runs().await.unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].run_id, run_id);

        let events = app.open_replay(outcome.path).await.unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["type"], "run.start");
        assert_eq!(events[1]["type"], "turn.ok");
    }

    #[tokio::test]
    async fn chat_rejects_unknown_endpoint_with_readable_error() {
        let temp = TempDir::new("chat-er");
        let app = test_app(&temp);
        let result = app
            .chat(ChatInvoke {
                request_id: "req-1".into(),
                endpoint_alias: "missing".into(),
                model: "default".into(),
                system: "sys".into(),
                user: "user".into(),
                temperature: 0.7,
                max_tokens: 2048,
            })
            .await;
        let error = result.unwrap_err();
        assert!(error.contains("missing"), "{error}");
        assert!(error.contains("not configured"), "{error}");
    }

    #[tokio::test]
    async fn open_replay_confines_to_runs_dir() {
        let temp = TempDir::new("confine");
        let app = test_app(&temp);
        // The confinement check canonicalizes runs_dir first, which requires it
        // to exist; establish that precondition just like a real run would.
        std::fs::create_dir_all(temp.0.join("data").join("runs")).unwrap();
        let outside = temp.0.join("outside.jsonl");
        std::fs::write(&outside, "{}\n").unwrap();
        let error = app.open_replay(outside.to_string_lossy().into_owned()).await;
        assert!(error.unwrap_err().contains("outside runs_dir"));
    }

    #[tokio::test]
    async fn settings_merge_only_provided_fields() {
        let temp = TempDir::new("settings");
        let app = test_app(&temp);
        let runs_dir = temp.0.join("custom-runs").to_string_lossy().into_owned();

        // Full save first.
        let saved = app
            .save_settings(SettingsUpdate {
                runs_dir: Some(runs_dir.clone()),
                save_full_prompt: Some(true),
            })
            .await
            .unwrap();
        assert_eq!(saved.runs_dir, runs_dir);
        assert!(saved.save_full_prompt);

        // Partial update: runs_dir omitted, so it is left alone.
        let merged = app
            .save_settings(SettingsUpdate {
                runs_dir: None,
                save_full_prompt: Some(false),
            })
            .await
            .unwrap();
        assert_eq!(merged.runs_dir, runs_dir);
        assert!(!merged.save_full_prompt);

        let loaded = app.get_settings().await.unwrap();
        assert_eq!(loaded, merged);
    }

    #[tokio::test]
    async fn begin_run_rejects_mismatched_run_id() {
        let temp = TempDir::new("begin-mismatch");
        let app = test_app(&temp);
        let run_id = "20261129-100000Z";
        let error = app
            .begin_run("other-run".to_string(), run_start())
            .await
            .unwrap_err();
        assert!(error.contains("does not match begin_run"), "{error}");
        assert!(app
            .begin_run(run_id.to_string(), run_start())
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn cancel_request_reports_whether_live() {
        let temp = TempDir::new("cancel");
        let app = test_app(&temp);
        assert!(!app.cancel_request("nothing".into()).await);

        let token = app.cancellations.begin("req-live");
        assert!(!token.is_cancelled());
        assert!(app.cancel_request("req-live".into()).await);
        assert!(token.is_cancelled());
    }
}