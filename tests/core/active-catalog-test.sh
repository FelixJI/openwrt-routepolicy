#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-active-catalog-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/etc/config" "$tmp/etc/init.d" "$tmp/etc/smartdns/conf.d" \
	"$tmp/etc/routepolicy/user.d" "$tmp/etc/routepolicy/managed.d/current" \
	"$tmp/etc/routepolicy/managed.d/previous" "$tmp/tmp/routepolicy/active"
: >"$tmp/etc/config/routepolicy"

fail() {
	printf 'active catalog contract failed: %s\n' "$1" >&2
	exit 1
}

cat >"$tmp/etc/init.d/smartdns" <<'EOF'
#!/bin/sh
[ -z "${TEST_SMARTDNS_LOG:-}" ] || printf '%s\n' "$*" >>"$TEST_SMARTDNS_LOG"
mkdir -p "$ROUTEPOLICY_ROOT/var/etc/smartdns"
if [ -f "$ROUTEPOLICY_ROOT/etc/smartdns/conf.d/90-routepolicy.conf" ]; then
	printf '%s\n' 'conf-file /etc/smartdns/conf.d/90-routepolicy.conf' >"$ROUTEPOLICY_ROOT/var/etc/smartdns/smartdns.conf"
else
	: >"$ROUTEPOLICY_ROOT/var/etc/smartdns/smartdns.conf"
fi
[ "${TEST_SMARTDNS_RELOAD_FAIL:-0}" != 1 ]
EOF
chmod +x "$tmp/etc/init.d/smartdns"

printf '%s\n' old.example >"$tmp/tmp/routepolicy/active/domain-policy.list"
printf '%s\n' old-default.example >"$tmp/tmp/routepolicy/active/domain-default.list"
printf '%s\n' old-generation >"$tmp/tmp/routepolicy/active/generation"
printf '%s\n' new.example >"$tmp/etc/routepolicy/user.d/domain-policy.list"
printf '%s\n' new-default.example >"$tmp/etc/routepolicy/user.d/domain-default.list"
: >"$tmp/ip.log"; : >"$tmp/nft.log"; : >"$tmp/uci.log"

run_apply() {
	TEST_NFT_ABSENT="${ABSENT:-1}" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" TEST_UCI_LOG="$tmp/uci.log" \
		PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		"$LIBEXEC/apply" "$@"
}

# Compare manual input, not merged files, timestamps or set cardinality.
rules="$tmp/etc/routepolicy/user.d"
runtime="$tmp/tmp/routepolicy"
snapshot="$runtime/manual-inputs"
mkdir -p "$tmp/proc/sys/kernel/random"
printf '%s\n' 00000000-0000-4000-8000-000000000001 >"$tmp/proc/sys/kernel/random/boot_id"
printf '%s\n' 203.0.115.18 >"$rules/ipv4-default.list"
manual_status() {
	TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" TEST_UCI_LOG="$tmp/uci.log" \
		PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		"$ROOT/routepolicy/files/usr/sbin/routepolicyctl" "${2:-status-overview}" --json >"$tmp/status"
	python3 - "$tmp/status" "$1" <<'PY'
import json, sys
with open(sys.argv[1]) as f:
    raw = f.read()
status = json.loads(raw)
assert status["service"]["applied"] is True, status["service"]
changed = sys.argv[2].split()
expected = None if changed == ["unknown"] else {
    k: "changed" if k in changed else "same"
    for k in ["domain-policy", "domain-default", "ipv4-policy", "ipv4-default"]
}
assert status["manual_rules"] == expected, (status["manual_rules"], expected)
assert all(value not in raw for value in ["203.0.115.", ".example", "/user.d", "manual-inputs"])
PY
}
save_list() {
	printf '%s' "$2" | PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
		ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/user-list" write "$1" >/dev/null
}

