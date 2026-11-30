#!/bin/sh
# Run via the isolated OpenWrt lab DUT console after ordinary apply succeeds
# on the factory LAN, default uplink eth1 and policy uplink eth2.
set -eu
lib=/usr/libexec/routepolicy
. "$lib/common"
. "$lib/apply-intent"
[ "$(id -u)" = 0 ]
[ "$(cat /sys/class/net/eth0/address)" = 52:54:00:21:00:00 ]
[ "$(cat /sys/class/net/eth1/address)" = 52:54:00:21:00:01 ]
[ "$(cat /sys/class/net/eth2/address)" = 52:54:00:21:00:02 ]
[ "$(rp_interface_device "$(rp_uci_get main policy_interface '')")" = eth2 ]
[ "$(rp_state_get route_table):$(rp_state_get rule_priority):$(rp_state_get mark)" = 200:12000:0x100 ]
[ -z "$(uci changes routepolicy)" ] && [ -z "$(uci changes smartdns)" ]
if ai_present "$RP_STATE_DIR/apply-intent"; then exit 1; fi
receipt="$RP_STATE_DIR/applied"
before=$(mktemp -d)
bound=0
cp -p /etc/config/routepolicy "$before/config"
cleanup() {
	[ "$bound" = 0 ] || umount "$receipt"
	cp -p "$before/config" /etc/config/routepolicy
}
trap cleanup EXIT
snapshot() {
	dest=$1
	mkdir "$dest"
	cp -p "$receipt" "$RP_SMARTDNS_FILE" "$dest"
	cp -R "$RP_ACTIVE_DIR" "$dest/catalog"
	uci export smartdns >"$dest/smartdns"
	ip -4 -N rule show >"$dest/rules"
	ip -4 route show table 200 >"$dest/routes"
	ip -4 -N route show table all | awk '{for(i=1;i<NF;i++)if($i=="table"&&$(i+1)==201)print}' >"$dest/table201"
	[ ! -s "$dest/table201" ]
	nft list table inet routepolicy >"$before/full-nft"
	ai_nft_view "$before/full-nft" >"$dest/nft"
	rp_smartdns_fragment_loaded "$RP_SMARTDNS_FILE"
}
snapshot "$before/old"
mount -o bind "$receipt" "$receipt"; bound=1
uci set routepolicy.main.route_table=201
uci set routepolicy.main.rule_priority=12001
uci set routepolicy.main.mark=0x200
uci set routepolicy.main.mark_mask=0x200
uci commit routepolicy
if "$lib/apply" >"$before/output" 2>&1; then cat "$before/output"; exit 1; fi
cat "$before/output"
grep -q 'Resource busy' "$before/output"
grep -q '已恢复应用前状态' "$before/output"
if ai_present "$RP_STATE_DIR/apply-intent"; then exit 1; fi
umount "$receipt"; bound=0
"$lib/apply" recover
"$lib/apply" recover
snapshot "$before/after"
for file in applied 90-routepolicy.conf catalog/generation catalog/domain-default.list catalog/domain-policy.list smartdns rules routes table201 nft; do
	cmp "$before/old/$file" "$before/after/$file"
done
printf 'PASS kernel EBUSY; nft, rules, both tables, SmartDNS UCI/loaded 90, catalog and receipt restored; evidence %s\n' "$before"
