// 发布签名版本门禁：node --test scripts/release-signing-version.test.mjs
// 手动 workflow_dispatch 时 GITHUB_REF_NAME 是分支名，不能写入 minisign 可信注释。
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { parse } from "yaml"
import { uploadReleaseAssets } from "./upload-release-assets.mjs"
import {
  expectedAssets,
  expectedReleaseAssets,
} from "./generate-updater-manifest.mjs"

const workflow = readFileSync(
  new URL("../.github/workflows/release.yml", import.meta.url),
  "utf8"
)

function step(name) {
  const start = workflow.indexOf(`- name: ${name}`)
  assert.notEqual(start, -1, `缺少步骤：${name}`)
  const rest = workflow.slice(start)
  const next = rest.search(/\n {6}- name: /)
  return next === -1 ? rest : rest.slice(0, next)
}

test("Linux 服务器归档包含可执行的独立桌面入口和说明", () => {
  const { steps } = parse(workflow).jobs["build-server"]
  const pack = steps.find((s) => s.name === "Package (Unix)").run
  const linux = pack.match(/if \[\[ .*?-linux-gnu \]\]; then([\s\S]*?)fi\n/)
  assert.ok(linux && linux.index < pack.indexOf("tar czf"))
  assert.match(linux[1], /install -m 755 scripts\/beecode-virtual-desktop\.sh/)
  assert.match(linux[1], /cp docs\/virtual-desktop\.md/)
})

test("发布前执行桌面同步启动与服务器异步启动回归", () => {
  const steps = parse(workflow).jobs["build-tauri"].steps
  const index = steps.findIndex(
    (step) => step.name === "桌面与服务器启动运行时回归"
  )
  assert.ok(index >= 0, "缺少启动运行时回归门禁")
  const gate = steps[index]
  assert.equal(gate.if, "matrix.target == 'x86_64-unknown-linux-gnu'")
  assert.equal(gate["continue-on-error"], undefined)
  assert.equal(gate["working-directory"], "src-tauri")
  assert.match(gate.run, /set -euo pipefail/)
  const frontendCheck = steps.findIndex(
    (step) => step.name === "检查静态前端入口"
  )
  assert.ok(
    frontendCheck >= 0 && frontendCheck < index,
    "编译启动测试前必须检查下载的 Tauri frontendDist"
  )
  assert.match(
    gate.run,
    /cargo test --locked --features test-utils --test delegation_startup/
  )
  assert.match(
    gate.run,
    /cargo test --locked --no-default-features --features test-utils --test delegation_startup/
  )
  assert.ok(
    index <
      steps.findIndex(
        (step) => step.name === "Build and upload to draft release (Linux x64)"
      ),
    "启动回归必须先于桌面产物上传"
  )
})

test("桌面和服务器复用同一份静态前端，服务器仍安装签名工具", () => {
  const jobs = parse(workflow).jobs
  const sourceRef = "${{ needs.create-draft-release.outputs.source_ref }}"
  const frontend = jobs["build-frontend"]
  assert.equal(frontend.steps[0].with.ref, sourceRef)
  assert.equal(jobs.speech.with.source_ref, sourceRef)
  const speech = parse(
    readFileSync(
      new URL("../.github/workflows/speech.yml", import.meta.url),
      "utf8"
    )
  )
  for (const job of [speech.jobs.key, speech.jobs.build]) {
    assert.equal(
      job.steps[0].with.ref,
      "${{ inputs.source_ref || github.sha }}"
    )
  }
  assert.match(
    frontend.steps.find((step) => step.name === "导出静态前端").run,
    /pnpm build\ntest -s out\/index\.html/
  )
  assert.equal(
    frontend.outputs.artifact_id,
    "${{ steps.frontend.outputs.artifact-id }}"
  )

  for (const id of ["build-tauri", "build-server"]) {
    const job = jobs[id]
    assert.equal(job.steps[0].with.ref, sourceRef)
    assert.ok(job.needs.includes("build-frontend"))
    const download = job.steps.find((step) => step.name === "下载共享前端产物")
    assert.deepEqual(download.with, {
      "artifact-ids": "${{ needs.build-frontend.outputs.artifact_id }}",
      "merge-multiple": true,
      path: "out",
    })
    assert.ok(
      !job.steps.some((step) =>
        /pnpm (?:--dir \.\. )?build\b/.test(step.run ?? "")
      )
    )
  }

  const server = jobs["build-server"].steps
  assert.ok(server.some((step) => step.uses?.startsWith("pnpm/action-setup@")))
  assert.equal(
    server.find((step) => step.name === "安装服务器产物签名工具").run,
    "pnpm install --frozen-lockfile"
  )
})

test("macOS 服务器和桌面的 Helper 分别使用独立签名身份", () => {
  const jobs = parse(workflow).jobs
  const desktopTrust = readFileSync(
    new URL("./configure-macos-release-trust.sh", import.meta.url),
    "utf8"
  )
  const server = jobs["build-server"].steps
  const pins = server.filter((s) =>
    s.run?.includes("CODEG_COMPUTER_HELPER_REQUIREMENT=")
  )
  assert.equal(pins.length, 1)
  const signing = server.find((s) => s.run?.includes("-i codeg-computer-helper "))
  assert.ok(signing)
  assert.ok(server.indexOf(pins[0]) < server.indexOf(signing))
  assert.ok(desktopTrust.includes('identifier \\"app.codeg.computer-helper\\"'))
  assert.ok(pins[0].run.includes('identifier \\"codeg-computer-helper\\"'))
  assert.ok(!pins[0].run.includes("app.codeg.computer-helper"))
  assert.ok(signing.run.includes('codesign --verify --strict -R="$CODEG_COMPUTER_HELPER_REQUIREMENT" "$dir/codeg-computer-helper"'))
})