run_apply >/dev/null
# Stage an edit only while the real renderer runs. Checking "changes" at
# entry and again before publication cannot detect an edit already reverted.
(
	mkdir "$tmp/web" "$tmp/bin"
	ln -s "$LIBEXEC"/* "$tmp/web/"
	rm "$tmp/web/render"
	cat >"$tmp/web/render" <<'EOF'
#!/bin/sh
set -eu
case "$TEST_EDIT" in
	snapshot-*) mkdir -p "$ROUTEPOLICY_ROOT/var/run/rpcd/$TEST_EDIT" ;;
	*) echo "$TEST_EDIT" >"$ROUTEPOLICY_ROOT/edit" ;;
esac
"$TEST_LIBEXEC/render" "$@"
if [ "$TEST_EDIT" = transient ]; then rm "$ROUTEPOLICY_ROOT/edit"; fi
EOF
	cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
if [ -s "$ROUTEPOLICY_ROOT/edit" ]; then
	case "$*" in
		'-q get routepolicy.main.route_local_traffic') echo 1; exit 0 ;;
		"-q show $ROUTEPOLICY_ROOT/etc/config/routepolicy")
			if [ "$TEST_EDIT" = committed ]; then echo "routepolicy.main.route_local_traffic='1'"; exit 0; fi ;;
		'-q changes network')
			[ "$TEST_EDIT" != failed ] || exit 1
			if [ "$TEST_EDIT" = network ]; then echo "network.lan.device='br-test'"; exit 0; fi ;;
		'-q changes '*)
			if [ "$3" = "$TEST_EDIT" ]; then echo "$3.main.route_local_traffic='1'"; exit 0; fi ;;
	esac
fi
exec "$TEST_UCI" "$@"
EOF
	chmod +x "$tmp/web/render" "$tmp/bin/uci"
	cp "$runtime/active/generation" "$tmp/before"
	cp "$tmp/etc/routepolicy/state/applied" "$tmp/receipt"
	export TEST_LIBEXEC="$LIBEXEC" TEST_UCI="$ROOT/tests/core/stubs/uci" ROUTEPOLICY_ROOT="$tmp" \
		ROUTEPOLICY_LIBEXEC="$tmp/web" TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" \
		TEST_NFT_ABSENT=0 PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_OUTPUT=json
	mkdir -p "$tmp/var/run/rpcd/snapshot-late"
	for edit in routepolicy network firewall dhcp smartdns failed committed snapshot-files snapshot-delta; do
		: >"$tmp/ip.log"; : >"$tmp/nft.log"
		if TEST_EDIT=$edit "$LIBEXEC/apply" reapply 1 >"$tmp/result"; then fail "published despite $edit"; fi
		grep -Fq '"ok":false' "$tmp/result"
		case "$edit" in
			snapshot-*) grep -q '确认' "$tmp/result"; rmdir "$tmp/var/run/rpcd/$edit" ;;
			committed) grep -q '已提交的配置有变化' "$tmp/result"; rm "$tmp/edit" ;;
			failed) grep -q '读取 network' "$tmp/result"; rm "$tmp/edit" ;;
			*) grep -q "$edit 有未提交" "$tmp/result"; grep -Fxq "$edit" "$tmp/edit"; rm "$tmp/edit" ;;
		esac
		if grep -Eq ' (add|del|replace|flush) |^-f |^delete ' "$tmp/ip.log" "$tmp/nft.log"; then fail 'late edit wrote kernel'; fi
		cmp "$runtime/active/generation" "$tmp/before"; cmp "$tmp/etc/routepolicy/state/applied" "$tmp/receipt"
		[ ! -e "$tmp/etc/routepolicy/state/apply-intent" ]
	done
	TEST_EDIT=transient "$LIBEXEC/apply" reapply 1 >"$tmp/result"
	grep -Fq '"ok":true' "$tmp/result"
	[ ! -e "$tmp/edit" ]
	grep -Fq 'local IPv4 routing disabled' "$runtime/rules.nft" || fail 'transient edit reached output'
	grep -Fq 'local IPv4 routing disabled' "$runtime/update.nft" || fail 'transient edit reached incremental rules'
	rmdir "$tmp/var/run/rpcd/snapshot-late"
	printf 'manual reapply: concurrent native edits and recovery passed\n'
)
manual_status ''
# This private invocation replaces the overview inside a destination query.
# The ordinary CLI and rpcd status responses must not include any list data.
cc -std=c99 -Wall -Wextra -Werror "$ROOT/routepolicy/src/observe-nft.c" -ljson-c -o "$tmp/observe-nft"
export ROUTEPOLICY_OBSERVE_NFT="$tmp/observe-nft"
destination_inputs() {
	TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" TEST_UCI_LOG="$tmp/uci.log" \
		PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		ROUTEPOLICY_OUTPUT=json "$LIBEXEC/status" overview destination4 >"$tmp/lookup"
	python3 - "$tmp/lookup" "$runtime/active/generation" "$1" <<'PY'
import json, sys
from pathlib import Path
raw = Path(sys.argv[1]).read_text()
assert all(value not in raw for value in ["new.example", "/user.d", "manual-inputs", "private-comment"])
result = json.loads(raw)
assert result["ok"] and result["nft_table"]
actual = result["manual_inputs"]
mode = sys.argv[3]
if mode == "unavailable":
    assert actual is None
    sys.exit()
expected = dict(generation=Path(sys.argv[2]).read_text().strip(), saved_default4=[3405804306, 3405804306],
                applied_default4=[3405804306, 3405804306], saved_policy4=[], applied_policy4=[])
if mode == "installed":
    expected.update(saved_default4=[], applied_default4=[])
if mode == "changed":
    expected.update(saved_default4=[], saved_policy4=[3405804288, 3405804543])
if mode == "invalid":
    expected.update(saved_policy4=None)
if mode == "interrupted":
    expected.update(saved_default4=None, applied_default4=None)
if mode == "unproven":
    expected.update(applied_default4=None, applied_policy4=None)
assert actual == expected, (actual, expected)
PY
}
destination_inputs same

# The private stream contains only validated, normalized lists. Missing
# applied proof must not erase a separately readable saved file.
(
	export TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" TEST_UCI_LOG="$tmp/uci.log" \
		PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		ROUTEPOLICY_FW4_FLAG="$tmp/flag" ROUTEPOLICY_OUTPUT=json
	cat >"$tmp/flag" <<'EOF'
#!/bin/sh
[ "$1" = generation ] || exit 1
cat "$ROUTEPOLICY_ROOT/nft-gen"
EOF
	chmod +x "$tmp/flag"
	printf '33\n' >"$tmp/nft-gen"
	stream() {
		"$LIBEXEC/status" overview domain-inputs >"$tmp/domains"
	}
	check_domains() {
		stream
		python3 - "$tmp/domains" "$runtime/active/generation" "$@" <<'PY'
from pathlib import Path
import sys
data = Path(sys.argv[1]).read_bytes()
gen = Path(sys.argv[2]).read_text().strip()
expected = f"H\t1\t{gen}\t33\n"
for label, value in zip(["saved_default", "saved_policy", "applied_default", "applied_policy"], sys.argv[3:]):
    entries = value.split()
    body = "".join(row + "\n" for row in entries)
    sizes = "-\t-" if value == "-" else f"{len(entries)}\t{len(body)}"
    expected += label + "\t" + sizes + "\n" + ("" if value == "-" else body)
assert data == (expected + "T\t1\n").encode(), data[:300]
PY
	}
	check_domains new-default.example new.example new-default.example new.example
	printf '  *.New.Example. # private-comment\r\nnew.example\n; skip\nzz.tail.example' >"$rules/domain-policy.list"
	rm "$rules/domain-default.list"
	check_domains '' 'new.example zz.tail.example' new-default.example new.example
	printf ' \t\r\n' >"$rules/domain-default.list"
	printf 'new.example\nnot.a.domain/\n' >"$rules/domain-policy.list"
	check_domains '' - new-default.example new.example
	printf ' # private-comment\r\n; skip\n\t' >"$rules/domain-policy.list"
	check_domains '' '' new-default.example new.example
	printf 'good.test\000invalid\n' >"$rules/domain-policy.list"
	check_domains '' - new-default.example new.example
	head -c 262145 /dev/zero | tr '\000' ' ' >"$rules/domain-policy.list"
	check_domains '' - new-default.example new.example
	rm "$rules/domain-policy.list"
	ln -s "$rules/domain-default.list" "$rules/domain-policy.list"
	check_domains '' - new-default.example new.example
	rm "$rules/domain-policy.list"
	printf 'z.example\na.example\na.example\n' >"$rules/domain-policy.list"
	check_domains '' 'a.example z.example' new-default.example new.example
	printf 'changed.example.' >"$rules/domain-policy.list"
	mv "$snapshot/domain-default.saved" "$tmp/detached-domain"
	check_domains '' changed.example - -
	mv "$tmp/detached-domain" "$snapshot/domain-default.saved"
	mkdir "$runtime/apply.lock"
	if stream; then fail 'busy manual domain lookup'; fi
	rmdir "$runtime/apply.lock"

	# Change a saved file after capture, while conversion is still running.
	mkdir "$tmp/domain-reader" "$tmp/domain-reader/converters"
	ln -s "$LIBEXEC/common" "$tmp/domain-reader/common"
	cat >"$tmp/domain-reader/converters/plain-domain" <<'EOF'
#!/bin/sh
case "$TEST_CHANGE" in
	saved) printf 'other.example\n' >"$ROUTEPOLICY_ROOT/etc/routepolicy/user.d/domain-policy.list" ;;
	nft) printf '44\n' >"$ROUTEPOLICY_ROOT/nft-gen" ;;
esac
exec "$TEST_DOMAINS" "$@"
EOF
	chmod +x "$tmp/domain-reader/converters/plain-domain"
	export TEST_DOMAINS="$LIBEXEC/converters/plain-domain"
	for change in saved nft; do
		# Exercise the legacy conversion branch for each injected change.
		printf 'changed.example.' >"$rules/domain-policy.list"
		if TEST_CHANGE=$change ROUTEPOLICY_LIBEXEC="$tmp/domain-reader" stream; then fail "mixed domain inputs: $change"; fi
		if grep -q '^T' "$tmp/domains"; then fail 'committed inconsistent manual domains'; fi
	done
	printf 'new-default.example\n' >"$rules/domain-default.list"
	printf 'new.example\n' >"$rules/domain-policy.list"
	printf 'manual domain evidence contract passed.\n'
)

# Both manual comparison and the private address evidence must continue to
# describe the running table when a separate native edit is pending.
(
	export TEST_UCI="$ROOT/tests/core/stubs/uci" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_OUTPUT=json \
		PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH"
	cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
case "$*" in
	'-q changes routepolicy') echo "routepolicy.main.route_table='201'"; echo "routepolicy.note.label='private-edit'"; exit ;;
	'-q get routepolicy.main.route_table') echo 201; exit ;;
esac
exec "$TEST_UCI" "$@"
EOF
	"$LIBEXEC/status" overview >"$tmp/staged"
	"$LIBEXEC/status" overview destination4 >"$tmp/address"
	python3 - "$tmp/staged" "$tmp/address" "$tmp/status" "$tmp/lookup" <<'PY'
import json, sys
for new, old in zip(sys.argv[1:3], sys.argv[3:]):
    with open(new) as f:
        raw = f.read()
    staged = json.loads(raw)
    assert staged["service"]["applied"] and staged["routing"]["table"] == 200, staged["routing"]
    assert "private-edit" not in raw and staged["native_pending"] is True
    with open(old) as f:
        clean = json.load(f)
    assert clean["native_pending"] is False
    assert staged == dict(clean, native_pending=True)
PY
)

# The installed defaults contain a line break. Exercise the shipped files
# through apply as well as the absent and zero-length representations.
for role in default policy; do
	cp "$ROOT/routepolicy/files/etc/routepolicy/user.d/ipv4-$role.list" "$rules/ipv4-$role.list"
done
run_apply >/dev/null
manual_status ''
destination_inputs installed
printf ' \t\r\n\n' >"$rules/ipv4-default.list"
: >"$rules/ipv4-policy.list"
destination_inputs installed
rm "$rules/ipv4-policy.list"
printf '%s\n' 203.0.115.18 >"$rules/ipv4-default.list"
run_apply >/dev/null
destination_inputs same
save_list ipv4-default ''
printf ' 203.0.115.19/24 # private-comment\r\n203.0.115.20/24' >"$rules/ipv4-policy.list"
destination_inputs changed
save_list ipv4-default 203.0.115.18
printf '203.0.115.19\ninvalid\n' >"$rules/ipv4-policy.list"
destination_inputs invalid
printf '# comment only\n; another comment\n' >"$rules/ipv4-policy.list"
destination_inputs invalid
printf '203.0.115.19\000broken\n' >"$rules/ipv4-policy.list"
destination_inputs invalid
head -c 262145 /dev/zero | tr '\000' ' ' >"$rules/ipv4-policy.list"
destination_inputs invalid
rm "$rules/ipv4-policy.list"
ln -s "$rules/ipv4-default.list" "$rules/ipv4-policy.list"
destination_inputs invalid
rm "$rules/ipv4-policy.list"
mv "$snapshot/ipv4-default.saved" "$tmp/detached"
destination_inputs unproven
mv "$tmp/detached" "$snapshot/ipv4-default.saved"
mkdir "$runtime/apply.lock"
destination_inputs unavailable
rmdir "$runtime/apply.lock"
destination_inputs same

# Interpose the private reader after making the bounded copies. A later
# change must not be hidden merely because both saved files differed.
cat >"$tmp/during-lookup" <<'EOF'
#!/bin/sh
root=$ROUTEPOLICY_ROOT
live="$root/tmp/routepolicy/active/generation"
case "$TEST_LOOKUP" in
	replace) if [ -f "$root/next-ip" ]; then mv "$root/next-ip" "$root/etc/routepolicy/user.d/ipv4-policy.list"; fi ;;
	generation) if [ ! -f "$root/old-gen" ]; then mv "$live" "$root/old-gen"; printf 'other\n' >"$live"; fi ;;
	busy) mkdir -p "$root/tmp/routepolicy/apply.lock" ;;
	failure) printf '[]\n'; exit 1 ;;
	short) printf '[3405804306,'; exit 0 ;;
esac
exec "$root/observe-nft" "$@"
EOF
chmod +x "$tmp/during-lookup"
printf '203.0.115.20\n' >"$rules/ipv4-policy.list"
printf '203.0.115.21\n' >"$tmp/next-ip"
TEST_LOOKUP=replace ROUTEPOLICY_OBSERVE_NFT="$tmp/during-lookup" destination_inputs unavailable
grep -Fxq '203.0.115.21' "$rules/ipv4-policy.list"
rm "$rules/ipv4-policy.list"
TEST_LOOKUP=generation ROUTEPOLICY_OBSERVE_NFT="$tmp/during-lookup" destination_inputs unavailable
mv "$tmp/old-gen" "$runtime/active/generation"
TEST_LOOKUP=busy ROUTEPOLICY_OBSERVE_NFT="$tmp/during-lookup" destination_inputs unavailable
rmdir "$runtime/apply.lock"
for fault in failure short; do
	TEST_LOOKUP="$fault" ROUTEPOLICY_OBSERVE_NFT="$tmp/during-lookup" destination_inputs interrupted
done
destination_inputs same

# A replacement between list reads must not be reported as a stable match.
test_cmp=$(command -v cmp)
export test_cmp
mkdir "$tmp/interleave"
cat >"$tmp/interleave/cmp" <<'EOF'
#!/bin/sh
if [ "$2" = "$ROUTEPOLICY_ROOT/etc/routepolicy/user.d/domain-policy.list" ] &&
	[ -f "$ROUTEPOLICY_ROOT/new-input" ]; then
	"$test_cmp" "$@" || exit $?
	mv "$ROUTEPOLICY_ROOT/new-input" "$2"
else exec "$test_cmp" "$@"; fi
EOF
chmod +x "$tmp/interleave/cmp"
printf '%s\n' replacement.example >"$tmp/new-input"
PATH="$tmp/interleave:$PATH" manual_status unknown
manual_status domain-policy
save_list domain-policy new.example
manual_status ''
save_list ipv4-default 203.0.115.19
manual_status ipv4-default status
save_list ipv4-default 203.0.115.18
manual_status ''
if save_list ipv4-default 333.1.1.1 2>/dev/null; then fail 'invalid IPv4 was accepted'; fi
manual_status ''
grep -Fxq new.example "$tmp/tmp/routepolicy/active/domain-policy.list" || fail 'successful apply did not publish policy domains'
grep -Fxq new-default.example "$tmp/tmp/routepolicy/active/domain-default.list" || fail 'successful apply did not publish default domains'
generation=$(sed -n '1p' "$tmp/tmp/routepolicy/active/generation")
case "$generation" in ''|old-generation|*[!A-Za-z0-9_.-]*|?????????????????????????????????????????????????????????????????*) fail 'successful apply did not publish a valid new generation' ;; esac
grep -Fq '/tmp/routepolicy/active/domain-policy.list' "$tmp/etc/smartdns/conf.d/90-routepolicy.conf" || fail 'SmartDNS still reads render candidates instead of active catalog'
grep -Fq '/tmp/routepolicy/active/domain-default.list' "$tmp/etc/smartdns/conf.d/90-routepolicy.conf" || fail 'SmartDNS default domain-set does not read active catalog'

printf '%s\n' render-only.example >"$tmp/etc/routepolicy/user.d/domain-policy.list"
PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$LIBEXEC/render" >/dev/null
grep -Fxq new.example "$tmp/tmp/routepolicy/active/domain-policy.list" || fail 'render-only candidate replaced the active catalog'
[ "$(sed -n '1p' "$tmp/tmp/routepolicy/active/generation")" = "$generation" ] || fail 'render-only candidate changed generation'
manual_status domain-policy
save_list ipv4-default 203.0.115.19
save_list domain-default ''
save_list ipv4-policy 203.0.115.0/24
manual_status 'ipv4-default domain-default domain-policy ipv4-policy'
mkdir "$runtime/apply.lock"
manual_status unknown
rmdir "$runtime/apply.lock"
mv "$runtime/active/generation" "$runtime/active/good"
printf '%s\n' replaced >"$runtime/active/generation"
manual_status unknown
mv "$runtime/active/good" "$runtime/active/generation"

printf '%s\n' failed.example >"$tmp/etc/routepolicy/user.d/domain-policy.list"
if ABSENT=0 TEST_SMARTDNS_RELOAD_FAIL=1 run_apply >/dev/null 2>&1; then
	fail 'apply unexpectedly succeeded after SmartDNS reload failure'
fi
grep -Fxq new.example "$tmp/tmp/routepolicy/active/domain-policy.list" || fail 'failed apply leaked candidate policy domains'
grep -Fxq new-default.example "$tmp/tmp/routepolicy/active/domain-default.list" || fail 'failed apply changed default domains'
[ "$(sed -n '1p' "$tmp/tmp/routepolicy/active/generation")" = "$generation" ] || fail 'failed apply changed active generation'
# With the old table still present, failed compensation must invalidate comparisons.
test -d "$tmp/etc/routepolicy/state/apply-intent"
manual_status unknown
ABSENT=0 run_apply recover >/dev/null
test ! -e "$tmp/etc/routepolicy/state/apply-intent"
# A failed apply must not become the successful baseline.
manual_status 'ipv4-default domain-default domain-policy ipv4-policy'
run_apply >/dev/null
manual_status ''
[ "$(stat -c %a "$snapshot")" = 700 ] || fail 'manual snapshot is not private'
# Interrupt recovery after only the first generation reference was relinked.
test_mv=$(command -v mv)
export test_mv
cat >"$tmp/interleave/mv" <<'EOF'
#!/bin/sh
case "$1" in */proof-generation) : >"$ROUTEPOLICY_ROOT/relink-interrupted"; exit 1 ;; esac
src=$1 dst=$2 dir="$ROUTEPOLICY_ROOT/tmp/routepolicy/manual-inputs"
if [ "$1" = -nT ]; then src=$2 dst=$3; fi
if [ "$src" = "$dir" ] && [ -f "$ROUTEPOLICY_ROOT/foreign-member" ]; then
	"$test_mv" "$ROUTEPOLICY_ROOT/foreign-member" "$dir/ipv4-default.saved" || exit 2
