#!/bin/sh
# One verification context reuses committed exports, then detects every later change.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
[ -n "${TEST_UCI_SDK_ROOT:-}" ] || { printf 'native verification context: skipped (provide official TEST_UCI_SDK_ROOT)\n'; exit 0; }
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-init-verify.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
export ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy"
LIBEXEC=$ROUTEPOLICY_LIBEXEC
sed '/^operation=/,$d' "$LIBEXEC/init-transaction" >"$tmp/functions"
if [ "${1:-}" != --measure ]; then VERIFY_EXPORT_DIR=/untrusted-caller-context; export VERIFY_EXPORT_DIR; fi
. "$tmp/functions"
[ -z "${VERIFY_EXPORT_DIR:-}" ] || { printf 'caller supplied a verification cache\n' >&2; exit 1; }
mkdir -p "$RP_ROOT/etc/config" "$WAL" "$RP_RUN_DIR" "$tmp/external"
printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' >"$WAL/token"
for package in $PACKAGES; do printf "config test 'main'\n" >"$RP_ROOT/etc/config/$package"; done
printf "config interface 'lan'\n\tlist ipaddr '192.0.2.1/24'\n\tlist ipaddr '192.0.2.2/24'\n\toption proto 'static'\n" >"$RP_ROOT/etc/config/network"
printf "config dnsmasq\n\toption port '0'\n" >"$RP_ROOT/etc/config/dhcp"
n=0; while [ "$n" -lt 150 ]; do n=$((n+1)); printf "\toption k%s 'v%s'\n" "$n" "$n" >>"$RP_ROOT/etc/config/network"; done
native_uci() {
	printf '%s\n' "$*" >>"$tmp/uci-calls"
	"$TEST_UCI_SDK_ROOT/lib/ld-musl-x86_64.so.1" --library-path "$TEST_UCI_SDK_ROOT/lib:$TEST_UCI_SDK_ROOT/usr/lib" "$TEST_UCI_SDK_ROOT/sbin/uci" -c "$RP_ROOT/etc/config" -t "$tmp/external" "$@"
}
uci() { native_uci "$@"; }
uci_layout
printf 'list\tnetwork.lan.ipaddr\t192.0.2.1/24|192.0.2.2/24\nset\tnetwork.lan.proto\tstatic\ndelete\tnetwork.lan.missing\t-\nset\tdhcp.@dnsmasq[0].port\t0\nset\tfirewall.main\ttest\n' >"$WAL/candidate"
n=0; while [ "$n" -lt 150 ]; do n=$((n+1)); printf 'set\tnetwork.lan.k%s\tv%s\n' "$n" "$n" >>"$WAL/candidate"; done
printf 'required\t0\n' >"$WAL/link-plan"
topology() {
	[ "$1" = verify ] || return 1
	printf called >"$tmp/runtime-verified"
	case "${mode:-clean}" in
		change) uci set network.lan.unknown=external && uci commit network ;;
		pending) uci set network.lan.unknown=pending ;;
	esac
}
# Sourcing the helpers skips the dispatcher. Match apply's runtime check,
# including its native UCI snapshot gate in no_pending().
verify_apply() { operation=apply verify_runtime; }
: >"$tmp/uci-calls"
verify_apply
[ -f "$tmp/runtime-verified" ]
if [ "${1:-}" = --measure ]; then printf 'verification exports: %s\n' "$(grep -c ' export rp_' "$tmp/uci-calls")"; exit 0; fi
[ "$(grep -c ' export rp_' "$tmp/uci-calls")" = 10 ] || { printf 'verification repeatedly exported packages instead of one context\n' >&2; exit 1; }
[ -z "${VERIFY_EXPORT_DIR:-}" ]
[ -z "$(find "$RP_RUN_DIR" -name 'init-verify.*' -print)" ]
for mode in change pending; do
	if verify_apply; then printf 'verification accepted concurrent %s\n' "$mode" >&2; exit 1; fi
	uci revert network || true
	uci -q delete network.lan.unknown || true; uci commit network
