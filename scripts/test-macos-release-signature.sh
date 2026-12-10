#!/usr/bin/env bash
# macOS 自签名发布验签门禁脚本（支持并行拆分的 build / verify 两阶段）
#
# 用法：
#   bash scripts/test-macos-release-signature.sh build <harness绝对输出文件>
#   bash scripts/test-macos-release-signature.sh verify <harness绝对路径> <签名helper.app绝对目录>
#
# 说明：
#   - build 阶段在仓库根目录执行，创建 out/ 占位目录并编译两个 lib 测试 harness：
#     codeg-acp（--features test-utils，握手测试）复制到 <harness绝对输出文件>，
#     codeg-computer-helper（内核约束测试）复制到 <harness绝对输出文件>-helper；允许 unsigned cache warm 复用，因此
#     build 阶段不强制要求签名环境变量。
#   - verify 阶段严格校验签名环境变量，对 <签名helper.app绝对目录> 执行
#     codesign --verify --strict -R="$CODEG_COMPUTER_HELPER_REQUIREMENT"，并构建
#     两份无副作用原生 fixture 与两份签名的 harness（trusted / adhoc），运行：
#       1) spawn::tests::a_certificate_launch_requirement_holds_at_exec（<harness>-helper）
#       2) computer::local::tests::a_signed_helper_verifies_a_signed_codeg_parent
#     最终断言两项实测输出并写入 GITHUB_STEP_SUMMARY（若已配置）。

set -euo pipefail

usage() {
  cat <<'EOF'
用法：
  bash scripts/test-macos-release-signature.sh build <harness绝对输出文件>
  bash scripts/test-macos-release-signature.sh verify <harness绝对路径> <签名helper.app绝对目录>
EOF
}

log() {
  printf '[codeg-macos-sig] %s\n' "$*"
}

die() {
  printf '::error::%s\n' "$*" >&2
  exit 1
}

