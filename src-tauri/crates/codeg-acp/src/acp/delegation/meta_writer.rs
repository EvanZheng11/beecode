//! `DelegationMetaWriter` — broker capability that attaches the live
//! delegation state onto the parent's active `delegate_to_agent`
//! tool-call. The shape written under `meta["codeg.delegation"]`
//! follows the convention documented at
//! [`crate::acp::session_state::ToolCallState::meta`].
//!
//! The broker calls this at three lifecycle points:
//!
//! 1. After `send_prompt_linked_for_delegation` returns Ok — sets
//!    `status: "running"` with the child's connection / conversation ids.
//! 2. In `complete_call` — sets `status: "completed"` (ok branch) or
//!    `status: "failed"` + `error_code` (err branch).
//! 3. In `cancel_by_parent` / `cancel_by_child_connection` — sets
//!    `status: "failed"` + `error_code: "canceled"`.
//!
//! Writes are skipped in two cases, both of which mean "there is no live
//! tool call to attach to":
//!   * the broker is operating on a synthetic `parent_tool_use_id` (the
//!     `"delegation-*"` UUID fallback) — no ACP `tool_call_id` exists at all;
//!   * the id names a call the current turn no longer holds (a terminal write
//!     for an async child that outlived its turn, or a `resume_delegation`
//!     pointing at an older turn's call) — see the guard in
//!     [`ConnectionManagerMetaWriter::write_meta`].
//!
//! Either way the frontend still recovers: `parseInput(input)` on the snapshot
//! path, the live `DelegationStarted`/`DelegationCompleted` binding, and
//! `commands::conversations::inject_delegation_meta` on a cold reload.

use async_trait::async_trait;
use std::sync::Arc;

use crate::acp::delegation::types::RemoteTaskInfo;
use crate::acp::manager::ConnectionManager;
use crate::acp::types::AcpEvent;
use crate::acp::emit::{emit_with_state, emit_with_state_gated};

/// Top-level key under which delegation state lives on a tool call's
/// `meta` object. Single source of truth — both the writer and the
/// frontend reader must spell it the same way.
pub const DELEGATION_META_KEY: &str = "codeg.delegation";

/// 远程委派的三个实时事件名（设计 7.4 表，wire 为 snake_case）。
///
/// 它们与 `delegation_started` / `delegation_completed` 并列而**不复用**后者：
/// 那两个事件的 `child_connection_id` / `child_conversation_id` 是必填的本机
/// 语义，远程任务没有本机子连接（设计 7.5）。
///
/// 注意：`AcpEvent`（`acp/types.rs`）当前没有对应变体，本轮也不能加，所以这三
/// 个事件暂时走 `EventEmitter` 的同名事件通道；后续由主智能体在 `AcpEvent` 里
/// 补上变体后，把 [`ConnectionManagerMetaWriter::write_remote_event`] 的
/// `emit_event` 换成 `emit_with_state`，状态更新与信封入队即可合并到同一临界区。
pub const REMOTE_DELEGATION_STARTED_EVENT: &str = "remote_delegation_started";
pub const REMOTE_DELEGATION_UPDATED_EVENT: &str = "remote_delegation_updated";
pub const REMOTE_DELEGATION_COMPLETED_EVENT: &str = "remote_delegation_completed";

/// 三个远程委派事件名是否属于本机制（其余名字一律不发，避免把未知事件
/// 撒到前端）。
pub fn is_remote_delegation_event(event_name: &str) -> bool {
    matches!(
        event_name,
        REMOTE_DELEGATION_STARTED_EVENT
            | REMOTE_DELEGATION_UPDATED_EVENT
            | REMOTE_DELEGATION_COMPLETED_EVENT
    )
}

/// Capability the broker uses to patch `meta["codeg.delegation"]` on
/// the parent connection's active `delegate_to_agent` tool call.
///
/// Errors are swallowed at the impl boundary: a missing parent
/// connection (e.g. user disconnected mid-delegation) or a stale
/// tool_use_id (e.g. parent turn already wrapped up) must not derail
/// the rest of the broker lifecycle, which still has to disconnect the
/// child and resolve the pending call.
#[async_trait]
pub trait DelegationMetaWriter: Send + Sync {
    async fn write_meta(
        &self,
        parent_connection_id: &str,
        parent_tool_use_id: &str,
        meta: serde_json::Value,
    );

