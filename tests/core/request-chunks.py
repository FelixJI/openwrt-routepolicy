"""Feed one CLI request line to routepolicyctl as several short pipe packets (#71).

usage: request-chunks.py CLI COMMAND REQUEST OFFSET...
       OFFSET "bytes" sends one byte per packet; numeric offsets are byte
       positions of the request at which a new packet starts. The final newline
       is appended here exactly like `printf '%s\\n'`.

Packet mode (O_DIRECT) makes every read(2) return at most one packet, so a
reader that treats short reads as whole blocks stops after the first few
packets regardless of process scheduling. The reply is copied to stdout and
the exit status of the CLI is preserved.
"""

import os
import subprocess
import sys

if sys.platform != "linux":
    print("request short reads: skipped (requires Linux packet-mode pipes)")
    sys.exit(0)

cli, command, request, *offsets = sys.argv[1:]
line = request.encode("utf-8") + b"\n"
if offsets == ["bytes"]:
    cuts = range(1, len(line))
else:
    cuts = sorted({int(offset) for offset in offsets if 0 < int(offset) < len(line)})
packets = [line[start:stop] for start, stop in zip([0, *cuts], [*cuts, len(line)])]

reader, writer = os.pipe2(os.O_DIRECT)
with os.fdopen(reader, "rb") as source:
    process = subprocess.Popen([cli, command, "--json"], stdin=source, stdout=subprocess.PIPE)
with process:
    try:
        with os.fdopen(writer, "wb", buffering=0) as sink:
            for packet in packets:
                sink.write(packet)
    except BrokenPipeError:
        pass  # A reader that stopped early closed its input; the reply shows it.
    reply, _ = process.communicate(timeout=30)
    sys.stdout.buffer.write(reply)
    sys.exit(process.returncode)