test("macOS arm64 在打包后、清理证书前验证最终应用的 Helper", () => {
  const jobs = parse(workflow).jobs
  assert.doesNotMatch(workflow, /build-macos-signature-test|verify-macos-signature/)
  assert.doesNotMatch(workflow, /beecode-macos-arm64-signed-helper|codeg-signed-helper\.tar/)
  const { steps } = jobs["build-tauri"]
  const build = steps.findIndex((s) => s.id === "tauri_macos")
  const verify = steps.findIndex((s) =>
    s.run?.includes("test-macos-release-signature.sh verify")
  )
  const cleanup = steps.findIndex((s) =>
    s.run?.includes("import-macos-self-signed-certificate.sh cleanup")
  )
  assert.ok(build >= 0 && build < verify && verify < cleanup)
  assert.match(steps[cleanup].if, /always\(\)/)
  const gate = steps[verify]
  assert.equal(gate.if, "matrix.target == 'aarch64-apple-darwin'")
  assert.equal(gate["continue-on-error"], undefined)
  assert.match(gate.run, /set -euo pipefail/)
  assert.match(
    gate.run,
    /BeeCode\.app\/Contents\/Helpers\/codeg-computer-helper\.app/
  )
  assert.match(
    gate.run,
    /test-macos-release-signature\.sh build "\$harness"\s+bash .*test-macos-release-signature\.sh verify "\$harness" "\$helper"/
  )
  const checkout = steps.find((s) => s.with?.path === ".release-tools")
  assert.match(checkout.with["sparse-checkout"], /scripts\/test-macos-release-signature\.sh/)
  const script = readFileSync(
    new URL("./test-macos-release-signature.sh", import.meta.url),
    "utf8"
  )
  assert.match(
    script,
    /-p codeg-acp --features test-utils,tauri-runtime\b/,
    "握手程序必须使用桌面 Helper 签名标识"
  )
})

test("按 ID 下载发布产物前拒绝空值和多个 ID", () => {
  const { jobs } = parse(workflow)
  for (const id of ["build-tauri", "build-server"]) {
    const { steps } = jobs[id]
    const downloadIndex = steps.findIndex((step) => step.with?.["artifact-ids"])
    const download = steps[downloadIndex]
    const guard = steps[downloadIndex - 1]
    assert.equal(guard.env?.ARTIFACT_ID, download.with["artifact-ids"], id)
    assert.equal(guard.if, undefined)
    assert.equal(guard["continue-on-error"], undefined)
    for (const [artifactId, expectedStatus] of [
      ["123", 0],
      ["", 1],
      ["0", 1],
      ["1,2", 1],
      ["invalid", 1],
    ]) {
      const result = spawnSync("bash", ["-c", guard.run], {
        env: { ...process.env, ARTIFACT_ID: artifactId },
      })
      assert.equal(result.status, expectedStatus, `${id}: ${artifactId}`)
    }
  }
})

test("桌面 artifact 上传有限重试且最终失败仍阻断发布", () => {
  const steps = parse(workflow).jobs["build-tauri"].steps
  const uploads = steps.filter((step) =>
    step.id?.startsWith("desktop-artifact-")
  )
  assert.deepEqual(
    uploads.map((step) => step.id),
    [
      "desktop-artifact-first",
      "desktop-artifact-second",
      "desktop-artifact-final",
    ]
  )
  const [first, second, final] = uploads
  assert.equal(first.if, undefined, "上游构建失败时不得越过默认成功门控")
  assert.equal(first["continue-on-error"], true)
  assert.equal(second["continue-on-error"], true)
  assert.equal(final["continue-on-error"], undefined, "末次失败必须让 job 失败")
  assert.equal(
    second.if,
    "${{ !cancelled() && steps.desktop-artifact-first.outcome == 'failure' }}"
  )
  assert.equal(
    final.if,
    "${{ !cancelled() && steps.desktop-artifact-second.outcome == 'failure' }}"
  )
  for (const upload of uploads) {
    assert.equal(upload.uses, "actions/upload-artifact@v4")
    assert.equal(upload["timeout-minutes"], 12)
    assert.deepEqual(upload.with, {
      name: "beecode-desktop-${{ matrix.target }}",
      path: "src-tauri/target/${{ matrix.target }}/release/bundle/installers",
      "if-no-files-found": "error",
      "compression-level": 0,
      overwrite: true,
    })
  }
  for (const [name, next, delay] of [
    ["等待桌面 artifact 服务恢复（第二次前）", second, "sleep 15"],
    ["等待桌面 artifact 服务恢复（末次前）", final, "sleep 30"],
  ]) {
    const wait = steps.find((step) => step.name === name)
    assert.equal(wait.if, next.if)
    assert.equal(wait.run, delay)
    assert.ok(steps.indexOf(wait) < steps.indexOf(next))
  }

  // 按解析出的工作流属性演算重试链，不把 continue-on-error 的 conclusion
  // 当作 outcome；否则真实失败会被误判成功，第二次根本不会运行。
  function simulate(
    results,
    { canceled = false, cancelAfter = Infinity, upstreamFailed = false } = {}
  ) {
    const outcomes = new Map()
    let failed = upstreamFailed
    const attempted = []
    for (const upload of uploads) {
      if (attempted.length >= cancelAfter) canceled = true
      const previous = upload.if?.match(/steps\.([\w-]+)\.outcome/)[1]
      const enabled = previous
        ? !canceled && outcomes.get(previous) === "failure"
        : !canceled && !failed
      if (!enabled) {
        outcomes.set(upload.id, "skipped")
        continue
      }
      const outcome = results[attempted.length]
      assert.ok(["success", "failure"].includes(outcome))
      attempted.push(upload.id)
      outcomes.set(upload.id, outcome)
      if (outcome === "failure" && !upload["continue-on-error"]) failed = true
    }
    return { attempted: attempted.length, failed }
  }
  assert.deepEqual(simulate(["success"]), { attempted: 1, failed: false })
  assert.deepEqual(simulate(["failure", "success"]), {
    attempted: 2,
    failed: false,
  })
  assert.deepEqual(simulate(["failure", "failure", "success"]), {
    attempted: 3,
    failed: false,
  })
  assert.deepEqual(simulate(["failure", "failure", "failure"]), {
    attempted: 3,
    failed: true,
  })
  assert.deepEqual(simulate([], { canceled: true }), {
    attempted: 0,
    failed: false,
  })
  assert.deepEqual(simulate(["failure"], { cancelAfter: 1 }), {
    attempted: 1,
    failed: false,
  })
  assert.deepEqual(simulate([], { upstreamFailed: true }), {
    attempted: 0,
    failed: true,
  })
  assert.ok(
    steps.indexOf(final) <
      steps.findIndex((step) => step.name === "上传桌面校验文件到草稿发布")
  )
})

