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
    // 重启后的首个请求可能直接是取消，不能依赖用户先打开视图。
    if s.run.as_ref().is_some_and(|r| r.status == Status::Canceled) {
        attach(broker, cid, s);
    }
    Ok(())
}

// 重新打开只恢复已有任务的观察，不重放启动请求。
pub(super) fn attach(broker: &DelegationBroker, cid: i32, s: &Session) {
    if let Some(r) = &s.run {
        for a in r
            .attempts
            .iter()
            .filter(|a| matches!(a.status, Phase::Starting | Phase::Running))
        {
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
    if unique_lead_connection(manager, cid, &s.directory).await? != conn
        || !broker.config_snapshot().await.enabled
    {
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

pub(super) async fn apply_report(
    broker: &DelegationBroker,
    a: &mut Attempt,
    report: DelegationTaskReport,
) {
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
    if a.status != Phase::Running && a.status != Phase::Uncertain {
        // broker 的终态可能先于断开连接和回收进程。等待期间继续占位。
        let stopped = tokio::time::timeout(Duration::from_secs(5), async {
            while broker
                .team_call_live(&a.id, a.delegation_id.as_deref(), a.child_conversation_id)
                .await
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        if stopped.is_err() {
            a.status = Phase::Uncertain;
        }
    }
    if a.status == Phase::Uncertain {
        a.result = Some("原执行状态待核实，请检查子会话及工作区".into());
    }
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
    if a.status == Phase::Uncertain {
        // 不沿用失联前的切换请求，核实后由用户另行决定是否重试。
        run.next.remove(key);
    }
    if run.status == Status::Canceled {
        run.tasks.insert(key.clone(), Task::Blocked);
        return;
    }
    if unavailable && a.status == Phase::Failed && !run.next.contains_key(key) {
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

// 只解除占位，不重放任务。调用方持有用户操作锁并校验运行和版本。
pub(super) async fn confirm_stopped(
    broker: &DelegationBroker,
    run: &mut Run,
    task: &str,
    attempt: &str,
) -> Result<(), String> {
    let a = run
        .attempts
        .iter_mut()
        .rev()
        .find(|a| a.task_id == task)
        .filter(|a| a.id == attempt && a.status == Phase::Uncertain)
        .ok_or("执行已变更或无需核实")?;
    if let Some(call) = &a.delegation_id {
        if let Some(row) = conversation::Entity::find()
            .filter(conversation::Column::DelegationCallId.eq(call))
            .one(db(broker)?)
            .await
            .map_err(|e| e.to_string())?
        {
            if row.parent_tool_use_id.as_deref() != Some(attempt)
                || a.child_conversation_id.is_some_and(|id| id != row.id)
            {
                return Err("原委派与执行记录不匹配".into());
            }
            a.child_conversation_id = Some(row.id);
        }
    }
    if broker
        .team_call_live(&a.id, a.delegation_id.as_deref(), a.child_conversation_id)
        .await
    {
        return Err("原执行仍有活动连接或在途操作，请先停止".into());
    }
    a.status = Phase::Canceled;
    a.result = Some("用户已核实原执行停止或隔离，未重发任务".into());
    run.next.remove(task);
    if let Some(held) = run.held.get_mut(task) {
        *held = Task::Blocked;
    } else {
        run.tasks.insert(task.to_owned(), Task::Blocked);
    }
    run.revision += 1;
    run.record(Some(task), format!("用户确认执行 {attempt} 已停止或隔离"));
    Ok(())
}

// manager 在正文入队前必须先写入父子关联。预写的委派编号本身不是提交证据。
pub(super) async fn recover(
    broker: &DelegationBroker,
    cid: i32,
    conn: &str,
    a: &mut Attempt,
) -> Result<(), String> {
    let mut link = sea_orm::Condition::any().add(
        sea_orm::Condition::all()
            .add(conversation::Column::ParentId.eq(cid))
            .add(conversation::Column::ParentToolUseId.eq(&a.id)),
    );
    if let Some(call) = &a.delegation_id {
        link = link.add(conversation::Column::DelegationCallId.eq(call));
    }
    // 软删除也算创建过，不能据此推断未发送。
    let linked = conversation::Entity::find()
        .filter(link)
        .one(db(broker)?)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(row) = linked {
        if row.parent_id != Some(cid)
            || row.parent_tool_use_id.as_ref() != Some(&a.id)
            || a.child_conversation_id.is_some_and(|id| id != row.id)
            || (a.delegation_id.is_some() && a.delegation_id != row.delegation_call_id)
        {
            a.status = Phase::Uncertain;
            a.result = Some("原委派编号与子会话不匹配".into());
            return Ok(());
        }
        a.child_conversation_id = Some(row.id);
        a.delegation_id = row.delegation_call_id;
    } else if a.status == Phase::Starting
        && a.child_conversation_id.is_none()
        // 已记录工作目录的执行可能在握手期中断，子会话尚未落盘。
        && a.working_dir.is_none()
        && !broker
            .team_call_live(&a.id, a.delegation_id.as_deref(), None)
            .await
    {
        a.status = Phase::Failed;
        a.result = Some("启动中断，任务正文未提交，可重试".into());
        return Ok(());
    }
    if let Some(task) = a.delegation_id.as_deref() {
        let report = broker
            .get_task_status(conn, Some(cid), task, StatusWait::Immediate)
            .await;
        if broker.team_call_known(task).await {
            apply_report(broker, a, report).await;
            return Ok(());
        }
    }
    // 重启后仅有子会话行时，无法证明上一进程已经完成清理。
    a.status = Phase::Uncertain;
    a.result = Some("原执行状态待核实".into());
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
                apply_report(broker, &mut a, report).await;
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
            let cancel = r.status == Status::Canceled;
            if cancel && saved.status == Phase::Uncertain && a.status == Phase::Running {
                // 已发出过停止请求，刷新只观察终态，不重复请求取消。
                return Ok(());
            }
            let changed = saved.status != a.status
                || saved.delegation_id != a.delegation_id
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
        if broker.team_call_known(task).await {
            apply_report(broker, &mut a, report).await;
        } else {
            a.status = Phase::Uncertain;
            a.result = Some("原执行状态待核实，请检查子会话及工作区".into());
        }
        if cancel && a.status == Phase::Running {
            a.status = Phase::Uncertain;
            a.result = Some("停止请求未获确认，请核实原执行是否已停止".into());
        }
    }
}
