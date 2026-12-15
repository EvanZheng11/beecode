use super::TargetEntry;

/// 文件身份来自正在运行的程序，并与磁盘上当前路径指向的文件核对。
#[cfg(target_os = "linux")]
pub(super) fn executable_identity(entry: &TargetEntry) -> Option<String> {
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    let app = &entry.app;
    let started = entry.identity.started_at?;
    if entry.identity.content.is_some()
        || entry.identity.pid != app.pid
        || super::process_start(app.pid) != Some(started)
    {
        return None;
    }
    let proc_exe = format!("/proc/{}/exe", app.pid);
    let reported = Path::new(app.path.as_deref()?);
    if !reported.is_absolute() {
        return None;
    }
    let path = fs::canonicalize(reported).ok()?;
    let exe = fs::File::open(&proc_exe).ok()?;
    let running = exe.metadata().ok()?;
    let installed = fs::metadata(&path).ok()?;
    let stamp = |m: &fs::Metadata| {
        (
            m.dev(),
            m.ino(),
            m.ctime(),
            m.ctime_nsec(),
            m.mtime(),
            m.mtime_nsec(),
            m.len(),
        )
    };
    if !running.is_file()
        || stamp(&running) != stamp(&installed)
        || fs::read_link(&proc_exe).ok()? != path
        || super::process_start(app.pid) != Some(started)
    {
        return None;
    }
    let (dev, ino, ctime, ctime_ns, mtime, mtime_ns, len) = stamp(&running);
    Some(format!(
        "linux:{dev}:{ino}:{ctime}:{ctime_ns}:{mtime}:{mtime_ns}:{len}:{}",
        path.to_str()?
    ))
}

#[cfg(target_os = "macos")]
pub(super) fn executable_identity(entry: &TargetEntry) -> Option<String> {
    use crate::computer::{appident, codesign};

    let app = &entry.app;
    let started = entry.identity.started_at?;
    if entry.identity.content.is_some()
        || entry.identity.pid != app.pid
        || super::process_start(app.pid) != Some(started)
    {
        return None;
    }
    let observed = appident::identify(app.pid)?;
    if observed.nested
        || app.bundle_id.as_deref() != Some(&observed.bundle_id)
        || app.path.as_deref() != Some(&observed.path)
    {
        return None;
    }
    let path = std::fs::canonicalize(observed.path).ok()?;
    const CS_VALID: u32 = 1;
    if codesign::running_status(app.pid).ok()? & CS_VALID == 0 {
        return None;
    }
    let hash = codesign::running_cdhash(app.pid).ok()?;
    let disk = codesign::check_guest(
        codesign::Guest::StaticFile(path.clone()),
        "anchor apple generic",
    )
    .ok()?;
    if disk.identifier.as_deref() != app.bundle_id.as_deref()
        || !disk.cdhashes.contains(&hash)
        || super::process_start(app.pid) != Some(started)
        || codesign::running_cdhash(app.pid).ok().as_deref() != Some(&hash)
    {
        return None;
    }
    Some(format!(
        "macos:{hash}:{}:{}",
        disk.leaf_sha1?,
        path.to_str()?
    ))
}

// 仅查询路径的平台尚无法核对运行映像与磁盘文件是否为同一份。
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(super) fn executable_identity(_entry: &TargetEntry) -> Option<String> {
    None
}

#[cfg(feature = "tauri-runtime")]
pub(crate) mod desktop {
    use super::executable_identity;
    use crate::acp::computer_tools::ComputerToolsRuntimeConfig;
    use crate::app_error::AppCommandError;
    use crate::commands::computer::{service, ComputerService};
    use crate::commands::computer_tools::{update_remembered_apps, ComputerToolsSettings};
    use crate::computer::agent::{grantable, GrantLevel, RememberedApp};
    use crate::db::AppDatabase;
    use crate::web::event_bridge::EventEmitter;

