#!/bin/sh
# scripts/install.sh 的功能级 mock 契约测试：只用临时目录、PATH 桩和仓库内
# 真实 SDK adbdump 夹具；不需要设备/apk。真实 apk-tools 3.0.5 行为由主代理
# 在设备上验证。
set -eu

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
command -v sha256sum >/dev/null 2>&1 || { printf '缺少 sha256sum，install.sh 契约测试无法运行\n' >&2; exit 1; }
fixture_dir=$ROOT/tests/ci/install-media-fixtures
[ -f "$fixture_dir/core-adbdump.txt" ] && [ -f "$fixture_dir/luci-adbdump.txt" ] || {
	printf '缺少真实 adbdump 夹具，install.sh 契约测试无法运行\n' >&2
	exit 1
}

work=$(mktemp -d) || { printf '无法创建测试目录\n' >&2; exit 1; }
trap 'rm -rf "$work"' EXIT HUP INT TERM

fail() {
	printf 'install.sh 功能契约测试失败：%s\n' "$1" >&2
	exit 1
}

bin_dir=$work/bin
mkdir -p "$bin_dir"
command -v mkdir >"$work/real-mkdir"
cat >"$bin_dir/mkdir" <<'STUB'
#!/bin/sh
state=${0%/bin/mkdir}
real_mkdir=$(cat "$state/real-mkdir")
case "$#:$1" in
1:*/phase1-apk-start) stage=phase1-launch ;;
1:*/phase2-apk-start) stage=phase2-launch ;;
*) exec "$real_mkdir" "$@" ;;
esac
if [ -f "$state/hold-$stage" ]; then
	if [ "$(awk '{print $4}' "/proc/$$/stat")" = "$(cat "$state/installer-pid")" ]; then
		"$real_mkdir" "$@" || exit $?
		: >"$state/$stage-cancelled"
		exit 0
	fi
	: >"$state/$stage-entered"
	while [ ! -f "$state/release-$stage" ]; do sleep 0.02; done
fi
exec "$real_mkdir" "$@"
STUB
cat >"$bin_dir/id" <<'STUB'
#!/bin/sh
printf '%s\n' "${TEST_ID_UID:-0}"
STUB
cat >"$bin_dir/apk" <<'STUB'
#!/bin/sh
state=${TEST_APK_STATE_DIR:-${0%/bin/apk}}
if [ "$1" = --print-arch ]; then
	printf '%s\n' "${TEST_APK_ARCH:-x86_64}"
	exit 0
fi
if [ "$1" = adbdump ]; then
	cat "${TEST_DUMP_DIR:?}/${2##*/}.adbdump" 2>/dev/null || exit 1
	exit "${TEST_DUMP_STATUS:-0}"
fi
if [ "$1" = version ]; then
	case $3 in
	0.3.2-r1|0.3.3-r1) printf '<\n' ;;
	0.3.3-r2) printf '=\n' ;;
	0.3.3-r3|0.4.0-r1) printf '>\n' ;;
	*) exit 1 ;;
	esac
	exit 0
fi
if [ "$1" = info ] && [ "$2" = --exists ]; then
	case $3 in
	nftables) printf 'nftables-json\n'; exit 0 ;;
	smartdns) printf 'smartdns\n'; exit 0 ;;
	esac
	case " ${TEST_APK_EXIST_OK:-} " in *" $3 "*) printf '%s\n' "$3"; exit 0 ;; esac
	exit "${TEST_APK_EXIST_STATUS:-1}"
fi
if [ "$1" = list ]; then
	printf '%s\n' 'musl 1.2.5-r0' 'base-files 1696~b21cfa8f8c' 'smartdns 46.1-r1'
	if [ "${TEST_UPGRADE_MODE:-0}" = 1 ] && [ ! -f "$state/phase2-done" ]; then
		printf 'routepolicy %s\nluci-app-routepolicy %s\n' "${TEST_OLD_VERSION:-0.3.2-r1}" "${TEST_OLD_LUCI_VERSION:-${TEST_OLD_VERSION:-0.3.2-r1}}"
	fi
	if [ -f "$state/phase2-done" ]; then
		printf '%s\n' 'routepolicy 0.3.3-r2' 'luci-app-routepolicy 0.3.3-r2'
	fi
	[ ! -f "$state/world-extra" ] || cat "$state/world-extra"
	exit 0
fi
printf '%s\n' "$*" >>"${TEST_APK_LOG:-$state/apk.log}"
prev=
for stub_arg in "$@"; do
	if [ "$prev" = --repositories-file ] && [ "$stub_arg" != /dev/null ]; then
		cp "$stub_arg" "$state/repositories-used" 2>/dev/null || :
	fi
	prev=$stub_arg
done
case " $* " in
*' --simulate '*)
	if [ -f "$state/hold-preflight" ]; then
		: >"$state/preflight-entered"
		while [ ! -f "$state/release-preflight" ]; do sleep 0.02; done
	fi
	if printf '%s' "$*" | grep -q -- '--allow-untrusted'; then
		printf '%s\n' "${TEST_APK_NO_LANDING:-0}" "${TEST_APK_WORLD_DRIFT:-0}" "${TEST_PAIR_ADD_STATUS:-${TEST_APK_ADD_STATUS:-0}}" "${TEST_APK_ORPHAN_HOOK:-0}" >"$state/phase2-settings"
		# 阶段二 simulate：apk-tools 3.0.5 实测动作行（含左补空格与 Replacing）。
		if [ -n "${TEST_APK_SIM_OUTPUT:-}" ]; then
			printf '%s\n' "$TEST_APK_SIM_OUTPUT"
		else
			printf '%s\n' '( 1/2) Installing routepolicy (0.3.3-r2)' '(2/2) Replacing luci-app-routepolicy (0.3.3-r1 -> 0.3.3-r2)'
		fi
		exit "${TEST_APK_SIM_STATUS:-0}"
	fi
	# 阶段一 simulate：默认无动作行；TEST_APK_DEP_SIM_OUTPUT 注入外来动作。
	[ -n "${TEST_APK_DEP_SIM_OUTPUT:-}" ] && printf '%s\n' "$TEST_APK_DEP_SIM_OUTPUT"
	exit "${TEST_APK_DEP_SIM_STATUS:-0}"
	;;
