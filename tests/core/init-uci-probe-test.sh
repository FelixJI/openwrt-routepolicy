#!/bin/sh
# Run on Linux with the x86_64 SDK's extracted target root and built uci-probe.
# All /etc/config and /tmp/.uci paths below the heredoc are private to the chroot.
set -eu
target=${TEST_UCI_SDK_ROOT:?set TEST_UCI_SDK_ROOT to the extracted target root}
binary=${1:?pass the SDK-built uci-probe binary}
lib=$(CDPATH='' cd -- "$(dirname "$0")/../../routepolicy/files/usr/libexec/routepolicy" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/routepolicy-uci-probe.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/dev" "$tmp/bin" "$tmp/sbin" "$tmp/etc/config" "$tmp/tmp/.uci" "$tmp/var/run/uci" "$tmp/var/run/rpcd"
: >"$tmp/dev/null"
cp -a "$target/lib" "$tmp/lib"
cp "$target/bin/busybox" "$tmp/bin/"
ln -s busybox "$tmp/bin/find"
cp "$target/sbin/uci" "$tmp/sbin/"
cp "$binary" "$tmp/bin/uci-probe"
cp "$lib/common" "$lib/init-dns" "$tmp/bin/"
sed '/^operation=/,$d' "$lib/init-transaction" >"$tmp/bin/functions"
sed -n '/^get()/p; /^sections()/p; /^own_section()/,/^}/p; /^own_firewall_sections()/,/^}/p; /^zone_for_cli()/,/^}/p; /^zone_for()/,/^}/p; /^check_forward_rule()/,/^}/p; /^check_forward_rules()/,/^}/p' "$lib/init-topology" >"$tmp/bin/forward"
unshare -Urn chroot "$tmp" /bin/busybox ash -eu <<'CHECK'
export PATH=/bin:/sbin ROUTEPOLICY_LIBEXEC=/bin
. /bin/functions
operation=apply
set -- $PACKAGES
[ "$#" -eq 5 ]
baseline() {
	pending=$(for pkg do uci -q changes "$pkg" || exit 1; done) || return 1
	[ -z "$pending" ]
}
expect() {
	local label=$1 expected=$2 old=0 actual=0 result=0
	shift 2
	baseline "$@" || old=1
	uci-probe clean "$@" || actual=1
	no_pending || result=1
	[ "$actual:$old:$result" = "$expected:$expected:$expected" ] ||
		{ echo "$label CLI=$old helper=$actual transaction=$result expected=$expected"; exit 1; }
}
for p in "$@" unrelated; do
	printf "config main 'settings'\n\toption value 'baseline'\n\tlist order 'left'\n\tlist order 'right'\n" >"/etc/config/$p"
done
uci set unrelated.settings.value=outside
expect unrelated 0 "$@"
for p do
	uci set "$p.settings.value=staged"
	busybox cp "/tmp/.uci/$p" /tmp/before
	expect "$p-set" 1 "$@"
	busybox cmp /tmp/before "/tmp/.uci/$p"
	uci revert "$p"
	expect "$p-revert" 0 "$@"
	uci add_list "$p.settings.order=third"
	expect "$p-list" 1 "$@"
	uci revert "$p"
	uci delete "$p.settings.value"
	expect "$p-delete" 1 "$@"
	uci revert "$p"
	busybox mv "/etc/config/$p" "/etc/config/$p.hold"
	expect "$p-missing" 1 "$@"
	printf 'bad syntax\n' >"/etc/config/$p"
	expect "$p-malformed" 1 "$@"
	busybox mv "/etc/config/$p.hold" "/etc/config/$p"
	expect "$p-repaired" 0 "$@"
done
printf 'bad syntax\n' >/var/run/uci/firewall
expect override 1 "$@"
busybox rm /var/run/uci/firewall
expect intact 0 "$@"
[ "$(uci get unrelated.settings.value)" = outside ]
busybox mkdir /var/run/rpcd/snapshot-files
if no_pending; then echo 'rpcd snapshot ignored'; exit 1; fi
busybox rmdir /var/run/rpcd/snapshot-files
no_pending
# The alternate root selects the shell projection without changing the WAL.
# Read the very same alias through both paths on every assertion.
WAL=/journal
busybox mkdir -p "$WAL/config" "$WAL/read-delta"
printf '%032d\n' 1 >"$WAL/token"
busybox ln -s /etc/config/network "$WAL/config/rp_$(busybox cat "$WAL/token")_network"
busybox ln -s busybox /bin/awk
busybox ln -s busybox /bin/cat
busybox mkdir -p "$WAL/delta"
testcase() {
	local key="$1" expected="$2" view observed rc
	for view in /alternate ''; do
		rc=0
		RP_ROOT="$view" read_current "$key" || rc=$?
		case "$rc" in
			0) observed="$FIELD_TYPE:$FIELD_VALUE" ;;
			1) observed='missing' ;;
			2) observed='error' ;;
			*) exit 9 ;;
		esac
		if [ "$observed" != "$expected" ]; then
			echo "mismatch root=$view $key expected=${expected%%:*} got=${observed%%:*}"
			exit 4
		fi
	done
	n=$((n+1))
}
n=0
cat > /etc/config/network <<'EOF'
config interface 'test'
	option value '001'
	list one 'one element'
	list order 'b'
	list order 'a'
	list mixed 'bad|part'
	option literal 'this'\''s a "quote"'
	option mult 'first
