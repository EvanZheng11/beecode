use std::path::{Path, PathBuf};
use std::process::Output;

use tokio::process::Command;

/// 调用方须先确认项目写入权限，并将返回路径与本次执行绑定。
pub(super) async fn prepare(root: &Path, attempt_id: &str) -> Result<PathBuf, String> {
    let storage =
        codeg_base::paths::resolve_effective_data_dir(&codeg_base::paths::codeg_home_dir())
            .join("agent-team")
            .join("worktrees");
    prepare_in(root, attempt_id, &storage).await
}

async fn prepare_in(root: &Path, attempt_id: &str, storage: &Path) -> Result<PathBuf, String> {
    if attempt_id.is_empty()
        || attempt_id.len() > 128
        || !attempt_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("无效的团队执行编号".into());
    }

    let inside = checked_git(
        git(root).args(["rev-parse", "--is-inside-work-tree"]),
        "检查 Git 工作树",
    )
    .await?;
    if String::from_utf8_lossy(&inside.stdout).trim() != "true" {
        return Err("项目目录必须位于 Git 工作树中".into());
    }

    let head = checked_git(
        git(root).args(["rev-parse", "--verify", "HEAD^{commit}"]),
        "读取基线 HEAD",
    )
    .await?;
    let head = String::from_utf8_lossy(&head.stdout);
    let head = head.trim();

    let filters = git(root)
        .args([
            "config",
            "--null",
            "--name-only",
            "--get-regexp",
            r"^filter\..*\.(process|smudge)$",
        ])
        .output()
        .await
        .map_err(|err| format!("读取 Git 检出过滤器失败（{err}）"))?;
    if !filters.status.success() && filters.status.code() != Some(1) {
        return Err(git_failure("读取 Git 检出过滤器", &filters));
    }

    let mut add = git(root);
    // 禁止检出时执行外部过滤器。必需过滤器不可用时由 Git 拒绝检出。
    for key in filters
        .stdout
        .split(|byte| *byte == 0)
        .filter(|key| !key.is_empty())
    {
        let key = std::str::from_utf8(key).map_err(|_| "无法解析 Git 检出过滤器配置")?;
        if key.contains('=') {
            return Err("无法安全覆盖 Git 检出过滤器配置".into());
        }
        add.arg("-c").arg(format!("{key}="));
    }

    std::fs::create_dir_all(storage)
        .map_err(|err| format!("创建团队工作区存储目录失败（{err}）"))?;
    let storage = storage
        .canonicalize()
        .map_err(|err| format!("定位团队工作区存储目录失败（{err}）"))?;
    let storage = codeg_base::paths::simplify_verbatim_path(&storage);
    let name = format!("wt_team_{attempt_id}");
    let branch = format!("worktrees/{name}");
    let directory = tempfile::Builder::new()
        .prefix(&format!("{name}_"))
        .tempdir_in(storage)
        .map_err(|err| format!("预留团队工作区目录失败（{err}）"))?;
    let hooks_path = directory.path().join("hooks");
    std::fs::create_dir(&hooks_path).map_err(|err| format!("创建空 Git 钩子目录失败（{err}）"))?;

    let mut hooks_config = std::ffi::OsString::from("core.hooksPath=");
    hooks_config.push(hooks_path);
    // 预留的目录需要跨请求保留，即使调用取消或 Git 只完成了部分操作。
    let worktree = directory.keep().join("checkout");
    checked_git(
        add.arg("-c")
            .arg(hooks_config)
            .args(["worktree", "add", "-b", &branch, "--"])
            .arg(&worktree)
            .arg(head),
        "创建独立 Git 工作树",
    )
    .await
    .map_err(|err| format!("{err}（分支 {branch}，目录 {}）", worktree.display()))?;

    Ok(worktree)
}

fn git(root: &Path) -> Command {
    let mut command = codeg_base::process::tokio_command("git");
    // 服务可能由 Git 启动，继承的索引、工作树或配置覆盖会改变命令的操作目标。
    for (key, _) in std::env::vars_os().filter(|(key, _)| {
        key.to_string_lossy()
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("GIT_"))
    }) {
        command.env_remove(key);
    }
    command
        .current_dir(root)
        .env("GIT_ALLOW_PROTOCOL", "")
        .args([
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
        ]);
    command
}

async fn checked_git(command: &mut Command, operation: &str) -> Result<Output, String> {
    let output = command
        .output()
        .await
        .map_err(|err| format!("{operation}失败（{err}）"))?;
    if !output.status.success() {
        return Err(git_failure(operation, &output));
    }
    Ok(output)
}

