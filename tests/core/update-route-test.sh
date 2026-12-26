#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
LIBEXEC_DIR="$ROOT/routepolicy/files/usr/libexec/routepolicy"
export TEST_UPDATE_BASE_UCI="$ROOT/tests/core/stubs/uci"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-update-route-tests.XXXXXX")
trap '[ -z "${owner:-}" ] || kill "$owner" 2>/dev/null || true; rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/root/etc/config" "$tmp/root/etc/routepolicy/user.d" \
	"$tmp/root/etc/routepolicy/managed.d/current" "$tmp/root/etc/routepolicy/managed.d/previous" \
	"$tmp/bin"
: >"$tmp/root/etc/config/routepolicy"
printf '%s\n' old.example >"$tmp/root/etc/routepolicy/managed.d/current/feed.domain-policy.list"

# UCI is the saved source definitions. A feed identity is (section name, target);
# TEST_FEED_* and TEST_IPS_STATE change only what the configuration claims.
cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
case "$*" in *smartdns*) exec "$TEST_UPDATE_BASE_UCI" "$@" ;; esac
[ "$1" != -t ] || shift 2
[ "${1:-}" = -q ] && shift
name=${TEST_FEED_NAME:-feed}
case "${1:-}:${2:-}" in
	show:routepolicy)
		printf '%s\n' 'routepolicy.main=main'
		[ "${TEST_FEED_STATE:-enabled}" = deleted ] || printf 'routepolicy.%s=source\n' "$name"
		[ "${TEST_IPS_STATE:-deleted}" = deleted ] || printf '%s\n' 'routepolicy.ips=source' ;;
	show:smartdns) printf '%s\n' 'smartdns.main=smartdns' ;;
	export:smartdns) printf "package smartdns\n\nconfig smartdns 'main'\n" ;;
	get:routepolicy.main.enabled)
		if [ -f "$TEST_CURL_LOG.calls" ]; then
			case "${TEST_SWITCH_FAULT:-}" in
				unreadable) echo 0; exit 1 ;;
				invalid) echo 2; exit 0 ;;
			esac
		fi
		echo "${TEST_UPDATE_ENABLED:-0}" ;;
	get:routepolicy.main.auto_update) echo "${TEST_UPDATE_AUTO:-1}" ;;
	get:routepolicy.main.lan_interface) echo lan ;;
	get:routepolicy.main.default_interface) echo "${TEST_UPDATE_DEFAULT:-wan}" ;;
	get:routepolicy.main.policy_interface) echo "${TEST_UPDATE_POLICY:-usbwan}" ;;
	get:routepolicy.main.strict_enforcement|\
	get:routepolicy.main.dns_redirect|\
	get:routepolicy.main.warm_restore|\
	get:routepolicy.main.smartdns_enabled) echo 1 ;;
	get:routepolicy.main.update_via_policy_interface) [ "${TEST_MAIN_VIA:-1}" != unset ] && echo "${TEST_MAIN_VIA:-1}" ;;
	get:routepolicy.main.route_local_traffic) echo 0 ;;
	get:routepolicy.main.route_table) echo 200 ;;
	get:routepolicy.main.rule_priority) echo 12000 ;;
	get:routepolicy.main.mark|\
	get:routepolicy.main.mark_mask) echo 0x100 ;;
	get:routepolicy.main.smartdns_policy_group) echo policy ;;
	get:routepolicy.main.update_hour) echo 4 ;;
	get:routepolicy.main.update_minute) echo 17 ;;
	get:routepolicy.$name.enabled) [ "${TEST_FEED_STATE:-enabled}" = disabled ] && echo 0 || echo 1 ;;
	get:routepolicy.$name.update_via_policy_interface) [ -n "${TEST_FEED_VIA:-}" ] && echo "$TEST_FEED_VIA" ;;
	get:routepolicy.$name.url) echo "${TEST_FEED_URL:-https://example.invalid/list.txt}" ;;
	get:routepolicy.$name.format) echo "${TEST_FEED_FORMAT:-plain-domain}" ;;
	get:routepolicy.$name.target) echo "${TEST_FEED_TARGET:-domain-policy}" ;;
	get:routepolicy.$name.min_entries) echo "${TEST_FEED_MIN:-1}" ;;
	get:routepolicy.$name.max_shrink_percent) echo "${TEST_FEED_SHRINK:-100}" ;;
	get:routepolicy.ips.enabled) [ "${TEST_IPS_STATE:-enabled}" = disabled ] && echo 0 || echo 1 ;;
	get:routepolicy.ips.update_via_policy_interface) echo 0 ;;
	get:routepolicy.ips.url) echo https://example.invalid/ips.txt ;;
	get:routepolicy.ips.format) echo plain-ipv4 ;;
	get:routepolicy.ips.target) echo ipv4-policy ;;
	get:routepolicy.ips.min_entries) echo 1 ;;
	get:routepolicy.ips.max_shrink_percent) echo 100 ;;
	changes:smartdns|import:*|commit:*|add_list:*|del_list:*|delete:*|set:*) exit 0 ;;
	*) exit 1 ;;
