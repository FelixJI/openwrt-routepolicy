#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
LIBEXEC="${TEST_SMARTDNS_LIBEXEC:-$ROOT/routepolicy/files/usr/libexec/routepolicy}"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-smartdns-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/etc/config" "$tmp/etc/init.d" "$tmp/etc/smartdns/conf.d" \
	"$tmp/etc/routepolicy/user.d" "$tmp/etc/routepolicy/managed.d/current" \
	"$tmp/etc/routepolicy/managed.d/previous"
: >"$tmp/etc/config/routepolicy"

cat >"$tmp/etc/init.d/smartdns" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_SMARTDNS_LOG"
mkdir -p "$ROUTEPOLICY_ROOT/var/etc/smartdns"
if [ -f "$ROUTEPOLICY_ROOT/etc/smartdns/conf.d/90-routepolicy.conf" ] || [ "${TEST_KEEP_LOADED:-0}" = 1 ]; then
	printf '%s\n' 'conf-file /etc/smartdns/conf.d/90-routepolicy.conf' >"$ROUTEPOLICY_ROOT/var/etc/smartdns/smartdns.conf"
else
	: >"$ROUTEPOLICY_ROOT/var/etc/smartdns/smartdns.conf"
fi
if [ "${TEST_ADD_REGISTRATION:-0}" = 1 ]; then
	uci add_list smartdns.main.conf_files=/etc/admin.conf || exit 1
	uci commit smartdns || exit 1
fi
[ "${TEST_SMARTDNS_RELOAD_FAIL:-0}" != 1 ]
EOF
chmod +x "$tmp/etc/init.d/smartdns"

log="$tmp/smartdns.log"
: >"$log"; : >"$tmp/ip.log"; : >"$tmp/nft.log"; : >"$tmp/uci.log"
printf '%s\n' 'old fragment' >"$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
if TEST_SMARTDNS_ENABLED=0 TEST_SMARTDNS_LOG="$log" TEST_UCI_LOG="$tmp/uci.log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" >/dev/null 2>&1; then exit 1; fi
grep -Fxq "old fragment" "$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
rm "$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
TEST_SMARTDNS_LOG="$log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" >/dev/null
TEST_SMARTDNS_ENABLED=0 TEST_SMARTDNS_LOG="$log" TEST_UCI_LOG="$tmp/uci.log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" >/dev/null
[ ! -e "$tmp/etc/smartdns/conf.d/90-routepolicy.conf" ]
grep -Fxq reload "$log"
grep -Fq 'del_list smartdns.main.conf_files=/etc/smartdns/conf.d/90-routepolicy.conf' "$tmp/uci.log"

: >"$log"; : >"$tmp/ip.log"; : >"$tmp/nft.log"
TEST_SMARTDNS_LOG="$log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" >/dev/null
TEST_SMARTDNS_POLICY_GROUP=changed TEST_SMARTDNS_LOG="$log" TEST_UCI_LOG="$tmp/uci.log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" teardown >/dev/null
[ ! -e "$tmp/etc/smartdns/conf.d/90-routepolicy.conf" ]
grep -Fxq reload "$log"

: >"$log"; : >"$tmp/ip.log"; : >"$tmp/nft.log"
TEST_SMARTDNS_LOG="$log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" >/dev/null
cp "$tmp/etc/smartdns/conf.d/90-routepolicy.conf" "$tmp/fragment-before"
if TEST_SMARTDNS_RELOAD_FAIL=1 TEST_SMARTDNS_LOG="$log" TEST_UCI_LOG="$tmp/uci.log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" teardown >/dev/null 2>&1; then
	printf 'teardown ignored native reload failure\n' >&2; exit 1
fi
cmp "$tmp/fragment-before" "$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
grep -Fxq reload "$log"

# A failed reload must not replay an older package over a concurrent
# change to the registration. A retry after reconciling retains the edit.
registration="$tmp/tmp/routepolicy/mock-registration"
grep -Fxq /etc/smartdns/conf.d/90-routepolicy.conf "$registration"
cp "$tmp/etc/routepolicy/state/applied" "$tmp/pre-conflict"
: >"$tmp/uci.log"
if TEST_ADD_REGISTRATION=1 TEST_SMARTDNS_RELOAD_FAIL=1 TEST_SMARTDNS_LOG="$log" TEST_UCI_LOG="$tmp/uci.log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" teardown >"$tmp/reload-failed" 2>&1; then exit 1; fi
grep -Fq '登记未确认恢复' "$tmp/reload-failed"
cmp "$tmp/pre-conflict" "$tmp/etc/routepolicy/state/applied"
cmp "$tmp/fragment-before" "$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
[ "$(cat "$registration")" = /etc/admin.conf ]
if grep -Fq 'import smartdns' "$tmp/uci.log"; then exit 1; fi
TEST_SMARTDNS_LOG="$log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" >/dev/null
grep -Fxq /etc/smartdns/conf.d/90-routepolicy.conf "$registration"
grep -Fxq /etc/admin.conf "$registration"