    /// Restore a tool call's lost identity: rewrite its `title` and
    /// `raw_input` on the live `ToolCallState`. Used for calls the host
    /// announced identity-less (Cursor's `"MCP: tool"` with an empty input —
    /// the wire never re-sends title/arguments), once the companion
    /// round-trip reveals which codeg-mcp tool the call actually is and with
    /// what arguments. Default no-op so `NoopMetaWriter` and mocks that don't
    /// observe identity writes stay unchanged.
    async fn write_tool_call_identity(
        &self,
        _parent_connection_id: &str,
        _tool_call_id: &str,
        _title: &str,
        _raw_input: serde_json::Value,
    ) {
    }

    /// 发一条远程委派（跨机执行）的实时事件，并把它的状态并入父连接的快照。
    ///
    /// `event_name` 是 [`REMOTE_DELEGATION_STARTED_EVENT`] /
    /// [`REMOTE_DELEGATION_UPDATED_EVENT`] / [`REMOTE_DELEGATION_COMPLETED_EVENT`]
    /// 之一；`payload` 是 snake_case 事件载荷（含 `parent_connection_id`、
    /// `parent_tool_use_id`、`task_id`、`remote`、`status` 等，见设计 7.4）。
    ///
    /// 默认空实现，`NoopMetaWriter` 与不关心远程事件的 mock 保持不变。
    async fn write_remote_event(
        &self,
        _parent_connection_id: &str,
        _event_name: &str,
        _payload: serde_json::Value,
    ) {
    }
}

/// Default writer used when the broker is constructed via the
/// short-form `DelegationBroker::new` (most test callsites). Silently
/// drops every write — the broker's correctness is observable through
/// its outcomes and pending-call accounting, not through meta emits.
#[derive(Default, Clone)]
pub struct NoopMetaWriter;

#[async_trait]
impl DelegationMetaWriter for NoopMetaWriter {
    async fn write_meta(
        &self,
        _parent_connection_id: &str,
        _parent_tool_use_id: &str,
        _meta: serde_json::Value,
    ) {
    }
}

/// Production impl backed by `ConnectionManager`. Emits an
/// `AcpEvent::ToolCallUpdate` carrying only the `meta` field so the
/// existing `apply_tool_call_update` merge path (partial-update
/// preservation of locations / images / content / etc.) is reused
/// without duplicating the patch logic.
#[derive(Clone)]
pub struct ConnectionManagerMetaWriter {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait]
impl DelegationMetaWriter for ConnectionManagerMetaWriter {
    async fn write_meta(
        &self,
        parent_connection_id: &str,
        parent_tool_use_id: &str,
        meta: serde_json::Value,
    ) {
        let Some((state_arc, emitter)) = self
            .manager
            .get_state_and_emitter(parent_connection_id)
            .await
        else {
            return;
        };
        // Only patch a tool call that is ACTUALLY live in the current turn.
        //
        // `upsert_tool_call` inserts on miss, so emitting for an id the turn no
        // longer holds would MINT a brand-new, otherwise-empty tool call
        // carrying nothing but this meta — and the frontend's
        // `inferLiveToolName` reads "has codeg.delegation meta" as
        // `delegate_to_agent`, so that empty entry renders as a full (phantom)
        // delegation card. It is live-only state, so it vanishes on reload:
        // exactly the live/history divergence users see.
        //
        // Two writes legitimately land after the parent turn ended and
        // `TurnComplete` cleared `active_tool_calls`: an async child that
        // finishes later (`finalize_delegation`), and `resume_delegation`,
        // whose `parent_tool_use_id` comes off the child's DB row and usually
        // names a call from an older turn — or an older process entirely.
        // Neither needs this write: the card's terminal state is recovered from
        // the `DelegationCompleted`/`DelegationStarted` events (live binding)
        // and from `commands::conversations::inject_delegation_meta` on reload.
        //
        // The check MUST be the gate rather than a separate read-lock probe:
        // these writes are driven by the child's lifecycle and race the parent
        // turn by nature, so a probe that released the lock before emitting
        // would let a `TurnComplete` land in the gap and re-mint the very
        // phantom this guards against. `emit_with_state_gated` evaluates the
        // predicate under the same write lock that applies the event.
        emit_with_state_gated(
            &state_arc,
            &emitter,
            AcpEvent::ToolCallUpdate {
                tool_call_id: parent_tool_use_id.to_string(),
                title: None,
                status: None,
                content: None,
                raw_input: None,
                raw_output: None,
                raw_output_append: None,
                locations: None,
                meta: Some(meta),
                images: None,
            },
            |s| s.active_tool_calls.contains_key(parent_tool_use_id),
        )
        .await;
    }

