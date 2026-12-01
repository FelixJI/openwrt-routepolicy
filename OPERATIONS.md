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

### 系统防火墙运行态维护

在 **服务 → 路由策略 → 系统维护 → 系统防火墙 fw4** 分别读取内核运行状态、开机启动状态和设备事务回执。切换需要 `luci-app-routepolicy` 和 `luci-app-routepolicy-firewall` 两组写权限。启停仅切换 `inet fw4` 的内核 dormant 标志。停用期间 fw4 的输入、转发、NAT 与端口转发规则暂停执行，已有连接可能沿用连接跟踪中的映射。

支持的管理拓扑是由静态 IPv4 直连 `lan` 管理口、已启用原生 fw4 和恢复守卫的设备。设备还须已有独立 `inet management_guard` 表，其唯一 `input` 链挂在 input hook、优先级 −10、默认丢弃，只放行回环，以及由该 LAN 设备、管理员源 IPv4、本机管理 IPv4 和实际 TCP 服务端口四项共同限定的访问。此表由站点管理员维护，切换程序只读取其实际规则。受管 IPv6 保障、自定义 include、额外表内对象、活动恢复或配置变更都会阻止切换。

1. 在带外控制台可用时点击 **预览切换** 并核对影响。60 秒内按预览切换。执行前设备会持久记录原表、启动身份和截止时间，并取得独立 procd 守卫送回的就绪回执。
2. 从同一个管理客户端和 IPv4 入口，在 80 秒内用新 TCP 连接确认。若浏览器复用了旧连接，复制页面上的 **重新连接后确认 fw4 操作** 链接，在已登录的新隐私窗口中打开并确认。链接持有本次回执，请仅在自己的管理浏览器使用。
3. 设备以单调时钟计时，确认窗口在第 80 秒关闭，守卫随即尝试唤醒原表，第 90 秒是设备恢复期限。刷新页面不会续期。守卫可在项目或原生 fw4 锁被其他进程占用时，通过内核代际检查唤醒与回执完全相符的原表。确认时会重新检查开机策略、配置回滚、软件包锁和直连管理保护。停用期间若管理员更改开机策略，守卫恢复本次运行防护，并保留管理员的开机选择。外部原生 reload 或设备重启后，页面显示重新核实的内核状态。
   执行进程挂起并占有专用事务锁时，守卫仍可在期限内核对并唤醒原表，页面显示“运行防护已恢复，等待原执行进程”。停用操作受内核绝对截止计时器限制，过期执行进程恢复后无法再提交本次停用。若设备在期限内仍无法核实归属或安全恢复，页面会显示“恢复超期，请使用带外控制台核对”。设备继续重试，请立即通过独立控制台核对。
   设备单独调度期限核对。管理口查询、外部规则回放和回执同步在另一进程进行。确认和守卫恢复会争用同一回执的单次裁决，守卫取得裁决后，暂停的旧确认无法再提交停用。
4. 出现恢复冲突时，从带外控制台查看 `nft -s list table inet fw4`、`fw4 print` 及 `/etc/routepolicy/state/fw4-maintenance/phase`。保留第三方更改，协调其所有者核对表实例与配置。基线恢复一致后可运行 `/usr/libexec/routepolicy/fw4-maintenance recover` 重新核对并恢复。OpenWrt 25.12 的原生 firewall 服务停止动作会清空全局 nft 表，请勿用它处理此回执。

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
