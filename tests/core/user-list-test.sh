#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-user-list-tests.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/etc/config" "$tmp/etc/routepolicy/user.d"
: >"$tmp/etc/config/routepolicy"

run_ctl() {
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$ROOT/routepolicy/files/usr/sbin/routepolicyctl" "$@"
}

printf 'B.Example.com\na.example.com\na.example.com\n' | run_ctl user-list write domain-policy --json >"$tmp/write.json"
grep -q '"ok":true' "$tmp/write.json"
expected='a.example.com
b.example.com'
actual=$(cat "$tmp/etc/routepolicy/user.d/domain-policy.list")
[ "$actual" = "$expected" ] || { printf 'normalized output mismatch\n' >&2; exit 1; }

before=$(cat "$tmp/etc/routepolicy/user.d/domain-policy.list")
if printf 'valid.example\nbad_domain.example\n' | run_ctl user-list write domain-policy --json >/dev/null 2>&1; then
	printf 'invalid write unexpectedly succeeded\n' >&2; exit 1
fi
after=$(cat "$tmp/etc/routepolicy/user.d/domain-policy.list")
[ "$before" = "$after" ] || { printf 'failed write changed previous file\n' >&2; exit 1; }

# A writer may disappear before it reaches the final line. Only a complete
# length-prefixed web request, including an explicit zero, may replace a list.
before=$(cat "$tmp/etc/routepolicy/user.d/domain-policy.list")
reject_frame() {
	if printf '%b' "$1" | run_ctl user-list write-sized domain-policy --json >"$tmp/frame" 2>&1; then
		printf 'accepted incomplete or invalid web input\n' >&2; exit 1
	fi
	[ "$(cat "$tmp/etc/routepolicy/user.d/domain-policy.list")" = "$before" ]
}
reject_frame ''
reject_frame '0'
reject_frame '12\n'
reject_frame '24\nnew.example\n'
reject_frame '0\nnew.example\n'
reject_frame 'x\nnew.example\n'
reject_frame '12\nbad_domain!\n'
printf '12\nnew.example\n' | run_ctl user-list write-sized domain-policy --json >"$tmp/frame"
grep -q '"ok":true' "$tmp/frame"
[ "$(cat "$tmp/etc/routepolicy/user.d/domain-policy.list")" = new.example ]
printf '0\n' | run_ctl user-list write-sized domain-policy --json >"$tmp/frame"
[ ! -s "$tmp/etc/routepolicy/user.d/domain-policy.list" ]
printf '%s\n' "$before" | run_ctl user-list write domain-policy --json >/dev/null

run_ctl user-list read domain-policy --json >"$tmp/read.json"
grep -q '"content":"a.example.com\\nb.example.com"' "$tmp/read.json"

# A failed encoder must not vouch for a prefix or for an empty list.
mkdir "$tmp/read-bin"
cat >"$tmp/read-bin/awk" <<'EOF'
#!/bin/sh
case "$1" in
	*printf*'\\n'*) printf '%s' "$PREFIX"; exit 1 ;;
esac
exec "$REAL_AWK" "$@"
EOF
chmod +x "$tmp/read-bin/awk"
for prefix in a.example.com ''; do
	if REAL_AWK="$(command -v awk)" PREFIX="$prefix" PATH="$tmp/read-bin:$PATH" run_ctl user-list read domain-policy --json >"$tmp/partial"; then
		echo 'confirmed an incomplete readback' >&2; exit 1
	fi
	if grep -q '"ok":true' "$tmp/partial"; then exit 1; fi
done
[ "$(cat "$tmp/etc/routepolicy/user.d/domain-policy.list")" = "$before" ]

printf '# "test"\\file\tcomment\r\n\nexample.com\n' >"$tmp/etc/routepolicy/user.d/domain-policy.list"
run_ctl user-list read domain-policy --json >"$tmp/read.json"
python3 -c 'import json,sys; assert json.load(sys.stdin)["content"] == "# \"test\"\\file\tcomment\r\n\nexample.com"' <"$tmp/read.json"

