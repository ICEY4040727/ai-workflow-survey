//! Settings persistence: `app_config_dir()/settings.json`.
//!
//! Only a runs directory and a prompt-retention switch are stored. No secret
//! ever reaches this file (FR-011).

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    pub runs_dir: String,
    pub save_full_prompt: bool,
}

impl Settings {
    /// `runs_dir` defaults to `app_data_dir()/runs/`; full prompts stay off.
    pub fn defaults(app_data_dir: &Path) -> Self {
        Self {
            runs_dir: app_data_dir
                .join("runs")
                .to_string_lossy()
                .into_owned(),
            save_full_prompt: false,
        }
    }
}

#[derive(Deserialize)]
struct StoredSettings {
    #[serde(default)]
    runs_dir: Option<String>,
    #[serde(default)]
    save_full_prompt: Option<bool>,
}

pub struct SettingsStore {
    config_dir: PathBuf,
    app_data_dir: PathBuf,
}

impl SettingsStore {
    pub fn new(config_dir: impl Into<PathBuf>, app_data_dir: impl Into<PathBuf>) -> Self {
        Self {
            config_dir: config_dir.into(),
            app_data_dir: app_data_dir.into(),
        }
    }

    pub fn path(&self) -> PathBuf {
        self.config_dir.join("settings.json")
    }

    /// Load settings; a missing file yields defaults. A malformed file is an
    /// error rather than a silent reset, so a user's chosen runs_dir is never
    /// silently discarded.
    pub fn load(&self) -> Result<Settings, String> {
        let defaults = Settings::defaults(&self.app_data_dir);
        let path = self.path();
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(defaults),
            Err(error) => {
                return Err(format!(
                    "failed to read settings {}: {error}",
                    path.display()
                ))
            }
        };

        let stored: StoredSettings = serde_json::from_str(&text)
            .map_err(|error| format!("invalid settings file {}: {error}", path.display()))?;
        let runs_dir = stored
            .runs_dir
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or(defaults.runs_dir);
        Ok(Settings {
            runs_dir,
            save_full_prompt: stored.save_full_prompt.unwrap_or(defaults.save_full_prompt),
        })
    }

    /// Validate and persist settings atomically (write temp, then rename).
    pub fn save(&self, settings: &Settings) -> Result<Settings, String> {
        let runs_dir = settings.runs_dir.trim();
        if runs_dir.is_empty() {
            return Err("runs_dir must not be empty".to_string());
        }
        if !Path::new(runs_dir).is_absolute() {
            return Err("runs_dir must be an absolute path".to_string());
        }
        let normalized = Settings {
            runs_dir: runs_dir.to_string(),
            save_full_prompt: settings.save_full_prompt,
        };

        fs::create_dir_all(&self.config_dir).map_err(|error| {
            format!(
                "failed to create config directory {}: {error}",
                self.config_dir.display()
            )
        })?;

        let path = self.path();
        let temporary = self.config_dir.join("settings.json.tmp");
        let body = serde_json::to_string_pretty(&normalized)
            .map_err(|error| format!("failed to serialize settings: {error}"))?;
        fs::write(&temporary, format!("{body}\n")).map_err(|error| {
            format!(
                "failed to write settings {}: {error}",
                temporary.display()
            )
        })?;
        fs::rename(&temporary, &path).map_err(|error| {
            format!(
                "failed to replace settings {}: {error}",
                path.display()
            )
        })?;
        Ok(normalized)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "debate-studio-settings-{label}-{}-{unique}",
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

    fn store(temp: &TempDir) -> SettingsStore {
        SettingsStore::new(temp.0.join("config"), temp.0.join("data"))
    }

    #[test]
    fn defaults_point_at_app_data_runs_and_disable_full_prompts() {
        let temp = TempDir::new("defaults");
        let settings = store(&temp).load().unwrap();
        assert_eq!(
            PathBuf::from(&settings.runs_dir),
            temp.0.join("data").join("runs")
        );
        assert!(!settings.save_full_prompt);
        assert!(Path::new(&settings.runs_dir).is_absolute());
    }

    #[test]
    fn settings_round_trip_without_secrets() {
        let temp = TempDir::new("roundtrip");
        let store = store(&temp);
        let runs_dir = temp.0.join("custom-runs").to_string_lossy().into_owned();
        let saved = store
            .save(&Settings {
                runs_dir: runs_dir.clone(),
                save_full_prompt: true,
            })
            .unwrap();
        assert_eq!(saved.runs_dir, runs_dir);

        let loaded = store.load().unwrap();
        assert_eq!(loaded, saved);
        assert_eq!(store.path(), temp.0.join("config").join("settings.json"));

        let text = fs::read_to_string(store.path()).unwrap();
        assert!(!text.contains("api_key"));
        assert!(!text.contains("authorization"));
        assert!(!text.contains("Bearer"));
    }

    #[test]
    fn save_rejects_relative_or_empty_runs_dir() {
        let temp = TempDir::new("invalid");
        let store = store(&temp);
        let error = store
            .save(&Settings {
                runs_dir: "relative/runs".into(),
                save_full_prompt: false,
            })
            .unwrap_err();
        assert!(error.contains("absolute"));

        let error = store
            .save(&Settings {
                runs_dir: "   ".into(),
                save_full_prompt: false,
            })
            .unwrap_err();
        assert!(error.contains("empty"));
    }

    #[test]
    fn load_fills_missing_fields_and_rejects_malformed_json() {
        let temp = TempDir::new("load");
        let store = store(&temp);
        fs::create_dir_all(temp.0.join("config")).unwrap();
        fs::write(store.path(), "{}").unwrap();
        let loaded = store.load().unwrap();
        assert!(loaded.runs_dir.ends_with("runs"));
        assert!(!loaded.save_full_prompt);

        fs::write(store.path(), "not json").unwrap();
        assert!(store.load().unwrap_err().contains("invalid settings"));
    }

    #[test]
    fn save_is_atomic_and_leaves_no_temp_file() {
        let temp = TempDir::new("atomic");
        let store = store(&temp);
        store
            .save(&Settings {
                runs_dir: temp.0.join("runs").to_string_lossy().into_owned(),
                save_full_prompt: false,
            })
            .unwrap();
        assert!(!store.path().with_extension("json.tmp").exists());
        assert!(store.path().exists());
    }
}