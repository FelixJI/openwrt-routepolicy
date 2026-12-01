#!/bin/sh
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-system-snapshot.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
fixture="$tmp/router"
mkdir -p "$tmp/bin" "$fixture/proc/sys/kernel/random" "$fixture/sys/class/net/br-access" "$fixture/sys/class/thermal/thermal_zone0" "$fixture/tmp"
export ROUTEPOLICY_ROOT="$fixture" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy"
export PATH="$tmp/bin:$PATH"
ctl="$ROOT/routepolicy/files/usr/sbin/routepolicyctl"

cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
case "$*" in
	'-q get routepolicy.main.lan_interface') echo lan ;;
	'-q get routepolicy.main.default_interface') echo wan ;;
	'-q get routepolicy.main.policy_interface') echo policy ;;
	'-q get routepolicy.main.source_accounting')
		[ "${SOURCE_MODE:-0}" != missing ] || exit 1
		echo "${SOURCE_MODE:-0}" ;;
	*) exit 47 ;;
esac
EOF
cat >"$tmp/bin/ubus" <<'EOF'
#!/bin/sh
case "$*" in
	'call system board')
		[ "${BOARD_TIMEOUT:-0}" = 0 ] || sleep 3
		printf '%s\n' '{"model":"Synthetic Router","release":{"description":"OpenWrt 25.12 test"}}' ;;
	'call network.interface.lan status') printf '{"l3_device":"%s"}\n' "${ACCESS_DEVICE:-br-access}" ;;
	'call network.interface.wan status') echo '{"l3_device":"br-access","route":[{"target":"0.0.0.0","mask":0,"nexthop":"192.0.2.252"}]}' ;;
	'call network.interface.policy status') echo '{"l3_device":"eth-policy","up":true}' ;;
	*) exit 47 ;;
esac
EOF
cat >"$tmp/bin/jsonfilter" <<'EOF'
#!/bin/sh
data=$(cat)
case "${2:-}" in
	'@.model') key=model ;;
	'@.release.description') key=description ;;
	'@.l3_device') key=l3_device ;;
	'@.up') printf '%s\n' "$data" | sed -n 's/.*"up":\(true\|false\).*/\1/p'; exit ;;
	'@.route[@.target="0.0.0.0" && @.mask=0].nexthop') key=nexthop ;;
	'@.route[@.target="::" && @.mask=0].nexthop') exit 0 ;;
	*) exit 47 ;;
esac
printf '%s\n' "$data" | sed -n "s/.*\"$key\":\"\([^\"]*\)\".*/\1/p"
EOF
cat >"$tmp/bin/ip" <<'EOF'
#!/bin/sh
case "$*" in
	'-o address show dev br-access') cat "$ROUTEPOLICY_ROOT/local-addresses" ;;
	'-o -4 route show table all default dev br-access')
		[ "${ROUTE4_MISSING:-0}" = 0 ] || exit 1
		echo 'default via 192.0.2.254 table 144'
		echo 'default via inet6 fe80::45 table 144'
		echo 'default nexthop via 192.0.2.253 dev not-managed weight 1 nexthop via 192.0.2.251 dev br-access weight 1' ;;
	'-o -6 route show table all default dev br-access') echo 'default via fe80::2 proto ra' ;;
	'-o neigh show dev br-access') cat "$ROUTEPOLICY_ROOT/neighbors" ;;
	*) printf '%s\n' "$*" >>"$ROUTEPOLICY_ROOT/unexpected-ip"; exit 47 ;;
esac
EOF
cat >"$tmp/bin/nft" <<'EOF'
#!/bin/sh
case "$*" in
	'-n list set inet routepolicy terminal_up4'|'-n list set inet routepolicy terminal_via4'|'-n list set inet routepolicy terminal_down4'|'-n list set inet routepolicy terminal_dst4')
		printf 'table inet routepolicy {\n\tset %s {\n\t}\n}\n' "$6" ;;
	*) exit 47 ;;
