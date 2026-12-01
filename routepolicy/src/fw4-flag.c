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
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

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

int main(int argc, char **argv)
{
	int read = argc == 2 && !strcmp(argv[1], "generation");
	uint32_t gen = 0, flags = 0;
	if (!read) {
		if (argc != 3 || (strcmp(argv[1], "wake") && strcmp(argv[1], "sleep")) ||
		    !*argv[2] || strspn(argv[2], "0123456789") != strlen(argv[2]))
			return 2;
		errno = 0;
		unsigned long value = strtoul(argv[2], NULL, 10);
		if (errno || !value || value > UINT32_MAX)
			return 2;
		gen = value;
		flags = !strcmp(argv[1], "sleep") ? NFT_TABLE_F_DORMANT : 0;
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
