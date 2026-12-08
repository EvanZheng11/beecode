//! 通过 Antigravity CLI 的只读命令获取模型额度。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use super::antigravity_account::AccountDigest;

const QUERY_TIMEOUT: Duration = Duration::from_secs(10);

struct CachedUsage {
    profile: PathBuf,
    account: AccountDigest,
    quotas: Option<Vec<AntigravityQuota>>,
}

static USAGE: Mutex<Option<CachedUsage>> = Mutex::const_new(None);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AntigravityQuota {
    label: String,
    remaining_fraction: Option<f64>,
    remaining_amount: Option<f64>,
    reset_at: Option<String>,
}

#[derive(Deserialize)]
struct UsageResponse {
    status: String,
    num_turns: usize,
    command: UsageCommand,
}

#[derive(Deserialize)]
struct UsageCommand {
    name: String,
    data: UsageData,
}

#[derive(Deserialize)]
struct UsageData {
    groups: Vec<UsageGroup>,
}

#[derive(Deserialize)]
struct UsageGroup {
    name: String,
    buckets: Vec<UsageBucket>,
}

#[derive(Deserialize)]
struct UsageBucket {
    name: String,
    remaining_fraction: Option<f64>,
    remaining_amount: Option<f64>,
    reset_time: Option<String>,
}

fn parse_usage(bytes: &[u8]) -> Option<Vec<AntigravityQuota>> {
    let response: UsageResponse = serde_json::from_slice(bytes).ok()?;
    if response.status != "SUCCESS" || response.num_turns != 0 || response.command.name != "usage" {
        return None;
    }

    let quotas: Vec<_> = response
        .command
        .data
        .groups
        .into_iter()
        .flat_map(|group| {
            group.buckets.into_iter().map(move |bucket| AntigravityQuota {
                label: format!("{} · {}", group.name, bucket.name),
                remaining_fraction: bucket
                    .remaining_fraction
                    .filter(|value| (0.0..=1.0).contains(value)),
                remaining_amount: bucket.remaining_amount,
                reset_at: bucket.reset_time,
            })
        })
        .collect();
    (!quotas.is_empty()).then_some(quotas)
}

pub(super) async fn cached(
    profile: &Path,
    account: AccountDigest,
) -> Option<Vec<AntigravityQuota>> {
    USAGE
        .lock()
        .await
        .as_ref()
        .filter(|saved| saved.profile == profile && saved.account == account)
        .and_then(|saved| saved.quotas.clone())
}

pub(super) async fn store(
    profile: PathBuf,
    account: AccountDigest,
    quotas: Option<Vec<AntigravityQuota>>,
) {
    *USAGE.lock().await = Some(CachedUsage {
        profile,
        account,
        quotas,
    });
}

pub(super) async fn query(
    runtime_env: &BTreeMap<String, String>,
    gemini_home: &Path,
) -> Option<Vec<AntigravityQuota>> {
    static QUERY: Mutex<()> = Mutex::const_new(());
    let _gate = QUERY.try_lock().ok()?;
    let binary = super::antigravity_login::resolve_cli().ok()?;
    let mut command = crate::process::tokio_command(&binary);
    // 独立子命令由 agy 自己打开凭据。老版本缺少该命令时保留账号信息。
    let workdir = tempfile::tempdir().ok()?;
    command
        .args(["usage", "--json"])
        .current_dir(workdir.path())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for (key, value) in super::connection::antigravity_launch_env(runtime_env) {
        if value.is_empty() {
            command.env_remove(key);
        } else {
            command.env(key, value);
        }
    }
    command.env("GEMINI_HOME", gemini_home);
    crate::appimage_env::restore_tokio(&mut command);
    let output = tokio::time::timeout(QUERY_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_usage(&output.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_quota_buckets_and_preserves_zero() {
        let quotas = parse_usage(
            br#"{
            "status":"SUCCESS","num_turns":0,
            "command":{"name":"usage","data":{"groups":[{"name":"Gemini",
                "buckets":[
                    {"name":"Weekly","remaining_fraction":0,"reset_time":"2026-12-09T12:00:00Z"},
                    {"name":"Credits","remaining_amount":5},
                    {"name":"Unavailable"}
                ]
            }]}}
        }"#,
        )
        .unwrap();
        assert_eq!(quotas[0].label, "Gemini · Weekly");
        assert_eq!(quotas[0].remaining_fraction, Some(0.0));
        assert_eq!(quotas[0].reset_at.as_deref(), Some("2026-12-09T12:00:00Z"));
        assert_eq!(quotas[1].remaining_amount, Some(5.0));
        assert_eq!(quotas[2].remaining_fraction, None);
    }

    #[test]
    fn rejects_model_responses_and_unavailable_quotas() {
        for response in [
            r#"{"status":"SUCCESS","num_turns":1,"response":"42%"}"#,
            r#"{"status":"ERROR","num_turns":0}"#,
            r#"{"status":"SUCCESS","num_turns":0,"command":{"name":"usage","data":{"groups":[]}}}"#,
        ] {
            assert!(parse_usage(response.as_bytes()).is_none());
        }
    }
}
