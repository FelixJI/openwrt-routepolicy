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
    printf '%s\n' "$job" "$1" "$target" "$(date +%s)" "${2:-}" "${3:-}" >snapshot || exit 1
    # Keep the six legacy fields. Only known failure pairs can extend the
    # public snapshot. A missing/interrupted report remains an unknown failure.
    case "${4:-}" in
        apk-lock:none|platform:none|media:none|admission:none|admission:deps|pending:none|pending:deps|compatibility:none|\
        deps-plan:none|deps-write:none|deps-write:deps|pair-plan:none|pair-plan:deps|pair-write:none|pair-write:deps|\
        pair-write:pair|manifest:pair|rpc:landed|validate:verified)
            [ "$1" = failed ] || exit 1
            printf '%s\n' "${4%:*}" "${4#*:}" >>snapshot || exit 1 ;;
    esac
    mv -f snapshot "$status"
) 8>>/var/run/routepolicy-installer.lock
publish waiting
rm -f /tmp/luci-indexcache.*
echo "RoutePolicy 已接收，后台将继续安装。请刷新 LuCI，在「系统 → RoutePolicy 安装状态」查看结果。若找不到菜单、无权读取或会话过期，请重新登录，勿重复上传。"
(
    trap '' HUP
    failure=''
    finish() {
        echo "$1" >result
        # install.sh accepts success only after checking both exact manifest
        # entries and the RPC backend. On failure inspect any partial install.
        core=$target
        luci=$target
        if [ "$1" = failed ]; then
            if [ -f checkpoint ] && [ ! -L checkpoint ] && [ "$(wc -c <checkpoint)" -le 48 ]; then
                IFS= read -r failure <checkpoint && [ "$(wc -c <checkpoint)" -eq "$((${#failure} + 1))" ] || failure=''
            fi
            manifest=$(APK_CONFIG=/dev/null apk list --manifest --installed 2>/dev/null) || manifest=''
            core=$(printf '%s\n' "$manifest" | awk '$1=="routepolicy" {print $2; exit}')
            luci=$(printf '%s\n' "$manifest" | awk '$1=="luci-app-routepolicy" {print $2; exit}')
        fi
        publish "$1" "$core" "$luci" "$failure" || echo '无法更新 LuCI 安装状态'
        logger -t routepolicy-installer "$1 ($job/log)"
    }
    trap 'finish failed' EXIT
    tries=0
    while ! busybox flock -n 7 7</lib/apk/db/lock; do
        tries=$((tries + 1))
        [ "$tries" -lt 60 ] || { failure=apk-lock:none; exit 1; }
        sleep 1
    done
    publish installing
    ROUTEPOLICY_INSTALL_REPORT=1 sh install.sh --allow-local-unsigned 3>checkpoint
    trap - EXIT
    finish complete
    rm -f ./*.apk install.sh install-common.sh SHA256SUMS
) </dev/null >log 2>&1 &
