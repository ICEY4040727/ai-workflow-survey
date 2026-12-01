//! Endpoint metadata: `app_config_dir()/endpoints.json`.
//!
//! Keys never appear here. `api_key` is delegated to `secure::KeyStore`; IPC
//! callers only ever see `has_key` (FR-011).

use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::network::normalize_base_url;
use crate::secure::KeyStore;

pub const DEFAULT_TIMEOUT_SECONDS: f64 = 120.0;
pub const DEFAULT_MAX_RETRIES: u32 = 3;

fn default_timeout() -> f64 {
    DEFAULT_TIMEOUT_SECONDS
}

fn default_max_retries() -> u32 {
    DEFAULT_MAX_RETRIES
}

/// Persisted endpoint metadata (no key).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EndpointConfig {
    pub alias: String,
    pub base_url: String,
    #[serde(default = "default_timeout")]
    pub timeout: f64,
    #[serde(default = "default_max_retries")]
    pub max_retries: u32,
}

/// IPC-facing view. Deliberately has no key field.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EndpointMeta {
    pub alias: String,
    pub base_url: String,
    pub timeout: f64,
    pub max_retries: u32,
    pub has_key: bool,
}

/// `save_endpoint` payload. `api_key` semantics:
/// - `Some(non-empty)` → store in the OS keyring
/// - `Some(empty)` → delete the stored key
/// - `None` → leave the stored key unchanged
#[derive(Debug, Clone, Deserialize)]
pub struct EndpointInput {
    pub alias: String,
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default = "default_timeout")]
    pub timeout: f64,
    #[serde(default = "default_max_retries")]
    pub max_retries: u32,
}

fn validate_alias(alias: &str) -> Result<String, String> {
    let alias = alias.trim();
    if alias.is_empty() {
        return Err("alias must not be empty".to_string());
    }
    if alias.chars().count() > 64 {
        return Err("alias must be at most 64 characters".to_string());
    }
    Ok(alias.to_string())
}

fn validate_base_url(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return Err("base_url must not be empty".to_string());
    }
    let normalized = normalize_base_url(trimmed);
    let parsed = reqwest::Url::parse(&normalized)
        .map_err(|error| format!("base_url is not a valid URL: {error}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("base_url must be an absolute http(s) URL".to_string());
    }
    Ok(normalized)
}

fn validate_timeout(timeout: f64) -> Result<f64, String> {
    if !timeout.is_finite() || timeout <= 0.0 {
        return Err("timeout must be a positive number of seconds".to_string());
    }
    Ok(timeout)
}

pub struct EndpointStore {
    config_dir: PathBuf,
}

impl EndpointStore {
    pub fn new(config_dir: impl Into<PathBuf>) -> Self {
        Self {
            config_dir: config_dir.into(),
        }
    }

    pub fn path(&self) -> PathBuf {
        self.config_dir.join("endpoints.json")
    }

