//! Linux 状态通知区：只调用已登记且属于目标进程的标准 Activate。
use super::{session, DriverProc, HelperState};
use crate::procinfo::process_start;
use codeg_protocol::computer::agent::{WECHAT_KEYS, WECHAT_MAIN_PATH};
use codeg_protocol::computer::protocol::{
    HelperError, HelperErrorCode, InstalledApp, RawApp, RawLaunch, RawWindow,
};
use std::time::Duration;
use tokio::time::{sleep, timeout};
use zbus::{Connection, Proxy};

const BUS: &str = "org.freedesktop.DBus";
const WATCHER: &str = "org.kde.StatusNotifierWatcher";
const ITEM: &str = "org.kde.StatusNotifierItem";

struct Item {
    app: RawApp,
    owner: String,
    path: String,
    bus: Connection,
}

fn endpoint(registration: &str) -> (&str, &str) {
    match registration.split_once('/') {
        Some((service, _)) => (
            service.trim_end_matches('@'),
            &registration[service.len()..],
        ),
        None => (registration, "/StatusNotifierItem"),
    }
}

fn running(pid: u32) -> Option<RawApp> {
    let started = process_start(pid)?;
    let exe = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    if !exe.is_absolute() || !exe.is_file() || process_start(pid) != Some(started) {
        return None;
    }
    Some(RawApp {
        pid,
        name: exe.file_name()?.to_str()?.to_owned(),
        path: Some(exe.to_str()?.to_owned()),
        bundle_id: None,
        active: false,
        started_at: Some(started),
    })
}

async fn discover() -> zbus::Result<Vec<Item>> {
    let bus = Connection::session().await?;
    let dbus = Proxy::new(&bus, BUS, "/org/freedesktop/DBus", BUS).await?;
    let watcher: String = dbus.call("GetNameOwner", &(WATCHER,)).await?;
    let watcher = Proxy::new(&bus, watcher, "/StatusNotifierWatcher", WATCHER).await?;
    let entries: Vec<String> = watcher
        .get_property("RegisteredStatusNotifierItems")
        .await?;
    let mut items = Vec::new();
    for entry in entries.iter().take(64) {
        let (service, path) = endpoint(entry);
        let Ok(owner): Result<String, _> = dbus.call("GetNameOwner", &(service,)).await else {
            continue;
        };
        let Ok(pid): Result<u32, _> = dbus.call("GetConnectionUnixProcessID", &(&owner,)).await
        else {
            continue;
        };
        if let Some(app) = running(pid) {
            items.push(Item {
                app,
                owner,
                path: path.to_owned(),
                bus: bus.clone(),
            });
        }
    }
    Ok(items)
}

async fn items() -> Vec<Item> {
    if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() {
        return vec![];
    }
    timeout(Duration::from_millis(750), discover())
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
}

pub(super) async fn include_running(mut apps: Vec<RawApp>) -> Vec<RawApp> {
    for Item { app, .. } in items().await {
        merge_app(&mut apps, app);
    }
    apps
}

fn merge_app(apps: &mut Vec<RawApp>, app: RawApp) {
    if let Some(old) = apps
        .iter_mut()
        .find(|old| old.pid == app.pid && old.started_at == app.started_at)
    {
        if old.key().is_none() {
            old.path = app.path;
        }
    } else {
        apps.push(app);
    }
}

fn target(mut app: RawApp, drivers: &[RawApp]) -> Result<InstalledApp, HelperError> {
    // 实际程序路径、桌面文件标识和启动器命令都要交给宿主检查排除名单。
    let mut same = drivers
        .iter()
        .filter(|old| old.pid == app.pid && old.started_at == app.started_at);
    let original = same.next();
    if same
        .any(|other| original.is_some_and(|old| old.key() != other.key() || old.path != other.path))
    {
        return Err(HelperError::failed(
            "托盘进程对应多个应用标识，无法确定目标。",
        ));
    }
    app.bundle_id = original.and_then(RawApp::key).map(str::to_owned);
    Ok(InstalledApp {
        app,
        launch_path: original.and_then(|old| old.path.clone()),
    })
}

