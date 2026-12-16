use super::*;
use crate::acp::delegation::{
    broker::{DbDepthLookup, DelegationConfig},
    spawner::mock::MockSpawner,
};
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::models::AgentType;

async fn broker(database: Arc<crate::db::AppDatabase>) -> DelegationBroker {
    let broker = DelegationBroker::new(
        Arc::new(MockSpawner::new()),
        Arc::new(DbDepthLookup {
            db: database.clone(),
        }),
    )
    .with_remote_db(database);
    broker
        .set_config(DelegationConfig {
            enabled: true,
            ..Default::default()
        })
        .await;
    broker
}

fn finish_review(run: &mut Run) -> String {
    let id = run.reserve().remove(0).id;
    let attempt = run.attempts.last_mut().unwrap();
    assert_eq!(attempt.task_id, "T1");
    attempt.status = Phase::Completed;
    let completed = attempt.clone();
    scheduler::finish(run, &completed, false);
    assert_eq!(run.tasks["T1"], Task::Review);
    id
}

#[tokio::test]
async fn mcp_accept_binds_evidence_and_replays_persisted_result() {
    let database = Arc::new(fresh_in_memory_db().await);
    let folder = seed_folder(&database, "/project").await;
    let cid = seed_conversation(&database, folder, AgentType::Codex).await;
    let b = broker(database.clone()).await;
    let store = db(&b).unwrap();
    let key = session_key(cid);
    let dir = Path::new("/project");
    let submit = |request: Value| agent(&b, "main", cid, dir, request);
    let plan = parse(&json!({
        "goal": "查证",
        "members": [{"id":"a","name":"调查","candidates":[{"agent":"codex"}]}],
        "tasks": [
            {"id":"T1","memberId":"a","title":"查证","prompt":"复现","access":"read"},
            {"id":"T2","memberId":"a","title":"交付","prompt":"修复","access":"write","dependsOn":["T1"]}
        ]
    }))
    .unwrap();
    let mut run = Run::new(plan, Settings::default());
    run.approve().unwrap();
    let first = finish_review(&mut run);
    let old = json!({
        "op":"accept","taskId":"T1","runId":run.id,"revision":run.revision,
        "attemptId":first,"operationId":"accept-first"
    });

    run.task_action("user", "retry", "T1", None).unwrap();
    let second = finish_review(&mut run);
    let revision = run.revision;
    let session = Session {
        enabled: true,
        run: Some(run),
        connection: "main".into(),
        directory: "/project".into(),
        ..Default::default()
    };
    write(store, &key, &session).await.unwrap();

    assert!(submit(old.clone())
        .await
        .unwrap_err()
        .contains("方案已更新"));
    let mut stale_attempt = old;
    stale_attempt["revision"] = json!(revision);
    let mut ui_request = stale_attempt.clone();
    ui_request["conversationId"] = json!(cid);
    assert!(user(&b, ui_request.clone())
        .await
        .unwrap_err()
        .contains("执行已变更"));
    ui_request.as_object_mut().unwrap().remove("attemptId");
    assert!(user(&b, ui_request).await.is_err());
    assert!(submit(stale_attempt.clone())
        .await
        .unwrap_err()
        .contains("执行已变更"));
    let mut fresh = stale_attempt;
    fresh["attemptId"] = json!(second);
    fresh["operationId"] = json!("accept-second");
    let mut wrong_run = fresh.clone();
    wrong_run["runId"] = json!("previous-run");
    assert!(submit(wrong_run).await.unwrap_err().contains("轮次已变更"));
    let mut missing_operation = fresh.clone();
    missing_operation
        .as_object_mut()
        .unwrap()
        .remove("operationId");
    assert!(submit(missing_operation).await.is_err());

    let unchanged = read::<Session>(store, &key).await.unwrap().run.unwrap();
    assert_eq!(unchanged.tasks["T1"], Task::Review);
    assert_eq!(unchanged.tasks["T2"], Task::Waiting);
    assert_eq!(unchanged.attempts.len(), 2);

    let (original, duplicate) = tokio::join!(submit(fresh.clone()), submit(fresh.clone()));
    let original = original.unwrap();
    assert_eq!(original, json!({"accepted":true}));
    assert_eq!(duplicate.unwrap(), original);

    let reopened = broker(database.clone()).await;
    assert_eq!(
        agent(&reopened, "main", cid, dir, fresh.clone())
            .await
            .unwrap(),
        original
    );
    fresh["taskId"] = json!("T2");
    assert!(submit(fresh)
        .await
        .unwrap_err()
        .contains("operationId 已用于"));

    let saved = read::<Session>(store, &key).await.unwrap().run.unwrap();
    assert_eq!(saved.tasks["T1"], Task::Accepted);
    assert_eq!(
        saved.attempts.iter().filter(|a| a.task_id == "T2").count(),
        1
    );
}
