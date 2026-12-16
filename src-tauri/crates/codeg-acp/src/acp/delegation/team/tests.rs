use super::*;
use crate::acp::delegation::{
    assistants::{AssistantLookup, DelegatableAssistant},
    broker::{DbChildStatusLookup, DbDepthLookup, DelegationConfig},
    spawner::{mock::MockSpawner, DelegationLink},
    types::AgentDelegationDefaults,
};
use crate::db::service::conversation_service;
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::models::personal_agent_bots::BotAvatar;
use crate::models::AgentType;

fn plan() -> Plan {
    parse(&json!({"goal":"查证","members":[
        {"id":"a","name":"调查","candidates":[{"agent":"codex"},{"agent":"codex","model":"backup"},{"agent":"open_code"}]},
        {"id":"b","name":"核实","candidates":[{"agent":"open_code"}]}
    ],"tasks":[
        {"id":"T1","memberId":"a","title":"查证","prompt":"复现"},
        {"id":"T2","memberId":"b","title":"核验","prompt":"核验"},
        {"id":"T3","memberId":"a","title":"总结","prompt":"总结","dependsOn":["T1","T2"]}
    ]})).unwrap()
}

struct TestAssistant(std::sync::Mutex<DelegatableAssistant>);

#[async_trait::async_trait]
impl AssistantLookup for TestAssistant {
    async fn by_uid(&self, uid: &str) -> Option<DelegatableAssistant> {
        let assistant = self.0.lock().unwrap();
        (assistant.uid == uid).then(|| assistant.clone())
    }

    async fn by_legacy_id(&self, _: i32) -> Option<DelegatableAssistant> {
        None
    }

    async fn roster(&self) -> Vec<DelegatableAssistant> {
        vec![self.0.lock().unwrap().clone()]
    }
}

#[tokio::test]
async fn approved_assistant_snapshot_preserves_permissions_across_candidates() {
    let db = Arc::new(fresh_in_memory_db().await);
    let project = tempfile::tempdir().unwrap();
    let folder = seed_folder(&db, project.path().to_str().unwrap()).await;
    let cid = seed_conversation(&db, folder, AgentType::Codex).await;
    let original = AgentDelegationDefaults {
        mode_id: Some("manual".into()),
        config_values: [
            ("model".into(), "preferred".into()),
            ("effort".into(), "high".into()),
            ("sandbox".into(), "workspace-write".into()),
        ]
        .into(),
    };
    let assistants = Arc::new(TestAssistant(std::sync::Mutex::new(DelegatableAssistant {
        id: 42,
        uid: "reviewer".into(),
        name: "复验员".into(),
        persona: String::new(),
        agent_type: AgentType::Codex,
        agent_options: original.clone(),
        instructions: "测试常驻指令".into(),
        avatar: BotAvatar::default_for("reviewer"),
        legacy_id: None,
    })));
    let broker = DelegationBroker::new(
        Arc::new(MockSpawner::new()),
        Arc::new(DbDepthLookup { db: db.clone() }),
    )
    .with_remote_db(db.clone())
    .with_assistants(assistants.clone());
    broker
        .set_config(DelegationConfig {
            enabled: true,
            ..Default::default()
        })
        .await;
    user(
        &broker,
        json!({
            "op":"enable","enabled":true,"operationId":id(),"conversationId":cid
        }),
    )
    .await
    .unwrap();
    let settings: Settings = parse(&json!({
        "maxParallel":3,"fallback":"same","allowTemp":true,"strictEffort":true,
        "candidates":{"reviewer":[
            {"agent":"codex","model":"preferred","effort":"high",
             "configValues":{"model":"preferred","effort":"high","sandbox":"untrusted"}},
            {"agent":"codex","model":"backup","effort":"medium"}
        ]}
    }))
    .unwrap();
    user(
        &broker,
        json!({
            "op":"settings","conversationId":0,"settings":settings,"previous":Settings::default()
        }),
    )
    .await
    .unwrap();
    let mut input = json!(plan());
    input["members"][0]["bot"] = json!("reviewer");
    input["members"][0]["assistantSnapshotId"] = json!("forged");
    input["members"][1]["assistantSnapshotId"] = json!("forged");
    input["tasks"][0]["access"] = json!("write");
    let propose = || {
        agent(
            &broker,
            "main",
            cid,
            project.path(),
            json!({
                "op":"propose","plan":input
            }),
        )
    };
    let view = propose().await.unwrap();
    {
        let mut current = assistants.0.lock().unwrap();
        current.instructions = "改过的指令".into();
        current.agent_options = AgentDelegationDefaults::default();
    }
    let repeated = propose().await.unwrap();
    assert_eq!(view["revision"], repeated["revision"]);
    let serialized = view.to_string();
    for private in [
        "forged",
        "sandbox",
        "untrusted",
        "测试常驻指令",
        "改过的指令",
    ] {
        assert!(!serialized.contains(private));
    }

    // 核准后从持久化计划加载，验证启动阶段拿到原快照和独立候选。
    user(
        &broker,
        json!({
            "op":"approve","conversationId":cid,"operationId":id(),
            "runId":view["runId"],"revision":view["revision"]
        }),
    )
    .await
    .unwrap();
    let stored: Session = read(&db.conn, &session_key(cid)).await.unwrap();
    let run = stored.run.unwrap();
    let member = &run.plan.members[0];
    assert_eq!(member.candidates.len(), 2);
    assert_eq!(member.candidates[1].model.as_deref(), Some("backup"));
    assert_eq!(member.candidates[1].effort.as_deref(), Some("medium"));
    assert!(member.candidates.iter().all(|c| c.config_values.is_none()));
    let pinned = execution::assistant_for_launch(&broker, member, AgentType::Codex)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pinned.agent_options, original);
    assert_eq!(pinned.instructions, "测试常驻指令");
    assert!(
        execution::assistant_for_launch(&broker, member, AgentType::OpenCode)
            .await
            .unwrap_err()
            .starts_with("team_assistant_restrictions:")
    );
}