esac
EOF

cat >"$tmp/bin/ubus" <<'EOF'
#!/bin/sh
case "$2" in
	network.interface.lan) echo "br-lan ${TEST_DEFAULT_UP:-1}" ;;
	network.interface.wan) echo "eth0 ${TEST_DEFAULT_UP:-1}" ;;
	*) echo "br-test ${TEST_POLICY_UP:-1}" ;;
esac
EOF

cat >"$tmp/bin/jsonfilter" <<'EOF'
#!/bin/sh
case "${2:-}" in
	'@.l3_device') cut -d ' ' -f1 ;;
	'@.up') [ "$(cut -d ' ' -f2)" = 1 ] && echo true || echo false ;;
	'@.route[@.target="0.0.0.0"].nexthop') echo 192.0.2.254 ;;
	'@["ipv4-address"][0].address') echo 192.0.2.1 ;;
	'@["ipv4-address"][0].mask') echo 24 ;;
esac
EOF

cat >"$tmp/bin/curl" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" >"$TEST_CURL_LOG"
printf 'download\n' >>"$TEST_CURL_LOG.calls"
[ "${TEST_CURL_FAIL:-0}" != 1 ] || exit 22
output=; url=
while [ "$#" -gt 0 ]; do
	if [ "$1" = --output ]; then shift; output=${1:-}; fi
	url=$1; shift
done
[ -n "$output" ] || exit 2
[ -z "${TEST_CURL_FAIL_URL:-}" ] || case "$url" in *"$TEST_CURL_FAIL_URL") exit 22 ;; esac
if [ "${TEST_CURL_EMPTY:-0}" = 1 ]; then : >"$output"; exit 0; fi
if [ -n "${TEST_CURL_BODY:-}" ] && { [ -z "${TEST_CURL_BODY_URL:-}" ] || case "$url" in *"$TEST_CURL_BODY_URL") true ;; *) false ;; esac; }; then printf '%b' "$TEST_CURL_BODY" >"$output"; exit 0; fi
case "$url" in
	*alt.txt) printf '%s\n' '127.0.0.1 alt.example' >"$output" ;;
	*ips.txt) printf '%s\n' 8.8.8.8 9.9.9.9 >"$output" ;;
	*) printf '%s\n' new.example >"$output" ;;
esac
EOF
chmod +x "$tmp/bin/uci" "$tmp/bin/ubus" "$tmp/bin/jsonfilter" "$tmp/bin/curl"

run_update() {
	TEST_CURL_LOG="$tmp/curl.log" PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" \
		ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="${TEST_UPDATE_LIBEXEC:-$LIBEXEC_DIR}" \
		"${TEST_UPDATE_LIBEXEC:-$LIBEXEC_DIR}/update" "$@"
}
# The real update/apply pair with only the kernel boundaries stubbed.
real_env() {
	TEST_UPDATE_ENABLED=1 TEST_NFT_ABSENT=1 TEST_NFT_CAPTURE="$tmp/nft.applied" TEST_NFT_LOG="$tmp/nft.log" TEST_IP_LOG="$tmp/ip.log" \
		TEST_CURL_LOG="$tmp/curl.log" PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" \
		ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC_DIR" "$@"
}
expected() { LC_ALL=C sort -u >"$tmp/expected"; }
expect() {
	cmp -s "$tmp/expected" "$1" || {
		printf '%s differs from expected:%s\n  actual:%s\n' "$1" "$(sed 's/^/ /' "$tmp/expected")" "$(tr '\n' ' ' <"$1")" >&2
		exit 1
	}
}
no_leftovers() { [ -z "$(ls -d "$managed"/candidate.* "$managed"/previous.next.* "$managed"/failed.* "$managed"/swap.* 2>/dev/null)" ]; }

run_update >/dev/null
grep -Fxq -- '--interface' "$tmp/curl.log"
grep -Fxq 'if!br-test' "$tmp/curl.log" || {
	printf 'policy-bound updater did not use curl if!device fail-closed binding\n' >&2; exit 1
}
grep -Fxq new.example "$tmp/root/etc/routepolicy/managed.d/current/feed.domain-policy.list"

managed="$tmp/root/etc/routepolicy/managed.d"
run_rollback() {
	PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp/root" \
		ROUTEPOLICY_LIBEXEC="$LIBEXEC_DIR" "$LIBEXEC_DIR/rollback"
}

# A -> B -> B with routing disabled. The second successful check must not
# consume A, even when the download has a different representation.
feed=feed.domain-policy.list
TEST_CURL_BODY='NEW.example\nnew.example\n' ROUTEPOLICY_OUTPUT=json run_update >"$tmp/repeat"
grep -Fxq old.example "$managed/previous/$feed" || { echo 'identical download consumed the rollback point' >&2; exit 1; }
grep -Fxq new.example "$managed/current/$feed"
grep -Fq '"ok":true' "$tmp/repeat"
grep -Fq '未变化' "$tmp/repeat"
# Exercise the device's find capability even on hosts with GNU find.
TEST_REAL_FIND=$(command -v find)
export TEST_REAL_FIND
cat >"$tmp/bin/find" <<'EOF'
#!/bin/sh
for arg do
	[ "$arg" != -quit ] || { echo 'find: unrecognized: -quit' >&2; exit 1; }
