//! `ConnectionSpawner` trait — the subset of `ConnectionManager` capabilities
//! that the delegation broker needs. Defined as a trait so:
//!
//! 1. The broker can be unit-tested with a `MockSpawner` (no real ACP
//!    processes, no DB writes).
//! 2. Future cross-host / remote-agent work (v3+) can plug in a different
//!    backend without touching the broker.
//!
//! The concrete impl on `Arc<ConnectionManager>` lives in
//! `acp::manager` next to the existing `ConnectionManager` methods to keep
//! the manager's surface area contiguous.

use std::collections::BTreeMap;
use std::sync::{
    atomic::{AtomicU32, Ordering},
    Arc, OnceLock,
};

use tokio::sync::mpsc;

use async_trait::async_trait;

use crate::models::agent::AgentType;

pub use super::link::{AssistantLink, DelegationLink};

#[derive(Debug, thiserror::Error)]
pub enum SpawnerError {
    #[error("spawn failed: {0}")]
    Spawn(String),
    #[error("send prompt failed: {0}")]
    Send(String),
    #[error("disconnect failed: {0}")]
    Disconnect(String),
    #[error("cancel failed: {0}")]
    Cancel(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TeamAccess {
    Read,
    Write,
}

/// 在握手、配置和正文准入之前交给执行记录的子连接回收凭据。
#[derive(Clone)]
pub struct TeamSpawn {
    pub access: TeamAccess,
    pub child: Arc<OnceLock<TeamChild>>,
}

pub enum TeamChild {
    Tracked {
        pid: Arc<AtomicU32>,
        commands: mpsc::Sender<crate::acp::connection::ConnectionCommand>,
    },
    Unconfirmed,
}

impl TeamChild {
    pub(super) fn may_be_live(&self) -> bool {
        match self {
            // 接收端关闭前仍可能启动进程，不能把尚未填入的 PID 当成已退出。
            Self::Tracked { pid, commands } => {
                !commands.is_closed() || pid.load(Ordering::SeqCst) != 0
            }
            Self::Unconfirmed => true,
        }
    }
}

#[derive(Debug)]
pub struct TeamLaunchOptions {
    pub access: TeamAccess,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub config_values: BTreeMap<String, String>,
    pub strict_effort: bool,
}

#[derive(Debug)]
pub struct TeamSelection {
    pub agent: AgentType,
    pub model: Option<String>,
    pub effort: Option<String>,
}

/// 只有模型或强度这一候选自身已确定不合格，才允许自动尝试下一组。
#[derive(Debug, thiserror::Error)]
pub enum TeamSetupError {
    #[error("{0}")]
    CandidateUnavailable(String),
    #[error("{0}")]
    Blocked(String),
}

/// Result of [`ConnectionSpawner::spawn_for_resume`]: the connection now
/// hosting the resumed agent session, plus whether it was DEDUP-REUSED from an
/// already-live connection rather than freshly spawned (the manager reuses a
/// live connection for the same (agent, working_dir, session_id) — e.g. the
/// user has the canceled child session open in a tab). The broker's failure
/// teardown keys on `reused`: a fresh connection is always safe to disconnect
/// — even after a failed send has bound it to the conversation — while a
/// reused one belongs to whoever was already driving it and must be left
/// alone. Deciding this at spawn time is what a post-hoc "is anything live for
/// this conversation?" probe cannot do: after a partially-failed send, the
/// broker's OWN fresh connection may be the live one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResumedSpawn {
    pub connection_id: String,
    pub reused: bool,
}

impl ResumedSpawn {
    pub fn fresh(connection_id: impl Into<String>) -> Self {
        Self {
            connection_id: connection_id.into(),
            reused: false,
        }
    }

