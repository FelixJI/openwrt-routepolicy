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

### OpenWrt 固件

1. 到 **服务 → 路由策略 → 系统维护 → 更新 OpenWrt 系统**，记录设备读回的版本、构建号、管理地址和 SmartDNS 的原来源与版本。按单人维护窗口安排带外控制台和整机备份或 VM 快照，完成 [声明导出与固件备份](README.md#声明备份与固件升级后恢复)。将备份、同一 Release 的完整安装介质、SmartDNS 原来源的兼容包，以及目标发行版和内核对应的已核验本地签名 APK 仓库存到设备外，再勾选准备项。维护页读取原生菜单、会话权限、ASU 服务地址配置、备份钩子和已知事务。
2. 已核实配置的 ASU 服务可从可信来源构建包含兼容第三方 APK 的镜像时，可在本页勾选该项并打开 **原生 Attended Sysupgrade**，在原生界面选择同系列目标。主动请求构建会向所配置的服务发送设备目标、机型、版本、文件系统、分区大小和包清单。公共服务通常缺少自定义 APK。ASU 未装、地址未配置、服务离线、缺乏相容包来源或拒绝构建时，使用 **打开原生备份与刷写**。上传前根据 OpenWrt 官方发布清单核对目标版本为 25.12 正式版、目标为 x86/64、架构为 x86_64，并选择与当前文件系统和 BIOS／UEFI 启动方式匹配的镜像。按官方摘要核验所选文件。
3. 本机刷写的原生对话框显示上传文件的摘要和大小，将两者与已核验的文件对照。原生界面也会执行设备侧的镜像检验。选择保留当前配置。该选项不可用、校验失败、不兼容或空间不足时取消，处理原因后再检查。维护页只读状态并导航，上传、确认和刷写由原生界面执行。
4. 重启后经原管理地址重新登录，先在 **状态 → 概览** 或通过 `cat /etc/openwrt_release` 读取实际固件。缺包时从带外控制台挂载或上传备好的本地签名仓库，以本地索引更新并安装缺失依赖。保留目标固件已经满足依赖的包，核对并先恢复与目标兼容的原来源 SmartDNS。原来源为 OpenWrt 官方源时可从该本地签名仓库恢复；其他来源按事先核验的对应介质恢复。随后校验完整介质、运行 `sh install.sh --allow-local-unsigned`，再执行 `routepolicyctl init-repair --json`。按 [固件恢复步骤](README.md#声明备份与固件升级后恢复) 核对已确认声明、管理入口、SmartDNS、分流配置和实际出口。回到维护页重读设备版本。若设备无法重新登录或恢复，从带外途径恢复已验证的整机备份或 VM 快照，再核对登录和原版本。

离线恢复时，`--repositories-file` 指定的文件每行填写一个已核验的本地 `packages.adb` 完整路径。各仓库所需的 `.apk` 文件保留原文件名，存放在对应 `packages.adb` 的同一目录中。使用 APK 的默认签名验证。示例仓库列表可以包含以下路径，按现场的仓库目录补全。

```text
/mnt/openwrt-target/base/packages.adb
/mnt/openwrt-target/routing/packages.adb
/mnt/openwrt-target/kmods/packages.adb
```

将仓库列表路径和包名替换为现场所需的值。示例的原 SmartDNS 来自 OpenWrt 官方仓库。

```sh
repos=/tmp/openwrt-target-repositories
APK_CONFIG=/dev/null apk --network=no --repositories-file "$repos" update &&
APK_CONFIG=/dev/null apk --network=no --repositories-file "$repos" add ip-full curl ca-bundle jsonfilter smartdns bind-dig flock coreutils-timeout iputils-arping &&
APK_CONFIG=/dev/null apk --network=no --repositories-file "$repos" list --installed smartdns
```

核对 SmartDNS 来源和版本后，进入设备上存放完整 Release 介质的目录。

```sh
sha256sum -c SHA256SUMS && sh install.sh --allow-local-unsigned &&
routepolicyctl init-repair --json
```

## 首次配置与确认

安排单人维护窗口并保留带外控制台。向导打开时只读；核对接入、默认出口、策略出口、管理地址、DNS、规则与来源，然后预览实际配置差异，再明确应用。

应用可能改变地址、DHCP/IPv6 服务及 DNS 所有权。按提示重连目标管理地址并确认；180 秒总窗口不会因刷新而延长，超时回滚。冲突或请求超时时先读状态，不重复盲点应用。终端网关与 DNS 仍须由管理员或现有 DHCP 指向旁路由。CLI 参数及确认边界见 [首次初始化](README.md#首次旁路由初始化管理员-cli)。

## 日常管理与排障

- “运行状态”查看本机、可见终端、服务与包版本。写权限账户可验证、重新应用、启用或停用。应用失败后可重试“启用并应用”。
- “SmartDNS”保存候选、验证再应用。初始化事务期间其他写入口受门禁限制；不要并发修改网络与 DNS。
- “流量与集合”查询生效集合、设备速率和可选的按源 IP 统计。路由器本机 IPv4 分流与按源 IP 统计均默认关闭，分别开启。

### 本机与可见终端

页面可见时，每次采样完成后间隔 10 秒读取本机快照，手动刷新与已有请求共用同一个读取入口。隐藏页面会暂停，恢复后 CPU 使用率先显示“采样中”，同一次开机内获得两次样本后再计算。负载单独显示 1、5、15 分钟值。根挂载可写时显示其可用空间，overlay 根使用 `/overlay` 的可用空间。只读或无法确认时显示“不可用”。温度可用时来自内核 `thermal_zone0`。

可见终端按 RoutePolicy 配置的接入角色解析实际 L3 设备，并在该设备内按 MAC 合并地址。本机地址与上游网关有单独标记。只有当前内核标为 `REACHABLE` 的邻居可显示“可达”。已有的陈旧邻居、默认 `/tmp/dhcp.leases` 中的租约和过期记录只显示最近可见或状态未确认。“最近观测”显示读取本机资料的时间。SmartDNS 接管或缺少 DHCP 租约时，邻居表仍可显示静态地址终端。

租约只用于可证实的接入 IPv4 网段。有效租约与另一 MAC 的未确认邻居争用同一地址时，地址只在租约对应的设备行显示，并标记冲突，流量归属保持未确认。若内核确认邻居为 `REACHABLE`，采用内核确认的 IP/MAC 关系。

### 站点流量采样

在“基础设置”打开“允许本地站点流量采样”并保存应用，到“流量与集合”点“采样 6 秒”。也可运行 `routepolicyctl site-sample --json`。每次只在一个 LAN 接入设备订阅本机 Unix socket，同一时间最多一个采样者。LuCI 后台采样，期间可继续使用原有 RPC。单次结果仅在内存中等待取回，最多保留 4 秒，页面只显示最近一次聚合。关闭开关立即阻止新请求和结果读取，已开始的窗口最多采集 6 秒后释放数据源。

可选组件为 OpenWrt 25.12 x86_64 官方包 netifyd 4.4.7-r2（GPL-3.0-or-later）。RoutePolicy 包不依赖或分发该组件。上游包的默认 UCI 会启用自动识别接口，API 更新也有单独的开关。首次安装前准备好本地配置；隔离验证使用 `apk add --no-scripts netifyd`，跳过安装脚本并单独核对依赖。已有 Netify 实例请由其管理员决定是否改用下述模式。上游使用全局 PID/status 路径，同一系统只运行一个实例。

管理员先核对 LAN 的 `l3_device`（例如 `ubus call network.interface.lan status` 中的 `br-lan`），创建运行目录 `mkdir -p /var/run/netifyd` 后，以如下参数运行，或让现有服务管理器传入完全相同的参数：

```sh
/usr/sbin/netifyd -R -c /usr/share/routepolicy/netify-local.conf -t --thread-detection-cores=1 -I br-lan
```

将最后一个参数换成实际接入设备。随包 profile 固定为单个 Unix socket，禁用云 sink、Netify API 更新、DNS 提示、原始数据保存、外部插件和流量历史。订阅者核对内核提供的对端进程、程序、参数、profile 与实际消息版本和本地状态。配置不符时显示不支持。Netify 的 `--disable-sink` 会修改上游配置并退出。服务的安装、启停和开机配置由管理员管理；关闭或卸载识别源后，终端、接口和 nft 统计仍使用各自的数据源。

只采信同流明文 HTTP Host，并在内存中核对 HTTP URL 的完整 authority 与可选端口，随后丢弃 URL。映射来自各服务公开的主站域名 [哔哩哔哩](https://www.bilibili.com/)、[腾讯视频](https://v.qq.com/) 和 [YouTube](https://www.youtube.com/)，按完整域名或点分子域匹配。变更映射需复核域名归属并更新边界夹具。共享 IP、DNS 查询、应用标签和 CDN 后缀均不作为站点证据。v4 的 SNI 可能是外层名称，TLS/ECH、QUIC 等只给协议或未知，未映射的 HTTP Host 留在未知项。同行聚合的是带该 Host 证据的连接字节，长连接复用期间的单个请求无法分摊。

字节取自单一 LAN 捕获点的包长度，含可见的二层首部；分段、网卡填充、卸载和迟报会影响覆盖。只在同一采样内计算已识别占比，用已有累计值定位不重叠的增量。途中加入的旧流先建立基线，站点元数据可能不会重报，后续只能列入未知；首个跨窗区间、丢失区间和暂未上报的末尾字节不会补算。只在同流的远端类型、LAN 本机 MAC 和对侧 MAC 支持方向时记入具体接入终端。其他已证实区间保留在总体，方向不明时单列，实际出口始终显示未知。结果不含 URL、访问域名、包、流键或历史。

探针上限 1,024 条流，单个检测线程、每流最多检查 24 包，抓取长度上限 1,536 字节；采样者每窗最多接收 4 MiB、1,024 个流键、4,096 个增量事件和 16 个具名终端，超限、报告的丢包和窗口缺口在结果中标示。探针持续成本属于管理员启动的服务。

### 终端流量

| 页面列 | 地址族与计量层 | 窗口与覆盖 |
| --- | --- | --- |
| 接口 RX / TX | 内核设备层，含各 IP 地址族及非 IP | 自设备计数器起点累计，共用 L3 设备只采一次。速率基线在启动、设备或角色变更、计数回退、采样间断时重建。 |
| 终端累计 | nlbwmon 连接跟踪 L3，IPv4、IPv6 分开 | 采用组件当前账期，按清单中当前可归属的 MAC/IP 汇总。速率使用不同样本的精确字节差和实际间隔，重启、角色、归属地址、账期或计数回退会重建基线。组件未安装、未启用或读取失败时仍可使用终端清单和接口统计。 |
| 终端路径 | nft IPv4 路由转发 L3，常规 fw4 转发过滤之后、出站 SNAT 之前 | 按活动连接方向累计，连续闲置 300 秒后过期，重新应用时清空。上传记录实际出设备，下载记录回包实际入设备。共用设备结合目的地址、路由下一跳和回包来源 MAC 区分流量是否经网关转发。访问共享 LAN 上的网关自身按本地路由转发显示，缺少充分证据的角色显示未知。 |

路径列只覆盖从受管 LAN 发起、可与当前可达终端关联的 IPv4 转发。纯交换、绕行、本机输入与输出、外部发起的连接、已卸载包以及过期或缺乏归属证据的回程在覆盖范围外。设备的转发 hook 字节可能和线上抓包的字节存在差异，例如以太网开销、分段及丢包。接口下线或下一跳角色不明确时，页面不会将策略匹配解释为实际出口。各列的字节独立展示，未知量不会通过总量相减补齐。

`source_accounting` 控制 nft 路径和原有源地址统计。三个计量集合及一个共享目的地址证据集合各限 512 键，共 2,048 个活动键与至多 54 KiB 键数据，另有内核集合索引和计数器开销。每个集合最多读取 96 KiB，页面每 10 秒自动采样，可手动刷新。每次输出最多 256 条路径、每终端最多 24 条。集合或输出到限会降低归属覆盖，转发继续。关闭并重新应用会移除路径计量的集合和转发链。

终端账期使用 nlbwmon 自带的本地只读 socket 汇总。每次最多读 16,384 条记录，聚合数组最多 640 KiB，最多输出 1,024 组或 120 KiB。计量组件需要有界的数据库记录设置。达到组件自身记录上限时，旧行可能已被淘汰，累计标记为部分可见，速率暂停并重建差分基线。RoutePolicy 保留组件原有启停、网络、账期、历史与计数器配置。

打开、轮询和刷新只读取本机已有记录。单项来源有 1 秒运行时限，预留最多 1 秒终止时间。邻居表和租约各最多读取 64 KiB，单个终端来源最多解析 512 条记录，列表最多显示 128 行和 256 个地址，每行最多 8 个地址。来源缺失或达到上限时页面会提示，其他可用来源仍可展示。

```sh
routepolicyctl status --json
routepolicyctl system-snapshot --json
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
