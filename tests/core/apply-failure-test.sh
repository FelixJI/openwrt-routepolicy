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

# Native, isolated delta. A named read still sees the edit with -t. A
# committed read must follow the target's conf2 override, without the edit.
if [ -n "${TEST_UCI_SDK_ROOT:-}" ]; then (
	[ ! -e /tmp/.uci/routepolicy ] && [ ! -e /tmp/.uci/network ] || exit 1
	cd "$tmp"
	mkdir -p delta var/run/uci
	printf "config main 'main'\n\toption route_local_traffic '0'\nconfig source 'local_a'\n" >etc/config/routepolicy
	printf "config interface 'wan'\n\toption defaultroute '1'\n" >etc/config/network
	native=$TEST_UCI_SDK_ROOT
	uci() {
		"$native/lib/ld-musl-x86_64.so.1" --library-path "$native/lib:$native/usr/lib" "$native/sbin/uci" \
			-c "$tmp/etc/config" -C "$tmp/var/run/uci" -t "$tmp/delta" "$@"
	}
	# Avoid the tuple separator in the random test directory name.
	export ROUTEPOLICY_ROOT=/proc/self/cwd
	. "$LIBEXEC/common"
	uci set routepolicy.main.route_local_traffic=1
	uci set network.wan.defaultroute=0
	[ "$(rp_uci_get main route_local_traffic error)" = 1 ]
	[ "$(rp_uci_config_get network wan defaultroute error)" = 0 ]
	export ROUTEPOLICY_COMMITTED=1
	[ "$(rp_uci_get main route_local_traffic error)" = 0 ]
	[ "$(rp_uci_config_get network wan defaultroute error)" = 1 ]
	[ "$(rp_source_sections)" = local_a ]
	printf "config main 'main'\n\toption route_local_traffic '0'\nconfig source 'local_b'\n" >var/run/uci/routepolicy
	[ "$(rp_source_sections)" = local_b ]
	[ "$(rp_uci_get main route_local_traffic error)" = 0 ]
	[ "$(uci get routepolicy.main.route_local_traffic)" = 1 ]
	[ "$(uci get network.wan.defaultroute)" = 0 ]
	printf 'native reapply: staged values excluded; override and external edits preserved\n'
	# Inject a foreign pending edit *inside* the target UCI command, after
	# the last application-side check. Exercise real libuci commit/reload,
	# including the conf2 override and an anonymous SmartDNS section.
	[ ! -e /tmp/.uci/smartdns ] || exit 1
	mkdir bin
	cat >bin/uci <<'WRAPPER'
#!/bin/sh
set -eu
r=$TEST_UCI_SDK_ROOT
native() {
	"$r/lib/ld-musl-x86_64.so.1" --library-path "$r/lib:$r/usr/lib" "$r/sbin/uci" \
		-c "$PWD/etc/config" -C "$PWD/var/run/uci" -p "$PWD/delta" -t "$PWD/delta" "$@"
}
case " $* " in
	*" commit "*)
		if [ -f append ]; then
			rm append
			native add_list "smartdns.$root_section.conf_files=/etc/concurrent.conf"
			native commit smartdns
		fi
		if [ -f inject ]; then
			rm inject
			native set "smartdns.$root_section.port=5354"
			cp delta/smartdns pending
			printf "\toption unrelated '%s'\n" "$concurrent" >>"$target"
		fi ;;
