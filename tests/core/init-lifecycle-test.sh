#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
INIT="$ROOT/routepolicy/files/etc/init.d/routepolicy"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-init-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

cat >"$tmp/routepolicyctl" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_LIFECYCLE_LOG"
[ "${TEST_APPLY_FAIL:-0}" != 1 ] || exit 1
printf '%s\n' 'RoutePolicy 配置已成功应用'
EOF
chmod +x "$tmp/routepolicyctl"
cat >"$tmp/init-transaction" <<'EOF'
#!/bin/sh
if [ "$1" = boot-pending ]; then [ "${TEST_BOOT_PENDING:-0}" = 1 ]; exit; fi
if [ "$1" = dns-watch ]; then
	case "${TEST_DNS_WATCH:-0}" in error) exit 42 ;; empty) exit 0 ;; esac
	if [ "${2:-}" = state ]; then printf '%s\n' "${TEST_DNS_WATCH:-0}"; exit 0; fi
	[ "${TEST_DNS_WATCH:-0}" = 1 ]; exit
fi
if [ "$1" = watch-ready ]; then [ "${TEST_WATCH_READY:-0}" = 1 ]; exit; fi
if [ "$1" = shutdown-dns ]; then
	printf '%s\n' "$1" >>"$TEST_RECOVERY_LOG"
	[ "${TEST_SHUTDOWN_FAIL:-0}" != 1 ]; exit
fi
[ "$1" = recover-startup ] || exit 1
printf '%s\n' "$1" >>"$TEST_RECOVERY_LOG"
[ "${TEST_RECOVERY_FAIL:-0}" != 1 ]
EOF
chmod +x "$tmp/init-transaction"

run_start() (
	TEST_ENABLED=$1
	start_arg=${2:-}
	action=${TEST_START_ACTION-start}
	# rc.common has already shifted the script and action before dot-sourcing init.
	set -- "$start_arg"
	export TEST_ENABLED TEST_LIFECYCLE_LOG="$tmp/lifecycle.log"
	ROUTEPOLICY_CTL="$tmp/routepolicyctl"
	ROUTEPOLICY_WATCH="$tmp/watch"
	ROUTEPOLICY_INIT_TRANSACTION="$tmp/init-transaction"
	export ROUTEPOLICY_CTL ROUTEPOLICY_WATCH ROUTEPOLICY_INIT_TRANSACTION TEST_RECOVERY_LOG="$tmp/recovery.log"
	# The test resolves this repository-owned fixture before sourcing it.
	# shellcheck disable=SC1090
	. "$INIT"
	config_load() { :; }
	config_get_bool() {
		[ "$1" = enabled ] || return 1
		# Consumed by start_service() from the sourced init script.
		# shellcheck disable=SC2034
		enabled=$TEST_ENABLED
	}
	procd_open_instance() { printf '%s\n' open >>"$TEST_LIFECYCLE_LOG"; }
	procd_set_param() { printf '%s\n' "$*" >>"$TEST_LIFECYCLE_LOG"; }
	procd_close_instance() { printf '%s\n' close >>"$TEST_LIFECYCLE_LOG"; }
	case "$action" in start|boot|restart) start_service "$start_arg" ;; esac
)

: >"$tmp/lifecycle.log"
disabled_output=$(run_start 0)
[ "$disabled_output" = 'RoutePolicy 未启用；已跳过应用并保持停用' ] || {
	printf 'disabled lifecycle output was ambiguous: %s\n' "$disabled_output" >&2
	exit 1
}
[ ! -s "$tmp/lifecycle.log" ] || {
	printf '%s\n' 'disabled lifecycle unexpectedly applied state or registered a watcher' >&2
	exit 1
}

: >"$tmp/lifecycle.log"
TEST_DNS_WATCH=1 run_start 0 >/dev/null
grep -Fxq "command $tmp/watch" "$tmp/lifecycle.log"
if grep -Fxq apply "$tmp/lifecycle.log"; then exit 1; fi

: >"$tmp/lifecycle.log"
enabled_output=$(run_start 1)
[ "$enabled_output" = 'RoutePolicy 配置已成功应用' ] || {
	printf 'enabled lifecycle did not expose apply success: %s\n' "$enabled_output" >&2
	exit 1
}
grep -Fxq apply "$tmp/lifecycle.log"
grep -Fxq "command $tmp/watch" "$tmp/lifecycle.log"

: >"$tmp/lifecycle.log"
if TEST_APPLY_FAIL=1 run_start 1 >/dev/null 2>&1; then
	printf '%s\n' 'failed apply unexpectedly started the service' >&2
	exit 1
fi
if grep -Fq open "$tmp/lifecycle.log"; then
	printf '%s\n' 'failed apply unexpectedly registered a watcher' >&2
	exit 1
fi

: >"$tmp/lifecycle.log"
if TEST_RECOVERY_FAIL=1 run_start 1 >/dev/null 2>&1; then
	printf '%s\n' 'conflicted startup recovery unexpectedly allowed normal apply/watch' >&2
	exit 1
fi
[ ! -s "$tmp/lifecycle.log" ]
grep -Fxq recover-startup "$tmp/recovery.log"