fn run() -> Run {
    let mut r = Run::new(plan(), Settings::default());
    r.approve().unwrap();
    r
}

#[test]
fn switching_preserves_identity_and_respects_authorized_tools() {
    let mut r = run();
    r.reserve();
    r.attempts[0].status = Phase::Failed;
    let first = r.attempts[0].clone();
    scheduler::finish(&mut r, &first, true);
    let mut second = r.reserve().remove(0);
    assert_ne!(first.id, second.id);
    assert_eq!(first.task_id, second.task_id);
    assert_eq!(first.member_id, second.member_id);
    assert_eq!(second.candidate, 1);
    second.status = Phase::Failed;
    *r.attempts.last_mut().unwrap() = second.clone();
    scheduler::finish(&mut r, &second, true);
    assert!(r.reserve().is_empty());
    assert_eq!(r.tasks["T1"], Task::Blocked);
    assert!(r
        .task_action("user", "switch", "T1", Some((2, false)))
        .is_err());
    r.task_action("user", "switch", "T1", Some((2, true)))
        .unwrap();
    assert_eq!(r.reserve()[0].candidate, 2);
}

#[test]
fn invalid_plans_do_not_reach_dispatch() {
    let mut p = plan();
    let mut s = Settings::default();
    p.validate(&s).unwrap();
    s.allow_temp = false;
    assert!(p.validate(&s).is_err());
    s.allow_temp = true;
    p.tasks[0].depends_on = vec!["T3".into()];
    assert!(p.validate(&s).unwrap_err().contains("T3"));
    p.tasks[0].depends_on = vec!["missing".into()];
    assert!(p.validate(&s).is_err());
    p.tasks[0].depends_on.clear();
    p.members[0].id = "lead".into();
    assert!(p.validate(&s).is_err());
}

#[test]
fn dispatch_requires_acceptance_and_respects_capacity() {
    let mut r = run();
    r.settings.max_parallel = 1;
    assert_eq!(r.reserve()[0].task_id, "T1");
    assert!(r.reserve().is_empty());
    r.attempts[0].status = Phase::Completed;
    r.tasks.insert("T1".into(), Task::Review);
    assert_eq!(r.reserve()[0].task_id, "T2");
    r.attempts[1].status = Phase::Completed;
    r.tasks.insert("T2".into(), Task::Review);
    r.task_action("lead", "accept", "T1", None).unwrap();
    assert!(r.reserve().is_empty());
    r.task_action("lead", "accept", "T2", None).unwrap();
    assert_eq!(r.reserve()[0].task_id, "T3");
    r.control("pause").unwrap();
    r.settle();
    assert_eq!(r.status, Status::Pausing);
    r.attempts[2].status = Phase::Uncertain;
    assert!(r
        .task_action("user", "switch", "T3", Some((1, false)))
        .is_err());
    assert!(r.reserve().is_empty());
}