fi
if [ "$dst" = "$dir" ] && [ -f "$ROUTEPOLICY_ROOT/interpose-link" ]; then
	ln -s "$ROUTEPOLICY_ROOT/unrelated" "$dir" || exit 2
fi
if [ "$dst" = "$dir" ] && [ -f "$ROUTEPOLICY_ROOT/interrupt-publish" ]; then
	"$test_mv" "$@" || exit 2
	: >"$ROUTEPOLICY_ROOT/published"
	exit 1
fi
exec "$test_mv" "$@"
EOF
chmod +x "$tmp/interleave/mv"
save_list domain-policy interrupted.example
if ABSENT=0 TEST_SMARTDNS_RELOAD_FAIL=1 run_apply >/dev/null 2>&1; then
	fail 'expected a second SmartDNS reload failure'
fi
test -d "$tmp/etc/routepolicy/state/apply-intent"
ABSENT=0 PATH="$tmp/interleave:$PATH" run_apply recover >/dev/null
test -f "$tmp/relink-interrupted" || fail 'relink interruption did not run'
test ! -e "$tmp/etc/routepolicy/state/apply-intent"
manual_status unknown
save_list domain-policy failed.example
run_apply >/dev/null
manual_status ''

# A completed rename followed by loss of the result must not strand the
# published snapshot without its proof, blocking all subsequent applies.
: >"$tmp/interrupt-publish"
PATH="$tmp/interleave:$PATH" run_apply >/dev/null
test -f "$tmp/published" || fail 'publication interruption did not run'
rm "$tmp/interrupt-publish"
run_apply >/dev/null
manual_status ''