test("Docker 输入 artifact 重试只在 Linux 首次上传失败后启用", () => {
  const steps = parse(workflow).jobs["build-server"].steps
  const uploads = steps.filter((step) =>
    step.id?.startsWith("docker-artifact-")
  )
  assert.deepEqual(
    uploads.map((step) => step.id),
    ["docker-artifact-first", "docker-artifact-second", "docker-artifact-final"]
  )
  const [first, second, final] = uploads
  assert.equal(
    first.if,
    "startsWith(matrix.target, 'x86_64-unknown-linux') || startsWith(matrix.target, 'aarch64-unknown-linux')"
  )
  assert.equal(first["continue-on-error"], true)
  assert.equal(second["continue-on-error"], true)
  assert.equal(final["continue-on-error"], undefined)
  assert.equal(
    second.if,
    "${{ !cancelled() && steps.docker-artifact-first.outcome == 'failure' }}"
  )
  assert.equal(
    final.if,
    "${{ !cancelled() && steps.docker-artifact-second.outcome == 'failure' }}"
  )
  for (const upload of uploads) {
    assert.equal(upload.uses, "actions/upload-artifact@v4")
    assert.equal(upload["timeout-minutes"], 12)
    assert.deepEqual(upload.with, {
      name: "${{ matrix.artifact }}",
      path: "dist/${{ matrix.artifact }}",
      "retention-days": 1,
      "if-no-files-found": "error",
      overwrite: true,
    })
  }
  for (const [name, next, delay] of [
    ["等待 Docker 输入 artifact 服务恢复（第二次前）", second, "sleep 15"],
    ["等待 Docker 输入 artifact 服务恢复（末次前）", final, "sleep 30"],
  ]) {
    const wait = steps.find((step) => step.name === name)
    assert.equal(wait.if, next.if)
    assert.equal(wait.run, delay)
    assert.ok(steps.indexOf(wait) < steps.indexOf(next))
  }
  assert.ok(
    steps.indexOf(final) <
      steps.findIndex((step) => step.name === "生成服务器包完整性校验（Unix）")
  )
  const docker = parse(workflow).jobs["build-docker"]
  assert.ok(docker.needs.includes("build-server"))
})

test("服务器签名使用已解析发布标签，并校验可信注释版本", () => {
  for (const name of [
    "用更新签名密钥签服务器包（Unix）",
    "用更新签名密钥签服务器包（Windows）",
  ]) {
    const body = step(name)
    assert.match(
      body,
      /RELEASE_TAG: \$\{\{ needs\.create-draft-release\.outputs\.tag \}\}/
    )
    assert.doesNotMatch(body, /GITHUB_REF_NAME/)
    assert.match(body, /version:/)
  }
  assert.match(
    step("用更新签名密钥签服务器包（Unix）"),
    /--app-version "\$\{RELEASE_TAG#v\}"/
  )
  assert.match(
    step("用更新签名密钥签服务器包（Windows）"),
    /--app-version \$version/
  )
})

test("Unix 与 Windows 校验命令解码真实格式并拒绝错误版本", () => {
  const steps = parse(workflow).jobs["build-server"].steps
  const dir = mkdtempSync(join(tmpdir(), "codeg-signature-test-"))
  const file = join(dir, "artifact.sig")
  try {
    writeFileSync(
      file,
      Buffer.from(
        "untrusted comment: signature\nAAAA\ntrusted comment: timestamp:1\tfile:artifact\tversion:0.38.1\nBBBB\n"
      ).toString("base64")
    )
    for (const step of steps.filter((step) =>
      step.name?.startsWith("用更新签名密钥签服务器包")
    )) {
      const command = step.run
        .split("\n")
        .find(
          (line) =>
            line.startsWith("node -e '") && line.includes("version:${version}")
        )
      assert.ok(command, step.name)
      const code = command.match(/^node -e '([^']+)'/)[1]
      assert.match(
        execFileSync(process.execPath, ["-e", code, file, "0.38.1"], {
          encoding: "utf8",
        }),
        /version:0.38.1/
      )
      assert.notEqual(
        spawnSync(process.execPath, ["-e", code, file, "0.38.10"]).status,
        0
      )
      assert.notEqual(
        spawnSync(process.execPath, ["-e", code, file, "main"]).status,
        0
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("客户端公钥副本一致且为可解析的 Ed25519 公钥", async () => {
  const { createPublicKey } = await import("node:crypto")
  const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"))
  const rust = readFileSync("src-tauri/src/update/verify.rs", "utf8")
  assert.equal(
    rust.match(/const TAURI_PUBKEY_B64: &str = "([^"]+)"/)[1],
    config.plugins.updater.pubkey
  )
  const text = Buffer.from(config.plugins.updater.pubkey, "base64").toString(
    "utf8"
  )
  const key = Buffer.from(text.split(/\r?\n/)[1], "base64")
  assert.equal(key.length, 42)
  assert.equal(key.subarray(0, 2).toString(), "Ed")
  assert.equal(
    key.readBigUInt64LE(2).toString(16).toUpperCase(),
    "AC1565DF083F5E9A"
  )
  assert.equal(config.plugins.updater.requireSignedVersion, true)
  assert.equal(
    createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        key.subarray(10),
      ]),
      format: "der",
      type: "spki",
    }).asymmetricKeyType,
    "ed25519"
  )
})