#[test]
fn amend_only_invalidates_affected_results() {
    let mut r = run();
    r.tasks.values_mut().for_each(|t| *t = Task::Accepted);
    let mut updated = r.plan.clone();
    updated.tasks[1].prompt = "新输入".into();
    r.propose(updated).unwrap();
    assert_eq!(r.tasks["T2"], Task::Accepted);
    r.approve().unwrap();
    assert_eq!(r.tasks["T1"], Task::Accepted);
    assert_eq!(r.tasks["T2"], Task::Waiting);
    assert_eq!(r.tasks["T3"], Task::Waiting);
}

#[test]
fn mail_is_addressed_once_and_partial_recall_cannot_undo_delivery() {
    let mut r = run();
    assert!(r
        .mail("user", &json!({"to":"unknown","body":"私信"}))
        .is_err());
    r.mail("user", &json!({"to":"all","body":"广播"})).unwrap();
    let key = r.messages[0].id.clone();
    assert_eq!(r.inbox("a")["messages"][0]["id"], key);
    assert!(r.recall("b", &key).is_err());
    r.recall("user", &key).unwrap();
    assert_eq!(r.inbox("b")["messages"], json!([]));
    assert_eq!(r.inbox("a")["messages"], json!([]));
    let reply = json!({"to":"user","body":"已收到","replyTo":key});
    assert!(r.mail("b", &reply).is_err());
    r.mail("a", &reply).unwrap();
    assert_eq!(r.messages[0].receipts["a"], Receipt::Replied);
    assert_eq!(r.messages[0].receipts["b"], Receipt::Recalled);
    r.mail("b", &json!({"to":"a","body":"请复验"})).unwrap();
    assert_eq!(r.inbox("lead")["messages"], json!([]));
    assert_eq!(r.inbox("a")["messages"][0]["body"], "请复验");
}

#[test]
fn dispute_needs_distinct_verifier_and_blocks_acceptance() {
    let mut r = run();
    r.tasks.insert("T1".into(), Task::Review);
    r.dispute("a", &json!({"taskId":"T1","a":"后端","b":"前端"}))
        .unwrap();
    let key = r.disputes[0].id.clone();
    assert!(r.task_action("lead", "accept", "T1", None).is_err());
    let mut input = json!({"op":"verify","memberId":"a","disputeId":key});
    assert!(r.resolve("user", &input).is_err());
    input["memberId"] = json!("b");
    r.resolve("user", &input).unwrap();
    assert!(r.resolve("user", &input).is_err());
    assert_eq!(r.plan.tasks.last().unwrap().access, Access::Read);
    r.resolve(
        "user",
        &json!({"op":"decide","decision":"证据支持前端","disputeId":key}),
    )
    .unwrap();
    r.task_action("lead", "accept", "T1", None).unwrap();
}

#[tokio::test]
async fn cancel_before_submit_revokes_the_reservation() {
    let db = Arc::new(fresh_in_memory_db().await);
    let b = DelegationBroker::new(
        Arc::new(MockSpawner::new()),
        Arc::new(DbDepthLookup { db: db.clone() }),
    )
    .with_remote_db(db.clone());
    b.set_config(DelegationConfig {
        enabled: true,
        ..Default::default()
    })
    .await;
    let folder = seed_folder(&db, "/project").await;
    let cid = seed_conversation(&db, folder, AgentType::Codex).await;
    let mut r = run();
    let mut reservation = r.reserve().remove(0);
    let cancel = json!({"op":"cancel","runId":r.id,"revision":r.revision,"conversationId":cid,"operationId":id()});
    let s = Session {
        run: Some(r),
        connection: "parent".into(),
        ..Default::default()
    };
    write(&db.conn, &session_key(cid), &s).await.unwrap();
    user(&b, cancel).await.unwrap();
    assert!(admit_prompt(&b, cid, "parent", &reservation.id, "call")
        .await
        .is_err());
    scheduler::recover(&b, cid, "parent", &mut reservation)
        .await
        .unwrap();
    assert_eq!(reservation.status, Phase::Failed);
    assert!(!reservation.active());
}

