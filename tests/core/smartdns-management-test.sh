#!/bin/sh

set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
CTL="$ROOT/routepolicy/files/usr/sbin/routepolicyctl"
LIBEXEC="$ROOT/routepolicy/files/usr/libexec/routepolicy"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-smartdns-management.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/bin" "$tmp/root/etc/config" "$tmp/root/etc/routepolicy/user.d" "$tmp/root/tmp/routepolicy"

cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
[ "${1:-}" = -q ] && shift
case "${1:-}:${2:-}" in
	show:routepolicy) printf '%s\n' 'routepolicy.main=main' ;;
	show:smartdns)
		case "${TEST_SMARTDNS_ROOTS:-0}" in
			0) exit 1 ;;
			1) printf "smartdns.main=smartdns\nsmartdns.main.enabled='1'\nsmartdns.main.port='6053'\n" ;;
			2) printf "smartdns.main=smartdns\nsmartdns.other=smartdns\n" ;;
			anonymous) printf '%s\n' \
				'smartdns.@smartdns[0]=smartdns' \
				"smartdns.@smartdns[0].enabled='1'" \
				"smartdns.@smartdns[0].port='6053'" \
				'smartdns.@server[0]=server' \
				"smartdns.@server[0].enabled='1'" \
				"smartdns.@server[0].type='udp'" \
				"smartdns.@server[0].ip='1.1.1.1'" \
				"smartdns.@server[0].server_group='default'" \
				'smartdns.@server[1]=server' \
				"smartdns.@server[1].enabled='1'" \
				"smartdns.@server[1].type='udp'" \
				"smartdns.@server[1].ip='9.9.9.9'" \
				"smartdns.@server[1].server_group='policy'" \
				'smartdns.@server[2]=server' \
				"smartdns.@server[2].enabled='1'" \
				"smartdns.@server[2].type='udp'" \
				"smartdns.@server[2].ip='8.8.8.8'" \
				"smartdns.@server[2].server_group='default'" ;;
		esac
		;;
	export:smartdns)
		case "${TEST_SMARTDNS_ROOTS:-0}" in
			0) exit 1 ;;
			anonymous) printf "package smartdns\n\nconfig smartdns\n\toption enabled '1'\n\nconfig server\n\toption ip '1.1.1.1'\n\nconfig server\n\toption ip '9.9.9.9'\n\nconfig server\n\toption ip '8.8.8.8'\n" ;;
			*) printf "package smartdns\n\nconfig smartdns 'main'\n\toption enabled '1'\n"
				[ -z "${TEST_SMARTDNS_EXPORT_PORT:-}" ] || printf "\toption port '%s'\n" "$TEST_SMARTDNS_EXPORT_PORT" ;;
		esac
		;;
	"get:smartdns.@smartdns[0].enabled") printf '%s\n' 1 ;;
	"get:smartdns.@smartdns[0].port") printf '%s\n' 6053 ;;
	get:routepolicy.main.enabled) printf '%s\n' "${TEST_POLICY_ENABLED:-1}" ;;
	get:routepolicy.main.default_interface) printf '%s\n' wan ;;
	get:smartdns.main.server_flags) printf '%s\n' "${TEST_SERVER_FLAGS:-}" ;;
	get:routepolicy.main.smartdns_enabled) printf '%s\n' "${TEST_ADAPTER_ENABLED:-1}" ;;
	"get:smartdns.@server[0].enabled"|"get:smartdns.@server[1].enabled"|"get:smartdns.@server[2].enabled") printf '%s\n' 1 ;;
	"get:smartdns.@server[0].type"|"get:smartdns.@server[1].type"|"get:smartdns.@server[2].type") printf '%s\n' udp ;;
	"get:smartdns.@server[0].ip") printf '%s\n' 1.1.1.1 ;;
	"get:smartdns.@server[1].ip") printf '%s\n' 9.9.9.9 ;;
	"get:smartdns.@server[2].ip") printf '%s\n' 8.8.8.8 ;;
	"get:smartdns.@server[0].server_group"|"get:smartdns.@server[2].server_group") printf '%s\n' default ;;
	"get:smartdns.@server[1].server_group") printf '%s\n' policy ;;
	"get:smartdns.policy1.interface") printf '%s\n' "${TEST_POLICY1_IFACE:-}" ;;
	"get:smartdns.policy1.addition_arg") printf '%s\n' "${TEST_POLICY1_ADDITION_ARG:-}" ;;
	"get:smartdns.policy1.routepolicy_bound_device") printf '%s\n' "${TEST_POLICY1_BOUND:-}" ;;
	batch:) cat >>"$TEST_UCI_LOG"; [ "${TEST_SMARTDNS_BATCH_FAIL:-0}" != 1 ] ;;
	import:smartdns) cat >/dev/null; printf '%s\n' import >>"$TEST_UCI_LOG" ;;
	commit:smartdns) printf '%s\n' commit >>"$TEST_UCI_LOG" ;;
	*) exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/uci"

cat >"$tmp/bin/ubus" <<'EOF'
#!/bin/sh
[ "${1:-}" = call ] || exit 0
case "${2:-}" in
	network.interface.wan) printf '{"l3_device":"eth0"}\n' ;;
	network.interface.lan) printf '{"l3_device":"br-lan"}\n' ;;
	service) printf '{"dnsmasq":{"instances":{"main":{"running":true}}}}\n' ;;
esac
exit 0
EOF
chmod +x "$tmp/bin/ubus"

cat >"$tmp/bin/jsonfilter" <<'EOF'
#!/bin/sh
[ "${1:-}" = -e ] || exit 0
case "$2" in
	'@.l3_device') sed -n 's/.*"l3_device"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' ;;
	'@.dnsmasq.instances.*.running') sed -n 's/.*"running":\(true\|false\).*/\1/p' ;;
esac
exit 0
EOF
chmod +x "$tmp/bin/jsonfilter"

mkdir -p "$tmp/root/etc/init.d"
cat >"$tmp/root/etc/init.d/smartdns" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_SMARTDNS_LOG"
mkdir -p "$ROUTEPOLICY_ROOT/var/etc/smartdns"
{
	if [ "${TEST_POLICY_ENABLED:-1}:${TEST_ADAPTER_ENABLED:-1}" = 1:1 ]; then printf '%s\n' 'conf-file /etc/smartdns/conf.d/90-routepolicy.conf'; fi
	printf '%s\n' 'conf-file /etc/smartdns/conf.d/91-routepolicy-smartdns-extra.conf'
} >"$ROUTEPOLICY_ROOT/var/etc/smartdns/smartdns.conf"
[ "${TEST_SMARTDNS_RELOAD_FAIL:-0}" != 1 ]
EOF
chmod +x "$tmp/root/etc/init.d/smartdns"

