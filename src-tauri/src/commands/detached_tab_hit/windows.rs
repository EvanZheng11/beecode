use std::{collections::HashSet, sync::mpsc};

use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller3, COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS,
};
use windows::{
    core::Interface,
    Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::{
            Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
            Gdi::{PtInRect, ScreenToClient},
        },
        System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER},
        UI::{
            Shell::{IVirtualDesktopManager, VirtualDesktopManager},
            WindowsAndMessaging::{
                GetAncestor, GetCursorPos, GetDesktopWindow, GetTopWindow, GetWindowRect, IsChild,
                IsIconic, IsWindowVisible, WindowFromPoint, GA_ROOT, GW_HWNDNEXT,
            },
        },
    },
};
use windows_sys::Win32::{
    Foundation::{GetLastError, SetLastError},
    UI::WindowsAndMessaging::GetWindow,
};

use super::{is_tab_window, CursorHit};
use crate::app_error::AppCommandError;

fn hit_error(operation: &str, detail: impl std::fmt::Display) -> AppCommandError {
    AppCommandError::window(
        "Failed to resolve tab drop target",
        format!("{operation}: {detail}"),
    )
}

fn cloaked(hwnd: HWND) -> Result<bool, AppCommandError> {
    let mut mask = 0u32;
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut mask as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
    }
    .map_err(|e| hit_error("DwmGetWindowAttribute(DWMWA_CLOAKED)", e))?;
    Ok(mask != 0)
}

fn clear_above(root: HWND, desktop: HWND, screen: POINT) -> Result<bool, AppCommandError> {
    // WindowFromPoint 会跳过禁用窗口。按系统 Z 序检查上方窗口；
    // 矩形重叠但实际像素是否遮挡不明时，保留源页签。
    let mut above = unsafe { GetTopWindow(None) }.map_err(|e| hit_error("GetTopWindow", e))?;
    let mut visited = HashSet::new();
    while above != root {
        if !visited.insert(above.0) {
            return Err(hit_error(
                "GetWindow",
                "window Z order changed while reading it",
            ));
        }
        if unsafe { IsWindowVisible(above).as_bool() && !IsIconic(above).as_bool() } {
            let mut rect = RECT::default();
            unsafe { GetWindowRect(above, &mut rect) }
                .map_err(|e| hit_error("GetWindowRect", e))?;
            if unsafe { PtInRect(&rect, screen).as_bool() } && !cloaked(above)? {
                return Ok(false);
            }
        }

        // Z 序末尾的空句柄与 API 失败需要区分。
        unsafe { SetLastError(0) };
        let next = unsafe { GetWindow(above.0, GW_HWNDNEXT.0) };
        if next.is_null() {
            let error = unsafe { GetLastError() };
            if error == 0 && root == desktop {
                return Ok(true);
            }
            return Err(hit_error(
                "GetWindow",
                format!("hit window missing from Z order (Win32 error {error})"),
            ));
        }
        above = HWND(next);
    }
    Ok(true)
}

pub(super) fn hit(app: &AppHandle) -> Result<CursorHit, AppCommandError> {
    let mut screen = POINT::default();
    unsafe { GetCursorPos(&mut screen) }.map_err(|e| hit_error("GetCursorPos", e))?;
    let native_hit = unsafe { WindowFromPoint(screen) };
    if native_hit.is_invalid() {
        return Ok(CursorHit::Unsupported);
    }
    let desktop = unsafe { GetDesktopWindow() };
    let root = if native_hit == desktop {
        desktop
    } else {
        // GA_ROOT 只沿父子关系查找，独立拥有的弹窗不会被映射回其所有者。
        unsafe { GetAncestor(native_hit, GA_ROOT) }
    };
    if root.is_invalid() {
        return Err(hit_error("GetAncestor(GA_ROOT)", "missing root window"));
    }
    if (root != desktop && cloaked(root)?) || !clear_above(root, desktop, screen)? {
        return Ok(CursorHit::Unsupported);
    }

    let mut target = None;
    for (label, window) in app.webview_windows() {
        if !is_tab_window(&label) {
            continue;
        }
        if window.hwnd().map_err(|e| hit_error("hwnd", e))? == root {
            target = Some(window);
            break;
        }
    }
    let Some(target) = target else {
        return Ok(CursorHit::Outside);
    };

    let desktops: IVirtualDesktopManager =
        unsafe { CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| hit_error("CoCreateInstance(VirtualDesktopManager)", e))?;
    if !unsafe { desktops.IsWindowOnCurrentVirtualDesktop(root) }
        .map_err(|e| hit_error("IsWindowOnCurrentVirtualDesktop", e))?
        .as_bool()
    {
        return Ok(CursorHit::Unsupported);
    }
    webview_hit(&target, screen, native_hit)
}

