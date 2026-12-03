#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)

if ! command -v nft >/dev/null 2>&1; then
	printf '%s\n' 'nft syntax test: skipped (nft not installed)'
	exit 0
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-nft-syntax-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/etc/config" "$tmp/etc/routepolicy/user.d" \
	"$tmp/etc/routepolicy/managed.d/current" "$tmp/etc/routepolicy/managed.d/previous"
: >"$tmp/etc/config/routepolicy"

render_rules() {
	TEST_ROUTE_LOCAL_TRAFFIC=1 TEST_SOURCE_ACCOUNTING=$1 \
		PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
		ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
		"$ROOT/routepolicy/files/usr/libexec/routepolicy/render" >/dev/null
}

render_rules 1

rules="$tmp/tmp/routepolicy/rules.nft"
update="$tmp/tmp/routepolicy/update.nft"
if [ "$(id -u)" -eq 0 ]; then
	nft -c -f "$rules"
	if [ "${TEST_NFT_ISOLATED:-0}" = 1 ]; then
		if nft list table inet routepolicy >/dev/null 2>&1; then
			printf 'isolated commit test requires an empty routepolicy table namespace\n' >&2; exit 1
		fi
		# Dry-run accepts some context-invalid expressions that commit rejects.
		nft -f "$rules"
		nft -f "$update"
		nft add element inet routepolicy source_ingress4 '{ "br-test" . 192.0.2.9 }'
		render_rules 0
		nft -f "$update"
		if nft list table inet routepolicy | grep -Eq 'terminal_(up4|via4|down4|dst4|forward)'; then
			printf 'disabling terminal accounting left owned objects behind\n' >&2; exit 1
		fi
		nft list set inet routepolicy source_ingress4 | grep -Fq 192.0.2.9
		render_rules 1
		nft -f "$update"
		nft list chain inet routepolicy terminal_forward >/dev/null
		nft delete table inet routepolicy
	fi
elif command -v unshare >/dev/null 2>&1 && unshare -Urn true 2>/dev/null; then
	# Check the rendered rules with CAP_NET_ADMIN confined to a new network namespace.
	unshare -Urn nft -c -f "$rules"
elif command -v sudo >/dev/null 2>&1; then
	sudo -- nft -c -f "$rules"
else
	printf '%s\n' 'nft syntax test: skipped (CAP_NET_ADMIN/root unavailable)'
	exit 0
fi

printf '%s\n' 'nft syntax test: passed'
