use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};

use gtk::gdk;
use gtk::prelude::*;
use tauri::{AppHandle, Manager};
use webkit2gtk::{SettingsExt, WebViewExt};

use super::{is_tab_window, CursorHit};
use crate::app_error::AppCommandError;

type Xid = c_ulong;

extern "C" {
    fn gdk_x11_display_get_xdisplay(display: *mut gdk::ffi::GdkDisplay) -> *mut c_void;
    fn gdk_x11_display_grab(display: *mut gdk::ffi::GdkDisplay);
    fn gdk_x11_display_ungrab(display: *mut gdk::ffi::GdkDisplay);
    fn gdk_x11_display_error_trap_push(display: *mut gdk::ffi::GdkDisplay);
    fn gdk_x11_display_error_trap_pop(display: *mut gdk::ffi::GdkDisplay) -> c_int;
    fn gdk_x11_window_get_xid(window: *mut gdk::ffi::GdkWindow) -> Xid;
}

#[link(name = "X11")]
extern "C" {
    fn XQueryExtension(
        display: *mut c_void,
        name: *const c_char,
        major_opcode: *mut c_int,
        first_event: *mut c_int,
        first_error: *mut c_int,
    ) -> c_int;
    fn XQueryPointer(
        display: *mut c_void,
        window: Xid,
        root: *mut Xid,
        child: *mut Xid,
        root_x: *mut c_int,
        root_y: *mut c_int,
        window_x: *mut c_int,
        window_y: *mut c_int,
        mask: *mut c_uint,
    ) -> c_int;
}

fn hit_error(detail: impl Into<String>) -> AppCommandError {
    AppCommandError::window("Failed to locate the tab drop target", detail)
}

pub(crate) fn uses_native_drag() -> bool {
    let Some(display) = gdk::Display::default().filter(|display| !display.is_closed()) else {
        return false;
    };
    match display.type_().name() {
        "GdkWaylandDisplay" => true,
        "GdkX11Display" => {
            // XWayland 也不能靠 X11 枚举合成器上的其它窗口。
            let xdisplay = unsafe { gdk_x11_display_get_xdisplay(display.as_ptr()) };
            !xdisplay.is_null() && is_xwayland(&display, xdisplay)
        }
        _ => false,
    }
}

pub(super) fn hit(app: &AppHandle) -> Result<CursorHit, AppCommandError> {
    let display = gdk::Display::default().ok_or_else(|| hit_error("No GDK display"))?;
    if display.is_closed() {
        return Err(hit_error("The GDK display is closed"));
    }
    if display.type_().name() != "GdkX11Display" {
        return Ok(CursorHit::Unsupported);
    }

    // 指针位置来自当前 GDK 使用的同一条 X11 连接。
    let xdisplay = unsafe { gdk_x11_display_get_xdisplay(display.as_ptr()) };
    if xdisplay.is_null() {
        return Err(hit_error("No X11 display connection"));
    }
    if is_xwayland(&display, xdisplay) {
        return Ok(CursorHit::Unsupported);
    }
    let root = display
        .default_screen()
        .root_window()
        .ok_or_else(|| hit_error("No X11 root window"))?;
    let root = unsafe { gdk_x11_window_get_xid(root.as_ptr()) };

    let mut candidates = HashMap::new();
    for (label, window) in app.webview_windows() {
        if !is_tab_window(&label) {
            continue;
        }
        let gtk_window = window.gtk_window().map_err(|e| hit_error(e.to_string()))?;
        if gtk_window.display() != display || !gtk_window.is_mapped() {
            continue;
        }
        let gdk_window = gtk_window
            .window()
            .ok_or_else(|| hit_error("Mapped GTK window has no native window"))?;
        let xid = unsafe { gdk_x11_window_get_xid(gdk_window.as_ptr()) };
        candidates.insert(xid, (label, window, gdk_window.scale_factor()));
    }

    let Some((xid, (x, y))) =
        pointer_target(&display, xdisplay, root, |xid| candidates.contains_key(&xid))?
    else {
        return Ok(CursorHit::Outside);
    };
    let (label, window, scale) = &candidates[&xid];
    let scale = *scale;

    // 当前 Tauri/Wry 在主线程同步执行 with_webview；回调缺失时按查询失败处理。
    let (send, mut receive) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |platform| {
            let _ = send.send(viewport_point(&platform.inner(), scale, (x, y)));
        })
        .map_err(|e| hit_error(e.to_string()))?;
    let (x, y) = receive
        .try_recv()
        .map_err(|e| hit_error(format!("Could not access the target WebView: {e}")))??;
    Ok(CursorHit::Window {
        label: label.clone(),
        x,
        y,
    })
}

fn is_xwayland(display: &gdk::Display, xdisplay: *mut c_void) -> bool {
    // 旧版 XWayland 可能未公布扩展，检查会话环境和 RandR 输出名。
    if std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland")
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|name| !name.is_empty())
        || (0..display.n_monitors()).any(|index| {
            display
                .monitor(index)
                .and_then(|monitor| monitor.model())
                .is_some_and(|name| name.starts_with("XWAYLAND"))
        })
    {
        return true;
    }
    let (mut opcode, mut event, mut error) = (0, 0, 0);
    unsafe {
        XQueryExtension(
            xdisplay,
            c"XWAYLAND".as_ptr(),
            &mut opcode,
            &mut event,
            &mut error,
        ) != 0
    }
}

type Point = (i32, i32);

#[derive(Default)]
struct Pointer {
    root: Xid,
    child: Xid,
    root_point: Point,
    window_point: Point,
    same_screen: bool,
}