fn git_failure(operation: &str, output: &Output) -> String {
    format!(
        "{operation}失败（{}）",
        String::from_utf8_lossy(&output.stderr).trim()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn run(root: &Path, args: &[&str]) -> String {
        let output = checked_git(git(root).args(args), &args.join(" "))
            .await
            .unwrap();
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    async fn init(root: &Path) {
        run(root, &["init", "--quiet"]).await;
        run(root, &["config", "user.email", "test@example.invalid"]).await;
        run(root, &["config", "user.name", "Agent Team Test"]).await;
        run(root, &["config", "commit.gpgSign", "false"]).await;
    }

    #[tokio::test]
    async fn creates_an_independent_worktree_from_head_even_from_a_subdirectory() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project with spaces");
        let storage = fixture.path().join("storage");
        let subdir = root.join("src");
        std::fs::create_dir_all(&subdir).unwrap();
        init(&root).await;
        let file = subdir.join("tracked.txt");
        std::fs::write(&file, "committed").unwrap();
        run(&root, &["add", "src/tracked.txt"]).await;
        run(&root, &["-c", "core.hooksPath=", "commit", "-qm", "base"]).await;
        let head = run(&root, &["rev-parse", "HEAD"]).await;
        let source_ref = run(&root, &["symbolic-ref", "HEAD"]).await;
        std::fs::write(&file, "staged").unwrap();
        run(&root, &["add", "src/tracked.txt"]).await;
        std::fs::write(&file, "unstaged").unwrap();
        std::fs::write(root.join("untracked.txt"), "untracked").unwrap();

        let (first, second) = tokio::join!(
            prepare_in(&subdir, "attempt-1", &storage),
            prepare_in(&root, "attempt-2", &storage),
        );
        let first = first.unwrap();
        let second = second.unwrap();
        assert_ne!(first, second);
        for (path, attempt) in [(&first, "attempt-1"), (&second, "attempt-2")] {
            assert!(path.is_absolute());
            assert_eq!(run(path, &["rev-parse", "HEAD"]).await, head);
            assert_eq!(
                run(path, &["symbolic-ref", "HEAD"]).await,
                format!("refs/heads/worktrees/wt_team_{attempt}")
            );
            assert_eq!(
                std::fs::read_to_string(path.join("src/tracked.txt")).unwrap(),
                "committed"
            );
            assert!(!path.join("untracked.txt").exists());
        }
        assert!(prepare_in(&root, "attempt-1", &storage).await.is_err());
        std::fs::write(first.join("src/tracked.txt"), "from first attempt").unwrap();
        assert_eq!(
            std::fs::read_to_string(second.join("src/tracked.txt")).unwrap(),
            "committed"
        );
        assert_eq!(std::fs::read_to_string(file).unwrap(), "unstaged");
        assert_eq!(run(&root, &["show", ":src/tracked.txt"]).await, "staged");
        assert_eq!(run(&root, &["symbolic-ref", "HEAD"]).await, source_ref);
        assert_eq!(run(&root, &["rev-parse", "HEAD"]).await, head);
        assert_eq!(
            std::fs::read_to_string(root.join("untracked.txt")).unwrap(),
            "untracked"
        );
    }

    #[tokio::test]
    async fn refuses_invalid_inputs_before_creating_any_workspace() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        let storage = fixture.path().join("storage");
        std::fs::create_dir(&root).unwrap();
        assert!(prepare_in(&root, "valid", &storage).await.is_err());
        init(&root).await;
        assert!(prepare_in(&root, "valid", &storage).await.is_err());
        run(
            &root,
            &[
                "-c",
                "core.hooksPath=",
                "commit",
                "--allow-empty",
                "-qm",
                "base",
            ],
        )
        .await;
        for attempt in ["", "../escape", "-b/override", "a\\escape", "a\nb", "a@{b"] {
            assert!(prepare_in(&root, attempt, &storage).await.is_err());
        }
        assert!(!storage.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn skips_checkout_hooks_and_filters_and_refuses_a_required_filter() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        let storage = fixture.path().join("storage");
        std::fs::create_dir(&root).unwrap();
        init(&root).await;
        std::fs::write(root.join(".gitattributes"), "tracked.txt filter=teamtest\n").unwrap();
        std::fs::write(root.join("tracked.txt"), "committed\n").unwrap();
        run(&root, &["add", ".gitattributes", "tracked.txt"]).await;
        run(&root, &["-c", "core.hooksPath=", "commit", "-qm", "base"]).await;
        let hooks = root.join("test-hooks");
        std::fs::create_dir(&hooks).unwrap();
        let hook = hooks.join("post-checkout");
        std::fs::write(&hook, "#!/bin/sh\ntouch hook-ran\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        run(
            &root,
            &["config", "core.hooksPath", hooks.to_str().unwrap()],
        )
        .await;
        run(
            &root,
            &[
                "config",
                "filter.teamtest.smudge",
                "touch filter-ran && cat",
            ],
        )
        .await;

        let checkout = prepare_in(&root, "optional-filter", &storage)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(checkout.join("tracked.txt")).unwrap(),
            "committed\n"
        );
        for path in [&root, &checkout] {
            assert!(!path.join("hook-ran").exists());
            assert!(!path.join("filter-ran").exists());
        }

        run(&root, &["config", "filter.teamtest.required", "true"]).await;
        let error = prepare_in(&root, "required-filter", &storage)
            .await
            .unwrap_err();
        assert!(
            error.contains("worktrees/wt_team_required-filter"),
            "{error}"
        );
    }
}