label63=$(printf '%063d' 0 | tr 0 a)
label61=$(printf '%061d' 0 | tr 0 b)
label62=$(printf '%062d' 0 | tr 0 c)
domain253="$label63.$label63.$label61.$label63"
domain254="$label63.$label63.$label62.$label63"
printf '%s\n' "$domain253" | run_ctl user-list write domain-policy --json >/dev/null
if printf '%s\n' "$domain254" | run_ctl user-list write domain-policy --json >/dev/null 2>&1; then
	printf 'overlong domain unexpectedly accepted\n' >&2; exit 1
fi

# Use packetized writes so short reads are deterministic, without sleeps.
ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" python3 - "$ROOT/routepolicy/files/usr/sbin/routepolicyctl" <<'PYTEST'
import json
import os
from pathlib import Path
import subprocess
import sys

command = [sys.argv[1], "user-list", "write", "domain-policy", "--json"]
target = Path(os.environ["ROUTEPOLICY_ROOT"], "etc/routepolicy/user.d/domain-policy.list")
if sys.platform != "linux":
    print("fragmented pipe regression: skipped (Linux packet-mode pipe required)")
    sys.exit(0)
lines = [f"row{i:03d}.example\n".encode() for i in range(300)]
reader, writer = os.pipe2(os.O_DIRECT)
with os.fdopen(reader, "rb") as source:
    process = subprocess.Popen(command, stdin=source, stdout=subprocess.PIPE)
with process:
    try:
        with os.fdopen(writer, "wb", buffering=0) as sink:
            for line in lines:
                sink.write(line)
    except BrokenPipeError:
        pass  # Inspect the saved file even if the reader exited early.
    output, _ = process.communicate(timeout=10)
    assert process.returncode == 0, output
    reported = json.loads(output)["count"]
    assert reported == len(lines), f"expected {len(lines)} saved rows, CLI reported {reported}"
    assert target.read_bytes() == b"".join(lines)
PYTEST

# A sort producer can fail after emitting a valid line. Signal only the
# converter started here, while its parent is waiting for the pipeline.
cp -R "$LIBEXEC" "$tmp/interrupted"
mkdir "$tmp/bin"
cat >"$tmp/interrupted/converters/plain-ipv4" <<'EOF'
#!/bin/sh
export CONVERTER_PID=$$
exec "$REAL_CONVERTER" "$@"
EOF
cat >"$tmp/bin/sort" <<'EOF'
#!/bin/sh
[ -n "$CONVERTER_PID" ] || exec "$REAL_SORT" "$@"
printf '8.8.8.8\n'
kill -"$SIGNAL" "$CONVERTER_PID" || exit 1
: >"$SENT"
exit 73
EOF
chmod +x "$tmp/bin/sort"
printf '1.1.1.1\n' >"$tmp/old"
printf '8.8.8.8\n9.9.9.9\n' >"$tmp/two"
target="$tmp/etc/routepolicy/user.d/ipv4-default.list"
cp "$tmp/old" "$target"
for signal in HUP INT TERM; do
	if CONVERTER_PID='' REAL_CONVERTER="$LIBEXEC/converters/plain-ipv4" REAL_SORT="$(command -v sort)" \
		SIGNAL="$signal" SENT="$tmp/sent-$signal" PATH="$tmp/bin:$PATH" \
		ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$tmp/interrupted" \
		"$tmp/interrupted/user-list" write ipv4-default <"$tmp/two" >"$tmp/write" 2>&1; then
		echo "accepted interrupted sort ($signal)" >&2; exit 1
	fi
	[ -f "$tmp/sent-$signal" ]
	cmp "$tmp/old" "$target"
done
# A signal during the initial read must not look like an empty submission.
cat >"$tmp/bin/head" <<'EOF'
#!/bin/sh
"$REAL_HEAD" "$@" || exit 1
[ "$1 $2" != '-c 262145' ] || {
	kill -TERM "$WRITER_PID" || exit 1
	: >"$SENT"
}
EOF
chmod +x "$tmp/bin/head"
if REAL_HEAD="$(command -v head)" SENT="$tmp/sent-read" PATH="$tmp/bin:$PATH" \
	ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	sh -c 'export WRITER_PID=$$; exec "$ROUTEPOLICY_LIBEXEC/user-list" write ipv4-default' \
	<"$tmp/two" >"$tmp/write" 2>&1; then
	echo 'accepted interrupted read' >&2; exit 1
