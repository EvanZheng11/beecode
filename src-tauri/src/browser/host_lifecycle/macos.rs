use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::mpsc,
};

use objc2::{
    define_class, ffi, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject, Sel},
    sel, DeclaredClass, MainThreadMarker, MainThreadOnly,
};
use objc2_web_kit::{WKNavigation, WKNavigationDelegate, WKWebView};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::browser::BrowserRegistry;

thread_local! {
    static DELEGATES: RefCell<HashMap<String, InstalledDelegate>> =
        RefCell::new(HashMap::new());
}

// Objective-C 以该静态变量的地址区分关联对象。
static ASSOCIATION_KEY: u8 = 0;

struct InstalledDelegate {
    instance: Rc<()>,
    delegate: Weak<HostNavigationDelegate>,
}

struct DelegateIvars {
    original: Weak<ProtocolObject<dyn WKNavigationDelegate>>,
    webview: usize,
    label: String,
    app: AppHandle,
    instance: Rc<()>,
    committing: Cell<bool>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = DelegateIvars]
    struct HostNavigationDelegate;

    unsafe impl NSObjectProtocol for HostNavigationDelegate {}

    impl HostNavigationDelegate {
        #[unsafe(method(respondsToSelector:))]
        fn responds_to_selector(&self, selector: Sel) -> bool {
            self.class().responds_to(selector)
                || self
                    .ivars()
                    .original
                    .load()
                    .is_some_and(|inner| inner.respondsToSelector(selector))
        }

        #[unsafe(method_id(forwardingTargetForSelector:))]
        fn forwarding_target_for_selector(
            &self,
            _selector: Sel,
        ) -> Option<Retained<ProtocolObject<dyn WKNavigationDelegate>>> {
            self.ivars().original.load()
        }
    }

    unsafe impl WKNavigationDelegate for HostNavigationDelegate {
        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn did_start(&self, webview: &WKWebView, navigation: Option<&WKNavigation>) {
            if !self.is_current(webview) {
                return;
            }
            // WebKit 仅对主框架调用此公开方法，子框架走独立的通知。
            self.reset_ready();
            if let Some(inner) = self.ivars().original.load().filter(|delegate| {
                delegate.respondsToSelector(sel!(webView:didStartProvisionalNavigation:))
            }) {
                // SAFETY: 原样转发 WebKit 在主线程交付的参数。
                unsafe {
                    let _: () =
                        msg_send![&*inner, webView: webview, didStartProvisionalNavigation: navigation];
                }
            }
        }

        #[unsafe(method(webView:didCommitNavigation:))]
        fn did_commit(&self, webview: &WKWebView, navigation: Option<&WKNavigation>) {
            if !self.is_current(webview) {
                return;
            }
            if let Some(inner) = self.ivars().original.load() {
                // Tauri 同步调用 PageLoad Started，但按 label 查找窗口。
                let was_committing = self.ivars().committing.replace(true);
                // SAFETY: 安装时确认原代理实现此方法。参数由 WebKit 交付。
                unsafe {
                    let _: () = msg_send![&*inner, webView: webview, didCommitNavigation: navigation];
                }
                self.ivars().committing.set(was_committing);
            }
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn process_terminated(&self, webview: &WKWebView) {
            if !self.is_current(webview) {
                return;
            }
            self.reset_ready();
            if let Some(inner) = self.ivars().original.load() {
                // SAFETY: 安装时确认原代理实现此方法，保留 Tauri 全局退出钩子。
                unsafe {
                    let _: () = msg_send![&*inner, webViewWebContentProcessDidTerminate: webview];
                }
            }
        }
    }
);

impl HostNavigationDelegate {
    fn is_current(&self, webview: &WKWebView) -> bool {
        self.ivars().webview == webview as *const WKWebView as usize
            && DELEGATES
                .try_with(|delegates| {
                    delegates
                        .borrow()
                        .get(&self.ivars().label)
                        .is_some_and(|current| {
                            Rc::ptr_eq(&current.instance, &self.ivars().instance)
                        })
                })
                .unwrap_or(false)
    }

    fn reset_ready(&self) {
        self.ivars()
            .app
            .state::<BrowserRegistry>()
            .reset_transfer_ready(&self.ivars().label);
    }
}

