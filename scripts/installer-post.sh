#!/bin/sh
# Native LuCI owns the apk database until this hook returns. Keep an immutable
# copy of this transaction's media and let the installer acquire its own locks.
set -eu
umask 077
job=$(mktemp -d /var/run/routepolicy-install.XXXXXX)
cp /usr/share/routepolicy-installer/* "$job/"
cd "$job"
sha256sum -c SHA256SUMS >/dev/null
echo "RoutePolicy 已接收，后台预检及安装结果见 $job/result 和系统日志。"
(
    trap '' HUP
    finish() {
        echo "$1" >result
        logger -t routepolicy-installer "$1 ($job/log)"
    }
    trap 'finish failed' EXIT
    tries=0
    while ! busybox flock -n 7 7</lib/apk/db/lock; do
        tries=$((tries + 1))
        [ "$tries" -lt 60 ] || exit 1
        sleep 1
    done
    sh install.sh --allow-local-unsigned
    trap - EXIT
    finish complete
    rm -f ./*.apk install.sh install-common.sh SHA256SUMS
) </dev/null >log 2>&1 &