# Kill both apply and its teardown subshell immediately after the rename.
# A retry with a missing live fragment still owes deregistration and reload.
mkdir "$tmp/stop"
cat >"$tmp/stop/uci" <<'EOF'
#!/bin/sh
case "$*" in
	"-q get $ROUTEPOLICY_ROOT/etc/config/routepolicy.main.enabled") echo 0; exit 0 ;;
esac
exec "$TEST_UCI" "$@"
EOF
cat >"$tmp/stop/mv" <<'EOF'
#!/bin/sh
"$TEST_MV" "$@" || exit 1
case "$*" in
	*90-routepolicy.conf.teardown*)
		if [ -f "$ROUTEPOLICY_ROOT/interrupt" ]; then
			rm "$ROUTEPOLICY_ROOT/interrupt"
			kill -KILL "$PPID" "$(cat "$ROUTEPOLICY_ROOT/stop-pid")"
		fi ;;
esac
EOF
cat >"$tmp/stop/ip" <<'EOF'
#!/bin/sh
case "${TEST_STOP_CONFLICT:-}:$*" in
	route:'-4 route show table 200') echo '198.51.100.0/24 dev foreign proto static metric 77' ;;
	device:'-4 route show table 200') echo '198.51.100.0/24 dev foreign scope link src 198.51.100.1 metric 10' ;;
	prefix:'-4 route show table 200')
		dev=$(sed -n 's/^policy_device=//p' "$ROUTEPOLICY_ROOT/etc/routepolicy/state/applied")
		echo "198.51.100.0/24 dev $dev scope link src 198.51.100.1 metric 10" ;;
	global:'-4 route show table 200'|link:'-4 route show table 200')
		dev=$(sed -n 's/^policy_device=//p' "$ROUTEPOLICY_ROOT/etc/routepolicy/state/applied")
		case "$TEST_STOP_CONFLICT" in
			global) echo "default dev $dev metric 10" ;;
			link) echo "default via 192.0.2.1 dev $dev scope link metric 10" ;;
		esac
		exit 0 ;;
	source:'-4 route show table 200')
		receipt="$ROUTEPOLICY_ROOT/etc/routepolicy/state/applied"
		dev=$(sed -n 's/^policy_device=//p' "$receipt")
		cidr=$(sed -n 's/^policy_cidr=//p' "$receipt")
		echo "$cidr dev $dev scope link src 198.51.100.1 metric 10"
		exit 0 ;;
	rule:'-4 -N rule show') echo '12001: from all fwmark 0x200/0x200 lookup 200' ;;
	unmasked:'-4 -N rule show') echo '12000: from all fwmark 0x100 lookup 200'; exit 0 ;;
esac
exec "$TEST_IP" "$@"
EOF
chmod +x "$tmp/stop/uci" "$tmp/stop/mv" "$tmp/stop/ip"
stop_dns() {
	TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" \
	TEST_MV=$(command -v mv) TEST_UCI="$ROOT/tests/core/stubs/uci" TEST_IP="$ROOT/tests/core/stubs/ip" TEST_SMARTDNS_LOG="$log" \
		PATH="$tmp/stop:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		sh -c 'echo "$$" >"$ROUTEPOLICY_ROOT/stop-pid"; exec "$ROUTEPOLICY_LIBEXEC/apply" reapply 0' >"$tmp/stop-result" 2>&1
}
fragment="$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
receipt="$tmp/etc/routepolicy/state/applied"
generated="$tmp/var/etc/smartdns/smartdns.conf"
cp "$receipt" "$tmp/before-kill"
# A valid receipt does not own foreign additions. Refuse before changing DNS,
# withdrawing a rule or retiring the receipt, even without device binding.
cp "$registration" "$tmp/before-registration"
for conflict in route device prefix source global link rule unmasked; do
	: >"$log"; : >"$tmp/ip.log"; : >"$tmp/nft.log"
	if TEST_STOP_CONFLICT=$conflict ROUTEPOLICY_OUTPUT=json stop_dns; then
		printf 'teardown accepted foreign %s\n' "$conflict" >&2; exit 1
	fi
	grep -Fq '"ok":false' "$tmp/stop-result"
	grep -Fq '归属' "$tmp/stop-result"
	if grep -Eq ' (add|del|replace|flush) |^-f |^delete ' "$tmp/ip.log" "$tmp/nft.log"; then exit 1; fi
	cmp "$tmp/before-kill" "$receipt"
	cmp "$tmp/before-registration" "$registration"
	cmp "$tmp/fragment-before" "$fragment"
	[ ! -s "$log" ]
