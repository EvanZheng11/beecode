use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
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
    },
    NavigationStartingEventHandler, ProcessFailedEventHandler,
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
        process: None,
        subclass_installed: false,
    };
    let mut token = 0;
    // 首次 NavigationStarting 可能早于宿主构建返回。此时仍可接受同一
    // 原生实例的 ContentLoading。观察到新导航后，只接受最新的 ID。
    let pending = Rc::new(Cell::new(Ok(None)));
    let navigation_host = host.clone();
    let navigation_pending = pending.clone();
    let navigation = NavigationStartingEventHandler::create(Box::new(move |_, args| {
        navigation_host.with_current(|host| {
            let mut id = 0;
            let id_read = args.is_some_and(|args| unsafe { args.NavigationId(&mut id) }.is_ok());
            navigation_pending.set(if id_read { Ok(Some(id)) } else { Err(()) });
            host.reset();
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
        let Some(args) = args else { return Ok(()) };
        commit_host.with_current(|host| {
            let mut id = 0;
            // Wry 的 Started 回调丢弃了原生事件的错误页标记和导航 ID。
            if unsafe { args.NavigationId(&mut id) }.is_err()
                || !commit_pending
                    .get()
                    .is_ok_and(|pending_id| pending_id.is_none_or(|pending| pending == id))
            {
                return;
            }
            let mut is_error = windows::core::BOOL::default();
            host.page_committed(
                unsafe { args.IsErrorPage(&mut is_error) }.is_ok() && !is_error.as_bool(),
            );
        });
        Ok(())
    }));
    let mut token = 0;
    unsafe { observer.webview.add_ContentLoading(&commit, &mut token) }
        .map_err(|e| format!("cannot observe host document commit: {e}"))?;
    observer.content_loading = Some(token);

    let process_host = host.clone();
    let process = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        if args.is_none_or(|args| unsafe { args.ProcessFailedKind(&mut kind) }.is_err()) {
            process_host.with_current(Host::reset);
        } else if lost_host_renderer(kind) {
            process_host.with_current(|host| {
                pending.set(Err(()));
                host.document_lost();
            });
        } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE {
            process_host.with_current(Host::reset);
        }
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
