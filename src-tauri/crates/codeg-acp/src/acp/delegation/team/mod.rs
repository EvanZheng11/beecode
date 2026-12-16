//! 会话级团队。命令和 MCP 共用同一份记录，只有 UI 能核准方案和变更权限。
#[cfg(test)]
mod acceptance_tests;
mod execution;
mod mail;
mod model;
mod plan;
mod scheduler;
#[cfg(test)]
mod tests;
mod workspace;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use sea_orm::{DatabaseConnection, EntityTrait};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::broker::DelegationBroker;
use crate::db::{entities::conversation, service::app_metadata_service as metadata};
use mail::text;
use model::*;

const SETTINGS: &str = "agent_team.settings.v1";

#[derive(Default)]
pub(super) struct Coordinator {
    // 仅保护短读改写。绝不持锁等待工具、启动进程、网络或用户答复。
    update: tokio::sync::Mutex<()>,
    workers: Mutex<HashSet<String>>,
    admissions: Mutex<HashMap<i32, std::sync::Weak<tokio::sync::Mutex<()>>>>,
}

impl Coordinator {
    // 按主会话串行化用户撤权与首条正文提交；不得持有全局状态锁等待工具。
    async fn admission(&self, cid: i32) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self.admissions.lock().unwrap();
            locks.retain(|_, v| v.strong_count() > 0);
            let lock = locks
                .get(&cid)
                .and_then(std::sync::Weak::upgrade)
                .unwrap_or_else(|| Arc::new(tokio::sync::Mutex::new(())));
            locks.insert(cid, Arc::downgrade(&lock));
            lock
        };
        lock.lock_owned().await
    }
}

// 按主会话和启动目录查找唯一可用的连接，拒绝在多个窗口间猜测。
async fn unique_lead_connection(
    manager: &crate::acp::manager::ConnectionManager,
    cid: i32,
    directory: &str,
) -> Result<String, String> {
    use crate::acp::types::ConnectionStatus;

    let connections = manager.connections.lock().await;
    let mut matches = None;
    for (id, connection) in connections.iter() {
        let state = connection.state.read().await;
        if state.conversation_id == Some(cid)
            && matches!(
                state.status,
                ConnectionStatus::Connected | ConnectionStatus::Prompting
            )
            && crate::acp::manager::launch_dir_matches(state.working_dir.as_deref(), directory)
        {
            if matches.replace(id.clone()).is_some() {
                return Err("原主会话在此目录存在多个活动连接，请关闭重复连接后重试".into());
            }
        }
    }
    matches.ok_or_else(|| "请恢复原主会话及其工作目录后重试".into())
}

pub(super) async fn admit_prompt(
    broker: &DelegationBroker,
    cid: i32,
    connection: &str,
    attempt_id: &str,
    call_id: &str,
) -> Result<tokio::sync::OwnedMutexGuard<()>, String> {
    let admission = broker.teams.admission(cid).await;
    let _guard = broker.teams.update.lock().await;
    let db = db(broker)?;
    let mut session: Session = read(db, &session_key(cid)).await?;
    let r = session.run.as_mut().ok_or("无活动团队")?;
    let a = r
        .attempts
        .iter_mut()
        .find(|a| a.id == attempt_id)
        .ok_or("执行编号已失效")?;
    if session.connection != connection
        || r.status != Status::Running
        || a.status != Phase::Starting
        || a.delegation_id.is_some()
        || r.tasks.get(&a.task_id) != Some(&Task::Running)
        || r.next.contains_key(&a.task_id)
        || !broker.config_snapshot().await.enabled
    {
        return Err("用户已撤销本次派工或该执行已提交".into());
    }
    if let Some(manager) = &broker.remote_manager {
        if unique_lead_connection(manager, cid, &session.directory).await? != connection {
            return Err("主连接已变更，请恢复原主会话后重试".into());
        }
    }
    a.delegation_id = Some(call_id.to_owned());
    write(db, &session_key(cid), &session).await?;
    Ok(admission)
}

fn db(broker: &DelegationBroker) -> Result<&DatabaseConnection, String> {
    broker
        .remote_tracker
        .as_ref()
        .map(|t| &t.db.conn)
        .ok_or_else(|| "团队存储尚未就绪".into())
}

fn session_key(cid: i32) -> String {
    format!("agent_team.session.v1.{cid}")
}

async fn read<T: DeserializeOwned + Default>(
    db: &DatabaseConnection,
    key: &str,
) -> Result<T, String> {
    match metadata::get_value(db, key)
        .await
        .map_err(|e| e.to_string())?
    {
        Some(value) => serde_json::from_str(&value).map_err(|e| format!("团队记录损坏：{e}")),
        None => Ok(T::default()),
    }
}

