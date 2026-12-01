#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
sed 's/.*/"&\\n"/' "$root/routepolicy/files/usr/share/routepolicy/netify-local.conf" >"$tmp/site-profile.inc"
cc -std=c11 -Wall -Wextra -Werror -I"$tmp" "$root/tests/core/site-reader-test.c" -ljson-c -o "$tmp/site-test"
"$tmp/site-test"
