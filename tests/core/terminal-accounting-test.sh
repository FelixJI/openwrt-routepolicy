#!/bin/sh
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
lib="$ROOT/routepolicy/files/usr/libexec/routepolicy"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-terminal-accounting.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

cat >"$tmp/identity" <<'EOF'
T 1796124200
I br-lan
M 02:00:00:00:00:01
S addresses available
S gateway4 available
S gateway6 available
S neighbors available
A 7: br-lan inet 192.0.2.1/24
G 192.0.2.2
N 192.0.2.2 lladdr 02:00:00:00:00:02 REACHABLE
N 192.0.2.10 lladdr 02:00:00:00:00:10 REACHABLE
N 192.0.2.11 lladdr 02:00:00:00:00:10 REACHABLE
N 192.0.2.20 lladdr 02:00:00:00:00:20 REACHABLE
P lan br-lan true lan
P default br-lan true wan
P policy eth2 true usbwan
H default 192.0.2.2
EOF
cat >"$tmp/paths" <<'EOF'
F available
K up available
K via available
K down available
K dst available
J up elements = { "eth2" . 192.0.2.10 . 02:00:00:00:00:10 . 10 counter packets 10 bytes 18446744073709551615 expires 110s,
J up    "eth2" . 192.0.2.10 . 02:00:00:00:00:99 . 11 counter packets 10 bytes 12000 expires 120s,
J up    "eth2" . 192.0.2.10 . 02:00:00:00:00:10 . 12 counter packets 10 bytes 13000 expires 0s }
J via elements = { 192.0.2.10 . 02:00:00:00:00:10 . 20 . 192.0.2.2 counter packets 2 bytes 222 expires 8s,
J via    192.0.2.10 . 02:00:00:00:00:10 . 30 . 192.0.2.20 counter packets 3 bytes 333 expires 280s,
J via    192.0.2.10 . 02:00:00:00:00:10 . 40 . 192.0.2.77 counter packets 4 bytes 444 expires 160s,
J via    192.0.2.10 . 02:00:00:00:00:10 . 50 . 192.0.2.2 counter packets 5 bytes 111 expires 160s,
J via    192.0.2.10 . 02:00:00:00:00:10 . 60 . 192.0.2.2 counter packets 6 bytes 90 expires 160s }
J dst elements = { 192.0.2.10 . 20 . 203.0.113.10 expires 8s,
J dst    192.0.2.10 . 30 . 192.0.2.20 expires 280s,
J dst    192.0.2.10 . 40 . 192.0.2.77 expires 160s,
J dst    192.0.2.10 . 50 . 192.0.2.2 expires 160s,
J dst    192.0.2.10 . 60 . 192.0.2.2 expires 0s }
J down elements = { "eth2" . 192.0.2.10 . 02:00:00:00:00:77 . 10 counter packets 20 bytes 9876 expires 110s,
J down    "br-lan" . 192.0.2.10 . 02:00:00:00:00:02 . 20 counter packets 5 bytes 555 expires 100s,
J down    "br-lan" . 192.0.2.10 . 02:00:00:00:00:20 . 30 counter packets 6 bytes 666 expires 100s,
J down    "br-lan" . 192.0.2.10 . 02:00:00:00:00:02 . 50 counter packets 7 bytes 222 expires 100s,
J down    "br-lan" . 192.0.2.10 . 02:00:00:00:00:02 . 60 counter packets 8 bytes 80 expires 100s,
J down    "br-lan" . 192.0.2.10 . 02:00:00:00:00:02 . 21 counter packets 50 bytes 55555 expires 100s }
EOF
{
	printf 'W available\nC 2026-12-01 91/2030\n'
	printf 'B 4 02:00:00:00:00:10 192.0.2.10 18446744073709551615 9007199254740993\n'
	printf 'B 4 02:00:00:00:00:10 192.0.2.11 3 1\n'
	printf 'B 4 02:00:00:00:00:10 192.0.2.22 4 77\n'
} >"$tmp/nlbw"

snapshot() { awk -f "$lib/terminal-accounting.awk" -f "$lib/system-terminals.awk" "$@"; }
snapshot "$tmp/identity" "$tmp/paths" "$tmp/nlbw" >"$tmp/good.json"
printf 'D saturated\n' >"$tmp/nlbw-capacity"
snapshot "$tmp/identity" "$tmp/paths" "$tmp/nlbw" "$tmp/nlbw-capacity" >"$tmp/nlbw-capacity.json"
printf 'B malformed-record\n' >>"$tmp/nlbw"
printf 'P policy eth2 false usbwan\n' >"$tmp/role-change"
snapshot "$tmp/identity" "$tmp/paths" "$tmp/nlbw" "$tmp/role-change" >"$tmp/malformed.json"
snapshot "$tmp/identity" >"$tmp/missing.json"
awk 'BEGIN {
	print "F available\nK up available\nK via available\nK down available\nK dst available"
	for(i=1;i<=512;i++) printf "J up %s\"eth2\" . 192.0.2.10 . 02:00:00:00:00:10 . %d counter packets 1 bytes 100 expires 299s%s\n", (i==1 ? "elements = { " : ""), i, (i==512 ? " }" : ",")
}' >"$tmp/capacity"
snapshot "$tmp/identity" "$tmp/capacity" >"$tmp/capacity.json"
python3 -B - "$tmp" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
good, malformed, missing, capacity = [json.loads((root / (name + '.json')).read_text()) for name in ('good', 'malformed', 'missing', 'capacity')]
terminal = next(row for row in good['items'] if row['mac'] == '02:00:00:00:00:10')
assert terminal['usage'] == [{'family': 4, 'addresses': '192.0.2.10,192.0.2.11',
                              'download_bytes': '18446744073709551618', 'upload_bytes': '9007199254740994'}], terminal
assert good['accounting']['terminal']['period_start'] == '2026-12-01'
assert good['accounting']['terminal']['saturated'] is False
assert json.loads((root / 'nlbw-capacity.json').read_text())['accounting']['terminal']['saturated'] is True
paths = {(p['role'], p['iif'], p['oif']): (p['upload_bytes'], p['download_bytes']) for p in terminal['paths']}
assert paths == {
    ('policy', 'br-lan', 'eth2'): ('18446744073709551615', None),
    ('policy', 'eth2', 'br-lan'): (None, '9876'),
    ('default', 'br-lan', 'br-lan'): ('222', '555'),
    ('lan', 'br-lan', 'br-lan'): ('444', '888'),
    ('unknown', 'br-lan', 'br-lan'): ('534', '80'),
}, paths
assert good['accounting']['paths']['unmatched'] is True
assert malformed['accounting']['terminal']['state'] == 'invalid'
terminal = next(row for row in malformed['items'] if row['mac'] == '02:00:00:00:00:10')
assert not terminal['usage']
assert all(path_row['role'] != 'policy' for path_row in terminal['paths'])
assert missing['accounting']['terminal']['state'] == missing['accounting']['paths']['state'] == 'unavailable'
assert missing['items']
assert capacity['accounting']['paths']['saturated'] is True
terminal = next(row for row in capacity['items'] if row['mac'] == '02:00:00:00:00:10')
assert terminal['paths'] == [{'iif': 'br-lan', 'oif': 'eth2', 'role': 'policy',
                              'download_bytes': None, 'upload_bytes': '51200'}], terminal
PY

printf '%s\n' 'terminal accounting contract tests: passed'