test("桌面与服务器签名 key ID 不匹配必须阻断发布", () => {
  const jobs = parse(workflow).jobs
  const steps = [
    ...jobs["build-server"].steps.filter((s) =>
      s.name?.startsWith("用更新签名密钥签服务器包")
    ),
    jobs["build-tauri"].steps.find((s) => s.name === "校验 updater 产物已签名"),
  ]
  const dir = mkdtempSync(join(tmpdir(), "codeg-key-id-test-"))
  try {
    const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"))
    const key = Buffer.from(
      Buffer.from(config.plugins.updater.pubkey, "base64")
        .toString("utf8")
        .split(/\r?\n/)[1],
      "base64"
    )
    const file = join(dir, "artifact.sig")
    for (const s of steps) {
      const command = s.run
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith("node -e '") && line.includes("key ID"))
      assert.ok(command, s.name)
      const code = command.match(/^node -e '([^']+)'/)[1]
      // 构造签名头检查门禁；内容签名仍由客户端独立测试验证。
      const signature = Buffer.alloc(74)
      signature.write("ED")
      key.copy(signature, 2, 2, 10)
      const write = (bytes) =>
        writeFileSync(
          file,
          Buffer.from(
            `untrusted comment: 测试\n${bytes.toString("base64")}\n`
          ).toString("base64")
        )
      write(signature)
      assert.equal(
        spawnSync(process.execPath, ["-e", code, file]).status,
        0,
        s.name
      )
      signature[2] ^= 1
      write(signature)
      assert.notEqual(
        spawnSync(process.execPath, ["-e", code, file]).status,
        0,
        s.name
      )
      write(Buffer.alloc(0))
      assert.notEqual(
        spawnSync(process.execPath, ["-e", code, file]).status,
        0,
        s.name
      )
      if (s.shell === "pwsh")
        assert.match(s.run, /if \(\$LASTEXITCODE -ne 0\).*公钥校验失败/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("标签推送仍从 GITHUB_REF_NAME 解析发布标签", () => {
  const start = workflow.indexOf("name: 解析源码与发布通道")
  assert.notEqual(start, -1)
  const meta = workflow.slice(start, start + 2500)
  assert.match(meta, /workflow_dispatch/)
  assert.match(meta, /refs\/tags\/\*/)
  assert.match(meta, /TAG="\$GITHUB_REF_NAME"/)
  assert.match(meta, /tag=%s/)
})

test("仅构建 Artifacts 时使用源码版本，已解析标签优先", () => {
  const steps = parse(workflow).jobs["build-server"].steps
  const unix = steps.find(
    (step) => step.name === "用更新签名密钥签服务器包（Unix）"
  )
  const prelude = unix.run.slice(0, unix.run.indexOf("file="))
  const version = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url))
  ).version
  for (const tag of ["", "v0.38.1", "v0.38.1-rc.1+test"]) {
    const result = execFileSync(
      "bash",
      ["-c", prelude + 'printf "%s" "$RELEASE_TAG"'],
      {
        cwd: new URL("../", import.meta.url),
        env: {
          ...process.env,
          TAURI_SIGNING_PRIVATE_KEY: "test",
          RELEASE_TAG: tag,
        },
        encoding: "utf8",
      }
    )
    assert.equal(result, tag || "v" + version)
  }
  const windows = steps.find(
    (step) => step.name === "用更新签名密钥签服务器包（Windows）"
  )
  assert.ok(windows.run.includes("IsNullOrEmpty($env:RELEASE_TAG)"))
  assert.ok(windows.run.includes('require("./package.json").version'))
})

