#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-status-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/etc/config" "$tmp/etc/routepolicy/state" "$tmp/etc/smartdns/conf.d" "$tmp/proc/sys/kernel/random"
: >"$tmp/etc/config/routepolicy"; : >"$tmp/etc/smartdns/conf.d/90-routepolicy.conf"
printf '00000000-0000-4000-8000-000000000001\n' >"$tmp/proc/sys/kernel/random/boot_id"
printf 'boot_id=00000000-0000-4000-8000-000000000001\npolicy_interface=usbwan\n' >"$tmp/etc/routepolicy/state/applied"
PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	ROUTEPOLICY_OUTPUT=json "$ROOT/routepolicy/files/usr/libexec/routepolicy/status" >"$tmp/status.json"
grep -Fq '"dynamic":null' "$tmp/status.json" || { echo "missing counter must not be zero"; exit 1; }
mkdir -p "$tmp/bin"
cat >"$tmp/bin/nft" <<'STUB'
#!/bin/sh
if [ "$*" != "-t list table inet routepolicy" ]; then exec "$STUB_NFT" "$@"; fi
cat <<'NFT'
table inet routepolicy {
 chain prerouting {
  jump classify comment "routepolicy: classify LAN destination"
 }
 chain output {
  counter packets 12 bytes 150 return comment "routepolicy: local IPv4 routing disabled"
 }
 chain classify {
  ip daddr @domain_policy4 counter packets 13 bytes 910 comment "routepolicy: dynamic policy"
  ip daddr @static_policy4 counter packets 0 bytes 0 comment "routepolicy: static policy"
 }
 chain source_postrouting {
  iifname "br-test" counter packets 301 bytes 420 comment "routepolicy: LAN forwarded"
  oifname "eth1" counter packets 8 bytes 784 comment "routepolicy: marked egress"
 }
}
NFT
STUB
chmod +x "$tmp/bin/nft"
TEST_MARK=0x00000100 TEST_MARK_MASK=0x00000100 STUB_NFT="$ROOT/tests/core/stubs/nft" PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
 ROUTEPOLICY_OUTPUT=json "$ROOT/routepolicy/files/usr/libexec/routepolicy/status" >"$tmp/traffic.json"
for field in '"ip_rule":true' '"dynamic":13' '"static":0' '"forwarded":301' '"egress":8' '"local_active":false' '"lan_active":true'; do
 grep -Fq "$field" "$tmp/traffic.json" || { cat "$tmp/traffic.json"; exit 1; }
done
for fragment in \
	'"versions":{"luci_app_routepolicy":"0.3.1-r1","smartdns":"46.1-r2"}' \
	'"service":{"running":true,"applied":true,"enabled":true}' \
	'"routing":{"real_default":true,"blackhole":true' \
	'"smartdns":{"running":true,"fragment_loaded":false}' \
	'"interfaces":{"lan":{"name":"lan","device":"br-test","address":"192.0.2.1","online":true' \
	'"sets":{"domain_policy4":2'; do
	grep -Fq "$fragment" "$tmp/status.json" || { printf 'missing status contract fragment: %s\n' "$fragment" >&2; cat "$tmp/status.json" >&2; exit 1; }
done
# The LuCI overview must not serialize the table or count any set.
TEST_NFT_LOG="$tmp/nft.log" TEST_IP_LOG="$tmp/ip.log" PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" \
	ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	"$ROOT/routepolicy/files/usr/sbin/routepolicyctl" status-overview --json >"$tmp/overview.json"
[ "$(cat "$tmp/nft.log")" = '-t list table inet routepolicy
list tables' ]
[ "$(grep -c 'route show table 200$' "$tmp/ip.log")" = 1 ]
python3 - "$tmp/status.json" "$tmp/overview.json" <<'PY'
import json, sys
full, overview = (json.load(open(path)) for path in sys.argv[1:])
del full['sets']
assert full == overview
PY
mkdir -p "$tmp/bin"
cat >"$tmp/bin/nft" <<'EOF'
#!/bin/sh
case "$*" in
	'list tables') echo 'table inet routepolicy' ;;
	*domain_policy4) printf 'set x {\n elements = { 1.2.3.4,\n'; exit 1 ;;
	*domain_default4) printf 'set x {\n type ipv4_addr\n}\n' ;;
	*static_policy4) printf 'set x {\n elements = { 1.2.3.4,\n 8.8.8.8 }\n}\n' ;;
	*static_default4) printf 'set x {\n elements = { 1.2.3.4 }\n}\n'; exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/nft"
PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	ROUTEPOLICY_OUTPUT=json "$ROOT/routepolicy/files/usr/libexec/routepolicy/status" >"$tmp/partial.json"
grep -Fq '"sets":{"domain_policy4":null,"domain_default4":0,"static_policy4":2,"static_default4":null}' "$tmp/partial.json"
mkdir -p "$tmp/var/etc/smartdns"
printf '%s\n' 'conf-file /etc/smartdns/conf.d/90-routepolicy.conf' >"$tmp/var/etc/smartdns/smartdns.conf"
PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	ROUTEPOLICY_OUTPUT=json "$ROOT/routepolicy/files/usr/libexec/routepolicy/status" >"$tmp/status-loaded.json"
grep -Fq '"policy_device_match":false' "$tmp/status-loaded.json"
grep -Fq '"dns_profile":"custom"' "$tmp/status-loaded.json"
grep -Fq '"smartdns":{"running":true,"fragment_loaded":true}' "$tmp/status-loaded.json" || {
	printf '%s\n' 'generated SmartDNS configuration did not prove fragment loading' >&2
	cat "$tmp/status-loaded.json" >&2
	exit 1
}
# Model the global delta separately from the absolute base / override
# reads. Mutate each view during the observation, including a late change.
(
	export PATH="$tmp/bin:$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_OUTPUT=json \
		ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" STUB_UCI="$ROOT/tests/core/stubs/uci"
	cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
case "$2" in get|show|changes) ;; *) echo write >>"$ROUTEPOLICY_ROOT/writes"; exit 1 ;; esac
case "$3" in
	routepolicy.main.enabled) echo 0; exit ;;
	routepolicy.main.route_local_traffic) echo 1; exit ;;
esac
# Model each UCI read using the requested file. The live file can change
# and return to A while an observer is reading its individual options.
case "$TEST_EDIT:$3" in
	aba:*/routepolicy*|override:*/routepolicy*)
		file=${3%.main.*}
		IFS=' ' read -r active table <"$file" || exit 1
		case "$2:$3" in
			show:*/routepolicy)
				echo 'routepolicy.main=main'
				echo "routepolicy.main.enabled='$active'"
				echo "routepolicy.main.route_table='$table'"
				exit ;;
			get:*/routepolicy.main.enabled)
				if [ "$TEST_EDIT" = aba ]; then echo '0 200' >"$ROUTEPOLICY_ROOT/etc/config/routepolicy"; fi
				echo "$active"; exit ;;
			get:*/routepolicy.main.route_table)
				if [ "$TEST_EDIT" = aba ]; then
					grep -Fxq '0 200' "$ROUTEPOLICY_ROOT/etc/config/routepolicy" || exit 1
					echo '1 201' >"$ROUTEPOLICY_ROOT/etc/config/routepolicy"
					touch "$ROUTEPOLICY_ROOT/restored"
				fi
				echo "$table"; exit ;;
		esac ;;
esac
case "$3" in
	"$ROUTEPOLICY_ROOT/var/run/uci/"*) set -- "$1" "$2" "$ROUTEPOLICY_ROOT/etc/config/${3##*/}" ;;
esac
case "$2:$3" in
	changes:routepolicy)
		case $TEST_EDIT in
			staged) echo "routepolicy.main.enabled='0'"; echo "routepolicy.main.route_local_traffic='1'" ;;
			blocked) exit 1 ;;
			during) if [ -e "$ROUTEPOLICY_ROOT/read" ]; then echo "routepolicy.main.enabled='0'"; fi ;;
		esac
		exit 0 ;;
	show:*/routepolicy)
		case "$TEST_EDIT" in
			legacy-notes)
				cat <<'VIEW'
