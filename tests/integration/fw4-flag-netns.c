// SPDX-License-Identifier: MIT
/* Target-side integration probe. The child namespace is anonymous and is
 * destroyed by the kernel on every exit, including SIGKILL. */
#define _GNU_SOURCE
#include <sched.h>
#include <stdio.h>
#include <unistd.h>

int main(void)
{
	if (unshare(CLONE_NEWNET) != 0) {
		perror("unshare");
		return 1;
	}
	execl("/bin/sh", "sh", "-ec",
	      "test -z \"$(nft list tables)\"; nft add table inet fw4; "
	      "before=$(fw4-flag generation); nft add chain inet fw4 kept; "
	      "until=$(( $(cut -d. -f1 /proc/uptime) + 30 )); "
	      "if fw4-flag sleep \"$before\" \"$until\"; then exit 1; fi; "
	      "if fw4-flag sleep \"$(fw4-flag generation)\" 1; then exit 1; fi; "
	      "fw4-flag sleep \"$(fw4-flag generation)\" \"$until\"; "
	      "nft list table inet fw4 | grep -F 'flags dormant'; "
	      "fw4-flag wake \"$(fw4-flag generation)\"; "
	      "nft list table inet fw4 | grep -F 'chain kept'; "
	      "if nft list table inet fw4 | grep -F 'flags dormant'; then exit 1; fi", (char *)NULL);
	return 1;
}
