//! Main-process side of the `codeg-mcp` round-trip: accept UDS / named-pipe
//! connections from companion processes, validate the per-launch token,
//! resolve the parent's current conversation, and hand off to the broker.
//!
//! The listener is intentionally tiny — most of the work (depth checking,
//! spawn lifecycle, timeout, cancellation) happens inside
//! [`DelegationBroker`]. The listener is the boundary between the wire and
//! the broker, plus the place where the per-launch token policy is enforced.

use std::collections::HashMap;
use std::future::{poll_fn, Future};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::RwLock;

use super::computer_lease::{ComputerCaller, ComputerLease, BUSY};
use crate::acp::delegation::broker::{not_steered_report, SteerTarget, PARENT_STEER_HEAD};
use crate::acp::browser_tools::{
    BrowserActOutcome, BrowserCaptureOutcome, BrowserConsoleOutcome, BrowserEvalOutcome,
    BrowserSnapshotOutcome, BrowserTabOutcome, BrowserTabsOutcome, BrowserToolAccess,
    ERROR_NO_SUCH_TAB,
};
use crate::acp::computer_tools::{
    no_such_target_note, ComputerActOutcome, ComputerAppsOutcome, ComputerBatchOutcome,
    ComputerCaptureOutcome, ComputerClipboardOutcome, ComputerLaunchOutcome, ComputerShareOutcome,
    ComputerSnapshotOutcome, ComputerToolAccess, ComputerVerifyOutcome, ComputerWindowsOutcome,
    ERROR_NO_SUCH_TARGET, ERROR_UNAVAILABLE, NO_DESKTOP_NOTE,
};
use crate::acp::delegation::assistants::assistant_not_found_message;
use crate::acp::delegation::broker::{DelegationBroker, StatusWait};
use crate::acp::delegation::transport::{
    read_frame, validate_computer_share, write_frame, BrokerAskError, BrokerAskOutcome,
    BrokerAskRequest, BrokerBrowserActRequest, BrokerBrowserCaptureRequest,
    BrokerBrowserConsoleRequest, BrokerBrowserEvalRequest, BrokerBrowserSnapshotRequest,
    BrokerBrowserTabOpRequest, BrokerBrowserTabsRequest, BrokerCancelRequest,
    BrokerCancelTaskRequest, BrokerCommitFeedbackRequest, BrokerComputerActRequest,
    BrokerComputerAppsRequest, BrokerComputerBatchRequest, BrokerComputerCaptureRequest,
    BrokerComputerClipboardRequest, BrokerComputerLaunchRequest, BrokerComputerShareRequest,
    BrokerComputerSnapshotRequest, BrokerComputerVerifyRequest, BrokerComputerWindowsRequest,
    BrokerCreateAutomationRequest, BrokerCreateWorkTaskRequest, BrokerFeedbackRequest,
    BrokerListAssistantsRequest, BrokerMessage, BrokerRequest,
    BrokerResponse, BrokerResultSchemaRequest, BrokerResumeTaskRequest, BrokerSessionRequest,
    BrokerStatusRequest, BrokerSteerTaskRequest, BrokerSubmitResultRequest,
    BrokerTaskCompleteRequest, BrokerTaskProgressRequest,
};
use crate::acp::delegation::types::{
    delegation_target_from_args, DelegationRequest, DelegationTarget, DelegationTargetError,
    DelegationTaskReport, RemoteDelegationTarget, ResumeDelegationRequest, TaskStatus,
};
use crate::acp::error::AcpError;
use crate::acp::feedback::{
    FeedbackStatus, PendingFeedback, SessionFeedbackAccess, MAX_FEEDBACK_CHARS,
};
use crate::acp::question::{
    QuestionOutcome, QuestionRuntimeConfig, SessionQuestionAccess,
};
#[cfg(unix)]
use crate::acp::scratch_dir::{is_inside_sweep_scope, SUN_PATH_CAP};
use crate::acp::chat_authoring::{AuthoringContext, AuthoringOutcome, ChatAuthoringAccess};
use crate::acp::result_tool::ResultToolAccess;
use crate::acp::session_info::{SessionInfo, SessionInfoAccess};
use crate::acp::work_task_tools::{TaskReportAck, WorkTaskToolAccess};
use crate::models::AgentPick;
use serde_json::Value;

/// Hard ceiling on a *positive* `get_delegation_status` long-poll, so a single
/// MCP tool call can't block the companion's round-trip unbounded. The child
/// keeps running past this; the LLM simply re-issues the wait. An explicit
/// `wait_ms = 0` opts out of the ceiling and blocks until the task is terminal.
const STATUS_WAIT_MAX_MS: u64 = 60_000;


/// The bound-but-not-yet-served socket handed from [`DelegationListener::bind`]
/// to [`DelegationListener::accept_loop`]. A UDS listener on unix; on Windows,
/// the first named-pipe server instance (the loop creates each subsequent one
/// itself).
#[cfg(unix)]
pub type BoundSocket = tokio::net::UnixListener;
#[cfg(windows)]
pub type BoundSocket = tokio::net::windows::named_pipe::NamedPipeServer;

/// Pluggable "what conversation is this parent currently in?" lookup. The
/// production impl wraps `ConnectionManager.get_state`; tests use an
/// in-memory map.
///
/// Kept as a trait so the listener can be unit-tested without spinning up a
/// real `ConnectionManager` or RwLock<SessionState>.
#[async_trait]
pub trait ParentSessionLookup: Send + Sync {
    async fn current_conversation_id(&self, parent_connection_id: &str) -> Option<i32>;

    /// 默认拒绝，未接入的运行时不能把请求误报为已授权。
    async fn request_project_trust(&self, _connection_id: &str, _workspace: &str) -> Value {
        serde_json::json!({"approved": false, "message": "当前运行时不支持目录信任申请"})
    }
}

/// Per-launch token entry. Bound at MCP injection time and revoked on parent
/// connection teardown.
#[derive(Debug, Clone)]
pub struct TokenEntry {
    pub parent_connection_id: String,
    pub working_dir: PathBuf,
    /// The caller runs with `CODEG_ACP_HOST_TOOLS=agent`: its own sandbox, not
    /// codeg, governs what it may read (see
    /// [`crate::acp::host_tools_policy::HostToolsPolicy::Agent`]). Anything that
    /// would have codeg touch a file on this caller's behalf must not.
    pub agent_hosts_tools: bool,
}

#[derive(Default)]
pub struct TokenRegistry {
    inner: RwLock<HashMap<String, RegisteredToken>>,
}

struct RegisteredToken {
    entry: TokenEntry,
    computer_caller: Arc<ComputerCaller>,
}

impl Drop for RegisteredToken {
    fn drop(&mut self) {
        self.computer_caller.revoke();
    }
}

impl TokenRegistry {
    pub async fn register(&self, token: String, entry: TokenEntry) {
        self.inner.write().await.insert(
            token,
            RegisteredToken {
                entry,
                computer_caller: Arc::default(),
            },
        );
    }

    pub async fn revoke(&self, token: &str) {
        self.inner.write().await.remove(token);
    }

    pub async fn lookup(&self, token: &str) -> Option<TokenEntry> {
        self.inner
            .read()
            .await
            .get(token)
            .map(|registered| registered.entry.clone())
    }

    async fn computer_caller(&self, token: &str) -> Option<Arc<ComputerCaller>> {
        self.inner
            .read()
            .await
            .get(token)
            .map(|registered| registered.computer_caller.clone())
    }

    /// Drop every token whose `parent_connection_id` matches. Used on parent
    /// connection teardown so a leaked token can't be reused.
    pub async fn revoke_by_parent(&self, parent_connection_id: &str) {
        let mut map = self.inner.write().await;
        map.retain(|_, registered| registered.entry.parent_connection_id != parent_connection_id);
    }

    /// How many companions are currently reachable, and across how many
    /// distinct parent ACP connections. One token is minted per companion
    /// launch, so `companions` counts injected `codeg-mcp` processes; the two
    /// numbers differ when a connection was re-injected without its old token
    /// having been revoked yet. Read-only — used by the service-status
    /// indicator, never by the wire path.
    pub async fn stats(&self) -> TokenStats {
        let map = self.inner.read().await;
        let parents: std::collections::HashSet<&str> = map
            .values()
            .map(|registered| registered.entry.parent_connection_id.as_str())
            .collect();
        TokenStats {
            companions: map.len(),
            parent_connections: parents.len(),
        }
    }
}

/// Snapshot of [`TokenRegistry`] occupancy. See [`TokenRegistry::stats`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TokenStats {
    pub companions: usize,
    pub parent_connections: usize,
}

pub struct DelegationListener {
    pub broker: Arc<DelegationBroker>,
    pub tokens: Arc<TokenRegistry>,
    pub parent_lookup: Arc<dyn ParentSessionLookup>,
    /// Pulls pending live-feedback notes for the `check_user_feedback` tool.
    /// Shares the same `tokens` registry and parent-connection scoping as the
    /// delegation arms — one companion, one socket, two features.
    pub feedback: Arc<dyn SessionFeedbackAccess>,
    /// Registers / cancels the blocking `ask_user_question` tool's pending
    /// questions. Same `tokens` registry and parent-connection scoping.
    pub questions: Arc<dyn SessionQuestionAccess>,
    pub question_config: QuestionRuntimeConfig,
    /// Resolves a referenced session for the `get_session_info` tool. Unlike the
    /// other arms this is NOT parent-scoped — it looks any non-deleted session up
    /// by its codeg conversation id (still token-gated against an invalid caller).
    pub session_info: Arc<dyn SessionInfoAccess>,
    /// Records work-task reports (`task_progress` / `task_complete`) against the
    /// task the parent connection is executing. Same token → parent-connection
    /// scoping as the delegation arms.
    pub tasks: Arc<dyn WorkTaskToolAccess>,
    /// Creates automations / board tasks on behalf of the chat that asked
    /// (`create_automation` / `create_work_task`). The impl re-checks the
    /// feature flags at call time, so flipping the setting off stops writes
    /// from sessions that were launched while it was on.
    pub authoring: Arc<dyn ChatAuthoringAccess>,
    /// Lists the built-in browser's tabs, reads a shared page and acts on one
    /// (`browser_list_tabs` / `browser_snapshot` / the action tools). Like the
    /// authoring impl it
    /// re-checks its feature flag at call time; unlike every other arm here it
    /// exists only in the desktop build, because a browser tab is a native
    /// webview — server mode gets `NoBrowserTabs`.
    pub browser: Arc<dyn BrowserToolAccess>,
    /// Lists the desktop's applications and windows and reads a shared window
    /// (`computer_*`). Desktop-only like the browser — server mode gets
    /// `NoComputerDesktop` — and like it, re-checks its switch at call time.
    pub computer: Arc<dyn ComputerToolAccess>,
    computer_lease: ComputerLease,
    /// The schema `submit_result` takes, and the results handed in with it,
    /// on the root connection of a `codeg-cli` run given `--output-schema`.
    /// Same token → parent-connection scoping as the delegation arms.
    pub results: Arc<dyn ResultToolAccess>,
}