    pub fn reused(connection_id: impl Into<String>) -> Self {
        Self {
            connection_id: connection_id.into(),
            reused: true,
        }
    }
}

/// Capabilities the delegation broker needs from whatever owns the ACP
/// connections. v1 production impl is `Arc<ConnectionManager>` (see
/// `acp/manager.rs`); tests use `mock::MockSpawner`.
///
/// All methods are `async` because the production impl drives a Tokio runtime
/// and DB; the mock returns immediately.
#[async_trait]
pub trait ConnectionSpawner: Send + Sync {
    /// Spawn a fresh child ACP connection of `agent_type` in `working_dir`.
    /// Delegation children are always brand-new sessions (no resume), but the
    /// broker may inject per-agent defaults configured in
    /// `DelegationConfig::agent_defaults`:
    ///   * `preferred_mode_id` — applied via `session/set_mode`
    ///   * `preferred_config_values` — applied via `session/set_config_option`
    ///
    /// Both are passed through to `ConnectionManager::spawn_agent` verbatim
    /// and are applied right after `SessionStarted`, before the child's first
    /// prompt is sent.
    ///
    /// `parent_connection_id` identifies the parent ACP connection so the
    /// production impl can inherit the parent's `EventEmitter` and
    /// `owner_window_label` (both required by `ConnectionManager::spawn_agent`)
    /// without leaking those types into the broker. If `working_dir` is
    /// `None`, the impl may fall back to the parent connection's `working_dir`.
    ///
    /// `Some` 限制为团队通信；只读还必须在子进程执行前完成隔离。
    ///
    /// Returns the new connection id (codeg-internal UUID, not the ACP
    /// session id assigned by the agent).
    async fn spawn(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        team: Option<TeamSpawn>,
    ) -> Result<String, SpawnerError>;

    async fn check_team_parent(
        &self,
        _connection: &str,
        _conversation_id: i32,
    ) -> Result<(), TeamSetupError> {
        Err(TeamSetupError::Blocked("工具无法核实团队的父会话".into()))
    }

    async fn configure_team_child(
        &self,
        _connection: &str,
        _options: &TeamLaunchOptions,
        _preferred_mode: Option<&str>,
        _preferred_values: &BTreeMap<String, String>,
    ) -> Result<(), TeamSetupError> {
        Err(TeamSetupError::Blocked("工具无法核实团队执行配置".into()))
    }

    async fn team_selection(&self, _conversation_id: i32) -> Option<TeamSelection> {
        None
    }

    /// Send the delegation task as the child's first prompt. The
    /// `DelegationLink` is persisted onto the new conversation row so the
    /// lifecycle subscriber can later notify the broker on `TurnComplete`.
    ///
    /// `brief` is the rendered assistant brief frame, appended after the task
    /// at the final agent boundary only (see `ConnectionCommand::Prompt`'s
    /// `internal_suffix`) — never stored, broadcast or used for the title.
    ///
    /// Returns the new child conversation row id (i32).
    async fn send_prompt_linked_for_delegation(
        &self,
        conn_id: &str,
        task: String,
        link: DelegationLink,
        brief: Option<String>,
        prompt_boundary: std::sync::Arc<std::sync::OnceLock<u64>>,
    ) -> Result<i32, SpawnerError>;

