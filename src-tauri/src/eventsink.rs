//! Append-only JSONL persistence for `DebateEvent`.
//!
//! Rust intentionally does **not** mirror the TypeScript event structs. It reads
//! only the fields needed to choose a file and reject garbage (`run_id`, `ts`,
//! `type`), scrubs secrets, and appends the JSON object unchanged.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;

use crate::secure::strip_secrets;

const MAX_RUN_ID_LEN: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RunMeta {
    pub run_id: String,
    pub path: String,
    pub modified_ms: u64,
    pub size_bytes: u64,
}

/// Minimal view of an event needed by the sink. No other field is interpreted.
struct EventHeader {
    run_id: String,
    event_type: String,
}

fn validate_run_id(run_id: &str) -> Result<(), String> {
    if run_id.is_empty() || run_id.len() > MAX_RUN_ID_LEN {
        return Err("run_id must be 1..=128 characters".to_string());
    }
    if !run_id
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err("run_id may only contain ASCII letters, digits, '-', '_' and '.'".to_string());
    }
    if run_id == "." || run_id == ".." {
        return Err("run_id must not be a path component".to_string());
    }
    Ok(())
}

fn read_header(event: &Value) -> Result<EventHeader, String> {
    let object = event
        .as_object()
        .ok_or_else(|| "event must be a JSON object".to_string())?;

    let run_id = object
        .get("run_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "event.run_id must be a string".to_string())?;
    validate_run_id(run_id)?;

    let ts = object
        .get("ts")
        .and_then(Value::as_str)
        .ok_or_else(|| "event.ts must be a string".to_string())?;
    if ts.trim().is_empty() {
        return Err("event.ts must not be empty".to_string());
    }

    let event_type = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| "event.type must be a string".to_string())?;
    if event_type.trim().is_empty() {
        return Err("event.type must not be empty".to_string());
    }

    Ok(EventHeader {
        run_id: run_id.to_string(),
        event_type: event_type.to_string(),
    })
}

fn is_secret_key(key: &str) -> bool {
    let normalized = key.to_ascii_lowercase().replace('-', "_");
    matches!(normalized.as_str(), "api_key" | "apikey" | "authorization")
}

