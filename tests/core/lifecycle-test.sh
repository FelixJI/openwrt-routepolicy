#!/bin/sh
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
NATIVE_IP=$(command -v ip || true); NATIVE_NFT=$(command -v nft || true)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-lifecycle.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
export ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="${TEST_LIFECYCLE_LIBEXEC:-$ROOT/routepolicy/files/usr/libexec/routepolicy}" ROUTEPOLICY_OUTPUT=json
mkdir -p "$tmp/bin" "$tmp/root/etc/config" "$tmp/root/etc/routepolicy/user.d" "$tmp/root/proc/sys/kernel/random"
printf '00000000-0000-4000-8000-000000000001\n' >"$tmp/root/proc/sys/kernel/random/boot_id"
if [ "${1:-}" = --native-sources ]; then
	: "${TEST_UCI_SDK_ROOT:?set TEST_UCI_SDK_ROOT to the OpenWrt 25.12 rootfs}"
	export TEST_UCI_SDK_ROOT
	LIBEXEC=$ROUTEPOLICY_LIBEXEC
	# shellcheck source=../../routepolicy/files/usr/libexec/routepolicy/common
	. "$LIBEXEC/common"
	mkdir "$tmp/delta"
	export TEST_SOURCE_DELTA="$tmp/delta" TEST_SOURCE_DOWNLOADS="$tmp/downloads"
	cat >"$tmp/bin/uci" <<'SH'
#!/bin/sh
sdk=$TEST_UCI_SDK_ROOT
exec "$sdk/lib/ld-musl-x86_64.so.1" --library-path "$sdk/lib:$sdk/usr/lib" "$sdk/sbin/uci" \
	-c "$ROUTEPOLICY_ROOT/etc/config" -t "$TEST_SOURCE_DELTA" "$@"
SH
	cat >"$tmp/bin/curl" <<'SH'
#!/bin/sh
while [ "$#" -gt 1 ]; do
	case "$1" in --output) output=$2; shift ;; esac
	shift
done
printf '%s\n' "$1" >>"$TEST_SOURCE_DOWNLOADS"
printf '%s\n' freshly-fetched.example >"$output"
SH
	chmod +x "$tmp/bin/uci" "$tmp/bin/curl"
	export PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH"
	cp "$ROOT/routepolicy/files/etc/config/routepolicy" "$RP_UCI_CONFIG"
	cat >>"$RP_UCI_CONFIG" <<'UCI'
config source 'named_disabled'
	option enabled '0'
	option name 'Keep named source'
config source
	option enabled '1'
	option name 'Enabled anonymous source'
	option url 'https://feed.invalid/one'
	option format 'plain-domain'
	option target 'domain-policy'
	option update_via_policy_interface '0'
	option future 'unknown scalar retained'
	list extras 'first'
	list extras 'second'
config source
	option enabled '0'
	option name 'Disabled anonymous source'
UCI
	: >"$tmp/root/etc/config/smartdns"
	active=$(uci -q -X show routepolicy | sed -n "s/^routepolicy\.\([a-z0-9]*\)\.enabled='1'$/\1/p")
	[ -n "$active" ] && [ "$(uci -q get "routepolicy.$active.url")" = 'https://feed.invalid/one' ]
	mkdir -p "$RP_MANAGED_CURRENT"
	printf '%s\n' stale.example >"$RP_MANAGED_CURRENT/$active.domain-policy.list"
	reject_anonymous() {
		if "$@" >"$tmp/rejected.out" 2>"$tmp/rejected.err"; then
			printf 'anonymous source unexpectedly accepted by %s\n' "$*" >&2; exit 1
		fi
		grep -Fq '请在清单来源页面保存并应用' "$tmp/rejected.out" "$tmp/rejected.err"
	}
	cp "$RP_UCI_CONFIG" "$tmp/before"
	reject_anonymous rp_sources_ready
	reject_anonymous sh "$LIBEXEC/validate"
	reject_anonymous sh "$LIBEXEC/init-topology" plan lan wan usbwan
	reject_anonymous sh "$LIBEXEC/lifecycle" config-export
	reject_anonymous sh "$LIBEXEC/update"
	reject_anonymous sh "$LIBEXEC/diagnose"
	[ ! -e "$TEST_SOURCE_DOWNLOADS" ]; cmp "$tmp/before" "$RP_UCI_CONFIG"
	uci rename "routepolicy.$active=source_one"
	uci commit routepolicy
	# A disabled anonymous source must also be preserved by an explicit save before export.
	reject_anonymous sh "$LIBEXEC/lifecycle" config-export
	uci rename 'routepolicy.@source[2]=source_two'
	uci commit routepolicy
	[ "$(uci get routepolicy.source_one.future)" = 'unknown scalar retained' ]
	[ "$(uci get routepolicy.source_one.extras)" = 'first second' ]
	[ "$(rp_source_sections)" = "$(printf '%s\n' named_disabled source_one source_two)" ]
	if rp_sources_ready; then printf '%s\n' 'new named source adopted an old anonymous-ID snapshot' >&2; exit 1; fi
	sh "$LIBEXEC/update" >"$tmp/update"
	grep -Fxq 'https://feed.invalid/one' "$TEST_SOURCE_DOWNLOADS"
	[ "$(wc -l <"$TEST_SOURCE_DOWNLOADS")" -eq 1 ]
	grep -Fxq freshly-fetched.example "$RP_MANAGED_CURRENT/source_one.domain-policy.list"
	[ ! -e "$RP_MANAGED_CURRENT/$active.domain-policy.list" ]
	rp_sources_ready
	ROUTEPOLICY_OUTPUT=text sh "$LIBEXEC/lifecycle" config-export >"$tmp/native-export"
	sh "$LIBEXEC/lifecycle" config-import <"$tmp/native-export" >"$tmp/native-import"
	staged="$RP_RUN_DIR/restore/config"
	[ "$(uci -c "$staged" get routepolicy.source_one.url)" = 'https://feed.invalid/one' ]
	[ "$(uci -c "$staged" get routepolicy.source_two.enabled)" = 0 ]
	[ "$(uci -c "$staged" get routepolicy.named_disabled.name)" = 'Keep named source' ]
	printf '%s\n' 'native source lifecycle: anonymous refused, named update and portable round-trip passed'
	exit 0
