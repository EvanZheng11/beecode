use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use notify::{RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::connection::{
    antigravity_gateway_bound, resolve_antigravity_launch_gemini_home,
};
use super::manager::ConnectionManager;
use crate::db::AppDatabase;
use crate::models::AgentType;

use super::antigravity_quota::{self, AntigravityQuota};

const TOKEN_FILE: &str = "antigravity-oauth-token";
const DEBOUNCE: Duration = Duration::from_millis(500);
const RECHECK: Duration = Duration::from_secs(5);
pub(crate) type AccountDigest = [u8; 32];

pub(crate) struct LaunchAccount {
    pub(crate) path: PathBuf,
    pub(crate) launch: Option<AccountDigest>,
    pub(crate) observed: Option<AccountDigest>,
}

impl LaunchAccount {
    pub(crate) fn new(path: PathBuf) -> Self {
        let launch = read_account(&path);
        Self {
            path,
            launch,
            observed: launch,
        }
    }

    pub(crate) fn observe(&mut self, current: AccountDigest) -> Option<bool> {
        if self.observed == Some(current) {
            return None;
        }
        self.observed = Some(current);
        Some(self.launch != Some(current))
    }
}

pub(crate) fn account_path(
    env: &BTreeMap<String, String>,
    launch_cwd: &Path,
) -> Option<PathBuf> {
    if antigravity_gateway_bound(env)
        || matches!(
            env.get("AGY_AUTH_METHOD").map(|method| method.trim()),
            Some("gemini-api-key" | "agent-platform")
        )
    {
        return None;
    }
    let root = resolve_antigravity_launch_gemini_home(env)?;
    Some(launch_cwd.join(root).join("antigravity-cli").join(TOKEN_FILE))
}

#[derive(Deserialize)]
struct Login {
    id_token: Option<String>,
    token: Option<OAuthToken>,
}

#[derive(Deserialize)]
struct OAuthToken {
    refresh_token: Option<String>,
}

#[derive(Deserialize)]
struct Identity {
    sub: Option<String>,
    email: Option<String>,
    name: Option<String>,
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

pub(crate) fn read_account(path: &Path) -> Option<AccountDigest> {
    let login: Login = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let identity = login.id_token.as_deref().and_then(parse_identity);
    let (kind, value) = identity
        .and_then(|claims| {
            nonempty(claims.sub)
                .map(|sub| ("sub", sub))
                .or_else(|| nonempty(claims.email).map(|email| ("email", email)))
        })
        .or_else(|| {
            nonempty(login.token?.refresh_token).map(|refresh| ("refresh_token", refresh))
        })?;
    let mut hasher = Sha256::new();
    hasher.update(kind.as_bytes());
    hasher.update([0]);
    hasher.update(value.as_bytes());
    Some(hasher.finalize().into())
}

fn parse_identity(jwt: &str) -> Option<Identity> {
    let mut parts = jwt.split('.');
    let payload = parts.nth(1)?;
    parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum AccountStatus {
    SignedIn,
    SignedOut,
    Unavailable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityAccountInfo {
    status: AccountStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quotas: Option<Vec<AntigravityQuota>>,
}

impl AntigravityAccountInfo {
    pub(crate) fn unavailable() -> Self {
        Self::status(AccountStatus::Unavailable)
    }

    fn status(status: AccountStatus) -> Self {
        Self {
            status,
            name: None,
            email: None,
            quotas: None,
        }
    }
}

pub(crate) async fn account_details(
    env: &BTreeMap<String, String>,
    cwd: &Path,
    refresh_quota: bool,
) -> AntigravityAccountInfo {
    let mut snapshot = match read_snapshot(env, cwd).await {
        Ok(snapshot) => snapshot,
        Err(status) => return status,
    };
    if refresh_quota {
        let Some(gemini_home) = snapshot.path.parent().and_then(Path::parent) else {
            return snapshot.info;
        };
        let quotas = antigravity_quota::query(env, gemini_home).await;
        // 切号后只接受当前账号的数据。也比较档案的修改时间，避免文件来回替换后误用额度。
        match read_snapshot(env, cwd).await {
            Ok(current)
                if current.identity == snapshot.identity
                    && current.modified == snapshot.modified =>
            {
                antigravity_quota::store(snapshot.path.clone(), snapshot.identity, quotas).await;
            }
            Ok(current) => return current.info,
            Err(status) => return status,
        }
    }
    snapshot.info.quotas = antigravity_quota::cached(&snapshot.path, snapshot.identity).await;
    snapshot.info
}

struct AccountSnapshot {
    identity: AccountDigest,
    path: PathBuf,
    modified: Option<std::time::SystemTime>,
    info: AntigravityAccountInfo,
}

async fn read_snapshot(
    env: &BTreeMap<String, String>,
    cwd: &Path,
) -> Result<AccountSnapshot, AntigravityAccountInfo> {
    let env = env.clone();
    let cwd = cwd.to_owned();
    tokio::task::spawn_blocking(move || load_account(&env, &cwd))
        .await
        .unwrap_or_else(|_| Err(AntigravityAccountInfo::unavailable()))
}

#[derive(Deserialize)]
struct LocalAccountInfo {
    token: Option<LocalCredential>,
    auth_method: Option<String>,
    id_token: Option<String>,
    id_token_email: Option<String>,
}

#[derive(Deserialize)]
struct LocalCredential {
    access_token: Option<String>,
    refresh_token: Option<String>,
}

#[cfg(test)]
fn account_info(env: &BTreeMap<String, String>, cwd: &Path) -> AntigravityAccountInfo {
    load_account(env, cwd)
        .map(|snapshot| snapshot.info)
        .unwrap_or_else(|status| status)
}

fn load_account(
    env: &BTreeMap<String, String>,
    cwd: &Path,
) -> Result<AccountSnapshot, AntigravityAccountInfo> {
    let env_value = |key: &str| env.get(key).cloned().or_else(|| std::env::var(key).ok());
    let Some(path) = account_path(env, cwd) else {
        return Err(AntigravityAccountInfo::unavailable());
    };
    let method = if let Some(method) = env
        .get("AGY_AUTH_METHOD")
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        Some(method.to_owned())
    } else {
        let cached_path = path.with_file_name("cache").join("acp-auth-state.json");
        let cached_method = match std::fs::read(cached_path) {
            Ok(bytes) => {
                let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
                    return Err(AntigravityAccountInfo::unavailable());
                };
                value
                    .get("methodId")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err(AntigravityAccountInfo::unavailable()),
        };
        if cached_method.is_none()
            && ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT"]
                .into_iter()
                .any(|key| env_value(key).is_some_and(|value| !value.trim().is_empty()))
        {
            return Err(AntigravityAccountInfo::unavailable());
        }
        cached_method
    };
    let method = method.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if !matches!(method, None | Some("oauth-personal" | "oauth-business")) {
        return Err(AntigravityAccountInfo::unavailable());
    }

    let file_store_only =
        env_value("AGY_CLI_FORCE_FILE_TOKEN_STORAGE").is_some_and(|value| value == "1");
    let keyring = if file_store_only { Ok(None) } else { read_keyring() };
    let bytes = match keyring {
        Ok(Some(bytes)) => bytes,
        fallback => match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && fallback.is_ok() => {
                return Err(AntigravityAccountInfo::status(AccountStatus::SignedOut));
            }
            Err(_) => return Err(AntigravityAccountInfo::unavailable()),
        },
    };
    let info = display_identity(&bytes, method).ok_or_else(AntigravityAccountInfo::unavailable)?;
    Ok(AccountSnapshot {
        identity: Sha256::digest(&bytes).into(),
        modified: std::fs::metadata(&path).and_then(|file| file.modified()).ok(),
        path,
        info,
    })
}

// agy 使用 go-keyring 的 gemini / antigravity 档案，Windows 的目标名带冒号。
#[cfg(feature = "tauri-runtime")]
fn read_keyring() -> Result<Option<Vec<u8>>, ()> {
    #[cfg(windows)]
    let entry = keyring::Entry::new_with_target("gemini:antigravity", "gemini", "antigravity");
    #[cfg(not(windows))]
    let entry = keyring::Entry::new("gemini", "antigravity");

    match entry.and_then(|entry| entry.get_secret()) {
        Ok(bytes) => match bytes.strip_prefix(b"go-keyring-base64:") {
            Some(encoded) => {
                use base64::engine::general_purpose::STANDARD;
                STANDARD.decode(encoded).map(Some).map_err(|_| ())
            }
            None => Ok(Some(bytes)),
        },
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(()),
    }
}

#[cfg(not(feature = "tauri-runtime"))]
fn read_keyring() -> Result<Option<Vec<u8>>, ()> {
    Err(())
}

fn display_identity(bytes: &[u8], method: Option<&str>) -> Option<AntigravityAccountInfo> {
    let login: LocalAccountInfo = serde_json::from_slice(bytes).ok()?;
    if !login.token.is_some_and(|token| {
        nonempty(token.access_token).is_some() || nonempty(token.refresh_token).is_some()
    }) {
        return None;
    }
    let profile_auth = login.auth_method.as_deref();
    // 企业登录必须能与文件中的认证类型对应，避免显示遗留的个人账号。
    if (method == Some("oauth-business") && profile_auth != Some("enterprise"))
        || (method == Some("oauth-personal") && profile_auth == Some("enterprise"))
        || profile_auth.is_some_and(|method| !matches!(method, "consumer" | "enterprise"))
    {
        return None;
    }

    let (name, claim_email) = login
        .id_token
        .as_deref()
        .and_then(parse_identity)
        .map(|claims| (nonempty(claims.name), nonempty(claims.email)))
        .unwrap_or_default();
    if let (Some(email), Some(claim_email)) = (&login.id_token_email, &claim_email) {
        if !email.trim().is_empty() && !email.trim().eq_ignore_ascii_case(claim_email.trim()) {
            return None;
        }
    }
    let email = nonempty(login.id_token_email).or(claim_email);
    Some(AntigravityAccountInfo {
        status: AccountStatus::SignedIn,
        name,
        email,
        quotas: None,
    })
}

/// 桌面与独立 Web 服务各启动一次。只在启动时解析设置中的 Gemini 根目录。
pub async fn watch(manager: ConnectionManager, db: AppDatabase, data_dir: PathBuf) {
    let Ok(env) = crate::commands::acp::build_session_runtime_env(
        &db,
        AgentType::Antigravity,
        None,
        &data_dir,
    )
    .await
    else {
        return;
    };
    let Some(path) = std::env::current_dir()
        .ok()
        .and_then(|cwd| account_path(&env, &cwd))
    else {
        return;
    };
    watch_path(path, |path, digest| {
        let manager = manager.clone_ref();
        async move {
            let count = manager.refresh_antigravity_account(&path, digest).await;
            if count != 0 {
                tracing::info!(count, "[ACP][Antigravity] 账号已变化");
            }
        }
    })
    .await;
}

async fn watch_path<F, Fut>(path: PathBuf, mut refresh: F)
where
    F: FnMut(PathBuf, AccountDigest) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let Some(dir) = path.parent() else { return };
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    let watched_path = path.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        if let Ok(event) = result {
            if !matches!(event.kind, notify::EventKind::Access(_))
                && event.paths.iter().any(|p| p == &watched_path)
            {
                let _ = tx.try_send(());
            }
        }
    });
    if watcher.is_err() {
        tracing::warn!("[ACP][Antigravity] 文件监听不可用，将定期检查登录文件");
    }
    let mut watching = false;
    let mut periodic = tokio::time::interval(RECHECK);
    let mut deadline = None;
    loop {
        tokio::select! {
            Some(()) = rx.recv() => {
                deadline = Some(tokio::time::Instant::now() + DEBOUNCE);
                continue;
            }
            _ = periodic.tick() => {
                if let Ok(watcher) = &mut watcher {
                    if watching && !dir.is_dir() {
                        let _ = watcher.unwatch(dir);
                        watching = false;
                    }
                    if !watching && dir.is_dir() {
                        watching = watcher.watch(dir, RecursiveMode::NonRecursive).is_ok();
                    }
                }
                // 补查首次创建、目录替换和连接刚启动时可能错过的事件。
                deadline.get_or_insert_with(|| tokio::time::Instant::now() + DEBOUNCE);
                continue;
            }
            _ = async {
                match deadline {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            } => deadline = None,
        }
        if let Some(digest) = read_account(&path) {
            refresh(path.clone(), digest).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_account_info_filters_non_oauth_and_malformed_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let mut env = BTreeMap::from([
            ("GEMINI_HOME".into(), "profile".into()),
            ("AGY_AUTH_METHOD".into(), "oauth-personal".into()),
            ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "1".into()),
        ]);
        let path = account_path(&env, dir.path()).unwrap();
        let info = |env: &BTreeMap<String, String>| {
            serde_json::to_value(account_info(env, dir.path())).unwrap()
        };
        let unavailable = serde_json::json!({"status": "unavailable"});
        assert_eq!(info(&env), serde_json::json!({"status": "signedOut"}));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"{").unwrap();
        assert_eq!(info(&env), unavailable);
        std::fs::write(&path, br#"{"id_token_email":"stale@example.test"}"#).unwrap();
        assert_eq!(info(&env), unavailable);

        let claims = serde_json::json!({
            "sub": "fixture",
            "name": "Fixture Name",
            "email": "fixture@example.test",
        });
        let jwt = format!("header.{}.signature", URL_SAFE_NO_PAD.encode(claims.to_string()));
        std::fs::write(
            &path,
            serde_json::json!({
                "auth_method": "consumer",
                "id_token": jwt,
                "token": {"refresh_token": "fixture"},
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            info(&env),
            serde_json::json!({
                "status": "signedIn",
                "name": "Fixture Name",
                "email": "fixture@example.test",
            })
        );
        for method in ["gemini-api-key", "agent-platform", "oauth-business"] {
            env.insert("AGY_AUTH_METHOD".into(), method.into());
            assert_eq!(info(&env), unavailable);
        }
        env.insert("AGY_AUTH_METHOD".into(), "oauth-personal".into());
        env.insert("AGY_LLM_GATEWAY_URL".into(), "https://gateway.example.test".into());
        assert_eq!(info(&env), unavailable);
        env.remove("AGY_LLM_GATEWAY_URL");
        env.remove("AGY_AUTH_METHOD");
        let cache = path.with_file_name("cache");
        std::fs::create_dir(&cache).unwrap();
        std::fs::write(cache.join("acp-auth-state.json"), br#"{"methodId":"gemini-api-key"}"#)
            .unwrap();
        assert_eq!(info(&env), unavailable);
    }

    fn credentials(sub: &str, access: &str, refresh: &str) -> Vec<u8> {
        let claims = serde_json::json!({ "sub": sub, "email": "same@example.test" });
        let jwt = format!("header.{}.signature", URL_SAFE_NO_PAD.encode(claims.to_string()));
        serde_json::to_vec(&serde_json::json!({
            "id_token": jwt,
            "token": { "access_token": access, "expiry": access, "refresh_token": refresh },
        }))
        .unwrap()
    }

    #[test]
    fn antigravity_account_uses_the_launch_root_and_stable_identity() {
        let dir = tempfile::tempdir().unwrap();
        let env = BTreeMap::from([("GEMINI_HOME".into(), "profile".into())]);
        let path = account_path(&env, dir.path()).unwrap();
        assert_eq!(path, dir.path().join("profile/antigravity-cli").join(TOKEN_FILE));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        assert!(read_account(&path).is_none());
        std::fs::write(&path, credentials("A", "old", "one")).unwrap();
        let a = read_account(&path).unwrap();
        std::fs::write(&path, credentials("A", "new", "two")).unwrap();
        assert_eq!(read_account(&path), Some(a));
        std::fs::write(&path, credentials("B", "new", "two")).unwrap();
        assert_ne!(read_account(&path).unwrap(), a);
        std::fs::write(&path, credentials("", "email-first", "one")).unwrap();
        let email = read_account(&path).unwrap();
        std::fs::write(&path, credentials("", "email-again", "two")).unwrap();
        assert_eq!(read_account(&path), Some(email));
        std::fs::write(&path, br#"{"token":{"refresh_token":"fake"}}"#).unwrap();
        let fallback = read_account(&path).unwrap();
        std::fs::write(&path, br#"{"token":{"refresh_token":"different"}}"#).unwrap();
        assert_ne!(read_account(&path).unwrap(), fallback);
        for data in [b"{".as_slice(), b"{}", b"", br#"{"token":{"refresh_token":" "}}"#] {
            std::fs::write(&path, data).unwrap();
            assert!(read_account(&path).is_none());
        }
    }

    #[tokio::test]
    async fn antigravity_account_watcher_debounces_atomic_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TOKEN_FILE);
        let temp = dir.path().join("token.tmp");
        std::fs::write(&path, credentials("A", "one", "r")).unwrap();
        let mut account = LaunchAccount::new(path.clone());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let watcher = tokio::spawn(watch_path(path.clone(), move |_, digest| {
            if let Some(stale) = account.observe(digest) {
                let _ = tx.send(stale);
            }
            std::future::ready(())
        }));
        tokio::time::sleep(Duration::from_millis(100)).await;
        std::fs::write(&path, b"{").unwrap();
        std::fs::write(&temp, credentials("B", "two", "r")).unwrap();
        std::fs::rename(&temp, &path).unwrap();
        std::fs::write(&temp, credentials("C", "three", "r")).unwrap();
        std::fs::rename(&temp, &path).unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap(),
            Some(true),
        );
        std::fs::write(&temp, credentials("C", "four", "r")).unwrap();
        std::fs::rename(&temp, &path).unwrap();
        assert!(tokio::time::timeout(DEBOUNCE * 2, rx.recv()).await.is_err());
        std::fs::write(&temp, credentials("A", "five", "r")).unwrap();
        std::fs::rename(&temp, &path).unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap(),
            Some(false),
        );
        watcher.abort();
        assert!(watcher.await.unwrap_err().is_cancelled());
    }
}
