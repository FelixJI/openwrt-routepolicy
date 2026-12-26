#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-apply-route-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/etc/config" "$tmp/etc/routepolicy/user.d" "$tmp/etc/routepolicy/managed.d/current" "$tmp/etc/routepolicy/managed.d/previous"
: >"$tmp/etc/config/routepolicy"; : >"$tmp/ip.log"; : >"$tmp/nft.log"
# The legacy nft topology belongs to this boot; an unbound old receipt is refused.
mkdir -p "$tmp/etc/routepolicy/state"
cat >"$tmp/etc/routepolicy/state/applied" <<EOF
schema=1
boot_id=$(cat /proc/sys/kernel/random/boot_id)
route_table=200
rule_priority=12000
mark=0x100
mark_mask=0x100
policy_interface=usbwan
policy_device=br-test
policy_cidr=192.0.2.0/24
EOF
first_output=$(TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply")
printf '%s\n' "$first_output" | grep -Fq '完整原子事务' || {
	printf 'legacy nft topology did not force a full transaction: %s\n' "$first_output" >&2; exit 1
}
for object in \
	'list set inet routepolicy source_ingress4' \
	'list set inet routepolicy source_egress4' \
	'list chain inet routepolicy prerouting' \
	'list chain inet routepolicy dns_prerouting' \
	'list chain inet routepolicy output' \
	'list chain inet routepolicy classify' \
	'list chain inet routepolicy source_prerouting' \
	'list chain inet routepolicy source_postrouting'; do
	grep -Fxq "$object" "$tmp/nft.log" || { printf 'incremental gate did not check %s\n' "$object" >&2; exit 1; }
done
grep -Fq 'route replace table 200 192.0.2.0/24 dev br-test scope link src 192.0.2.1 metric 10' "$tmp/ip.log" || {
	printf 'policy connected route was not installed\n' >&2; cat "$tmp/ip.log" >&2; exit 1;
}
grep -Fq 'policy_cidr=192.0.2.0/24' "$tmp/etc/routepolicy/state/applied"
grep -Fq 'source_accounting=0' "$tmp/etc/routepolicy/state/applied"
grep -Fq 'source_idle_timeout=600' "$tmp/etc/routepolicy/state/applied"
grep -Fq 'source_max_entries=4096' "$tmp/etc/routepolicy/state/applied"

# A topology with every required object is incrementally eligible only while
# the normalized set of managed L3 devices is unchanged. Device changes must
# rebuild the source sets so stale device keys do not survive until timeout.
grep -Fxq 'managed_devices=br-test' "$tmp/etc/routepolicy/state/applied"
mkdir -p "$tmp/bin"
cat >"$tmp/bin/jsonfilter" <<'EOF'
#!/bin/sh
case "${2:-}" in
	'@.l3_device') echo "${TEST_L3_DEVICE:-br-test}" ;;
	'@["ipv4-address"][0].address') echo 192.0.2.1 ;;
	'@["ipv4-address"][0].mask') echo 24 ;;
	'@.up') echo true ;;
esac
EOF
cat >"$tmp/bin/nft" <<'EOF'
#!/bin/sh
[ -z "${TEST_NFT_LOG:-}" ] || printf '%s\n' "$*" >>"$TEST_NFT_LOG"
case "$*" in
	'list tables') echo 'table inet routepolicy' ;;
	'list table inet routepolicy') echo 'table inet routepolicy { }' ;;
	'list set inet routepolicy domain_policy4'|'list set inet routepolicy domain_default4')
		printf 'set %s {\n type ipv4_addr\n flags timeout\n}\n' "$5" ;;
	'list set inet routepolicy '*|'list chain inet routepolicy '*) exit 0 ;;
	'-c -f '*|'-f '*) exit 0 ;;
	*) exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/jsonfilter" "$tmp/bin/nft"
