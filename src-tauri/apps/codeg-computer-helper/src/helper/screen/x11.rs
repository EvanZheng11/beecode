//! 通过 X11 窗口树枚举可见窗口和输入层，并按 XRes 提供的连接归属应用隐私规则。

use std::collections::{HashMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use codeg_protocol::computer::agent::{grantable, Blocklist};
use codeg_protocol::computer::protocol::{HelperError, RawApp, ScreenRules};
use codeg_protocol::computer::types::Rect;
use x11rb::connection::Connection;
use x11rb::protocol::res::{self, ClientIdMask, ClientIdSpec};
use x11rb::protocol::xproto::{Atom, AtomEnum, ConnectionExt, MapState, Window, WindowClass};
use x11rb::rust_connection::RustConnection;

use super::super::x11win::local_connection_with_screen;
use super::ScreenWindow;
use crate::procinfo::process_start;

pub(super) fn windows(rules: &ScreenRules) -> Result<Vec<ScreenWindow>, HelperError> {
    let (conn, screen) = local_connection_with_screen().ok_or_else(|| {
        HelperError::failed("A local X11 display is required for screen sharing.")
    })?;
    let root = conn.setup().roots[screen].root;

    // 校验 XRes 看到的 PID 与本机 /proc 使用同一套编号。
    let our_id = conn.generate_id().map_err(failed)?;
    let mask = ClientIdMask::LOCAL_CLIENT_PID;
    let ours = res::query_client_ids(
        &conn,
        &[ClientIdSpec {
            client: our_id,
            mask,
        }],
    )
    .map_err(failed)?
    .reply()
    .map_err(failed)?;
    if !ours
        .ids
        .iter()
        .any(|id| id.spec.mask == mask && id.value.as_slice() == [std::process::id()])
    {
        return Err(failed("XRes cannot verify the local client PID"));
    }

    let clients = res::query_clients(&conn)
        .map_err(failed)?
        .reply()
        .map_err(failed)?;
    let specs: Vec<_> = clients
        .clients
        .iter()
        .map(|client| ClientIdSpec {
            client: client.resource_base,
            mask,
        })
        .collect();
    let ids = res::query_client_ids(&conn, &specs)
        .map_err(failed)?
        .reply()
        .map_err(failed)?;
    let pids: HashMap<_, _> = ids
        .ids
        .into_iter()
        .filter_map(|id| {
            let [pid] = id.value.as_slice() else {
                return None;
            };
            (id.spec.mask == mask && *pid != 0).then_some((id.spec.client, *pid))
        })
        .collect();
    let mut owners = Owners {
        clients: clients.clients,
        pids,
        apps: HashMap::new(),
    };

    let selection = atom(&conn, &format!("WM_S{screen}"))?;
    let wm = selection_owner(&conn, selection)?;
    let manager = if wm == x11rb::NONE {
        None
    } else {
        let pid = owners
            .pid(wm)
            .ok_or_else(|| failed("the window manager has no local PID"))?;
        let app = owners
            .app(pid)
            .ok_or_else(|| failed("the window manager executable could not be verified"))?;
        Some((pid, app.name.clone()))
    };
    let manager_pid = manager.as_ref().map(|(pid, _)| *pid);
    let manager_name = manager.as_ref().map(|(_, name)| name.as_str());
    let mutter = matches!(manager_name, Some("mutter" | "gnome-shell"));
    let frames = manager_name == Some("xfwm4") || mutter;
    if let Some((pid, name)) = &manager {
        if name == "gnome-shell" {
            gnome_desktop_active(*pid)?;
        }
    }

    let blocklist = Blocklist::from_entries(&rules.blocklist);
    let wm_state = atom(&conn, "WM_STATE")?;
    let root_rect = bounds(&conn, root, root)?;
    let mut windows = Vec::new();
    let mut pending = vec![(root, None)];
    let mut visited = HashSet::new();
    while let Some((parent, frame_owner)) = pending.pop() {
        if !visited.insert(parent) {
            return Err(failed("the window tree changed during enumeration"));
        }
        let tree = conn
            .query_tree(parent)
            .map_err(failed)?
            .reply()
            .map_err(failed)?;
        let children: Vec<_> = tree
            .children
            .iter()
            .map(|&id| conn.get_window_attributes(id).map(|cookie| (id, cookie)))
            .collect::<Result<_, _>>()
            .map_err(failed)?;
        let mut descend = Vec::new();
        for (id, attrs) in children {
            let attrs = attrs.reply().map_err(failed)?;
            if attrs.map_state != MapState::VIEWABLE {
                continue;
            }
            let pid = owners.pid(id);
            let app_allowed = pid
                .and_then(|pid| owners.app(pid))
                .is_some_and(|app| grantable(app, &rules.me, &blocklist).is_ok());
            let from_manager = pid.is_some() && pid == manager_pid;
            let from_frame_helper = mutter
                && pid.zip(manager_pid).is_some_and(|(pid, manager)| {
                    owners.app(pid).is_some_and(|app| {
                        app.path.as_deref().and_then(executable_name) == Some("mutter-x11-frames")
                    }) && process_parent(pid) == Some(manager)
                });
            let rect = bounds(&conn, id, root)?;
            let mut allowed = app_allowed && !from_manager && !from_frame_helper;
            if parent == root && (from_manager || from_frame_helper) {
                if attrs.class == WindowClass::INPUT_ONLY
                    && attrs.override_redirect
                    && rect == root_rect
                    && from_manager
                    && mutter
                {
                    // Mutter 的整屏 guard 是输入层，可以位于隐藏边框之上。
                    descend.push((id, None));
                    continue;
                }
                if frames && app_allowed && attrs.class == WindowClass::INPUT_OUTPUT {
                    allowed =
                        frame_allowed(&conn, id, wm_state, pid, &mut owners, rules, &blocklist)?;
                }
            }
            // 已通过真实客户端判定的边框内，WM 的装饰沿用边框判定。
            if frame_owner.is_some() && pid == frame_owner {
                allowed = app_allowed;
            }
            if intersects(rect, root_rect) {
                windows.push(ScreenWindow {
                    id: u64::from(id),
                    bounds: rect,
                    allowed,
                    // X11 形状与鼠标捕获不可由普通窗口边界完整表达，保守保护整个边界。
                    takes_clicks: true,
                });
            }
            descend.push((
                id,
                if allowed && (from_manager || from_frame_helper) {
                    pid
                } else {
                    None
                },
            ));
        }
        pending.extend(descend.into_iter().rev());
    }

    Ok(windows)
}

fn frame_allowed(
    conn: &RustConnection,
    frame: Window,
    wm_state: Atom,
    frame_pid: Option<u32>,
    owners: &mut Owners,
    rules: &ScreenRules,
    blocklist: &Blocklist,
) -> Result<bool, HelperError> {
    let tree = conn
        .query_tree(frame)
        .map_err(failed)?
        .reply()
        .map_err(failed)?;
    let mut managed = false;
    for child in tree.children {
        let attrs = conn
            .get_window_attributes(child)
            .map_err(failed)?
            .reply()
            .map_err(failed)?;
        if attrs.map_state != MapState::VIEWABLE {
            continue;
        }
        let pid = owners.pid(child);
        if pid == frame_pid {
            continue;
        }
        let allowed = pid
            .and_then(|pid| owners.app(pid))
            .is_some_and(|app| grantable(app, &rules.me, blocklist).is_ok());
        if !allowed {
            // 窗口管理器绘制的标题也可能包含被排除应用的内容。
            return Ok(false);
        }
        let state = conn
            .get_property(false, child, wm_state, wm_state, 0, 2)
            .map_err(failed)?
            .reply()
            .map_err(failed)?;
        managed |= attrs.class == WindowClass::INPUT_OUTPUT
            && !attrs.override_redirect
            && state.value32().and_then(|mut values| values.next()) == Some(1);
    }
    Ok(managed)
}

struct Owners {
    clients: Vec<res::Client>,
    pids: HashMap<u32, u32>,
    apps: HashMap<u32, Option<RawApp>>,
}

impl Owners {
    fn pid(&self, id: Window) -> Option<u32> {
        let base = self
            .clients
            .iter()
            .find(|client| id & !client.resource_mask == client.resource_base)?
            .resource_base;
        self.pids.get(&base).copied()
    }

    fn app(&mut self, pid: u32) -> Option<&RawApp> {
        self.apps
            .entry(pid)
            .or_insert_with(|| verified_app(pid))
            .as_ref()
    }
}

fn verified_app(pid: u32) -> Option<RawApp> {
    let started_at = process_start(pid)?;
    let proc_exe = format!("/proc/{pid}/exe");
    let path = std::fs::read_link(&proc_exe).ok()?;
    let running = std::fs::metadata(&proc_exe).ok()?;
    let installed = std::fs::metadata(&path).ok()?;
    if !path.is_absolute()
        || !installed.is_file()
        || (installed.dev(), installed.ino()) != (running.dev(), running.ino())
        || process_start(pid) != Some(started_at)
    {
        return None;
    }
    Some(RawApp {
        pid,
        name: path.file_name()?.to_str()?.to_owned(),
        path: Some(path.into_os_string().into_string().ok()?),
        bundle_id: None,
        active: false,
        started_at: Some(started_at),
    })
}

fn executable_name(path: &str) -> Option<&str> {
    Path::new(path).file_name()?.to_str()
}

fn process_parent(pid: u32) -> Option<u32> {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("PPid:"))?
        .trim()
        .parse()
        .ok()
}