# A path that appears during publication must never become a destination
# directory. A replacement during retirement must not be removed.
mkdir -p "$tmp/unrelated/manual"
: >"$tmp/interpose-link"
PATH="$tmp/interleave:$PATH" run_apply >/dev/null
test -L "$snapshot" && test -z "$(ls -A "$tmp/unrelated/manual")" || fail 'published through a symlink'
manual_status unknown
rm "$snapshot" "$tmp/interpose-link"
run_apply >/dev/null
manual_status ''
printf '%s\n' unrelated >"$tmp/foreign-member"
PATH="$tmp/interleave:$PATH" run_apply >/dev/null
test ! -e "$tmp/foreign-member" && grep -qx unrelated "$snapshot/ipv4-default.saved" ||
	fail 'a replacement between admission and retirement was lost'
manual_status unknown
mv "$snapshot" "$tmp/retained-foreign"
run_apply >/dev/null
manual_status ''

# Exercise both in-place repair and restoring the original file after an
# atomic replacement. An unrelated copy is tested separately below.
cp "$snapshot/domain-policy.list" "$tmp/captured"
: >"$snapshot/domain-policy.list"
manual_status unknown
cat "$tmp/captured" >"$snapshot/domain-policy.list"
manual_status ''
mv "$snapshot/domain-policy.list" "$tmp/captured"
: >"$snapshot/domain-policy.list"
manual_status unknown
mv "$tmp/captured" "$snapshot/domain-policy.list"
manual_status ''
# Retire the published directory before deleting any member. Simulate
# interrupted cleanup after one file and require the next apply to work.
test_rm=$(command -v rm)
export test_rm
cat >"$tmp/interleave/rm" <<'EOF'
#!/bin/sh
for file do
	case "$file" in
		"$ROUTEPOLICY_ROOT"/tmp/routepolicy/*/domain-policy.list)
			if [ -f "$ROUTEPOLICY_ROOT/stop-cleanup" ]; then
				"$test_rm" -f "$file" "$ROUTEPOLICY_ROOT/stop-cleanup"
				exit 1
			fi ;;
	esac
done
exec "$test_rm" "$@"
EOF
chmod +x "$tmp/interleave/rm"
: >"$tmp/stop-cleanup"
PATH="$tmp/interleave:$PATH" run_apply >/dev/null
test ! -e "$tmp/stop-cleanup" || fail 'cleanup interruption did not run'
run_apply >/dev/null
manual_status ''

# A plausible first line is not authority to remove an unfamiliar directory.
for defect in trailing size extra replaced overwritten detached samebytes generation saved aliased; do
	proof="$runtime/$(head -c 19 "$snapshot/record")"
	case "$defect" in
		saved)
			cp "$proof/ipv4-default.saved" "$tmp/copy"
			mv "$tmp/copy" "$proof/ipv4-default.saved" ;;
		aliased)
			for path in "$proof" "$snapshot"; do
				ln "$snapshot/ipv4-default.list" "$tmp/alias"
				mv "$tmp/alias" "$path/ipv4-default.saved"
			done
			save_list ipv4-default 203.0.115.18
			cat "$rules/ipv4-default.list" >"$snapshot/ipv4-default.list" ;;
		replaced|overwritten)
			save_list ipv4-default 203.0.115.18
			if [ "$defect" = replaced ]; then
				cp "$rules/ipv4-default.list" "$tmp/replacement"
				mv "$tmp/replacement" "$snapshot/ipv4-default.list"
			else
				cat "$rules/ipv4-default.list" >"$snapshot/ipv4-default.list"
			fi ;;
		generation)
			cp "$snapshot/generation" "$tmp/copy"
			mv "$tmp/copy" "$snapshot/generation" ;;
		samebytes)
			cp "$snapshot/ipv4-default.list" "$tmp/copy"
			mv "$tmp/copy" "$snapshot/ipv4-default.list" ;;
		detached)
			mv "$snapshot" "$tmp/detached"
			cp -R "$tmp/detached" "$snapshot" ;;
		trailing) printf 'unexpected line\n' >>"$snapshot/record" ;;
		size) printf 'keep\n' >>"$snapshot/domain-policy.list" ;;
		extra) printf 'keep\n' >"$snapshot/.unrelated" ;;
	esac
	cp -R "$snapshot" "$tmp/expected-$defect"
	cp -R "$proof" "$tmp/expected-proof-$defect"
	manual_status unknown
	run_apply >/dev/null
	diff -r "$tmp/expected-$defect" "$snapshot" || fail "changed unrecognized data: $defect"
	diff -r "$tmp/expected-proof-$defect" "$proof" || fail "changed unrecognized proof: $defect"
	manual_status unknown
	if [ "$defect" = detached ] || [ "$defect" = generation ] || [ "$defect" = saved ]; then
		ABSENT=0 run_apply teardown >/dev/null
		diff -r "$tmp/expected-$defect" "$snapshot" || fail 'teardown changed unrecognized data'
		diff -r "$tmp/expected-proof-$defect" "$proof" || fail 'teardown changed unrecognized proof'
		test ! -e "$runtime/active" && test ! -e "$tmp/etc/routepolicy/state/applied" || fail 'teardown retained active state'
		# Outside an apply transaction the kernel stubs model deletion
		# from the whole log. Keep its evidence and start a fresh epoch.
		grep -Fq -- '-4 rule del priority 12000' "$tmp/ip.log"
		grep -Fxq 'delete table inet routepolicy' "$tmp/nft.log"
		mv "$tmp/ip.log" "$tmp/disabled-$defect.ip.log"
		mv "$tmp/nft.log" "$tmp/disabled-$defect.nft.log"
	fi
	mv "$snapshot" "$tmp/preserved-$defect"
	save_list ipv4-default 203.0.115.19
	run_apply >/dev/null
	manual_status ''
done

# A volume without hard links must not block apply or retain a stale match.
test_ln=$(command -v ln)
export test_ln
cat >"$tmp/interleave/ln" <<'EOF'
#!/bin/sh
case "$2" in */manual/generation) exit 1 ;; esac
exec "$test_ln" "$@"
EOF
chmod +x "$tmp/interleave/ln"
PATH="$tmp/interleave:$PATH" run_apply >/dev/null
manual_status unknown
run_apply >/dev/null
manual_status ''