esac
phase=phase1
case " $* " in
*' --allow-untrusted '*) phase=phase2 ;;
esac
# Neither package-writing worker should inherit the upload checkpoint.
[ "$(readlink "/proc/$$/fd/3" || :)" != "$state/checkpoint" ] || exit 96
if [ -f "$state/hold-$phase" ]; then
	: >"$state/$phase-entered"
	while [ ! -f "$state/release-$phase" ]; do
		sleep 0.02
	done
fi
if [ "$phase" = phase1 ] && [ "${TEST_APK_CHECK_INPUT:-0}" = 1 ]; then
	IFS= read -r input && [ "$input" = 'keep stdin' ] || exit 8
fi
if [ "$phase" = phase2 ]; then
	{
		IFS= read -r no_landing
		IFS= read -r world_drift
		IFS= read -r add_status
		IFS= read -r orphan_hook
	} <"$state/phase2-settings"
	[ "$no_landing" = 1 ] || : >"$state/phase2-done"
	if [ "$world_drift" = 1 ]; then
		printf 'routepolicy-extra 1.0-r0\nroutepolicy-2foo 1696~b21cfa8f8c\n' >"$state/world-extra"
	fi
	[ "${ROUTEPOLICY_WRITER_KIND:-}" = install ] && [ -L "/proc/$$/fd/9" ] || exit 7
	ROUTEPOLICY_ROOT="$state/root"
	# shellcheck source=../../routepolicy/files/usr/libexec/routepolicy/common
	. "$state/media/install-common.sh"
	if [ "$orphan_hook" = 1 ]; then
		ROUTEPOLICY_ROOT="$state/root" sh -c '
			. "$1"
			rp_writer_enter apply && rp_local_lock "$RP_RUN_DIR/apply.lock" || exit 8
			kill -KILL "$$"
		' routepolicy-hook "$state/media/install-common.sh"
		exit $?
	fi
	rp_writer_enter apply && rp_local_lock "$RP_RUN_DIR/apply.lock" || exit 8
	[ -f "$RP_RUN_DIR/apply.lock/install-hook/owner" ] || exit 8
	rp_local_unlock "$RP_RUN_DIR/apply.lock"
	[ -f "$RP_RUN_DIR/apply.lock/owner" ] || exit 8
	exit "$add_status"
fi
if [ "${TEST_APK_LATE_SNAPSHOT:-0}" = 1 ]; then
	mkdir -p "$state/root/var/run/rpcd/snapshot-delta"
fi
exit "${TEST_APK_ADD_STATUS:-0}"
STUB
cat >"$bin_dir/routepolicyctl" <<'STUB'
#!/bin/sh
[ -n "${TEST_VALIDATE_FAIL:-}" ] && exit 1
exit 0
STUB
cat >"$bin_dir/ubus" <<'STUB'
#!/bin/sh
[ "${TEST_UBUS_FAIL:-0}" = 1 ] && exit 1
if [ "$1" = list ]; then printf 'routepolicy\n'; exit 0; fi
if [ "$1" = call ]; then printf '{"ok":true}\n'; exit 0; fi
exit 1
STUB
cat >"$bin_dir/uci" <<'STUB'
#!/bin/sh
case " $* " in
*' changes routepolicy '*)
	printf '%s' "${TEST_CONFIG_PENDING:-}"
	exit "${TEST_CONFIG_CHANGES_STATUS:-0}" ;;
*' get routepolicy.main.config_schema '*)
	[ -n "${TEST_CONFIG_SCHEMA:-}" ] || exit 1
	printf '%s\n' "$TEST_CONFIG_SCHEMA"; exit 0 ;;
*' get network.lan.ipaddr '*)
	if [ -n "${TEST_LAN_IP:-}" ]; then printf '%s\n' "$TEST_LAN_IP"; else printf '192.168.1.1/24\n'; fi
	exit 0 ;;
*' get routepolicy.main.enabled '*)
	[ -n "${TEST_ENABLED_UNSET:-}" ] && exit 1
	[ -z "${TEST_ENABLED_STATE:-}" ] || printf '%s\n' "$TEST_ENABLED_STATE"
	exit 0 ;;
