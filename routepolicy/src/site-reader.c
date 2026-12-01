/* Bounded read-only consumer of the Netify 4.4.7 local socket (JSON 1.9). */
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <inttypes.h>
#include <json-c/json.h>
#include <net/if.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <stddef.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define PROFILE "/usr/share/routepolicy/netify-local.conf"
#define SOCKET_PATH "/var/run/netifyd/routepolicy.sock"
#define WINDOW_MS 6000
#define MAX_FLOWS 1024
#define MAX_EVENTS 4096
#define MAX_TERMINALS 16
#define MAX_FRAME 98304
#define MAX_WIRE (4 * 1024 * 1024)
#define MAX_DELTA (UINT64_C(1) << 46)
typedef struct json_object json;

static const char profile[] =
#include "site-profile.inc"
;

enum site { BILIBILI, TENCENT, YOUTUBE, PROTOCOL, UNKNOWN, SITES };
static const char *const names[] = {"bilibili","tencent_video","youtube","protocol","unknown"};
struct flow {
    char digest[41], mac[18];
    uint64_t first;
    enum site site;
    int metadata, reused, conflicting_site, conflicting_terminal, direction;
};
struct interval {
    unsigned flow;
    uint64_t seen, total, local, other;
};
struct amount { uint64_t up, down, undirected; };
struct group { char mac[18]; struct amount bytes[SITES]; };
static struct flow flows[MAX_FLOWS];
static struct interval events[MAX_EVENTS];
/* Slot zero is the overall sample. One extra slot combines unproven/overflow terminals. */
static struct group groups[MAX_TERMINALS + 2];
static unsigned flow_count, event_count, terminal_count, omissions, gaps;
static uint64_t started, drops, discarded, discarded_bytes, last_update;
static FILE *output;
static int hello, status_seen, drop_report, saturated;
static char device[IFNAMSIZ], router_mac[18];

