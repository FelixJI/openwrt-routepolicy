/* SPDX-License-Identifier: MIT */
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <uci.h>

/* Equivalent to checking uci -q changes for each package separately.
 * Retain default override and delta paths. Never reuse a loaded package. */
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

/* Read one named field through the transaction's private package alias.
 * The CLI export omits anonymous section names. Positional @type[N]
 * references stay on the shell projection path. */
static int print_field(struct uci_ptr *ptr)
{
	char value[4097];
	size_t n = 0;
	const char *kind = "scalar";
	struct uci_element *e;

	/* Only a successful lookup in a loaded package can establish absence. */
	if (!(ptr->flags & UCI_LOOKUP_COMPLETE) || !ptr->s || ptr->s->anonymous)
		return puts("0\t-") >= 0;

	if (!ptr->o || ptr->o->type == UCI_TYPE_STRING) {
		const char *s = ptr->o ? ptr->o->v.string : ptr->s->type;

		n = strlen(s);
		if (n >= sizeof(value) || strchr(s, '|'))
			return 0;
		memcpy(value, s, n);
	} else if (ptr->o->type == UCI_TYPE_LIST) {
		bool first = true;

		kind = "list";
		uci_foreach_element(&ptr->o->v.list, e) {
			size_t len = strlen(e->name);

			if (n + len + (first ? 0 : 1) >= sizeof(value) || strchr(e->name, '|'))
				return 0;
			if (!first)
				value[n++] = '|';
			first = false;
			memcpy(value + n, e->name, len);
			n += len;
		}
		if (first)
			return 0;
	} else {
		return 0;
	}

	for (size_t i = 0; i < n; i++)
		if (value[i] < ' ' || value[i] > '~')
			return 0;
	value[n] = 0;
	return printf("%s\t%s\n", kind, value) > 0;
}

static int named_field(const char *config, const char *delta, char *tuple)
{
	struct uci_context *ctx;
	struct uci_ptr ptr;
	int ok;
	static const char path_chars[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.";

	if (!strchr(tuple, '.') || strspn(tuple, path_chars) != strlen(tuple))
		return 0;
	ctx = uci_alloc_context();
	if (!ctx)
		return 0;

	ok = uci_set_confdir(ctx, config) == UCI_OK &&
		uci_set_savedir(ctx, delta) == UCI_OK &&
		uci_lookup_ptr(ctx, &ptr, tuple, false) == UCI_OK && ptr.p &&
		ptr.section && print_field(&ptr) && !fflush(stdout);
	uci_free_context(ctx);
	return ok;
}

int main(int argc, char **argv)
{
	if (argc == 5 && !strcmp(argv[1], "field"))
		return named_field(argv[2], argv[3], argv[4]) ? EXIT_SUCCESS : EXIT_FAILURE;
	if (argc < 3 || strcmp(argv[1], "clean"))
		return EXIT_FAILURE;

	for (int i = 2; i < argc; i++)
		if (!package_clean(argv[i]))
			return EXIT_FAILURE;

	return EXIT_SUCCESS;
}