async fn write<T: serde::Serialize>(
    db: &DatabaseConnection,
    key: &str,
    value: &T,
) -> Result<(), String> {
    let data = serde_json::to_string(value).map_err(|e| e.to_string())?;
    metadata::upsert_value(db, key, &data)
        .await
        .map_err(|e| e.to_string())
}

async fn conversation(db: &DatabaseConnection, cid: i32) -> Result<conversation::Model, String> {
    conversation::Entity::find_by_id(cid)
        .one(db)
        .await
        .map_err(|e| e.to_string())?
        .filter(|c| c.deleted_at.is_none())
        .ok_or_else(|| "会话不可用".into())
}

// 主会话开启团队后，实际派工只能由已核准的调度器发起。普通委派保持原路径。
pub async fn allows_ordinary(broker: &DelegationBroker, cid: i32) -> bool {
    let Ok(db) = db(broker) else { return true };
    let Ok(row) = conversation(db, cid).await else {
        return false;
    };
    let Ok(s) = read::<Session>(db, &session_key(row.parent_id.unwrap_or(cid))).await else {
        return false;
    };
    if row.parent_id.is_some() {
        return !s.run.is_some_and(|r| {
            r.attempts.iter().any(|a| {
                a.child_conversation_id == Some(cid)
                    || row.parent_tool_use_id.as_ref() == Some(&a.id)
            })
        });
    }
    !s.enabled
        && !s.run.is_some_and(|r| {
            r.active() || !matches!(r.status, Status::Completed | Status::Canceled)
        })
}

fn parse<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    serde_json::from_value(value.clone()).map_err(|e| format!("团队参数有误：{e}"))
}

async fn plan_for(
    broker: &DelegationBroker,
    input: &Value,
    settings: &Settings,
    existing: Option<&Run>,
) -> Result<Plan, String> {
    let mut plan: Plan = parse(&input["plan"])?;
    let mut snapshots = Vec::new();
    for m in &mut plan.members {
        // 引用只能来自本次解析或本轮已保存的同一成员。
        m.assistant_snapshot_id = None;
        if let Some(uid) = &m.bot {
            if let Some(saved) = existing.and_then(|r| {
                r.plan
                    .members
                    .iter()
                    .chain(r.proposed.iter().flat_map(|p| &p.members))
                    .find(|x| x.id == m.id && x.bot == m.bot && x.assistant_snapshot_id.is_some())
            }) {
                m.assistant_snapshot_id = saved.assistant_snapshot_id.clone();
                m.candidates = saved.candidates.clone();
                continue;
            }
            let (tool, assistant) = broker
                .resolve_bot(uid)
                .await
                .ok_or_else(|| format!("助手 {} 不可用", m.name))?;
            // 保存完整的助手设置。候选附带的探测参数不进入计划和执行。
            m.candidates = settings.candidates.get(uid).cloned().unwrap_or_else(|| {
                vec![Candidate {
                    agent: tool.as_wire().into_owned(),
                    model: None,
                    effort: None,
                    config_values: None,
                }]
            });
            let snapshot_id = id();
            snapshots.push((
                Member::assistant_snapshot_key(&snapshot_id),
                (tool, assistant),
            ));
            m.assistant_snapshot_id = Some(snapshot_id);
        } else if m
            .candidates
            .iter()
            .any(|c| c.config_values.as_ref().is_some_and(|v| !v.is_empty()))
        {
            return Err("临时成员只能指定工具、模型和强度".into());
        }
        for candidate in &mut m.candidates {
            candidate.config_values = None;
        }
    }
    plan.validate(settings)?;
    for (key, assistant) in snapshots {
        write(db(broker)?, &key, &assistant).await?;
    }
    Ok(plan)
}

fn snapshot(s: &Session, settings: &Settings) -> Value {
    let mut value = json!({"enabled":s.enabled,"settings":settings});
    if let Some(run) = &s.run {
        let mut v = json!(run);
        if let Some(obj) = v.as_object_mut() {
            for key in ["next", "held", "history"] {
                obj.remove(key);
            }
        }
        value["run"] = v;
    }
    value
}

async fn save_settings(
    db: &DatabaseConnection,
    input: &Value,
    settings: &Settings,
) -> Result<Value, String> {
    let next: Settings = parse(&input["settings"])?;
    if &next != settings && &parse::<Settings>(&input["previous"])? != settings {
        return Err("其他窗口已修改配置，请刷新".into());
    }
    if !matches!(next.max_parallel, 1 | 2 | 3 | 4 | 6) {
        return Err("不支持的并发上限".into());
    }
    for list in next.candidates.values() {
        validate_candidates(list)?;
    }
    write(db, SETTINGS, &next).await?;
    Ok(snapshot(&Session::default(), &next))
}