: >"$tmp/lifecycle.log"
TEST_BOOT_PENDING=1 run_start 1 >/dev/null
if grep -Fxq apply "$tmp/lifecycle.log"; then printf 'S95 bypassed boot coordinator\n' >&2; exit 1; fi
grep -Fxq "command $tmp/watch" "$tmp/lifecycle.log"

if run_start 1 init-confirmed >/dev/null 2>&1; then printf 'unowned watcher admission accepted\n' >&2; exit 1; fi
: >"$tmp/lifecycle.log"; : >"$tmp/recovery.log"
TEST_WATCH_READY=1 run_start 1 init-confirmed >/dev/null
grep -Fxq "command $tmp/watch" "$tmp/lifecycle.log"
if grep -Fxq apply "$tmp/lifecycle.log" || [ -s "$tmp/recovery.log" ]; then printf 'confirmation repeated recovery/apply\n' >&2; exit 1; fi

for action in start boot restart; do
	: >"$tmp/recovery.log"; : >"$tmp/lifecycle.log"
	TEST_START_ACTION=$action run_start 1 >/dev/null
	[ "$(cat "$tmp/recovery.log")" = recover-startup ]
	grep -Fxq apply "$tmp/lifecycle.log"
	: >"$tmp/recovery.log"; : >"$tmp/lifecycle.log"
	if TEST_START_ACTION=$action TEST_RECOVERY_FAIL=1 run_start 1 >/dev/null 2>&1; then printf 'failed pre-procd recovery dispatched %s\n' "$action" >&2; exit 1; fi
	[ ! -s "$tmp/lifecycle.log" ]
done
for action in enable disable enabled reload stop status ''; do
	: >"$tmp/recovery.log"; : >"$tmp/lifecycle.log"
	TEST_START_ACTION=$action run_start 1 >/dev/null
	[ ! -s "$tmp/recovery.log" ] && [ ! -s "$tmp/lifecycle.log" ]
done
for action in boot restart; do
	: >"$tmp/recovery.log"
	if TEST_START_ACTION=$action run_start 1 init-confirmed >/dev/null 2>&1; then printf '%s bypassed pre-recovery/admission\n' "$action" >&2; exit 1; fi
	[ "$(cat "$tmp/recovery.log")" = recover-startup ]
done

: >"$tmp/recovery.log"
TEST_START_ACTION=shutdown run_start 1 >/dev/null
[ "$(cat "$tmp/recovery.log")" = shutdown-dns ]
if TEST_START_ACTION=shutdown TEST_SHUTDOWN_FAIL=1 run_start 1 >/dev/null 2>&1; then
	printf 'failed shutdown isolation was swallowed\n' >&2; exit 1
fi

# Reapplying a committed switch must not use rc.common's stop/start sequence.
# Mimic its preamble and the procd wrapper that returns json_cleanup's status.
cat >"$tmp/apply" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_LIFECYCLE_LOG"
if [ "${TEST_APPLY_FAIL:-0}" = 1 ]; then
	printf '%s\n' '{"ok":false,"operation":"apply","error":"preflight failed"}'
	exit 1
fi
printf '%s\n' '{"ok":true,"operation":"apply","message":"synchronized"}'
EOF
cat >"$tmp/ubus" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_LIFECYCLE_LOG"
[ "${TEST_PROCD_FAIL:-0}" != 1 ]
EOF
chmod +x "$tmp/apply" "$tmp/ubus"
run_web() (
	set --
	action=reapply
	export PATH="$tmp:$PATH" TEST_LIFECYCLE_LOG="$tmp/lifecycle.log" TEST_RECOVERY_LOG="$tmp/recovery.log"
	: >"$TEST_LIFECYCLE_LOG"; : >"$TEST_RECOVERY_LOG"
	ROUTEPOLICY_INIT_TRANSACTION="$tmp/init-transaction"
	export ROUTEPOLICY_APPLY="$tmp/apply"
	ROUTEPOLICY_WATCH="$tmp/watch"
	export initscript=$INIT
	# shellcheck disable=SC1090
	. "$INIT"
	case " ${EXTRA_COMMANDS:-} " in *' reapply '*) ;; *) exit 2 ;; esac
	[ "$(cat "$TEST_RECOVERY_LOG")" = recover-startup ] || exit 3
	uci() { [ "$*" = '-q get routepolicy.main.enabled' ] && printf '%s\n' "$TEST_ENABLED"; }
	procd_open_service() { [ "$1" = routepolicy ] && [ "$2" = "$INIT" ]; }
	procd_open_instance() { echo open >>"$TEST_LIFECYCLE_LOG"; }
	procd_set_param() { echo "$*" >>"$TEST_LIFECYCLE_LOG"; }
	procd_close_instance() { echo close >>"$TEST_LIFECYCLE_LOG"; }
	procd_close_service() { ubus call service "$1"; :; }
	reapply
)
for state in 0 1; do
	if TEST_ENABLED=$state TEST_APPLY_FAIL=1 run_web >"$tmp/failed"; then exit 1; fi
	grep -Fq 'preflight failed' "$tmp/failed"
	[ "$(cat "$tmp/lifecycle.log")" = "reapply $state" ] || exit 1
	TEST_ENABLED=$state run_web >"$tmp/result"
	grep -Fq synchronized "$tmp/result"
	[ "$(head -n 1 "$tmp/lifecycle.log")" = "reapply $state" ]
	[ "$(tail -n 1 "$tmp/lifecycle.log")" = 'call service set' ]
	[ "$(grep -c '^open$' "$tmp/lifecycle.log" || :)" -eq "$state" ]
	if TEST_ENABLED=$state TEST_PROCD_FAIL=1 run_web >"$tmp/failed"; then exit 1; fi
	grep -Fq '监听' "$tmp/failed"
	if grep -Fq '"ok":true' "$tmp/failed"; then exit 1; fi