    fn load(&self) -> Result<Vec<EndpointConfig>, String> {
        let path = self.path();
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(format!(
                    "failed to read endpoints {}: {error}",
                    path.display()
                ))
            }
        };
        serde_json::from_str(&text)
            .map_err(|error| format!("invalid endpoints file {}: {error}", path.display()))
    }

    fn persist(&self, endpoints: &[EndpointConfig]) -> Result<(), String> {
        fs::create_dir_all(&self.config_dir).map_err(|error| {
            format!(
                "failed to create config directory {}: {error}",
                self.config_dir.display()
            )
        })?;
        let path = self.path();
        let temporary = self.config_dir.join("endpoints.json.tmp");
        let body = serde_json::to_string_pretty(endpoints)
            .map_err(|error| format!("failed to serialize endpoints: {error}"))?;
        fs::write(&temporary, format!("{body}\n")).map_err(|error| {
            format!(
                "failed to write endpoints {}: {error}",
                temporary.display()
            )
        })?;
        fs::rename(&temporary, &path).map_err(|error| {
            format!("failed to replace endpoints {}: {error}", path.display())
        })
    }

    pub fn list(&self) -> Result<Vec<EndpointConfig>, String> {
        self.load()
    }

    pub fn get(&self, alias: &str) -> Result<Option<EndpointConfig>, String> {
        let alias = alias.trim();
        Ok(self.load()?.into_iter().find(|endpoint| endpoint.alias == alias))
    }

    fn has_key(keys: &dyn KeyStore, alias: &str) -> bool {
        keys.get(alias)
            .ok()
            .flatten()
            .is_some_and(|key| !key.is_empty())
    }

    fn meta(endpoint: &EndpointConfig, keys: &dyn KeyStore) -> EndpointMeta {
        EndpointMeta {
            alias: endpoint.alias.clone(),
            base_url: endpoint.base_url.clone(),
            timeout: endpoint.timeout,
            max_retries: endpoint.max_retries,
            has_key: Self::has_key(keys, &endpoint.alias),
        }
    }

    pub fn meta_list(&self, keys: &dyn KeyStore) -> Result<Vec<EndpointMeta>, String> {
        Ok(self
            .load()?
            .iter()
            .map(|endpoint| Self::meta(endpoint, keys))
            .collect())
    }

    /// Add or replace an endpoint by alias. The base URL is normalized here, so
    /// all three paste forms persist identically.
    pub fn upsert(
        &self,
        input: EndpointInput,
        keys: &dyn KeyStore,
    ) -> Result<EndpointMeta, String> {
        let alias = validate_alias(&input.alias)?;
        let base_url = validate_base_url(&input.base_url)?;
        let timeout = validate_timeout(input.timeout)?;

        if let Some(api_key) = input.api_key.as_deref() {
            if api_key.is_empty() {
                keys.delete(&alias)?;
            } else {
                keys.set(&alias, api_key)?;
            }
        }

        let config = EndpointConfig {
            alias: alias.clone(),
            base_url,
            timeout,
            max_retries: input.max_retries,
        };
        let mut endpoints = self.load()?;
        match endpoints
            .iter_mut()
            .find(|endpoint| endpoint.alias == alias)
        {
            Some(existing) => *existing = config.clone(),
            None => endpoints.push(config.clone()),
        }
        self.persist(&endpoints)?;
        Ok(Self::meta(&config, keys))
    }

    /// Remove the endpoint and its keyring entry. Returns whether metadata
    /// existed; a missing endpoint is not an error (idempotent delete).
    pub fn delete(&self, alias: &str, keys: &dyn KeyStore) -> Result<bool, String> {
        let alias = validate_alias(alias)?;
        keys.delete(&alias)?;
        let mut endpoints = self.load()?;
        let before = endpoints.len();
        endpoints.retain(|endpoint| endpoint.alias != alias);
        let removed = endpoints.len() != before;
        if removed {
            self.persist(&endpoints)?;
        }
        Ok(removed)
    }

    /// All configured keys, for literal redaction. Keyring read errors are
    /// ignored: redaction is best-effort and must never block an event write.
    pub fn configured_secrets(&self, keys: &dyn KeyStore) -> Vec<String> {
        self.load()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|endpoint| keys.get(&endpoint.alias).ok().flatten())
            .filter(|key| !key.is_empty())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secure::MemoryKeyStore;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "debate-studio-endpoints-{label}-{}-{unique}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn input(alias: &str, base_url: &str) -> EndpointInput {
        EndpointInput {
            alias: alias.to_string(),
            base_url: base_url.to_string(),
            api_key: None,
            timeout: DEFAULT_TIMEOUT_SECONDS,
            max_retries: DEFAULT_MAX_RETRIES,
        }
    }

    #[test]
    fn upsert_normalizes_base_url_and_hides_key() {
        let temp = TempDir::new("upsert");
        let store = EndpointStore::new(&temp.0);
        let keys = MemoryKeyStore::default();

        let mut payload = input("local", "  http://127.0.0.1:3425/v1/  ");
        payload.api_key = Some("sk-1234567890abcdef".into());
        let meta = store.upsert(payload, &keys).unwrap();

        assert_eq!(meta.base_url, "http://127.0.0.1:3425/v1/chat/completions");
        assert!(meta.has_key);
        assert_eq!(meta.timeout, 120.0);
        assert_eq!(meta.max_retries, 3);

        let serialized = serde_json::to_string(&meta).unwrap();
        assert!(!serialized.contains("api_key"));
        assert!(!serialized.contains("sk-1234567890abcdef"));

        let text = fs::read_to_string(store.path()).unwrap();
        assert!(text.contains("/v1/chat/completions"));
        assert!(!text.contains("sk-1234567890abcdef"));
        assert!(!text.contains("api_key"));
    }

    #[test]
    fn upsert_replaces_same_alias_without_duplication() {
        let temp = TempDir::new("replace");
        let store = EndpointStore::new(&temp.0);
        let keys = MemoryKeyStore::default();
        store.upsert(input("local", "http://a.test"), &keys).unwrap();

        let mut second = input("  local  ", "https://b.test/v1");
        second.timeout = 45.0;
        store.upsert(second, &keys).unwrap();

        let list = store.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].alias, "local");
        assert_eq!(list[0].base_url, "https://b.test/v1/chat/completions");
        assert_eq!(list[0].timeout, 45.0);
    }

    #[test]
    fn key_semantics_none_keeps_empty_clears() {
        let temp = TempDir::new("keys");
        let store = EndpointStore::new(&temp.0);
        let keys = MemoryKeyStore::default();

        let mut first = input("local", "http://a.test");
        first.api_key = Some("sk-1234567890abcdef".into());
        assert!(store.upsert(first, &keys).unwrap().has_key);

        // None leaves the stored key alone.
        assert!(store.upsert(input("local", "http://a.test"), &keys).unwrap().has_key);

        // Some("") clears it.
        let mut cleared = input("local", "http://a.test");
        cleared.api_key = Some(String::new());
        assert!(!store.upsert(cleared, &keys).unwrap().has_key);
    }

    #[test]
    fn delete_removes_metadata_and_key_idempotently() {
        let temp = TempDir::new("delete");
        let store = EndpointStore::new(&temp.0);
        let keys = MemoryKeyStore::default();
        let mut payload = input("local", "http://a.test");
        payload.api_key = Some("sk-1234567890abcdef".into());
        store.upsert(payload, &keys).unwrap();

        assert!(store.delete("local", &keys).unwrap());
        assert!(store.list().unwrap().is_empty());
        assert_eq!(keys.get("local").unwrap(), None);
        assert!(!store.delete("local", &keys).unwrap());
    }

    #[test]
    fn invalid_inputs_are_rejected() {
        let temp = TempDir::new("invalid");
        let store = EndpointStore::new(&temp.0);
        let keys = MemoryKeyStore::default();

        assert!(store
            .upsert(input("   ", "http://a.test"), &keys)
            .unwrap_err()
            .contains("alias"));
        assert!(store
            .upsert(input("x", "ftp://a.test"), &keys)
            .unwrap_err()
            .contains("http"));
        assert!(store
            .upsert(input("x", "not a url"), &keys)
            .unwrap_err()
            .contains("valid URL"));

        let mut bad_timeout = input("x", "http://a.test");
        bad_timeout.timeout = 0.0;
        assert!(store
            .upsert(bad_timeout, &keys)
            .unwrap_err()
            .contains("timeout"));
    }

    #[test]
    fn configured_secrets_reads_keys_from_the_store() {
        let temp = TempDir::new("secrets");
        let store = EndpointStore::new(&temp.0);
        let keys = MemoryKeyStore::default();
        let mut payload = input("local", "http://a.test");
        payload.api_key = Some("sk-1234567890abcdef".into());
        store.upsert(payload, &keys).unwrap();

        assert_eq!(
            store.configured_secrets(&keys),
            vec!["sk-1234567890abcdef".to_string()]
        );
    }
}