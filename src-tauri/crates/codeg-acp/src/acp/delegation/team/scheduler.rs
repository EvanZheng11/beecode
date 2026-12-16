use sea_orm::{ColumnTrait, QueryFilter};
use std::time::Duration;

use super::*;
use crate::acp::delegation::{
    broker::StatusWait,
    types::{DelegationTaskReport, TaskStatus},
};

pub(super) async fn commit(
    broker: &DelegationBroker,
    cid: i32,
    s: &mut Session,
) -> Result<(), String> {
    let ready = s.run.as_mut().map(Run::reserve).unwrap_or_default();
    write(db(broker)?, &session_key(cid), s).await?;
    for a in ready {
        spawn(broker, cid, s, a, true);
    }
    Ok(())
}

// 重新打开只恢复已有任务的观察，不重放启动请求。
pub(super) fn attach(broker: &DelegationBroker, cid: i32, s: &Session) {
    if let Some(r) = &s.run {
        for a in r.attempts.iter().filter(|a| a.active()) {
            spawn(broker, cid, s, a.clone(), false);
        }
    }
}

struct Lease(Arc<Coordinator>, String);
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.workers.lock().unwrap().remove(&self.1);
    }
}

fn spawn(broker: &DelegationBroker, cid: i32, s: &Session, a: Attempt, launch: bool) {
    if !broker.teams.workers.lock().unwrap().insert(a.id.clone()) {
        return;
    }
    let lease = Lease(broker.teams.clone(), a.id.clone());
    let broker = broker.clone();
    let connection = s.connection.clone();
    tokio::spawn(async move {
        let _lease = lease;
        if let Err(error) = drive(&broker, cid, &connection, a, launch).await {
            tracing::warn!(target:"codeg_lib::acp::delegation::team",conversation_id=cid,%error,"团队执行需要核实");
        }
    });
}

fn prompt(r: &Run, work: &Work) -> String {
    let mut data = json!({
        "goal":r.plan.goal,
        "task":work,
        "memberId":work.member_id,
        "members":r.plan.members.iter().map(|m|json!({"id":m.id,"name":m.name})).collect::<Vec<_>>()
    });
    for key in &work.depends_on {
        if let Some(a) = r
            .attempts
            .iter()
            .rev()
            .find(|a| &a.task_id == key && a.status == Phase::Completed)
        {
            data["evidence"][key] =
                json!({"attemptId":a.id,"result":a.result,"workingDir":a.working_dir});
        }
    }
    if let Some(a) = r
        .attempts
        .iter()
        .rev()
        .find(|a| a.task_id == work.id && a.member_id == work.member_id && !a.active())
    {
        data["previous"] = json!({"attemptId":a.id,"status":a.status,"workingDir":a.working_dir,
            "summary":a.result.as_deref().map(|v|v.chars().take(2000).collect::<String>())});
    }
    data["decisions"] = json!(r
        .disputes
        .iter()
        .filter(|d| d.task_id == work.id)
        .filter_map(|d| d.decision.as_ref())
        .collect::<Vec<_>>());
    format!("你是当前 BeeCode 团队的队友。只执行分配给你的任务，不另行派工。先调用 agent_team(op=inbox)，每个检查点及交付前再收信；用 agent_team(op=send,to=成员编号,body=内容,replyTo=原消息编号) 直接回复。主智能体编号 lead，用户 user，广播 all。争议用 op=dispute。保留证据，不重复已完成的操作。\n{data}")
}