static uint64_t millis(clockid_t clock)
{
    struct timespec ts;
    if (clock_gettime(clock, &ts)) exit(1);
    return (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static json *field(json *obj, const char *key)
{
    json *v = NULL;
    json_object_object_get_ex(obj, key, &v);
    return v;
}

static const char *str(json *obj, const char *key)
{
    json *v = field(obj, key);
    if (!json_object_is_type(v, json_type_string)) return "";
    const char *s = json_object_get_string(v);
    return strlen(s) == (size_t)json_object_get_string_len(v) ? s : "";
}

static int boolean(json *obj, const char *key, int expected)
{
    json *v = field(obj, key);
    return json_object_is_type(v, json_type_boolean) && json_object_get_boolean(v) == expected;
}

static int number(json *obj, const char *key, uint64_t *out)
{
    json *v = field(obj, key);
    if (!json_object_is_type(v, json_type_int) || json_object_get_int64(v) < 0) return 0;
    *out = json_object_get_uint64(v);
    return 1;
}

static int domain(const char *host, const char *base)
{
    size_t n = strlen(host), m = strlen(base);
    /* v4 truncates to 79 characters. Never accept a potentially truncated label. */
    if (!n || n >= 79 || n < m || strcasecmp(host + n - m, base)) return 0;
    if (n != m && host[n - m - 1] != '.') return 0;
    for (size_t i = 0; i < n; i++) {
        const unsigned char c = host[i];
        if (isalnum(c)) continue;
        if (c != '-' && c != '.') return 0;
        if (!i || i + 1 == n || (c == '.' && (host[i-1] == '.' || host[i-1] == '-')) ||
            (c == '-' && host[i-1] == '.') || (c == '-' && host[i+1] == '.')) return 0;
    }
    return 1;
}

static enum site classify(json *f)
{
    uint64_t proto, transport;
    if (!number(f, "detected_protocol", &proto) || !proto) return UNKNOWN;
    if (proto != 7 || strcmp(str(f, "detected_protocol_name"), "HTTP") ||
        !number(f, "ip_protocol", &transport) || transport != 6 ||
        !boolean(f, "dhc_hit", 0) || !boolean(f, "detection_guessed", 0) ||
        !boolean(f, "soft_dissector", 0)) return PROTOCOL;
    const char *host = str(f, "host_server_name");
    /* v4 sanitizes host_server_name at punctuation. The inspected HTTP URL
     * preserves the authority; require its terminating slash before trusting
     * any suffix. Its path and the authority never leave this frame. */
    const char *url = str(field(f, "http"), "url"), *slash = strchr(url, '/');
    if (!slash || slash == url) return UNKNOWN;
    size_t len = (size_t)(slash - url);
    const char *colon = memchr(url, ':', len);
    if (colon) {
        size_t digits = (size_t)(slash-colon-1);
        if (!digits || digits > 5 || strspn(colon+1, "0123456789") != digits ||
            strtoul(colon+1, NULL, 10) > 65535 || !strtoul(colon+1, NULL, 10)) return UNKNOWN;
        len = (size_t)(colon-url);
    }
    if (!len || strlen(host) != len || strncasecmp(host, url, len)) return UNKNOWN;
    if (domain(host, "bilibili.com")) return BILIBILI;
    if (domain(host, "v.qq.com")) return TENCENT;
    if (domain(host, "youtube.com")) return YOUTUBE;
    return *host ? UNKNOWN : PROTOCOL;
}

static int terminal_proven(json *f)
{
    const char *mac = str(f, "local_mac");
    if (!*router_mac || strlen(mac) != 17 || !strcasecmp(mac, router_mac) ||
        strcasecmp(str(f, "other_mac"), router_mac) || strcmp(str(f, "other_type"), "remote") ||
        !strcmp(mac, "00:00:00:00:00:00") || !strncasecmp(mac, "00:52:14:", 9) ||
        !strncasecmp(mac, "00:52:ff:", 9)) return 0;
    for (int i = 0; i < 17; i++)
        if (i % 3 == 2 ? mac[i] != ':' : !isxdigit((unsigned char)mac[i])) return 0;
    return !(strtoul(mac, NULL, 16) & 1);
}

static int flow_index(const char *digest)
{
    if (strlen(digest) != 40 || strspn(digest, "0123456789abcdef") != 40) return -1;
    for (unsigned i = 0; i < flow_count; i++)
        if (!strcmp(flows[i].digest, digest)) return (int)i;
    if (flow_count == MAX_FLOWS) { saturated = 1; return -1; }
    strcpy(flows[flow_count].digest, digest);
    flows[flow_count].site = UNKNOWN;
    return (int)flow_count++;
}

static void metadata(struct flow *flow, json *f)
{
    uint64_t first;
    if (!number(f, "first_seen_at", &first) || !first) { omissions++; return; }
    enum site site = classify(f);
    int direction = terminal_proven(f);
    const char *mac = direction ? str(f, "local_mac") : "";
    if (flow->metadata) {
        if (flow->first != first) flow->reused = 1;
        if (strcmp(flow->mac, mac)) flow->conflicting_terminal = 1;
        if (flow->site != site && flow->site < PROTOCOL) flow->conflicting_site = 1;
    }
    flow->site = site;
    flow->metadata = 1;
    flow->first = first;
    flow->direction = direction;
    strcpy(flow->mac, mac);
}

static int handle(json *obj)
{
    const char *type = str(obj, "type");
    if (!strcmp(type, "agent_hello")) {
        if (hello || strcmp(str(obj, "agent_version"), "4.4.7") ||
            !json_object_is_type(field(obj, "json_version"), json_type_double) ||
            json_object_get_double(field(obj, "json_version")) != 1.9) return 0;
        return hello = 1;
    }
    if (!hello) return 0;
    if (!strcmp(type, "definitions")) return 1;
    if (!strcmp(type, "agent_status")) {
        uint64_t interval;
        if (!boolean(obj, "dhc_status", 0) || !boolean(obj, "sink_status", 0) ||
            !number(obj, "update_interval", &interval) || interval != 1) return 0;
        status_seen = 1;
        json *stat = field(field(obj, "stats"), device);
        uint64_t cap, queue, rejected, bytes, active, state;
        if (field(obj, "stats") || field(obj, "interfaces")) {
            if (!number(field(field(obj, "interfaces"), device), "state", &state) || state != 1) return 0;
            if (!number(stat, "capture_dropped", &cap) || !number(stat, "queue_dropped", &queue) ||
                !number(stat, "discarded", &rejected) || !number(stat, "discarded_bytes", &bytes) ||
                cap >= MAX_DELTA || queue >= MAX_DELTA || rejected >= MAX_DELTA || bytes >= MAX_DELTA) return 0;
            last_update = millis(CLOCK_MONOTONIC);
            drops += cap + queue;
            discarded += rejected; discarded_bytes += bytes; drop_report = 1;
        }
        if (number(obj, "flow_count", &active) && active >= MAX_FLOWS) saturated = 1;
        return 1;
    }
    if (!status_seen) return 0;
    if (strcmp(type, "flow") && strcmp(type, "flow_stats") && strcmp(type, "flow_purge")) return 0;
    if (strcmp(str(obj, "interface"), device) || !boolean(obj, "internal", 1)) return 1;
    json *f = field(obj, "flow");
    int index = flow_index(str(f, "digest"));
    if (index < 0) { omissions++; return 1; }
    if (!strcmp(type, "flow")) { metadata(&flows[index], f); return 1; }
    struct interval e = {.flow = (unsigned)index};
    if (!number(f, "local_bytes", &e.local) || !number(f, "other_bytes", &e.other) ||
        !number(f, "total_bytes", &e.total) || !number(f, "last_seen_at", &e.seen) ||
        e.local > MAX_DELTA || e.other > MAX_DELTA || e.local + e.other > e.total) {
        omissions++; return 1;
    }
    if (event_count == MAX_EVENTS) { saturated = 1; omissions++; return 1; }
    events[event_count++] = e;
    return 1;
}

static int order(const void *a, const void *b)
{
    const struct interval *x = a, *y = b;
    if (x->flow != y->flow) return x->flow < y->flow ? -1 : 1;
    if (x->total != y->total) return x->total < y->total ? -1 : 1;
    /* A zero-delta purge frequently repeats a previous total. */
    uint64_t nx = x->local + x->other, ny = y->local + y->other;
    return nx > ny ? -1 : nx < ny;
}

static unsigned group_index(const char *mac)
{
    if (!*mac) return MAX_TERMINALS + 1;
    for (unsigned i = 1; i <= terminal_count; i++) if (!strcmp(mac, groups[i].mac)) return i;
    if (terminal_count == MAX_TERMINALS) { saturated = 1; return MAX_TERMINALS + 1; }
    strcpy(groups[++terminal_count].mac, mac);
    return terminal_count;
}

static void aggregate(uint64_t end)
{
    qsort(events, event_count, sizeof(*events), order);
    uint64_t last = 0, seen = 0;
    for (unsigned i = 0; i < event_count; i++) {
        struct interval e = events[i];
        struct flow *f = &flows[e.flow];
        if (!i || events[i-1].flow != e.flow) last = seen = 0;
        uint64_t delta = e.local + e.other, base = e.total - delta;
        if (!delta || (last && e.total == last)) continue;
        /* Only disjoint intervals count. Old flows need an in-window baseline. */
        int inside = (f->metadata && f->first >= started && f->first <= e.seen) || seen >= started;
        if (base < last || e.seen < seen || e.seen > end) { omissions++; continue; }
        if (base > last) gaps++;
        last = e.total;
        seen = e.seen;
        int conflict = 0;
        while (i + 1 < event_count && events[i+1].flow == e.flow && events[i+1].total == e.total) {
            const struct interval *dup = &events[++i];
            if ((dup->local || dup->other) && (dup->local != e.local || dup->other != e.other)) conflict = 1;
        }
        if (!inside || e.seen < started || f->reused || conflict) { omissions++; continue; }
        int direction = f->direction && !f->conflicting_terminal;
        unsigned group = group_index(direction ? f->mac : "");
        for (unsigned j = 0; j < 2; j++) {
            struct amount *v = &groups[j ? group : 0].bytes[f->conflicting_site ? UNKNOWN : f->site];
            if (direction) { v->up += e.local; v->down += e.other; }
            else v->undirected += delta;
        }
    }
}

static uint64_t sum(const struct amount *a) { return a->up + a->down + a->undirected; }

static void rows(struct group *g)
{
    int used[SITES] = {0}, comma = 0;
    fputc('[', output);
    for (int n = 0; n < SITES; n++) {
        int best = -1;
        for (int s = 0; s < SITES; s++)
            if (!used[s] && (best < 0 || sum(&g->bytes[s]) > sum(&g->bytes[best]))) best = s;
        const struct amount *a = &g->bytes[best];
        if (!sum(a)) break;
        used[best] = 1;
        fprintf(output, "%s{\"site\":\"%s\",\"up\":\"%" PRIu64 "\",\"down\":\"%" PRIu64
               "\",\"undirected\":\"%" PRIu64 "\"}", comma ? "," : "", names[best],
               a->up, a->down, a->undirected);
        comma = 1;
    }
    fputc(']', output);
}

static void report(uint64_t end)
{
    aggregate(end);
    fprintf(output, "{\"ok\":true,\"state\":\"available\",\"start_ms\":%" PRIu64 ",\"end_ms\":%" PRIu64
           ",\"omitted\":%u,\"gaps\":%u,\"limited\":%s,\"dropped\":", started, end, omissions, gaps,
           saturated ? "true" : "false");
    if (drop_report) fprintf(output, "%" PRIu64, drops); else fprintf(output, "null");
    fprintf(output, ",\"discarded\":%" PRIu64 ",\"discarded_bytes\":%" PRIu64, discarded, discarded_bytes);
    fprintf(output, ",\"rows\":"); rows(&groups[0]);
    fprintf(output, ",\"terminals\":{");
    for (unsigned i = 1; i <= terminal_count; i++) {
        fprintf(output, "\"%s\":", groups[i].mac); rows(&groups[i]); fputc(',', output);
    }
    fprintf(output, "\"unknown\":"); rows(&groups[MAX_TERMINALS + 1]); fputs("}}\n", output);
}

static int result(const char *state) { fprintf(output, "{\"ok\":true,\"state\":\"%s\"}\n", state); return 0; }

static int expected_peer(int fd)
{
    struct ucred peer;
    socklen_t len = sizeof(peer);
    char path[64], argv[512];
    struct stat peer_exe, installed;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) || peer.uid || peer.pid <= 0) return 0;
    snprintf(path, sizeof(path), "/proc/%d/exe", peer.pid);
    if (stat(path, &peer_exe) || stat("/usr/sbin/netifyd", &installed) ||
        peer_exe.st_dev != installed.st_dev || peer_exe.st_ino != installed.st_ino) return 0;
    snprintf(path, sizeof(path), "/proc/%d/cmdline", peer.pid);
    FILE *fp = fopen(path, "rb");
    if (!fp) return 0;
    size_t size = fread(argv, 1, sizeof(argv), fp);
    fclose(fp);
    if (!size || size == sizeof(argv) || argv[size-1]) return 0;
    const char *p = argv + strlen(argv) + 1;
    const char *args[] = {"-R", "-c", PROFILE, "-t", "--thread-detection-cores=1", "-I", device};
    for (unsigned i = 0; i < sizeof(args)/sizeof(args[0]); i++) {
        if (p >= argv + size || strcmp(p, args[i])) return 0;
        p += strlen(p) + 1;
    }
    if (p != argv + size) return 0;
    fp = fopen(PROFILE, "rb");
    if (!fp) return 0;
    char config[sizeof(profile)];
    size_t bytes = fread(config, 1, sizeof(config), fp);
    fclose(fp);
    return bytes == sizeof(profile)-1 && !memcmp(config, profile, bytes);
}

