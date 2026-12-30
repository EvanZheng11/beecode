use sea_orm::{ConnectionTrait, Database, DbBackend, EntityTrait, Statement};
use sea_orm_migration::MigratorTrait;

use super::Migrator;
use crate::db::entities::{remote_delegation, remote_mention_grant};

#[tokio::test]
async fn upgrade_beecode_v0601_preserves_remote_grants_and_delegations() {
    let conn = Database::connect("sqlite::memory:")
        .await
        .expect("打开测试库");
    conn.execute_unprepared("PRAGMA foreign_keys=ON")
        .await
        .expect("启用外键");
    let released = Migrator::migrations()
        .iter()
        .position(|m| m.name() == "m20261221_000001_native_push")
        .expect("BeeCode v0.60.1 的最后一项迁移")
        + 1;
    let count = Migrator::migrations().len();
    assert_eq!(released, 76);
    assert!(count >= released + 10);
    Migrator::up(&conn, Some(released as u32))
        .await
        .expect("建立 BeeCode v0.60.1 数据库");

    conn.execute_unprepared(
        r#"
        INSERT INTO folder (id, name, path, last_opened_at, created_at, updated_at)
        VALUES (1, 'repo', '/test/repo', '2026-12-21T00:00:00Z', '2026-12-21T00:00:00Z', '2026-12-21T00:00:00Z');
        INSERT INTO conversation (id, folder_id, agent_type, external_id, kind, status, message_count, created_at, updated_at)
        VALUES (10, 1, 'codex', 'legacy-session', 'regular', 'completed', 1, '2026-12-21T00:00:00Z', '2026-12-21T00:00:00Z');
        INSERT INTO remote_workspace_connection (id, name, base_url, token, created_at, updated_at)
        VALUES (20, 'remote', 'https://remote.test', 'test-only', '2026-12-21T00:00:00Z', '2026-12-21T00:00:00Z');
        INSERT INTO remote_mention_grant (id, conversation_id, connection_id, remote_folder_id, created_at, last_mentioned_at)
        VALUES (30, 10, 20, 99, '2026-12-21T00:00:00Z', '2026-12-21T00:01:00Z');
        INSERT INTO remote_delegation (id, task_id, connection_id, parent_conversation_id, parent_tool_use_id,
            connection_name, remote_folder_id, remote_workspace, target_kind, target_ref, target_label, permissions,
            task_preview, run_id, remote_conversation_id, status, last_event_seq, result_text, result_subtype,
            created_at, updated_at, settled_at)
        VALUES (40, 'task-1', 20, 10, 'tool-1', 'remote', 99, '/remote/repo', 'agent', 'codex', 'Codex',
            'wait', 'legacy task', 'run-1', 120, 'completed', 7, 'legacy result', 'success',
            '2026-12-21T00:01:00Z', '2026-12-21T00:02:00Z', '2026-12-21T00:02:00Z');
        INSERT INTO personal_agent_history_doc (source, ref_id, part, role, body, weight, at)
        VALUES ('session', 10, '1:turn-1', 'agent', '保留旧会话正文', 1, '2026-12-21T00:00:00Z');
        "#,
    )
    .await
    .expect("写入旧会话、远程授权和委派快照");
    let grants = remote_mention_grant::Entity::find()
        .all(&conn)
        .await
        .unwrap();
    let delegations = remote_delegation::Entity::find().all(&conn).await.unwrap();
    assert_eq!(grants.len(), 1);
    assert_eq!(delegations.len(), 1);

    for _ in 0..2 {
        Migrator::up(&conn, None).await.expect("升级及再次启动");
        assert_eq!(
            Migrator::get_applied_migrations(&conn).await.unwrap().len(),
            count
        );
        assert_eq!(
            remote_mention_grant::Entity::find()
                .all(&conn)
                .await
                .unwrap(),
            grants
        );
        assert_eq!(
            remote_delegation::Entity::find().all(&conn).await.unwrap(),
            delegations
        );
        assert!(conn
            .query_all_raw(Statement::from_string(
                DbBackend::Sqlite,
                "PRAGMA foreign_key_check"
            ))
            .await
            .unwrap()
            .is_empty());
    }

    let old_message = conn
        .query_one_raw(Statement::from_string(
            DbBackend::Sqlite,
            "SELECT d.body FROM conversation_search_doc d \
             JOIN conversation c ON c.id = d.conversation_id \
             WHERE c.id = 10 AND c.external_id = 'legacy-session' AND d.item_id = 'old:1:turn-1'",
        ))
        .await
        .unwrap()
        .expect("远程授权所属旧会话的正文已迁入新搜索表");
    assert_eq!(
        old_message.try_get_by_index::<String>(0).unwrap(),
        "保留旧会话正文"
    );

    // 删除连接时撤销授权，保留委派历史与结果。删除父会话时移除委派。
    conn.execute_unprepared("DELETE FROM remote_workspace_connection WHERE id = 20")
        .await
        .unwrap();
    assert!(remote_mention_grant::Entity::find()
        .all(&conn)
        .await
        .unwrap()
        .is_empty());
    let mut detached = delegations[0].clone();
    detached.connection_id = None;
    assert_eq!(
        remote_delegation::Entity::find_by_id(40)
            .one(&conn)
            .await
            .unwrap(),
        Some(detached)
    );

    conn.execute_unprepared("DELETE FROM conversation WHERE id = 10")
        .await
        .unwrap();
    assert!(remote_delegation::Entity::find()
        .all(&conn)
        .await
        .unwrap()
        .is_empty());
}
