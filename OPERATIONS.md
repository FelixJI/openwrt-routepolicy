# RoutePolicy 操作手册

本文按当前源码的安装器、初始化与恢复向导及生命周期命令整理。仅适用于 OpenWrt 25.12 x86_64；设备实际安装版本以 `apk info -v routepolicy luci-app-routepolicy` 为准，发布包能力以对应 tag 为准。

## 安装与升级

首次安装、接口和 DNS 设置、连接确认及终端验证见 [安装与首次设置指南](INSTALL.md)。

下载同一 Release 的全部附件到独立目录，完整上传设备。升级前执行 `sysupgrade -b /tmp/before-routepolicy.tar.gz` 并把备份移出设备；需要整机回退时另保留已验证的完整系统备份或虚拟机快照。

```sh
sha256sum -c SHA256SUMS
sh install.sh --allow-local-unsigned
ubus list | grep -qx routepolicy
ubus call routepolicy status '{}'
```

从旧 `0.3.3-r1` 升级，须在安装前用旧程序执行 `/etc/init.d/routepolicy stop`，解决旧回执缺少本次启动归属的问题；其他版本不要提前停掉正常运行的分流。新装默认禁用，升级保留设置。安装器核对平台、介质、依赖和落地版本，拒绝降级与未提交的 RoutePolicy 配置；失败可能留下已安装依赖或部分应用包，不承诺原子回退。保留日志，按随附 `INSTALL.txt` 恢复。

