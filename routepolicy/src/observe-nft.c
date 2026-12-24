/* Read a bounded nft list-set reply or a private IPv4 list for observation. */
#include <arpa/inet.h>
#include <ctype.h>
#include <inttypes.h>
#include <json-c/json.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct json_object json;
#define MAX_INPUT (4 * 1024 * 1024)
#define MAX_ITEMS 16384

static json *field(json *object, const char *key)
{
    json *value = NULL;
    json_object_object_get_ex(object, key, &value);
    return value;
}

static const char *string(json *value)
{
    if (!json_object_is_type(value, json_type_string))
        return NULL;
    const char *s = json_object_get_string(value);
    return strlen(s) == (size_t)json_object_get_string_len(value) ? s : NULL;
}

static const char *integer(json *value)
{
    if (!json_object_is_type(value, json_type_int) || json_object_get_int64(value) < 0)
        return NULL;
    return json_object_get_string(value);
}

/* nft 1.1.6 serializes uint64 counters in signed Jansson integer slots. */
static int counter_value(json *value, char out[21])
{
    if (!json_object_is_type(value, json_type_int)) return 0;
    int64_t signed_value = json_object_get_int64(value);
    uint64_t count = signed_value < 0 ? (uint64_t)signed_value : json_object_get_uint64(value);
    snprintf(out, 21, "%" PRIu64, count);
    return 1;
}

static int equals(json *value, const char *expected)
{
    const char *actual = string(value);
    return actual && !strcmp(actual, expected);
}

static int matches_set(json *set, const char *name, int source)
{
    if (!equals(field(set, "name"), name) || !equals(field(set, "family"), "inet") ||
        !equals(field(set, "table"), "routepolicy")) return 0;
    json *type = field(set, "type");
    if (!source) return equals(type, "ipv4_addr");
    return json_object_is_type(type, json_type_array) && json_object_array_length(type) == 2 &&
           equals(json_object_array_get_idx(type, 0), "ifname") &&
           equals(json_object_array_get_idx(type, 1), "ipv4_addr");
}

static const char *ipv4(json *value)
{
    struct in_addr addr;
    const char *s = string(value);
    return s && inet_pton(AF_INET, s, &addr) == 1 ? s : NULL;
}