impl DelegationListener {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        broker: Arc<DelegationBroker>,
        tokens: Arc<TokenRegistry>,
        parent_lookup: Arc<dyn ParentSessionLookup>,
        feedback: Arc<dyn SessionFeedbackAccess>,
        questions: Arc<dyn SessionQuestionAccess>,
        question_config: QuestionRuntimeConfig,
        session_info: Arc<dyn SessionInfoAccess>,
        tasks: Arc<dyn WorkTaskToolAccess>,
        authoring: Arc<dyn ChatAuthoringAccess>,
        browser: Arc<dyn BrowserToolAccess>,
        computer: Arc<dyn ComputerToolAccess>,
        results: Arc<dyn ResultToolAccess>,
    ) -> Arc<Self> {
        Arc::new(Self {
            broker,
            tokens,
            parent_lookup,
            feedback,
            questions,
            question_config,
            session_info,
            tasks,
            authoring,
            browser,
            computer,
            computer_lease: ComputerLease::default(),
            results,
        })
    }

    /// Bind the socket, then serve it forever. Kept as the one-call entry
    /// point for callers that don't need to observe the bind separately;
    /// [`DelegationService`](super::service::DelegationService) uses the two
    /// halves so it can report a bind failure to the caller instead of losing
    /// it inside a detached task.
    pub async fn run(self: Arc<Self>, socket_path: PathBuf) -> std::io::Result<()> {
        let bound = Self::bind(&socket_path).await?;
        self.accept_loop(bound, socket_path).await
    }

    /// Take ownership of the socket. Split out from [`Self::accept_loop`] so
    /// the failure every caller actually cares about — the address is taken,
    /// the directory is gone, permissions are wrong — surfaces synchronously.
    ///
    /// Binds a short-lived sibling and `rename`s it onto `socket_path` rather
    /// than unlinking that path and binding it directly. `rename(2)` replaces
    /// the destination atomically, so the path never stops naming a bound
    /// socket, and **a bind that fails leaves whatever was already serving
    /// there reachable and untouched**.
    ///
    /// That invariant is the point. This function is on the recovery path — a
    /// user pressing "start service" on an indicator that may simply have
    /// mis-probed — and unlink-then-bind cannot promise it: with the unlink
    /// done and the bind then failing (fd exhaustion, ENOSPC), a perfectly
    /// healthy socket would have been destroyed to no purpose, by the very
    /// action meant to repair it.
    ///
    /// No fallback to unlink-then-bind on failure, deliberately: BOTH paths are
    /// checked against [`SUN_PATH_CAP`] below (so a length limit cannot reject
    /// one and admit the other) and every remaining failure reason — EMFILE,
    /// ENOSPC, a read-only directory — applies to both, so a fallback would
    /// only reintroduce the destructive window in exactly the conditions that
    /// triggered it.
    ///
    /// # Why the lengths are checked here, before anything else
    ///
    /// `bind(2)` enforces [`SUN_PATH_CAP`] but `rename(2)` does not — it is a
    /// plain directory operation with only `PATH_MAX` to answer to. So an
    /// over-long `socket_path` used to sail through this function: the staged
    /// name bound fine, the rename published it at a path no `connect(2)` on
    /// the system could ever name, and this returned `Ok`. The caller then
    /// reported a healthy service — `task_alive`, no `last_error`, a status
    /// indicator lit green — while every companion process was unable to reach
    /// it. A silent total failure, produced by the safety mechanism.
    ///
    /// Refusing up front converts that into a loud error, and doing it BEFORE
    /// the first filesystem call is what keeps the paragraph above true: there
    /// is no staged entry, no `create_dir_all`, and above all no chance of
    /// disturbing an incumbent socket that is still serving this path.
    ///
    /// The staged path is measured too rather than assumed shorter. It usually
    /// is — `.stg-<pid>-<8 hex>` is 8 bytes under `codeg-delegation-<pid>.sock`
    /// — but that holds only for names at least as long as the staged one, and
    /// a caller passing a SHORT name in a deep directory would otherwise clear
    /// this check and then fail the real `bind` on the staged path instead.
    #[cfg(unix)]
    pub async fn bind(socket_path: &Path) -> std::io::Result<BoundSocket> {
        let staging = Self::staging_socket_path(socket_path);
        // Pure: `staging_socket_path` only reshapes the name, so both operands
        // exist before this function has touched the filesystem at all.
        for path in [socket_path, staging.as_path()] {
            if !fits_sun_path(path) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!(
                        "socket path is {} bytes; AF_UNIX addresses cap at {} here. \
                         A `rename` onto this path would succeed and publish a socket \
                         nothing could connect to, so it is refused instead. Point \
                         TMPDIR at a shorter directory: {}",
                        path.as_os_str().len(),
                        SUN_PATH_CAP - 1,
                        path.display(),
                    ),
                ));
            }
        }
        if let Some(parent) = socket_path.parent() {
            // Compared as WRITTEN, not resolved: `default_socket_path` builds
            // the fallback by joining onto `short_socket_dir()`, so the two
            // spellings are byte-identical. Anything that canonicalized the
            // path upstream would take the other branch — on macOS `/tmp` is a
            // symlink to `/private/tmp` — and silently lose the guard below, so
            // keep this function's input un-normalized.
            if parent == short_socket_dir() {
                // Our own fallback directory, and it lives in a `1777` /tmp: it
                // can be waiting for us as another account's directory or as a
                // symlink aimed elsewhere. `create_root` creates it `0700` and
                // refuses both, and unlike the branch below its error is
                // PROPAGATED — a squatted directory must fail the bind, not
                // quietly host our socket.
                //
                // Re-worded on the way out: `create_root` says "scratch root",
                // which is the wrong noun for a broker socket and would send
                // whoever reads it off the status indicator into the wrong
                // subsystem.
                crate::acp::scratch_dir::create_root(parent).map_err(|e| {
                    std::io::Error::new(
                        e.kind(),
                        format!(
                            "cannot use {} for the delegation socket: {e}",
                            parent.display()
                        ),
                    )
                })?;
            } else {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
        }
        // Clear a leftover from a bind that died between these two steps.
        let _ = tokio::fs::remove_file(&staging).await;
        let listener = tokio::net::UnixListener::bind(&staging)?;
        if let Err(e) = tokio::fs::rename(&staging, socket_path).await {
            // Don't leave the staged entry for the next bind to trip over.
            let _ = tokio::fs::remove_file(&staging).await;
            return Err(e);
        }
        tracing::info!(target: "codeg_lib::acp::delegation::listener", "[delegation] listening on UDS {}", socket_path.display());
        Ok(listener)
    }

    /// Sibling path for [`Self::bind`]'s staged socket.
    ///
    /// PID-scoped like the socket itself, then salted. The PID is what makes it
    /// safe: the staging directory is `$TMPDIR`, shared with every other codeg
    /// process, and two binds that picked the same staged name could interleave
    /// into real corruption — one process's `remove_file` clearing the other's
    /// staged entry, then its own bind recreating it under that name, so the
    /// first process's `rename` publishes the *second* process's socket at its
    /// path. No two live processes share a PID, so that can't happen across
    /// processes; the salt covers the only within-process caller that isn't
    /// already serialized by `DelegationService`'s state lock.
    ///
    /// The whole name is deliberately SHORTER than a real socket name
    /// (`codeg-delegation-<pid>.sock`): `sun_path` caps a unix socket address
    /// at 104 bytes on macOS, and a staged path longer than the real one could
    /// fail to bind where the real path would have succeeded — turning a safety
    /// measure into a startup failure. Replacing the file name rather than
    /// appending to it keeps the staged path the cheaper of the two.
    #[cfg(unix)]
    fn staging_socket_path(socket_path: &Path) -> PathBuf {
        let salt = uuid::Uuid::new_v4().simple().to_string();
        socket_path.with_file_name(format!(
            ".stg-{}-{}",
            std::process::id(),
            &salt[..8]
        ))
    }

    #[cfg(windows)]
    pub async fn bind(socket_path: &Path) -> std::io::Result<BoundSocket> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let path_str = socket_path.to_string_lossy().to_string();
        let server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&path_str)?;
        tracing::info!(target: "codeg_lib::acp::delegation::listener", "[delegation] listening on named pipe {path_str}");
        Ok(server)
    }

    /// Run the accept loop until the socket is unbound. Errors on accept are
    /// logged and the loop continues — a single bad connection can't bring
    /// down the listener.
    #[cfg(unix)]
    pub async fn accept_loop(
        self: Arc<Self>,
        listener: BoundSocket,
        _socket_path: PathBuf,
    ) -> std::io::Result<()> {
        loop {
            match listener.accept().await {
                Ok((mut conn, _)) => {
                    let me = Arc::clone(&self);
                    tokio::spawn(async move {
                        if let Err(e) = me.serve_one(&mut conn).await {
                            tracing::error!(target: "codeg_lib::acp::delegation::listener", "[delegation] connection failed: {e}");
                        }
                    });
                }
                Err(e) => {
                    tracing::error!(target: "codeg_lib::acp::delegation::listener", "[delegation] accept failed: {e}");
                    // Brief backoff so a persistent accept error doesn't pin a core.
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
    }

    /// Windows variant: follow Tokio's recommended accept pattern — wait for a
    /// connect, immediately create the *next* server instance, then hand the
    /// connected instance off to a worker. This keeps a pipe instance
    /// available at all times, so clients calling `ClientOptions::open()`
    /// between connections don't see `NotFound`.
    #[cfg(windows)]
    pub async fn accept_loop(
        self: Arc<Self>,
        bound: BoundSocket,
        socket_path: PathBuf,
    ) -> std::io::Result<()> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let path_str = socket_path.to_string_lossy().to_string();
        let mut server = bound;
        loop {
            if let Err(e) = server.connect().await {
                tracing::error!(target: "codeg_lib::acp::delegation::listener", "[delegation] connect failed: {e}");
                // Re-create the instance so the next iteration has a fresh
                // listener; a failed connect leaves the current one unusable.
                server = ServerOptions::new().create(&path_str)?;
                continue;
            }
            let connected = server;
            // Re-bind BEFORE serving the current client, so a client that
            // opens during this turn finds a server instance to connect to.
            server = ServerOptions::new().create(&path_str)?;
            let me = Arc::clone(&self);
            tokio::spawn(async move {
                let mut conn = connected;
                if let Err(e) = me.serve_one(&mut conn).await {
                    tracing::error!(target: "codeg_lib::acp::delegation::listener", "[delegation] connection failed: {e}");
                }
            });
        }
    }

    /// Stream-generic per-connection handler. Exposed so unit tests can drive
    /// it over `tokio::io::duplex` instead of a real socket.
    pub async fn serve_one<C>(&self, conn: &mut C) -> std::io::Result<()>
    where
        C: AsyncReadExt + AsyncWriteExt + Unpin,
    {
        let msg: BrokerMessage = read_frame(conn).await?;
        let resp = match msg {
            // Untokened on purpose — see `BrokerMessage::Ping`. Answered before
            // anything else is touched so the probe measures the serve path and
            // nothing more.
            BrokerMessage::Ping => BrokerResponse {
                // `assistants: true` is the capability the companion checks
                // before it forwards an `assistant_id` call — see
                // `BrokerMessage::Ping`.
                outcome: serde_json::json!({
                    "ok": true,
                    "assistants": true,
                    "bots": true,
                    "remote_delegation": true,
                    "computer_window_sharing": cfg!(feature = "tauri-runtime"),
                }),
            },
            BrokerMessage::ListAssistants(req) => BrokerResponse {
                outcome: self.process_list_assistants(req).await,
            },
            BrokerMessage::ProjectTrust(req) => {
                let Some(entry) = self.tokens.lookup(&req.token).await else {
                    write_frame(conn, &BrokerResponse { outcome: serde_json::json!({
                        "approved": false, "message": "目录信任申请不可用"
                    }) }).await?;
                    return Ok(());
                };
                // 工具取消关闭 socket：丢弃等待 future，由 broker 清理待批请求。
                let wait = self.parent_lookup.request_project_trust(
                    &entry.parent_connection_id, &req.workspace,
                );
                tokio::pin!(wait);
                let mut probe = [0u8; 1];
                let outcome = tokio::select! {
                    answer = &mut wait => answer,
                    _ = conn.read(&mut probe) => return Ok(()),
                };
                BrokerResponse { outcome }
            },
            BrokerMessage::Call(req) => report_response(self.process(req).await)?,
            BrokerMessage::Status(req) => {
                // A status long-poll — especially `wait_ms = 0` (block until
                // terminal) — can park for the whole lifetime of the child.
                // Race it against peer-close on this one-shot connection so a
                // companion that cancels and drops the request socket doesn't
                // leave this task parked until the task happens to finish. A
                // status query has no side effects (unlike a delegation), so
                // abandoning the wait is safe and there's nothing to cancel
                // broker-side. The companion never writes a second frame on
                // this socket, so the probe read only resolves on EOF/error.
                let status_fut = self.process_status(req);
                tokio::pin!(status_fut);
                let mut probe = [0u8; 1];
                let (reports, claim) = tokio::select! {
                    biased;
                    answer = &mut status_fut => answer,
                    _ = conn.read(&mut probe) => return Ok(()),
                };
                let written = match reports_response(reports) {
                    Ok(resp) => write_frame(conn, &resp).await,
                    Err(e) => Err(e),
                };
                if let Some(claim) = claim.filter(|_| written.is_err()) {
                    self.broker.untell_early_replies(claim).await;
                }
                return written;
            }
            BrokerMessage::CancelTask(req) => report_response(self.process_cancel_task(req).await)?,
            BrokerMessage::ResumeTask(req) => report_response(self.process_resume_task(req).await)?,
            BrokerMessage::SteerTask(req) => report_response(self.process_steer_task(req).await)?,
            BrokerMessage::Feedback(req) => {
                // at-least-once delivery: READ pending notes (no mutation),
                // WRITE the response, and COMMIT them delivered ONLY on a
                // successful write. A dropped/failed write skips the commit, so
                // the notes stay pending for the agent's next check.
                match self.feedback_target(&req).await {
                    None => {
                        // Invalid token: return an empty envelope (no leak of
                        // whether any feedback exists), nothing to commit.
                        write_frame(conn, &feedback_response(&[])?).await?;
                    }
                    Some(parent_conn_id) => {
                        let pending = self
                            .feedback
                            .read_pending_feedback(&parent_conn_id)
                            .await;
                        // Extensions (plan §7.3): each note goes as its admitted
                        // wire text, its activations checked once more first;
                        // the guard holds the hand-over in flight until the
                        // response is written. Switched off since a note was
                        // admitted: it goes as the person wrote it.
                        let (pending, _handover) =
                            if crate::acp::prompt_admission::enabled() {
                                crate::acp::prompt_admission::recheck_pending_feedback_held(
                                    &parent_conn_id,
                                    pending,
                                )
                                .await
                            } else {
                                (
                                    crate::acp::prompt_admission::pending_feedback_originals(
                                        &parent_conn_id,
                                        pending,
                                    ),
                                    None,
                                )
                            };
                        // The wire payloads can be longer than the notes the
                        // batch was bounded on (extension frames, a fresh
                        // re-admission): bounded again, so the response stays
                        // within what the companion reads, and the notes left
                        // out stay pending for the next check.
                        let pending = crate::acp::feedback::bounded_feedback_batch(
                            pending,
                            crate::acp::feedback::MAX_FEEDBACK_RESPONSE_BYTES,
                        );
                        // Read-only: the response carries the note ids
                        // (`_commit_ids`); delivery is committed LATER, by the
                        // companion's `CommitFeedback` once it actually returns
                        // the result to the agent. So a cancel that suppresses
                        // the agent-facing response leaves the notes pending.
                        write_frame(conn, &feedback_response(&pending)?).await?;
                    }
                }
                return Ok(());
            }
            BrokerMessage::CommitFeedback(req) => {
                self.process_commit_feedback(req).await;
                // Empty ack so the companion can confirm the listener saw it.
                BrokerResponse {
                    outcome: Value::Null,
                }
            }
            BrokerMessage::Ask(req) => {
                // Register the question (broadcasting the card) and park until
                // the user answers — racing peer-close exactly like `Status`.
                // The companion holds this connection open for the whole wait
                // and never writes a second frame, so the probe read only
                // resolves on EOF/error; a canceled tool call drops the
                // companion's future, closing this socket, which we observe and
                // tear the pending question down. An invalid token, a gone
                // connection, or a connection that already has a pending ask
                // (one-at-a-time) yields an unavailable error, not a user decline.
                let Some(parent_conn_id) = self.ask_target(&req).await else {
                    write_frame(conn, &ask_error_response(BrokerAskError::Unavailable)?).await?;
                    return Ok(());
                };
                // Before the card exists: an assistant's engine files the
                // question under the input it names when it records it.
                crate::acp::pa_bridge::note_ask_for(&parent_conn_id, req.for_input.clone()).await;
                let cfg = self.question_config.snapshot().await;
                let attempts = cfg.retry_count.saturating_add(1);
                let wait_timeout =
                    std::time::Duration::from_secs(u64::from(cfg.wait_timeout_minutes) * 60);
                let Some(mut reg) = self
                    .questions
                    .register_question_with_timeout(
                        &parent_conn_id,
                        req.questions.clone(),
                        Some(wait_timeout),
                    )
                    .await
                else {
                    write_frame(conn, &ask_error_response(BrokerAskError::Unavailable)?).await?;
                    return Ok(());
                };
                for attempt in 0..attempts {
                    if attempt > 0 {
                        let next = self.questions.retry_question_with_timeout(
                            &parent_conn_id, &reg.question_id, req.questions.clone(), wait_timeout,
                        ).await;
                        match next {
                            Some(next) => reg = next,
                            None => {
                                // 回答或 Stop 赢了原子替换：保留实际答案，否则取消，绝不复活。
                                let response = match reg.answer_rx.try_recv() {
                                    Ok(answer) => ask_response(&answer)?,
                                    Err(_) => ask_error_response(BrokerAskError::Cancelled)?,
                                };
                                if let Err(error) = write_frame(conn, &response).await {
                                    reg.upstream_closed.store(true, std::sync::atomic::Ordering::Release);
                                    self.questions.mark_question_host_abandoned(&parent_conn_id, &reg.question_id).await;
                                    return Err(error);
                                }
                                self.questions.confirm_question_answer(&parent_conn_id, &reg.question_id).await;
                                return Ok(());
                            }
                        }
                    }
                    let question_id = reg.question_id.clone();
                    // 关闭注册与连接拆除之间的竞态，避免留下孤立提问。
                    if self.tokens.lookup(&req.token).await.is_none() {
                        self.questions
                            .cancel_question(&parent_conn_id, &question_id)
                            .await;
                        write_frame(conn, &ask_error_response(BrokerAskError::Unavailable)?).await?;
                        return Ok(());
                    }
                    match wait_for_question_answer(
                        conn,
                        &self.questions,
                        &parent_conn_id,
                        &mut reg,
                        attempt + 1 < attempts,
                        attempt + 1 == attempts && !cfg.auto_select_first_on_timeout,
                    )
                    .await
                    {
                        AskWaitResult::Answered(outcome) => {
                            if let Err(error) = write_frame(conn, &ask_response(&outcome)?).await {
                                reg.upstream_closed.store(true, std::sync::atomic::Ordering::Release);
                                self.questions.mark_question_host_abandoned(&parent_conn_id, &question_id).await;
                                return Err(error);
                            }
                            self.questions.confirm_question_answer(&parent_conn_id, &question_id).await;
                            return Ok(());
                        }
                        AskWaitResult::Cancelled => {
                            write_frame(conn, &ask_error_response(BrokerAskError::Cancelled)?)
                                .await?;
                            return Ok(());
                        }
                        AskWaitResult::PeerClosed => return Ok(()),
                        AskWaitResult::TimedOut if attempt + 1 < attempts => {
                            tracing::info!(target: "codeg_lib::acp::delegation::listener",
                                parent_connection_id = %parent_conn_id,
                                attempt = attempt + 1,
                                "提问等待超时，重新注册问题"
                            );
                        }
                        AskWaitResult::TimedOut if cfg.auto_select_first_on_timeout => {
                            tracing::info!(target: "codeg_lib::acp::delegation::listener",
                                parent_connection_id = %parent_conn_id,
                                attempt = attempt + 1,
                                "提问等待耗尽，选择首个选项"
                            );
                            let outcome = build_first_option_outcome(&req.questions);
                            write_frame(conn, &ask_response(&outcome)?).await?;
                            return Ok(());
                        }
                        AskWaitResult::TimedOut => {
                            // 停止真实回合，不把未答当作拒答或授权，也不只依赖模型遵守提示。
                            write_frame(conn, &ask_error_response(BrokerAskError::TimedOut)?).await?;
                            return Ok(());
                        }
                    }
                }
                unreachable!("提问至少包含一次等待");
            }
            BrokerMessage::SessionInfo(req) => {
                // Read-only resolution (DB + a bounded transcript parse). No
                // peer-close race needed: unlike Status/Ask this never blocks on
                // a long-poll or a human — the bounded parse always completes —
                // and there is nothing to tear down on cancel.
                session_response(self.process_session_info(req).await)?
            }
            BrokerMessage::TaskProgress(req) => {
                task_ack_response(self.process_task_progress(req).await)?
            }
            BrokerMessage::TaskComplete(req) => {
                task_ack_response(self.process_task_complete(req).await)?
            }
            // Both bounded and quick — a lookup, and a check against a
            // compiled schema — so no peer-close race either.
            BrokerMessage::ResultSchema(req) => BrokerResponse {
                outcome: serde_json::json!({ "schema": self.process_result_schema(req).await }),
            },
            BrokerMessage::SubmitResult(req) => {
                let outcome = self.process_submit_result(req).await;
                BrokerResponse {
                    outcome: serde_json::to_value(&outcome).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
                    })?,
                }
            }
            BrokerMessage::CreateAutomation(req) => {
                // A bounded DB write. Like SessionInfo it never long-polls, so
                // there is no peer-close race to run — and unlike Ask there is
                // nothing to tear down if the caller cancels: either the row
                // landed or it didn't, and the response is simply dropped.
                authoring_response(self.process_create_automation(req).await)?
            }
            BrokerMessage::CreateWorkTask(req) => {
                authoring_response(self.process_create_work_task(req).await)?
            }
            BrokerMessage::PersonalAgent(req) if req.tool == "dispatch_wait" => {
                // The one personal-agent tool that waits (for news of the
                // assistant's work, a bounded while). It changes nothing —
                // what it hands the turn is noted, never settled, until the
                // turn's reply says it reported it — so a companion that
                // cancels and drops the socket just ends the wait, raced
                // against peer-close as `Status` is.
                let wait_fut = self.process_personal_agent(req);
                tokio::pin!(wait_fut);
                let mut probe = [0u8; 1];
                let outcome = tokio::select! {
                    biased;
                    outcome = &mut wait_fut => outcome,
                    _ = conn.read(&mut probe) => return Ok(()),
                };
                BrokerResponse {
                    outcome: serde_json::to_value(&outcome).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
                    })?,
                }
            }
            BrokerMessage::PersonalAgent(req) => {
                // Bounded DB work that never waits on a turn or a person —
                // every other personal-agent tool returns at once — so, like
                // CreateWorkTask, no peer-close race.
                let outcome = self.process_personal_agent(req).await;
                BrokerResponse {
                    outcome: serde_json::to_value(&outcome).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
                    })?,
                }
            }
            BrokerMessage::BrowserTabs(req) => {
                // A registry read. No peer-close race for the same reason as
                // SessionInfo: it cannot block on anything.
                browser_tabs_response(self.process_browser_tabs(req).await)?
            }
            BrokerMessage::BrowserSnapshot(req) => {
                // This one CAN take a moment — it evaluates in the page's
                // isolated world and waits for the answer — but it is bounded
                // by the read's own 15 s engine timeout rather than by a human
                // or a long-poll, and abandoning it early would leave the
                // activity line unwritten while the page had already been
                // read. So no peer-close race here either: the read runs to its
                // own end, and a caller that walked away simply gets no answer.
                browser_snapshot_response(self.process_browser_snapshot(req).await)?
            }
            BrokerMessage::BrowserAct(req) => {
                // Same shape as the read: bounded by the engine's own
                // timeouts, and an action that has happened has to leave its
                // line on the strip whether or not the caller is still there.
                browser_act_response(self.process_browser_act(req).await)?
            }
            BrokerMessage::BrowserConsole(req) => {
                // A registry read, like the listing; nothing to block on.
                browser_console_response(self.process_browser_console(req).await)?
            }
            BrokerMessage::BrowserCapture(req) => {
                // Bounded by the capture's own engine timeout, as the read
                // is; the line it leaves on the strip is written on the
                // codeg side whether or not the caller waits.
                browser_capture_response(self.process_browser_capture(req).await)?
            }
            BrokerMessage::BrowserEval(req) => {
                // The one browser message that waits on a human, so it can sit
                // here for a couple of minutes. Still no peer-close race: the
                // question is in front of a person, and whipping it away
                // because the agent's socket went quiet would train them to
                // dismiss dialogs that vanish. It is bounded by the
                // confirmation's own timeout either way.
                browser_eval_response(self.process_browser_eval(req).await)?
            }
            BrokerMessage::BrowserTabOp(req) => {
                // Bounded by the settle timeout on the codeg side. No
                // peer-close race for the same reason the snapshot arm has
                // none: dropping the future mid-flight would leave a tab open
                // (or a page navigated) with nothing on the strip to say so.
                browser_tab_op_response(self.process_browser_tab_op(req).await)?
            }
            BrokerMessage::ComputerApps(req) => {
                // One driver listing behind the helper, bounded by the
                // helper's own timeout. No peer-close race, as for the
                // browser listing: nothing here waits on a person.
                computer_response(&self.process_computer_apps(req).await)?
            }
            BrokerMessage::ComputerWindows(req) => {
                computer_response(&self.process_computer_windows(req).await)?
            }
            BrokerMessage::ComputerShare(req) => {
                // 关闭调用端会撤下仍在等待的桌面确认，不能给已取消的操作留下授权。
                let wait = self.process_computer_share(req);
                tokio::pin!(wait);
                let mut probe = [0u8; 1];
                let outcome = tokio::select! {
                    biased;
                    _ = conn.read(&mut probe) => return Ok(()),
                    outcome = &mut wait => outcome,
                };
                computer_response(&outcome)?
            }
            BrokerMessage::ComputerCapture(req) => {
                let outcome = self.process_computer_capture(conn, req).await;
                computer_capture_response(outcome)?
            }
            BrokerMessage::ComputerSnapshot(req) => {
                computer_response(&self.process_computer_snapshot(conn, req).await)?
            }
            BrokerMessage::ComputerVerify(req) => {
                computer_response(&self.process_computer_verify(conn, req).await)?
            }
            BrokerMessage::ComputerAct(req) => {
                computer_response(&self.process_computer_act(conn, req).await)?
            }
            BrokerMessage::ComputerBatch(req) => {
                computer_response(&self.process_computer_batch(conn, req).await)?
            }
            BrokerMessage::ComputerLaunch(req) => {
                computer_response(&self.process_computer_launch(conn, req).await)?
            }
            BrokerMessage::ComputerClipboard(req) => {
                computer_response(&self.process_computer_clipboard(conn, req).await)?
            }
            BrokerMessage::Cancel(cancel) => {
                self.process_cancel(cancel).await;
                // Empty ack — the companion only uses this to detect the
                // listener has at least seen the cancel before dropping.
                BrokerResponse {
                    outcome: Value::Null,
                }
            }
            // Extension seam (§7.7): the launch's extension tools, as bound to
            // its token at injection. Always answered; empty for an unknown
            // token or a caller whose agent hosts its own tools.
            BrokerMessage::ListExtensionTools(req) => {
                let list = crate::acp::ext_tools::list_launch_tools(&self.tokens, req).await;
                BrokerResponse {
                    outcome: serde_json::to_value(&list).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
                    })?,
                }
            }
            // Extension seam (§7.7): one extension tool call (up to 30 s),
            // raced against peer-close as `Status` is: a companion that
            // cancels and drops the socket cancels the call.
            BrokerMessage::CallExtensionTool(req) => {
                let call_fut = crate::acp::ext_tools::call_launch_tool(
                    &self.tokens,
                    self.parent_lookup.as_ref(),
                    req,
                );
                tokio::pin!(call_fut);
                let mut probe = [0u8; 1];
                let outcome = tokio::select! {
                    biased;
                    outcome = &mut call_fut => outcome,
                    _ = conn.read(&mut probe) => return Ok(()),
                };
                BrokerResponse {
                    outcome: serde_json::to_value(&outcome).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
                    })?,
                }
            }
            // Extension seam (§7.7): cancel a call by its handle; a null ack.
            BrokerMessage::CancelExtensionTool(req) => {
                crate::acp::ext_tools::cancel_launch_tool(&self.tokens, req).await;
                BrokerResponse {
                    outcome: Value::Null,
                }
            }
        };
        write_frame(conn, &resp).await?;
        Ok(())
    }

    /// Validate the token, resolve the caller's parent connection/conversation,
    /// and query the status of every requested task id (optionally blocking per
    /// the wire `wait_ms`: omitted → immediate snapshot, explicit `0` → block
    /// until a task is terminal, a positive value → bounded long-poll clamped to
    /// [`STATUS_WAIT_MAX_MS`]). Backs the `get_delegation_status` tool. Returns
    /// one report per requested id, in request order. An invalid token reports
    /// `Unknown` for each id — the caller can't usefully distinguish it from a
    /// genuinely unknown task, and we don't leak which. The second value is what
    /// the broker has to get back when the reports can't be delivered
    /// ([`DelegationBroker::untell_early_replies`]).
    async fn process_status(
        &self,
        req: BrokerStatusRequest,
    ) -> (Vec<DelegationTaskReport>, Option<u64>) {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            let reports = req.task_ids.iter().map(|id| unknown_report(id)).collect();
            return (reports, None);
        };
        // Identity-less hosts (Cursor) announce this MCP call as a generic
        // "MCP: tool" and never upgrade it on the wire — the companion
        // round-trip landing here is the FIRST moment anything knows the call
        // is `get_delegation_status`. Restore the live card's identity before
        // running the (possibly long-poll-blocked) status query; on ordinary
        // hosts the broker's sticky gate makes this a no-op.
        let mut rename_input = serde_json::Map::new();
        rename_input.insert(
            "task_ids".into(),
            serde_json::Value::Array(
                req.task_ids
                    .iter()
                    .map(|id| serde_json::Value::String(id.clone()))
                    .collect(),
            ),
        );
        if let Some(ms) = req.wait_ms {
            rename_input.insert("wait_ms".into(), serde_json::Value::Number(ms.into()));
        }
        self.broker
            .rewrite_identityless_tool_call(
                &entry.parent_connection_id,
                crate::acp::delegation::STATUS_TOOL_REWRITE_TITLE,
                serde_json::Value::Object(rename_input),
            )
            .await;
        let parent_conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        // Map the wire `wait_ms` to a wait mode: omitted → immediate poll, an
        // explicit `0` → block with no timeout (long-running children), any
        // positive value → bounded long-poll clamped to the hard ceiling.
        let wait = match req.wait_ms {
            None => StatusWait::Immediate,
            Some(0) => StatusWait::Infinite,
            Some(ms) => StatusWait::Bounded(ms.min(STATUS_WAIT_MAX_MS)),
        };
        self.broker
            .answer_status(
                &entry.parent_connection_id,
                parent_conversation_id,
                &req.task_ids,
                wait,
            )
            .await
    }

    /// Validate the token, resolve the caller's parent, and cancel the task.
    /// Backs the `cancel_delegation` tool.
    async fn process_cancel_task(&self, req: BrokerCancelTaskRequest) -> DelegationTaskReport {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return unknown_report(&req.task_id);
        };
        // Same identity restoration as `process_status` — see the comment
        // there. `cancel_delegation` results are free-form text, so the
        // completion-time sniff can't cover this tool; the call-time rename
        // is its only identity source on identity-less hosts.
        let mut rename_input = serde_json::Map::new();
        rename_input.insert(
            "task_id".into(),
            serde_json::Value::String(req.task_id.clone()),
        );
        self.broker
            .rewrite_identityless_tool_call(
                &entry.parent_connection_id,
                crate::acp::delegation::CANCEL_TOOL_REWRITE_TITLE,
                serde_json::Value::Object(rename_input),
            )
            .await;
        let parent_conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        self.broker
            .cancel_task_by_id(
                &entry.parent_connection_id,
                parent_conversation_id,
                &req.task_id,
            )
            .await
    }

    /// Validate the token, resolve the caller's parent, and resume the task.
    /// Backs the `resume_delegation` tool. Unlike `delegate_to_agent`, the
    /// parent conversation is REQUIRED here even though the broker could
    /// technically look the child up without it: ownership of a resumable task
    /// is proven by the child row's `parent_id` matching the caller's current
    /// conversation, so a caller with no conversation has no claim to resume
    /// anything.
    async fn process_resume_task(&self, req: BrokerResumeTaskRequest) -> DelegationTaskReport {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return unknown_report(&req.task_id);
        };
        if self.questions.task_start_blocked(&entry.parent_connection_id).await {
            return cancel("parent is unavailable or blocked by an unanswered/stopped question; do not start remaining work until an explicit user response");
        }
        // Same call-time identity restoration as `process_status` /
        // `process_cancel_task`: like cancel, the resume result is free-form
        // report text with no stable prefix for the completion-time sniff, so
        // this rename is the only identity source on identity-less hosts.
        let mut rename_input = serde_json::Map::new();
        rename_input.insert(
            "task_id".into(),
            serde_json::Value::String(req.task_id.clone()),
        );
        if let Some(reason) = req.reason.as_deref() {
            rename_input.insert(
                "reason".into(),
                serde_json::Value::String(reason.to_string()),
            );
        }
        self.broker
            .rewrite_identityless_tool_call(
                &entry.parent_connection_id,
                crate::acp::delegation::RESUME_TOOL_REWRITE_TITLE,
                serde_json::Value::Object(rename_input),
            )
            .await;
        let Some(parent_conversation_id) = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await
        else {
            return cancel("parent has no active conversation");
        };
        self.broker
            .resume_delegation(ResumeDelegationRequest {
                parent_connection_id: entry.parent_connection_id,
                parent_conversation_id,
                task_id: req.task_id,
                reason: req.reason,
                external_handle: req.external_handle,
            })
            .await
    }

    /// Validate the token, resolve the caller's parent, and hand the message to
    /// the task's running child. Backs the `steer_delegation` tool.
    ///
    /// The message rides the child's own live-feedback channel, headed by
    /// [`PARENT_STEER_HEAD`] so the child can tell it from its user's words,
    /// and the answer says how far it got: into the running turn, or queued
    /// for the child's next `check_user_feedback`. A child whose turn is over
    /// while work of it still runs starts another with it. Any other with no
    /// turn to take it is refused, never queued elsewhere — nothing interrupts
    /// the child to make room.
    async fn process_steer_task(&self, req: BrokerSteerTaskRequest) -> DelegationTaskReport {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return unknown_report(&req.task_id);
        };
        // Same call-time identity restoration as `process_cancel_task`: the
        // steer result is free-form report text, so on identity-less hosts
        // this rename is the only thing that names the call.
        let mut rename_input = serde_json::Map::new();
        rename_input.insert(
            "task_id".into(),
            serde_json::Value::String(req.task_id.clone()),
        );
        rename_input.insert(
            "message".into(),
            serde_json::Value::String(req.message.clone()),
        );
        self.broker
            .rewrite_identityless_tool_call(
                &entry.parent_connection_id,
                crate::acp::delegation::STEER_TOOL_REWRITE_TITLE,
                serde_json::Value::Object(rename_input),
            )
            .await;
        let parent_conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        let (child_connection_id, report) = match self
            .broker
            .steer_target(
                &entry.parent_connection_id,
                parent_conversation_id,
                &req.task_id,
            )
            .await
        {
            SteerTarget::Running {
                child_connection_id,
                report,
            } => (child_connection_id, report),
            SteerTarget::Refused(report) => return report,
        };
        let message = req.message.trim();
        if message.is_empty() {
            return not_steered_report(report, "the message is empty.");
        }
        // The head and the space after it count against the note's bound too.
        let room = MAX_FEEDBACK_CHARS - PARENT_STEER_HEAD.chars().count() - 1;
        if message.chars().count() > room {
            return not_steered_report(
                report,
                &format!("the message is longer than {room} characters; shorten it."),
            );
        }
        // On the message's first line, so a reader that takes notes a line
        // at a time keeps it with the message.
        let text = format!("{PARENT_STEER_HEAD} {message}");
        let mut report = report;
        let mut taken = self
            .feedback
            .steer_delegated_child(&child_connection_id, text.clone())
            .await
            .map(Some);
        // A child that ended its turn but isn't done takes it as its next prompt.
        if matches!(taken, Err(AcpError::NoActiveTurn | AcpError::FeedbackDisabled)) {
            match self
                .broker
                .prompt_held_child(&req.task_id, &child_connection_id, text)
                .await
            {
                Some(Ok(())) => taken = Ok(None),
                Some(Err(e)) => return not_steered_report(report, &format!("{e}.")),
                None => {}
            }
        }
        match taken {
            Ok(note) => {
                let how = match note.map(|note| note.status) {
                    None => {
                        "Sent as the sub-agent's next turn: it had ended the one before, with \
                         work still running."
                    }
                    Some(FeedbackStatus::Pending) => {
                        "Queued: the sub-agent sees it the next time it calls \
                         check_user_feedback, which it may not do again before it finishes."
                    }
                    Some(FeedbackStatus::Sent) => {
                        "Sent into the sub-agent's running turn; its agent confirms receipt \
                         only later."
                    }
                    Some(FeedbackStatus::Delivered | FeedbackStatus::Failed) => {
                        "Delivered into the sub-agent's running turn."
                    }
                };
                report.message = Some(format!(
                    "{how} It cannot reply to it; its result shows how it was taken. \
                     Collect the result with get_delegation_status as before."
                ));
                report
            }
            Err(AcpError::NoActiveTurn) => not_steered_report(
                report,
                "the sub-agent has no turn able to take it right now: it may be finishing, \
                 waiting on its background work, or waiting on a decision in Codeg. Wait for \
                 its result, or try again shortly.",
            ),
            Err(AcpError::FeedbackDisabled) => not_steered_report(
                report,
                "this sub-agent cannot take messages while it runs: live feedback was off \
                 when it started, and its agent takes nothing mid-turn.",
            ),
            Err(AcpError::ConnectionNotFound(_)) => not_steered_report(
                report,
                "the sub-agent's session has just ended; see get_delegation_status.",
            ),
            Err(AcpError::InvalidFeedback(why)) => {
                not_steered_report(report, &format!("the message was rejected ({why})."))
            }
            Err(e) => not_steered_report(report, &format!("{e}.")),
        }
    }

    /// Validate the token and resolve the `check_user_feedback` target: the
    /// caller's parent connection id. `None` on an invalid token — the LLM can't
    /// usefully distinguish "no notes" from "bad token", and we don't leak which.
    async fn feedback_target(&self, req: &BrokerFeedbackRequest) -> Option<String> {
        let entry = self.tokens.lookup(&req.token).await?;
        Some(entry.parent_connection_id)
    }

    /// Validate the token and resolve the `ask_user_question` target: the
    /// caller's parent connection id. `None` on an invalid token — the LLM gets
    /// an unavailable error, without leaking which check failed.
    async fn ask_target(&self, req: &BrokerAskRequest) -> Option<String> {
        let entry = self.tokens.lookup(&req.token).await?;
        Some(entry.parent_connection_id)
    }

    /// Mark the named feedback notes delivered, after the companion confirms it
    /// returned them to the agent. Token-scoped to the parent connection. Unknown
    /// tokens are dropped (no LLM on the receiving end to react).
    async fn process_commit_feedback(&self, req: BrokerCommitFeedbackRequest) {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return;
        };
        self.feedback
            .commit_feedback_delivered(&entry.parent_connection_id, req.ids)
            .await;
    }

    /// Validate token + dispatch cancel to the broker. Unknown tokens and
    /// parent-mismatched cancels are silently dropped — there's no LLM on
    /// the receiving end of this method to react to errors.
    async fn process_cancel(&self, cancel: BrokerCancelRequest) {
        let Some(_entry) = self.tokens.lookup(&cancel.token).await else {
            return;
        };
        let reason = cancel
            .reason
            .unwrap_or_else(|| "mcp client canceled".into());
        self.broker
            .cancel_by_external_handle(&cancel.external_handle, reason)
            .await;
    }

    /// Validate the token and resolve the `get_session_info` target. An invalid
    /// token yields a `found:false` outcome (the LLM can't usefully distinguish it
    /// from a deleted session, and we don't leak which).
    ///
    /// SCOPE (deliberate, user-confirmed): the lookup is by codeg conversation id
    /// and is intentionally NOT scoped to the caller's parent connection or to the
    /// session ids actually referenced in the prompt — any non-deleted session
    /// resolves. This is sound in codeg's single-tenant trust model: there is no
    /// per-user isolation anywhere (desktop is one local user; server mode shares
    /// one `CODEG_TOKEN` + one data dir across an operator's devices), the user can
    /// already open every session in the UI, and the agent already has full
    /// filesystem access to every agent's raw session files via its own tools — so
    /// reading session metadata by id is strictly less capability than the agent
    /// already holds, not an escalation. The token gate above still prevents an
    /// unrelated process from reaching the broker at all.
    async fn process_session_info(&self, req: BrokerSessionRequest) -> SessionInfo {
        if self.tokens.lookup(&req.token).await.is_none() {
            return SessionInfo::not_found(req.session_id);
        }
        self.session_info
            .resolve(req.session_id, req.max_messages.unwrap_or(0), req.before)
            .await
    }

    /// Validate the token and list the browser tabs an agent may know about.
    ///
    /// An invalid token gets the same answer a runtime with no browser gets:
    /// an empty list. Consistent with every other arm here — a caller that
    /// cannot prove it is a companion learns nothing, not even whether the
    /// user has any tabs open.
    ///
    /// Not scoped to the caller's parent connection, for the reason spelled
    /// out on [`BrokerBrowserTabsRequest`]: tabs belong to the user, and what
    /// an agent may read of one is the per-tab grant.
    async fn process_browser_tabs(&self, req: BrokerBrowserTabsRequest) -> BrowserTabsOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserTabsOutcome::default();
        }
        self.browser.list_tabs().await
    }

    /// Validate the token and read one shared page.
    ///
    /// An invalid token is told the tab does not exist — the same answer a
    /// wrong id gets, so a caller off the street cannot use the refusal codes
    /// to probe which tabs are open or which of them are shared.
    async fn process_browser_snapshot(
        &self,
        req: BrokerBrowserSnapshotRequest,
    ) -> BrowserSnapshotOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserSnapshotOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.snapshot(&req.tab_id, req.max_chars).await
    }

    /// Validate the token and act on one shared page. An invalid token gets
    /// the same "no such tab" a wrong id gets, for the reason given on
    /// [`Self::process_browser_snapshot`].
    async fn process_browser_act(&self, req: BrokerBrowserActRequest) -> BrowserActOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserActOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.act(&req.tab_id, req.request).await
    }

    /// Validate the token and read one shared page's console; an invalid
    /// token gets "no such tab", as everywhere here.
    async fn process_browser_console(
        &self,
        req: BrokerBrowserConsoleRequest,
    ) -> BrowserConsoleOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserConsoleOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.console(&req.tab_id, req.query).await
    }

    /// Validate the token and capture one shared page; an invalid token gets
    /// "no such tab", as everywhere here.
    async fn process_browser_capture(
        &self,
        req: BrokerBrowserCaptureRequest,
    ) -> BrowserCaptureOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserCaptureOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.capture(&req.tab_id, req.request).await
    }

    /// Validate the token and run one snippet on one shared page; an invalid
    /// token gets "no such tab", as everywhere here.
    ///
    /// Checking the token BEFORE the access impl matters more here than
    /// anywhere else on this surface: the impl is what raises the dialog, and
    /// a caller with no standing must not be able to put a question in front
    /// of the user at all.
    async fn process_browser_eval(&self, req: BrokerBrowserEvalRequest) -> BrowserEvalOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserEvalOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.eval(&req.tab_id, req.request).await
    }

    /// Validate the token and open / navigate / close one tab.
    ///
    /// The token is checked before the access impl, as everywhere here: an
    /// invalid one must not be able to open a tab on the user's screen, and
    /// hears the same "no such tab" every other unauthenticated round trip
    /// gets. An `Open` has no tab to name, so it hears the note instead —
    /// which reveals nothing either, being what a session with the browser
    /// switched off also hears.
    async fn process_browser_tab_op(&self, req: BrokerBrowserTabOpRequest) -> BrowserTabOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            let tab_id = req.op.tab_id();
            return BrowserTabOutcome::refused(
                tab_id,
                ERROR_NO_SUCH_TAB,
                match tab_id {
                    Some(tab_id) => format!("No browser tab {tab_id} is open."),
                    None => crate::acp::browser_tools::NO_BROWSER_NOTE.to_string(),
                },
            );
        }
        self.browser.tab_op(req.op).await
    }

    /// Validate the token and list the running applications. An invalid token
    /// hears what a runtime with no desktop hears: nothing is listed, so a
    /// caller that cannot prove it is a companion learns nothing about what
    /// is running.
    async fn process_computer_apps(&self, req: BrokerComputerAppsRequest) -> ComputerAppsOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return ComputerAppsOutcome::default();
        }
        self.computer.list_apps().await
    }

    /// Validate the token and list the windows. Same unauthenticated answer as
    /// the application listing.
    async fn process_computer_windows(
        &self,
        req: BrokerComputerWindowsRequest,
    ) -> ComputerWindowsOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return ComputerWindowsOutcome::default();
        }
        self.computer.list_windows(req.pid).await
    }

    async fn process_computer_share(
        &self,
        req: BrokerComputerShareRequest,
    ) -> ComputerShareOutcome {
        if !cfg!(feature = "tauri-runtime") || self.tokens.lookup(&req.token).await.is_none() {
            return ComputerShareOutcome::refused(ERROR_UNAVAILABLE, NO_DESKTOP_NOTE);
        }
        // Socket 客户端也须通过校验，不能仅依赖 MCP 参数检查。
        if let Err(note) = validate_computer_share(&req.target_ids, req.level) {
            return ComputerShareOutcome::refused("computer_invalid_request", note);
        }
        self.computer
            .request_window_sharing(req.target_ids, req.level)
            .await
    }

    /// 竞争时立即回执，避免将基于旧界面的动作留待稍后投递。
    async fn computer_operation<T>(
        &self,
        conn: &mut (impl AsyncReadExt + Unpin),
        token: &str,
        unauthenticated: impl FnOnce() -> T,
        busy: impl FnOnce() -> T,
        operation: impl Future<Output = T>,
        reserve: impl FnOnce(&T) -> bool,
    ) -> T {
        let mut probe = [0u8; 1];
        let caller = tokio::select! {
            biased;
            _ = conn.read(&mut probe) => return unauthenticated(),
            caller = self.tokens.computer_caller(token) => caller,
        };
        let Some(caller) = caller else {
            return unauthenticated();
        };
        let lease = self.computer_lease.try_enter(caller.clone());
        if caller.is_revoked() {
            return unauthenticated();
        }
        let Some(lease) = lease else {
            return busy();
        };

        // 已投递的动作由桌面服务收尾。调用端失联后不续租，也不重放。
        tokio::pin!(operation);
        let mut started = false;
        let outcome = tokio::select! {
            biased;
            _ = conn.read(&mut probe) => None,
            outcome = poll_fn(|cx| {
                started = true;
                operation.as_mut().poll(cx)
            }) => Some(outcome),
        };
        match outcome {
            Some(outcome) => {
                lease.finish(true, reserve(&outcome));
                outcome
            }
            None if started => {
                let outcome = operation.await;
                lease.finish(false, false);
                outcome
            }
            None => {
                lease.finish(false, false);
                unauthenticated()
            }
        }
    }

    async fn process_computer_capture(
        &self,
        conn: &mut (impl AsyncReadExt + Unpin),
        req: BrokerComputerCaptureRequest,
    ) -> ComputerCaptureOutcome {
        self.computer_operation(
            conn,
            &req.token,
            || {
                ComputerCaptureOutcome::refused(
                    &req.target_id,
                    ERROR_NO_SUCH_TARGET,
                    no_such_target_note(&req.target_id),
                )
            },
            || ComputerCaptureOutcome::refused(&req.target_id, BUSY.0, BUSY.1),
            self.computer.capture(&req.target_id, req.max_dimension),
            |out| out.capture.is_some(),
        )
        .await
    }

    async fn process_computer_snapshot(
        &self,
        conn: &mut (impl AsyncReadExt + Unpin),
        req: BrokerComputerSnapshotRequest,
    ) -> ComputerSnapshotOutcome {
        self.computer_operation(
            conn,
            &req.token,
            || {
                ComputerSnapshotOutcome::refused(
                    &req.target_id,
                    ERROR_NO_SUCH_TARGET,
                    no_such_target_note(&req.target_id),
                )
            },
            || ComputerSnapshotOutcome::refused(&req.target_id, BUSY.0, BUSY.1),
            self.computer.snapshot(&req.target_id, req.request),
            |out| out.snapshot.is_some(),
        )
        .await
    }

    async fn process_computer_verify(
        &self,
        conn: &mut (impl AsyncReadExt + Unpin),
        req: BrokerComputerVerifyRequest,
    ) -> ComputerVerifyOutcome {
        self.computer_operation(
            conn,
            &req.token,
            || {
                ComputerVerifyOutcome::refused(
                    &req.target_id,
                    ERROR_NO_SUCH_TARGET,
                    no_such_target_note(&req.target_id),
                )
            },
            || ComputerVerifyOutcome::refused(&req.target_id, BUSY.0, BUSY.1),
            self.computer.verify(&req.target_id, req.request),
            |out| out.verify.is_some(),
        )
        .await
    }

    async fn process_computer_act(
        &self,
        conn: &mut (impl AsyncReadExt + Unpin),
        req: BrokerComputerActRequest,
    ) -> ComputerActOutcome {
        self.computer_operation(
            conn,
            &req.token,
            || {
                ComputerActOutcome::refused(
                    &req.target_id,
                    ERROR_NO_SUCH_TARGET,
                    no_such_target_note(&req.target_id),
                )
            },
            || ComputerActOutcome::refused(&req.target_id, BUSY.0, BUSY.1),
            self.computer.act(&req.target_id, req.request, req.delivery),
            |out| out.action.is_some(),
        )
        .await
    }

    async fn process_computer_batch(
        &self,
        conn: &mut (impl AsyncReadExt + Unpin),
        req: BrokerComputerBatchRequest,
    ) -> ComputerBatchOutcome {
        self.computer_operation(
            conn,
            &req.token,
            || {
                ComputerBatchOutcome::refused(
                    &req.target_id,
                    ERROR_NO_SUCH_TARGET,
                    no_such_target_note(&req.target_id),
                )
            },
            || ComputerBatchOutcome::refused(&req.target_id, BUSY.0, BUSY.1),
            async {
                if let Err(note) = req.request.validate(&req.target_id) {
                    return ComputerBatchOutcome::refused(
                        &req.target_id,
                        "computer_invalid_batch",
                        note,
                    );
                }
                self.computer.batch(&req.target_id, req.request).await
            },
            |out| {
                out.results.iter().any(|step| step.action.is_some())
                    || out
                        .snapshot
                        .as_ref()
                        .is_some_and(|out| out.snapshot.is_some())
            },
        )
        .await
    }

    async fn process_computer_launch(
        &self,
        conn: &mut (impl AsyncReadExt + Unpin),
        req: BrokerComputerLaunchRequest,
    ) -> ComputerLaunchOutcome {
        self.computer_operation(
            conn,
            &req.token,
            || ComputerLaunchOutcome::refused(ERROR_UNAVAILABLE, NO_DESKTOP_NOTE),
            || ComputerLaunchOutcome::refused(BUSY.0, BUSY.1),
            self.computer.launch_app(req.name, req.key),
            |out| out.app.is_some(),
        )
        .await
    }

    async fn process_computer_clipboard(
        &self,
        conn: &mut (impl AsyncReadExt + Unpin),
        req: BrokerComputerClipboardRequest,
    ) -> ComputerClipboardOutcome {
        self.computer_operation(
            conn,
            &req.token,
            || ComputerClipboardOutcome::refused(ERROR_UNAVAILABLE, NO_DESKTOP_NOTE),
            || ComputerClipboardOutcome::refused(BUSY.0, BUSY.1),
            self.computer.clipboard(req.op),
            |out| out.written || out.text.is_some(),
        )
        .await
    }

    /// Validate the token and hand the progress report to the task engine,
    /// which resolves the parent connection to its owning task + generation.
    async fn process_task_progress(&self, req: BrokerTaskProgressRequest) -> TaskReportAck {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return TaskReportAck::rejected("invalid token");
        };
        self.tasks
            .report_progress(&entry.parent_connection_id, &req.message)
            .await
    }

    /// Validate the token and hand the final verdict to the task engine.
    async fn process_task_complete(&self, req: BrokerTaskCompleteRequest) -> TaskReportAck {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return TaskReportAck::rejected("invalid token");
        };
        self.tasks
            .complete(
                &entry.parent_connection_id,
                &req.verdict,
                req.summary.as_deref(),
                &req.thread_replies,
            )
            .await
    }

    /// Validate the token and look up the schema `submit_result` takes on the
    /// caller's connection. An invalid token hears what a connection asked
    /// for no result hears.
    async fn process_result_schema(&self, req: BrokerResultSchemaRequest) -> Option<Value> {
        let entry = self.tokens.lookup(&req.token).await?;
        self.results.schema(&entry.parent_connection_id).await
    }

    /// Validate the token and check the result against the caller's schema.
    async fn process_submit_result(
        &self,
        req: BrokerSubmitResultRequest,
    ) -> crate::cli_run::output_schema::SubmitOutcome {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return crate::cli_run::output_schema::SubmitOutcome::not_asked();
        };
        self.results
            .submit(&entry.parent_connection_id, req.result)
            .await
    }

    /// 从 token 解析调用方会话与工作目录；身份无效或父连接有未答/已停止提问时拒绝，
    /// 防止创建可被自动启动的新工作。
    async fn authoring_context(&self, token: &str) -> Result<AuthoringContext, &'static str> {
        let entry = self.tokens.lookup(token).await.ok_or("invalid token")?;
        if self.questions.task_start_blocked(&entry.parent_connection_id).await {
            return Err("parent is unavailable or blocked by an unanswered/stopped question; do not start remaining work until an explicit user response");
        }
        let conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        Ok(AuthoringContext {
            conversation_id,
            working_dir: entry.working_dir,
            host_reads_files: !entry.agent_hosts_tools,
        })
    }

    /// Validate the token and hand the automation spec to the authoring impl,
    /// which re-checks the feature flag before writing.
    async fn process_create_automation(
        &self,
        req: BrokerCreateAutomationRequest,
    ) -> AuthoringOutcome {
        let ctx = match self.authoring_context(&req.token).await {
            Ok(ctx) => ctx,
            Err(reason) => return AuthoringOutcome::rejected("automation", reason),
        };
        self.authoring.create_automation(ctx, req.spec).await
    }

    /// Validate the token and hand the task spec to the authoring impl.
    async fn process_create_work_task(&self, req: BrokerCreateWorkTaskRequest) -> AuthoringOutcome {
        let ctx = match self.authoring_context(&req.token).await {
            Ok(ctx) => ctx,
            Err(reason) => return AuthoringOutcome::rejected("work_task", reason),
        };
        self.authoring.create_work_task(ctx, req.spec).await
    }

    /// Validate the token and hand the call to the personal agent's engine,
    /// which answers only its own current connection. The socket is gated by
    /// the token alone and `--features` is a string in the agent's MCP config,
    /// so hiding the tools from every other companion is not enough: the
    /// engine re-checks that the caller is the personal agent.
    async fn process_personal_agent(
        &self,
        req: crate::acp::delegation::transport::BrokerPersonalAgentRequest,
    ) -> crate::acp::pa_bridge::ToolOutcome {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return crate::acp::pa_bridge::ToolOutcome::refused("invalid token");
        };
        crate::acp::pa_bridge::call_tool(&entry.parent_connection_id, &req.tool, req.arguments)
            .await
    }

    /// The roster for the companion's schema. A bad token gets an error
    /// payload rather than a dropped connection: the companion must always get
    /// an answer from a listener that understands the message.
    async fn process_list_assistants(&self, req: BrokerListAssistantsRequest) -> serde_json::Value {
        if self.tokens.lookup(&req.token).await.is_none() {
            return serde_json::json!({ "assistants": [], "error": "invalid token" });
        }
        let roster = crate::acp::delegation::assistants::roster_for_companion(
            self.broker.assistant_roster().await,
            req.bots,
        );
        serde_json::json!({ "assistants": roster })
    }

    async fn process(&self, req: BrokerRequest) -> DelegationTaskReport {
        // 1. Token + parent_connection_id consistency check. Treat both as
        //    "canceled" since the LLM can't usefully react to either —
        //    the parent has either been torn down or is impersonating.
        let entry = match self.tokens.lookup(&req.token).await {
            Some(e) => e,
            None => return cancel("invalid token"),
        };
        if entry.parent_connection_id != req.parent_connection_id {
            return cancel("token does not match parent connection");
        }

        if self.questions.task_start_blocked(&entry.parent_connection_id).await {
            return cancel("parent is unavailable or blocked by an unanswered/stopped question; do not start remaining work until an explicit user response");
        }

        // 2. Resolve the parent's current conversation. Without one the
        //    broker can't link the child row to the parent.
        let parent_conversation_id = match self
            .parent_lookup
            .current_conversation_id(&req.parent_connection_id)
            .await
        {
            Some(id) => id,
            None => return cancel("parent has no active conversation"),
        };

        // 3. Parse the delegate_to_agent arguments. Schema validation lives
        //    on the LLM side; we only enforce what the broker can't. An
        //    `assistant_id` wins over `agent_type` and is resolved NOW, from
        //    the database: the assistant supplies the agent, its options and
        //    its brief, frozen for this run.
        let asked = match delegation_target_from_args(&req.input) {
            // 必须先识别远程目标，绝不查本机助手，也不让非法远程参数退回本机。
            Ok(DelegationTarget::Remote { .. }) => {
                let task = match remote_request_task(&req.input) {
                    Ok(task) => task,
                    Err((code, message)) => return report_failed(&code, &message),
                };
                let prepared = self
                    .broker
                    .prepare_remote_target(parent_conversation_id, &req.input)
                    .await;
                let delegation_req =
                    match remote_delegation_request(req, parent_conversation_id, task, prepared) {
                        Ok(req) => req,
                        Err((code, message)) => return report_failed(&code, &message),
                    };
                return self.broker.start_delegation(delegation_req).await;
            }
            Ok(target) => target,
            Err(DelegationTargetError::InvalidBot(raw))
            | Err(DelegationTargetError::InvalidAssistantId(raw)) => {
                return self.assistant_not_found(&raw).await;
            }
            Err(DelegationTargetError::MixedLocalRemoteTarget) => {
                return report_failed(
                    "mixed_local_remote_target",
                    "远程委派不得同时指定本机 agent_type 或 assistant_id",
                );
            }
            Err(DelegationTargetError::InvalidRemoteTarget(field)) => {
                return report_failed(
                    "invalid_remote_target",
                    &format!("远程委派参数无效：{field}"),
                );
            }
            Err(DelegationTargetError::InvalidAgentType(raw)) => return invalid_agent_type(&raw),
            Err(DelegationTargetError::Missing) => {
                return report_failed(
                    "invalid_agent_type",
                    "missing agent_type (or bot, to delegate to an assistant)",
                );
            }
        };
        // An agent target names the agent (`kind`), which leaves its source
        // open, or one source of it (`kind@slug`); an assistant runs on what
        // its work is set to. The broker refuses a source that cannot run
        // before it spawns anything.
        let (pick, assistant) = match &asked {
            DelegationTarget::Agent(id) => {
                let named = Some(id.clone()).filter(|id| !id.is_default());
                (AgentPick::new(id.kind(), named), None)
            }
            DelegationTarget::Bot(uid) => match self.broker.resolve_bot(uid).await {
                Some((pick, assistant)) => (pick, Some(assistant)),
                None => return self.assistant_not_found(uid).await,
            },
            DelegationTarget::Assistant(id) => {
                match self.broker.resolve_legacy_assistant(*id).await {
                    Some((pick, assistant)) => (pick, Some(assistant)),
                    None => return self.assistant_not_found(&id.to_string()).await,
                }
            }
            // 远程目标在上面已经提前返回。
            DelegationTarget::Remote { .. } => {
                return report_failed("invalid_remote_target", "远程目标未进入远程分支");
            }
        };
        let AgentPick {
            agent: agent_type,
            fixed: agent_instance,
        } = pick;
        let task = match req.input.get("task").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() => s.to_string(),
            _ => {
                return report_failed("invalid_working_dir", "missing or empty task");
            }
        };
        // The `working_dir` the LLM explicitly passed (before defaulting),
        // used by the broker's correlation key. `None` when omitted —
        // symmetric with the ACP `raw_input`, which also omits it then.
        let requested_working_dir = req
            .input
            .get("working_dir")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let working_dir = requested_working_dir
            .clone()
            .or_else(|| Some(entry.working_dir.to_string_lossy().to_string()));

        let delegation_req = DelegationRequest {
            parent_connection_id: req.parent_connection_id,
            parent_conversation_id,
            parent_tool_use_id: req.parent_tool_use_id,
            agent_type,
            agent_instance,
            task,
            working_dir,
            requested_working_dir,
            external_handle: req.external_handle,
            assistant,
            remote: None,
            asked: Some(asked),
        };
        self.broker.start_delegation(delegation_req).await
    }

    async fn assistant_not_found(&self, asked: &str) -> DelegationTaskReport {
        let roster = self.broker.assistant_roster().await;
        report_failed(
            "assistant_not_found",
            &assistant_not_found_message(asked, &roster),
        )
    }
}