    async fn write_tool_call_identity(
        &self,
        parent_connection_id: &str,
        tool_call_id: &str,
        title: &str,
        raw_input: serde_json::Value,
    ) {
        let Some((state_arc, emitter)) = self
            .manager
            .get_state_and_emitter(parent_connection_id)
            .await
        else {
            return;
        };
        // `raw_input` rides as serialized JSON text: `upsert_tool_call` pushes
        // it as the latest chunk and re-parses it, so the full arguments
        // replace the announcement's empty `{}` on the live state (and on the
        // frontend, whose adapter applies the same latest-parseable-chunk
        // rule).
        emit_with_state(
            &state_arc,
            &emitter,
            AcpEvent::ToolCallUpdate {
                tool_call_id: tool_call_id.to_string(),
                title: Some(title.to_string()),
                status: None,
                content: None,
                raw_input: Some(raw_input.to_string()),
                raw_output: None,
                raw_output_append: None,
                locations: None,
                meta: None,
                images: None,
            },
        )
        .await;
    }

    /// 远程委派的实时事件 + 快照状态，两件事一起做。
    ///
    /// 顺序是"先状态、后事件"，不是反过来：客户端在两者之间 attach 时，读到的
    /// 快照里已经包含这次状态更新（前端再用同一个 `task_id` 收到事件是幂等的
    /// 覆盖），所以刷新重生（replay）不会漏掉任何一步——包括**终态**。这一点
    /// 比 `write_meta` 的守卫更宽松：终态往往在父回合结束之后才到，那时父工具
    /// 调用已经不在 `active_tool_calls` 里，meta 写不进去，卡片只能靠这份快照
    /// 或冷加载恢复。
    async fn write_remote_event(
        &self,
        parent_connection_id: &str,
        event_name: &str,
        payload: serde_json::Value,
    ) {
        if !is_remote_delegation_event(event_name) {
            tracing::warn!(target: "codeg_lib::acp::delegation::meta_writer",
                event_name,
                parent_connection_id,
                "[委托][远程] 未知事件名，丢弃"
            );
            return;
        }
        let Some((state_arc, emitter)) = self
            .manager
            .get_state_and_emitter(parent_connection_id)
            .await
        else {
            // 父连接已经断开：没有快照可写，也没有客户端可发。远程任务本身
            // 的状态仍在 `remote_delegation` 表里，冷加载照常可见。
            return;
        };
        // 归属由父连接决定，不让载荷里缺字段的连接 id 决定事件落到谁身上。
        let mut payload = payload;
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "parent_connection_id".into(),
                serde_json::Value::String(parent_connection_id.to_string()),
            );
        }
        // 统一经 ACP 信封广播并更新快照，前端实时订阅与刷新重放使用同一事件。
        let event = match event_name {
            "remote_delegation_started" => AcpEvent::RemoteDelegationStarted { payload },
            "remote_delegation_updated" => AcpEvent::RemoteDelegationUpdated { payload },
            "remote_delegation_completed" => AcpEvent::RemoteDelegationCompleted { payload },
            _ => return,
        };
        emit_with_state(&state_arc, &emitter, event).await;
    }
}

#[cfg(any(test, feature = "test-utils"))]
pub mod mock {
    use super::*;
    use tokio::sync::Mutex;

    /// Records every call so broker tests can assert the meta lifecycle
    /// (running → completed/failed) was driven correctly. No-op on the
    /// emit side — the broker is the unit under test, not the event
    /// fanout.
    #[derive(Default)]
    pub struct MockMetaWriter {
        pub calls: Mutex<Vec<MetaWriteCall>>,
        pub identity_calls: Mutex<Vec<IdentityWriteCall>>,
        pub remote_calls: Mutex<Vec<RemoteWriteCall>>,
    }

    #[derive(Debug, Clone)]
    pub struct MetaWriteCall {
        pub parent_connection_id: String,
        pub parent_tool_use_id: String,
        pub meta: serde_json::Value,
    }

    /// 一条远程委派事件的记录（事件名 + 载荷），供 broker 侧测试断言
    /// started / updated / completed 的归属与顺序。
    #[derive(Debug, Clone)]
    pub struct RemoteWriteCall {
        pub parent_connection_id: String,
        pub event_name: String,
        pub payload: serde_json::Value,
    }