second'
	option bad 'a|b'
	option extra 'café'
config device
	option name 'sample'
config device 'named'
	option name 'other'
EOF
testcase network.test scalar:interface
testcase network.test.absent missing
testcase network.missing missing
testcase network.test.value scalar:001
testcase network.test.one 'list:one element'
testcase network.test.order 'list:b|a'
testcase network.test.mixed error
testcase network.test.literal 'scalar:this'\''s a "quote"'
testcase network.test.mult error
testcase network.test.bad error
testcase network.test.extra error
testcase 'network.@device[0].name' scalar:sample
testcase 'network.@device[1].name' scalar:other
testcase network.named.name scalar:other
testcase 'network.@device[2].name' missing
hidden=$(uci -X show network | busybox sed -n 's/^network\.\(cfg[a-z0-9]*\)=device$/\1/p')
[ -n "$hidden" ]
testcase "network.$hidden.name" missing
uci set network.test.value=unrelated
testcase network.test.value scalar:001
uci_alias network.test.value
alias="$namespace_argument"
uci -c "$WAL/config" -t "$WAL/read-delta" set "$alias=read_delta"
testcase network.test.value scalar:read_delta
uci -c "$WAL/config" -t "$WAL/read-delta" revert "${alias%%.*}"
testcase network.test.value scalar:001
cat >/var/run/uci/"${alias%%.*}" <<'EOF'
config interface 'test'
	option value 'override'
EOF
testcase network.test.value scalar:override
echo 'bad syntax' >/var/run/uci/"${alias%%.*}"
testcase network.test.value error
busybox rm /var/run/uci/"${alias%%.*}"
testcase network.test.value scalar:001
busybox mv /etc/config/network /etc/config/temp
testcase network.test.value error
echo 'bad syntax' >/etc/config/network
testcase network.test.unknown error
busybox mv /etc/config/temp /etc/config/network
testcase network.test.value scalar:001
[ "$(uci get network.test.value)" = unrelated ]
uci revert network
long=$(printf '%04096d' 1)
uci_private set "network.test.value=$long"
uci_private commit network
testcase network.test.value "scalar:$long"
uci_private set "network.test.value=${long}2"
uci_private commit network
testcase network.test.value error
uci_private set "network.test.value=001"
uci_private commit network
testcase network.test.value scalar:001
echo "UCI typed reads: $n pairs passed"
# The shell and native paths must agree on raw values, including
# preserved unknown options, anonymous sections and list members.
for tool in tr sed grep; do busybox ln -s busybox "/bin/$tool"; done
check_lines() {
	local label=$1 expected=$2 old=0 fresh=0
	RP_ROOT=/alternate init_dns_audit_uci_structure >/tmp/legacy 2>&1 || old=1
	RP_ROOT='' init_dns_audit_uci_structure >/tmp/probed 2>&1 || fresh=1
	[ "$old:$fresh" = "$expected:$expected" ] ||
		{ echo "SmartDNS $label CLI=$old native=$fresh expected=$expected"; exit 1; }
}
cat >/etc/config/smartdns <<'END'
config smartdns
	option server_name 'Living Room 路由器'
	list unknown 'one entry'
	list unknown 'a|b'
