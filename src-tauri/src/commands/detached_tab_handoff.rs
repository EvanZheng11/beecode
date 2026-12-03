//! 源窗口在抓取快照前冻结修改并保留原件；目标窗口按交接 ID 暂存，
//! 完整恢复且能阻止关闭、修改和再拖动后才 ack。源请求 finish，目标
//! 复核暂存后 finalize。源确认 Finished 后退役原件，再通知目标；
//! 目标确认 Finished 和源已退役后才开放编辑和再次拖动。
//! 源只能在退役后注销空窗；目标开放编辑后才恢复正常关闭规则。
//! 两端在此之前阻止关闭、重载和覆盖暂存。强制销毁或应用退出可能丢失草稿。
//! Canceled、Expired、Abandoned 或 TargetClosed 允许仍持有原件的源解除冻结；
//! SourceClosedAfterAcceptance 要求目标保留暂存并进入恢复流程。
//! 目标须串行处理 finalize 和 abandon。撤销时先移除暂存并禁止迟到的
//! claim/ack 恢复它，保留不可发布的恢复副本直到观察到明确终态。
//! 查不到结果时保留现有内容与编辑锁，等待核对，不能重发 begin 或自动交还所有权。
//! 快照超限时保留原件，只能改用可完整恢复的元数据或放弃交接。

use std::{
    collections::HashMap,
    io::{self, Write},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, State, WebviewWindow, Window};
use uuid::Uuid;

use super::workspace_windows::WorkspaceWindow;
use crate::app_error::AppCommandError;

const DETACHED_PREFIX: &str = "detached-tabs-";
const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_RECORDS: usize = 256;
const MAX_TAB_ID_BYTES: usize = 32 * 1024;
const ACTIVE_TTL: Duration = Duration::from_secs(60);
const TERMINAL_TTL: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HandoffPhase {
    Offered,
    Claimed,
    Accepted,
    Finalizing,
    Finished,
    Abandoned,
    Canceled,
    Expired,
    SourceClosed,
    SourceClosedAfterAcceptance,
    TargetClosed,
}