fi
cat >"$tmp/bin/uci" <<'PY'
#!/usr/bin/env python3
import json, os, pathlib, sys
args = sys.argv[1:]
config = pathlib.Path(os.environ['ROUTEPOLICY_ROOT'])/'etc/config'
while args and args[0].startswith('-'):
    flag = args.pop(0)
    if flag in ('-c', '-t'):
        value = args.pop(0)
        if flag == '-c': config = pathlib.Path(value)
op = args.pop(0)
key = args[0] if args else ''
package = key.split('.')[0].split('=')[0]
dbfile = config/(package+'.test-json')
db = json.loads(dbfile.read_text()) if dbfile.exists() else {}
if op == 'get':
    if key not in db: sys.exit(1)
    print(db[key])
elif op == 'set':
    key, value = key.split('=',1); db[key] = value
    config.mkdir(parents=True, exist_ok=True)
    dbfile.write_text(json.dumps(db, ensure_ascii=False))
    (config/package).write_text('# fixture UCI\n')
elif op == 'show':
    for field,value in db.items(): print(field+'='+value)
elif op in ('changes','commit'): pass
else: sys.exit(1)
PY
chmod +x "$tmp/bin/uci"
for command_name in ubus jsonfilter nft ip; do printf '#!/bin/sh\nexit 0\n' >"$tmp/bin/$command_name"; chmod +x "$tmp/bin/$command_name"; done
export PATH="$tmp/bin:$PATH"
python3 - "$ROOT" <<'PY'
import json, os, pathlib, re, sys
root = pathlib.Path(os.environ['ROUTEPOLICY_ROOT'])
text = (pathlib.Path(sys.argv[1])/'routepolicy/files/etc/config/routepolicy').read_text()
values = {'routepolicy.main':'main'}
for key,value in re.findall(r"option\s+(\w+)\s+'([^']*)'",text): values['routepolicy.main.'+key]=value
values.update({'routepolicy.feed':'source','routepolicy.feed.enabled':'0','routepolicy.feed.name':'中文来源','routepolicy.feed.url':'https://example.invalid/list'})
(root/'etc/config/routepolicy.test-json').write_text(json.dumps(values,ensure_ascii=False))
(root/'etc/config/routepolicy').write_text('# original app configuration\n')
(root/'etc/config/smartdns.test-json').write_text(json.dumps({'smartdns.main':'smartdns','smartdns.main.unknown':'keep'}))
for package in ('network','dhcp','firewall','smartdns'): (root/'etc/config'/package).write_text('unchanged '+package+'\n')
PY
tool="$ROUTEPOLICY_LIBEXEC/lifecycle"
export ROUTEPOLICY_OUTPUT=text
# The four packaged manual lists contain a newline, not zero bytes.
cp "$ROOT/routepolicy/files/etc/routepolicy/user.d/"*.list "$tmp/root/etc/routepolicy/user.d/"
sh "$tool" config-export >"$tmp/export"
grep -Fq '中文来源' "$tmp/export"
grep -Fq 'unportable	smartdns.main.unknown' "$tmp/export"
sh "$tool" config-import <"$tmp/export" >"$tmp/import-status"
grep -Fq '"candidate_pending":true' "$tmp/import-status"
[ "$(uci -c "$tmp/root/tmp/routepolicy/restore/config" get routepolicy.feed.name)" = 中文来源 ]
# #71: the JSON export carries the text export byte for byte, final newline
# included, and survives the LuCI anonymous-descriptor channel unchanged.
ROUTEPOLICY_OUTPUT=json sh "$tool" config-export >"$tmp/json-export"
python3 "$ROOT/tests/core/config-roundtrip.py" "$ROOT/routepolicy/files/usr/sbin/routepolicyctl" "$tmp/json-export" "$tmp/export" "$tmp/root/tmp/routepolicy/restore"
if [ -z "${1:-}" ] || [ "$1" = --export ]; then
	python3 -B "$ROOT/tests/core/config-export.py" "$ROOT/routepolicy/files/usr/sbin/routepolicyctl"
	[ "${1:-}" != --export ] || exit 0
fi
portable_bindings() (
	tx="$tmp/root/etc/routepolicy/state/init-transaction"
	token=11111111111111111111111111111111
	active="$tx/confirmed/$token"
	mkdir -p "$active"
	printf '%s\n' "$token" >"$active/token"
	printf 'confirmed\n' >"$active/phase"
	for size in 11 13 14; do
		set -- lan lan usbwan - - - - - - 192.0.2.2 24
		[ "$size" = 11 ] || set -- "$@" 192.0.2.53 198.51.100.53
		[ "$size" != 14 ] || set -- "$@" 192.0.2.254
		( for parameter do printf '%s\t' "$parameter"; done; printf '\n' ) >"$active/parameters"
		printf '%s\n' "$token" >"$tx/active"
		sh "$tool" config-export >"$tmp/binding-export"
		rm "$tx/active"
		sh "$tool" config-import <"$tmp/binding-export" >"$tmp/binding-import"
		grep -Fq '"candidate_pending":true' "$tmp/binding-import"
		staged="$tmp/root/tmp/routepolicy/restore/bindings"
		awk -F '\t' '$1=="binding"{print $2 "\t" $3}' "$tmp/binding-export" | cmp - "$staged"
		[ "$(wc -l <"$staged")" -eq "$size" ]
	done
	grep -Fxq "$(printf '14\t192.0.2.254')" "$staged"
	cp "$staged" "$tmp/last-bindings"
	for invalid in 0 014 15 14; do
		{ cat "$tmp/binding-export"; printf 'binding\t%s\t192.0.2.1\n' "$invalid"; } >"$tmp/invalid-binding"
		if sh "$tool" config-import <"$tmp/invalid-binding" >"$tmp/binding-error" 2>&1; then
			printf 'import accepted invalid or duplicate binding %s\n' "$invalid" >&2; exit 1
		fi
		cmp "$tmp/last-bindings" "$staged"
	done
	printf '%s\n' 'portable bindings: original 11/13/14-field exports import unchanged; invalid and duplicate indexes rejected'
)
portable_bindings
if [ "${1:-}" = --bindings ]; then exit 0; fi
for name in domain-policy domain-default ipv4-policy ipv4-default; do
	[ ! -s "$tmp/root/tmp/routepolicy/restore/user.d/$name.list" ]
	printf '  # comment\n ; another comment\n   \n' >"$tmp/root/etc/routepolicy/user.d/$name.list"