fn matches(app: &RawApp, name: Option<&str>, key: Option<&str>) -> bool {
    let wechat = app.path.as_deref() == Some(WECHAT_MAIN_PATH);
    if let Some(key) = key {
        let key = key.trim();
        return app.key() == Some(key)
            || app.path.as_deref() == Some(key)
            || (wechat && WECHAT_KEYS.contains(&key));
    }
    name.is_some_and(|name| {
        let name = name.trim();
        if name == "微信" || name.eq_ignore_ascii_case("wechat") {
            return wechat;
        }
        app.name.eq_ignore_ascii_case(name)
    })
}

pub(super) async fn find(
    drivers: &[RawApp],
    name: Option<&str>,
    key: Option<&str>,
) -> Result<Option<InstalledApp>, HelperError> {
    let mut found = None;
    for item in items().await {
        if !matches(&item.app, name, key)
            && !drivers.iter().any(|old| {
                old.pid == item.app.pid
                    && old.started_at == item.app.started_at
                    && matches(old, name, key)
            })
        {
            continue;
        }
        if found.is_some() {
            return Err(HelperError::failed(
                "多个托盘图标匹配这个应用，请指定唯一的应用路径。",
            ));
        }
        found = Some(target(item.app, drivers)?);
    }
    Ok(found)
}

fn visible(windows: &[RawWindow], app: &RawApp) -> bool {
    windows.iter().any(|w| {
        w.pid == app.pid
            && w.app.started_at == app.started_at
            && w.on_screen
            && w.minimized != Some(true)
            && w.hidden != Some(true)
    })
}

async fn activate(
    item: &Item,
    state: &HelperState,
    driver: &DriverProc,
    stop: u64,
) -> Result<(), HelperError> {
    let failed = |_: zbus::Error| HelperError::failed("托盘未确认唤回请求，请重新查看窗口状态。");
    let proxy = Proxy::new(&item.bus, item.owner.as_str(), item.path.as_str(), ITEM)
        .await
        .map_err(failed)?;
    if proxy
        .get_property::<bool>("ItemIsMenu")
        .await
        .map_err(failed)?
    {
        return Err(HelperError::failed(
            "此托盘图标仅提供菜单，无法直接打开窗口。",
        ));
    }
    // 属性查询期间用户可能已经自行打开窗口；列窗后再检查当前会话和停止代次。
    let windows = state.list_windows(driver, Some(item.app.pid)).await?;
    if visible(&windows, &item.app) {
        return Ok(());
    }
    require_unlocked(session::state())?;
    if running(item.app.pid).as_ref() != Some(&item.app) {
        return Err(HelperError::failed("托盘目标已改变，请重新列出应用。"));
    }
    state.check_not_stopped(stop)?;
    proxy.call("Activate", &(0i32, 0i32)).await.map_err(failed)
}

fn require_unlocked(status: session::SessionState) -> Result<(), HelperError> {
    if status != session::SessionState::Unlocked {
        return Err(HelperError::new(
            HelperErrorCode::Paused,
            "桌面未确认解锁，未唤回窗口。",
        ));
    }
    Ok(())
}