    struct PendingRemember<'a>(&'a ComputerService);

    impl Drop for PendingRemember<'_> {
        fn drop(&mut self) {
            let mut policy = self.0.policy.lock().unwrap_or_else(|p| p.into_inner());
            policy.remember_pending = false;
            policy.auto_share_paused &= policy.has_automatic_sharing();
        }
    }

    fn local_service(
        window: &tauri::WebviewWindow,
    ) -> Result<std::sync::Arc<ComputerService>, AppCommandError> {
        use tauri::Manager;
        if !matches!(window.label(), "main" | "settings") {
            return Err(AppCommandError::configuration_invalid(
                "请在本机窗口修改应用长期授权",
            ));
        }
        service(window.app_handle())
    }

    #[tauri::command]
    pub async fn computer_remember_app(
        window: tauri::WebviewWindow,
        app: tauri::AppHandle,
        db: tauri::State<'_, AppDatabase>,
        config: tauri::State<'_, ComputerToolsRuntimeConfig>,
        target_id: String,
        level: GrantLevel,
    ) -> Result<ComputerToolsSettings, AppCommandError> {
        let service = local_service(&window)?;
        let stop = service.stop_count();
        if !matches!(level, GrantLevel::Read | GrantLevel::Control) {
            return Err(AppCommandError::configuration_invalid(
                "长期授权仅支持读取或控制",
            ));
        }
        update_remembered_apps(
            &db.conn,
            &config,
            &EventEmitter::from_app(&app),
            |settings| {
                let _gate = service.grant_gate.lock().unwrap_or_else(|p| p.into_inner());
                let mut policy = service.policy.lock().unwrap_or_else(|p| p.into_inner());
                if !settings.enabled
                    || !policy.enabled
                    || policy.auto_share_all
                    || policy.auto_share_paused
                    || service.stopped_since(stop)
                {
                    return Err(AppCommandError::configuration_invalid(
                        "请启用电脑操作并恢复共享，关闭自动共享所有窗口后再记住应用",
                    ));
                }
                let entry = service
                    .targets
                    .get(&target_id)
                    .filter(|entry| !entry.gone && entry.worth_listing())
                    .ok_or_else(|| {
                        AppCommandError::configuration_invalid("窗口已失效，请重新选择窗口")
                    })?;
                grantable(&entry.app, &service.me, &policy.blocklist)
                    .map_err(|why| AppCommandError::configuration_invalid(why.note()))?;
                let (Some(key), Some(identity)) = (entry.app.key(), executable_identity(&entry))
                else {
                    return Err(AppCommandError::configuration_invalid(
                        "无法验证应用的可执行文件身份",
                    ));
                };
                settings.remembered_apps.retain(|saved| saved.key != key);
                settings.remembered_apps.push(RememberedApp {
                    key: key.to_owned(),
                    name: entry.app.name,
                    level,
                    executable_identity: identity,
                });
                // 保存期间按下停止也会暂停这笔授权，包括第一次记住应用。
                policy.remember_pending = true;
                Ok(PendingRemember(&service))
            },
        )
        .await
    }

    #[tauri::command]
    pub async fn computer_forget_app(
        window: tauri::WebviewWindow,
        app: tauri::AppHandle,
        db: tauri::State<'_, AppDatabase>,
        config: tauri::State<'_, ComputerToolsRuntimeConfig>,
        key: String,
    ) -> Result<ComputerToolsSettings, AppCommandError> {
        local_service(&window)?;
        update_remembered_apps(
            &db.conn,
            &config,
            &EventEmitter::from_app(&app),
            |settings| {
                settings.remembered_apps.retain(|saved| saved.key != key);
                Ok(())
            },
        )
        .await
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::executable_identity;
    use crate::computer::protocol::{RawApp, RawWindow};
    use crate::computer::targets::TargetTable;
    use std::path::Path;
    use std::process::{Child, Command};

    struct Running(Child);

    impl Drop for Running {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn launch(path: &Path, table: &TargetTable) -> (Running, super::TargetEntry) {
        let mut child = Running(Command::new(path).arg("60").spawn().unwrap());
        let pid = child.0.id();
        let proc_exe = format!("/proc/{pid}/exe");
        let expected = std::fs::canonicalize(path).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::fs::read_link(&proc_exe).ok().as_ref() != Some(&expected) {
            assert!(child.0.try_wait().unwrap().is_none());
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let window = RawWindow {
            window_id: 1,
            pid,
            app: RawApp {
                pid,
                name: "Test".into(),
                path: Some(path.to_str().unwrap().into()),
                bundle_id: None,
                active: true,
                started_at: crate::computer::procinfo::process_start(pid),
            },
            title: "Test".into(),
            bounds: Default::default(),
            on_screen: true,
            minimized: None,
            hidden: None,
            on_current_space: None,
            z_index: None,
            content: None,
        };
        (child, table.observe(&[window], None).0.remove(0))
    }

    #[test]
    fn executable_identity_survives_restart_but_rejects_path_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app");
        std::fs::copy("/usr/bin/sleep", &path).unwrap();
        let table = TargetTable::new();
        let (first, entry) = launch(&path, &table);
        let identity = executable_identity(&entry).unwrap();
        drop(first);
        let (_second, entry) = launch(&path, &table);
        assert_eq!(executable_identity(&entry), Some(identity.clone()));

        let replacement = dir.path().join("replacement");
        std::fs::copy("/usr/bin/sleep", &replacement).unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        assert_eq!(executable_identity(&entry), None);
        let (_third, entry) = launch(&path, &table);
        assert_ne!(executable_identity(&entry).unwrap(), identity);
    }
}
