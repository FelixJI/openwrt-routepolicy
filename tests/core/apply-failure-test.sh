#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
LIBEXEC=${TEST_APPLY_LIBEXEC:-$ROOT/routepolicy/files/usr/libexec/routepolicy}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-apply-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/etc/config" "$tmp/etc/routepolicy/user.d" "$tmp/etc/routepolicy/managed.d/current" "$tmp/etc/routepolicy/managed.d/previous" "$tmp/etc/smartdns/conf.d"
: >"$tmp/etc/config/routepolicy"; printf 'sentinel\n' >"$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
if TEST_NFT_ABSENT=1 TEST_NFT_FAIL_CHECK=1 PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/libexec/routepolicy/apply" >/dev/null 2>&1; then
	printf 'apply unexpectedly succeeded after nft preflight failure\n' >&2; exit 1
fi
grep -Fxq sentinel "$tmp/etc/smartdns/conf.d/90-routepolicy.conf" || { printf 'failed apply changed SmartDNS fragment\n' >&2; exit 1; }
[ ! -e "$tmp/etc/routepolicy/state/applied" ] || { printf 'failed apply wrote applied state\n' >&2; exit 1; }
# Validation must reject before any kernel mutation, even when sources are ready.
: >"$tmp/ip.log"; : >"$tmp/nft.log"
if TEST_STRICT=broken TEST_NFT_ABSENT=1 TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" \
	PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$LIBEXEC/apply" >"$tmp/invalid-result" 2>&1; then
	printf 'apply ignored invalid strict_enforcement\n' >&2; exit 1
fi
grep -Fq 'strict_enforcement' "$tmp/invalid-result"
if grep -Eq ' (add|del|replace|flush) |^-f |^delete ' "$tmp/ip.log" "$tmp/nft.log"; then
	printf 'invalid configuration caused kernel mutation\n' >&2; exit 1
fi
[ ! -e "$tmp/etc/routepolicy/state/applied" ]
# The LuCI lifecycle must recheck the requested switch under the writer lock.
# Reusing the normal apply/teardown modes would admit a global pending delta.
mkdir -p "$tmp/web"
cat >"$tmp/web/uci" <<'EOF'
#!/bin/sh
case "$*" in
	'-q changes routepolicy')
		case "${TEST_DELTA:-}" in failed) exit 1 ;; staged) echo "routepolicy.main.enabled='0'"; exit 0 ;; esac ;;
	'-q get routepolicy.main.enabled') echo "${TEST_ENABLED:-1}"; exit 0 ;;
esac
exec "$TEST_UCI" "$@"
EOF
chmod +x "$tmp/web/uci"
reject_reapply() {
	: >"$tmp/ip.log"; : >"$tmp/nft.log"
	if TEST_UCI="$ROOT/tests/core/stubs/uci" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" \
		PATH="$tmp/web:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		ROUTEPOLICY_OUTPUT=json "$LIBEXEC/apply" reapply "$1" >"$tmp/rejected" 2>&1; then
		printf 'unexpected reapply success\n' >&2; exit 1
	fi
	grep -Fq '"ok":false' "$tmp/rejected"
	grep -Fq "$2" "$tmp/rejected" || { cat "$tmp/rejected"; exit 1; }
	if grep -Eq ' (add|del|replace|flush) |^-f |^delete ' "$tmp/ip.log" "$tmp/nft.log"; then exit 1; fi
	grep -Fxq sentinel "$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
}
TEST_ENABLED=0 TEST_DELTA=staged reject_reapply 0 '未提交'
TEST_DELTA=failed reject_reapply 1 '读取'
reject_reapply 0 '开关'
TEST_ENABLED=broken reject_reapply broken '开关'
mkdir -p "$tmp/var/run/rpcd/snapshot-delta"
reject_reapply 1 '确认'
rmdir "$tmp/var/run/rpcd/snapshot-delta"
TEST_STRICT=broken reject_reapply 1 'strict_enforcement'
printf '10.1.0.0/16\n' >"$tmp/etc/routepolicy/user.d/ipv4-policy.list"
reject_reapply 1 'ipv4-policy.list'
grep -Fq '策略 IPv4/CIDR' "$tmp/rejected"

printf 'apply failure tests: passed (nft preflight and invalid configuration preserve runtime)\n'