done
sh "$tool" config-export >"$tmp/comments-export"
sh "$tool" config-import <"$tmp/comments-export" >/dev/null
for name in domain-policy domain-default ipv4-policy ipv4-default; do [ ! -s "$tmp/root/tmp/routepolicy/restore/user.d/$name.list" ]; done
for name in domain-policy domain-default; do printf '# heading\n  EXAMPLE.COM. # inline\n\n' >"$tmp/root/etc/routepolicy/user.d/$name.list"; done
for name in ipv4-policy ipv4-default; do printf '; heading\n1.1.1.1\n\n' >"$tmp/root/etc/routepolicy/user.d/$name.list"; done
sh "$tool" config-export >"$tmp/mixed-export"
sh "$tool" config-import <"$tmp/mixed-export" >/dev/null
for name in domain-policy domain-default; do grep -Fxq example.com "$tmp/root/tmp/routepolicy/restore/user.d/$name.list"; done
for name in ipv4-policy ipv4-default; do grep -Fxq 1.1.1.1 "$tmp/root/tmp/routepolicy/restore/user.d/$name.list"; done
# #132: fault the directory handoff, leaving ordinary list renames intact.
import_handoff() (
	export ROUTEPOLICY_OUTPUT=json
	stage="$tmp/root/tmp/routepolicy/restore"
	saved="$stage.previous"
	cp -a "$stage" "$tmp/prior"
	sh "$tool" restore-status >"$tmp/prior-status"
	mkdir "$tmp/faults"
	TEST_MOVE=$(command -v mv)
	TEST_MKDIR=$(command -v mkdir)
	TEST_FIND=$(command -v find)
	TEST_AWK=$(command -v awk)
	TEST_CAT=$(command -v cat)
	TEST_RM=$(command -v rm)
	export TEST_RM
	cat >"$tmp/faults/rm" <<'SH'
#!/bin/sh
if [ "$TEST_FAILURE" = cleanup ] && [ "$#" = 2 ] && [ "$1" = -rf ] && [ "$2" = "$TEST_STAGE.previous" ]; then
	exit 1
fi
exec "$TEST_RM" "$@"
SH
	chmod +x "$tmp/faults/rm"
	export TEST_MOVE TEST_MKDIR TEST_FIND TEST_AWK TEST_CAT TEST_STAGE="$stage"
	cat >"$tmp/faults/mv" <<'SH'
#!/bin/sh
check_move() {
	[ "$1" != -T ] || shift
	case "$TEST_FAILURE:$1:$2" in
		park:"$TEST_STAGE":*|publish:*:"$TEST_STAGE"|both:*:"$TEST_STAGE")
			[ "$TEST_FAILURE:$1" = "publish:$TEST_STAGE.previous" ] || exit 1 ;;
	esac
}
check_move "$@"
exec "$TEST_MOVE" "$@"
SH
	cat >"$tmp/faults/mkdir" <<'SH'
#!/bin/sh
case "$TEST_FAILURE:$1" in prepare:"$TEST_STAGE".*/config) exit 1 ;; esac
exec "$TEST_MKDIR" "$@"
SH
	cat >"$tmp/faults/find" <<'SH'
#!/bin/sh
case "$TEST_FAILURE:$1" in
	inspect:"$TEST_STAGE".??????) exit 1 ;;
	finished:"$TEST_STAGE")
		if [ -d "$TEST_NEXT" ]; then
			"$TEST_MOVE" "$TEST_STAGE" "$TEST_STAGE.previous" &&
				"$TEST_MOVE" "$TEST_NEXT" "$TEST_STAGE" &&
				"$TEST_MOVE" "$TEST_STAGE.previous" "$TEST_NEXT.retired" || exit 2
			exit 1
		fi ;;
	old-alone:"$TEST_STAGE"|two-copies:"$TEST_STAGE")
		"$TEST_MOVE" "$TEST_STAGE" "$TEST_STAGE.previous" || exit 1
		[ "$TEST_FAILURE" = old-alone ] || "$TEST_MOVE" "$TEST_NEXT" "$TEST_STAGE" || exit 1 ;;
esac
exec "$TEST_FIND" "$@"
SH
	chmod +x "$tmp/faults/mv" "$tmp/faults/mkdir" "$tmp/faults/find"
	cat >"$tmp/faults/awk" <<'SH'
#!/bin/sh
case "$TEST_FAILURE:$2" in
	scan:"$TEST_STAGE".??????/user.d/domain-policy.list)
		if [ ! -e "$TEST_MARK" ]; then
			: >"$TEST_MARK"
			exit 2
		fi ;;
esac
exec "$TEST_AWK" "$@"
SH
	cat >"$tmp/faults/cat" <<'SH'
#!/bin/sh
if [ "$TEST_FAILURE" = hosts ] && [ "$#" -eq 0 ]; then
	case "$(readlink /proc/$$/fd/1)" in
		"$TEST_STAGE".??????/local-hosts.normalized)
			: >"$TEST_MARK"
			exit 1 ;;
	esac