fn selection_owner(conn: &RustConnection, selection: Atom) -> Result<Window, HelperError> {
    if selection == x11rb::NONE {
        return Ok(x11rb::NONE);
    }
    Ok(conn
        .get_selection_owner(selection)
        .map_err(failed)?
        .reply()
        .map_err(failed)?
        .owner)
}

fn atom(conn: &RustConnection, name: &str) -> Result<Atom, HelperError> {
    Ok(conn
        .intern_atom(true, name.as_bytes())
        .map_err(failed)?
        .reply()
        .map_err(failed)?
        .atom)
}

/// 概览和锁屏由 GNOME Shell 合成，激活时普通 X11 窗口坐标不对应画面。
fn gnome_desktop_active(pid: u32) -> Result<(), HelperError> {
    let runtime = tokio::runtime::Handle::try_current().map_err(failed)?;
    runtime.block_on(async {
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            let bus = zbus::Connection::session().await.map_err(failed)?;
            let shell_name =
                zbus::names::WellKnownName::from_static_str("org.gnome.Shell").map_err(failed)?;
            let dbus = zbus::fdo::DBusProxy::new(&bus).await.map_err(failed)?;
            let owner = dbus
                .get_name_owner(shell_name.into())
                .await
                .map_err(failed)?;
            if dbus
                .get_connection_unix_process_id(owner.as_ref().into())
                .await
                .map_err(failed)?
                != pid
            {
                return Err(failed(
                    "GNOME Shell and the X11 window manager belong to different sessions",
                ));
            }
            let shell =
                zbus::Proxy::new(&bus, owner.as_ref(), "/org/gnome/Shell", "org.gnome.Shell")
                    .await
                    .map_err(failed)?;
            let overview: bool = shell.get_property("OverviewActive").await.map_err(failed)?;
            let saver = zbus::Proxy::new(
                &bus,
                "org.gnome.ScreenSaver",
                "/org/gnome/ScreenSaver",
                "org.gnome.ScreenSaver",
            )
            .await
            .map_err(failed)?;
            let locked: bool = saver.call("GetActive", &()).await.map_err(failed)?;
            if overview || locked {
                return Err(failed("the GNOME overview or lock screen is active"));
            }
            Ok(())
        })
        .await
        .map_err(failed)?
    })
}

