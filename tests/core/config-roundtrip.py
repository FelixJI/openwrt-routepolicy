"""Decode a real JSON export and feed its content through the LuCI channel (#71).

usage: config-roundtrip.py CLI JSON_REPLY TEXT_EXPORT STAGE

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

cli, reply_path, text_path, stage = sys.argv[1:]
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
    assert staged["input"] == content, label + ": the candidate must keep the verbatim input"
    unportable = [record for record in records if record.startswith(b"unportable\t")]
    assert staged["unportable"] == b"".join(
        record.split(b"\t")[1] + b"\n" for record in unportable
    ), label + ": the last (unportable) record was dropped"
    return staged


terminated = imported(content, "terminated JSON content")
unterminated = imported(content[:-1], "unterminated JSON content")
del terminated["input"], unterminated["input"]
assert terminated == unterminated, "the final newline changed the staged candidate"
print("config JSON round trip: export bytes preserved; LuCI channel import staged every record")