routepolicy.main=main
routepolicy.note_020000000001=device_note
routepolicy.note_020000000001.label='routepolicy.main.route_local_traffic=0'
routepolicy.note_020000000002=device_note
routepolicy.note_020000000002.label='routepolicy.main.config_schema=1'
routepolicy.note_020000000003=device_note
routepolicy.note_020000000003.label='owner'\''s
routepolicy.main.route_local_traffic=0
routepolicy.main.config_schema=1'
VIEW
				exit ;;
			wrong-main)
				echo 'routepolicy.main=main_old'
				echo "routepolicy.note_020000000001.label='routepolicy.main=main'"
				exit ;;
			unreadable-local) echo "routepolicy.main.route_local_traffic='1'" ;;
			unreadable-schema) echo "routepolicy.main.config_schema='1'" ;;
		esac
		if [ "$TEST_EDIT" = committed ] && [ -e "$ROUTEPOLICY_ROOT/read" ]; then echo 'routepolicy.main.enabled=0'; fi
		;;
	get:*/routepolicy.main.route_table) touch "$ROUTEPOLICY_ROOT/read"; [ "$TEST_EDIT" != unreadable ] || exit 1 ;;
	get:*/routepolicy.main.enabled) if [ "$TEST_EDIT" = disabled ]; then echo 0; exit; fi ;;
esac
exec "$STUB_UCI" "$@"
EOF
	cat >"$tmp/bin/ip" <<'EOF'
#!/bin/sh
if [ "$*" = '-4 route show table 200' ]; then
	case "$TEST_EDIT" in
		unprotected) echo 'default dev br-test'; exit ;;
		offline) echo 'blackhole default metric 32760'; exit ;;
	esac
fi
exec "$STUB_IP" "$@"
EOF
	export STUB_IP="$ROOT/tests/core/stubs/ip"
	chmod +x "$tmp/bin/uci" "$tmp/bin/ip"
	check_status() {
		rm -f "$tmp/read"
		TEST_EDIT=$1 "$ROOT/routepolicy/files/usr/sbin/routepolicyctl" status-overview --json >"$tmp/checked" || return 1
	}
	check_status staged
	grep -Fq '"native_pending":true' "$tmp/checked"
	grep -Fq '"enabled":true' "$tmp/checked"
	grep -Fq '"route_local_traffic":false' "$tmp/checked"
	check_status unprotected
	grep -Fq '"blackhole":false' "$tmp/checked"
	grep -Fq '"applied":false' "$tmp/checked"
	check_status offline
	grep -Fq '"real_default":false' "$tmp/checked"
	check_status disabled
	grep -Fq '"enabled":false' "$tmp/checked"
	grep -Fq '"applied":false' "$tmp/checked"
	for edit in blocked during; do
		check_status "$edit"
		grep -Fq '"native_pending":null' "$tmp/checked"
	done
	check_status legacy-notes
	grep -Fq '"route_local_traffic":false' "$tmp/checked"
	for edit in committed unreadable bad wrong-main unreadable-local unreadable-schema; do
		if TEST_BAD_CONFIG=$([ "$edit" != bad ] && echo 0 || echo 1) check_status "$edit"; then exit 1; fi
		grep -Fq '"ok":false' "$tmp/checked"
		if grep -Eq '"(table|enabled|applied)"' "$tmp/checked"; then exit 1; fi
	done
	mkdir -p "$tmp/var/run/rpcd/snapshot-files" "$tmp/tmp/.uci"
	check_status clean
	grep -Fq '"native_pending":null' "$tmp/checked"
	rmdir "$tmp/var/run/rpcd/snapshot-files"
	echo damaged >"$tmp/tmp/.uci/routepolicy"
	check_status clean
	grep -Fq '"native_pending":null' "$tmp/checked"
	rm "$tmp/tmp/.uci/routepolicy"
	touch "$tmp/var/run/uci"
	if check_status clean; then exit 1; fi
	rm "$tmp/var/run/uci"
	mkdir "$tmp/var/run/uci"
	echo '1 201' >"$tmp/var/run/uci/routepolicy"
	check_status override
	grep -Fq '"table":201' "$tmp/checked"
	grep -Fq '"ip_rule":false' "$tmp/checked"
	grep -Fq '"applied":false' "$tmp/checked"
	rm "$tmp/var/run/uci/routepolicy"
	echo '1 201' >"$tmp/etc/config/routepolicy"
	check_status aba
	[ -e "$tmp/restored" ]
	grep -Fq '"native_pending":false' "$tmp/checked"
	grep -Fq '"service":{"running":true,"applied":false,"enabled":true}' "$tmp/checked"
	grep -Fq '"ip_rule":false,"table":201' "$tmp/checked"
	: >"$tmp/etc/config/routepolicy"
	check_status clean
	grep -Fq '"native_pending":false' "$tmp/checked"
	[ ! -e "$tmp/writes" ]
)
printf 'source_bootstrap=1\n' >>"$tmp/etc/routepolicy/state/applied"
PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	ROUTEPOLICY_OUTPUT=json "$ROOT/routepolicy/files/usr/libexec/routepolicy/status" >"$tmp/status-bootstrap.json"
grep -Fq '"source_bootstrap":true' "$tmp/status-bootstrap.json"
grep -Fq '"applied":false' "$tmp/status-bootstrap.json"
printf 'boot_id=00000000-0000-4000-8000-000000000001\npolicy_interface=usbwan\n' >"$tmp/etc/routepolicy/state/applied"
printf '00000000-0000-4000-8000-000000000002\n' >"$tmp/proc/sys/kernel/random/boot_id"
PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
	ROUTEPOLICY_OUTPUT=json "$ROOT/routepolicy/files/usr/libexec/routepolicy/status" >"$tmp/status-stale.json"
