#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-render-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/etc/config" "$tmp/etc/routepolicy/user.d" "$tmp/etc/routepolicy/managed.d/current" "$tmp/etc/routepolicy/managed.d/previous"
: >"$tmp/etc/config/routepolicy"
grep -Fq "option route_local_traffic '0'" "$ROOT/routepolicy/files/etc/config/routepolicy" || {
	printf 'route_local_traffic is not disabled in the shipped defaults\n' >&2; exit 1
}
printf '8.8.8.8\n203.0.113.1\n' >"$tmp/etc/routepolicy/user.d/ipv4-policy.list"
printf 'example.com\n' >"$tmp/etc/routepolicy/user.d/domain-policy.list"
printf '%s\n' '192.168.1.10 nas nas.lan storage.lan' '2001:db8::10 nas6 nas6.lan' >"$tmp/etc/routepolicy/user.d/local-hosts.list"
PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/render" >/dev/null
rules="$tmp/tmp/routepolicy/rules.nft"; smartdns="$tmp/tmp/routepolicy/90-routepolicy.conf"
grep -Fq 'table inet routepolicy' "$rules"
grep -Fq 'chain prerouting {' "$rules"
grep -Fq 'type filter hook prerouting priority mangle; policy accept;' "$rules"
awk '
	/^[[:space:]]*chain /{chain=$2}
	/type nat hook prerouting priority dstnat;/{nat[chain]=1}
	/redirect to :53/ {redirects++;if(!nat[chain])bad=1}
	END{exit bad||redirects!=1}' "$rules" || {
	printf 'DNS redirect must belong to one prerouting NAT chain\n' >&2; exit 1
}
grep -Fq 'ct direction original counter comment "routepolicy: LAN forwarded"' "$rules"
grep -Fq 'counter comment "routepolicy: marked egress"' "$rules"
grep -Fq 'chain output {' "$rules"
grep -Fq 'type route hook output priority mangle; policy accept;' "$rules"
grep -Fq 'chain classify {' "$rules"
grep -Fq 'counter return comment "routepolicy: local IPv4 routing disabled"' "$rules"
if awk '/chain output \{/{inside=1;next} inside && /^\t}/{exit} inside && /jump classify/{found=1} END{exit found ? 0 : 1}' "$rules"; then
	printf 'disabled OUTPUT adapter still reached the shared classifier\n' >&2; exit 1
fi
grep -Fq 'jump classify comment "routepolicy: classify LAN destination"' "$rules"
grep -Fq 'ct mark set (ct mark & 0xfffffeff) | 0x100' "$rules"
grep -Fq '192.0.2.0/24' "$rules"; grep -Fq '203.0.113.0/24' "$rules"
grep -Fq '8.8.8.8' "$rules"
if grep -Fq '203.0.113.1' "$rules"; then printf 'reserved fixture address reached nft elements\n' >&2; exit 1; fi
grep -Fq 'nftset-timeout yes' "$smartdns"
if grep -Eq '^[[:space:]]*server[[:space:]]' "$smartdns"; then printf 'SmartDNS upstream was generated\n' >&2; exit 1; fi
if grep -Fq -- '-no-serve-expired' "$smartdns"; then
	printf 'RoutePolicy domain rules overrode the global serve-expired setting\n' >&2
	exit 1
fi
grep -Fq 'hosts-file /etc/routepolicy/user.d/local-hosts.list' "$smartdns"
grep -Fq 'expand-ptr-from-address yes' "$smartdns"
grep -Fq 'address /nas/192.168.1.10' "$smartdns"
grep -Fq 'address /nas6/2001:db8::10' "$smartdns"

# UCI is a system boundary. Override only the new option and keep the existing
# fixture behavior for every other query.
mkdir -p "$tmp/bin"
cat >"$tmp/bin/uci" <<EOF
#!/bin/sh
if [ "\${1:-}" = -q ] && [ "\${2:-}" = get ] && [ "\${3##*/}" = routepolicy.main.route_local_traffic ]; then
	[ "\${TEST_ROUTE_LOCAL_MISSING:-0}" != 1 ] || exit 1
	printf '%s\\n' "\${TEST_ROUTE_LOCAL_TRAFFIC:-0}"
	exit 0
fi
if [ "\${1:-}" = -q ] && [ "\${2:-}" = get ] && [ "\${3:-}" = routepolicy.main.policy_bind_out ]; then
	printf '%s\n' "\${TEST_POLICY_BIND_OUT:-0}"
	exit 0