    /// Re-spawn a connection for an INTERRUPTED delegation child, resuming the
    /// agent session identified by `external_session_id` (the child row's
    /// `external_id`). Counterpart to [`Self::spawn`] for `resume_delegation`:
    /// same parent-inherited emitter / window / runtime env, but the session is
    /// loaded rather than created, so the child keeps its full prior context.
    /// The returned [`ResumedSpawn::reused`] records whether the manager
    /// dedup-reused an already-live connection instead of spawning — the
    /// broker's failure teardown must not disconnect a reused one.
    async fn spawn_for_resume(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        external_session_id: &str,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<ResumedSpawn, SpawnerError>;

    /// Send the resume continuation prompt into the child's EXISTING
    /// conversation row (`child_conversation_id`, in `folder_id`). Unlike
    /// [`Self::send_prompt_linked_for_delegation`] this adopts the row instead
    /// of creating one and passes NO delegation link — the row already carries
    /// `parent_id` / `parent_tool_use_id` / `delegation_call_id` from the
    /// original delegation, which is exactly what re-arms the lifecycle's
    /// TurnComplete → `complete_call` routing for the resumed run.
    ///
    /// `brief` rides the continuation prompt exactly as it rides the first one.
    async fn send_resume_prompt(
        &self,
        conn_id: &str,
        prompt: String,
        folder_id: i32,
        child_conversation_id: i32,
        brief: Option<String>,
        prompt_boundary: std::sync::Arc<std::sync::OnceLock<u64>>,
    ) -> Result<(), SpawnerError>;

    /// Whether any live connection is currently bound to `conversation_id`.
    /// Used by `resume_delegation` to tell a stale `in_progress` row (crash
    /// leftover — resumable) from a child session that is genuinely active
    /// outside the broker (user drives it in a tab — not resumable).
    async fn has_live_connection_for_conversation(&self, conversation_id: i32) -> bool;

    /// Cancel any in-flight prompt on the child connection. Idempotent:
    /// calling on a connection with nothing in flight is a no-op success.
    async fn cancel(&self, conn_id: &str) -> Result<(), SpawnerError>;

    /// Tear down the child connection. Always called after the broker has
    /// resolved (or failed) the pending call, to enforce v1's one-shot
    /// semantics.
    async fn disconnect(&self, conn_id: &str) -> Result<(), SpawnerError>;
}

#[cfg(any(test, feature = "test-utils"))]
pub mod mock {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Arc;
    use tokio::sync::Mutex;

    /// In-memory spawner that returns pre-queued results and records every
    /// `cancel` / `disconnect` it sees. Use `queue_spawn` / `queue_send` to
    /// stage the next return value; calls without queued results fail loudly.
    ///
    /// `spawn_args` records every `spawn` invocation so broker tests can
    /// assert that the right per-agent defaults were forwarded. Entry order
    /// matches call order.
    #[derive(Default)]
    pub struct MockSpawner {
        pub team_parent: Mutex<Option<(String, i32)>>,
        pub team_child_pid: Mutex<Option<Arc<AtomicU32>>>,
        pub team_setup: Mutex<Option<Result<(), TeamSetupError>>>,
        pub spawn_results: Mutex<VecDeque<Result<String, SpawnerError>>>,
        pub send_results: Mutex<VecDeque<Result<i32, SpawnerError>>>,
        pub cancels: Mutex<Vec<String>>,
        pub disconnects: Mutex<Vec<String>>,
        pub spawn_args: Mutex<Vec<SpawnCallArgs>>,
        /// Every `send_prompt_linked_for_delegation`, in call order.
        pub send_args: Mutex<Vec<SendCallArgs>>,
        /// Queued results for `spawn_for_resume`; recorded calls land in
        /// `resume_spawn_args`. Separate queues from the fresh-spawn pair so a
        /// test staging both paths can't cross-consume. Stage entries with
        /// `ResumedSpawn::fresh(..)` / `ResumedSpawn::reused(..)`.
        pub resume_spawn_results: Mutex<VecDeque<Result<ResumedSpawn, SpawnerError>>>,
        pub resume_send_results: Mutex<VecDeque<Result<(), SpawnerError>>>,
        pub resume_spawn_args: Mutex<Vec<ResumeSpawnCallArgs>>,
        pub resume_send_args: Mutex<Vec<ResumeSendCallArgs>>,
        /// Conversation ids `has_live_connection_for_conversation` answers
        /// `true` for. Empty (default) = no live child connections.
        pub live_conversations: Mutex<Vec<i32>>,
        /// When set, `send_prompt_linked_for_delegation` awaits this receiver
        /// before returning — lets a test hold `handle_request` in the window
        /// AFTER it has reserved the child (post-spawn) but BEFORE it parks the
        /// pending entry, so a racing terminal event can be exercised
        /// deterministically. `None` (default) = no gate, return immediately.
        pub send_gate: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
        /// When set, `spawn` awaits this receiver before returning the child id
        /// (but AFTER recording `spawn_args`) — lets a test pin `handle_request`
        /// INSIDE `spawn`, before it reserves the child or sends a prompt, to
        /// exercise a parent cancel landing in the spawn window. `None`
        /// (default) = no gate, return immediately.
        pub spawn_gate: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
        /// When set, `cancel` signals `teardown_entered` then awaits this
        /// receiver before returning. `disconnect` has not run yet, so a
        /// resume gate test can observe teardown-in-progress without sleeping.
        pub teardown_hold: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
        pub teardown_entered: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct SpawnCallArgs {
        pub team: Option<TeamAccess>,
        pub parent_connection_id: String,
        pub agent_type: AgentType,
        pub working_dir: Option<String>,
        pub preferred_mode_id: Option<String>,
        pub preferred_config_values: BTreeMap<String, String>,
    }

