//! Background work a session left running: whether the idle sweeps must
//! spare it, and how long a silent report is believed.

use chrono::{DateTime, Utc};

use super::{is_remote_terminal_status, remote_delegation_status, ActiveDelegationState, SessionState, MAX_ACTIVE_REMOTE_DELEGATIONS};
use crate::acp::types::{async_task_kind, async_task_state_is_terminal};
use crate::models::BackgroundWork;
use codeg_protocol::agent::BackgroundTaskKind;

impl SessionState {
    /// 记录/更新一条远程委派状态，供快照重放（见
    /// `SessionState.active_remote_delegations`）。
    ///
    /// 由 `DelegationMetaWriter::write_remote_event` 在**写锁内**调用，所以
    /// 客户端不会两头落空：快照读到的要么已经包含这次更新，要么稍后还会收到
    /// 同一个 `task_id` 的同名事件（前端按 `task_id` 覆盖写入，重复投递幂等）。
    ///
    /// `entry` 就是事件载荷：`task_id` 必需（缺了无处安放，记日志后忽略）；
    /// 已有同 `task_id` 的条目按字段合并（身份空值不覆盖，阻塞/错误允许清空，`remote` 整体替换），
    /// 新条目追加在末尾。终态条目**不删**——终态只靠它在刷新后的快照里重放。
    pub fn upsert_remote_delegation(&mut self, entry: serde_json::Value) {
        let serde_json::Value::Object(fields) = entry else {
            tracing::warn!(target: "codeg_lib::acp::session_state", "[ACP][远程委派] 事件载荷不是对象，跳过状态记录");
            return;
        };
        let Some(task_id) = fields
            .get("task_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
        else {
            tracing::warn!(target: "codeg_lib::acp::session_state", "[ACP][远程委派] 事件缺少 task_id，快照无法重放这次状态");
            return;
        };

        // 未提供的身份字段保持不变；显式 null 的阻塞/错误字段则必须清空，
        // 否则 blocked → running 后刷新仍会显示旧权限请求。
        let clean: serde_json::Map<String, serde_json::Value> = fields
            .into_iter()
            .filter(|(key, v)| {
                !v.is_null()
                    || matches!(key.as_str(), "blocked_on" | "error_code" | "error_message")
            })
            .collect();

        if let Some(existing) = self
            .active_remote_delegations
            .iter_mut()
            .find(|e| e.get("task_id").and_then(|v| v.as_str()) == Some(task_id.as_str()))
        {
            let Some(target) = existing.as_object_mut() else {
                return;
            };
            for (key, value) in clean {
                // `remote` 是一次完整快照（连接名、run id、远程会话、worktree），
                // 部分合并会留下前后不一致的组合，因此整体替换。
                target.insert(key, value);
            }
            self.trim_active_remote_delegations();
            return;
        }

        self.active_remote_delegations
            .push(serde_json::Value::Object(clean));
        self.trim_active_remote_delegations();
    }

    /// 把远程委派表压回 [`MAX_ACTIVE_REMOTE_DELEGATIONS`]：只丢终态条目，
    /// 运行中的一律保留（丢了就等于让卡片永远停在 running）。
    fn trim_active_remote_delegations(&mut self) {
        while self.active_remote_delegations.len() > MAX_ACTIVE_REMOTE_DELEGATIONS {
            let Some(index) = self
                .active_remote_delegations
                .iter()
                .position(|e| remote_delegation_status(e).is_some_and(is_remote_terminal_status))
            else {
                return;
            };
            self.active_remote_delegations.remove(index);
        }
    }

    /// What runs behind the conversation now, as its row keeps it: the
    /// async-task rows, what a watcher counts beyond them, and the
    /// conversations the agent delegated to. The agent's own turn isn't behind
    /// it.
    pub fn background_work(&self) -> Vec<BackgroundWork> {
        let rows = self.async_tasks.values().filter_map(|task| {
            let kind = async_task_kind(&task.task_type);
            if async_task_state_is_terminal(&task.state) || kind == BackgroundTaskKind::Turn {
                return None;
            }
            let given = Some(task.description.trim()).filter(|text| !text.is_empty());
            Some(BackgroundWork::new(kind, given.unwrap_or(&task.name)))
        });
        let counted = self
            .background_outstanding_tasks
            .iter()
            .filter(|task| !self.async_tasks.contains_key(&task.task_id))
            .map(|task| {
                let kind = async_task_kind(task.kind.as_str());
                let given = task.description.as_deref().map(str::trim);
                let given = given.filter(|text| !text.is_empty());
                BackgroundWork::new(kind, given.unwrap_or(&task.task_id))
            });
        let delegated = self.delegated_children.iter().map(|child| {
            let card = |card: &&ActiveDelegationState| card.child_connection_id == *child;
            let card = self.active_delegations.values().find(card);
            let given = card.map(|card| card.task_preview.trim());
            let given = given.filter(|text| !text.is_empty());
            // One without a card has no name but the tool's.
            let name = given.unwrap_or("delegate_to_agent");
            BackgroundWork::new(BackgroundTaskKind::Agent, name)
        });
        BackgroundWork::listed(rows.chain(counted).chain(delegated).collect())
    }

    /// Whether a sub-agent or a workflow runs behind the conversation
    /// ([`BackgroundWork::is_awaited`]).
    pub fn agents_at_work(&self) -> bool {
        self.background_work().iter().any(BackgroundWork::is_awaited)
    }

    /// Whether this connection has launched background work (async sub-agent /
    /// background shell task) that hasn't settled yet — the idle sweeps must
    /// not reap it (disconnecting drops the ACP connection, which
    /// terminates the agent CLI process, which kills the background work).
    ///
    /// Bounded by `background_keepalive_max_age()`: the exemption requires a
    /// `BackgroundActivity` event within the window, so a wedged/dead watcher
    /// can't pin a connection alive forever. (The watcher itself also expires
    /// tasks past the same age and emits `outstanding: 0`, which resets
    /// `background_outstanding` here — this check is the belt to that
    /// suspenders.)
    pub fn has_active_background_work(&self, now: DateTime<Utc>) -> bool {
        // OR, not a sum. The two sources — the transcript watcher's
        // `background_outstanding` and the AIR async-task table — observe
        // overlapping work through different channels, so adding them would
        // double-count the same background shell. An OR cannot: whichever
        // source still believes work is pending keeps the connection alive,
        // and reaping only resumes once BOTH have let go. That asymmetry is
        // deliberate — a false "still running" costs one idle connection, a
        // false "settled" kills the agent CLI and the work with it.
        if self.has_live_async_task(now) {
            return true;
        }
        self.watcher_counts_work(now)
            || self
                .antigravity_reconcile_at
                .is_some_and(|at| now.signed_duration_since(at) < background_keepalive_max_age())
    }

    /// Whether the transcript watcher (or another `BackgroundActivity`
    /// producer) still counts work, and reported recently enough to believe
    /// it — the watcher's half of [`Self::has_active_background_work`].
    fn watcher_counts_work(&self, now: DateTime<Utc>) -> bool {
        if self.background_outstanding == 0 {
            return false;
        }
        match self.background_activity_at {
            Some(at) => now.signed_duration_since(at) < background_keepalive_max_age(),
            None => false,
        }
    }

    /// 是否还有仍在跟踪中的远程委派（跨机任务）。
    ///
    /// 远程任务跑在另一台机器上，本机没有子连接，`delegated_children` 永远是
    /// 空的；但父连接一旦被 idle 回收，`cancel_by_parent` 就会 interrupt 远端
    /// 任务。所以只要表里还有非终态条目（`reserving` / `running` / `blocked` /
    /// `unreachable`），父连接就不能被回收。
    ///
    /// 必须按状态判断而不是看表是否为空：终态条目会一直留在表里供快照重放
    /// （见 `active_remote_delegations`），否则终态会把父连接永久保活。缺
    /// `status` 的条目无法判定，按「不保活」处理，避免畸形条目钉死连接。
    pub fn has_live_remote_delegation(&self) -> bool {
        self.active_remote_delegations
            .iter()
            .any(|e| remote_delegation_status(e).is_some_and(|s| !is_remote_terminal_status(s)))
    }

    /// Whether the watcher still counts a background SUB-AGENT
    /// ([`BackgroundTaskKind::Agent`](crate::acp::types::BackgroundTaskKind)),
    /// under the same age bound as its count. claude-agent-acp keeps every
    /// sub-agent out of the AIR async-task table (its `isSubagentTask` filter),
    /// so for Claude Code this is the only place a running sub-agent shows.
    pub fn has_outstanding_background_agent(&self, now: DateTime<Utc>) -> bool {
        self.watcher_counts_work(now)
            && self
                .background_outstanding_tasks
                .iter()
                .any(|t| t.kind == crate::acp::types::BackgroundTaskKind::Agent)
    }

    /// Whether any AIR async task is still non-terminal AND the adapter has
    /// said something about async tasks recently enough to believe it.
    ///
    /// The age bound is the same belt-and-suspenders the watcher's half of
    /// `has_active_background_work` carries, for the same reason: a row that
    /// never reaches a terminal state would otherwise exempt this connection
    /// from idle reaping FOREVER, and the exemption is the only thing standing
    /// between an idle connection and being reaped. The adapter does close every
    /// task it announced (terminal edge, superseding liveness level, and the
    /// end-of-stream / reset / stream-error `finishAll` paths), but a row can
    /// still strand when the terminal frame is published on a session id this
    /// connection has already left — a fork is the ordinary way there. That case
    /// is handled directly (`SessionStarted` clears the table on a session-id
    /// change); this window is what catches the ones nobody predicted.
    ///
    /// Refreshed by ANY async-task delta, so a task that keeps reporting keeps
    /// its exemption for as long as it runs — and, past a window with no
    /// frame, by the task's own output: a live row whose `output_file_path`
    /// changed within the window still counts. The window runs from the last
    /// sign of work, never from the launch, so a long run that keeps writing
    /// (a dev server, a test suite) is kept however long it takes, while a row
    /// whose terminal frame went missing still lapses once its file goes quiet.
    ///
    /// codex-acp publishes no `async_task_progress` channel at all (only
    /// `_spawned` and `_state_update`), so a codex background terminal stamps
    /// the clock once at its announcement; it is kept past that window only
    /// through an output file it names.
    pub fn has_live_async_task(&self, now: DateTime<Utc>) -> bool {
        if !self
            .async_tasks
            .values()
            .any(|t| !crate::acp::types::async_task_state_is_terminal(&t.state))
        {
            return false;
        }
        let max_age = background_keepalive_max_age();
        if self
            .async_task_activity_at
            .is_some_and(|at| now.signed_duration_since(at) < max_age)
        {
            return true;
        }
        self.latest_async_task_output()
            .is_some_and(|at| now.signed_duration_since(at) < max_age)
    }

    /// When a running async-task row's output file last changed — the newest
    /// across the rows that name one. Read from the files on every call: the
    /// rows' own frames say nothing while a task only writes.
    pub fn latest_async_task_output(&self) -> Option<DateTime<Utc>> {
        self.async_tasks
            .values()
            .filter(|t| !crate::acp::types::async_task_state_is_terminal(&t.state))
            .filter_map(|t| {
                let path = t.output_file_path.as_deref()?;
                let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok()?;
                Some(DateTime::<Utc>::from(modified))
            })
            .max()
    }
}

/// Max age of the background keep-alive: how long a connection with
/// launched-but-unresolved background work stays exempt from the idle sweeps
/// after the LAST sign of that work — a background event, or output a task
/// wrote. Never counted from the launch: work that keeps writing is kept
/// however long it runs. Configurable via
/// `CODEG_ACP_BACKGROUND_KEEPALIVE_MAX_SECS` (seconds; invalid → default 3600;
/// `0` disables the exemption entirely). Read once per process.
pub fn background_keepalive_max_age() -> chrono::Duration {
    static SECS: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    let secs = *SECS.get_or_init(|| {
        std::env::var("CODEG_ACP_BACKGROUND_KEEPALIVE_MAX_SECS")
            .ok()
            .and_then(|v| v.trim().parse::<i64>().ok())
            // `chrono::Duration::seconds` below is an `expect` over
            // `try_seconds`, so it PANICS past `i64::MAX / 1000`. This value is
            // read on the 60-second idle sweep and on every background-watch
            // tick, so an out-of-range env value would abort the process from a
            // timer with nobody at the keyboard, and a panic there leaves no
            // trace of which setting caused it. Out of range is invalid input
            // like any other, so it takes the documented default.
            .filter(|v| *v >= 0 && chrono::Duration::try_seconds(*v).is_some())
            .unwrap_or(3600)
    });
    chrono::Duration::seconds(secs)
}
