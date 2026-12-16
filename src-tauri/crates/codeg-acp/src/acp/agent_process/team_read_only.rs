//! 只读团队成员：隔离整个 ACP 进程树，不依赖模型、权限弹窗或工具白名单。
use crate::models::AgentType;
use std::{io, path::Path};
use tokio::process::Command;

pub(crate) fn check(agent: AgentType) -> Result<(), String> {
    if agent != AgentType::ClaudeCode || !platform::supported() {
        return Err(format!(
            "team_read_only_unsupported: {} 需要支持 Landlock ABI 3+ 的 Linux 和 Claude Code，未发送任务正文",
            agent.as_wire()
        ));
    }
    Ok(())
}

pub(super) use platform::Sandbox;

// SDK 参数只是请求。握手后核实正在服务此会话的 CLI 确实以严格模式启动。
pub(crate) fn strict_mcp_active(pid: u32) -> bool {
    let Ok(children) = std::fs::read_to_string(format!("/proc/{pid}/task/{pid}/children")) else {
        return false;
    };
    children.split_whitespace().any(|child| {
        let Ok(args) = std::fs::read(format!("/proc/{child}/cmdline")) else {
            return false;
        };
        let args: Vec<_> = args.split(|b| *b == 0).collect();
        args.contains(&b"--strict-mcp-config".as_slice())
            && args.contains(&b"--setting-sources=".as_slice())
            && args.contains(&b"--tools=Read,Glob,Grep".as_slice())
    })
}

