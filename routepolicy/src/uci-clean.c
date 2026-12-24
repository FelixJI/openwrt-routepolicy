/* SPDX-License-Identifier: MIT */
/* The read-only equivalent of uci -q changes for each named package.
 * A fresh context per package keeps the CLI defaults (including overrides
 * and saved deltas) and never carries a loaded package across writes. */
#include <stdlib.h>
#include <string.h>
#include <uci.h>

static int package_clean(const char *name)
{
	struct uci_context *ctx;
	struct uci_package *pkg = NULL;
	int clean;

	if (!*name || strspn(name, "abcdefghijklmnopqrstuvwxyz0123456789_") != strlen(name))
		return 0;

	ctx = uci_alloc_context();
	if (!ctx)
		return 0;

	ctx->flags |= UCI_FLAG_STRICT | UCI_FLAG_SAVED_DELTA;
	clean = uci_load(ctx, name, &pkg) == UCI_OK && pkg &&
		uci_list_empty(&pkg->saved_delta);
	uci_free_context(ctx);
	return clean;
}

int main(int argc, char **argv)
{
	if (argc < 2)
		return EXIT_FAILURE;

	for (int i = 1; i < argc; i++)
		if (!package_clean(argv[i]))
			return EXIT_FAILURE;

	return EXIT_SUCCESS;
}
