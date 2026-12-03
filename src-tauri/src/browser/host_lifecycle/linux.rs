use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::mpsc;

use gtk::prelude::*;
use tauri::Manager;
use webkit2gtk::{LoadEvent, WebView, WebViewExt};

use crate::browser::BrowserRegistry;

thread_local! {
    // 回调期间原生实例仍存活，其地址只用于比较，不持有也不解引用。
    static HOSTS: RefCell<HashMap<String, usize>> = RefCell::default();
}

/// 仅在 Tauri UI 线程调用。首次安装会清除该标签遗留的接收状态，
/// 调用方须在安装成功且新主文档提交后才允许其启动迁移桥。
pub(crate) fn install(window: &tauri::WebviewWindow) -> Result<(), String> {
    if !gtk::is_initialized_main_thread() {
        return Err("Linux host lifecycle must be installed on the GTK main thread".into());
    }

    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let (installed, result) = mpsc::channel();
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            let outcome = install_on_view(&view, app, label);
            let _ = installed.send(outcome);
        })
        .map_err(|err| err.to_string())?;
    // 锁定的 Tauri/Wry 在 UI 线程同步执行回调，但窗口消失时可能跳过它。
    result
        .try_recv()
        .map_err(|_| "Linux host WebView was not available for lifecycle installation".to_owned())?
}

fn install_on_view(view: &WebView, app: tauri::AppHandle, label: String) -> Result<(), String> {
    let registry = app
        .try_state::<BrowserRegistry>()
        .ok_or_else(|| "Browser registry is not managed by the app".to_owned())?;
    if view.in_destruction() {
        return Err("Linux host WebView is being destroyed".into());
    }
    let id = view.as_ptr() as usize;
    if HOSTS.with_borrow(|hosts| hosts.get(&label) == Some(&id)) {
        return Ok(());
    }

    registry.reset_transfer_ready(&label);
    HOSTS.with_borrow_mut(|hosts| hosts.insert(label.clone(), id));

    let destroy_label = label.clone();
    let reset = move || {
        if HOSTS.with_borrow(|hosts| hosts.get(&label) == Some(&id)) {
            app.state::<BrowserRegistry>().reset_transfer_ready(&label);
        }
    };
    let reset_on_load = reset.clone();
    // WebKitGTK 只为主文档发出 load-changed，且 Started 早于 Committed。
    let load = view.connect_load_changed(move |_, event| {
        if event == LoadEvent::Started {
            reset_on_load();
        }
    });
    let terminated = view.connect_web_process_terminated(move |_, _| reset());
    let handlers = Cell::new(Some((load, terminated)));
    view.connect_destroy(move |view| {
        HOSTS.with_borrow_mut(|hosts| {
            if hosts.get(&destroy_label) == Some(&id) {
                hosts.remove(&destroy_label);
            }
        });
        if let Some((load, terminated)) = handlers.take() {
            view.disconnect(load);
            view.disconnect(terminated);
        }
    });
    Ok(())
}
