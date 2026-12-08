//! 通过 Antigravity CLI 的只读命令获取模型额度。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use semver::Version;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use super::antigravity_account::{read_account, AccountDigest};
use crate::models::AgentType;

const QUERY_TIMEOUT: Duration = Duration::from_secs(10);
const QUOTA_TTL: Duration = Duration::from_secs(60);
const RETRY_TTL: Duration = Duration::from_secs(15);

struct CachedUsage {
    profile: PathBuf,
    account: AccountDigest,
    expires_at: Instant,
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

pub(super) async fn for_account(
    runtime_env: &BTreeMap<String, String>,
    cwd: &Path,
    profile: &Path,
    account: AccountDigest,
) -> Option<Vec<AntigravityQuota>> {
    let mut cache = USAGE.lock().await;
    if read_account(profile) != Some(account) {
        return None;
    }
    if let Some(saved) = cache.as_ref().filter(|saved| {
        saved.profile == profile && saved.account == account && saved.expires_at > Instant::now()
    }) {
        return saved.quotas.clone();
    }

    let gemini_home = profile.parent()?.parent()?;
    let quotas = query(runtime_env, cwd, gemini_home).await;
    if read_account(profile) != Some(account) {
        return None;
    }
    *cache = Some(CachedUsage {
        profile: profile.to_owned(),
        account,
        expires_at: Instant::now() + if quotas.is_some() { QUOTA_TTL } else { RETRY_TTL },
        quotas: quotas.clone(),
    });
    quotas
}

async fn query(
    runtime_env: &BTreeMap<String, String>,
    cwd: &Path,
    gemini_home: &Path,
) -> Option<Vec<AntigravityQuota>> {
    let binary = crate::commands::acp::resolve_launchable_binary_for(AgentType::Antigravity, "agy")
        .ok()??;
    let mut command = crate::process::tokio_command(&binary);
    command
        .current_dir(cwd)
        .arg("--version")
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let version = tokio::time::timeout(Duration::from_secs(2), command.output())
        .await
        .ok()?
        .ok()?;
    if !version.status.success() {
        return None;
    }
    let version = Version::parse(std::str::from_utf8(&version.stdout).ok()?.trim()).ok()?;

    let mut command = crate::process::tokio_command(&binary);
    if version >= Version::new(1, 5, 22) {
        command.args(["usage", "--json"]);
    } else if version >= Version::new(1, 1, 11) {
        // 从 1.1.11 起，CLI 在打印模式中把 /usage 作为内置命令处理。
        command.args(["-p", "/usage", "--output-format", "json"]);
    } else {
        return None;
    }
    command
        .current_dir(cwd)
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