done
for fault in error empty; do
	if TEST_ENABLED=0 TEST_DNS_WATCH=$fault run_web >"$tmp/failed"; then
		printf 'unknown DNS watcher state silently withdrew the listener\n' >&2; exit 1
	fi
	grep -Fq '规则已处理' "$tmp/failed"
	grep -Fq '监听' "$tmp/failed"
	if grep -Fq 'call service' "$tmp/lifecycle.log"; then exit 1; fi
done
TEST_ENABLED=0 TEST_DNS_WATCH=1 run_web >/dev/null
grep -Fxq "command $tmp/watch" "$tmp/lifecycle.log"
if TEST_ENABLED=1 TEST_RECOVERY_FAIL=1 run_web >/dev/null; then exit 1; fi
[ ! -s "$tmp/lifecycle.log" ]
if TEST_ENABLED=1 TEST_BOOT_PENDING=1 run_web >/dev/null; then exit 1; fi
[ ! -s "$tmp/lifecycle.log" ]
if TEST_ENABLED=invalid run_web >/dev/null; then exit 1; fi
[ ! -s "$tmp/lifecycle.log" ]

# A disabled router with a confirmed DHCP default still drains DNS events.
(
	export ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$tmp/lib"
	cp -R "$ROOT/routepolicy/files/usr/libexec/routepolicy" "$tmp/lib"
	tx="$tmp/root/etc/routepolicy/state/init-transaction"
	token=12345678901234567890123456789012
	record="$tx/confirmed/$token"
	mkdir -p "$record" "$tmp/bin"
	echo "$token" >"$tx/active"
	echo "$token" >"$record/token"
	echo confirmed >"$record/phase"
	printf 'set\troutepolicy.main.dns_follow_default\tdhcp:-\n' >"$record/candidate"
	"$tmp/lib/init-transaction" dns-watch
	[ "$("$tmp/lib/init-transaction" dns-watch state)" = 1 ]
	mv "$record/candidate" "$record/saved"
	if "$tmp/lib/init-transaction" dns-watch state; then exit 1; fi
	ln -s "$record/saved" "$record/candidate"
	if "$tmp/lib/init-transaction" dns-watch state; then exit 1; fi
	rm "$record/candidate"
	printf 'set\troutepolicy.main.dns_follow_default\tstatic:-\n' >"$record/candidate"
	[ "$("$tmp/lib/init-transaction" dns-watch state)" = 0 ]
	if "$tmp/lib/init-transaction" dns-watch; then exit 1; fi
	mv "$record/saved" "$record/candidate"
	mv "$tx/active" "$tx/saved"
	[ "$("$tmp/lib/init-transaction" dns-watch state)" = 0 ]
	mv "$tx/saved" "$tx/active"
	[ "$("$tmp/lib/init-transaction" dns-watch state)" = 1 ]
	cat >>"$tmp/lib/common" <<'EOF'
rp_uci_get() {
	case "$2" in enabled) echo 0 ;; dns_follow_default) echo dhcp:- ;; *) echo "${3:-}" ;; esac
}
rp_dhcp_dns_content() { echo 'server 192.0.2.53:53 -group rp_init_default -exclude-default-group -interface eth1'; }
EOF
	cat >"$tmp/lib/init-transaction" <<'EOF'
#!/bin/sh
[ "$1" = reconcile-dns ] || exit 1
. "$ROUTEPOLICY_LIBEXEC/common"
rp_writer_owned || exit 1
if [ ! -f "$RP_RUN_DIR/retry" ]; then touch "$RP_RUN_DIR/retry"; exit 1; fi
rp_refresh_dhcp_dns
EOF
	# Stop after one watch cycle without waiting 30 seconds.
	printf '#!/bin/sh\nexit 1\n' >"$tmp/bin/sleep"
	chmod +x "$tmp/bin/sleep"
	export PATH="$tmp/bin:$PATH"
	run="$tmp/root/tmp/routepolicy"
	"$tmp/lib/watch"
	[ -f "$run/events.inflight" ] && [ -f "$run/retry" ] || exit 1
	"$tmp/lib/watch"
	[ ! -e "$run/events.inflight" ]
	grep -Fq '192.0.2.53:53' "$run/dhcp-dns.conf"
)

printf '%s\n' 'init lifecycle tests: passed'
sh "$ROOT/tests/core/init-native-lock-test.sh"