esac
EOF
cat >"$tmp/bin/df" <<'EOF'
#!/bin/sh
[ "$1" = -Pk ] && [ "$2" = "$ROUTEPOLICY_ROOT/overlay" ] || exit 47
printf '%s\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' '/dev/root 256000 2000 254000 1% /overlay'
EOF
cat >"$tmp/bin/date" <<'EOF'
#!/bin/sh
[ "$*" = +%s ] || exit 47
echo 1767225600
EOF
chmod +x "$tmp/bin/"*
printf 'f0000000-0000-4000-8000-000000000001\n' >"$fixture/proc/sys/kernel/random/boot_id"
printf '90125.83 4149.15\n' >"$fixture/proc/uptime"
printf 'cpu  900000000000 0 120 800000000000 10 20 30 40 0 0\ncpu0 1 2 3 4\n' >"$fixture/proc/stat"
printf '0.06 0.12 0.20 1/80 123\n' >"$fixture/proc/loadavg"
printf 'MemTotal:     1024000 kB\nMemAvailable: 768000 kB\n' >"$fixture/proc/meminfo"
printf '/dev/root /rom squashfs ro,relatime 0 0\n/dev/loop0 /overlay ext4 rw,noatime 0 0\noverlayfs:/overlay / overlay rw,noatime 0 0\n' >"$fixture/proc/mounts"
printf '42000\n' >"$fixture/sys/class/thermal/thermal_zone0/temp"
printf '02:00:00:00:00:01\n' >"$fixture/sys/class/net/br-access/address"
cat >"$fixture/local-addresses" <<'EOF'
7: br-access inet 192.0.2.1/24 brd 192.0.2.255 scope global br-access\       valid_lft forever preferred_lft forever
7: br-access inet6 fe80::1/64 scope link \       valid_lft forever preferred_lft forever
EOF
cat >"$fixture/neighbors" <<'EOF'
192.0.2.10 lladdr 02:00:00:00:00:10 REACHABLE
192.0.2.11 lladdr 02:00:00:00:00:10 STALE
192.0.2.12 lladdr 02:00:00:00:00:10 STALE
192.0.2.13 lladdr 02:00:00:00:00:10 DELAY
192.0.2.14 lladdr 02:00:00:00:00:10 PROBE
192.0.2.15 lladdr 02:00:00:00:00:10 STALE
fe80::10 lladdr 02:00:00:00:00:10 REACHABLE
192.0.2.20 lladdr 02:00:00:00:00:20 STALE
192.0.2.30 lladdr 02:00:00:00:00:30 REACHABLE
192.0.2.32 lladdr 02:00:00:00:00:32 REACHABLE
192.0.2.32 lladdr 02:00:00:00:01:32 REACHABLE
192.0.2.40 dev eth-policy lladdr 02:00:00:00:00:40 REACHABLE
fe80::45 lladdr 02:00:00:00:00:45 REACHABLE proto static
192.0.2.46 lladdr 02:00:00:00:00:46 PERMANENT proto static
192.0.2.47 lladdr 02:00:00:00:00:47 FAILED proto REACHABLE
192.0.2.254 lladdr 02:00:00:00:00:fe REACHABLE
fe80::2 lladdr 02:00:00:00:00:fe router STALE
192.0.2.252 lladdr 02:00:00:00:00:fc STALE
192.0.2.253 lladdr 02:00:00:00:00:fd STALE
EOF
cat >"$fixture/tmp/dhcp.leases" <<'EOF'
1767226000 02:00:00:00:00:10 192.0.2.10 <mark>lab</mark> *
1767226000 02:00:00:00:01:12 192.0.2.12 reassigned *
0 02:00:00:00:01:12 192.0.2.13 reassigned *
1767226000 02:00:00:00:01:12 192.0.2.14 reassigned *
1767225600 02:00:00:00:01:15 192.0.2.15 expired-assignment *
1767225999 02:00:00:00:01:30 192.0.2.30 old-assignment *
1767225500 02:00:00:00:00:50 192.0.2.50 old-dhcp *
1767226000 02:00:00:00:00:51 192.0.2.51 dhcp-only *
1767226000 02:00:00:00:00:52 198.51.100.52 outside-access *
1767226000 02:00:00:00:00:54 192.0.2.1 not-the-router *
EOF

