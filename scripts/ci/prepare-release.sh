#!/bin/sh
# 将 SDK 生成的 APK 与 apk 仓库索引收集为 GitHub Release 附件。
set -eu

SDK_DIR=${1:?需要 SDK 目录}
destination=${2:?需要输出目录}
parent=$(dirname -- "$destination")
mkdir -p -- "$parent"
stage=$(mktemp -d -- "$parent/.routepolicy-release.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
OUT_DIR=$stage/media
mkdir -- "$OUT_DIR"

# 离线安装介质单入口：与 APK、清单一同发布，并统一纳入既有 SHA256SUMS。
source_root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
installer="$source_root/scripts/install.sh"
[ -f "$installer" ] || {
    printf '缺少 scripts/install.sh 离线安装入口。\n' >&2
    exit 1
}
cp "$installer" "$OUT_DIR/install.sh"
cp "$source_root/routepolicy/files/usr/libexec/routepolicy/common" "$OUT_DIR/install-common.sh"

# 在本次构建的独立目录内收集。跨 feed 的索引以 feed 名区分，APK 同名必须报错。
find "$SDK_DIR/bin/packages/x86_64" -type f \( -name 'routepolicy-*.apk' -o \
    -name 'luci-app-routepolicy-*.apk' -o -name 'packages.adb' -o -name 'index.json' \) -print > "$stage/assets"
while IFS= read -r asset; do
    name=${asset##*/}
    case "$name" in
        packages.adb|index.json)
            feed=${asset%/*}
            name=${feed##*/}-$name
            ;;
    esac
    # 与安装器的 SHA256SUMS 文件名约定一致，保证每个附件都可交付。
    case "$name" in
        [!A-Za-z0-9]*|*[!A-Za-z0-9._+-]*|routepolicy-.apk)
            printf '安装介质不支持此附件名：%s\n' "$name" >&2
            exit 1
            ;;
    esac
    if [ -e "$OUT_DIR/$name" ]; then
        printf 'SDK 中存在同名发布附件：%s\n' "$name" >&2
        exit 1
    fi
    cp -- "$asset" "$OUT_DIR/$name"
    if [ ! -s "$OUT_DIR/$name" ]; then
        printf 'SDK 发布附件为空：%s\n' "$asset" >&2
        exit 1
    fi
done < "$stage/assets"

