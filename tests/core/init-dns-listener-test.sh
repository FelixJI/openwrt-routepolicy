#!/bin/sh
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-dns-listener.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
export TEST_LISTENER_DIR=$tmp
mkdir "$tmp/bin" "$tmp/wal"
cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
case "$*" in
	'-q get dhcp.@dnsmasq[0].port') cat "$TEST_LISTENER_DIR/port" ;;
	'-q show smartdns') printf 'smartdns.main=smartdns\n' ;;
	'-q get smartdns.main.port') printf '6053\n' ;;
	*) exit 1 ;;
esac
EOF
cat >"$tmp/bin/netstat" <<'EOF'
#!/bin/sh
cat "$TEST_LISTENER_DIR/sockets"
EOF
cat >"$tmp/bin/ip" <<'EOF'
#!/bin/sh
[ "$*" = '-6 -o addr show scope link' ] || exit 1
cat "$TEST_LISTENER_DIR/link-addresses"
[ ! -e "$TEST_LISTENER_DIR/ip-failed" ]
EOF
cat >"$tmp/bin/dig" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_LISTENER_DIR/queries"
case " $* " in *' -p 53 '*|*' -p 6053 '*) ;; *) exit 9 ;; esac
if [ -f "$TEST_LISTENER_DIR/batch" ]; then
	case " $* " in
		*' -f - '*)
			[ "$1" = -4 ] && [ "$2" = +tcp ] || exit 8
			cat >"$TEST_LISTENER_DIR/dig-requests"
			cat "$TEST_LISTENER_DIR/batch"
			[ ! -e "$TEST_LISTENER_DIR/batch-failed" ]; exit $? ;;
	esac
	[ ! -e "$TEST_LISTENER_DIR/dig-failed" ] || exit 1
	printf ';; ->>HEADER<<- status: NOERROR, id: 1\n'
	exit 0
fi
case " $* " in
	*' @::1 '*|*' @fe80:'*|*' @FE80:'*) [ "$1" = -6 ] || exit 9 ;;
	*' @127.0.0.1 '*) [ "$1" = -4 ] || exit 9 ;;
	*) exit 9 ;;
esac
[ ! -e "$TEST_LISTENER_DIR/dig-failed" ] || exit 1
printf ';; ->>HEADER<<- status: NOERROR, id: 1\n'
EOF
chmod +x "$tmp/bin/"*
export PATH="$tmp/bin:$PATH"
. "$ROOT/routepolicy/files/usr/libexec/routepolicy/common"
. "$ROOT/routepolicy/files/usr/libexec/routepolicy/init-dns"
WAL="$tmp/wal"
printf 53 >"$tmp/port"
# BusyBox uses tcp/udp for IPv6 too; UDP has no LISTEN column.
cat >"$tmp/sockets" <<'EOF'
tcp 0 0 0.0.0.0:53 0.0.0.0:* LISTEN 910/dnsmasq
udp 0 0 0.0.0.0:53 0.0.0.0:* 910/dnsmasq
tcp 0 0 :::53 :::* LISTEN 910/dnsmasq
udp 0 0 :::53 :::* 910/dnsmasq
udp 0 0 192.0.2.1:41793 0.0.0.0:* 910/dnsmasq
udp 0 0 0.0.0.0:67 0.0.0.0:* 910/dnsmasq
EOF
init_dns_original_probe dnsmasq save
if grep -Eq -- '-p (41793|67) ' "$tmp/queries"; then printf 'queried an upstream source or DHCP socket\n' >&2; exit 1; fi
[ "$(wc -l <"$WAL/dnsmasq-listeners")" = 4 ]
grep -Fxq 'tcp ::1 53 1' "$WAL/dnsmasq-listeners"
grep -Fxq 'udp ::1 53 1' "$WAL/dnsmasq-listeners"
# Restart changes the random upstream socket, while DNS keeps its real port.
sed -i 's/41793/49217/' "$tmp/sockets"
init_dns_original_probe dnsmasq verify
# Query grouping is opportunistic. Two successes from the same server, a
# transport change, or an incomplete producer cannot attest both listeners.
cat >"$tmp/sockets" <<'EOF'
tcp 0 0 127.0.0.1:53 0.0.0.0:* LISTEN 910/dnsmasq
tcp 0 0 192.0.2.1:53 0.0.0.0:* LISTEN 910/dnsmasq
EOF
cat >"$tmp/answers" <<'EOF'
;; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 2
;; SERVER: 127.0.0.1#53(127.0.0.1) (TCP)
;; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN, id: 5
;; SERVER: 192.0.2.1#53(192.0.2.1) (TCP)
EOF
cp "$tmp/answers" "$tmp/batch"
: >"$tmp/queries"; : >"$tmp/dig-failed"
init_dns_original_probe dnsmasq save
[ "$(wc -l <"$tmp/queries")" = 1 ]
printf '@127.0.0.1 routepolicy-init-restore.test A\n@192.0.2.1 routepolicy-init-restore.test A\n' | cmp - "$tmp/dig-requests"
printf 'tcp 127.0.0.1 53 1\ntcp 192.0.2.1 53 1\n' | cmp - "$WAL/dnsmasq-listeners"
if init_dns_original_probe dnsmasq verify; then echo 'restored despite missing single-server replies' >&2; exit 1; fi
for broken in repeated reversed transport port status short failed; do
	case "$broken" in
		repeated) sed 's/192\.0\.2\.1/127.0.0.1/g' "$tmp/answers" >"$tmp/batch" ;;
		reversed) { tail -n 2 "$tmp/answers"; head -n 2 "$tmp/answers"; } >"$tmp/batch" ;;
		transport) sed 's/TCP/UDP/g' "$tmp/answers" >"$tmp/batch" ;;
		port) sed 's/#53/#54/g' "$tmp/answers" >"$tmp/batch" ;;
		status) sed 's/NXDOMAIN/SERVFAIL/' "$tmp/answers" >"$tmp/batch" ;;
		short) head -n 3 "$tmp/answers" >"$tmp/batch" ;;
		failed) cp "$tmp/answers" "$tmp/batch"; : >"$tmp/batch-failed" ;;
	esac
	: >"$tmp/queries"
	init_dns_original_probe dnsmasq save
	[ "$(wc -l <"$tmp/queries")" = 3 ]
	printf 'tcp 127.0.0.1 53 0\ntcp 192.0.2.1 53 0\n' | cmp - "$WAL/dnsmasq-listeners"