/// 远程路径只能由已登记的 folder 换算，不能接受调用方自由指定。
fn remote_request_task(input: &Value) -> Result<String, (String, String)> {
    if input.get("working_dir").is_some() || input.get("remote_workspace").is_some() {
        return Err((
            "invalid_working_dir".into(),
            "远程委派只能指定 remote_folder_id，不能指定 working_dir 或 remote_workspace".into(),
        ));
    }
    match input.get("task").and_then(Value::as_str) {
        Some(task) if !task.trim().is_empty() => Ok(task.to_string()),
        _ => Err(("invalid_working_dir".into(), "missing or empty task".into())),
    }
}

/// 保留 prepare 的授权/目录错误码；只有成功结果才能进入启动分支。
fn remote_delegation_request(
    req: BrokerRequest,
    parent_conversation_id: i32,
    task: String,
    prepared: Result<RemoteDelegationTarget, (String, String)>,
) -> Result<DelegationRequest, (String, String)> {
    let remote = prepared?;
    Ok(DelegationRequest {
        parent_connection_id: req.parent_connection_id,
        parent_conversation_id,
        parent_tool_use_id: req.parent_tool_use_id,
        agent_type: crate::models::AgentType::ClaudeCode,
        agent_instance: None,
        task,
        working_dir: Some(remote.workspace.clone()),
        // lifecycle 的匹配键读取原始 working_dir；远程请求禁止传路径，因此为 None。
        requested_working_dir: None,
        external_handle: req.external_handle,
        assistant: None,
        remote: Some(remote),
        asked: None,
    })
}

/// Serialize a [`DelegationTaskReport`] into a [`BrokerResponse`] for the wire.
/// Used by the `Call` / `CancelTask` arms, which each resolve to one report.
fn report_response(report: DelegationTaskReport) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&report).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a batch of [`DelegationTaskReport`]s into a `{ "tasks": [..] }`
/// envelope for the `Status` arm. The companion reads this back and renders it
/// uniformly as a `{ "tasks": [..] }` result — one entry per requested id,
/// whether the poll asked for a single id or a whole fan-out.
fn reports_response(reports: Vec<DelegationTaskReport>) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::json!({
            "tasks": serde_json::to_value(&reports).map_err(|e| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
            })?,
        }),
    })
}

/// Serialize the pending feedback notes into a
/// `{ "count": N, "feedback": [..], "_commit_ids": [..] }` envelope for the
/// `Feedback` arm. Only the lean `text` + `created_at` reach the agent; the
/// `_commit_ids` are internal — the companion echoes them back in a
/// `CommitFeedback` once it delivers the result, and `render_feedback_result`
/// strips them from the agent-facing output. `count == 0` is "no new feedback".
fn feedback_response(items: &[PendingFeedback]) -> std::io::Result<BrokerResponse> {
    let notes: Vec<Value> = items
        .iter()
        .map(|p| serde_json::json!({ "text": p.text, "created_at": p.created_at }))
        .collect();
    let ids: Vec<&str> = items.iter().map(|p| p.id.as_str()).collect();
    Ok(BrokerResponse {
        outcome: serde_json::json!({
            "count": notes.len(),
            "feedback": notes,
            "_commit_ids": ids,
        }),
    })
}

/// Serialize a resolved [`QuestionOutcome`] into a [`BrokerResponse`] for the
/// `Ask` arm — the `{ answers, declined }` envelope the companion renders.
fn ask_response(outcome: &QuestionOutcome) -> std::io::Result<BrokerResponse> {
    ask_outcome_response(BrokerAskOutcome {
        answer: outcome.clone(),
        error: None,
    })
}