pub(super) async fn restore(
    state: &HelperState,
    driver: &DriverProc,
    app: &RawApp,
    stop: u64,
) -> Result<RawLaunch, HelperError> {
    let result = || RawLaunch {
        pid: Some(app.pid),
        name: app.name.clone(),
    };
    let stale = || HelperError::failed("托盘目标已改变，请重新列出应用。");
    let mut found = items().await.into_iter().filter(|i| {
        i.app.pid == app.pid && i.app.started_at == app.started_at && i.app.path == app.path
    });
    let item = found.next().ok_or_else(stale)?;
    if found.next().is_some() {
        return Err(stale());
    }
    // 很多托盘图标按一次切换显示/隐藏；有可见窗口时不能再次触发。
    if visible(&state.list_windows(driver, Some(app.pid)).await?, app) {
        return Ok(result());
    }
    timeout(Duration::from_secs(4), activate(&item, state, driver, stop))
        .await
        .map_err(|_| HelperError::failed("等待托盘响应超时，请重新列窗，勿重复点击。"))??;
    for delay in [0, 80, 160, 320, 640, 1000] {
        sleep(Duration::from_millis(delay)).await;
        state.check_not_stopped(stop)?;
        if visible(&state.list_windows(driver, Some(app.pid)).await?, app) {
            return Ok(result());
        }
    }
    Err(HelperError::failed(
        "托盘已响应，尚未发现可见窗口。请重新列窗，勿重复点击。",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_launcher_identity_and_checks_session_at_dispatch() {
        use codeg_protocol::computer::agent::Blocklist;
        let mut tray = running(std::process::id()).unwrap();
        tray.path = Some("/opt/foo/foo".into());
        let mut driver = tray.clone();
        driver.bundle_id = Some("foo.desktop".into());
        driver.path = Some("/opt/Foo App/launcher".into());
        let mut apps = vec![driver];
        merge_app(&mut apps, tray.clone());
        let selected = target(tray, &apps).unwrap();
        assert!(matches(&selected.app, None, apps[0].key()));
        assert!(selected.is_tray_item());
        assert!(Blocklist::new(&["foo.desktop".into()]).matches(&selected.app));
        assert!(Blocklist::new(&["/opt/foo/foo".into()]).matches(&selected.app));
        assert!(Blocklist::new(&["/opt/Foo App/launcher".into()])
            .matches_command(selected.launch_path.as_deref().unwrap()));
        assert!(require_unlocked(session::SessionState::Locked).is_err());
        assert!(require_unlocked(session::SessionState::Unknown).is_err());
    }

    #[test]
    fn driver_and_tray_share_a_resolvable_key() {
        let mut tray = running(std::process::id()).unwrap();
        tray.path = Some(WECHAT_MAIN_PATH.to_owned());
        let mut driver = tray.clone();
        driver.bundle_id = Some("wechat.desktop".into());
        driver.active = true;
        let mut apps = vec![driver];
        merge_app(&mut apps, tray.clone());
        assert_eq!(apps.len(), 1);
        assert!(apps[0].active);
        assert!(matches(&tray, None, apps[0].key()));
        assert!(matches(&tray, None, Some("wechat.desktop")));
    }

    #[tokio::test]
    #[ignore = "只读核对本机微信托盘的真实所有者，不调用 Activate"]
    async fn wechat_tray_matches_running_process() {
        let pid = std::env::var("BEE_WECHAT_TEST_PID")
            .unwrap()
            .parse::<u32>()
            .unwrap();
        let target = find(&[], Some("微信"), None).await.unwrap().unwrap();
        assert!(target.is_tray_item());
        assert_eq!(target.app.pid, pid);
        assert_eq!(target.app.started_at, process_start(pid));
        assert_eq!(target.app.key(), Some("/opt/wechat/wechat"));
    }

    #[test]
    fn resolves_registered_owner_paths_without_trusting_a_display_title() {
        assert_eq!(
            endpoint("org.kde.StatusNotifierItem-14988-1"),
            ("org.kde.StatusNotifierItem-14988-1", "/StatusNotifierItem")
        );
        assert_eq!(endpoint(":1.12@/Tray"), (":1.12", "/Tray"));
        assert_eq!(endpoint(":1.12/Tray"), (":1.12", "/Tray"));
        let mut app = running(std::process::id()).unwrap();
        app.name = "wechat".into();
        assert!(!matches(&app, Some("微信"), None));
        assert!(!matches(&app, Some("wechat"), None));
        app.path = Some("/opt/wechat/wechat".into());
        assert!(matches(&app, Some("微信"), None));
        assert!(matches(&app, None, Some("wechat")));
        assert!(matches(&app, None, Some("/usr/bin/wechat")));
        assert!(!matches(&app, Some("微信"), Some("/other/app")));
    }
}