impl HandoffPhase {
    fn is_cancelable(self) -> bool {
        matches!(self, Self::Offered | Self::Claimed)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Endpoint {
    instance: Uuid,
    remote_connection: Option<i32>,
}

struct Transfer {
    source: Endpoint,
    target: Endpoint,
    target_label: String,
    tab_id: String,
    phase: HandoffPhase,
    snapshot: Option<Arc<[u8]>>,
    deadline: Option<Instant>,
}

#[derive(Default)]
struct Transfers {
    records: HashMap<Uuid, Transfer>,
    snapshot_bytes: usize,
}

impl Transfers {
    fn terminate(&mut self, id: Uuid, phase: HandoffPhase, now: Instant) {
        let transfer = self.records.get_mut(&id).expect("known transfer");
        if let Some(snapshot) = transfer.snapshot.take() {
            self.snapshot_bytes -= snapshot.len();
            transfer.phase = phase;
            transfer.deadline = Some(now + TERMINAL_TTL);
        }
    }

    fn sweep(&mut self, now: Instant) {
        self.records.retain(|_, entry| {
            let Some(deadline) = entry.deadline else {
                return true;
            };
            if deadline > now {
                return true;
            }
            if let Some(snapshot) = entry.snapshot.take() {
                self.snapshot_bytes -= snapshot.len();
                entry.phase = HandoffPhase::Expired;
                let terminal_deadline = deadline + TERMINAL_TTL;
                entry.deadline = Some(terminal_deadline);
                return terminal_deadline > now;
            }
            false
        });
    }

    fn window_closed(&mut self, endpoint: Endpoint, now: Instant) {
        let affected: Vec<_> = self
            .records
            .iter()
            .filter_map(|(id, entry)| {
                let phase = if entry.target == endpoint {
                    HandoffPhase::TargetClosed
                } else if entry.source != endpoint {
                    return None;
                } else if matches!(
                    entry.phase,
                    HandoffPhase::Accepted | HandoffPhase::Finalizing
                ) {
                    HandoffPhase::SourceClosedAfterAcceptance
                } else {
                    HandoffPhase::SourceClosed
                };
                entry.snapshot.is_some().then_some((*id, phase))
            })
            .collect();
        for (id, phase) in affected {
            self.terminate(id, phase, now);
        }
    }

    fn retry(
        &self,
        id: Uuid,
        source: Endpoint,
        target_label: &str,
        tab_id: &str,
    ) -> Result<bool, AppCommandError> {
        match self.records.get(&id) {
            None => Ok(false),
            Some(entry)
                if entry.source == source
                    && entry.target_label == target_label
                    && entry.tab_id == tab_id =>
            {
                Ok(true)
            }
            Some(_) => Err(unavailable()),
        }
    }

    fn begin(
        &mut self,
        id: Uuid,
        mut transfer: Transfer,
        snapshot: Value,
    ) -> Result<(), AppCommandError> {
        if transfer.source.instance == transfer.target.instance
            || transfer.source.remote_connection != transfer.target.remote_connection
        {
            return Err(AppCommandError::permission_denied("页签交接窗口作用域不匹配"));
        }
        if self.records.values().any(|entry| {
            entry.snapshot.is_some()
                && entry.tab_id == transfer.tab_id
                && [transfer.source, transfer.target]
                    .iter()
                    .any(|endpoint| *endpoint == entry.source || *endpoint == entry.target)
        }) {
            return Err(AppCommandError::invalid_input("此页签正在交接"));
        }
        if self.records.len() >= MAX_RECORDS {
            return Err(AppCommandError::invalid_input("页签交接记录已满"));
        }
        let snapshot = encode_snapshot(
            &snapshot,
            MAX_SNAPSHOT_BYTES.min(MAX_TOTAL_BYTES - self.snapshot_bytes),
        )?;
        self.snapshot_bytes += snapshot.len();
        transfer.snapshot = Some(snapshot);
        self.records.insert(id, transfer);
        Ok(())
    }

    fn access(
        &mut self,
        id: Uuid,
        caller: Endpoint,
        action: Action,
        now: Instant,
    ) -> Result<Outcome, AppCommandError> {
        let entry = self.records.get_mut(&id).ok_or_else(unavailable)?;
        let source = entry.source == caller;
        let target = entry.target == caller;
        let mut snapshot = None;
        match action {
            Action::Status if source || target => {}
            Action::Claim if target => {
                snapshot = Some(entry.snapshot.as_ref().ok_or_else(unavailable)?.clone());
                if entry.phase == HandoffPhase::Offered {
                    entry.phase = HandoffPhase::Claimed;
                }
            }
            Action::Ack if target => match entry.phase {
                HandoffPhase::Offered => {
                    return Err(AppCommandError::invalid_input("目标窗口尚未取得页签快照"));
                }
                HandoffPhase::Claimed => {
                    entry.phase = HandoffPhase::Accepted;
                    // 已确认暂存，超时不能再把这次交接判为失败。
                    entry.deadline = None;
                }
                _ => {}
            },
            Action::Finish if source => match entry.phase {
                HandoffPhase::Offered | HandoffPhase::Claimed => {
                    return Err(AppCommandError::invalid_input("目标窗口尚未确认接收页签"));
                }
                HandoffPhase::Accepted => entry.phase = HandoffPhase::Finalizing,
                _ => {}
            },
            Action::Finalize if target => match entry.phase {
                HandoffPhase::Offered | HandoffPhase::Claimed | HandoffPhase::Accepted => {
                    return Err(AppCommandError::invalid_input("源窗口尚未请求提交页签"));
                }
                HandoffPhase::Finalizing => self.terminate(id, HandoffPhase::Finished, now),
                _ => {}
            },
            Action::Abandon if target && entry.snapshot.is_some() => {
                self.terminate(id, HandoffPhase::Abandoned, now);
            }
            Action::Abandon if target => {}
            Action::Cancel if (source || target) && entry.phase.is_cancelable() => {
                self.terminate(id, HandoffPhase::Canceled, now);
            }
            Action::Cancel if source || target => {}
            _ => return Err(unavailable()),
        }
        Ok(Outcome {
            phase: self.records[&id].phase,
            snapshot,
        })
    }
}

#[derive(Clone, Copy)]
enum Action {
    Status,
    Claim,
    Ack,
    Finish,
    Finalize,
    Abandon,
    Cancel,
}

struct Outcome {
    phase: HandoffPhase,
    snapshot: Option<Arc<[u8]>>,
}

fn unavailable() -> AppCommandError {
    AppCommandError::not_found("页签交接结果未知或不可访问")
}

fn invalid_window() -> AppCommandError {
    AppCommandError::permission_denied("窗口不能参与页签交接")
}

fn parse_transfer_id(id: &str) -> Result<Uuid, AppCommandError> {
    let id = Uuid::parse_str(id).map_err(|_| unavailable())?;
    if id.get_version_num() != 4 {
        return Err(unavailable());
    }
    Ok(id)
}

fn encode_snapshot(value: &Value, limit: usize) -> Result<Arc<[u8]>, AppCommandError> {
    struct Bounded(Vec<u8>, usize);

    impl Write for Bounded {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if bytes.len() > self.1 - self.0.len() {
                return Err(io::Error::other("snapshot limit"));
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut buffer = Bounded(Vec::new(), limit);
    serde_json::to_writer(&mut buffer, value)
        .map_err(|_| AppCommandError::invalid_input("页签快照超过交接容量限制"))?;
    Ok(buffer.0.into())
}

#[derive(Default)]
pub struct DetachedTabHandoff {
    inner: Mutex<Broker>,
}

#[derive(Default)]
struct Broker {
    windows: HashMap<String, (Window, Endpoint)>,
    transfers: Transfers,
}

impl DetachedTabHandoff {
    fn lock(&self) -> Result<MutexGuard<'_, Broker>, AppCommandError> {
        self.inner
            .lock()
            .map_err(|_| AppCommandError::configuration_invalid("页签交接状态不可用"))
    }

    /// 在 Tauri 的 `WindowEvent::Destroyed` 回调中同步调用。
    pub fn window_destroyed(&self, window: &Window) {
        if let Ok(mut broker) = self.lock() {
            if let Some((registered, endpoint)) = broker.windows.get(window.label()) {
                if table_address(registered) == table_address(window) {
                    let endpoint = *endpoint;
                    broker.windows.remove(window.label());
                    let now = Instant::now();
                    broker.transfers.sweep(now);
                    broker.transfers.window_closed(endpoint, now);
                }
            }
        }
    }
}

// Tauri 的窗口相等运算仅比较 label。每个实例有独立资源表，clone 共用
// 同一张表。Broker 持有已登记的 Window，确保比较期间资源表地址不会被复用。
fn table_address(manager: &impl Manager<tauri::Wry>) -> usize {
    let table = manager.resources_table();
    std::ptr::from_ref(&*table) as usize
}

fn live_window(app: &AppHandle, window: &WebviewWindow) -> Result<Window, AppCommandError> {
    let registered = app
        .get_webview_window(window.label())
        .ok_or_else(invalid_window)?;
    // 同时校验调用者是当前登记的主 webview，避免把窗口内的 guest 当作调用者。
    if table_address(registered.as_ref()) != table_address(window.as_ref()) {
        return Err(invalid_window());
    }
    Ok(window.as_ref().window())
}

impl Broker {
    fn endpoint(
        &mut self,
        app: &AppHandle,
        window: &WebviewWindow,
    ) -> Result<Endpoint, AppCommandError> {
        let native = live_window(app, window)?;
        if let Some((registered, endpoint)) = self.windows.get(window.label()) {
            if table_address(registered) == table_address(&native) {
                return Ok(*endpoint);
            }
        }
        let remote_connection = match WorkspaceWindow::from_label(window.label()) {
            Some(WorkspaceWindow::Local) => None,
            Some(WorkspaceWindow::Remote { connection_id }) if connection_id > 0 => {
                Some(connection_id)
            }
            _ => return Err(invalid_window()),
        };
        Ok(self.register(native, remote_connection))
    }

    fn register(&mut self, native: Window, remote_connection: Option<i32>) -> Endpoint {
        let endpoint = Endpoint {
            instance: Uuid::new_v4(),
            remote_connection,
        };
        if let Some((_, replaced)) = self
            .windows
            .insert(native.label().to_owned(), (native, endpoint))
        {
            self.transfers.window_closed(replaced, Instant::now());
        }
        endpoint
    }

    fn check_endpoints(&mut self, app: &AppHandle, id: Uuid, now: Instant) {
        let Some(entry) = self.transfers.records.get(&id) else {
            return;
        };
        if entry.snapshot.is_none() {
            return;
        }
        for endpoint in [entry.target, entry.source] {
            let live = self.windows.values().any(|(native, registered)| {
                *registered == endpoint
                    && app
                        .get_webview_window(native.label())
                        .is_some_and(|window| {
                            table_address(&window.as_ref().window()) == table_address(native)
                        })
            });
            if !live {
                self.transfers.window_closed(endpoint, now);
            }
        }
    }
}

/// 窗口创建命令从这里取得来源作用域，再据此构造独立窗口的路由。
pub fn detached_tab_scope(source: &WebviewWindow) -> Result<Option<i32>, AppCommandError> {
    let app = source.app_handle();
    let state = app
        .try_state::<DetachedTabHandoff>()
        .ok_or_else(invalid_window)?;
    let scope = state.lock()?.endpoint(app, source)?.remote_connection;
    Ok(scope)
}

/// 仅 Rust 调用：新建窗口后、返回其 label 之前登记；登记失败应销毁新窗口。
pub fn register_detached_tab_window(
    source: &WebviewWindow,
    target: &WebviewWindow,
) -> Result<(), AppCommandError> {
    let app = source.app_handle();
    let state = app
        .try_state::<DetachedTabHandoff>()
        .ok_or_else(invalid_window)?;
    let mut broker = state.lock()?;
    let endpoint = broker.endpoint(app, source)?;
    let native = live_window(app, target)?;
    if !target.label().starts_with(DETACHED_PREFIX) || broker.windows.contains_key(target.label()) {
        return Err(invalid_window());
    }
    broker.register(native, endpoint.remote_connection);
    Ok(())
}

/// `transfer_id` 由源窗口为每次操作生成，重试必须复用原 UUID。
/// 终态保留期间重复调用只返回原 ID，不更新内容，也不重新开启交接。
/// 超出查询期限后不能用 begin 探测旧事务，调用方应保留原件并核对结果。
#[tauri::command]
pub fn begin_detached_tab_handoff(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    target_window: String,
    tab_id: String,
    transfer_id: String,
    snapshot: Value,
) -> Result<String, AppCommandError> {
    let id = parse_transfer_id(&transfer_id)?;
    if tab_id.is_empty() || tab_id.len() > MAX_TAB_ID_BYTES {
        return Err(AppCommandError::invalid_input("页签标识长度不合法"));
    }
    let mut broker = state.lock()?;
    let now = Instant::now();
    broker.transfers.sweep(now);
    let source = broker.endpoint(&app, &window)?;
    if broker.transfers.retry(id, source, &target_window, &tab_id)? {
        return Ok(id.to_string());
    }
    let target = broker.endpoint(
        &app,
        &app.get_webview_window(&target_window)
            .ok_or_else(invalid_window)?,
    )?;
    broker.transfers.begin(
        id,
        Transfer {
            source,
            target,
            target_label: target_window,
            tab_id,
            phase: HandoffPhase::Offered,
            snapshot: None,
            deadline: Some(now + ACTIVE_TTL),
        },
        snapshot,
    )?;
    drop(broker);

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until((now + ACTIVE_TTL).into()).await;
        if let Some(state) = app.try_state::<DetachedTabHandoff>() {
            if let Ok(mut broker) = state.lock() {
                broker.transfers.sweep(Instant::now());
            }
        }
    });
    Ok(id.to_string())
}

fn access(
    window: &WebviewWindow,
    state: &DetachedTabHandoff,
    transfer_id: &str,
    action: Action,
) -> Result<Outcome, AppCommandError> {
    let id = parse_transfer_id(transfer_id)?;
    let app = window.app_handle();
    let mut broker = state.lock()?;
    let now = Instant::now();
    broker.transfers.sweep(now);
    let caller = broker.endpoint(app, window)?;
    broker.check_endpoints(app, id, now);
    broker.transfers.access(id, caller, action, now)
}

#[tauri::command]
pub fn claim_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<Value, AppCommandError> {
    let outcome = access(&window, &state, &transfer_id, Action::Claim)?;
    let snapshot = outcome.snapshot.ok_or_else(unavailable)?;
    serde_json::from_slice(&snapshot).map_err(|_| unavailable())
}

#[tauri::command]
pub fn ack_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    Ok(access(&window, &state, &transfer_id, Action::Ack)?.phase)
}

#[tauri::command]
pub fn status_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    Ok(access(&window, &state, &transfer_id, Action::Status)?.phase)
}

#[tauri::command]
pub fn finish_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    Ok(access(&window, &state, &transfer_id, Action::Finish)?.phase)
}

/// 仅已复核暂存仍完整、且已启用关闭保护的目标可以提交。
#[tauri::command]
pub fn finalize_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    Ok(access(&window, &state, &transfer_id, Action::Finalize)?.phase)
}

/// 仅目标可承诺放弃暂存，调用前必须阻止该 ID 继续恢复和提交。
#[tauri::command]
pub fn abandon_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    Ok(access(&window, &state, &transfer_id, Action::Abandon)?.phase)
}

#[tauri::command]
pub fn cancel_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    Ok(access(&window, &state, &transfer_id, Action::Cancel)?.phase)
}

#[cfg(test)]
mod tests;
