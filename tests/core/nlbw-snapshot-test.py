import shutil
import socket
import struct
import subprocess
import sys
import tempfile
from pathlib import Path


def frame(*records):
    header = bytearray(40)
    struct.pack_into('>4sII', header, 0, b'nlbm', len(records), 20261201)
    header[16] = 1
    return bytes(header) + b''.join(records)


def record(family, address_bytes, received, sent):
    row = bytearray(72)
    row[0] = family
    row[8:14] = bytes.fromhex('525400210101')
    row[16:16 + len(address_bytes)] = address_bytes
    struct.pack_into('>Q', row, 48, sent)
    struct.pack_into('>Q', row, 64, received)
    return bytes(row)


def request(reader, payload, limit):
    client, daemon = socket.socketpair()
    with client, daemon:
        daemon.settimeout(3)
        process = subprocess.Popen([reader, str(limit)], stdin=client, stdout=subprocess.PIPE, text=True)
        client.close()
        try:
            assert daemon.recv(6) == b'dump 0'
            daemon.sendall(payload)
            daemon.shutdown(socket.SHUT_WR)
            output, _ = process.communicate(timeout=3)
            return process.returncode, output
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=3)


def main():
    cc = shutil.which('cc')
    if sys.platform != 'linux' or cc is None:
        print('nlbwmon wire contract: skipped (Linux and a host C compiler required)')
        return
    source = Path(__file__).resolve().parents[2] / 'routepolicy' / 'src'
    with tempfile.TemporaryDirectory(prefix='routepolicy-nlbw-test-') as directory:
        harness = Path(directory, 'harness.c')
        harness.write_text('''
#define main nlbw_cli_main
#include "nlbw-snapshot.c"
#undef main
int main(int argc, char **argv)
{
    return argc == 2 ? live_snapshot(STDIN_FILENO, strtoul(argv[1], NULL, 10)) : 1;
}
''')
        reader = Path(directory, 'reader')
        subprocess.run([cc, '-Wall', '-Wextra', '-Werror', '-I', source, '-o', reader, harness], check=True)
        # The OpenWrt x86_64 provider stores IPv4 as 02 01 a8 c0 for 192.168.1.2.
        ipv4 = bytes.fromhex('0201a8c0')
        ipv6 = bytes.fromhex('20010db8123456780000000000000009')
        data = frame(record(socket.AF_INET, ipv4, 2**64 - 1, 2**53 + 1),
                     record(socket.AF_INET, ipv4, 3, 1),
                     record(socket.AF_INET6, ipv6, 57, 13))
        expected = ('2026-12-01\nB 4 52:54:00:21:01:01 192.168.1.2 18446744073709551618 9007199254740994\n'
                    'B 6 52:54:00:21:01:01 2001:db8:1234:5678::9 57 13\n')
        assert request(reader, data, 10) == (0, expected)
        assert request(reader, data, 3) == (0, expected.replace('\n', '\nD saturated\n', 1))
        assert request(reader, data[:40], 2) == (3, '')
        assert request(reader, data[:-1], 10) == (4, '')
    print('nlbwmon wire contract: passed')


if __name__ == '__main__':
    main()
