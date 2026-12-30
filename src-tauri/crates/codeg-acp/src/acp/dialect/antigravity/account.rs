//! Antigravity 的本机账号显示、手动额度查询和运行中切号检测。

use std::collections::BTreeMap;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, RwLock};

use super::launch::{
    antigravity_gateway_bound, read_antigravity_cached_auth_state,
    resolve_antigravity_launch_gemini_home, AntigravityCachedAuth,
};
use crate::acp::emit::emit_with_state_gated;
use crate::acp::session_state::SessionState;
use crate::acp::types::{AcpEvent, ConfigStaleKind};
use crate::web::event_bridge::EventEmitter;

const TOKEN_FILE: &str = "antigravity-oauth-token";
const RECHECK: Duration = Duration::from_secs(5);
type Fingerprint = [u8; 32];

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    SignedIn,
    SignedOut,
    Unavailable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityAccountInfo {
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quotas: Option<Vec<Quota>>,
}

impl AntigravityAccountInfo {
    fn from_status(status: Status) -> Self {
        Self {
            status,
            name: None,
            email: None,
            quotas: None,
        }
    }

    pub(crate) fn unavailable() -> Self {
        Self::from_status(Status::Unavailable)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Quota {
    label: String,
    remaining_fraction: Option<f64>,
    remaining_amount: Option<f64>,
    reset_at: Option<String>,
}

#[derive(Deserialize)]
struct Login {
    token: Option<Credential>,
    auth_method: Option<String>,
    id_token: Option<String>,
    id_token_email: Option<String>,
}

#[derive(Deserialize)]
struct Credential {
    access_token: Option<String>,
    refresh_token: Option<String>,
}

#[derive(Deserialize)]
struct Claims {
    sub: Option<String>,
    email: Option<String>,
    name: Option<String>,
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn claims(jwt: &str) -> Option<Claims> {
    let mut parts = jwt.split('.');
    let payload = parts.nth(1)?;
    parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()
}

#[derive(Clone)]
struct Profile {
    root: PathBuf,
    force_file: bool,
}

impl Profile {
    fn from_env(env: &BTreeMap<String, String>, cwd: &Path) -> Option<Self> {
        if antigravity_gateway_bound(env) {
            return None;
        }
        let value = |key: &str| env.get(key).cloned().or_else(|| std::env::var(key).ok());
        let root = cwd.join(resolve_antigravity_launch_gemini_home(env)?);
        let config = read_json(&root.join("config/config.json"));
        if config
            .pointer("/gateway/enabled")
            .and_then(serde_json::Value::as_bool)
            != Some(false)
            && config
                .pointer("/gateway/url")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|url| !url.trim().is_empty())
        {
            return None;
        }

        let settings = read_json(&root.join("antigravity-cli/settings.json"));
        let cache = read_antigravity_cached_auth_state(&root);
        let method = nonempty(env.get("AGY_AUTH_METHOD").map(String::as_str))
            .or_else(|| {
                nonempty(
                    settings
                        .pointer("/auth/type")
                        .and_then(serde_json::Value::as_str),
                )
            })
            .or_else(|| match &cache {
                AntigravityCachedAuth::Method(method) => nonempty(Some(method)),
                _ => None,
            });
        match method {
            Some("oauth-personal" | "oauth-business" | "terminal-login") => {}
            None if cache != AntigravityCachedAuth::Unreadable
                && !["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT"]
                    .iter()
                    .any(|key| nonempty(value(key).as_deref()).is_some()) => {}
            _ => return None,
        }
        Some(Self {
            root,
            force_file: value("AGY_CLI_FORCE_FILE_TOKEN_STORAGE").as_deref() == Some("1"),
        })
    }

    fn snapshot(&self) -> Result<Snapshot, Status> {
        let keyring = if self.force_file {
            Ok(None)
        } else {
            read_keyring()
        };
        let (bytes, modified) = match keyring {
            Ok(Some(bytes)) => (bytes, None),
            fallback => {
                let path = self.root.join("antigravity-cli").join(TOKEN_FILE);
                let mut file = match std::fs::File::open(path) {
                    Ok(file) => file,
                    Err(error) if error.kind() == ErrorKind::NotFound && fallback.is_ok() => {
                        return Err(Status::SignedOut);
                    }
                    Err(_) => return Err(Status::Unavailable),
                };
                let modified = file.metadata().and_then(|meta| meta.modified()).ok();
                let mut bytes = Vec::new();
                std::io::Read::read_to_end(&mut file, &mut bytes)
                    .map_err(|_| Status::Unavailable)?;
                (bytes, modified)
            }
        };
        Snapshot::parse(bytes, modified).ok_or(Status::Unavailable)
    }
}

fn read_json(path: &Path) -> serde_json::Value {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

#[cfg(any(target_os = "macos", feature = "tauri-runtime"))]
fn read_keyring() -> Result<Option<Vec<u8>>, ()> {
    // go-keyring 的 Windows 凭据目标名含冒号，其他平台使用服务名和账号。
    #[cfg(windows)]
    let entry = keyring::Entry::new_with_target("gemini:antigravity", "gemini", "antigravity");
    #[cfg(not(windows))]
    let entry = keyring::Entry::new("gemini", "antigravity");
    match entry.and_then(|entry| entry.get_secret()) {
        Ok(bytes) => match bytes.strip_prefix(b"go-keyring-base64:") {
            Some(encoded) => base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map(Some)
                .map_err(|_| ()),
            None => Ok(Some(bytes)),
        },
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(()),
    }
}

#[cfg(not(any(target_os = "macos", feature = "tauri-runtime")))]
fn read_keyring() -> Result<Option<Vec<u8>>, ()> {
    Ok(None)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Revision {
    fingerprint: Fingerprint,
    modified: Option<SystemTime>,
}

struct Snapshot {
    identity: Option<Fingerprint>,
    revision: Revision,
    info: AntigravityAccountInfo,
    bytes: Vec<u8>,
}

impl Snapshot {
    fn parse(bytes: Vec<u8>, modified: Option<SystemTime>) -> Option<Self> {
        let login: Login = serde_json::from_slice(&bytes).ok()?;
        let token = login.token?;
        let refresh = nonempty(token.refresh_token.as_deref());
        if refresh.is_none() && nonempty(token.access_token.as_deref()).is_none() {
            return None;
        }
        if login
            .auth_method
            .as_deref()
            .is_some_and(|kind| !matches!(kind, "consumer" | "enterprise"))
        {
            return None;
        }

        let claims = login.id_token.as_deref().and_then(claims);
        let claim_email = nonempty(claims.as_ref().and_then(|claims| claims.email.as_deref()));
        let stored_email = nonempty(login.id_token_email.as_deref());
        if stored_email
            .zip(claim_email)
            .is_some_and(|(stored, claim)| !stored.eq_ignore_ascii_case(claim))
        {
            return None;
        }
        let email = stored_email.or(claim_email);
        let identity = nonempty(claims.as_ref().and_then(|claims| claims.sub.as_deref()))
            .map(|subject| ("subject", subject))
            .or_else(|| email.map(|email| ("email", email)))
            .or_else(|| refresh.map(|refresh| ("refresh", refresh)))
            .map(|(tag, value)| {
                let mut hash = Sha256::new();
                hash.update(tag);
                hash.update([0]);
                hash.update(value.as_bytes());
                hash.finalize().into()
            });
        Some(Self {
            identity,
            revision: Revision {
                fingerprint: Sha256::digest(&bytes).into(),
                modified,
            },
            info: AntigravityAccountInfo {
                status: Status::SignedIn,
                name: nonempty(claims.as_ref().and_then(|claims| claims.name.as_deref()))
                    .map(str::to_owned),
                email: email.map(str::to_owned),
                quotas: None,
            },
            bytes,
        })
    }
}

async fn current(profile: &Profile) -> Result<Snapshot, Status> {
    let profile = profile.clone();
    tokio::task::spawn_blocking(move || profile.snapshot())
        .await
        .unwrap_or(Err(Status::Unavailable))
}

// ponytail: 每次只保存最近一次手动查询，账号页支持多个档案时再按档案拆分。
type CachedQuota = (PathBuf, Revision, Option<Vec<Quota>>);
static QUOTA: Mutex<Option<CachedQuota>> = Mutex::const_new(None);
static QUERY: Mutex<()> = Mutex::const_new(());

pub(crate) async fn details(
    env: BTreeMap<String, String>,
    cwd: PathBuf,
    refresh: bool,
) -> AntigravityAccountInfo {
    let Some(profile) = Profile::from_env(&env, &cwd) else {
        return AntigravityAccountInfo::unavailable();
    };
    let mut snapshot = match current(&profile).await {
        Ok(snapshot) => snapshot,
        Err(status) => return AntigravityAccountInfo::from_status(status),
    };
    if refresh {
        if let Ok(_query) = QUERY.try_lock() {
            let quotas = query_quota(&env, &snapshot.bytes).await;
            // 查询期间切号或退出时，丢弃旧额度并返回当前账号。
            let latest = Profile::from_env(&env, &cwd);
            let Some(latest) = latest.filter(|latest| latest.root == profile.root) else {
                return AntigravityAccountInfo::unavailable();
            };
            match current(&latest).await {
                Ok(now) if now.revision == snapshot.revision => {
                    *QUOTA.lock().await = Some((profile.root.clone(), snapshot.revision, quotas));
                }
                Ok(now) => snapshot = now,
                Err(status) => return AntigravityAccountInfo::from_status(status),
            }
        }
    }
    snapshot.info.quotas = QUOTA
        .lock()
        .await
        .as_ref()
        .filter(|(path, revision, _)| path == &profile.root && *revision == snapshot.revision)
        .and_then(|(_, _, quotas)| quotas.clone());
    snapshot.info
}

async fn query_quota(env: &BTreeMap<String, String>, credential: &[u8]) -> Option<Vec<Quota>> {
    let binary = crate::acp::antigravity_login::resolve_cli().ok()?;
    // CLI 只能读取本次显示的凭据，刷新后的凭据也只会写回这个临时档案。
    let mut builder = tempfile::Builder::new();
    builder.prefix("beecode-agy-usage-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let temp = builder.tempdir().ok()?;
    let cli = temp.path().join("antigravity-cli");
    std::fs::create_dir(&cli).ok()?;
    let mut token = tempfile::NamedTempFile::new_in(&cli).ok()?;
    token.write_all(credential).ok()?;
    token.persist(cli.join(TOKEN_FILE)).ok()?;

    let mut cmd = crate::process::tokio_command(&binary);
    for (key, value) in super::launch::antigravity_launch_env(env) {
        if value.is_empty() {
            cmd.env_remove(key);
        } else {
            cmd.env(key, value);
        }
    }
    for key in super::launch::ANTIGRAVITY_CREDENTIAL_ENV_VARS {
        cmd.env_remove(key);
    }
    cmd.args(["usage", "--json"])
        .current_dir(temp.path())
        .env("GEMINI_HOME", temp.path())
        .env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1")
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    crate::appimage_env::restore_tokio(&mut cmd);
    let output = tokio::time::timeout(Duration::from_secs(30), cmd.output())
        .await
        .ok()?
        .ok()?;
    output
        .status
        .success()
        .then(|| parse_quota(&output.stdout))
        .flatten()
}

fn parse_quota(bytes: &[u8]) -> Option<Vec<Quota>> {
    let response: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    if response.get("status")?.as_str()? != "SUCCESS"
        || response.pointer("/command/name")?.as_str()? != "usage"
        || response
            .get("num_turns")
            .is_some_and(|turns| turns.as_u64() != Some(0))
    {
        return None;
    }
    let mut quotas = Vec::new();
    for group in response.pointer("/command/data/groups")?.as_array()? {
        let Some(name) = group.get("name").and_then(serde_json::Value::as_str) else {
            continue;
        };
        for bucket in group
            .get("buckets")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
        {
            if bucket["disabled"].as_bool() == Some(true) {
                continue;
            }
            let label = bucket["name"]
                .as_str()
                .or_else(|| bucket["id"].as_str())
                .unwrap_or("Quota");
            quotas.push(Quota {
                label: format!("{name} · {label}"),
                remaining_fraction: bucket["remaining_fraction"]
                    .as_f64()
                    .filter(|value| (0.0..=1.0).contains(value)),
                remaining_amount: bucket["remaining_amount"].as_f64(),
                reset_at: bucket["reset_time"].as_str().map(str::to_owned),
            });
        }
    }
    (!quotas.is_empty()).then_some(quotas)
}

pub(crate) struct LaunchAccount {
    profile: Profile,
    launch: Option<Fingerprint>,
}

impl LaunchAccount {
    pub(crate) async fn capture(env: &BTreeMap<String, String>, cwd: &Path) -> Option<Self> {
        let profile = Profile::from_env(env, cwd)?;
        let launch = current(&profile)
            .await
            .ok()
            .and_then(|snapshot| snapshot.identity);
        Some(Self { profile, launch })
    }

    pub(crate) async fn watch(mut self, state: &Arc<RwLock<SessionState>>, emitter: &EventEmitter) {
        let mut tick = tokio::time::interval(RECHECK);
        loop {
            tick.tick().await;
            let observed = current(&self.profile)
                .await
                .ok()
                .and_then(|snapshot| snapshot.identity);
            let Some(identity) = observed else { continue };
            // 初次登录可能由正在启动的 agy 完成。只在已知两个账号不同时请求恢复。
            let stale = *self.launch.get_or_insert(identity) != identity;
            emit_with_state_gated(
                state,
                emitter,
                AcpEvent::SessionConfigStale {
                    stale,
                    kind: ConfigStaleKind::Account,
                },
                |state| state.account_config_stale != stale,
            )
            .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn credentials(subject: &str, token: &str) -> Vec<u8> {
        let claims = serde_json::json!({"sub": subject, "email": "fixture@example.test"});
        let jwt = format!(
            "header.{}.signature",
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        serde_json::to_vec(&serde_json::json!({
            "token": {"refresh_token": token},
            "auth_method": "consumer",
            "id_token": jwt,
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn account_details_reads_only_the_resolved_oauth_profile() {
        let fixture = tempfile::tempdir().unwrap();
        let mut env = BTreeMap::from([
            ("GEMINI_HOME".into(), "separate".into()),
            ("AGY_AUTH_METHOD".into(), "oauth-personal".into()),
            ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "1".into()),
        ]);
        let dir = fixture.path().join("separate/antigravity-cli");
        std::fs::create_dir_all(&dir).unwrap();
        let token = dir.join(TOKEN_FILE);
        let get =
            |env: &BTreeMap<String, String>| details(env.clone(), fixture.path().to_owned(), false);
        assert_eq!(
            serde_json::to_value(get(&env).await).unwrap(),
            serde_json::json!({"status": "signedOut"})
        );
        std::fs::write(&token, credentials("a", "first")).unwrap();
        assert_eq!(
            serde_json::to_value(get(&env).await).unwrap(),
            serde_json::json!({
                "status": "signedIn", "email": "fixture@example.test",
            })
        );
        env.insert("AGY_AUTH_METHOD".into(), "gemini-api-key".into());
        assert_eq!(
            serde_json::to_value(get(&env).await).unwrap(),
            serde_json::json!({"status": "unavailable"})
        );
    }

    #[test]
    fn token_rotation_changes_quota_revision_but_only_switching_changes_identity() {
        let first = Snapshot::parse(credentials("a", "first"), None).unwrap();
        let rotated = Snapshot::parse(credentials("a", "second"), None).unwrap();
        let other = Snapshot::parse(credentials("b", "second"), None).unwrap();
        assert_ne!(first.revision.fingerprint, rotated.revision.fingerprint);
        assert_eq!(first.identity, rotated.identity);
        assert_ne!(first.identity, other.identity);
    }

    #[tokio::test]
    async fn external_switch_emits_account_staleness_for_the_launch_profile() {
        use crate::models::agent::AgentType;

        let fixture = tempfile::tempdir().unwrap();
        let env = BTreeMap::from([
            ("GEMINI_HOME".into(), "separate".into()),
            ("AGY_AUTH_METHOD".into(), "oauth-personal".into()),
            ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "1".into()),
        ]);
        let dir = fixture.path().join("separate/antigravity-cli");
        std::fs::create_dir_all(&dir).unwrap();
        let token = dir.join(TOKEN_FILE);
        std::fs::write(&token, credentials("a", "first")).unwrap();
        let account = LaunchAccount::capture(&env, fixture.path()).await.unwrap();
        let state = Arc::new(RwLock::new(SessionState::new(
            "agy".into(),
            AgentType::Antigravity,
            None,
            "test".into(),
            None,
        )));
        std::fs::write(&token, credentials("b", "second")).unwrap();
        let watched = Arc::clone(&state);
        let watcher =
            tokio::spawn(async move { account.watch(&watched, &EventEmitter::Noop).await });
        tokio::time::timeout(Duration::from_secs(2), async {
            while !state.read().await.account_config_stale {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(state.read().await.event_seq, 1);
        watcher.abort();
    }

    #[test]
    fn quota_reports_zero_remaining_and_reset_time_from_the_usage_command() {
        let bytes = br#"{"status":"SUCCESS","num_turns":0,"command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"name":"Weekly","remaining_fraction":0,"reset_time":"2026-12-09T12:00:00Z"}]}]}}}"#;
        let quotas = parse_quota(bytes).unwrap();
        assert_eq!(quotas[0].remaining_fraction, Some(0.0));
        assert_eq!(quotas[0].reset_at.as_deref(), Some("2026-12-09T12:00:00Z"));
        assert!(parse_quota(br#"{"status":"SUCCESS","num_turns":1,"response":"42%"}"#).is_none());
    }
}