esac
exit 0
STUB
chmod +x "$bin_dir"/*

export TEST_APK_STATE_DIR=$work
export TEST_APK_LOG=$work/apk.log

make_root() {
	rm -rf "$work/root"
	mkdir -p "$work/root/etc/apk/repositories.d"
	printf "DISTRIB_ID='%s'\nDISTRIB_RELEASE='%s'\n" "$1" "$2" >"$work/root/etc/openwrt_release"
	# 真实 25.12.1 distfeeds 结构（含 kernel/kmods），另含应被跳过的自定义源与错误发行版源。
	{
		printf 'https://downloads.openwrt.org/releases/%s/targets/x86/64/packages/packages.adb\n' "$2"
		printf 'https://downloads.openwrt.org/releases/%s/packages/x86_64/base/packages.adb\n' "$2"
		printf 'https://downloads.openwrt.org/releases/%s/targets/x86/64/kmods/6.12.74-1-dad96e0b324e75e311f44d061391d208/packages.adb\n' "$2"
		printf 'https://downloads.openwrt.org/releases/%s/packages/x86_64/luci/packages.adb\n' "$2"
		printf 'https://downloads.openwrt.org/releases/%s/packages/x86_64/routing/packages.adb\n' "$2"
		printf 'https://downloads.openwrt.org/releases/%s/packages/x86_64/telephony/packages.adb\n' "$2"
		printf 'https://downloads.openwrt.org/releases/%s/packages/x86_64/video/packages.adb\n' "$2"
		printf 'https://example.com/custom/packages.adb\n'
		printf 'https://downloads.openwrt.org/releases/24.10.0/packages/x86_64/base/packages.adb\n'
	} >"$work/root/etc/apk/repositories.d/distfeeds.list"
}

# build_media：介质 APK 内容为占位字节；元数据来自桩读取的 adbdump 文件
# （默认为仓库内真实 SDK 夹具，场景可覆写 $work/dumps）。
build_media() {
	rm -rf "${work:?}/media" "${work:?}/dumps"
	mkdir -p "$work/media" "$work/dumps"
	cp "$ROOT/scripts/install.sh" "$work/media/install.sh"
	cp "$ROOT/routepolicy/files/usr/libexec/routepolicy/common" "$work/media/install-common.sh"
	cp "$fixture_dir/core-adbdump.txt" "$work/dumps/routepolicy-0.3.3-r2.apk.adbdump"
	cp "$fixture_dir/luci-adbdump.txt" "$work/dumps/luci-app-routepolicy-0.3.3-r2.apk.adbdump"
	printf 'core placeholder\n' >"$work/media/routepolicy-0.3.3-r2.apk"
	printf 'luci placeholder\n' >"$work/media/luci-app-routepolicy-0.3.3-r2.apk"
	printf 'install notes\n' >"$work/media/INSTALL.txt"
	( cd "$work/media" && sha256sum install.sh install-common.sh routepolicy-0.3.3-r2.apk luci-app-routepolicy-0.3.3-r2.apk INSTALL.txt >SHA256SUMS )
	rm -f "$work/apk.log" "$work/world-extra" "$work/phase2-done" "$work"/hold-* "$work"/release-* "$work"/*-entered "$work"/*-cancelled
	make_root OpenWrt 25.12.1
}

run_case() {
	env PATH="$bin_dir:$PATH" RP_ROOT="$work/root" TEST_DUMP_DIR="$work/dumps" \
		sh "$work/media/install.sh" "$@" >"$work/stdout.txt" 2>"$work/stderr.txt"
}

run_env_case() {
	env PATH="$bin_dir:$PATH" RP_ROOT="$work/root" TEST_DUMP_DIR="$work/dumps" "$@" \
		>"$work/stdout.txt" 2>"$work/stderr.txt"
}

# Use the real installer and the same one-way descriptor as the upload hook.
reported_case() {
	expected=$1; shift
	status=0
	run_env_case ROUTEPOLICY_INSTALL_REPORT=1 "$@" 3>"$work/checkpoint" || status=$?
	printf '%s\n' "$expected" | cmp -s - "$work/checkpoint" ||
		fail "预期失败阶段 $expected，实际为 $(cat "$work/checkpoint")"
	return "$status"
}

expect_fail() {
	label=$1
	shift
	rc=0
	run_case "$@" || rc=$?
	[ "$rc" -ne 0 ] || fail "$label 应失败但成功"
}

expect_no_apk_add() {
	if [ -f "$work/apk.log" ] && grep -q '^add' "$work/apk.log"; then
		fail '预检失败时不应调用 apk add'
	fi
}

no_add_without_simulate() {
	if [ -f "$work/apk.log" ] && grep '^add' "$work/apk.log" | grep -F -- '--allow-untrusted' | grep -vq -- '--simulate'; then
		fail 'simulate 拒绝后不应执行真实离线安装'
	fi
}

# 1. 正常路径：已安装 smartdns 被保留（阶段一只装缺失依赖），离线 simulate
#    接受实测格式（左补空格、Replacing 自身）
build_media
run_case --allow-local-unsigned || { cat "$work/stderr.txt" >&2; fail '正常安装应成功'; }
[ "$(grep -c '^add' "$work/apk.log")" = 4 ] || fail '应恰好四次 apk add（依赖 simulate/安装、离线 simulate/安装）'
phase1_sim=$(sed -n '1p' "$work/apk.log")
phase1_real=$(sed -n '2p' "$work/apk.log")
printf '%s\n' "$phase1_sim $phase1_real" | grep -Fq -- '--repositories-file' || fail '阶段一必须使用临时官方源'
printf '%s\n' "$phase1_sim $phase1_real" | grep -Fq 'smartdns' && fail '阶段一不得触碰已满足的 smartdns'
printf '%s\n' "$phase1_sim $phase1_real" | grep -Fq 'nftables' && fail '阶段一不得重写已由 nftables-json 提供的虚拟依赖'
printf '%s\n' "$phase1_sim $phase1_real" | grep -Fq 'bind-dig' || fail '阶段一应安装缺失依赖 bind-dig'
[ -f "$work/repositories-used" ] || fail '应捕获阶段一实际使用的源文件'
grep -Fq 'targets/x86/64/kmods/6.12.74-1-dad96e0b324e75e311f44d061391d208/packages.adb' "$work/repositories-used" || fail "必须保留 kernel/kmods 官方源；实际源文件：$(cat "$work/repositories-used")"
grep -Fq 'packages/x86_64/base/packages.adb' "$work/repositories-used" || fail '必须包含 base 官方源'
grep -Fq 'example.com' "$work/repositories-used" && fail '不得继承自定义源'
grep -Fq 'releases/24.10.0' "$work/repositories-used" && fail '不得包含其他发行版源'
sed -n '3p' "$work/apk.log" | grep -Fq -- '--simulate --allow-untrusted --network=no --repositories-file /dev/null' || fail '阶段二应先离线 simulate'
[ "$(sed -n '4p' "$work/apk.log")" = 'add --allow-untrusted --network=no --repositories-file /dev/null --preserve-env=yes ./routepolicy-0.3.3-r2.apk ./luci-app-routepolicy-0.3.3-r2.apk' ] || fail '阶段二应离线仅装本地双包'
grep -Fq 'http://192.168.1.1/cgi-bin/luci' "$work/stdout.txt" || fail '成功输出应提示去 CIDR 后的 LuCI 管理地址'
grep -Fq '向导' "$work/stdout.txt" || fail '未初始化设备应包含向导提示'
grep -Fq '状态未知' "$work/stdout.txt" || fail '未设置 enabled 应报告状态未知'

# 1b. 多地址取首个 IPv4；非法地址回退通用提示
build_media
rc=0
run_env_case TEST_LAN_IP="$(printf '192.168.1.5/24\n10.0.0.5/24')" sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" = 0 ] || fail '多地址场景应成功'
grep -Fq 'http://192.168.1.5/cgi-bin/luci' "$work/stdout.txt" || fail '多地址应取首个 IPv4 条目'
grep -Fq 'http://10.0.0.5' "$work/stdout.txt" && fail '不得展示第二个地址'
build_media
rc=0
run_env_case TEST_LAN_IP='not-an-ip' sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" = 0 ] || fail '非法 LAN 地址不应导致安装失败'
grep -Fq '<设备地址>' "$work/stdout.txt" || fail '非法地址应回退通用设备地址提示'
grep -Fq 'http://192' "$work/stdout.txt" && fail '非法地址不得拼出错误 URL'

# 2. 未显式确认未签名例外
build_media
expect_fail '缺少 --allow-local-unsigned'
expect_no_apk_add

# 3. 非 root / ubus 失败
build_media
rc=0
reported_case platform:none TEST_ID_UID=1000 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail '非 root 应被拒绝'
expect_no_apk_add
build_media
rc=0
reported_case rpc:landed TEST_UBUS_FAIL=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail 'ubus 失败应如实报告'

# 4. 不支持的版本 / 发行标识 / 架构
build_media
make_root OpenWrt 24.10.0
expect_fail '不支持版本应被拒绝'
expect_no_apk_add
build_media
make_root Debian 25.12.1
expect_fail '非 OpenWrt 应被拒绝'
expect_no_apk_add
build_media
rc=0
run_env_case TEST_APK_ARCH=aarch64 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail '不支持架构应被拒绝'
expect_no_apk_add

# 5. 介质损坏 / 重复 / 混杂 / 清单结构问题（含 GNU sha256sum -c 会忽略的坏行）
build_media
printf 'corruption' >>"$work/media/routepolicy-0.3.3-r2.apk"
expect_fail '损坏 APK 应被 SHA256SUMS 拒绝'
expect_no_apk_add
build_media
cp "$work/media/routepolicy-0.3.3-r2.apk" "$work/media/routepolicy-9.9.9-r1.apk"
expect_fail '重复 APK 应被拒绝'
expect_no_apk_add
build_media
rm "$work/media/luci-app-routepolicy-0.3.3-r2.apk"
printf 'luci placeholder\n' >"$work/media/luci-app-routepolicy-0.3.4-r1.apk"
cp "$work/dumps/luci-app-routepolicy-0.3.3-r2.apk.adbdump" "$work/dumps/luci-app-routepolicy-0.3.4-r1.apk.adbdump"
( cd "$work/media" && sha256sum install.sh routepolicy-0.3.3-r2.apk luci-app-routepolicy-0.3.4-r1.apk INSTALL.txt >SHA256SUMS )
expect_fail '版本混杂介质应被拒绝'
expect_no_apk_add
build_media
( cd "$work/media" && sha256sum routepolicy-0.3.3-r2.apk luci-app-routepolicy-0.3.3-r2.apk INSTALL.txt >SHA256SUMS )
expect_fail '缺少 install.sh 记录应被拒绝'
expect_no_apk_add
build_media
( cd "$work/media" && tail -n 1 SHA256SUMS >>SHA256SUMS )
expect_fail '重复 SHA256SUMS 记录应被拒绝'
expect_no_apk_add
build_media
rm "$work/media/INSTALL.txt"
expect_fail '清单内文件缺失应被拒绝'
expect_no_apk_add
build_media
printf 'deadbeef  extra.txt\n' >>"$work/media/SHA256SUMS"
expect_fail '非 64 位 hex 摘要行应被结构校验拒绝'
expect_no_apk_add
build_media
printf '%s-extra.txt\n' "$(printf 'a%.0s' 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0)" >>"$work/media/SHA256SUMS"
expect_fail '坏分隔符行应被结构校验拒绝'
expect_no_apk_add

# 6. 元数据异常（修改 adbdump 夹具）
build_media
sed 's/^  name: routepolicy$/  name: wrong-package/' "$fixture_dir/core-adbdump.txt" >"$work/dumps/routepolicy-0.3.3-r2.apk.adbdump"
expect_fail '元数据包名与文件名不符应被拒绝'
expect_no_apk_add
build_media
sed 's/^  version: 0.3.3-r2$/  version: 0.3.3-r1/' "$fixture_dir/core-adbdump.txt" >"$work/dumps/routepolicy-0.3.3-r2.apk.adbdump"
expect_fail '元数据版本与文件名不符应被拒绝'
expect_no_apk_add
build_media
sed 's/^  arch: x86_64$/  arch: aarch64/' "$fixture_dir/core-adbdump.txt" >"$work/dumps/routepolicy-0.3.3-r2.apk.adbdump"
expect_fail '元数据架构不符应被拒绝'
expect_no_apk_add
build_media
sed 's/^    - curl$/    - --purge/' "$fixture_dir/core-adbdump.txt" >"$work/dumps/routepolicy-0.3.3-r2.apk.adbdump"
expect_fail '依赖 token 注入选项应被拒绝'
expect_no_apk_add
build_media
sed 's/^    - curl$/    - bad dep/' "$fixture_dir/core-adbdump.txt" >"$work/dumps/routepolicy-0.3.3-r2.apk.adbdump"
expect_fail '畸形依赖行（含空格）应被拒绝'
expect_no_apk_add
build_media
rc=0
reported_case media:none TEST_DUMP_STATUS=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail 'adbdump 非零退出应被拒绝'
expect_no_apk_add

build_media
rm "$work/root/etc/apk/repositories.d/distfeeds.list"
expect_fail '缺少官方 distfeeds 文件应被拒绝'
expect_no_apk_add
build_media
: >"$work/root/etc/apk/repositories.d/distfeeds.list"
expect_fail 'distfeeds 无当前发行版源应被拒绝'
expect_no_apk_add

build_media
sed 's|^    - curl$|    - so:libc.musl-x86_64.so.1|' "$fixture_dir/core-adbdump.txt" >"$work/dumps/routepolicy-0.3.3-r2.apk.adbdump"
expect_fail '复杂依赖 token 应显式拒绝'
expect_no_apk_add
build_media
rc=0
run_env_case TEST_APK_EXIST_STATUS=2 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail 'apk info --exists 异常退出码应被拒绝'
expect_no_apk_add

# 7. 阶段一失败与已安装包保护
build_media
rc=0
reported_case deps-write:deps TEST_APK_ADD_STATUS=3 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" = 3 ] || fail "阶段一 apk 失败应透传退出码 3，实际 $rc"
build_media
rc=0
reported_case deps-plan:none TEST_APK_DEP_SIM_STATUS=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail '阶段一 simulate 失败应被拒绝'
no_add_without_simulate
build_media
rc=0
run_env_case TEST_APK_DEP_SIM_OUTPUT='(1/1) Upgrading smartdns (46.1-r1 -> 46.1-r2)' sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail '阶段一升级已安装 smartdns 应被拒绝'
no_add_without_simulate

# A late rpcd confirmation blocks the pair but cannot undo phase one.
build_media
rc=0
reported_case pending:deps TEST_APK_LATE_SNAPSHOT=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" != 0 ] && [ -d "$work/root/var/run/rpcd/snapshot-delta" ] || fail '依赖安装后应保留并拒绝新的待确认快照'
[ "$(grep -c '^add' "$work/apk.log")" = 3 ] || fail '应只写阶段一并预检阶段二'
no_add_without_simulate
build_media
rc=0
reported_case pair-write:pair TEST_PAIR_ADD_STATUS=5 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" = 5 ] || fail '双包安装失败应透传退出码并说明部分安装风险'

# 8. 阶段二 simulate：外来包 / 未知动作在安装前拒绝
build_media
rc=0
reported_case pair-plan:deps TEST_APK_SIM_STATUS=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail 'simulate 失败应被拒绝'
no_add_without_simulate
build_media
rc=0
run_env_case TEST_APK_SIM_OUTPUT='(1/1) Installing otherpkg (1.0-r0)' sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail 'simulate 安装外来包应被拒绝'
grep -Fq '预检' "$work/stderr.txt" || fail '预检拒绝应如实报告'
no_add_without_simulate
build_media
rc=0
run_env_case TEST_APK_SIM_OUTPUT='(1/1) Pinning curl (8.11.1-r0)' sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail 'simulate 未知动作应被拒绝'
no_add_without_simulate

# 9. 离线安装后 world 漂移（含 routepolicy-extra 前缀包必须被精确识别）必须报告
build_media
rc=0
run_env_case TEST_APK_WORLD_DRIFT=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail '离线安装漂移应失败'
grep -Fq '离线安装' "$work/stderr.txt" || fail '漂移错误应如实报告'
grep -Fq 'routepolicy-extra 1.0-r0' "$work/stderr.txt" || fail '前缀同名包漂移不得被误过滤'
grep -Fq 'routepolicy-2foo 1696~b21cfa8f8c' "$work/stderr.txt" || fail '同名前缀包（含 ~ 版本）漂移必须被精确识别'

# 9b. 真实 add 成功但 manifest 未落地新双包：旧 RPC 不足以证明落地
build_media
rc=0
reported_case manifest:pair TEST_APK_NO_LANDING=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail 'manifest 未精确出现介质双包应被拒绝'
grep -Fq '未精确出现' "$work/stderr.txt" || fail '落地失败应如实报告'

# 10. 升级（安装前 manifest 已有核心包）：只报告观察到的 enabled 状态
build_media
rc=0
run_env_case TEST_UPGRADE_MODE=1 TEST_ENABLED_STATE=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" = 0 ] || fail '升级安装应成功'
grep -Fq '观察到 routepolicy.main.enabled=1' "$work/stdout.txt" || fail '升级应报告观察到的 enabled 状态'
grep -Fq '待向导配置' "$work/stdout.txt" && fail '升级不得使用新装向导提示'
grep -Fq '默认禁用' "$work/stdout.txt" && fail '不得宣称默认禁用'
grep -Fq '未接管' "$work/stdout.txt" && fail '不得宣称未改变接管'
grep -Fq '未改变' "$work/stdout.txt" && fail '不得宣称未改变状态'
build_media
rc=0
reported_case validate:verified TEST_UPGRADE_MODE=1 TEST_ENABLED_STATE=1 TEST_VALIDATE_FAIL=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" -ne 0 ] || fail '升级且 enabled=1 时 validate 失败应真实报错'
build_media
rc=0
run_env_case TEST_UPGRADE_MODE=1 TEST_ENABLED_STATE=0 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" = 0 ] || fail '升级且 enabled=0 应成功'
grep -Fq '观察到 routepolicy.main.enabled=0' "$work/stdout.txt" || fail '升级应报告观察到的 enabled=0'
build_media
rc=0
run_env_case TEST_UPGRADE_MODE=1 TEST_ENABLED_UNSET=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" = 0 ] || fail '升级且 enabled 未知不应失败'
grep -Fq '状态未知' "$work/stdout.txt" || fail 'enabled 读取失败应报告状态未知'
grep -Fq '验证完成' "$work/stdout.txt" && fail 'enabled 未知时不得宣称验证完成'

# 版本/schema 不兼容须在缺失依赖和双包的首个写入前拒绝。
for old_version in 0.3.3-r3 0.4.0-r1; do
	build_media
	rc=0
	run_env_case TEST_UPGRADE_MODE=1 TEST_OLD_VERSION="$old_version" TEST_ENABLED_STATE=0 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
	[ "$rc" != 0 ] && [ ! -s "$work/apk.log" ] || fail '停用实例的降级必须零 APK 写入拒绝'
	grep -Fq '不支持降级' "$work/stderr.txt" || fail '降级拒绝原因缺失'
done
build_media
rc=0
run_env_case TEST_UPGRADE_MODE=1 TEST_OLD_LUCI_VERSION=0.4.0-r1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" != 0 ] && [ ! -s "$work/apk.log" ] || fail 'LuCI 单独降级也必须提前拒绝'
build_media
mkdir -p "$work/root/etc/config"
printf 'config main main\n' >"$work/root/etc/config/routepolicy"
rc=0
reported_case compatibility:none TEST_CONFIG_SCHEMA=2 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" != 0 ] && [ ! -s "$work/apk.log" ] || fail '固件重装只剩高 schema 配置时必须零 APK 写入拒绝'
grep -Fq 'schema' "$work/stderr.txt" || fail 'schema 拒绝原因缺失'
for pending_case in masked-schema query-failed; do
	build_media
	mkdir -p "$work/root/etc/config"
	printf "config main main\n option config_schema '2'\n" >"$work/root/etc/config/routepolicy"
	rc=0
	if [ "$pending_case" = masked-schema ]; then
		reported_case pending:none TEST_CONFIG_SCHEMA=1 TEST_CONFIG_PENDING="routepolicy.main.config_schema='1'" sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
	else
		reported_case admission:none TEST_CONFIG_CHANGES_STATUS=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
	fi
	[ "$rc" != 0 ] && [ ! -s "$work/apk.log" ] || fail '已有暂存或无法核对暂存时必须零 APK 写入拒绝'
	grep -Fq '未安装任何内容' "$work/stderr.txt" || fail '暂存拒绝原因缺失'
done
for old_version in 0.3.3-r1 0.3.3-r2; do
	build_media
	run_env_case TEST_UPGRADE_MODE=1 TEST_OLD_VERSION="$old_version" sh "$work/media/install.sh" --allow-local-unsigned || fail 'r1 升 r2 和同版本重装应保持支持'
done

# Rejected recovery records remain byte-for-byte intact through the shared gate.
build_media
fw4_record="$work/root/etc/routepolicy/state/fw4-maintenance"
mkdir -p "$fw4_record"
printf 'restored\n' >"$fw4_record/phase"
run_env_case TEST_UPGRADE_MODE=1 sh "$work/media/install.sh" --allow-local-unsigned ||
	fail '终态防火墙回执必须允许安装器及软件包钩子完成'
grep -Fq 'restored' "$fw4_record/phase" || fail '安装器必须保留已恢复的防火墙回执'

for record in fw4-pending init-pending init-corrupt init-staged exit-rolled-back exit-corrupt declarations declaration-staged smartdns-package apply-intent snapshot-files snapshot-delta; do
	build_media
	state="$work/root/etc/routepolicy/state"
	case "$record" in
	fw4-pending) path="$state/fw4-maintenance/phase"; content=pending-off ;;
	init-pending) path="$state/init-transaction/current/phase"; content=pending ;;
	init-corrupt) path="$state/init-transaction/current/phase"; content=unknown ;;
	init-staged)
		mkdir -p "$state/init-transaction/current"
		printf 'confirmed\n' >"$state/init-transaction/current/phase"
		path="$state/init-transaction/current/phase.new"; content=confirming ;;
	exit-rolled-back|exit-corrupt)
		mkdir -p "$state/init-transaction/current"
		printf 'rolled_back\n' >"$state/init-transaction/current/phase"
		path="$state/init-transaction/current/kind"; content='exit'
		[ "$record" = exit-rolled-back ] || content=unknown ;;
	declarations) path="$state/init-transaction/declarations/phase"; content=installed ;;
	declaration-staged)
		mkdir -p "$state/init-transaction/declarations"
		printf 'committed\n' >"$state/init-transaction/declarations/phase"
		path="$state/init-transaction/declarations/phase.new"; content=rolling_back ;;
	smartdns-package) path="$state/smartdns-package/current/phase"; content=apk-attempted ;;
	apply-intent) path="$state/apply-intent/phase"; content=writing ;;
	snapshot-files|snapshot-delta) path="$work/root/var/run/rpcd/$record/record"; content=keep ;;
	esac
	mkdir -p "${path%/*}"
	printf '%s\n' "$content" >"$path"
	expect_fail "$record" --allow-local-unsigned
	expect_no_apk_add
	printf '%s\n' "$content" | cmp -s - "$path" || fail "$record 准入失败时必须保留恢复记录"
	grep -Fq '未安装任何内容' "$work/stderr.txt" || fail "$record 拒绝原因缺失"
done

build_media
state="$work/root/etc/routepolicy/state/init-transaction/declarations"
mkdir -p "$state"
printf 'installed\n' >"$state/phase"
if run_env_case operation=restore-recover sh "$work/media/install.sh" --allow-local-unsigned; then
	fail '安装器不得继承声明恢复操作的准入豁免'
fi
expect_no_apk_add

for phase in rolled_back exited; do
	build_media
	state="$work/root/etc/routepolicy/state/init-transaction/current"
	mkdir -p "$state"
	printf '%s\n' "$phase" >"$state/phase"
	if [ "$phase" = exited ]; then
		printf 'exit\n' >"$state/kind"
		printf '1\n' >"$state/exit-complete"
	fi
	run_case --allow-local-unsigned || fail "正常终态 $phase 应允许安装"
done

build_media
mkdir -p "$work/root/etc/config"
printf "config main main\n option enabled '0'\n" >"$work/root/etc/config/routepolicy"
run_env_case TEST_CONFIG_SCHEMA=1 sh "$work/media/install.sh" --allow-local-unsigned || fail '无旧工具但保留兼容配置的固件恢复应成功'
build_media
run_env_case TEST_CONFIG_CHANGES_STATUS=1 sh "$work/media/install.sh" --allow-local-unsigned || fail '未安装配置时应接受原生 UCI 的缺失返回码'
build_media
mkdir -p "$work/root/tmp/.uci"
printf 'delta\n' >"$work/root/tmp/.uci/routepolicy"
if run_env_case TEST_CONFIG_CHANGES_STATUS=1 sh "$work/media/install.sh" --allow-local-unsigned; then
	fail '没有基础配置但存在无法核对的 UCI 暂存时应拒绝'
fi
expect_no_apk_add

build_media
printf 'touch "%s"\n' "$work/unverified-helper-executed" >>"$work/media/install-common.sh"
expect_fail '介质 helper 损坏时应在 source 前拒绝' --allow-local-unsigned
expect_no_apk_add
[ ! -e "$work/unverified-helper-executed" ] || fail '介质校验失败时不应 source helper'

build_media
limited_bin="$work/no-flock"
mkdir "$limited_bin"
for tool in awk basename cat chmod cmp cp cut dirname env find grep hexdump ls mktemp rm rmdir sed sh sha256sum sort uniq wc readlink; do
	ln -s "$(command -v "$tool")" "$limited_bin/$tool"
done
cat >"$limited_bin/busybox" <<'STUB'
#!/bin/sh
case "$1" in
flock)
	[ "${TEST_BUSYBOX_FLOCK:-1}" = 1 ] || exit 1
	shift
	exec "$TEST_UTIL_FLOCK" "$@" ;;
*) exit 1 ;;
esac
STUB
chmod +x "$limited_bin/busybox"
run_env_case PATH="$bin_dir:$limited_bin" TEST_UTIL_FLOCK="$(command -v flock)" sh "$work/media/install.sh" --allow-local-unsigned ||
	fail '只有 BusyBox applet 时应使用同一个内核写锁'
build_media
if run_env_case PATH="$bin_dir:$limited_bin" TEST_BUSYBOX_FLOCK=0 sh "$work/media/install.sh" --allow-local-unsigned; then
	fail '固件无 flock 命令或 applet 时应拒绝写入'
fi
expect_no_apk_add
grep -Fq '固件缺少 flock 写锁能力' "$work/stderr.txt" || fail '应区分缺少 flock 能力与锁忙'

build_media
printf 'keep stdin\n' | run_env_case TEST_APK_CHECK_INPUT=1 sh "$work/media/install.sh" --allow-local-unsigned ||
	fail 'APK worker 应继承调用者的标准输入'

build_media
rc=0
run_env_case TEST_APK_ORPHAN_HOOK=1 sh "$work/media/install.sh" --allow-local-unsigned || rc=$?
[ "$rc" = 137 ] || fail '安装器应保留被终止钩子的 APK 退出码'
[ ! -e "$work/root/tmp/routepolicy/apply.lock" ] || fail '终止钩子的锁应在安装器退出时安全回收'
run_case --allow-local-unsigned || fail '终止钩子以后应能重新进入安装器'

for owner_state in dead live unknown; do
	build_media
	python3 - "$work" "$owner_state" <<'PY' || fail '嵌套锁恢复应区分已退出、存活及未知 owner'
import os
from pathlib import Path
import subprocess
import sys

work, state = Path(sys.argv[1]), sys.argv[2]
outer = work / 'root/tmp/routepolicy/apply.lock'
inner = outer / 'install-hook'
inner.mkdir(parents=True)

def write_owner(process, path, version):
    stat = Path(f'/proc/{process.pid}/stat').read_text().rsplit(') ', 1)[1].split()
    path.write_text(f'{version} {process.pid} {stat[19]}\n')

installer = subprocess.Popen(['sleep', '20'])
write_owner(installer, outer / 'owner', 'routepolicy-install-lock-v1')
installer.kill()
installer.wait()
hook = subprocess.Popen(['sleep', '20'])
try:
    if state == 'unknown':
        (inner / 'owner').write_text('unknown\n')
    else:
        write_owner(hook, inner / 'owner', 'routepolicy-writer-v1')
    if state == 'dead':
        hook.kill()
        hook.wait()
    env = dict(os.environ, PATH=f"{work / 'bin'}:{os.environ['PATH']}",
               RP_ROOT=str(work / 'root'), TEST_DUMP_DIR=str(work / 'dumps'))
    cmd = ['sh', str(work / 'media/install.sh'), '--allow-local-unsigned']
    result = subprocess.run(cmd, env=env, capture_output=True, timeout=10)
    if state == 'dead':
        assert result.returncode == 0, result.stderr
        assert not outer.exists()
    else:
        assert result.returncode == 1 and inner.is_dir(), result.stderr
        assert not (work / 'apk.log').exists()
finally:
    if hook.poll() is None:
        hook.kill()
        hook.wait()
PY
done

for stage in preflight phase1-launch phase2-launch phase1 phase2; do
	for signal in HUP INT TERM; do
		case "$stage" in preflight|*-launch) [ "$signal" = TERM ] || continue ;; esac
		build_media
		: >"$work/hold-$stage"
		# A shell started as an asynchronous job can inherit SIGINT ignored.
		# Launch a real installer process and signal its PID at the APK barrier.
		python3 - "$work" "$stage" "$signal" <<'PY' || fail "$stage $signal 取消或同步锁失效"
import fcntl
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

work, stage, signal_name = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
env = dict(os.environ, PATH=f"{work / 'bin'}:{os.environ['PATH']}",
           RP_ROOT=str(work / 'root'), TEST_DUMP_DIR=str(work / 'dumps'))
cmd = ['sh', str(work / 'media/install.sh'), '--allow-local-unsigned']
if stage == 'phase2':
    env['TEST_APK_ADD_STATUS'] = '0'
    env['TEST_APK_NO_LANDING'] = '1'
with (work / 'stdout.txt').open('w') as out, (work / 'stderr.txt').open('w') as err:
    launch = cmd
    if signal_name == 'TERM':
        launch = ['sh', '-c', 'export ROUTEPOLICY_INSTALL_REPORT=1; exec "$@" 3>"$TEST_APK_STATE_DIR/checkpoint"', 'upload', *cmd]
    proc = subprocess.Popen(launch, env=env, stdout=out, stderr=err)
(work / 'installer-pid').write_text(str(proc.pid))
try:
    until = time.monotonic() + 10
    while not (work / f'{stage}-entered').exists():
        assert proc.poll() is None and time.monotonic() < until, (stage, proc.poll())
        time.sleep(0.02)
    with (work / 'root/etc/routepolicy/state/init-transaction/lock').open('r') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise AssertionError('installer did not hold the ordinary writer lock')
    assert all((work / 'root/tmp/routepolicy' / f'{name}.lock/owner').is_file()
               for name in ('apply', 'update', 'smartdns-apply', 'import'))
    if stage == 'preflight':
        contender = subprocess.run(cmd, env=env, capture_output=True, timeout=10)
        assert contender.returncode == 1
        assert '另一个配置或运行态写入正在进行'.encode() in contender.stderr
    sig = signal.Signals[f'SIG{signal_name}']
    proc.send_signal(sig)
    if stage.endswith('-launch'):
        until = time.monotonic() + 5
        while not (work / f'{stage}-cancelled').exists():
            assert proc.poll() is None and time.monotonic() < until, (stage, proc.poll())
            time.sleep(0.02)
    (work / f'release-{stage}').touch()
    assert proc.wait(timeout=15) == 128 + sig
    if signal_name == 'TERM':
        expected = {'preflight': 'deps-plan:none', 'phase1-launch': 'deps-write:none',
                    'phase1': 'deps-write:deps', 'phase2-launch': 'pair-write:deps', 'phase2': 'pair-write:pair'}
        assert (work / 'checkpoint').read_text() == expected[stage] + '\n', stage
finally:
    (work / f'release-{stage}').touch()
    if proc.poll() is None:
        proc.kill()
        proc.wait(timeout=15)
assert not list((work / 'root/tmp/routepolicy').glob('*.lock'))
PY
		if [ "$stage" = preflight ]; then
			grep -Fq '未开始任何包写入' "$work/stderr.txt" || fail '预检取消应报告尚未写入'
			[ "$(grep -c '^add' "$work/apk.log")" = 1 ] || fail '预检取消后不能启动真实 apk 或进入下一阶段'
		elif [ "$stage" = phase1-launch ]; then
			grep -Fq '未开始任何包写入' "$work/stderr.txt" || fail '在阶段一启动门槛处取消应报告未写入'
			[ "$(grep -c '^add' "$work/apk.log")" = 1 ] || fail '在启动门槛取消后不得调用阶段一真实 APK'
		elif [ "$stage" = phase2-launch ]; then
			grep -Fq '阶段一 apk 已成功，未开始安装介质双包' "$work/stderr.txt" || fail '在阶段二启动门槛处取消应保留阶段一成功事实'
			[ "$(grep -c '^add' "$work/apk.log")" = 3 ] || fail '在启动门槛取消后不得调用阶段二真实 APK'
		elif [ "$stage" = phase1 ]; then
			grep -Fq '阶段一 apk 已成功，未开始安装介质双包' "$work/stderr.txt" || fail '依赖已完成时应如实报告阶段一事实'
			[ "$(grep -c '^add' "$work/apk.log")" = 2 ] || fail '阶段一取消后不能开始第二阶段'
		else
			grep -Fq '阶段二 apk 已成功，双包安装后的核验尚未完成' "$work/stderr.txt" || fail '阶段二取消须区分 APK 成功与核验完成'
		fi
		grep -Fq '安装完成（包落地、RPC 可用）' "$work/stdout.txt" && fail '取消不得报告核验成功'
	done
done

printf 'install.sh 功能契约测试通过。\n'