done
exec "$TEST_REAL_FIND" "$@"
EOF
chmod +x "$tmp/bin/find"
ROUTEPOLICY_OUTPUT=json run_rollback >"$tmp/restored"
rm "$tmp/bin/find"
grep -Fq '"ok":true' "$tmp/restored"
grep -Fq '未应用' "$tmp/restored"
grep -Fxq old.example "$managed/current/$feed"
grep -Fxq new.example "$managed/previous/$feed"
test ! -e "$tmp/root/tmp/routepolicy/active"
run_rollback >/dev/null
grep -Fxq new.example "$managed/current/$feed"
grep -Fxq old.example "$managed/previous/$feed"

# An unreadable comparison is neither a match nor a reason to rotate.
TEST_REAL_CMP=$(command -v cmp)
export TEST_REAL_CMP
cat >"$tmp/bin/cmp" <<'EOF'
#!/bin/sh
case "$*" in */feed.domain-policy.list*) exit 2 ;; esac
exec "$TEST_REAL_CMP" "$@"
EOF
chmod +x "$tmp/bin/cmp"
if run_update >"$tmp/read-error" 2>&1; then echo 'comparison error accepted' >&2; exit 1; fi
if run_rollback >"$tmp/read-error" 2>&1; then echo 'comparison error allowed rollback' >&2; exit 1; fi
rm -f "$tmp/bin/cmp"
grep -Fxq old.example "$managed/previous/$feed"
grep -Fxq new.example "$managed/current/$feed"
no_leftovers

# An empty or identical previous from an older installation cannot undo a change.
rm "$managed/previous/$feed"
if run_rollback >"$tmp/no-history" 2>&1; then exit 1; fi
grep -Fq '没有可回滚' "$tmp/no-history"
cp "$managed/current/$feed" "$managed/previous/$feed"
if run_rollback >"$tmp/no-history" 2>&1; then exit 1; fi
grep -Fq '相同' "$tmp/no-history"
printf '<html>invalid</html>\n' >"$managed/previous/$feed"
if run_rollback >"$tmp/invalid-history" 2>&1; then exit 1; fi
grep -Fxq new.example "$managed/current/$feed"
ln -s "$managed/current/$feed" "$managed/previous/link"
if run_update >"$tmp/unsafe-history" 2>&1; then exit 1; fi
test -L "$managed/previous/link"
rm "$managed/previous/link"
printf 'old.example\n' >"$managed/previous/$feed"

# The transport can use either exit without reclassifying the feed.
TEST_UPDATE_DEFAULT=lan TEST_POLICY_UP=0 TEST_FEED_VIA=0 run_update >/dev/null
grep -Fxq 'if!br-lan' "$tmp/curl.log" || { echo 'default download did not bind the shared LAN' >&2; exit 1; }
grep -Fxq new.example "$managed/current/feed.domain-policy.list"
TEST_MAIN_VIA=0 run_update >/dev/null
grep -Fxq 'if!eth0' "$tmp/curl.log"
TEST_MAIN_VIA=0 TEST_FEED_VIA=1 run_update >/dev/null
grep -Fxq 'if!br-test' "$tmp/curl.log"
TEST_MAIN_VIA='unset' run_update >/dev/null
grep -Fxq 'if!br-test' "$tmp/curl.log"
rm -f "$tmp/curl.log"
if TEST_DEFAULT_UP=0 TEST_FEED_VIA=0 run_update >/dev/null 2>&1; then
	echo 'offline default exit unexpectedly allowed an update' >&2; exit 1
fi
test ! -e "$tmp/curl.log"
grep -Fxq new.example "$managed/current/feed.domain-policy.list"
manual="$tmp/root/etc/routepolicy/user.d/domain-default.list"
printf 'manual.example\n' >"$manual"

# A target change is a new identity: the old identity's file is neither kept in current
# nor merged later; the retired snapshot becomes previous.
TEST_FEED_TARGET=domain-default run_update >/dev/null
test ! -e "$managed/current/feed.domain-policy.list"
grep -Fxq new.example "$managed/current/feed.domain-default.list"
grep -Fxq new.example "$managed/previous/feed.domain-policy.list"

# Withdrawing the final source, disabled or deleted, is a supported update: no download,
# an intentionally empty current, manual rules untouched and previous kept.
for state in disabled deleted; do
	TEST_FEED_STATE=$state TEST_CURL_FAIL=1 run_update >/dev/null
	test -z "$(ls -A "$managed/current")"
	grep -Fxq manual.example "$manual"
	test -f "$managed/previous/feed.domain-default.list"
	TEST_FEED_STATE=$state TEST_CURL_FAIL=1 run_update >/dev/null
	test -z "$(ls -A "$managed/current")"
	grep -Fxq new.example "$managed/previous/feed.domain-default.list"
	TEST_FEED_TARGET=domain-default run_update >/dev/null
	grep -Fxq new.example "$managed/current/feed.domain-default.list"
