#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
. "$ROOT/routepolicy/files/usr/libexec/routepolicy/common"

pass=0
assert_ok() { "$@" || { printf 'FAIL expected success: %s\n' "$*" >&2; exit 1; }; pass=$((pass + 1)); }
assert_bad() { if "$@"; then printf 'FAIL expected failure: %s\n' "$*" >&2; exit 1; fi; pass=$((pass + 1)); }
assert_eq() { [ "$1" = "$2" ] || { printf 'FAIL expected <%s>, got <%s>\n' "$2" "$1" >&2; exit 1; }; pass=$((pass + 1)); }

# Section ownership must hold for every requested key and type, even if
# an earlier rule in the same candidate is known to be ours.
(
	record=$(mktemp -d)
	trap 'rm -rf "$record"' EXIT
	printf 'pending\n' >"$record/phase"
	printf 'set\tfirewall.rp_init_dns\trule\nset\tfirewall.rp_init_ra\trule\n' >"$record/candidate"
	for i in 1 2; do
		entry="$record/fields/$i"
		mkdir -p "$entry"
		sed -n "$i"p "$record/candidate" | cut -f2 >"$entry/key"
		printf rule >"$entry/expected"
		: >"$entry/attempted"
	done
	set -- "$record" firewall.rp_init_dns rule firewall.rp_init_ra rule
	assert_ok rp_init_record_owns "$@"
	assert_bad rp_init_record_owns "$record" firewall.rp_init_dns rule firewall.rp_init_ra forwarding
	printf 'scalar\nforeign\n' >"$entry/expected-type"
	assert_bad rp_init_record_owns "$@"
	printf 'scalar\n\n' >"$entry/expected-type"
	assert_ok rp_init_record_owns "$@"
	mv "$entry" "$record/fields/3"
	ln -s 3 "$entry"
	assert_bad rp_init_record_owns "$@"
	printf 'set\tfirewall.rp_init_ra\trule\n' >>"$record/candidate"
	assert_ok rp_init_record_owns "$@"
	printf 'pending\nexpired\n' >"$record/phase"
	assert_bad rp_init_record_owns "$@"
	printf 'applying\n' >"$record/phase"
	printf 'link-preparation\n' >"$record/stage"
	assert_bad rp_init_record_owns "$@"
	printf 'runtime-verify\n' >"$record/stage"
	assert_ok rp_init_record_owns "$@"
	rm "$record/fields/1/attempted"
	assert_bad rp_init_record_owns "$@"
)
printf 'section ownership: every field, legacy scalar, duplicate candidate, symlink, phase and fresh reads passed\n'

assert_ok rp_is_name usbwan 32
assert_bad rp_is_name 'wan;reboot' 32
assert_bad rp_is_name '../wan' 32
assert_ok rp_is_mark_bit 0x100
assert_bad rp_is_mark_bit 0x101
assert_bad rp_is_mark_bit 0x0
assert_ok rp_is_https_url 'https://example.invalid/list.txt'
assert_bad rp_is_https_url 'http://example.invalid/list.txt'
assert_bad rp_is_https_url 'https://example.invalid/a b'
assert_bad rp_is_https_url "https://example.invalid/a
b"
assert_ok rp_is_ipv4 192.168.1.1
assert_bad rp_is_ipv4 999.1.1.1
assert_ok rp_is_ipv4 0.0.0.0
assert_ok rp_is_ipv4 255.255.255.255
assert_ok rp_is_ipv4 010.008.009.255
assert_eq "$(rp_network_cidr 010.008.009.255 24)" 10.8.9.0/24
for invalid in '' 1.2.3 1.2.3. 1..2.3 1.2.3.4.5 1.2.3.256 1.2.3.+1 1.2.3.2e2 1.2.3.4/24 ' 1.2.3.4' '1.2.3.4
5.6.7.8'; do
	assert_bad rp_is_ipv4 "$invalid"
done
(
	IFS=:
	set -- original arguments
	rp_is_ipv4 192.168.1.1
	[ "$*" = original:arguments ]
)
assert_eq "$(rp_inverse_mask 0x100)" 0xfffffeff
assert_ok rp_schedule_due 2026-08-24 4 17 4 17 2026-08-23
assert_ok rp_schedule_due 2026-08-24 23 59 4 17 ''
assert_bad rp_schedule_due 2026-08-24 4 16 4 17 2026-08-23
assert_bad rp_schedule_due 2026-08-24 4 17 4 17 2026-08-24
assert_eq "$(rp_network_cidr 192.168.7.23 24)" 192.168.7.0/24

