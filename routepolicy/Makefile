include $(TOPDIR)/rules.mk

PKG_NAME:=routepolicy
PKG_VERSION:=0.3.3
PKG_RELEASE:=2
PKG_LICENSE:=MIT
PKG_MAINTAINER:=RoutePolicy contributors

include $(INCLUDE_DIR)/package.mk

define Package/routepolicy
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Policy routing with nftables and SmartDNS
  URL:=https://github.com/FelixJI/openwrt-routepolicy
  DEPENDS:=+nftables +libmnl +kmod-nft-nat +ip-full +curl +ca-bundle +jsonfilter +libjson-c +ubus +uci +libuci +ucode +smartdns +bind-dig +flock +coreutils-timeout +iputils-arping
endef

define Package/routepolicy/description
 RoutePolicy maintains an isolated nftables table, masked connection marks,
 a fail-closed policy routing table, and validated SmartDNS list integration.
endef

define Package/routepolicy/conffiles
/etc/config/routepolicy
/etc/routepolicy/user.d/domain-policy.list
/etc/routepolicy/user.d/domain-default.list
/etc/routepolicy/user.d/ipv4-policy.list
/etc/routepolicy/user.d/ipv4-default.list
/etc/routepolicy/user.d/local-hosts.list
endef

define Build/Compile
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) $(TARGET_LDFLAGS) -o $(PKG_BUILD_DIR)/observe-nft $(PKG_BUILD_DIR)/observe-nft.c -ljson-c
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) $(TARGET_LDFLAGS) -o $(PKG_BUILD_DIR)/fw4-flag $(PKG_BUILD_DIR)/fw4-flag.c -lmnl
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) $(TARGET_LDFLAGS) -o $(PKG_BUILD_DIR)/nft-replay $(PKG_BUILD_DIR)/nft-replay.c -lnftables
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) $(TARGET_LDFLAGS) -o $(PKG_BUILD_DIR)/nlbw-snapshot $(PKG_BUILD_DIR)/nlbw-snapshot.c
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) $(TARGET_LDFLAGS) -o $(PKG_BUILD_DIR)/uci-probe $(PKG_BUILD_DIR)/uci-probe.c -luci
	sed 's/.*/"&\\n"/' ./files/usr/share/routepolicy/netify-local.conf > $(PKG_BUILD_DIR)/site-profile.inc
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) $(TARGET_LDFLAGS) -o $(PKG_BUILD_DIR)/site-reader $(PKG_BUILD_DIR)/site-reader.c -ljson-c
endef