static int element(json *item, int source, json *default_ttl)
{
    json *attrs = field(item, "elem");
    json *value = attrs ? field(attrs, "val") : item;
    json *prefix = field(value, "prefix"), *range = field(value, "range");
    const char *address = ipv4(value), *device = "-";
    char packets[21] = "0", bytes[21] = "0";
    char formatted[40];
    if (source) {
        json *concat = field(value, "concat");
        if (!json_object_is_type(concat, json_type_array) || json_object_array_length(concat) != 2)
            return 0;
        device = string(json_object_array_get_idx(concat, 0));
        address = ipv4(json_object_array_get_idx(concat, 1));
        if (!device || !*device || strlen(device) > 32 ||
            strspn(device, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:@-") != strlen(device))
            return 0;
        json *counter = field(attrs, "counter");
        if (!counter_value(field(counter, "packets"), packets) ||
            !counter_value(field(counter, "bytes"), bytes)) return 0;
    } else if (prefix) {
        const char *ip = ipv4(field(prefix, "addr")), *bits = integer(field(prefix, "len"));
        if (!ip || !bits || json_object_get_uint64(field(prefix, "len")) > 32) return 0;
        snprintf(formatted, sizeof formatted, "%s/%s", ip, bits);
        address = formatted;
    } else if (range) {
        if (!json_object_is_type(range, json_type_array) || json_object_array_length(range) != 2)
            return 0;
        const char *first = ipv4(json_object_array_get_idx(range, 0));
        const char *last = ipv4(json_object_array_get_idx(range, 1));
        if (!first || !last) return 0;
        snprintf(formatted, sizeof formatted, "%s-%s", first, last);
        address = formatted;
    }
    json *exp = field(attrs, "expires"), *ttl = field(attrs, "timeout");
    if (exp && !ttl) ttl = default_ttl;
    if (!address || (exp && !integer(exp)) || (ttl && !integer(ttl))) return 0;
    printf("E\t%s\t%s\t%s\t%s\t%s\t%s\n", device, address, packets, bytes,
           exp ? integer(exp) : "-", ttl ? integer(ttl) : "-");
    return 1;
}

/* Saved IPv4 lists normally contain one plain address or CIDR per line.
 * Non-canonical text must go through the regular strict converter (exit 2).
 * The RPC checks every range against its exclusion list before using it. */
#define LIST_BYTES 262144
struct bounds { uint32_t first, last; };

static int by_start(const void *a, const void *b)
{
    const struct bounds *x = a, *y = b;
    return (x->first > y->first) - (x->first < y->first);
}

static int manual_bounds(char *buf)
{
    /* The shortest entry takes seven bytes plus a line break. */
    static struct bounds ranges[LIST_BYTES / 8];
    size_t size = fread(buf, 1, LIST_BYTES + 1, stdin), count = 0;
    if (size > LIST_BYTES || !size || ferror(stdin) || memchr(buf, 0, size))
        return 1;
    buf[size] = '\0';
    for (char *line = buf, *end; line && *line; line = end) {
        end = strchr(line, '\n');
        if (end) *end++ = '\0';
        struct in_addr addr;
        unsigned int bits = 32;
        char *prefix = strchr(line, '/');
        if (prefix) {
            *prefix++ = '\0';
            size_t digits = strspn(prefix, "0123456789");
            if (!digits || digits > 2 || prefix[digits]) return 2;
            bits = (unsigned int)strtoul(prefix, NULL, 10);
            if (bits > 32) return 2;
        }
        if (inet_pton(AF_INET, line, &addr) != 1) return 2;
        if (count == LIST_BYTES / 8) return 1;
        uint32_t mask = bits ? UINT32_MAX << (32 - bits) : 0;
        uint32_t first = ntohl(addr.s_addr) & mask;
        ranges[count++] = (struct bounds){ first, first | ~mask };
    }
    qsort(ranges, count, sizeof *ranges, by_start);
    putchar('[');
    for (size_t i = 0; i < count; i++)
        printf("%s%" PRIu32 ",%" PRIu32, i ? "," : "", ranges[i].first, ranges[i].last);
    puts("]");
    return fflush(stdout) || ferror(stdout);
}

int main(int argc, char **argv)
{
    static char buf[MAX_INPUT + 1];
    if (argc != 2) return 1;
    if (!strcmp(argv[1], "--ipv4-bounds")) return manual_bounds(buf);
    size_t n = fread(buf, 1, sizeof buf, stdin);
    if (!n || n > MAX_INPUT || ferror(stdin) || memchr(buf, 0, n)) return 1;
    /* json-c saturates out-of-range integer literals. Reject overflow before decoding. */
    int quoted = 0;
    for (size_t i = 0; i < n; i++) {
        if (quoted && buf[i] == '\\') { i++; continue; }
        if (buf[i] == '"') { quoted = !quoted; continue; }
        if (!quoted && isdigit((unsigned char)buf[i])) {
            size_t digits = strspn(buf + i, "0123456789");
            const char *limit = i && buf[i-1] == '-' ? "9223372036854775808" : "18446744073709551615";
            size_t width = strlen(limit);
            if (digits > width || (digits == width && strncmp(buf+i, limit, width) > 0)) return 1;
            i += digits - 1;
        }
    }
    struct json_tokener *tok = json_tokener_new();
    if (!tok) return 1;
    json_tokener_set_flags(tok, JSON_TOKENER_STRICT);
    json *root = json_tokener_parse_ex(tok, buf, (int)n);
    if (json_tokener_get_error(tok) != json_tokener_success) return 1;
    json *commands = field(root, "nftables"), *set = NULL;
    if (!json_object_is_type(commands, json_type_array)) return 1;
    for (size_t i = 0; i < json_object_array_length(commands); i++) {
        json *command = json_object_array_get_idx(commands, i);
        if (field(command, "metainfo")) continue;
        if (set || !(set = field(command, "set"))) return 1;
    }
    const char *name = argv[1];
    int source = !strncmp(name, "source_", 7);
    if (!matches_set(set, name, source)) return 1;
    json *size = field(set, "size"), *elements = NULL;
    if (size && (!integer(size) || json_object_get_uint64(size) > 4294967295ULL)) return 1;
    printf("M\t%s\n", size ? integer(size) : "");
    if (json_object_object_get_ex(set, "elem", &elements)) {
        if (!json_object_is_type(elements, json_type_array) || json_object_array_length(elements) > MAX_ITEMS)
            return 1;
        for (size_t i = 0; i < json_object_array_length(elements); i++)
            if (!element(json_object_array_get_idx(elements, i), source, field(set, "timeout"))) return 1;
    }
    json_object_put(root);
    json_tokener_free(tok);
    return ferror(stdout) ? 1 : 0;
}
