//! 仅从 agy 的本地登录文件检测切号。后台访问系统钥匙串会反复触发授权弹窗。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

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

fn login_file(env: &BTreeMap<String, String>, cwd: &Path) -> Option<PathBuf> {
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
    let path = root.join("antigravity-cli").join(TOKEN_FILE);
    (path.is_file() || value("AGY_CLI_FORCE_FILE_TOKEN_STORAGE").as_deref() == Some("1"))
        .then_some(path)
}

fn read_json(path: &Path) -> serde_json::Value {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn identity(bytes: &[u8]) -> Option<Fingerprint> {
    let login: Login = serde_json::from_slice(bytes).ok()?;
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
    let (tag, value) = nonempty(claims.as_ref().and_then(|claims| claims.sub.as_deref()))
        .map(|subject| ("subject", subject))
        .or_else(|| email.map(|email| ("email", email)))?;
    let mut hash = Sha256::new();
    hash.update(tag);
    hash.update([0]);
    hash.update(value.as_bytes());
    Some(hash.finalize().into())
}

async fn current(path: &Path) -> Option<Fingerprint> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || identity(&std::fs::read(path).ok()?))
        .await
        .ok()?
}

pub(crate) struct LaunchAccount {
    path: PathBuf,
    launch: Option<Fingerprint>,
}

impl LaunchAccount {
    pub(crate) async fn capture(env: &BTreeMap<String, String>, cwd: &Path) -> Option<Self> {
        let path = login_file(env, cwd)?;
        let launch = current(&path).await;
        Some(Self { path, launch })
    }

    pub(crate) async fn watch(mut self, state: &Arc<RwLock<SessionState>>, emitter: &EventEmitter) {
        let mut tick = tokio::time::interval(RECHECK);
        loop {
            tick.tick().await;
            let Some(identity) = current(&self.path).await else {
                continue;
            };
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
    async fn no_file_or_non_oauth_launch_does_not_start_an_account_watcher() {
        let fixture = tempfile::tempdir().unwrap();
        let mut env = BTreeMap::from([
            ("GEMINI_HOME".into(), "separate".into()),
            ("AGY_AUTH_METHOD".into(), "oauth-personal".into()),
            ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "".into()),
        ]);
        assert!(LaunchAccount::capture(&env, fixture.path()).await.is_none());
        let dir = fixture.path().join("separate/antigravity-cli");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(TOKEN_FILE), credentials("a", "first")).unwrap();
        assert!(LaunchAccount::capture(&env, fixture.path()).await.is_some());
        env.insert("AGY_AUTH_METHOD".into(), "gemini-api-key".into());
        assert!(LaunchAccount::capture(&env, fixture.path()).await.is_none());
        env.insert("AGY_AUTH_METHOD".into(), "oauth-personal".into());
        env.insert("AGY_LLM_GATEWAY_URL".into(), "https://example.test".into());
        assert!(LaunchAccount::capture(&env, fixture.path()).await.is_none());
    }

    #[test]
    fn token_rotation_is_not_an_account_switch() {
        let first = identity(&credentials("a", "first")).unwrap();
        assert_eq!(Some(first), identity(&credentials("a", "second")));
        assert_ne!(first, identity(&credentials("b", "second")).unwrap());
        assert!(identity(br#"{"token":{"refresh_token":"rotated"}}"#).is_none());
        assert!(identity(b"{").is_none());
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
}