升级后重新载入 LuCI 菜单，沿用已有配置。自动下载及升级命令见 [README](README.md#升级)。

### 普通系统软件包

1. 安排单人维护窗口。在 **服务 → 路由策略 → 系统维护** 核对 RoutePolicy 事务和已知原生锁，输入普通软件包的精确包名，记录设备上当前安装的版本。使用原生软件包管理或 SSH 期间暂停其他原生维护入口、RoutePolicy 写入和自动任务。RoutePolicy 写锁只协调自身事务，页面显示的是读取当时的状态。
2. 点击 **打开原生软件包管理**。入口要求当前 LuCI 实例已注册该组件，且会话具备两边的写权限。若组件未注册或权限不足，页面会说明原因。检测到待完成事务、原生 UCI 快照或软件包管理锁时，先在对应入口核对并完成操作，再重读维护状态。
3. 在原生界面点击 **刷新列表**，查看原生结果，再到 **更新** 找到一个指定普通包。核对当前版本、候选版本和依赖，按需取消勾选建议安装的额外语言包，再在该包的原生对话框确认或取消。保留原生界面报告的网络、签名、空间、依赖或锁错误。一次选择一个目标包。
4. 使用浏览器返回 **系统维护**，或从菜单重新打开。页面会重新读取设备的安装记录。必要时再次输入包名并点击 **读取版本**，将设备的实际版本与操作前记录比较。刷新列表只更新索引，版本变化以设备回读为准。

RoutePolicy 双包使用同一 Release 的全套介质与上面的 `install.sh`。SmartDNS 来源切换使用 SSH、固定来源预检及精确恢复介质。[SmartDNS 切换与恢复](README.md#smartdns-管理)

维护页提示等待 DNS 启动恢复时，先在 **初始化与恢复向导** 或通过 `routepolicyctl init-status` 核对，等恢复完成再更新软件包。若网络已退出但确认归档仍待收尾，保留退出记录并核对存储或 I/O 报错。下次准备初始化时会沿用原退出记录重试归档收尾。

分流规则清单仍在 **清单来源** 保存并应用，再从 **运行状态** 点击 **更新全部来源** 重新拉取。

### 系统防火墙运行态维护

在 **服务 → 路由策略 → 系统维护 → 系统防火墙 fw4** 分别读取内核运行状态、开机启动状态和设备事务回执。切换需要 `luci-app-routepolicy` 和 `luci-app-routepolicy-firewall` 两组写权限。启停仅切换 `inet fw4` 的内核 dormant 标志。停用期间 fw4 的输入、转发、NAT 与端口转发规则暂停执行，已有连接可能沿用连接跟踪中的映射。

支持的管理拓扑是由静态 IPv4 直连 `lan` 管理口、已启用原生 fw4 和恢复守卫的设备。设备还须已有独立 `inet management_guard` 表，其唯一 `input` 链挂在 input hook、优先级 −10、默认丢弃，只放行回环，以及由该 LAN 设备、管理员源 IPv4、本机管理 IPv4 和实际 TCP 服务端口四项共同限定的访问。此表由站点管理员维护，切换程序只读取其实际规则。受管 IPv6 保障、自定义 include、额外表内对象、活动恢复或配置变更都会阻止切换。

1. 在带外控制台可用时点击 **预览切换** 并核对影响。60 秒内按预览切换。执行前设备会持久记录原表、启动身份和截止时间，并取得独立 procd 守卫送回的就绪回执。
2. 从同一个管理客户端和 IPv4 入口，在 80 秒内用新 TCP 连接确认。若浏览器复用了旧连接，复制页面上的 **重新连接后确认 fw4 操作** 链接，在已登录的新隐私窗口中打开并确认。链接持有本次回执，请仅在自己的管理浏览器使用。
3. 设备以单调时钟计时，确认窗口在第 80 秒关闭，守卫随即尝试唤醒原表，第 90 秒是设备恢复期限。刷新页面不会续期。守卫可在项目或原生 fw4 锁被其他进程占用时，通过内核代际检查唤醒与回执完全相符的原表。确认时会重新检查开机策略、配置回滚、软件包锁和直连管理保护。停用期间若管理员更改开机策略，守卫恢复本次运行防护，并保留管理员的开机选择。外部原生 reload 或设备重启后，页面显示重新核实的内核状态。
   若设备在期限内仍无法核实或安全恢复，页面会显示“恢复超期，请使用带外控制台核对”。设备继续重试，直到能够安全唤醒原表。请立即通过独立控制台核对，勿依赖已过期的确认链接。
4. 出现恢复冲突时，从带外控制台查看 `nft -s list table inet fw4`、`fw4 print` 及 `/etc/routepolicy/state/fw4-maintenance/phase`。保留第三方更改，协调其所有者核对表实例与配置。基线恢复一致后可运行 `/usr/libexec/routepolicy/fw4-maintenance recover` 重新核对并恢复。OpenWrt 25.12 的原生 firewall 服务停止动作会清空全局 nft 表，请勿用它处理此回执。

## 首次配置与确认

安排单人维护窗口并保留带外控制台。向导打开时只读；核对接入、默认出口、策略出口、管理地址、DNS、规则与来源，然后预览实际配置差异，再明确应用。

应用可能改变地址、DHCP/IPv6 服务及 DNS 所有权。按提示重连目标管理地址并确认；180 秒总窗口不会因刷新而延长，超时回滚。冲突或请求超时时先读状态，不重复盲点应用。终端网关与 DNS 仍须由管理员或现有 DHCP 指向旁路由。CLI 参数及确认边界见 [首次初始化](README.md#首次旁路由初始化管理员-cli)。

## 日常管理与排障

- “运行状态”查看服务与包版本，可验证、重新应用、启用或停用；应用失败后允许再次点击“启用并应用”，UCI 已启用不等于实际应用成功。
- “SmartDNS”保存候选、验证再应用。初始化事务期间其他写入口受门禁限制；不要并发修改网络与 DNS。
- “流量与集合”查询生效集合、设备速率和可选的按源 IP 统计。路由器本机 IPv4 分流与按源 IP 统计均默认关闭，分别开启。

```sh
routepolicyctl status --json
routepolicyctl diagnose --json
routepolicyctl init-status
logread | grep -Ei 'rpcd|ucode|routepolicy' | tail -n 100
```

如果普通应用报告恢复失败，保留 `/etc/routepolicy/state/apply-intent` 和 `/tmp/routepolicy`，按错误提示核对外部改动。排除冲突后执行 `routepolicyctl apply-recover`，确认恢复成功再决定是否应用当前配置。

诊断检查独立 `dns_prerouting` NAT 链；DNS redirect 不能放入 filter 链。核心包显式依赖 `kmod-nft-nat`。若安装后 RPC 缺失，先保留插件加载日志，不靠重装、重启整机或反复启用掩盖问题。

## 备份、退出与卸载

跨设备迁移使用向导导出声明，再在目标重新选择接口与 DNS；导出内容可能含私有 URL 和上游信息。固件备份与恢复的详细范围见 [README](README.md#声明备份与固件升级后恢复)。

停用分流、退出旁路由模式和卸载是不同操作：停用保留 DNS/DHCP 接管状态，退出才尝试按归属恢复原网络；存在外部编辑时拒绝猜测覆盖。

```sh
routepolicyctl exit-preview --json
routepolicyctl exit-prepare --json
# 核对变化，使用上一条返回的真实 token；此操作可能改变管理地址。
routepolicyctl exit-apply TOKEN
routepolicyctl package-preview --json
# 仅在确认网络、DNS 和卸载预览后执行：
printf 'CONFIRM-REMOVE-ROUTEPOLICY\n' | routepolicyctl uninstall
```

卸载需要无暂存配置、无待确认或遗留 rpcd 快照的维护窗口。不要把原生 `apk del` 当作退出流程，也不要通过强装旧 APK 回退。完整失败处理及保留字段见 [卸载与回退](README.md#卸载与回退)。维护者发版见 [RELEASE.md](RELEASE.md)，旧实施计划仅供设计追溯。
