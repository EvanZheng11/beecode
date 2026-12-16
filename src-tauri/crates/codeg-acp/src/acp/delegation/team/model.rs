use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::models::AgentType;

pub(super) fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub(super) fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Candidate {
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_values: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Fallback {
    Off,
    Same,
    Cross,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Settings {
    pub max_parallel: usize,
    pub fallback: Fallback,
    pub allow_temp: bool,
    pub strict_effort: bool,
    pub candidates: BTreeMap<String, Vec<Candidate>>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            max_parallel: 3,
            fallback: Fallback::Same,
            allow_temp: true,
            strict_effort: false,
            candidates: BTreeMap::new(),
        }
    }
}

pub(super) fn validate_candidates(list: &[Candidate]) -> Result<(), String> {
    if !(1..=3).contains(&list.len()) {
        return Err("每名成员需配置 1 至 3 组候选".into());
    }
    for (i, c) in list.iter().enumerate() {
        if AgentType::from_wire(&c.agent).is_none()
            || list[..i].contains(c)
            || [&c.model, &c.effort]
                .into_iter()
                .flatten()
                .any(|v| v.trim().is_empty() || v.len() > 512)
        {
            return Err("工具、模型或强度无效，或存在重复候选".into());
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Member {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    #[serde(default, serialize_with = "Member::serialize_candidates")]
    pub candidates: Vec<Candidate>,
    // 方案会返回给 MCP，此处只保存服务端生成的引用。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_snapshot_id: Option<String>,
}

impl Member {
    fn serialize_candidates<S: serde::Serializer>(
        candidates: &[Candidate],
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        // 旧方案可能曾把完整助手配置存成候选，返回方案时也只输出模型和强度。
        let candidates: Vec<_> = candidates
            .iter()
            .cloned()
            .map(|mut candidate| {
                candidate.config_values = None;
                candidate
            })
            .collect();
        candidates.serialize(serializer)
    }

    pub(super) fn assistant_snapshot_key(snapshot_id: &str) -> String {
        format!("agent_team.assistant_snapshot.v1.{snapshot_id}")
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub(super) enum Access {
    #[default]
    Read,
    Write,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Work {
    pub id: String,
    pub member_id: String,
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub access: Access,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Plan {
    pub goal: String,
    pub members: Vec<Member>,
    pub tasks: Vec<Work>,
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && !matches!(
            key,
            "all" | "lead" | "user" | "__proto__" | "constructor" | "prototype"
        )
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

impl Plan {
    pub fn validate(&self, settings: &Settings) -> Result<(), String> {
        if self.goal.trim().is_empty()
            || !(1..=32).contains(&self.members.len())
            || !(1..=128).contains(&self.tasks.len())
        {
            return Err("请提供目标、1 至 32 名队友和 1 至 128 项任务".into());
        }
        let mut members = BTreeSet::new();
        for m in &self.members {
            if !valid_key(&m.id)
                || !members.insert(&m.id)
                || m.name.trim().is_empty()
                || m.name.len() > 128
            {
                return Err("成员名称为空、编号无效或重复".into());
            }
            if m.bot.is_none() && !settings.allow_temp {
                return Err("已禁用临时成员".into());
            }
            validate_candidates(&m.candidates)?;
        }
        let mut ids = BTreeSet::new();
        for t in &self.tasks {
            if !valid_key(&t.id)
                || !ids.insert(&t.id)
                || !members.contains(&t.member_id)
                || t.title.trim().is_empty()
                || t.prompt.trim().is_empty()
            {
                return Err(format!("任务 {} 的编号、负责人、标题或指令无效", t.id));
            }
        }
        let mut resolved = BTreeSet::new();
        while resolved.len() < ids.len() {
            let before = resolved.len();
            for t in &self.tasks {
                if t.depends_on.iter().all(|d| resolved.contains(d)) {
                    resolved.insert(&t.id);
                }
            }
            if before == resolved.len() {
                return Err(format!(
                    "依赖不存在或有环：{:?}",
                    ids.difference(&resolved).collect::<Vec<_>>()
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Status {
    Pending,
    Running,
    Pausing,
    Paused,
    Canceled,
    Completed,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Task {
    Waiting,
    Running,
    Review,
    Accepted,
    Blocked,
    Held,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Phase {
    Starting,
    Running,
    Completed,
    Failed,
    Canceled,
    Uncertain,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Attempt {
    pub id: String,
    pub task_id: String,
    pub member_id: String,
    pub candidate: usize,
    pub status: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_conversation_id: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub working_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual: Option<Candidate>,
}

impl Attempt {
    pub fn active(&self) -> bool {
        matches!(
            self.status,
            Phase::Starting | Phase::Running | Phase::Uncertain
        )
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Receipt {
    Queued,
    Delivered,
    Recalled,
    Replied,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Message {
    pub id: String,
    pub from: String,
    pub to: String,
    pub body: String,
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispute_id: Option<String>,
    pub receipts: BTreeMap<String, Receipt>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Dispute {
    pub id: String,
    pub task_id: String,
    pub a: String,
    pub b: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Event {
    pub seq: usize,
    pub at: i64,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Run {
    pub id: String,
    pub revision: usize,
    pub status: Status,
    pub plan: Plan,
    pub settings: Settings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposed: Option<Plan>,
    pub tasks: BTreeMap<String, Task>,
    pub attempts: Vec<Attempt>,
    pub messages: Vec<Message>,
    pub disputes: Vec<Dispute>,
    pub events: Vec<Event>,
    pub next: BTreeMap<String, usize>,
    pub held: BTreeMap<String, Task>,
    pub history: Vec<Plan>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Session {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<Run>,
    pub operations: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_accept_receipts: BTreeMap<String, (serde_json::Value, serde_json::Value)>,
    pub connection: String,
    pub directory: String,
}