fi
[ -f "$tmp/sent-read" ]
cmp "$tmp/old" "$target"
run_ctl user-list write ipv4-default <"$tmp/two" >"$tmp/write"
cmp "$tmp/two" "$target"

# Simulate failure of the count needed for the receipt. Publication must
# not precede this last fallible read of the candidate.
mkdir "$tmp/count-bin"
cat >"$tmp/count-bin/awk" <<'EOF'
#!/bin/sh
case "$1" in *'print n+0'*) exit 1 ;; esac
exec "$REAL_AWK" "$@"
EOF
chmod +x "$tmp/count-bin/awk"
printf '12\nnew.example\n' >"$tmp/framed"
printf 'old.example\n' >"$tmp/etc/routepolicy/user.d/domain-policy.list"
if REAL_AWK="$(command -v awk)" PATH="$tmp/count-bin:$PATH" run_ctl user-list write-sized domain-policy --json <"$tmp/framed" >"$tmp/frame"; then
	echo 'published without a count' >&2; exit 1
fi
grep -Fxq 'old.example' "$tmp/etc/routepolicy/user.d/domain-policy.list" || {
	echo 'count failure replaced the saved list' >&2; exit 1
}

# Pad one valid list to exactly the byte limit. A further byte must leave the
# previously published, distinct list intact.
printf 'boundary.example\n#' >"$tmp/bounded"
padding=$((262144 - $(wc -c <"$tmp/bounded")))
head -c "$padding" /dev/zero | tr '\000' x >>"$tmp/bounded"
run_ctl user-list write domain-policy --json <"$tmp/bounded" >"$tmp/write.json"
grep -Fxq 'boundary.example' "$tmp/etc/routepolicy/user.d/domain-policy.list"
printf 'previous.example\n' | run_ctl user-list write domain-policy --json >"$tmp/write.json"
printf x >>"$tmp/bounded"
if run_ctl user-list write domain-policy --json <"$tmp/bounded" >"$tmp/write.json"; then
    printf 'oversized list unexpectedly accepted\n' >&2; exit 1
fi
grep -Fq '"ok":false' "$tmp/write.json"
grep -Fxq 'previous.example' "$tmp/etc/routepolicy/user.d/domain-policy.list"

# Fully distinct, already canonical entries can fill the whole allowance
# without a final newline. The converter adds one, but the applied input
# record and portable export must still fit the same 256 KiB bound.
awk 'BEGIN { for (i=0; i<16383; i++) printf "d%05d.exam.net\n", i; printf "zz16383.exam.net" }' >"$tmp/full"
[ "$(wc -c <"$tmp/full")" -eq 262144 ]
{ printf '262144\n'; cat "$tmp/full"; } | run_ctl user-list write-sized domain-policy --json >"$tmp/full.json"
grep -Fq '"count":16384' "$tmp/full.json"
cmp "$tmp/full" "$tmp/etc/routepolicy/user.d/domain-policy.list"
if { printf '262144\n'; cat "$tmp/full"; printf '\n'; } | run_ctl user-list write-sized domain-policy --json >"$tmp/too-big.json"; then
	echo 'oversized full list accepted' >&2; exit 1
fi
cmp "$tmp/full" "$tmp/etc/routepolicy/user.d/domain-policy.list"

rm -f "$tmp/etc/routepolicy/user.d/ipv4-policy.list"
ln -s "$tmp/etc/config/routepolicy" "$tmp/etc/routepolicy/user.d/ipv4-policy.list"
if [ -L "$tmp/etc/routepolicy/user.d/ipv4-policy.list" ]; then
	if printf '8.8.8.8\n' | run_ctl user-list write ipv4-policy --json >/dev/null 2>&1; then
		printf 'symlink target unexpectedly accepted\n' >&2; exit 1
	fi
fi

printf 'user-list tests: passed\n'
