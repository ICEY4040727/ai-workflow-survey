use std::collections::HashMap;
use std::sync::Mutex;

use keyring::Entry;

/// Minimum length for an API key to take part in literal redaction.
///
/// Shorter values would redact ordinary words out of error text and answers
/// (gateway.md), so they are deliberately ignored.
pub const MIN_SECRET_LEN: usize = 8;

pub const KEYRING_SERVICE: &str = "debate-studio";

/// OS credential-store abstraction. Implementations must never return a key
/// anywhere except through `get`, which is only called inside the Rust shell.
pub trait KeyStore: Send + Sync {
    fn set(&self, alias: &str, api_key: &str) -> Result<(), String>;
    fn get(&self, alias: &str) -> Result<Option<String>, String>;
    fn delete(&self, alias: &str) -> Result<(), String>;
}

/// Map a `keyring::Error` to a single-line, UI-ready message.
///
/// The string travels through `save_endpoint` / `delete_endpoint` IPC into
/// `ConfigPanel`'s `.form-error`, so it must name the user-visible remedy
/// (unlock the store, delete and re-save, …) rather than the backend term.
/// Key material never appears here.
pub fn describe_keyring_error(error: &keyring::Error) -> String {
    match error {
        // Linux Secret Service missing / macOS Keychain locked / Windows
        // Credential Manager blocked by policy all land here.
        keyring::Error::NoStorageAccess(_) => {
            "系统凭据库不可用或已被锁定，无法保存 API key。请解锁凭据管理器后重试；无鉴权端点可不填 key。"
                .to_string()
        }
        keyring::Error::PlatformFailure(_) => {
            "系统凭据库操作失败（凭据管理器拒绝访问或内部错误）。请确认当前用户可使用凭据管理器后重试。"
                .to_string()
        }
        keyring::Error::BadEncoding(_) => {
            "系统凭据库中该条目已损坏（非 UTF-8）。请删除该端点后重新保存密钥。".to_string()
        }
        keyring::Error::TooLong(_, _) => {
            "API key 或别名超出系统凭据库长度限制，请检查输入。".to_string()
        }
        keyring::Error::Invalid(_, reason) => format!("凭据库拒绝该条目：{reason}"),
        keyring::Error::Ambiguous(_) => {
            "系统凭据库中存在同名冲突条目，请先删除该端点再重新保存。".to_string()
        }
        // Unreachable through KeyringStore: get/delete map NoEntry themselves.
        // Kept total so the match needs no catch-all.
        keyring::Error::NoEntry => "凭据库中不存在该条目。".to_string(),
        // `keyring::Error` is #[non_exhaustive]; future variants keep the
        // same readable-copy contract instead of dumping a Debug string.
        _ => "系统凭据库返回了未知错误，请重试；若持续失败请检查凭据管理器。".to_string(),
    }
}

/// Windows Credential Manager / macOS Keychain / Linux Secret Service backend.
pub struct KeyringStore {
    service: String,
}

impl KeyringStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    fn entry(&self, alias: &str) -> Result<Entry, String> {
        Entry::new(&self.service, alias).map_err(|error| format!("keyring entry failed: {error}"))
    }
}

impl Default for KeyringStore {
    fn default() -> Self {
        Self::new(KEYRING_SERVICE)
    }
}

impl KeyStore for KeyringStore {
    fn set(&self, alias: &str, api_key: &str) -> Result<(), String> {
        self.entry(alias)?
            .set_password(api_key)
            .map_err(|error| describe_keyring_error(&error))
    }

    fn get(&self, alias: &str) -> Result<Option<String>, String> {
        match self.entry(alias)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(describe_keyring_error(&error)),
        }
    }

    fn delete(&self, alias: &str) -> Result<(), String> {
        match self.entry(alias)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(describe_keyring_error(&error)),
        }
    }
}

/// In-memory store used by unit tests and by non-desktop runs. Never persisted.
#[derive(Default)]
pub struct MemoryKeyStore {
    keys: Mutex<HashMap<String, String>>,
}

impl KeyStore for MemoryKeyStore {
    fn set(&self, alias: &str, api_key: &str) -> Result<(), String> {
        self.keys
            .lock()
            .map_err(|_| "key store lock poisoned".to_string())?
            .insert(alias.to_string(), api_key.to_string());
        Ok(())
    }