config client-rule 'local'
	option label 'café'
END
check_lines original 0
uci add_list 'smartdns.@smartdns[0].unknown=tail
'
check_lines list-newline 1
grep -Fq 'smartdns.@smartdns[0].unknown' /tmp/probed
uci revert smartdns
check_lines reverted 0
printf "config smartdns\n\toption extra 'test\\177line'\n" > /var/run/uci/smartdns
check_lines override 1
busybox rm /var/run/uci/smartdns
check_lines fresh 0
uci set 'smartdns.local.label=break
here'
uci commit smartdns
check_lines committed 1
uci set 'smartdns.local.label=ok'
uci commit smartdns
check_lines retried 0
uci set 'network.test.label=outside'
uci set 'network.lan=interface'
uci set 'network.lan.device=bad
field'
check_lines external 1
uci revert network
check_lines external-reverted 0
busybox cp /etc/config/smartdns /tmp/good
echo 'broken syntax' > /etc/config/smartdns
check_lines unreadable 1
busybox cp /tmp/good /etc/config/smartdns
check_lines recovered 0
[ "$(uci get unrelated.settings.value)" = outside ]
[ "$(uci-probe smartdns-lines)" = ok ]
echo 'SmartDNS structure: scalar, list, committed, override, pending, external and recovery passed'
# Compare actual target CLI projections and native reads of the same rules.
. /bin/forward
access_zone=lan
fail() { echo "$*" >&2; exit 1; }
check_forward() {
	local label=$1 expected=$2 view code
	for view in /alternate ''; do
		code=0
		( RP_ROOT="$view" check_forward_rules ) 2>/tmp/result || code=$?
		[ "$code" = "$expected" ] || { echo "firewall $label root=$view expected=$expected got=$code"; exit 1; }
		[ "$expected" = 0 ] || grep -q 'existing IPv6/any forwarding ACCEPT rule' /tmp/result
	done
}
check_forward empty 0
cat >/etc/config/firewall <<'END'
config rule
	option name 'Unrelated café'
	option src 'wan'
	option dest 'lan'
	option target 'ACCEPT'
config rule 'managed'
	option src 'lan'
	option dest 'wan'
	option target 'ACCEPT'
	option family 'ipv4'
config rule
	list src '*'
	list dest 'wan'
	list dest 'guest'
	option target 'ACCEPT'
	option enabled '0'
END
check_forward original 0
uci set 'firewall.@rule[2].enabled=1'
check_forward wildcard 1
uci set 'firewall.@rule[2].family=ipv4'
check_forward ipv4 0
uci revert firewall
uci delete firewall.managed.family
check_forward any 1
uci set 'firewall.managed.family=ipv6'
check_forward ipv6 1
uci delete firewall.managed.dest
check_forward input 0
uci revert firewall
uci set 'firewall.managed.target=REJECT'
uci delete firewall.managed.family
check_forward rejected 0
uci revert firewall
uci set 'firewall.@rule[0].src=lan'
check_forward anonymous 1
uci revert firewall
uci set 'firewall.managed.family=ipv4
fake'
if check_forward_rules; then echo 'non-line firewall field accepted'; exit 1; fi
uci revert firewall
check_forward restored 0
echo 'broken syntax' >/var/run/uci/firewall
if check_forward_rules; then echo 'unreadable firewall accepted'; exit 1; fi
busybox rm /var/run/uci/firewall
check_forward recovered 0
[ "$(uci get unrelated.settings.value)" = outside ]
echo 'firewall: named, anonymous, disabled, wildcard, list, input, pending, override and retry passed'
# The ordinal reported by uci show includes earlier named zones, but not
# other section types. Exercise the caller and CLI against the same package.
check_zone() {
	local name=$1 expected=$2 actual view
	for view in /alternate ''; do
		actual=$(RP_ROOT="$view" zone_for "$name") || return 1
		[ "$actual" = "$expected" ] || { echo "zone $name root=$view expected=$expected got=$actual"; exit 1; }
	done
}
check_zone lan ''
cat >>/etc/config/firewall <<'END'
config zone 'local_access'
	option network 'lan'
config forwarding
	option src 'lan'
config zone
	list network 'wan'
	list network 'wan6'
config zone 'unused'
	option name 'other'