done

# A renamed section is a new identity as well.
TEST_FEED_NAME=renamed TEST_FEED_TARGET=domain-default run_update >/dev/null
test ! -e "$managed/current/feed.domain-default.list"
grep -Fxq new.example "$managed/current/renamed.domain-default.list"
TEST_FEED_TARGET=domain-default run_update >/dev/null
test ! -e "$managed/current/renamed.domain-default.list"
# A source named legacy never shares the import-legacy seed file name.
TEST_FEED_NAME=legacy TEST_FEED_TARGET=domain-default run_update >/dev/null
grep -Fxq new.example "$managed/current/legacy-source.domain-default.list"
test ! -e "$managed/current/legacy.domain-default.list"

# Multiple sources of both families publish together; one failed download discards the
# whole candidate and leaves every current snapshot and previous untouched.
TEST_IPS_STATE=enabled TEST_FEED_TARGET=domain-default run_update >/dev/null
printf '%s\n' 8.8.8.8 9.9.9.9 | expected; expect "$managed/current/ips.ipv4-policy.list"
grep -Fxq new.example "$managed/current/feed.domain-default.list"
printf 'keep-feed.example\n' >"$managed/current/feed.domain-default.list"
printf '7.7.7.7\n' >"$managed/current/ips.ipv4-policy.list"
cp -pR "$managed/previous" "$tmp/previous.before"
if TEST_IPS_STATE=enabled TEST_CURL_FAIL_URL=ips.txt run_update >"$tmp/partial.out" 2>&1; then
	printf 'updater published a candidate with a failed source\n' >&2; exit 1
fi
grep -Fq '来源 ips 下载失败' "$tmp/partial.out"
grep -Fxq keep-feed.example "$managed/current/feed.domain-default.list"
grep -Fxq 7.7.7.7 "$managed/current/ips.ipv4-policy.list"
diff -r "$tmp/previous.before" "$managed/previous" >/dev/null
no_leftovers
printf 'update route tests: passed\n'

printf '%s\n' keep-on-download-failure.example >"$tmp/root/etc/routepolicy/managed.d/current/feed.domain-policy.list"
if TEST_CURL_FAIL=1 run_update >/dev/null 2>&1; then
	printf 'updater unexpectedly accepted a curl failure\n' >&2; exit 1
fi
grep -Fxq keep-on-download-failure.example "$tmp/root/etc/routepolicy/managed.d/current/feed.domain-policy.list" || {
	printf 'curl failure replaced the current managed list\n' >&2; exit 1
}

printf '%s\n' keep-while-offline.example >"$tmp/root/etc/routepolicy/managed.d/current/feed.domain-policy.list"
rm -f "$tmp/curl.log"
if TEST_POLICY_UP=0 run_update >/dev/null 2>&1; then
	printf 'updater unexpectedly downloaded while the policy interface was offline\n' >&2; exit 1
fi
[ ! -e "$tmp/curl.log" ] || { printf 'offline updater still invoked curl\n' >&2; exit 1; }
grep -Fxq keep-while-offline.example "$tmp/root/etc/routepolicy/managed.d/current/feed.domain-policy.list" || {
	printf 'offline update replaced the current managed list\n' >&2; exit 1
}

# Download validation keeps the last successful snapshot of the same identity:
# empty body, HTML, below min_entries and excessive shrink are all rejected.
printf 'a.example\nb.example\nc.example\n' >"$managed/current/feed.domain-policy.list"
invalid_update() {
	case $1 in
		empty) TEST_CURL_EMPTY=1 run_update ;;
		html) TEST_CURL_BODY='<html><body>oops</body></html>' run_update ;;
		min) TEST_FEED_MIN=3 run_update ;;
		shrink) TEST_FEED_SHRINK=50 run_update ;;
	esac
}
for variant in empty html min shrink; do
	printf 'keep-%s.example\n' "$variant" >"$managed/current/feed.domain-policy.list"
	# The shrink guard needs a larger last-known-good snapshot of the same identity.
	[ "$variant" != shrink ] || printf 'keep-shrink-more-1.example\nkeep-shrink-more-2.example\n' >>"$managed/current/feed.domain-policy.list"
	if TEST_IPS_STATE=deleted invalid_update "$variant" >"$tmp/invalid.out" 2>&1; then
		printf 'updater accepted a %s download\n' "$variant" >&2; exit 1
	fi
	grep -Fxq "keep-$variant.example" "$managed/current/feed.domain-policy.list"
	[ "$variant" != shrink ] || grep -Fq '超过最大缩减比例' "$tmp/invalid.out"
	grep -Fq 'routepolicy: ' "$tmp/invalid.out"
	no_leftovers
done

