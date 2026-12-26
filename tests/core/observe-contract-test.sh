#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
OBSERVE="$ROOT/routepolicy/files/usr/libexec/routepolicy/observe"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-observe-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

cc -std=c99 -Wall -Wextra -Werror "$ROOT/routepolicy/src/observe-nft.c" -ljson-c -o "$tmp/observe-nft"
export ROUTEPOLICY_OBSERVE_NFT="$tmp/observe-nft"

mkdir -p "$tmp/bin" "$tmp/root/tmp/routepolicy/active" "$tmp/root/proc/sys/kernel/random"
for device in br-lan eth-test; do
	mkdir -p "$tmp/root/sys/class/net/$device/statistics"
	for counter in rx_bytes tx_bytes rx_packets tx_packets rx_errors tx_errors rx_dropped tx_dropped; do
		printf '%s\n' 0 >"$tmp/root/sys/class/net/$device/statistics/$counter"
	done
done
printf '%s\n' f0000000-0000-4000-8000-000000000001 >"$tmp/root/proc/sys/kernel/random/boot_id"
printf '%s\n' 7 >"$tmp/root/sys/class/net/br-lan/ifindex"
printf '%s\n' 8 >"$tmp/root/sys/class/net/eth-test/ifindex"
printf '%s\n' 18446744073709551615 >"$tmp/root/sys/class/net/br-lan/statistics/rx_bytes"
printf '%s\n' 9007199254740993 >"$tmp/root/sys/class/net/br-lan/statistics/tx_bytes"
printf '%s\n' malformed >"$tmp/root/sys/class/net/eth-test/statistics/tx_packets"
printf '%s\n' gen-42 >"$tmp/root/tmp/routepolicy/active/generation"
printf '%s\n' Example.COM sub.example.com >"$tmp/root/tmp/routepolicy/active/domain-policy.list"
printf '%s\n' default.example >"$tmp/root/tmp/routepolicy/active/domain-default.list"

export ROUTEPOLICY_FW4_FLAG="$tmp/bin/fw4-flag"
cat >"$ROUTEPOLICY_FW4_FLAG" <<'EOF'
#!/bin/sh
if [ -n "${TEST_LATE_PHASE:-}" ] && [ -f "$ROUTEPOLICY_ROOT/nft-read" ]; then
	printf '%s\n' rolling_back >"$TEST_LATE_PHASE"
fi
if [ -n "${TEST_CHANGE:-}" ]; then
	if [ -f "$ROUTEPOLICY_ROOT/first-read" ]; then
		if [ "$TEST_CHANGE" = nft ]; then echo 2; exit 0; fi
		echo new-generation >"$ROUTEPOLICY_ROOT/tmp/routepolicy/active/generation"
	else
		: >"$ROUTEPOLICY_ROOT/first-read"
	fi
fi
echo 1
EOF
chmod +x "$ROUTEPOLICY_FW4_FLAG"

cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
[ "${1:-}" = -q ] && shift
[ "${1:-}" = get ] || exit 1
case "$2" in
	routepolicy.main.lan_interface) echo lan ;;
	routepolicy.main.default_interface) echo wan ;;
	routepolicy.main.policy_interface) echo usbwan ;;
	routepolicy.main.source_accounting) echo "${TEST_SOURCE_ACCOUNTING:-1}" ;;
	*) exit 1 ;;
esac
EOF
cat >"$tmp/bin/ubus" <<'EOF'
#!/bin/sh
echo "$2" >>"$ROUTEPOLICY_ROOT/ubus-log"
case "$2" in
	network.interface.lan) echo '{"l3_device":"br-lan","up":true}' ;;
	network.interface.wan) if [ -f "$ROUTEPOLICY_ROOT/changed-device" ]; then echo '{"l3_device":"br-lan","up":true}'; exit 0; fi; echo '{"l3_device":"eth-test","up":true}' ;;
	network.interface.usbwan) [ "${TEST_BAD_DEVICE:-0}" = 1 ] && echo '{"l3_device":"..","up":true}' || echo '{"l3_device":"eth-test","up":true}' ;;
	*) echo '{}' ;;