grep -Fq '"applied":false' "$tmp/status-stale.json" || { printf 'stale boot receipt was reported applied\n' >&2; exit 1; }
# --- source-bootstrap 共享状态契约（PR #24 P2）---
# 回执权威：bootstrap 运行回执始终视为未确认引导；WAL marker 仅在事务未终态时生效。
# 终态 = rolled_back/confirmed/exited；expired 只在 prepared 阶段写入，按未知保守。
# link-phase 依赖真实符号链接，仅 Linux 完整覆盖（Windows 退化为未知内容同样保守）。
BOOT=00000000-0000-4000-8000-000000000003
wal=$tmp/etc/routepolicy/state/init-transaction/current
run_status_json() {
	PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
		ROUTEPOLICY_OUTPUT=json "$ROOT/routepolicy/files/usr/libexec/routepolicy/status"
}
run_diagnose_text() {
	PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
		ROUTEPOLICY_OUTPUT=text "$ROOT/routepolicy/files/usr/libexec/routepolicy/diagnose" 2>&1 || :
}
set_wal() {
	rm -rf "$wal"
	[ -n "${1:-}" ] || return 0
	mkdir -p "$wal"
	[ "$1" = missing-phase ] || printf '%s\n' "$1" >"$wal/phase"
	case "$1" in
		link-phase) rm -f "$wal/phase"; ln -s damaged "$wal/phase" ;;
		multiline-phase) printf 'confirmed\n\n' >"$wal/phase" ;;
		binary-phase) printf 'confirmed\000\n' >"$wal/phase" ;;
	esac
	printf '1111111111111111111111111111111\n' >"$wal/source-bootstrap"
}
set_receipt() {
	printf 'boot_id=%s\npolicy_interface=usbwan\nsource_bootstrap=%s\n' "$BOOT" "$1" >"$tmp/etc/routepolicy/state/applied"
	printf '%s\n' "$BOOT" >"$tmp/proc/sys/kernel/random/boot_id"
}

# 复现：失败初始化回滚后保留 marker，随后普通 apply 成功（非 bootstrap 回执）。
set_wal rolled_back; set_receipt 0
run_status_json >"$tmp/s-repro.json"
grep -Fq '"source_bootstrap":false' "$tmp/s-repro.json" || { printf '终态 rolled_back 的陈旧 marker 被误报为引导中\n' >&2; cat "$tmp/s-repro.json" >&2; exit 1; }
grep -Fq '"applied":true' "$tmp/s-repro.json" || { printf '普通 apply 成功后被陈旧 marker 压为未应用\n' >&2; cat "$tmp/s-repro.json" >&2; exit 1; }
run_diagnose_text >"$tmp/d-repro.txt"
! grep -q 'source-bootstrap:' "$tmp/d-repro.txt" || { printf 'diagnose 对终态陈旧 marker 假报引导未确认\n' >&2; grep 'source-bootstrap:' "$tmp/d-repro.txt" >&2; exit 1; }

# 回执权威：终态也不得把仍是 bootstrap 的运行回执报为成功。
for phase in rolled_back confirmed exited; do
	set_wal "$phase"; set_receipt 1
	run_status_json >"$tmp/s-$phase-r1.json"
	grep -Fq '"source_bootstrap":true' "$tmp/s-$phase-r1.json" || { printf '终态 %s 不得弱化 bootstrap 回执\n' "$phase" >&2; cat "$tmp/s-$phase-r1.json" >&2; exit 1; }
	grep -Fq '"applied":false' "$tmp/s-$phase-r1.json" || { printf '终态 %s 的 bootstrap 回执不得视为已应用\n' "$phase" >&2; exit 1; }
done

