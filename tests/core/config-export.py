"""Exercise the public config-export commands on the isolated lifecycle fixture (#116)."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


cli = sys.argv[1]
source = Path(os.environ["ROUTEPOLICY_ROOT"])
root = source.with_name("export-root")
shutil.copytree(source, root)
env = dict(os.environ, ROUTEPOLICY_ROOT=str(root))
lists = root / "etc/routepolicy/user.d"
run = root / "tmp/routepolicy"
ips = lists / "ipv4-policy.list"
hosts = lists / "local-hosts.list"


def export(*args, reject=False):
    before = {p: p.read_bytes() for p in root.rglob("*") if p.is_file()}
    result = subprocess.run([cli, "config-export", *args], env=env, capture_output=True)
    assert before == {p: p.read_bytes() for p in root.rglob("*") if p.is_file()}
    assert not list(run.glob("export.*"))
    if reject:
        assert result.returncode != 0
        if args:
            reply = json.loads(result.stdout)
            assert reply["ok"] is False and "content" not in reply
            return reply["error"]
        else:
            assert result.stdout == b""
        return
    assert result.returncode == 0, result.stderr
    return result.stdout


sample = [f"103.201.{80 + i // 256}.{i % 256}\n".encode() for i in range(1024)]
ips.write_bytes(b"".join(sample))
assert ips.stat().st_size == 14920
(lists / "domain-policy.list").write_bytes("\t# 中文\r\n\nZ.Example.\t# inline\r\na.example\nz.example".encode())
hosts.write_bytes(b"192.0.2.2\tZ.Example alias\r\n192.0.2.1 A.Example")
text = export()
reply = json.loads(export("--json"))
assert reply["ok"] is True and reply["sensitive"] is True and reply["schema"] == 1
assert reply["content"].encode() == text and text.endswith(b"\n")
assert "中文来源".encode() in text and b"smartdns.main.unknown" in text and b"keep" not in text
rules = [row for row in text.splitlines(keepends=True) if row.startswith(b"rule\t")]
assert rules == (
    [b"rule\tdomain-policy\ta.example\n", b"rule\tdomain-policy\tz.example\n"]
    + [b"rule\tipv4-policy\t" + ip for ip in sorted(sample)]
    + [b"rule\tlocal-hosts\t192.0.2.2 z.example alias\n", b"rule\tlocal-hosts\t192.0.2.1 a.example\n"]
)
subprocess.run([cli, "config-import"], env=env, input=text, stdout=subprocess.PIPE, check=True)
assert (run / "restore/user.d/ipv4-policy.list").read_bytes() == b"".join(sorted(sample))

# Local hosts also have an implicit record separator in the TSV. A full
# last line must round-trip without making space for a generated LF.
full_hosts = b"".join(b"192.0.2.1 a%04x\n" % i for i in range(16383)) + b"192.0.2.1 a03fff"
assert len(full_hosts) == 262144
hosts.write_bytes(full_hosts)
declaration = export()
assert b"rule\tlocal-hosts\t192.0.2.1 a03fff\n" in declaration
subprocess.run([cli, "config-import"], env=env, input=declaration, stdout=subprocess.PIPE, check=True)
restored = run / "restore/user.d/local-hosts.list"
assert restored.read_bytes() == full_hosts
oversized = declaration.replace(b" a03fff\n", b" a03fffx\n")
assert len(oversized) == len(declaration) + 1
assert subprocess.run([cli, "config-import"], env=env, input=oversized, capture_output=True).returncode != 0
assert restored.read_bytes() == full_hosts
hosts.write_bytes(b"")

# Refuse an invalid tail after a valid prefix, even without a final newline.
ips.write_bytes(b"".join(sample) + b"999.1.1.1")
export(reject=True)
export("--json", reject=True)
for suffix in (b"\0", b"\xc0\xaf", b"\xf0\x90\x80"):
    ips.write_bytes(b"1.1.1.1\n# comment" + suffix)
    export("--json", reject=True)
ips.write_bytes(b"1.1.1.1\n".ljust(262144, b"\n"))
assert b"rule\tipv4-policy\t1.1.1.1\n" in export()
with ips.open("ab") as stream:
    stream.write(b"\n")
export("--json", reject=True)
ips.write_bytes(b"")
hosts.write_bytes(b"::" + b" a" * 2048)
export("--json", reject=True)

# Individually legal lists whose TSV prefixes put the total over 2 MiB.
hosts.write_bytes(b":: a\n" * 52428)
domains = lists / "domain-policy.list"
domains.write_bytes(b"".join(b"%04x.a\n" % i for i in range(37000)))
assert "2 MiB" in export("--json", reject=True)
hosts.write_bytes(b"")
domains.write_bytes(b"example.com\n")
# Make the fixture's UCI reader fail after all portable fields are ready.
(root / "etc/config/smartdns.test-json").write_bytes(b"{")
export("--json", reject=True)
(root / "etc/config/smartdns").unlink()
assert b"unportable" not in export()

# Make each private file write fail, even when a filter ignores a flush error.
if Path("/dev/full").exists():
    wrapper = root / "mktemp"
    env["REAL_MKTEMP"] = shutil.which("mktemp")
    env["PATH"] = str(root) + os.pathsep + env["PATH"]
    wrapper.write_text(r"""#!/bin/sh
set -eu
path=$("$REAL_MKTEMP" "$@")
case "$path" in
    "$ROUTEPOLICY_ROOT/tmp/routepolicy/export."*) ln -s /dev/full "$path/$FAIL_OUTPUT" ;;
esac
printf '%s\n' "$path"
""")
    wrapper.chmod(0o700)
    for filename in ("input", "lines", "normalized", "content"):
        env["FAIL_OUTPUT"] = filename
        export("--json", reject=True)

print("config-export: 1024 rules, byte parity, ordering, round trip, invalid tails, limits and read errors passed")
