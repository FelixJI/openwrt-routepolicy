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
	      "d=$(mktemp -d); a=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; b=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; "
	      "trap 'rm -f \"$d/decision-$a\" \"$d/decision-$b\"; rmdir \"$d\"' EXIT; exec 5<\"$d\"; "
	      "fw4-flag confirm-off \"$a\" \"$until\" >/dev/null; "
	      "test \"$(readlink \"$d/decision-$a\")\" = off; "
	      "if ln -s recover \"$d/decision-$a\" 2>/dev/null; then exit 1; fi; "
	      "ln -s recover \"$d/decision-$b\"; "
	      "if fw4-flag confirm-off \"$b\" \"$until\"; then exit 1; fi; "
	      "test \"$(readlink \"$d/decision-$b\")\" = recover; "
	      "if fw4-flag sleep \"$before\" \"$until\"; then exit 1; fi; "
	      "if fw4-flag sleep \"$(fw4-flag generation)\" 1; then exit 1; fi; "
	      "fw4-flag sleep \"$(fw4-flag generation)\" \"$until\"; "
	      "nft list table inet fw4 | grep -F 'flags dormant'; "
	      "fw4-flag wake \"$(fw4-flag generation)\"; "
	      "nft list table inet fw4 | grep -F 'chain kept'; "
	      "if nft list table inet fw4 | grep -F 'flags dormant'; then exit 1; fi", (char *)NULL);
	return 1;
}
