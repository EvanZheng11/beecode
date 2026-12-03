use tauri::WebviewWindow;

#[cfg(target_os = "linux")]
use self::linux as platform;
#[cfg(target_os = "macos")]
use self::macos as platform;
#[cfg(all(target_os = "windows", feature = "browser-child"))]
use self::windows as platform;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(all(target_os = "linux", feature = "browser-child"))]
pub(crate) use self::linux::is_workspace_view;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(all(target_os = "windows", feature = "browser-child"))]
mod windows;

#[cfg(any(
    target_os = "linux",
    target_os = "macos",
    all(target_os = "windows", feature = "browser-child")
))]
mod supported {
    use tauri::{Manager, WebviewWindow};

    use crate::browser::BrowserRegistry;

    #[derive(Clone)]
    pub(super) struct Host {
        pub window: WebviewWindow,
        pub on_document_lost: fn(&WebviewWindow),
    }

    impl Host {
        pub fn label(&self) -> &str {
            self.window.label()
        }

        pub fn is_current(&self) -> bool {
            self.window
                .app_handle()
                .get_webview_window(self.label())
                .is_some_and(|current| {
                    // Tauri 的 PartialEq 只比较 label，同一 WebView 实例的克隆共享资源表。
                    let installed = std::ptr::from_ref(&*self.window.resources_table());
                    let registered = std::ptr::from_ref(&*current.resources_table());
                    installed == registered
                })
        }

        pub fn reset(&self) {
            self.window
                .state::<BrowserRegistry>()
                .reset_transfer_ready(self.label());
        }

        #[cfg(any(
            target_os = "macos",
            all(target_os = "windows", feature = "browser-child")
        ))]
        pub fn set_navigation_pending(&self, pending: bool) {
            self.window
                .state::<BrowserRegistry>()
                .set_transfer_navigation_pending(self.label(), pending);
        }

        pub fn document_lost(&self) {
            self.reset();
            (self.on_document_lost)(&self.window);
        }

        pub fn page_committed(&self, allow_startup: bool) {
            self.document_lost();
            if allow_startup && self.is_current() {
                self.window
                    .state::<BrowserRegistry>()
                    .allow_transfer_startup(self.label());
            }
        }
    }
}

#[cfg(any(
    target_os = "linux",
    target_os = "macos",
    all(target_os = "windows", feature = "browser-child")
))]
use supported::Host;

/// 主窗口在 setup 中安装，动态窗口在 UI 线程创建后立即安装。
/// UI 线程上同步完成，其他线程提交给 UI 线程，已错过的提交不会补办。
/// 主文档提交和渲染进程退出都会先关闭门禁，再同步调用恢复回调。
/// 回调应只安排恢复，避免在其中导航或重入原生事件循环。
/// 可用的新主文档在回调返回后才开放启动握手。
pub(crate) fn install(window: &WebviewWindow, on_document_lost: fn(&WebviewWindow)) {
    #[cfg(any(
        target_os = "linux",
        target_os = "macos",
        all(target_os = "windows", feature = "browser-child")
    ))]
    {
        use tauri::Manager;

        let host = Host {
            window: window.clone(),
            on_document_lost,
        };
        if let Err(error) = window.with_webview(move |native| {
            if !host.is_current() || host.window.try_state::<super::BrowserRegistry>().is_none() {
                return;
            }
            if let Err(error) = platform::install(native, host.clone()) {
                host.reset();
                tracing::warn!(window = host.label(), %error, "宿主生命周期守卫安装失败");
            }
        }) {
            tracing::warn!(window = window.label(), %error, "无法访问宿主 WebView");
        }
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "macos",
        all(target_os = "windows", feature = "browser-child")
    )))]
    let _ = (window, on_document_lost);
}
