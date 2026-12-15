use super::TargetEntry;
use crate::computer::protocol::RawApp;
use std::collections::HashMap;

/// 同一轮列窗中，同一进程映像只核验一次（包括核验失败）。
#[derive(PartialEq, Eq, Hash)]
struct Image {
    pid: u32,
    started: u64,
    path: String,
    bundle_id: Option<String>,
}

impl Image {
    fn of(app: &RawApp) -> Option<Self> {
        Some(Self {
            pid: app.pid,
            started: app.started_at?,
            path: app.path.clone()?,
            bundle_id: app.bundle_id.clone(),
        })
    }
}

#[derive(Default)]
pub(super) struct VerifiedImages(HashMap<Image, Option<String>>);

impl VerifiedImages {
    pub(super) fn verify(&mut self, app: &RawApp) {
        if let Some(image) = Image::of(app) {
            self.0.entry(image).or_insert_with_key(executable_identity);
        }
    }

    // 持锁提交时只接受本轮核验过、仍属于同一进程的映像。
    pub(super) fn current(&self, entry: &TargetEntry) -> Option<&str> {
        let image = Image::of(&entry.app)?;
        let identity = self.0.get(&image)?.as_deref()?;
        if entry.identity.content.is_some()
            || entry.identity.pid != image.pid
            || entry.identity.started_at != Some(image.started)
            || super::process_start(image.pid) != Some(image.started)
        {
            return None;
        }
        // Linux 的 exec 不改变进程启动时间；再核对内核记录的映像和文件时间戳。
        #[cfg(target_os = "linux")]
        if running_identity(image.pid)? != identity {
            return None;
        }
        Some(identity)
    }
}

#[cfg(target_os = "linux")]
fn running_identity(pid: u32) -> Option<String> {
    let exe = format!("/proc/{pid}/exe");
    let file = std::fs::metadata(&exe).ok()?;
    linux_identity(&file, &std::fs::read_link(exe).ok()?)
}

#[cfg(target_os = "linux")]
fn linux_identity(file: &std::fs::Metadata, path: &std::path::Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    Some(format!(
        "linux:{}:{}:{}:{}:{}:{}:{}:{}",
        file.dev(),
        file.ino(),
        file.ctime(),
        file.ctime_nsec(),
        file.mtime(),
        file.mtime_nsec(),
        file.len(),
        path.to_str()?
    ))
}

/// 文件身份来自正在运行的程序，并与磁盘上当前路径指向的文件核对。
#[cfg(target_os = "linux")]
fn executable_identity(app: &Image) -> Option<String> {
    use std::fs;
    use std::path::Path;

    let started = app.started;
    if super::process_start(app.pid) != Some(started) {
        return None;
    }
    let proc_exe = format!("/proc/{}/exe", app.pid);
    let reported = Path::new(&app.path);
    if !reported.is_absolute() {
        return None;
    }
    let path = fs::canonicalize(reported).ok()?;
    let exe = fs::File::open(&proc_exe).ok()?;
    let running = exe.metadata().ok()?;
    let installed = fs::metadata(&path).ok()?;
    let identity = linux_identity(&running, &path)?;
    if !running.is_file()
        || identity != linux_identity(&installed, &path)?
        || fs::read_link(&proc_exe).ok()? != path
        || super::process_start(app.pid) != Some(started)
    {
        return None;
    }
    Some(identity)
}