require_abs_path() {
  local label="$1"
  local value="$2"
  [ -n "$value" ] || die "缺少参数：${label}"
  case "$value" in
    /*) ;;
    *) die "${label} 必须是绝对路径：${value}" ;;
  esac
}

require_env() {
  local name="$1"
  local value="${!name:-}"
  if [ -z "$value" ]; then
    die "缺少必需的环境变量：${name}"
  fi
}

work=""
cleanup() {
  if [ -n "${work:-}" ] && [ -d "$work" ]; then
    rm -rf "$work"
  fi
}
trap cleanup EXIT

make_work_dir() {
  work="$(mktemp -d "${TMPDIR:-/tmp}/codeg-selfsigned-tests.XXXXXX")"
}

# compile_harness <标签> <输出文件> <cargo 参数...>：编译一个 crate 的 lib 测试 harness
# 并复制到输出文件；cargo 输出未匹配到 Executable 时 fail-closed。
compile_harness() {
  local label="$1" out="$2"
  shift 2
  local cargo_log="$work/cargo-no-run-${label}.log"
  log "开始编译 ${label} lib 测试 harness..."
  (
    cd src-tauri
    cargo test --locked "$@" --lib --no-run 2>&1 | tee "$cargo_log"
  )

  # cargo 在 Cargo.term.color=always 下会给 "Executable" 加 ANSI 颜色码；
  # 先剥离 ANSI CSI 序列再解析路径，并做 fail-closed 校验。
  local parsed_harness harness
  parsed_harness="$(
    sed $'s/\033\\[[0-9;]*m//g' "$cargo_log" \
      | sed -n -E 's/^ *Executable .* \((.*)\)$/\1/p' \
      | head -1
  )"
  if [ -z "$parsed_harness" ]; then
    echo "::error::找不到 ${label} 测试 harness（cargo 输出未匹配到 Executable 路径）；cargo 日志尾部：" >&2
    tail -n 20 "$cargo_log" >&2
    exit 1
  fi

  case "$parsed_harness" in
    /*) harness="$parsed_harness" ;;
    *) harness="$PWD/src-tauri/$parsed_harness" ;;
  esac

  if [ ! -f "$harness" ] || [ ! -x "$harness" ]; then
    echo "::error::解析到的 ${label} 测试 harness 不是可执行文件（${harness}）；cargo 日志尾部：" >&2
    tail -n 20 "$cargo_log" >&2
    exit 1
  fi

  mkdir -p "$(dirname "$out")"
  cp "$harness" "$out"
  chmod +x "$out"
  log "${label} 测试 harness 已生成：${out}（来源：${harness}）"
}

cmd_build() {
  if [ "$#" -ne 1 ]; then
    usage >&2
    exit 1
  fi
  local harness_out="$1"
  require_abs_path "harness绝对输出文件" "$harness_out"

  if [ ! -d "src-tauri" ]; then
    die "请在仓库根目录执行 build（未找到 src-tauri/）：$PWD"
  fi

  local start_ts end_ts elapsed
  start_ts="$(date +%s)"
  make_work_dir

  # lib 测试带 tauri-runtime，tauri-build 检查前端 out/ 目录，先建好。
  mkdir -p out

  # 两个测试分别随被测代码住在不同 crate：握手测试在 codeg-acp（computer::local），
  # 内核约束测试在 codeg-computer-helper（spawn）。各编一个 harness。
  compile_harness "codeg-acp" "$harness_out" \
    -p codeg-acp --features test-utils
  compile_harness "codeg-computer-helper" "${harness_out}-helper" \
    -p codeg-computer-helper

  end_ts="$(date +%s)"
  elapsed=$((end_ts - start_ts))
  log "测试 harness 已生成：${harness_out} 与 ${harness_out}-helper（耗时 ${elapsed}s）"
}

cmd_verify() {
  if [ "$#" -ne 2 ]; then
    usage >&2
    exit 1
  fi
  local harness="$1"
  local helper_app="$2"
  local kernel_harness="${harness}-helper"
  require_abs_path "harness绝对路径" "$harness"
  require_abs_path "签名helper.app绝对目录" "$helper_app"

  if [ ! -f "$harness" ] || [ ! -x "$harness" ]; then
    die "测试 harness 不存在或不可执行：${harness}"
  fi
  if [ ! -f "$kernel_harness" ] || [ ! -x "$kernel_harness" ]; then
    die "内核约束测试 harness 不存在或不可执行：${kernel_harness}"
  fi
  if [ ! -d "$helper_app" ]; then
    die "签名 helper.app 目录不存在：${helper_app}"
  fi

  require_env "CODEG_COMPUTER_CERT_SHA1"
  require_env "CODEG_COMPUTER_HELPER_REQUIREMENT"
  require_env "CODEG_COMPUTER_PEER_REQUIREMENT"
  require_env "APPLE_SIGNING_IDENTITY"
  require_env "CODEG_MACOS_KEYCHAIN"

  if [[ ! "$CODEG_COMPUTER_CERT_SHA1" =~ ^[0-9A-F]{40}$ ]]; then
    die "CODEG_COMPUTER_CERT_SHA1 不是 40 位大写十六进制 SHA-1"
  fi

  local start_ts end_ts elapsed
  start_ts="$(date +%s)"
  make_work_dir

  echo "宿主：$(uname -srm)，macOS $(sw_vers -productVersion)"
  local sip sip_state
  sip="$(csrutil status 2>&1 || true)"
  printf '%s\n' "$sip"
  if printf '%s' "$sip" | grep -q 'status: enabled'; then
    sip_state="enabled"
  else
    sip_state="disabled"
  fi

  # 校验已签名的 helper.app 满足预期 requirement，再取内部可执行文件做握手实测。
  codesign --verify --strict -R="$CODEG_COMPUTER_HELPER_REQUIREMENT" "$helper_app"
  local helper="$helper_app/Contents/MacOS/codeg-computer-helper"
  if [ ! -f "$helper" ] || [ ! -x "$helper" ]; then
    die "helper.app 内可执行文件不存在或不可执行：${helper}"
  fi

  # 1) 无副作用原生 fixture：只在 CODEG_TEST_FIXTURE_MARKER 指向的临时文件里
  #    写几个字节，不碰 TCC / 屏幕 / 鼠标。两份内容不同、同一张证书、同一个
  #    identifier —— 用来验证「验签之后文件被替换」在 exec 处被拒绝。
  cat > "$work/fixture.c" <<'EOF'
#include <fcntl.h>
#include <stdlib.h>
#include <unistd.h>

#ifndef CODEG_FIXTURE_TAG
#define CODEG_FIXTURE_TAG "primary"
#endif

static const char tag[] = CODEG_FIXTURE_TAG;

int main(void) {
  const char *marker = getenv("CODEG_TEST_FIXTURE_MARKER");
  if (marker != (const char *)0) {
    int fd = open(marker, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd >= 0) {
      ssize_t written = write(fd, tag, sizeof tag - 1);
      (void)written;
      close(fd);
    }
  }
  return 0;
}
EOF
  clang -O0 -o "$work/fixture-primary" "$work/fixture.c" -DCODEG_FIXTURE_TAG='"primary"'
  clang -O0 -o "$work/fixture-other" "$work/fixture.c" -DCODEG_FIXTURE_TAG='"other-fixture"'
  local fixture
  for fixture in "$work/fixture-primary" "$work/fixture-other"; do
    codesign --force --sign "$APPLE_SIGNING_IDENTITY" --keychain "$CODEG_MACOS_KEYCHAIN" \
      -i app.codeg.computer-helper --options runtime --digest-algorithm=sha256 \
      --timestamp=none "$fixture"
    codesign --verify --strict "$fixture"
  done

  # 2) 为双向握手准备两份签名的 harness副本：
  #    a) 同一张证书 + identifier app.codeg + hardened runtime：helper 信任的 parent；
  #    b) 同一份可执行文件、去掉证书签名（Adhoc）：helper 必须拒绝的 parent。
  cp "$harness" "$work/harness-trusted"
  chmod +x "$work/harness-trusted"
  codesign --force --sign "$APPLE_SIGNING_IDENTITY" --keychain "$CODEG_MACOS_KEYCHAIN" \
    -i app.codeg --options runtime --digest-algorithm=sha256 --timestamp=none "$work/harness-trusted"
  codesign --verify --strict "$work/harness-trusted"

  cp "$harness" "$work/harness-adhoc"
  chmod +x "$work/harness-adhoc"
  codesign --force --sign - "$work/harness-adhoc"

  echo "测试 harness：$harness"
  echo "内核约束测试 harness：$kernel_harness"
  codesign -dv "$work/harness-trusted" 2>&1 | grep -E '^(Identifier|CodeDirectory)' || true

  # 3) 内核约束：正例真的 exec；错 cdhash 与「验签后被替换」在 exec 处被拒
  local kernel_log="$work/kernel.log"
  local kernel_rc=0
  set +e
  CODEG_TEST_SELF_SIGNED_BIN="$work/fixture-primary" \
  CODEG_TEST_SELF_SIGNED_OTHER_BIN="$work/fixture-other" \
  CODEG_TEST_SELF_SIGNED_SHA1="$CODEG_COMPUTER_CERT_SHA1" \
    "$kernel_harness" --ignored --nocapture --test-threads=1 --exact \
    spawn::tests::a_certificate_launch_requirement_holds_at_exec \
    >"$kernel_log" 2>&1
  kernel_rc=$?
  set -e
  cat "$kernel_log"
  if [ "$kernel_rc" -ne 0 ]; then
    die "内核约束测试失败（rc=${kernel_rc}）"
  fi

  # 4) 双向握手：签成 app.codeg 的 parent 必须被验成 Verified；无证书（Adhoc）
  #    的 parent 必须被拒。只握手与关闭，不发任何 op，不触发 TCC。
  local peer_log="$work/peer.log"
  local refused_log="$work/peer-refused.log"
  if ! CODEG_TEST_HELPER="$helper" CODEG_TEST_PEER=verified \
    "$work/harness-trusted" --ignored --nocapture --test-threads=1 \
    computer::local::tests::a_signed_helper_verifies_a_signed_codeg_parent \
    >"$peer_log" 2>&1; then
    cat "$peer_log"
    die "签名后双向握手（正例）失败"
  fi
  cat "$peer_log"

  if ! CODEG_TEST_HELPER="$helper" CODEG_TEST_PEER=refused \
    "$work/harness-adhoc" --ignored --nocapture --test-threads=1 \
    computer::local::tests::a_signed_helper_verifies_a_signed_codeg_parent \
    >"$refused_log" 2>&1; then
    cat "$refused_log"
    die "签名后双向握手（负例：无证书的 parent 必须被拒）失败"
  fi
  cat "$refused_log"

  # 5) 严格断言实测输出并汇总结果（测试未跑或信任配置错误都必须失败）
  local summary_file="$work/summary.md"
  {
    echo "### 自签名 computer-use 运行时实测"
    echo ""
    echo "- 宿主：\`$(uname -m)\`，macOS \`$(sw_vers -productVersion)\`${CODEG_TARGET:+，target \`$CODEG_TARGET\`}"
    echo "- \`csrutil status\`：**$sip_state**"
    if grep -q 'codeg-kernel-constraint: VERIFIED' "$kernel_log"; then
      echo "- 内核拒绝不合规镜像：**已验证**（正例 exec 成功；错 cdhash 与「验签后被替换」都在 exec 处 SIGKILL，无任何副作用）"
    elif grep -q 'NOT-VERIFIED reason=sip-disabled' "$kernel_log"; then
      echo "- 内核拒绝不合规镜像：**内核拒绝未验证** —— runner 的 SIP 为 disabled，内核不保持 launch requirement。这不是通过，也没有伪装成通过；请按真实 runner 的 SIP 状态判断交付。"
    else
      die "内核约束测试没有报告有效结果（可能未运行或缺少 fixture / 支持）"
    fi
    if grep -q 'codeg-signed-handshake: VERIFIED' "$peer_log"; then
      echo "- 签名后双向握手（同一证书签成 app.codeg 的 parent）：**已验证** PeerCheck::Verified"
    else
      die "签名后双向握手没有报告 VERIFIED（可能未运行或 harness 缺少证书锚）"
    fi
    if grep -q 'codeg-signed-handshake: REFUSED' "$refused_log"; then
      echo "- 签名后双向握手（无证书 / 另一张证书的 parent）：**已拒绝** EXIT_PEER_REFUSED"
    else
      die "无证书的 parent 没有被 helper 拒绝（可能未运行或未报告 REFUSED）"
    fi
    echo ""
    echo "实测用的 helper 取自最终的 BeeCode.app。测试只执行握手与关闭，不触发 TCC 权限，也不操作屏幕或鼠标。"
  } > "$summary_file"

  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    tee -a "$GITHUB_STEP_SUMMARY" < "$summary_file"
  else
    cat "$summary_file"
  fi

  end_ts="$(date +%s)"
  elapsed=$((end_ts - start_ts))
  log "运行时验签步骤完成（耗时 ${elapsed}s）"
}

main() {
  local mode="${1:-}"
  case "$mode" in
    -h|--help)
      usage
      exit 0
      ;;
    build)
      shift
      cmd_build "$@"
      ;;
    verify)
      shift
      cmd_verify "$@"
      ;;
    *)
      usage >&2
      exit 1
      ;;
  esac
}

main "$@"