    #[derive(Debug, Clone)]
    pub struct IdentityWriteCall {
        pub parent_connection_id: String,
        pub tool_call_id: String,
        pub title: String,
        pub raw_input: serde_json::Value,
    }

    impl MockMetaWriter {
        pub fn new() -> Self {
            Self::default()
        }

        pub async fn snapshot(&self) -> Vec<MetaWriteCall> {
            self.calls.lock().await.clone()
        }

        pub async fn identity_snapshot(&self) -> Vec<IdentityWriteCall> {
            self.identity_calls.lock().await.clone()
        }

        pub async fn remote_snapshot(&self) -> Vec<RemoteWriteCall> {
            self.remote_calls.lock().await.clone()
        }
    }

    #[async_trait]
    impl DelegationMetaWriter for MockMetaWriter {
        async fn write_meta(
            &self,
            parent_connection_id: &str,
            parent_tool_use_id: &str,
            meta: serde_json::Value,
        ) {
            self.calls.lock().await.push(MetaWriteCall {
                parent_connection_id: parent_connection_id.to_string(),
                parent_tool_use_id: parent_tool_use_id.to_string(),
                meta,
            });
        }

        async fn write_tool_call_identity(
            &self,
            parent_connection_id: &str,
            tool_call_id: &str,
            title: &str,
            raw_input: serde_json::Value,
        ) {
            self.identity_calls.lock().await.push(IdentityWriteCall {
                parent_connection_id: parent_connection_id.to_string(),
                tool_call_id: tool_call_id.to_string(),
                title: title.to_string(),
                raw_input,
            });
        }

        async fn write_remote_event(
            &self,
            parent_connection_id: &str,
            event_name: &str,
            payload: serde_json::Value,
        ) {
            self.remote_calls.lock().await.push(RemoteWriteCall {
                parent_connection_id: parent_connection_id.to_string(),
                event_name: event_name.to_string(),
                payload,
            });
        }
    }
}

/// Helper to construct the canonical `meta["codeg.delegation"]` value.
/// Keeps the schema in one place so the writer impls and the broker
/// callsites can't drift apart on field naming.
#[allow(clippy::too_many_arguments)]
pub fn build_delegation_meta(
    status: &str,
    child_connection_id: Option<&str>,
    child_conversation_id: Option<i32>,
    error_code: Option<&str>,
    text_preview: Option<&str>,
    duration_ms: Option<u64>,
    task_preview: Option<&str>,
    task_id: Option<&str>,
    assistant: Option<&crate::acp::delegation::types::AssistantRef>,
) -> serde_json::Value {
    let mut inner = serde_json::Map::new();
    inner.insert(
        "status".to_string(),
        serde_json::Value::String(status.to_string()),
    );
    if let Some(id) = child_connection_id {
        inner.insert(
            "child_connection_id".to_string(),
            serde_json::Value::String(id.to_string()),
        );
    }
    if let Some(id) = child_conversation_id {
        inner.insert(
            "child_conversation_id".to_string(),
            serde_json::Value::Number(serde_json::Number::from(id)),
        );
    }
    if let Some(code) = error_code {
        inner.insert(
            "error_code".to_string(),
            serde_json::Value::String(code.to_string()),
        );
    }
    // Inline result preview so a parent-side snapshot replay after a refresh can
    // render the completed result without the live `delegation_completed` event
    // (which carries the same preview). Only set on the terminal `completed`
    // write; `None` everywhere else.
    if let Some(preview) = text_preview {
        inner.insert(
            "text_preview".to_string(),
            serde_json::Value::String(preview.to_string()),
        );
    }
    // Carry the broker-measured elapsed time so a parent-side snapshot replay
    // after a refresh shows the execution duration without the live
    // `delegation_completed` event. Set on the terminal writes (completed /
    // failed / canceled); `None` for the running write — same survival semantics
    // as `text_preview` above. NOTE: the live event only carries duration on its
    // `Ok` summary, so for failed/canceled the duration is meta-only (the live
    // card shows none until refresh, when this meta supplies it).
    if let Some(ms) = duration_ms {
        inner.insert(
            "duration_ms".to_string(),
            serde_json::Value::Number(serde_json::Number::from(ms)),
        );
    }
    // Task text preview + broker task id. The frontend card falls back to
    // these when the tool call's `raw_input` never carried the arguments
    // (Cursor's identity-less MCP announcements) and the live binding is gone
    // (page refresh, persisted transcript). Carried on EVERY write — meta is
    // replace-wholesale on the ToolCallState (`upsert_tool_call`), so a
    // terminal write that omitted them would erase what the running write
    // supplied.
    if let Some(task) = task_preview {
        inner.insert(
            "task_preview".to_string(),
            serde_json::Value::String(task.to_string()),
        );
    }
    if let Some(id) = task_id {
        inner.insert(
            "task_id".to_string(),
            serde_json::Value::String(id.to_string()),
        );
    }
    // The assistant the task runs as, on EVERY write for the same
    // replace-wholesale reason as the task fields above: the card of a host
    // that announced the call identity-less (Cursor) has nothing else to draw
    // the assistant from once the live binding is gone.
    if let Some(a) = assistant {
        inner.insert(
            "assistant_id".to_string(),
            serde_json::Value::Number(serde_json::Number::from(a.id)),
        );
        inner.insert(
            "assistant_name".to_string(),
            serde_json::Value::String(a.name.clone()),
        );
        // The owner's assistant it runs as: with it, `assistant_id` is that
        // assistant's row, not the collaboration settings' one.
        if let Some(uid) = a.bot_uid.as_deref() {
            inner.insert(
                "bot_uid".to_string(),
                serde_json::Value::String(uid.to_string()),
            );
        }
    }
    let mut outer = serde_json::Map::new();
    outer.insert(
        DELEGATION_META_KEY.to_string(),
        serde_json::Value::Object(inner),
    );
    serde_json::Value::Object(outer)
}