# A repeated initialization label alone cannot validate a previous publication.
cp "$runtime/active/generation" "$runtime/repeated"
mv "$runtime/repeated" "$runtime/active/generation"
manual_status unknown
run_apply >/dev/null
manual_status ''
mv "$snapshot" "$tmp/held"
manual_status unknown
mkdir "$tmp/foreign"
printf 'keep\n' >"$tmp/foreign/ipv4-policy.list"
ln -s "$tmp/foreign" "$snapshot"
manual_status unknown
run_apply >/dev/null
manual_status unknown
[ -L "$snapshot" ] && [ "$(ls -A "$tmp/foreign")" = ipv4-policy.list ] &&
	grep -Fxq keep "$tmp/foreign/ipv4-policy.list" || fail 'unsafe observer path changed external data'
rm "$snapshot"
mkdir "$snapshot"
printf 'manual-v1 incomplete foreign\n' >"$snapshot/record"
printf 'keep\n' >"$snapshot/domain-policy.list"
run_apply >/dev/null
manual_status unknown
grep -Fxq keep "$snapshot/domain-policy.list" || fail 'unrecognized data removed'
mv "$snapshot" "$tmp/foreign-record"
run_apply >/dev/null
manual_status ''

# Exercise the cold failure as well, when there is no table to restore.
generation=$(sed -n '1p' "$runtime/active/generation")
if TEST_SMARTDNS_RELOAD_FAIL=1 run_apply >/dev/null 2>&1; then
	fail 'cold apply unexpectedly succeeded after SmartDNS reload failure'