fi
exec "$TEST_CAT" "$@"
SH
	chmod +x "$tmp/faults/awk" "$tmp/faults/cat"
	refuse() {
		if TEST_FAILURE=$1 PATH="$tmp/faults:$PATH" sh "$tool" config-import <"${2:-$tmp/export}" >"$tmp/refused" 2>&1; then
			printf 'unexpected import success during %s\n' "$1" >&2; exit 1
		fi
	}
	unchanged() {
		sh "$tool" restore-status >"$tmp/after-status"
		cmp "$tmp/prior-status" "$tmp/after-status"
		diff -r "$tmp/prior" "$1"
	}
	no_work_files() {
		for item in "$stage".*; do
			[ "$item" = "$saved" ] || [ ! -e "$item" ] || { printf 'leftover import: %s\n' "$item" >&2; exit 1; }
		done
	}
	cp "$tmp/mixed-export" "$tmp/nonempty"
	printf 'rule\tdomain-policy\tmore.example\nrule\tlocal-hosts\t192.0.2.1 test.example\n' >>"$tmp/nonempty"
	for fault in scan hosts; do
		TEST_MARK="$tmp/failed-$fault" refuse "$fault" "$tmp/nonempty"
		test -e "$tmp/failed-$fault"
		unchanged "$stage"
		[ ! -e "$saved" ]
		no_work_files
	done
	for fault in publish park prepare inspect; do
		refuse "$fault"
		unchanged "$stage"
		[ ! -e "$saved" ]
		no_work_files
	done
	ln -s "$tmp/prior" "$stage/foreign"
	refuse unsafe
	[ -L "$stage/foreign" ]
	rm "$stage/foreign"
	unchanged "$stage"
	refuse both
	grep -Fq 'restore.previous' "$tmp/refused"
	unchanged "$saved"
	[ ! -e "$stage" ]
	no_work_files
	# No read repair. The next writer recovers the sole previous import.
	refuse publish
	unchanged "$stage"
	[ ! -e "$saved" ]
	cp -a "$stage" "$saved"
	refuse conflict
	if sh "$tool" restore-prepare </dev/null >"$tmp/refused" 2>&1; then exit 1; fi
	grep -Fq 'restore.previous' "$tmp/refused"
	sh "$tool" restore-status >"$tmp/blocked"
	grep -Fq '"candidate_counts":null' "$tmp/blocked"
	grep -Fq '"candidate_blocked":true' "$tmp/blocked"
	diff -r "$tmp/prior" "$stage"
	diff -r "$tmp/prior" "$saved"
	mv "$saved" "$tmp/duplicate"
	ln -s "$tmp/nonexistent" "$saved"
	refuse unsafe
	sh "$tool" restore-status | grep -Fq '"candidate_blocked":true'
	[ -L "$saved" ]
	rm "$saved"
	mv "$stage" "$tmp/original"
	refuse publish
	sh "$tool" restore-status | grep -Fq '"candidate_pending":false'
	[ ! -e "$stage" ] && [ ! -e "$saved" ]
	no_work_files
	mv "$tmp/original" "$stage"
	# A failed cleanup is not a refusal. The new declaration was promoted.
	refuse cleanup
	cmp "$tmp/export" "$stage/input"
	diff -r "$tmp/prior" "$saved"
	[ "$(cat "$stage/revision")" != "$(cat "$saved/revision")" ]
	grep -Fq '新候选已写入' "$tmp/refused"
	grep -Fq '"candidate_blocked":true' "$tmp/refused" || { echo 'missing blocked import receipt after promotion' >&2; exit 1; }
	refuse conflict
	grep -Fq '"candidate_blocked":true' "$tmp/refused"
	sh "$tool" restore-status >"$tmp/after-cleanup"
	grep -Fq '"candidate_blocked":true' "$tmp/after-cleanup"
	grep -Fq '"candidate_counts":null' "$tmp/after-cleanup"
	mv "$stage" "$tmp/cleanup-new"
	mv "$saved" "$stage"
	refuse publish
	grep -Fq '"candidate_blocked":false' "$tmp/refused"
	unchanged "$stage"
	printf '%s\n' 'import receipt: cleanup failure blocks, earlier refusal preserves original'
	sh "$tool" config-import <"$tmp/export" >"$tmp/replaced"
	cmp "$tmp/export" "$stage/input"
	[ ! -s "$stage/user.d/domain-policy.list" ]
	[ "$(cat "$stage/revision")" != "$(cat "$tmp/prior/revision")" ]
	grep -Fq '"domain_policy":0' "$tmp/replaced"
	grep -Fq '"candidate_blocked":false' "$tmp/replaced"
	[ ! -e "$saved" ]
	no_work_files
	# Begin reading before the first rename, not just between renames.
	cp -a "$tmp/prior" "$tmp/incoming"
	for window in old-alone two-copies; do
		TEST_FAILURE=$window TEST_NEXT="$tmp/incoming" PATH="$tmp/faults:$PATH" \
			sh "$tool" restore-status >"$tmp/racing" 2>/dev/null
		test -d "$saved"
		if [ "$window" = old-alone ]; then
			[ ! -e "$stage" ]
			cmp "$tmp/replaced" "$tmp/racing"
		else
			grep -Fq '"candidate_blocked":true' "$tmp/racing"
			grep -Fq '"candidate_revision":""' "$tmp/racing"
			grep -Fq '"candidate_counts":null' "$tmp/racing"
			diff -r "$tmp/prior" "$stage"
			mv "$stage" "$tmp/incoming"
		fi
		mv "$saved" "$stage"
	done
	# If both renames and cleanup finished during the failed read, show
	# the complete new revision, not an empty summary of a legacy import.
	TEST_FAILURE=finished TEST_NEXT="$tmp/incoming" PATH="$tmp/faults:$PATH" \
		sh "$tool" restore-status >"$tmp/racing"
	cmp "$tmp/prior-status" "$tmp/racing"
	diff -r "$tmp/prior" "$stage"
	mv "$stage" "$tmp/incoming"
	mv "$tmp/incoming.retired" "$stage"
	printf '%s\n' 'import handoff: publication, compensation, recovery, conflict and cleanup passed'
)
import_handoff
# #71: a last record without its final newline is staged like any other record.
stage="$tmp/root/tmp/routepolicy/restore"
for kind in main source rule binding unportable; do
	case "$kind" in main) keep=main ;; source) keep='main source' ;; rule) keep='main source rule' ;; binding) keep='main source rule binding' ;; *) keep='main source rule binding unportable' ;; esac
	base="$tmp/binding-export"; [ "$kind" != rule ] || base="$tmp/mixed-export"
	{ sed -n '1,2p' "$base"; for allowed in $keep; do awk -F '\t' -v kind="$allowed" 'NR>2 && $1==kind' "$base"; done; } >"$tmp/last-record"
	printf '%s' "$(cat "$tmp/last-record")" >"$tmp/last-unterminated"
	[ "$(wc -c <"$tmp/last-unterminated")" -eq $(( $(wc -c <"$tmp/last-record") - 1 )) ]
	last=$(tail -n 1 "$tmp/last-record"); key=$(printf '%s' "$last" | cut -f 2); value=$(printf '%s' "$last" | cut -f 3)
	sh "$tool" config-import <"$tmp/last-unterminated" >"$tmp/last-import"
	grep -Fq '"candidate_pending":true' "$tmp/last-import"
	case "$kind" in
		main) [ "$(uci -c "$stage/config" get "routepolicy.main.$key")" = "$value" ] ;;
		source) [ "$(uci -c "$stage/config" get "routepolicy.$key")" = "$value" ] ;;
		rule) [ "$(cat "$stage/user.d/$key.list")" = "$value" ] ;;
		binding) grep -Fxq "$key	$value" "$stage/bindings" ;;
		unportable) [ "$(tail -n 1 "$stage/unportable")" = "$key" ] ;;
	esac
