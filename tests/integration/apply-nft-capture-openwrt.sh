#!/bin/sh
# Run only on the isolated lab DUT, with an ordinary enabled policy on eth2.
set -eu
lib=/usr/libexec/routepolicy
. "$lib/common"
. "$lib/apply-intent"
[ "$(id -u)" = 0 ]
[ "$(cat /sys/class/net/eth0/address)" = 52:54:00:21:00:00 ]
[ "$(cat /sys/class/net/eth1/address)" = 52:54:00:21:00:01 ]
[ "$(cat /sys/class/net/eth2/address)" = 52:54:00:21:00:02 ]
[ "$(rp_interface_device "$(rp_uci_get main policy_interface '')")" = eth2 ]
[ -z "$(uci changes routepolicy)" ] && [ -z "$(uci changes smartdns)" ]
[ ! -e "$RP_STATE_DIR/apply-intent" ]
lab=$(mktemp -d)
export CAPTURE_LAB=$lab
command -v nft >"$lab/nft"; command -v mv >"$lab/mv"
mkdir "$lab/bin"
cp -p /etc/config/routepolicy "$lab/config"
trap 'cp -p "$lab/config" /etc/config/routepolicy' EXIT
cat >"$lab/bin/nft" <<'SH'
#!/bin/sh
set -eu
native=$(cat "$CAPTURE_LAB/nft")
if [ "$*" = 'list table inet routepolicy' ] && [ -f "$CAPTURE_LAB/committed" ] &&
   [ ! -e "$CAPTURE_LAB/failed" ] && [ "$CAPTURE_FAULT" = list ]; then
	touch "$CAPTURE_LAB/failed"; exit 73
fi
"$native" "$@" || exit $?
if [ "$1" = -f ]; then touch "$CAPTURE_LAB/committed"; fi
SH
cat >"$lab/bin/mv" <<'SH'
#!/bin/sh
set -eu
for dest do :; done
case "$dest" in */nft.new)
	if [ "$CAPTURE_FAULT" = rename ] && [ ! -e "$CAPTURE_LAB/failed" ]; then
		touch "$CAPTURE_LAB/failed"
		nft 'add rule inet routepolicy classify ip saddr 192.0.2.37 counter return comment "capture-test-foreign"'
		exit 73
	fi ;;
esac
exec "$(cat "$CAPTURE_LAB/mv")" "$@"
SH
chmod +x "$lab/bin/nft" "$lab/bin/mv"
fault() {
	rm -f "$lab/committed" "$lab/failed"
	if PATH="$lab/bin:$PATH" CAPTURE_FAULT="$1" "$lib/apply" >"$lab/$1.log" 2>&1; then return 1; fi
	cat "$lab/$1.log"
	[ -f "$lab/committed" ] && [ -f "$lab/failed" ]
}
namespaces() { ip netns list | LC_ALL=C sort; }
namespaces >"$lab/namespaces.before"
"$lib/apply" >/dev/null
"$lib/apply" teardown >/dev/null
# No old table. Losing the first read after a successful real nft batch must
# still restore absence automatically, with no stale writer or named netns.
fault list
grep -Fq '已恢复应用前状态' "$lab/list.log"
[ ! -e "$RP_STATE_DIR/apply-intent" ] && [ ! -e "$RP_STATE_DIR/applied" ]
if nft list table inet routepolicy >/dev/null 2>&1; then exit 1; fi
routepolicyctl apply-recover
"$lib/apply" >/dev/null
[ "$(rp_state_get mark)" = 0x100 ]
cp "$RP_STATE_DIR/applied" "$lab/previous.receipt"
nft list table inet routepolicy >"$lab/previous.raw"; ai_nft_view "$lab/previous.raw" >"$lab/previous"
uci set routepolicy.main.mark=0x200; uci set routepolicy.main.mark_mask=0x200; uci commit routepolicy
# Existing table with different candidate rule expressions. A failed capture
# rename and an extra rule in an existing chain must block both recovery paths.
fault rename
[ -d "$RP_STATE_DIR/apply-intent" ] && cmp "$lab/previous.receipt" "$RP_STATE_DIR/applied"
if routepolicyctl apply-recover; then exit 1; fi
nft -a list chain inet routepolicy classify >"$lab/foreign"
handle=$(awk '/comment "capture-test-foreign"/ && $(NF-1)=="handle" && $NF~/^[0-9]+$/{n++;h=$NF}END{if(n!=1)exit 1;print h}' "$lab/foreign")
nft delete rule inet routepolicy classify handle "$handle"
# Keep the valid WAL while the native helper is denied a namespace or dies
# after unshare. The FIFO holds libnftables in this one PID without a fork.
mkdir "$lab/lib"
for file in "$lib"/*; do
	[ "$file" = "$lib/nft-replay" ] || ln -s "$file" "$lab/lib/"
done
mkfifo "$lab/hold-input"
cat >"$lab/lib/nft-replay" <<'SH'
#!/bin/sh
set -eu
program=/usr/libexec/routepolicy/nft-replay
if [ "$CAPTURE_REPLAY" = denied ]; then
	exec start-stop-daemon -S -c nobody -x "$program" -- "$@"
fi
parent=$(readlink /proc/self/ns/net)
"$program" - "$CAPTURE_LAB/hold-input" &
pid=$!
trap 'kill -KILL "$pid" 2>/dev/null || :' EXIT
remaining=5
while [ "$remaining" -gt 0 ]; do
	ns=$(readlink "/proc/$pid/ns/net") || exit 1
	[ "$ns" = "$parent" ] || break
	remaining=$((remaining - 1)); sleep 1
done
[ "$remaining" -gt 0 ] && [ -n "$ns" ]
kill -KILL "$pid"; if wait "$pid"; then exit 1; fi
trap - EXIT
printf '%s\n' "$ns" >"$CAPTURE_LAB/killed-namespace"
exit 1
SH
chmod +x "$lab/lib/nft-replay"
nft list table inet routepolicy >"$lab/pending.raw"; ai_nft_view "$lab/pending.raw" >"$lab/pending"
for failure in denied killed; do
	if ROUTEPOLICY_LIBEXEC="$lab/lib" CAPTURE_REPLAY="$failure" routepolicyctl apply-recover >"$lab/$failure.log" 2>&1; then exit 1; fi
	[ -d "$RP_STATE_DIR/apply-intent" ] && cmp "$lab/previous.receipt" "$RP_STATE_DIR/applied"
	nft list table inet routepolicy >"$lab/still.raw"; ai_nft_view "$lab/still.raw" >"$lab/still"
	cmp "$lab/pending" "$lab/still"
done
grep -Fq 'unshare(CLONE_NEWNET): Operation not permitted' "$lab/denied.log"
killed_ns=$(cat "$lab/killed-namespace")
for ns in /proc/[0-9]*/ns/net; do [ "$(readlink "$ns" 2>/dev/null)" != "$killed_ns" ] || exit 1; done
routepolicyctl apply-recover
routepolicyctl apply-recover
[ ! -e "$RP_STATE_DIR/apply-intent" ] && cmp "$lab/previous.receipt" "$RP_STATE_DIR/applied"
nft list table inet routepolicy >"$lab/restored.raw"; ai_nft_view "$lab/restored.raw" >"$lab/restored"
cmp "$lab/previous" "$lab/restored"
namespaces >"$lab/namespaces.after"; cmp "$lab/namespaces.before" "$lab/namespaces.after"
printf 'PASS nft post-commit read and rename failures; foreign rule retained, exact restored view, repeated recovery, failed unshare + killed replay preserve WAL, no namespace leak; %s\n' "$lab"
