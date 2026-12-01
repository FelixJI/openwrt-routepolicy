/* Synthetic, shortened fields checked against Netify 4.4.7-r2 on x86_64. */
#define main site_reader_main
#include "../../routepolicy/src/site-reader.c"
#undef main
#include <assert.h>
#include <sys/wait.h>

static int message(const char *text)
{
    json *obj = json_tokener_parse(text);
    assert(obj);
    int rc = handle(obj);
    json_object_put(obj);
    return rc;
}

static void repeated_read(void)
{
    int server = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK, 0);
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    socklen_t len = sizeof(addr);
    assert(server >= 0 && !bind(server, (struct sockaddr *)&addr, sizeof(sa_family_t)));
    assert(!getsockname(server, (struct sockaddr *)&addr, &len) && !listen(server, 4));
    const char reply[] = "{\"ticket\":\"new-window\",\"sample\":{\"state\":\"available\"}}";
    pid_t pid = fork();
    assert(pid >= 0);
    if (!pid) { deliver(server, reply, sizeof(reply), millis(CLOCK_MONOTONIC)+500, getuid()); _exit(0); }
    /* First query abandoned, then old page discards the mismatching ticket;
     * the new owner must still receive the exact same response. */
    for (int i = 0; i < 3; i++) {
        int client = socket(AF_UNIX, SOCK_SEQPACKET, 0);
        assert(client >= 0 && !connect(client, (struct sockaddr *)&addr, len));
        if (i) {
            char data[sizeof(reply)];
            assert(recv(client, data, sizeof(data), 0) == sizeof(reply));
            assert(!memcmp(data, reply, sizeof(reply)));
        }
        close(client);
    }
    close(server);
    int status; assert(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && !WEXITSTATUS(status));
}

int main(void)
{
    assert(domain("www.YouTube.com", "youtube.com"));
    assert(!domain("notyoutube.com","youtube.com"));
    assert(!domain("youtube.com.example","youtube.com"));
    assert(!domain("a..youtube.com","youtube.com"));
    assert(!message("{\"type\":\"flow\"}"));
    assert(!message("{\"type\":\"agent_hello\",\"agent_version\":\"5.0\",\"json_version\":1.9}"));
    assert(message("{\"type\":\"agent_hello\",\"agent_version\":\"4.4.7\",\"json_version\":1.9}"));
    assert(!message("{\"type\":\"agent_status\",\"dhc_status\":true,\"sink_status\":false,\"update_interval\":1}"));
    assert(message("{\"type\":\"agent_status\",\"dhc_status\":false,\"sink_status\":false,\"update_interval\":1}"));
    strcpy(device, "br-lan"); strcpy(router_mac, "52:54:00:21:00:00"); started = 1000;
    const char *http = "{\"detected_protocol\":7,\"detected_protocol_name\":\"HTTP\",\"ip_protocol\":6,"
        "\"detection_guessed\":false,\"soft_dissector\":false,\"dhc_hit\":false,\"first_seen_at\":1100,"
        "\"local_mac\":\"52:54:00:21:01:01\",\"other_mac\":\"52:54:00:21:00:00\","
        "\"other_type\":\"remote\",\"host_server_name\":\"www.youtube.com\",\"http\":{\"url\":\"www.youtube.com:80/\"}}";
    json *f = json_tokener_parse(http);
    assert(classify(f) == YOUTUBE && terminal_proven(f));
    metadata(&flows[0], f);
    json_object_object_add(f, "http", json_tokener_parse("{\"url\":\"www.youtube.com@unmapped.example/\"}"));
    assert(classify(f) == UNKNOWN);
    json_object_object_add(f, "dhc_hit", json_object_new_boolean(1));
    assert(classify(f) == PROTOCOL);
    json_object_object_add(f, "detected_protocol", json_object_new_int(196));
    json_object_object_add(f, "ssl", json_tokener_parse("{\"client_sni\":\"www.youtube.com\"}"));
    assert(classify(f) == PROTOCOL);
    json_object_put(f);
    flows[1] = flows[0]; flows[1].first = 800;
    flows[2] = flows[0]; flows[2].conflicting_terminal = 1; flows[2].site = TENCENT;
    /* Stats arrive before metadata, out of order, followed by duplicate + zero-delta purge.
     * For an old flow count only intervals after an in-window baseline. */
    struct interval samples[] = {
        {0, 1600, 210, 30, 80}, {0, 1500, 100, 40, 60}, {0, 1600, 210, 30, 80},
        {0, 1600, 210, 0, 0}, {1, 1500, 3000, 20, 80}, {1, 1950, 3100, 10, 90},
        {2, 1550, 150, 40, 110}, {0, 1800, 340, 40, 90}, {0, 1800, 340, 50, 80}
    };
    event_count = sizeof(samples)/sizeof(samples[0]);
    memcpy(events, samples, sizeof(samples));
    aggregate(2000);
    assert(groups[0].bytes[YOUTUBE].up == 80 && groups[0].bytes[YOUTUBE].down == 230);
    assert(groups[1].bytes[YOUTUBE].up == 80 && groups[1].bytes[YOUTUBE].down == 230);
    assert(groups[0].bytes[TENCENT].undirected == 150);
    assert(groups[MAX_TERMINALS+1].bytes[TENCENT].undirected == 150);
    assert(omissions == 2 && gaps == 1);
    assert(!message("{\"type\":\"agent_status\",\"update_interval\":1,\"sink_status\":false,\"dhc_status\":false,"
        "\"interfaces\":{\"br-lan\":{\"state\":0}},\"stats\":{\"br-lan\":{}}}"));
    assert(!message("{\"type\":\"new_schema\"}"));
    repeated_read();
    puts("Netify 4.4.7 local sampling contract passed.");
    return 0;
}
