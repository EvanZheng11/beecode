//! Wry child surfaces backed by GTK widgets. The overlay leaves the workspace
//! webview in charge of the window size; the fixed layer positions browser
//! pages above it without creating an X11 child window (also works on Wayland).

use std::{cell::RefCell, rc::Rc, sync::Arc};

use gtk::{gdk, prelude::*};
use tauri::WebviewWindow;
use tauri_runtime_wry::wry::{self, WebViewExtUnix};

use super::linux;
use super::{NavigationSink, PageCloseSink};
use crate::browser::channel::{self, MessageSink};
use crate::browser::surface::{PointerFailure, PointerGesture};
use crate::browser::types::Bounds;

const OVERLAY_NAME: &str = "codeg-browser-overlay";
const WEBKIT_DRAG_DATA: &str = "org.webkitgtk.WebKit.custom-pasteboard-data";

/// Get the browser layer of this workspace, creating it on first use. Main
/// thread only. GTK owns the layer, so destroying the owner releases it too.
pub fn container(owner: &WebviewWindow) -> Result<gtk::Fixed, String> {
    let window = owner.gtk_window().map_err(|e| e.to_string())?;
    if let Some(overlay) = window.child().filter(|w| w.widget_name() == OVERLAY_NAME) {
        return overlay
            .downcast::<gtk::Overlay>()
            .map_err(|_| "browser layer is not a GTK overlay".to_string())?
            .children()
            .into_iter()
            .find_map(|w| w.downcast::<gtk::Fixed>().ok())
            .ok_or_else(|| "browser overlay has no fixed layer".to_string());
    }
    let vbox = owner.default_vbox().map_err(|e| e.to_string())?;
    let workspace = vbox
        .children()
        .into_iter()
        .find(|w| w.is::<webkit2gtk::WebView>())
        .ok_or("workspace webview is missing from its GTK container")?;
    Ok(attach_container(window.upcast_ref(), &vbox, &workspace))
}

pub fn transfer_to(
    webview: &wry::WebView,
    target: &WebviewWindow,
    visible: bool,
) -> Result<(), String> {
    let page = webview.webview();
    let source = page
        .parent()
        .and_then(|parent| parent.downcast::<gtk::Fixed>().ok())
        .ok_or("browser surface is detached")?;
    let target = container(target)?;
    let bounds = page.allocation();
    if visible {
        release_focus_of(page.upcast_ref());
        page.hide();
    }
    let result = webview.reparent(&target);
    if page.parent().as_ref() == Some(target.upcast_ref::<gtk::Widget>()) {
        return Ok(());
    }
    if page.parent().is_none() {
        source.put(&page, bounds.x(), bounds.y());
    }
    if visible {
        page.show();
    }
    Err(result.err().map_or_else(
        || "GTK did not attach the browser surface to the target window".into(),
        |err| err.to_string(),
    ))
}

/// Replace the root VBox: Tauri's Linux click/touch resize handlers require
/// the workspace webview's grandparent to be the GTK window. Nesting the
/// overlay inside that VBox adds a level and makes those handlers panic.
/// Tauri still owns the same workspace webview and its WebviewWindow identity.
fn attach_container(window: &gtk::Window, vbox: &gtk::Box, workspace: &gtk::Widget) -> gtk::Fixed {
    // Taking the workspace out of its parent takes the window's keyboard focus
    // with it. It goes back once the workspace is in place again: the first
    // tab of a window opens on a click or a keystroke in the workspace, and
    // whoever made it would otherwise find the keyboard dead until a click.
    let had_focus = workspace.is_focus();
    let overlay = gtk::Overlay::new();
    overlay.set_widget_name(OVERLAY_NAME);
    let fixed = gtk::Fixed::new();
    vbox.remove(workspace);
    window.remove(vbox);
    overlay.add(workspace);
    overlay.add_overlay(&fixed);
    // The Fixed spans the window: pass empty-area input to the workspace,
    // while each browser webview's own GDK window still receives its events.
    overlay.set_overlay_pass_through(&fixed, true);
    window.add(&overlay);
    fixed.show();
    overlay.show();
    if crate::commands::detached_tab_hit::uses_native_drag() {
        relay_workspace_drags(window, workspace);
    }
    if had_focus {
        workspace.grab_focus();
    }
    fixed
}

