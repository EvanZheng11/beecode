use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use gtk::prelude::*;
use tauri::webview::PlatformWebview;
use webkit2gtk::{LoadEvent, WebViewExt};

use super::Host;

thread_local! {
    // 回调期间原生实例仍存活，其地址只用于比较，不持有也不解引用。
    static HOSTS: RefCell<HashMap<String, usize>> = RefCell::default();
}

#[cfg(feature = "browser-child")]
pub(crate) fn is_workspace_view(widget: &gtk::Widget) -> bool {
    let id = widget.as_ptr() as usize;
    HOSTS.with_borrow(|hosts| hosts.values().any(|&host| host == id))
}

pub(super) fn install(platform: PlatformWebview, host: Host) -> Result<(), String> {
    let view = platform.inner();
    if view.in_destruction() {
        return Err("宿主 WebView 正在销毁".into());
    }
    let label = host.label().to_owned();
    let id = view.as_ptr() as usize;
    if HOSTS.with_borrow(|hosts| hosts.get(&label) == Some(&id)) {
        return Ok(());
    }

    host.reset();
    HOSTS.with_borrow_mut(|hosts| hosts.insert(label.clone(), id));

    let destroy_label = label.clone();
    let destroy_host = host.clone();
    let with_current_host = move |action: fn(&Host)| {
        if HOSTS.with_borrow(|hosts| hosts.get(&label) == Some(&id)) && host.is_current() {
            action(&host);
        }
    };
    let load_host = with_current_host.clone();
    // WebKitGTK 只为主文档发出 load-changed，且 Started 早于 Committed。
    let load = view.connect_load_changed(move |_, event| match event {
        LoadEvent::Started => load_host(Host::reset),
        LoadEvent::Committed => load_host(|host| host.page_committed(true)),
        _ => {}
    });
    let terminated =
        view.connect_web_process_terminated(move |_, _| with_current_host(Host::document_lost));
    let handlers = Cell::new(Some((load, terminated)));
    view.connect_destroy(move |view| {
        let removed = HOSTS.with_borrow_mut(|hosts| {
            (hosts.get(&destroy_label) == Some(&id))
                .then(|| hosts.remove(&destroy_label))
                .is_some()
        });
        if removed && destroy_host.is_current() {
            destroy_host.reset();
        }
        if let Some((load, terminated)) = handlers.take() {
            view.disconnect(load);
            view.disconnect(terminated);
        }
    });
    Ok(())
}