fi
exec "$ROOT/tests/core/stubs/uci" "\$@"
EOF
chmod +x "$tmp/bin/uci"
TEST_ROUTE_LOCAL_TRAFFIC=1 PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/render" >/dev/null
established_line=$(grep -nF 'ct state established,related ct mark & 0x100 != 0' "$rules" | sed -n '1s/:.*//p')
socket_line=$(grep -nF 'ct state new meta mark & 0x100 != 0' "$rules" | sed -n '1s/:.*//p')
classify_line=$(grep -nF 'jump classify comment "routepolicy: classify local destination"' "$rules" | sed -n '1s/:.*//p')
[ -n "$established_line" ] && [ -n "$socket_line" ] && [ -n "$classify_line" ] && \
	[ "$established_line" -lt "$socket_line" ] && [ "$socket_line" -lt "$classify_line" ] || {
	printf 'enabled OUTPUT adapter does not preserve established/socket marks before classification\n' >&2; exit 1
}
grep -Fq 'meta mark set (meta mark & 0xfffffeff) | 0x100 return comment "routepolicy: restore local connection mark"' "$rules"
grep -Fq 'ct mark set (ct mark & 0xfffffeff) | 0x100 return comment "routepolicy: preserve local socket mark"' "$rules"
grep -Fq 'ct mark & 0x100 == 0 meta mark set meta mark & 0xfffffeff comment "routepolicy: clear default connection mark"' "$rules"
if grep -Eq 'comment "[^"]+"[[:space:]]+(return|accept|drop)' "$rules"; then
	printf 'a verdict was emitted after a rule comment\n' >&2; exit 1
fi
if grep -Fq '| (ct mark &' "$rules" || grep -Fq '| (meta mark &' "$rules"; then
	printf 'a mark assignment used a non-constant bitwise-or operand\n' >&2; exit 1
fi
for comment in \
	'routepolicy: excluded destination' \
	'routepolicy: dynamic default override' \
	'routepolicy: static default override' \
	'routepolicy: dynamic policy' \
	'routepolicy: static policy'; do
	count=$(grep -Fc "comment \"$comment\"" "$rules")
	[ "$count" -eq 1 ] || { printf 'shared classifier rule was duplicated for %s\n' "$comment" >&2; exit 1; }
done
(
	cat >"$tmp/bin/ubus" <<'SH'
#!/bin/sh
printf '%s\n' "$2"
SH
	cat >"$tmp/bin/jsonfilter" <<SH
#!/bin/sh
interface=\$(cat)
case "\$interface:\${2:-}" in
	'network.interface.wan:@.l3_device') printf '%s\n' eth1 ;;
	'network.interface.usbwan:@.l3_device') printf '%s\n' eth2 ;;
	'network.interface.wan:@["ipv4-address"][0].address') printf '%s\n' 10.21.1.15 ;;
	*) exec "$ROOT/tests/core/stubs/jsonfilter" "\$@" ;;
esac
SH
	chmod +x "$tmp/bin/ubus" "$tmp/bin/jsonfilter"
	export PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" TEST_POLICY_BIND_OUT=1
	export ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy"
	TEST_ROUTE_LOCAL_TRAFFIC=1 "$ROUTEPOLICY_LIBEXEC/render" >/dev/null
	update="$tmp/tmp/routepolicy/update.nft"
	for candidate in "$rules" "$update"; do
		grep -Fq 'type nat hook postrouting priority srcnat - 1;' "$candidate"
		grep -Fq 'ct direction original meta mark & 0x100 != 0 meta skuid >= 0 ip saddr 10.21.1.15 ip daddr != {' "$candidate"
		grep -Fq 'oifname "eth2" counter masquerade comment "routepolicy: local policy source NAT"' "$candidate"
	done
	TEST_ROUTE_LOCAL_TRAFFIC=0 "$ROUTEPOLICY_LIBEXEC/render" >/dev/null
	if grep -Fq 'masquerade' "$rules" "$update"; then
		printf 'disabled local routing still emitted source NAT\n' >&2; exit 1
	fi
	grep -Fxq 'destroy chain inet routepolicy local_policy_srcnat' "$update"
)
rm "$tmp/bin/ubus" "$tmp/bin/jsonfilter"
status_json=$(ROUTEPOLICY_OUTPUT=json TEST_ROUTE_LOCAL_TRAFFIC=1 PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/status")
printf '%s\n' "$status_json" | grep -Fq '"route_local_traffic":true' || {
	printf 'status did not expose the effective local-routing switch\n' >&2; exit 1
}
printf '8.8.8.8\n' >"$tmp/etc/routepolicy/user.d/ipv4-policy.list"
TEST_ROUTE_LOCAL_MISSING=1 PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/validate" >/dev/null || {
	printf 'an upgraded config without route_local_traffic did not retain the disabled default\n' >&2; exit 1
}
invalid_value=$(TEST_ROUTE_LOCAL_TRAFFIC=2 "$tmp/bin/uci" -q get routepolicy.main.route_local_traffic)
[ "$invalid_value" = 2 ] || { printf 'route_local_traffic UCI fixture returned <%s> instead of <2>\n' "$invalid_value" >&2; exit 1; }
if TEST_ROUTE_LOCAL_TRAFFIC=2 PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/validate" >/dev/null 2>&1; then
	printf 'validation accepted a non-boolean route_local_traffic value\n' >&2; exit 1
