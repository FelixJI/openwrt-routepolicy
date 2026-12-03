#!/bin/sh

set -eu
HERE=$(CDPATH='' cd -- "$(dirname "$0")" && pwd)
command -v node >/dev/null 2>&1 || {
	printf '%s\n' '核心测试需要 Node.js，请先将 node 加入 PATH。' >&2
	exit 127
}
if [ "$(uname -s)" = Linux ]; then
	export PATH="$HERE/fixture-bin:$PATH"
fi
sh "$HERE/site-reader-test.sh"
"$HERE/common-test.sh"
"$HERE/user-list-test.sh"
"$HERE/cli-contract-test.sh"
sh "$HERE/uninstall-test.sh"
sh "$HERE/lifecycle-test.sh"
sh "$HERE/ownership-boot-test.sh"
sh "$HERE/managed-recovery-test.sh"
sh "$HERE/resolver-test.sh"
sh "$HERE/init-verification-test.sh"
"$HERE/init-lifecycle-test.sh"
"$HERE/init-topology-test.sh"
"$HERE/init-transaction-test.sh"
"$HERE/init-dns-test.sh"
sh "$HERE/init-dns-test.sh" --exit-archive
sh "$HERE/init-dns-test.sh" --web-exit
sh "$HERE/init-dns-test.sh" --restore-cancel
sh "$HERE/init-dns-test.sh" --restore-confirmed
sh "$HERE/init-dns-test.sh" --exit-managed
sh "$HERE/init-dns-test.sh" --exit-disabled
sh "$HERE/firmware-backup-test.sh"
sh "$HERE/init-dns-listener-test.sh"
sh "$HERE/init-dns-structure-test.sh"
sh "$HERE/init-dns-include-test.sh"
sh "$HERE/init-dns-shutdown-test.sh"
sh "$HERE/writer-gate-test.sh"
"$HERE/status-contract-test.sh"
sh "$HERE/system-snapshot-test.sh"
sh "$HERE/terminal-accounting-test.sh"
python3 -B "$HERE/nlbw-snapshot-test.py"
"$HERE/observe-contract-test.sh"
"$HERE/warm-state-test.sh"
"$HERE/live-snapshot-test.sh"
"$HERE/mark-conflict-test.sh"
"$HERE/validate-test.sh"
"$HERE/render-test.sh"
"$HERE/source-accounting-test.sh"
"$HERE/nft-syntax-test.sh"
"$HERE/nft-rebuild-test.sh"
"$HERE/apply-failure-test.sh"
"$HERE/apply-route-test.sh"
sh "$HERE/apply-recovery-test.sh"
sh "$HERE/apply-init-interruption-test.sh"
sh "$HERE/apply-init-interruption-test.sh" --ordinary
"$HERE/active-catalog-test.sh"
"$HERE/update-route-test.sh"
"$HERE/import-legacy-test.sh"
"$HERE/smartdns-lifecycle-test.sh"
"$HERE/smartdns-management-test.sh"
sh "$HERE/smartdns-package-test.sh"
