use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
    sync::Arc,
};

use tauri::webview::PlatformWebview;
use webview2_com::{
    ContentLoadingEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, COREWEBVIEW2_PROCESS_FAILED_KIND,
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_WEB_ERROR_STATUS, COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED,
    },
    NavigationCompletedEventHandler, NavigationStartingEventHandler, ProcessFailedEventHandler,
};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::WM_NCDESTROY,
    },
};

use super::Host;

thread_local! {
    static OBSERVERS: RefCell<HashMap<String, Observers>> = RefCell::new(HashMap::new());
}

const HOST_LIFECYCLE_SUBCLASS: usize = 1;

struct Observers {
    host: WatchedHost,
    hwnd: HWND,
    webview: ICoreWebView2,
    navigation: Option<i64>,
    content_loading: Option<i64>,
    navigation_completed: Option<i64>,
    process: Option<i64>,
    subclass_installed: bool,
}

impl Drop for Observers {
    fn drop(&mut self) {
        // WebView2 的注册、回调和解绑都在宿主 UI 线程。若控制器已关闭，
        // Close 已释放原生事件处理器，此时 remove 可能返回错误。
        unsafe {
            if self.subclass_installed {
                let _ = RemoveWindowSubclass(self.hwnd, Some(window_proc), HOST_LIFECYCLE_SUBCLASS);
            }
            if let Some(token) = self.navigation {
                let _ = self.webview.remove_NavigationStarting(token);
            }
            if let Some(token) = self.content_loading {
                let _ = self.webview.remove_ContentLoading(token);
            }
            if let Some(token) = self.navigation_completed {
                let _ = self.webview.remove_NavigationCompleted(token);
            }
            if let Some(token) = self.process {
                let _ = self.webview.remove_ProcessFailed(token);
            }
        }
    }
}

#[derive(Clone)]
struct WatchedHost {
    host: Host,
    instance: Arc<()>,
}

impl WatchedHost {
    fn with_current(&self, action: impl FnOnce(&Host)) {
        let current = OBSERVERS.with(|observers| {
            observers
                .borrow()
                .get(self.host.label())
                .is_some_and(|observer| Arc::ptr_eq(&observer.host.instance, &self.instance))
        });
        if current && self.host.is_current() {
            action(&self.host);
        }
    }
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        // HWND 在 WM_NCDESTROY 返回前不会复用。先从表中摘除，
        // 再在 RefCell 借用结束后调用原生解绑。
        let removed = OBSERVERS.with(|observers| {
            observers
                .borrow_mut()
                .extract_if(|_, observer| observer.hwnd == hwnd)
                .next()
                .map(|(_, observer)| observer)
        });
        if let Some(observer) = removed {
            if observer.host.host.is_current() {
                observer.host.host.reset();
            }
        }
    }
    // SAFETY: 继续执行同一 HWND 的标准子类过程链。
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