done
printf '%s\n' 'unterminated last records: main, source, rule, binding and unportable are staged without a final newline'
# An invalid unterminated last record is refused explicitly; the previous
# candidate and its permissions survive.
rm -rf "$tmp/stage.before"; cp -a "$stage" "$tmp/stage.before"
for tail_record in 'binding\t99\t192.0.2.1' 'main\tnote\tbad\001value' 'unknown\tkey\tvalue' 'sensitive\t1\textra' 'main\t\tnote' 'rule\t../etc\tx'; do
	{ cat "$tmp/last-record"; printf '%b' "$tail_record"; } >"$tmp/last-invalid"
	if sh "$tool" config-import <"$tmp/last-invalid" >"$tmp/last-error" 2>&1; then printf 'import accepted an invalid unterminated record: %s\n' "$tail_record" >&2; exit 1; fi
	diff -r "$tmp/stage.before" "$stage"
	[ "$(stat -c %a "$stage")" = 700 ]
	[ "$(stat -c %a "$stage/input")" = 600 ]
done
# Exactly 2 MiB and a manual list of exactly 256 KiB are admitted with an
# unterminated last record; one more byte is refused and keeps that candidate.
python3 - "$tmp" <<'PY'
import sys, pathlib
tmp = pathlib.Path(sys.argv[1])
header = b"".join(line for line in (tmp / "export").read_bytes().splitlines(keepends=True)
                  if line.startswith((b"routepolicy-config\t", b"sensitive\t", b"main\t")))
filler = b"unportable\tsmartdns.filler\t" + b"x" * 4000 + b"\n"
last = b"unportable\tsmartdns.last\t" + b"z" * 35
count, extra = divmod(2097152 - len(header) - 27 - len(last), len(filler))
first = b"unportable\tsmartdns.first\t" + b"f" * extra + b"\n"
exact = header + first + filler * count + last
assert len(exact) == 2097152
(tmp / "limit-exact").write_bytes(exact)
(tmp / "limit-over").write_bytes(exact + b"z")
(tmp / "limit-records").write_text(f"{count + 2}\n")
domains = [b"f%05d" % i + b"a" * 57 + b"." + b"a" * 63 + b"." + b"a" * 63 + b"." + b"b" * 51 + b".example" for i in range(976)]
domains += [b"f%05d" % i + b"a" * 57 + b"." + b"a" * 63 + b"." + b"a" * 63 + b"." + b"b" * 52 + b".example" for i in range(976, 1040)]
assert {len(domain) for domain in domains} == {251, 252}
assert sum(len(domain) + 1 for domain in domains) == 262144
# One byte more in the last *value* still fits without a trailing LF.
full = b"\n".join(domains).replace(b".example", b"b.example", 1)
assert len(full) == 262144
(tmp / "nonl").write_bytes(full)
rules = [b"rule\tdomain-policy\t" + domain + b"\n" for domain in domains]
(tmp / "list-exact").write_bytes(header + b"".join(rules[:-1]) + rules[-1].rstrip(b"\n"))
(tmp / "list-over").write_bytes(header + b"".join(rules) + b"rule\tdomain-policy\tone-more.example")
PY
for case in limit list; do
	sh "$tool" config-import <"$tmp/$case-exact" >"$tmp/$case-import"
	grep -Fq '"candidate_pending":true' "$tmp/$case-import"
	[ "$(wc -c <"$stage/input")" -eq "$(wc -c <"$tmp/$case-exact")" ]
	rm -rf "$tmp/stage.before"; cp -a "$stage" "$tmp/stage.before"
	if sh "$tool" config-import <"$tmp/$case-over" >"$tmp/$case-error" 2>&1; then printf 'import accepted %s bytes beyond its limit\n' "$case" >&2; exit 1; fi
	diff -r "$tmp/stage.before" "$stage"
	[ "$(stat -c %a "$stage")" = 700 ]
	[ "$(stat -c %a "$stage/input")" = 600 ]
	if [ "$case" = limit ]; then [ "$(wc -l <"$stage/unportable")" -eq "$(cat "$tmp/limit-records")" ]; fi