fn bounds(conn: &RustConnection, id: Window, root: Window) -> Result<Rect, HelperError> {
    let geometry = conn.get_geometry(id).map_err(failed)?;
    let origin = conn.translate_coordinates(id, root, 0, 0).map_err(failed)?;
    let geometry = geometry.reply().map_err(failed)?;
    let origin = origin.reply().map_err(failed)?;
    if geometry.root != root || !origin.same_screen {
        return Err(failed("a window moved outside the selected X11 screen"));
    }
    let border = f64::from(geometry.border_width);
    Ok(Rect {
        x: f64::from(origin.dst_x) - border,
        y: f64::from(origin.dst_y) - border,
        width: f64::from(geometry.width) + 2.0 * border,
        height: f64::from(geometry.height) + 2.0 * border,
    })
}

fn intersects(window: Rect, screen: Rect) -> bool {
    window.x < screen.width
        && window.y < screen.height
        && window.x + window.width > 0.0
        && window.y + window.height > 0.0
}

fn failed(error: impl std::fmt::Display) -> HelperError {
    HelperError::failed(format!(
        "The X11 screen windows could not be verified: {error}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use codeg_protocol::computer::agent::SelfIdentity;
    use x11rb::protocol::xproto::{CreateWindowAux, PropMode};
    use x11rb::wrapper::ConnectionExt as _;

    /// 在独立 Xvfb 中运行。现有桌面或没有指定测试显示时立即失败。
    #[test]
    #[ignore = "requires an isolated Xvfb display"]
    fn privacy_map_on_xvfb() {
        let display = std::env::var("BEE_TEST_SCREEN_X11_DISPLAY").unwrap();
        assert_eq!(std::env::var("DISPLAY").unwrap(), display);
        let (conn, screen) = local_connection_with_screen().unwrap();
        let root = conn.setup().roots[screen].root;
        let selection = atom(&conn, &format!("WM_S{screen}")).unwrap();
        let manager = selection_owner(&conn, selection).unwrap();
        let fake_pid = conn
            .intern_atom(false, b"_NET_WM_PID")
            .unwrap()
            .reply()
            .unwrap()
            .atom;
        let pid = std::process::id();
        let mut rules = ScreenRules {
            me: SelfIdentity::default(),
            blocklist: Vec::new(),
        };

        let normal = conn.generate_id().unwrap();
        let popup = conn.generate_id().unwrap();
        let unmapped = conn.generate_id().unwrap();
        let background = conn.generate_id().unwrap();
        for (id, parent, override_redirect, x, y, width, height) in [
            (
                background,
                root,
                1,
                0,
                0,
                conn.setup().roots[screen].width_in_pixels,
                conn.setup().roots[screen].height_in_pixels,
            ),
            (normal, root, 0, 100, 130, 160, 90),
            (popup, root, 1, 115, 145, 20, 30),
            (unmapped, root, 1, 1, 2, 20, 30),
        ] {
            conn.create_window(
                x11rb::COPY_DEPTH_FROM_PARENT,
                id,
                parent,
                x,
                y,
                width,
                height,
                0,
                WindowClass::INPUT_OUTPUT,
                0,
                &CreateWindowAux::new().override_redirect(override_redirect),
            )
            .unwrap()
            .check()
            .unwrap();
            // 自报的 PID 故意错误，真实归属由 XRes 决定。
            conn.change_property32(
                PropMode::REPLACE,
                id,
                fake_pid,
                AtomEnum::CARDINAL,
                &[u32::MAX],
            )
            .unwrap()
            .check()
            .unwrap();
            if id != unmapped {
                conn.map_window(id).unwrap().check().unwrap();
            }
            if id == normal && manager != x11rb::NONE {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
                while conn.query_tree(normal).unwrap().reply().unwrap().parent == root {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "WM did not frame test window"
                    );
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            }
        }
        let frame = conn.query_tree(normal).unwrap().reply().unwrap().parent;
        let allowed = windows(&rules).unwrap();
        let row = |list: &[ScreenWindow], id| {
            list.iter()
                .copied()
                .find(|w| w.id == u64::from(id))
                .unwrap()
        };
        assert!(row(&allowed, normal).allowed);
        assert!(row(&allowed, popup).allowed);
        assert!(row(&allowed, background).allowed);
        assert!(!allowed.iter().any(|w| w.id == u64::from(unmapped)));
        if frame != root {
            assert!(row(&allowed, frame).allowed);
            let client = row(&allowed, normal).bounds;
            let decoration = row(&allowed, frame).bounds;
            assert!(decoration.height > client.height);
        }

        let blacklisted_path = verified_app(pid).unwrap().path.unwrap();
        rules.blocklist.push(blacklisted_path);
        let blocked = windows(&rules).unwrap();
        assert!(!row(&blocked, popup).allowed);
        assert!(row(&blocked, popup).takes_clicks);
        if frame != root {
            assert!(!row(&blocked, frame).allowed);
        }
        rules.blocklist.clear();
        rules.me.pid = pid;
        assert!(!row(&windows(&rules).unwrap(), normal).allowed);
    }

    #[test]
    #[ignore = "requires an isolated Xvfb display with X-Resource disabled"]
    fn unavailable_xres_refuses_screen_map() {
        assert_eq!(
            std::env::var("DISPLAY").unwrap(),
            std::env::var("BEE_TEST_SCREEN_X11_DISPLAY").unwrap()
        );
        let (conn, _) = local_connection_with_screen().unwrap();
        assert!(
            !conn
                .query_extension(b"X-Resource")
                .unwrap()
                .reply()
                .unwrap()
                .present
        );
        let rules = ScreenRules {
            me: SelfIdentity::default(),
            blocklist: Vec::new(),
        };
        assert!(windows(&rules).is_err());
    }
}
