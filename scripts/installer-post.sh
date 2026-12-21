#!/bin/sh
# Native LuCI owns the apk database until this hook returns. Keep an immutable
# copy of this transaction's media and let the installer acquire its own locks.
set -eu
umask 077
job=$(mktemp -d /var/run/routepolicy-install.XXXXXX)
cp /usr/share/routepolicy-installer/* "$job/"
cd "$job"
sha256sum -c SHA256SUMS >/dev/null
set -- routepolicy-*.apk
target=${1#routepolicy-}
target=${target%.apk}
status=/var/run/routepolicy-installer.status
# Serialize only the snapshot replacement. A previous worker may still finish
# after a newer upload has claimed the status page.
publish() (
    busybox flock 8 || exit 1
    if [ "$1" != waiting ]; then
        read -r latest <"$status" || exit 1
        [ "$latest" = "$job" ] || exit 0
    fi
    printf '%s\n' "$job" "$1" "$target" "$(date +%s)" "${2:-}" "${3:-}" >snapshot
    mv -f snapshot "$status"
) 8>>/var/run/routepolicy-installer.lock
publish waiting
rm -f /tmp/luci-indexcache.*
echo "RoutePolicy 已接收。请刷新 LuCI，在「系统 → RoutePolicy 安装状态」查看结果。"
(
    trap '' HUP
    finish() {
        echo "$1" >result
        # install.sh accepts success only after checking both exact manifest
        # entries and the RPC backend. On failure inspect any partial install.
        core=$target
        luci=$target
        if [ "$1" = failed ]; then
            manifest=$(APK_CONFIG=/dev/null apk list --manifest --installed 2>/dev/null) || manifest=''
            core=$(printf '%s\n' "$manifest" | awk '$1=="routepolicy" {print $2; exit}')
            luci=$(printf '%s\n' "$manifest" | awk '$1=="luci-app-routepolicy" {print $2; exit}')
        fi
        publish "$1" "$core" "$luci" || echo '无法更新 LuCI 安装状态'
        logger -t routepolicy-installer "$1 ($job/log)"
    }
    trap 'finish failed' EXIT
    tries=0
    while ! busybox flock -n 7 7</lib/apk/db/lock; do
        tries=$((tries + 1))
        [ "$tries" -lt 60 ] || exit 1
        sleep 1
    done
    publish installing
    sh install.sh --allow-local-unsigned
    trap - EXIT
    finish complete
    rm -f ./*.apk install.sh install-common.sh SHA256SUMS
) </dev/null >log 2>&1 &