define Package/routepolicy/install
	$(INSTALL_DIR) $(1)/etc/config $(1)/etc/init.d $(1)/etc/hotplug.d/iface
	$(INSTALL_DIR) $(1)/etc/routepolicy/user.d $(1)/etc/routepolicy/managed.d/current
	$(INSTALL_DIR) $(1)/etc/routepolicy/managed.d/previous $(1)/etc/routepolicy/state
	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d $(1)/usr/sbin
	$(INSTALL_DIR) $(1)/usr/libexec/routepolicy/converters
	$(INSTALL_CONF) ./files/etc/config/routepolicy $(1)/etc/config/routepolicy
	$(INSTALL_BIN) ./files/etc/init.d/routepolicy $(1)/etc/init.d/routepolicy
	$(INSTALL_BIN) ./files/etc/init.d/routepolicy-prerecover $(1)/etc/init.d/routepolicy-prerecover
	$(INSTALL_BIN) ./files/etc/init.d/routepolicy-initguard $(1)/etc/init.d/routepolicy-initguard
	$(INSTALL_BIN) ./files/etc/hotplug.d/iface/95-routepolicy $(1)/etc/hotplug.d/iface/95-routepolicy
	$(INSTALL_DATA) ./files/lib/upgrade/keep.d/routepolicy $(1)/lib/upgrade/keep.d/routepolicy
	$(INSTALL_DATA) ./files/lib/upgrade/routepolicy.sh $(1)/lib/upgrade/routepolicy.sh
	$(INSTALL_BIN) ./files/usr/sbin/routepolicyctl $(1)/usr/sbin/routepolicyctl
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/apply $(1)/usr/libexec/routepolicy/apply
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/common $(1)/usr/libexec/routepolicy/common
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/converter-lib $(1)/usr/libexec/routepolicy/converter-lib
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/diagnose $(1)/usr/libexec/routepolicy/diagnose
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/import-legacy $(1)/usr/libexec/routepolicy/import-legacy
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/init-transaction $(1)/usr/libexec/routepolicy/init-transaction
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/init-dns $(1)/usr/libexec/routepolicy/init-dns
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/nft-replay $(1)/usr/libexec/routepolicy/nft-replay
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/fw4-flag $(1)/usr/libexec/routepolicy/fw4-flag
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/fw4-maintenance $(1)/usr/libexec/routepolicy/fw4-maintenance
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/nlbw-snapshot $(1)/usr/libexec/routepolicy/nlbw-snapshot
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/uci-probe $(1)/usr/libexec/routepolicy/uci-probe
	$(INSTALL_DIR) $(1)/usr/share/routepolicy
	$(INSTALL_DATA) ./files/usr/share/routepolicy/netify-local.conf $(1)/usr/share/routepolicy/netify-local.conf
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/site-reader $(1)/usr/libexec/routepolicy/site-reader
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/site-sample $(1)/usr/libexec/routepolicy/site-sample
	$(INSTALL_DATA) ./files/usr/libexec/routepolicy/apply-intent $(1)/usr/libexec/routepolicy/apply-intent
	$(INSTALL_DATA) ./files/usr/libexec/routepolicy/init-policy-runtime $(1)/usr/libexec/routepolicy/init-policy-runtime
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/init-topology $(1)/usr/libexec/routepolicy/init-topology
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/lifecycle $(1)/usr/libexec/routepolicy/lifecycle
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/firmware-backup $(1)/usr/libexec/routepolicy/firmware-backup
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/observe-nft $(1)/usr/libexec/routepolicy/observe-nft
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/observe $(1)/usr/libexec/routepolicy/observe
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/release-update $(1)/usr/libexec/routepolicy/release-update
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/render $(1)/usr/libexec/routepolicy/render
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/rollback $(1)/usr/libexec/routepolicy/rollback
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/scheduler $(1)/usr/libexec/routepolicy/scheduler
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/smartdns-control $(1)/usr/libexec/routepolicy/smartdns-control
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/smartdns-package $(1)/usr/libexec/routepolicy/smartdns-package
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/status $(1)/usr/libexec/routepolicy/status
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/system-snapshot $(1)/usr/libexec/routepolicy/system-snapshot
	$(INSTALL_DATA) ./files/usr/libexec/routepolicy/system-terminals.awk $(1)/usr/libexec/routepolicy/system-terminals.awk
	$(INSTALL_DATA) ./files/usr/libexec/routepolicy/terminal-accounting $(1)/usr/libexec/routepolicy/terminal-accounting
	$(INSTALL_DATA) ./files/usr/libexec/routepolicy/terminal-accounting.awk $(1)/usr/libexec/routepolicy/terminal-accounting.awk
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/update $(1)/usr/libexec/routepolicy/update
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/user-list $(1)/usr/libexec/routepolicy/user-list
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/validate $(1)/usr/libexec/routepolicy/validate
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/warm-state $(1)/usr/libexec/routepolicy/warm-state
	$(INSTALL_BIN) ./files/usr/libexec/routepolicy/watch $(1)/usr/libexec/routepolicy/watch
	$(CP) ./files/usr/libexec/routepolicy/converters/* $(1)/usr/libexec/routepolicy/converters/
	$(INSTALL_DATA) ./files/etc/routepolicy/user.d/* $(1)/etc/routepolicy/user.d/
endef

define Package/routepolicy/postrm
#!/bin/sh
[ "$${PKG_UPGRADE:-0}" = 1 ] && exit 0
echo 'RoutePolicy 程序已移除；接管的 DHCP/DNS 配置及用户声明保留。分流保护不可用，请先重装恢复或在卸载前显式退出。' >&2
exit 0
endef

$(eval $(call BuildPackage,routepolicy))