#[tokio::test]
async fn submission_is_recorded_before_dispatch_and_cannot_be_repeated() {
    let db = Arc::new(fresh_in_memory_db().await);
    let b = DelegationBroker::new(
        Arc::new(MockSpawner::new()),
        Arc::new(DbDepthLookup { db: db.clone() }),
    )
    .with_remote_db(db.clone());
    b.set_config(DelegationConfig {
        enabled: true,
        ..Default::default()
    })
    .await;
    let mut r = run();
    let a = r.reserve().remove(0);
    let s = Session {
        run: Some(r),
        connection: "parent".into(),
        ..Default::default()
    };
    write(&db.conn, &session_key(42), &s).await.unwrap();
    let lock = admit_prompt(&b, 42, "parent", &a.id, "call").await.unwrap();
    let saved: Session = read(&db.conn, &session_key(42)).await.unwrap();
    assert_eq!(
        saved.run.unwrap().attempts[0].delegation_id.as_deref(),
        Some("call")
    );
    drop(lock);
    assert!(admit_prompt(&b, 42, "parent", &a.id, "second")
        .await
        .is_err());

    // 编号已落盘，尚未创建子会话就重启。必须允许用户重试，但不能自行重发。
    let mut saved: Session = read(&db.conn, &session_key(42)).await.unwrap();
    let run = saved.run.as_mut().unwrap();
    let mut interrupted = run.attempts[0].clone();
    scheduler::recover(&b, 42, "parent", &mut interrupted)
        .await
        .unwrap();
    assert_eq!(interrupted.status, Phase::Failed);
    run.attempts[0] = interrupted.clone();
    scheduler::finish(run, &interrupted, false);
    assert_eq!(run.tasks["T1"], Task::Blocked);
    assert!(run.reserve().is_empty());
    run.task_action("user", "retry", "T1", None).unwrap();
    assert_ne!(run.reserve()[0].id, a.id);
}

async fn after_workers(broker: &DelegationBroker, cid: i32) -> Run {
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        while !broker.teams.workers.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("取消或失联对账未退出");
    let s: Session = read(db(broker).unwrap(), &session_key(cid)).await.unwrap();
    s.run.unwrap()
}

#[tokio::test]
async fn restart_reconciles_missing_connections_and_unconfirmed_cancellation() {
    let db = Arc::new(fresh_in_memory_db().await);
    let mock = Arc::new(MockSpawner::new());
    let broker = DelegationBroker::new(mock.clone(), Arc::new(DbDepthLookup { db: db.clone() }))
        .with_remote_db(db.clone())
        .with_status_lookup(Arc::new(DbChildStatusLookup { db: db.clone() }));
    let folder = seed_folder(&db, "/project").await;
    let cid = seed_conversation(&db, folder, AgentType::Codex).await;
    let mut r = run();
    r.plan.tasks.truncate(1);
    r.tasks.retain(|key, _| key == "T1");
    let attempt = r.reserve().remove(0).id;
    let child = conversation_service::create_with_delegation(
        &db.conn,
        folder,
        AgentType::Codex,
        None,
        None,
        Some(DelegationLink {
            parent_conversation_id: cid,
            parent_tool_use_id: attempt.clone(),
            delegation_call_id: "call".into(),
            assistant: None,
        }),
    )
    .await
    .unwrap();
    r.next.insert("T1".into(), 1);
    let cancel = json!({"op":"cancel","runId":r.id,"revision":r.revision,"conversationId":cid,"operationId":id()});
    let get = json!({"op":"get","conversationId":cid});
    let saved = Session {
        run: Some(r),
        connection: "parent".into(),
        ..Default::default()
    };
    write(&db.conn, &session_key(cid), &saved).await.unwrap();
    user(&broker, get.clone()).await.unwrap();
    let mut lost = after_workers(&broker, cid).await;
    assert_eq!(lost.attempts[0].child_conversation_id, Some(child.id));
    assert_eq!(lost.attempts[0].delegation_id.as_deref(), Some("call"));
    assert_eq!(lost.attempts[0].status, Phase::Uncertain);
    assert!(lost.next.is_empty());
    assert!(lost.task_action("user", "retry", "T1", None).is_err());
    assert!(scheduler::confirm_stopped(&broker, &mut lost, "T1", "old")
        .await
        .is_err());
    scheduler::confirm_stopped(&broker, &mut lost, "T1", &attempt)
        .await
        .unwrap();
    assert!(!lost.active());
    assert!(lost.reserve().is_empty());
    lost.task_action("user", "retry", "T1", None).unwrap();

    // 重启后第一条命令就是取消。活连接不在新 broker 的运行表中，取消只能返回 Running。
    mock.mark_conversation_live(child.id).await;
    write(&db.conn, &session_key(cid), &saved).await.unwrap();
    user(&broker, cancel).await.unwrap();
    let mut canceled = after_workers(&broker, cid).await;
    assert_eq!(canceled.status, Status::Canceled);
    assert_eq!(canceled.attempts[0].status, Phase::Uncertain);
    assert!(
        scheduler::confirm_stopped(&broker, &mut canceled, "T1", &attempt)
            .await
            .is_err()
    );
    user(&broker, get).await.unwrap();
    let mut reopened = after_workers(&broker, cid).await;
    assert_eq!(reopened.events.len(), canceled.events.len());
    mock.live_conversations.lock().await.clear();
    scheduler::confirm_stopped(&broker, &mut reopened, "T1", &attempt)
        .await
        .unwrap();
    assert!(!reopened.active());

    // 上一进程可能先持久化取消，再退出。DB 终态不能证明断开已完成。
    conversation_service::update_status(
        &db.conn,
        child.id,
        conversation::ConversationStatus::Cancelled,
    )
    .await
    .unwrap();
    write(&db.conn, &session_key(cid), &saved).await.unwrap();
    user(&broker, json!({"op":"get","conversationId":cid}))
        .await
        .unwrap();
    let recovered = after_workers(&broker, cid).await;
    assert_eq!(recovered.attempts.len(), 1);
    assert_eq!(recovered.attempts[0].status, Phase::Uncertain);
    assert!(recovered.next.is_empty());
    assert!(mock.send_args.lock().await.is_empty());
}

