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
records = Path(export).read_bytes().splitlines(keepends=True)
records.extend(b"rule\tdomain-policy\t" + domain for domain in domains)
# Packet mode forces one record per read, independent of process scheduling.
reader, writer = os.pipe2(os.O_DIRECT)
with os.fdopen(reader, "rb") as source:
    process = subprocess.Popen([cli, "config-import", "--json"], stdin=source, stdout=subprocess.PIPE)
with process:
    try:
        with os.fdopen(writer, "wb", buffering=0) as sink:
            for record in records:
                sink.write(record)
    except BrokenPipeError:
        pass  # The old reader accepted a prefix and closed its input early.
    reply, _ = process.communicate(timeout=30)
    assert process.returncode == 0, reply
    assert json.loads(reply)["candidate_pending"] is True

saved = Path(stage, "user.d", "domain-policy.list").read_bytes().splitlines(keepends=True)
assert saved == domains, f"expected {len(domains)} staged rules, got {len(saved)}"
print("config import short reads: all 2100 rules staged")