    #[derive(Debug, Clone)]
    pub struct SendCallArgs {
        pub conn_id: String,
        pub task: String,
        pub link: DelegationLink,
        pub brief: Option<String>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ResumeSpawnCallArgs {
        pub parent_connection_id: String,
        pub agent_type: AgentType,
        pub working_dir: Option<String>,
        pub external_session_id: String,
        pub preferred_mode_id: Option<String>,
        pub preferred_config_values: BTreeMap<String, String>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ResumeSendCallArgs {
        pub conn_id: String,
        pub prompt: String,
        pub folder_id: i32,
        pub child_conversation_id: i32,
        pub brief: Option<String>,
    }

    impl MockSpawner {
        pub fn new() -> Self {
            Self::default()
        }

        pub async fn queue_spawn(&self, r: Result<String, SpawnerError>) {
            self.spawn_results.lock().await.push_back(r);
        }

        pub async fn queue_send(&self, r: Result<i32, SpawnerError>) {
            self.send_results.lock().await.push_back(r);
        }

        /// Install a one-shot gate that holds the next
        /// `send_prompt_linked_for_delegation` until the returned sender fires.
        /// Used to deterministically pin `handle_request` in the
        /// reserve→park window. See [`MockSpawner::send_gate`].
        pub async fn install_send_gate(&self) -> tokio::sync::oneshot::Sender<()> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            *self.send_gate.lock().await = Some(rx);
            tx
        }

        pub async fn queue_resume_spawn(&self, r: Result<ResumedSpawn, SpawnerError>) {
            self.resume_spawn_results.lock().await.push_back(r);
        }

        pub async fn queue_resume_send(&self, r: Result<(), SpawnerError>) {
            self.resume_send_results.lock().await.push_back(r);
        }

        /// Mark `conversation_id` as having a live connection, so
        /// `has_live_connection_for_conversation` answers `true` for it.
        pub async fn mark_conversation_live(&self, conversation_id: i32) {
            self.live_conversations.lock().await.push(conversation_id);
        }

        /// Install a one-shot gate that holds the next `spawn` (after it records
        /// `spawn_args`, before it returns the child id) until the returned
        /// sender fires. Used to deterministically pin `handle_request` in the
        /// spawn window. See [`MockSpawner::spawn_gate`].
        pub async fn install_spawn_gate(&self) -> tokio::sync::oneshot::Sender<()> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            *self.spawn_gate.lock().await = Some(rx);
            tx
        }

        /// Hold the next `cancel` after it records the id. Returns `(release,
        /// entered)`. `entered` fires once cancel is inside the hold, before
        /// disconnect.
        pub async fn install_teardown_hold(
            &self,
        ) -> (
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        ) {
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            *self.teardown_hold.lock().await = Some(release_rx);
            *self.teardown_entered.lock().await = Some(entered_tx);
            (release_tx, entered_rx)
        }
    }

