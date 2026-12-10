/* Convert a single bounded nft list-set reply to observe's private TSV stream. */
#include <arpa/inet.h>
#include <ctype.h>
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
    const char *address = ipv4(value), *device = "-", *packets = "0", *bytes = "0";
    char formatted[40];
    if (source) {
        json *concat = field(value, "concat");
        if (!json_object_is_type(concat, json_type_array) || json_object_array_length(concat) != 2)
            return 0;
        device = string(json_object_array_get_idx(concat, 0));
        address = ipv4(json_object_array_get_idx(concat, 1));
        if (!device || !*device || strlen(device) > 32 ||
            strspn(device, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-") != strlen(device))
            return 0;
        json *counter = field(attrs, "counter");
        packets = integer(field(counter, "packets"));
        bytes = integer(field(counter, "bytes"));
        if (!packets || !bytes) return 0;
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

int main(int argc, char **argv)
{
    static char buf[MAX_INPUT + 1];
    if (argc != 2) return 1;
    size_t n = fread(buf, 1, sizeof buf, stdin);
    if (!n || n > MAX_INPUT || ferror(stdin) || memchr(buf, 0, n)) return 1;
    /* json-c saturates out-of-range integer literals. Reject overflow before decoding. */
    int quoted = 0;
    for (size_t i = 0; i < n; i++) {
        if (quoted && buf[i] == '\\') { i++; continue; }
        if (buf[i] == '"') { quoted = !quoted; continue; }
        if (!quoted && isdigit((unsigned char)buf[i])) {
            size_t digits = strspn(buf + i, "0123456789");
            if (digits > 20 || (digits == 20 && strncmp(buf+i, "18446744073709551615", 20) > 0)) return 1;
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
    const char *name = string(field(set, "name"));
    if (!name || strcmp(name, argv[1])) return 1;
    json *size = field(set, "size"), *elements = NULL;
    if (size && (!integer(size) || json_object_get_uint64(size) > 4294967295ULL)) return 1;
    printf("M\t%s\n", size ? integer(size) : "");
    if (json_object_object_get_ex(set, "elem", &elements)) {
        if (!json_object_is_type(elements, json_type_array) || json_object_array_length(elements) > MAX_ITEMS)
            return 1;
        for (size_t i = 0; i < json_object_array_length(elements); i++)
            if (!element(json_object_array_get_idx(elements, i), !strncmp(name, "source_", 7), field(set, "timeout"))) return 1;
    }
    json_object_put(root);
    json_tokener_free(tok);
    return ferror(stdout) ? 1 : 0;
}
