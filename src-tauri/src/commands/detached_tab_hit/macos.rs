#[cfg(target_os = "macos")]
pub(super) use native::hit;

#[cfg(target_os = "macos")]
mod native {
    use std::sync::mpsc::sync_channel;

    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;
    use objc2::runtime::NSObjectProtocol;
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSEvent, NSScreen, NSWindow};
    use objc2_foundation::{NSPoint, NSRect};
    use objc2_web_kit::WKWebView;
    use tauri::Manager;

    use super::super::{is_tab_window, CursorHit};
    use crate::app_error::AppCommandError;

    fn hit_error(detail: impl Into<String>) -> AppCommandError {
        AppCommandError::window("Failed to locate the tab drop target on macOS", detail)
    }

    pub(in super::super) fn hit(app: &tauri::AppHandle) -> Result<CursorHit, AppCommandError> {
        let mtm = MainThreadMarker::new()
            .ok_or_else(|| hit_error("AppKit cursor lookup requires the main thread"))?;
        let screen_point = NSEvent::mouseLocation();
        if !screen_point.x.is_finite() || !screen_point.y.is_finite() {
            return Err(hit_error("AppKit returned an invalid cursor position"));
        }

        // 0 表示不排除任何窗口，查询包括其他应用。
        let number = NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(screen_point, 0, mtm);
        let Ok(id) = u32::try_from(number) else {
            return Ok(CursorHit::Unsupported);
        };
        if id == 0 {
            return Ok(CursorHit::Unsupported);
        }
        let Some(target) = NSApplication::sharedApplication(mtm).windowWithWindowNumber(number) else {
            return Ok(CursorHit::Outside);
        };
        if !target.isOnActiveSpace() {
            return Ok(CursorHit::Unsupported);
        }

        for (label, window) in app.webview_windows() {
            if !is_tab_window(&label) {
                continue;
            }

            // 锁定的 Tauri/Wry 在主线程同步执行回调。回调缺失时应报错，避免等待主线程。
            let (tx, rx) = sync_channel(1);
            window
                .with_webview(move |platform| {
                    let result = (|| {
                        // SAFETY: Tauri 持有这些原生对象，引用只在主线程回调中使用。
                        let ns_window = unsafe { platform.ns_window().cast::<NSWindow>().as_ref() }
                            .ok_or_else(|| hit_error("Missing NSWindow handle"))?;
                        if ns_window.windowNumber() != number {
                            return Ok(None);
                        }
                        // SAFETY: 同一平台回调持有 WKWebView，引用不离开回调。
                        let view = unsafe { platform.inner().cast::<WKWebView>().as_ref() }
                            .ok_or_else(|| hit_error("Missing WKWebView handle"))?;
                        if view.isHiddenOrHasHiddenAncestor()
                            || !view
                                .window()
                                .as_deref()
                                .is_some_and(|owner| std::ptr::eq(owner, ns_window))
                        {
                            return Err(hit_error("WKWebView is not visible in the hit window"));
                        }
                        let window_point = ns_window.convertPointFromScreen(screen_point);
                        let point = view.convertPoint_fromView(window_point, None);
                        let bounds = view.bounds();
                        let zoom = if view.respondsToSelector(sel!(pageZoom)) {
                            // SAFETY: 当前 WebKit 支持该 getter，且此回调在主线程。
                            unsafe { view.pageZoom() }
                        } else {
                            1.0
                        };
                        super::viewport_css(
                            (point.x, point.y),
                            (bounds.origin.x, bounds.origin.y),
                            bounds.size.height,
                            view.isFlipped(),
                            zoom,
                        )
                        .map(Some)
                        .ok_or_else(|| hit_error("Invalid WKWebView viewport coordinates"))
                    })();
                    let _ = tx.send(result);
                })
                .map_err(|err| hit_error(err.to_string()))?;
            if let Some((x, y)) = rx
                .try_recv()
                .map_err(|err| hit_error(format!("WKWebView callback did not complete: {err}")))??
            {
                return if unobstructed(id, screen_point, mtm)? {
                    Ok(CursorHit::Window { label, x, y })
                } else {
                    Ok(CursorHit::Unsupported)
                };
            }
        }
        Ok(CursorHit::Outside)
    }

    fn unobstructed(
        target: u32,
        screen_point: NSPoint,
        mtm: MainThreadMarker,
    ) -> Result<bool, AppCommandError> {
        use core_foundation::dictionary::CFDictionaryRef;

        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
            fn CGRectMakeWithDictionaryRepresentation(
                dictionary: CFDictionaryRef,
                rect: *mut NSRect,
            ) -> bool;
        }
        const ON_SCREEN_ONLY: u32 = 1 << 0;

        // Quartz 和 AppKit 都使用点。Quartz 以主屏左上角为原点。
        let primary = NSScreen::screens(mtm)
            .firstObject()
            .ok_or_else(|| hit_error("AppKit did not report a primary screen"))?
            .frame();
        let point = NSPoint::new(screen_point.x, primary.size.height - screen_point.y);

        // AppKit 会跳过可穿透的窗口。Quartz 按从前到后的顺序列出在屏窗口；
        // 上方窗口的边界只能用来拒绝不确定的命中，不能据此挑选目标。
        // SAFETY: Quartz 返回 +1 的窗口字典数组，或在查询失败时返回空指针。
        let raw = unsafe { CGWindowListCopyWindowInfo(ON_SCREEN_ONLY, 0) };
        if raw.is_null() {
            return Err(hit_error("Quartz window list is unavailable"));
        }
        let list: CFArray<CFDictionary<CFString, CFType>> =
            unsafe { CFArray::wrap_under_create_rule(raw) };
        for window in list.iter() {
            let id = window
                .find(CFString::from_static_string("kCGWindowNumber"))
                .and_then(|value| value.downcast::<CFNumber>())
                .and_then(|number| number.to_i64())
                .ok_or_else(|| hit_error("Quartz window number is unavailable"))?;
            if id == i64::from(target) {
                return Ok(true);
            }
            let alpha = window
                .find(CFString::from_static_string("kCGWindowAlpha"))
                .and_then(|value| value.downcast::<CFNumber>())
                .and_then(|number| number.to_f64());
            if alpha == Some(0.0) {
                continue;
            }
            let bounds = window
                .find(CFString::from_static_string("kCGWindowBounds"))
                .and_then(|value| value.downcast::<CFDictionary>())
                .ok_or_else(|| hit_error("Quartz window bounds are unavailable"))?;
            let mut rect = NSRect::ZERO;
            // SAFETY: 字典存活，输出指针指向同 ABI 的 CGRect（NSRect）。
            if !unsafe {
                CGRectMakeWithDictionaryRepresentation(bounds.as_concrete_TypeRef(), &mut rect)
            } {
                return Err(hit_error("Quartz returned invalid window bounds"));
            }
            if point.x >= rect.origin.x
                && point.y >= rect.origin.y
                && point.x < rect.origin.x + rect.size.width
                && point.y < rect.origin.y + rect.size.height
            {
                return Ok(false);
            }
        }
        // 窗口可能在两次平台查询之间切换了 Space 或被隐藏。
        Ok(false)
    }
}