    #[async_trait]
    impl ConnectionSpawner for MockSpawner {
        async fn spawn(
            &self,
            parent_connection_id: &str,
            agent_type: AgentType,
            working_dir: Option<String>,
            preferred_mode_id: Option<String>,
            preferred_config_values: BTreeMap<String, String>,
            team: Option<TeamSpawn>,
        ) -> Result<String, SpawnerError> {
            self.spawn_args.lock().await.push(SpawnCallArgs {
                team: team.as_ref().map(|team| team.access),
                parent_connection_id: parent_connection_id.to_string(),
                agent_type,
                working_dir,
                preferred_mode_id,
                preferred_config_values,
            });
            // Honor a test-installed gate: block here (after recording the call,
            // before returning the child id) so a test can pin `handle_request`
            // in the spawn window — before it reserves the child or sends.
            let gate = self.spawn_gate.lock().await.take();
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            let result = self
                .spawn_results
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| Err(SpawnerError::Spawn("no queued spawn result".into())));
            if let Some(team) = team.filter(|_| result.is_ok()) {
                let (commands, receiver) = mpsc::channel(1);
                drop(receiver);
                let pid = self.team_child_pid.lock().await.take().unwrap_or_default();
                let _ = team.child.set(TeamChild::Tracked { pid, commands });
            }
            result
        }

        async fn check_team_parent(
            &self,
            connection: &str,
            conversation_id: i32,
        ) -> Result<(), TeamSetupError> {
            match self.team_parent.lock().await.as_ref() {
                Some((id, cid)) if id == connection && *cid == conversation_id => Ok(()),
                _ => Err(TeamSetupError::Blocked("父会话无法核实".into())),
            }
        }

        async fn configure_team_child(
            &self,
            _connection: &str,
            _options: &TeamLaunchOptions,
            _preferred_mode: Option<&str>,
            _preferred_values: &BTreeMap<String, String>,
        ) -> Result<(), TeamSetupError> {
            self.team_setup
                .lock()
                .await
                .take()
                .unwrap_or_else(|| Err(TeamSetupError::Blocked("没有配置子会话的测试结果".into())))
        }

        async fn send_prompt_linked_for_delegation(
            &self,
            conn_id: &str,
            task: String,
            link: DelegationLink,
            brief: Option<String>,
            prompt_boundary: Arc<std::sync::OnceLock<u64>>,
        ) -> Result<i32, SpawnerError> {
            let _ = prompt_boundary.set(0);
            self.send_args.lock().await.push(SendCallArgs {
                conn_id: conn_id.to_string(),
                task,
                link,
                brief,
            });
            // Honor a test-installed gate: block here (after the broker has
            // reserved the child, before it parks the pending entry) until the
            // test releases it.
            let gate = self.send_gate.lock().await.take();
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            self.send_results
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| Err(SpawnerError::Send("no queued send result".into())))
        }

        async fn spawn_for_resume(
            &self,
            parent_connection_id: &str,
            agent_type: AgentType,
            working_dir: Option<String>,
            external_session_id: &str,
            preferred_mode_id: Option<String>,
            preferred_config_values: BTreeMap<String, String>,
        ) -> Result<ResumedSpawn, SpawnerError> {
            self.resume_spawn_args.lock().await.push(ResumeSpawnCallArgs {
                parent_connection_id: parent_connection_id.to_string(),
                agent_type,
                working_dir,
                external_session_id: external_session_id.to_string(),
                preferred_mode_id,
                preferred_config_values,
            });
            self.resume_spawn_results
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| {
                    Err(SpawnerError::Spawn("no queued resume spawn result".into()))
                })
        }

