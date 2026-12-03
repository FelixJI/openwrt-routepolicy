#!/bin/sh
# Run from the source tree, including when a release uses a helper copied from CI.
set -eu

compiler=${1:-ucode}
command -v "$compiler" >/dev/null || { printf '找不到 ucode 编译器 %s\n' "$compiler" >&2; exit 1; }
plugin=luci-app-routepolicy/root/usr/share/rpcd/ucode/routepolicy
[ -f "$plugin" ] || { printf '缺少 rpcd 插件 %s\n' "$plugin" >&2; exit 1; }

# rpcd loads extensionless files. Discard bytecode to preserve the caller's uc.out.
find routepolicy luci-app-routepolicy -type f \( -name '*.uc' -o -path '*/usr/share/rpcd/ucode/*' \) \
    -exec sh -c '
        compiler=$1
        shift
        for file do
            "$compiler" -c -o /dev/null "$file" || exit 1
        done
    ' sh "$compiler" {} +