done
mode=clean
cp "$RP_ROOT/etc/config/network" "$tmp/network.good"
for mismatch in scalar list-order missing numeric section; do
	cp "$tmp/network.good" "$RP_ROOT/etc/config/network"
	case "$mismatch" in
		scalar) uci delete network.lan.ipaddr; uci set 'network.lan.ipaddr=192.0.2.1/24 192.0.2.2/24' ;;
		list-order) uci delete network.lan.ipaddr; uci add_list network.lan.ipaddr=192.0.2.2/24; uci add_list network.lan.ipaddr=192.0.2.1/24 ;;
		missing) uci set network.lan.missing=external ;;
		numeric) uci set network.lan.k150=001; sed -i 's/k150	v150$/k150	1/' "$WAL/candidate" ;;
		section) uci set firewall.main=external; uci commit firewall ;;
	esac
	uci commit network
	rm -f "$tmp/runtime-verified"
	if verify_apply; then printf 'verification accepted %s mismatch\n' "$mismatch" >&2; exit 1; fi
	[ ! -e "$tmp/runtime-verified" ]
	case "$mismatch" in
		numeric) key=network.lan.k150; sed -i 's/k150	1$/k150	v150/' "$WAL/candidate" ;;
		section) key=firewall.main; uci set firewall.main=test; uci commit firewall ;;
		missing) key=network.lan.missing ;;
		*) key=network.lan.ipaddr ;;
	esac
	grep -Fxq "prepared candidate differs: $key" "$WAL/verify-error"
done
cp "$tmp/network.good" "$RP_ROOT/etc/config/network"
verify_apply
printf '%s\n' 'native verification context: passed (10 exports, full runtime verifier called, committed alias, missing/type/list order/anonymous fields, concurrent unknown field/pending, no cross-call cache)'
# Losing the final newline must not hide a changed last field.
cp "$WAL/candidate" "$tmp/complete"
sed '$d' "$tmp/complete" >"$WAL/candidate"
printf 'set\tnetwork.lan.k150\tdifferent' >>"$WAL/candidate"
if verify_apply; then echo 'ignored changed unterminated final field' >&2; exit 1; fi
cp "$tmp/complete" "$WAL/candidate"

# A prepared baseline has to describe the same typed data as a tokenless
# preview. Exercise real libuci, including mixed named/anonymous indexes.
prepare_snapshot() { operation=prepare snapshot "$@"; }
cat >>"$RP_ROOT/etc/config/network" <<'EOF'
config device 'first'
	option name 'dev0'
	option description 'ignored
config device
	option name '\''not a device'\''
end'
config device
	option name 'in'\''side'
	list ports 'a space'
	list ports 'x\y'
	option empty ''
config device 'last'
	option name 'dev2'
EOF
cat >"$tmp/plan" <<'EOF'
set	network.@device[1].name	new
set	network.first.name	new
set	dhcp.@dnsmasq[0].port	53
set	network.@device[0].name	new
set	network.@device[1]	device
list	network.@device[1].ports	a|b
delete	network.@device[1].empty	-
set	network.last	device
set	firewall.missing	rule
delete	network.@device[2].missing	-
set	network.@device[2].name	new
EOF
cat >"$tmp/expected" <<'EOF'
network.@device[1].name	scalar	in'side
network.first.name	scalar	dev0
dhcp.@dnsmasq[0].port	scalar	0
network.@device[0].name	scalar	dev0
network.@device[1]	scalar	device
network.@device[1].ports	list	a space|x\y
network.@device[1].empty	0	-
network.last	scalar	device
firewall.missing	0	-
network.@device[2].missing	0	-
network.@device[2].name	scalar	dev2
EOF
prepare_snapshot "$tmp/plan" >"$tmp/current"
diff -u "$tmp/expected" "$tmp/current"
# The same CLI reads the real committed section and list, not a cached export.
uci set network.last.name=external
if prepare_snapshot "$tmp/plan" >"$tmp/current"; then echo 'accepted pending input' >&2; exit 1; fi
uci commit network
prepare_snapshot "$tmp/plan" >"$tmp/current"
grep -Fxq "$(printf 'network.@device[2].name\tscalar\texternal')" "$tmp/current"
trailing=$(printf '192.0.2.1\n.')
for field in "a|b" "$(printf 'a\tb')" "$(printf 'a\nb')" "${trailing%.}"; do
	uci set "network.last.name=$field"
	uci commit network
	if prepare_snapshot "$tmp/plan" >"$tmp/current"; then echo 'accepted an ambiguous value' >&2; exit 1; fi