esac
EOF
cat >"$tmp/bin/jsonfilter" <<'EOF'
#!/bin/sh
input=$(cat)
expr=${2:-}
case "$expr:$input" in
	'@.l3_device:'*'br-lan'*) echo br-lan ;;
	'@.l3_device:'*'eth-test'*) echo eth-test ;;
	'@.l3_device:'*'"l3_device":".."'*) echo .. ;;
	'@.up:'*'"up":true'*) echo true ;;
esac
EOF
cat >"$tmp/bin/nft" <<'EOF'
#!/bin/sh
[ "$1 $2 $3 $4 $5" = '-j list set inet routepolicy' ] || exit 1
: >"$ROUTEPOLICY_ROOT/nft-read"
case ${TEST_NFT:-ok} in
	roles) : >"$ROUTEPOLICY_ROOT/changed-device" ;;
	timeout) exec sleep 5 ;;
	too_many) python3 -c 'import json; print(json.dumps({"nftables":[{"set":{"name":"static_policy4","family":"inet","table":"routepolicy","type":"ipv4_addr","elem":["192.0.2.1"]*16385}}]}))'; exit 0 ;;
	wrong_type|wrong_table|wrong_family)
		family=inet table=routepolicy type=ipv4_addr
		case "$TEST_NFT" in wrong_type) type=ipv6_addr ;; wrong_table) table=other ;; wrong_family) family=ip ;; esac
		printf '{"nftables":[{"set":{"name":"static_policy4","family":"%s","table":"%s","type":"%s"}}]}\n' "$family" "$table" "$type"; exit 0 ;;
	failed) exit 2 ;;
	invalid) echo '{"nftables":'; exit 0 ;;
	oversized) head -c 4194305 /dev/zero; exit 0 ;;
	changed) echo new-generation >"$ROUTEPOLICY_ROOT/tmp/routepolicy/active/generation" ;;
esac
case "$6" in
	domain_policy4)
		printf '%s\n' '{"nftables":[{"set":{"name":"domain_policy4","family":"inet","table":"routepolicy","type":"ipv4_addr","size":1024,"timeout":3600,"elem":[{"elem":{"val":"9.9.9.9","expires":42}}]}}]}' ;;
	domain_default4)
		printf '%s\n' '{"nftables":[{"set":{"name":"domain_default4","family":"inet","table":"routepolicy","type":"ipv4_addr","size":1024,"elem":[]}}]}' ;;
	static_policy4)
		printf '%s\n' '{"nftables":[{"set":{"name":"static_policy4","family":"inet","table":"routepolicy","type":"ipv4_addr","elem":["192.0.2.1",{"prefix":{"addr":"8.8.8.0","len":24}},{"range":["192.0.2.2","192.0.2.7"]}]}}]}' ;;
	static_default4)
		printf '%s\n' '{"nftables":[{"set":{"name":"static_default4","family":"inet","table":"routepolicy","type":"ipv4_addr","elem":[{"elem":{"val":"1.1.1.1"}}]}}]}' ;;
	source_ingress4)
		printf '%s\n' '{"nftables":[{"set":{"name":"source_ingress4","family":"inet","table":"routepolicy","type":["ifname","ipv4_addr"],"size":3,"elem":[{"elem":{"val":{"concat":["br-lan","192.168.1.2"]},"timeout":600,"expires":599,"counter":{"packets":7,"bytes":9007199254740993}}},{"elem":{"val":{"concat":["br-lan","192.168.1.3"]},"timeout":600,"expires":598,"counter":{"packets":-9223372036854775808,"bytes":-1}}},{"elem":{"val":{"concat":["old@wan","198.51.100.9"]},"timeout":600,"expires":597,"counter":{"packets":99,"bytes":18446744073709551615}}}]}}]}' ;;
	source_egress4)
		printf '%s\n' '{"nftables":[{"set":{"name":"source_egress4","family":"inet","table":"routepolicy","type":["ifname","ipv4_addr"],"size":4096,"elem":[]}}]}' ;;
	*) exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/uci" "$tmp/bin/ubus" "$tmp/bin/jsonfilter" "$tmp/bin/nft"