/// Structural scrub (drop secret-named fields) plus literal replacement of
/// configured keys (length >= 8). Mirrors TS `sanitizeEvent` as defence in depth.
fn scrub(value: &Value, secrets: &[String]) -> Value {
    match value {
        Value::String(text) => Value::String(strip_secrets(text, secrets)),
        Value::Array(items) => Value::Array(items.iter().map(|item| scrub(item, secrets)).collect()),
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (key, child) in map {
                if is_secret_key(key) {
                    continue;
                }
                out.insert(key.clone(), scrub(child, secrets));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn encode_line(event: &Value, secrets: &[String]) -> Result<String, String> {
    // Compact JSON guarantees one physical line: embedded newlines are escaped.
    serde_json::to_string(&scrub(event, secrets))
        .map_err(|error| format!("failed to serialize event: {error}"))
}

/// Append-only writer rooted at `{runs_dir}`.
pub struct EventSink {
    runs_dir: PathBuf,
}

impl EventSink {
    pub fn new(runs_dir: impl Into<PathBuf>) -> Self {
        Self {
            runs_dir: runs_dir.into(),
        }
    }

    pub fn runs_dir(&self) -> &Path {
        &self.runs_dir
    }

    fn path_for(&self, run_id: &str) -> Result<PathBuf, String> {
        validate_run_id(run_id)?;
        Ok(self.runs_dir.join(format!("{run_id}.jsonl")))
    }

    /// Create `{runs_dir}` (if needed) and write the `run.start` first line.
    /// Refuses to overwrite an existing run file: the stream is append-only.
    pub fn begin_run(&self, event: &Value, secrets: &[String]) -> Result<PathBuf, String> {
        let header = read_header(event)?;
        if header.event_type != "run.start" {
            return Err("begin_run requires a run.start event".to_string());
        }
        fs::create_dir_all(&self.runs_dir).map_err(|error| {
            format!(
                "failed to create runs directory {}: {error}",
                self.runs_dir.display()
            )
        })?;

        let path = self.path_for(&header.run_id)?;
        let line = encode_line(event, secrets)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| format!("failed to create run file {}: {error}", path.display()))?;
        file.write_all(line.as_bytes())
            .and_then(|_| file.write_all(b"\n"))
            .map_err(|error| format!("failed to write run file {}: {error}", path.display()))?;
        Ok(path)
    }

    /// Append one event line. The `run_id` argument must match `event.run_id` so
    /// a turn can never be written into another run's file.
    pub fn append_event(
        &self,
        run_id: &str,
        event: &Value,
        secrets: &[String],
    ) -> Result<(), String> {
        let header = read_header(event)?;
        if header.run_id != run_id {
            return Err(format!(
                "event.run_id {:?} does not match append_event run_id {:?}",
                header.run_id, run_id
            ));
        }
        fs::create_dir_all(&self.runs_dir).map_err(|error| {
            format!(
                "failed to create runs directory {}: {error}",
                self.runs_dir.display()
            )
        })?;

        let path = self.path_for(run_id)?;
        let line = encode_line(event, secrets)?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|error| format!("failed to open run file {}: {error}", path.display()))?;
        file.write_all(line.as_bytes())
            .and_then(|_| file.write_all(b"\n"))
            .map_err(|error| format!("failed to append to run file {}: {error}", path.display()))?;
        Ok(())
    }

    /// Read a replay file, confined to `{runs_dir}` after canonicalization.
    /// Rows are returned as raw JSON for the frontend's zod validation.
    pub fn read_events(&self, path: &Path) -> Result<Vec<Value>, String> {
        let root = fs::canonicalize(&self.runs_dir).map_err(|error| {
            format!(
                "failed to resolve runs directory {}: {error}",
                self.runs_dir.display()
            )
        })?;
        let target = fs::canonicalize(path)
            .map_err(|error| format!("failed to resolve replay file {}: {error}", path.display()))?;
        if !target.starts_with(&root) {
            return Err("replay path is outside runs_dir".to_string());
        }
        if target.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
            return Err("replay file must have a .jsonl extension".to_string());
        }

        let text = fs::read_to_string(&target)
            .map_err(|error| format!("failed to read replay file {}: {error}", target.display()))?;
        let mut events = Vec::new();
        for (index, line) in text.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            let value: Value = serde_json::from_str(line).map_err(|error| {
                format!("invalid JSON on line {} of replay file: {error}", index + 1)
            })?;
            if !value.is_object() {
                return Err(format!(
                    "replay line {} is not a JSON object",
                    index + 1
                ));
            }
            events.push(value);
        }
        Ok(events)
    }

    /// Scan `{runs_dir}/*.jsonl`, newest first. Missing directory = empty list.
    pub fn list_runs(&self) -> Result<Vec<RunMeta>, String> {
        let directory = match fs::read_dir(&self.runs_dir) {
            Ok(directory) => directory,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(format!(
                    "failed to read runs directory {}: {error}",
                    self.runs_dir.display()
                ))
            }
        };

        let mut runs = Vec::new();
        for entry in directory {
            let entry = entry.map_err(|error| format!("failed to read runs entry: {error}"))?;
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
                continue;
            }
            let metadata = entry
                .metadata()
                .map_err(|error| format!("failed to read metadata for {}: {error}", path.display()))?;
            if !metadata.is_file() {
                continue;
            }
            let Some(run_id) = path.file_stem().and_then(|stem| stem.to_str()) else {
                continue;
            };
            let modified_ms = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as u64)
                .unwrap_or(0);
            runs.push(RunMeta {
                run_id: run_id.to_string(),
                path: path.to_string_lossy().into_owned(),
                modified_ms,
                size_bytes: metadata.len(),
            });
        }
        runs.sort_by(|left, right| right.modified_ms.cmp(&left.modified_ms));
        Ok(runs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "debate-studio-{label}-{}-{unique}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const SECRET: &str = "sk-1234567890abcdef";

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
            "content": format!("Authorization: Bearer {SECRET}"),
            "parsed_answer": "4",
            "usage": null,
            "latency_ms": 10,
            "truncated": false,
            "api_key": SECRET,
            "authorization": format!("Bearer {SECRET}")
        })
    }

    #[test]
    fn begin_run_creates_directory_and_first_line() {
        let temp = TempDir::new("begin");
        let runs_dir = temp.path().join("nested/runs");
        let sink = EventSink::new(&runs_dir);

        let path = sink.begin_run(&run_start(), &[]).unwrap();
        assert!(path.exists());
        assert_eq!(path.file_name().unwrap().to_str().unwrap(), "20261129-100000Z.jsonl");

        let lines: Vec<String> = fs::read_to_string(&path)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect();
        assert_eq!(lines.len(), 1);
        let value: Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(value["type"], "run.start");
    }

    #[test]
    fn begin_run_refuses_to_overwrite() {
        let temp = TempDir::new("overwrite");
        let sink = EventSink::new(temp.path());
        sink.begin_run(&run_start(), &[]).unwrap();
        let error = sink.begin_run(&run_start(), &[]).unwrap_err();
        assert!(error.contains("failed to create run file"), "{error}");
    }

    #[test]
    fn append_scrubs_literal_keys_and_secret_fields() {
        let temp = TempDir::new("append");
        let sink = EventSink::new(temp.path());
        let start = run_start();
        let run_id = start["run_id"].as_str().unwrap();
        sink.begin_run(&start, &[SECRET.to_string()]).unwrap();

        sink.append_event(run_id, &turn_ok(run_id), &[SECRET.to_string()])
            .unwrap();

        let path = sink.runs_dir().join(format!("{run_id}.jsonl"));
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains(SECRET), "secret leaked: {text}");
        assert!(!text.contains("api_key"));
        assert!(!text.contains("\"authorization\""));
        assert!(text.contains("Bearer ***"));

        let events = sink.read_events(&path).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1]["content"], "Authorization: Bearer ***");
    }

    #[test]
    fn append_rejects_bad_events_and_run_id_mismatch() {
        let temp = TempDir::new("bad");
        let sink = EventSink::new(temp.path());
        let run_id = "20261129-100000Z";

        let mut missing_run_id = turn_ok(run_id);
        missing_run_id.as_object_mut().unwrap().remove("run_id");
        assert!(sink
            .append_event(run_id, &missing_run_id, &[])
            .unwrap_err()
            .contains("event.run_id"));

        assert!(sink
            .append_event("other", &turn_ok(run_id), &[])
            .unwrap_err()
            .contains("does not match"));

        let traversal = json!({"type": "turn.ok", "run_id": "../evil", "ts": "2026-11-29T10:00:00Z"});
        assert!(sink
            .append_event("../evil", &traversal, &[])
            .unwrap_err()
            .contains("may only contain"));

        assert!(sink
            .begin_run(&turn_ok(run_id), &[])
            .unwrap_err()
            .contains("run.start"));
    }

    #[test]
    fn read_events_rejects_bad_lines_and_outside_paths() {
        let temp = TempDir::new("replay");
        let runs_dir = temp.path().join("runs");
        fs::create_dir_all(&runs_dir).unwrap();
        let sink = EventSink::new(&runs_dir);

        let bad = runs_dir.join("broken.jsonl");
        fs::write(&bad, "{\"type\":\"run.start\"}\nnot json\n").unwrap();
        let error = sink.read_events(&bad).unwrap_err();
        assert!(error.contains("line 2"), "{error}");

        let outside = temp.path().join("outside.jsonl");
        fs::write(&outside, "{}\n").unwrap();
        let error = sink.read_events(&outside).unwrap_err();
        assert!(error.contains("outside runs_dir"), "{error}");

        let wrong_ext = runs_dir.join("notes.txt");
        fs::write(&wrong_ext, "{}\n").unwrap();
        assert!(sink
            .read_events(&wrong_ext)
            .unwrap_err()
            .contains(".jsonl"));
    }

    #[test]
    fn list_runs_returns_jsonl_files_newest_first() {
        let temp = TempDir::new("list");
        let sink = EventSink::new(temp.path());
        assert!(sink.list_runs().unwrap().is_empty());

        sink.begin_run(&run_start(), &[]).unwrap();
        fs::write(temp.path().join("ignored.txt"), "x").unwrap();

        let runs = sink.list_runs().unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].run_id, "20261129-100000Z");
        assert!(runs[0].path.ends_with("20261129-100000Z.jsonl"));
        assert!(runs[0].size_bytes > 0);
    }
}