done
[ "$(wc -c <"$stage/user.d/domain-policy.list")" -eq 262144 ]
printf '%s\n' 'import limits: unterminated last records at exactly 2 MiB and 256 KiB are complete; refusals keep the previous candidate'
if [ "${1:-}" != --active-target ]; then
	# Exercise the actual save and portable export, including the last rule.
	# Import may remove only the separator it adds after the last value.
	{ printf '262144\n'; cat "$tmp/nonl"; } | "$ROUTEPOLICY_LIBEXEC/user-list" write-sized domain-policy >/dev/null
	cmp "$tmp/nonl" "$tmp/root/etc/routepolicy/user.d/domain-policy.list"
	sh "$tool" config-export >"$tmp/nonl-export"
	printf 'live.example\n' >"$tmp/root/etc/routepolicy/user.d/domain-policy.list"
	sh "$tool" config-import <"$tmp/nonl-export" >"$tmp/nonl-status"
	grep -Fq '"domain_policy":1040' "$tmp/nonl-status"
	cmp "$tmp/nonl" "$stage/user.d/domain-policy.list"
	grep -Fxq live.example "$tmp/root/etc/routepolicy/user.d/domain-policy.list"
	cp -a "$stage" "$tmp/nonl-stage"
	sed '/^rule[[:space:]]domain-policy[[:space:]]f00000/s/\.example$/b.example/' "$tmp/nonl-export" >"$tmp/nonl-over"
	if sh "$tool" config-import <"$tmp/nonl-over" >"$tmp/nonl-error" 2>&1; then echo 'import accepted an extra content byte' >&2; exit 1; fi
	grep -Fq '单份人工清单超过 256 KiB' "$tmp/nonl-error"
	diff -r "$tmp/nonl-stage" "$stage"
	printf 'portable full-size manual list: exact save/export/import and rejected extra byte passed\n'
	python3 "$ROOT/tests/core/config-import-stream.py" "$ROOT/routepolicy/files/usr/sbin/routepolicyctl" "$tmp/export" "$tmp/root/tmp/routepolicy/restore"
	for name in domain-policy domain-default; do printf '\t# heading\r\n \tEXAMPLE.COM.\t# inline\r\n\t\r\n' >"$tmp/root/etc/routepolicy/user.d/$name.list"; done
	for name in ipv4-policy ipv4-default; do printf '\t; heading\r\n\t1.1.1.1 \t# inline\r\n' >"$tmp/root/etc/routepolicy/user.d/$name.list"; done
	printf '\t# heading\r\n192.0.2.1\tHOST.EXAMPLE\talias.example \t\r\n' >"$tmp/root/etc/routepolicy/user.d/local-hosts.list"
	sh "$tool" config-export >"$tmp/whitespace-export"
	sh "$tool" config-import <"$tmp/whitespace-export" >/dev/null
	for name in domain-policy domain-default; do grep -Fxq example.com "$tmp/root/tmp/routepolicy/restore/user.d/$name.list"; done
	for name in ipv4-policy ipv4-default; do grep -Fxq 1.1.1.1 "$tmp/root/tmp/routepolicy/restore/user.d/$name.list"; done
	grep -Fxq '192.0.2.1 host.example alias.example' "$tmp/root/tmp/routepolicy/restore/user.d/local-hosts.list"
	for bad_control in 001 013; do
		printf '%b' "example.com\\$bad_control\n" >"$tmp/root/etc/routepolicy/user.d/domain-policy.list"
		if sh "$tool" config-export >/dev/null 2>&1; then printf 'export accepted illegal rule control\n' >&2; exit 1; fi
	done
	printf 'example.com\n' >"$tmp/root/etc/routepolicy/user.d/domain-policy.list"
	printf '%s\n' 'portable whitespace: passed (five lists, tabs/CRLF/comments, canonical roundtrip, invalid controls rejected)'
	[ "${1:-}" != --whitespace ] || exit 0
fi
for package in network dhcp firewall smartdns; do [ "$(cat "$tmp/root/etc/config/$package")" = "unchanged $package" ]; done
reject() { if sh "$tool" config-import <"$1" >/dev/null 2>&1; then printf 'accepted malicious declaration: %s\n' "$1" >&2; exit 1; fi; }
{ cat "$tmp/export"; printf 'rule\tdomain-policy\tinvalid-domain\n'; } >"$tmp/invalid-domain"; reject "$tmp/invalid-domain"
{ cat "$tmp/mixed-export"; printf 'rule\tipv4-policy\t999.1.1.1\n'; } >"$tmp/invalid-ip"; reject "$tmp/invalid-ip"
printf 'routepolicy-config\t2\nsensitive\t1\n' >"$tmp/future"; reject "$tmp/future"
for payload in 'file	../../etc/config/network	anything' 'rule	../network	anything' 'journal	current	confirmed' 'main	enabled	1
main	enabled	0'; do
	{ printf 'routepolicy-config\t1\nsensitive\t1\n'; printf '%b\n' "$payload"; } >"$tmp/bad"; reject "$tmp/bad"