config zone
	option network 'vpn policy'
END
check_zone lan local_access
check_zone wan '@zone[1]'
check_zone wan6 '@zone[1]'
check_zone policy '@zone[3]'
check_zone wan66 ''
uci set 'firewall.@zone[3].network=other'
check_zone policy ''
check_zone other '@zone[3]'
uci add_list 'firewall.@zone[1].network=lan'
for view in /alternate ''; do
	if ( RP_ROOT="$view" zone_for lan ) 2>/tmp/result; then echo 'duplicate zone accepted'; exit 1; fi
	grep -q 'multiple firewall zones for lan' /tmp/result
done
uci revert firewall
check_zone policy '@zone[3]'
echo 'broken syntax' >/var/run/uci/firewall
if zone_for lan; then echo 'unreadable zones accepted'; exit 1; fi
busybox rm /var/run/uci/firewall
check_zone lan local_access
echo 'firewall zones: mixed ordinals, list, exact matches, updates, duplicate, failure and recovery passed'
# Compare batched UCI section types and every local ownership record with
# the per-key path. Both must notice changes after the previous admission.
(
	RP_STATE_DIR=/tmp/provenance
	tx=$RP_STATE_DIR/init-transaction
	rec=$tx/current
	compare_sections() {
		local view code
		for view in /alternate ''; do
			code=0
			( RP_ROOT="$view" own_firewall_sections ) 2>/tmp/result || code=$?
			[ "$code" = "$1" ] || { echo "ownership root=$view expected=$1 got=$code"; exit 1; }
		done
	}
	uci set firewall.rp_init_not_reserved=rule
	compare_sections 0
	busybox mkdir -p "$rec/fields"
	n=0
	for suffix in default4 policy4 default_nat policy_nat default_dhcp_client policy_dhcp_client dns ipv6 dhcp4 dhcp6 ra redirects; do
		key=firewall.rp_init_$suffix
		kind=rule
		case "$suffix" in *_nat) kind=nat ;; esac
		uci set "$key=$kind"
		n=$((n+1))
		busybox mkdir "$rec/fields/$n"
		printf 'set\t%s\t%s\n' "$key" "$kind" >>"$rec/candidate"
		echo "$key" >"$rec/fields/$n/key"
		printf %s "$kind" >"$rec/fields/$n/expected"
		: >"$rec/fields/$n/attempted"
	done
	printf 'applying\n' >"$rec/phase"
	echo link-preparation >"$rec/stage"
	compare_sections 1
	echo runtime-verify >"$rec/stage"
	compare_sections 0
	echo confirming >"$rec/phase"
	uci set firewall.rp_init_redirects=other
	compare_sections 1
	uci set firewall.rp_init_redirects=rule
	compare_sections 0
	# Two of the sections belong to the active and source records.
	for pair in active:9 source:10; do
		i=${pair#*:}
		token=$(printf '%032d' "$i")
		path=$tx/confirmed/$token
		busybox mkdir -p "$path/fields"
		busybox mv "$rec/fields/$i" "$path/fields/"
		busybox cp "$rec/candidate" "$path/candidate"
		echo confirmed >"$path/phase"
		echo "$token" >"$path/token"
		echo "$token" >"$tx/${pair%:*}"
	done
	compare_sections 0
	printf 'scalar\nextra\n' >"$path/fields/10/expected-type"
	compare_sections 1
	echo scalar >"$path/fields/10/expected-type"
	compare_sections 0
	echo 'bad syntax' >/var/run/uci/firewall
	if own_firewall_sections; then echo 'unreadable ownership inventory ignored'; exit 1; fi
	busybox rm /var/run/uci/firewall
	compare_sections 0
	uci revert firewall
	echo 'firewall ownership: twelve sections, mixed records, changed type, phase, read failure and retry passed'
)
# A failed helper must never fall through to a clean CLI read.
printf '#!/bin/busybox ash\necho "0\t-"\nexit 1\n' >/bin/uci-probe
if no_pending; then echo 'helper failure ignored'; exit 1; fi
if init_dns_audit_uci_structure >/dev/null 2>&1; then echo 'failed DNS probe ignored'; exit 1; fi
rc=0
read_current network.test.value || rc=$?
[ "$rc" = 2 ]
printf '#!/bin/busybox ash\necho "0"\n' >/bin/uci-probe
rc=0
read_current network.test.value || rc=$?
[ "$rc" = 2 ]
if init_dns_audit_uci_structure >/dev/null 2>&1; then echo 'malformed DNS probe ignored'; exit 1; fi
# A clean reply must be silent, including when a pending change actually exists.
uci set network.test.value=staged
if no_pending >/tmp/clean; then echo 'unexpected clean output admitted a staged change'; exit 1; fi
[ ! -s /tmp/clean ]
[ "$(uci get network.test.value)" = staged ]
uci revert network
for sample in '\n:0' '.:0' ':1'; do
	printf '#!/bin/busybox ash\nprintf "%%b" "%s"\nexit %s\n' "${sample%:*}" "${sample##*:}" >/bin/uci-probe
	if no_pending; then echo "invalid clean reply accepted: $sample"; exit 1; fi