/// 构造远程委派（跨机执行）的 canonical `meta["codeg.delegation"]`。
///
/// 场景是"任务在远程机器上跑，本机没有子智能体"：`child_connection_id` /
/// `child_conversation_id` 一律不写（AC1 要求元数据里没有任何本机 child 字段，
/// 也不能拿远程会话 id 冒充本机 id），改为写入一个 `remote` 子对象
/// （`RemoteTaskInfo`，设计 7.5）。`status` 用远程自己的状态词
/// （`reserving/running/blocked/unreachable/completed/failed/canceled`），前端
/// 卡片据此走远程展示分支。
///
/// 其余字段与 [`build_delegation_meta`] 同义、同"整份替换"语义：`meta` 在
/// `ToolCallState` 上是整体覆盖的，所以 `task_id` / `task_preview` / `remote`
/// 这类身份字段每次写入都必须带上，否则终态那次写入会把运行期写入的身份抹掉。
#[allow(clippy::too_many_arguments)]
pub fn build_remote_delegation_meta(
    status: &str,
    remote: &RemoteTaskInfo,
    error_code: Option<&str>,
    text_preview: Option<&str>,
    duration_ms: Option<u64>,
    task_preview: Option<&str>,
    task_id: Option<&str>,
) -> serde_json::Value {
    // 本机 child 槽位全部为空：远程任务在本机没有子连接、子会话。
    let mut meta = build_delegation_meta(
        status,
        None,
        None,
        error_code,
        text_preview,
        duration_ms,
        task_preview,
        task_id,
        None,
    );
    if let Some(inner) = meta
        .get_mut(DELEGATION_META_KEY)
        .and_then(|v| v.as_object_mut())
    {
        match serde_json::to_value(remote) {
            Ok(value) => {
                inner.insert("remote".to_string(), value);
            }
            Err(error) => {
                // 只会发生在 RemoteTaskInfo 无法序列化这种编译期就该发现的问题。
                tracing::warn!(target: "codeg_lib::acp::delegation::meta_writer", "[委托][远程] 远程任务信息序列化失败: {error}");
            }
        }
    }
    meta
}