run_observe() {
	PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
		ROUTEPOLICY_SYS_CLASS_NET="$tmp/root/sys/class/net" ROUTEPOLICY_OUTPUT=json "$OBSERVE" "$@"
}

phase_dir="$tmp/root/etc/routepolicy/state/init-transaction/current"
mkdir -p "$phase_dir"
printf "%s\n" prepared >"$phase_dir/phase"
mkdir "$tmp/root/tmp/routepolicy/apply.lock"
if run_observe interfaces >"$tmp/apply-locked.json" 2>/dev/null; then
	printf '%s\n' 'observe unexpectedly read a catalog during apply transaction' >&2
	exit 1
fi
grep -Fq '"ok":false' "$tmp/apply-locked.json"
rmdir "$tmp/root/tmp/routepolicy/apply.lock"

run_observe interfaces >"$tmp/interfaces.json"
# Each of the two role snapshots must read one consistent reply per logical interface.
[ "$(wc -l <"$tmp/root/ubus-log")" -eq 6 ]
: >"$tmp/root/ubus-log"
cat >"$tmp/bin/sed" <<'EOF'
#!/bin/sh
echo 1 >>"$ROUTEPOLICY_ROOT/sed-log"
exec "$TEST_SED" "$@"
EOF
export TEST_SED
TEST_SED=$(command -v sed)
chmod +x "$tmp/bin/sed"
catalog="$tmp/root/tmp/routepolicy/active/domain-policy.list"
cp "$catalog" "$tmp/original"
printf '%s\n' 'bad"domain.example' 'evil\name.example' >>"$catalog"
awk 'BEGIN { for (i=1;i<=16383;i++) print "site" i ".example" }' >>"$catalog"
run_observe export domain_policy domain >"$tmp/domains.json"
python3 - "$tmp/domains.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
assert data["truncated"] and len(data["items"]) == 16384
assert data["items"][0] == {"domain": "Example.COM", "target": "policy"}
assert data["items"][-1]["domain"] == "site16382.example"
PY
[ ! -s "$tmp/root/ubus-log" ]
[ ! -s "$tmp/root/sed-log" ] || [ "$(wc -l <"$tmp/root/sed-log")" -lt 20 ]
mv "$tmp/original" "$catalog"
rm "$tmp/bin/sed"
TEST_SOURCE_ACCOUNTING=0 run_observe export source_ingress4 bytes >"$tmp/disabled.json"
grep -Fq '"enabled":false,"devices":["br-lan","eth-test"],"items":[]' "$tmp/disabled.json"
[ ! -e "$tmp/root/nft-read" ]
grep -Fq '"generation":"gen-42"' "$tmp/interfaces.json"
grep -Fq '"boot_id":"f0000000-0000-4000-8000-000000000001"' "$tmp/interfaces.json"
lan='"device":"br-lan","ifindex":"7","roles":[{"role":"lan","interface":"lan","online":true}]'
shared='"device":"eth-test","ifindex":"8","roles":[{"role":"default","interface":"wan","online":true},{"role":"policy","interface":"usbwan","online":true}]'
grep -Fq "$lan" "$tmp/interfaces.json"
grep -Fq '"rx_bytes":"18446744073709551615"' "$tmp/interfaces.json"
grep -Fq '"tx_bytes":"9007199254740993"' "$tmp/interfaces.json"
grep -Fq "$shared,\"online\":true,\"available\":false" "$tmp/interfaces.json"
grep -Fq '"tx_packets":null' "$tmp/interfaces.json"
printf '%s\n' 18446744073709551616 >"$tmp/root/sys/class/net/br-lan/statistics/rx_bytes"
run_observe interfaces >"$tmp/interfaces-u64-overflow.json"
grep -Fq "$lan,\"online\":true,\"available\":false" "$tmp/interfaces-u64-overflow.json"
grep -Fq '"rx_bytes":null' "$tmp/interfaces-u64-overflow.json"
printf '%s\n' 18446744073709551615 >"$tmp/root/sys/class/net/br-lan/statistics/rx_bytes"
TEST_BAD_DEVICE=1 run_observe interfaces >"$tmp/interfaces-bad-device.json"
grep -Fq '"unavailable_roles":["policy"]' "$tmp/interfaces-bad-device.json"
! grep -Fq '"device":".."' "$tmp/interfaces-bad-device.json"

