#!/bin/sh
# Run on Linux with the x86_64 SDK's extracted target root and built uci-clean.
# All /etc/config and /tmp/.uci paths below the heredoc are private to the chroot.
set -eu
target=${TEST_UCI_SDK_ROOT:?set TEST_UCI_SDK_ROOT to the extracted target root}
binary=${1:?pass the SDK-built uci-clean binary}
lib=$(CDPATH='' cd -- "$(dirname "$0")/../../routepolicy/files/usr/libexec/routepolicy" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-uci-clean.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/dev" "$tmp/bin" "$tmp/sbin" "$tmp/etc/config" "$tmp/tmp/.uci" "$tmp/var/run/uci" "$tmp/var/run/rpcd"
: >"$tmp/dev/null"
cp -a "$target/lib" "$tmp/lib"
cp "$target/bin/busybox" "$tmp/bin/"
ln -s busybox "$tmp/bin/find"
cp "$target/sbin/uci" "$tmp/sbin/"
cp "$binary" "$tmp/bin/uci-clean"
cp "$lib/common" "$lib/init-dns" "$tmp/bin/"
sed '/^operation=/,$d' "$lib/init-transaction" >"$tmp/bin/functions"
unshare -Urn chroot "$tmp" /bin/busybox ash -eu <<'CHECK'
export PATH=/bin:/sbin ROUTEPOLICY_LIBEXEC=/bin
. /bin/functions
operation=apply
set -- $PACKAGES
[ "$#" -eq 5 ]
baseline() {
	pending=$(for pkg do uci -q changes "$pkg" || exit 1; done) || return 1
	[ -z "$pending" ]
}
expect() {
	local label=$1 expected=$2 old=0 actual=0 result=0
	shift 2
	baseline "$@" || old=1
	uci-clean "$@" || actual=1
	no_pending || result=1
	[ "$actual:$old:$result" = "$expected:$expected:$expected" ] ||
		{ echo "$label CLI=$old helper=$actual transaction=$result expected=$expected"; exit 1; }
}
for p in "$@" unrelated; do
	printf "config main 'settings'\n\toption value 'baseline'\n\tlist order 'left'\n\tlist order 'right'\n" >"/etc/config/$p"
done
uci set unrelated.settings.value=outside
expect unrelated 0 "$@"
for p do
	uci set "$p.settings.value=staged"
	busybox cp "/tmp/.uci/$p" /tmp/before
	expect "$p-set" 1 "$@"
	busybox cmp /tmp/before "/tmp/.uci/$p"
	uci revert "$p"
	expect "$p-revert" 0 "$@"
	uci add_list "$p.settings.order=third"
	expect "$p-list" 1 "$@"
	uci revert "$p"
	uci delete "$p.settings.value"
	expect "$p-delete" 1 "$@"
	uci revert "$p"
	busybox mv "/etc/config/$p" "/etc/config/$p.hold"
	expect "$p-missing" 1 "$@"
	printf 'bad syntax\n' >"/etc/config/$p"
	expect "$p-malformed" 1 "$@"
	busybox mv "/etc/config/$p.hold" "/etc/config/$p"
	expect "$p-repaired" 0 "$@"
done
printf 'bad syntax\n' >/var/run/uci/firewall
expect override 1 "$@"
busybox rm /var/run/uci/firewall
expect intact 0 "$@"
[ "$(uci get unrelated.settings.value)" = outside ]
busybox mkdir /var/run/rpcd/snapshot-files
if no_pending; then echo 'rpcd snapshot ignored'; exit 1; fi
busybox rmdir /var/run/rpcd/snapshot-files
no_pending
# A failed helper must never fall through to a clean CLI read.
printf '#!/bin/busybox ash\nexit 1\n' >/bin/uci-clean
if no_pending; then echo 'helper failure ignored'; exit 1; fi
echo 'pending UCI: native changes, load errors, recovery and rpcd snapshots passed'
CHECK