fi
[ "$(sed -n '1p' "$runtime/active/generation")" = "$generation" ] || fail 'cold failure changed active generation'
run_apply recover >/dev/null
test ! -e "$tmp/etc/routepolicy/state/apply-intent"

# A later S95 apply cannot restart DNS rejected by the S94 boot verifier.
wal="$tmp/etc/routepolicy/state/init-transaction/current"
mkdir -p "$wal"
printf 'confirmed\n' >"$wal/phase"
printf 'boot-awaiting-dns\n' >"$wal/dns-boot-pending"
: >"$tmp/smartdns.log"
if TEST_SMARTDNS_LOG="$tmp/smartdns.log" TEST_SMARTDNS_RELOAD_FAIL=1 run_apply >/dev/null 2>&1; then fail 'ordinary apply admitted before DNS boot verification'; fi
[ ! -s "$tmp/smartdns.log" ] || fail 'pending DNS boot verification was bypassed by ordinary apply'
rm "$wal/dns-boot-pending" "$wal/phase"
rmdir "$wal"
token=11111111111111111111111111111111
record="$tmp/etc/routepolicy/state/init-transaction/confirmed-$token"
mkdir "$record"; printf '%s\n' "$token" >"$record/token"
printf confirmed >"$record/phase"; : >"$record/dns-boot-pending"
printf '%s\n' "$token" >"$tmp/etc/routepolicy/state/init-transaction/active"
if TEST_SMARTDNS_LOG="$tmp/smartdns.log" TEST_SMARTDNS_RELOAD_FAIL=1 run_apply >/dev/null 2>&1; then fail 'ordinary apply admitted with a pending active DNS contract'; fi
[ ! -s "$tmp/smartdns.log" ] || fail 'independent active DNS boot contract was bypassed by ordinary apply'
rm "$record/dns-boot-pending"
rm "$tmp/etc/routepolicy/state/init-transaction/active"

TEST_NFT_ABSENT=1 TEST_IP_LOG="$tmp/ip.log" TEST_NFT_LOG="$tmp/nft.log" TEST_UCI_LOG="$tmp/uci.log" \
	PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$LIBEXEC/apply" teardown >/dev/null
[ ! -e "$tmp/tmp/routepolicy/active" ] || fail 'successful teardown left an active catalog behind'
[ ! -e "$snapshot" ] || fail 'manual input snapshot survived teardown'

printf '%s\n' 'active catalog tests: passed'