# A failed publish of the new candidate restores the previous current bytes and says so.
TEST_REAL_MV=$(command -v mv); export TEST_REAL_MV
cat >"$tmp/bin/mv" <<'EOF'
#!/bin/sh
for target do :; done
if [ "${TEST_MV_FAIL_PUBLISH:-0}" = 1 ] && [ ! -e "$TEST_MV_MARKER" ] && [ "$target" = "$ROUTEPOLICY_ROOT/etc/routepolicy/managed.d/current" ]; then
	case "$1" in */candidate.*) : >"$TEST_MV_MARKER"; exit 1 ;; esac
fi
case "${TEST_FAIL_EXCHANGE:-}:$1:$target" in
	second:*/managed.d/previous:*/managed.d/current|third:*/managed.d/swap.*:*/managed.d/previous)
		if [ ! -e "$TEST_MV_MARKER" ]; then : >"$TEST_MV_MARKER"; exit 1; fi ;;
esac
exec "$TEST_REAL_MV" "$@"
EOF
chmod +x "$tmp/bin/mv"
printf 'keep-publish.example\n' >"$managed/current/feed.domain-policy.list"
cp -pR "$managed/previous" "$tmp/previous.publish-before"
if TEST_MV_FAIL_PUBLISH=1 TEST_MV_MARKER="$tmp/mv.failed" run_update >"$tmp/publish.out" 2>&1; then
	printf 'updater reported success after a failed publish\n' >&2; exit 1
fi
grep -Fq '新清单发布失败，已恢复原 current' "$tmp/publish.out"
grep -Fxq keep-publish.example "$managed/current/feed.domain-policy.list"
diff -r "$tmp/previous.publish-before" "$managed/previous" >/dev/null
no_leftovers
for step in second third; do
	if TEST_FAIL_EXCHANGE=$step TEST_MV_MARKER="$tmp/$step.failed" run_rollback >"$tmp/exchange.out" 2>&1; then exit 1; fi
	test -f "$tmp/$step.failed"
	grep -Fxq keep-publish.example "$managed/current/$feed"
	diff -r "$tmp/previous.publish-before" "$managed/previous" >/dev/null
	no_leftovers
done
rm -f "$tmp/bin/mv"

# Real update -> apply with only nft/ip stubbed. Render candidates, the published
# active catalog and the static nft sets must agree: manual rules plus the files that
# enabled sources still own. Retargeted, renamed, disabled and foreign-family files
# are not merged; the fixed import-legacy seeds stay mergeable until the next update.
printf 'manual.example\n' >"$tmp/root/etc/routepolicy/user.d/domain-policy.list"
printf 'manual-default.example\n' >"$tmp/root/etc/routepolicy/user.d/domain-default.list"
printf '1.1.1.1\n' >"$tmp/root/etc/routepolicy/user.d/ipv4-policy.list"
rm -rf "$managed/current" "$managed/previous"
mkdir -p "$managed/current" "$managed/previous"
printf 'old.example\n' >"$managed/current/feed.domain-policy.list"
printf '7.7.7.7\n' >"$managed/current/ips.ipv4-policy.list"
printf 'seed.example\n' >"$managed/current/legacy.domain-policy.list"
printf '7.7.7.6\n' >"$managed/current/legacy.ipv4-default.list"
printf 'stale-target.example\n' >"$managed/current/feed.domain-default.list"
printf 'stale-renamed.example\n' >"$managed/current/renamed.domain-default.list"
printf 'stale-disabled.example\n' >"$managed/current/retired.domain-policy.list"
printf 'stale-family.example\n' >"$managed/current/ips.domain-policy.list"
run="$tmp/root/tmp/routepolicy"
: >"$tmp/nft.log"; : >"$tmp/ip.log"
# Without the import commit marker the legacy.* files are leftovers, not seeds.
TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/apply" >/dev/null
printf '%s\n' manual.example old.example | expected
expect "$run/lists/domain-policy.list"; expect "$run/active/domain-policy.list"
printf '%s\n' 1.1.1.1 7.7.7.7 | expected; expect "$run/lists/ipv4-policy.list"
: >"$tmp/expected"; expect "$run/lists/ipv4-default.list"
if grep -R -Fq -e seed.example -e 7.7.7.6 "$run/lists" "$run/rules.nft"; then
	printf 'a legacy.* leftover merged without the import marker\n' >&2; exit 1
fi
printf '2026-11-06T00:00:00Z\n' >"$tmp/root/etc/routepolicy/.legacy-imported"
TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/apply" >/dev/null
printf '%s\n' manual.example old.example seed.example | expected
expect "$run/lists/domain-policy.list"; expect "$run/active/domain-policy.list"
printf '%s\n' manual-default.example | expected; expect "$run/active/domain-default.list"
printf '%s\n' 1.1.1.1 7.7.7.7 | expected; expect "$run/lists/ipv4-policy.list"
printf '%s\n' 7.7.7.6 | expected; expect "$run/lists/ipv4-default.list"
if grep -R -Fq stale- "$run/lists" "$run/active" "$run/rules.nft"; then
	printf 'a snapshot without an owning enabled source reached the runtime\n' >&2; exit 1