set -- "$OUT_DIR"/routepolicy-*.apk
[ "$#" -eq 1 ] && [ -f "$1" ] || {
    printf '%s\n' 'SDK 必须包含恰好一个 routepolicy APK。' >&2
    exit 1
}
core=${1##*/}
set -- "$OUT_DIR"/luci-app-routepolicy-*.apk
[ "$#" -eq 1 ] && [ -f "$1" ] && [ "${1##*/}" = "luci-app-$core" ] || {
    printf 'SDK 必须包含恰好一个与 %s 同版本的 LuCI APK。\n' "$core" >&2
    exit 1
}
expected_version=$(cd "$source_root" && python3 -B scripts/ci/release-version.py --apk-version)
if [ "$core" != "routepolicy-$expected_version.apk" ]; then
    printf 'SDK 产物 %s 与当前源码要求的版本 %s 不一致。\n' "$core" "$expected_version" >&2
    exit 1
fi
set -- "$OUT_DIR"/*-packages.adb
[ -f "$1" ] || {
    printf '%s\n' '未收集到 OpenWrt apk packages.adb 索引。\n' >&2
    exit 1
}

cat > "$OUT_DIR/INSTALL.txt" <<'EOF'
RoutePolicy 离线安装介质（仅 OpenWrt 25.12 x86_64）

已安装支持网页升级的版本时，可先备份并暂停其他维护操作，在“服务 → 路由策略 → 系统维护 → RoutePolicy 双包升级”检查并确认升级至最新正式版。安装过程中 rpcd 会重启，请重新登录核对双包版本。

1. 只需上传本 Release 的 routepolicy-*-openwrt-25.12-x86_64.tar.gz 到设备空目录，进入该目录执行：
  tar -xzf routepolicy-*-openwrt-25.12-x86_64.tar.gz
   若已经解压或使用同版本的完整散件，直接从第 2 步开始。
2. 在该目录先核对整套介质完整性：
  sha256sum -c SHA256SUMS
   任一文件校验失败时，停止安装并重新下载完整介质。
3. 单入口安装（--allow-local-unsigned 是对安装本仓库未签名本地 APK 的显式确认）：
  sh install.sh --allow-local-unsigned

在单人维护窗口执行安装。暂停其他管理员的 UCI 保存、原生 APK 和历史版本的停用入口。安装器在首次包写入前获取 RoutePolicy 统一写锁，覆盖依赖安装、双包安装及 APK 钩子。任一配置事务尚待完成、恢复记录损坏、rpcd 快照、未提交的配置、写锁忙、不兼容 schema 或任一应用包降级都会阻止安装。缺失、损坏、重复或版本混杂的介质也会被拒绝。

LuCI 的“路由策略 → 系统维护”可核对双包的已安装版本与维护事务。更新这两个包时使用本 Release 完整介质和上述 install.sh。普通系统软件包在原生 LuCI 软件包管理界面单项确认，SmartDNS 来源切换沿用 SSH 预检和恢复介质。

依赖经 apk adbdump 从本地 APK 元数据解析、apk info --exists 区分缺失与已满足（虚拟依赖解析到 provider，已满足依赖的既有版本与来源一律保留）后，先用官方软件源以默认签名安装缺失依赖，再以 --network=no --repositories-file /dev/null 的离线求解 --simulate 预检（发现会改变本介质双包以外的包时直接拒绝）并安装本地双包，装后按 manifest 精确核对双包落地。脚本不下载并执行远程脚本、不修改网络配置、不批量升级。使用第三方软件源或 vendor world 与官方源不一致的设备，依赖阶段可能被 apk 原生拒绝；本入口不使用 --force-broken-world，请先恢复与官方源一致的环境。

若依赖求解无法打开索引缓存，核对 /etc/apk/repositories.d/distfeeds.list 仅含当前发行版官方源后，运行 APK_CONFIG=/dev/null apk --repositories-file /etc/apk/repositories.d/distfeeds.list update 缓存签名索引。离线固件恢复需提前准备同一发行版的官方索引与缺失依赖。

标准 OpenWrt 固件自带 BusyBox flock，可以在完整 flock 包落地前建立统一写锁。精简固件若同时缺少 flock 命令和 BusyBox applet，安装器会在包写入前拒绝。请先恢复标准固件或准备受支持的 flock。

收到 HUP、INT 或 TERM 时，安装器等待已开始的 APK 命令返回并中止后续阶段，分别返回 129、130 或 143。以现场输出区分尚未写入、APK 成功返回、可能部分安装及已完成核验。请保留配置与介质，用 apk info -v routepolicy luci-app-routepolicy 和 logread | tail -n 100 核对现场。初始化和导入先查看 routepolicyctl init-status、routepolicyctl restore-status，按原事务运行 init-recover 或 restore-recover；SmartDNS 包事务按原版本运行 routepolicyctl smartdns-package-recover；rpcd 快照在原入口完成确认或回滚。排除失败原因后，使用同版本或更新的兼容完整介质重新执行 sh install.sh --allow-local-unsigned，再完成下方 RPC 检查和实际分流检查。确需退回旧环境时，使用升级前已验证的完整系统备份或虚拟机快照恢复相匹配的程序和配置。

如果安装器提示普通 apply 事务尚未收敛，请保留恢复记录，核对并排除提示的冲突，再用已安装的 routepolicyctl apply-recover 恢复并确认成功。之后可重新安装；需要应用当前配置时再运行 routepolicyctl apply。

等价的手工检查（供审阅；routepolicyctl validate 仅已启用实例）：
  routepolicyctl validate
  ubus list | grep -qx routepolicy
  ubus call routepolicy status '{}'

最后一条应返回包含 "ok": true 的状态对象。LuCI 包安装流程会清理 LuCI 服务端缓存并同步重启 rpcd；重启失败会使包脚本报错，不需要重启路由器。若对象检查仍失败，请先运行 logread | grep -Ei 'rpcd|ucode|routepolicy' | tail -n 100 保存插件加载错误，不要启用 RoutePolicy。安装后 RoutePolicy 保持默认禁用状态；升级已启用实例时 install.sh 不会宣称默认禁用或未接管。不要在未验证的版本或架构上安装。
LuCI 中可在“服务 → 路由策略 → 运行状态”查看本机系统指标和受管接入设备的可见终端，分流停用时仍可查看。
*-packages.adb 是本次构建产生的 apk 仓库索引，*-index.json 供人工审计；发布 APK 未签名，直接安装时仅应使用本仓库 Release 中的文件。
EOF

{
    printf 'OpenWrt SDK: %s\n' "${OPENWRT_SDK_VERSION:-unknown}"
    printf 'Source revision: %s\n' "${GITHUB_SHA:-unknown}"
    printf 'Build timestamp (UTC): %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '\nAttached APK files:\n'
    printf '%s\n' "luci-app-$core" "$core"
} > "$OUT_DIR/BUILD-INFO.txt"

# Release workflow 是这一份摘要清单的权威生产者；下载者用它拒绝在传输或
# 交接过程中发生字节损坏的附件。SDK 本身的完整性校验仍只消费 OpenWrt 官方摘要。
(
    cd "$OUT_DIR"
    sha256sum -- *
) > "$stage/SHA256SUMS"
mv -- "$stage/SHA256SUMS" "$OUT_DIR/"
# 保留散件供旧版 LuCI 升级。归档只封装清单及其覆盖的文件。
bundle="routepolicy-$expected_version-openwrt-25.12-x86_64.tar.gz"
(
    cd "$OUT_DIR"
    tar -czf "../$bundle" -- *
)
mv -- "$stage/$bundle" "$OUT_DIR/"
# 同一文件系统内整体交付；已有完整介质或其他文件时，保留原目录并失败。
if [ -d "$destination" ]; then
    chmod --reference="$destination" "$OUT_DIR"
fi
mv -T -- "$OUT_DIR" "$destination"