# 终态 + 普通回执：陈旧 marker 是恢复证据，不再视为引导窗口。
for phase in rolled_back confirmed exited; do
	set_wal "$phase"; set_receipt 0
	run_status_json >"$tmp/s-$phase-r0.json"
	grep -Fq '"source_bootstrap":false' "$tmp/s-$phase-r0.json" || { printf '终态 %s 的陈旧 marker 被误报为引导中\n' "$phase" >&2; cat "$tmp/s-$phase-r0.json" >&2; exit 1; }
	grep -Fq '"applied":true' "$tmp/s-$phase-r0.json" || { printf '终态 %s 后普通 apply 应视为已应用\n' "$phase" >&2; exit 1; }
done

# 未完成/冲突/未知/损坏阶段用普通回执，确保 phase 检测真正被覆盖，且保持保守。
for phase in applying pending rolling_back confirming conflict prepared expired unknown missing-phase link-phase multiline-phase binary-phase; do
	set_wal "$phase"; set_receipt 0
	run_status_json >"$tmp/s-$phase.json"
	grep -Fq '"source_bootstrap":true' "$tmp/s-$phase.json" || { printf '阶段 %s 应保守视为未确认引导\n' "$phase" >&2; cat "$tmp/s-$phase.json" >&2; exit 1; }
	grep -Fq '"applied":false' "$tmp/s-$phase.json" || { printf '阶段 %s 不得视为已应用\n' "$phase" >&2; exit 1; }
done

run_init_status() {
	PATH="$ROOT/tests/core/stubs:$PATH" ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy" \
		"$ROOT/routepolicy/files/usr/sbin/routepolicyctl" init-status --json
}

# init-status 只按所报 WAL 判断（E19-458-01）：终态 marker 不再 pending。
for phase in rolled_back confirmed exited; do
	set_wal "$phase"; set_receipt 0
	run_init_status >"$tmp/i-$phase.json"
	grep -Fq '"phase":"'"$phase"'"' "$tmp/i-$phase.json" || { printf 'init-status 未报告阶段 %s\n' "$phase" >&2; cat "$tmp/i-$phase.json" >&2; exit 1; }
	grep -Fq '"source_bootstrap":false' "$tmp/i-$phase.json" || { printf 'init-status 对终态 %s 仍报引导 pending\n' "$phase" >&2; cat "$tmp/i-$phase.json" >&2; exit 1; }
done
for phase in pending unknown; do
	set_wal "$phase"; set_receipt 0
	run_init_status >"$tmp/i-$phase.json"
	grep -Fq '"source_bootstrap":true,"sources_state":"pending"' "$tmp/i-$phase.json" || { printf 'init-status 对阶段 %s 应保守报告引导 pending\n' "$phase" >&2; cat "$tmp/i-$phase.json" >&2; exit 1; }
done

# 真实未确认引导：pending + bootstrap 回执，diagnose 保留失败项。
set_wal pending; set_receipt 1
run_status_json >"$tmp/s-pending.json"
grep -Fq '"source_bootstrap":true' "$tmp/s-pending.json" || { printf 'pending 引导应报告 source_bootstrap=true\n' >&2; exit 1; }
grep -Fq '"applied":false' "$tmp/s-pending.json" || { printf '未确认引导不得视为已应用\n' >&2; exit 1; }
run_diagnose_text >"$tmp/d-pending.txt"
grep -q '\[fail\] source-bootstrap:' "$tmp/d-pending.txt" || { printf 'diagnose 应保留未确认引导失败项\n' >&2; exit 1; }

# A corrupt token resembling a terminal phase keeps the bootstrap marker authoritative.
set_wal multiline-phase; set_receipt 0
run_diagnose_text >"$tmp/d-damaged.txt"
grep -q '\[fail\] source-bootstrap:' "$tmp/d-damaged.txt"

# 无 WAL：仅 bootstrap 回执时保持保守（旧契约不变）。
set_wal ''; set_receipt 1
run_status_json >"$tmp/s-nowal.json"
grep -Fq '"source_bootstrap":true' "$tmp/s-nowal.json" || { printf '无 WAL 的 bootstrap 回执应保守视为未确认引导\n' >&2; exit 1; }
grep -Fq '"applied":false' "$tmp/s-nowal.json" || { printf '无 WAL 的 bootstrap 回执不得视为已应用\n' >&2; exit 1; }

printf '%s\n' 'source-bootstrap shared state contract tests: passed'
printf 'status contract tests: passed\n'