: >"$tmp/nft.log"
device_change_output=$(TEST_L3_DEVICE=br-next TEST_NFT_LOG="$tmp/nft.log" PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply")
printf '%s\n' "$device_change_output" | grep -Fq '完整原子事务' || {
	printf 'managed-device change did not force a full nft transaction: %s\n' "$device_change_output" >&2; exit 1
}
grep -Fxq 'managed_devices=br-next' "$tmp/etc/routepolicy/state/applied" || {
	printf 'applied state did not publish the normalized managed-device signature\n' >&2; exit 1
}

: >"$tmp/ip.log"
TEST_STRICT=0 TEST_IP_LOG="$tmp/ip.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" >/dev/null
grep -Fq 'route del blackhole default table 200 metric 32760' "$tmp/ip.log" || {
	printf 'disabling strict enforcement did not remove blackhole\n' >&2; cat "$tmp/ip.log" >&2; exit 1;
}

# A blackhole installed after the non-strict apply is foreign even if
# the administrator has since changed the configured strictness.
cp "$tmp/etc/routepolicy/state/applied" "$tmp/non-strict"
: >"$tmp/ip.log"; : >"$tmp/nft.log"
if TEST_STRICT=0 TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" reapply 1 >"$tmp/foreign" 2>&1; then
	printf 'reapply admitted a blackhole absent from the applied plan\n' >&2; exit 1
fi
grep -Fq '归属' "$tmp/foreign"
if grep -Eq ' (add|del|replace|flush) |^delete |^-f ' "$tmp/ip.log" "$tmp/nft.log"; then exit 1; fi
cmp "$tmp/non-strict" "$tmp/etc/routepolicy/state/applied"

: >"$tmp/ip.log"; : >"$tmp/nft.log"
if TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" teardown >"$tmp/foreign" 2>&1; then
	printf 'teardown admitted a blackhole absent from the applied plan\n' >&2; exit 1
fi
grep -Fq '归属' "$tmp/foreign"
if grep -Eq ' (add|del|replace|flush) |^delete ' "$tmp/ip.log" "$tmp/nft.log"; then exit 1; fi
cmp "$tmp/non-strict" "$tmp/etc/routepolicy/state/applied"

: >"$tmp/ip.log"
TEST_NO_BLACKHOLE=1 TEST_ROUTE_TABLE=201 TEST_RULE_PRIORITY=12001 TEST_MARK=0x200 TEST_MARK_MASK=0x200 \
	TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" teardown >/dev/null
grep -Fq -- '-4 rule del priority 12000 fwmark 0x100/0x100 lookup 200' "$tmp/ip.log" || {
	printf 'teardown did not remove the actually applied rule after UCI identifiers changed\n' >&2; cat "$tmp/ip.log" >&2; exit 1;
}
grep -Fxq -- '-4 route del table 200 default dev br-test metric 10' "$tmp/ip.log"
if grep -Fq -- '-4 route del blackhole ' "$tmp/ip.log"; then exit 1; fi
if grep -Eq -- '-4 route flush |^-4 route del .*table 201 ' "$tmp/ip.log"; then
	printf 'teardown flushed a whole table or touched the unapplied table\n' >&2; cat "$tmp/ip.log" >&2; exit 1
fi
[ ! -e "$tmp/etc/routepolicy/state/applied" ] || {
	printf 'teardown left a stale applied-state marker\n' >&2; exit 1
}

: >"$tmp/ip.log"; : >"$tmp/nft.log"
no_state_output=$(TEST_NFT_ABSENT=1 TEST_ROUTE_TABLE=201 TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" \
	PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" teardown)
[ "$no_state_output" = '未发现已应用的 RoutePolicy 状态；保持停用' ] || {
	printf 'empty teardown output was misleading: %s\n' "$no_state_output" >&2
	exit 1
}
if grep -Fq -- '-4 route flush table ' "$tmp/ip.log"; then
	printf 'teardown guessed and flushed a table without an applied ownership record\n' >&2; cat "$tmp/ip.log" >&2; exit 1
fi

printf '%s\n' 'route_table=broken' >"$tmp/etc/routepolicy/state/applied"
: >"$tmp/ip.log"; : >"$tmp/nft.log"
if TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" teardown >/dev/null 2>&1; then
	printf 'teardown unexpectedly accepted a damaged applied ownership record\n' >&2; exit 1
fi
if grep -Fq -- '-4 route flush table ' "$tmp/ip.log"; then
	printf 'teardown guessed and flushed a table from damaged applied state\n' >&2; cat "$tmp/ip.log" >&2; exit 1
fi
[ -f "$tmp/etc/routepolicy/state/applied" ] || {
	printf 'teardown discarded the damaged applied state needed for diagnosis\n' >&2; exit 1
}

rm -f "$tmp/etc/routepolicy/state/applied"
if ln -s missing-target "$tmp/etc/routepolicy/state/applied" 2>/dev/null; then
	: >"$tmp/ip.log"; : >"$tmp/nft.log"
	if TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" \
		ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
		"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" teardown >/dev/null 2>&1; then
		printf 'teardown unexpectedly accepted a dangling applied-state symlink\n' >&2; exit 1
	fi
	[ -L "$tmp/etc/routepolicy/state/applied" ] || {
		printf 'teardown discarded the dangling state link needed for diagnosis\n' >&2; exit 1
	}
	rm -f "$tmp/etc/routepolicy/state/applied"
fi

cat >"$tmp/etc/routepolicy/state/applied" <<'EOF'
schema=1
route_table=200
rule_priority=12000
mark=0x100
mark_mask=0x100
policy_device=usb0
EOF
printf 'boot_id=%s\n' "$(cat /proc/sys/kernel/random/boot_id)" >>"$tmp/etc/routepolicy/state/applied"
# Same-boot receipt, but an unreadable table is not evidence of absence.
mkdir "$tmp/faults"
cat >"$tmp/faults/nft" <<'EOF'
#!/bin/sh
case "$TEST_FAULT:$*" in
	probe:'list table inet routepolicy') exit 1 ;;
	directory:'list tables') exit 1 ;;
	malformed:'list tables') echo 'table inet'; exit 0 ;;
	remains:'delete table inet routepolicy') exit 0 ;;
	late:'delete table inet routepolicy') : >"$ROUTEPOLICY_ROOT/attempted"; exit 1 ;;
	late:'list table inet routepolicy') [ ! -f "$ROUTEPOLICY_ROOT/attempted" ] || exit 1 ;;