static unsigned char input[8192];
static size_t pos, avail, wire;
static uint64_t deadline;
static int read_bytes(int fd, char *dst, size_t n)
{
    while (n) {
        uint64_t now = millis(CLOCK_MONOTONIC);
        if (now >= deadline) return 0;
        if (pos == avail) {
            struct pollfd pollfd = {.fd = fd, .events = POLLIN};
            int ready = poll(&pollfd, 1, (int)(deadline - now));
            if (!ready) return 0;
            if (ready < 0) { if (errno == EINTR) continue; return -1; }
            ssize_t got = recv(fd, input, sizeof(input), MSG_DONTWAIT);
            if (got < 0 && (errno == EAGAIN || errno == EINTR)) continue;
            if (got <= 0) return -1;
            pos = 0; avail = (size_t)got; wire += avail;
            if (wire > MAX_WIRE) return -2;
        }
        size_t take = avail-pos < n ? avail-pos : n;
        memcpy(dst, input+pos, take);
        pos += take; dst += take; n -= take;
    }
    return 1;
}

static int frame(int fd)
{
    char header[32], data[MAX_FRAME + 1];
    size_t n = 0;
    int rc;
    do {
        if (n == sizeof(header)-1) return -1;
        rc = read_bytes(fd, &header[n], 1);
        if (rc != 1) return rc;
    } while (header[n++] != '\n');
    header[n] = '\0';
    unsigned size; int end = 0;
    if (sscanf(header, "{\"length\": %u}%n", &size, &end) != 1 || end != (int)n-1 || !size) return -1;
    if (size > MAX_FRAME) return -2;
    rc = read_bytes(fd, data, size);
    if (rc != 1) return rc;
    struct json_tokener *tok = json_tokener_new_ex(16);
    if (!tok) return -1;
    json_tokener_set_flags(tok, JSON_TOKENER_STRICT);
    json *j = json_tokener_parse_ex(tok, data, size);
    int ok = json_tokener_get_error(tok) == json_tokener_success &&
        json_tokener_get_parse_end(tok) == size && json_object_is_type(j, json_type_object) && handle(j);
    json_object_put(j); json_tokener_free(tok);
    return ok ? 1 : -1;
}