fi

TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/update" >/dev/null
printf '%s\n' manual.example new.example | expected
expect "$run/lists/domain-policy.list"; expect "$run/active/domain-policy.list"
printf '%s\n' manual-default.example | expected; expect "$run/active/domain-default.list"
printf '%s\n' 1.1.1.1 8.8.8.8 9.9.9.9 | expected; expect "$run/lists/ipv4-policy.list"
: >"$tmp/expected"; expect "$run/lists/ipv4-default.list"
[ "$(grep -Fc 'elements = { 1.1.1.1, 8.8.8.8, 9.9.9.9 }' "$run/rules.nft")" = 1 ]
[ "$(grep -Fc 'elements = {' "$run/rules.nft")" = 1 ]
grep -Fxq old.example "$managed/previous/feed.domain-policy.list"
grep -Fxq seed.example "$managed/previous/legacy.domain-policy.list"
grep -Fxq -- "-c -f $run/rules.nft" "$tmp/nft.log"
cmp "$run/rules.nft" "$tmp/nft.applied"

# Preserve the active B and both snapshots if the routing switch becomes
# unreadable after validation, even on an unchanged refresh.
state="$tmp/root/etc/routepolicy/state"
cp -pR "$managed" "$tmp/before-switch"
cp -pR "$run/active" "$tmp/active-before-switch"
cp "$tmp/nft.log" "$tmp/nft-before-switch"
for action in rollback update repeat; do
	operation=$action
	body=changed.example
	if [ "$action" = repeat ]; then operation=update; body=new.example; fi
	stamp="$state/last-$operation"
	printf 'previous-success\n' >"$stamp"
	for fault in unreadable invalid; do
		rm -f "$tmp/curl.log.calls"
		if [ "$action" = rollback ]; then : >"$tmp/curl.log.calls"; fi
		if TEST_IPS_STATE=enabled TEST_SWITCH_FAULT=$fault TEST_CURL_BODY_URL=list.txt TEST_CURL_BODY=$body \
			ROUTEPOLICY_OUTPUT=json real_env "$LIBEXEC_DIR/$operation" >"$tmp/switch-error" 2>&1; then
			echo "$action reported success with $fault switch" >&2
			cat "$tmp/switch-error" >&2
			exit 1
		fi
		[ "$action" = rollback ] || [ -s "$tmp/curl.log.calls" ]
		grep -Fq '"ok":false' "$tmp/switch-error"
		grep -Fq '无法确认分流开关' "$tmp/switch-error"
		grep -Fxq previous-success "$stamp"
		diff -r "$tmp/before-switch" "$managed"
		diff -r "$tmp/active-before-switch" "$run/active"
		cmp "$tmp/nft-before-switch" "$tmp/nft.log"
	done
done

# Unchanged downloads still apply saved edits when routing is enabled.
printf 'later.example\n' >>"$tmp/root/etc/routepolicy/user.d/domain-policy.list"
TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/update" >"$tmp/reapplied"
grep -Fxq later.example "$run/active/domain-policy.list"
grep -Fxq old.example "$managed/previous/$feed"
grep -Fxq 7.7.7.7 "$managed/previous/ips.ipv4-policy.list"
printf 'manual.example\n' >"$tmp/root/etc/routepolicy/user.d/domain-policy.list"
TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/rollback" >/dev/null
printf '%s\n' manual.example old.example seed.example | expected
expect "$run/active/domain-policy.list"
grep -Fxq 7.7.7.7 "$run/lists/ipv4-policy.list"
TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/rollback" >/dev/null
printf '%s\n' manual.example new.example | expected
expect "$run/active/domain-policy.list"

# Readiness, render and apply must resolve the same name as the updater.
TEST_FEED_NAME=legacy TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/update" >/dev/null
grep -Fxq new.example "$managed/current/legacy-source.domain-policy.list"
grep -Fxq new.example "$run/active/domain-policy.list"
TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/update" >/dev/null

# Saved URL or format changes do not alter the snapshot in use; they take effect
# at the next successful download of the same identity.
TEST_FEED_URL=https://example.invalid/alt.txt TEST_FEED_FORMAT=hosts-domain TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/apply" >/dev/null
grep -Fxq new.example "$run/active/domain-policy.list"
TEST_FEED_VIA=0 TEST_FEED_URL=https://example.invalid/alt.txt TEST_FEED_FORMAT=hosts-domain TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/update" >/dev/null
grep -Fxq alt.example "$managed/current/feed.domain-policy.list"
grep -Fxq alt.example "$run/active/domain-policy.list"
if grep -Fxq new.example "$run/active/domain-policy.list" "$run/lists/domain-policy.list"; then
	printf 'superseded snapshot entries survived a successful download\n' >&2; exit 1
fi