# Topology and runtime checks take only the first matching value. They must
# notice replacement even when the new receipt has the same size.
(
	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT
	RP_STATE_DIR=$tmp
	assert_bad rp_state_get schema
	printf '%s\n' 'old_schema=3' 'schema=1' 'schema=2' 'devices= lan=1\2 ' >"$RP_STATE_DIR/applied"
	printf '%s' 'policy_device=eth2' >>"$RP_STATE_DIR/applied"
	assert_eq "$(rp_state_get schema)" 1
	assert_eq "$(rp_state_get devices)" ' lan=1\2 '
	assert_eq "$(rp_state_get absent)" ''
	assert_eq "$(rp_state_get policy_device)" eth2
	sed 's/eth2/eth3/' "$RP_STATE_DIR/applied" >"$RP_STATE_DIR/new"
	mv "$RP_STATE_DIR/new" "$RP_STATE_DIR/applied"
	assert_eq "$(rp_state_get policy_device)" eth3
	mv "$RP_STATE_DIR/applied" "$RP_STATE_DIR/foreign"
	ln -s foreign "$RP_STATE_DIR/applied"
	assert_bad rp_state_get policy_device
)

# A lease replaces (and can shrink) the complete group, never the other role.
(
	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT
	RP_RUN_DIR=$tmp
	RP_DHCP_DNS="$RP_RUN_DIR/dhcp-dns.conf"
	rp_uci_get() {
		case "$2" in
			enabled) echo "${enabled:-1}" ;;
			dns_follow_default) echo "${mode_default:-}" ;;
			default_interface) echo wan ;;
			dns_follow_policy) echo "$mode_policy" ;;
			policy_interface) echo wan2 ;;
		esac
	}
	rp_uci_config_get() { case "$3" in proto) echo dhcp ;; dns) echo 192.0.2.4 ;; esac; }
	rp_interface_json() { case "$1" in wan2) echo raw ;; wan) echo other ;; esac; }
	jsonfilter() {
		read -r raw
		case "$raw:$2" in
			'other:@.l3_device') echo eth1 ;;
			other:*) echo 192.0.2.9 ;;
			'raw:@.l3_device') echo eth3 ;;
			*) printf '%s\n' "$lease" ;;
		esac
	}
	mode_policy=dhcp:- lease=''
	rp_refresh_dhcp_dns
	assert_eq "$(cat "$RP_DHCP_DNS")" 'server 127.0.0.1:1 -group rp_init_policy -exclude-default-group -interface lo'
	mode_policy='dhcp:192.0.2.8#5353'
	rp_refresh_dhcp_dns
	assert_eq "$(cat "$RP_DHCP_DNS")" 'server 192.0.2.8:5353 -group rp_init_policy -exclude-default-group -interface eth3'
	lease=$(printf '%s\n' ::1 127.0.0.1 192.0.2.4 192.0.2.5 192.0.2.5 192.0.2.6)
	rp_refresh_dhcp_dns
	assert_eq "$(wc -l <"$RP_DHCP_DNS")" 2
	lease=192.0.2.4
	rp_refresh_dhcp_dns
	grep -Fq 'server 192.0.2.8:5353 ' "$RP_DHCP_DNS"
	lease=$(printf '%s\n' 192.0.2.4 192.0.2.4)
	rp_refresh_dhcp_dns
	assert_eq "$(cat "$RP_DHCP_DNS")" 'server 192.0.2.4:53 -group rp_init_policy -exclude-default-group -interface eth3'
	lease=192.0.2.7
	rp_refresh_dhcp_dns
	assert_eq "$(cat "$RP_DHCP_DNS")" 'server 192.0.2.7:53 -group rp_init_policy -exclude-default-group -interface eth3'
	mode_default=dhcp:-
	rp_refresh_dhcp_dns
	grep -Fxq 'server 192.0.2.9:53 -group rp_init_default -exclude-default-group -interface eth1' "$RP_DHCP_DNS"
	grep -Fxq 'server 192.0.2.7:53 -group rp_init_policy -exclude-default-group -interface eth3' "$RP_DHCP_DNS"
	enabled=0
	rp_refresh_dhcp_dns
	grep -Fxq 'server 192.0.2.9:53 -group rp_init_default -exclude-default-group -interface eth1' "$RP_DHCP_DNS"
	! grep -q 'eth3' "$RP_DHCP_DNS" || exit 1

	. "$ROOT/routepolicy/files/usr/libexec/routepolicy/init-dns"
	RP_SMARTDNS_GENERATED="$tmp/generated"
	printf 'conf-file %s\n' "$RP_DHCP_DNS" >"$RP_SMARTDNS_GENERATED"
	init_dns_call() {
		[ "$*" = 'smartdns reload' ] || return 1
		echo reload >>"$tmp/reloads"
		if [ -f "$tmp/fail" ]; then rm "$tmp/fail"; return 1; fi
	}
	printf 'server 127.0.0.1:1 -group rp_init_default -exclude-default-group -interface lo\n' >"$RP_DHCP_DNS"
	touch "$tmp/fail"
	assert_bad init_dns_reconcile_lease
	grep -Fq '127.0.0.1:1' "$RP_DHCP_DNS"
	assert_eq "$(wc -l <"$tmp/reloads")" 2
	init_dns_reconcile_lease
	grep -Fq '192.0.2.9:53 -group rp_init_default' "$RP_DHCP_DNS"
	init_dns_reconcile_lease
	assert_eq "$(wc -l <"$tmp/reloads")" 3
)
printf 'common tests: %s passed\n' "$pass"
