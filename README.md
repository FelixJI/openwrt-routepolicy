# OpenWrt RoutePolicy

为 OpenWrt 提供独立的策略分流核心包 `routepolicy` 与 LuCI 管理包 `luci-app-routepolicy`。它以 UCI 配置生成自己的 nftables 表、策略路由和 SmartDNS 附加片段，并将默认路径与策略路径分开管理。

## 文档入口与当前能力

当前源码包含完整安装介质入口、初始化与恢复向导、SmartDNS 管理、声明备份与固件恢复、受管退出和卸载，以及本机 IPv4 分流与有界流量观测。默认分支可能领先已发布 APK；请按实际安装版本和对应 Release 说明操作。

- [安装与首次设置指南](INSTALL.md)涵盖下载、安装、LuCI 向导及终端验证。
- [操作手册](OPERATIONS.md)涵盖升级、日常检查、恢复与卸载。
- [发版手册](RELEASE.md)：Actions 选择 patch/minor/major 自动计算版本，或发布已有 tag。
- [贡献指南](CONTRIBUTING.md)：本地检查、SDK 构建与隔离验证。
- [领域术语](CONTEXT.md)：接口、策略标记与观测口径。

仓库内两份实施计划是历史设计，不是当前操作指令；配置所有权与安全边界以本文、操作手册和当前代码为准。

## 支持范围

当前发布物**只面向 OpenWrt 25.12 x86_64**。请勿在其它 OpenWrt 版本、架构或衍生发行版上安装；这些组合未经过构建或运行验证。

新装设备的 RoutePolicy 路由功能默认 `enabled=0`，升级安装保留设备上的现有设置。安装和升级不会自动重启 network/firewall，也不改变 LAN 地址、桥接、DHCP 或客户端设置。LuCI 包安装流程会清理 LuCI 服务端缓存并同步重启 rpcd 以注册固定 RPC 对象；rpcd 重启失败会使包脚本报错，不会静默留下无法调用的页面。该动作不需要重启路由器；新装设备的 RoutePolicy 服务保持禁用。SmartDNS 页面只有在管理员明确保存并应用后才修改 SmartDNS 标准 UCI；打开页面不会写入默认值。

## 本机分流与可观测性