done
: >"$log"; touch "$tmp/interrupt"
if stop_dns; then exit 1; fi
[ ! -e "$tmp/interrupt" ] && [ ! -e "$fragment" ] && [ ! -s "$log" ] || exit 1
cmp "$tmp/before-kill" "$receipt"
grep -Fxq /etc/smartdns/conf.d/90-routepolicy.conf "$registration"
grep -Fq 90-routepolicy.conf "$generated"
set -- "$fragment".teardown*
[ "$#" = 1 ] && cmp "$tmp/fragment-before" "$1" || exit 1
printf 'admin change\n' >>"$1"
if stop_dns; then echo 'retired receipt with disputed teardown backup' >&2; exit 1; fi
cmp "$tmp/before-kill" "$receipt"
grep -Fxq 'admin change' "$1"
[ ! -s "$log" ]
cp "$tmp/fragment-before" "$1"
mv "$1" "$tmp/held"
if stop_dns; then echo 'retired receipt while registration was still live' >&2; exit 1; fi
cmp "$tmp/before-kill" "$receipt"
mv "$tmp/held" "$1"
if TEST_SMARTDNS_RELOAD_FAIL=1 stop_dns; then exit 1; fi
cmp "$tmp/before-kill" "$receipt"
grep -Fxq reload "$log"
if TEST_KEEP_LOADED=1 stop_dns; then echo 'retired receipt while fragment was still loaded' >&2; exit 1; fi
cmp "$tmp/before-kill" "$receipt"
cmp "$tmp/fragment-before" "$1"
grep -Fq 90-routepolicy.conf "$generated"
: >"$log"
stop_dns
grep -Fxq reload "$log"
[ "$(cat "$registration")" = /etc/admin.conf ]
[ ! -s "$generated" ] && [ ! -e "$fragment" ] && [ ! -e "$1" ] && [ ! -e "$receipt" ] || exit 1
TEST_SMARTDNS_LOG="$log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" >/dev/null

cp "$tmp/etc/routepolicy/state/applied" "$tmp/receipt-good"
for corruption in duplicate missing-content absent-with-content unknown-key duplicate-schema bad-table bad-mark bad-bootstrap bad-token legacy; do
	cp "$tmp/receipt-good" "$tmp/etc/routepolicy/state/applied"
	case "$corruption" in
		duplicate) printf 'smartdns90_present=1\n' >>"$tmp/etc/routepolicy/state/applied" ;;
		missing-content) sed '/^smartdns90:/d' "$tmp/receipt-good" >"$tmp/etc/routepolicy/state/applied" ;;
		absent-with-content) sed 's/^smartdns90_present=1$/smartdns90_present=0/' "$tmp/receipt-good" >"$tmp/etc/routepolicy/state/applied" ;;
		unknown-key) printf 'smartdns90_unknown=1\n' >>"$tmp/etc/routepolicy/state/applied" ;;
		duplicate-schema) printf 'schema=1\n' >>"$tmp/etc/routepolicy/state/applied" ;;
		bad-table) sed 's/^route_table=.*/route_table=999/' "$tmp/receipt-good" >"$tmp/etc/routepolicy/state/applied" ;;
		bad-mark) sed 's/^mark=.*/mark=0x3/' "$tmp/receipt-good" >"$tmp/etc/routepolicy/state/applied" ;;
		bad-bootstrap) sed 's/^source_bootstrap=.*/source_bootstrap=invalid/' "$tmp/receipt-good" >"$tmp/etc/routepolicy/state/applied" ;;
		bad-token) sed 's/^init_generation=.*/init_generation=invalid/' "$tmp/receipt-good" >"$tmp/etc/routepolicy/state/applied" ;;
		legacy) sed '/^smartdns90/d' "$tmp/receipt-good" >"$tmp/etc/routepolicy/state/applied" ;;
	esac
	if TEST_SMARTDNS_LOG="$log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" teardown >/dev/null 2>&1; then
		printf 'teardown accepted malformed or unproven fragment receipt: %s\n' "$corruption" >&2; exit 1
	fi
	cmp "$tmp/fragment-before" "$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
done
cp "$tmp/receipt-good" "$tmp/etc/routepolicy/state/applied"

# Older same-boot initialization receipts may use their confirmed exact content.
token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
record="$tmp/etc/routepolicy/state/init-transaction/confirmed/$token"
mkdir -p "$record/origin"
printf '%s\n' "$token" >"$record/token"; printf 'confirmed\n' >"$record/phase"
sed -n 's/^boot_id=//p' "$tmp/receipt-good" >"$record/boot-id"
printf '%s\n' "$token" >"$tmp/etc/routepolicy/state/init-transaction/active"
cp "$tmp/fragment-before" "$record/origin/dns90-new"
sed -e '/^smartdns90/d' -e "s/^init_generation=.*/init_generation=$token/" "$tmp/receipt-good" >"$tmp/etc/routepolicy/state/applied"
TEST_SMARTDNS_POLICY_GROUP=changed TEST_SMARTDNS_LOG="$log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" teardown >/dev/null
[ ! -e "$tmp/etc/smartdns/conf.d/90-routepolicy.conf" ]
[ "$(cat "$registration")" = /etc/admin.conf ]

printf '%s\n' 'must survive' >"$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
if TEST_SMARTDNS_RELOAD_FAIL=1 TEST_SMARTDNS_LOG="$log" TEST_UCI_LOG="$tmp/uci.log" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" PATH="$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/apply" teardown >/dev/null 2>&1; then
	printf '%s\n' 'teardown unexpectedly succeeded after SmartDNS reload failure' >&2
	exit 1
fi
grep -Fxq 'must survive' "$tmp/etc/smartdns/conf.d/90-routepolicy.conf"

printf '%s\n' 'SmartDNS lifecycle tests: passed'