done
for sample in '0\t-:0' '0\t-\n\n:0' '0\t-\nextra\n:0' '\n0\t-\n:0' \
	'scalar\t001:0' 'list\t001\n\n:0' 'scalar\t001\n:1' 'scalar\ta|b\n:0' "list\t${long}2\n:0"; do
	printf '#!/bin/busybox ash\nprintf "%%b" "%s"\nexit %s\n' "${sample%:*}" "${sample##*:}" >/bin/uci-probe
	rc=0
	read_current network.test.value || rc=$?
	[ "$rc" = 2 ] || { echo "invalid field reply accepted: $sample"; exit 1; }
done
# An incomplete absence reply must not let rollback mark a created field restored.
(
	for tool in mkdir chmod readlink ln mv; do busybox ln -s busybox "/bin/$tool"; done
	sync() { :; }
	rp_writer_idle() { :; }
	init_dns_coordinate() { :; }
	entry=$WAL/fields/1
	mkdir -p "$entry"
	echo 1 >"$WAL/count"
	echo 0 >"$WAL/policy-active"
	echo network.test.value >"$entry/key"
	echo 0 >"$entry/existed"
	echo scalar >"$entry/type"
	echo scalar >"$entry/expected-type"
	printf '001' >"$entry/expected"
	: >"$entry/old"
	: >"$entry/attempted"
	printf '#!/bin/busybox ash\nprintf "0\\t-"\n' >/bin/uci-probe
	if rollback_fields 1; then echo 'truncated absence reply passed rollback'; exit 1; fi
	[ "$(cat "$WAL/phase")" = conflict ]
	[ "$(cat "$WAL/conflicts")" = network.test.value ]
	[ "$(uci get network.test.value)" = 001 ]
)
for sample in 'rule\n1\nlan\nwan\nACCEPT\nipv4\ndone:1\n:1' 'done:0\n:1' 'rule\n1\nlan\n:0' 'done:2\n:0' 'done:0\nextra\n:0' 'ok\n:0'; do
	printf '#!/bin/busybox ash\nprintf "%%b" "%s"\nexit %s\n' "${sample%:*}" "${sample##*:}" >/bin/uci-probe
	if check_forward_rules; then echo "invalid firewall output accepted: $sample"; exit 1; fi
done
for sample in 'zone:local_access\nlan\ndone:1\n:1' 'zone:@zone[2]\nlan\ndone:1\n:0' 'zone:bad.key\nlan\ndone:1\n:0' 'zone:a\nlan\n:0' 'done:2\n:0' 'done:0\nextra\n:0'; do
	printf '#!/bin/busybox ash\nprintf "%%b" "%s"\nexit %s\n' "${sample%:*}" "${sample##*:}" >/bin/uci-probe
	if zone_for lan >/dev/null; then echo "invalid zone output accepted: $sample"; exit 1; fi
done
for sample in 'done:0\n:1' 'section:rp_init_dns\n:0' 'section:bad.key\nrule\ndone:1\n:0' 'done:2\n:0' 'done:0\nextra\n:0'; do
	printf '#!/bin/busybox ash\nprintf "%%b" "%s"\nexit %s\n' "${sample%:*}" "${sample##*:}" >/bin/uci-probe
	if ( own_firewall_sections ); then echo "invalid section output accepted: $sample"; exit 1; fi
done
echo 'pending UCI: native changes, load errors, recovery and rpcd snapshots passed'
CHECK