# Withdrawing the final sources applies an intentionally empty snapshot: every layer
# keeps manual rules only.
TEST_FEED_STATE=disabled TEST_IPS_STATE=disabled real_env "$LIBEXEC_DIR/update" >/dev/null
test -z "$(ls -A "$managed/current")"
test -f "$managed/previous/feed.domain-policy.list" && test -f "$managed/previous/ips.ipv4-policy.list"
for layer in lists active; do
	printf '%s\n' manual.example | expected; expect "$run/$layer/domain-policy.list"
	printf '%s\n' manual-default.example | expected; expect "$run/$layer/domain-default.list"
done
printf '%s\n' 1.1.1.1 | expected; expect "$run/lists/ipv4-policy.list"
: >"$tmp/expected"; expect "$run/lists/ipv4-default.list"
grep -Fq 'elements = { 1.1.1.1 }' "$run/rules.nft"
[ "$(grep -Fc 'elements = {' "$run/rules.nft")" = 1 ]

# An ordinary apply failure restores the previous current, re-applies it and leaves every
# runtime layer on the restored snapshot. A one-shot nft preflight failure isolates this.
cat >"$tmp/bin/nft" <<EOF
#!/bin/sh
if [ "\${TEST_NFT_FAIL_ONCE:-0}" = 1 ] && [ ! -e "\$TEST_NFT_MARKER" ] && [ "\${1:-}" = -c ]; then : >"\$TEST_NFT_MARKER"; exit 1; fi
exec "$ROOT/tests/core/stubs/nft" "\$@"
EOF
chmod +x "$tmp/bin/nft"
TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/update" >/dev/null
grep -Fxq new.example "$run/active/domain-policy.list"
rm -f "$tmp/nft.applied"
: >"$tmp/nft.log"
if TEST_NFT_FAIL_ONCE=1 TEST_NFT_MARKER="$tmp/nft.oneshot" TEST_CURL_BODY='fresh.example\n' TEST_CURL_BODY_URL=list.txt TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/update" >"$tmp/apply-failure.out" 2>&1; then
	printf 'update unexpectedly succeeded after an apply failure\n' >&2; exit 1
fi
grep -Fq '新清单应用失败，已恢复原 current' "$tmp/apply-failure.out"
grep -Fxq new.example "$managed/current/feed.domain-policy.list"
for layer in lists active; do
	grep -Fxq new.example "$run/$layer/domain-policy.list"
	if grep -Fxq fresh.example "$run/$layer/domain-policy.list"; then
		printf 'failed candidate %s leaked into %s\n' fresh.example "$layer" >&2; exit 1
	fi
done
grep -Fxq 9.9.9.9 "$run/lists/ipv4-policy.list"
grep -Fq 'update apply failed' "$tmp/root/etc/routepolicy/state/last-error"
test -d "$managed/previous" && test -z "$(ls -A "$managed/previous")"
# The intercepted preflight never reached the stub; the restored snapshot was re-applied once.
[ "$(grep -Fc -- '-c -f' "$tmp/nft.log")" = 1 ]
cmp "$run/rules.nft" "$tmp/nft.applied"
no_leftovers
# Never claim a successful update or rollback when applying the same
# saved configuration fails. Both known snapshots must remain usable.
TEST_IPS_STATE=enabled TEST_CURL_BODY='third.example\n' TEST_CURL_BODY_URL=list.txt real_env "$LIBEXEC_DIR/update" >/dev/null
if TEST_NFT_FAIL_ONCE=1 TEST_NFT_MARKER="$tmp/nft.same" TEST_IPS_STATE=enabled TEST_CURL_BODY='third.example\n' TEST_CURL_BODY_URL=list.txt \
	real_env "$LIBEXEC_DIR/update" >"$tmp/unchanged-failed" 2>&1; then exit 1; fi
grep -Fq '清单未变化' "$tmp/unchanged-failed"
grep -Fxq third.example "$managed/current/$feed"
grep -Fxq new.example "$managed/previous/$feed"
if TEST_NFT_FAIL_ONCE=1 TEST_NFT_MARKER="$tmp/nft.rollback" TEST_IPS_STATE=enabled \
	real_env "$LIBEXEC_DIR/rollback" >"$tmp/rollback-failed" 2>&1; then exit 1; fi
grep -Fq '已恢复回滚前' "$tmp/rollback-failed"
grep -Fxq third.example "$managed/current/$feed"
grep -Fxq third.example "$run/active/domain-policy.list"
grep -Fxq new.example "$managed/previous/$feed"
TEST_IPS_STATE=enabled real_env "$LIBEXEC_DIR/rollback" >/dev/null
grep -Fxq new.example "$run/active/domain-policy.list"
no_leftovers
rm -f "$tmp/bin/nft"
printf 'snapshot identity, empty withdrawal, publish/apply failure and runtime consistency: passed\n'