各管理页顶部显示当前运行规则，每 15 秒刷新，也可手动刷新。先看开关、应用回执与实际出口，再比较测试前后的 LAN 转发、DNS 重定向、域名/静态命中和标记出站包数。计数自规则加载起累计，重载可能清零，“—”表示缺少证据。OpenWrt 网络诊断受本机分流开关控制，不能代替终端测试。参见[分流排查步骤](OPERATIONS.md#定位分流未命中)。

运行状态页的“分流范围”分别显示 LAN 终端与 OpenWrt 本机的实际规则状态。启用 RoutePolicy 后可直接切换本机分流，LAN 开关保持不变。若 LuCI 有待处理的更改，请先应用或撤销。可见终端可按 MAC 地址添加或修改备注，留空删除。备注保存在路由器的 RoutePolicy 配置中，更换随机 MAC 后需重新备注。

日常调整后，先在 **运行状态** 验证候选配置，再选择 **重新应用当前配置**。总开关已启用时，应用前校验失败会保留上一份运行规则。总开关已停用时，同一操作会清理分流。遇到未提交编辑、SmartDNS 停用中断、监听更新失败或回包中断，按[人工规则保存后如何核对](OPERATIONS.md#人工规则保存后如何核对)检查再处理。

0.3.0 在原有 LAN 转发分类之外增加可选的“路由器本机 IPv4 分流”。该开关默认关闭；开启并应用后，路由器上的下载器、插件和守护进程产生的未显式打标 IPv4 新连接会按同一组 dynamic/static policy/default 集合分类。已有 RoutePolicy socket/meta mark 和已建立连接的 conntrack mark 会被保留；保留地址仍不进入策略路径。策略出口离线时，命中策略的连接继续由 table 200 的 blackhole default 严格阻断，不回落默认出口。

“服务 → 路由策略 → 运行状态”可查看本机型号、固件、CPU 使用率与负载、内存、可用空间和当前可见终端。终端来自受管接入设备的邻居表与可用的 DHCP 租约，页面会标明本机路由器、上游网关和各地址的可见依据。分流停用时仍可查看。详见 [操作手册](OPERATIONS.md)。

运行状态页打开时读取一次本机与终端快照。再次点击“刷新本机与终端”可计算两次采样间的 CPU 使用率和终端速率，也可开启每 30 秒自动刷新。终端累计来自已安装并启用的 nlbwmon，转发路径需要另行启用按源 IP 统计。

想知道从现在起哪台设备用量最多，在 **运行状态 → 可见终端 → 本次终端用量** 点“开始观察”。稍后点“刷新读数”，可按新增下载或上传排序。IPv4 和 IPv6 分行，只比较每次读取都能确认归属的记录。计量可能延迟入账。[观察范围与中断处理](OPERATIONS.md#对比本次终端用量)

在 **服务 → 路由策略 → 流量与集合** 按需查看数据。

| 分区 | 读取方式 |
| --- | --- |
| 接口流量 | 默认打开。每 5 秒读取受管设备的收发计数，可暂停或手动刷新。共享设备只显示一行，保留所有角色。 |
| 生效规则与集合 | 默认载入最近一次成功应用的策略域名。可切换到默认域名、静态或动态 IPv4，按条件查询和翻页。 |
| IP 归因 | 仅进入分区、查询或刷新时读取。按源 IP 统计默认关闭，开启后可按设备查看入站和出站数据。 |
| 站点采样 | 点击“采样 6 秒”后才开始采集，需要事先配置本地 Netify。 |
| 目标 IP 去向 | 输入单个 IPv4，查看四类运行集合谁先命中，并对照已保存和上次应用的人工默认、策略清单是否覆盖这个地址。[查看如何区分新连接分类与实际出站](OPERATIONS.md#解释一个目标-ipv4-的去向)。 |
| 域名清单核对 | 输入主机名，同时查找策略和默认清单中覆盖它的本域或父域。[查看示例与排查步骤](OPERATIONS.md#核对一个主机名的生效域名)。 |

在生效规则或 IP 归因下点击“读取集合摘要”可查看条目数与容量。集合不可用时会单独标明。页面隐藏或切换分区时停止接口轮询。域名核对一次最多读取两份清单合计 131,072 条、4 MiB，超限时会提示无法完整核对。

接口总量与按 IP 归因口径不同。接口计数可能包含 IPv6、非 IP、桥接和其他服务流量；按源 IP 统计只覆盖经过 RoutePolicy hooks 的 IPv4，flow/hardware offload 也可能绕过逐 IP 计数。页面不会用二者相减推断“未知流量”。折线只保留当前页面最多 5 分钟/150 点，页面隐藏时暂停采样，不写闪存。

设置页还提供“归因闲置超时”（60..86400 秒）和“每方向最大 IP 数”（256..16384）；默认分别为 600 秒和 4096。达到容量时只可能遗漏新的归因键，不影响数据包转发，集合摘要会显示“已饱和”。关闭 `source_accounting` 并重新应用可停止归因；关闭 `route_local_traffic` 并重新应用可恢复升级前的路由器本机出站行为，LAN 转发分类不受影响。

终端账期、接口计数器和 nft 活动路径使用各自的窗口和计量层，详见[观测口径与限制](OPERATIONS.md#终端流量)。

“流量与集合”支持手动采样 6 秒，按捕获字节查看哔哩哔哩、腾讯视频和 YouTube 的明文 HTTP 流量，TLS、QUIC 通常只显示协议。此功能默认关闭，需要管理员配置本地 Netify 4.4.7 服务。[配置与计量范围](OPERATIONS.md#站点流量采样)

## 安装

首次安装先核实并信任项目公钥，在 LuCI **系统 → 软件包 → 上传软件包** 上传 Release 的单个签名安装器 APK。刷新 LuCI，在 **系统 → RoutePolicy 安装状态** 查看进度和两个版本。登录有效时短暂断连会自动重读。若会话过期、无权读取或菜单未出现，请重新登录后回到安装状态页。失败时先看[停止位置和可能已写入的范围](OPERATIONS.md#安装中断与失败排查)，勿重复上传。显示安装完成后，在 LuCI 向导中直接选择独立普通 WAN 或共享 LAN 单臂，再设置管理地址、出口和 DNS。单臂只需共享 LAN 与独立策略口，在向导内填写主路由网关。已确认实例通过同一向导切换网络模式，可选择届时可用的独立普通出口。完整步骤见 [安装与首次设置指南](INSTALL.md)。

### 初始化与恢复向导

请从预览开始安排一次单人维护。初始化期间，请暂停自动改配置的脚本，也不要在其他页面或 SSH 中保存网络、DHCP、防火墙、RoutePolicy 或 SmartDNS 设置。等到确认成功或回滚完成后再修改；即使改的是不同选项，同时保存也可能丢失修改。已有暂存和可检测的配置变化仍会触发冲突检查。

打开页面只读取设备状态，不会自动启用分流或接管网络。先选择接入、默认出口和策略出口；已有逻辑接口可以共用实际设备，也可为已识别的独立网卡建立 DHCP 客户端或静态出口。需要时填写新的管理地址及两路 DNS 上游，再明确保存规则和来源。

如果提示存在匿名清单来源，请到“清单来源”页保存并应用。页面会保留原选项、列表和顺序，给来源建立固定名称；后端不会把可能因删除或排序而变化的临时名称当作旧清单的归属。准备或确认请求超时时，页面会只读核对设备状态；未收到回复不等于操作失败，请勿重复提交。

在 **清单来源** 新建来源时，请填写名称和 HTTPS 地址，勾选“启用”并保存应用。默认输入格式为纯文本域名，目标为**策略域名**。在 **基础设置 → 高级设置 → 默认下载路径** 选择策略出口（出厂默认）或默认出口（单臂模式为 LAN）。在清单来源或向导中可为每个来源指定下载路径，留在“跟随基础设置”即可继承全局选择。下载路径只决定从哪里下载。即使通过 LAN 下载，只要目标选“域名 → 策略出口”，清单仍按策略域名生效。

普通手动或定时更新得到相同的来源清单时，会保留原有回退记录。需要撤回最近一次内容变化，可在 **运行状态 → 回滚上一份清单** 切换整组清单。旧版导入的自动清单也可能恢复，人工规则和来源设置保持不变。[查看回滚范围与限制](OPERATIONS.md#回滚上一份来源清单)

**运行状态** 分开显示已提交的总开关、本机分流设置、策略表号和实际运行情况。原生 UCI 暂存不会改变检查目标。若看到暂存或无法核实，请先让原编辑者处理，再刷新核对。[如何核对原生暂存](OPERATIONS.md#核对原生暂存和运行状态)

修改人工规则后，在 **人工规则** 或 **运行状态** 核对已保存清单与上次应用时的差异。即使基础运行检查通过，新保存的例外也可能尚未应用。请先验证候选，再决定是否一起应用已保存的设置。每份人工清单最多 256 KiB，可整份粘贴并一次保存。编辑期间若同类清单已更改，页面会保留草稿。点 **查看设备清单** 核对两份内容，再决定如何合并。若页面提示保存结果未知，先点 **核对已保存内容**，草稿会保留。连续的 IPv4 地址可以逐行填写，无需先手工合并网段。参见[人工规则保存后如何核对](OPERATIONS.md#人工规则保存后如何核对)。

修改来源后，在运行状态页执行“更新全部来源”。同一具名来源及目标可以继续使用上一次成功下载的快照，URL 或输入格式的修改在下一次成功下载后生效。禁用或删除全部来源也能更新，此时仅保留人工规则。服务已启用时会同步应用到网络，停用时只更新磁盘快照。

生成预览后，核对接口、管理地址、DHCP/IPv6、DNS、防火墙及出口故障策略的实际变化，再确认应用。危险操作在页面内显示风险说明和“确认继续／取消”，不会弹出强占前台的浏览器确认框；只有选择继续才提交操作。应用由设备后台执行；请求被接受不等于网络已生效。失联后按本次提示重新登录，回到向导重读状态。若提示等待应用收尾，请保留连接。只有本次事务仍待确认且设备已就绪时，才从候选管理地址提交确认。倒计时由设备计算；新事务沿用 180 秒总窗口和至少 20 秒确认余量，刷新或重复点击不会延长期限。未按时确认会触发回滚。已回滚、仍在恢复或有冲突时，先看[失败阶段与恢复步骤](OPERATIONS.md#首次配置与确认)，不要继续确认旧候选。

成功接管后，将外部终端的网关和 DNS 设置为预览中的旁路由接入地址，或由其现有 DHCP 服务下发。DNS 切换可能短暂中断解析。页面中的检查结果反映设备已执行的检查，不代表其他设备的 IPv6 路径已受控。

导出内容是可能包含来源 URL、DNS 和本地主机信息的明文，请私下保存。导入后先核对[清单替换范围](#在另一台设备导入)和不可移植字段，再选择目标接口与 DNS。确认准备恢复会先安装应用声明，网络变更还需另行应用并确认。退出旁路由模式另有预览和确认，会显示配置及服务启动状态的恢复变化；它与停用分流、卸载软件包不同。

### 首次旁路由初始化（管理员 CLI）

CLI 操作同样遵守上述单人维护窗口。

从带外控制台或 SSH 运行 `routepolicyctl init-discover`。核对接入侧的管理地址、两个出口的逻辑接口与网关，以及接入侧现有的 DHCP 服务。保留带外控制台，以便更改地址后重新连接。以下示例假设已存在 `lan`、`wan`、`policy` 三个接口。单臂接入与默认出口共用 `lan` 时，前两个参数均为 `lan`，主路由须从该链路可达。

```sh
routepolicyctl init-preview lan wan policy - - - - - - - - - - -
routepolicyctl init-prepare lan wan policy - - - - - - - - - - -
```

`-` 表示保留对应设置。三个角色之后依次为新建出口的角色、网卡、协议、IPv4 地址、前缀长度、网关，以及接入侧的新管理地址和前缀长度。为尚未配置的独立网卡创建出口时，逻辑接口名使用 `rp_init_default` 或 `rp_init_policy`。`dhcp` 出口的静态地址、前缀和网关填 `-`。`static` 出口需填写这三项。

末尾还可追加默认出口和策略出口的 DNS 上游两个参数。每个参数是最多四个以逗号分隔的 `IPv4` 或 `IPv4#端口`，省略或填 `-` 时读取所选接口当前获得的 DNS 地址。新建 DHCP 出口在预览时还没有租约，或接口没有提供 DNS 地址时，请显式填写实际可用的上游。预览会列出选择结果，应用会分别验证两个解析组。

首次配置或切换模式时，可在两组 DNS 后提供第 14 个参数。省略该参数等同填写 `-`。已有静态普通出口沿用接口自身已提交的网关；单独配置且无法证明归属的默认路由会在预检时被拒绝。已有静态普通接口可填目标网关，DHCP 或新建独立出口填 `-`。新建静态普通出口仍在第 9 个参数填网关。下面以两个实验室配置说明参数位置，使用时按实际接口、可用地址和上游 DNS 替换。

```sh
# 共享 LAN 单臂。管理地址为 192.0.2.2/24，主路由为 192.0.2.1。
# 将空闲的 eth1 配为独立 DHCP 策略口。
routepolicyctl init-preview lan lan rp_init_policy policy eth1 dhcp - - - 192.0.2.2 24 203.0.113.53 198.51.100.53 192.0.2.1

# 切到独立 WAN。沿用已确认的策略口和管理地址，在新接入的 eth2 上建立普通 DHCP 出口。
routepolicyctl init-preview lan rp_init_default rp_init_policy default eth2 dhcp - - - - - 203.0.113.53 198.51.100.53 -
```

核对预览后以同一组参数运行 `init-prepare`，再按下文应用和确认。要切回单臂，普通接口选 `lan`，策略接口选已存在的 `rp_init_policy`，新建出口的六项参数均填 `-`，末列填写主路由网关。

客户端直接向旁路由接入地址的 TCP/UDP 53 端口查询 SmartDNS。接管后 SmartDNS 开机启动，dnsmasq 停止并禁止开机启动，避免重启后争用端口；保留 dnsmasq 软件包和配置用于恢复。如果其他网段仍依赖 dnsmasq 提供 DHCP 等服务，预检会拒绝接管并说明原因。初始化关闭 SmartDNS 的隐式自动配置，在同一事务中管理监听、两组上游、原服务启动状态和恢复。默认组与策略组分别使用所选出口，原有用户上游和配置字段保留。兼容验证包括 [FelixJI/smartdns 修改版](https://github.com/FelixJI/smartdns)，版本对照记录见 [隔离验证](tests/integration/smartdns-openwrt-25.12.0.md)。

接管后的开机顺序先准备分流规则，再启动 SmartDNS。DNS 缓存使用本项目的临时路径，整机重启后重新解析，避免恢复旧 DNS 缓存却缺少对应动态分流集合；原用户缓存文件保留，回滚恢复原路径。这不代表能够重建终端自身已经缓存的全部 DNS 地址。

如果新静态出口的网卡处于 DOWN，预览会标记地址冲突探测待执行，网卡保持原状态。显式应用后，事务才临时启用这块网卡，等待链路就绪并用 ARP 探测候选地址。发现地址已占用或无法确认链路时，事务停止，并在网卡仍由本事务管理时恢复原状态。

核对 `init-prepare` 返回的变更和管理入口，保存该次返回的 token。确认要应用时执行 `routepolicyctl init-apply TOKEN`。从接入侧通过 SSH 连接预览中的管理地址，检查管理连接与网络，再执行 `routepolicyctl init-confirm TOKEN`。可从带外控制台运行 `routepolicyctl init-status` 查看状态；待确认期间可用 `routepolicyctl init-recover` 主动回滚。超过确认时限，守卫会回滚本次变更。若状态为 `conflict`，从控制台核对外部改动后再处理。

尚未应用的预览在重启后失效，需要重新执行 `init-prepare`；也可用 `init-recover` 取消未应用的预览。这两种情况不会撤销此前已确认的配置。

初始化仅管理所选接口。受管 LAN 不提供 DHCPv4、RA、DHCPv6 或 NDP 代理；所选旁路由接口按 IPv4 配置，保留出口的 DHCPv4 client。SmartDNS 使用 IPv4 监听并抑制 AAAA 应答。终端仍须通过现有 DHCP 或其网络设置，把网关和 DNS 指向旁路由的接入地址。防火墙继续限制受管 IPv6 转发；这不能阻止终端直接使用其他路由器通告的 IPv6 网关，也不能把过滤 AAAA 当作完整防绕行。

## 升级

在 **服务 → 路由策略 → 系统维护 → RoutePolicy 双包升级** 点击 **检查更新**。备份配置并暂停其他维护操作后，点击 **升级双包**，核对版本并确认。设备会从 GitHub 最新正式版下载并校验介质，一起更新 `routepolicy` 和 `luci-app-routepolicy`。旧版没有该入口时，先用下方 SSH 方式升级到包含此功能的版本。[权限与故障处理](OPERATIONS.md#网页升级双包)

LuCI 的 **服务 → 路由策略 → 系统维护** 汇总维护事务和已安装包版本。具有 RoutePolicy 和原生软件包管理写权限的管理员可进入原生界面，刷新索引并确认更新一个选定的普通系统包。返回后可按包名重读设备上实际安装的版本。[普通软件包维护流程](OPERATIONS.md#普通系统软件包)

同页单独显示系统防火墙 fw4 的运行状态和开机启动状态。具备专用写权限、已有独立管理面防护的设备可短时停用当前 fw4 规则，再从新的管理连接确认。切换回复丢失时，页面保留本次回执并向设备核对，只有设备仍接受该回执时才恢复确认入口。RoutePolicy 的分流启停位于 **运行状态**。[系统防火墙运行态维护](OPERATIONS.md#系统防火墙运行态维护)

LuCI 的“服务 → 路由策略 → 运行状态”会显示当前安装的 luci-app-routepolicy 与 SmartDNS 完整 APK 版本，并提供同一份更新脚本和显式启用命令，供管理员复制到 SSH 执行；页面不会自动执行这些命令。

升级前先备份配置并移出设备，保留旧版安装介质。先按[安装指南](INSTALL.md#下载并安装)信任公钥。以下 SSH 命令下载最新签名安装器，校验后在临时目录解包，同步运行安装器。从 0.3.3-r1 升级时请先按下文停止旧程序。

~~~sh
set -eu
sysupgrade -b /tmp/before-routepolicy.tar.gz
cd "$(mktemp -d /tmp/routepolicy-media.XXXXXX)"
base=https://github.com/FelixJI/openwrt-routepolicy/releases/latest/download
wget -O SHA256SUMS "$base/SHA256SUMS"
file=$(awk 'NR!=1 || length($1)!=64 || $1!~/^[0-9a-fA-F]+$/ || NF!=2 || $2!~/^routepolicy-installer-[0-9]+\.[0-9]+\.[0-9]+-r[0-9]+\.apk$/ {exit 1} {print $2} END {if(NR!=1)exit 1}' SHA256SUMS)
wget -O "$file" "$base/$file"
sha256sum -c SHA256SUMS
apk extract --network=no --repositories-file /dev/null "./$file"
cd usr/share/routepolicy-installer
sh install.sh --allow-local-unsigned
ubus list | grep -qx routepolicy
ubus call routepolicy status '{}'
~~~

附件缺失或 `SHA256SUMS` 校验失败时，安装会在写包前停止。`install.sh` 持有 RoutePolicy 写锁，先从签名的官方软件源安装缺失依赖，再离线更新两个本地包。第一阶段失败时，已经安装的依赖会保留。请用安装介质升级这两个包，避免运行 `apk upgrade` 更新整机。升级后无需重启路由器。重新载入已打开的 LuCI 菜单，即可使用基础设置页和运行状态页的新资源。

安装和升级需在单人维护窗口执行，暂停其他入口对 network、dhcp、firewall、routepolicy、smartdns 的保存，以及其他原生 APK 操作和旧版本的停用入口。写锁忙、恢复事务未结束、rpcd 快照、未提交的配置、不兼容 schema 和降级都会阻止依赖和应用双包写入。

首次安装若提示依赖求解无法打开索引缓存，先核对 `/etc/apk/repositories.d/distfeeds.list` 仅包含当前发行版的官方源，再运行 `APK_CONFIG=/dev/null apk --repositories-file /etc/apk/repositories.d/distfeeds.list update` 缓存签名索引。离线固件恢复需提前准备同一发行版的官方索引与缺失依赖。

取消或失败时保留配置和完整介质。收到 HUP、INT 或 TERM 后，已开始的 APK 会先返回，安装器随后告知已完成的阶段或可能部分安装的状态并停止。通过 `apk info -v routepolicy luci-app-routepolicy` 和 `logread | tail -n 100` 核对现场。按原入口完成待确认事务或恢复，排除缺包、存储或配置冲突，再使用同版本或更新的兼容完整介质重新执行 `sh install.sh --allow-local-unsigned`。确需退回旧环境时，使用升级前已验证的完整系统备份或虚拟机快照恢复相匹配的程序和配置。

规则重建保留两个 SmartDNS 动态业务 set 的内核对象及剩余 TTL，已有 DNS 缓存对应的地址不会因规则替换而丢失。源 IP 归因统计允许在完整重建时归零。遇到不兼容的旧集合结构会明确报错，保留现场供处理。升级不会自动开启本机分流或按源 IP 统计。

### 声明备份与固件升级后恢复

在 **服务 → 路由策略 → 系统维护 → 更新 OpenWrt 系统** 可读取当前固件并按准备状态进入原生 Attended Sysupgrade 或备份与刷写。入口限 OpenWrt 25.12 正式版 x86_64，并要求相应的写权限、已备份的声明和兼容恢复介质。升级确认、镜像校验和刷写由原生 LuCI 执行。[OpenWrt 固件操作](OPERATIONS.md#openwrt-固件)

从旧 `0.3.3-r1` 升级到包含本节恢复机制的版本时，先使用旧程序显式停止分流，再使用完整介质升级并重新应用。缺少当前 boot 授权的旧回执不能认领同名运行对象；遇到对象时新程序保留并拒绝操作，不能用强制重装冒充版本升级。

`routepolicyctl migrate --json` 校验兼容的 v0.3.3 配置并登记 schema 1、迁移确认记录目录；它不接管或重启网络。新程序拒绝更高的配置 schema。受支持的包迁移入口为 `printf '目标APK版本\t1\n' | routepolicyctl package-check --json`：不支持的 schema 或较旧版本会实际拒绝。该准入不能阻止管理员绕过入口、用原生 APK 强装不认识新 schema 的旧程序；这种降级不受支持。

固件升级前，在单人维护窗口和带外控制台中完成：

```sh
umask 077
routepolicyctl migrate --json
routepolicyctl config-export > /tmp/routepolicy.rpconf
sysupgrade -l
sysupgrade -b /tmp/before-firmware.tar.gz
```

核对备份包含 `/etc/config/routepolicy`、人工清单、静态 `managed.d/current` 清单，以及 `state/init-transaction/active`、`source` 和 `confirmed/` 中完整的确认记录／累计退出原值。SmartDNS、network、dhcp、firewall 的原有未知字段由系统自己的配置备份保存。临时锁、未提交 WAL、applied 回执、warm 动态集合和官方 init／二进制不属于应用保留清单。恢复入口会重新建立 0700 目录和 0600 记录。

备份会补入 SmartDNS 46.1 声明引用的静态文件，包括用户 `conf_files`、递归 `conf-file`、`hosts-file` 及域名／IP 集合文件。目录外的文件和符号链接目标须已在系统原清单中；缺项时按报错把具体路径加入 `/etc/sysupgrade.conf`，再重跑上面两条命令。只归档明确引用的文件，备份不会打包整个下载目录。通配符、续行、转义、缩写参数、`plugin` 和 `ca-path` 会阻止备份，须先把配置改为可核对的静态文件声明。缺少静态输入或清单纳入本应用运行态时，系统备份会报错退出。预检与归档期间暂停其他配置写入。

把系统备份、portable 声明、上一个可用版本和待安装版本的两个 APK、依赖说明及已有发布校验材料复制到路由器之外，再按 OpenWrt 官方流程升级。普通 sysupgrade 和公共 ASU 不会自动保留本项目的自定义 APK。应用缺失期间没有分流规则与 strict 保护；SmartDNS 缺失时也可能没有 DNS，接入 DHCP 仍保持关闭。先保留带外管理与离线安装材料，避免依赖待恢复的 DNS 下载应用。

重启后从控制台读取实际固件版本。如需重装，先从已核验、匹配目标发行版和内核的本地签名仓库补齐依赖，并恢复与目标兼容的原来源 SmartDNS。校验完整介质后使用随附的安装器重新安装两个 APK，再执行 `routepolicyctl init-repair --json`、`routepolicyctl diagnose --json` 和 `ubus call routepolicy status '{}'`。恢复根据声明重新检查当前接口、受管字段、依赖和内核对象，先建立策略规则再启动 DNS；旧启动的 applied 不能认领新内核的同名资源。缺失依赖、静态清单或所有权冲突会保留现场并报错，不能把空规则或陈旧回执当作 strict 成功。[离线恢复命令](OPERATIONS.md#openwrt-固件)

系统解析接管保留标准 `/etc/resolv.conf` 链接，只把 `/tmp/resolv.conf` 指向受管的 IPv4 lo53 文件。接口 DNS 和 netifd 的 `resolv.conf.auto` 保持原样，供 SmartDNS 的 hostname 上游启动解析使用；自定义 resolver 布局或外部修改会阻止接管。普通停用继续保留 DNS，显式退出才恢复本次启动的原入口；固件恢复和冷启动不会重放旧 `/tmp` 内容。

旧确认记录若没有系统 resolver 合同，`init-repair` 会明确拒绝虚报 DNS 就绪。可在维护窗口复用已验证记录的参数，先重新预览和准备，再按新 token 执行原有 apply、真实 LAN SSH confirm 流程，无需逐项重填：

```sh
token=$(cat /etc/routepolicy/state/init-transaction/active) || exit 1
case "$token" in ''|*[!0-9a-f]*) exit 1 ;; esac
[ "${#token}" = 32 ] || exit 1
parameters=$(cat "/etc/routepolicy/state/init-transaction/confirmed/$token/parameters") || exit 1
set -f
IFS="$(printf '\t')"
set -- $parameters
routepolicyctl init-preview "$@"
routepolicyctl init-prepare "$@"
```

### 在另一台设备导入

在 **初始化与恢复向导 → 导入恢复** 一次粘贴完整的 LuCI 声明，点击 **校验并导入声明** 并确认。整份按 UTF-8 计算，最多 2 MiB（2,097,152 字节）。最后一条记录有无换行均按相同规则校验，格式或大小校验失败时保留上一份候选。大备份可能需要几十秒，请等待本次编号和清单摘要，不要分批粘贴或重复提交。

**先看替换范围，再准备恢复。** LuCI 列出本次导入的编号、归一化后的四份人工规则条数、本地主机记录数和来源数（含停用来源）。准备恢复会整体替换这些配置，某项为零就会清空目标上对应的内容。数量相同也可能是不同的规则。请对照私下保存的原文。

每次成功导入都会换一个编号，即使内容相同。另一页或命令行重新导入后，原页面的准备请求会被拒绝。编号仅用于识别导入批次，无法验证备份来源。

导入失败、断线或认不出暂存的声明时，先点 **重新读取设备上的声明**。若提示保留现场，请暂停导入和准备恢复，按[暂存冲突处理步骤](OPERATIONS.md#备份退出与卸载)核对。确认没有冲突后，再按需重新导入自己的原件，核对映射和确认项。暂存内容可能随重启丢失，务必在设备外保留备份。

portable 使用 `routepolicy-config` schema 1 的 UTF-8 文本记录，最多 2 MiB、每份人工清单最多 256 KiB。它保存应用设置、来源、人工规则和初始化绑定提示；不接受 archive、任意文件路径、journal、applied 或动态集合。来源 URL、本地主机、接口与 DNS 地址可能敏感，备份必须私下保存。

```sh
routepolicyctl config-import --json < /tmp/routepolicy.rpconf
routepolicyctl restore-status --json
```

这两步只建立候选，不接管目标设备。schema 1 的 DNS 可移植意图限于初始化的默认／策略两组上游提示；其他 SmartDNS UCI 字段和用户上游会逐项列为 `unportable_fields`，目标设备不执行原始配置文本。请在目标设备核对这些设置；本机包升级和标准系统备份继续保留它们。

命令行 `restore-prepare` 仍使用当前暂存的声明，操作时请确保没有其他人或页面同时导入。它从 stdin 接收一行 Tab 分隔的参数。前 13 列与初始化参数相同，包括三个接口角色、新建出口、管理地址和两组 DNS，保留项填 `-`。第 14 列为危险确认 `1`。导入预览列出不可移植字段时，第 15 列须填 `1` 明确确认。要为既有静态普通接口指定目标网关，在两项确认之后追加第 16 列。必须重新明确目标设备接口与 DNS，旧设备绑定不自动生效。导入的启用来源重新下载，缺少快照的来源也必须准备齐全；初始化事务先建立新出口，再按原意图绑定出口下载，验证清单后才建立策略和确认。不会暗中通过默认出口下载或以空规则成功；下载或后续应用失败会恢复原 `current/previous` 清单，外部冲突保留并报告。

目标已有活动分流、运行回执或不能判明的内核策略时，恢复会在安装任何声明前拒绝。请先按下述停用流程显式停用分流并确认撤除成功，再重试恢复；导入不会自动清除目标规则。人工清单导出按原有严格转换器规范化支持的 Tab、CRLF 和注释，保留规则语义；其他控制字符仍拒绝。

新初始化从首次实际应用起共用 180 秒总窗口，旧版本已应用的事务仍按原有 120 秒期限处理。应用完成核验、持久化待确认状态并生成结果后，必须留出至少 20 秒供管理员确认。确认时设备还会重新核实管理入口、配置、DNS 和实际出口，并在运行探测结束后复查配置和待提交内容。请给核验留出时间，保持接线和配置稳定。时间不足或到期未确认时会回滚。对同一待确认 token 重试应用只读取既有状态，期限沿用首次应用的记录。

需要 DNS 解析才能下载时，同一未确认事务先建立受管策略对象和 DNS，引导时优先沿用已验证的旧静态集合；缺少规则的部分仍是待准备状态。此时 `source_bootstrap=true`、`applied=false`，诊断和确认入口都会拒绝把它当成完成。下载、最终策略与 DNS 校验完成后才能清除引导状态。整个过程沿用同一事务的期限、首次写前意图和逐字段回滚，由受管 SmartDNS 提供引导解析。

预检通过后只安装应用自己的声明，网络仍待确认；保存返回的 token，按 `init-apply TOKEN` → 连接目标管理地址 → `init-confirm TOKEN` 完成现有事务。声明六个固定文件有同一共享写锁下的写前记录；安装、预检、下载或确认失败时先检查 `init-status`／`restore-status`。若网络仍为未应用的 `prepared`，用 `init-cancel TOKEN` 取消该候选，再用 `restore-recover` 恢复声明；取消会核对当前 token，不会回滚已应用的网络。已应用或冲突中的网络事务用 `init-recover` 收敛，再用 `restore-recover` 逐文件恢复旧应用声明。外部已改的值不会被覆盖。

恢复 RPC 与向导使用同一候选、应用和状态合同，确认传输为 `confirmation_transport=trusted-luci-or-ssh`。浏览器通过专用 LuCI POST 入口确认，要求已登录、具备 RoutePolicy 写权限、防伪标记有效，并由服务器核实实际连接地址就是候选管理地址；不信任浏览器自报地址、Host 或转发头。通用 `init_confirm` RPC 仍拒绝确认，不能用它伪造可信连接。原有 LAN SSH 的 `init-confirm` 方式继续可用。

### DNS 重定向与失败重试

LAN IPv4 DNS redirect 使用独立的 `dns_prerouting` NAT 链，核心包显式依赖 `kmod-nft-nat`。诊断按该链检查 DNS 重定向。旧拓扑升级使用现有规则重建流程，保留动态业务集合；不再把 redirect 放进 filter 链。运行状态页的“启用并应用”支持失败后重试，即使 UCI 已是启用状态。

普通应用、接口事件和清单更新在首次修改内核前持久化回执候选、原 SmartDNS 登记和恢复记录。同一启动内的 nft、路由和域名目录快照保存在私有运行目录。普通 apply 仅替换旧回执能够逐字证明归属的 90 片段。首次应用遇到同名文件会保留它并报告冲突。回执发布前后会核对 nft、两代策略标识、SmartDNS 和域名目录，全部一致后才退休记录。若显示“恢复失败”，请保留 `/etc/routepolicy/state/apply-intent` 及 `/tmp/routepolicy`，核对 `phase` 和提示的外部冲突，排除原因后运行 `routepolicyctl apply-recover`。它先恢复普通 apply 的旧状态，再按已确认的接管记录重建待验证的策略与 DNS。可重复执行。需要应用当前配置时，再运行 `routepolicyctl apply`。冷启动在原生 DNS 启动前核对两代策略标识；当前内核存在同名对象时会保留现场并停止恢复。

## SmartDNS 管理

默认出口可选国内双 DoH、阿里 DoH、腾讯 DoH、传统 DNS 或自定义。DoH 预设分别用 `223.5.5.5` 和 `119.29.29.29` 精确引导所选服务的 `dns.alidns.com` 和 `doh.pub`，业务请求通过 HTTPS 访问 `/dns-query`。策略域名保留独立上游。安装或打开页面不自动切换，选择预设后可调整参数，验证并确认应用才生效。详见[配置组与回退](OPERATIONS.md#smartdns-配置组与回退)。

SmartDNS 软件包可由管理员手动热切换，无需重刷固件。先备好目标 APK 和当前版本的可执行恢复介质；发行版旧介质目录须包含原签名 `packages.adb` 与对应的 `smartdns-<版本>.apk`。在完整 RoutePolicy 依赖环境下，先检查，再明确执行：

```sh
routepolicyctl smartdns-package-check fork /tmp/smartdns-candidate.apk /root/smartdns-old-media
routepolicyctl smartdns-package-switch fork /tmp/smartdns-candidate.apk /root/smartdns-old-media
# 需要回退时，使用上一笔已保存的介质：
routepolicyctl smartdns-package-rollback
```

当前 `fork` 固定支持 [已通过 CI 的修改版测试构建](https://github.com/FelixJI/smartdns/actions/runs/43664354495) `1.2026.11.15-r2`，不是已发布版本。`official` 的固定 Release48.4 资产仍因文件归属不合格而拒绝；未来官方修复版须另行核验后加入支持，不能用同名文件替代。具体制品身份、有效期及验证范围见 [隔离验收记录](tests/integration/smartdns-package-openwrt-25.12.md)。切换和恢复保持配置、DNS 接管与自启动边界；其他包变化或外部冲突会停止操作并保留恢复记录。

切换会在 APK 的安装约束中固定所选 SmartDNS；回退到发行版包时固定其恢复版本（例如 `smartdns=46.1-r1`），避免后续自动换成未经核验的版本。其他软件包的安装约束保持不变。

LuCI 入口为“服务 → 路由策略 → SmartDNS”。它不依赖官方 `luci-app-smartdns`，但可以与其共存；若 SSH、官方页面或其他工具在本页面打开后修改了 SmartDNS UCI，版本/基线比较会拒绝覆盖并要求刷新。RoutePolicy 停用时仍可独立管理 DNS。旁路由初始化会统一协调 DNS 和分流设置，期间其他 SmartDNS 写入入口须等待事务完成。

页面中的“已初始化”只表示识别到一个 `config smartdns` 根段，不表示服务已安装、正在运行或候选已经应用。命名根段和常见的匿名 `config smartdns` 都会被识别；不存在根段时，“保存 SmartDNS”只保存候选，首次“验证并应用”才会创建最小命名根段。已有匿名 `config server` 会按 `@server[N]` 精确显示和编辑，页面打开后的外部重排仍会触发基线冲突并拒绝覆盖。新建上游使用仅含字母、数字和下划线的稳定 UCI 段标识。

LuCI 上的 DNS 参数和本地主机清单各最多 256 KiB。“保存候选”依次提交两份内容。若页面无法确认保存结果，请先复制草稿，再重新读取设备状态核对。[网页保存与恢复步骤](OPERATIONS.md#在网页保存和核对-smartdns-候选)

命令行保存 SmartDNS 参数或本地主机清单时，每份输入最多 256 KiB。管道分段写入也会读到结尾，最后一行可以不带换行。保存后请先核对候选，再决定是否应用。[命令行保存和核对](OPERATIONS.md#用命令行保存-smartdns-候选)

配置所有权按层分开：

- `/etc/config/smartdns` 保存 SmartDNS 服务、监听、上游、缓存、TTL、DNS 行为及两个附加片段的 `conf_files` 登记。RoutePolicy 只精确修改页面涉及的字段，保留未知 option、未知段和其他 `conf_files`。
- `/etc/smartdns/conf.d/90-routepolicy.conf` 只保存 RoutePolicy domain-set/nftset/domain-rules、本地主机引用和 PTR 扩展；`routepolicy.main.smartdns_enabled` 只控制这一适配片段。
- `/etc/smartdns/conf.d/91-routepolicy-smartdns-extra.conf` 保存 OpenWrt init 未映射的 `serve-expired-reply-ttl`、`cache-checkpoint-time` 和受支持的可选仪表盘字段。
- `/etc/routepolicy/user.d/local-hosts.list` 是保留的用户配置，每行为 `IP 主名称 [别名 ...]`；A/AAAA 覆盖全部名称，PTR 只扩展主名称。DHCP 租约页面只读。只有管理员确认旁路由初始化方案后，后端才可关闭选定接入接口的 DHCPv4、RA、DHCPv6 与 NDP 服务。保留出口 DHCP client 和其他接口配置；若其他接口仍依赖 dnsmasq 提供服务，拒绝接管。成功接管后由 SmartDNS 提供 DNS，dnsmasq 停止并禁用自启动。

服务启用、RoutePolicy 启用、90 适配启用是三个独立状态。90/91 的 loaded 状态来自 `/var/etc/smartdns/smartdns.conf` 中实际生成的 `conf-file`，不是仅检查文件存在。

上游支持 UDP、TCP、TLS、HTTPS、QUIC 和 H3，以及组、SNI、HTTP Host、fallback、proxy、interface 和 set mark；支持新增、停用、编辑和确认删除，且不暴露 `addition_arg`。编辑既有服务器保留未知字段。建议上游总数约 10 个，并分散运营者和协议；这是建议而非硬上限。没有显式上游但仍有有效 resolv-file 时不会强制创建默认服务器。

缓存与 TTL 字段保留四类语义：布尔三态的空值=继承、`0`=关闭、`1`=开启；`cache_size=-1` 表示按内存自动、`0` 表示禁用缓存、正数表示条目数。推荐 `cache_size=-1`、内部最小 TTL 600–1800 秒；最大 TTL 与客户端最大 TTL 默认继承。检查点 `0` 表示关闭，非零至少 120 秒。页面不提供不存在的“客户端最小 TTL”。关闭持久化、屏蔽 AAAA/HTTPS、删除上游、停用服务、dnsmasq 自动配置和启用仪表盘都要求危险确认。

dnsmasq 自动配置使用 SmartDNS 官方 init 行为：端口 53 时可能把 dnsmasq DNS 端口设为 0；非 53 时可能让 dnsmasq 转发到 `127.0.0.1#端口`，还可能调整 `noresolv`、重绑定保护、`domainneeded`、DHCP option 6 并重启 dnsmasq。若有效设置要求自动配置但 dnsmasq 未运行，应用会被阻止；RoutePolicy 不会替用户启动 dnsmasq。

`smartdns-ui` 是可选项，缺失时不能启用。检测到插件后可配置启用状态、端口（建议/默认 6080）、数据目录和日志保留；项目不会创建防火墙放行规则，也不会管理密码、终端、CORS、HTTPS 或证书。启用前必须修改默认凭据并自行限制访问。

应用事务会备份 SmartDNS UCI、90/91、本地主机和服务状态，执行字段校验、预览所对应的危险确认、精确提交、服务动作和真实加载验证。应用失败时尝试恢复应用前状态。原先运行的 SmartDNS 会通过原生重载读回恢复后的配置，并核对新进程接管了原监听端点。恢复无法验证时会报告补偿未完成并保留候选。缓存内容本身不属于配置回滚。首次接管会去重同名 90/91 登记，不触碰其他附加片段。

## 从旧手工方案迁移

先安装但不启用，然后只做复制式导入：

```sh
routepolicyctl import-legacy /etc/splitroute
routepolicyctl validate
routepolicyctl render
```

确认候选规则、接口和清单后，才暂停旧 cron 并启用新服务。旧文件在并行验证完成前必须保留。

本项目**不公开也不分发**本地旧方案清理脚本；它不由 APK 自动调用。清理属于设备现场的最后一步，应在已经验证新服务、具备控制台回退路径和完整备份后单独完成。

## 卸载与回退

停用分流、退出旁路由模式和卸载是三种不同操作。`disable-preview` 显示停用影响；关闭 `routepolicy.main.enabled` 后重载服务会撤掉应用分流，但保留接入 DHCP 关闭与 DNS 接管配置，不能把它当作恢复原网络。已接管 DNS 且默认出口跟随 DHCP 时，停用分流后仍会更新默认组上游。

停用按已应用回执中的精确内容核对 90 片段，不按后来修改的设置猜测。旧回执若缺少该内容且没有同启动、同 token 的已确认记录可证明归属，会保留片段并拒绝清理；请先核实旧配置并通过受支持的应用流程重建回执，不要手工删除归属记录或用户片段。

如需恢复最初的接入地址、DHCP/DNS 配置和服务启动／运行状态，可在向导中预览并明确退出；保留带外控制台应对管理地址变化。管理员也可使用 CLI：

```sh
routepolicyctl exit-preview --json
routepolicyctl exit-prepare --json
# 核对预览并保存返回的 token；退出可能改变管理地址与 DHCP 服务。
routepolicyctl exit-apply TOKEN
```

如果原生 UCI 更改仍待确认或正在回滚，退出预览会显示阻碍。先在原会话完成确认或回滚。重新运行 `exit-preview` 并确认结果为 `ready`，再运行 `exit-prepare`。核对返回的候选与基线后，使用本次准备返回的 token 执行退出。

退出只恢复有累计来源且仍符合预期的字段。旧版本多次初始化后缺少中间原值、外部编辑或未知子字段会在预览中列出并阻止猜测恢复；不会整份覆盖配置。成功退出后原用户上游和未知字段仍保留。

普通停用清理完成后仍可显式退出。若初始化前已有活动分流，退出会核对恢复后的声明能否重建原 90 片段状态。原有分流与当前声明不一致时，预览会报告冲突并保留现场。

正式 SmartDNS 应用会同步更新已有的 90 内容回执，供后续退出核对。91 仅删除空行的规范化可通过原确认副本核验；新增或修改真实指令仍会阻止退出并保留文件。文件安装与内容回执发布之间中断时，退出保留未证明的文件和候选，报告冲突。

固件恢复后，可直接使用已恢复的确认记录预览、准备和执行退出。预览和准备不会重建上一次启动的事务日志。

确认默认网络和 DNS 可用后，再运行 `routepolicyctl package-preview --json`，用 `printf 'CONFIRM-REMOVE-ROUTEPOLICY\n' | routepolicyctl uninstall` 明确删除两个包。受支持卸载需要单人维护窗口：五份配置不得有未提交修改，且检测到 `/var/run/rpcd/snapshot-files` 或 `snapshot-delta`（待确认或遗留的原生 uci apply 快照）时会拒绝执行，必须先完成原操作（确认或回滚）。也可以明确选择保留接管配置后删除程序，但此时分流保护和应用管理都不可用，应安排重装或外部维护。

受支持入口在 `apk del` 之后仍会核实：rpcd `rc`/`uci` 对象健康、`routepolicy` 对象已注销、CLI 与 RPC 插件文件确已移除；核实失败会返回非零并明确提示“程序可能已移除但收尾未完成”：应先完成待确认或遗留的原生 uci apply（确认或回滚），确认安全后再按文档核对 rpcd 与 `routepolicy` 对象状态，不会自动重装、重试或重启。

原生 `apk del` 不等于退出，APK 的 pre-deinstall 失败也不能阻止删除。卸载只撤销自有分流和 90 适配登记，不启动 DHCP，不在程序删除后重载 DNS；91、用户 SmartDNS 上游、未知 `conf_files` 和用户声明保留。下次 SmartDNS 重启不再引用已撤下的 90 片段。没有新增 purge，也不删除旧方案文件。存在待确认或遗留 rpcd 快照时，LuCI 包的卸载钩子同样会拒绝刷新接口（不 reload、不清理快照）并诚实报告未完成；原生 APK 绕过入口仍可能删除文件且不保证接口刷新。

## 安全边界

- 路由应用仅操作独立的 `inet routepolicy` 表和策略路由表；SmartDNS 页面可在用户授权后精确管理标准 SmartDNS UCI、上游和自有附加片段。
- RPC 只执行仓库内枚举的固定完整命令字符串；请求字段不进入 shell，动态正文只通过 stdin 传递。不提供任意命令、任意 nft 文本或任意路径访问接口。
- 集合读取失败时显示暂不可用。只有成功读取的空集合才显示零项。分页期间活动配置或内核规则集换代时，从第一页重新查询。
- 观测查询只接受固定 dataset、排序和设备枚举；query、cursor、limit 都有长度/范围上限。域名 active catalog 只在完整应用成功后发布，失败候选不会显示为“当前生效”。
- 远程清单经过格式、数量、地址范围和原子回滚检查；不要把不可信订阅 URL 或凭据提交到 issue。
- 策略接口断开时设计为严格阻断，避免命中策略的流量回落到默认路径。

更多信息见 [贡献指南](CONTRIBUTING.md)、[安全策略](SECURITY.md) 和仓库内的设计文档。