#[cfg(not(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
)))]
mod platform {
    use super::*;
    pub fn supported() -> bool {
        false
    }
    pub enum Sandbox {}
    impl Sandbox {
        pub fn new(_: &Path) -> io::Result<Self> {
            Err(io::ErrorKind::Unsupported.into())
        }
        pub fn apply(&self, _: &mut Command) {
            match *self {}
        }
    }
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod platform {
    use super::*;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    pub struct Sandbox {
        state: tempfile::TempDir,
        rules: OwnedFd,
    }

    pub fn supported() -> bool {
        // ABI 2 才覆盖 REFER，ABI 3 才覆盖 TRUNCATE。
        unsafe { libc::syscall(libc::SYS_landlock_create_ruleset, 0usize, 0usize, 1u32) >= 3 }
    }

    impl Sandbox {
        pub fn new(cwd: &Path) -> io::Result<Self> {
            // 不信任进程或项目配置的 TMPDIR，创建前先检查真实路径。
            let base = Path::new("/tmp").canonicalize()?;
            if base.starts_with(cwd.canonicalize()?) {
                return Err(io::Error::other("临时状态目录不能位于工作区内"));
            }
            let state = tempfile::Builder::new()
                .prefix("beecode-read-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in(base)?;
            let dir = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(state.path())?;
            // linux/landlock.h：WRITE_FILE 与 REMOVE_DIR 到 TRUNCATE（含 REFER）。
            let writes: u64 = (1 << 1) | (0x7ff << 4);
            #[repr(C, packed)]
            struct PathBeneath {
                allowed_access: u64,
                parent_fd: i32,
            }
            let beneath = PathBeneath {
                allowed_access: writes,
                parent_fd: dir.as_raw_fd(),
            };
            // SAFETY: ABI 1 的 ruleset_attr 只有 handled_access_fs，后续字段省略即为 0。
            let fd =
                unsafe { libc::syscall(libc::SYS_landlock_create_ruleset, &writes, 8usize, 0u32) };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: 上述调用成功后返回新描述符，所有权仅交给 rules。
            let rules = unsafe { OwnedFd::from_raw_fd(fd as i32) };
            if unsafe {
                libc::syscall(
                    libc::SYS_landlock_add_rule,
                    rules.as_raw_fd(),
                    1u32,
                    &beneath,
                    0u32,
                )
            } < 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { state, rules })
        }

        pub fn apply(&self, cmd: &mut Command) {
            // 仅保留启动、模型和网络所需环境，不继承宿主令牌、插件和命令钩子。
            let mut env = Vec::new();
            for key in [
                "PATH",
                "LANG",
                "LC_ALL",
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "CLAUDE_CODE_OAUTH_TOKEN",
                "ANTHROPIC_MODEL",
                "ANTHROPIC_DEFAULT_OPUS_MODEL",
                "ANTHROPIC_DEFAULT_SONNET_MODEL",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                "HTTPS_PROXY",
                "HTTP_PROXY",
                "NO_PROXY",
                "SSL_CERT_FILE",
                "NODE_EXTRA_CA_CERTS",
                crate::process::owned_jobs::KEY,
            ] {
                let value = match cmd.as_std().get_envs().find(|(k, _)| *k == key) {
                    Some((_, value)) => value.map(ToOwned::to_owned),
                    None => std::env::var_os(key),
                };
                if let Some(value) = value {
                    env.push((key, value));
                }
            }
            cmd.env_clear()
                .envs(env)
                .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
            for key in [
                "HOME",
                "CLAUDE_CONFIG_DIR",
                "TMPDIR",
                "TMP",
                "TEMP",
                "XDG_CONFIG_HOME",
                "XDG_STATE_HOME",
                "XDG_CACHE_HOME",
                "XDG_DATA_HOME",
            ] {
                cmd.env(key, self.state.path());
            }
            let rules = self.rules.as_raw_fd();
            let mut filter = metadata_filter();
            // SAFETY: fork 后仅执行系统调用，所有内存及规则已在父进程准备好。
            // 任一步失败均由 spawn 返回错误，绝不执行未受限的适配器。
            unsafe {
                cmd.pre_exec(move || {
                    let prog = libc::sock_fprog {
                        len: filter.len() as u16,
                        filter: filter.as_mut_ptr(),
                    };
                    if libc::syscall(
                        libc::SYS_close_range,
                        3u32,
                        u32::MAX,
                        libc::CLOSE_RANGE_CLOEXEC,
                    ) < 0
                        || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0
                        || libc::syscall(libc::SYS_landlock_restrict_self, rules, 0u32) < 0
                        || libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &prog) < 0
                    {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
    }

    // Landlock 不限制 chmod、属主、时间和 xattr；同时封住 io_uring 和兼容 ABI。
    fn metadata_filter() -> Vec<libc::sock_filter> {
        use libc::*;
        #[cfg(target_arch = "x86_64")]
        const ARCH: u32 = 0xc000003e;
        #[cfg(target_arch = "aarch64")]
        const ARCH: u32 = 0xc00000b7;
        let op = |code: u32, jt, jf, k| sock_filter {
            code: code as u16,
            jt,
            jf,
            k,
        };
        let deny = || op(BPF_RET, 0, 0, SECCOMP_RET_ERRNO | EPERM as u32);
        let mut filter = vec![
            op(BPF_LD | BPF_W | BPF_ABS, 0, 0, 4), // seccomp_data.arch
            op(BPF_JMP | BPF_JEQ, 1, 0, ARCH),
            deny(),
            op(BPF_LD | BPF_W | BPF_ABS, 0, 0, 0), // seccomp_data.nr
            op(BPF_JMP | BPF_JGE, 0, 1, 0x40000000),
            deny(),
        ];
        for nr in [
            SYS_fchmod,
            SYS_fchmodat,
            SYS_fchown,
            SYS_fchownat,
            SYS_utimensat,
            SYS_setxattr,
            SYS_fsetxattr,
            SYS_lsetxattr,
            SYS_removexattr,
            SYS_fremovexattr,
            SYS_lremovexattr,
            SYS_io_uring_setup,
            SYS_open_by_handle_at,
            SYS_mount,
            SYS_move_mount,
            452,
            463,
            466, // fchmodat2、setxattrat、removexattrat
            #[cfg(target_arch = "x86_64")]
            SYS_chmod,
            #[cfg(target_arch = "x86_64")]
            SYS_chown,
            #[cfg(target_arch = "x86_64")]
            SYS_lchown,
            #[cfg(target_arch = "x86_64")]
            SYS_utime,
            #[cfg(target_arch = "x86_64")]
            SYS_utimes,
            #[cfg(target_arch = "x86_64")]
            SYS_futimesat,
        ] {
            filter.push(op(BPF_JMP | BPF_JEQ, 0, 1, nr as u32));
            filter.push(deny());
        }
        filter.push(op(BPF_RET, 0, 0, SECCOMP_RET_ALLOW));
        filter
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::acp::agent_process::AcpAgent;
        use std::fs;

        #[tokio::test]
        async fn team_read_only_child_and_descendants_cannot_change_files() {
            let project = tempfile::tempdir().unwrap();
            let outside = tempfile::tempdir().unwrap();
            let source = project.path().join("source");
            let other = outside.path().join("other");
            fs::write(&source, "original").unwrap();
            fs::write(&other, "outside").unwrap();
            std::os::unix::fs::symlink(&other, project.path().join("link")).unwrap();
            let agent = AcpAgent::from_args([
                "/bin/sh",
                "-c",
                r#"
                test "$(cat source)" = original && test "$(cat link)" = outside || exit 10
                echo state > "$HOME/state" || exit 11
                (echo overwrite > source) && exit 12
                (echo append >> link) && exit 13
                touch new && exit 14
                mkdir newdir && exit 15
                rm source && exit 16
                mv source renamed && exit 17
                chmod 000 source && exit 18
                truncate -s 0 source && exit 19
                ln source "$HOME/hardlink" && exit 20
                /bin/sh -c 'echo child > source' && exit 21
                exit 0
            "#,
            ])
            .unwrap()
            .with_current_dir(project.path());
            if !supported() {
                assert!(agent
                    .with_team_read_only(AgentType::ClaudeCode, project.path())
                    .is_err());
                return;
            }
            let agent = agent
                .with_team_read_only(AgentType::ClaudeCode, project.path())
                .unwrap();
            let state = agent.read_only.as_ref().unwrap().state.path().to_owned();
            assert!(!state.starts_with(project.path()));
            let (_stdin, _stdout, _stderr, mut child) = agent.spawn_process().unwrap();
            let status = child.wait().await.unwrap();
            assert!(status.success(), "{status}");
            assert_eq!(fs::read_to_string(state.join("state")).unwrap(), "state\n");
            assert_eq!(fs::read_to_string(&source).unwrap(), "original");
            assert_eq!(fs::read_to_string(other).unwrap(), "outside");
            drop(agent);
            assert!(!state.exists());
            let normal = AcpAgent::from_args(["/bin/sh", "-c", "echo normal > source"])
                .unwrap()
                .with_current_dir(project.path());
            let (_, _, _, mut child) = normal.spawn_process().unwrap();
            assert!(child.wait().await.unwrap().success());
            assert_eq!(fs::read_to_string(source).unwrap(), "normal\n");
        }

        #[tokio::test]
        async fn team_read_only_invalid_rules_never_exec() {
            assert!(Sandbox::new(Path::new("/tmp")).is_err());
            if !supported() {
                return;
            }
            let project = tempfile::tempdir().unwrap();
            let mut sandbox = Sandbox::new(project.path()).unwrap();
            sandbox.rules = std::fs::File::open(project.path()).unwrap().into();
            let mut cmd = Command::new("/bin/sh");
            cmd.current_dir(project.path())
                .args(["-c", "echo ran > marker"]);
            sandbox.apply(&mut cmd);
            assert!(cmd.spawn().is_err());
            assert!(!project.path().join("marker").exists());
        }
    }
}