esac
native "$@"
WRAPPER
	chmod +x bin/uci
	unset -f uci
	export PATH="$tmp/bin:$PATH"
	. "$LIBEXEC/apply-intent"
	# On OpenWrt /tmp is a different mount from persistent UCI config.
	RP_RUN_DIR=$(mktemp -d /dev/shm/routepolicy-run.XXXXXX)
	trap 'rm -rf "$RP_RUN_DIR"' EXIT
	[ "$(stat -c %d "$RP_RUN_DIR")" != "$(stat -c %d etc/config)" ] || exit 1
	mkdir -p etc/routepolicy/state/apply-intent
	test -d "${ai_dir:?}"
	for target in etc/config/smartdns var/run/uci/smartdns; do
		if [ "$target" = etc/config/smartdns ]; then
			root_section=main
			echo "config smartdns 'main'" >"$target"
		else
			cp etc/config/smartdns base
			root_section='@smartdns[0]'
			echo 'config smartdns' >"$target"
		fi
		export root_section target
		chmod 640 "$target"
		printf "\toption port '53'\n\tlist conf_files '/etc/admin.conf'\n" >>"$target"
		for operation in add remove middle; do
			smartdns_enabled=0
			case "$operation" in
				add) smartdns_enabled=1 ;;
				middle)
					uci add_list "smartdns.$root_section.conf_files=/etc/admin-last.conf"
					uci commit smartdns ;;
			esac
			work=$(mktemp -d "$tmp/test.XXXXXX")
			ai_read_registration >"$ai_dir/registration.old"
			ai_plan_registration "$ai_dir/registration.old" >"$ai_dir/registration.new"
			for direction in forward undo; do
				export concurrent="$direction-$operation"
				touch inject
				if [ "$direction" = forward ]; then
					if ai_register; then echo "forward missed concurrent edit" >&2; exit 1; fi
					expected=new
				else
					if ai_restore_registration "$work" 1; then echo "undo missed concurrent edit" >&2; exit 1; fi
					expected=old
					# Reordering cannot be merged into a changed package.
					[ "$operation" != middle ] || expected=new
				fi
				test ! -e inject
				cmp pending delta/smartdns
				[ "$(uci get "smartdns.$root_section.port")" = 5354 ]
				[ "$(uci get "$RP_ROOT/$target.$root_section.port")" = 53 ] || {
					echo 'committed foreign pending port' >&2; exit 1; }
				[ "$(uci get "$RP_ROOT/$target.$root_section.unrelated")" = "$concurrent" ]
				uci revert smartdns
				ai_read_registration >actual
				cmp "$ai_dir/registration.$expected" actual
				if [ "$direction-$operation" = undo-middle ]; then
					ai_restore_registration "$(mktemp -d "$tmp/retry.XXXXXX")" 1
					ai_read_registration >actual
					cmp "$ai_dir/registration.old" actual
				fi
				[ ! -f base ] || cmp base etc/config/smartdns
			done
			# Seed the inverse transition. Keep foreign values in the list.
			if [ "$smartdns_enabled" = 1 ]; then
				uci add_list "smartdns.$root_section.conf_files=/etc/smartdns/conf.d/90-routepolicy.conf"
				uci commit smartdns
			fi
			rm -rf "$work"
		done
		# Undo removal of the middle entry. Append C at commit entry,
		# after the last preflight. Never lose C or certify a stale undo.
		work=$(mktemp -d "$tmp/test.XXXXXX")
		ai_register
		touch append
		if ai_restore_registration "$work" 1; then echo 'middle undo missed list append' >&2; exit 1; fi
		test ! -e append
		ai_read_registration >actual
		sed 's,$,|/etc/concurrent.conf,' "$ai_dir/registration.new" >expected
		cmp expected actual
		uci del_list "smartdns.$root_section.conf_files=/etc/concurrent.conf"
		uci commit smartdns
		ai_restore_registration "$(mktemp -d "$tmp/retry.XXXXXX")" 1
		ai_read_registration >actual
		cmp "$ai_dir/registration.old" actual
		[ "$(stat -c %a "$target")" = 640 ]
		[ ! -f base ] || cmp base etc/config/smartdns
	done
	printf 'native registration: separate mounts, isolated forward/undo, list conflict and retry, mode and conf2 preserved\n'
); fi

printf 'apply failure tests: passed (nft preflight and invalid configuration preserve runtime)\n'
