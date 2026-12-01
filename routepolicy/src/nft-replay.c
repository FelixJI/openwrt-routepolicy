// SPDX-License-Identifier: MIT
#define _GNU_SOURCE
#include <nftables/libnftables.h>
#include <sched.h>
#include <string.h>

int main(int argc, char **argv)
{
	if (argc != 3)
		return 2;

	/* Open the netlink socket only after entering our anonymous namespace.
	 * Its last reference vanishes even if this process is killed mid-replay. */
	if (unshare(CLONE_NEWNET) < 0) {
		perror("unshare(CLONE_NEWNET)");
		return 1;
	}

	struct nft_ctx *ctx = nft_ctx_new(NFT_CTX_DEFAULT);
	if (!ctx)
		return 1;

	int fw4 = strcmp(argv[1], "--fw4") == 0;
	if (fw4)
		nft_ctx_output_set_flags(ctx, nft_ctx_output_get_flags(ctx) | NFT_CTX_OUTPUT_STATELESS);
	int ok = (fw4 || strcmp(argv[1], "-") == 0 || nft_run_cmd_from_filename(ctx, argv[1]) == 0) &&
		 nft_run_cmd_from_filename(ctx, argv[2]) == 0 &&
		 nft_run_cmd_from_buffer(ctx, fw4 ? "list table inet fw4" : "list table inet routepolicy") == 0 &&
		 fflush(stdout) == 0;
	nft_ctx_free(ctx);
	return ok ? 0 : 1;
}
