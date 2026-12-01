// SPDX-License-Identifier: MIT
/* Compare-and-set a single existing table flag. The caller obtains the
 * generation before inspecting the live rules and independent management
 * guard. Any concurrent nft configuration transaction invalidates that proof. */
#include <arpa/inet.h>
#include <errno.h>
#include <inttypes.h>
#include <libmnl/libmnl.h>
#include <linux/netfilter.h>
#include <linux/netfilter/nf_tables.h>
#include <linux/netfilter/nfnetlink.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static struct nlmsghdr *message(void *buf, unsigned int type, unsigned int seq,
                                unsigned int flags, unsigned int family, unsigned int subsystem)
{
	struct nlmsghdr *msg = mnl_nlmsg_put_header(buf);
	msg->nlmsg_type = type;
	msg->nlmsg_flags = NLM_F_REQUEST | flags;
	msg->nlmsg_seq = seq;
	struct nfgenmsg *header = mnl_nlmsg_put_extra_header(msg, sizeof(*header));
	header->nfgen_family = family;
	header->version = NFNETLINK_V0;
	header->res_id = htons(subsystem);
	return msg;
}

static int generation_attr(const struct nlattr *attr, void *result)
{
	if (mnl_attr_get_type(attr) == NFTA_GEN_ID) {
		if (mnl_attr_validate(attr, MNL_TYPE_U32) < 0)
			return MNL_CB_ERROR;
		*(uint32_t *)result = ntohl(mnl_attr_get_u32(attr));
	}
	return MNL_CB_OK;
}

static int generation_reply(const struct nlmsghdr *msg, void *result)
{
	if (msg->nlmsg_type != ((NFNL_SUBSYS_NFTABLES << 8) | NFT_MSG_NEWGEN))
		return MNL_CB_ERROR;
	return mnl_attr_parse(msg, sizeof(struct nfgenmsg), generation_attr, result);
}

static int generation(struct mnl_socket *sock)
{
	char buf[MNL_SOCKET_BUFFER_SIZE];
	struct nlmsghdr *msg = message(buf, (NFNL_SUBSYS_NFTABLES << 8) | NFT_MSG_GETGEN,
	                               1, 0, AF_UNSPEC, 0);
	if (mnl_socket_sendto(sock, msg, msg->nlmsg_len) < 0)
		return 1;
	int n = mnl_socket_recvfrom(sock, buf, sizeof(buf));
	uint32_t result = 0;
	if (n < 0 || mnl_cb_run(buf, n, 1, mnl_socket_get_portid(sock), generation_reply, &result) < 0 || !result)
		return 1;
	return printf("%" PRIu32 "\n", result) < 0;
}

static int change(struct mnl_socket *sock, uint32_t gen, uint32_t flags)
{
	char buf[MNL_SOCKET_BUFFER_SIZE];
	struct nlmsghdr *msg = message(buf, NFNL_MSG_BATCH_BEGIN, 1, 0, AF_UNSPEC, NFNL_SUBSYS_NFTABLES);
	mnl_attr_put_u32(msg, NFNL_BATCH_GENID, htonl(gen));
	size_t size = NLMSG_ALIGN(msg->nlmsg_len);
	/* Deliberately omit NLM_F_CREATE. A disappearing table must never be
	 * replaced by an empty one and reported as a successful restoration. */
	msg = message(buf + size, (NFNL_SUBSYS_NFTABLES << 8) | NFT_MSG_NEWTABLE,
	              2, NLM_F_ACK, NFPROTO_INET, 0);
	mnl_attr_put_strz(msg, NFTA_TABLE_NAME, "fw4");
	mnl_attr_put_u32(msg, NFTA_TABLE_FLAGS, htonl(flags));
	size += NLMSG_ALIGN(msg->nlmsg_len);
	msg = message(buf + size, NFNL_MSG_BATCH_END, 3, 0, AF_UNSPEC, NFNL_SUBSYS_NFTABLES);
	size += NLMSG_ALIGN(msg->nlmsg_len);
	if (mnl_socket_sendto(sock, buf, size) < 0)
		return 1;
	int n = mnl_socket_recvfrom(sock, buf, sizeof(buf));
	if (n <= 0)
		return 1;
	for (msg = (struct nlmsghdr *)buf; NLMSG_OK(msg, n); msg = NLMSG_NEXT(msg, n)) {
		if (msg->nlmsg_type != NLMSG_ERROR || msg->nlmsg_len < NLMSG_LENGTH(sizeof(struct nlmsgerr)))
			return 1;
		struct nlmsgerr *ack = NLMSG_DATA(msg);
		if (ack->error || msg->nlmsg_seq != 2)
			return 1;
		return 0;
	}
	return 1;
}