fn viewport_css(
    point: (f64, f64),
    origin: (f64, f64),
    height: f64,
    flipped: bool,
    page_zoom: f64,
) -> Option<(f64, f64)> {
    if !page_zoom.is_finite() || page_zoom <= 0.0 {
        return None;
    }
    let x = (point.0 - origin.0) / page_zoom;
    let local_y = point.1 - origin.1;
    let y = if flipped { local_y } else { height - local_y } / page_zoom;
    (x.is_finite() && y.is_finite()).then_some((x, y))
}

#[cfg(test)]
mod tests {
    use super::viewport_css;

    #[test]
    fn translates_both_appkit_orientations_to_the_css_top_left() {
        let origin = (12.0, 20.0);
        assert_eq!(
            viewport_css((30.5, 28.25), origin, 500.0, true, 1.0),
            Some((18.5, 8.25))
        );
        assert_eq!(
            viewport_css((30.5, 511.75), origin, 500.0, false, 1.0),
            Some((18.5, 8.25))
        );
    }

    #[test]
    fn accounts_for_page_zoom_and_preserves_outside_viewport_coordinates() {
        assert_eq!(
            viewport_css((20.0, 210.0), (0.0, 0.0), 200.0, false, 2.0),
            Some((10.0, -5.0))
        );
    }

    #[test]
    fn rejects_invalid_zoom_and_point() {
        assert_eq!(viewport_css((0.0, 0.0), (0.0, 0.0), 1.0, true, 0.0), None);
        assert_eq!(
            viewport_css((f64::NAN, 0.0), (0.0, 0.0), 1.0, true, 1.0),
            None
        );
    }
}
