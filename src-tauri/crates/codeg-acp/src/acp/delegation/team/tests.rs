use super::*;
use crate::acp::delegation::{
    broker::{DbDepthLookup, DelegationConfig},
    spawner::mock::MockSpawner,
};
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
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