static int parse_u32(const char *text, uint32_t *result)
{
	if (!*text || strspn(text, "0123456789") != strlen(text))
		return 0;
	errno = 0;
	unsigned long value = strtoul(text, NULL, 10);
	if (errno || !value || value > UINT32_MAX)
		return 0;
	*result = value;
	return 1;
}

/* The kernel owns this absolute deadline, including while the caller or this
 * helper is stopped. A delayed sleep request may never undo a guard wake. */
static int arm_deadline(uint32_t deadline)
{
	struct sigevent event = { .sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGKILL };
	struct itimerspec limit = { .it_value.tv_sec = deadline };
	struct timespec now;
	timer_t timer;
	return timer_create(CLOCK_BOOTTIME, &event, &timer) == 0 &&
	       timer_settime(timer, TIMER_ABSTIME, &limit, NULL) == 0 &&
	       clock_gettime(CLOCK_BOOTTIME, &now) == 0 && now.tv_sec < (time_t)deadline;
}

/* FD 5 is the journal directory opened by the privileged adapter. symlinkat
 * creates an exclusive, receipt-specific decision. The watchdog must win the
 * same slot before undoing an unconfirmed switch. There is no later shell
 * phase write or success reply that a resumed request can replay. */
static int confirm(const char *receipt, const char *deadline, const char *result)
{
	uint32_t end;
	char name[sizeof("decision-") + 32];
	if (strlen(receipt) != 32 || strspn(receipt, "0123456789abcdef") != 32 ||
	    !parse_u32(deadline, &end) || !arm_deadline(end))
		return 2;
	snprintf(name, sizeof(name), "decision-%s", receipt);
	if (symlinkat(result, 5, name) != 0) {
		puts("{\"ok\":false,\"error\":\"恢复守卫已裁决本次回执，或无法记录确认\"}");
		return 1;
	}
	return puts("{\"ok\":true,\"operation\":\"fw4\",\"message\":\"新管理连接与实际 fw4 状态已确认\"}") < 0;
}

int main(int argc, char **argv)
{
	if (argc == 4 && (!strcmp(argv[1], "confirm-off") || !strcmp(argv[1], "confirm-on")))
		return confirm(argv[2], argv[3], !strcmp(argv[1], "confirm-off") ? "off" : "confirmed-on");
	int read = argc == 2 && !strcmp(argv[1], "generation");
	uint32_t gen = 0, flags = 0;
	if (!read) {
		int sleep = argc == 4 && !strcmp(argv[1], "sleep");
		if ((!sleep && (argc != 3 || strcmp(argv[1], "wake"))) || !parse_u32(argv[2], &gen))
			return 2;
		if (sleep) {
			uint32_t deadline;
			if (!parse_u32(argv[3], &deadline) || !arm_deadline(deadline))
				return 2;
			flags = NFT_TABLE_F_DORMANT;
		}
	}
	struct mnl_socket *sock = mnl_socket_open(NETLINK_NETFILTER);
	if (!sock)
		return 1;
	struct timeval timeout = { .tv_sec = 2 };
	int result = 1;
	if (mnl_socket_bind(sock, 0, MNL_SOCKET_AUTOPID) == 0 &&
	    setsockopt(mnl_socket_get_fd(sock), SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) == 0)
		result = read ? generation(sock) : change(sock, gen, flags);
	mnl_socket_close(sock);
	return result;
}
