#define _GNU_SOURCE
#include <arpa/inet.h>
#include <endian.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef NLBW_SOCKET
#define NLBW_SOCKET "/var/run/nlbwmon.sock"
#endif

/* OpenWrt x86_64 nlbwmon 29236be6, database.h and socket.c. The live
 * header carries the current period; all multibyte counters are big endian. */
enum { HEADER_SIZE = 40, RECORD_SIZE = 72, MAX_RECORDS = 16384, MAX_GROUPS = 1024 };

struct usage_row {
	uint8_t family;
	uint8_t mac[6];
	uint8_t address[16];
	uint64_t rx;
	uint64_t tx;
};

static uint64_t be_number(const uint8_t *bytes, size_t size)
{
	uint64_t value = 0;
	for (size_t n = 0; n < size; n++)
		value = (value << 8) | bytes[n];
	return value;
}

static int compare(const void *left, const void *right)
{
	return memcmp(left, right, 23);
}

static char *decimal(__uint128_t value, char buffer[static 40])
{
	char *digit = buffer + 39;
	*digit = '\0';
	do {
		*--digit = '0' + value % 10;
		value /= 10;
	} while (value);
	return digit;
}

static int live_snapshot(int fd, unsigned limit)
{
	uint8_t header[HEADER_SIZE], record[RECORD_SIZE];
	if (send(fd, "dump 0", 6, MSG_NOSIGNAL) != 6 ||
	    recv(fd, header, sizeof(header), MSG_WAITALL) != sizeof(header))
		return 1;

	unsigned count = be_number(header + 4, 4);
	unsigned period = be_number(header + 8, 4);
	unsigned year = period / 10000, month = period / 100 % 100, day = period % 100;
	if (memcmp(header, "nlbm", 4) || (header[16] != 1 && header[16] != 2) ||
	    year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31)
		return 4;
	if (count > limit)
		return 3;

	struct usage_row *rows = calloc(count ? count : 1, sizeof(*rows));
	if (!rows)
		return 1;
	int status = 4;
	unsigned used = 0;
	for (unsigned n = 0; n < count; n++) {
		if (recv(fd, record, sizeof(record), MSG_WAITALL) != sizeof(record))
			goto done;
		if (record[0] != AF_INET && record[0] != AF_INET6)
			continue;
		struct usage_row *row = &rows[used++];
		row->family = record[0];
		memcpy(row->mac, record + 8, sizeof(row->mac));
		if (row->family == AF_INET) {
			uint32_t ipv4;
			/* nlbwmon applies be32toh() to its stored IPv4 address. */
			memcpy(&ipv4, record + 16, sizeof(ipv4));
			ipv4 = be32toh(ipv4);
			memcpy(row->address, &ipv4, sizeof(ipv4));
		} else {
			memcpy(row->address, record + 16, sizeof(row->address));
		}
		row->tx = be_number(record + 48, 8);
		row->rx = be_number(record + 64, 8);
	}
	if (used != count || recv(fd, record, 1, 0) != 0)
		goto done;

	qsort(rows, count, sizeof(*rows), compare);
	printf("%04u-%02u-%02u\n", year, month, day);
	if (count == limit)
		puts("D saturated");
	unsigned groups = 0;
	for (unsigned n = 0; n < count;) {
		const struct usage_row *row = &rows[n];
		__uint128_t rx = 0, tx = 0;
		do {
			rx += rows[n].rx;
			tx += rows[n].tx;
			n++;
		} while (n < count && compare(row, &rows[n]) == 0);

		if (++groups > MAX_GROUPS) {
			status = 3;
			goto done;
		}
		char address[INET6_ADDRSTRLEN], received[40], sent[40];
		if (!inet_ntop(row->family, row->address, address, sizeof(address)))
			goto done;
		const uint8_t *mac = row->mac;
		printf("B %u %02x:%02x:%02x:%02x:%02x:%02x %s %s %s\n",
		       row->family == AF_INET ? 4 : 6, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5],
		       address, decimal(rx, received), decimal(tx, sent));
	}
	status = ferror(stdout) ? 1 : 0;
done:
	free(rows);
	return status;
}

int main(int argc, char **argv)
{
	char *end;
	if (argc != 3)
		return 1;
	unsigned long pid = strtoul(argv[1], &end, 10);
	if (*end || !pid || pid > INT32_MAX)
		return 1;
	unsigned long limit = strtoul(argv[2], &end, 10);
	if (*end || !limit || limit > MAX_RECORDS)
		return 3;

	struct sockaddr_un address = { .sun_family = AF_UNIX, .sun_path = NLBW_SOCKET };
	int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0)
		return 1;
	struct ucred peer;
	socklen_t size = sizeof(peer);
	int result = 1;
	if (connect(fd, (struct sockaddr *)&address, sizeof(address)) == 0 &&
	    getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &size) == 0 &&
	    size == sizeof(peer) && peer.uid == 0 && peer.pid == (pid_t)pid)
		result = live_snapshot(fd, limit);
	close(fd);
	return result;
}
