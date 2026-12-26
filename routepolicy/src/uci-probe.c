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

/* Native SmartDNS renders even unfamiliar options. Inspect original
 * strings, including every list member, before shell quoting or trimming. */
static int line_value(const char *s)
{
	for (const unsigned char *v = (const unsigned char *)s; *v; v++)
		if (*v < 32 || *v == 127)
			return 0;
	return 1;
}

static int smartdns_lines(void)
{
	struct uci_context *ctx = uci_alloc_context();
	struct uci_package *pkg = NULL;
	struct uci_element *section, *option, *item;
	int ok = 0;

	if (!ctx)
		return 0;
	ctx->flags |= UCI_FLAG_STRICT;
	if (uci_load(ctx, "smartdns", &pkg) != UCI_OK || !pkg)
		goto done;
	uci_foreach_element(&pkg->sections, section) {
		struct uci_section *s = uci_to_section(section);

		uci_foreach_element(&s->options, option) {
			struct uci_option *o = uci_to_option(option);

			if (o->type == UCI_TYPE_STRING) {
				if (!line_value(o->v.string))
					goto done;
			} else if (o->type == UCI_TYPE_LIST) {
				uci_foreach_element(&o->v.list, item) {
					if (!line_value(item->name))
						goto done;
				}
			} else {
				goto done;
			}
		}
	}
	ok = puts("ok") >= 0 && !fflush(stdout);
done:
	uci_free_context(ctx);
	return ok;
}

/* Read firewall rules in UCI order with the CLI's space-joined list
 * values. Keep policy decisions in init-topology. A final count makes
 * incomplete output distinguishable from an empty ruleset. */
static int rule_value(struct uci_option *o)
{
	struct uci_element *item;
	bool first = true;

	if (!o)
		return puts("") >= 0;
	if (o->type == UCI_TYPE_STRING)
		return line_value(o->v.string) && puts(o->v.string) >= 0;
	if (o->type != UCI_TYPE_LIST)
		return 0;
	uci_foreach_element(&o->v.list, item) {
		if (!line_value(item->name) || printf("%s%s", first ? "" : " ", item->name) < 0)
			return 0;
		first = false;
	}
	return !first && puts("") >= 0;
}

enum firewall_view { FIREWALL_RULES, FIREWALL_ZONES, FIREWALL_SECTIONS };

static int firewall_rows(enum firewall_view view)
{
	bool zones = view == FIREWALL_ZONES;
	static const char *const rule_fields[] = { "enabled", "src", "dest", "target", "family", NULL };
	static const char *const zone_fields[] = { "network", NULL };
	const char *const *fields = zones ? zone_fields : rule_fields;
	struct uci_context *ctx = uci_alloc_context();
	struct uci_package *pkg = NULL;
	struct uci_element *section;
	unsigned int count = 0;
	int ok = 0;

	if (!ctx)
		return 0;
	ctx->flags |= UCI_FLAG_STRICT;
	if (uci_load(ctx, "firewall", &pkg) != UCI_OK || !pkg)
		goto done;
	uci_foreach_element(&pkg->sections, section) {
		struct uci_section *s = uci_to_section(section);

		if (view == FIREWALL_SECTIONS) {
			if (s->anonymous)
				continue;
			if (!line_value(section->name) || !line_value(s->type) ||
			    printf("section:%s\n%s\n", section->name, s->type) < 0)
				goto done;
			count++;
			continue;
		}
		if (strcmp(s->type, zones ? "zone" : "rule"))
			continue;
		if (zones) {
			/* uci show counts named zones when numbering anonymous ones. */
			if (s->anonymous) {
				if (printf("zone:@zone[%u]\n", count) < 0)
					goto done;
			} else if (!line_value(section->name) || printf("zone:%s\n", section->name) < 0) {
				goto done;
			}
		} else if (puts("rule") < 0) {
			goto done;
		}
		for (int i = 0; fields[i]; i++)
			if (!rule_value(uci_lookup_option(ctx, s, fields[i])))
				goto done;
		count++;
	}
	ok = printf("done:%u\n", count) > 0 && !fflush(stdout);
done:
	uci_free_context(ctx);
	return ok;
}

int main(int argc, char **argv)
{
	if (argc == 2 && !strcmp(argv[1], "firewall-rules"))
		return firewall_rows(FIREWALL_RULES) ? EXIT_SUCCESS : EXIT_FAILURE;
	if (argc == 2 && !strcmp(argv[1], "firewall-zones"))
		return firewall_rows(FIREWALL_ZONES) ? EXIT_SUCCESS : EXIT_FAILURE;
	if (argc == 2 && !strcmp(argv[1], "firewall-sections"))
		return firewall_rows(FIREWALL_SECTIONS) ? EXIT_SUCCESS : EXIT_FAILURE;
	if (argc == 2 && !strcmp(argv[1], "smartdns-lines"))
		return smartdns_lines() ? EXIT_SUCCESS : EXIT_FAILURE;
	if (argc == 5 && !strcmp(argv[1], "field"))
		return named_field(argv[2], argv[3], argv[4]) ? EXIT_SUCCESS : EXIT_FAILURE;
	if (argc < 3 || strcmp(argv[1], "clean"))
		return EXIT_FAILURE;

	for (int i = 2; i < argc; i++)
		if (!package_clean(argv[i]))
			return EXIT_FAILURE;

	return EXIT_SUCCESS;
}