fn query_pointer(xdisplay: *mut c_void, window: Xid) -> Pointer {
    let mut pointer = Pointer::default();
    let mut mask = 0;
    pointer.same_screen = unsafe {
        XQueryPointer(
            xdisplay,
            window,
            &mut pointer.root,
            &mut pointer.child,
            &mut pointer.root_point.0,
            &mut pointer.root_point.1,
            &mut pointer.window_point.0,
            &mut pointer.window_point.1,
            &mut mask,
        ) != 0
    };
    pointer
}

fn pointer_target(
    display: &gdk::Display,
    xdisplay: *mut c_void,
    root: Xid,
    is_candidate: impl Fn(Xid) -> bool,
) -> Result<Option<(Xid, Point)>, AppCommandError> {
    let display = display.as_ptr();
    // 固定 X11 窗口层叠顺序，避免遍历 WM 边框时窗口被重排。
    unsafe {
        gdk_x11_display_error_trap_push(display);
        gdk_x11_display_grab(display);
    }
    let result = walk_pointer(root, |xid| query_pointer(xdisplay, xid), is_candidate);
    let error = unsafe {
        gdk_x11_display_ungrab(display);
        gdk_x11_display_error_trap_pop(display)
    };
    if error != 0 {
        return Err(hit_error(format!("X11 pointer query failed: {error}")));
    }
    result
}

fn walk_pointer(
    root: Xid,
    mut query: impl FnMut(Xid) -> Pointer,
    is_candidate: impl Fn(Xid) -> bool,
) -> Result<Option<(Xid, Point)>, AppCommandError> {
    let mut pointer = query(root);
    if !pointer.same_screen && pointer.root != 0 && pointer.root != root {
        pointer = query(pointer.root);
    }
    if !pointer.same_screen {
        return Err(hit_error("Could not resolve the pointer's X11 screen"));
    }
    let snapshot = (pointer.root, pointer.root_point);
    // 只沿最上层指针窗口分支向下，兼容由窗口管理器重新挂载的窗口。
    while pointer.child != 0 {
        let child = pointer.child;
        pointer = query(child);
        if !pointer.same_screen || (pointer.root, pointer.root_point) != snapshot {
            return Err(hit_error("Pointer moved during the X11 hit test"));
        }
        if is_candidate(child) {
            return Ok(Some((child, pointer.window_point)));
        }
    }
    Ok(None)
}

fn viewport_point(
    view: &webkit2gtk::WebView,
    scale: i32,
    point: Point,
) -> Result<(f64, f64), AppCommandError> {
    if !view.is_mapped() {
        return Err(hit_error("Target WebView is not mapped"));
    }
    let window = view
        .toplevel()
        .ok_or_else(|| hit_error("Target WebView has no GTK toplevel"))?;
    let (x, y) = view
        .translate_coordinates(&window, 0, 0)
        .ok_or_else(|| hit_error("Could not translate the target WebView origin"))?;
    let allocation = window.allocation();
    let settings = WebViewExt::settings(view)
        .ok_or_else(|| hit_error("Target WebView has no settings"))?;
    let zoom = if settings.is_zoom_text_only() {
        1.0
    } else {
        view.zoom_level()
    };
    css_point(
        point,
        (x + allocation.x(), y + allocation.y()),
        scale,
        zoom,
    )
}

fn css_point(
    (physical_x, physical_y): Point,
    (origin_x, origin_y): Point,
    scale: i32,
    zoom: f64,
) -> Result<(f64, f64), AppCommandError> {
    if scale <= 0 || !zoom.is_finite() || zoom <= 0.0 {
        return Err(hit_error("Invalid target WebView geometry or scale"));
    }
    let x = f64::from(physical_x) / f64::from(scale) - f64::from(origin_x);
    let y = f64::from(physical_y) / f64::from(scale) - f64::from(origin_y);
    Ok((x / zoom, y / zoom))
}

#[cfg(test)]
mod tests {
    use super::{css_point, walk_pointer, Pointer, Xid};

    fn at(child: Xid, window_point: (i32, i32)) -> Pointer {
        Pointer {
            root: 1,
            child,
            root_point: (50, 70),
            window_point,
            same_screen: true,
        }
    }

    #[test]
    fn follows_the_top_branch_through_the_window_manager_frame() {
        let hit = walk_pointer(
            1,
            |xid| match xid {
                1 => at(2, (50, 70)),
                2 => at(3, (20, 45)),
                3 => at(4, (11, 24)),
                _ => panic!("must stop at the app toplevel"),
            },
            |xid| xid == 3,
        )
        .unwrap();
        assert_eq!(hit, Some((3, (11, 24))));
    }

    #[test]
    fn does_not_search_beneath_a_foreign_window() {
        let hit = walk_pointer(
            1,
            |xid| match xid {
                1 => at(7, (50, 70)),
                7 => at(0, (10, 8)),
                _ => panic!("must not query a sibling below the foreign window"),
            },
            |xid| xid == 3,
        )
        .unwrap();
        assert_eq!(hit, None);
    }

    #[test]
    fn rejects_a_pointer_movement_instead_of_returning_outside() {
        assert!(walk_pointer(
            1,
            |xid| {
                if xid == 1 {
                    at(2, (50, 70))
                } else {
                    Pointer {
                        root_point: (51, 70),
                        ..at(0, (1, 0))
                    }
                }
            },
            |_| false,
        )
        .is_err());
    }

    #[test]
    fn css_coordinates_account_for_widget_origin_scale_and_page_zoom() {
        assert_eq!(
            css_point((51, 85), (10, 20), 2, 1.25).unwrap(),
            (12.4, 18.0)
        );
        assert_eq!(
            css_point((19, 40), (10, 20), 2, 1.0).unwrap(),
            (-0.5, 0.0)
        );
        assert!(css_point((0, 0), (0, 0), 2, f64::NAN).is_err());
    }
}
