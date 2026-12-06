#!/usr/bin/env bash
set -euo pipefail

# 自签名证书没有 TeamIdentifier，双向验签锚定叶证书的 SHA-1 指纹。
sha1="${CODEG_COMPUTER_CERT_SHA1:-}"
if [[ ! "$sha1" =~ ^[0-9A-F]{40}$ ]]; then
  echo '::error::CODEG_COMPUTER_CERT_SHA1 不是 40 位十六进制 SHA-1（导入脚本未正常导出）。'
  exit 1
fi

helper_req="identifier \"app.codeg.computer-helper\" and certificate leaf = H\"$sha1\""
peer_req="(identifier \"app.codeg\" or identifier \"codeg-server\") and certificate leaf = H\"$sha1\""
csreq -r="$helper_req" -t >/dev/null
csreq -r="$peer_req" -t >/dev/null
{
  printf 'CODEG_COMPUTER_HELPER_REQUIREMENT=%s\n' "$helper_req"
  printf 'CODEG_COMPUTER_PEER_REQUIREMENT=%s\n' "$peer_req"
} >> "$GITHUB_ENV"
echo '已生成 computer-use 双向验签条件。'