fi

# A snapshot's identity is its named source and target. Render merges only the files
# that an enabled source still owns plus the fixed import-legacy seeds. Files left by a
# renamed, retargeted, disabled or unknown source are ignored, and an anonymous source
# fails closed before any candidate is produced.
mkdir -p "$tmp/etc/routepolicy/managed.d/current"
printf 'seed.example\n' >"$tmp/etc/routepolicy/managed.d/current/legacy.domain-policy.list"
printf 'feed-a.example\n' >"$tmp/etc/routepolicy/managed.d/current/feed_a.domain-policy.list"
printf 'feed-b.example\n' >"$tmp/etc/routepolicy/managed.d/current/feed_b.domain-policy.list"
printf 'feed-b-default.example\n' >"$tmp/etc/routepolicy/managed.d/current/feed_b.domain-default.list"
printf 'feed-c.example\n' >"$tmp/etc/routepolicy/managed.d/current/feed_c.domain-policy.list"
printf 'orphan.example\n' >"$tmp/etc/routepolicy/managed.d/current/orphan.domain-policy.list"
printf '7.7.7.7\n' >"$tmp/etc/routepolicy/managed.d/current/feed_a.ipv4-policy.list"
mv "$tmp/bin/uci" "$tmp/uci-route-local"
cat >"$tmp/bin/uci" <<EOF
#!/bin/sh
if [ "\${1:-}" = -q ] && [ "\${2:-}" = show ] && [ "\${3:-}" = routepolicy ]; then
	printf '%s\n' 'routepolicy.main=main'
	for source in \${TEST_RENDER_SOURCES:-}; do printf 'routepolicy.%s=source\n' "\${source%%:*}"; done
	[ -z "\${TEST_RENDER_ANONYMOUS:-}" ] || printf '%s\n' 'routepolicy.@source[0]=source'
	exit 0
fi
if [ "\${1:-}" = -q ] && [ "\${2:-}" = get ]; then
	for source in \${TEST_RENDER_SOURCES:-}; do
		name=\${source%%:*}; rest=\${source#*:}
		case "\$3" in
			"routepolicy.\$name.enabled") printf '%s\n' "\${rest%%:*}"; exit 0 ;;
			"routepolicy.\$name.target") printf '%s\n' "\${rest#*:}"; exit 0 ;;
		esac
	done
fi
exec "$tmp/uci-route-local" "\$@"
EOF
chmod +x "$tmp/bin/uci"
# OpenWrt 25.12's reduced BusyBox sort lacks -o.
real_sort=$(command -v sort)
cat >"$tmp/bin/sort" <<EOF
#!/bin/sh
for arg do
	case "\$arg" in -o*) exit 2 ;; esac
done
exec "$real_sort" "\$@"
EOF
chmod +x "$tmp/bin/sort"
render_with() {
	TEST_RENDER_SOURCES="$1" PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
		ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
		"$ROOT/routepolicy/files/usr/libexec/routepolicy/render" >"$tmp/render.out" 2>&1
}
lists="$tmp/tmp/routepolicy/lists"
current="$tmp/etc/routepolicy/managed.d/current"
policy_lists='feed_a:1:domain-policy feed_b:1:domain-default feed_c:0:domain-policy'
# Without the import commit marker, legacy.<target>.list is only a leftover file.
render_with "$policy_lists" || { cat "$tmp/render.out" >&2; exit 1; }
printf '%s\n' example.com feed-a.example | LC_ALL=C sort -u | cmp -s - "$lists/domain-policy.list"
printf '%s\n' feed-b-default.example | cmp -s - "$lists/domain-default.list"
printf '%s\n' 8.8.8.8 | cmp -s - "$lists/ipv4-policy.list"
[ -f "$lists/ipv4-default.list" ]
[ ! -s "$lists/ipv4-default.list" ]
if grep -R -Fq -e feed-b.example -e feed-c.example -e orphan.example -e seed.example -e 7.7.7.7 "$lists" "$tmp/tmp/routepolicy/rules.nft"; then
	printf 'a snapshot without an owning enabled source reached the render candidates\n' >&2; exit 1