done
{ cat "$tmp/export"; printf 'main\tname\tbad\001value\n'; } >"$tmp/control"; reject "$tmp/control"
{ cat "$tmp/export"; printf 'source\tfeed.name\t\300\257\n'; } >"$tmp/utf8"; reject "$tmp/utf8"
dd if=/dev/zero of="$tmp/huge" bs=1024 count=2050 2>/dev/null; reject "$tmp/huge"
mkdir -p "$tmp/lib/converters"
cp "$ROUTEPOLICY_LIBEXEC/common" "$ROUTEPOLICY_LIBEXEC/lifecycle" "$tmp/lib/"
cp "$ROUTEPOLICY_LIBEXEC/converter-lib" "$tmp/lib/"
cp "$ROUTEPOLICY_LIBEXEC/converters/"* "$tmp/lib/converters/"
cat >"$tmp/lib/init-topology" <<'SH'
#!/bin/sh
[ -z "${TEST_RESTORE_TOPOLOGY_LOG:-}" ] || printf '%s\n' "$@" >"$TEST_RESTORE_TOPOLOGY_LOG"
SH
cat >"$tmp/lib/init-transaction" <<'SH'
#!/bin/sh
[ -z "${TEST_RESTORE_INIT_LOG:-}" ] || printf '%s\n' "$@" >"$TEST_RESTORE_INIT_LOG"
printf '{"ok":true,"token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n'
SH
chmod +x "$tmp/lib/init-topology" "$tmp/lib/init-transaction"
export ROUTEPOLICY_LIBEXEC="$tmp/lib"
tool="$tmp/lib/lifecycle"
cat >"$tmp/bin/mv" <<'SH'
#!/bin/sh
/usr/bin/mv "$@" || exit $?
target=
for arg do target=$arg; done
if [ -n "${TEST_DECL_KILL_TO:-}" ] && [ "$target" = "$TEST_DECL_KILL_TO" ]; then kill -KILL "$PPID"; fi
SH
chmod +x "$tmp/bin/mv"
mapping=$(printf 'lan\twan\tusbwan\t-\t-\t-\t-\t-\t-\t-\t-\t192.0.2.53\t198.51.100.53\t1\t1\n')
journal="$tmp/root/etc/routepolicy/state/init-transaction/declarations"
if [ "${1:-}" = --active-netns ]; then
	[ "${TEST_NFT_ISOLATED:-0}" = 1 ] && [ "$(readlink /proc/self/ns/net)" != "$(readlink /proc/1/ns/net)" ] && [ -n "$NATIVE_IP" ] && [ -n "$NATIVE_NFT" ]
	printf '#!/bin/sh\nexec "%s" "$@"\n' "$NATIVE_IP" >"$tmp/bin/ip"
	printf '#!/bin/sh\nexec "%s" "$@"\n' "$NATIVE_NFT" >"$tmp/bin/nft"
	"$NATIVE_IP" -Version
	printf '%s\n' "$mapping" | sh "$tool" restore-prepare >/dev/null
	[ "$(cat "$journal/phase")" = installed ]; sh "$tool" restore-recover >/dev/null
	cp "$tmp/root/etc/config/routepolicy" "$tmp/netns.before"
	"$NATIVE_NFT" add table inet routepolicy
	if printf '%s\n' "$mapping" | sh "$tool" restore-prepare >/dev/null 2>&1; then printf 'real nft owner accepted\n' >&2; exit 1; fi
	cmp "$tmp/netns.before" "$tmp/root/etc/config/routepolicy"; [ "$(cat "$journal/phase")" = rolled_back ]
	"$NATIVE_NFT" delete table inet routepolicy
	printf '%s\n' 'real empty netns restore: passed (actual ip-full all-table query accepts absent FIB; real nft owner rejected unchanged)'
	exit 0
fi
for command_name in nft ip; do
	cat >"$tmp/bin/$command_name" <<'SH'
#!/bin/sh
name=${0##*/}
[ ! -f "$ROUTEPOLICY_ROOT/$name.fail" ] || exit 1
if [ "$name:${TEST_RESTORE_FOREIGN_ALIAS:-0}" = ip:1 ]; then
    table=office; [ "$2" != -N ] || table=211
    case "$*" in
        *'rule show') printf '13000: from all fwmark 0x800/0x800 lookup %s\n' "$table" ;;
        *'route show table all') printf 'default dev eth7 table %s\n' "$table" ;;
    esac
fi
[ ! -f "$ROUTEPOLICY_ROOT/$name.output" ] || cat "$ROUTEPOLICY_ROOT/$name.output"
SH
done
for activity in enabled receipt nft rule route unknown; do
	uci set routepolicy.main.enabled=0
	case "$activity" in
		enabled) uci set routepolicy.main.enabled=1 ;;
		receipt) mkdir -p "${journal%/*}"; printf 'old receipt\n' >"${journal%/*}/applied-placeholder"; mv "${journal%/*}/applied-placeholder" "$tmp/root/etc/routepolicy/state/applied" ;;
		nft) printf 'table inet routepolicy\n' >"$tmp/root/nft.output" ;;
		rule) printf '12000: from all fwmark 0x100/0x100 lookup 200\n' >"$tmp/root/ip.output" ;;
		route) printf 'default via 198.51.100.1 dev eth2 table 200\n' >"$tmp/root/ip.output" ;;
		unknown) : >"$tmp/root/nft.fail" ;;
	esac
	cp "$tmp/root/etc/config/routepolicy" "$tmp/active.before"
	if printf '%s\n' "$mapping" | sh "$tool" restore-prepare >"$tmp/active-error" 2>&1; then printf 'restore accepted active/unknown target: %s\n' "$activity" >&2; exit 1; fi
	grep -Fq '先显式停用' "$tmp/active-error"
	cmp "$tmp/active.before" "$tmp/root/etc/config/routepolicy"
	[ ! -e "$journal" ]
	rm -f "$tmp/root/nft.output" "$tmp/root/ip.output" "$tmp/root/nft.fail" "$tmp/root/etc/routepolicy/state/applied"
done
uci set routepolicy.main.enabled=0
printf '# original app configuration\n' >"$tmp/root/etc/config/routepolicy"
printf '%s\n' 'active restore admission: passed (enabled, receipt, nft, rule/route, unknown query; no declaration writes)'
[ "${1:-}" != --active-target ] || exit 0
TEST_RESTORE_TOPOLOGY_LOG="$tmp/web-plan" python3 "$ROOT/tests/core/config-roundtrip.py" \
	"$ROOT/routepolicy/files/usr/sbin/routepolicyctl" "$tmp/json-export" "$tmp/export" "$stage" "$mapping"