#[cfg(target_os = "macos")]
fn executable_identity(app: &Image) -> Option<String> {
    use crate::computer::{appident, codesign};

    let started = app.started;
    if super::process_start(app.pid) != Some(started) {
        return None;
    }
    let observed = appident::identify(app.pid)?;
    if observed.nested
        || app.bundle_id.as_deref() != Some(&observed.bundle_id)
        || app.path != observed.path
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

#[cfg(windows)]
fn executable_identity(app: &Image) -> Option<String> {
    use crate::computer::{appident, procinfo};
    use sha2::{Digest, Sha256};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_QUERY_INFORMATION, PROCESS_SYNCHRONIZE,
    };

    let started = app.started;
    let path = app.path.as_str();
    if started == 0
        || app.bundle_id.is_some()
        || !std::path::Path::new(path).is_absolute()
        || !appident::is_windows_application(path)
    {
        return None;
    }
    // 持有进程句柄直到核验结束，防止查询间 PID 被复用。
    let raw = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_SYNCHRONIZE, 0, app.pid) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: OpenProcess 成功返回的句柄仅由此处接管。
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    let image = procinfo::process_image(app.pid)?;
    if image.started != started || image.path != path {
        return None;
    }
    // 只共享读，核验期间不允许写入或重命名。启动时间不进入持久身份。
    let mut file = std::fs::File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .ok()?;
    let (volume, id) = windows_image::file_id(&file, path)?;
    windows_image::verify_mapping(&process, &file)?;
    let mut hash = Sha256::new();
    if std::io::copy(&mut file, &mut hash).ok()? == 0
        || windows_image::file_id(&file, path)? != (volume, id)
        || procinfo::process_image(app.pid)? != image
        || unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } != WAIT_TIMEOUT
    {
        return None;
    }
    Some(format!(
        "windows:{volume}:{id}:{:x}:{path}",
        hash.finalize()
    ))
}