test("BeeCode 版本、更新源及兼容契约一致", () => {
  const read = (file) =>
    readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
  const pkg = JSON.parse(read("package.json"))
  const config = JSON.parse(read("src-tauri/tauri.conf.json"))
  const cargo = read("src-tauri/Cargo.toml")
  assert.equal(pkg.name, "beecode")
  assert.equal(pkg.version, "0.61.2")
  assert.equal(config.version, pkg.version)
  assert.equal(config.productName, "BeeCode")
  assert.equal(config.mainBinaryName, "codeg")
  assert.equal(config.identifier, "app.codeg")
  assert.deepEqual(config.bundle.linux.deb.conflicts, ["codeg"])
  assert.deepEqual(config.bundle.linux.deb.replaces, ["codeg"])
  assert.deepEqual(config.bundle.linux.rpm.obsoletes, ["codeg"])
  assert.deepEqual(config.bundle.linux.rpm.provides, ["codeg"])
  assert.deepEqual(config.plugins["deep-link"].desktop.schemes, ["codeg"])
  assert.deepEqual(config.plugins.updater.endpoints, [
    "https://github.com/EvanZheng11/beecode/releases/latest/download/latest.json",
  ])
  assert.equal(
    cargo.match(/\[workspace\.package\]\n(?:#.*\n)*version = "([^"]+)"/)?.[1],
    pkg.version
  )
  assert.match(cargo, /\[package\]\nname = "codeg"\nversion\.workspace = true/)
  assert.match(cargo, /default-run = "codeg"/)
  const lock = read("src-tauri/Cargo.lock")
  assert.equal(lock.match(/^name = "codeg"\nversion = "([^"]+)"/m)?.[1], pkg.version)
  assert.equal([...lock.matchAll(/^name = "codeg"$/gm)].length, 1)
  assert.doesNotMatch(lock, /^name = "beecode"$/m)
  assert.match(cargo, /\[lib\][\s\S]*?name = "codeg_lib"/)
  assert.match(cargo, /tauri-plugin-opener = \{ version = "2"/)
  assert.match(cargo, /webview2-com = \{ version = "0\.39"/)
  assert.match(cargo, /windows = \{ version = "0\.62"/)
  assert.equal(pkg.dependencies["@tauri-apps/plugin-opener"], "^2.7.2")
  assert.match(
    read("src-tauri/apps/codeg-cli/src/connect.rs"),
    /base\.join\("codeg"\)/
  )
  assert.match(
    read("src-tauri/apps/codeg-cli/src/commands.rs"),
    /open_url\("codeg:\/\/open"/
  )
})

test("BeeCode 发布保留六桌面、五服务器和完整发布依赖", () => {
  const jobs = parse(workflow).jobs
  const desktop = jobs["build-tauri"]
  assert.equal(desktop.strategy["fail-fast"], false)
  assert.deepEqual(
    desktop.strategy.matrix.include.map((cell) => cell.target).sort(),
    [
      "x86_64-unknown-linux-gnu",
      "aarch64-unknown-linux-gnu",
      "x86_64-pc-windows-msvc",
      "aarch64-pc-windows-msvc",
      "x86_64-apple-darwin",
      "aarch64-apple-darwin",
    ].sort()
  )
  const server = jobs["build-server"]
  assert.equal(server.strategy["fail-fast"], false)
  assert.equal(server.strategy.matrix.include.length, 5)
  const startup = jobs["check-desktop"]
  assert.equal(startup.strategy["fail-fast"], false)
  assert.deepEqual(
    startup.strategy.matrix.include.map((cell) => cell.target).sort(),
    desktop.strategy.matrix.include.map((cell) => cell.target).sort()
  )
  const bundles = desktop.steps.find((step) => step.id === "bundles")
  for (const action of desktop.steps.filter((step) =>
    step.uses?.startsWith("tauri-apps/tauri-action@")
  )) {
    assert.ok(action.id && bundles.env.ARTIFACT_PATHS.includes(`steps.${action.id}.outputs.artifactPaths`))
  }
  const docker = jobs["build-docker"]
  assert.equal(docker.if, "needs.create-draft-release.outputs.release_id != ''")
  for (const name of [
    "Log in to GitHub Container Registry",
    "Build and push Docker image",
  ]) {
    const step = docker.steps.find((step) => step.name === name)
    assert.ok(step, `缺少 Docker 发布步骤：${name}`)
    assert.equal(step.if, undefined, `${name} 必须覆盖手动标签发布`)
  }
  assert.equal(
    docker.steps.find((step) => step.name === "Build and push Docker image")
      .with.push,
    true
  )
  const install = readFileSync(
    new URL("../src-tauri/src/update/install.rs", import.meta.url),
    "utf8"
  )
  for (const cell of server.strategy.matrix.include) {
    assert.ok(cell.artifact.startsWith("beecode-server-"))
    assert.ok(install.includes(`"${cell.artifact}"`))
  }
  for (const need of [
    "build-tauri",
    "check-desktop",
    "build-server",
    "build-docker",
    "generate-updater-manifest",
  ]) {
    assert.ok(jobs["publish-release"].needs.includes(need))
    assert.ok(
      jobs["publish-release"].if.includes(`needs.${need}.result == 'success'`)
    )
  }
  const manifest = jobs["generate-updater-manifest"]
  for (const need of ["build-tauri", "build-server"]) {
    assert.ok(manifest.needs.includes(need))
    assert.ok(manifest.if.includes(`needs.${need}.result == 'success'`))
  }
  const actions = desktop.steps.filter((step) =>
    step.uses?.startsWith("tauri-apps/tauri-action@")
  )
  assert.equal(actions.length, 4)
  for (const action of actions) {
    assert.equal(action.uses, "tauri-apps/tauri-action@v0.6.1")
    assert.equal(
      action.with.assetNamePattern,
      "beecode_[version]_[arch][setup][ext]"
    )
    assert.equal(action.with.includeUpdaterJson, false)
    const config = JSON.parse(action.with.args.match(/--config '([^']+)'/)[1])
    assert.equal(config.build.beforeBuildCommand, "")
  }
  assert.match(workflow, /format\('\{0\}\/beecode:/)
})

test("BeeCode 安装包校验文件与上传资产同名（Unix）", () => {
  const run = parse(workflow).jobs["build-tauri"].steps.find(
    (step) => step.name === "生成桌面安装包 SHA256SUMS（Unix）"
  ).run
  const dir = mkdtempSync(join(tmpdir(), "beecode-installers-"))
  try {
    const fixtures = [
      [
        "x86_64-unknown-linux-gnu",
        [
          ["deb", "BeeCode_0.41.1_amd64.deb", "beecode_0.41.1_amd64.deb"],
          ["rpm", "BeeCode-0.41.1-1.x86_64.rpm", "beecode_0.41.1_x86_64.rpm"],
          [
            "appimage",
            "BeeCode_0.41.1_amd64.AppImage",
            "beecode_0.41.1_amd64.AppImage",
          ],
        ],
      ],
      [
        "aarch64-unknown-linux-gnu",
        [
          ["deb", "BeeCode_0.41.1_arm64.deb", "beecode_0.41.1_arm64.deb"],
          ["rpm", "BeeCode-0.41.1-1.aarch64.rpm", "beecode_0.41.1_aarch64.rpm"],
        ],
      ],
      [
        "x86_64-apple-darwin",
        [["dmg", "BeeCode_0.41.1_x64.dmg", "beecode_0.41.1_x64.dmg"]],
      ],
      [
        "aarch64-apple-darwin",
        [["dmg", "BeeCode_0.41.1_aarch64.dmg", "beecode_0.41.1_aarch64.dmg"]],
      ],
    ]
    for (const [target, files] of fixtures) {
      const bundle = join(
        dir,
        "src-tauri",
        "target",
        target,
        "release",
        "bundle"
      )
      for (const [kind, name] of files) {
        mkdirSync(join(bundle, kind), { recursive: true })
        writeFileSync(join(bundle, kind, name), "测试安装包")
      }
      execFileSync("bash", ["-c", run], {
        cwd: dir,
        env: { ...process.env, TARGET: target, PRERELEASE: "false" },
      })
      const sums = readFileSync(
        join(bundle, "installers", `SHA256SUMS-${target}.txt`),
        "utf8"
      )
      for (const [, , name] of files)
        assert.ok(sums.includes(`  ${name}\n`), sums)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Linux 桌面校验和只在稳定版要求 RPM", () => {
  const step = parse(workflow).jobs["build-tauri"].steps.find(
    (step) => step.name === "生成桌面安装包 SHA256SUMS（Unix）"
  )
  assert.equal(step.env.PRERELEASE, "${{ steps.version.outputs.prerelease }}")
  const dir = mkdtempSync(join(tmpdir(), "beecode-prerelease-installers-"))
  try {
    for (const [target, files] of [
      ["aarch64-unknown-linux-gnu", [["deb", "beecode_arm64.deb"]]],
      [
        "x86_64-unknown-linux-gnu",
        [
          ["deb", "beecode_amd64.deb"],
          ["appimage", "beecode_amd64.AppImage"],
        ],
      ],
    ]) {
      for (const prerelease of ["true", "false"]) {
        const cwd = join(dir, prerelease)
        const bundle = join(
          cwd,
          "src-tauri",
          "target",
          target,
          "release",
          "bundle"
        )
        for (const [kind, file] of files) {
          mkdirSync(join(bundle, kind), { recursive: true })
          writeFileSync(join(bundle, kind, file), "测试安装包")
        }
        const result = spawnSync("bash", ["-c", step.run], {
          cwd,
          env: { ...process.env, TARGET: target, PRERELEASE: prerelease },
          encoding: "utf8",
        })
        if (prerelease === "true") {
          assert.equal(result.status, 0, result.stdout)
          for (const [, file] of files) assert.ok(result.stdout.includes(file))
        } else {
          assert.equal(result.status, 1)
          assert.match(result.stdout, /缺少 .+ 的 rpm 安装包目录/)
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 真实执行创建步骤，模拟分页结果，任何歧义都必须在写入之前终止。
async function runCreate(releases, responsePatch = {}) {
  const script = parse(workflow).jobs["create-draft-release"].steps.find(
    (step) => step.id === "release"
  ).with.script
  const writes = []
  const failures = []
  const outputs = {}
  const repos = {
    getCommit: async () => ({ data: { commit: { message: "测试发布" } } }),
    listReleases: () => {},
    getReleaseByTag: async () => {
      throw { status: 404 }
    },
    createRelease: async (args) => {
      writes.push(args)
      return { data: { ...args, ...responsePatch, id: 999, html_url: "test" } }
    },
    updateRelease: async (args) => {
      writes.push(args)
      return {
        data: {
          ...releases.find((release) => release.id === args.release_id),
          ...args,
          ...responsePatch,
          id: args.release_id,
          html_url: "test",
        },
      }
    },
  }
  const github = {
    rest: { repos },
    paginate: async (method, args) => {
      assert.equal(method, repos.listReleases)
      assert.equal(args.per_page, 100)
      return releases
    },
  }
  const core = {
    info() {},
    setFailed: (message) => failures.push(message),
    setOutput: (key, value) => {
      outputs[key] = value
    },
  }
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  await new AsyncFunction("github", "context", "core", "process", script)(
    github,
    { repo: { owner: "test", repo: "repo" } },
    core,
    { env: { TAG: "v0.41.1", SOURCE_REF: "test", PRERELEASE: "false" } }
  )
  return { writes, failures, outputs }
}

test("重复草稿即使位于后续分页也拒绝创建或复用", async () => {
  const releases = Array.from({ length: 100 }, (_, id) => ({
    id,
    tag_name: "v0.40.0",
    draft: false,
  }))
  releases.push(
    { id: 101, tag_name: "v0.41.1", draft: true },
    { id: 102, tag_name: "v0.41.1", draft: true }
  )
  const result = await runCreate(releases)
  assert.equal(result.writes.length, 0)
  assert.match(result.failures.join(""), /多个草稿/)
})

test("分页发现已发布版本时拒绝覆盖，唯一草稿复用固定 ID", async () => {
  const published = await runCreate([
    { id: 42, tag_name: "v0.41.1", draft: false },
  ])
  assert.equal(published.writes.length, 0)
  assert.match(published.failures.join(""), /拒绝覆盖/)
  const draft = await runCreate([{ id: 43, tag_name: "v0.41.1", draft: true }])
  assert.equal(draft.outputs.release_id, "43")
  assert.equal(draft.writes[0].release_id, 43)
  const empty = await runCreate([])
  assert.equal(empty.outputs.release_id, "999")
})

test("复用草稿更新元数据时显式保留标签和固定源码", async () => {
  const draft = await runCreate([{ id: 43, tag_name: "v0.41.1", draft: true }])
  assert.equal(draft.writes[0].tag_name, "v0.41.1")
  assert.equal(draft.writes[0].target_commitish, "test")
  assert.equal(draft.writes[0].draft, true)
})

test("创建或复用后标签漂移或草稿状态错误立即失败", async () => {
  for (const releases of [[], [{ id: 43, tag_name: "v0.41.1", draft: true }]]) {
    for (const patch of [{ tag_name: "untagged-drift" }, { draft: false }]) {
      await assert.rejects(runCreate(releases, patch), /草稿状态或标签不匹配/)
    }
  }
})

test("所有资产上传使用创建步骤的固定 ID，禁止按 tag 重新解析", () => {
  const jobs = parse(workflow).jobs
  assert.doesNotMatch(workflow, /gh release upload/)
  for (const [job, name] of [
    ["build-tauri", "上传桌面校验文件到草稿发布"],
    ["build-server", "Upload to release (Unix)"],
    ["build-server", "Upload to release (Windows)"],
    ["generate-updater-manifest", "汇总 updater 清单并执行签名门禁"],
  ]) {
    const step = jobs[job].steps.find((step) => step.name === name)
    assert.equal(
      step.env.RELEASE_ID,
      "${{ needs.create-draft-release.outputs.release_id }}"
    )
    assert.match(step.run, /upload-release-assets\.mjs/)
  }
})

test("上传脚本分页查找及替换资产始终限定同一个发布 ID", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "beecode-upload-id-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "latest.json")
  writeFileSync(file, "{}")
  const calls = []
  const run = (command, args) => {
    assert.equal(command, "gh")
    calls.push(args)
    if (args.includes("DELETE")) return ""
    if (args.includes("POST")) {
      return JSON.stringify({ name: "latest.json", state: "uploaded", size: 2 })
    }
    if (args.includes("--paginate")) {
      return JSON.stringify([
        [{ id: 11, name: "other" }],
        [{ id: 22, name: "latest.json" }],
      ])
    }
    return JSON.stringify({ id: 43, draft: true })
  }
  uploadReleaseAssets({
    repository: "test/repo",
    releaseId: "43",
    files: [file],
    run,
  })
  assert.deepEqual(calls, [
    ["api", "repos/test/repo/releases/43"],
    [
      "api",
      "--paginate",
      "--slurp",
      "repos/test/repo/releases/43/assets?per_page=100",
    ],
    ["api", "--method", "DELETE", "repos/test/repo/releases/assets/22"],
    [
      "api",
      "--method",
      "POST",
      "https://uploads.github.com/repos/test/repo/releases/43/assets?name=latest.json",
      "--header",
      "Content-Type: application/octet-stream",
      "--input",
      file,
    ],
  ])
  assert.throws(
    () =>
      uploadReleaseAssets({
        repository: "test/repo",
        releaseId: "v0.41.1",
        files: [file],
        run,
      }),
    /固定 RELEASE_ID/
  )
  assert.throws(
    () =>
      uploadReleaseAssets({
        repository: "test/repo",
        releaseId: "43",
        files: [file],
        run: () => JSON.stringify({ id: 43, draft: false }),
      }),
    /拒绝上传/
  )
  assert.throws(
    () =>
      uploadReleaseAssets({
        repository: "test/repo",
        releaseId: "43",
        files: [file],
        run: (command, args) =>
          args.includes("POST")
            ? JSON.stringify({ name: "latest.json", state: "starter", size: 0 })
            : run(command, args),
      }),
    /上传结果不匹配/
  )
})

function publishFixture(version = "0.41.1") {
  const manifest = {
    version,
    platforms: Object.fromEntries(
      Object.entries(expectedAssets(version)).map(([platform, name]) => [
        platform,
        {
          url: `https://github.com/test/repo/releases/download/v${version}/${name}`,
          signature: Buffer.from(name).toString("base64"),
        },
      ])
    ),
  }
  const contents = Object.fromEntries(
    Object.values(expectedAssets(version)).map((name) => [
      `${name}.sig`,
      `${Buffer.from(name).toString("base64")}\n`,
    ])
  )
  contents["latest.json"] = JSON.stringify(manifest)
  const assets = expectedReleaseAssets(version).map((name, id) => ({
    id: id + 100,
    name,
    size: 1,
    state: "uploaded",
  }))
  return { manifest, contents, assets }
}

async function runPublish(
  assets,
  release = { id: 43, draft: true, tag_name: "v0.41.1" },
  {
    contents = publishFixture().contents,
    writes = [],
    downloads = [],
    version = "0.41.1",
  } = {}
) {
  const step = parse(workflow).jobs["publish-release"].steps.find(
    (step) => step.name === "Publish draft release"
  )
  const repos = {
    getRelease: async (args) => {
      assert.equal(args.release_id, 43)
      return { data: release }
    },
    listReleaseAssets: () => {},
    getReleaseAsset: async (args) => {
      assert.equal(args.owner, "test")
      assert.equal(args.repo, "repo")
      assert.equal(args.headers.accept, "application/octet-stream")
      const asset = assets.find((asset) => asset.id === args.asset_id)
      assert.ok(asset, "下载必须使用当前 Release 列举到的资产 ID")
      assert.ok(Object.hasOwn(contents, asset.name))
      downloads.push(asset.name)
      // Octokit 对二进制响应返回 ArrayBuffer。
      const data = Buffer.from(contents[asset.name])
      return {
        data: data.buffer.slice(data.byteOffset, data.byteOffset + data.length),
      }
    },
    updateRelease: async (args) => {
      writes.push(args)
    },
  }
  const github = {
    rest: { repos },
    paginate: async (method, args) => {
      assert.equal(method, repos.listReleaseAssets)
      assert.equal(args.release_id, 43)
      assert.equal(args.per_page, 100)
      return assets
    },
  }
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  await new AsyncFunction(
    "github",
    "context",
    "core",
    "process",
    step.with.script
  )(
    github,
    { repo: { owner: "test", repo: "repo" } },
    { info() {} },
    {
      env: {
        RELEASE_ID: "43",
        TAG: `v${version}`,
        PRERELEASE: String(version.includes("-")),
        GITHUB_WORKSPACE: new URL("../", import.meta.url).pathname.replace(
          /\/$/,
          ""
        ),
      },
    }
  )
  return writes
}

test("发布前按固定 ID 重新分页核验真实资产，缺失、空包、未上传均阻止发布", async () => {
  const names = expectedReleaseAssets("0.41.1")
  assert.equal(new Set(names).size, names.length)
  const { assets } = publishFixture()
  const writes = await runPublish(assets)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].release_id, 43)
  assert.equal(writes[0].draft, false)
  assert.equal(writes[0].tag_name, "v0.41.1")
  // 每一个包、签名、校验文件与 latest.json 都必须存在。
  for (const name of names) {
    await assert.rejects(
      runPublish(assets.filter((asset) => asset.name !== name)),
      /缺少有效资产/
    )
  }
  for (const patch of [{ size: 0 }, { state: "starter" }]) {
    await assert.rejects(
      runPublish(
        assets.map((asset, i) => (i ? asset : { ...asset, ...patch }))
      ),
      /缺少有效资产/
    )
  }
  await assert.rejects(runPublish([...assets, assets[0]]), /缺少有效资产/)
  await assert.rejects(
    runPublish(assets, { draft: false, tag_name: "v0.41.1" }),
    /拒绝发布/
  )
  await assert.rejects(
    runPublish(assets, { draft: true, tag_name: "v0.41.0" }),
    /拒绝发布/
  )
})

test("旧标签重跑的上传脚本和最终资产清单均检出 workflow SHA", () => {
  const jobs = parse(workflow).jobs
  for (const job of ["build-tauri", "build-server"]) {
    const step = jobs[job].steps.find(
      (step) => step.name === "检出当前发布上传脚本"
    )
    assert.equal(step.with.ref, "${{ github.sha }}")
    assert.equal(step.with.path, ".release-tools")
    assert.ok(
      step.with["sparse-checkout"]
        .split("\n")
        .includes("scripts/upload-release-assets.mjs")
    )
  }
  for (const job of ["generate-updater-manifest", "publish-release"]) {
    assert.equal(jobs[job].steps[0].with.ref, "${{ github.sha }}")
  }
  for (const step of jobs["build-tauri"].steps.filter((step) =>
    step.uses?.startsWith("tauri-apps/tauri-action@")
  )) {
    assert.equal(
      step.with.releaseId,
      "${{ needs.create-draft-release.outputs.release_id }}"
    )
  }
})

for (const [version, count] of [
  ["0.41.4", 40],
  ["0.41.2-beta.1", 37],
  ["0.41.1", 40],
  ["0.41.1-beta.1", 37],
]) {
  test(`发布资产独立契约：${version} 必须有 ${count} 项`, () => {
    const names = expectedReleaseAssets(version)
    assert.equal(names.length, count)
    assert.equal(new Set(names).size, count)
    for (const name of [
      "latest.json",
      `beecode_${version}_arm64-setup.exe`,
      `beecode_${version}_arm64-setup.exe.sig`,
      ...[
        "beecode-server-linux-x64.tar.gz",
        "beecode-server-linux-arm64.tar.gz",
        "beecode-server-darwin-x64.tar.gz",
        "beecode-server-darwin-arm64.tar.gz",
        "beecode-server-windows-x64.zip",
      ].flatMap((name) => [name, `${name}.sig`, `${name}.sha256`]),
    ])
      assert.ok(names.includes(name), `缺少契约资产：${name}`)
  })

  test(`发布内容一致时按资产 ID 下载并放行：${version}`, async () => {
    const { assets, contents, manifest } = publishFixture(version)
    assert.equal(
      Object.keys(manifest.platforms).length,
      version.includes("-") ? 11 : 12
    )
    const downloads = []
    const writes = await runPublish(
      assets,
      { id: 43, draft: true, tag_name: `v${version}` },
      { version, contents, downloads }
    )
    assert.deepEqual(downloads.sort(), Object.keys(contents).sort())
    assert.equal(writes.length, 1)
    assert.equal(writes[0].prerelease, version.includes("-"))
  })
}

for (const [title, mutate, error] of [
  [
    "错误版本",
    (m) => {
      m.version = "0.41.0"
    },
    /版本/,
  ],
  [
    "错误 tag URL",
    (m) => {
      m.platforms["windows-aarch64"].url = m.platforms[
        "windows-aarch64"
      ].url.replace("v0.41.1", "v0.41.0")
    },
    /URL/,
  ],
  [
    "错误仓库 URL",
    (m) => {
      m.platforms["windows-aarch64"].url = m.platforms[
        "windows-aarch64"
      ].url.replace("test/repo", "other/repo")
    },
    /URL/,
  ],
  [
    "签名不一致",
    (m) => {
      m.platforms["windows-aarch64"].signature = "AAAA"
    },
    /签名/,
  ],
  [
    "缺少平台",
    (m) => {
      delete m.platforms["windows-aarch64"]
    },
    /平台/,
  ],
  [
    "多余平台",
    (m) => {
      m.platforms.extra = m.platforms["windows-aarch64"]
    },
    /平台/,
  ],
]) {
  test(`发布前拒绝 latest.json ${title}，且不执行发布`, async () => {
    const { assets, contents, manifest } = publishFixture()
    mutate(manifest)
    contents["latest.json"] = JSON.stringify(manifest)
    const writes = []
    await assert.rejects(
      runPublish(assets, undefined, { contents, writes }),
      error
    )
    assert.deepEqual(writes, [])
  })
}

test("发布前拒绝损坏的 JSON 和空签名，且不执行发布", async () => {
  for (const broken of [
    { "latest.json": "{" },
    { "beecode_0.41.1_arm64-setup.exe.sig": "\n" },
  ]) {
    const { assets, contents } = publishFixture()
    Object.assign(contents, broken)
    const writes = []
    await assert.rejects(runPublish(assets, undefined, { contents, writes }))
    assert.deepEqual(writes, [])
  }
})