esac
exec "$TEST_NFT" "$@"
EOF
chmod +x "$tmp/faults/nft"
stop_with_fault() {
	TEST_FAULT=$1 TEST_NFT="$ROOT/tests/core/stubs/nft" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" \
		PATH="$tmp/faults:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_OUTPUT=json \
		ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
		"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" teardown >"$tmp/stop-result"
}
state="$tmp/etc/routepolicy/state/applied"
cp "$state" "$tmp/receipt"
for fault in probe directory malformed remains late; do
	: >"$tmp/ip.log"; : >"$tmp/nft.log"
	if stop_with_fault "$fault"; then printf 'unverified teardown succeeded: %s\n' "$fault" >&2; exit 1; fi
	grep -Fq '"ok":false' "$tmp/stop-result"
	grep -Fq 'nft' "$tmp/stop-result"
	cmp "$state" "$tmp/receipt"
	case "$fault" in
		probe|directory|malformed)
			if grep -Eq ' (add|del|replace|flush) |^delete ' "$tmp/ip.log" "$tmp/nft.log"; then exit 1; fi ;;
		late) [ -f "$tmp/attempted" ] ;;
	esac
done
: >"$tmp/ip.log"; : >"$tmp/nft.log"
stop_with_fault none
grep -Fq '"ok":true' "$tmp/stop-result"
[ ! -e "$state" ]
grep -Fxq 'delete table inet routepolicy' "$tmp/nft.log"
cp "$tmp/receipt" "$state"
: >"$tmp/ip.log"; : >"$tmp/nft.log"
if TEST_IP_RULE_DELETE_FAIL=1 TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" \
	PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" teardown >/dev/null 2>&1; then
	printf 'teardown unexpectedly succeeded while an owned rule remained\n' >&2; exit 1
fi
[ -f "$tmp/etc/routepolicy/state/applied" ] || {
	printf 'failed teardown discarded the ownership record needed for retry\n' >&2; exit 1
}
# iproute2 reports numeric tables and canonical hex, even for a padded
# receipt. A failed deletion must remain retryable with that exact receipt.
sed 's/=0x100$/=0x0100/' "$tmp/receipt" >"$state"
cp "$state" "$tmp/padded"
: >"$tmp/ip.log"; : >"$tmp/nft.log"
if TEST_IP_RULE_DELETE_FAIL=1 stop_with_fault none; then
	printf 'teardown ignored a retained rule with a padded receipt\n' >&2; exit 1
fi
grep -Fq 'ip rule' "$tmp/stop-result"
cmp "$state" "$tmp/padded"
grep -Fxq -- '-4 -N rule show' "$tmp/ip.log"
: >"$tmp/ip.log"; : >"$tmp/nft.log"
if TEST_IP_ROUTE_DELETE_FAIL=1 stop_with_fault none; then exit 1; fi
grep -Fq '"ok":false' "$tmp/stop-result"
cmp "$state" "$tmp/padded"
grep -Fxq -- '-4 route del blackhole default table 200 metric 32760' "$tmp/ip.log"
# Retry with the mark and blackhole already absent and just the unicast route left.
grep -Fxq 'failed -4 route del table 200 default via 198.18.0.1 dev usb0 metric 10' "$tmp/ip.log"
stop_with_fault none
[ "$(grep -c -- '-4 rule del ' "$tmp/ip.log")" = 1 ]
[ "$(grep -c -- '-4 route del blackhole ' "$tmp/ip.log")" = 1 ]
grep -Fxq -- '-4 route del table 200 default via 198.18.0.1 dev usb0 metric 10' "$tmp/ip.log"
grep -Fq '"ok":true' "$tmp/stop-result"
[ ! -e "$state" ]

printf 'apply route tests: passed\n'