#[tokio::test]
async fn concurrent_approval_stale_proposal_and_reopen() {
    let db = Arc::new(fresh_in_memory_db().await);
    let folder = seed_folder(&db, "/project").await;
    let cid = seed_conversation(&db, folder, AgentType::Codex).await;
    let other = seed_conversation(&db, folder, AgentType::Codex).await;
    let create = || {
        DelegationBroker::new(
            Arc::new(MockSpawner::new()),
            Arc::new(DbDepthLookup { db: db.clone() }),
        )
        .with_remote_db(db.clone())
    };
    let b = create();
    b.set_config(DelegationConfig {
        enabled: true,
        ..Default::default()
    })
    .await;
    let ask = |op: &str| json!({"op":op,"conversationId":cid,"operationId":id()});
    let propose = |p: Plan| {
        agent(
            &b,
            "main",
            cid,
            Path::new("/project"),
            json!({"op":"propose","plan":p}),
        )
    };
    assert!(propose(plan()).await.is_err());
    user(
        &b,
        json!({"op":"enable","enabled":true,"operationId":id(),"conversationId":cid}),
    )
    .await
    .unwrap();
    assert!(!allows_ordinary(&b, cid).await);
    assert!(allows_ordinary(&b, other).await);
    let v1 = propose(plan()).await.unwrap();
    let mut approval = ask("approve");
    approval["runId"] = v1["runId"].clone();
    approval["revision"] = v1["revision"].clone();
    let mut edit = plan();
    edit.tasks[0].title = "调整后".into();
    let v2 = propose(edit).await.unwrap();
    assert!(user(&b, approval.clone()).await.is_err());
    assert_eq!(
        user(&b, ask("get")).await.unwrap()["run"]["attempts"],
        json!([])
    );
    approval["revision"] = v2["revision"].clone();
    let mut second = approval.clone();
    second["operationId"] = json!(id());
    let (a, c) = tokio::join!(user(&b, approval.clone()), user(&b, second));
    assert_ne!(a.is_ok(), c.is_ok());
    if a.is_ok() {
        user(&b, approval).await.unwrap();
    }
    let reopened = user(&create(), ask("get")).await.unwrap();
    assert_eq!(reopened["run"]["attempts"].as_array().unwrap().len(), 2);
    assert_eq!(reopened["run"]["id"], v1["runId"]);
    assert!(user(&b, json!({"op":"get","conversationId":other}))
        .await
        .unwrap()
        .get("run")
        .is_none());
}