/// GTK 的拖放命中不会穿过覆盖层。用顶层窗口接住同进程工作区拖放，保留
/// WebKit 原有的数据读取、同源校验和 DOM 落点判断。
fn relay_workspace_drags(window: &gtk::Window, workspace: &gtk::Widget) {
    let target = gtk::TargetEntry::new(WEBKIT_DRAG_DATA, gtk::TargetFlags::SAME_APP, 0);
    window.drag_dest_set(gtk::DestDefaults::empty(), &[target], gdk::DragAction::MOVE);

    let target_atom = gdk::Atom::intern(WEBKIT_DRAG_DATA);
    let workspace = workspace.downgrade();
    let receive_view = workspace.clone();
    let relay = move |window: &gtk::Window,
                      context: &gdk::DragContext,
                      x: i32,
                      y: i32,
                      time: u32,
                      signal: &str| {
        if !context.list_targets().contains(&target_atom)
            || !context.drag_get_source_widget().is_some_and(|source| {
                crate::browser::host_lifecycle::is_workspace_view(&source)
            })
        {
            return false;
        }
        let Some(view) = receive_view.upgrade() else {
            return false;
        };
        let Some((x, y)) = window.translate_coordinates(&view, x, y) else {
            return false;
        };
        view.emit_by_name::<bool>(signal, &[context, &x, &y, &time])
    };
    let forwarded = Rc::new(RefCell::new(None::<gdk::DragContext>));
    let motion_state = forwarded.clone();
    let relay_motion = relay.clone();
    window.connect_drag_motion(move |window, context, x, y, time| {
        let handled = relay_motion(window, context, x, y, time, "drag-motion");
        if handled {
            *motion_state.borrow_mut() = Some(context.clone());
        }
        handled
    });
    window.connect_drag_drop(move |window, context, x, y, time| {
        relay(window, context, x, y, time, "drag-drop")
    });
    window.connect_drag_leave(move |_, context, time| {
        if forwarded.borrow().as_ref() != Some(context) {
            return;
        }
        forwarded.borrow_mut().take();
        // GTK 通常先发 drag-leave 再发 drag-drop。WebKit 自己负责延后退出。
        if let Some(view) = workspace.upgrade() {
            view.emit_by_name::<()>("drag-leave", &[context, &time]);
        }
    });
}

/// Main thread, before `webview` is hidden for an overlay: if it holds the
/// window's keyboard focus, give that to the workspace webview under the
/// browser layer. Raising the window does not move it (GTK keeps one focus
/// widget per window), and hiding the widget that holds it leaves the window
/// with none at all: the overlay would hear no key until it was clicked.
pub fn release_focus(webview: &wry::WebView) {
    release_focus_of(webview.webview().upcast_ref());
}

fn release_focus_of(page: &gtk::Widget) {
    if !page.is_focus() {
        return;
    }
    let workspace = page
        .parent()
        .and_then(|layer| layer.parent())
        .and_then(|overlay| overlay.downcast::<gtk::Overlay>().ok())
        .and_then(|overlay| overlay.child());
    match workspace {
        Some(workspace) => workspace.grab_focus(),
        None => tracing::debug!("[browser] focus not handed back: no workspace under the page"),
    }
}

/// Persist both the requested size and Fixed coordinates. Wry's set_bounds
/// (0.55 through 0.57) only changes the current allocation, which GTK
/// overwrites at the next layout pass with the old position and size.
pub fn set_bounds(webview: &wry::WebView, bounds: Bounds) -> wry::Result<()> {
    let widget = webview.webview();
    let parent = widget
        .parent()
        .ok_or_else(|| gtk::glib::bool_error!("browser surface is detached"))?;
    let fixed = parent.downcast::<gtk::Fixed>().map_err(|_| {
        gtk::glib::bool_error!("browser surface is not attached to its fixed layer")
    })?;
    position_widget(&fixed, widget.upcast_ref(), bounds);
    Ok(())
}