    fn get(&self, alias: &str) -> Result<Option<String>, String> {
        Ok(self
            .keys
            .lock()
            .map_err(|_| "key store lock poisoned".to_string())?
            .get(alias)
            .cloned())
    }

    fn delete(&self, alias: &str) -> Result<(), String> {
        self.keys
            .lock()
            .map_err(|_| "key store lock poisoned".to_string())?
            .remove(alias);
        Ok(())
    }
}

/// Last line of defence before text reaches a log, a JSONL row or an IPC
/// response: replace every configured key of length >= 8 with `***`.
///
/// Longer keys are replaced first so a shorter configured key cannot leave a
/// fragment of a longer one behind.
pub fn strip_secrets(text: &str, secrets: &[String]) -> String {
    let mut candidates: Vec<&str> = secrets
        .iter()
        .map(String::as_str)
        .filter(|secret| secret.chars().count() >= MIN_SECRET_LEN)
        .collect();
    if candidates.is_empty() {
        return text.to_string();
    }
    candidates.sort_by_key(|secret| std::cmp::Reverse(secret.chars().count()));
    candidates.dedup();

    let mut out = text.to_string();
    for secret in candidates {
        if out.contains(secret) {
            out = out.replace(secret, "***");
        }
    }
    out
}

/// Truncate a detail string to `max_chars` at a UTF-8 boundary, after redaction.
pub fn clip_detail(text: &str, secrets: &[String], max_chars: usize) -> String {
    let stripped = strip_secrets(text, secrets);
    stripped.trim().chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_round_trips_without_key_in_errors() {
        let store = MemoryKeyStore::default();
        assert_eq!(store.get("local").unwrap(), None);

        store.set("local", "sk-1234567890abcdef").unwrap();
        assert_eq!(
            store.get("local").unwrap().as_deref(),
            Some("sk-1234567890abcdef")
        );

        store.delete("local").unwrap();
        assert_eq!(store.get("local").unwrap(), None);
        // Deleting a missing alias is idempotent.
        store.delete("local").unwrap();
    }

    #[test]
    fn strip_replaces_only_long_configured_keys() {
        let secrets = vec![
            "sk-1234567890abcdef".to_string(),
            "short".to_string(),
            String::new(),
        ];
        let text = "key=sk-1234567890abcdef note=short empty=";
        let stripped = strip_secrets(text, &secrets);
        assert_eq!(stripped, "key=*** note=short empty=");
    }

    #[test]
    fn strip_is_idempotent_and_handles_repeats() {
        let secrets = vec!["abcdefgh1234".to_string()];
        let once = strip_secrets("abcdefgh1234 and abcdefgh1234", &secrets);
        assert_eq!(once, "*** and ***");
        assert_eq!(strip_secrets(&once, &secrets), once);
    }

    #[test]
    fn strip_prefers_longer_keys_first() {
        let secrets = vec!["abcdefgh".to_string(), "abcdefghijkl".to_string()];
        assert_eq!(strip_secrets("abcdefghijkl", &secrets), "***");
    }

    #[test]
    fn clip_detail_redacts_then_caps_at_char_boundary() {
        let secrets = vec!["sk-1234567890abcdef".to_string()];
        let long = format!("prefix sk-1234567890abcdef {}", "汉".repeat(600));
        let clipped = clip_detail(&long, &secrets, 500);
        assert!(!clipped.contains("sk-1234567890abcdef"));
        assert_eq!(clipped.chars().count(), 500);
    }

    #[test]
    fn clip_detail_counts_characters_not_bytes() {
        let clipped = clip_detail(&"汉".repeat(10), &[], 3);
        assert_eq!(clipped, "汉汉汉");
    }

    /// KeyStore whose every method fails with a caller-chosen error. Stands in
    /// for an unavailable / locked OS credential store in the tests below.
    struct FailingKeyStore {
        message: String,
    }

    impl KeyStore for FailingKeyStore {
        fn set(&self, _alias: &str, _api_key: &str) -> Result<(), String> {
            Err(self.message.clone())
        }
        fn get(&self, _alias: &str) -> Result<Option<String>, String> {
            Err(self.message.clone())
        }
        fn delete(&self, _alias: &str) -> Result<(), String> {
            Err(self.message.clone())
        }
    }

    const UNAVAILABLE: &str = "系统凭据库不可用或已被锁定，无法保存 API key。请解锁凭据管理器后重试；无鉴权端点可不填 key。";

    #[test]
    fn describe_maps_unavailable_and_platform_failure() {
        let no_storage = describe_keyring_error(&keyring::Error::NoStorageAccess(
            "Secret Service not running".into(),
        ));
        assert_eq!(no_storage, UNAVAILABLE);
        assert!(!no_storage.contains("Secret Service"));

        let platform = describe_keyring_error(&keyring::Error::PlatformFailure("access denied".into()));
        assert!(platform.contains("凭据库操作失败"), "{platform}");
        assert!(!platform.contains("access denied"));
    }

    #[test]
    fn describe_maps_encoding_too_long_invalid_ambiguous() {
        let encoding = describe_keyring_error(&keyring::Error::BadEncoding(vec![0xff]));
        assert!(encoding.contains("已损坏"), "{encoding}");
        assert!(encoding.contains("删除该端点"));

        let too_long = describe_keyring_error(&keyring::Error::TooLong("user".into(), 255));
        assert!(too_long.contains("长度限制"), "{too_long}");

        let invalid = describe_keyring_error(&keyring::Error::Invalid(
            "user".into(),
            "empty alias".into(),
        ));
        assert!(invalid.contains("empty alias"), "{invalid}");

        let ambiguous = describe_keyring_error(&keyring::Error::Ambiguous(Vec::new()));
        assert!(ambiguous.contains("同名冲突"), "{ambiguous}");

        let no_entry = describe_keyring_error(&keyring::Error::NoEntry);
        assert!(no_entry.contains("不存在"), "{no_entry}");
    }

    #[test]
    fn describe_messages_never_echo_key_material_or_backend_terms() {
        // Every mapped message must be Chinese, single-line, and must not leak
        // the platform error payload (which could carry surrounding process
        // state) or the English backend name.
        let samples = [
            keyring::Error::NoStorageAccess("secret sk-1234567890abcdef".into()),
            keyring::Error::PlatformFailure("sk-1234567890abcdef".into()),
            keyring::Error::BadEncoding(vec![0xff]),
            keyring::Error::TooLong("user".into(), 1),
            keyring::Error::Invalid("user".into(), "bad".into()),
            keyring::Error::Ambiguous(Vec::new()),
            keyring::Error::NoEntry,
        ];
        for sample in samples {
            let text = describe_keyring_error(&sample);
            assert_eq!(text.lines().count(), 1, "{text}");
            assert!(!text.contains("sk-1234567890abcdef"), "{text}");
            assert!(!text.contains("keyring"), "{text}");
            assert!(!text.contains("Secret Service"), "{text}");
        }
    }

    #[test]
    fn failing_store_propagates_readable_unavailable_copy() {
        let store = FailingKeyStore {
            message: UNAVAILABLE.to_string(),
        };
        let set_err = store.set("local", "sk-1234567890abcdef").unwrap_err();
        let get_err = store.get("local").unwrap_err();
        let delete_err = store.delete("local").unwrap_err();
        for error in [set_err, get_err, delete_err] {
            assert_eq!(error, UNAVAILABLE);
            assert!(!error.contains("sk-1234567890abcdef"));
        }
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn keyring_store_surfaces_unavailable_copy_on_linux() {
        // Compiled only off Windows: on a Linux box without Secret Service
        // (or with the feature disabled) every op must return the classified
        // unavailable copy, not a raw backend dump. Skipped silently on
        // machines where a Secret Service is actually reachable.
        let store = KeyringStore::new("debate-studio-test");
        match store.get("probe-unavailable") {
            Ok(_) => { /* store reachable; nothing to assert */ }
            Err(message) => {
                assert!(message.contains("凭据库") || message.contains("凭据"), "{message}");
                assert!(!message.contains("keyring::"), "{message}");
            }
        }
    }

    #[test]
    fn memory_store_unaffected_by_unavailable_branches() {
        // Windows / macOS main path in tests: MemoryKeyStore keeps working
        // when the OS store is (represented as) unavailable.
        let memory = MemoryKeyStore::default();
        memory.set("local", "sk-1234567890abcdef").unwrap();
        assert_eq!(memory.get("local").unwrap().as_deref(), Some("sk-1234567890abcdef"));
        let failing = FailingKeyStore {
            message: UNAVAILABLE.to_string(),
        };
        assert!(failing.set("local", "x").is_err());
        assert_eq!(memory.get("local").unwrap().as_deref(), Some("sk-1234567890abcdef"));
    }
}