#[cfg(windows)]
mod windows_image {
    use std::ffi::c_void;
    use std::fs::File;
    use std::mem::{size_of, MaybeUninit};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, GetFinalPathNameByHandleW, FILE_ID_INFO,
    };
    use windows_sys::Win32::System::Memory::{
        CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_READ, PAGE_READONLY,
    };

    pub(super) fn file_id(file: &File, path: &str) -> Option<(u64, u128)> {
        let mut name = vec![0u16; 32768];
        let mut info = MaybeUninit::<FILE_ID_INFO>::uninit();
        // SAFETY: 两个输出缓冲区的大小分别按 UTF-16 单元和字节传入。
        let len = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                name.as_mut_ptr(),
                name.len() as u32,
                0,
            )
        } as usize;
        let resolved = String::from_utf16(name.get(..len)?).ok()?;
        if resolved.strip_prefix(r"\\?\")? != path || !file.metadata().ok()?.is_file() {
            return None;
        }
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileIdInfo,
                info.as_mut_ptr().cast(),
                size_of::<FILE_ID_INFO>() as u32,
            )
        };
        if ok == 0 {
            return None;
        }
        // SAFETY: FileIdInfo 查询成功后结构体已完整初始化。
        let info = unsafe { info.assume_init() };
        let id = u128::from_le_bytes(info.FileId.Identifier);
        (info.VolumeSerialNumber != 0 && id != 0).then_some((info.VolumeSerialNumber, id))
    }

    // 进程路径可能仍指向替换前的名字。向内核取得该进程的映像节，
    // 与已打开文件的数据映射比较；系统不支持查询时不能退回路径匹配。
    pub(super) fn verify_mapping(process: &OwnedHandle, file: &File) -> Option<()> {
        const PROCESS_IMAGE_SECTION: i32 = 89;
        #[link(name = "ntdll", kind = "raw-dylib")]
        extern "system" {
            fn NtQueryInformationProcess(
                process: HANDLE,
                class: i32,
                buffer: *mut c_void,
                size: u32,
                written: *mut u32,
            ) -> i32;
            fn NtAreMappedFilesTheSame(image: *mut c_void, data: *mut c_void) -> i32;
        }

        let mut section: HANDLE = null_mut();
        // SAFETY: 输出为一个新节句柄，两个成功取得的句柄均由 OwnedHandle 关闭。
        let status = unsafe {
            NtQueryInformationProcess(
                process.as_raw_handle(),
                PROCESS_IMAGE_SECTION,
                (&mut section as *mut HANDLE).cast(),
                size_of::<HANDLE>() as u32,
                null_mut(),
            )
        };
        if status != 0 || section.is_null() {
            return None;
        }
        let section = unsafe { OwnedHandle::from_raw_handle(section) };
        let data = unsafe {
            CreateFileMappingW(file.as_raw_handle(), null(), PAGE_READONLY, 0, 0, null())
        };
        if data.is_null() {
            return None;
        }
        let data = unsafe { OwnedHandle::from_raw_handle(data) };
        // SAFETY: 仅传递映射地址，不解引用；成功的视图在所有分支上各释放一次。
        unsafe {
            let image = MapViewOfFile(section.as_raw_handle(), FILE_MAP_READ, 0, 0, 0);
            if image.Value.is_null() {
                return None;
            }
            let view = MapViewOfFile(data.as_raw_handle(), FILE_MAP_READ, 0, 0, 1);
            let same =
                !view.Value.is_null() && NtAreMappedFilesTheSame(image.Value, view.Value) == 0;
            if !view.Value.is_null() {
                UnmapViewOfFile(view);
            }
            UnmapViewOfFile(image);
            same.then_some(())
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn executable_identity(_app: &Image) -> Option<String> {
    None
}

#[cfg(feature = "tauri-runtime")]
pub(crate) mod desktop {
    use super::VerifiedImages;
    use crate::acp::computer_tools::ComputerToolsRuntimeConfig;
    use crate::app_error::AppCommandError;
    use crate::commands::computer::{service, ComputerService, PendingGrant};
    use crate::commands::computer_tools::{update_remembered_apps, ComputerToolsSettings};
    use crate::computer::agent::{grantable, GrantLevel, RememberedApp};
    use crate::db::AppDatabase;
    use crate::web::event_bridge::EventEmitter;

    struct PendingRemember<'a>(&'a ComputerService);

    impl Drop for PendingRemember<'_> {
        fn drop(&mut self) {
            let mut policy = self.0.policy.lock().unwrap_or_else(|p| p.into_inner());
            policy.remember_pending = None;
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
        let selected = service
            .targets
            .get(&target_id)
            .filter(|entry| !entry.gone && entry.worth_listing())
            .ok_or_else(|| AppCommandError::configuration_invalid("窗口已失效，请重新选择窗口"))?;
        let key = selected.app.key().ok_or_else(|| {
            AppCommandError::configuration_invalid("无法验证应用的可执行文件身份")
        })?;
        let mut images = VerifiedImages::default();
        for candidate in service.targets.remember_candidates(key) {
            images.verify(&candidate);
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
                    || service.targets.shared_screen().is_some()
                    || service.stopped_since(stop)
                {
                    return Err(AppCommandError::configuration_invalid(
                        "请启用电脑操作并恢复共享，关闭自动共享所有窗口后再记住应用",
                    ));
                }
                let entry = service
                    .targets
                    .get(&target_id)
                    .filter(|entry| {
                        !entry.gone
                            && entry.worth_listing()
                            && entry.identity == selected.identity
                            && entry.epoch == selected.epoch
                            && entry.app.key() == Some(key)
                            && entry.app.path == selected.app.path
                    })
                    .ok_or_else(|| {
                        AppCommandError::configuration_invalid("窗口已失效，请重新选择窗口")
                    })?;
                grantable(&entry.app, &service.me, &policy.blocklist)
                    .map_err(|why| AppCommandError::configuration_invalid(why.note()))?;
                let Some(identity) = images.current(&entry) else {
                    return Err(AppCommandError::configuration_invalid(
                        "无法验证应用的可执行文件身份",
                    ));
                };
                settings.remembered_apps.retain(|saved| saved.key != key);
                settings.remembered_apps.push(RememberedApp {
                    key: key.to_owned(),
                    name: entry.app.name,
                    level,
                    executable_identity: identity.to_owned(),
                });
                // 保存期间按下停止也会暂停这笔授权，包括第一次记住应用。
                policy.remember_pending = Some(PendingGrant {
                    key: key.to_owned(),
                    images,
                    stop,
                });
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

#[cfg(all(test, any(target_os = "linux", windows)))]
mod tests {
    use super::VerifiedImages;
    use crate::computer::protocol::{RawApp, RawWindow};
    use crate::computer::targets::TargetTable;
    use std::path::Path;
    use std::process::{Child, Command};

    struct Running(Child);

    fn executable_identity(entry: &super::TargetEntry) -> Option<String> {
        let mut images = VerifiedImages::default();
        images.verify(&entry.app);
        images.current(entry).map(str::to_owned)
    }

    impl Drop for Running {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[cfg(target_os = "linux")]
    fn start(path: &Path) -> Running {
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
        child
    }

    #[cfg(windows)]
    #[test]
    fn remembered_image_fixture() {
        let Some(ready) = std::env::var_os("BEECODE_TEST_IMAGE_READY") else {
            return;
        };
        std::fs::write(ready, b"ready").unwrap();
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).unwrap();
    }

    #[cfg(windows)]
    fn start(path: &Path) -> Running {
        use std::os::windows::process::CommandExt;
        use std::process::Stdio;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

        // 复制改名后的 cmd.exe 可能因找不到系统资源提前退出。使用自身的
        // 测试入口，等到子进程完成初始化后再检查映像。
        let ready = path.with_extension("ready");
        let mut child = Running(
            Command::new(path)
                .arg("::remembered_image_fixture")
                .env("BEECODE_TEST_IMAGE_READY", &ready)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !ready.is_file() {
            if let Some(status) = child.0.try_wait().unwrap() {
                panic!("测试进程在映像核验前退出：{status}");
            }
            assert!(std::time::Instant::now() < deadline, "测试进程未就绪");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        std::fs::remove_file(ready).unwrap();
        child
    }

    fn launch(path: &Path, table: &TargetTable) -> (Running, super::TargetEntry) {
        let child = start(path);
        let pid = child.0.id();
        #[cfg(target_os = "linux")]
        let path = path.to_str().unwrap().to_owned();
        #[cfg(windows)]
        let path = crate::computer::procinfo::process_image(pid).unwrap().path;
        let window = RawWindow {
            window_id: 1,
            pid,
            app: RawApp {
                pid,
                name: "Test".into(),
                path: Some(path),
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
        #[cfg(target_os = "linux")]
        let source = Path::new("/usr/bin/sleep");
        #[cfg(windows)]
        let source = std::env::current_exe().unwrap();
        let path = dir.path().join("app.exe");
        std::fs::copy(source, &path).unwrap();
        let table = TargetTable::new();
        let (first, mut entry) = launch(&path, &table);
        #[cfg(windows)]
        {
            use std::os::windows::io::AsHandle;
            let process = first.0.as_handle().try_clone_to_owned().unwrap();
            let file = std::fs::File::open(&path).unwrap();
            super::windows_image::file_id(&file, entry.app.path.as_deref().unwrap())
                .expect("无法核对测试进程的路径和磁盘文件 ID");
            super::windows_image::verify_mapping(&process, &file)
                .expect("测试进程映像没有匹配原始文件");
        }
        let identity = executable_identity(&entry).expect("运行中的初始映像身份校验失败");
        let mut verified = VerifiedImages::default();
        verified.verify(&entry.app);
        entry.app.active = !entry.app.active;
        entry.identity.window_id += 1;
        verified.verify(&entry.app);
        assert_eq!(verified.0.len(), 1);
        assert_eq!(verified.current(&entry), Some(identity.as_str()));
        entry.identity.started_at = Some(entry.identity.started_at.unwrap().wrapping_add(1));
        entry.app.started_at = entry.identity.started_at;
        assert_eq!(verified.current(&entry), None);
        assert_eq!(executable_identity(&entry), None);
        drop(first);
        let (second, mut entry) = launch(&path, &table);
        assert_eq!(verified.current(&entry), None);
        assert_eq!(executable_identity(&entry), Some(identity.clone()));
        let mut images = VerifiedImages::default();
        images.verify(&entry.app);

        let replacement = dir.path().join("replacement");
        std::fs::copy(&path, &replacement).unwrap();
        let original = entry.app.path.replace(replacement.to_str().unwrap().into());
        assert_eq!(images.current(&entry), None);
        assert_eq!(executable_identity(&entry), None);
        entry.app.path = original;
        // Windows 不允许覆盖正在运行的程序，先单独核对不同文件的映射。
        #[cfg(windows)]
        {
            use std::os::windows::io::AsHandle;
            let process = second.0.as_handle().try_clone_to_owned().unwrap();
            let other = std::fs::File::open(&replacement).unwrap();
            assert_eq!(super::windows_image::verify_mapping(&process, &other), None);
            drop(second);
        }
        std::fs::rename(&replacement, &path).unwrap();
        assert!(images.current(&entry).is_none());
        assert_eq!(executable_identity(&entry), None);
        #[cfg(target_os = "linux")]
        drop(second);
        let (_third, entry) = launch(&path, &table);
        assert_ne!(executable_identity(&entry).unwrap(), identity);
    }
}