fn position_widget(fixed: &gtk::Fixed, widget: &gtk::Widget, bounds: Bounds) {
    widget.set_size_request(bounds.width.round() as i32, bounds.height.round() as i32);
    fixed.move_(widget, bounds.x.round() as i32, bounds.y.round() as i32);
}

// The owned-window implementation already supplies Linux's native operations.
// Adapt Wry's wrapper here so the shared ChildHandle keeps the same contract.
macro_rules! native_op {
    ($name:ident -> $result:ty) => {
        pub fn $name(webview: &wry::WebView) -> $result {
            linux::$name(&webview.webview())
        }
    };
}

native_op!(webview_pointer -> usize);
native_op!(current_url -> Option<String>);
native_op!(is_loading -> bool);
native_op!(is_destroyed -> bool);
native_op!(go_back -> ());
native_op!(go_forward -> ());
native_op!(can_go_back -> bool);
native_op!(can_go_forward -> bool);
native_op!(stop_loading -> ());
native_op!(clear_find -> Result<(), String>);
native_op!(debug_view -> serde_json::Value);

pub fn forget_navigation_delegate(webview: &wry::WebView) {
    linux::forget(&webview.webview());
}

pub fn install_navigation_hooks(
    webview: &wry::WebView,
    sink: NavigationSink,
) -> Result<(), String> {
    linux::install_navigation_hooks(&webview.webview(), sink)
}

pub fn install_page_close_hook(webview: &wry::WebView, sink: PageCloseSink) -> Result<(), String> {
    linux::install_page_close_hook(&webview.webview(), sink)
}

pub fn install_world(
    webview: &wry::WebView,
    top_scripts: &[&str],
    page_scripts: &[&str],
    sink: MessageSink,
) -> Result<bool, String> {
    let native = webview.webview();
    let pointer = linux::webview_pointer(&native);
    linux::install_world(
        &native,
        top_scripts,
        &[channel::FRAME_PREFIX_SCRIPT, channel::HELPER_JS],
        page_scripts,
        Arc::new(move |raw, main_frame| sink(raw, main_frame, pointer)),
    )
}

pub fn eval_in_world(
    webview: &wry::WebView,
    expression: &str,
    callback: impl Fn(Result<String, String>) + Send + 'static,
) -> Result<(), String> {
    linux::eval_in_world(&webview.webview(), expression, callback)
}

pub fn snapshot_png(
    webview: &wry::WebView,
    callback: impl Fn(Result<Vec<u8>, String>) + Send + 'static,
) -> Result<(), String> {
    linux::snapshot_png(&webview.webview(), callback)
}

pub fn snapshot_jpeg(
    webview: &wry::WebView,
    quality: f64,
    callback: impl Fn(Result<(Vec<u8>, u32, u32), String>) + Send + 'static,
) -> Result<(), String> {
    linux::snapshot_jpeg(&webview.webview(), quality, callback)
}

pub fn find_string(
    webview: &wry::WebView,
    query: &str,
    forward: bool,
    callback: impl Fn(bool) + Send + 'static,
) -> Result<(), String> {
    linux::find_string(&webview.webview(), query, forward, callback)
}

/// Linux keeps the engine's user agent, as the owned-window surface does.
pub fn refresh_user_agent(_webview: &wry::WebView) {}

/// WebKitGTK opens a separate inspector; no embedded inspector layout to restore.
pub fn open_devtools(webview: &wry::WebView) -> bool {
    webview.open_devtools();
    false
}

pub fn devtools_visible(webview: &wry::WebView) -> bool {
    webview.is_devtools_open()
}

/// WebKitGTK has no trusted input channel; callers use the existing fallback.
pub fn dispatch_pointer(
    _webview: &wry::WebView,
    _gesture: PointerGesture,
    _done: impl FnOnce(Result<(), PointerFailure>) + Send + 'static,
) -> Result<(), String> {
    Err("this surface delivers no trusted input".into())
}

#[cfg(test)]
#[path = "linux_child_tests.rs"]
mod tests;
