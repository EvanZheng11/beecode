//! 源窗口在抓取快照前冻结修改并保留原件；目标窗口按交接 ID 暂存，
//! 完整恢复且能阻止关闭、修改和再拖动后才 ack。源请求 finish，目标
//! 复核暂存后 finalize。源看到 Finished 并移除原件后 retire；
//! 目标看到 Retired 后恢复内容，等待 React 提交后 publish。此后才可注销空窗。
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
    Retired,
    Published,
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
    // None 仅用于交接记录：该文档已经消失，任何在途命令都不能再认证。
    document: Option<Uuid>,
    remote_connection: Option<i32>,
}

struct Transfer {
    source: Endpoint,
    source_label: String,
    target: Endpoint,
    // 首次与源使用同一 ID；同窗换文档只轮换目标的访问凭证。
    target_token: Uuid,
    needs_claim: bool,
    target_label: String,
    tab_id: String,
    requires_live_browser: bool,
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
    fn record_id(&self, token: Uuid, caller: Endpoint) -> Result<Uuid, AppCommandError> {
        self.records
            .iter()
            .find_map(|(&id, entry)| {
                ((id == token && entry.source == caller)
                    || (entry.target_token == token && entry.target == caller))
                    .then_some(id)
            })
            .ok_or_else(unavailable)
    }

    fn incoming(&self, caller: Endpoint) -> Vec<String> {
        self.records
            .values()
            .filter(|r| r.target == caller && r.snapshot.is_some())
            .map(|r| r.target_token.to_string())
            .collect()
    }

    fn blocks_close(&self, endpoint: Endpoint) -> bool {
        self.records.values().any(|r| {
            r.snapshot.is_some()
                && (r.source.instance == endpoint.instance
                    || r.target.instance == endpoint.instance)
        })
    }

