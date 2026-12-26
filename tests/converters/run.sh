#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
CONVERTERS="$ROOT/routepolicy/files/usr/libexec/routepolicy/converters"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-converter-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

pass=0
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_conversion() {
	name=$1 converter=$2 input=$3 expected=$4
	printf '%s' "$input" >"$tmp/input"
	"$CONVERTERS/$converter" "$tmp/input" >"$tmp/actual" || fail "$name converter exited nonzero"
	printf '%s' "$expected" >"$tmp/expected"
	cmp -s "$tmp/expected" "$tmp/actual" || { diff -u "$tmp/expected" "$tmp/actual" >&2 || true; fail "$name output mismatch"; }
	pass=$((pass + 1))
}

assert_conversion plain-domain plain-domain \
'Example.COM
*.sub.example.com.
bad_domain.example
example.com
' \
'example.com
sub.example.com
'

assert_conversion plain-ipv4 plain-ipv4 \
'8.8.8.8
1.2.3.99/24
10.0.0.1
100.64.1.1
203.0.113.1
2001:db8::1
' \
'1.2.3.0/24
8.8.8.8
'

# Switching repeatedly between neighboring public and reserved blocks must
# not reuse a previous host decision for an exception or a broader prefix.
assert_conversion ipv4-boundaries plain-ipv4 \
'203.0.112.255
203.0.112.11
203.0.113.0
203.0.112.255/23
203.0.114.0
203.0.113.255
203.0.112.11/32
203.0.112.12 # note
203.0.112.13/25
203.0.112.256
203.0.112.1e1
0.0.0.0
100.63.255.255
100.64.0.0
100.128.0.0
' \
'100.128.0.0
100.63.255.255
203.0.112.0/25
203.0.112.11
203.0.112.12
203.0.112.255
203.0.114.0
'

printf '8.8.8.8\n8.8.8.9\n8.8.8.8/6\n' >"$tmp/mixed"
rc=0
ROUTEPOLICY_CONVERTER_STRICT=1 "$CONVERTERS/plain-ipv4" <"$tmp/mixed" >"$tmp/actual" 2>"$tmp/error" || rc=$?
if [ "$rc" -ne 3 ] || [ -s "$tmp/actual" ]; then
	fail 'strict IPv4 input published entries before an invalid prefix'
fi
pass=$((pass + 1))

# No suffix outside the canonical 0..255 spelling can bypass parsing after
# a public host. A shorter dotted prefix must not admit a different network.
assert_conversion ipv4-suffix plain-ipv4 \
'103.200.12.2
103.200.12.0
103.200.12.255
103.200.12.256
103.200.12.002
103.200.12.+4
103.200.12.1e1
103.200.12.3/30
103.200.12.9 # note
103.200.120.2
103.200.1200.1
103.200.12.
' \
'103.200.12.0
103.200.12.0/30
103.200.12.2
103.200.12.255
103.200.12.9
103.200.120.2
'

assert_conversion hosts-domain hosts-domain \
'0.0.0.0 Ads.Example.com tracker.example.com
127.0.0.1 localhost
::1 ipv6.example.com
' \
'ads.example.com
tracker.example.com
'

assert_conversion adblock-domain adblock-domain \
'[Adblock Plus 2.0]
||Ads.Example.com^
@@||allowed.example.com^
! comment
' \
'ads.example.com
'

assert_conversion dnsmasq-domain dnsmasq-domain \
'server=/Example.com/1.1.1.1
address=/ads.example.com/#
bogus-nxdomain=1.2.3.4
' \
'ads.example.com
example.com
'

assert_conversion clash-domain clash-domain \
'DOMAIN-SUFFIX,Example.com
DOMAIN,www.example.net
DOMAIN-KEYWORD,unsafe
IP-CIDR,8.8.8.0/24
' \
'example.com
www.example.net
'

