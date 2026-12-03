use std::{cell::RefCell, collections::HashMap, rc::Rc};

use objc2::{
    define_class, ffi, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject, Sel},
    sel, DeclaredClass, MainThreadMarker, MainThreadOnly, Message,
};
use objc2_foundation::{NSError, NSURLErrorCancelled, NSURLErrorDomain};
use objc2_web_kit::{WKNavigation, WKNavigationDelegate, WKWebView};
use tauri::webview::PlatformWebview;

use super::Host;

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
    host: Host,
    instance: Rc<()>,
    provisional: RefCell<Option<Retained<WKNavigation>>>,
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
            if self.is_current(webview) {
                // WebKit 仅对主框架调用此公开方法，子框架走独立的通知。
                *self.ivars().provisional.borrow_mut() = navigation.map(WKNavigation::retain);
                self.ivars().host.set_navigation_pending(true);
            }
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

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn did_fail_provisional(
            &self,
            webview: &WKWebView,
            navigation: Option<&WKNavigation>,
            error: &NSError,
        ) {
            if let Some(inner) = self.ivars().original.load().filter(|delegate| {
                delegate.respondsToSelector(sel!(webView:didFailProvisionalNavigation:withError:))
            }) {
                // SAFETY: 原样转发 WebKit 在主线程交付的参数。
                unsafe {
                    let _: () = msg_send![
                        &*inner, webView: webview, didFailProvisionalNavigation: navigation, withError: error
                    ];
                }
            }

            if !self.is_current(webview) {
                return;
            }
            let mut provisional = self.ivars().provisional.borrow_mut();
            let Some((started, failed)) = provisional.as_deref().zip(navigation) else {
                return;
            };
            if !std::ptr::eq(started, failed) {
                return;
            }
            *provisional = None;
            drop(provisional);

            // 只恢复取消且仍未提交的导航。其他错误可能继续加载错误页。
            // SAFETY: NSURLErrorDomain 是 Foundation 导出的静态字符串。
            if error.code() == NSURLErrorCancelled && &*error.domain() == unsafe { NSURLErrorDomain }
            {
                self.ivars().host.set_navigation_pending(false);
            }
        }

        #[unsafe(method(webView:didCommitNavigation:))]
        fn did_commit(&self, webview: &WKWebView, navigation: Option<&WKNavigation>) {
            if self.is_current(webview) {
                *self.ivars().provisional.borrow_mut() = None;
                self.ivars().host.page_committed(true);
            }
            if let Some(inner) = self.ivars().original.load() {
                // SAFETY: 安装时确认原代理实现此方法。参数由 WebKit 交付。
                unsafe {
                    let _: () = msg_send![&*inner, webView: webview, didCommitNavigation: navigation];
                }
            }
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn process_terminated(&self, webview: &WKWebView) {
            if self.is_current(webview) {
                *self.ivars().provisional.borrow_mut() = None;
                self.ivars().host.document_lost();
            }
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
                        .get(self.ivars().host.label())
                        .is_some_and(|current| {
                            Rc::ptr_eq(&current.instance, &self.ivars().instance)
                        })
                })
                .unwrap_or(false)
            && self.ivars().host.is_current()
    }
}

impl Drop for HostNavigationDelegate {
    fn drop(&mut self) {
        let _ = DELEGATES.try_with(|delegates| {
            let mut delegates = delegates.borrow_mut();
            let ivars = self.ivars();
            if delegates
                .get(ivars.host.label())
                .is_some_and(|current| Rc::ptr_eq(&current.instance, &ivars.instance))
            {
                delegates.remove(ivars.host.label());
            }
        });
    }
}

/// 在 BrowserRegistry 就绪后和宿主首次提交前，于 UI 线程调用。安装失败时禁止握手。
/// Wry 销毁原导航代理时自动释放该实例的守卫。
pub(super) fn install(platform: PlatformWebview, host: Host) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("无法在后台线程访问 WKWebView")?;
    // SAFETY: Tauri 在 with_webview 回调期间持有此 WKWebView。
    let webview = platform.inner().cast::<WKWebView>();
    let webview = unsafe { webview.as_ref() }.ok_or("宿主 WKWebView 不存在")?;
    let label = host.label().to_owned();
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

    host.reset();
    let instance = Rc::new(());
    let pending = mtm
        .alloc::<HostNavigationDelegate>()
        .set_ivars(DelegateIvars {
            original: Weak::new(&*original),
            webview: webview as *const WKWebView as usize,
            host,
            instance: instance.clone(),
            provisional: RefCell::new(None),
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
