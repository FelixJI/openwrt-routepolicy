#!/bin/sh
# Run in sdk/ only for release sources at or before v0.3.3.
set -eu
ucode=staging_dir/hostpkg/bin/ucode
root=../luci-app-routepolicy/root/usr
plugin=$root/share/rpcd/ucode/routepolicy
if [ ! -f "$plugin" ]; then plugin=$root/libexec/rpcd/routepolicy; fi
"$ucode" -c -o /dev/null "$plugin"
if [ -f ../tests/luci/ucode-popen-contract.uc ]; then
    "$ucode" ../tests/luci/ucode-popen-contract.uc
fi
