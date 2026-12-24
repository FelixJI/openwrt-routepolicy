"""Decode a real JSON export and feed its content through the LuCI channel (#71).

usage: config-roundtrip.py CLI JSON_REPLY TEXT_EXPORT STAGE [MAPPING]

The exporter's JSON reply is decoded strictly, its content must equal the
text export byte for byte (final newline included), and the content is then
imported by the real `routepolicyctl web-config-import --json` through the
same anonymous descriptors lifecycle.uc call_core() hands to the core: two
unlinked files named /tmp/routepolicy-lifecycle.XXXXXX whose numbers travel
on stdin. The same content without its final newline must stage the same
candidate; only the stored input differs by that newline.
"""

import json
import os
import random
import string
import subprocess
import sys
from pathlib import Path

cli, reply_path, text_path, stage, *mapping = sys.argv[1:]
reply = Path(reply_path).read_bytes()
assert reply.endswith(b"\n"), "JSON export reply must be one terminated line"
document = json.loads(reply.decode("utf-8"))
assert set(document) >= {"ok", "content", "format"}, reply[:200]
assert document["ok"] is True and document["format"] == "routepolicy-config-tsv"
content = document["content"].encode("utf-8")
text = Path(text_path).read_bytes()
assert content == text, f"JSON content differs from the text export: {len(content)} vs {len(text)} bytes"
assert content.endswith(b"\n"), "JSON export lost its final newline"
records = text.splitlines(keepends=True)
assert records[-1].startswith(b"unportable\t"), records[-1]


def anonymous_file():
    name = "/tmp/routepolicy-lifecycle." + "".join(
        random.choice(string.ascii_letters + string.digits) for _ in range(6)
    )
    fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
    os.unlink(name)  # The adapter's mkstemp() leaves no name behind.
    return fd


def call_core(command, content):
    input_fd, reply_fd = anonymous_file(), anonymous_file()
    try:
        os.write(input_fd, content)
        os.lseek(input_fd, 0, 0)
        process = subprocess.Popen(
            [cli, command, "--json"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
            pass_fds=(input_fd, reply_fd)
        )
        process.stdin.write(f"{input_fd}\t{reply_fd}\n".encode())
        process.stdin.close()
        rc = process.wait(timeout=60)
        os.lseek(reply_fd, 0, 0)
        return rc, os.read(reply_fd, 262144)
    finally:
        os.close(input_fd)
        os.close(reply_fd)


def snapshot(stage):
    return {
        str(path.relative_to(stage)): path.read_bytes()
        for path in sorted(Path(stage).rglob("*")) if path.is_file()
    }


def imported(content, label):
    rc, payload = call_core("web-config-import", content)
    assert rc == 0, (label, rc, payload[:200])
    reply = json.loads(payload.decode("utf-8"))
    assert reply.get("ok") is True and reply.get("candidate_pending") is True, (label, reply)
    staged = snapshot(stage)
    revision = staged["revision"]
    assert revision == reply["candidate_revision"].encode() + b"\n"
    assert len(revision) == 33 and not revision[:-1].strip(b"0123456789abcdef")
    assert staged["input"] == content, label + ": the candidate must keep the verbatim input"
    unportable = [record for record in records if record.startswith(b"unportable\t")]
    assert staged["unportable"] == b"".join(
        record.split(b"\t")[1] + b"\n" for record in unportable
    ), label + ": the last (unportable) record was dropped"
    return staged


# With the target topology fixture active, exercise the same descriptors a
# second time for the write that actually installs the reviewed declaration.
if mapping:
    root = Path(os.environ["ROUTEPOLICY_ROOT"])
    plan = Path(os.environ["TEST_RESTORE_TOPOLOGY_LOG"])
    original = snapshot(root / "etc")
    fields = mapping[0].encode() + b"\t10.21.1.2"
    common = content + (b"rule\tdomain-policy\tExample.com\nrule\tdomain-policy\texample.com\n"
                        b"rule\tlocal-hosts\t192.0.2.1 router.example alias.example\n"
                        b"rule\tipv4-default\t203.0.115.")
    first, second = common + b"18", common + b"19"

    def stage_reply(payload):
        rc, raw = call_core("web-config-import", payload)
        assert rc == 0 and json.loads(raw)["ok"], raw[:200]
        result = json.loads(raw)
        assert result == status()
        assert result["candidate_counts"] == dict(domain_policy=1, domain_default=0,
            ipv4_policy=0, ipv4_default=1, local_hosts=1, sources=1)
        assert not any(value in raw for value in (b"router.example", b"example.com", b"203.0.115.", b"feed.name", b"https:"))
        return result["candidate_revision"].encode()

    def status():
        return json.loads(subprocess.check_output([cli, "restore-status", "--json"]))

    def rejected(payload):
        before = snapshot(stage)
        rc, raw = call_core("web-restore-prepare", payload)
        assert rc != 0 and json.loads(raw)["ok"] is False, raw[:200]
        assert not plan.exists(), "a rejected request reached topology preflight"
        assert snapshot(stage) == before, "the staged mapping was changed"
        assert snapshot(root / "etc") == original, "a rejected request changed live declarations or the journal"

    a = stage_reply(first)
    b = stage_reply(second)
    assert a != b
    rejected(a + b"\n" + fields)
    c = stage_reply(second)
    assert b != c, "a fresh import must retire the previous confirmation even for identical text"
    rejected(b + b"\n" + fields)
    rejected(fields)  # Old LuCI, with a valid mapping but no revision.
    rejected(c.upper() + b"Z\n" + fields)
    rejected(c + b"\n" + fields + b"\n\n")
    rejected(c + b"\n" + fields + b"\x00")
    rejected(c + b"\n" + fields + b"x" * 4096)
    rejected(c + b"\n" + mapping[0].encode()[:-1] + b"0")  # Cannot skip the SmartDNS acknowledgment.
    for path in ("revision", "unportable", "user.d/ipv4-default.list"):
        item = Path(stage, path)
        good = item.read_bytes()
        item.unlink()
        unavailable = status()
        assert unavailable["candidate_pending"] and not unavailable["candidate_revision"]
        assert unavailable["candidate_counts"] is None
        rejected(c + b"\n" + fields)
        item.write_bytes(good)

    last = snapshot(stage)
    assert call_core("web-config-import", common + b"999")[0] != 0
    assert snapshot(stage) == last and status()["candidate_revision"].encode() == c
    rc, raw = call_core("web-restore-prepare", c + b"\n" + fields)
    assert rc == 0 and json.loads(raw)["ok"], raw[:200]
    assert plan.read_text().splitlines()[-1] == "10.21.1.2"
    assert (root / "etc/routepolicy/user.d/ipv4-default.list").read_bytes() == b"203.0.115.19\n"
    subprocess.check_output([cli, "restore-recover", "--json"])
    assert (root / "etc/config/routepolicy").read_bytes() == original["config/routepolicy"]
    assert snapshot(root / "etc/routepolicy/user.d") == {
        k.removeprefix("routepolicy/user.d/"): v for k, v in original.items() if k.startswith("routepolicy/user.d/")
    }
    print("web restore: stale, incomplete and unbound requests refused before planning; reviewed replacement recovered")
    sys.exit(0)

terminated = imported(content, "terminated JSON content")
unterminated = imported(content[:-1], "unterminated JSON content")
assert terminated.pop("revision") != unterminated.pop("revision")
del terminated["input"], unterminated["input"]
assert terminated == unterminated, "the final newline changed the staged candidate"
print("config JSON round trip: export bytes preserved; LuCI channel import staged every record")
