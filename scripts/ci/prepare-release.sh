#!/bin/sh
# 将核心、LuCI 和原安装介质封装为一个可上传的 APK。
set -eu
umask 022

SDK_DIR=${1:?需要 SDK 目录}
destination=${2:?需要输出目录}
parent=$(dirname -- "$destination")
mkdir -p -- "$parent"
stage=$(mktemp -d -- "$parent/.routepolicy-release.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
OUT_DIR=$stage/root/usr/share/routepolicy-installer
mkdir -p -- "$OUT_DIR" "$stage/release"

# 离线安装介质单入口：与 APK、清单一同封装，并统一纳入既有 SHA256SUMS。
source_root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
installer="$source_root/scripts/install.sh"
[ -f "$installer" ] || {
    printf '缺少 scripts/install.sh 离线安装入口。\n' >&2
    exit 1
}
cp "$installer" "$OUT_DIR/install.sh"
cp "$source_root/routepolicy/files/usr/libexec/routepolicy/common" "$OUT_DIR/install-common.sh"

find "$SDK_DIR/bin/packages/x86_64" -type f \( -name 'routepolicy-*.apk' -o \
    -name 'luci-app-routepolicy-*.apk' \) -print > "$stage/assets"
while IFS= read -r asset; do
    name=${asset##*/}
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
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
    printf '%s\n' 'SDK 必须包含恰好一个 routepolicy APK。' >&2
    exit 1
fi
core=${1##*/}
set -- "$OUT_DIR"/luci-app-routepolicy-*.apk
if [ "$#" -ne 1 ] || [ ! -f "$1" ] || [ "${1##*/}" != "luci-app-$core" ]; then
    printf 'SDK 必须包含恰好一个与 %s 同版本的 LuCI APK。\n' "$core" >&2
    exit 1
fi
expected_version=$(cd "$source_root" && python3 -B scripts/ci/release-version.py --apk-version)
if [ "$core" != "routepolicy-$expected_version.apk" ]; then
    printf 'SDK 产物 %s 与当前源码要求的版本 %s 不一致。\n' "$core" "$expected_version" >&2
    exit 1
fi

# 保留安装器消费的内部介质清单。外层清单仅覆盖下载的成品。
(cd "$OUT_DIR" && sha256sum -- *) > "$stage/SHA256SUMS"
mv "$stage/SHA256SUMS" "$OUT_DIR/"
STAGING_DIR_HOST=$(cd "$SDK_DIR/staging_dir/host" && pwd)
export STAGING_DIR_HOST
host="$STAGING_DIR_HOST/bin"
: "${ROUTEPOLICY_SIGN_KEY:?缺少 APK 签名私钥路径}"
chmod 0644 "$OUT_DIR"/*
file="routepolicy-installer-$expected_version.apk"
hook="$source_root/scripts/installer-post.sh"
install -Dm644 "$source_root/scripts/installer-ui/menu.json" "$stage/root/usr/share/luci/menu.d/routepolicy-installer.json"
install -Dm644 "$source_root/scripts/installer-ui/acl.json" "$stage/root/usr/share/rpcd/acl.d/routepolicy-installer.json"
install -Dm644 "$source_root/scripts/installer-ui/status.js" "$stage/root/www/luci-static/resources/view/routepolicy-installer.js"
"$host/fakeroot" "$host/apk" mkpkg --sign-key "$ROUTEPOLICY_SIGN_KEY" \
    --info name:routepolicy-installer --info "version:$expected_version" \
    --info arch:x86_64 --info license:MIT \
    --info 'description:RoutePolicy protected installer including LuCI' \
    --script "post-install:$hook" --script "post-upgrade:$hook" \
    --files "$stage/root" --output "$stage/release/$file"
OUT_DIR=$stage/release
test -s "$OUT_DIR/$file"
(cd "$OUT_DIR" && sha256sum -- "$file" > SHA256SUMS)
# 同一文件系统内整体交付；已有完整介质或其他文件时，保留原目录并失败。
if [ -d "$destination" ]; then
    chmod --reference="$destination" "$OUT_DIR"
fi
mv -T -- "$OUT_DIR" "$destination"