impl Drop for HostNavigationDelegate {
    fn drop(&mut self) {
        let _ = DELEGATES.try_with(|delegates| {
            let mut delegates = delegates.borrow_mut();
            let ivars = self.ivars();
            if delegates
                .get(&ivars.label)
                .is_some_and(|current| Rc::ptr_eq(&current.instance, &ivars.instance))
            {
                delegates.remove(&ivars.label);
            }
        });
    }
}

/// macOS 的 PageLoad Started 仅在此函数为真时允许文档执行迁移启动握手。
pub(crate) fn is_guarded_commit(label: &str) -> bool {
    DELEGATES
        .try_with(|delegates| {
            let delegate = delegates
                .borrow()
                .get(label)
                .and_then(|current| current.delegate.load());
            delegate.is_some_and(|delegate| delegate.ivars().committing.get())
        })
        .unwrap_or(false)
}

/// 在 BrowserRegistry 就绪后和宿主首次提交前，于 UI 线程调用。安装失败时禁止握手。
/// Wry 销毁原导航代理时自动释放该实例的守卫。
pub(crate) fn install(window: &WebviewWindow) -> Result<(), String> {
    MainThreadMarker::new().ok_or("宿主生命周期守卫只能在 UI 线程安装")?;
    let label = window.label().to_owned();
    let app = window.app_handle().clone();
    if app.try_state::<BrowserRegistry>().is_none() {
        return Err("浏览器注册表尚未初始化".into());
    }
    let (send, recv) = mpsc::sync_channel(1);
    window
        .with_webview(move |platform| {
            let _ = send.send(install_native(platform.inner().cast(), label, app));
        })
        .map_err(|err| err.to_string())?;
    // 锁定版 Tauri/Wry 在 UI 线程同步执行 with_webview。视图已销毁时不会执行回调。
    recv.try_recv().map_err(|_| "无法访问宿主 WKWebView")?
}

fn install_native(webview: *const WKWebView, label: String, app: AppHandle) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("无法在后台线程访问 WKWebView")?;
    // SAFETY: Tauri 在 with_webview 回调期间持有此 WKWebView。
    let webview = unsafe { webview.as_ref() }.ok_or("宿主 WKWebView 不存在")?;
    // SAFETY: 活跃的 WKWebView，当前处于 UI 线程。
    let original = unsafe { webview.navigationDelegate() }.ok_or("宿主导航代理不存在")?;
    let raw = Retained::as_ptr(&original).cast::<AnyObject>();
    let current = DELEGATES.with(|delegates| {
        delegates
            .borrow()
            .get(&label)
            .and_then(|current| current.delegate.load())
    });
    let already_installed = current.as_ref().and_then(|current| {
        (current.ivars().webview == webview as *const WKWebView as usize)
            .then(|| Retained::as_ptr(current).cast::<AnyObject>() == raw)
    });
    match already_installed {
        Some(true) => return Ok(()),
        Some(false) => return Err("宿主生命周期代理已被替换".into()),
        None => {}
    }
    if !original.respondsToSelector(sel!(webView:didCommitNavigation:))
        || !original.respondsToSelector(sel!(webViewWebContentProcessDidTerminate:))
    {
        return Err("宿主导航代理缺少 Wry 生命周期方法".into());
    }

    let instance = Rc::new(());
    let pending = mtm
        .alloc::<HostNavigationDelegate>()
        .set_ivars(DelegateIvars {
            original: Weak::new(&*original),
            webview: webview as *const WKWebView as usize,
            label: label.clone(),
            app,
            instance: instance.clone(),
            committing: Cell::new(false),
        });
    // SAFETY: 基类 NSObject 仅做常规初始化。
    let delegate: Retained<HostNavigationDelegate> = unsafe { msg_send![super(pending), init] };
    DELEGATES.with(|delegates| {
        delegates.borrow_mut().insert(
            label,
            InstalledDelegate {
                instance,
                delegate: Weak::new(&*delegate),
            },
        )
    });
    // SAFETY: 活跃的 Objective-C 对象，当前处于 UI 线程。Wry 强持有原代理，
    // 原代理持有守卫，守卫只弱持有原代理。WKWebView 的 delegate 属性为弱引用。
    unsafe {
        ffi::objc_setAssociatedObject(
            raw.cast_mut(),
            (&ASSOCIATION_KEY as *const u8).cast(),
            Retained::as_ptr(&delegate).cast::<AnyObject>().cast_mut(),
            ffi::OBJC_ASSOCIATION_RETAIN_NONATOMIC,
        );
        webview.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    }
    Ok(())
}