sh "$ctl" system-snapshot --json >"$tmp/main.json"
rm "$fixture/tmp/dhcp.leases"
sed 's@ / overlay rw,@ / overlay ro,@' "$fixture/proc/mounts" >"$tmp/read-only"
mv "$tmp/read-only" "$fixture/proc/mounts"
BOARD_TIMEOUT=1 sh "$ctl" system-snapshot --json >"$tmp/missing.json"
ACCESS_DEVICE=.. sh "$ctl" system-snapshot --json >"$tmp/no-interface.json"
ROUTE4_MISSING=1 sh "$ctl" system-snapshot --json >"$tmp/no-gateway4.json"
awk 'BEGIN { for (i=1; i<=513; i++) print "192.0.2.20 lladdr 02:00:00:00:00:20 STALE" }' >"$fixture/neighbors"
sh "$ctl" system-snapshot --json >"$tmp/parse-limit.json"
awk 'BEGIN { for (i=0; i<70000; i++) printf "x" }' >"$fixture/neighbors"
sh "$ctl" system-snapshot --json >"$tmp/byte-limit.json"
awk 'BEGIN { for (i=0; i<150; i++) printf "198.51.100.%d lladdr 02:00:00:00:01:%02x REACHABLE\n",i+1,i }' >"$fixture/neighbors"
sh "$ctl" system-snapshot --json >"$tmp/row-limit.json"
awk 'BEGIN { for (i=1; i<=9; i++) printf "192.0.2.%d lladdr 02:00:00:00:00:10 %s\n",i+10,(i==9?"REACHABLE":"STALE") }' >"$fixture/neighbors"
sh "$ctl" system-snapshot --json >"$tmp/address-limit.json"
SOURCE_MODE=missing sh "$ctl" system-snapshot --json >"$tmp/unconfigured-accounting.json"
mkdir -p "$fixture/etc/routepolicy/state" "$fixture/tmp/routepolicy/active"
printf 'sample-1\n' >"$fixture/tmp/routepolicy/active/generation"
printf 'boot_id=f0000000-0000-4000-8000-000000000001\nsource_accounting=1\nterminal_roles=lan/br-access,wan/br-access,policy/eth-policy\n' >"$fixture/etc/routepolicy/state/applied"
mkdir -p "$fixture/sys/class/net/eth-policy"
printf '0\n' >"$fixture/sys/class/net/eth-policy/carrier"
SOURCE_MODE=1 sh "$ctl" system-snapshot --json >"$tmp/enabled-accounting.json"
[ ! -e "$fixture/unexpected-ip" ]