# Exercise the real watch, update and validation; only download/runtime application are isolated.
cp -R "${TEST_UPDATE_REAL_LIBEXEC:-$ROOT/routepolicy/files/usr/libexec/routepolicy}" "$tmp/scheduled-lib"
cat >"$tmp/scheduled-lib/apply" <<'EOF'
#!/bin/sh
. "$ROUTEPOLICY_LIBEXEC/common"
rp_writer_enter apply
EOF
TEST_REAL_DATE=$(command -v date)
export TEST_REAL_DATE
cat >"$tmp/bin/date" <<'EOF'
#!/bin/sh
case "$*" in
	+%Y-%m-%d) printf '2026-11-06\n' ;;
	+%H) printf '04\n' ;;
	+%M) printf '%s\n' "${TEST_UPDATE_MINUTE:-17}" ;;
	*) exec "$TEST_REAL_DATE" "$@" ;;
esac
EOF
chmod +x "$tmp/scheduled-lib/apply" "$tmp/bin/date"
export TEST_UPDATE_LIBEXEC="$tmp/scheduled-lib" TEST_UPDATE_ENABLED=1
export TEST_CURL_LOG="$tmp/curl.log" PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH"
export ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$tmp/scheduled-lib"
# A due run followed by a manual run must retain the same earlier snapshot.
TEST_UPDATE_ENABLED=0 run_update >/dev/null
test ! -e "$managed/current/ips.ipv4-policy.list"
grep -Fxq 9.9.9.9 "$managed/previous/ips.ipv4-policy.list"
day="$tmp/root/etc/routepolicy/state/last-update-attempt-day"
rm -f "$tmp/curl.log.calls"
TEST_UPDATE_MINUTE=16 run_update scheduled >/dev/null
TEST_UPDATE_AUTO=0 run_update scheduled >/dev/null
TEST_UPDATE_ENABLED=0 run_update scheduled >/dev/null
[ ! -e "$day" ] && [ ! -e "$tmp/curl.log.calls" ]
if ROUTEPOLICY_WRITER_KIND=init ROUTEPOLICY_WRITER_OWNER=999999:1 run_update scheduled >"$tmp/invalid-owner" 2>&1; then exit 1; fi
grep -Fq 'writer owner 已失效' "$tmp/invalid-owner"
[ ! -e "$day" ]
watch_once() {
	result=0
	timeout -k 1 2 "$tmp/scheduled-lib/watch" || result=$?
	[ "$result" = 124 ]
}
mkfifo "$tmp/release"
export TEST_UPDATE_TMP=$tmp
sh -c '. "$ROUTEPOLICY_LIBEXEC/common"; rp_writer_enter init || exit 1; printf ready >"$TEST_UPDATE_TMP/gate-ready"; read -r release <"$TEST_UPDATE_TMP/release"' &
owner=$!
remaining=100
while [ ! -s "$tmp/gate-ready" ]; do [ "$remaining" -gt 0 ] || exit 1; sleep 0.01; remaining=$((remaining-1)); done
watch_once
[ ! -e "$day" ] && [ ! -e "$tmp/curl.log.calls" ]
grep -Fq '写入门禁忙' "$tmp/root/tmp/routepolicy/scheduled-update.log"
grep -Fq 'scheduled update failed' "$tmp/root/etc/routepolicy/state/last-error"
printf 'release\n' >"$tmp/release"; wait "$owner"; owner=
watch_once
[ "$(cat "$day")" = 2026-11-06 ] && [ "$(wc -l <"$tmp/curl.log.calls")" = 1 ]
grep -Fxq new.example "$tmp/root/etc/routepolicy/managed.d/current/feed.domain-policy.list"
watch_once
[ "$(wc -l <"$tmp/curl.log.calls")" = 1 ]
run_update >/dev/null
[ "$(wc -l <"$tmp/curl.log.calls")" = 2 ]
grep -Fxq 9.9.9.9 "$managed/previous/ips.ipv4-policy.list"

# Actual validation/download failures consume one admitted daily attempt, as before.
rm "$day"
TEST_CURL_FAIL=1 watch_once
[ "$(cat "$day")" = 2026-11-06 ] && [ "$(wc -l <"$tmp/curl.log.calls")" = 3 ]
grep -Fq '下载失败' "$tmp/root/tmp/routepolicy/scheduled-update.log"
TEST_CURL_FAIL=1 watch_once
[ "$(wc -l <"$tmp/curl.log.calls")" = 3 ]
grep -Fq '下载失败' "$tmp/root/tmp/routepolicy/scheduled-update.log"
rm "$day"
TEST_UPDATE_POLICY='bad interface' watch_once
[ "$(cat "$day")" = 2026-11-06 ] && [ "$(wc -l <"$tmp/curl.log.calls")" = 3 ]
grep -Fq '更新前校验失败' "$tmp/root/tmp/routepolicy/scheduled-update.log"

rm "$day"
watch_once >"$tmp/concurrent-one" 2>&1 & first=$!
watch_once >"$tmp/concurrent-two" 2>&1 & second=$!
wait "$first"; wait "$second"
[ "$(cat "$day")" = 2026-11-06 ] && [ "$(wc -l <"$tmp/curl.log.calls")" = 4 ]
run_update scheduled >/dev/null
[ "$(wc -l <"$tmp/curl.log.calls")" = 4 ]
printf 'scheduled update admission: passed (held gate retry, concurrent daily claim, validation/download failure limit, manual update)\n'