#[tokio::test]
async fn retry_rebinds_only_the_unique_live_main_connection_in_the_original_directory() {
    use crate::acp::manager::ConnectionManager;
    use crate::web::event_bridge::EventEmitter;

    let project = tempfile::tempdir().unwrap();
    let other_project = tempfile::tempdir().unwrap();
    let directory = project.path().to_str().unwrap();
    let db = Arc::new(fresh_in_memory_db().await);
    let folder = seed_folder(&db, directory).await;
    let cid = seed_conversation(&db, folder, AgentType::Codex).await;
    let other = seed_conversation(&db, folder, AgentType::Codex).await;
    let manager = Arc::new(ConnectionManager::new());
    let mock = Arc::new(MockSpawner::new());
    let broker = DelegationBroker::new(mock.clone(), Arc::new(DbDepthLookup { db: db.clone() }))
        .with_remote_db(db.clone())
        .with_remote_manager(manager.clone());
    broker
        .set_config(DelegationConfig {
            enabled: true,
            ..Default::default()
        })
        .await;
    let bind = |name: &'static str, cid, dir: std::path::PathBuf| {
        let manager = manager.clone();
        async move {
            let rx = manager
                .insert_test_connection_live(name, AgentType::Codex, Some(dir), EventEmitter::Noop)
                .await;
            manager
                .get_state(name)
                .await
                .unwrap()
                .write()
                .await
                .conversation_id = Some(cid);
            rx
        }
    };
    let _wrong_dir = bind("old", cid, other_project.path().to_owned()).await;
    let _wrong_conversation = bind("other", other, project.path().to_owned()).await;

    let mut r = run();
    r.plan.tasks.truncate(1);
    r.tasks.retain(|key, _| key == "T1");
    let mut failed = r.reserve().remove(0);
    failed.status = Phase::Failed;
    r.attempts[0] = failed.clone();
    scheduler::finish(&mut r, &failed, false);
    let retry = json!({"op":"retry","taskId":"T1","runId":r.id,"revision":r.revision,
        "conversationId":cid,"operationId":id()});
    let saved = Session {
        run: Some(r),
        connection: "old".into(),
        directory: directory.into(),
        ..Default::default()
    };
    write(&db.conn, &session_key(cid), &saved).await.unwrap();
    assert!(user(&broker, retry.clone()).await.is_err());
    let _restored = bind("restored", cid, project.path().to_owned()).await;
    let _duplicate = bind("duplicate", cid, project.path().to_owned()).await;
    assert!(user(&broker, retry.clone())
        .await
        .unwrap_err()
        .contains("多个活动连接"));
    manager.connections.lock().await.remove("duplicate");

    // 重启后直接重试，前面没有打开视图或调用 MCP status。
    let result = user(&broker, retry).await.unwrap();
    assert_eq!(result["run"]["attempts"].as_array().unwrap().len(), 2);
    assert_eq!(result["run"]["attempts"][1]["status"], "starting");
    let run = after_workers(&broker, cid).await;
    let session: Session = read(&db.conn, &session_key(cid)).await.unwrap();
    assert_eq!(session.connection, "restored");
    assert_ne!(run.attempts[1].id, failed.id);
    assert_eq!(run.attempts[1].working_dir.as_deref(), Some(directory));
}