run_observe sets >"$tmp/sets.json"
grep -Fq '"source_accounting":true' "$tmp/sets.json"
grep -Fq '"dataset":"source_ingress4","name":"source_ingress4","enabled":true,"available":true,"count":3,"capacity":3,"saturated":true' "$tmp/sets.json"
grep -Fq '"dataset":"domain_policy","name":"domain_policy","enabled":true,"available":true,"count":2' "$tmp/sets.json"

run_observe export dynamic_policy4 address >"$tmp/dynamic.json"
grep -Fq '"address":"9.9.9.9","permanent":false,"timeout":"3600","expires":"42"' "$tmp/dynamic.json" || { cat "$tmp/dynamic.json" >&2; exit 1; }
run_observe export static_policy4 address >"$tmp/static.json"
grep -Fq '"address":"8.8.8.0/24","permanent":true,"timeout":null,"expires":null' "$tmp/static.json"
grep -Fq '"address":"192.0.2.1"' "$tmp/static.json"
grep -Fq '"address":"192.0.2.2-192.0.2.7"' "$tmp/static.json"
for failure in failed invalid oversized timeout too_many wrong_type wrong_table wrong_family changed; do
	if TEST_NFT=$failure run_observe export static_policy4 address >"$tmp/failure.json"; then exit 1; fi
	grep -Fq '"ok":false' "$tmp/failure.json"
done
if TEST_NFT=roles run_observe export static_policy4 address >"$tmp/role-change.json"; then exit 1; fi
grep -Fq '"ok":false' "$tmp/role-change.json"
rm "$tmp/root/changed-device" "$tmp/root/nft-read"
if TEST_LATE_PHASE="$phase_dir/phase" run_observe export static_policy4 address >"$tmp/rollback.json"; then exit 1; fi
grep -Fq '"ok":false' "$tmp/rollback.json"
printf '%s\n' prepared >"$phase_dir/phase"
TEST_NFT=failed run_observe sets >"$tmp/failed-summary.json"
grep -Fq '"name":"static_policy4","enabled":true,"available":false' "$tmp/failed-summary.json"
run_observe export source_ingress4 bytes >"$tmp/source.json"
grep -Fq '"packets":"9223372036854775808","bytes":"18446744073709551615"' "$tmp/source.json"
grep -Fq '"bytes":"9007199254740993"' "$tmp/source.json"
if grep -Fq 'old@wan' "$tmp/source.json" || grep -Fq '198.51.100.9' "$tmp/source.json"; then
	printf '%s\n' 'source query without a device leaked an element from a formerly managed device' >&2
	exit 1
fi
[ "$(grep -bo '192.168.1.[23]' "$tmp/source.json" | sed -n '1p' | cut -d: -f2)" = '192.168.1.3' ] || {
	printf '%s\n' 'source byte sorting did not preserve unsigned decimal order' >&2; exit 1;
}

if run_observe export 'source_ingress4;reboot' bytes >/dev/null 2>&1; then
	printf '%s\n' 'unknown dataset unexpectedly reached nft' >&2
	exit 1
fi

# Both catalogs share one generation. A reply is usable only after its trailer.
active="$tmp/root/tmp/routepolicy/active"
printf '%s\n' gen-42 >"$active/generation"
run_observe domain-check >"$tmp/domain-check.txt"
printf 'H\t1\tgen-42\t1\nP\t2\t28\nExample.COM\nsub.example.com\nD\t1\t16\ndefault.example\nT\t1\n' >"$tmp/expected"
cmp "$tmp/expected" "$tmp/domain-check.txt"
# An apply can publish B between reads and restore A before the final
# generation check. Hold nft steady and change the directory during D.
real_head=$(command -v head)
export real_head
mkdir "$tmp/root/tmp/routepolicy/next"
printf '%s\n' gen-next >"$tmp/root/tmp/routepolicy/next/generation"
: >"$tmp/root/tmp/routepolicy/next/domain-policy.list"
printf '%s\n' video.example.com >"$tmp/root/tmp/routepolicy/next/domain-default.list"
cat >"$tmp/bin/head" <<'EOF'
#!/bin/sh
set -eu
path=${3:-}
run=$ROUTEPOLICY_ROOT/tmp/routepolicy
case ${path##*/} in
	domain-default.list)
		if [ ! -d "$run/original" ]; then
			mv "$run/active" "$run/original"
			mv "$run/next" "$run/active"
		else
			"$real_head" "$@"
			mv "$run/active" "$run/next"
			mv "$run/original" "$run/active"
			: >"$run/restored"
			exit 0
		fi ;;