assert_conversion clash-ipv4 clash-ipv4 \
'IP-CIDR,8.8.8.8/24,no-resolve
IP-CIDR,192.168.0.0/16
IP-CIDR6,2001:db8::/32
DOMAIN-SUFFIX,example.com
' \
'8.8.8.0/24
'

printf '<!doctype html><html>error</html>\n' >"$tmp/html"
if "$CONVERTERS/plain-domain" "$tmp/html" >/dev/null 2>&1; then fail 'HTML page was accepted'; fi
pass=$((pass + 1))

printf 'good.example\nbad_domain.example\n' >"$tmp/strict"
if ROUTEPOLICY_CONVERTER_STRICT=1 "$CONVERTERS/plain-domain" "$tmp/strict" >/dev/null 2>&1; then fail 'strict mode accepted an invalid entry'; fi
pass=$((pass + 1))

(
	cd "$tmp"
	printf 'file.example\n' >expected
	for filename in 'feed=office.list' '-weekly.list'; do
		cp expected "./$filename"
		printf 'stdin.example\n' | "$CONVERTERS/plain-domain" "$filename" >actual
		cmp -s expected actual || fail "conversion did not use the named file: $filename"
	done
	printf 'file.example\n' | "$CONVERTERS/plain-domain" >actual
	cmp -s expected actual || fail 'conversion without a file did not use stdin'
)
pass=$((pass + 3))

# A final, unterminated multi-domain row follows many lines of output.
# A later invalid row must still prevent publishing even a valid prefix.
awk 'BEGIN {for(i=0;i<257;i++) print "server=/node" i ".example/1.1.1.1"; printf "address=/z.example/a.example/#"}' >"$tmp/many"
awk 'BEGIN {for(i=0;i<257;i++) print "node" i ".example"; print "a.example"; print "z.example"}' | LC_ALL=C sort >"$tmp/expected"
ROUTEPOLICY_CONVERTER_STRICT=1 "$CONVERTERS/dnsmasq-domain" "$tmp/many" >"$tmp/actual"
cmp -s "$tmp/expected" "$tmp/actual" || fail 'lost entries in a long domain stream'
printf '\ninvalid\n' >>"$tmp/many"
if ROUTEPOLICY_CONVERTER_STRICT=1 "$CONVERTERS/dnsmasq-domain" "$tmp/many" >"$tmp/actual" 2>/dev/null || [ -s "$tmp/actual" ]; then
	fail 'strict mode published a valid prefix before a late error'
fi
pass=$((pass + 2))

# BusyBox awk and sort can return success after a partial write to a file.
# Simulate a complete, valid first line and also check producer failures in a pipe.
printf '8.8.8.8\n9.9.9.9\n' >"$tmp/two"
mkdir "$tmp/bin"
for tool in awk sort; do
	real=$(command -v "$tool")
	cat >"$tmp/bin/$tool" <<'EOF'
#!/bin/sh
if [ "$FAULT" = producer ]; then
	printf '8.8.8.8\n'
	exit 73
fi
if [ -f /dev/stdout ]; then
	printf '8.8.8.8\n'
	exit 0
fi
exec "$REAL_TOOL" "$@"
EOF
	chmod +x "$tmp/bin/$tool"
	REAL_TOOL="$real" PATH="$tmp/bin:$PATH" FAULT=short "$CONVERTERS/plain-ipv4" "$tmp/two" >"$tmp/actual"
	cmp -s "$tmp/two" "$tmp/actual" || fail "accepted $tool short write"
	if REAL_TOOL="$real" PATH="$tmp/bin:$PATH" FAULT=producer "$CONVERTERS/plain-ipv4" "$tmp/two" >"$tmp/actual" 2>/dev/null; then
		fail "swallowed $tool producer error"
	fi
	rm "$tmp/bin/$tool"
done
if "$CONVERTERS/plain-ipv4" "$tmp/two" >/dev/full 2>/dev/null; then fail 'missed failed output write'; fi
pass=$((pass + 5))

printf 'converter tests: %s passed\n' "$pass"