#[tokio::test]
async fn terminal_cancel_holds_queued_switch_until_teardown_and_live_connection_are_checked() {
    use crate::acp::delegation::types::{DelegationRequest, TaskStatus};

    for entry in ["task", "external", "parent"] {
        let db = Arc::new(fresh_in_memory_db().await);
        let folder = seed_folder(&db, "/project").await;
        let cid = seed_conversation(&db, folder, AgentType::Codex).await;
        let mock = Arc::new(MockSpawner::new());
        let broker =
            DelegationBroker::new(mock.clone(), Arc::new(DbDepthLookup { db: db.clone() }))
                .with_remote_db(db.clone());
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..Default::default()
            })
            .await;
        let mut r = run();
        r.plan.tasks.truncate(1);
        r.tasks.retain(|key, _| key == "T1");
        let attempt = r.reserve().remove(0).id;
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(47)).await;
        let ack = broker
            .start_delegation(DelegationRequest {
                parent_connection_id: "parent".into(),
                parent_conversation_id: cid,
                parent_tool_use_id: attempt.clone(),
                agent_type: AgentType::Codex,
                task: "原正文".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: Some(attempt.clone()),
                assistant: None,
                remote: None,
                asked: None,
            })
            .await;
        assert_eq!(ack.status, TaskStatus::Running);
        let call = ack.task_id.unwrap();
        r.attempts[0].delegation_id = Some(call.clone());
        r.attempts[0].child_conversation_id = ack.child_conversation_id;
        r.attempts[0].status = Phase::Running;
        let switch = json!({"op":"switch","taskId":"T1","candidate":1,"runId":r.id,
            "revision":r.revision,"conversationId":cid,"operationId":id()});
        let saved = Session {
            run: Some(r),
            connection: "parent".into(),
            ..Default::default()
        };
        write(&db.conn, &session_key(cid), &saved).await.unwrap();
        user(&broker, switch).await.unwrap();

        let (release, entered) = mock.install_teardown_hold().await;
        let cancel = tokio::spawn({
            let broker = broker.clone();
            let call = call.clone();
            let attempt = attempt.clone();
            async move {
                match entry {
                    "task" => {
                        broker.cancel_task_by_id("parent", Some(cid), &call).await;
                    }
                    "external" => {
                        broker
                            .cancel_by_external_handle(&attempt, "取消".into())
                            .await
                    }
                    _ => broker
                        .cancel_by_parent_turn("parent")
                        .await
                        .done
                        .await
                        .unwrap(),
                }
            }
        });
        tokio::time::timeout(std::time::Duration::from_secs(2), entered)
            .await
            .unwrap()
            .unwrap();
        assert!(
            broker.team_call_live(&attempt, Some(&call), None).await,
            "{entry}"
        );
        user(&broker, json!({"op":"get","conversationId":cid}))
            .await
            .unwrap();

        // 从真实 broker 读到终态后的观察者仍应占位，直到旧连接清理。
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(200),
                after_workers(&broker, cid),
            )
            .await
            .is_err(),
            "{entry}"
        );
        let session: Session = read(&db.conn, &session_key(cid)).await.unwrap();
        let run = session.run.unwrap();
        assert_eq!(run.attempts.len(), 1, "{entry}");
        assert_eq!(run.next["T1"], 1, "{entry}");
        assert!(mock.disconnects.lock().await.is_empty());
        assert_eq!(mock.send_args.lock().await.len(), 1);

        if entry == "external" {
            // disconnect 返回后仍有活连接，必须保留人工核实。
            mock.mark_conversation_live(47).await;
        }
        release.send(()).unwrap();
        cancel.await.unwrap();
        let mut run = after_workers(&broker, cid).await;
        assert_eq!(mock.cancels.lock().await.as_slice(), &["child-conn"]);
        assert_eq!(mock.disconnects.lock().await.as_slice(), &["child-conn"]);
        assert_eq!(mock.send_args.lock().await.len(), 1);
        if entry == "external" {
            assert_eq!(run.attempts.len(), 1);
            assert_eq!(run.attempts[0].status, Phase::Uncertain);
            assert!(run.next.is_empty());
            let attempt = run.attempts[0].id.clone();
            assert!(
                scheduler::confirm_stopped(&broker, &mut run, "T1", &attempt)
                    .await
                    .is_err()
            );
            mock.live_conversations.lock().await.clear();
            scheduler::confirm_stopped(&broker, &mut run, "T1", &attempt)
                .await
                .unwrap();
            assert!(run.reserve().is_empty());
        } else {
            assert_eq!(run.attempts[0].status, Phase::Canceled);
            assert_eq!(run.attempts[1].candidate, 1);
        }
    }
}

