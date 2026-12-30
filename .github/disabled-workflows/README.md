# 已停用的工作流备份

这里的文件不会被 GitHub Actions 扫描执行（GitHub 只读取 `.github/workflows/` 顶层目录）。
保留仅为可随时恢复。

- `test.yml`：原先在 `push` 到 main 和 `pull_request` 时运行前端 lint/vitest/build
  与三平台 Rust 测试。2026-10-23 按需求停用，CI 不再跑测试。
  如需恢复：`git mv .github/disabled-workflows/test.yml .github/workflows/test.yml`
- `agent-e2e.yml`、`agent-handshake.yml`：上游 0.61.0 新增的定时 / push / PR 测试流程，
  与 BeeCode 停用 CI 测试的策略冲突，合并时移出自动触发目录。
  如需启用：`git mv .github/disabled-workflows/agent-e2e.yml .github/workflows/`
  （及 `agent-handshake.yml`）。
- `agent-manifest-publish.yml`：上游定时协议基线相关的手动发布流程，随上述两项一并停用。