done
rm "$tmp/dig-failed"
init_dns_original_probe dnsmasq save
printf 'tcp 127.0.0.1 53 1\ntcp 192.0.2.1 53 1\n' | cmp - "$WAL/dnsmasq-listeners"
rm "$tmp/batch" "$tmp/batch-failed"
# BusyBox omits the link-local zone. Preserve the old listener format and
# resolve a unique interface for each actual query, including at recovery.
cat >"$tmp/sockets" <<'EOF'
tcp 0 0 fe80::1:53 :::* LISTEN 910/dnsmasq
udp 0 0 fe80::1:53 :::* 910/dnsmasq
tcp6 0 0 FE80::2:53 :::* LISTEN 910/dnsmasq
udp6 0 0 FE80::2:53 :::* 910/dnsmasq
EOF
printf '3: br-lan inet6 fe80::1/64 scope link\n4: eth1 inet6 fe80::2/64 scope link\n' >"$tmp/link-addresses"
: >"$tmp/queries"
init_dns_original_probe dnsmasq save
[ "$(wc -l <"$tmp/queries")" = 4 ]
for mode in +tcp +notcp; do
	grep -F -- "-6 $mode " "$tmp/queries" | grep -Fq ' @fe80::1%br-lan -p 53 '
	grep -F -- "-6 $mode " "$tmp/queries" | grep -Fq ' @FE80::2%eth1 -p 53 '
done
[ "$(grep -Ec '^(tcp|udp)6? (fe80::1|FE80::2) 53 1$' "$WAL/dnsmasq-listeners")" = 4 ]
sed -i 's/br-lan/br-office/' "$tmp/link-addresses"
: >"$tmp/queries"
init_dns_original_probe dnsmasq verify
[ "$(grep -Fc ' @fe80::1%br-office ' "$tmp/queries")" = 2 ]
[ "$(grep -Fc ' @FE80::2%eth1 ' "$tmp/queries")" = 2 ]
touch "$tmp/dig-failed"
if init_dns_original_probe dnsmasq verify; then echo 'accepted missing DNS reply during restore' >&2; exit 1; fi
rm "$tmp/dig-failed"
# Ambiguity and failed inventory must never pick a guessed interface.
printf '5: eth2 inet6 fe80::1/64 scope link\n' >>"$tmp/link-addresses"
: >"$tmp/queries"
init_dns_original_probe dnsmasq verify
[ "$(grep -Fc ' @fe80::1 ' "$tmp/queries")" = 2 ]
touch "$tmp/ip-failed"
: >"$tmp/queries"
init_dns_original_probe dnsmasq verify
[ "$(grep -Fc ' @FE80::2 ' "$tmp/queries")" = 2 ]
rm "$tmp/ip-failed"
printf 'udp 0 0 fe80::1%%br-office:53 :::* 910/dnsmasq\n' >"$tmp/sockets"
: >"$tmp/queries"
init_dns_original_probe dnsmasq save
grep -Fq ' @fe80::1%br-office -p 53 ' "$tmp/queries"
grep -Fxq 'udp fe80::1%br-office 53 1' "$WAL/dnsmasq-listeners"
printf 0 >"$tmp/port"; : >"$tmp/queries"
init_dns_original_probe dnsmasq save
[ ! -s "$WAL/dnsmasq-listeners" ] && [ ! -s "$tmp/queries" ]
printf 'udp 0 0 0.0.0.0:6053 0.0.0.0:* 920/smartdns\n' >"$tmp/sockets"
init_dns_original_probe smartdns save
grep -Fxq 'udp 127.0.0.1 6053 1' "$WAL/smartdns-listeners"
printf '%s\n' 'original DNS listener contract: passed (BusyBox IPv6, ephemeral UDP, DHCP, port zero and SmartDNS port)'