static int collect(void)
{
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    struct sockaddr_un addr = {.sun_family = AF_UNIX, .sun_path = SOCKET_PATH};
    if (fd < 0) return result("unavailable");
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr))) { close(fd); return result("unavailable"); }
    if (!expected_peer(fd)) { close(fd); return result("unsupported"); }
    struct ifreq req = {0};
    strcpy(req.ifr_name, device);
    if (!ioctl(fd, SIOCGIFHWADDR, &req)) {
        unsigned char *m = (unsigned char *)req.ifr_hwaddr.sa_data;
        snprintf(router_mac, sizeof(router_mac), "%02x:%02x:%02x:%02x:%02x:%02x", m[0],m[1],m[2],m[3],m[4],m[5]);
    }
    started = millis(CLOCK_REALTIME);
    deadline = millis(CLOCK_MONOTONIC) + WINDOW_MS;
    int rc;
    while ((rc = frame(fd)) == 1) {}
    close(fd);
    if (rc == -2) return result("limited");
    if (rc < 0 || !hello || !status_seen) return result("invalid");
    if (!last_update || millis(CLOCK_MONOTONIC) - last_update > 2500) return result("unavailable");
    uint64_t end = millis(CLOCK_REALTIME);
    if (end < started || end - started > WINDOW_MS + 1500) return result("unavailable");
    report(end);
    return 0;
}