    fn protects_browser(&self, owner: Endpoint, backend_tab_id: &str) -> bool {
        self.records.values().any(|r| {
            let native_owner = match r.phase {
                HandoffPhase::Finished | HandoffPhase::Retired => r.target,
                _ => r.source,
            };
            r.snapshot.is_some()
                && native_owner.instance == owner.instance
                && r.tab_id.strip_prefix("browser:") == Some(backend_tab_id)
        })
    }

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
        self.endpoint_lost(endpoint, None, now);
    }

    fn endpoint_lost(&mut self, old: Endpoint, replacement: Option<Endpoint>, now: Instant) {
        use HandoffPhase::*;
        for entry in self.records.values_mut().filter(|r| r.snapshot.is_some()) {
            if entry.source == old {
                entry.source.document = None;
                entry.phase = match entry.phase {
                    Finished => Retired,
                    Accepted | Finalizing => SourceClosedAfterAcceptance,
                    Offered | Claimed => SourceClosed,
                    phase => phase,
                };
                entry.deadline = None;
            } else if entry.target == old {
                if let Some(next) = replacement {
                    // 保留暂存以覆盖双端连续重载。旧文档已排队的发布不能确认新文档。
                    entry.target = next;
                    entry.target_token = Uuid::new_v4();
                    entry.needs_claim = true;
                    continue;
                }
                entry.target.document = None;
                match entry.phase {
                    // 原生窗被强制销毁时保留唯一副本；同名新窗不能继承。
                    Finished | Retired | SourceClosed | SourceClosedAfterAcceptance => {}
                    _ => {
                        self.snapshot_bytes -= entry.snapshot.take().unwrap().len();
                        entry.phase = TargetClosed;
                        entry.deadline = Some(now + TERMINAL_TTL);
                    }
                }
            }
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
            None if self.records.values().any(|r| r.target_token == id) => Err(unavailable()),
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
            return Err(AppCommandError::permission_denied(
                "页签交接窗口作用域不匹配",
            ));
        }
        if self.records.values().any(|entry| {
            entry.snapshot.is_some()
                && [transfer.source, transfer.target].iter().any(|endpoint| {
                    endpoint.instance == entry.source.instance
                        || endpoint.instance == entry.target.instance
                })
        }) {
            return Err(AppCommandError::invalid_input(
                "参与窗口已有未结束的页签交接",
            ));
        }
        if self.records.len() >= MAX_RECORDS {
            return Err(AppCommandError::invalid_input("页签交接记录已满"));
        }
        let snapshot = encode_snapshot(
            &snapshot,
            MAX_SNAPSHOT_BYTES.min(MAX_TOTAL_BYTES - self.snapshot_bytes),
        )?;
        self.snapshot_bytes += snapshot.len();
        transfer.target_token = id;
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
        #[cfg(test)]
        if matches!(action, Action::Finalize) {
            let phase = self.finalize(id, caller, |_| Ok(()))?;
            return Ok(Outcome {
                phase,
                snapshot: None,
            });
        }
        let id = self.record_id(id, caller)?;
        let entry = self.records.get_mut(&id).ok_or_else(unavailable)?;
        let source = entry.source == caller;
        let target = entry.target == caller;
        let mut snapshot = None;
        match action {
            Action::Status if source || target => {}
            Action::Claim if target => {
                snapshot = Some(entry.snapshot.as_ref().ok_or_else(unavailable)?.clone());
                entry.needs_claim = false;
                if entry.phase == HandoffPhase::Offered {
                    entry.phase = HandoffPhase::Claimed;
                }
            }
            Action::Ack if target => match entry.phase {
                HandoffPhase::Offered => {
                    return Err(AppCommandError::invalid_input("目标窗口尚未取得页签快照"));
                }
                HandoffPhase::Claimed | HandoffPhase::Accepted | HandoffPhase::Finalizing
                    if entry.needs_claim =>
                {
                    return Err(unavailable())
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
            Action::Retire if source => match entry.phase {
                HandoffPhase::Finished => entry.phase = HandoffPhase::Retired,
                HandoffPhase::Offered
                | HandoffPhase::Claimed
                | HandoffPhase::Accepted
                | HandoffPhase::Finalizing => {
                    return Err(AppCommandError::invalid_input("目标尚未提交页签"))
                }
                _ => {}
            },
            Action::Retire
                if target
                    && matches!(
                        entry.phase,
                        HandoffPhase::SourceClosed | HandoffPhase::SourceClosedAfterAcceptance
                    )
                    && !entry.needs_claim
                    && !entry.tab_id.starts_with("browser:") =>
            {
                entry.phase = HandoffPhase::Retired
            }
            Action::Retire
                if target
                    && matches!(entry.phase, HandoffPhase::Retired | HandoffPhase::Published) => {}
            Action::Publish if target && !entry.needs_claim => match entry.phase {
                HandoffPhase::Retired => self.terminate(id, HandoffPhase::Published, now),
                HandoffPhase::Published => {}
                _ => return Err(AppCommandError::invalid_input("源尚未退役页签")),
            },
            Action::Abandon
                if target
                    && matches!(
                        entry.phase,
                        HandoffPhase::Offered
                            | HandoffPhase::Claimed
                            | HandoffPhase::Accepted
                            | HandoffPhase::Finalizing
                    ) =>
            {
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

    // 调用方持有 broker 锁；浏览器回调仅在 UI 线程执行，成功后不再做可失败的操作。
    fn finalize(
        &mut self,
        id: Uuid,
        caller: Endpoint,
        move_browser: impl FnOnce(&Transfer) -> Result<(), AppCommandError>,
    ) -> Result<HandoffPhase, AppCommandError> {
        use HandoffPhase::*;
        let id = self.record_id(id, caller)?;
        let entry = self.records.get_mut(&id).ok_or_else(unavailable)?;
        if entry.target != caller {
            return Err(unavailable());
        }
        let next = match entry.phase {
            Finalizing => Finished,
            SourceClosed | SourceClosedAfterAcceptance => Retired,
            Offered | Claimed | Accepted => {
                return Err(AppCommandError::invalid_input("源窗口尚未请求提交页签"))
            }
            phase => return Ok(phase),
        };
        if entry.needs_claim {
            return Err(unavailable());
        }
        if entry.tab_id.starts_with("browser:") {
            move_browser(entry)?;
        }
        entry.phase = next;
        entry.deadline = None;
        Ok(next)
    }
}

#[derive(Clone, Copy)]
enum Action {
    Status,
    Claim,
    Ack,
    Finish,
    #[cfg(test)]
    Finalize,
    Retire,
    Publish,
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

    pub fn window_document_lost(&self, window: &WebviewWindow) {
        let Ok(native) = live_window(window.app_handle(), window) else {
            return;
        };
        let Ok(mut broker) = self.lock() else { return };
        let Some((registered, endpoint)) = broker.windows.get_mut(window.label()) else {
            return;
        };
        if table_address(registered) == table_address(&native) {
            let old = *endpoint;
            endpoint.document = Some(Uuid::new_v4());
            let next = *endpoint;
            broker
                .transfers
                .endpoint_lost(old, Some(next), Instant::now());
        }
    }

    pub fn blocks_window_close(&self, window: &Window) -> bool {
        let Ok(mut broker) = self.lock() else {
            return true;
        };
        broker.transfers.sweep(Instant::now());
        broker
            .windows
            .get(window.label())
            .is_some_and(|(native, endpoint)| {
                table_address(native) == table_address(window)
                    && broker.transfers.blocks_close(*endpoint)
            })
    }

    /// 调用方先查交接保护，再取 BrowserRegistry 锁。
    pub(crate) fn protects_browser_tab(&self, owner_window: &str, backend_tab_id: &str) -> bool {
        let Ok(mut broker) = self.lock() else {
            return true;
        };
        broker.transfers.sweep(Instant::now());
        broker
            .windows
            .get(owner_window)
            .is_some_and(|(_, endpoint)| {
                broker.transfers.protects_browser(*endpoint, backend_tab_id)
            })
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
    #[cfg(all(target_os = "linux", feature = "browser-child"))]
    fn browser_visibility_tab(
        &self,
        token: Uuid,
        caller: Endpoint,
    ) -> Result<Option<&str>, AppCommandError> {
        let id = self.transfers.record_id(token, caller)?;
        let entry = &self.transfers.records[&id];
        if entry.target != caller {
            return Err(unavailable());
        }
        Ok(match entry.phase {
            HandoffPhase::Offered
            | HandoffPhase::Claimed
            | HandoffPhase::Accepted
            | HandoffPhase::Finalizing
            | HandoffPhase::SourceClosed
            | HandoffPhase::SourceClosedAfterAcceptance => entry.tab_id.strip_prefix("browser:"),
            _ => None,
        })
    }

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
            document: Some(Uuid::new_v4()),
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

    fn native_alive(&self, app: &AppHandle, label: &str, endpoint: Endpoint) -> bool {
        self.windows.get(label).is_some_and(|(native, registered)| {
            registered.instance == endpoint.instance
                && app.get_webview_window(label).is_some_and(|window| {
                    table_address(&window.as_ref().window()) == table_address(native)
                })
        })
    }

    fn check_endpoints(&mut self, app: &AppHandle, id: Uuid, now: Instant) {
        let Some(entry) = self.transfers.records.get(&id) else {
            return;
        };
        if entry.snapshot.is_none() {
            return;
        }
        let endpoints = [
            (
                entry.source,
                self.native_alive(app, &entry.source_label, entry.source),
            ),
            (
                entry.target,
                self.native_alive(app, &entry.target_label, entry.target),
            ),
        ];
        for (endpoint, live) in endpoints {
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

/// 只允许独立窗口关闭自己。注销交接身份与检查占用在同一把锁内完成。
#[tauri::command]
pub async fn close_detached_tabs_window(window: WebviewWindow) -> Result<(), AppCommandError> {
    let app = window.app_handle().clone();
    let (complete, result) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let outcome = (|| {
            let label = window.label();
            if !label.starts_with(DETACHED_PREFIX) {
                return Err(invalid_window());
            }
            let app = window.app_handle();
            let state = app
                .try_state::<DetachedTabHandoff>()
                .ok_or_else(invalid_window)?;
            let registration = {
                let mut broker = state.lock()?;
                let endpoint = broker.endpoint(app, &window)?;
                broker.transfers.sweep(Instant::now());
                if broker.transfers.blocks_close(endpoint) {
                    return Err(AppCommandError::invalid_input("页签交接尚未完成"));
                }
                broker.windows.remove(label).ok_or_else(invalid_window)?
            };
            if let Err(error) = window.destroy() {
                if live_window(app, &window).is_ok() {
                    state
                        .lock()?
                        .windows
                        .entry(label.to_owned())
                        .or_insert(registration);
                }
                return Err(AppCommandError::window(
                    "独立页签窗口关闭失败",
                    error.to_string(),
                ));
            }
            Ok(())
        })();
        let _ = complete.send(outcome);
    })
    .map_err(|error| AppCommandError::window("无法请求关闭独立页签窗口", error.to_string()))?;
    result.await.map_err(|error| {
        AppCommandError::window("独立页签窗口关闭未确认", error.to_string())
    })?
}

/// `transfer_id` 由源窗口为每次操作生成，重试必须复用原 UUID。
/// 终态保留期间重复调用只返回原 ID，不更新内容，也不重新开启交接。
/// 超出查询期限后不能用 begin 探测旧事务，调用方应保留原件并核对结果。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn begin_detached_tab_handoff(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    target_window: String,
    tab_id: String,
    transfer_id: String,
    snapshot: Value,
    requires_live_browser: Option<bool>,
) -> Result<String, AppCommandError> {
    let id = parse_transfer_id(&transfer_id)?;
    if tab_id.is_empty() || tab_id.len() > MAX_TAB_ID_BYTES {
        return Err(AppCommandError::invalid_input("页签标识长度不合法"));
    }
    if let Some(backend_id) = tab_id.strip_prefix("browser:") {
        if backend_id.is_empty()
            || backend_id.len() > 64
            || !backend_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(AppCommandError::invalid_input("浏览器页签标识不合法"));
        }
    }
    let mut broker = state.lock()?;
    let now = Instant::now();
    broker.transfers.sweep(now);
    let source = broker.endpoint(&app, &window)?;
    if broker
        .transfers
        .retry(id, source, &target_window, &tab_id)?
    {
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
            source_label: window.label().to_owned(),
            target,
            target_token: id,
            needs_claim: true,
            target_label: target_window,
            tab_id,
            requires_live_browser: requires_live_browser.unwrap_or(true),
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
    let record_id = broker.transfers.record_id(id, caller)?;
    broker.check_endpoints(app, record_id, now);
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
pub async fn finalize_detached_tab_handoff(
    window: WebviewWindow,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    let token = parse_transfer_id(&transfer_id)?;
    let app = window.app_handle().clone();
    #[cfg(all(target_os = "linux", feature = "browser-child"))]
    let visibility = {
        let tab_id = {
            let state = app
                .try_state::<DetachedTabHandoff>()
                .ok_or_else(invalid_window)?;
            let mut broker = state.lock()?;
            let caller = broker.endpoint(&app, &window)?;
            broker
                .browser_visibility_tab(token, caller)?
                .map(str::to_owned)
        };
        // 可见性更新也会调用 GTK。等待时不能占用主线程或交接锁。
        // 拿到锁后，主线程仍按当前窗口身份重新验证交接。
        if let Some(tab_id) = tab_id {
            let lock = app
                .state::<crate::browser::BrowserRegistry>()
                .visibility_lock(&tab_id);
            Some(lock.lock_owned().await)
        } else {
            None
        }
    };
    #[cfg(not(all(target_os = "linux", feature = "browser-child")))]
    let visibility = None;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = (|| {
            let app = window.app_handle();
            let state = app
                .try_state::<DetachedTabHandoff>()
                .ok_or_else(invalid_window)?;
            let mut broker = state.lock()?;
            let now = Instant::now();
            broker.transfers.sweep(now);
            let caller = broker.endpoint(app, &window)?;
            let id = broker.transfers.record_id(token, caller)?;
            broker.check_endpoints(app, id, now);
            let entry = &broker.transfers.records[&id];
            let source_alive = broker.native_alive(app, &entry.source_label, entry.source);
            broker.transfers.finalize(token, caller, |r| {
                if !source_alive {
                    return Err(unavailable());
                }
                super::browser::transfer_detached_browser_tab_on_main(
                    app,
                    &r.source_label,
                    r.tab_id.strip_prefix("browser:").expect("浏览器页签"),
                    &r.target_label,
                    r.requires_live_browser,
                    visibility,
                )
            })
        })();
        let _ = tx.send(result);
    })
    .map_err(|_| unavailable())?;
    rx.await.map_err(|_| unavailable())?
}

#[tauri::command]
pub fn retire_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    Ok(access(&window, &state, &transfer_id, Action::Retire)?.phase)
}

#[tauri::command]
pub fn publish_detached_tab_handoff(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
    transfer_id: String,
) -> Result<HandoffPhase, AppCommandError> {
    Ok(access(&window, &state, &transfer_id, Action::Publish)?.phase)
}

#[tauri::command]
pub fn list_incoming_detached_tab_handoffs(
    window: WebviewWindow,
    state: State<'_, DetachedTabHandoff>,
) -> Result<Vec<String>, AppCommandError> {
    let app = window.app_handle();
    let mut broker = state.lock()?;
    let now = Instant::now();
    broker.transfers.sweep(now);
    let caller = broker.endpoint(app, &window)?;
    Ok(broker.transfers.incoming(caller))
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