node - "$tmp" <<'EOF'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = name => JSON.parse(fs.readFileSync(path.join(process.argv[2], name + '.json'), 'utf8'));
const main = read('main');
assert.equal(main.ok, true);
assert.deepEqual(main.system, {
	model: 'Synthetic Router', firmware: 'OpenWrt 25.12 test', boot_id: 'f0000000-0000-4000-8000-000000000001',
	uptime_seconds: 90125, load: [ 0.06, 0.12, 0.2 ], cpu: { total: '1700000000220', idle: '800000000010' },
	memory: { used_kib: 256000, total_kib: 1024000 }, storage: { path: '/overlay', available_kib: 254000 }, temperature_celsius: 42
});
const find = (snapshot, addr) => snapshot.items.find(row => row.addresses.some(item => item.address === addr));
const clients = main.terminals;
assert.equal(clients.interface, 'br-access');
assert.equal(clients.accounting.terminal.state, 'missing');
assert.equal(clients.accounting.paths.state, 'disabled');
assert.equal(read('unconfigured-accounting').terminals.accounting.paths.state, 'disabled');
assert.equal(read('enabled-accounting').terminals.accounting.paths.state, 'available');
assert.match(clients.accounting.roles, /policy\/eth-policy\/1$/);
assert.match(read('enabled-accounting').terminals.accounting.roles, /policy\/eth-policy\/0$/);
assert.ok(Object.values(clients.sources).every(s => s === 'available'));
assert.equal(find(clients, '192.0.2.1').kind, 'router');
assert.equal(find(clients, 'fe80::1'), find(clients, '192.0.2.1'));
assert.equal(find(clients, '192.0.2.254').kind, 'gateway');
assert.equal(find(clients, 'fe80::45').kind, 'gateway');
assert.equal(find(clients, 'fe80::45').addresses[0].attributable, false);
assert.equal(find(clients, '192.0.2.46').kind, 'client');
assert.equal(find(clients, '192.0.2.47'), undefined);
assert.equal(find(clients, 'fe80::2'), find(clients, '192.0.2.254'));
assert.equal(find(clients, '192.0.2.252').kind, 'gateway');
assert.equal(find(clients, '192.0.2.253').kind, 'client');
assert.equal(find(clients, '192.0.2.251').identity, null);
assert.equal(find(clients, '192.0.2.251').kind, 'gateway');
const dual = find(clients, '192.0.2.10');
assert.equal(dual.identity, 'br-access/02:00:00:00:00:10');
assert.equal(dual.name, '<mark>lab</mark>');
assert.equal(dual.online, true);
assert.equal(dual.observed_at, 1767225600);
assert.equal(dual.addresses.find(item => item.address === '192.0.2.11').last_seen_at, null);
assert.equal(dual.addresses.find(item => item.address === '192.0.2.10').last_seen_at, 1767225600);
assert.deepEqual(dual.addresses.map(a => a.address).sort(), [ '192.0.2.10', '192.0.2.11', '192.0.2.15', 'fe80::10' ]);
assert.deepEqual(dual.addresses.filter(a => a.attributable).map(a => a.address).sort(), [ '192.0.2.10', 'fe80::10' ]);
assert.equal(find(clients, '192.0.2.15'), dual, 'expired lease leaves the existing neighbor visible');
const reassigned = find(clients, '192.0.2.12');
assert.equal(reassigned.identity, 'br-access/02:00:00:00:01:12');
assert.equal(reassigned.name, 'reassigned');
assert.equal(reassigned.online, null);
assert.deepEqual(reassigned.addresses.map(a => a.address), [ '192.0.2.12', '192.0.2.13', '192.0.2.14' ]);
for (const address of reassigned.addresses) {
	assert.equal(address.source, 'lease');
	assert.equal(address.state, 'conflict');
	assert.equal(address.last_seen_at, null);
	assert.equal(address.attributable, false);
	assert.equal(clients.items.filter(row => row.addresses.some(a => a.address === address.address)).length, 1);
}
assert.equal(find(clients, '192.0.2.20').online, null);
assert.equal(find(clients, '192.0.2.30').name, '');
assert.equal(find(clients, '192.0.2.30').mac, '02:00:00:00:00:30');
assert.equal(find(clients, '192.0.2.30').addresses[0].attributable, true, 'reachable neighbor takes priority over the conflicting lease');
assert.equal(find(clients, '192.0.2.32').addresses[0].state, 'conflict');
assert.equal(find(clients, '192.0.2.32').addresses[0].attributable, false);
assert.equal(find(clients, '192.0.2.32').online, null);
assert.equal(find(clients, '192.0.2.40'), undefined);
assert.equal(find(clients, '192.0.2.50').addresses[0].source, 'lease_expired');
assert.equal(find(clients, '192.0.2.50').online, null);
assert.equal(find(clients, '192.0.2.51').online, null);
assert.equal(find(clients, '192.0.2.51').addresses[0].attributable, false);
assert.equal(find(clients, '192.0.2.254').addresses[0].attributable, false);
assert.equal(find(clients, '198.51.100.52'), undefined);
const missing = read('missing');
assert.equal(missing.system.model, null);
assert.equal(missing.system.storage, null);
assert.equal(missing.system.uptime_seconds, 90125);
assert.equal(missing.terminals.sources.leases, 'unavailable');
assert.equal(find(missing.terminals, '192.0.2.10').online, true);
assert.deepEqual(read('no-interface').terminals.items, []);
const noGateway4 = read('no-gateway4').terminals;
assert.equal(find(noGateway4, '192.0.2.252').kind, 'gateway');
assert.equal(find(noGateway4, '192.0.2.10'), find(noGateway4, 'fe80::10'));
assert.equal(find(noGateway4, '192.0.2.10').kind, 'unclassified');
for (const name of [ 'parse-limit', 'byte-limit' ]) {
	const limited = read(name).terminals;
	assert.equal(limited.sources.neighbors, 'limited');
	assert.equal(limited.truncated, true);
	assert.equal(find(limited, '192.0.2.20'), undefined);
	assert.equal(find(limited, '192.0.2.1').kind, 'router');
}
assert.equal(read('row-limit').terminals.items.length, 128);
assert.equal(read('row-limit').terminals.truncated, true);
const addressLimit = read('address-limit').terminals;
assert.equal(addressLimit.truncated, true);
assert.equal(find(addressLimit, '192.0.2.19').addresses.length, 8);
assert.equal(find(addressLimit, '192.0.2.19').addresses[0].state, 'confirmed');
EOF

printf '%s\n' 'system snapshot contract tests: passed'