(
	export TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" TEST_SMARTDNS_LOG="$tmp/smartdns.log"
	export TEST_SERVER_FLAGS='-group rp_init_default'
	export PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC"
	extra="$tmp/root/etc/smartdns/conf.d/91-routepolicy-smartdns-extra.conf"
	mkdir -p "$(dirname "$extra")"
	for profile in dual alidns dnspod traditional custom; do
		version=$("$CTL" smartdns-status --json | sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p')
		manifest() { printf '%s\t%s\n' version "$version" initialize 0 profile "$1" speed_check_mode none response_mode fastest-response confirm_danger 1; }
		if [ "$profile" = dual ]; then
			if manifest unknown | "$CTL" smartdns-save --json >/dev/null 2>&1; then exit 1; fi
			if { manifest dual; printf '%s\t%s\n' server.a.server_group policy server.a.fallback 1 server.a.exclude_default_group 1; } | "$CTL" smartdns-save --json >/dev/null 2>&1; then exit 1; fi
			printf 'server 192.0.2.53\n' >"$tmp/root/etc/smartdns/custom.conf"
			if manifest dual | "$CTL" smartdns-save --json >/dev/null 2>&1; then exit 1; fi
			rm "$tmp/root/etc/smartdns/custom.conf"
		fi
		manifest "$profile" | "$CTL" smartdns-save --json >/dev/null
		"$CTL" smartdns-validate --json | grep -Fq "\"profile\":\"$profile\""
		if [ "$profile" = alidns ]; then
			cp "$extra" "$tmp/dual.saved"
			if TEST_SMARTDNS_RELOAD_FAIL=1 "$CTL" smartdns-apply --json >/dev/null 2>&1; then exit 1; fi
			cmp "$extra" "$tmp/dual.saved"
		fi
		"$CTL" smartdns-apply --json >"$tmp/profile.json"
		"$CTL" smartdns-status --json | grep -Fq "\"profile\":\"$profile\""
		case "$profile" in
			traditional|custom) [ ! -f "$extra" ] || ! grep -q '^server' "$extra"; continue ;;
			dual) count=2 ;; *) count=1 ;;
		esac
		grep -Fxq 'server-tcp 127.0.0.1:1 -interface lo' "$extra"
		grep -Fxq 'nameserver rp_doh' "$extra"
		grep -Fxq 'domain-rules /routepolicy-init-default.test/ -nameserver rp_doh -speed-check-mode none' "$extra"
		grep -Fxq 'domain-rules /routepolicy-init-policy.test/ -nameserver rp_init_policy -speed-check-mode none' "$extra"
		[ "$(grep -c '^server-https ' "$extra")" = "$count" ]
		[ "$(grep -c '^server ' "$extra")" = "$count" ]
		[ "$(grep -c '^nameserver /' "$extra")" = "$count" ]
		if [ "$profile" != dnspod ]; then
			grep -Fxq 'server 223.5.5.5 -group rp_ali_boot -exclude-default-group -interface eth0' "$extra"
			grep -Fxq 'nameserver /-.dns.alidns.com/rp_ali_boot' "$extra"
			grep -Fxq 'server-https https://dns.alidns.com/dns-query -group rp_doh -interface eth0' "$extra"
		fi
		if [ "$profile" != alidns ]; then
			grep -Fxq 'server 119.29.29.29 -group rp_qq_boot -exclude-default-group -interface eth0' "$extra"
			grep -Fxq 'nameserver /-.doh.pub/rp_qq_boot' "$extra"
			grep -Fxq 'server-https https://doh.pub/dns-query -group rp_doh -interface eth0' "$extra"
		fi
	done
)

out=$(TEST_SMARTDNS_ROOTS=0 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-status --json)
printf '%s\n' "$out" | grep -Fq '"initialized":false'
printf '%s\n' "$out" | grep -Fq '"root_count":0'
[ ! -s "$tmp/root/etc/config/smartdns" ]

out=$(TEST_SMARTDNS_ROOTS=2 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-status --json)
printf '%s\n' "$out" | grep -Fq '"ambiguous":true'
printf '%s\n' "$out" | grep -Fq '"root_count":2'