/* A single abstract Unix socket exists only for an explicit LuCI sample.
 * The result remains readable until a fixed deadline: a delayed caller cannot
 * consume another page's response, and a timed-out retrieval can retry. */
static const struct sockaddr_un reply_address = {
    .sun_family = AF_UNIX, .sun_path = "\0routepolicy.site-sample.v1"
};
#define REPLY_LENGTH (offsetof(struct sockaddr_un, sun_path) + sizeof("routepolicy.site-sample.v1"))

static int peer_is(int fd, uid_t uid)
{
    struct ucred cred;
    socklen_t size = sizeof(cred);
    return !getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &size) && cred.uid == uid;
}

static int fetch(void)
{
    int fd = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0 || connect(fd, (const struct sockaddr *)&reply_address, REPLY_LENGTH) || !peer_is(fd, 0))
        return result("expired");
    struct pollfd p = {.fd = fd, .events = POLLIN};
    if (poll(&p, 1, 80) <= 0) return result("pending");
    char buf[16384];
    ssize_t n = recv(fd, buf, sizeof(buf), MSG_TRUNC);
    if (n <= 0 || n >= (ssize_t)sizeof(buf)) return result("expired");
    fwrite(buf, 1, (size_t)n, output);
    return 0;
}

static void deliver(int server, const char *reply, size_t length, uint64_t until, uid_t uid)
{
    uint64_t now;
    while ((now = millis(CLOCK_MONOTONIC)) < until) {
        struct pollfd p = {.fd = server, .events = POLLIN};
        if (poll(&p, 1, (int)(until-now)) <= 0) break;
        int client = accept4(server, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
        if (client < 0) break;
        if (peer_is(client, uid)) (void)send(client, reply, length, MSG_NOSIGNAL);
        close(client);
    }
}

static int start_window(void)
{
    int server = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (server < 0 || bind(server, (const struct sockaddr *)&reply_address, REPLY_LENGTH) ||
        listen(server, 8)) return result("busy");
    uint64_t ticket = millis(CLOCK_MONOTONIC);
    pid_t worker = fork();
    if (worker < 0) return result("unavailable");
    if (worker) {
        printf("{\"ok\":true,\"state\":\"started\",\"ticket\":\"%" PRIu64 "-%ld\"}\n", ticket, (long)worker);
        return 0;
    }
    /* rpcd waits for EOF on its command pipe. Do not retain its descriptors. */
    int nullfd = open("/dev/null", O_RDWR);
    if (nullfd < 0) _exit(1);
    for (int i = 0; i <= 2; i++) if (dup2(nullfd, i) < 0) _exit(1);
    close(nullfd);
    char *reply = NULL; size_t length = 0;
    output = open_memstream(&reply, &length);
    if (!output) _exit(1);
    fprintf(output, "{\"ok\":true,\"ticket\":\"%" PRIu64 "-%ld\",\"sample\":", ticket, (long)getpid());
    collect();
    fputs("}\n", output);
    fclose(output);
    deliver(server, reply, length, millis(CLOCK_MONOTONIC) + 4000, 0);
    free(reply);
    _exit(0);
}

int main(int argc, char **argv)
{
    output = stdout;
    if (argc == 2 && !strcmp(argv[1], "--result")) return fetch();
    if ((argc != 2 && argc != 3) || !argv[1][0] || strlen(argv[1]) >= sizeof(device)) return result("unavailable");
    strcpy(device, argv[1]);
    return argc == 3 && !strcmp(argv[2], "--start") ? start_window() : collect();
}