/// True when the broker handed out a synthetic placeholder
/// `parent_tool_use_id` (no matching ACP tool_call_id exists). Skipping
/// meta writes for these avoids spamming `ToolCallUpdate` events with a
/// tool_call_id that no live `ToolCallState` will ever match.
pub fn is_synthetic_parent_tool_use_id(id: &str) -> bool {
    id.starts_with("delegation-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_meta_includes_provided_fields() {
        let v = build_delegation_meta(
            "running",
            Some("conn-1"),
            Some(42),
            None,
            None,
            None,
            Some("run the tests"),
            Some("task-abc"),
            None,
        );
        let inner = v.get(DELEGATION_META_KEY).unwrap().as_object().unwrap();
        assert_eq!(inner.get("status").unwrap().as_str().unwrap(), "running");
        assert_eq!(
            inner.get("child_connection_id").unwrap().as_str().unwrap(),
            "conn-1"
        );
        assert_eq!(
            inner
                .get("child_conversation_id")
                .unwrap()
                .as_i64()
                .unwrap(),
            42
        );
        assert!(inner.get("error_code").is_none());
        // No duration on the running write.
        assert!(inner.get("duration_ms").is_none());
        assert_eq!(
            inner.get("task_preview").unwrap().as_str().unwrap(),
            "run the tests"
        );
        assert_eq!(inner.get("task_id").unwrap().as_str().unwrap(), "task-abc");
    }

    #[test]
    fn build_meta_with_error_code() {
        let v = build_delegation_meta("failed", None, Some(7), Some("timeout"), None, None, None, None, None);
        let inner = v.get(DELEGATION_META_KEY).unwrap().as_object().unwrap();
        assert_eq!(inner.get("status").unwrap().as_str().unwrap(), "failed");
        assert_eq!(
            inner.get("error_code").unwrap().as_str().unwrap(),
            "timeout"
        );
        assert!(inner.get("child_connection_id").is_none());
        assert!(inner.get("task_preview").is_none());
        assert!(inner.get("task_id").is_none());
    }

    #[test]
    fn build_meta_includes_duration_on_terminal_write() {
        let v = build_delegation_meta(
            "completed",
            Some("conn-1"),
            Some(42),
            None,
            None,
            Some(1234),
            None,
            None,
            None,
        );
        let inner = v.get(DELEGATION_META_KEY).unwrap().as_object().unwrap();
        assert_eq!(inner.get("duration_ms").unwrap().as_u64().unwrap(), 1234);
    }

    #[test]
    fn synthetic_id_detection() {
        assert!(is_synthetic_parent_tool_use_id(
            "delegation-3b4a5c6d-7e8f-90ab-cdef-1234567890ab"
        ));
        assert!(!is_synthetic_parent_tool_use_id("tu_real_acp_id"));
        assert!(!is_synthetic_parent_tool_use_id(""));
    }

    /// `upsert_tool_call` inserts on miss, so an unguarded write for an id the
    /// turn already released would mint an empty, meta-only tool call — which
    /// the frontend renders as a full (phantom) delegation card that vanishes
    /// on reload. Both post-turn writers hit this: a child finishing after its
    /// parent turn ended, and `resume_delegation` (whose `parent_tool_use_id`
    /// comes off the DB row and names an older turn's call).
    #[tokio::test]
    async fn write_meta_skips_a_tool_call_the_turn_no_longer_holds() {
        use crate::models::agent::AgentType;
        use crate::web::event_bridge::EventEmitter;

        let manager = Arc::new(ConnectionManager::new());
        manager
            .insert_test_connection("p1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let writer = ConnectionManagerMetaWriter {
            manager: manager.clone(),
        };
        let state = manager.get_state("p1").await.expect("test connection state");

        // While the parent's `delegate_to_agent` call is live, the write lands.
        state.write().await.apply_event(&AcpEvent::ToolCall {
            tool_call_id: "tu-1".into(),
            title: "delegate_to_agent".into(),
            kind: "other".into(),
            status: "in_progress".into(),
            content: None,
            raw_input: None,
            raw_output: None,
            locations: None,
            meta: None,
            images: None,
        });
        writer
            .write_meta(
                "p1",
                "tu-1",
                build_delegation_meta("running", None, Some(9), None, None, None, None, None, None),
            )
            .await;
        assert!(
            state.read().await.active_tool_calls["tu-1"].meta.is_some(),
            "meta lands on a call the current turn still holds"
        );

        // TurnComplete clears `active_tool_calls`; a later write must not
        // resurrect the id.
        state.write().await.apply_event(&AcpEvent::TurnComplete {
            origin: Default::default(),
            agents_at_work: false,
            failure: None,
            session_id: "ext".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        });
        writer
            .write_meta(
                "p1",
                "tu-1",
                build_delegation_meta("completed", None, Some(9), None, None, None, None, None, None),
            )
            .await;
        assert!(
            state.read().await.active_tool_calls.is_empty(),
            "no phantom tool call minted for a call the turn already released"
        );
    }

    // ── 远程委派（跨机执行）：meta / 事件 / 快照重放 ──────────────────────

    fn remote_info(connection_id: i32) -> RemoteTaskInfo {
        RemoteTaskInfo {
            connection_id,
            connection_name: "构建机".into(),
            run_id: "run-1".into(),
            conversation_id: Some(77),
            link: Some("codeg://session/77".into()),
            worktree: Some(crate::cli_run::wire::WorktreeInfo {
                path: "/srv/repo-wt".into(),
                branch: "codeg/remote-1".into(),
            }),
        }
    }

    fn remote_event(status: &str) -> serde_json::Value {
        serde_json::json!({
            "parent_connection_id": "p1",
            "parent_tool_use_id": "tu-remote",
            "task_id": "task-remote",
            "status": status,
            "remote": serde_json::to_value(remote_info(3)).unwrap(),
            "task_preview": "远程跑一遍测试",
        })
    }

    /// AC1：canonical meta 是 snake_case 的远程形状，且**不含**本机 child 字段
    /// ——远程会话 id 只能出现在 `remote.conversation_id` 里。
    #[test]
    fn build_remote_meta_carries_remote_but_no_local_child_fields() {
        let meta = build_remote_delegation_meta(
            "running",
            &remote_info(3),
            None,
            None,
            None,
            Some("远程跑一遍测试"),
            Some("task-remote"),
        );
        let inner = meta.get(DELEGATION_META_KEY).unwrap().as_object().unwrap();
        assert_eq!(inner.get("status").unwrap().as_str().unwrap(), "running");
        assert_eq!(
            inner.get("task_id").unwrap().as_str().unwrap(),
            "task-remote"
        );
        assert_eq!(
            inner.get("task_preview").unwrap().as_str().unwrap(),
            "远程跑一遍测试"
        );
        assert!(
            inner.get("child_connection_id").is_none(),
            "远程任务没有本机子连接"
        );
        assert!(
            inner.get("child_conversation_id").is_none(),
            "远程会话 id 不能塞进本机 child 字段"
        );
        let remote = inner.get("remote").unwrap().as_object().unwrap();
        assert_eq!(remote.get("connection_id").unwrap().as_i64(), Some(3));
        assert_eq!(
            remote.get("connection_name").unwrap().as_str().unwrap(),
            "构建机"
        );
        assert_eq!(remote.get("run_id").unwrap().as_str().unwrap(), "run-1");
        assert_eq!(remote.get("conversation_id").unwrap().as_i64(), Some(77));
        assert_eq!(
            remote.get("link").unwrap().as_str().unwrap(),
            "codeg://session/77"
        );
        assert_eq!(
            remote.get("worktree").unwrap().get("branch").unwrap().as_str(),
            Some("codeg/remote-1")
        );
    }

    /// 终态写入同样保留 task id / remote / 预览与耗时：`meta` 是整份替换的，
    /// 终态那次少了身份字段，刷新后的卡片就认不出这是哪个远程任务。
    #[test]
    fn build_remote_meta_terminal_keeps_identity_and_result() {
        let meta = build_remote_delegation_meta(
            "completed",
            &remote_info(3),
            None,
            Some("全部通过"),
            Some(4321),
            Some("远程跑一遍测试"),
            Some("task-remote"),
        );
        let inner = meta.get(DELEGATION_META_KEY).unwrap().as_object().unwrap();
        assert_eq!(inner.get("status").unwrap().as_str().unwrap(), "completed");
        assert_eq!(
            inner.get("text_preview").unwrap().as_str().unwrap(),
            "全部通过"
        );
        assert_eq!(inner.get("duration_ms").unwrap().as_u64(), Some(4321));
        assert_eq!(
            inner.get("task_id").unwrap().as_str().unwrap(),
            "task-remote"
        );
        assert_eq!(
            inner
                .get("remote")
                .unwrap()
                .get("connection_id")
                .unwrap()
                .as_i64(),
            Some(3)
        );
        assert!(inner.get("child_conversation_id").is_none());
    }

    /// AC2：远程事件写入父连接的 `active_remote_delegations`，并出现在快照里。
    #[tokio::test]
    async fn write_remote_event_updates_snapshot_state() {
        use crate::models::agent::AgentType;
        use crate::web::event_bridge::EventEmitter;

        let manager = Arc::new(ConnectionManager::new());
        manager
            .insert_test_connection("p1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let writer = ConnectionManagerMetaWriter {
            manager: manager.clone(),
        };
        writer
            .write_remote_event(
                "p1",
                REMOTE_DELEGATION_STARTED_EVENT,
                remote_event("running"),
            )
            .await;

        let state = manager.get_state("p1").await.expect("test connection state");
        let snapshot = state.read().await.to_snapshot();
        assert_eq!(snapshot.active_remote_delegations.len(), 1);
        let entry = &snapshot.active_remote_delegations[0];
        assert_eq!(entry.get("task_id").unwrap().as_str(), Some("task-remote"));
        assert_eq!(entry.get("status").unwrap().as_str(), Some("running"));
        assert_eq!(
            entry.get("parent_tool_use_id").unwrap().as_str(),
            Some("tu-remote")
        );
        assert_eq!(
            entry.get("parent_connection_id").unwrap().as_str(),
            Some("p1"),
            "归属由父连接决定"
        );
        assert_eq!(
            entry.get("remote").unwrap().get("run_id").unwrap().as_str(),
            Some("run-1")
        );
        // 快照序列化也带出该字段（前端读 snake_case）。
        let json = serde_json::to_value(&snapshot).unwrap();
        assert!(json.get("active_remote_delegations").is_some());
    }

    /// AC2 的关键一条：终态常常在父回合结束**之后**才到（父工具调用已被
    /// `TurnComplete` 清掉，`write_meta` 会跳过），快照仍必须能重放出终态，
    /// 否则刷新后的卡片永远停在 running。
    #[tokio::test]
    async fn remote_terminal_survives_parent_turn_complete() {
        use crate::models::agent::AgentType;
        use crate::web::event_bridge::EventEmitter;

        let manager = Arc::new(ConnectionManager::new());
        manager
            .insert_test_connection("p1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let writer = ConnectionManagerMetaWriter {
            manager: manager.clone(),
        };
        let state = manager.get_state("p1").await.expect("test connection state");

        writer
            .write_remote_event(
                "p1",
                REMOTE_DELEGATION_STARTED_EVENT,
                remote_event("running"),
            )
            .await;
        state.write().await.apply_event(&AcpEvent::TurnComplete {
            agents_at_work: false,
            failure: None,
            origin: crate::acp::types::TurnCompletionOrigin::Prompt,
            session_id: "ext".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        });
        writer
            .write_remote_event(
                "p1",
                REMOTE_DELEGATION_COMPLETED_EVENT,
                serde_json::json!({
                    "parent_connection_id": "p1",
                    "parent_tool_use_id": "tu-remote",
                    "task_id": "task-remote",
                    "status": "completed",
                    "result_preview": "全部通过",
                    "duration_ms": 4321,
                }),
            )
            .await;

        let snapshot = state.read().await.to_snapshot();
        assert_eq!(snapshot.active_remote_delegations.len(), 1);
        let entry = &snapshot.active_remote_delegations[0];
        assert_eq!(entry.get("status").unwrap().as_str(), Some("completed"));
        assert_eq!(
            entry.get("result_preview").unwrap().as_str(),
            Some("全部通过")
        );
        assert_eq!(entry.get("duration_ms").unwrap().as_u64(), Some(4321));
        // updated/completed 不带 remote：合并时不能把 started 写入的身份抹掉。
        assert_eq!(
            entry.get("remote").unwrap().get("run_id").unwrap().as_str(),
            Some("run-1")
        );
        // 既有约束不变：父工具调用仍然被 TurnComplete 清空，不会冒出幻影卡片。
        assert!(state.read().await.active_tool_calls.is_empty());
    }

    /// 未知事件名不落快照、不广播：这个通道只认三个远程事件。
    #[tokio::test]
    async fn write_remote_event_ignores_unknown_event_names() {
        use crate::models::agent::AgentType;
        use crate::web::event_bridge::EventEmitter;

        let manager = Arc::new(ConnectionManager::new());
        manager
            .insert_test_connection("p1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let writer = ConnectionManagerMetaWriter {
            manager: manager.clone(),
        };
        writer
            .write_remote_event("p1", "delegation_started", remote_event("running"))
            .await;
        let state = manager.get_state("p1").await.expect("test connection state");
        assert!(state.read().await.active_remote_delegations.is_empty());
    }

    /// 父连接已断开时静默返回：远程任务的状态仍在本机表里，冷加载可见。
    #[tokio::test]
    async fn write_remote_event_tolerates_a_missing_parent_connection() {
        let manager = Arc::new(ConnectionManager::new());
        let writer = ConnectionManagerMetaWriter {
            manager: manager.clone(),
        };
        writer
            .write_remote_event(
                "gone",
                REMOTE_DELEGATION_STARTED_EVENT,
                remote_event("running"),
            )
            .await;
    }
}
