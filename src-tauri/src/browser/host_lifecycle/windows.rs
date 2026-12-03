use std::{cell::RefCell, collections::HashMap, sync::Arc};

use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::{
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

use crate::browser::BrowserRegistry;

thread_local! {
    static OBSERVERS: RefCell<HashMap<String, Observers>> = RefCell::new(HashMap::new());
}

const HOST_LIFECYCLE_SUBCLASS: usize = 1;

struct Observers {
    host: Host,
    hwnd: HWND,
    webview: ICoreWebView2,
    navigation: Option<i64>,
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
            if let Some(token) = self.process {
                let _ = self.webview.remove_ProcessFailed(token);
            }
        }
    }
}

#[derive(Clone)]
struct Host {
    app: AppHandle,
    label: String,
    instance: Arc<()>,
}

impl Host {
    fn reset_if_current(&self) {
        let current = OBSERVERS.with(|observers| {
            observers
                .borrow()
                .get(&self.label)
                .is_some_and(|observer| Arc::ptr_eq(&observer.host.instance, &self.instance))
        });
        if current {
            self.reset();
        }
    }

    fn reset(&self) {
        self.app
            .state::<BrowserRegistry>()
            .reset_transfer_ready(&self.label);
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
            observer.host.reset();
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
            | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
    )
}

/// 在宿主 UI 线程调用；只有成功安装后，调用方才可开放当前文档的启动门禁。
/// 若返回错误，当前宿主的调用方须确保接收资格保持关闭。
/// HWND 销毁时同步清理，无需按 label 手动解绑。
pub(crate) fn install(window: &WebviewWindow) -> Result<(), String> {
    window
        .try_state::<BrowserRegistry>()
        .ok_or("browser registry must be managed before observing the host")?;
    let host = Host {
        app: window.app_handle().clone(),
        label: window.label().to_owned(),
        instance: Arc::new(()),
    };

    // 锁定版本的 Tauri/Wry 在 UI 线程同步执行 with_webview。找不到
    // 原生实例或从后台线程调用时，不能把派发成功当成安装成功。
    let (send, receive) = std::sync::mpsc::channel();
    let caller = std::thread::current().id();
    let native_window = window.clone();
    window
        .with_webview(move |platform| {
            if std::thread::current().id() != caller {
                return;
            }
            let result = (|| {
                let hwnd = native_window
                    .hwnd()
                    .map_err(|e| format!("cannot access host HWND: {e}"))?;
                // SAFETY: with_webview 在拥有控制器的 UI 线程调用。
                let core = unsafe { platform.controller().CoreWebView2() }
                    .map_err(|e| format!("cannot access host ICoreWebView2: {e}"))?;
                observe(core, hwnd, host)
            })();
            let _ = send.send(result);
        })
        .map_err(|e| format!("cannot access host WebView2: {e}"))?;
    receive
        .try_recv()
        .map_err(|_| "host WebView2 is unavailable on the UI thread".to_owned())?
}

fn observe(core: ICoreWebView2, hwnd: HWND, host: Host) -> Result<(), String> {
    let already_installed = OBSERVERS.with(|observers| {
        observers
            .borrow()
            .get(&host.label)
            .is_some_and(|observer| observer.hwnd == hwnd && observer.webview == core)
    });
    if already_installed {
        return Ok(());
    }

    host.reset();
    let previous = OBSERVERS.with(|observers| observers.borrow_mut().remove(&host.label));
    drop(previous);

    let mut observer = Observers {
        host: host.clone(),
        hwnd,
        webview: core,
        navigation: None,
        process: None,
        subclass_installed: false,
    };
    let mut token = 0;
    let navigation_host = host.clone();
    let navigation = NavigationStartingEventHandler::create(Box::new(move |_, _| {
        navigation_host.reset_if_current();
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

    let process_host = host.clone();
    let process = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        // 无法识别故障来源时保守撤销接收资格。
        if args.is_none_or(|args| {
            unsafe { args.ProcessFailedKind(&mut kind) }.is_err() || lost_host_renderer(kind)
        }) {
            process_host.reset_if_current();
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
        observers.borrow_mut().insert(host.label, observer);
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
    fn only_host_process_failures_revoke_ready() {
        assert!(lost_host_renderer(
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
        ));
        assert!(lost_host_renderer(
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
        ));
        assert!(lost_host_renderer(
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