        async fn send_resume_prompt(
            &self,
            conn_id: &str,
            prompt: String,
            folder_id: i32,
            child_conversation_id: i32,
            brief: Option<String>,
            prompt_boundary: Arc<std::sync::OnceLock<u64>>,
        ) -> Result<(), SpawnerError> {
            let _ = prompt_boundary.set(0);
            self.resume_send_args.lock().await.push(ResumeSendCallArgs {
                conn_id: conn_id.to_string(),
                prompt,
                folder_id,
                child_conversation_id,
                brief,
            });
            self.resume_send_results
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| Err(SpawnerError::Send("no queued resume send result".into())))
        }

        async fn has_live_connection_for_conversation(&self, conversation_id: i32) -> bool {
            self.live_conversations
                .lock()
                .await
                .contains(&conversation_id)
        }

        async fn cancel(&self, conn_id: &str) -> Result<(), SpawnerError> {
            self.cancels.lock().await.push(conn_id.to_string());
            let entered = self.teardown_entered.lock().await.take();
            let hold = self.teardown_hold.lock().await.take();
            if let Some(entered) = entered {
                let _ = entered.send(());
            }
            if let Some(hold) = hold {
                let _ = hold.await;
            }
            Ok(())
        }

        async fn disconnect(&self, conn_id: &str) -> Result<(), SpawnerError> {
            self.disconnects.lock().await.push(conn_id.to_string());
            Ok(())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[tokio::test]
        async fn mock_records_cancel_and_disconnect() {
            let m = MockSpawner::new();
            m.cancel("c1").await.unwrap();
            m.disconnect("c2").await.unwrap();
            assert_eq!(m.cancels.lock().await.as_slice(), &["c1".to_string()]);
            assert_eq!(m.disconnects.lock().await.as_slice(), &["c2".to_string()]);
        }

        #[tokio::test]
        async fn mock_consumes_queued_spawn_results() {
            let m = MockSpawner::new();
            m.queue_spawn(Ok("child-1".into())).await;
            m.queue_spawn(Err(SpawnerError::Spawn("oh no".into())))
                .await;
            let r1 = m
                .spawn(
                    "parent-1",
                    AgentType::ClaudeCode,
                    Some("/tmp".into()),
                    None,
                    BTreeMap::new(),
                    None,
                )
                .await
                .unwrap();
            assert_eq!(r1, "child-1");
            let r2 = m
                .spawn(
                    "parent-1",
                    AgentType::Codex,
                    None,
                    None,
                    BTreeMap::new(),
                    None,
                )
                .await
                .unwrap_err();
            assert!(matches!(r2, SpawnerError::Spawn(_)));
        }

        #[tokio::test]
        async fn mock_unqueued_spawn_fails_loudly() {
            let m = MockSpawner::new();
            let r = m
                .spawn(
                    "parent-1",
                    AgentType::ClaudeCode,
                    None,
                    None,
                    BTreeMap::new(),
                    None,
                )
                .await
                .unwrap_err();
            match r {
                SpawnerError::Spawn(msg) => assert!(msg.contains("no queued")),
                other => panic!("expected SpawnerError::Spawn, got {other:?}"),
            }
        }

        #[tokio::test]
        async fn mock_records_spawn_args_for_assertion() {
            let m = MockSpawner::new();
            m.queue_spawn(Ok("c1".into())).await;
            let mut cfg = BTreeMap::new();
            cfg.insert("model".into(), "claude-sonnet-4-5".into());
            m.spawn(
                "p1",
                AgentType::ClaudeCode,
                Some("/work".into()),
                Some("auto".into()),
                cfg.clone(),
                None,
            )
            .await
            .unwrap();
            let args = m.spawn_args.lock().await;
            assert_eq!(args.len(), 1);
            assert_eq!(args[0].agent_type, AgentType::ClaudeCode);
            assert_eq!(args[0].preferred_mode_id.as_deref(), Some("auto"));
            assert_eq!(args[0].preferred_config_values, cfg);
        }
    }
}
