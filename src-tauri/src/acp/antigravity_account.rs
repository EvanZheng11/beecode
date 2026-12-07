use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use notify::{RecursiveMode, Watcher};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::connection::{
    antigravity_gateway_bound, resolve_antigravity_launch_gemini_home,
};
use super::manager::ConnectionManager;
use crate::db::AppDatabase;
use crate::models::AgentType;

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
}

pub(crate) fn read_account(path: &Path) -> Option<AccountDigest> {
    let login: Login = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let identity = login.id_token.and_then(|jwt| {
        let mut parts = jwt.split('.');
        let payload = parts.nth(1)?;
        parts.next()?;
        if parts.next().is_some() {
            return None;
        }
        serde_json::from_slice::<Identity>(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()
    });
    let nonempty = |value: Option<String>| value.filter(|text| !text.trim().is_empty());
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
