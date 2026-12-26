#!/bin/sh
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-managed-recovery.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
export ROUTEPOLICY_ROOT="$tmp/root"
LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy"
. "$LIBEXEC/common"
wal="$RP_STATE_DIR/init-transaction/current"
seed() {
	rm -rf "$tmp/root"
	mkdir -p "$wal" "$RP_MANAGED_CURRENT" "$RP_MANAGED_PREVIOUS" "$tmp/expected"
	printf 'old.example\n' >"$RP_MANAGED_CURRENT/feed.domain-policy.list"
	printf 'unknown old current\n' >"$RP_MANAGED_CURRENT/unknown file.keep"
	printf 'unknown old previous\n' >"$RP_MANAGED_PREVIOUS/unknown.previous"
	printf 'new.example\n' >"$tmp/expected/feed.domain-policy.list"
}
reset() {
	seed
	rp_managed_prepare "$wal"
	cp -pR "$tmp/expected" "$wal/managed-expected"
	printf 'previous.next.123\n' >"$wal/managed-swap-name"
}
published() {
	mv "$RP_MANAGED_CURRENT" "$RP_ETC/managed.d/previous.next.123"
	cp -pR "$wal/managed-expected" "$RP_MANAGED_CURRENT"
	rm -rf "$RP_MANAGED_PREVIOUS"
	mv "$RP_ETC/managed.d/previous.next.123" "$RP_MANAGED_PREVIOUS"
	rp_managed_phase "$wal" published
}
restored() {
	rp_managed_restore "$wal"
	rp_managed_equal "$RP_MANAGED_CURRENT" "$wal/managed-before-current"
	rp_managed_equal "$RP_MANAGED_PREVIOUS" "$wal/managed-before-previous"
	rp_managed_restore "$wal"
}
reset; restored
reset; rp_managed_phase "$wal" publishing
mv "$RP_MANAGED_CURRENT" "$RP_ETC/managed.d/previous.next.123"; restored
reset; rp_managed_phase "$wal" publishing
mv "$RP_MANAGED_CURRENT" "$RP_ETC/managed.d/previous.next.123"
cp -pR "$wal/managed-expected" "$RP_MANAGED_CURRENT"; restored
# init-transaction loads validated parameters with globbing disabled. Check
# recovery against the saved bytes, independently of its own comparison.
reset; published
(
	set -f
	rp_managed_restore "$wal"
	case $- in *f*) ;; *) echo 'recovery changed caller shell flags' >&2; exit 1 ;; esac
)
diff -r "$wal/managed-before-current" "$RP_MANAGED_CURRENT"
diff -r "$wal/managed-before-previous" "$RP_MANAGED_PREVIOUS"
reset; published; rp_managed_phase "$wal" restoring
mv "$RP_MANAGED_CURRENT" "$wal/managed-displaced-current"; restored
reset; published; rp_managed_phase "$wal" restoring
rm -rf "$RP_MANAGED_CURRENT"; cp -pR "$wal/managed-before-current" "$RP_MANAGED_CURRENT"
mv "$RP_MANAGED_PREVIOUS" "$wal/managed-displaced-previous"; restored
for external in current previous; do
	reset; published
	printf 'external\n' >"$RP_ETC/managed.d/$external/external.keep"
	if rp_managed_restore "$wal"; then printf 'managed recovery overwrote external %s\n' "$external" >&2; exit 1; fi
	grep -Fxq external "$RP_ETC/managed.d/$external/external.keep"
	grep -Fxq new.example "$RP_MANAGED_CURRENT/feed.domain-policy.list"
done
TEST_MANAGED_MV=$(command -v mv); export TEST_MANAGED_MV
mkdir "$tmp/bin"
cat >"$tmp/bin/mv" <<'SH'
#!/bin/sh
"$TEST_MANAGED_MV" "$@" || exit $?
for target do :; done
if [ -f "$TEST_MANAGED_KILL" ]; then
	case "$(cat "$TEST_MANAGED_KILL"):$target" in
		swap:*/previous.next.*|current:*/current|retired:*/managed-retired-previous|previous:*/previous) rm "$TEST_MANAGED_KILL"; kill -KILL "$PPID" ;;
	esac
fi
SH
chmod +x "$tmp/bin/mv"
export PATH="$tmp/bin:$PATH" TEST_MANAGED_KILL="$tmp/kill" ROUTEPOLICY_LIBEXEC="$LIBEXEC"
for boundary in swap current retired previous; do
	reset
	rm -rf "$wal/managed-expected"; rm "$wal/managed-swap-name"
	mkdir -p "$ROUTEPOLICY_ROOT/proc"
	printf '100.00 0.00\n' >"$ROUTEPOLICY_ROOT/proc/uptime"; printf '10000\n' >"$wal/uptime-start-cs"
	empty=$(mktemp -d "$RP_ETC/managed.d/candidate.XXXXXX")
	printf '%s\n' "$boundary" >"$TEST_MANAGED_KILL"
	if sh -c '. "$ROUTEPOLICY_LIBEXEC/common"; rp_managed_publish "$1" "$2"' routepolicy-empty-publication "$wal" "$empty"; then
		printf 'empty publication kill not reached: %s\n' "$boundary" >&2; exit 1
	fi
	[ ! -e "$TEST_MANAGED_KILL" ]; restored