fn ask_outcome_response(outcome: BrokerAskOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

enum AskWaitResult {
    Answered(QuestionOutcome),
    Cancelled,
    TimedOut,
    PeerClosed,
}

fn question_answer_result(
    outcome: Result<QuestionOutcome, tokio::sync::oneshot::error::RecvError>,
) -> AskWaitResult {
    match outcome {
        Ok(outcome) => AskWaitResult::Answered(outcome),
        Err(_) => AskWaitResult::Cancelled,
    }
}

/// 按共享期限等待提问结果：用户答复、对端关闭，或期限到点。
///
/// 期限来自注册时创建的 [`crate::acp::question::QuestionDeadline`]。用户每次
/// 延长都会推进它并唤醒这里，因此原期限到点后不会误判超时；醒来后总是按最新
/// 期限重新计时。没有期限时退化为无倒计时的等待。
async fn wait_for_question_answer<C>(
    conn: &mut C,
    questions: &Arc<dyn SessionQuestionAccess>,
    parent_connection_id: &str,
    reg: &mut crate::acp::question::RegisteredQuestion,
    retry_on_timeout: bool,
    stop_on_timeout: bool,
) -> AskWaitResult
where
    C: AsyncReadExt + Unpin,
{
    let started = tokio::time::Instant::now();
    let question_id = &reg.question_id;
    let answer_rx = &mut reg.answer_rx;
    let deadline = reg.deadline.as_ref();
    let mut probe = [0u8; 1];
    let peer_closed = conn.read(&mut probe);
    tokio::pin!(peer_closed);

    // 期限变化订阅（延长/清空）。watch 会记住版本，“读取期限”与“开始等待”
    // 之间发生的延长也不会丢。
    let mut deadline_watch = deadline.as_ref().map(|d| d.subscribe());
    let sleep = tokio::time::sleep(std::time::Duration::ZERO);
    tokio::pin!(sleep);

    let mut result = loop {
        let Some(wake_at) = deadline.as_ref().and_then(|d| d.current().map(|p| p.at)) else {
            // 没有期限（或已被清空）：只等答复或对端关闭。
            break wait_answer_or_peer_close(answer_rx, &mut peer_closed).await;
        };
        sleep.as_mut().reset(wake_at);
        let deadline_changed = async {
            match deadline_watch.as_mut() {
                Some(rx) => {
                    let _ = rx.changed().await;
                }
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            biased;
            outcome = wait_answer_or_peer_close(answer_rx, &mut peer_closed) => break outcome,
            _ = &mut sleep => {
                // 到点瞬间可能与延长并发：以醒来后读到的最新期限为准。
                match deadline.as_ref().and_then(|d| d.current().map(|p| p.at)) {
                    Some(at) if at > tokio::time::Instant::now() => continue,
                    Some(_) => break AskWaitResult::TimedOut,
                    // 期限已被清空（转为无限等待）—— 下一轮按无期限等待。
                    None => continue,
                }
            }
            _ = deadline_changed => continue,
        }
    };

    if matches!(result, AskWaitResult::TimedOut) {
        // 超时已经就绪时再无阻塞地取一次答案，覆盖 select 与取消之间的最短窗口。
        match answer_rx.try_recv() {
            Ok(outcome) => result = AskWaitResult::Answered(outcome),
            Err(tokio::sync::oneshot::error::TryRecvError::Closed) => {
                result = AskWaitResult::Cancelled;
            }
            Err(tokio::sync::oneshot::error::TryRecvError::Empty) => {}
        }
    }

    if matches!(result, AskWaitResult::PeerClosed) {
        reg.upstream_closed.store(true, std::sync::atomic::Ordering::Release);
        // 对端（agent CLI 里的 codeg-mcp）把自己的工具调用掐断了——通常是宿主的
        // MCP 请求期限到了。那一侧已经没有接收方，但用户往往还在看这张卡：保留
        // 条目与卡片，用户作答后由 `answer_question` 以用户消息投递，答案不会凭空
        // 消失。这个分支不再退回重提：宿主已经不要结果，重提只会再掐断一次。
        let kept = questions
            .mark_question_host_abandoned(parent_connection_id, question_id)
            .await;
        tracing::warn!(target: "codeg_lib::acp::delegation::listener",
            agent = "codeg-mcp",
            parent_connection_id,
            question_id,
            elapsed_ms = started.elapsed().as_millis() as u64,
            configured_deadline = ?deadline.and_then(|d| d.expires_at()),
            kept_pending = kept,
            "MCP 提问对端提前关闭（宿主放弃这次调用）；保留卡片，答案改以用户消息投递"
        );
    } else if matches!(result, AskWaitResult::Cancelled)
        || (matches!(result, AskWaitResult::TimedOut) && !retry_on_timeout)
    {
        let removed = if matches!(result, AskWaitResult::TimedOut) && stop_on_timeout {
            // 等待全部用尽且禁止自动选择：停止宿主任务，不能让它跳过未答题。
            questions.stop_timed_out_question(parent_connection_id, question_id).await
        } else {
            questions.cancel_question(parent_connection_id, question_id).await
        };
        if matches!(result, AskWaitResult::TimedOut) {
            // 回答在同一注册表锁内投递，先取实际答案；只有自己撤回才算正常超时。
            // 外部撤回可能仍在广播并持有 sender，因此 Empty 和 Closed 都是取消。
            match answer_rx.try_recv() {
                Ok(outcome) => result = AskWaitResult::Answered(outcome),
                Err(_) if !removed => result = AskWaitResult::Cancelled,
                Err(_) => {}
            }
        }
    }

    result
}

/// 只等「用户答复」或「对端关闭」两件事。两者都可取消：对端取消的只是在本
/// 函数里的 `select` 分支，底层 pinned read 与 oneshot 接收端都不受影响。
async fn wait_answer_or_peer_close<F>(
    answer_rx: &mut tokio::sync::oneshot::Receiver<QuestionOutcome>,
    peer_closed: &mut std::pin::Pin<&mut F>,
) -> AskWaitResult
where
    F: std::future::Future<Output = std::io::Result<usize>>,
{
    tokio::select! {
        biased;
        outcome = &mut *answer_rx => question_answer_result(outcome),
        _ = peer_closed.as_mut() => AskWaitResult::PeerClosed,
    }
}

fn build_first_option_outcome(
    questions: &[crate::acp::question::QuestionSpec],
) -> QuestionOutcome {
    QuestionOutcome {
        answers: questions
            .iter()
            .map(|question| crate::acp::question::QuestionAnsweredItem {
                question: question.question.clone(),
                header: question.header.clone(),
                multi_select: question.multi_select,
                selected: question
                    .options
                    .first()
                    .map(|option| option.label.clone())
                    .into_iter()
                    .collect(),
            })
            .collect(),
        declined: false,
    }
}

/// Serialize a resolved [`SessionInfo`] into a [`BrokerResponse`] for the
/// `SessionInfo` arm — the companion renders it into the `get_session_info`
/// tool result.
fn session_response(info: SessionInfo) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&info).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserTabsOutcome`] into a [`BrokerResponse`] for the
/// `BrowserTabs` arm — the companion renders it into the `browser_list_tabs`
/// tool result.
fn browser_tabs_response(outcome: BrowserTabsOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserSnapshotOutcome`] into a [`BrokerResponse`] for the
/// `BrowserSnapshot` arm — the companion renders it into the `browser_snapshot`
/// tool result.
fn browser_snapshot_response(
    outcome: BrowserSnapshotOutcome,
) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserActOutcome`] into a [`BrokerResponse`] for the
/// `BrowserAct` arm — the companion renders it into the action tool's result.
fn browser_act_response(outcome: BrowserActOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserConsoleOutcome`] for the `BrowserConsole` arm.
fn browser_console_response(outcome: BrowserConsoleOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserEvalOutcome`] for the `BrowserEval` arm. No size guard
/// like the capture's: what a snippet can send back is already bounded twice,
/// in the page's renderer and again in `EvalOutcome::from_answer`.
fn browser_eval_response(outcome: BrowserEvalOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserTabOutcome`] for the `BrowserTabOp` arm. Nothing to
/// guard for size: the answer is a tab summary at most.
fn browser_tab_op_response(outcome: BrowserTabOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserCaptureOutcome`] for the `BrowserCapture` arm. The
/// image rides inside as base64. The capture pipeline keeps it far under the
/// frame cap, but this is the last place before the frame is written, so it
/// is measured here too: a capture the companion would refuse to read is
/// answered with a refusal it can, rather than with a broken round trip.
fn browser_capture_response(outcome: BrowserCaptureOutcome) -> std::io::Result<BrokerResponse> {
    let encode = |outcome: &BrowserCaptureOutcome| {
        serde_json::to_vec(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })
    };
    let mut bytes = encode(&outcome)?;
    if bytes.len() > CAPTURE_RESPONSE_MAX_BYTES {
        let refused = BrowserCaptureOutcome::refused(
            &outcome.tab_id,
            crate::acp::browser_tools::ERROR_READ_FAILED,
            format!(
                "The screenshot came out too large to deliver ({} bytes). Ask for a smaller \
                 `maxWidth`, or `format: \"jpeg\"`.",
                bytes.len()
            ),
        );
        bytes = encode(&refused)?;
    }
    Ok(BrokerResponse {
        outcome: serde_json::from_slice(&bytes).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// What a serialized capture outcome may weigh: the frame cap less room for
/// the envelope around it.
const CAPTURE_RESPONSE_MAX_BYTES: usize = super::transport::MAX_FRAME_BYTES - 64 * 1024;

/// Serialize any computer-use outcome for its arm. Nothing but the capture
/// can come near the frame cap: a snapshot's tree is cut to `maxChars` on the
/// codeg side, and the listings and verdicts are small.
fn computer_response(outcome: &impl serde::Serialize) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`ComputerCaptureOutcome`], measured against the frame cap for
/// the same reason as the browser's: a capture the companion could not read
/// is answered with a refusal it can.
fn computer_capture_response(outcome: ComputerCaptureOutcome) -> std::io::Result<BrokerResponse> {
    let encode = |outcome: &ComputerCaptureOutcome| {
        serde_json::to_vec(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })
    };
    let mut bytes = encode(&outcome)?;
    if bytes.len() > CAPTURE_RESPONSE_MAX_BYTES {
        let refused = ComputerCaptureOutcome::refused(
            &outcome.target_id,
            crate::acp::computer_tools::ERROR_READ_FAILED,
            format!(
                "The screenshot came out too large to deliver ({} bytes). Ask for a smaller \
                 `maxDimension`.",
                bytes.len()
            ),
        );
        bytes = encode(&refused)?;
    }
    Ok(BrokerResponse {
        outcome: serde_json::from_slice(&bytes).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`TaskReportAck`] into a [`BrokerResponse`] for the
/// `TaskProgress` / `TaskComplete` arms — the companion renders it into the
/// tool result.
fn task_ack_response(ack: TaskReportAck) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&ack).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize an [`AuthoringOutcome`] into a [`BrokerResponse`] for the
/// `CreateAutomation` / `CreateWorkTask` arms — the companion renders it into
/// the tool result.
fn authoring_response(outcome: AuthoringOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// 异常未答保留空答案与非拒答标志，由 companion 渲染为工具错误。
fn ask_error_response(error: BrokerAskError) -> std::io::Result<BrokerResponse> {
    ask_outcome_response(BrokerAskOutcome {
        answer: QuestionOutcome {
            answers: Vec::new(),
            declined: false,
        },
        error: Some(error),
    })
}

/// A `Canceled` report for a setup-side rejection the LLM can't react to (bad
/// token, parent gone). Mirrors the old `cancel(..)` DelegationOutcome.
fn report_canceled(message: &str) -> DelegationTaskReport {
    DelegationTaskReport {
        task_id: None,
        status: TaskStatus::Canceled,
        child_conversation_id: None,
        agent_type: None,
        text: None,
        error_code: Some("canceled".into()),
        message: Some(message.into()),
        duration_ms: None,
        blocked_on: None,
        assistant_id: None,
        assistant_name: None,
        bot: None,
        progress: None,
        remote: None,
    }
}

/// A `Failed` report carrying a wire-stable `error_code` for a bad argument.
fn report_failed(error_code: &str, message: &str) -> DelegationTaskReport {
    DelegationTaskReport {
        task_id: None,
        status: TaskStatus::Failed,
        child_conversation_id: None,
        agent_type: None,
        text: None,
        error_code: Some(error_code.into()),
        message: Some(message.into()),
        duration_ms: None,
        blocked_on: None,
        assistant_id: None,
        assistant_name: None,
        bot: None,
        progress: None,
        remote: None,
    }
}

/// An `Unknown` report — used when a status/cancel request fails the token
/// check (we don't leak whether the task exists).
fn unknown_report(task_id: &str) -> DelegationTaskReport {
    DelegationTaskReport {
        task_id: Some(task_id.to_string()),
        status: TaskStatus::Unknown,
        child_conversation_id: None,
        agent_type: None,
        text: None,
        error_code: None,
        message: Some("unknown task id".into()),
        duration_ms: None,
        blocked_on: None,
        assistant_id: None,
        assistant_name: None,
        bot: None,
        progress: None,
        remote: None,
    }
}

fn cancel(message: &str) -> DelegationTaskReport {
    report_canceled(message)
}

fn invalid_agent_type(raw: &str) -> DelegationTaskReport {
    if raw.is_empty() {
        report_failed("invalid_agent_type", "missing agent_type")
    } else {
        report_failed("invalid_agent_type", &format!("invalid agent_type: {raw}"))
    }
}

/// Whether `path` fits in `sockaddr_un::sun_path`.
///
/// STRICTLY less than the cap: the array has to hold the terminating NUL too,
/// so its last byte is never available to the path. Same rule, and the same
/// constant, as [`crate::acp::scratch_dir`] applies to the temp directory it
/// hands a child — this is codeg's own end of the identical budget.
#[cfg(unix)]
fn fits_sun_path(path: &Path) -> bool {
    path.as_os_str().len() < SUN_PATH_CAP
}

/// Short fallback directory for the broker socket, used when the ambient temp
/// directory is too long to hold one.
///
/// `/tmp` because it is the shortest directory POSIX guarantees exists, and
/// euid-scoped for the reason [`crate::acp::scratch_dir`] gives for its own
/// twin: `/tmp` is shared with every other account on the machine, so an
/// unscoped name would be owned by whichever user ran codeg first and
/// uncreatable by all the rest. [`DelegationListener::bind`] creates it `0700`,
/// keeping the socket as private as it was in the per-user `$TMPDIR` this
/// stands in for.
///
/// Deliberately NOT the scratch root. That directory is swept — entries are
/// enumerated and deleted by pid — and a long-lived socket has no business
/// sharing a namespace whose invariant is "everything here is disposable".
///
/// The cost of staying out of it: nothing reclaims this directory either, so a
/// process that dies without unlinking leaves one dead `.sock` inode behind
/// until the OS temp reaper gets to it. That is not a regression — the primary
/// `$TMPDIR/codeg-delegation-<pid>.sock` has always had exactly the same
/// property, and a stale entry is inert (pid-scoped, never consulted, replaced
/// by `rename` if the pid is ever recycled). Worth knowing before anyone adds a
/// sweep: it would need to cover BOTH locations or it would just move the leak.
#[cfg(unix)]
fn short_socket_dir() -> PathBuf {
    PathBuf::from(format!(
        "/tmp/codeg-{}",
        // Always succeeds; `geteuid` has no failure mode.
        unsafe { libc::geteuid() }
    ))
}

/// Default socket path for the running process, scoped to PID so multiple
/// codeg instances on the same machine don't collide.
///
/// Unix: a `.sock` file inside `temp_dir`, or — when that would not fit in
/// `sun_path`, or would put the socket inside a scratch root a startup sweep
/// deletes wholesale ([`is_inside_sweep_scope`]) — inside [`short_socket_dir`].
/// Neither fallback is hypothetical housekeeping:
///
/// * The length budget: a container's or a hand-set `TMPDIR` can clear the
///   `sun_path` cap outright, and a codeg session's own `TMPDIR` used to come
///   close — ~72 bytes under `/var/folders/…/T/` until #754 moved it to the
///   short scratch root, so a codeg started inside one sat a few bytes under
///   the macOS cap. Without the fallback that produced a socket nobody could
///   dial and no error anywhere — see [`DelegationListener::bind`].
/// * The sweep scope: an app launched from inside a codeg-managed session
///   inherits that session's scratch `TMPDIR`, whose directory is named like a
///   `<pid>-<8 hex>` launch dir and is deleted wholesale — by the codeg that
///   owns it when that launch ends, or by any codeg's startup sweep once the
///   pid in the name is dead. The socket FILE never matches that pattern —
///   the danger is its PARENT being deleted with it, after which the listener
///   keeps serving an unlinked vnode and every `delegate_to_agent` fails
///   `ENOENT` (2026-10-15, twice in a row on this machine).
///
/// Windows: a named pipe address `\\.\pipe\codeg-delegation-<pid>`. Windows
/// named pipes live in their own kernel namespace and ignore `temp_dir`; the
/// argument is kept for signature parity across platforms.
#[cfg(unix)]
pub fn default_socket_path(temp_dir: &Path) -> PathBuf {
    let name = format!("codeg-delegation-{}.sock", std::process::id());
    let preferred = temp_dir.join(&name);
    // The guard gets the full `preferred` path rather than `temp_dir`: that is
    // strictly stronger — it also refuses the corner where `temp_dir` IS a
    // sweep root, whose socket inside would be just as deletable.
    let in_sweep_scope = is_inside_sweep_scope(&preferred);
    if fits_sun_path(&preferred) && !in_sweep_scope {
        return preferred;
    }
    // No third candidate, because there is no third case to handle: this is
    // `/tmp/codeg-` + at most 10 digits of euid + `/codeg-delegation-` + at
    // most 10 digits of pid + `.sock` — 54 bytes at its absolute widest, or
    // half the smallest `sun_path` any of these platforms has. It is also
    // outside every sweep root by construction, which is the other half of
    // what the guard above has to be able to promise about its result.
    let short = short_socket_dir().join(&name);
    if !fits_sun_path(&preferred) {
        tracing::info!(target: "codeg_lib::acp::delegation::listener", 
            "[delegation] {} is {} bytes, past the {}-byte AF_UNIX limit; \
             binding {} instead",
            preferred.display(),
            preferred.as_os_str().len(),
            SUN_PATH_CAP - 1,
            short.display(),
        );
    }
    if in_sweep_scope {
        tracing::warn!(target: "codeg_lib::acp::delegation::listener", 
            "[delegation] TMPDIR {} sits inside codeg's per-launch scratch \
             namespace (`<pid>-<8 hex>` directories codeg deletes wholesale when \
             their launch ends or their owner dies), so the broker socket is bound \
             at {} instead — bound there it would silently disappear with that \
             directory. This usually happens when the app is launched from inside \
             a codeg-managed session environment and inherits its scratch TMPDIR; \
             if that was not intentional, restart it from a clean environment.",
            temp_dir.display(),
            short.display(),
        );
    }
    short
}

#[cfg(windows)]
pub fn default_socket_path(_temp_dir: &Path) -> PathBuf {
    PathBuf::from(format!(r"\\.\pipe\codeg-delegation-{}", std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::acp::scratch_dir::short_root;
    use crate::acp::delegation::broker::{
        ChildResumeContext, ChildStatusLookup, ChildStatusRecord, ConversationDepthLookup,
        DelegationConfig, ResumeAssistant,
    };
    use crate::models::AgentType;
    use crate::acp::delegation::spawner::{
        mock::MockSpawner, ConnectionSpawner, ResumedSpawn, SpawnerError,
    };
    use crate::acp::browser_tools::{NoBrowserTabs, ERROR_GRANT_REQUIRED};
    use crate::acp::computer_tools::NoComputerDesktop;
    use crate::acp::delegation::types::{DelegationError, DelegationOutcome, DelegationSuccess};
    use serde_json::json;
    use std::time::Duration;
    use tokio::io::duplex;

    struct AlwaysRootLookup;
    #[async_trait]
    impl ConversationDepthLookup for AlwaysRootLookup {
        async fn parent_of(&self, _id: i32) -> Result<Option<i32>, DelegationError> {
            Ok(None)
        }
    }

    #[tokio::test]
    async fn project_trust_rejects_invalid_token_without_invoking_parent() {
        let tokens = Arc::new(TokenRegistry::default());
        let listener = make_feedback_listener(tokens, Arc::new(StubFeedback::default()));
        let (mut client, mut server) = duplex(4096);
        let handle = tokio::spawn(async move { listener.serve_one(&mut server).await });
        write_frame(&mut client, &BrokerMessage::ProjectTrust(super::super::transport::BrokerProjectTrustRequest {
            token: "invalid".into(), workspace: "/private-directory".into(),
        })).await.unwrap();
        let reply: BrokerResponse = read_frame(&mut client).await.unwrap();
        assert_eq!(reply.outcome["approved"], false);
        assert!(!reply.outcome.to_string().contains("private-directory"));
        handle.await.unwrap().unwrap();
    }

    struct StaticParentLookup(Option<i32>);
    #[async_trait]
    impl ParentSessionLookup for StaticParentLookup {
        async fn current_conversation_id(&self, _parent_connection_id: &str) -> Option<i32> {
            self.0
        }
    }

    /// In-memory feedback stub. `read_pending_feedback` returns the seeded notes
    /// WITHOUT draining (read-only, matching production), recording the conn id;
    /// `commit_feedback_delivered` records the (conn_id, ids) it was committed
    /// with so tests can assert delivery happens only after a successful write.
    /// Default is empty (the delegation tests don't exercise feedback).
    #[derive(Default)]
    struct StubFeedback {
        items: tokio::sync::Mutex<Vec<PendingFeedback>>,
        read_conn: tokio::sync::Mutex<Option<String>>,
        committed: tokio::sync::Mutex<Vec<(String, Vec<String>)>>,
        /// How a steer into a child lands: `None` answers `NoActiveTurn`.
        steer_status: tokio::sync::Mutex<Option<crate::acp::feedback::FeedbackStatus>>,
        /// Every (child connection, text) a steer was handed.
        steered: tokio::sync::Mutex<Vec<(String, String)>>,
    }
    #[async_trait]
    impl SessionFeedbackAccess for StubFeedback {
        async fn read_pending_feedback(
            &self,
            parent_connection_id: &str,
        ) -> Vec<PendingFeedback> {
            *self.read_conn.lock().await = Some(parent_connection_id.to_string());
            self.items.lock().await.clone()
        }
        async fn commit_feedback_delivered(&self, parent_connection_id: &str, ids: Vec<String>) {
            self.committed
                .lock()
                .await
                .push((parent_connection_id.to_string(), ids));
        }
        async fn steer_delegated_child(
            &self,
            child_connection_id: &str,
            text: String,
        ) -> Result<crate::acp::feedback::FeedbackItem, crate::acp::error::AcpError> {
            self.steered
                .lock()
                .await
                .push((child_connection_id.to_string(), text.clone()));
            let Some(status) = *self.steer_status.lock().await else {
                return Err(crate::acp::error::AcpError::NoActiveTurn);
            };
            let mut item = crate::acp::feedback::FeedbackItem::new_pending(
                "n-1".into(),
                text,
                chrono::Utc::now(),
            );
            item.status = status;
            Ok(item)
        }
    }

    #[derive(Default)]
    struct QuestionCancelGate {
        entered: tokio::sync::Notify,
        resume: tokio::sync::Notify,
    }

    /// In-memory question stub. `register_question` mints a sequential id,
    /// stashes the answer sender (so a test can resolve it via `answer`), and
    /// records the (parent_conn, questions); `cancel_question` removes the
    /// sender and records the canceled id. Lets the listener's `Ask` arm be
    /// driven without a real `ConnectionManager`.
    #[derive(Default)]
    struct StubQuestion {
        pending: tokio::sync::Mutex<
            HashMap<String, (String, oneshot::Sender<QuestionOutcome>)>,
        >,
        registered: tokio::sync::Mutex<
            Vec<(String, Vec<crate::acp::question::QuestionSpec>)>,
        >,
        canceled: tokio::sync::Mutex<Vec<String>>,
        /// 被清空倒计时（最终转为无限等待）的提问 id。
        cleared: tokio::sync::Mutex<Vec<String>>,
        cancel_gate: tokio::sync::Mutex<Option<Arc<QuestionCancelGate>>>,
        stopped: tokio::sync::Mutex<Vec<String>>,
        /// 被标记「宿主已放弃」的提问 id（条目仍然保留）。
        abandoned: tokio::sync::Mutex<Vec<String>>,
    }
    #[async_trait]
    impl SessionQuestionAccess for StubQuestion {
        async fn register_question(
            &self,
            parent_connection_id: &str,
            questions: Vec<crate::acp::question::QuestionSpec>,
        ) -> Option<crate::acp::question::RegisteredQuestion> {
            let mut pending = self.pending.lock().await;
            // 模拟生产注册表的同连接单问题占槽限制。
            if pending.values().any(|(parent, _)| parent == parent_connection_id) {
                return None;
            }
            let question_id = format!("q-{}", self.registered.lock().await.len() + 1);
            let (tx, rx) = oneshot::channel();
            pending.insert(question_id.clone(), (parent_connection_id.to_string(), tx));
            self.registered
                .lock()
                .await
                .push((parent_connection_id.to_string(), questions));
            Some(crate::acp::question::RegisteredQuestion {
                question_id,
                answer_rx: rx,
                upstream_closed: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                deadline: None,
            })
        }
        async fn register_question_with_timeout(
            &self,
            parent_connection_id: &str,
            questions: Vec<crate::acp::question::QuestionSpec>,
            timeout: Option<std::time::Duration>,
        ) -> Option<crate::acp::question::RegisteredQuestion> {
            // 与生产实现保持一致：MCP 提问的倒计时句柄必须真正传给等待循环。
            let mut registered = self.register_question(parent_connection_id, questions).await?;
            registered.deadline = timeout.map(crate::acp::question::QuestionDeadline::from_now);
            Some(registered)
        }
        async fn cancel_question(&self, parent_connection_id: &str, question_id: &str) -> bool {
            // 卡在第一次 drain 之后、获取注册表锁之前，交错由测试显式放行。
            let gate = self.cancel_gate.lock().await.take();
            if let Some(gate) = gate {
                gate.entered.notify_one();
                gate.resume.notified().await;
            }
            let removed = {
                let mut pending = self.pending.lock().await;
                if pending
                    .get(question_id)
                    .is_some_and(|(parent, _)| parent == parent_connection_id)
                {
                    pending.remove(question_id)
                } else {
                    None
                }
            };
            self.canceled.lock().await.push(question_id.to_string());
            removed.is_some()
        }
        async fn cancel_questions_by_parent(&self, parent_connection_id: &str) {
            self.pending
                .lock()
                .await
                .retain(|_, (parent, _)| parent != parent_connection_id);
        }
        async fn clear_question_deadline(&self, _parent_connection_id: &str, question_id: &str) {
            self.cleared.lock().await.push(question_id.to_string());
        }
        async fn mark_question_host_abandoned(
            &self,
            parent_connection_id: &str,
            question_id: &str,
        ) -> bool {
            // 与生产实现一致：只标记，不移除条目——用户仍要能作答。
            let kept = self
                .pending
                .lock()
                .await
                .get(question_id)
                .is_some_and(|(parent, _)| parent == parent_connection_id);
            if kept {
                self.abandoned.lock().await.push(question_id.to_string());
            }
            kept
        }
        async fn task_start_blocked(&self, parent_connection_id: &str) -> bool {
            self.pending.lock().await.values().any(|(parent, _)| parent == parent_connection_id)
                || self.stopped.lock().await.iter().any(|parent| parent == parent_connection_id)
        }
        async fn stop_question_task(&self, parent_connection_id: &str) {
            self.stopped.lock().await.push(parent_connection_id.to_string());
        }
    }
    impl StubQuestion {
        async fn answer(&self, question_id: &str, outcome: QuestionOutcome) {
            if let Some((_, tx)) = self.pending.lock().await.remove(question_id) {
                let _ = tx.send(outcome);
            }
        }

        async fn pause_cancel(&self) -> Arc<QuestionCancelGate> {
            let gate = Arc::new(QuestionCancelGate::default());
            *self.cancel_gate.lock().await = Some(gate.clone());
            gate
        }
    }

    /// In-memory session-info stub. Records every `(session_id, max_messages,
    /// before)` it was asked to resolve and returns a seeded outcome — `found`
    /// sessions echo their id, unknown ids return `not_found`. Default knows
    /// about no sessions.
    #[derive(Default)]
    struct StubSessionInfo {
        known: std::collections::HashSet<i32>,
        calls: tokio::sync::Mutex<Vec<(i32, u32, Option<u32>)>>,
    }
    #[async_trait]
    impl SessionInfoAccess for StubSessionInfo {
        async fn resolve(
            &self,
            session_id: i32,
            max_messages: u32,
            before: Option<u32>,
        ) -> SessionInfo {
            self.calls
                .lock()
                .await
                .push((session_id, max_messages, before));
            if self.known.contains(&session_id) {
                SessionInfo {
                    found: true,
                    session_id,
                    title: Some(format!("session {session_id}")),
                    ..Default::default()
                }
            } else {
                SessionInfo::not_found(session_id)
            }
        }
    }

    /// A browser with one shared tab and one that nobody shared, recording
    /// every call so a test can prove the token gate never reached it.
    #[derive(Default)]
    struct StubBrowser {
        calls: tokio::sync::Mutex<Vec<String>>,
    }
    #[async_trait]
    impl BrowserToolAccess for StubBrowser {
        async fn list_tabs(&self) -> BrowserTabsOutcome {
            self.calls.lock().await.push("list".into());
            BrowserTabsOutcome {
                tabs: vec![codeg_protocol::browser::agent::AgentTabSummary {
                    tab_id: "t1".into(),
                    origin: Some("https://example.com".into()),
                    level: codeg_protocol::browser::agent::GrantLevel::Read,
                    title: Some("Example".into()),
                }],
                note: None,
            }
        }
        async fn snapshot(
            &self,
            tab_id: &str,
            max_chars: Option<usize>,
        ) -> BrowserSnapshotOutcome {
            self.calls
                .lock()
                .await
                .push(format!("snapshot {tab_id} {max_chars:?}"));
            BrowserSnapshotOutcome::grant_required(tab_id)
        }
        async fn eval(
            &self,
            tab_id: &str,
            request: codeg_protocol::browser::eval::EvalRequest,
        ) -> BrowserEvalOutcome {
            self.calls
                .lock()
                .await
                .push(format!("eval {tab_id} {}", request.code));
            BrowserEvalOutcome::grant_required(tab_id)
        }
        async fn console(
            &self,
            tab_id: &str,
            query: codeg_protocol::browser::console::ConsoleQuery,
        ) -> BrowserConsoleOutcome {
            self.calls.lock().await.push(format!(
                "console {tab_id} since={} min={:?} limit={:?}",
                query.since, query.min_level, query.limit
            ));
            BrowserConsoleOutcome::grant_required(tab_id)
        }
        async fn capture(
            &self,
            tab_id: &str,
            request: codeg_protocol::browser::capture::CaptureRequest,
        ) -> BrowserCaptureOutcome {
            self.calls.lock().await.push(format!(
                "capture {tab_id} {:?} {:?} {:?}",
                request.clip_target(),
                request.max_width,
                request.format
            ));
            BrowserCaptureOutcome::grant_required(tab_id)
        }
        async fn act(
            &self,
            tab_id: &str,
            request: codeg_protocol::browser::agent::ActionRequest,
        ) -> BrowserActOutcome {
            self.calls.lock().await.push(format!(
                "act {tab_id} {} {:?}",
                request.generation,
                serde_json::to_value(&request.action).unwrap()
            ));
            BrowserActOutcome::control_required(tab_id)
        }
        async fn tab_op(
            &self,
            op: crate::acp::browser_tools::BrowserTabOp,
        ) -> BrowserTabOutcome {
            self.calls
                .lock()
                .await
                .push(format!("tab_op {}", serde_json::to_value(&op).unwrap()));
            match op.tab_id() {
                Some(tab_id) => BrowserTabOutcome::control_required(tab_id),
                None => BrowserTabOutcome::tab(
                    codeg_protocol::browser::agent::AgentTabSummary {
                        tab_id: "t9".into(),
                        origin: Some("http://localhost:3000".into()),
                        level: codeg_protocol::browser::agent::GrantLevel::Control,
                        title: Some("dev".into()),
                    },
                    None,
                ),
            }
        }
    }

    /// No-engine stub: every report is rejected, mirroring a process without a
    /// running task engine.
    struct StubTaskTools;
    #[async_trait]
    impl WorkTaskToolAccess for StubTaskTools {
        async fn report_progress(&self, _parent: &str, _message: &str) -> TaskReportAck {
            TaskReportAck::rejected("no task engine in this process")
        }
        async fn complete(
            &self,
            _parent: &str,
            _verdict: &str,
            _summary: Option<&str>,
            _thread_replies: &[crate::acp::delegation::transport::ThreadReply],
        ) -> TaskReportAck {
            TaskReportAck::rejected("no task engine in this process")
        }
    }

    use crate::acp::chat_authoring::{NewAutomationSpec, NewWorkTaskSpec};

    /// Records what the listener handed down and returns a canned outcome, so
    /// authoring tests can assert the token → context resolution without a DB.
    #[derive(Default)]
    struct StubAuthoring {
        automations: tokio::sync::Mutex<Vec<(AuthoringContext, NewAutomationSpec)>>,
        work_tasks: tokio::sync::Mutex<Vec<(AuthoringContext, NewWorkTaskSpec)>>,
    }
    #[async_trait]
    impl ChatAuthoringAccess for StubAuthoring {
        async fn create_automation(
            &self,
            ctx: AuthoringContext,
            spec: NewAutomationSpec,
        ) -> AuthoringOutcome {
            self.automations.lock().await.push((ctx, spec));
            AuthoringOutcome {
                created: true,
                kind: "automation".into(),
                id: Some(7),
                ..Default::default()
            }
        }
        async fn create_work_task(
            &self,
            ctx: AuthoringContext,
            spec: NewWorkTaskSpec,
        ) -> AuthoringOutcome {
            self.work_tasks.lock().await.push((ctx, spec));
            AuthoringOutcome {
                created: true,
                kind: "work_task".into(),
                id: Some(9),
                ..Default::default()
            }
        }
    }

    use tokio::sync::oneshot;

    async fn make_broker(mock: Arc<MockSpawner>) -> Arc<DelegationBroker> {
        let broker = Arc::new(DelegationBroker::new(
            mock as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        // Production default is `enabled: false`; listener tests that don't
        // explicitly set their own config need the switch flipped on so
        // `handle_request` parks pending entries instead of returning
        // `Canceled { reason: "delegation disabled" }` straight away.
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        broker
    }

    /// Resolves every call_id to one canceled child owned by conversation 1.
    struct StubResumeLookup;

    #[async_trait]
    impl ChildStatusLookup for StubResumeLookup {
        async fn find_by_call_id(&self, _call_id: &str) -> Option<ChildStatusRecord> {
            None
        }
        async fn find_resume_context_by_call_id(
            &self,
            _call_id: &str,
        ) -> Option<ChildResumeContext> {
            Some(ChildResumeContext {
                child_conversation_id: 42,
                status: TaskStatus::Canceled,
                agent_type: AgentType::Codex,
                agent_instance: None,
                parent_id: Some(1),
                parent_tool_use_id: Some("pt-orig".into()),
                external_id: Some("ext-1".into()),
                folder_id: 7,
                working_dir: Some("/work".into()),
                title: Some("do x".into()),
                assistant: ResumeAssistant::None,
            })
        }
    }

    /// [`make_broker`] whose children have a row ([`StubResumeLookup`]).
    async fn make_broker_with_a_row(mock: Arc<MockSpawner>) -> Arc<DelegationBroker> {
        let broker = make_broker(mock).await;
        let lookup = Arc::new(StubResumeLookup) as Arc<dyn ChildStatusLookup>;
        Arc::new(broker.as_ref().clone().with_status_lookup(lookup))
    }

    fn make_listener(
        broker: Arc<DelegationBroker>,
        tokens: Arc<TokenRegistry>,
        parent_conversation: Option<i32>,
    ) -> Arc<DelegationListener> {
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(StaticParentLookup(parent_conversation)),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            QuestionRuntimeConfig::new(),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose feedback access is the given stub, so feedback
    /// tests can seed notes and assert the drain. Delegation pieces are minimal.
    fn make_feedback_listener(
        tokens: Arc<TokenRegistry>,
        feedback: Arc<StubFeedback>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(StaticParentLookup(Some(1))),
            feedback,
            Arc::new(StubQuestion::default()),
            QuestionRuntimeConfig::new(),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose question access is the given stub, so ask tests
    /// can register/answer questions and assert the round-trip. Delegation and
    /// feedback pieces are minimal.
    fn make_question_listener(
        tokens: Arc<TokenRegistry>,
        questions: Arc<dyn SessionQuestionAccess>,
    ) -> Arc<DelegationListener> {
        make_question_listener_with_config(tokens, questions, QuestionRuntimeConfig::new())
    }

    fn make_question_listener_with_config(
        tokens: Arc<TokenRegistry>,
        questions: Arc<dyn SessionQuestionAccess>,
        question_config: QuestionRuntimeConfig,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            questions,
            question_config,
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose session-info access is the given stub, so
    /// `get_session_info` tests can seed known sessions and assert the round-trip.
    fn make_session_listener(
        tokens: Arc<TokenRegistry>,
        session_info: Arc<StubSessionInfo>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            QuestionRuntimeConfig::new(),
            session_info,
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose authoring access is the given stub, so
    /// `create_automation` / `create_work_task` tests can assert what the
    /// listener resolved and passed down.
    fn make_authoring_listener(
        tokens: Arc<TokenRegistry>,
        authoring: Arc<StubAuthoring>,
        parent_conversation: Option<i32>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(StaticParentLookup(parent_conversation)),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            QuestionRuntimeConfig::new(),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            authoring,
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose browser access is the given stub, so
    /// `browser_list_tabs` / `browser_snapshot` tests can assert what the token
    /// gate let through.
    fn make_browser_listener(
        tokens: Arc<TokenRegistry>,
        browser: Arc<dyn BrowserToolAccess>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            QuestionRuntimeConfig::new(),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            browser,
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    async fn make_request(input: serde_json::Value) -> BrokerRequest {
        BrokerRequest {
            token: "tok".into(),
            parent_connection_id: "parent-conn".into(),
            parent_tool_use_id: "pt-1".into(),
            external_handle: None,
            input,
        }
    }

    #[tokio::test]
    async fn invalid_token_rejected() {
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            Arc::new(TokenRegistry::default()),
            Some(1),
        );
        let report = listener
            .process(make_request(json!({"agent_type": "codex", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Canceled);
        assert_eq!(report.error_code.as_deref(), Some("canceled"));
        assert!(report.message.unwrap().contains("invalid token"));
    }

    #[tokio::test]
    async fn token_parent_mismatch_rejected() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "other-parent".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        let report = listener
            .process(make_request(json!({"agent_type": "codex", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Canceled);
        assert!(report.message.unwrap().contains("does not match"));
    }

    #[tokio::test]
    async fn missing_parent_conversation_rejected() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        // parent_conversation = None: parent has no live conversation.
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            None,
        );
        let report = listener
            .process(make_request(json!({"agent_type": "codex", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Canceled);
        assert!(report.message.unwrap().contains("no active conversation"));
    }

    #[tokio::test]
    async fn pending_question_blocks_new_delegate_and_resume_for_its_parent() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens.register("tok".into(), TokenEntry {
            agent_hosts_tools: false,
            parent_connection_id: "parent-conn".into(),
            working_dir: PathBuf::from("/tmp"),
        }).await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await, tokens, Some(1),
        );
        let specs = crate::acp::question::parse_questions(&json!({"questions": [{
            "question": "继续？", "header": "确认", "options": [{"label": "甲"}, {"label": "乙"}]
        }]})).unwrap();
        let _pending = listener.questions.register_question("parent-conn", specs.clone()).await.unwrap();
        let report = listener.process(make_request(json!({"agent_type": "codex", "task": "x"})).await).await;
        assert!(report.message.unwrap().contains("question"));
        let report = listener.process_resume_task(BrokerResumeTaskRequest {
            token: "tok".into(), task_id: "not-started".into(), reason: None, external_handle: None,
        }).await;
        assert!(report.message.unwrap().contains("question"));
        listener.questions.cancel_questions_by_parent("parent-conn").await;
        let _other = listener.questions.register_question("unrelated", specs).await.unwrap();
        // 同文件夹其他连接的待答题不拦截本连接；参数校验可继续。
        let report = listener.process(make_request(json!({"agent_type": "garbage", "task": "x"})).await).await;
        assert_eq!(report.error_code.as_deref(), Some("invalid_agent_type"));
    }

    #[tokio::test]
    async fn invalid_agent_type_rejected() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        let report = listener
            .process(make_request(json!({"agent_type": "garbage", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(report.error_code.as_deref(), Some("invalid_agent_type"));
    }

    /// `agent_type` may name an added instance (`kind@slug`): the child runs
    /// on it; a malformed one is refused like an unknown agent.
    #[tokio::test]
    async fn an_agent_type_naming_an_instance_runs_on_it() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(42)).await;
        let listener = make_listener(make_broker(mock.clone()).await, tokens, Some(1));
        let report = listener
            .process(make_request(json!({"agent_type": "codex@work", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Running);
        assert_eq!(report.agent_type, Some(AgentType::Codex));
        let spawn = mock.spawn_args.lock().await[0].clone();
        assert_eq!(spawn.agent_type, AgentType::Codex);
        assert_eq!(spawn.agent_instance.to_string(), "codex@work");

        let report = listener
            .process(make_request(json!({"agent_type": "codex@Work", "task": "x"})).await)
            .await;
        assert_eq!(report.error_code.as_deref(), Some("invalid_agent_type"));
        assert!(report.message.unwrap().contains("codex@Work"));
    }

    /// Full async round-trip through the listener: `delegate_to_agent` returns a
    /// Running ack, the lifecycle resolves the child via `complete_call`, and a
    /// follow-up `get_delegation_status` collects the Completed result.
    #[tokio::test]
    async fn happy_path_ack_then_status_collects_result() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(42)).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;

        // 1. delegate_to_agent → Running ack carrying the child conversation id.
        let listener = make_listener(broker.clone(), tokens.clone(), Some(1));
        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::Call(BrokerRequest {
            token: "tok".into(),
            parent_connection_id: "parent-conn".into(),
            parent_tool_use_id: "pt-1".into(),
            external_handle: None,
            input: json!({"agent_type": "codex", "task": "do x"}),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let ack: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(ack.outcome["status"], "running");
        assert_eq!(ack.outcome["child_conversation_id"], 42);
        let task_id = ack.outcome["task_id"].as_str().unwrap().to_string();

        // 2. The lifecycle resolves the child on TurnComplete.
        broker
            .complete_call(
                &task_id,
                DelegationOutcome::Ok(DelegationSuccess {
                    text: "result-text".into(),
                    child_conversation_id: 42,
                    child_agent_type: AgentType::Codex,
                    turn_count: 1,
                    duration_ms: 5,
                    token_usage: None,
                }),
            )
            .await;

        // 3. get_delegation_status → Completed with the result text.
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id.clone()],
            wait_ms: Some(1_000),
        });
        write_frame(&mut client, &status).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        // The Status arm returns a `{ tasks: [..] }` envelope; a single id is
        // the first (only) entry.
        assert_eq!(resp.outcome["tasks"][0]["status"], "completed");
        assert_eq!(resp.outcome["tasks"][0]["text"], "result-text");
        assert_eq!(resp.outcome["tasks"][0]["child_conversation_id"], 42);
    }

    /// Start a running task directly and return `(broker, tokens, task_id)`.
    /// Shared setup for the `wait_ms` mapping tests below.
    async fn running_task_fixture() -> (Arc<DelegationBroker>, Arc<TokenRegistry>, String) {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(7)).await;
        let broker = make_broker(mock).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let ack = broker
            .start_delegation(DelegationRequest {
                parent_connection_id: "parent-conn".into(),
                parent_conversation_id: 1,
                parent_tool_use_id: "pt-1".into(),
                agent_type: AgentType::Codex,
                agent_instance: None,
                task: "do x".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                assistant: None,
                remote: None,

            asked: None,
            })
            .await;
        let task_id = ack.task_id.clone().expect("running task carries an id");
        (broker, tokens, task_id)
    }

    /// Omitted `wait_ms` (the safe default) maps to an immediate snapshot: the
    /// status of a still-running task returns `running` right away rather than
    /// blocking.
    #[tokio::test]
    async fn status_omitted_wait_returns_immediately() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let listener = make_listener(broker, tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id],
            wait_ms: None,
        });
        write_frame(&mut client, &status).await.unwrap();
        // No completion ever happens — an immediate poll must still return.
        let resp: BrokerResponse = tokio::time::timeout(Duration::from_secs(2), async {
            read_frame::<_, BrokerResponse>(&mut client).await.unwrap()
        })
        .await
        .expect("omitted wait_ms must return immediately");
        server_task.await.unwrap().unwrap();
        assert_eq!(resp.outcome["tasks"][0]["status"], "running");
    }

    /// An explicit `wait_ms = 0` maps to an unbounded wait: the call blocks
    /// while the task is running and only resolves once it reaches a terminal
    /// state, returning the completed report through the wire.
    #[tokio::test]
    async fn status_explicit_zero_blocks_until_terminal() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id.clone()],
            wait_ms: Some(0),
        });
        write_frame(&mut client, &status).await.unwrap();

        // While the task runs, the wait must NOT resolve.
        let early = tokio::time::timeout(Duration::from_millis(50), async {
            read_frame::<_, BrokerResponse>(&mut client).await
        })
        .await;
        assert!(
            early.is_err(),
            "wait_ms=0 must block while the task is still running"
        );

        // Resolving the task wakes the parked wait, which returns completed.
        broker
            .complete_call(
                &task_id,
                DelegationOutcome::Ok(DelegationSuccess {
                    text: "done".into(),
                    child_conversation_id: 7,
                    child_agent_type: AgentType::Codex,
                    turn_count: 1,
                    duration_ms: 5,
                    token_usage: None,
                }),
            )
            .await;
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap().unwrap();
        assert_eq!(resp.outcome["tasks"][0]["status"], "completed");
        assert_eq!(resp.outcome["tasks"][0]["text"], "done");
    }

    /// A `wait_ms = 0` status call that the companion cancels (dropping the
    /// request socket) must not leave `serve_one` parked until the task is
    /// terminal. The peer-close race abandons the wait while leaving the task
    /// itself untouched — there's no broker-side side effect from a status
    /// query.
    #[tokio::test]
    async fn infinite_status_wait_abandoned_when_peer_closes() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id],
            wait_ms: Some(0),
        });
        write_frame(&mut client, &status).await.unwrap();

        // Let the server park inside the unbounded wait.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !server_task.is_finished(),
            "server must be parked on the unbounded wait"
        );

        // Companion cancels: drop the request socket without completing the task.
        drop(client);

        // serve_one must observe the peer-close and return promptly instead of
        // hanging until the (never-completing) task is terminal.
        let result = tokio::time::timeout(Duration::from_secs(5), server_task)
            .await
            .expect("serve_one must return after the peer closes");
        result.unwrap().unwrap();

        // The task itself was not touched by the abandoned status query.
        assert_eq!(broker.pending_count().await, 1);
    }

    /// Batch status over the listener: two tasks, one completed and one still
    /// running, return as a `{ tasks: [..] }` envelope with both reports in
    /// request order.
    #[tokio::test]
    async fn batch_status_over_listener_multi_id() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-1".into())).await;
        mock.queue_send(Ok(1)).await;
        mock.queue_spawn(Ok("child-2".into())).await;
        mock.queue_send(Ok(2)).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let start = |tool_use: &'static str| {
            let broker = broker.clone();
            async move {
                broker
                    .start_delegation(DelegationRequest {
                        parent_connection_id: "parent-conn".into(),
                        parent_conversation_id: 1,
                        parent_tool_use_id: tool_use.into(),
                        agent_type: AgentType::Codex,
                        agent_instance: None,
                        task: "do x".into(),
                        working_dir: None,
                        requested_working_dir: None,
                        external_handle: None,
                        assistant: None,
                        remote: None,

            asked: None,
                    })
                    .await
                    .task_id
                    .unwrap()
            }
        };
        let t1 = start("pt-1").await;
        let t2 = start("pt-2").await;
        broker
            .complete_call(
                &t1,
                DelegationOutcome::Ok(DelegationSuccess {
                    text: "first".into(),
                    child_conversation_id: 1,
                    child_agent_type: AgentType::Codex,
                    turn_count: 1,
                    duration_ms: 3,
                    token_usage: None,
                }),
            )
            .await;

        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![t1.clone(), t2.clone()],
            wait_ms: None,
        });
        write_frame(&mut client, &status).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        let tasks = resp.outcome["tasks"].as_array().expect("tasks array");
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0]["status"], "completed");
        assert_eq!(tasks[0]["task_id"], t1.as_str());
        assert_eq!(tasks[1]["status"], "running");
        assert_eq!(tasks[1]["task_id"], t2.as_str());
    }

    /// An invalid token over a batch status reports `Unknown` for EACH requested
    /// id (preserving order) rather than collapsing to a single report — so the
    /// companion can still render one row per task.
    #[tokio::test]
    async fn batch_status_invalid_token_returns_unknown_per_id() {
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            Arc::new(TokenRegistry::default()),
            Some(1),
        );
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "bad-token".into(),
            task_ids: vec!["a".into(), "b".into()],
            wait_ms: None,
        });
        write_frame(&mut client, &status).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        let tasks = resp.outcome["tasks"].as_array().expect("tasks array");
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0]["status"], "unknown");
        assert_eq!(tasks[0]["task_id"], "a");
        assert_eq!(tasks[1]["status"], "unknown");
        assert_eq!(tasks[1]["task_id"], "b");
    }

    /// `cancel_delegation` over the listener: a running task is canceled by id
    /// and reports `canceled`.
    #[tokio::test]
    async fn cancel_task_by_id_over_listener() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(7)).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        // Start a task directly so we hold its id.
        let ack = broker
            .start_delegation(DelegationRequest {
                parent_connection_id: "parent-conn".into(),
                parent_conversation_id: 1,
                parent_tool_use_id: "pt-1".into(),
                agent_type: AgentType::Codex,
                agent_instance: None,
                task: "do x".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                assistant: None,
                remote: None,

            asked: None,
            })
            .await;
        let task_id = ack.task_id.clone().unwrap();

        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let cancel = BrokerMessage::CancelTask(BrokerCancelTaskRequest {
            token: "tok".into(),
            task_id: task_id.clone(),
        });
        write_frame(&mut client, &cancel).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(resp.outcome["status"], "canceled");
        assert_eq!(broker.pending_count().await, 0);
    }

    /// A listener over `broker` whose feedback access is `feedback`, with one
    /// running delegation of `parent-conn` (child `child-conn`) already
    /// started. Returns the listener and the task's id.
    async fn steer_fixture(
        feedback: Arc<StubFeedback>,
    ) -> (Arc<DelegationBroker>, Arc<DelegationListener>, String) {
        let mock = Arc::new(MockSpawner::new());
        let broker = make_broker(mock.clone()).await;
        steer_fixture_on(&mock, broker, feedback).await
    }

    /// [`steer_fixture`] on `broker`, which spawns with `mock`.
    async fn steer_fixture_on(
        mock: &MockSpawner,
        broker: Arc<DelegationBroker>,
        feedback: Arc<StubFeedback>,
    ) -> (Arc<DelegationBroker>, Arc<DelegationListener>, String) {
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(7)).await;
        let tokens = Arc::new(TokenRegistry::default());
        for (token, parent) in [("tok", "parent-conn"), ("other-tok", "other-conn")] {
            tokens
                .register(
                    token.into(),
                    TokenEntry {
                        agent_hosts_tools: false,
                        parent_connection_id: parent.into(),
                        working_dir: PathBuf::from("/tmp"),
                    },
                )
                .await;
        }
        let ack = broker
            .start_delegation(DelegationRequest {
                parent_connection_id: "parent-conn".into(),
                parent_conversation_id: 1,
                parent_tool_use_id: "pt-1".into(),
                agent_type: AgentType::Codex,
                agent_instance: None,
                task: "do x".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                assistant: None,
                asked: None,
                remote: None,
            })
            .await;
        let task_id = ack.task_id.clone().unwrap();
        let listener = DelegationListener::new(
            broker.clone(),
            tokens,
            Arc::new(StaticParentLookup(Some(1))),
            feedback,
            Arc::new(StubQuestion::default()),
            QuestionRuntimeConfig::new(),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        );
        (broker, listener, task_id)
    }

    async fn steer_over_listener(
        listener: Arc<DelegationListener>,
        token: &str,
        task_id: &str,
        message: &str,
    ) -> serde_json::Value {
        let (mut client, mut server) = duplex(64 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::SteerTask(BrokerSteerTaskRequest {
            token: token.into(),
            task_id: task_id.into(),
            message: message.into(),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        resp.outcome
    }

    #[tokio::test]
    async fn steer_task_reaches_the_running_child_with_the_head() {
        let feedback = Arc::new(StubFeedback::default());
        *feedback.steer_status.lock().await = Some(FeedbackStatus::Delivered);
        let (_broker, listener, task_id) = steer_fixture(feedback.clone()).await;

        let out = steer_over_listener(listener, "tok", &task_id, "  use the v2 API  ").await;
        assert_eq!(out["status"], "running");
        assert!(out["error_code"].is_null());
        assert!(out["message"].as_str().unwrap().starts_with("Delivered"));
        let steered = feedback.steered.lock().await.clone();
        assert_eq!(
            steered,
            vec![(
                "child-conn".to_string(),
                format!("{PARENT_STEER_HEAD} use the v2 API")
            )]
        );
    }

    #[tokio::test]
    async fn steer_task_on_the_pull_channel_says_it_is_queued() {
        let feedback = Arc::new(StubFeedback::default());
        *feedback.steer_status.lock().await = Some(FeedbackStatus::Pending);
        let (_broker, listener, task_id) = steer_fixture(feedback).await;

        let out = steer_over_listener(listener, "tok", &task_id, "also cover the edge case").await;
        assert_eq!(out["status"], "running");
        let message = out["message"].as_str().unwrap();
        assert!(message.starts_with("Queued"), "{message}");
        assert!(message.contains("check_user_feedback"));
    }

    #[tokio::test]
    async fn steer_task_without_a_turn_to_take_it_is_refused() {
        // The stub answers `NoActiveTurn` when no status is seeded.
        let feedback = Arc::new(StubFeedback::default());
        let (_broker, listener, task_id) = steer_fixture(feedback).await;

        let out = steer_over_listener(listener, "tok", &task_id, "stop and wait").await;
        assert_eq!(out["status"], "running");
        assert_eq!(out["error_code"], crate::acp::delegation::broker::NOT_STEERED_CODE);
        assert!(out["message"].as_str().unwrap().starts_with("Not delivered:"));
    }

    /// A child whose turn is over, but not its work, starts another with it.
    #[tokio::test]
    async fn steer_task_starts_the_next_turn_of_a_child_that_has_replied() {
        let mock = Arc::new(MockSpawner::new());
        let broker = make_broker_with_a_row(mock.clone()).await;
        let feedback = Arc::new(StubFeedback::default());
        let (broker, listener, task_id) = steer_fixture_on(&mock, broker, feedback).await;
        broker
            .hold_call(&task_id, "child-conn", "The server is up.", chrono::Utc::now(), None)
            .await
            .expect("the task runs");

        // The connection may refuse it.
        mock.queue_resume_send(Err(SpawnerError::Send("busy".into()))).await;
        let out = steer_over_listener(listener.clone(), "tok", &task_id, "stop it").await;
        assert_eq!(out["error_code"], crate::acp::delegation::broker::NOT_STEERED_CODE);
        let message = out["message"].as_str().unwrap();
        assert!(message.starts_with("Not delivered:") && message.contains("busy"), "{message}");

        mock.queue_resume_send(Ok(())).await;
        let out = steer_over_listener(listener, "tok", &task_id, "stop it").await;
        assert_eq!(out["status"], "running");
        assert!(out["error_code"].is_null());
        let message = out["message"].as_str().unwrap();
        assert!(message.starts_with("Sent as the sub-agent's next turn"), "{message}");
        let sends = mock.resume_send_args.lock().await;
        assert_eq!(sends[1].conn_id, "child-conn");
        assert_eq!(sends[1].prompt, format!("{PARENT_STEER_HEAD} stop it"));
    }

    /// A reply in an answer nobody was there to take is told once more.
    #[tokio::test]
    async fn a_reply_that_was_not_delivered_is_told_again() {
        let feedback = Arc::new(StubFeedback::default());
        let (broker, listener, task_id) = steer_fixture(feedback).await;
        broker
            .hold_call(&task_id, "child-conn", "The server is up.", chrono::Utc::now(), None)
            .await
            .expect("the task runs");
        let (mut client, mut server) = duplex(8 * 1024);
        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id.clone()],
            wait_ms: None,
        });
        write_frame(&mut client, &status).await.unwrap();
        drop(client);
        assert!(listener.serve_one(&mut server).await.is_err());

        for told in [true, false] {
            let report = broker
                .get_task_status("parent-conn", Some(1), &task_id, StatusWait::Immediate)
                .await;
            let message = report.message.unwrap();
            assert_eq!(message.contains("The server is up."), told, "{message}");
        }
    }

    #[tokio::test]
    async fn steer_task_refuses_a_canceled_task_without_touching_the_child() {
        let feedback = Arc::new(StubFeedback::default());
        let (broker, listener, task_id) = steer_fixture(feedback.clone()).await;
        broker
            .cancel_task_by_id("parent-conn", Some(1), &task_id)
            .await;

        let out = steer_over_listener(listener, "tok", &task_id, "carry on").await;
        assert_eq!(out["status"], "canceled");
        assert_eq!(out["error_code"], crate::acp::delegation::broker::NOT_STEERED_CODE);
        assert!(out["message"].as_str().unwrap().contains("canceled"));
        assert!(feedback.steered.lock().await.is_empty());
    }

    #[tokio::test]
    async fn steer_task_of_another_parent_reads_unknown() {
        let feedback = Arc::new(StubFeedback::default());
        let (_broker, listener, task_id) = steer_fixture(feedback.clone()).await;

        let out = steer_over_listener(listener, "other-tok", &task_id, "hello").await;
        assert_eq!(out["status"], "unknown");
        assert!(feedback.steered.lock().await.is_empty());
    }

    #[tokio::test]
    async fn steer_task_refuses_an_oversized_message_before_the_child() {
        let feedback = Arc::new(StubFeedback::default());
        let (_broker, listener, task_id) = steer_fixture(feedback.clone()).await;

        let huge = "x".repeat(crate::acp::feedback::MAX_FEEDBACK_CHARS);
        let out = steer_over_listener(listener, "tok", &task_id, &huge).await;
        assert_eq!(out["error_code"], crate::acp::delegation::broker::NOT_STEERED_CODE);
        assert!(feedback.steered.lock().await.is_empty());
    }

    #[tokio::test]
    async fn cancel_message_routed_to_broker() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("c-cancel".into())).await;
        mock.queue_send(Ok(99)).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));

        // Park a delegation call with a known external_handle.
        let driver = {
            let broker = broker.clone();
            tokio::spawn(async move {
                let req = DelegationRequest {
                    parent_connection_id: "parent-conn".into(),
                    parent_conversation_id: 1,
                    parent_tool_use_id: "pt-cancel".into(),
                    agent_type: AgentType::Codex,
                    agent_instance: None,
                    task: "do x".into(),
                    working_dir: None,
                    requested_working_dir: None,
                    external_handle: Some("h-1".into()),
                    assistant: None,
                    remote: None,

            asked: None,
                };
                broker.handle_request(req).await
            })
        };
        while broker.pending_count().await == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // Drive a cancel through the listener — listener should ack with
        // an empty BrokerResponse and the broker should drain the pending.
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });

        let cancel_msg = BrokerMessage::Cancel(BrokerCancelRequest {
            token: "tok".into(),
            external_handle: "h-1".into(),
            reason: Some("from test".into()),
        });
        write_frame(&mut client, &cancel_msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        assert!(resp.outcome.is_null(), "cancel ack must be null");
        server_task.await.unwrap();

        let outcome = driver.await.unwrap();
        match outcome {
            DelegationOutcome::Err { code, .. } => assert_eq!(code, "canceled"),
            other => panic!("expected canceled, got {other:?}"),
        }
    }

    /// Full `resume_delegation` round-trip over the wire: the listener
    /// validates the token, resolves the caller's conversation, and hands the
    /// broker a `ResumeDelegationRequest` — which resumes the interrupted child
    /// and acks Running under the unchanged task id.
    #[tokio::test]
    async fn resume_task_round_trip_resumes_interrupted_child() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_resume_spawn(Ok(ResumedSpawn::fresh("child-conn-2"))).await;
        mock.queue_resume_send(Ok(())).await;
        let broker = make_broker_with_a_row(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));

        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::ResumeTask(BrokerResumeTaskRequest {
            token: "tok".into(),
            task_id: "task-1".into(),
            reason: Some("session crashed".into()),
            external_handle: Some("h-resume".into()),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let ack: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(ack.outcome["status"], "running");
        assert_eq!(ack.outcome["task_id"], "task-1");
        assert_eq!(ack.outcome["child_conversation_id"], 42);
        // The child was re-spawned by loading its recorded session, and the
        // caller's reason reached the continuation prompt.
        let spawns = mock.resume_spawn_args.lock().await;
        assert_eq!(spawns.len(), 1);
        assert_eq!(spawns[0].external_session_id, "ext-1");
        drop(spawns);
        let sends = mock.resume_send_args.lock().await;
        assert_eq!(sends[0].child_conversation_id, 42);
        assert!(sends[0].prompt.contains("session crashed"));
    }

    /// An invalid token on the resume arm stays opaque — `unknown`, exactly
    /// like the status/cancel arms (no leak of whether the task exists).
    #[tokio::test]
    async fn resume_task_invalid_token_reports_unknown() {
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            Arc::new(TokenRegistry::default()),
            Some(1),
        );
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::ResumeTask(BrokerResumeTaskRequest {
            token: "bad".into(),
            task_id: "task-1".into(),
            reason: None,
            external_handle: None,
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(resp.outcome["status"], "unknown");
    }

    #[tokio::test]
    async fn token_registry_revoke_and_revoke_by_parent() {
        let registry = TokenRegistry::default();
        registry
            .register(
                "t1".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "p1".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        registry
            .register(
                "t2".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "p1".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        registry
            .register(
                "t3".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "p2".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;

        registry.revoke("t1").await;
        assert!(registry.lookup("t1").await.is_none());
        assert!(registry.lookup("t2").await.is_some());

        registry.revoke_by_parent("p1").await;
        assert!(registry.lookup("t2").await.is_none());
        assert!(registry.lookup("t3").await.is_some());
    }

    // Sanity: spawn failure surfaces as spawn_failed when the listener path
    // is exercised. Exercises the full process() → broker.handle_request chain.
    #[tokio::test]
    async fn spawn_failure_surfaces_through_listener() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Err(SpawnerError::Spawn("agent missing".into())))
            .await;
        // `make_broker` already enables delegation; this call narrows the
        // depth limit (8 instead of the helper's default) without changing
        // the enable bit.
        let broker = make_broker(mock).await;
        broker
            .set_config(DelegationConfig {
                enabled: true,
                depth_limit: 8,
                ..DelegationConfig::default()
            })
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_listener(broker, tokens, Some(1));

        let report = listener
            .process(make_request(json!({"agent_type": "codex", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(report.error_code.as_deref(), Some("spawn_failed"));
    }

    // --- check_user_feedback over the listener -----------------------------

    use crate::acp::feedback::PendingFeedback;

    fn pending(id: &str, text: &str) -> PendingFeedback {
        PendingFeedback {
            id: id.into(),
            text: text.into(),
            created_at: chrono::Utc::now(),
        }
    }

    /// The manager chunks each response via `bounded_feedback_batch`. The
    /// serialized `feedback_response` of any such chunk must stay under the
    /// transport cap (`MAX_FRAME_BYTES` = 16 MiB) so the companion's `read_frame`
    /// never rejects it after the listener committed delivery — for BOTH
    /// worst-case-escaping notes AND a flood of tiny notes (whose per-note JSON
    /// overhead, not text length, is what a naive text-only bound would miss).
    #[test]
    fn bounded_feedback_response_always_fits_a_transport_frame() {
        use crate::acp::delegation::transport::MAX_FRAME_BYTES;
        use crate::acp::feedback::{bounded_feedback_batch, MAX_FEEDBACK_RESPONSE_BYTES};

        // Worst-case escaping: many MAX_FEEDBACK_CHARS-sized control-char notes.
        let worst = "\u{0001}".repeat(4096);
        let big: Vec<PendingFeedback> = (0..5_000)
            .map(|i| pending(&format!("b{i}"), &worst))
            .collect();
        // A flood of tiny notes: little text, lots of per-note JSON overhead.
        let tiny: Vec<PendingFeedback> = (0..200_000)
            .map(|i| pending(&format!("t{i}"), "x"))
            .collect();

        for (label, set) in [("worst-case", big), ("tiny-flood", tiny)] {
            let total = set.len();
            let batch = bounded_feedback_batch(set, MAX_FEEDBACK_RESPONSE_BYTES);
            assert!(batch.len() < total, "{label}: batch must be chunked");
            let encoded = serde_json::to_vec(&feedback_response(&batch).unwrap()).unwrap();
            assert!(
                encoded.len() < MAX_FRAME_BYTES,
                "{label}: bounded response must fit a transport frame: {} >= {}",
                encoded.len(),
                MAX_FRAME_BYTES
            );
        }
    }

    /// A valid `check_user_feedback` returns the parent's notes in a
    /// `{ count, feedback: [..] }` envelope (lean text, no ids) scoped to the
    /// token's parent connection, and — crucially — commits them delivered ONLY
    /// after the response is written, with the exact note ids.
    #[tokio::test]
    async fn feedback_returns_notes_then_commits_after_write() {
        let feedback = Arc::new(StubFeedback::default());
        *feedback.items.lock().await = vec![
            pending("f1", "use the existing UserService"),
            pending("f2", "skip the migration"),
        ];
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_feedback_listener(tokens, feedback.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::Feedback(BrokerFeedbackRequest {
            token: "tok".into(),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["count"], 2);
        let notes = resp.outcome["feedback"].as_array().unwrap();
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[0]["text"], "use the existing UserService");
        // The lean note shape carries no internal id...
        assert!(notes[0].get("id").is_none());
        // ...but the envelope carries `_commit_ids` for the companion to echo
        // back in a CommitFeedback after it delivers the result.
        let commit_ids = resp.outcome["_commit_ids"].as_array().unwrap();
        assert_eq!(commit_ids, &vec!["f1", "f2"]);
        // Read was scoped to the token's parent connection id.
        assert_eq!(feedback.read_conn.lock().await.as_deref(), Some("parent-conn"));
        // The Feedback arm is READ-ONLY — it does NOT commit (delivery is
        // committed later, by the companion's CommitFeedback).
        assert!(feedback.committed.lock().await.is_empty());
    }

    /// A valid `get_session_info` resolves the session by id and returns its
    /// metadata; the resolver is called with the requested id and messages.
    #[tokio::test]
    async fn session_info_valid_token_resolves_by_id() {
        let session_info = Arc::new(StubSessionInfo {
            known: std::collections::HashSet::from([42]),
            ..Default::default()
        });
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_session_listener(tokens, session_info.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::SessionInfo(BrokerSessionRequest {
            token: "tok".into(),
            session_id: 42,
            max_messages: Some(15),
            before: Some(31),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["found"], true);
        assert_eq!(resp.outcome["session_id"], 42);
        assert_eq!(resp.outcome["title"], "session 42");
        // The resolver saw the id + the requested messages.
        assert_eq!(
            session_info.calls.lock().await.as_slice(),
            &[(42, 15, Some(31))]
        );
    }

    /// Accepted-policy coverage (deliberate single-tenant scope): a single valid
    /// token resolves ANY non-deleted session id — not only ids "referenced" in the
    /// prompt. Three unrelated ids all resolve through one token.
    #[tokio::test]
    async fn session_info_resolves_any_session_id_not_just_referenced() {
        let session_info = Arc::new(StubSessionInfo {
            known: std::collections::HashSet::from([7, 42, 1000]),
            ..Default::default()
        });
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_session_listener(tokens, session_info.clone());

        for id in [7, 42, 1000] {
            let (mut client, mut server) = duplex(8 * 1024);
            let l = listener.clone();
            let server_task = tokio::spawn(async move {
                l.serve_one(&mut server).await.unwrap();
            });
            let msg = BrokerMessage::SessionInfo(BrokerSessionRequest {
                token: "tok".into(),
                session_id: id,
                max_messages: Some(0),
                before: None,
            });
            write_frame(&mut client, &msg).await.unwrap();
            let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
            server_task.await.unwrap();
            assert_eq!(resp.outcome["found"], true, "id {id} should resolve");
            assert_eq!(resp.outcome["session_id"], id);
        }
    }

    /// An invalid token yields a `found:false` outcome WITHOUT touching the
    /// resolver (no leak of whether the session exists).
    #[tokio::test]
    async fn session_info_invalid_token_is_not_found_without_resolving() {
        let session_info = Arc::new(StubSessionInfo {
            known: std::collections::HashSet::from([42]),
            ..Default::default()
        });
        // No token registered.
        let tokens = Arc::new(TokenRegistry::default());
        let listener = make_session_listener(tokens, session_info.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::SessionInfo(BrokerSessionRequest {
            token: "bogus".into(),
            session_id: 42,
            max_messages: None,
            before: None,
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["found"], false);
        assert_eq!(resp.outcome["session_id"], 42);
        // The resolver was never consulted for an unauthenticated caller.
        assert!(session_info.calls.lock().await.is_empty());
    }

    /// 待答时不能创建自动处理器可接走的工作，底层创建入口不得被调用。
    #[tokio::test]
    async fn pending_question_blocks_authoring_new_work() {
        let authoring = Arc::new(StubAuthoring::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens.register("tok".into(), TokenEntry {
            agent_hosts_tools: false,
            parent_connection_id: "parent-conn".into(), working_dir: PathBuf::from("/tmp"),
        }).await;
        let listener = make_authoring_listener(tokens, authoring.clone(), Some(42));
        let BrokerMessage::Ask(request) = ask_msg("tok") else { unreachable!() };
        let _pending = listener.questions.register_question("parent-conn", request.questions).await.unwrap();
        let task = listener.process_create_work_task(BrokerCreateWorkTaskRequest {
            token: "tok".into(),
            spec: NewWorkTaskSpec { title: "任务".into(), prompt: "尚未启动".into(), agent_type: None, folder_path: None, attachments: Vec::new() },
        }).await;
        assert!(!task.created, "待答时不能创建自动处理器可接走的新任务");
        let automation = listener.process_create_automation(BrokerCreateAutomationRequest {
            token: "tok".into(),
            spec: NewAutomationSpec { name: "任务".into(), prompt: "尚未启动".into(), cron: None, timezone: None, action: Default::default(), agent_type: None, folder_path: None, enabled: true },
        }).await;
        assert!(!automation.created);
        assert!(authoring.work_tasks.lock().await.is_empty());
        assert!(authoring.automations.lock().await.is_empty());
    }

    /// token 对应的会话与工作目录应透传给创建入口。
    #[tokio::test]
    async fn create_automation_resolves_caller_context() {
        let authoring = Arc::new(StubAuthoring::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/repo/app"),
                },
            )
            .await;
        let listener = make_authoring_listener(tokens, authoring.clone(), Some(42));

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CreateAutomation(BrokerCreateAutomationRequest {
            token: "tok".into(),
            spec: NewAutomationSpec {
                name: "Nightly audit".into(),
                prompt: "audit deps".into(),
                cron: Some("0 3 * * *".into()),
                timezone: None,
                action: Default::default(),
                agent_type: None,
                folder_path: None,
                enabled: true,
            },
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["created"], true);
        assert_eq!(resp.outcome["id"], 7);
        let calls = authoring.automations.lock().await;
        let (ctx, spec) = calls.first().expect("impl was called");
        assert_eq!(ctx.conversation_id, Some(42));
        assert_eq!(ctx.working_dir, PathBuf::from("/repo/app"));
        assert_eq!(spec.name, "Nightly audit");
    }

    /// A caller with no conversation yet still reaches the impl — the working
    /// directory alone can resolve a project — so the arm must not gate on it.
    #[tokio::test]
    async fn create_work_task_passes_through_without_a_conversation() {
        let authoring = Arc::new(StubAuthoring::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/repo/app"),
                },
            )
            .await;
        let listener = make_authoring_listener(tokens, authoring.clone(), None);

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CreateWorkTask(BrokerCreateWorkTaskRequest {
            token: "tok".into(),
            spec: NewWorkTaskSpec {
                title: "Fix the flake".into(),
                prompt: "the retry test is flaky".into(),
                agent_type: None,
                folder_path: None,
                attachments: Vec::new(),
            },
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["created"], true);
        assert_eq!(resp.outcome["id"], 9);
        let calls = authoring.work_tasks.lock().await;
        let (ctx, spec) = calls.first().expect("impl was called");
        assert_eq!(ctx.conversation_id, None);
        assert!(
            ctx.host_reads_files,
            "a codeg-hosted caller may attach by value"
        );
        assert_eq!(spec.title, "Fix the flake");
    }

    /// A caller launched with `CODEG_ACP_HOST_TOOLS=agent` reaches the impl
    /// with host reads switched off, so its attachments are never read by
    /// codeg's own (unsandboxed) process.
    #[tokio::test]
    async fn create_work_task_from_a_self_sandboxed_agent_forbids_host_reads() {
        let authoring = Arc::new(StubAuthoring::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/repo/app"),
                    agent_hosts_tools: true,
                },
            )
            .await;
        let listener = make_authoring_listener(tokens, authoring.clone(), None);

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CreateWorkTask(BrokerCreateWorkTaskRequest {
            token: "tok".into(),
            spec: NewWorkTaskSpec {
                title: "t".into(),
                prompt: "p".into(),
                agent_type: None,
                folder_path: None,
                attachments: vec!["/secret.png".into()],
            },
        });
        write_frame(&mut client, &msg).await.unwrap();
        let _: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        let calls = authoring.work_tasks.lock().await;
        let (ctx, _) = calls.first().expect("impl was called");
        assert!(!ctx.host_reads_files);
    }

    /// An invalid token is a soft refusal that NEVER reaches the impl — nothing
    /// gets written on behalf of an unauthenticated caller.
    #[tokio::test]
    async fn create_automation_invalid_token_never_reaches_impl() {
        let authoring = Arc::new(StubAuthoring::default());
        // No token registered.
        let tokens = Arc::new(TokenRegistry::default());
        let listener = make_authoring_listener(tokens, authoring.clone(), Some(1));

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CreateAutomation(BrokerCreateAutomationRequest {
            token: "bogus".into(),
            spec: NewAutomationSpec {
                name: "n".into(),
                prompt: "p".into(),
                cron: None,
                timezone: None,
                action: Default::default(),
                agent_type: None,
                folder_path: None,
                enabled: true,
            },
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["created"], false);
        assert_eq!(resp.outcome["kind"], "automation");
        assert!(authoring.automations.lock().await.is_empty());
    }

    /// `CommitFeedback` marks the named ids delivered, scoped (via the token) to
    /// the parent connection — the companion sends this only after it delivers.
    #[tokio::test]
    async fn commit_feedback_marks_delivered_scoped_to_parent() {
        let feedback = Arc::new(StubFeedback::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_feedback_listener(tokens, feedback.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CommitFeedback(BrokerCommitFeedbackRequest {
            token: "tok".into(),
            ids: vec!["f1".into(), "f2".into()],
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert!(resp.outcome.is_null(), "commit ack is empty");

        let committed = feedback.committed.lock().await;
        assert_eq!(committed.len(), 1);
        assert_eq!(committed[0].0, "parent-conn");
        assert_eq!(committed[0].1, vec!["f1".to_string(), "f2".to_string()]);
    }

    /// An invalid token on `CommitFeedback` is a silent no-op (no commit).
    #[tokio::test]
    async fn commit_feedback_invalid_token_is_noop() {
        let feedback = Arc::new(StubFeedback::default());
        let listener = make_feedback_listener(Arc::new(TokenRegistry::default()), feedback.clone());
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(
            &mut client,
            &BrokerMessage::CommitFeedback(BrokerCommitFeedbackRequest {
                token: "bad".into(),
                ids: vec!["f1".into()],
            }),
        )
        .await
        .unwrap();
        let _: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert!(feedback.committed.lock().await.is_empty());
    }

    /// An invalid token returns an empty `{ count: 0 }` envelope (no leak of
    /// whether any feedback exists), never reads the store, and commits nothing.
    #[tokio::test]
    async fn feedback_invalid_token_returns_empty() {
        let feedback = Arc::new(StubFeedback::default());
        *feedback.items.lock().await = vec![pending("f1", "should never be returned")];
        let tokens = Arc::new(TokenRegistry::default());
        let listener = make_feedback_listener(tokens, feedback.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::Feedback(BrokerFeedbackRequest {
            token: "bad-token".into(),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["count"], 0);
        assert!(resp.outcome["feedback"].as_array().unwrap().is_empty());
        // The store was never read or committed for an unknown token.
        assert!(feedback.read_conn.lock().await.is_none());
        assert!(feedback.committed.lock().await.is_empty());
    }

    // --- ask_user_question over the listener -------------------------------

    fn ask_msg(token: &str) -> BrokerMessage {
        BrokerMessage::Ask(BrokerAskRequest {
            token: token.into(),
            questions: vec![crate::acp::question::QuestionSpec {
                id: "qq-1".into(),
                question: "Which approach?".into(),
                header: "Approach".into(),
                multi_select: false,
                options: vec![
                    crate::acp::question::QuestionOption {
                        label: "Incremental".into(),
                        description: String::new(),
                    },
                    crate::acp::question::QuestionOption {
                        label: "Rewrite".into(),
                        description: String::new(),
                    },
                ],
                is_secret: false,
                allow_other: true,
            }],
            for_input: None,
        })
    }

    use crate::acp::question::QuestionAnsweredItem;
    use crate::acp::question::{QuestionConfig, QuestionRuntimeConfig};

    async fn wait_for_question_registration(questions: &StubQuestion, expected: usize) {
        for _ in 0..64 {
            if questions.registered.lock().await.len() >= expected {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("问题注册未在有限等待内完成");
    }

    async fn read_paused_response(client: &mut tokio::io::DuplexStream) -> BrokerResponse {
        let response = tokio::time::timeout(
            Duration::from_secs(1),
            read_frame::<_, BrokerResponse>(client),
        );
        tokio::pin!(response);
        for _ in 0..8 {
            tokio::select! {
                biased;
                result = &mut response => {
                    return result.expect("读取提问响应超时").expect("读取提问响应失败");
                }
                _ = tokio::task::yield_now() => {}
            }
        }
        tokio::time::advance(Duration::from_secs(1)).await;
        response
            .await
            .expect("读取提问响应超时")
            .expect("读取提问响应失败")
    }

    /// An `Ask` registers the question, parks, and — once the user answers —
    /// writes the `{ answers, declined }` envelope back over the same socket.
    #[tokio::test]
    async fn ask_registers_then_answer_resolves_response() {
        let questions = Arc::new(StubQuestion::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_question_listener(tokens, questions.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &ask_msg("tok")).await.unwrap();

        // The server must be parked until an answer arrives — no response yet.
        let early = tokio::time::timeout(Duration::from_millis(40), async {
            read_frame::<_, BrokerResponse>(&mut client).await
        })
        .await;
        assert!(early.is_err(), "ask must block until the user answers");

        // Wait for the stub to record the registration, then answer it.
        wait_for_question_registration(&questions, 1).await;
        assert_eq!(questions.registered.lock().await[0].0, "parent-conn");
        questions
            .answer(
                "q-1",
                QuestionOutcome {
                    answers: vec![QuestionAnsweredItem {
                        question: "Which approach?".into(),
                        header: "Approach".into(),
                        multi_select: false,
                        selected: vec!["Incremental".into()],
                    }],
                    declined: false,
                },
            )
            .await;

        let resp: BrokerResponse = tokio::time::timeout(
            Duration::from_secs(1),
            read_frame(&mut client),
        )
        .await
        .expect("提问回答读取超时")
        .expect("提问回答读取失败");
        server_task.await.unwrap();
        assert_eq!(resp.outcome["declined"], false);
        assert_eq!(resp.outcome["answers"][0]["selected"][0], "Incremental");
        assert_eq!(resp.outcome["answers"][0]["header"], "Approach");
    }

    /// A canceled tool call drops the request socket; the listener observes the
    /// peer-close and keeps the question pending — the host gave up the call, but
    /// the user can still answer and that answer is delivered as a message.
    #[tokio::test]
    async fn ask_peer_close_keeps_question_for_a_late_answer() {
        let questions = Arc::new(StubQuestion::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = make_question_listener(tokens, questions.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });
        write_frame(&mut client, &ask_msg("tok")).await.unwrap();

        // Let the server park inside the wait.
        wait_for_question_registration(&questions, 1).await;
        // Companion cancels: drop the request socket.
        drop(client);

        let result = tokio::time::timeout(Duration::from_secs(5), server_task)
            .await
            .expect("serve_one must return after peer close");
        result.unwrap().unwrap();
        assert_eq!(questions.abandoned.lock().await.as_slice(), &["q-1".to_string()]);
        assert!(questions.canceled.lock().await.is_empty(), "宿主放弃不等于撤题");
        assert!(questions.stopped.lock().await.is_empty(), "宿主放弃不停止宿主任务");
        assert!(
            questions.pending.lock().await.contains_key("q-1"),
            "答案通道要留给用户作答后补送"
        );
    }

    /// 不只测 stub：实际注册表在 peer-close、回合结束、idle扫描后仍须保留同一题，
    /// 用户提交才产生恰好一条可见用户消息。
    #[cfg(unix)]
    #[tokio::test]
    async fn host_abandoned_real_registry_keeps_card_and_delivers_late_answer() {
        use crate::acp::manager::{ConnectionManager, ConnectionManagerQuestionLookup};
        let manager = Arc::new(ConnectionManager::new());
        let mut commands = manager.insert_test_connection_live(
            "real-host-cut", crate::models::agent::AgentType::Codex, None, crate::web::event_bridge::EventEmitter::Noop,
        ).await;
        let access: Arc<dyn SessionQuestionAccess> = Arc::new(ConnectionManagerQuestionLookup {
            manager: manager.clone(),
        });
        let tokens = Arc::new(TokenRegistry::default());
        tokens.register("tok".into(), TokenEntry {
            agent_hosts_tools: false,
            parent_connection_id: "real-host-cut".into(), working_dir: PathBuf::from("/tmp"),
        }).await;
        let listener = make_question_listener(tokens, access);
        let (mut client, mut server) = tokio::net::UnixStream::pair().unwrap();
        let state = manager.get_state("real-host-cut").await.unwrap();
        let mut events = state.read().await.event_stream().subscribe();
        let serving = tokio::spawn(async move { listener.serve_one(&mut server).await });
        write_frame(&mut client, &ask_msg("tok")).await.unwrap();
        let question_id = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap();
                if let crate::acp::types::AcpEvent::QuestionRequest { question_id, .. } = &event.payload {
                    break question_id.clone();
                }
            }
        }).await.unwrap();
        drop(client);
        tokio::time::timeout(Duration::from_secs(5), serving).await.unwrap().unwrap().unwrap();
        state.write().await.apply_event(&crate::acp::types::AcpEvent::TurnComplete {
            agents_at_work: false,
            failure: None,
            origin: crate::acp::types::TurnCompletionOrigin::Prompt,
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "codex".into(),
        });
        assert_eq!(manager.sweep_idle(Duration::ZERO).await, 0);
        assert_eq!(state.read().await.pending_question.as_ref().unwrap().question_id, question_id);
        assert!(state.read().await.pending_question.as_ref().unwrap().expires_at.is_none());
        manager.answer_question("real-host-cut", &question_id, crate::acp::question::QuestionAnswer {
            answers: vec![crate::acp::question::QuestionAnswerItem {
                question_id: "qq-1".into(), labels: vec!["Rewrite".into()],
            }], declined: false,
        }).await.unwrap();
        assert!(matches!(commands.try_recv(), Ok(crate::acp::connection::ConnectionCommand::Prompt {
            user_message: Some(_), ..
        })));
        assert!(commands.try_recv().is_err());
        assert!(state.read().await.pending_question.is_none());
    }

    /// 原生驱动与 MCP socket 共用一张卡；断开 socket 后，经转录入口补答。
    #[cfg(unix)]
    #[tokio::test]
    async fn hosted_mcp_question_uses_transcript_and_delivers_late_answer() {
        use crate::acp::connection::SpawnSeed;
        use crate::acp::ext_launch::LaunchPurpose;
        use crate::acp::manager::{ConnectionManager, ConnectionManagerQuestionLookup};
        use crate::commands::transcript::{
            conversation_request_respond_core, conversation_transcript_snapshot_core,
        };
        use crate::driver::fake::{FakeCommand, FakeStep};
        use crate::driver::shell::testing::{
            eventually, every_capability, launch, FakeFactory, Wire,
        };
        use crate::driver::TurnEnd;
        use codeg_protocol::agent::{
            AgentEvent, ItemBody, QuestionReply, RequestAnswer, RequestPayload, RespondOutcome,
            StopReason, UserBlock,
        };

        let home = tempfile::tempdir().unwrap();
        let factory = FakeFactory::new(every_capability());
        let manager = Arc::new(ConnectionManager::new());
        let mut resolved = launch();
        let working_dir = home.path().to_string_lossy().into_owned();
        resolved
            .env_set
            .insert("CODEX_HOME".into(), working_dir.clone());
        resolved
            .home
            .insert("CODEX_HOME".into(), home.path().to_path_buf());
        let instance = resolved.instance.clone();
        let (emitter, mut wire) = Wire::new();
        let connection = manager
            .spawn_agent_seeded(
                LaunchPurpose::Session,
                instance,
                Some(working_dir),
                None,
                resolved,
                "main".into(),
                emitter,
                None,
                Default::default(),
                SpawnSeed {
                    driver: Some(factory.clone()),
                    ..SpawnSeed::default()
                },
            )
            .await
            .unwrap()
            .connection_id;
        let driver = factory.driver(0).await;
        let hosted = crate::acp::connection::hosted::of(&connection).unwrap();
        eventually("原生会话已打开", || hosted.is_open()).await;
        manager
            .send_prompt(
                &connection,
                vec![crate::acp::types::PromptInputBlock::Text {
                    text: "start".into(),
                }],
                crate::acp::prompt_admission::PromptSource::user(),
            )
            .await
            .unwrap();
        let turn = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(turn) =
                    driver
                        .commands()
                        .into_iter()
                        .find_map(|command| match command {
                            FakeCommand::Prompt(dispatch) => Some(dispatch.turn),
                            _ => None,
                        })
                {
                    break turn;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: connection.clone(),
                    working_dir: home.path().to_path_buf(),
                },
            )
            .await;
        let listener = make_question_listener(
            tokens,
            Arc::new(ConnectionManagerQuestionLookup {
                manager: manager.clone(),
            }),
        );
        let state = manager.get_state(&connection).await.unwrap();
        let mut events = state.read().await.event_stream().subscribe();
        let (mut client, mut server) = tokio::net::UnixStream::pair().unwrap();
        let serving = tokio::spawn(async move { listener.serve_one(&mut server).await });
        write_frame(&mut client, &ask_msg("tok")).await.unwrap();
        let (question_id, expiry) = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let crate::acp::AcpEvent::QuestionRequest {
                    question_id,
                    expires_at,
                    ..
                } = &events.recv().await.unwrap().payload
                {
                    break (question_id.clone(), expires_at.unwrap());
                }
            }
        })
        .await
        .unwrap();
        let snapshot = conversation_transcript_snapshot_core(&manager, &connection, None)
            .await
            .unwrap();
        let [request] = snapshot.open_requests.as_slice() else {
            panic!("转录须发布恰好一张 MCP 卡片");
        };
        assert_eq!(request.request_id.as_str(), question_id);
        assert!(request.outlives_turn);
        let RequestPayload::Question { questions } = &request.payload else {
            panic!("须发布 Question 请求");
        };
        assert_eq!(questions.len(), 1);
        assert_eq!(questions[0].id, "qq-1");
        assert_eq!(
            wire.events().iter().filter(|event| {
                matches!(event, AgentEvent::RequestOpen { request: opened } if opened == request)
            }).count(),
            1
        );

        let extended = manager.extend_question(&question_id).await.unwrap();
        let new_expiry = chrono::DateTime::parse_from_rfc3339(&extended)
            .unwrap()
            .to_utc();
        assert!(new_expiry > expiry);
        assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
            matches!(
                &event.payload,
                crate::acp::AcpEvent::QuestionDeadlineChanged { question_id: id, expires_at: Some(at) }
                    if id == &question_id && crate::acp::question::format_rfc3339_utc(*at) == extended
            )
        }));
        drop(client);
        tokio::time::timeout(Duration::from_secs(5), serving)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        driver
            .play(vec![FakeStep::TurnEnded(TurnEnd {
                turn,
                stop_reason: StopReason::EndTurn,
                failure: None,
            })])
            .await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if matches!(
                    &events.recv().await.unwrap().payload,
                    crate::acp::AcpEvent::TurnComplete { .. }
                ) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(manager.sweep_idle(Duration::ZERO).await, 0);
        let snapshot = conversation_transcript_snapshot_core(&manager, &connection, None)
            .await
            .unwrap();
        assert_eq!(snapshot.open_requests, vec![request.clone()]);
        assert!(state
            .read()
            .await
            .pending_question
            .as_ref()
            .unwrap()
            .expires_at
            .is_none());

        assert_eq!(
            wire.events().iter().filter(|event| {
                matches!(event, AgentEvent::RequestOpen { request: opened } if opened == request)
            }).count(),
            1,
            "宿主放弃等待后保留原卡片"
        );

        let answer = RequestAnswer::Answers {
            answers: vec![QuestionReply {
                question_id: "qq-1".into(),
                labels: vec!["Rewrite".into()],
            }],
        };
        let id = request.request_id.clone();
        assert_eq!(
            conversation_request_respond_core(&manager, &connection, id.clone(), answer.clone())
                .await
                .unwrap(),
            RespondOutcome::Applied,
        );
        assert_eq!(
            conversation_request_respond_core(&manager, &connection, id.clone(), answer)
                .await
                .unwrap(),
            RespondOutcome::AlreadyResolved,
        );
        eventually("迟答进入驱动", || {
            driver
                .commands()
                .into_iter()
                .filter(|c| matches!(c, FakeCommand::Prompt(_)))
                .count()
                == 2
        })
        .await;
        // 原生驱动收到 prompt 后，才会把同一 op_id 的用户消息写入转录。
        let dispatch = driver.commands().into_iter().filter_map(|command| match command {
            FakeCommand::Prompt(dispatch) => Some(dispatch),
            _ => None,
        }).nth(1).unwrap();
        assert_eq!(dispatch.op_id, format!("question-answer:{question_id}"));
        let Some(crate::acp::types::PromptInputBlock::Text { text }) = dispatch.input.first() else {
            panic!("迟答没有文本内容");
        };
        assert!(text.contains("Rewrite"));
        driver.play(vec![FakeStep::Emit(AgentEvent::ItemUpsert {
            item: codeg_protocol::agent::Item {
                id: codeg_protocol::agent::ItemId::new("late-answer"),
                turn_id: Some(dispatch.turn.turn_id.clone()),
                parent_id: None,
                status: codeg_protocol::agent::ItemStatus::Completed,
                at: None,
                body: ItemBody::UserMessage {
                    source: codeg_protocol::agent::UserMessageSource::Prompt,
                    content: vec![UserBlock::Text { text: text.clone() }],
                    op_id: Some(dispatch.op_id.clone()),
                },
            },
        })]).await;
        eventually("驱动回传的迟答写入转录", || {
            hosted.shell().transcript_item(&codeg_protocol::agent::ItemId::new("late-answer")).is_some()
        }).await;
        let snapshot = conversation_transcript_snapshot_core(&manager, &connection, None)
            .await
            .unwrap();
        assert!(snapshot.open_requests.is_empty());
        assert_eq!(snapshot.items.iter().filter(|item| {
            matches!(&item.body, ItemBody::UserMessage { content, .. }
                if content.iter().any(|block| matches!(block, UserBlock::Text { text } if text.contains("Rewrite"))))
        }).count(), 1);
        assert!(state.read().await.pending_question.is_none());

        let withdrawn = manager
            .register_question_with_timeout(
                &connection,
                questions.clone(),
                Some(Duration::from_secs(10)),
            )
            .await
            .unwrap();
        assert!(
            manager
                .cancel_question(&connection, &withdrawn.question_id)
                .await
        );
        assert!(withdrawn.answer_rx.await.is_err());
        let snapshot = conversation_transcript_snapshot_core(&manager, &connection, None)
            .await
            .unwrap();
        assert!(snapshot.open_requests.is_empty());
        assert!(wire.events().iter().any(|event| matches!(event,
            AgentEvent::RequestWithdrawn { request_id, .. } if request_id.as_str() == withdrawn.question_id
        )));
        manager.disconnect(&connection).await.unwrap();
    }

    /// 无效 token 没有用户答案，不能冒充用户拒答。
    #[tokio::test]
    async fn ask_invalid_token_unavailable() {
        let questions = Arc::new(StubQuestion::default());
        let listener = make_question_listener(Arc::new(TokenRegistry::default()), questions.clone());
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &ask_msg("bad-token"))
            .await
            .unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_ask_error(&resp, "unavailable");
        assert!(questions.registered.lock().await.is_empty());
    }

    fn assert_ask_error(response: &BrokerResponse, error: &str) {
        assert_eq!(response.outcome["error"], error);
        assert_eq!(response.outcome["declined"], false);
        assert_eq!(response.outcome["answers"], serde_json::json!([]));
        let rendered = crate::acp::delegation::companion::render_ask_result(&response.outcome);
        assert_eq!(rendered["isError"], true);
        assert_eq!(rendered["structuredContent"]["error"], error);
        let hint = rendered["structuredContent"]["hint"].as_str().unwrap();
        assert!(hint.contains("No user answer was received"));
        assert!(hint.contains("Do not infer an answer, choose defaults"));
        assert!(hint.contains("or continue steps that depend on this answer"));
        assert!(!hint.contains("Proceed"));
        assert!(!hint.contains("reasonable defaults"));
        assert_eq!(rendered["content"][0]["text"], hint);
    }

    #[tokio::test]
    async fn ask_closed_answer_channel_is_cancelled_without_retry_or_default() {
        tokio::time::pause();
        for final_wait in [false, true] {
            let (_listener, questions, mut client) = start_ask_round_trip(QuestionConfig {
                retry_count: if final_wait { 0 } else { 3 },
                auto_select_first_on_timeout: false,
                ..default_config()
            })
            .await;
            wait_for_question_registration(&questions, 1).await;
            questions.pending.lock().await.clear();
            let response = read_paused_response(&mut client).await;
            assert_ask_error(&response, "cancelled");
            assert_eq!(questions.registered.lock().await.len(), 1);
            assert!(questions.pending.lock().await.is_empty());
            assert_eq!(questions.canceled.lock().await.as_slice(), &["q-1"]);
        }
    }

    #[tokio::test]
    async fn ask_occupied_registration_is_unavailable_and_preserves_first_question() {
        let (listener, questions, mut first) = start_ask_round_trip(QuestionConfig {
            auto_select_first_on_timeout: false,
            ..default_config()
        })
        .await;
        wait_for_question_registration(&questions, 1).await;
        let (mut second, mut server) = duplex(8 * 1024);
        let serving = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut second, &ask_msg("tok")).await.unwrap();
        let response: BrokerResponse = tokio::time::timeout(
            Duration::from_secs(1),
            read_frame(&mut second),
        )
        .await
        .unwrap()
        .unwrap();
        serving.await.unwrap();
        assert_ask_error(&response, "unavailable");
        assert_eq!(questions.registered.lock().await.len(), 1);
        assert!(questions.canceled.lock().await.is_empty());
        assert!(questions.pending.lock().await.contains_key("q-1"));
        questions.answer("q-1", user_answer_outcome()).await;
        let response: BrokerResponse = read_frame(&mut first).await.unwrap();
        assert_eq!(response.outcome["answers"][0]["selected"][0], "Rewrite");
    }

    #[tokio::test]
    async fn ask_explicit_user_decline_keeps_existing_semantics() {
        let (_listener, questions, mut client) = start_ask_round_trip(QuestionConfig {
            auto_select_first_on_timeout: false,
            ..default_config()
        })
        .await;
        wait_for_question_registration(&questions, 1).await;
        questions
            .answer("q-1", QuestionOutcome { answers: vec![], declined: true })
            .await;
        let response: BrokerResponse = read_frame(&mut client).await.unwrap();
        assert_eq!(
            response.outcome,
            serde_json::json!({"answers": [], "declined": true})
        );
        let rendered = crate::acp::delegation::companion::render_ask_result(&response.outcome);
        assert_eq!(rendered["isError"], false);
        assert_eq!(rendered["structuredContent"]["declined"], true);
        assert!(rendered["structuredContent"]["hint"]
            .as_str()
            .unwrap()
            .contains("Proceed"));
    }

    fn default_config() -> QuestionConfig {
        QuestionConfig {
            enabled: true,
            wait_timeout_minutes: 10,
            retry_count: 3,
            auto_select_first_on_timeout: true,
        }
    }

    fn incremental_outcome() -> QuestionOutcome {
        QuestionOutcome {
            answers: vec![QuestionAnsweredItem {
                question: "Which approach?".into(),
                header: "Approach".into(),
                multi_select: false,
                selected: vec!["Incremental".into()],
            }],
            declined: false,
        }
    }

    fn user_answer_outcome() -> QuestionOutcome {
        QuestionOutcome {
            answers: vec![QuestionAnsweredItem {
                question: "Which approach?".into(),
                header: "Approach".into(),
                multi_select: false,
                selected: vec!["Rewrite".into()],
            }],
            declined: false,
        }
    }

    async fn start_ask_round_trip(
        config: QuestionConfig,
    ) -> (Arc<DelegationListener>, Arc<StubQuestion>, tokio::io::DuplexStream) {
        start_ask_round_trip_with_message(config, ask_msg("tok")).await
    }

    async fn start_ask_round_trip_with_message(
        config: QuestionConfig,
        message: BrokerMessage,
    ) -> (Arc<DelegationListener>, Arc<StubQuestion>, tokio::io::DuplexStream) {
        let questions = Arc::new(StubQuestion::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let runtime_config = QuestionRuntimeConfig::new();
        runtime_config.set(config).await;
        let listener = make_question_listener_with_config(
            tokens,
            questions.clone(),
            runtime_config,
        );
        let (mut client, mut server) = duplex(8 * 1024);
        let listener_for_task = listener.clone();
        tokio::spawn(async move {
            listener_for_task.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &message).await.unwrap();
        (listener, questions, client)
    }

    async fn run_ask_round_trip(
        config: QuestionConfig,
    ) -> (BrokerResponse, usize, Vec<String>) {
        let timeout = Duration::from_secs(u64::from(config.wait_timeout_minutes) * 60);
        let attempts = config.retry_count.saturating_add(1);
        let (_listener, questions, mut client) = start_ask_round_trip(config).await;
        wait_for_question_registration(&questions, 1).await;
        for _ in 0..=attempts {
            tokio::task::yield_now().await;
            tokio::time::advance(timeout).await;
        }
        let response = read_paused_response(&mut client).await;
        let registered = questions.registered.lock().await.len();
        let canceled = questions.canceled.lock().await.clone();
        (response, registered, canceled)
    }

    #[tokio::test]
    async fn ask_retries_after_timeout_then_returns_first_options() {
        tokio::time::pause();
        let (response, registered, canceled) = run_ask_round_trip(QuestionConfig {
            wait_timeout_minutes: 1,
            retry_count: 1,
            ..default_config()
        })
        .await;
        assert_eq!(registered, 2);
        assert_eq!(canceled, vec!["q-1", "q-2"]);
        assert_eq!(response.outcome["answers"][0]["selected"][0], "Incremental");
        assert_eq!(response.outcome["declined"], false);
    }

    #[tokio::test]
    async fn ask_user_answer_wins_over_timeout() {
        tokio::time::pause();
        let (listener, questions, mut client) = start_ask_round_trip(QuestionConfig {
            wait_timeout_minutes: 1,
            retry_count: 0,
            ..default_config()
        })
        .await;
        wait_for_question_registration(&questions, 1).await;
        questions.answer("q-1", user_answer_outcome()).await;
        tokio::time::advance(Duration::from_secs(60)).await;
        let response = read_paused_response(&mut client).await;
        drop(listener);
        assert_eq!(response.outcome["answers"][0]["selected"][0], "Rewrite");
    }

    #[tokio::test]
    async fn ask_answer_arriving_during_timeout_cancel_wins() {
        tokio::time::pause();
        let (_listener, questions, mut client) = start_ask_round_trip(QuestionConfig {
            wait_timeout_minutes: 1,
            retry_count: 0,
            ..default_config()
        })
        .await;
        wait_for_question_registration(&questions, 1).await;
        let gate = questions.pause_cancel().await;
        tokio::time::advance(Duration::from_secs(61)).await;
        gate.entered.notified().await;
        questions.answer("q-1", user_answer_outcome()).await;
        gate.resume.notify_one();

        let response = read_paused_response(&mut client).await;
        assert_eq!(response.outcome["answers"][0]["selected"][0], "Rewrite");
        assert_eq!(
            questions.canceled.lock().await.as_slice(),
            &["q-1".to_string()]
        );
    }

    #[tokio::test]
    async fn ask_external_withdrawal_during_timeout_cancel_never_retries_or_defaults() {
        tokio::time::pause();
        for (retry_count, auto_select) in [(3, false), (3, true), (0, true)] {
            for hold_sender in [false, true] {
                let (_listener, questions, mut client) = start_ask_round_trip(QuestionConfig {
                    wait_timeout_minutes: 1,
                    retry_count,
                    auto_select_first_on_timeout: auto_select,
                    ..default_config()
                })
                .await;
                wait_for_question_registration(&questions, 1).await;
                let gate = questions.pause_cancel().await;
                tokio::time::advance(Duration::from_secs(61)).await;
                gate.entered.notified().await;
                // 模拟外部撤回赢得注册表锁；持有 sender 还覆盖异步广播尚未完成。
                let (_, sender) = questions.pending.lock().await.remove("q-1").unwrap();
                let held_sender = if hold_sender {
                    Some(sender)
                } else {
                    drop(sender);
                    None
                };
                gate.resume.notify_one();

                let response = read_paused_response(&mut client).await;
                assert_ask_error(&response, "cancelled");
                assert_eq!(questions.registered.lock().await.len(), 1);
                assert!(questions.pending.lock().await.is_empty());
                assert!(questions.cleared.lock().await.is_empty());
                drop(held_sender);
            }
        }
    }

    #[tokio::test]
    async fn ask_normal_deadline_cancel_still_retries_then_selects_when_enabled() {
        tokio::time::pause();
        let (_listener, questions, mut client) = start_ask_round_trip(QuestionConfig {
            wait_timeout_minutes: 1,
            retry_count: 1,
            ..default_config()
        })
        .await;
        for attempt in 1..=2 {
            wait_for_question_registration(&questions, attempt).await;
            let gate = questions.pause_cancel().await;
            tokio::time::advance(Duration::from_secs(61)).await;
            gate.entered.notified().await;
            assert!(questions
                .pending
                .lock()
                .await
                .contains_key(&format!("q-{attempt}")));
            gate.resume.notify_one();
        }
        let response = read_paused_response(&mut client).await;
        assert_eq!(questions.registered.lock().await.len(), 2);
        assert!(questions.pending.lock().await.is_empty());
        assert_eq!(response.outcome["answers"][0]["selected"][0], "Incremental");
        assert!(response.outcome.get("error").is_none());
    }

    /// 用户在倒计时中途延长后：原期限到点不得超时，新期限到点才超时。
    #[tokio::test]
    async fn question_deadline_extension_defers_the_timeout() {
        let stub = Arc::new(StubQuestion::default());
        let questions: Arc<dyn SessionQuestionAccess> = stub.clone();
        // 初始期限 150ms；80ms 时追加 400ms，新期限约为注册后 550ms。
        let mut reg = stub
            .register_question_with_timeout(
                "parent-conn",
                Vec::new(),
                Some(Duration::from_millis(150)),
            )
            .await
            .unwrap();
        let deadline = reg.deadline.clone().unwrap();
        let (_client, mut server) = duplex(64);
        let extender = deadline.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            let _ = extender.try_extend(Duration::from_millis(400));
        });

        let started = std::time::Instant::now();
        let result = wait_for_question_answer(
            &mut server,
            &questions,
            "parent-conn",
            &mut reg,
            false,
            false,
        )
        .await;
        let elapsed = started.elapsed();
        assert!(matches!(result, AskWaitResult::TimedOut));
        assert!(
            elapsed >= Duration::from_millis(450),
            "原期限（150ms）不得触发超时，实际 {elapsed:?}"
        );
        assert!(elapsed < Duration::from_secs(5), "新期限必须真的到点");
        // 走的是正常超时清理路径（取消注册表条目），不是无限等待。
        assert_eq!(
            stub.canceled.lock().await.as_slice(),
            &["q-1".to_string()]
        );
    }

    #[tokio::test]
    async fn ask_manual_policy_stops_after_configured_retries() {
        tokio::time::pause();
        let (_listener, questions, mut client) = start_ask_round_trip(QuestionConfig {
            retry_count: 1,
            auto_select_first_on_timeout: false,
            ..default_config()
        })
        .await;
        wait_for_question_registration(&questions, 1).await;
        tokio::time::advance(Duration::from_secs(301)).await;
        tokio::task::yield_now().await;
        assert_eq!(questions.registered.lock().await.len(), 1);
        assert!(questions.pending.lock().await.contains_key("q-1"));
        tokio::time::advance(Duration::from_secs(300)).await;
        wait_for_question_registration(&questions, 2).await;
        tokio::time::advance(Duration::from_secs(601)).await;
        let response = read_paused_response(&mut client).await;
        assert_ask_error(&response, "timed_out");
        assert_eq!(questions.registered.lock().await.len(), 2);
        assert!(questions.pending.lock().await.is_empty());
        assert_eq!(questions.stopped.lock().await.as_slice(), &["parent-conn"]);
        assert!(questions.cleared.lock().await.is_empty());
    }

    #[tokio::test]
    async fn ask_without_auto_select_accepts_answer_during_retry() {
        tokio::time::pause();
        let BrokerMessage::Ask(mut request) = ask_msg("tok") else {
            unreachable!("ask fixture must build an Ask message");
        };
        request.questions.push(crate::acp::question::QuestionSpec {
            id: "qq-2".into(),
            question: "Which checks?".into(),
            header: "Checks".into(),
            multi_select: true,
            options: ["Unit", "Integration"]
                .into_iter()
                .map(|label| crate::acp::question::QuestionOption {
                    label: label.into(),
                    description: String::new(),
                })
                .collect(),
            is_secret: false,
            allow_other: false,
        });
        let (listener, questions, mut client) = start_ask_round_trip_with_message(
            QuestionConfig {
                retry_count: 1,
                auto_select_first_on_timeout: false,
                ..default_config()
            },
            BrokerMessage::Ask(request),
        )
        .await;
        wait_for_question_registration(&questions, 1).await;
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(599)).await;
        tokio::task::yield_now().await;
        assert_eq!(
            questions.registered.lock().await.len(),
            1,
            "10 分钟前不得重提"
        );
        assert!(questions.canceled.lock().await.is_empty());
        tokio::time::advance(Duration::from_secs(1)).await;
        // Tokio 将定时器截止时间向上取整到毫秒，需越过该边界。
        tokio::time::advance(Duration::from_millis(1)).await;
        wait_for_question_registration(&questions, 2).await;
        {
            let registered = questions.registered.lock().await;
            assert_eq!(
                registered[0].1, registered[1].1,
                "重提必须保留全部题目和选项"
            );
            assert_eq!(registered[1].1.len(), 2);
            assert!(registered[1].1[1].multi_select);
        }
        assert!(!questions.pending.lock().await.contains_key("q-1"));
        // 旧 ID 的迟到答案不能覆盖新表单。
        questions.answer("q-1", incremental_outcome()).await;
        tokio::time::advance(Duration::from_secs(599)).await;
        tokio::task::yield_now().await;
        assert_eq!(questions.registered.lock().await.len(), 2);
        assert_eq!(questions.canceled.lock().await.as_slice(), &["q-1"]);
        assert!(
            questions.pending.lock().await.contains_key("q-2"),
            "本轮期限未到前必须保留等待者"
        );
        assert!(questions.cleared.lock().await.is_empty());
        assert!(questions.stopped.lock().await.is_empty());
        let mut answer = user_answer_outcome();
        answer.answers.push(QuestionAnsweredItem {
            question: "Which checks?".into(),
            header: "Checks".into(),
            multi_select: true,
            selected: vec!["Unit".into(), "Integration".into()],
        });
        questions.answer("q-2", answer).await;
        let response = read_paused_response(&mut client).await;
        drop(listener);
        assert_eq!(response.outcome["answers"][0]["selected"][0], "Rewrite");
        assert_eq!(
            response.outcome["answers"][1]["selected"],
            serde_json::json!(["Unit", "Integration"])
        );
    }

    #[tokio::test]
    async fn ask_manual_policy_retries_three_times_then_stops() {
        tokio::time::pause();
        let (_listener, questions, mut client) = start_ask_round_trip(QuestionConfig {
            auto_select_first_on_timeout: false,
            ..default_config()
        })
        .await;
        wait_for_question_registration(&questions, 1).await;
        for expected in 2..=4 {
            tokio::task::yield_now().await;
            tokio::time::advance(Duration::from_secs(601)).await;
            wait_for_question_registration(&questions, expected).await;
        }
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(601)).await;
        let response = read_paused_response(&mut client).await;
        assert_ask_error(&response, "timed_out");
        assert_eq!(questions.registered.lock().await.len(), 4);
        assert_eq!(
            questions.canceled.lock().await.as_slice(),
            &["q-1", "q-2", "q-3", "q-4"]
        );
        assert!(questions.cleared.lock().await.is_empty());
        assert_eq!(questions.stopped.lock().await.as_slice(), &["parent-conn"]);
        assert!(questions.pending.lock().await.is_empty());
    }

    #[tokio::test]
    async fn ask_late_peer_close_after_stop_must_not_stop_new_generation() {
        let questions = Arc::new(StubQuestion::default());
        let access: Arc<dyn SessionQuestionAccess> = questions.clone();
        let BrokerMessage::Ask(request) = ask_msg("tok") else { unreachable!() };
        let mut old = access.register_question("parent-conn", request.questions.clone()).await.unwrap();
        access.cancel_questions_by_parent("parent-conn").await;
        let next = access.register_question("parent-conn", request.questions).await.unwrap();
        let (client, mut server) = duplex(32);
        drop(client);
        let result = wait_for_question_answer(&mut server, &access, "parent-conn", &mut old, false, true).await;
        assert!(matches!(result, AskWaitResult::Cancelled));
        assert!(questions.stopped.lock().await.is_empty());
        assert!(questions.pending.lock().await.contains_key(&next.question_id));
    }

    #[tokio::test]
    async fn ask_peer_close_at_timeout_does_not_retry_or_auto_answer() {
        tokio::time::pause();
        for auto_select in [false, true] {
            let (_listener, questions, client) = start_ask_round_trip(QuestionConfig {
                wait_timeout_minutes: 10,
                auto_select_first_on_timeout: auto_select,
                ..default_config()
            })
            .await;
            wait_for_question_registration(&questions, 1).await;
            tokio::task::yield_now().await;
            drop(client);
            tokio::time::advance(Duration::from_secs(600)).await;
            for _ in 0..8 {
                tokio::task::yield_now().await;
            }
            assert_eq!(questions.registered.lock().await.len(), 1);
            assert_eq!(questions.abandoned.lock().await.as_slice(), &["q-1"]);
            assert!(questions.canceled.lock().await.is_empty(), "宿主放弃不撤题");
            assert!(questions.stopped.lock().await.is_empty(), "也不停止宿主任务");
            assert!(
                questions.pending.lock().await.contains_key("q-1"),
                "到期同时被宿主放弃：保留卡片等用户作答"
            );
        }
    }

    #[tokio::test]
    async fn ask_manual_wait_cleans_up_on_disconnect_before_timeout() {
        tokio::time::pause();
        let (_listener, questions, client) = start_ask_round_trip(QuestionConfig {
            retry_count: 0,
            auto_select_first_on_timeout: false,
            ..default_config()
        })
        .await;
        wait_for_question_registration(&questions, 1).await;
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(300)).await;
        tokio::task::yield_now().await;
        assert!(questions.pending.lock().await.contains_key("q-1"));
        drop(client);
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        // 宿主放弃这次调用：条目保留，用户仍可作答。
        assert_eq!(questions.abandoned.lock().await.as_slice(), &["q-1"]);
        assert!(questions.pending.lock().await.contains_key("q-1"));
        // 真正的连接拆除仍然清干净（`cancel_questions_by_parent` 由连接清理守卫调用）。
        questions.cancel_questions_by_parent("parent-conn").await;
        assert!(questions.pending.lock().await.is_empty());
    }

    // -- browser tools ------------------------------------------------------

    async fn browser_tokens() -> Arc<TokenRegistry> {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "conn-1".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        tokens
    }

    async fn browser_round_trip(
        listener: Arc<DelegationListener>,
        msg: BrokerMessage,
    ) -> BrokerResponse {
        let (mut client, mut server) = duplex(64 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        resp
    }

    #[tokio::test]
    async fn browser_tabs_and_snapshot_reach_the_browser_with_their_arguments() {
        let browser = Arc::new(StubBrowser::default());
        let listener = make_browser_listener(browser_tokens().await, browser.clone());

        let listed = browser_round_trip(
            listener.clone(),
            BrokerMessage::BrowserTabs(BrokerBrowserTabsRequest { token: "tok".into() }),
        )
        .await;
        assert_eq!(listed.outcome["tabs"][0]["tabId"], "t1");
        assert_eq!(listed.outcome["tabs"][0]["level"], "read");

        let read = browser_round_trip(
            listener,
            BrokerMessage::BrowserSnapshot(BrokerBrowserSnapshotRequest {
                token: "tok".into(),
                tab_id: "t9".into(),
                max_chars: Some(1234),
            }),
        )
        .await;
        // A refusal travels as a value, not as a transport error: the agent
        // has something to do about it.
        assert_eq!(read.outcome["error"], ERROR_GRANT_REQUIRED);
        assert_eq!(read.outcome["tabId"], "t9");
        assert!(read.outcome["note"].as_str().unwrap().contains("t9"));

        assert_eq!(
            browser.calls.lock().await.as_slice(),
            &["list".to_string(), "snapshot t9 Some(1234)".to_string()]
        );
    }

    /// An action reaches the browser with the whole request — token checked,
    /// nothing reinterpreted on the way — and its refusal comes back as a
    /// value the companion can render.
    #[tokio::test]
    async fn an_action_reaches_the_browser_with_its_request() {
        use codeg_protocol::browser::agent::{ActionKind, ActionRequest};
        let browser = Arc::new(StubBrowser::default());
        let listener = make_browser_listener(browser_tokens().await, browser.clone());

        let acted = browser_round_trip(
            listener,
            BrokerMessage::BrowserAct(BrokerBrowserActRequest {
                token: "tok".into(),
                tab_id: "t1".into(),
                request: ActionRequest {
                    generation: "g.4.2".into(),
                    target: Some("e5".into()),
                    action: ActionKind::Type {
                        text: "Ada".into(),
                        submit: true,
                    },
                },
            }),
        )
        .await;
        assert_eq!(
            acted.outcome["error"],
            crate::acp::browser_tools::ERROR_CONTROL_REQUIRED
        );
        assert_eq!(acted.outcome["tabId"], "t1");
        assert_eq!(
            browser.calls.lock().await.as_slice(),
            &[r#"act t1 g.4.2 Object {"kind": String("type"), "text": String("Ada"), "submit": Bool(true)}"#
                .to_string()]
        );
    }

    /// The console and screenshot arms carry their whole request through and
    /// bring a refusal back as a value; an invalid token is turned away before
    /// the browser hears of it, like every other browser arm.
    #[tokio::test]
    async fn console_and_capture_reach_the_browser_and_refuse_a_bad_token() {
        use codeg_protocol::browser::capture::{CaptureFormat, CaptureRequest};
        use codeg_protocol::browser::console::{ConsoleLevel, ConsoleQuery};
        let browser = Arc::new(StubBrowser::default());
        let listener = make_browser_listener(browser_tokens().await, browser.clone());

        let console = browser_round_trip(
            listener.clone(),
            BrokerMessage::BrowserConsole(BrokerBrowserConsoleRequest {
                token: "tok".into(),
                tab_id: "t2".into(),
                query: ConsoleQuery {
                    since: 7,
                    min_level: Some(ConsoleLevel::Warn),
                    limit: Some(20),
                },
            }),
        )
        .await;
        assert_eq!(console.outcome["error"], ERROR_GRANT_REQUIRED);
        assert_eq!(console.outcome["tabId"], "t2");

        let capture = browser_round_trip(
            listener.clone(),
            BrokerMessage::BrowserCapture(BrokerBrowserCaptureRequest {
                token: "tok".into(),
                tab_id: "t2".into(),
                request: CaptureRequest {
                    generation: Some("g.1.1".into()),
                    target: Some("e4".into()),
                    max_width: Some(800),
                    format: CaptureFormat::Jpeg,
                },
            }),
        )
        .await;
        assert_eq!(capture.outcome["error"], ERROR_GRANT_REQUIRED);
        assert_eq!(
            browser.calls.lock().await.as_slice(),
            &[
                "console t2 since=7 min=Some(Warn) limit=Some(20)".to_string(),
                "capture t2 Some((\"g.1.1\", \"e4\")) Some(800) Jpeg".to_string(),
            ]
        );

        browser.calls.lock().await.clear();
        for message in [
            BrokerMessage::BrowserConsole(BrokerBrowserConsoleRequest {
                token: "not-a-token".into(),
                tab_id: "t1".into(),
                query: ConsoleQuery::default(),
            }),
            BrokerMessage::BrowserCapture(BrokerBrowserCaptureRequest {
                token: "not-a-token".into(),
                tab_id: "t1".into(),
                request: CaptureRequest::default(),
            }),
        ] {
            let out = browser_round_trip(listener.clone(), message).await;
            assert_eq!(out.outcome["error"], ERROR_NO_SUCH_TAB);
        }
        assert!(browser.calls.lock().await.is_empty());
    }

    /// A capture the companion could not read back — over the frame cap —
    /// is turned into a refusal it can, at the last step before the frame.
    #[test]
    fn a_capture_over_the_frame_cap_becomes_a_refusal() {
        use codeg_protocol::browser::capture::{CaptureOutcome, CaptureRegion};
        let huge = BrowserCaptureOutcome::image(
            "t1",
            CaptureOutcome {
                mime: "image/png".into(),
                data: "A".repeat(CAPTURE_RESPONSE_MAX_BYTES + 1),
                width: 1,
                height: 1,
                url: "http://x/".into(),
                region: CaptureRegion {
                    x: 0.0,
                    y: 0.0,
                    width: 1.0,
                    height: 1.0,
                },
                clipped: false,
            },
        );
        let response = browser_capture_response(huge).unwrap();
        assert_eq!(response.outcome["error"], crate::acp::browser_tools::ERROR_READ_FAILED);
        assert_eq!(response.outcome["tabId"], "t1");
        assert!(response.outcome.get("capture").is_none());
        assert!(serde_json::to_vec(&response.outcome).unwrap().len() < 4096);

        let small = BrowserCaptureOutcome::image(
            "t1",
            CaptureOutcome {
                mime: "image/png".into(),
                data: "AAAA".into(),
                width: 1,
                height: 1,
                url: "http://x/".into(),
                region: CaptureRegion {
                    x: 0.0,
                    y: 0.0,
                    width: 1.0,
                    height: 1.0,
                },
                clipped: false,
            },
        );
        assert_eq!(browser_capture_response(small).unwrap().outcome["capture"]["data"], "AAAA");
    }

    /// A caller who cannot prove it is a companion is told the same thing a
    /// user with no tabs open would be told, and the browser is never asked.
    /// Anything else would make the refusal codes a way to enumerate someone's
    /// open pages from outside the process.
    #[tokio::test]
    async fn an_invalid_token_learns_nothing_about_the_tabs() {
        let browser = Arc::new(StubBrowser::default());
        let listener = make_browser_listener(browser_tokens().await, browser.clone());

        let listed = browser_round_trip(
            listener.clone(),
            BrokerMessage::BrowserTabs(BrokerBrowserTabsRequest {
                token: "not-a-token".into(),
            }),
        )
        .await;
        assert_eq!(listed.outcome["tabs"].as_array().unwrap().len(), 0);
        assert!(listed.outcome.get("note").is_none());

        let read = browser_round_trip(
            listener,
            BrokerMessage::BrowserSnapshot(BrokerBrowserSnapshotRequest {
                token: "not-a-token".into(),
                tab_id: "t1".into(),
                max_chars: None,
            }),
        )
        .await;
        // `t1` really is open and really is shared — and the answer is the one
        // a nonexistent tab gets.
        assert_eq!(read.outcome["error"], ERROR_NO_SUCH_TAB);
        assert!(browser.calls.lock().await.is_empty());

        let acted = browser_round_trip(
            make_browser_listener(browser_tokens().await, browser.clone()),
            BrokerMessage::BrowserAct(BrokerBrowserActRequest {
                token: "not-a-token".into(),
                tab_id: "t1".into(),
                request: codeg_protocol::browser::agent::ActionRequest {
                    generation: "g".into(),
                    target: Some("e1".into()),
                    action: codeg_protocol::browser::agent::ActionKind::Hover,
                },
            }),
        )
        .await;
        assert_eq!(acted.outcome["error"], ERROR_NO_SUCH_TAB);
        assert!(browser.calls.lock().await.is_empty());
    }

    // -- socket path --------------------------------------------------------

    /// The fallback fires only when it has to. A temp directory short enough
    /// to hold a socket keeps the socket where the user's `TMPDIR` points,
    /// which is every ordinary desktop launch.
    #[cfg(unix)]
    #[test]
    fn a_short_temp_dir_is_used_directly() {
        let path = default_socket_path(Path::new("/tmp"));
        assert_eq!(path.parent(), Some(Path::new("/tmp")));
    }

    /// ...and an over-long one moves to the short directory rather than
    /// composing a path no `connect(2)` could name.
    #[cfg(unix)]
    #[test]
    fn an_over_long_temp_dir_falls_back_to_the_short_socket_dir() {
        let name = format!("codeg-delegation-{}.sock", std::process::id());
        // A macOS `/var/folders/…/T` with a per-session directory nested under
        // it, padded so the composed path lands exactly ONE byte past what
        // `sun_path` can hold. Sized from the cap rather than hard-coded, so it
        // keeps straddling the boundary if either side of it moves. NOT codeg's
        // own `codeg-acp/<pid>-<hex>` nesting: that is refused for its sweep
        // scope as well, and this has to pin the length budget alone.
        let prefix = "/var/folders/hl/";
        let suffix = "/T/agent-tmp/12345-deadbeef";
        let pad = SUN_PATH_CAP - 1 - name.len() - prefix.len() - suffix.len();
        let ambient = PathBuf::from(format!("{prefix}{}{suffix}", "z".repeat(pad)));
        assert_eq!(ambient.as_os_str().len() + 1 + name.len(), SUN_PATH_CAP);
        assert!(!fits_sun_path(&ambient.join(&name)));
        assert!(
            !is_inside_sweep_scope(&ambient.join(&name)),
            "the sweep guard must NOT be what refuses this"
        );

        let path = default_socket_path(&ambient);
        assert_eq!(path.parent(), Some(short_socket_dir().as_path()));
        assert_eq!(path.file_name(), Some(std::ffi::OsStr::new(&name)));
        assert!(
            fits_sun_path(&path),
            "the fallback must fit: {} is {} bytes",
            path.display(),
            path.as_os_str().len()
        );
    }

    /// The second refusal reason, and the one that actually bit (2026-10-15):
    /// a `temp_dir` inside codeg's own scratch namespace. Such a path is
    /// perfectly bindable on length, so only the sweep guard can be what
    /// refuses it — and it must, because a startup sweep deletes the whole
    /// `<pid>-<8 hex>` directory it sits in once the owner is dead, leaving
    /// the listener serving an unlinked vnode while every dial gets `ENOENT`.
    #[cfg(unix)]
    #[test]
    fn a_temp_dir_inside_the_sweep_scope_falls_back_to_the_short_socket_dir() {
        let ambient = short_root().join(format!("{}-deadbeef", std::process::id()));
        assert!(is_inside_sweep_scope(&ambient));
        let composed = ambient.join(format!("codeg-delegation-{}.sock", std::process::id()));
        assert!(
            fits_sun_path(&composed),
            "the length budget must NOT be what refuses this: {}",
            composed.display()
        );

        let path = default_socket_path(&ambient);
        assert_eq!(path.parent(), Some(short_socket_dir().as_path()));
        assert!(
            !is_inside_sweep_scope(&path),
            "the fallback itself must stay out of scope: {}",
            path.display()
        );
    }

    /// ...and so must a launch dir under a root that is NOT among this
    /// process's own sweep roots. Its owner deletes it when that launch ends,
    /// and any codeg whose root it is sweeps it at startup — neither needs to
    /// be this process. Linux's default `/tmp/codeg-acp` is the common shape:
    /// a `TMPDIR` under it pushes this process to the short root instead.
    #[cfg(unix)]
    #[test]
    fn a_launch_dir_under_another_codegs_root_falls_back_too() {
        let resolved_short_root = Path::new("/private").join(
            short_root()
                .strip_prefix("/")
                .expect("the short root is absolute"),
        );
        for ambient in [
            PathBuf::from("/tmp/codeg-acp/4242-deadbeef"),
            PathBuf::from("/srv/elsewhere/codeg-acp/4242-deadbeef"),
            resolved_short_root.join("4242-deadbeef"),
        ] {
            let path = default_socket_path(&ambient);
            assert_eq!(
                path.parent(),
                Some(short_socket_dir().as_path()),
                "{} must not host the socket",
                ambient.display()
            );
        }
    }

    /// ...and a launch dir reached through an alias that hides every root
    /// component — here a symlink; a relative `TMPDIR=.` taken from inside a
    /// launch dir is the same case. The directory behind it is deleted all the
    /// same.
    #[cfg(unix)]
    #[test]
    fn an_alias_into_a_launch_dir_falls_back_too() {
        let holder = tempfile::tempdir_in("/tmp").expect("tempdir");
        let leaf = holder.path().join("codeg-acp").join("4242-deadbeef");
        std::fs::create_dir_all(&leaf).expect("create leaf");
        let alias = holder.path().join("session-tmp");
        std::os::unix::fs::symlink(&leaf, &alias).expect("symlink");

        let path = default_socket_path(&alias);
        assert_eq!(path.parent(), Some(short_socket_dir().as_path()));
    }

    /// Property rather than example: for ANY temp directory, the socket this
    /// picks must sit outside every sweep root — a parent inside one can be
    /// deleted wholesale by a startup sweep while the listener is live, which
    /// is the failure the guard exists to prevent. Every operand is read
    /// through the same helpers production uses, so it holds whether or not
    /// these tests themselves run inside a codeg-managed session.
    #[cfg(unix)]
    #[test]
    fn no_chosen_socket_path_is_ever_inside_the_sweep_scope() {
        for temp_dir in [
            // The ordinary short case, an over-long macOS one, a scratch
            // directory of our own, the ambient scratch root, one under
            // another codeg's root, and TMPDIR.
            PathBuf::from("/tmp"),
            PathBuf::from(format!("/var/folders/hl/{}/T", "z".repeat(30))),
            short_root().join(format!("{}-deadbeef", std::process::id())),
            std::env::temp_dir().join("codeg-acp").join("4242-deadbeef"),
            PathBuf::from("/tmp/codeg-acp/4242-deadbeef"),
            std::env::temp_dir(),
        ] {
            let path = default_socket_path(&temp_dir);
            let parent = path
                .parent()
                .expect("a socket path always names a directory");
            assert!(
                !is_inside_sweep_scope(parent),
                "{} would put the socket inside a sweep root: {}",
                temp_dir.display(),
                path.display()
            );
        }
    }

    /// The STAGED path is measured too, not assumed shorter than the real one.
    ///
    /// `.stg-<pid>-<8 hex>` is shorter than `codeg-delegation-<pid>.sock`, which
    /// is why production never noticed, but it is longer than a short name — so
    /// a short name in a deep directory fits `sun_path` while the path `bind`
    /// actually hands the kernel does not. Refusing both together is what makes
    /// the docstring's "a length limit cannot reject one and admit the other"
    /// true, and with it the case for having no unlink-then-bind fallback.
    ///
    /// Note what this must NOT lean on: the kernel refuses the over-long staged
    /// path by itself, with the same `InvalidInput` kind. Asserting only that
    /// `bind` errs would pass with the staged check deleted (verified by
    /// mutation). The discriminating observable is that NOTHING is touched —
    /// the un-created parent directory stays un-created.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_staged_path_too_long_for_sun_path_is_refused_too() {
        let holder = tempfile::tempdir_in("/tmp").unwrap();
        // Deep enough that `a.sock` still fits and `.stg-…` cannot. Left
        // UNCREATED on purpose — see above.
        let pad = SUN_PATH_CAP - 8 - holder.path().as_os_str().len() - 1;
        let dir = holder.path().join("x".repeat(pad));
        let socket = dir.join("a.sock");
        assert!(
            fits_sun_path(&socket),
            "the real path must fit, or this tests the wrong check"
        );
        assert!(!fits_sun_path(&DelegationListener::staging_socket_path(&socket)));

        let err = DelegationListener::bind(&socket).await.unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
        assert!(
            err.to_string().contains("AF_UNIX"),
            "refused by us, not by the kernel after the fact: {err}"
        );
        assert!(
            !dir.exists(),
            "bind touched the filesystem before refusing: {} was created",
            dir.display()
        );
        assert!(!socket.exists());
    }

    /// The end-to-end claim, asserted against the KERNEL rather than against
    /// [`fits_sun_path`]'s own opinion of itself: what broke was a socket that
    /// could not be DIALED, so drive the whole path — choose, bind, connect.
    ///
    /// The ambient directory handed in here does not exist. That is deliberate:
    /// the fallback must not need it to.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_chosen_socket_path_can_actually_be_bound_and_dialed() {
        let ambient = PathBuf::from(format!(
            "/var/folders/hl/{}/T/codeg-acp/12345-deadbeef",
            "z".repeat(60)
        ));
        let path = default_socket_path(&ambient);

        let bound = DelegationListener::bind(&path).await.expect("bind");
        // No `accept` needed: a connect lands in the listener's backlog.
        let dialed = tokio::net::UnixStream::connect(&path).await;
        drop(bound);
        let _ = std::fs::remove_file(&path);

        assert!(
            dialed.is_ok(),
            "nothing could dial {} ({} bytes): {:?}",
            path.display(),
            path.as_os_str().len(),
            dialed.err()
        );
    }

    // ── computer use ───────────────────────────────────────────────────────

    #[derive(Default)]
    struct StubComputer {
        calls: tokio::sync::Mutex<Vec<String>>,
        share_waiting: tokio::sync::Notify,
        batch_started: tokio::sync::Notify,
        batch_finish: tokio::sync::Notify,
    }

    #[async_trait]
    impl ComputerToolAccess for StubComputer {
        async fn request_window_sharing(
            &self,
            target_ids: Vec<String>,
            level: crate::computer::agent::GrantLevel,
        ) -> ComputerShareOutcome {
            self.calls
                .lock()
                .await
                .push(format!("share {target_ids:?} {level:?}"));
            if target_ids == ["w99"] {
                self.share_waiting.notify_one();
                std::future::pending::<()>().await;
            }
            ComputerShareOutcome {
                granted: target_ids.into_iter().take(1).collect(),
                ..Default::default()
            }
        }

        async fn list_apps(&self) -> ComputerAppsOutcome {
            self.calls.lock().await.push("apps".into());
            ComputerAppsOutcome::default()
        }
        async fn list_windows(&self, pid: Option<u32>) -> ComputerWindowsOutcome {
            self.calls.lock().await.push(format!("windows {pid:?}"));
            ComputerWindowsOutcome::default()
        }
        async fn capture(&self, target_id: &str, max: Option<u32>) -> ComputerCaptureOutcome {
            self.calls
                .lock()
                .await
                .push(format!("capture {target_id} {max:?}"));
            ComputerCaptureOutcome::refused(
                target_id,
                crate::acp::computer_tools::ERROR_GRANT_REQUIRED,
                crate::acp::computer_tools::grant_required_note(target_id),
            )
        }
        async fn snapshot(
            &self,
            target_id: &str,
            request: crate::acp::computer_tools::SnapshotRequest,
        ) -> ComputerSnapshotOutcome {
            self.calls
                .lock()
                .await
                .push(format!("snapshot {target_id} {:?}", request.max_chars));
            if target_id == "w8" {
                return ComputerSnapshotOutcome::tree(
                    target_id,
                    crate::computer::types::WindowSnapshot {
                        target_id: target_id.into(),
                        generation: "1.2".into(),
                        title: None,
                        window_bounds: None,
                        tree: String::new(),
                        element_count: 0,
                        truncated: false,
                        degraded: None,
                    },
                );
            }
            ComputerSnapshotOutcome::refused(
                target_id,
                crate::acp::computer_tools::ERROR_GRANT_REQUIRED,
                "stub",
            )
        }
        async fn verify(
            &self,
            target_id: &str,
            request: crate::computer::types::VerifyRequest,
        ) -> ComputerVerifyOutcome {
            self.calls
                .lock()
                .await
                .push(format!("verify {target_id} {}", request.expect.len()));
            ComputerVerifyOutcome::refused(
                target_id,
                crate::acp::computer_tools::ERROR_GRANT_REQUIRED,
                "stub",
            )
        }
        async fn act(
            &self,
            target_id: &str,
            request: crate::computer::types::ComputerActRequest,
            delivery: Option<crate::computer::types::ActDelivery>,
        ) -> ComputerActOutcome {
            let kind = serde_json::to_value(&request).unwrap()["kind"].clone();
            self.calls.lock().await.push(format!(
                "act {target_id} {} {delivery:?}",
                kind.as_str().unwrap_or("?")
            ));
            ComputerActOutcome::refused(
                target_id,
                crate::acp::computer_tools::ERROR_CONTROL_REQUIRED,
                "stub",
            )
        }

        async fn batch(
            &self,
            target_id: &str,
            request: crate::acp::computer_tools::ComputerBatchRequest,
        ) -> ComputerBatchOutcome {
            self.calls.lock().await.push(format!(
                "batch {target_id} {} {:?} {}",
                request.actions.len(),
                request.delivery,
                request.return_state
            ));
            if target_id == "w8" {
                self.batch_started.notify_one();
                self.batch_finish.notified().await;
            }
            ComputerBatchOutcome::refused(target_id, ERROR_UNAVAILABLE, "stub")
        }

        async fn launch_app(
            &self,
            name: Option<String>,
            key: Option<String>,
        ) -> crate::acp::computer_tools::ComputerLaunchOutcome {
            self.calls
                .lock()
                .await
                .push(format!("launch {name:?} {key:?}"));
            crate::acp::computer_tools::ComputerLaunchOutcome::refused(
                crate::acp::computer_tools::ERROR_UNAVAILABLE,
                "stub",
            )
        }

        async fn clipboard(
            &self,
            op: crate::acp::computer_tools::ClipboardOp,
        ) -> crate::acp::computer_tools::ComputerClipboardOutcome {
            self.calls.lock().await.push(format!("clipboard {op:?}"));
            crate::acp::computer_tools::ComputerClipboardOutcome::refused(
                crate::acp::computer_tools::ERROR_UNAVAILABLE,
                "stub",
            )
        }
    }

    fn make_computer_listener(
        tokens: Arc<TokenRegistry>,
        computer: Arc<dyn ComputerToolAccess>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            QuestionRuntimeConfig::new(),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            computer,
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    #[tokio::test]
    async fn computer_share_listener_checks_token_device_mode_and_scope() {
        use crate::computer::agent::GrantLevel;
        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(browser_tokens().await, computer.clone());
        let request = |token: &str, targets: &[&str], level| {
            BrokerMessage::ComputerShare(BrokerComputerShareRequest {
                token: token.into(),
                target_ids: targets.iter().map(|id| (*id).to_string()).collect(),
                level,
            })
        };
        let check = |msg| browser_round_trip(listener.clone(), msg);
        let refused = check(request("forged", &["w1"], GrantLevel::Read)).await;
        assert_eq!(refused.outcome["error"], ERROR_UNAVAILABLE);
        assert_eq!(refused.outcome["granted"], serde_json::json!([]));
        for msg in [
            request("tok", &["a1"], GrantLevel::Control),
            request("tok", &["w1", "w1"], GrantLevel::Control),
            request("tok", &["w1"], GrantLevel::None),
        ] {
            let invalid = check(msg).await;
            let expected = if cfg!(feature = "tauri-runtime") {
                "computer_invalid_request"
            } else {
                ERROR_UNAVAILABLE
            };
            assert_eq!(invalid.outcome["error"], expected);
        }
        assert!(computer.calls.lock().await.is_empty());
        let valid = check(request("tok", &["w1", "w2"], GrantLevel::Control)).await;
        if cfg!(feature = "tauri-runtime") {
            assert_eq!(valid.outcome["granted"], serde_json::json!(["w1"]));
            assert_eq!(
                computer.calls.lock().await.as_slice(),
                &["share [\"w1\", \"w2\"] Control"]
            );
        } else {
            assert_eq!(valid.outcome["error"], ERROR_UNAVAILABLE);
            assert!(computer.calls.lock().await.is_empty());
        }
    }

    #[cfg(feature = "tauri-runtime")]
    #[tokio::test]
    async fn computer_share_pending_wait_ends_when_the_socket_closes() {
        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(browser_tokens().await, computer.clone());
        let (mut client, mut server) = tokio::io::duplex(4096);
        let serving = tokio::spawn(async move { listener.serve_one(&mut server).await });
        let req = BrokerMessage::ComputerShare(BrokerComputerShareRequest {
            token: "tok".into(),
            target_ids: vec!["w99".into()],
            level: crate::computer::agent::GrantLevel::Read,
        });
        write_frame(&mut client, &req).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), computer.share_waiting.notified())
            .await
            .unwrap();
        drop(client);
        tokio::time::timeout(Duration::from_secs(2), serving)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

    fn lease_snapshot(token: &str) -> BrokerMessage {
        BrokerMessage::ComputerSnapshot(BrokerComputerSnapshotRequest {
            token: token.into(),
            target_id: "w8".into(),
            request: Default::default(),
        })
    }

    fn lease_act(token: &str) -> BrokerMessage {
        BrokerMessage::ComputerAct(BrokerComputerActRequest {
            token: token.into(),
            target_id: "w9".into(),
            request: crate::computer::types::ComputerActRequest::Restore,
            delivery: None,
        })
    }

    async fn lease_tokens() -> Arc<TokenRegistry> {
        let tokens = browser_tokens().await;
        tokens
            .register(
                "other".into(),
                TokenEntry {
                    parent_connection_id: "conn-2".into(),
                    working_dir: PathBuf::from("/tmp"),
                    agent_hosts_tools: false,
                },
            )
            .await;
        tokens
    }

    #[tokio::test(start_paused = true)]
    async fn computer_lease_observation_blocks_other_sessions_until_idle() {
        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(lease_tokens().await, computer.clone());
        let observe = browser_round_trip(listener.clone(), lease_snapshot("tok")).await;
        assert_eq!(observe.outcome["snapshot"]["generation"], "1.2");
        let blocked = browser_round_trip(listener.clone(), lease_act("other")).await;
        assert_eq!(blocked.outcome["error"], "computer_busy");
        let owner = browser_round_trip(listener.clone(), lease_act("tok")).await;
        assert_eq!(owner.outcome["error"], "computer_control_required");
        assert_eq!(computer.calls.lock().await.len(), 2);

        tokio::time::advance(Duration::from_secs(8)).await;
        let after_idle = browser_round_trip(listener, lease_act("other")).await;
        assert_eq!(after_idle.outcome["error"], "computer_control_required");
        assert_eq!(computer.calls.lock().await.len(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn computer_lease_has_a_hard_deadline_and_releases_revoked_owner() {
        let tokens = lease_tokens().await;
        let listener = make_computer_listener(tokens.clone(), Arc::new(StubComputer::default()));
        for _ in 0..5 {
            let observe = browser_round_trip(listener.clone(), lease_snapshot("tok")).await;
            assert_eq!(observe.outcome["snapshot"]["generation"], "1.2");
            tokio::time::advance(Duration::from_secs(6)).await;
        }
        let observe = browser_round_trip(listener.clone(), lease_snapshot("other")).await;
        assert_eq!(observe.outcome["snapshot"]["generation"], "1.2");
        tokens.revoke_by_parent("conn-2").await;
        let revoked = browser_round_trip(listener.clone(), lease_act("other")).await;
        assert_eq!(revoked.outcome["error"], ERROR_NO_SUCH_TARGET);
        let released = browser_round_trip(listener, lease_act("tok")).await;
        assert_eq!(released.outcome["error"], "computer_control_required");
    }

    #[tokio::test]
    async fn computer_lease_disconnected_batch_settles_without_dispatching_waiters() {
        let computer = Arc::new(StubComputer::default());
        let tokens = lease_tokens().await;
        let listener = make_computer_listener(tokens.clone(), computer.clone());
        let observe = browser_round_trip(listener.clone(), lease_snapshot("tok")).await;
        assert_eq!(observe.outcome["snapshot"]["generation"], "1.2");

        let request: BrokerMessage = serde_json::from_value(serde_json::json!({
            "kind": "computer_batch", "token": "tok", "target_id": "w8",
            "request": {"actions": [
                {"kind": "key", "chord": {"key": "tab"}, "repeat": 1}
            ]}
        }))
        .unwrap();
        let (mut client, mut server) = duplex(4096);
        let serving = {
            let listener = listener.clone();
            tokio::spawn(async move { listener.serve_one(&mut server).await })
        };
        write_frame(&mut client, &request).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), computer.batch_started.notified())
            .await
            .unwrap();

        drop(client);
        for token in ["tok", "other"] {
            let busy = browser_round_trip(listener.clone(), lease_act(token)).await;
            assert_eq!(busy.outcome["error"], "computer_busy");
        }
        assert_eq!(computer.calls.lock().await.len(), 2);
        computer.batch_finish.notify_one();
        let disconnect = tokio::time::timeout(Duration::from_secs(2), serving)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(disconnect.unwrap_err().kind(), std::io::ErrorKind::BrokenPipe);
        let released = browser_round_trip(listener, lease_act("other")).await;
        assert_eq!(released.outcome["error"], "computer_control_required");
        assert_eq!(computer.calls.lock().await.len(), 3);
    }

    #[tokio::test]
    async fn computer_batch_checks_token_and_scope_before_access() {
        use crate::acp::computer_tools::ComputerBatchRequest;
        use crate::computer::types::{ActDelivery, ComputerActRequest};

        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(browser_tokens().await, computer.clone());
        let batch = |token: &str, target_id: &str, actions| {
            BrokerMessage::ComputerBatch(BrokerComputerBatchRequest {
                token: token.into(),
                target_id: target_id.into(),
                request: ComputerBatchRequest {
                    actions,
                    delivery: Some(ActDelivery::Background),
                    return_state: true,
                },
            })
        };
        let actions = serde_json::from_value::<Vec<ComputerActRequest>>(serde_json::json!([
            {"kind": "key", "chord": {"key": "tab"}, "repeat": 1}
        ])).unwrap();
        for (message, error) in [
            (batch("forged", "w7", actions.clone()), ERROR_NO_SUCH_TARGET),
            (batch("tok", "d1", actions.clone()), "computer_invalid_batch"),
            (batch("tok", "w7", vec![ComputerActRequest::Restore]), "computer_invalid_batch"),
        ] {
            let response = browser_round_trip(listener.clone(), message).await;
            assert_eq!(response.outcome["error"], error);
            assert_eq!(response.outcome["results"], serde_json::json!([]));
        }
        assert!(computer.calls.lock().await.is_empty());
        let response = browser_round_trip(listener, batch("tok", "w7", actions)).await;
        assert_eq!(response.outcome["error"], ERROR_UNAVAILABLE);
        assert_eq!(*computer.calls.lock().await, ["batch w7 1 Some(Background) true"]);
    }

    #[tokio::test]
    async fn computer_batch_preflight_rejects_the_entire_batch_before_access() {
        use serde_json::json;

        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(browser_tokens().await, computer.clone());
        let target = json!({"generation": "3.8", "ref": 15});
        let request = |last| json!({
            "kind": "computer_batch", "token": "tok", "target_id": "w7",
            "request": {"actions": [
                {"kind": "setValue", "target": target, "value": "example"},
                last
            ]}
        });
        for last in [
            json!({"kind": "click", "target": {"kind": "element", "at": target}, "count": 2, "modifiers": {"shift": true}}),
            json!({"kind": "scroll", "direction": "down", "amount": 0}),
        ] {
            let message = serde_json::from_value(request(last)).unwrap();
            let response = browser_round_trip(listener.clone(), message).await;
            assert_eq!(response.outcome["error"], "computer_invalid_batch");
            assert_eq!(response.outcome["results"], json!([]));
        }

        let (mut client, mut server) = duplex(64 * 1024);
        write_frame(
            &mut client,
            &request(json!({
                "kind": "key", "chord": {"key": "tab", "modifiers": {"shfit": true}}, "repeat": 1
            })),
        )
        .await
        .unwrap();
        let error = listener.serve_one(&mut server).await.unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert!(error.to_string().contains("shfit"));
        assert!(computer.calls.lock().await.is_empty());
    }

    /// With a valid token every computer message reaches the access impl with
    /// its arguments intact, and a refusal comes back as a value.
    #[tokio::test]
    async fn computer_messages_reach_the_desktop_with_their_arguments() {
        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(browser_tokens().await, computer.clone());
        let token = || "tok".to_string();

        browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerApps(BrokerComputerAppsRequest { token: token() }),
        )
        .await;
        browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerWindows(BrokerComputerWindowsRequest {
                token: token(),
                pid: Some(42),
            }),
        )
        .await;
        let captured = browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerCapture(BrokerComputerCaptureRequest {
                token: token(),
                target_id: "w7".into(),
                max_dimension: Some(800),
            }),
        )
        .await;
        assert_eq!(captured.outcome["error"], "computer_grant_required");
        assert_eq!(captured.outcome["targetId"], "w7");
        browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerSnapshot(BrokerComputerSnapshotRequest {
                token: token(),
                target_id: "w7".into(),
                request: crate::acp::computer_tools::SnapshotRequest {
                    max_chars: Some(0),
                    ..Default::default()
                },
            }),
        )
        .await;
        browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerVerify(BrokerComputerVerifyRequest {
                token: token(),
                target_id: "w7".into(),
                request: crate::computer::types::VerifyRequest {
                    expect: vec![Default::default()],
                    ..Default::default()
                },
            }),
        )
        .await;
        let acted = browser_round_trip(
            listener,
            BrokerMessage::ComputerAct(BrokerComputerActRequest {
                token: token(),
                target_id: "w7".into(),
                request: crate::computer::types::ComputerActRequest::SetValue {
                    target: crate::computer::types::ElementTarget {
                        generation: "1.2".into(),
                        index: 4,
                    },
                    value: "x".into(),
                },
                // Passed on as asked; whether it may be is the service's call.
                delivery: Some(crate::computer::types::ActDelivery::Foreground),
            }),
        )
        .await;
        assert_eq!(acted.outcome["error"], "computer_control_required");
        assert_eq!(
            computer.calls.lock().await.as_slice(),
            &[
                "apps".to_string(),
                "windows Some(42)".to_string(),
                "capture w7 Some(800)".to_string(),
                "snapshot w7 Some(0)".to_string(),
                "verify w7 1".to_string(),
                "act w7 setValue Some(Foreground)".to_string(),
            ]
        );
    }

    /// A caller without a valid token learns nothing: the listings are empty,
    /// every window is "no such window", and the desktop is never asked.
    #[tokio::test]
    async fn an_invalid_token_learns_nothing_about_the_desktop() {
        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(browser_tokens().await, computer.clone());

        let apps = browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerApps(BrokerComputerAppsRequest {
                token: "forged".into(),
            }),
        )
        .await;
        assert_eq!(apps.outcome["apps"], serde_json::json!([]));
        assert!(apps.outcome.get("error").is_none());

        let read = browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerCapture(BrokerComputerCaptureRequest {
                token: "forged".into(),
                target_id: "w1".into(),
                max_dimension: None,
            }),
        )
        .await;
        assert_eq!(read.outcome["error"], "computer_no_such_target");
        let act = browser_round_trip(
            listener,
            BrokerMessage::ComputerAct(BrokerComputerActRequest {
                token: "forged".into(),
                target_id: "w1".into(),
                request: crate::computer::types::ComputerActRequest::Key {
                    target: None,
                    chord: crate::computer::keys::Chord {
                        key: crate::computer::keys::Key::Return,
                        modifiers: Default::default(),
                    },
                    repeat: 1,
                },
                delivery: None,
            }),
        )
        .await;
        assert_eq!(act.outcome["error"], "computer_no_such_target");
        assert!(computer.calls.lock().await.is_empty());
    }
    // ── Assistants ──────────────────────────────────────────────────────────

    /// In-memory assistants: only those listed are usable, the way the
    /// database lookup leaves deleted / hidden ones out.
    struct StubAssistants(Vec<crate::acp::delegation::assistants::DelegatableAssistant>);

    #[async_trait]
    impl crate::acp::delegation::assistants::AssistantLookup for StubAssistants {
        async fn by_uid(
            &self,
            uid: &str,
        ) -> Option<crate::acp::delegation::assistants::DelegatableAssistant> {
            self.0.iter().find(|a| a.uid == uid).cloned()
        }
        async fn by_legacy_id(
            &self,
            legacy_id: i32,
        ) -> Option<crate::acp::delegation::assistants::DelegatableAssistant> {
            self.0.iter().find(|a| a.legacy_id == Some(legacy_id)).cloned()
        }
        async fn roster(&self) -> Vec<crate::acp::delegation::assistants::DelegatableAssistant> {
            self.0.clone()
        }
    }

    /// Assistant row `id` (uid `u-<id>`), converted from the collaboration
    /// settings' assistant `legacy_id` when given.
    fn assistant_info(
        id: i32,
        name: &str,
        legacy_id: Option<i32>,
    ) -> crate::acp::delegation::assistants::DelegatableAssistant {
        crate::acp::delegation::assistants::DelegatableAssistant {
            id,
            uid: format!("u-{id}"),
            name: name.into(),
            persona: format!("{name} description"),
            agent_type: AgentType::Codex,
            agent_instance: None,
            agent_options: crate::acp::delegation::types::AgentDelegationDefaults {
                mode_id: None,
                config_values: [("model".to_string(), "gpt-5.5".to_string())].into(),
            },
            instructions: "Cite line numbers.".into(),
            avatar: crate::models::personal_agent_bots::BotAvatar::default_for("u"),
            legacy_id,
        }
    }

    async fn assistant_listener(
        mock: Arc<MockSpawner>,
    ) -> (Arc<DelegationListener>, Arc<TokenRegistry>) {
        let broker = Arc::new(
            DelegationBroker::new(
                mock as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_assistants(Arc::new(StubAssistants(vec![
                assistant_info(7, "Reviewer", Some(3)),
                assistant_info(8, "Writer", None),
            ]))),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        (make_listener(broker, tokens.clone(), Some(1)), tokens)
    }

    async fn serve(listener: Arc<DelegationListener>, msg: BrokerMessage) -> Value {
        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        resp.outcome
    }

    fn call(input: Value) -> BrokerMessage {
        BrokerMessage::Call(BrokerRequest {
            token: "tok".into(),
            parent_connection_id: "parent-conn".into(),
            parent_tool_use_id: "pt-1".into(),
            external_handle: None,
            input,
        })
    }

    #[tokio::test]
    async fn an_assistant_call_runs_on_the_assistants_agent_and_options() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-1".into())).await;
        mock.queue_send(Ok(42)).await;
        let (listener, _tokens) = assistant_listener(mock.clone()).await;
        // `agent_type` is ignored once an old link's `assistant_id` is given
        // — even a bogus one, and even with the id as a string: it is the
        // assistant converted from it, named by its uid (never its row id,
        // which a caller could not pass back).
        let ack = serve(
            listener,
            call(json!({"assistant_id": "3", "agent_type": "not-an-agent", "task": "review"})),
        )
        .await;
        assert_eq!(ack["status"], "running");
        assert_eq!(ack["agent_type"], "codex");
        assert_eq!(ack["bot"], "u-7");
        assert!(ack.get("assistant_id").is_none(), "{ack}");
        assert_eq!(ack["assistant_name"], "Reviewer");
        let spawn = mock.spawn_args.lock().await[0].clone();
        assert_eq!(spawn.agent_type, AgentType::Codex);
        assert_eq!(
            spawn.preferred_config_values.get("model").map(String::as_str),
            Some("gpt-5.5")
        );
        let send = mock.send_args.lock().await[0].clone();
        assert!(send.brief.unwrap().contains("Cite line numbers."));
    }

    #[tokio::test]
    async fn a_call_by_uid_runs_as_that_assistant_whatever_else_it_names() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-1".into())).await;
        mock.queue_send(Ok(42)).await;
        let (listener, _tokens) = assistant_listener(mock.clone()).await;
        let ack = serve(
            listener,
            call(json!({"bot": "u-8", "assistant_id": 3, "agent_type": "claude_code", "task": "write"})),
        )
        .await;
        assert_eq!(ack["status"], "running", "{ack}");
        assert_eq!(ack["bot"], "u-8");
        assert_eq!(ack["assistant_name"], "Writer");
        assert_eq!(mock.spawn_args.lock().await[0].agent_type, AgentType::Codex);
    }

    /// Refuses the listed agent instances, the way the database lookup does
    /// one switched off in settings.
    struct RefusedInstances(Vec<&'static str>);

    #[async_trait]
    impl crate::acp::delegation::broker::ChildStatusLookup for RefusedInstances {
        async fn find_by_call_id(
            &self,
            _call_id: &str,
        ) -> Option<crate::acp::delegation::broker::ChildStatusRecord> {
            None
        }
        async fn instance_refusal(
            &self,
            instance: &codeg_protocol::agent::AgentInstanceId,
        ) -> Option<String> {
            let raw = instance.to_string();
            self.0
                .contains(&raw.as_str())
                .then(|| format!("the account {raw} is disabled in settings"))
        }
    }

    /// [`assistant_listener`]'s two assistants, their work on the added
    /// account `codex@x`, with the `refused` instances switched off.
    async fn instance_assistant_listener(
        mock: Arc<MockSpawner>,
        refused: Vec<&'static str>,
    ) -> Arc<DelegationListener> {
        let on_x = |mut a: crate::acp::delegation::assistants::DelegatableAssistant| {
            a.agent_instance = Some("codex@x".parse().expect("a valid id"));
            a
        };
        let broker = Arc::new(
            DelegationBroker::new(
                mock as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_assistants(Arc::new(StubAssistants(vec![
                on_x(assistant_info(7, "Reviewer", Some(3))),
                on_x(assistant_info(8, "Writer", None)),
            ])))
            .with_status_lookup(Arc::new(RefusedInstances(refused))
                as Arc<dyn crate::acp::delegation::broker::ChildStatusLookup>),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        make_listener(broker, tokens, Some(1))
    }

    /// By uid and by an old link's `assistant_id` alike, an assistant's child
    /// runs on the account its work runs on, and its row is written there.
    #[tokio::test]
    async fn an_assistant_call_runs_on_the_instance_its_work_runs_on() {
        for input in [
            json!({"bot": "u-8", "task": "write"}),
            json!({"assistant_id": 3, "task": "review"}),
        ] {
            let mock = Arc::new(MockSpawner::new());
            mock.queue_spawn(Ok("child-1".into())).await;
            mock.queue_send(Ok(42)).await;
            let listener = instance_assistant_listener(mock.clone(), Vec::new()).await;
            let ack = serve(listener, call(input.clone())).await;
            assert_eq!(ack["status"], "running", "{input}: {ack}");
            let spawn = mock.spawn_args.lock().await[0].clone();
            assert_eq!(spawn.agent_type, AgentType::Codex, "{input}");
            assert_eq!(spawn.agent_instance.to_string(), "codex@x", "{input}");
            let send = mock.send_args.lock().await[0].clone();
            assert_eq!(
                send.link.agent_instance.map(|id| id.to_string()).as_deref(),
                Some("codex@x"),
                "{input}"
            );
        }
    }

    /// An assistant whose work's account is switched off is refused — by
    /// uid and by an old link alike — before anything spawns, never run on
    /// the agent's default account instead.
    #[tokio::test]
    async fn an_assistant_on_a_switched_off_account_is_refused_in_both_forms() {
        for input in [
            json!({"bot": "u-8", "task": "write"}),
            json!({"assistant_id": 3, "task": "review"}),
        ] {
            let mock = Arc::new(MockSpawner::new());
            let listener = instance_assistant_listener(mock.clone(), vec!["codex@x"]).await;
            let refusal = serve(listener, call(input.clone())).await;
            assert_eq!(refusal["status"], "failed", "{input}: {refusal}");
            assert_eq!(refusal["error_code"], "spawn_failed", "{input}");
            let message = refusal["message"].as_str().unwrap();
            assert!(
                message.contains("codex@x") && message.contains("disabled"),
                "{input}: {message}"
            );
            assert!(mock.spawn_args.lock().await.is_empty(), "{input}: nothing spawned");
            assert!(mock.send_args.lock().await.is_empty(), "{input}: no child row");
        }
    }

    #[tokio::test]
    async fn an_unusable_assistant_is_refused_with_the_usable_roster() {
        let mock = Arc::new(MockSpawner::new());
        let (listener, _tokens) = assistant_listener(mock.clone()).await;
        let refusal = serve(listener.clone(), call(json!({"assistant_id": 9, "task": "x"}))).await;
        assert_eq!(refusal["status"], "failed");
        assert_eq!(refusal["error_code"], "assistant_not_found");
        let message = refusal["message"].as_str().unwrap();
        assert!(message.contains("No usable assistant 9"));
        assert!(message.contains("u-7: Reviewer [Codex CLI]"));
        assert!(message.contains("Do not delegate this to another agent instead"));

        // A uid that is none — or not one at all — likewise, never run on the
        // `agent_type` beside it.
        for bot in [json!("u-99"), json!("Not A Uid"), json!(5)] {
            let refusal = serve(
                listener.clone(),
                call(json!({"bot": bot, "agent_type": "codex", "task": "x"})),
            )
            .await;
            assert_eq!(refusal["error_code"], "assistant_not_found", "{bot}");
        }

        // An id that is not one at all is refused the same way — never run on
        // the `agent_type` the call also carried.
        let refusal = serve(
            listener.clone(),
            call(json!({"assistant_id": "three", "agent_type": "codex", "task": "x"})),
        )
        .await;
        assert_eq!(refusal["error_code"], "assistant_not_found");
        assert!(mock.spawn_args.lock().await.is_empty(), "nothing was spawned");

        let missing = serve(listener, call(json!({"task": "x"}))).await;
        assert_eq!(missing["error_code"], "invalid_agent_type");
        assert!(missing["message"].as_str().unwrap().contains("bot"));
    }

    #[tokio::test]
    async fn ping_announces_listener_capabilities() {
        let (listener, _tokens) = assistant_listener(Arc::new(MockSpawner::new())).await;
        let pong = serve(listener, BrokerMessage::Ping).await;
        assert_eq!(
            pong,
            json!({
                "ok": true,
                "assistants": true,
                "bots": true,
                "remote_delegation": true,
                "computer_window_sharing": cfg!(feature = "tauri-runtime"),
            })
        );
    }

    #[tokio::test]
    async fn remote_mixed_targets_never_resolve_or_spawn_a_local_assistant() {
        let mock = Arc::new(MockSpawner::new());
        let (listener, _) = assistant_listener(mock.clone()).await;
        for (key, value) in [
            ("assistant_id", json!(3)),
            ("assistant_id", Value::Null),
            ("agent_type", json!("codex")),
            ("agent_type", Value::Null),
        ] {
            let mut input = json!({
                "remote_connection_id": 2,
                "remote_folder_id": 7,
                "remote_assistant_id": 3,
                "task": "review",
            });
            input[key] = value;
            let report = serve(listener.clone(), call(input)).await;
            assert_eq!(report["status"], "failed");
            assert_eq!(report["error_code"], "mixed_local_remote_target");
            assert!(report.get("assistant_id").is_none());
        }
        assert!(mock.spawn_args.lock().await.is_empty());
    }

    #[tokio::test]
    async fn the_roster_is_served_to_a_known_companion_only() {
        let (listener, _tokens) = assistant_listener(Arc::new(MockSpawner::new())).await;
        let roster = serve(
            listener.clone(),
            BrokerMessage::ListAssistants(BrokerListAssistantsRequest {
                token: "tok".into(),
                bots: true,
            }),
        )
        .await;
        assert_eq!(
            roster,
            json!({"assistants": [{
                "id": 3,
                "uid": "u-7",
                "name": "Reviewer",
                "description": "Reviewer description",
                "agent_type": "codex"
            }, {
                "id": 0,
                "uid": "u-8",
                "name": "Writer",
                "description": "Writer description",
                "agent_type": "codex"
            }]})
        );
        // A companion from before uids is sent only those it can name, by
        // the id it knows them by.
        let old = serve(
            listener.clone(),
            BrokerMessage::ListAssistants(BrokerListAssistantsRequest {
                token: "tok".into(),
                bots: false,
            }),
        )
        .await;
        assert_eq!(old["assistants"].as_array().unwrap().len(), 1);
        assert_eq!(old["assistants"][0]["id"], 3);
        // A bad token still gets an answer — never a dropped connection, which
        // a companion could mistake for a listener that predates the message.
        let refused = serve(
            listener,
            BrokerMessage::ListAssistants(BrokerListAssistantsRequest {
                token: "nope".into(),
                bots: true,
            }),
        )
        .await;
        assert_eq!(refused["assistants"], json!([]));
        assert_eq!(refused["error"], "invalid token");
    }

    /// Records what reaches the result-tool access, and answers as a run's
    /// schema would.
    struct StubResults {
        schema: Value,
        seen: std::sync::Mutex<Vec<(String, Value)>>,
    }

    #[async_trait]
    impl crate::acp::result_tool::ResultToolAccess for StubResults {
        async fn schema(&self, parent_connection_id: &str) -> Option<Value> {
            (parent_connection_id == "parent-conn").then(|| self.schema.clone())
        }

        async fn submit(
            &self,
            parent_connection_id: &str,
            result: Value,
        ) -> crate::cli_run::output_schema::SubmitOutcome {
            self.seen
                .lock()
                .unwrap()
                .push((parent_connection_id.to_string(), result.clone()));
            crate::cli_run::OutputSchema::compile(self.schema.clone())
                .unwrap()
                .submit(result)
        }
    }

    /// The schema and each result are the caller's own connection's, by its
    /// token; a token that is not one is told nothing and changes nothing.
    #[tokio::test]
    async fn result_messages_reach_the_callers_connection_by_its_token() {
        let schema = serde_json::json!({"type": "object", "required": ["verdict"]});
        let results = Arc::new(StubResults {
            schema: schema.clone(),
            seen: Default::default(),
        });
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                },
            )
            .await;
        let listener = DelegationListener::new(
            broker,
            tokens,
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            QuestionRuntimeConfig::new(),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            results.clone(),
        );
        let ask = |token: &str| {
            BrokerMessage::ResultSchema(BrokerResultSchemaRequest {
                token: token.into(),
            })
        };
        let hand_in = |token: &str, result: Value| {
            BrokerMessage::SubmitResult(BrokerSubmitResultRequest {
                token: token.into(),
                result,
            })
        };
        assert_eq!(serve(listener.clone(), ask("tok")).await["schema"], schema);
        assert!(serve(listener.clone(), ask("nope")).await["schema"].is_null());

        let refused = serve(listener.clone(), hand_in("tok", serde_json::json!({}))).await;
        assert_eq!(refused["accepted"], false);
        assert!(refused["errors"][0].as_str().unwrap().contains("verdict"));
        let accepted = serve(
            listener.clone(),
            hand_in("tok", serde_json::json!({"verdict": "pass"})),
        )
        .await;
        assert_eq!(accepted["accepted"], true);
        let stranger = serve(
            listener.clone(),
            hand_in("nope", serde_json::json!({"verdict": "pass"})),
        )
        .await;
        assert_eq!(stranger["accepted"], false);
        assert_eq!(
            results.seen.lock().unwrap().len(),
            2,
            "an unknown token reaches nothing"
        );
        assert!(results
            .seen
            .lock()
            .unwrap()
            .iter()
            .all(|(conn, _)| conn == "parent-conn"));
    }
}