#[tokio::test]
async fn startup_switch_and_configuration_fallback_wait_for_child_reap() {
    use crate::acp::delegation::{
        spawner::{TeamAccess, TeamLaunchOptions, TeamSetupError},
        types::DelegationRequest,
    };
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::Duration;

    for manual in [true, false] {
        let db = Arc::new(fresh_in_memory_db().await);
        let cid =
            seed_conversation(&db, seed_folder(&db, "/project").await, AgentType::Codex).await;
        let mock = Arc::new(MockSpawner::new());
        let broker =
            DelegationBroker::new(mock.clone(), Arc::new(DbDepthLookup { db: db.clone() }))
                .with_remote_db(db.clone());
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..Default::default()
            })
            .await;
        *mock.team_parent.lock().await = Some(("parent".into(), cid));
        *mock.team_setup.lock().await = Some(if manual {
            Ok(())
        } else {
            Err(TeamSetupError::CandidateUnavailable(
                "测试候选不可用".into(),
            ))
        });
        let pid = Arc::new(AtomicU32::new(123));
        *mock.team_child_pid.lock().await = Some(pid.clone());
        mock.queue_spawn(Ok("startup-child".into())).await;
        let gate = mock.install_spawn_gate().await;

        let mut r = run();
        r.plan.tasks.truncate(1);
        r.tasks.retain(|key, _| key == "T1");
        r.settings.fallback = Fallback::Same;
        let mut attempt = r.reserve().remove(0);
        let switch = json!({"op":"switch","taskId":"T1","candidate":1,"runId":r.id,
            "revision":r.revision,"conversationId":cid,"operationId":id()});
        let saved = Session {
            run: Some(r),
            connection: "parent".into(),
            ..Default::default()
        };
        write(&db.conn, &session_key(cid), &saved).await.unwrap();

        let launch = tokio::spawn({
            let broker = broker.clone();
            let attempt_id = attempt.id.clone();
            async move {
                broker
                    .start_team_delegation(
                        DelegationRequest {
                            parent_connection_id: "parent".into(),
                            parent_conversation_id: cid,
                            parent_tool_use_id: attempt_id.clone(),
                            agent_type: AgentType::Codex,
                            task: "正文不应入队".into(),
                            working_dir: None,
                            requested_working_dir: None,
                            external_handle: Some(attempt_id),
                            assistant: None,
                            remote: None,
                            asked: None,
                        },
                        TeamLaunchOptions {
                            access: TeamAccess::Write,
                            model: None,
                            effort: None,
                            config_values: Default::default(),
                            strict_effort: false,
                        },
                    )
                    .await
            }
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while mock.spawn_args.lock().await.is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        if manual {
            user(&broker, switch).await.unwrap();
        }
        gate.send(()).unwrap();

        let report = launch.await.unwrap();
        assert_eq!(mock.disconnects.lock().await.as_slice(), &["startup-child"]);
        assert!(mock.send_args.lock().await.is_empty());
        assert!(report.task_id.is_none() && report.child_conversation_id.is_none());
        let unavailable = report.error_code.as_deref() == Some("team_candidate_unavailable");
        assert_eq!(unavailable, !manual);
        assert!(broker.team_call_live(&attempt.id, None, None).await);
        let saved: Session = read(&db.conn, &session_key(cid)).await.unwrap();
        let mut run = saved.run.unwrap();
        assert!(run.reserve().is_empty());

        if manual {
            // disconnect 已返回，旧进程 5 秒内仍未回收，换模转为人工核实。
            scheduler::apply_report(&broker, &mut attempt, report).await;
            assert_eq!(attempt.status, Phase::Uncertain);
            run.attempts[0] = attempt.clone();
            scheduler::finish(&mut run, &attempt, unavailable);
            assert!(run.reserve().is_empty());
            assert!(
                scheduler::confirm_stopped(&broker, &mut run, "T1", &attempt.id)
                    .await
                    .is_err()
            );
            pid.store(0, Ordering::SeqCst);
            scheduler::confirm_stopped(&broker, &mut run, "T1", &attempt.id)
                .await
                .unwrap();
            assert!(run.reserve().is_empty());
        } else {
            // 配置错误仍可自动换模，但要等旧进程回收。
            let mut apply = std::pin::pin!(scheduler::apply_report(&broker, &mut attempt, report));
            assert!(
                tokio::time::timeout(Duration::from_millis(100), apply.as_mut())
                    .await
                    .is_err()
            );
            pid.store(0, Ordering::SeqCst);
            apply.await;
        }

        if unavailable {
            assert_eq!(attempt.status, Phase::Failed);
            run.attempts[0] = attempt.clone();
            scheduler::finish(&mut run, &attempt, unavailable);
            assert_eq!(run.reserve()[0].candidate, 1);
        }
    }
}