done
TEST_MANAGED_RM=$(command -v rm); export TEST_MANAGED_RM
cat >"$tmp/bin/rm" <<'SH'
#!/bin/sh
for target do :; done
case "$target" in
 */managed.d/previous)
  if [ "${TEST_MANAGED_PUBLIC_GUARD:-0}" = 1 ]; then "$TEST_MANAGED_RM" "$target/unknown.previous"; kill -KILL "$PPID"; exit 99; fi ;;
 */previous.next.*)
  if [ -f "$TEST_MANAGED_KILL" ]; then
   if [ "$(cat "$TEST_MANAGED_KILL")" != before ]; then "$TEST_MANAGED_RM" "$target/unknown file.keep"; fi
   "$TEST_MANAGED_RM" "$TEST_MANAGED_KILL"; kill -KILL "$PPID"; exit 99
  fi ;;
esac
exec "$TEST_MANAGED_RM" "$@"
SH
chmod +x "$tmp/bin/rm"
reset; rm -rf "$wal/managed-expected"; rm "$wal/managed-swap-name"
mkdir -p "$ROUTEPOLICY_ROOT/proc"; printf '100.00 0.00\n' >"$ROUTEPOLICY_ROOT/proc/uptime"; printf '10000\n' >"$wal/uptime-start-cs"
empty=$(mktemp -d "$RP_ETC/managed.d/candidate.XXXXXX")
TEST_MANAGED_PUBLIC_GUARD=1 rp_managed_publish "$wal" "$empty"
rp_managed_equal "$wal/managed-retired-previous" "$wal/managed-before-previous"
restored
# A killed cleanup can leave an exact swap copy after public rollback settled.
reset; rp_managed_phase "$wal" publishing
swap="$RP_ETC/managed.d/previous.next.123"
mv "$RP_MANAGED_CURRENT" "$swap"
cp -pR "$wal/managed-expected" "$RP_MANAGED_CURRENT"
printf 'before\n' >"$TEST_MANAGED_KILL"
if sh -c '. "$ROUTEPOLICY_LIBEXEC/common"; rp_managed_restore "$1"' routepolicy-cleanup "$wal"; then printf 'complete swap cleanup kill missing\n' >&2; exit 1; fi
[ "$(cat "$wal/managed-phase")" = restored ]
rp_managed_equal "$swap" "$wal/managed-before-current"
restored
[ ! -e "$swap" ]

# Cleanup can be killed after partial unlink only after public state is terminal.
reset; rp_managed_phase "$wal" publishing
mv "$RP_MANAGED_CURRENT" "$RP_ETC/managed.d/previous.next.123"
cp -pR "$wal/managed-expected" "$RP_MANAGED_CURRENT"
: >"$TEST_MANAGED_KILL"
if sh -c '. "$ROUTEPOLICY_LIBEXEC/common"; rp_managed_restore "$1"' routepolicy-cleanup "$wal"; then printf 'partial cleanup kill missing\n' >&2; exit 1; fi
[ "$(cat "$wal/managed-phase")" = restored ]; restored
[ -f "$swap/feed.domain-policy.list" ] && [ ! -e "$swap/unknown file.keep" ]
if rp_managed_cleanup_swap "$wal"; then printf 'partial swap unexpectedly retired\n' >&2; exit 1; fi
cmp "$swap/feed.domain-policy.list" "$wal/managed-before-current/feed.domain-policy.list"
# No durable phase is allowed to act as evidence of publication.
seed
mkdir "$wal/managed-before-current"
cp "$RP_MANAGED_CURRENT/feed.domain-policy.list" "$wal/managed-before-current/"
rp_managed_restore "$wal"
[ "$(cat "$wal/managed-phase")" = unpublished ]
cmp "$wal/managed-before-current/feed.domain-policy.list" "$RP_MANAGED_CURRENT/feed.domain-policy.list"

seed
printf 'prepar' >"$wal/managed-phase.new"
rp_managed_restore "$wal"
[ "$(cat "$wal/managed-phase")" = unpublished ] && [ ! -e "$wal/managed-phase.new" ]
[ ! -e "$wal/managed-before-current" ]

for preparation in fenced legacy; do
	seed; rp_managed_prepare "$wal"
	if [ "$preparation" = fenced ]; then
		rp_managed_phase "$wal" preparing
		printf 'prepare' >"$wal/managed-phase.new"
	else
		mv "$wal/managed-phase" "$wal/managed-phase.new"
	fi
	rp_managed_restore "$wal"
	[ "$(cat "$wal/managed-phase")" = unpublished ]
	rp_managed_equal "$RP_MANAGED_CURRENT" "$wal/managed-before-current"
	rp_managed_equal "$RP_MANAGED_PREVIOUS" "$wal/managed-before-previous"
done

for bad_record in legacy-copy publishing-marker phase-new; do
	seed
	cp -pR "$RP_MANAGED_CURRENT" "$tmp/unpublished-$bad_record"
	case "$bad_record" in
		legacy-copy)
			mkdir "$wal/managed-before-current"; printf 'truncated' >"$wal/managed-before-current/feed.domain-policy.list" ;;
		publishing-marker)
			mkdir "$wal/managed-expected" ;;
		phase-new)
			rp_managed_phase "$wal" preparing
			printf 'publishing\n' >"$wal/managed-phase.new" ;;
	esac
	cp -pR "$wal" "$tmp/damaged-$bad_record"
	if rp_managed_restore "$wal"; then printf 'unexpected managed recovery of %s\n' "$bad_record" >&2; exit 1; fi
	diff -r "$wal" "$tmp/damaged-$bad_record"
	diff -r "$RP_MANAGED_CURRENT" "$tmp/unpublished-$bad_record"
done

printf '%s\n' 'managed WAL recovery: passed (publication/restore rename gaps, idempotence, exact bytes, unknown names, external conflicts)'
printf '%s\n' 'empty snapshot publication: passed (four atomic renames, no public recursive deletion, partial cleanup kill after terminal restore)'