out=$(TEST_SMARTDNS_ROOTS=anonymous PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-status --json)
printf '%s\n' "$out" | grep -Fq '"initialized":true' || {
	printf '%s\n' 'anonymous SmartDNS root was not recognized as initialized' >&2
	exit 1
}
printf '%s\n' "$out" | grep -Fq '"root_count":1'
printf '%s\n' "$out" | grep -Fq '"root":"@smartdns[0]"'
printf '%s\n' "$out" | grep -Fq '"enabled":{"explicit":"1","source":"explicit"}'
printf '%s\n' "$out" | grep -Fq '"id":"@server[1]"'
printf '%s\n' "$out" | grep -Fq '"server_group":"policy"'
version=$(printf '%s\n' "$out" | sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p')
{
	printf 'version\t%s\n' "$version"
	printf '%s\t%s\n' initialize 0 enabled 1 port 5353 \
		'server.@server[1].enabled' 1 'server.@server[1].type' udp \
		'server.@server[1].ip' 9.9.9.10 'server.@server[1].server_group' policy \
		'server.@server[0].delete' 1 'server.@server[2].delete' 1 confirm_danger 1
} | TEST_SMARTDNS_ROOTS=anonymous TEST_UCI_LOG="$tmp/uci.log" PATH="$tmp/bin:$PATH" \
	ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-save --json >"$tmp/anonymous-save.json"
grep -Fq '"ok":true' "$tmp/anonymous-save.json"
: >"$tmp/uci.log"; : >"$tmp/smartdns.log"
mkdir -p "$tmp/root/etc/smartdns/conf.d"
TEST_SMARTDNS_ROOTS=anonymous TEST_UCI_LOG="$tmp/uci.log" TEST_SMARTDNS_LOG="$tmp/smartdns.log" \
	PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-apply --json >"$tmp/anonymous-apply.json"
grep -Fq '"ok":true' "$tmp/anonymous-apply.json"
grep -Fq "set smartdns.@smartdns[0].port='5353'" "$tmp/uci.log"
grep -Fq "set smartdns.@server[1].ip='9.9.9.10'" "$tmp/uci.log"
if grep -Fq 'set smartdns.main=smartdns' "$tmp/uci.log" || grep -Fq 'set smartdns.@server[1]=server' "$tmp/uci.log"; then
	printf '%s\n' 'anonymous SmartDNS apply created or retyped a section' >&2
	exit 1
fi
awk '/delete smartdns\.@server\[2\]/{two=NR} /delete smartdns\.@server\[0\]/{zero=NR} END{exit !(two && zero && two < zero)}' "$tmp/uci.log" || {
	printf '%s\n' 'anonymous SmartDNS servers were not deleted in descending index order' >&2
	exit 1
}

out=$(TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-status --json)
version=$(printf '%s\n' "$out" | sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p')
[ -n "$version" ]
if {
	printf 'version\t%s\n' "$version"
	printf '%s\n' 'initialize	0' 'dashboard_enabled	1' 'dashboard_port	6080' 'confirm_danger	1'
} | TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-save --json >/dev/null 2>&1; then
	printf '%s\n' 'missing smartdns-ui unexpectedly allowed dashboard enable' >&2
	exit 1
fi
if {
	printf 'version\t%s\n' "$version"
	printf '%s\n' 'initialize	0' 'server.only.enabled	1' 'server.only.type	udp' 'server.only.ip	1.1.1.1' 'server.only.server_group	default' 'confirm_danger	1'
} | TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-save --json >/dev/null 2>&1; then
	printf '%s\n' 'upstream change unexpectedly emptied the RoutePolicy policy group' >&2
	exit 1
fi
{
	printf 'version\t%s\n' "$version"
	printf '%s\n' 'initialize	0' 'enabled	1' 'port	6053' 'tcp_server	1' \
		'cache_size	-1' 'serve_expired	1' 'rr_ttl_min	600' 'rr_ttl_max	1800' \
		'serve_expired_reply_ttl	3' 'force_aaaa_soa	0' \
		'server.policy1.enabled	1' 'server.policy1.type	https' 'server.policy1.ip	https://dns.example/dns-query' \
		'server.policy1.port	443' 'server.policy1.server_group	policy' 'server.policy1.host_name	dns.example' \
		'server.policy1.http_host	dns.example' 'server.policy1.exclude_default_group	0' \
		'server.policy1.fallback	0' 'server.policy1.proxy	proxy1' 'server.policy1.interface	wan' \
		'server.policy1.set_mark	0x100' 'confirm_danger	1'
} | TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-save --json >"$tmp/save.json"
grep -Fq '"ok":true' "$tmp/save.json"
[ -s "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]
TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-validate --json >"$tmp/validate.json"
grep -Fq '"ok":true' "$tmp/validate.json"
grep -Fq '"preview":{"changes":' "$tmp/validate.json"

: >"$tmp/uci.log"; : >"$tmp/smartdns.log"
mkdir -p "$tmp/root/etc/smartdns/conf.d"
: >"$tmp/root/etc/smartdns/conf.d/90-routepolicy.conf"
TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" TEST_SMARTDNS_LOG="$tmp/smartdns.log" \
	PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-apply --json >"$tmp/apply.json"
grep -Fq '"ok":true' "$tmp/apply.json"
grep -Fq "set smartdns.main.port='6053'" "$tmp/uci.log"
grep -Fq "set smartdns.policy1.type='https'" "$tmp/uci.log"
grep -Fq "add_list smartdns.main.conf_files='/etc/smartdns/conf.d/90-routepolicy.conf'" "$tmp/uci.log"
grep -Fq 'serve-expired-reply-ttl 3' "$tmp/root/etc/smartdns/conf.d/91-routepolicy-smartdns-extra.conf"
grep -Fxq start "$tmp/smartdns.log"
[ ! -e "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]
[ -s "$tmp/root/etc/routepolicy/user.d/local-hosts.list" ] || true

if {
	printf 'version\t%s\n' "$version"
	printf '%s\n' 'initialize	0' 'port	70000'
} | TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-save --json >/dev/null 2>&1; then
	printf '%s\n' 'invalid SmartDNS port unexpectedly saved' >&2
	exit 1
fi

# 官方 init 脚本的 load_server 不读取 server.interface，只把 addition_arg 附加到
# server 行；结构化接口字段必须解析为字面设备并通过受管理的 -interface 落地，
# 并随受管值一并持久化私有归属标记 routepolicy_bound_device。
grep -Fq "set smartdns.policy1.addition_arg='-interface eth0'" "$tmp/uci.log" || {
	printf '%s\n' 'structured interface field did not materialize the -interface binding' >&2
	exit 1
}
grep -Fq "set smartdns.policy1.routepolicy_bound_device='-interface eth0'" "$tmp/uci.log" || {
	printf '%s\n' 'managed binding was installed without the private ownership marker' >&2
	exit 1
}

out=$(TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-status --json)
version=$(printf '%s\n' "$out" | sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p')
[ -n "$version" ]

# $1=候选接口字段；$2/$3/$4=既有 interface/addition_arg/routepolicy_bound_device
policy1_candidate() {
	printf 'version\t%s\ninitialize\t0\n' "$version"
	printf 'server.policy1.enabled\t1\nserver.policy1.type\thttps\nserver.policy1.ip\thttps://dns.example/dns-query\nserver.policy1.port\t443\nserver.policy1.server_group\tpolicy\nserver.policy1.interface\t%s\n' "${1:-}"
}
policy1_save() {
	TEST_SMARTDNS_ROOTS=1 TEST_POLICY1_IFACE="${2:-}" TEST_POLICY1_ADDITION_ARG="${3:-}" TEST_POLICY1_BOUND="${4:-}" \
		TEST_UCI_LOG="$tmp/uci.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		"$CTL" smartdns-save --json
}
policy1_apply() {
	: >"$tmp/uci.log"
	TEST_SMARTDNS_ROOTS=1 TEST_POLICY1_IFACE="${1:-}" TEST_POLICY1_ADDITION_ARG="${2:-}" TEST_POLICY1_BOUND="${3:-}" \
		TEST_UCI_LOG="$tmp/uci.log" TEST_SMARTDNS_LOG="$tmp/smartdns.log" \
		PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		"$CTL" smartdns-apply --json
}
policy1_reject() {
	if policy1_candidate "$1" | policy1_save "$1" "$2" "$3" "$4" >"$tmp/reject.json" 2>"$tmp/reject.err"; then
		printf '%s\n' "binding request '$1' with state '$2|$3|$4' unexpectedly accepted" >&2
		exit 1
	fi
	grep -Fq '"ok":false' "$tmp/reject.json"
	grep -Fq "$5" "$tmp/reject.err"
}

# 重复应用：归属一致的受管绑定不重写（幂等）
policy1_candidate wan | policy1_save wan wan '-interface eth0' '-interface eth0' >"$tmp/save.json"
grep -Fq '"ok":true' "$tmp/save.json"
policy1_apply wan '-interface eth0' '-interface eth0' >"$tmp/apply.json"
grep -Fq '"ok":true' "$tmp/apply.json"
grep -Fq "set smartdns.policy1.interface='wan'" "$tmp/uci.log"
if grep -q 'addition_arg' "$tmp/uci.log" || grep -q 'routepolicy_bound_device' "$tmp/uci.log"; then
	printf '%s\n' 'an already matching managed binding was rewritten on repeated apply' >&2
	exit 1
fi

# 变更逻辑接口：归属一致的整段受管绑定替换为新设备
policy1_candidate lan | policy1_save lan wan '-interface eth0' '-interface eth0' >/dev/null
policy1_apply wan '-interface eth0' '-interface eth0' >/dev/null
grep -Fq "set smartdns.policy1.addition_arg='-interface br-lan'" "$tmp/uci.log"
grep -Fq "set smartdns.policy1.routepolicy_bound_device='-interface br-lan'" "$tmp/uci.log"

# 变更且保留用户前缀：逐字节保留用户参数，仅替换受管后缀
policy1_candidate lan | policy1_save lan wan '-http-host api.example.com -interface eth0' '-http-host api.example.com -interface eth0' >/dev/null
policy1_apply wan '-http-host api.example.com -interface eth0' '-http-host api.example.com -interface eth0' >/dev/null
grep -Fq "set smartdns.policy1.addition_arg='-http-host api.example.com -interface br-lan'" "$tmp/uci.log"
grep -Fq "set smartdns.policy1.routepolicy_bound_device='-http-host api.example.com -interface br-lan'" "$tmp/uci.log"

# 纯用户参数：原样保留并追加受管绑定
policy1_candidate wan | policy1_save wan '' '-exclude-default-group' '' >/dev/null
policy1_apply '' '-exclude-default-group' '' >/dev/null
grep -Fq "set smartdns.policy1.addition_arg='-exclude-default-group -interface eth0'" "$tmp/uci.log"
grep -Fq "set smartdns.policy1.routepolicy_bound_device='-exclude-default-group -interface eth0'" "$tmp/uci.log"

# 清空本应用安装的整段绑定：必须真正删除，不得暗中保留
policy1_candidate '' | policy1_save '' wan '-interface eth0' '-interface eth0' >"$tmp/clear.json"
grep -Fq '"ok":true' "$tmp/clear.json"
policy1_apply wan '-interface eth0' '-interface eth0' >/dev/null
grep -Fxq 'delete smartdns.policy1.interface' "$tmp/uci.log"
grep -Fxq 'delete smartdns.policy1.addition_arg' "$tmp/uci.log"
grep -Fxq 'delete smartdns.policy1.routepolicy_bound_device' "$tmp/uci.log"

# 清空时保留用户前缀：只删除受管后缀与归属标记
policy1_candidate '' | policy1_save '' wan '-http-host api.example.com -interface eth0' '-http-host api.example.com -interface eth0' >/dev/null
policy1_apply wan '-http-host api.example.com -interface eth0' '-http-host api.example.com -interface eth0' >/dev/null
grep -Fq "set smartdns.policy1.addition_arg='-http-host api.example.com'" "$tmp/uci.log"
grep -Fxq 'delete smartdns.policy1.routepolicy_bound_device' "$tmp/uci.log"

# 手写同值但没有归属标记：一律视为用户所有，清空与重复设置都不改写、不认领
policy1_candidate '' | policy1_save '' '' '-interface eth0' '' >"$tmp/foreign-clear.json"
grep -Fq '"ok":true' "$tmp/foreign-clear.json"
policy1_apply '' '-interface eth0' '' >/dev/null
grep -Fxq 'delete smartdns.policy1.interface' "$tmp/uci.log"
if grep -q 'addition_arg' "$tmp/uci.log" || grep -q 'routepolicy_bound_device' "$tmp/uci.log"; then
	printf '%s\n' 'a handwritten same-value binding without the marker was deleted while clearing' >&2
	exit 1
fi
policy1_candidate wan | policy1_save wan '' '-interface eth0' '' >/dev/null
policy1_apply '' '-interface eth0' '' >/dev/null
if grep -q 'addition_arg' "$tmp/uci.log" || grep -q 'routepolicy_bound_device' "$tmp/uci.log"; then
	printf '%s\n' 'a handwritten same-value binding without the marker was claimed by a matching request' >&2
	exit 1
fi

# 无法归属且无法证明安全的既有内容：请求绑定时写前拒绝，且不落候选
policy1_reject wan '' '-exclude-default-group -interface eth9' '' '无法安全合并'
[ ! -e "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]
for unsafe_addition_arg in "can't merge" '-interface' '-interface=eth0' '--interface eth0' '-interface eth0 -interface eth1' 'foo"bar' 'abc #comment' "$(printf 'one\ntwo')"; do
	policy1_reject wan '' "$unsafe_addition_arg" '' '无法安全合并'
done
policy1_reject usbwan '' '' '' '无法解析为合法实际设备'
policy1_reject 'wan;reboot' '' '' '' '必须为空或合法逻辑接口名'

printf '%s\n' '192.168.1.10 nas nas.lan storage.lan' '2001:db8::10 nas6 nas6.lan' | \
	ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-write-local-hosts --json >"$tmp/hosts-write.json"
grep -Fq '"ok":true' "$tmp/hosts-write.json"
ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-read-local-hosts --json >"$tmp/hosts-read.json"
grep -Fq '192.168.1.10 nas nas.lan storage.lan' "$tmp/hosts-read.json"
grep -Fq '2001:db8::10 nas6 nas6.lan' "$tmp/hosts-read.json"
[ -s "$tmp/root/tmp/routepolicy/local-hosts-candidate.list" ]
if printf '%s\n' '192.168.1.10 duplicate' '192.168.1.11 duplicate' | \
	ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-write-local-hosts --json >/dev/null 2>&1; then
	printf '%s\n' 'conflicting local host name unexpectedly accepted' >&2
	exit 1
fi

printf '%s\n' '192.168.1.20 old-host' >"$tmp/root/etc/routepolicy/user.d/local-hosts.list"
out=$(TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-status --json)
version=$(printf '%s\n' "$out" | sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p')
{
	printf 'version\t%s\n' "$version"
	printf '%s\n' 'initialize	0' 'enabled	1' 'port	5353' 'serve_expired_reply_ttl	4' 'confirm_danger	1'
} | TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-save --json >/dev/null
if TEST_SMARTDNS_RELOAD_FAIL=1 TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" TEST_SMARTDNS_LOG="$tmp/smartdns.log" \
	PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-apply --json >/dev/null 2>&1; then
	printf '%s\n' 'SmartDNS apply unexpectedly succeeded after reload failure' >&2
	exit 1
fi
grep -Fxq '192.168.1.20 old-host' "$tmp/root/etc/routepolicy/user.d/local-hosts.list"
grep -Fxq import "$tmp/uci.log"
[ -s "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]
[ -s "$tmp/root/tmp/routepolicy/local-hosts-candidate.list" ]

# The policy switch and the 90 adapter switch both gate policy DNS generation.
for switches in 1:1 0:1 1:0 0:0; do
	TEST_POLICY_ENABLED=${switches%:*} TEST_ADAPTER_ENABLED=${switches#*:}
	export TEST_POLICY_ENABLED TEST_ADAPTER_ENABLED
	out=$(TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-status --json)
	version=$(printf '%s\n' "$out" | sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p')
	printf 'version\t%s\ninitialize\t0\nport\t6053\n' "$version" | TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-save --json >/dev/null
	: >"$tmp/uci.log"
	TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" TEST_SMARTDNS_LOG="$tmp/smartdns.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-apply --json >/dev/null
	if [ "$switches" = 1:1 ]; then
		grep -Fq "add_list smartdns.main.conf_files='/etc/smartdns/conf.d/90-routepolicy.conf'" "$tmp/uci.log"
	else
		if grep -Fq "add_list smartdns.main.conf_files='/etc/smartdns/conf.d/90-routepolicy.conf'" "$tmp/uci.log"; then exit 1; fi
		[ ! -e "$tmp/root/etc/smartdns/conf.d/90-routepolicy.conf" ]
	fi
done
unset TEST_POLICY_ENABLED TEST_ADAPTER_ENABLED

page_ctl() {
	TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" "$@" --json
}

# Both saves must consume the complete stream even when the prefix alone
# is valid. The final DNS field can end at EOF without a newline.
page_ctl smartdns-status >"$tmp/status.json"
version=$(sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p' "$tmp/status.json")
run="$tmp/root/tmp/routepolicy"
# Long forms contain many fields per upstream. A bad final field must
# still fail without replacing the candidate or advancing its revision.
long_id=$(printf 'Up_%061d' 1)
max_name=$(printf '!%0253d~' 1)
{
	printf 'version\t%s\ninitialize\t0\nauto_set_dnsmasq\t0\n' "$version"
	printf 'server.%s.server_group\tpolicy\n' "$long_id"
	printf 'server.@server[12].enabled\t0\n'
	awk -v name="$max_name" 'BEGIN {
		for (i=1; i<=250; i++)
			printf "server.s%d.enabled\t0\nserver.s%d.name\t%s\n", i, i, name
	}'
} >"$tmp/many-servers"
page_ctl smartdns-save <"$tmp/many-servers" >/dev/null
cmp "$tmp/many-servers" "$run/smartdns-candidate.tsv"
cp "$run/smartdns-edit.revision" "$tmp/before-tail"
reject_upstream_tail() {
	if { cat "$tmp/many-servers"; printf 'server.%s.name\t%s' "$1" "$2"; } |
		page_ctl smartdns-save >"$tmp/refused" 2>&1; then
		echo 'accepted invalid upstream at end of large form' >&2; exit 1
	fi
	grep -Fq "$3" "$tmp/refused"
	cmp "$tmp/many-servers" "$run/smartdns-candidate.tsv"
	cmp "$tmp/before-tail" "$run/smartdns-edit.revision"
}
for bad_id in '' "${long_id}x" 'bad-id' '@server[]' '@server[-1]' '@server[2x]' '@server[2]x'; do
	reject_upstream_tail "$bad_id" ok '上游段标识非法'
done
for bad_name in "${max_name}x" 'a b' "can't" 'a\b' '上游' "$(printf 'x\177')"; do
	reject_upstream_tail "$long_id" "$bad_name" '含非法字符'
done

# An empty value on a named field still means inherit, even at EOF.
printf 'version\t%s\ninitialize\t0\nport\t' "$version" | page_ctl smartdns-save >/dev/null
for verb in smartdns-save smartdns-write-local-hosts; do
	case "$verb" in
		smartdns-save)
			candidate="$run/smartdns-candidate.tsv"
			printf 'version\t%s\ninitialize\t0\nport\t6053\n' "$version" >"$tmp/prefix"
			printf 'cache_size\t88' >"$tmp/tail"
			printf 'cache_size\tinvalid' >"$tmp/invalid" ;;
		smartdns-write-local-hosts)
			candidate="$run/local-hosts-candidate.list"
			printf '192.0.2.31 head.test\n' >"$tmp/prefix"
			printf '192.0.2.32 tail.test\n' >"$tmp/tail"
			printf '192.0.2.32 head.test\n' >"$tmp/invalid" ;;
	esac
	cat "$tmp/prefix" "$tmp/tail" >"$tmp/complete"
	{ cat "$tmp/prefix"; sleep 1; cat "$tmp/tail"; } | page_ctl "$verb" >/dev/null
	cmp "$tmp/complete" "$candidate"
	page_ctl "$verb" <"$tmp/complete" >/dev/null
	cmp "$tmp/complete" "$candidate"
	cp "$run/smartdns-edit.revision" "$tmp/stream-revision"
	if { cat "$tmp/prefix"; sleep 1; cat "$tmp/invalid"; } | page_ctl "$verb" >"$tmp/refused" 2>&1; then
		echo "$verb accepted an invalid final record" >&2; exit 1
	fi
	grep -Fq '"ok":false' "$tmp/refused"
	if [ "$verb" = smartdns-save ]; then
		# A leading tab is an empty key, not an instruction to clear port.
		# The shell strips leading IFS whitespace while awk retains field 1.
		{ cat "$tmp/prefix"; printf '\tport'; } >"$tmp/empty-key"
		if page_ctl smartdns-save <"$tmp/empty-key" >"$tmp/refused" 2>&1; then
			echo 'accepted empty key at EOF' >&2; exit 1
		fi
		grep -Fq '"ok":false' "$tmp/refused"
		if { cat "$tmp/prefix"; sleep 1; printf '\tport\n'; } | page_ctl smartdns-save >"$tmp/refused" 2>&1; then
			echo 'accepted empty key in a delayed record' >&2; exit 1
		fi
		grep -Fq '"ok":false' "$tmp/refused"
	fi
	cmp "$tmp/complete" "$candidate"
	cmp "$tmp/stream-revision" "$run/smartdns-edit.revision"
done
TEST_UCI_LOG="$tmp/stream.uci" TEST_SMARTDNS_LOG="$tmp/stream.log" page_ctl smartdns-apply >/dev/null
grep -Fxq "set smartdns.main.cache_size='88'" "$tmp/stream.uci"
cmp "$tmp/complete" "$tmp/root/etc/routepolicy/user.d/local-hosts.list"

# Check the last record at the exact byte limit, including the leading
# comment. One extra byte must not erase the last valid candidate.
printf '192.0.2.33 limit.test\n' >"$tmp/limit-host"
remaining=$((262144 - 2 - $(wc -c <"$tmp/limit-host")))
{
	printf '#'
	head -c "$remaining" /dev/zero | tr '\000' x
	printf '\n'
	cat "$tmp/limit-host"
} >"$tmp/limit"
[ "$(wc -c <"$tmp/limit")" -eq 262144 ]
page_ctl smartdns-write-local-hosts <"$tmp/limit" >/dev/null
cmp "$tmp/limit-host" "$run/local-hosts-candidate.list"
printf '\n' >>"$tmp/limit"
for verb in smartdns-save smartdns-write-local-hosts; do
	if cat "$tmp/limit" | page_ctl "$verb" >"$tmp/refused" 2>&1; then exit 1; fi
	grep -Fq '超过 256 KiB' "$tmp/refused"
done
cmp "$tmp/limit-host" "$run/local-hosts-candidate.list"
page_ctl smartdns-discard >/dev/null

# Pass the actual status object through the page and back into the core, twice
# on either side of a discard. Use the emitted bytes as the complete request.
for round in 1 2; do
	page_ctl smartdns-status >"$tmp/status.json"
	node "$ROOT/tests/luci/smartdns-page-contract-test.js" --manifest-from-status <"$tmp/status.json" >"$tmp/page.tsv"
	page_ctl smartdns-save <"$tmp/page.tsv" >"$tmp/page-save.json"
	grep -Fq '"ok":true' "$tmp/page-save.json"
	cmp "$tmp/page.tsv" "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv"
	if [ "$round" = 1 ]; then cp "$tmp/page.tsv" "$tmp/old-page.tsv"; fi
	page_ctl smartdns-discard >/dev/null
done
if page_ctl smartdns-save <"$tmp/old-page.tsv" >"$tmp/stale.json"; then exit 1; fi
grep -Fq '版本令牌过期' "$tmp/stale.json"

# Invalid candidates are rejected by validate_candidate's own exit status (never a
# downstream consumer's): the CLI stderr keeps the full detail, the JSON detail is
# bounded to the first problems and nothing is published.
out=$(TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-status --json)
version=$(printf '%s\n' "$out" | sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p')
{
	printf 'version\t%s\ninitialize\t0\nenabled\t1\nport\t0\n' "$version"
	for i in 1 2 3 4 5 6 7 8 9 10 11 12; do printf 'bogus_key_%s\t1\n' "$i"; done
} | TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-save --json >"$tmp/invalid.json" 2>"$tmp/invalid.err" && {
	printf '%s\n' 'invalid candidate unexpectedly saved (validation status lost)' >&2
	exit 1
}
grep -Fq '"ok":false,"operation":"smartdns-save","error":"SmartDNS 候选校验失败：port 必须为空或在 1..65535；不支持的 SmartDNS 字段: bogus_key_1' "$tmp/invalid.json"
grep -Fq 'routepolicy: 不支持的 SmartDNS 字段: bogus_key_12' "$tmp/invalid.err"
grep -Fq 'bogus_key_7' "$tmp/invalid.json"
if grep -Fq 'bogus_key_8' "$tmp/invalid.json"; then printf '%s\n' 'JSON detail is not bounded' >&2; exit 1; fi
[ ! -e "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]
[ -z "$(ls "$tmp/root/tmp/routepolicy"/smartdns-validate.*.detail 2>/dev/null)" ]

# The same core runs behind the LuCI bridge: two unlinked mkstemp files under /tmp
# and an `inputFD<TAB>replyFD` line on stdin, exactly what lifecycle.uc sends.
# $1 = routepolicyctl verb, $2 = manifest; reply lands in $tmp/bridge.reply.
bridge() {
	bridge_in=$(mktemp /tmp/routepolicy-lifecycle.XXXXXX) || return 1
	bridge_out=$(mktemp /tmp/routepolicy-lifecycle.XXXXXX) || return 1
	printf '%s\n' "$2" >"$bridge_in"
	exec 7<"$bridge_in" 8<>"$bridge_out"
	rm -f "$bridge_in" "$bridge_out"
	printf '7\t8\n' | TEST_SMARTDNS_ROOTS=1 TEST_UCI_LOG="$tmp/uci.log" TEST_SMARTDNS_LOG="$tmp/smartdns.log" PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
		"$CTL" "$1" --json >"$tmp/bridge.stdout" 2>"$tmp/bridge.err"
	bridge_rc=$?
	cat "/proc/$$/fd/8" >"$tmp/bridge.reply"
	exec 7<&- 8>&-
	return "$bridge_rc"
}
revision_from() { sed -n 's/.*"revision":"\([0-9a-f]\{32\}\)".*/\1/p' "$1"; }
page_ctl smartdns-status >"$tmp/status.json"
version=$(sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p' "$tmp/status.json")
session_a=$(revision_from "$tmp/status.json")
if bridge web-smartdns-save "$(printf '%s\nversion\t%s\ninitialize\t0\nport\t70000\n' "$session_a" "$version")"; then
	printf '%s\n' 'bridge accepted an invalid SmartDNS candidate' >&2
	exit 1
fi
grep -Fq '"ok":false,"operation":"smartdns-save","error":"SmartDNS 候选校验失败：port 必须为空或在 1..65535' "$tmp/bridge.reply"
[ ! -s "$tmp/bridge.stdout" ]
[ ! -e "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]
bridge web-smartdns-save "$(printf '%s\nversion\t%s\ninitialize\t0\nenabled\t1\nport\t5353\n' "$session_a" "$version")" || {
	printf '%s\n' 'bridge rejected a valid SmartDNS candidate' >&2; cat "$tmp/bridge.reply" >&2; exit 1; }
grep -Fq '"ok":true,"operation":"smartdns-save"' "$tmp/bridge.reply"
[ "$(sed -n 's/^port\t//p' "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv")" = 5353 ]
[ "$(stat -c %a "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv")" = 600 ]
dns_a=$(revision_from "$tmp/bridge.reply")
[ -n "$dns_a" ] && [ "$dns_a" != "$session_a" ]
if bridge web-smartdns-write-local-hosts "$(printf '%s\n999.1.1.1 bad\n' "$dns_a")"; then
	printf '%s\n' 'bridge accepted an invalid local hosts candidate' >&2
	exit 1
fi
grep -Fq '"ok":false,"operation":"smartdns-write-local-hosts"' "$tmp/bridge.reply"
bridge web-smartdns-write-local-hosts "$(printf '%s\n192.0.2.5 printer.lan\n' "$dns_a")" || { cat "$tmp/bridge.reply" >&2; exit 1; }
grep -Fq '"ok":true,"operation":"smartdns-write-local-hosts"' "$tmp/bridge.reply"
pair_a=$(revision_from "$tmp/bridge.reply")
[ -n "$pair_a" ] && [ "$pair_a" != "$dns_a" ]
bridge web-smartdns-validate "$pair_a"
grep -Fq '"port":"5353"' "$tmp/bridge.reply"
[ "$(revision_from "$tmp/bridge.reply")" = "$pair_a" ]

# B replaces the pair between A's preview and confirmation. No stale operation
# can write, validate, apply or discard B's candidate.
page_ctl smartdns-status >"$tmp/status.json"
[ "$(revision_from "$tmp/status.json")" = "$pair_a" ]
bridge web-smartdns-save "$(printf '%s\nversion\t%s\ninitialize\t0\nenabled\t1\nport\t5354\n' "$pair_a" "$version")"
dns_b=$(revision_from "$tmp/bridge.reply")
for verb in validate apply; do
	if bridge "web-smartdns-$verb" "$dns_b"; then exit 1; fi
	grep -Fq '尚未完整保存' "$tmp/bridge.reply"
done
if bridge web-smartdns-write-local-hosts "$(printf '%s\n192.0.2.7 stale.lan\n' "$dns_a")"; then exit 1; fi
grep -Fq '候选已变化' "$tmp/bridge.reply"
bridge web-smartdns-write-local-hosts "$(printf '%s\n192.0.2.6 latest.lan\n' "$dns_b")"
pair_b=$(revision_from "$tmp/bridge.reply")
: >"$tmp/uci.log"
for verb in validate apply discard; do
	if bridge "web-smartdns-$verb" "$pair_a"; then exit 1; fi
	grep -Fq '候选已变化' "$tmp/bridge.reply"
	if grep -Fq '"retry_revision"' "$tmp/bridge.reply"; then exit 1; fi
done
[ ! -s "$tmp/uci.log" ]
grep -Fxq '192.0.2.6 latest.lan' "$tmp/root/tmp/routepolicy/local-hosts-candidate.list"
bridge web-smartdns-validate "$pair_b"
grep -Fq '"port":"5354"' "$tmp/bridge.reply"

# Fail only the candidate operation; preserve the previous successful save.
mkdir "$tmp/fault-bin"
# Fail opening the normalized output after the original input has been written.
real_mktemp=$(command -v mktemp)
cat >"$tmp/fault-bin/mktemp" <<'EOF'
#!/bin/sh
case "$1" in */local-hosts-normalized.*) printf '%s\n' "$TEST_BAD_OUTPUT"; exit 0 ;; esac
exec "$TEST_REAL_MKTEMP" "$@"
EOF
chmod +x "$tmp/fault-bin/mktemp"
mkdir "$tmp/bad-output"
# /dev/full opens successfully but fails the first write. Only the private
# test symlink is returned to the product for cleanup.
ln -s /dev/full "$tmp/full-output"
for invalid_output in "$tmp/bad-output" "$tmp/full-output"; do
	if printf '%s\n' '192.0.2.7 valid.lan' | TEST_BAD_OUTPUT="$invalid_output" TEST_REAL_MKTEMP="$real_mktemp" TEST_SMARTDNS_ROOTS=1 PATH="$tmp/fault-bin:$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-write-local-hosts --json >"$tmp/normalize-failure.json" 2>/dev/null; then exit 1; fi
	grep -Fq '"stage":"write"' "$tmp/normalize-failure.json"
	grep -Fxq '192.0.2.6 latest.lan' "$tmp/root/tmp/routepolicy/local-hosts-candidate.list"
done
rm "$tmp/fault-bin/mktemp"
retry_from() { sed -n 's/.*"retry_revision":"\([0-9a-f]\{32\}\)".*/\1/p' "$1"; }
real_mv=$(command -v mv)
cat >"$tmp/fault-bin/mv" <<'EOF'
#!/bin/sh
case "$3" in
	*/smartdns-edit.revision)
		if [ "$(awk '{ print $2 }' "$2")" = "$FAIL_COMMIT_PHASE" ]; then
			cat "$FAULT_CANDIDATE" >"$FAULT_WITNESS" || exit 2
			exit 1
		fi ;;
esac
exec "$FAULT_REAL_MV" "$@"
EOF
chmod +x "$tmp/fault-bin/mv"
dns_file="$tmp/root/tmp/routepolicy/smartdns-candidate.tsv"
hosts_file="$tmp/root/tmp/routepolicy/local-hosts-candidate.list"
dns_payload=$(printf 'version\t%s\ninitialize\t0\nenabled\t1\nport\t5355\n' "$version")
hosts_payload='192.0.2.8 retry.lan'
cp "$dns_file" "$tmp/prior-dns"
cp "$hosts_file" "$tmp/prior-hosts"

if PATH="$tmp/fault-bin:$PATH" FAULT_REAL_MV="$real_mv" FAIL_COMMIT_PHASE=dns \
	FAULT_CANDIDATE="$dns_file" FAULT_WITNESS="$tmp/committed-before-fault" \
	bridge web-smartdns-save "$(printf '%s\n%s' "$pair_b" "$dns_payload")"; then exit 1; fi
grep -Fxq "$(printf 'port\t5355')" "$tmp/committed-before-fault"
grep -Fq '"stage":"rename"' "$tmp/bridge.reply"
grep -Fq '原候选未改变' "$tmp/bridge.reply"
cmp "$dns_file" "$tmp/prior-dns"
cmp "$hosts_file" "$tmp/prior-hosts"
retry_dns=$(retry_from "$tmp/bridge.reply")
[ -n "$retry_dns" ] && [ "$retry_dns" != "$pair_b" ]
if bridge web-smartdns-apply "$retry_dns"; then exit 1; fi
bridge web-smartdns-save "$(printf '%s\n%s' "$retry_dns" "$dns_payload")"
dns_revision=$(revision_from "$tmp/bridge.reply")

if PATH="$tmp/fault-bin:$PATH" FAULT_REAL_MV="$real_mv" FAIL_COMMIT_PHASE=ready \
	FAULT_CANDIDATE="$hosts_file" FAULT_WITNESS="$tmp/committed-before-fault" \
	bridge web-smartdns-write-local-hosts "$(printf '%s\n%s' "$dns_revision" "$hosts_payload")"; then exit 1; fi
grep -Fxq "$hosts_payload" "$tmp/committed-before-fault"
grep -Fq '"stage":"rename"' "$tmp/bridge.reply"
grep -Fq '原候选未改变' "$tmp/bridge.reply"
cmp "$hosts_file" "$tmp/prior-hosts"
grep -Fxq "$(printf 'port\t5355')" "$dns_file"
retry_hosts=$(retry_from "$tmp/bridge.reply")
[ -n "$retry_hosts" ] && [ "$retry_hosts" != "$dns_revision" ]
if bridge web-smartdns-validate "$retry_hosts"; then exit 1; fi
for verb in smartdns-validate smartdns-apply; do
	if page_ctl "$verb" >"$tmp/legacy-pending.json"; then exit 1; fi
	grep -Fq '候选发布未完成' "$tmp/legacy-pending.json"
done
bridge web-smartdns-save "$(printf '%s\n%s' "$retry_hosts" "$dns_payload")"
dns_revision=$(revision_from "$tmp/bridge.reply")
bridge web-smartdns-write-local-hosts "$(printf '%s\n%s' "$dns_revision" "$hosts_payload")"
latest_pair=$(revision_from "$tmp/bridge.reply")
bridge web-smartdns-validate "$latest_pair"
grep -Fq '"port":"5355"' "$tmp/bridge.reply"
grep -Fxq "$hosts_payload" "$hosts_file"
rm "$tmp/fault-bin/mv"

for tool in mktemp dd chmod mv; do
	real=$(command -v "$tool")
	printf '%s\n' '#!/bin/sh' 'case "$*" in *smartdns-candidate.*|*local-hosts-*) exit 1 ;; esac' "exec \"$real\" \"\$@\"" >"$tmp/fault-bin/$tool.stub"
	chmod +x "$tmp/fault-bin/$tool.stub"
done
for tool in chmod mv; do
	ln -s "$tmp/fault-bin/$tool.stub" "$tmp/fault-bin/$tool"
	if PATH="$tmp/fault-bin:$PATH" bridge web-smartdns-save "$(printf '%s\n%s' "$latest_pair" "$dns_payload")"; then exit 1; fi
	grep -Fq "\"stage\":\"$( [ "$tool" = chmod ] && printf chmod || printf rename )\"" "$tmp/bridge.reply"
	if [ "$tool" = mv ]; then
		latest_pair=$(retry_from "$tmp/bridge.reply")
		[ -n "$latest_pair" ]
	fi
	rm "$tmp/fault-bin/$tool"
	bridge web-smartdns-save "$(printf '%s\n%s' "$latest_pair" "$dns_payload")"
	dns_revision=$(revision_from "$tmp/bridge.reply")
	bridge web-smartdns-write-local-hosts "$(printf '%s\n%s' "$dns_revision" "$hosts_payload")"
	latest_pair=$(revision_from "$tmp/bridge.reply")
done
for verb in smartdns-save smartdns-write-local-hosts; do
	case "$verb" in
		smartdns-save) name=smartdns-candidate.tsv; payload=$(printf 'version\t%s\ninitialize\t0\nport\t5336\n' "$version") ;;
		smartdns-write-local-hosts) name=local-hosts-candidate.list; payload='192.0.2.8 alternate.lan' ;;
	esac
	candidate="$tmp/root/tmp/routepolicy/$name"
	cp "$candidate" "$tmp/prior"
	for pair in mktemp:create dd:write chmod:chmod mv:rename; do
		tool=${pair%:*}; stage=${pair#*:}
		ln -s "$tmp/fault-bin/$tool.stub" "$tmp/fault-bin/$tool"
		if printf '%s\n' "$payload" | TEST_SMARTDNS_ROOTS=1 PATH="$tmp/fault-bin:$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" "$verb" --json >"$tmp/fault.json"; then exit 1; fi
		grep -Fq "\"ok\":false,\"operation\":\"$verb\",\"stage\":\"$stage\"" "$tmp/fault.json"
		cmp "$candidate" "$tmp/prior"
		rm "$tmp/fault-bin/$tool"
	done
done

# Simulate an unlink failure after DNS has already been removed. The same
# browser can finish the discard, but the leftover hosts are fenced off.
page_ctl smartdns-status >"$tmp/status.json"
latest_pair=$(revision_from "$tmp/status.json")
real_rm=$(command -v rm)
cat >"$tmp/fault-bin/rm" <<'EOF'
#!/bin/sh
case "${2:-}:${3:-}" in
	*/smartdns-candidate.tsv:*/local-hosts-candidate.list)
		"$FAULT_REAL_RM" -f "$2"
		exit 1 ;;
esac
exec "$FAULT_REAL_RM" "$@"
EOF
chmod +x "$tmp/fault-bin/rm"
if FAULT_REAL_RM="$real_rm" PATH="$tmp/fault-bin:$PATH" bridge web-smartdns-discard "$latest_pair"; then exit 1; fi
grep -Fq '丢弃 SmartDNS 候选失败' "$tmp/bridge.reply"
discard_retry=$(retry_from "$tmp/bridge.reply")
[ -n "$discard_retry" ] && [ "$discard_retry" != "$latest_pair" ]
[ ! -e "$dns_file" ] && [ -s "$hosts_file" ]
rm "$tmp/fault-bin/rm"
if bridge web-smartdns-discard "$latest_pair"; then exit 1; fi
if grep -Fq '"retry_revision"' "$tmp/bridge.reply"; then exit 1; fi
if page_ctl smartdns-apply >"$tmp/discard-pending.json"; then exit 1; fi
grep -Fq '候选发布未完成' "$tmp/discard-pending.json"
bridge web-smartdns-discard "$discard_retry"
grep -Fq '"ok":true' "$tmp/bridge.reply"
[ ! -e "$dns_file" ] && [ ! -e "$hosts_file" ]

# A failed 90 fragment render aborts apply before any UCI command or managed
# file is touched; the candidate stays for a retry. (A directory at the
# converter's output path fails with EISDIR even for root.)
page_ctl smartdns-status >"$tmp/status.json"
version=$(sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p' "$tmp/status.json")
dns_payload=$(printf 'version\t%s\ninitialize\t0\nenabled\t1\nport\t5355\n' "$version")
latest_pair=$(revision_from "$tmp/status.json")
bridge web-smartdns-save "$(printf '%s\n%s' "$latest_pair" "$dns_payload")"
dns_revision=$(revision_from "$tmp/bridge.reply")
bridge web-smartdns-write-local-hosts "$(printf '%s\n%s' "$dns_revision" "$hosts_payload")"
latest_pair=$(revision_from "$tmp/bridge.reply")
bridge web-smartdns-validate "$latest_pair"
rm -f "$tmp/root/etc/smartdns/conf.d/90-routepolicy.conf" "$tmp/root/etc/smartdns/conf.d/91-routepolicy-smartdns-extra.conf"
for bad_target in domain-policy.list.new domain-default.list; do
	target="$tmp/root/tmp/routepolicy/lists/$bad_target"
	if [ -f "$target" ]; then mv "$target" "$tmp/saved-render-target"; fi
	mkdir "$tmp/root/tmp/routepolicy/lists/$bad_target"
	: >"$tmp/uci.log"
	if bridge web-smartdns-apply "$latest_pair"; then
		printf '%s\n' 'apply unexpectedly survived a failed 90 fragment render' >&2
		exit 1
	fi
	grep -Fq '"ok":false,"operation":"smartdns-apply","error":"生成 90 片段失败"' "$tmp/bridge.reply"
	if grep -Fq '"retry_revision"' "$tmp/bridge.reply"; then exit 1; fi
	[ ! -e "$tmp/root/etc/smartdns/conf.d/90-routepolicy.conf" ]
	[ ! -e "$tmp/root/etc/smartdns/conf.d/91-routepolicy-smartdns-extra.conf" ]
	[ -s "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]
	[ ! -s "$tmp/uci.log" ]
	rmdir "$tmp/root/tmp/routepolicy/lists/$bad_target"
	bridge web-smartdns-validate "$latest_pair"
	if [ -f "$tmp/saved-render-target" ]; then mv "$tmp/saved-render-target" "$target"; fi
done

# A write-side failure retires the confirmed revision. A verified rollback
# gives the same page a replacement revision for saving the same pair again.
cp "$dns_file" "$tmp/confirmed-dns"
cp "$hosts_file" "$tmp/confirmed-hosts"
if TEST_SMARTDNS_BATCH_FAIL=1 bridge web-smartdns-apply "$latest_pair"; then exit 1; fi
grep -Fq '已恢复应用前配置与自有文件' "$tmp/bridge.reply"
grep -Fxq import "$tmp/uci.log"
apply_retry=$(retry_from "$tmp/bridge.reply")
[ -n "$apply_retry" ] && [ "$apply_retry" != "$latest_pair" ]
cmp "$dns_file" "$tmp/confirmed-dns"
cmp "$hosts_file" "$tmp/confirmed-hosts"
if bridge web-smartdns-apply "$latest_pair"; then exit 1; fi
if grep -Fq '"retry_revision"' "$tmp/bridge.reply"; then exit 1; fi
bridge web-smartdns-save "$(printf '%s\n%s' "$apply_retry" "$dns_payload")"
dns_revision=$(revision_from "$tmp/bridge.reply")
bridge web-smartdns-write-local-hosts "$(printf '%s\n%s' "$dns_revision" "$hosts_payload")"
latest_pair=$(revision_from "$tmp/bridge.reply")
bridge web-smartdns-validate "$latest_pair"
bridge web-smartdns-apply "$latest_pair"
grep -Fq '"ok":true' "$tmp/bridge.reply"
[ -s "$tmp/root/etc/smartdns/conf.d/90-routepolicy.conf" ]
[ ! -e "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]
TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-discard --json >/dev/null

# If publishing the version fails after replacing the baseline, the old token
# must not authorize a save against the new, externally changed export.
page_ctl smartdns-status >"$tmp/status.json"
version=$(sed -n 's/.*"version":"\([0-9][0-9]*\)".*/\1/p' "$tmp/status.json")
real_mv=$(command -v mv)
printf '%s\n' '#!/bin/sh' 'case "$*" in *smartdns-baseline.version) exit 1 ;; esac' \
	"exec \"$real_mv\" \"\$@\"" >"$tmp/fault-bin/mv"
chmod +x "$tmp/fault-bin/mv"
if TEST_SMARTDNS_EXPORT_PORT=5354 TEST_SMARTDNS_ROOTS=1 PATH="$tmp/fault-bin:$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" smartdns-status --json >"$tmp/baseline-failure.json"; then exit 1; fi
grep -Fq '无法发布 SmartDNS 基线版本' "$tmp/baseline-failure.json"
grep -Fq "option port '5354'" "$tmp/root/etc/routepolicy/state/smartdns-baseline.uci"
rm "$tmp/fault-bin/mv"
if printf 'version\t%s\ninitialize\t0\nport\t5353\n' "$version" |
	TEST_SMARTDNS_EXPORT_PORT=5354 page_ctl smartdns-save >"$tmp/baseline-stale.json"; then exit 1; fi
grep -Fq '版本令牌过期' "$tmp/baseline-stale.json"
[ ! -e "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]

# A descriptor that is not an unlinked /tmp/routepolicy-lifecycle file is refused.
exec 7<"$tmp/invalid.json" 8<>"$tmp/bridge.reply"
if printf '7\t8\n' | TEST_SMARTDNS_ROOTS=1 PATH="$tmp/bin:$PATH" ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" \
	"$CTL" web-smartdns-save --json >"$tmp/bridge.stdout" 2>&1; then
	printf '%s\n' 'bridge accepted a non-anonymous request channel' >&2
	exit 1
fi
exec 7<&- 8>&-
grep -Fq '匿名' "$tmp/bridge.stdout"
[ ! -e "$tmp/root/tmp/routepolicy/smartdns-candidate.tsv" ]

# Initialization's persistent lock and pending phase exclude independent writes.
mkdir -p "$tmp/root/etc/routepolicy/state/init-transaction/current"
for phase in prepared applying pending rolling_back conflict confirming; do
	printf '%s\n' "$phase" >"$tmp/root/etc/routepolicy/state/init-transaction/current/phase"
	if printf 'version\t1\ninitialize\t1\n' | ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-save --json >"$tmp/locked.json"; then exit 1; fi
	grep -Fq '初始化事务' "$tmp/locked.json"
done
printf confirmed >"$tmp/root/etc/routepolicy/state/init-transaction/current/phase"
: >"$tmp/root/etc/routepolicy/state/init-transaction/current/dns-boot-pending"
if printf 'version\t1\ninitialize\t1\n' | ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-save --json >"$tmp/locked.json"; then exit 1; fi
grep -Fq '初始化事务' "$tmp/locked.json"
rm "$tmp/root/etc/routepolicy/state/init-transaction/current/dns-boot-pending"
token=11111111111111111111111111111111
record="$tmp/root/etc/routepolicy/state/init-transaction/confirmed-$token"
mkdir "$record"; printf '%s\n' "$token" >"$record/token"
printf confirmed >"$record/phase"; : >"$record/dns-boot-pending"
printf '%s\n' "$token" >"$tmp/root/etc/routepolicy/state/init-transaction/active"
if printf 'version\t1\ninitialize\t1\n' | ROUTEPOLICY_ROOT="$tmp/root" ROUTEPOLICY_LIBEXEC="$LIBEXEC" "$CTL" smartdns-save --json >"$tmp/locked.json"; then exit 1; fi
grep -Fq '初始化事务' "$tmp/locked.json"
printf '%s\n' 'SmartDNS management tests: passed'
