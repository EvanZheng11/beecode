//! Where a timeline row stands in the turn that was running when it was
//! written: the turn's reply row (`turn_reply_id`) and the step the turn was
//! on (`turn_step`), so the page lays a turn's texts and the cards written
//! during it out in the order they came. A reply row names itself
//! (`turn_reply_id` = its own id): a turn laid out that way. Written once,
//! when the row is; rows from before have neither and are laid out as they
//! always were.

use sea_orm_migration::prelude::*;
use sea_orm_migration::sea_orm::{ConnectionTrait, TransactionTrait};

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        // 先取得 SQLite 写锁，使列检查和结构变更处于同一写事务中。
        txn.execute_unprepared("UPDATE seaql_migrations SET version = version WHERE 0")
            .await?;
        let manager = SchemaManager::new(&txn);
        let table = PersonalAgentTimeline::Table;
        for column in [
            PersonalAgentTimeline::TurnReplyId,
            PersonalAgentTimeline::TurnStep,
        ] {
            if manager.has_column(table.to_string(), column.to_string()).await? {
                continue;
            }
            manager
                .alter_table(
                    Table::alter()
                        .table(table)
                        .add_column(ColumnDef::new(column).integer().null())
                        .to_owned(),
                )
                .await?;
        }
        txn.commit().await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        txn.execute_unprepared("UPDATE seaql_migrations SET version = version WHERE 0")
            .await?;
        let manager = SchemaManager::new(&txn);
        let table = PersonalAgentTimeline::Table;
        for column in [
            PersonalAgentTimeline::TurnReplyId,
            PersonalAgentTimeline::TurnStep,
        ] {
            if !manager.has_column(table.to_string(), column.to_string()).await? {
                continue;
            }
            manager
                .alter_table(
                    Table::alter()
                        .table(table)
                        .drop_column(column)
                        .to_owned(),
                )
                .await?;
        }
        txn.commit().await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum PersonalAgentTimeline {
    Table,
    TurnReplyId,
    TurnStep,
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, DbBackend, Statement};
    use sea_orm_migration::{MigratorTrait, SchemaManager};

    use crate::db::migration::Migrator;

    /// 旧记录保留，升级和回退都能从只处理了一列的状态恢复。
    #[tokio::test]
    async fn timeline_turn_migration_resumes_and_preserves_old_rows() {
        let conn = Database::connect("sqlite::memory:").await.expect("db");
        let idx = <Migrator as MigratorTrait>::migrations()
            .iter()
            .position(|m| {
                m.name()
                    .contains("m20261206_000001_personal_agent_turn_step")
            })
            .expect("migration is registered");
        Migrator::up(&conn, Some(idx as u32))
            .await
            .expect("released");
        conn.execute_unprepared(
            "INSERT INTO personal_agent_timeline (id, kind, body, created_at, updated_at, bot_id) \
             VALUES (7, 'owner', 'hi', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 1)",
        )
        .await
        .expect("row");
        conn.execute_unprepared(
            "ALTER TABLE personal_agent_timeline ADD COLUMN turn_reply_id INTEGER NULL",
        )
        .await
        .expect("partial upgrade");
        Migrator::up(&conn, Some(1)).await.expect("upgrade");
        let row = conn
            .query_one_raw(Statement::from_string(
                DbBackend::Sqlite,
                "SELECT turn_reply_id IS NULL AND turn_step IS NULL FROM personal_agent_timeline WHERE id = 7"
                    .to_owned(),
            ))
            .await
            .expect("query")
            .expect("row");
        assert!(row.try_get_by_index::<bool>(0).expect("flag"));

        conn.execute_unprepared("ALTER TABLE personal_agent_timeline DROP COLUMN turn_reply_id")
            .await
            .expect("partial downgrade");
        Migrator::down(&conn, Some(1)).await.expect("downgrade");
        let manager = SchemaManager::new(&conn);
        assert!(!manager
            .has_column("personal_agent_timeline", "turn_step")
            .await
            .expect("column check"));
        let row = conn
            .query_one_raw(Statement::from_string(
                DbBackend::Sqlite,
                "SELECT body FROM personal_agent_timeline WHERE id = 7",
            ))
            .await
            .expect("query")
            .expect("old row");
        assert_eq!(row.try_get_by_index::<String>(0).expect("body"), "hi");
    }
}