fn verify_evidence(run: &Run, input: &Value) -> Result<(), String> {
    let task_id = text(input, "taskId")?;
    let attempt_id = text(input, "attemptId")?;
    let latest = run.attempts.iter().rev().find(|a| a.task_id == task_id);
    if !latest.is_some_and(|a| a.id == attempt_id && a.status == Phase::Completed) {
        return Err("验收对应的执行已变更或尚未完成".into());
    }
    Ok(())
}

/// 桌面和服务器使用相同的会话入口。0 只用于全局设置。
#[codeg_macros::boxed_async]
pub async fn user(broker: &DelegationBroker, input: Value) -> Result<Value, String> {
    let op = text(&input, "op")?;
    let cid: i32 = parse(&input["conversationId"])?;
    let db = db(broker)?;
    let _admission = if matches!(
        op,
        "cancel" | "pause" | "hold" | "switch" | "confirmStopped"
    ) {
        Some(broker.teams.admission(cid).await)
    } else {
        None
    };
    let _guard = broker.teams.update.lock().await;
    let settings: Settings = read(db, SETTINGS).await?;
    if cid == 0 {
        return match op {
            "settings" => save_settings(db, &input, &settings).await,
            "get" => Ok(snapshot(&Session::default(), &settings)),
            _ => Err("请先选择会话".into()),
        };
    }
    let row = conversation(db, cid).await?;
    let key = session_key(cid);
    let mut s: Session = read(db, &key).await?;
    if op == "get" {
        scheduler::attach(broker, cid, &s);
        return Ok(snapshot(&s, &settings));
    }
    let operation = text(&input, "operationId")?;
    if s.operations.contains(operation) {
        return Ok(snapshot(&s, &settings));
    }
    if op == "enable" {
        let enable = parse::<bool>(&input["enabled"])?;
        if enable && (row.parent_id.is_some() || !broker.config_snapshot().await.enabled) {
            return Err("请在主会话操作，并先开启智能体委派".into());
        }
        s.enabled = enable;
    } else {
        let r = s.run.as_mut().ok_or("尚未组队")?;
        if input["runId"] != r.id || input["revision"] != r.revision {
            return Err("团队方案已更新，请核对最新版本".into());
        }
        match op {
            "approve" | "reject" | "pause" | "resume" | "cancel" => r.control(op)?,
            "confirmStopped" => {
                scheduler::confirm_stopped(
                    broker,
                    r,
                    text(&input, "taskId")?,
                    text(&input, "attemptId")?,
                )
                .await?
            }
            "amend" => r.propose(plan_for(broker, &input, &settings, Some(r)).await?)?,
            "accept" | "retry" | "hold" | "release" | "switch" => {
                if op == "accept" {
                    verify_evidence(r, &input)?;
                }
                let switch = if op == "switch" {
                    Some((parse(&input["candidate"])?, input["confirmCross"] == true))
                } else {
                    None
                };
                r.task_action("user", op, text(&input, "taskId")?, switch)?;
                if op == "retry" {
                    let manager = broker.remote_manager.as_ref().ok_or("会话管理器不可用")?;
                    let connection = unique_lead_connection(manager, cid, &s.directory).await?;
                    if s.connection != connection {
                        s.connection = connection;
                        r.record(None, "用户重试时重新绑定主会话");
                    }
                }
            }
            "send" => r.mail("user", &input)?,
            "recall" => r.recall("user", text(&input, "messageId")?)?,
            "verify" | "decide" => r.resolve("user", &input)?,
            _ => return Err("未知团队操作".into()),
        }
        r.settle();
    }
    s.operations.insert(operation.into());
    scheduler::commit(broker, cid, &mut s).await?;
    if matches!(op, "send" | "decide") {
        mail::notify(broker, cid, &s);
    }
    Ok(snapshot(&s, &settings))
}

fn actor_of(s: &Session, row: &conversation::Model, connection: &str) -> Result<String, String> {
    if row.parent_id.is_none() {
        return Ok("lead".into());
    }
    let r = s.run.as_ref().ok_or("未绑定团队")?;
    let a = r
        .attempts
        .iter()
        .find(|a| {
            a.status == Phase::Running
                && a.child_conversation_id == Some(row.id)
                && a.delegation_id.is_some()
                && a.delegation_id == row.delegation_call_id
        })
        .ok_or("不是当前团队的有效执行")?;
    if s.connection == connection
        || r.status == Status::Canceled
        || row.parent_tool_use_id.as_ref() != Some(&a.id)
    {
        return Err("执行已失效".into());
    }
    Ok(a.member_id.clone())
}