restore_gateway_arguments() (
	export TEST_RESTORE_TOPOLOGY_LOG="$tmp/restore-topology-args" TEST_RESTORE_INIT_LOG="$tmp/restore-init-args"
	export TEST_RESTORE_FOREIGN_ALIAS=1
	# A legacy 14-field request can import a declaration with no unknown DNS fields.
	awk -F '\t' '$1!="unportable"' "$tmp/export" | sh "$tool" config-import >/dev/null
	fields=$(printf 'lan\twan\trp_init_policy\tpolicy\teth2\tdhcp\t-\t-\t-\t-\t-\t192.0.2.53\t198.51.100.53\t1')
	cli="$ROOT/routepolicy/files/usr/sbin/routepolicyctl"
	expect_gateway() {
		# $1 = expected ordinary gateway; the remaining words stream one request.
		gateway=$1; shift
		"$@" >"$tmp/prepare-reply"
		grep -Fq '"ok":true' "$tmp/prepare-reply"
		[ "$(wc -l <"$TEST_RESTORE_TOPOLOGY_LOG")" -eq 15 ] && [ "$(tail -n 1 "$TEST_RESTORE_TOPOLOGY_LOG")" = "$gateway" ]
		[ "$(wc -l <"$TEST_RESTORE_INIT_LOG")" -eq 15 ] && [ "$(tail -n 1 "$TEST_RESTORE_INIT_LOG")" = "$gateway" ]
		sed '1d' "$TEST_RESTORE_INIT_LOG" >"$tmp/restore-candidate-args"
		sed '1d' "$TEST_RESTORE_TOPOLOGY_LOG" | cmp - "$tmp/restore-candidate-args"
		sh "$tool" restore-recover >/dev/null
	}
	prepare_line() { printf '%s\n' "$1" | sh "$tool" restore-prepare; }
	for columns in 14 15 16; do
		gateway=-
		case "$columns" in
			14) payload=$fields ;;
			15) payload=$(printf '%s\t1' "$fields") ;;
			16) gateway=10.21.1.2; payload=$(printf '%s\t1\t%s' "$fields" "$gateway") ;;
		esac
		expect_gateway "$gateway" prepare_line "$payload"
		# #71: dd counted every short pipe read as a whole block, so a 16-column request
		# split right after its 15-column prefix lost its ordinary gateway silently.
		[ "$(uname -s)" = Linux ] || continue
		expect_gateway "$gateway" python3 "$ROOT/tests/core/request-chunks.py" "$cli" restore-prepare "$payload" bytes
		expect_gateway "$gateway" python3 "$ROOT/tests/core/request-chunks.py" "$cli" restore-prepare "$payload" 3 7 14 $(( ${#payload} / 2 )) $(( ${#fields} + 2 ))
	done
	sh "$tool" config-import <"$tmp/mixed-export" >/dev/null
	printf '%s\n' 'restore mapping: 14/15 fields default to the same safe candidate in preflight and prepare'
)
restore_gateway_arguments
[ "${1:-}" != --restore-default-gateway ] || exit 0
if printf '%s\n\n' "$mapping" | sh "$tool" restore-prepare >/dev/null 2>&1; then printf 'multi-line mapping accepted\n' >&2; exit 1; fi
if printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n\n' | sh "$tool" init-apply-request >/dev/null 2>&1; then printf 'multi-line token accepted\n' >&2; exit 1; fi
journal="$tmp/root/etc/routepolicy/state/init-transaction/declarations"
for name in domain-policy domain-default ipv4-policy ipv4-default local-hosts; do printf '# original %s\n' "$name" >"$tmp/root/etc/routepolicy/user.d/$name.list"; done
cp "$tmp/root/etc/config/routepolicy" "$tmp/app.before"
for key in routepolicy domain-policy domain-default ipv4-policy ipv4-default local-hosts; do
	case "$key" in routepolicy) target="$tmp/root/etc/config/routepolicy" ;; *) target="$tmp/root/etc/routepolicy/user.d/$key.list" ;; esac
	if printf '%s\n' "$mapping" | TEST_DECL_KILL_TO="$target" sh "$tool" restore-prepare >/dev/null 2>&1; then printf 'declaration kill point was not reached: %s\n' "$key" >&2; exit 1; fi
	[ "$(cat "$journal/phase")" = installing ]
	if sh "$tool" migrate >/dev/null 2>&1; then printf 'other writer bypassed incomplete declarations\n' >&2; exit 1; fi
	sh "$tool" restore-recover >/dev/null
	cmp "$tmp/app.before" "$tmp/root/etc/config/routepolicy"
	for name in domain-policy domain-default ipv4-policy ipv4-default local-hosts; do [ "$(cat "$tmp/root/etc/routepolicy/user.d/$name.list")" = "# original $name" ]; done
done
target="$tmp/root/etc/routepolicy/user.d/domain-policy.list"
if printf '%s\n' "$mapping" | TEST_DECL_KILL_TO="$target" sh "$tool" restore-prepare >/dev/null 2>&1; then exit 1; fi
printf 'external edit\n' >"$target"
cp "$tmp/root/etc/config/routepolicy" "$tmp/partial-app"
if sh "$tool" restore-recover >/dev/null 2>&1; then printf 'external declaration edit overwritten\n' >&2; exit 1; fi
[ "$(cat "$target")" = 'external edit' ]; cmp "$tmp/partial-app" "$tmp/root/etc/config/routepolicy"
cp "$journal/expected/domain-policy" "$target"
if TEST_DECL_KILL_TO="$tmp/root/etc/config/routepolicy" sh "$tool" restore-recover >/dev/null 2>&1; then exit 1; fi
sh "$tool" restore-recover >/dev/null
cmp "$tmp/app.before" "$tmp/root/etc/config/routepolicy"
uci set routepolicy.main.config_schema=2
if sh "$tool" config-export >/dev/null 2>&1; then printf 'future schema executed\n' >&2; exit 1; fi
printf '%s\n' 'lifecycle declaration tests: passed (UTF-8, unknown DNS, staging, strict schema, paths, journal, duplicates, controls, size)'
printf '%s\n' 'declaration interruption tests: passed (six install boundaries, writer exclusion, external conflict, interrupted recovery)'
