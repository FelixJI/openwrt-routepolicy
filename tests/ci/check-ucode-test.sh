#!/bin/sh
# Exercise the real SDK compiler in a disposable source tree.
set -eu
helper=$(pwd)/tests/ci/check-ucode.sh
compiler=$(realpath "${1:?pass the SDK host ucode path}")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

cd "$tmp"
plugin=luci-app-routepolicy/root/usr/share/rpcd/ucode/routepolicy
module=routepolicy/example.uc
mkdir -p "$(dirname "$plugin")" routepolicy
printf '%s\n' 'existing compiler output' >uc.out
printf '%s\n' 'let value = 1;' >"$module"
cp "$module" "$plugin"
sh "$helper" "$compiler"
cp "$module" valid.uc
for source in "$module" "$plugin"; do
    printf '%s\n' 'let =' >"$source"
    if sh "$helper" "$compiler" 2>"$tmp/compiler-error"; then
        printf '编译检查漏掉了语法错误 %s\n' "$source" >&2
        exit 1
    fi
    cp valid.uc "$source"
done
printf '%s\n' 'existing compiler output' | cmp - uc.out
printf '%s\n' 'SDK ucode 编译回归通过。'