async fn start(
    broker: &DelegationBroker,
    cid: i32,
    conn: &str,
    a: &mut Attempt,
) -> Result<DelegationTaskReport, String> {
    let db = db(broker)?;
    let s: Session = read(db, &session_key(cid)).await?;
    let r = s.run.as_ref().ok_or("团队已结束")?;
    let work = r
        .plan
        .tasks
        .iter()
        .find(|t| t.id == a.task_id)
        .ok_or("任务不存在")?;
    let member = r
        .plan
        .members
        .iter()
        .find(|m| m.id == a.member_id)
        .ok_or("成员不存在")?;
    let candidate = member.candidates.get(a.candidate).ok_or("候选不可用")?;
    let manager = broker.remote_manager.as_ref().ok_or("会话管理器不可用")?;
    let state = manager
        .get_state(conn)
        .await
        .ok_or("主会话已断开，请恢复后重试")?;
    let same_session = {
        let state = state.read().await;
        state.conversation_id == Some(cid)
            && crate::acp::manager::launch_dir_matches(state.working_dir.as_deref(), &s.directory)
    };
    if !same_session || !broker.config_snapshot().await.enabled {
        return Err("主会话已切换或已关闭委派".into());
    }
    let root = Path::new(&s.directory);
    if !root.is_absolute() {
        return Err("项目目录无效".into());
    }
    let directory = match work.access {
        Access::Read => root.to_owned(),
        Access::Write => workspace::prepare(root, &a.id).await?,
    };
    let dir = directory.to_str().ok_or("工作目录不是有效 UTF-8")?;
    a.working_dir = Some(dir.to_owned());
    {
        let _guard = broker.teams.update.lock().await;
        let mut current: Session = read(db, &session_key(cid)).await?;
        let run = current.run.as_mut().ok_or("运行已取消")?;
        if run.status != Status::Running
            || run.tasks.get(&a.task_id) != Some(&Task::Running)
            || run.id != r.id
        {
            return Err("启动前已暂停或撤销派工".into());
        }
        let saved = run
            .attempts
            .iter_mut()
            .find(|x| x.id == a.id)
            .ok_or("预留已撤销")?;
        saved.working_dir = a.working_dir.clone();
        write(db, &session_key(cid), &current).await?;
    }
    execution::launch(
        broker,
        conn,
        cid,
        dir,
        &a.id,
        member,
        candidate,
        prompt(r, work),
        r.settings.strict_effort,
        work.access == Access::Read,
    )
    .await
}

fn apply_report(a: &mut Attempt, report: DelegationTaskReport) {
    a.delegation_id = report.task_id.or(a.delegation_id.take());
    a.child_conversation_id = report.child_conversation_id.or(a.child_conversation_id);
    a.status = match report.status {
        TaskStatus::Running if a.delegation_id.is_some() => Phase::Running,
        TaskStatus::Completed => Phase::Completed,
        TaskStatus::Canceled => Phase::Canceled,
        TaskStatus::Failed => Phase::Failed,
        _ => Phase::Uncertain,
    };
    a.result = report
        .text
        .or(report.message)
        .or(report.error_code)
        .map(|s| s.chars().take(16384).collect());
}

fn fallback(run: &Run, a: &Attempt) -> Option<usize> {
    let member = run.plan.members.iter().find(|m| m.id == a.member_id)?;
    let current = member.candidates.get(a.candidate)?;
    member
        .candidates
        .iter()
        .enumerate()
        .skip(a.candidate + 1)
        .find(|(_, c)| match run.settings.fallback {
            Fallback::Off => false,
            Fallback::Same => current.agent == c.agent,
            Fallback::Cross => true,
        })
        .map(|(i, _)| i)
}

pub(super) fn finish(run: &mut Run, a: &Attempt, unavailable: bool) {
    let key = &a.task_id;
    if run.status == Status::Canceled {
        run.tasks.insert(key.clone(), Task::Blocked);
        return;
    }
    if unavailable && !run.next.contains_key(key) {
        if let Some(index) = fallback(run, a) {
            run.next.insert(key.clone(), index);
        }
    }
    let state = if a.status == Phase::Uncertain {
        Task::Blocked
    } else if run.next.contains_key(key) {
        Task::Waiting
    } else if a.status == Phase::Completed {
        Task::Review
    } else {
        Task::Blocked
    };
    if let Some(held) = run.held.get_mut(key) {
        *held = state;
    } else {
        run.tasks.insert(key.clone(), state);
    }
    run.record(Some(key), format!("执行 {} · {:?}", a.id, a.status));
    run.settle();
}