esac
exec "$real_head" "$@"
EOF
chmod +x "$tmp/bin/head"
run_observe domain-check >"$tmp/during-rollback.txt"
[ -f "$tmp/root/tmp/routepolicy/restored" ]
cmp "$tmp/expected" "$tmp/during-rollback.txt"
rm "$tmp/bin/head"
if run_observe domain-check example.com >/dev/null 2>&1; then exit 1; fi
awk 'BEGIN { for (i=1; i<=20000; i++) printf "h%05d.example.com\n", i; print "zz-tail.example" }' >"$catalog"
run_observe domain-check >"$tmp/domain-large.txt"
# Exercise the actual byte/row framing with the rpcd consumer below.
: >"$active/domain-default.list"
run_observe domain-check >"$tmp/domain-empty.txt"
expect_catalog_failure() {
	if run_observe domain-check >"$tmp/domain-failure.txt" 2>/dev/null; then exit 1; fi
	if grep -Fxq "$(printf 'T\t1')" "$tmp/domain-failure.txt"; then exit 1; fi
}
awk 'BEGIN { for (i=1; i<=111072; i++) print "a.example" }' >"$active/domain-default.list"
expect_catalog_failure
grep -Fxq limit "$tmp/domain-failure.txt"
# Counting the second catalog must stop at the remaining byte budget plus
# one, even when a much larger file is present. Record actual bytes read.
real_wc=$(command -v wc)
export real_wc
cat >"$tmp/bin/wc" <<'EOF'
#!/bin/sh
if [ "$1" = -lc ]; then
	totals=$("$real_wc" -lc) || exit 1
	printf '%s\n' "$totals" >>"$ROUTEPOLICY_ROOT/counted"
	printf '%s\n' "$totals"
else
	exec "$real_wc" "$@"
fi
EOF
chmod +x "$tmp/bin/wc"
head -c 5000000 /dev/zero >"$active/domain-default.list"
expect_catalog_failure
grep -Fxq limit "$tmp/domain-failure.txt"
[ "$(awk '{n+=$2} END {print n}' "$tmp/root/counted")" = 4194305 ]
rm "$tmp/bin/wc"
printf '%s\n' default.example >"$active/domain-default.list"
mkdir "$tmp/root/tmp/routepolicy/apply.lock"
expect_catalog_failure
rmdir "$tmp/root/tmp/routepolicy/apply.lock"
: >"$active/generation"
expect_catalog_failure
for invalid in 'gen-42\nextra\n' 'gen-42\n\n' 'gen-42' 'gen-42\000\n'; do
	printf '%b' "$invalid" >"$active/generation"
	expect_catalog_failure
done
head -c 65536 /dev/zero >"$active/generation"
expect_catalog_failure
printf '%s\n' gen-42 >"$active/generation"
for change in catalog nft; do
	rm -f "$tmp/root/first-read"
	TEST_CHANGE=$change expect_catalog_failure
	printf '%s\n' gen-42 >"$active/generation"
done
rm "$active/domain-default.list"
expect_catalog_failure
ln -s "$catalog" "$active/domain-default.list"
expect_catalog_failure
rm "$active/domain-default.list" && mkdir "$active/domain-default.list"
expect_catalog_failure
rmdir "$active/domain-default.list"
printf '%s\n' Example.COM sub.example.com >"$catalog"
printf '%s\n' default.example >"$active/domain-default.list"

node "$ROOT/tests/luci/rpcd-contract-test.js" "$tmp"
printf 'observe contract tests: passed\n'
