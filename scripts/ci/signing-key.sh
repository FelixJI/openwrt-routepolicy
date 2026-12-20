#!/bin/sh
# The new Actions secret is visible to subsequent runs only.
set -eu
umask 077
key=$1
if [ -n "${APK_SIGNING_KEY:-}" ]; then
    printf '%s\n' "$APK_SIGNING_KEY" > "$key"
else
    : "${GH_TOKEN:?首次签名需要配置 ROUTEPOLICY_BOOTSTRAP_TOKEN（仅本仓库 Secrets 读写）}"
    : "${GITHUB_REPOSITORY:?缺少仓库名}"
    # Queued jobs can receive stale secret snapshots. Never replace a key.
    names=$(gh secret list -R "$GITHUB_REPOSITORY" --json name --jq '.[].name')
    if printf '%s\n' "$names" | grep -qx ROUTEPOLICY_APK_SIGNING_KEY; then
        echo '签名密钥已存在但本次运行未读取到，请重新发起发布。' >&2
        exit 1
    fi
    # A lost signing secret must never trigger silent rotation. Read the
    # published asset names with the ordinary workflow token.
    : "${RELEASE_READ_TOKEN:?缺少 Release 只读查询令牌}"
    signed=$(GH_TOKEN="$RELEASE_READ_TOKEN" gh api --paginate \
        "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
        --jq '.[] | .assets[].name | select(startswith("routepolicy-installer-"))')
    if [ -n "$signed" ]; then
        echo '已有签名安装器发布记录但签名密钥缺失，请恢复原密钥或安排显式轮换。' >&2
        exit 1
    fi
    openssl genrsa -traditional -out "$key" 3072
    gh secret set ROUTEPOLICY_APK_SIGNING_KEY -R "$GITHUB_REPOSITORY" < "$key"
fi
openssl rsa -in "$key" -check -noout >/dev/null