// 首次正文的提交编号在发送之前落盘。旧版的执行也可通过父子关联找回。
pub(super) async fn recover(
    broker: &DelegationBroker,
    cid: i32,
    conn: &str,
    a: &mut Attempt,
) -> Result<(), String> {
    let linked = conversation::Entity::find()
        .filter(conversation::Column::ParentId.eq(cid))
        .filter(conversation::Column::ParentToolUseId.eq(&a.id))
        .filter(conversation::Column::DeletedAt.is_null())
        .one(db(broker)?)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(row) = linked {
        if a.delegation_id.is_some() && a.delegation_id != row.delegation_call_id {
            return Err("原委派编号与子会话不匹配".into());
        }
        a.child_conversation_id = Some(row.id);
        a.delegation_id = row.delegation_call_id;
    } else if a.delegation_id.is_none()
        && a.child_conversation_id.is_none()
        && a.status == Phase::Starting
    {
        a.status = Phase::Failed;
        a.result = Some("启动中断，任务正文未提交，可重试".into());
        return Ok(());
    }
    if let Some(task) = a.delegation_id.as_deref() {
        let report = broker
            .get_task_status(conn, Some(cid), task, StatusWait::Immediate)
            .await;
        apply_report(a, report);
    } else {
        a.status = Phase::Uncertain;
    }
    if a.status == Phase::Uncertain {
        a.result = Some("原执行状态待核实".into());
    }
    Ok(())
}

async fn drive(
    broker: &DelegationBroker,
    cid: i32,
    conn: &str,
    mut a: Attempt,
    launch: bool,
) -> Result<(), String> {
    let mut unavailable = false;
    if launch {
        match start(broker, cid, conn, &mut a).await {
            Ok(report) => {
                unavailable = report.status == TaskStatus::Failed
                    && report.error_code.as_deref() == Some("team_candidate_unavailable");
                apply_report(&mut a, report);
            }
            Err(reason) => {
                a.status = Phase::Failed;
                a.result = Some(reason);
            }
        }
    } else {
        recover(broker, cid, conn, &mut a).await?;
    }
    if let Some(child) = a.child_conversation_id {
        a.actual = execution::actual(broker, child).await.or(a.actual);
    }
    let db = db(broker)?;
    loop {
        let cancel = {
            let _guard = broker.teams.update.lock().await;
            let mut s: Session = read(db, &session_key(cid)).await?;
            let r = s.run.as_mut().ok_or("找不到运行记录")?;
            let saved = r
                .attempts
                .iter_mut()
                .find(|x| x.id == a.id && x.active())
                .ok_or("旧执行已结束")?;
            let changed = saved.status != a.status
                || saved.child_conversation_id != a.child_conversation_id
                || saved.actual != a.actual;
            if !changed && a.status == Phase::Uncertain {
                return Ok(());
            }
            if a.delegation_id.is_none() && saved.delegation_id.is_some() {
                a.delegation_id = saved.delegation_id.clone();
                a.status = Phase::Uncertain;
            }
            *saved = a.clone();
            if a.status != Phase::Running {
                finish(r, &a, unavailable);
                return commit(broker, cid, &mut s).await;
            }
            let cancel = r.status == Status::Canceled;
            if !cancel && r.tasks.get(&a.task_id) == Some(&Task::Blocked) {
                r.tasks.insert(a.task_id.clone(), Task::Running);
            }
            if changed {
                write(db, &session_key(cid), &s).await?;
            }
            cancel
        };
        let task = a.delegation_id.as_deref().ok_or("缺少委派记录")?;
        let report = if cancel {
            broker.cancel_task_by_id(conn, Some(cid), task).await
        } else {
            tokio::time::sleep(Duration::from_millis(1000)).await;
            broker
                .get_task_status(conn, Some(cid), task, StatusWait::Immediate)
                .await
        };
        // 工具已收到正文时，不能将断连或运行期错误当作安全的换模信号。
        unavailable = false;
        apply_report(&mut a, report);
    }
}