fn webview_hit(
    target: &WebviewWindow,
    screen: POINT,
    native_hit: HWND,
) -> Result<CursorHit, AppCommandError> {
    let label = target.label().to_owned();
    let hit_id = native_hit.0 as usize;
    let (tx, rx) = mpsc::sync_channel(1);
    target
        .with_webview(move |webview| {
            let result = (|| {
                let controller = webview.controller();
                let controller3 = controller
                    .cast::<ICoreWebView2Controller3>()
                    .map_err(|e| hit_error("ICoreWebView2Controller3", e))?;
                let mut bounds_mode = Default::default();
                let mut bounds = RECT::default();
                let mut parent = HWND::default();
                let (mut raster_scale, mut zoom) = (0.0, 0.0);
                unsafe {
                    controller3
                        .BoundsMode(&mut bounds_mode)
                        .map_err(|e| hit_error("BoundsMode", e))?;
                    if bounds_mode != COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS {
                        return Ok(CursorHit::Unsupported);
                    }
                    controller
                        .ParentWindow(&mut parent)
                        .map_err(|e| hit_error("ParentWindow", e))?;
                    controller
                        .Bounds(&mut bounds)
                        .map_err(|e| hit_error("Bounds", e))?;
                    controller3
                        .RasterizationScale(&mut raster_scale)
                        .map_err(|e| hit_error("RasterizationScale", e))?;
                    controller
                        .ZoomFactor(&mut zoom)
                        .map_err(|e| hit_error("ZoomFactor", e))?;
                }
                let mut client = screen;
                unsafe { ScreenToClient(parent, &mut client) }
                    .ok()
                    .map_err(|e| hit_error("ScreenToClient", e))?;
                let native_hit = HWND(hit_id as *mut _);
                if unsafe { PtInRect(&bounds, client).as_bool() }
                    && native_hit != parent
                    && !unsafe { IsChild(parent, native_hit).as_bool() }
                {
                    return Ok(CursorHit::Unsupported);
                }
                let (x, y) = viewport_css(
                    (client.x, client.y),
                    (bounds.left, bounds.top),
                    raster_scale,
                    zoom,
                )
                .ok_or_else(|| {
                    hit_error("WebView2 scale", "invalid rasterization scale or zoom")
                })?;
                Ok(CursorHit::Window { label, x, y })
            })();
            let _ = tx.send(result);
        })
        .map_err(|e| hit_error("with_webview", e))?;
    // 锁定的 Tauri Wry runtime 在 UI 线程同步执行回调。窗口消失时不能阻塞 UI。
    rx.try_recv().map_err(|e| hit_error("with_webview", e))?
}

fn viewport_css(
    client: (i32, i32),
    origin: (i32, i32),
    raster_scale: f64,
    zoom: f64,
) -> Option<(f64, f64)> {
    let scale = raster_scale * zoom;
    (raster_scale > 0.0 && zoom > 0.0 && scale.is_finite() && scale > 0.0).then(|| {
        (
            (f64::from(client.0) - f64::from(origin.0)) / scale,
            (f64::from(client.1) - f64::from(origin.1)) / scale,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::viewport_css;

    #[test]
    fn converts_webview_origin_and_target_dpi_with_page_zoom() {
        assert_eq!(
            viewport_css((46, 29), (16, 14), 1.5, 1.25),
            Some((16.0, 8.0))
        );
    }

    #[test]
    fn preserves_negative_offsets_outside_the_viewport() {
        assert_eq!(
            viewport_css((-30, 18), (0, 20), 2.0, 1.0),
            Some((-15.0, -1.0))
        );
    }

    #[test]
    fn rejects_invalid_scale_or_zoom() {
        assert_eq!(viewport_css((0, 0), (0, 0), 0.0, 1.0), None);
        assert_eq!(viewport_css((0, 0), (0, 0), 1.0, f64::NAN), None);
        assert_eq!(viewport_css((0, 0), (0, 0), -1.0, -1.0), None);
    }
}