done
cp "$tmp/network.good" "$RP_ROOT/etc/config/network"
(
	# Change an unmanaged field after libuci has read this very package.
	uci() {
		native_uci "$@" || return $?
		case "$*" in
			*" export rp_"*"_network")
				[ ! -f "$tmp/injected" ] || return 0
				native_uci set network.lan.unknown=external && native_uci commit network &&
					: >"$tmp/injected" ;;
		esac
	}
	if prepare_snapshot "$WAL/candidate" >"$tmp/current"; then echo 'mixed read accepted' >&2; exit 1; fi
	test -f "$tmp/injected"
	test ! -s "$tmp/current"
)
cp "$tmp/network.good" "$RP_ROOT/etc/config/network"
mv "$RP_ROOT/etc/config/firewall" "$tmp/firewall"
if prepare_snapshot "$WAL/candidate" >"$tmp/current"; then echo 'missing package accepted' >&2; exit 1; fi
test ! -s "$tmp/current"
# The single-field write/restore path must wait for a readable package,
# including a named section or option that is usually absent.
for state in missing malformed; do
	if [ "$state" = malformed ]; then
		printf "config rule 'rp_init_dns'\n\toption name 'unterminated\n" >"$RP_ROOT/etc/config/firewall"
	fi
	for key in firewall.rp_init_dns firewall.rp_init_dns.name; do
		if read_current "$key"; then exit 1; else [ "$?" = 2 ]; fi
	done
done
mv "$tmp/firewall" "$RP_ROOT/etc/config/firewall"
if read_current firewall.rp_init_dns; then exit 1; else [ "$?" = 1 ]; fi
read_current firewall.main
[ "$FIELD_TYPE:$FIELD_VALUE" = scalar:test ]
read_current 'dhcp.@dnsmasq[0].port'
[ "$FIELD_TYPE:$FIELD_VALUE" = scalar:0 ]
read_current network.lan.ipaddr
[ "$FIELD_TYPE:$FIELD_VALUE" = 'list:192.0.2.1/24|192.0.2.2/24' ]
: >"$tmp/uci-calls"
prepare_snapshot "$WAL/candidate" >"$tmp/current"
test "$(wc -l <"$tmp/current")" = 155
test "$(grep -c ' export rp_' "$tmp/uci-calls")" = 10
! grep -q ' get rp_' "$tmp/uci-calls" || exit 1
test -z "${VERIFY_EXPORT_DIR:-}"
# A silent failure in the middle must invalidate an otherwise clean read.
(
	uci() {
		case "$*" in '-q changes firewall') return 1 ;; esac
		native_uci "$@"
	}
	if verify_apply; then echo 'accepted an unreadable pending package' >&2; exit 1; fi
)
# Only the complete, current identity may address the committed namespace.
cp "$WAL/token" "$tmp/token"
printf 'other\n' >>"$WAL/token"
if read_current firewall.main; then exit 1; else [ "$?" = 2 ]; fi
cp "$tmp/token" "$WAL/token"
read_current firewall.main
[ "$FIELD_TYPE:$FIELD_VALUE" = scalar:test ]
printf '%s\n' 'native candidate snapshot: passed (types, order, quoting, pending, unreadable package, concurrent commit, retry)'