fn lost_host_renderer(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> bool {
    matches!(
        kind,
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
            | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
    )
}

#[derive(Default)]
struct Navigation {
    accept_initial_commit: bool,
    latest: Option<u64>,
    provisional: HashSet<u64>,
    can_restore: bool,
}

impl Navigation {
    fn started(&mut self, id: u64) {
        self.accept_initial_commit = false;
        if self.latest.is_none() {
            self.can_restore = true;
        }
        // 重定向沿用同一 ID，旧导航的重定向不替换当前导航。
        if self.provisional.insert(id) {
            self.latest = Some(id);
        }
    }

    fn content_loading(&mut self, id: u64) -> Option<bool> {
        let observed_start = self.provisional.remove(&id);
        if self.accept_initial_commit
            || self.latest == Some(id)
            || (self.latest.is_none() && observed_start)
        {
            *self = Self::default();
            Some(true)
        } else if self.latest.is_some() {
            // 另一导航提交后，不能再用当前导航的取消结果恢复旧文档。
            self.can_restore = false;
            Some(false)
        } else {
            None
        }
    }

    fn completed(&mut self, id: u64, canceled: bool) -> Option<bool> {
        if !self.provisional.remove(&id) || self.latest != Some(id) {
            return None;
        }
        self.latest = None;
        // 旧导航尚未退出 provisional 阶段时，不能确认当前文档会保留。
        Some(canceled && self.can_restore && self.provisional.is_empty())
    }
}

/// HWND 销毁时同步清理，无需按 label 手动解绑。
pub(super) fn install(platform: PlatformWebview, host: Host) -> Result<(), String> {
    let hwnd = host.window.hwnd().map_err(|e| e.to_string())?;
    // SAFETY: with_webview 在拥有控制器的 UI 线程调用。
    let core = unsafe { platform.controller().CoreWebView2() }.map_err(|e| e.to_string())?;
    observe(core, hwnd, host)
}

fn observe(core: ICoreWebView2, hwnd: HWND, host: Host) -> Result<(), String> {
    let already_installed = OBSERVERS.with(|observers| {
        observers
            .borrow()
            .get(host.label())
            .is_some_and(|observer| observer.hwnd == hwnd && observer.webview == core)
    });
    if already_installed {
        return Ok(());
    }

    host.reset();
    let label = host.label().to_owned();
    let previous = OBSERVERS.with(|observers| observers.borrow_mut().remove(&label));
    drop(previous);
    let host = WatchedHost {
        host,
        instance: Arc::new(()),
    };

    let mut observer = Observers {
        host: host.clone(),
        hwnd,
        webview: core,
        navigation: None,
        content_loading: None,
        navigation_completed: None,
        process: None,
        subclass_installed: false,
    };
    let mut token = 0;
    // 首次 NavigationStarting 可能早于安装，仍接受该实例首次提交。
    let pending = Rc::new(RefCell::new(Navigation {
        accept_initial_commit: true,
        ..Navigation::default()
    }));
    let navigation_host = host.clone();
    let navigation_pending = pending.clone();
    let navigation = NavigationStartingEventHandler::create(Box::new(move |_, args| {
        navigation_host.with_current(|host| {
            let mut id = 0;
            if args.is_some_and(|args| unsafe { args.NavigationId(&mut id) }.is_ok()) {
                navigation_pending.borrow_mut().started(id);
                host.set_navigation_pending(true);
            } else {
                *navigation_pending.borrow_mut() = Navigation::default();
                // 导航开始事件缺少身份时暂停接收，不能据此宣布旧文档已消失。
                host.reset();
            }
        });
        Ok(())
    }));
    // WebView2 将子帧导航单独派发给 FrameNavigationStarting。此处仅观察，
    // 不读 URI，也不写 Cancel，因此保留 Wry 的导航策略。
    unsafe {
        observer
            .webview
            .add_NavigationStarting(&navigation, &mut token)
    }
    .map_err(|e| format!("cannot observe host navigation: {e}"))?;
    observer.navigation = Some(token);

    let commit_host = host.clone();
    let commit_pending = pending.clone();
    let commit = ContentLoadingEventHandler::create(Box::new(move |_, args| {
        commit_host.with_current(|host| {
            let mut id = 0;
            // Wry 的 Started 回调丢弃了原生事件的错误页标记和导航 ID。
            let Some(args) = args.filter(|args| unsafe { args.NavigationId(&mut id) }.is_ok())
            else {
                *commit_pending.borrow_mut() = Navigation::default();
                host.page_committed(false);
                return;
            };
            let allow_startup = commit_pending.borrow_mut().content_loading(id);
            if let Some(allow_startup) = allow_startup {
                let mut is_error = windows::core::BOOL::default();
                host.page_committed(
                    allow_startup
                        && unsafe { args.IsErrorPage(&mut is_error) }.is_ok()
                        && !is_error.as_bool(),
                );
            }
        });
        Ok(())
    }));
    let mut token = 0;
    unsafe { observer.webview.add_ContentLoading(&commit, &mut token) }
        .map_err(|e| format!("cannot observe host document commit: {e}"))?;
    observer.content_loading = Some(token);

    let completed_host = host.clone();
    let completed_pending = pending.clone();
    let completed = NavigationCompletedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        completed_host.with_current(|host| {
            let mut id = 0;
            if unsafe { args.NavigationId(&mut id) }.is_err() {
                return;
            }
            let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
            let mut success = windows::core::BOOL::default();
            // 被取消的 provisional 导航会完成，但没有 ContentLoading。
            let canceled = unsafe { args.IsSuccess(&mut success) }.is_ok()
                && !success.as_bool()
                && unsafe { args.WebErrorStatus(&mut status) }.is_ok()
                && status == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED;
            let restore = completed_pending.borrow_mut().completed(id, canceled);
            if let Some(restore) = restore {
                if restore {
                    host.set_navigation_pending(false);
                } else {
                    // NavigationCompleted 本身不证明文档已经替换。交接身份在 ContentLoading 中更新。
                    host.reset();
                }
            }
        });
        Ok(())
    }));
    let mut token = 0;
    unsafe {
        observer
            .webview
            .add_NavigationCompleted(&completed, &mut token)
    }
    .map_err(|e| format!("cannot observe host navigation completion: {e}"))?;
    observer.navigation_completed = Some(token);

    let process_host = host.clone();
    let process = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        let known = args.is_some_and(|args| unsafe { args.ProcessFailedKind(&mut kind) }.is_ok());
        process_host.with_current(|host| {
            if !known || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE {
                *pending.borrow_mut() = Navigation::default();
                host.reset();
            } else if lost_host_renderer(kind) {
                *pending.borrow_mut() = Navigation::default();
                host.document_lost();
            }
        });
        Ok(())
    }));
    let mut token = 0;
    unsafe { observer.webview.add_ProcessFailed(&process, &mut token) }
        .map_err(|e| format!("cannot observe host process failures: {e}"))?;
    observer.process = Some(token);

    // SAFETY: hwnd 属于当前 UI 线程，回调在 WM_NCDESTROY 中移除自身。
    if !unsafe { SetWindowSubclass(hwnd, Some(window_proc), HOST_LIFECYCLE_SUBCLASS, 0) }.as_bool()
    {
        return Err("cannot observe host HWND destruction".to_owned());
    }
    observer.subclass_installed = true;
    OBSERVERS.with(|observers| {
        observers.borrow_mut().insert(label, observer);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
    };

    #[test]
    fn only_current_canceled_navigation_can_restore() {
        let mut pending = Navigation::default();
        pending.started(1);
        pending.started(2);
        pending.started(1);
        pending.started(2);
        assert_eq!(pending.completed(1, true), None);
        assert_eq!(pending.completed(2, true), Some(true));
        assert_eq!(pending.completed(2, true), None);

        pending.started(3);
        assert_eq!(pending.completed(3, false), Some(false));
    }

    #[test]
    fn document_commit_disarms_cancellation_recovery() {
        let mut pending = Navigation {
            accept_initial_commit: true,
            ..Navigation::default()
        };
        assert_eq!(pending.content_loading(1), Some(true));
        assert_eq!(pending.completed(1, true), None);

        // 正常页和错误页都经过这一转换，后续取消不能恢复旧文档。
        pending.started(2);
        assert_eq!(pending.content_loading(2), Some(true));
        assert_eq!(pending.completed(2, true), None);
    }

    #[test]
    fn overlapping_commit_invalidates_the_previous_document() {
        let mut pending = Navigation::default();
        pending.started(1);
        pending.started(2);
        assert_eq!(pending.content_loading(1), Some(false));
        assert_eq!(pending.completed(1, true), None);
        assert_eq!(pending.completed(2, true), Some(false));
    }

    #[test]
    fn current_cancellation_cannot_restore_while_an_older_navigation_may_commit() {
        let mut pending = Navigation::default();
        pending.started(1);
        pending.started(2);
        assert_eq!(pending.completed(2, true), Some(false));
        assert_eq!(pending.content_loading(1), Some(true));
        assert_eq!(pending.completed(1, true), None);
    }

    #[test]
    fn renderer_loss_discards_pending_navigation() {
        let mut pending = Navigation::default();
        pending.started(1);
        pending = Navigation::default();
        assert_eq!(pending.content_loading(1), None);
        assert_eq!(pending.completed(1, true), None);
    }

    #[test]
    fn only_host_process_exit_loses_the_document() {
        assert!(lost_host_renderer(
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
        ));
        assert!(lost_host_renderer(
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
        ));
        assert!(!lost_host_renderer(
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
        ));
        assert!(!lost_host_renderer(
            COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED
        ));
        assert!(!lost_host_renderer(
            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED
        ));
    }
}
