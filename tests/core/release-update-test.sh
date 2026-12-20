#!/bin/sh
set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export ROUTEPOLICY_ROOT="$root" PATH="$root/bin:$PATH"
dir="$root/var/run/routepolicy-release"
mkdir "$root/bin" "$root/release"
cat >"$root/bin/curl" <<'EOF'
#!/bin/sh
while [ "$1" != -o ]; do shift; done
case "$3" in
	https://api.github.com/repos/FelixJI/openwrt-routepolicy/releases/latest) echo '{}' >"$2" ;;
	https://github.com/FelixJI/openwrt-routepolicy/releases/download/v1.2.3/"$2") cp "$ROUTEPOLICY_ROOT/release/$2" "$2" ;;
	*) exit 1 ;;
esac
EOF
cat >"$root/bin/jsonfilter" <<'EOF'
#!/bin/sh
case "$4" in
	'@.tag_name') echo v1.2.3 ;;
	'@.assets[*].name') printf '%s\n' "routepolicy-1.2.3-r$REV.apk" "luci-app-routepolicy-1.2.3-r$REV.apk" ;;
	*) exit 1 ;;
esac
EOF
cat >"$root/bin/apk" <<'EOF'
#!/bin/sh
case "$1" in
	list) printf 'routepolicy 1.0.0-r1\nluci-app-routepolicy 1.0.0-r1\n' ;;
	version) echo "$CMP" ;;
esac
EOF
chmod +x "$root"/bin/*
(
	cd "$root/release"
	touch routepolicy-1.2.3-r1.apk luci-app-routepolicy-1.2.3-r1.apk install-common.sh
	echo 'test "$1" = --allow-local-unsigned && echo invoked >>"$ROUTEPOLICY_ROOT/calls" && exit "$RESULT"' >install.sh
	sha256sum -- * >SHA256SUMS
)
run() {
	sh "$(dirname "$0")/../../routepolicy/files/usr/libexec/routepolicy/release-update" "$1" >"$root/result"
}
expect() {
	run "$1"
	flock -w 10 "$dir/lock" true
	[ "$(cat "$dir/status")" = "$2" ] || { cat "$dir/status" "$dir/log"; exit 1; }
}
export REV=1 RESULT=0 CMP='='
expect check 'current 1.2.3-r1'
CMP='>'
expect check 'ahead 1.2.3-r1'
CMP='<'
expect check 'available 1.2.3-r1'
if run 'install 1.2.4-r1'; then exit 1; fi
( flock 8; if run check; then exit 1; fi ) 8>"$dir/lock"
REV=2
expect 'install 1.2.3-r1' 'changed 1.2.3-r2'
REV=1
expect check 'available 1.2.3-r1'
echo corrupt >"$root/release/install-common.sh"
expect 'install 1.2.3-r1' 'download-failed 1.2.3-r1'
[ ! -e "$root/calls" ]
: >"$root/release/install-common.sh"
RESULT=1
expect check 'available 1.2.3-r1'
expect 'install 1.2.3-r1' 'install-failed 1.2.3-r1'
RESULT=0
expect check 'available 1.2.3-r1'
expect 'install 1.2.3-r1' 'complete 1.2.3-r1'
[ "$(wc -l <"$root/calls")" = 2 ]
echo 'Release update tests passed.'
