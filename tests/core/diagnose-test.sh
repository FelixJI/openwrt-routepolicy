#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export ROUTEPOLICY_ROOT="$tmp" ROUTEPOLICY_OUTPUT=json STUBS="$root/tests/core/stubs"
mkdir -p "$tmp/bin" "$tmp/var/etc/smartdns" "$tmp/proc"
printf '123.40 56.78\n' >"$tmp/proc/uptime"
mkdir -p "$tmp/tmp/routepolicy/active"
printf 'one.example\ntwo.example\n' >"$tmp/tmp/routepolicy/active/domain-policy.list"
: >"$tmp/tmp/routepolicy/active/domain-default.list"
export PATH="$tmp/bin:$STUBS:$PATH"
cat >"$tmp/bin/uci" <<'EOF'
#!/bin/sh
case "$*" in
 '-q show firewall') printf 'firewall.@zone[0]=zone\nfirewall.rp_init_policy_nat=nat\n' ;;
 '-q get firewall.@zone[0].network') echo usbwan ;;
 '-q get firewall.@zone[0].name'|'-q get firewall.rp_init_policy_nat.src') echo wan ;;
 '-q get firewall.rp_init_policy_nat.target') echo MASQUERADE ;;
 '-q get firewall.rp_init_policy_nat.src_ip') echo 192.0.2.0/24 ;;
 *) exec "$STUBS/uci" "$@" ;;
esac
EOF
cat >"$tmp/bin/nft" <<'EOF'
#!/bin/sh
case "$*" in
 'list chain inet fw4 srcnat') echo 'oifname "br-test" jump srcnat_wan comment "!fw4: test"' ;;
 'list chain inet fw4 srcnat_wan') echo "ip saddr ${SRC:-192.0.2.0/24} counter packets 3 bytes 120 masquerade comment \"private-token\"" ;;
 *) exec "$STUBS/nft" "$@" ;;
esac
EOF
cat >"$tmp/bin/netstat" <<'EOF'
#!/bin/sh
echo 'tcp 0 0 0.0.0.0:53 0.0.0.0:* LISTEN 1/smartdns'
echo 'udp 0 0 192.0.2.1:53 0.0.0.0:* 1/smartdns'
EOF
cat >"$tmp/bin/apk" <<'EOF'
#!/bin/sh
if [ "$*" = 'info -a routepolicy' ]; then echo 'routepolicy-0.3.1-r1 description:'; else exec "$STUBS/apk" "$@"; fi
EOF
chmod +x "$tmp/bin/"*
cat >"$tmp/var/etc/smartdns/smartdns.conf" <<'EOF'
conf-file /etc/smartdns/conf.d/91-routepolicy-smartdns-extra.conf
server 192.0.2.55 -group rp_init_default
server 192.0.2.88 -group policy -exclude-default-group
EOF
mkdir -p "$tmp/etc/smartdns/conf.d"
cat >"$tmp/etc/smartdns/conf.d/91-routepolicy-smartdns-extra.conf" <<'EOF'
server-tcp 127.0.0.1:1 -interface lo
nameserver rp_doh
server-https https://dns.alidns.com/dns-query?private-token -group rp_doh
server-https https://doh.pub/dns-query -group rp_doh
EOF
diagnose() {
	sh "$root/routepolicy/files/usr/libexec/routepolicy/diagnose" >"$tmp/report" || [ "$?" = 1 ]
}
# Distinguish an unavailable committed view from missing counters in
# an otherwise readable view. The UCI stub supplies the configured fields.
diagnose
grep -Fq '运行状态不可用' "$tmp/report"
mkdir -p "$tmp/etc/config"
: >"$tmp/etc/config/routepolicy"
mkdir "$tmp/tmp/routepolicy/restore.previous"
diagnose
node - "$tmp/report" <<'EOF'
const assert = require('assert');
const raw = require('fs').readFileSync(process.argv[2], 'utf8');
assert(!/private-token|192\.0\.2\.|https:\/\//.test(raw));
const checks = JSON.parse(raw).checks;
const check = name => checks.find(c => c.name === name);
assert.strictEqual(check('restore-candidate').status, 'warn');
assert(check('restore-candidate').detail.includes('restore.previous'));
assert(check('environment').detail.includes('routepolicy=0.3.1-r1'));
assert(check('environment').detail.includes('UTC，设备运行秒数=123'));
assert.equal(check('firewall-nat').status, 'pass');
assert(check('firewall-nat').detail.includes('配置=独立按源'));
assert.equal(check('firewall-nat-default').status, 'warn');
assert.equal(check('dns-local').status, 'pass');
assert.equal(check('dns-upstreams').status, 'pass');
assert(check('dns-upstreams').detail.includes('默认=2 策略=1 DoH=2（阿里=1 腾讯=1）'));
assert.equal(check('traffic').status, 'warn');
assert(check('traffic').detail.includes('标记出站=未知'));
assert(check('active-domains').detail.includes('策略域名=2 默认域名=0'));
assert(!raw.includes('one.example'));
assert.equal(check('icmp-redirect').status, 'warn');
EOF
SRC=198.51.100.0/24 diagnose
grep -Fq '"name":"firewall-nat","status":"warn"' "$tmp/report"
