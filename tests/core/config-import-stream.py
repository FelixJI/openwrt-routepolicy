"""Feed an exported declaration to the CLI one short record at a time."""

import json
import os
from pathlib import Path
import subprocess
import sys

if sys.platform != "linux":
    print("config import short reads: skipped (requires Linux packet-mode pipes)")
    sys.exit(0)

cli, export, stage = sys.argv[1:]
domains = [f"fixture-{i:04d}.example\n".encode() for i in range(2100)]
exported = Path(export).read_bytes().splitlines(keepends=True)
records = list(exported)
records.extend(b"rule\tdomain-policy\t" + domain for domain in domains)


def stream(lines):
    # Packet mode forces one record per read, independent of process scheduling.
    reader, writer = os.pipe2(os.O_DIRECT)
    with os.fdopen(reader, "rb") as source:
        process = subprocess.Popen([cli, "config-import", "--json"], stdin=source, stdout=subprocess.PIPE)
    with process:
        try:
            with os.fdopen(writer, "wb", buffering=0) as sink:
                for record in lines:
                    sink.write(record)
        except BrokenPipeError:
            pass  # The old reader accepted a prefix and closed its input early.
        reply, _ = process.communicate(timeout=30)
        assert process.returncode == 0, reply
        assert json.loads(reply)["candidate_pending"] is True


def staged_rules():
    return Path(stage, "user.d", "domain-policy.list").read_bytes().splitlines(keepends=True)


stream(records)
assert staged_rules() == domains, f"expected {len(domains)} staged rules, got {len(staged_rules())}"
# The same stream whose last record lacks its final newline (#71): the old importer
# validated that record but never staged it, publishing 2099 rules as a success.
stream(records[:-1] + [records[-1].rstrip(b"\n")])
assert staged_rules() == domains, f"expected {len(domains)} staged rules, got {len(staged_rules())}"
assert Path(stage, "unportable").read_bytes() == b"".join(
    record.split(b"\t")[1] + b"\n" for record in exported if record.startswith(b"unportable\t")
), "unknown DNS fields were not kept in front of the trailing rules"
print("config import short reads: all 2100 rules staged with and without the final newline")