fi
# The marker is the evidence of a real import: earlier imports stay readable.
printf '2026-11-06T00:00:00Z\n' >"$tmp/etc/routepolicy/.legacy-imported"
render_with "$policy_lists" || { cat "$tmp/render.out" >&2; exit 1; }
printf '%s\n' example.com feed-a.example seed.example | LC_ALL=C sort -u | cmp -s - "$lists/domain-policy.list"
# A source named legacy owns a distinct file; withdrawing it never revives the seed.
printf 'user-legacy.example\n' >"$current/legacy-source.domain-policy.list"
render_with 'legacy:1:domain-policy' || { cat "$tmp/render.out" >&2; exit 1; }
printf '%s\n' example.com seed.example user-legacy.example | LC_ALL=C sort -u | cmp -s - "$lists/domain-policy.list"
render_with 'legacy:0:domain-policy' || { cat "$tmp/render.out" >&2; exit 1; }
printf '%s\n' example.com seed.example | LC_ALL=C sort -u | cmp -s - "$lists/domain-policy.list"
rm "$tmp/etc/routepolicy/.legacy-imported"
render_with 'legacy:1:domain-policy' || { cat "$tmp/render.out" >&2; exit 1; }
printf '%s\n' example.com user-legacy.example | LC_ALL=C sort -u | cmp -s - "$lists/domain-policy.list"
if grep -R -Fq seed.example "$lists" "$tmp/tmp/routepolicy/rules.nft"; then
	printf 'a leftover legacy seed merged without the import marker\n' >&2; exit 1
fi
if TEST_RENDER_ANONYMOUS=1 render_with 'feed_a:1:domain-policy'; then
	printf 'render accepted an anonymous source\n' >&2; exit 1
fi
grep -Fq '匿名清单来源' "$tmp/render.out"
# Two near-limit manual lists must survive both the first creation and an
# incremental update in full. Avoid argv limits when checking the long lines.
user="$tmp/etc/routepolicy/user.d"
awk 'BEGIN { for (i=191;i>=128;i--) for (j=255;j>=0;j--) print "103.200." i "." j }' >"$user/ipv4-policy.list"
cp "$user/ipv4-policy.list" "$user/ipv4-default.list"
render_with '' || { cat "$tmp/render.out" >&2; exit 1; }
python3 - "$tmp/tmp/routepolicy" <<'PY'
from pathlib import Path
import sys

base = Path(sys.argv[1])
hosts = sorted(f"103.200.{n // 256}.{n % 256}" for n in range(128 * 256, 192 * 256))
elements = "{ " + ", ".join(hosts) + " }"
full = (base / "rules.nft").read_text()
updates = (base / "update.nft").read_text().splitlines()
for role in ("policy", "default"):
    assert (base / "lists" / f"ipv4-{role}.list").read_text().splitlines() == hosts
    name = f"static_{role}4"
    block = full.split(f"set {name} {{\n", 1)[1].split("\n\t}", 1)[0]
    assert block.splitlines()[-1].strip() == "elements = " + elements, name
    assert f"add element inet routepolicy {name} {elements}" in updates, name
PY

# A short default set can still be syntactically valid. Interrupt only the
# write of its incremental elements, then let the following writes succeed.
for file in rules.nft update.nft 90-routepolicy.conf; do
	cp "$tmp/tmp/routepolicy/$file" "$tmp/$file.before"
done
for tool in awk cat; do
	real=$(command -v "$tool")
	cat >"$tmp/bin/$tool" <<'EOF'
#!/bin/sh
out=$(readlink /proc/$$/fd/1)
case "$out" in
	*/render.??????/update.nft)
		case "$(tail -c 60 "$out")" in
			*'static_default4 { ')
				printf '103.200.128.0'
				echo short >"$ROUTEPOLICY_ROOT/fault"
				case "$0" in */awk) exit 0 ;; *) exit 73 ;; esac
			;;
		esac
	;;
esac
EOF
	printf 'exec "%s" "$@"\n' "$real" >>"$tmp/bin/$tool"
	chmod +x "$tmp/bin/$tool"
done
if render_with ''; then echo 'published an incomplete default set' >&2; exit 1; fi
test -s "$tmp/fault"
for file in rules.nft update.nft 90-routepolicy.conf; do
	cmp "$tmp/$file.before" "$tmp/tmp/routepolicy/$file"
done
rm "$tmp/bin/awk" "$tmp/bin/cat"
render_with '' || { cat "$tmp/render.out" >&2; exit 1; }
cmp "$tmp/update.nft.before" "$tmp/tmp/routepolicy/update.nft"

printf 'render tests: passed\n'