/// MCP 的身份只来自 listener 已认证的连接及本地父子会话关系。
pub async fn agent(
    broker: &DelegationBroker,
    connection: &str,
    cid: i32,
    dir: &Path,
    input: Value,
) -> Result<Value, String> {
    if !broker.config_snapshot().await.enabled {
        return Err("委派未开启".into());
    }
    let op = text(&input, "op")?;
    let db = db(broker)?;
    let row = conversation(db, cid).await?;
    let parent = row.parent_id.unwrap_or(cid);
    if parent != cid {
        conversation(db, parent).await?;
    }
    let _guard = broker.teams.update.lock().await;
    let mut s: Session = read(db, &session_key(parent)).await?;
    let actor = actor_of(&s, &row, connection)?;
    let lead = actor == "lead";
    if lead && op == "propose" {
        if !s.enabled {
            return Err("请先在会话中开启团队".into());
        }
        let settings: Settings = read(db, SETTINGS).await?;
        let current = s
            .run
            .as_ref()
            .filter(|r| !matches!(r.status, Status::Canceled | Status::Completed));
        let plan = plan_for(broker, &input, &settings, current).await?;
        if current.is_some() {
            let run = s.run.as_mut().unwrap();
            if run.plan != plan && run.proposed.as_ref() != Some(&plan) {
                run.propose(plan)?;
            }
        } else {
            if let Some(old) = &s.run {
                if old.active() {
                    return Err("请先核实上轮执行是否已停止".into());
                }
                write(db, &format!("agent_team.archive.{parent}.{}", old.id), old).await?;
            }
            s.operations.clear();
            s.agent_accept_receipts.clear();
            s.run = Some(Run::new(plan, settings));
            s.directory = dir.to_str().ok_or("工作路径无效")?.to_owned();
            s.connection = connection.to_string();
        }
    }
    let r = s.run.as_mut().ok_or("尚未组队")?;
    let acceptance_id = if lead && op == "accept" {
        if input["runId"] != r.id {
            return Err("团队轮次已变更，请重新核对证据".into());
        }
        let operation_id = text(&input, "operationId")?;
        if let Some((request, result)) = s.agent_accept_receipts.get(operation_id) {
            return if request == &input {
                Ok(result.clone())
            } else {
                Err("operationId 已用于其他验收请求".into())
            };
        }
        if input["revision"] != r.revision {
            return Err("团队方案已更新，请重新核对证据".into());
        }
        verify_evidence(r, &input)?;
        Some(operation_id.to_owned())
    } else {
        None
    };
    // 主连接重建后，仅由同一会话和目录重新认领。已派出的执行继续绑定原连接。
    let rebound = lead
        && s.connection != connection
        && !r.active()
        && Path::new(&s.directory) == dir
        && match broker.remote_manager.as_ref() {
            Some(manager) => unique_lead_connection(manager, parent, &s.directory)
                .await
                .is_ok_and(|id| id == connection),
            None => false,
        };
    if rebound {
        s.connection = connection.to_owned();
        r.record(None, "主会话重新连接");
    }
    let result = match op {
        "status" | "propose" if lead => {
            json!({"runId":r.id,"revision":r.revision,"status":r.status,"plan":r.plan,"tasks":r.tasks,"attempts":r.attempts,"disputes":r.disputes,"pendingApproval":r.status==Status::Pending||r.proposed.is_some()})
        }
        "status" => {
            json!({"memberId":actor,"status":r.status,"members":r.plan.members.iter().map(|m|json!({"id":m.id,"name":m.name})).collect::<Vec<_>>() })
        }
        "inbox" => r.inbox(&actor),
        "send" => {
            r.mail(&actor, &input)?;
            json!({"messageId":r.messages.last().unwrap().id})
        }
        "recall" => {
            r.recall(&actor, text(&input, "messageId")?)?;
            json!({"recalled":true})
        }
        "accept" if lead => {
            r.task_action(&actor, op, text(&input, "taskId")?, None)?;
            json!({"accepted":true})
        }
        "dispute" => {
            r.dispute(&actor, &input)?;
            json!({"disputeId":r.disputes.last().unwrap().id})
        }
        "decide" if lead => {
            r.resolve(&actor, &input)?;
            json!({"decided":true})
        }
        _ => return Err("当前成员不能执行此操作".into()),
    };
    if op == "status" && lead && !rebound {
        scheduler::attach(broker, parent, &s);
        return Ok(result);
    }
    if op != "status" || rebound {
        r.settle();
        if let Some(operation_id) = acceptance_id {
            // 回执和状态一起落盘。重放时直接返回回执，不再次调度。
            s.agent_accept_receipts
                .insert(operation_id, (input.clone(), result.clone()));
        }
        scheduler::commit(broker, parent, &mut s).await?;
        if matches!(op, "send" | "decide") {
            mail::notify(broker, parent, &s);
        }
    }
    Ok(result)
}
