# OpenWrt 25.12.0 双出口首次配置与双向切换实测

下文 A 为独立普通 WAN，B 为 LAN 同时承载接入和普通出口的单臂模式。两种模式始终保留独立的手机策略口。

## 实验环境

使用官方 `openwrt-25.12.0-x86-64-generic-ext4-combined.img.gz`，按同一发布目录的 `sha256sums` 检验，解压后给每台来宾创建独立 qcow2 写时复制磁盘。来宾报告 OpenWrt `25.12.0 r32713-f919e7899d` 和内核 `6.12.71`。原尺寸根分区为 98.3 MiB，实际 6,656 inode。扩容对照从同一已核验镜像复制，保留 DOS 磁盘标识、启动分区及 rootfs 起始扇区，仅扩展根分区及其中 ext4 的块和 inode 容量。[官方镜像与摘要目录](https://downloads.openwrt.org/releases/25.12.0/targets/x86/64/)

本记录对应 [#66 双模式后端验收](https://github.com/FelixJI/openwrt-routepolicy/issues/66)。环境复用 [隔离启动器](openwrt-lab.md) 的网络命名空间、磁盘、受控服务、抓包、串口和停止流程。每套命名空间仅有 `lo`，IPv4、IPv6 均无默认路由。每套同时启动一台 DUT 和一台真实 OpenWrt 客户端。原尺寸及扩容对照用 QEMU 8.2.2 的 KVM，`info kvm` 实报启用。只给本次非 root QEMU 进程访问 `/dev/kvm`，无宿主网卡桥接。TCG 调试对照在原厂盘复现旧包容量故障。

将固件版本匹配的官方签名索引及对应依赖的原始 APK 放入 `served/`。在来宾把这些入口写到临时索引文件，向 APK 传入 `--repositories-file`。保留原厂信任密钥和系统仓库配置。DUT 安装 `ip-full curl ca-bundle jsonfilter ubus uci smartdns bind-dig flock coreutils-timeout iputils-arping luci-base rpcd-mod-ucode`。客户端安装 `ip-full curl bind-dig coreutils-timeout`。抓包由 QEMU 写到宿主侧实验目录，探针放在来宾 `/tmp`。候选双包通过同次 SDK 构建的完整介质及 `sh install.sh --allow-local-unsigned` 安装。每次安装均核对检验清单、`apk list -I routepolicy luci-app-routepolicy`、`ubus list`、原生 `routepolicy.main.enabled=0` 及 `init-status phase=absent`。

## 接线

| 链路 | 虚拟连接及地址 |
| --- | --- |
| 公用以太网 | 客户端 eth0、DUT eth0 和普通上游同一二层，客户端 `192.168.1.99/24`，普通上游 `192.168.1.254`。DUT 厂址 `.1`，单臂直接首次测试改 `.16`。 |
| 独立普通 WAN | 独立 DUT 起始 `eth1`，DHCP `10.21.1.15/24`、网关 `10.21.1.2`。 |
| 策略口 | 独立 DUT `eth2`，单臂 DUT `eth1`。两者均 DHCP `10.21.2.15/24`、网关 `10.21.2.2`。 |
| 单臂后新增普通 WAN | 第一张新卡 `eth2`，静态 `10.21.4.16/24`、网关 `10.21.4.2`。回单臂后再插 `eth3`，静态 `10.21.5.28/24`、网关 `10.21.5.2`。 |

另建实验目录，将 [隔离启动器](openwrt-lab.md) 的 `openwrt-lab.py` 和 `controlled-services.py` 复制到临时目录。修改副本的 `qemu_args()`，将 DUT 与客户端的 LAN socket 都改为 `connect=127.0.0.1:21821`。在原有 `unshare --net` 后、启动 QEMU 前，于同一命名空间由非 root 进程监听该端口，并做三端口 MAC 学习交换。QEMU socket 帧为 4 字节大端长度加以太网帧。收到帧后学习源 MAC。已知单播只发给目标端口，组播和未知单播发给源端口之外的连接。两个来宾的 LAN e1000 分别接一个 socket，第三个 socket 通过专用 QEMU hub 连接普通上游的 slirp，避免把客户端到 DUT 的已知单播投递给 slirp。其他端口和身份校验沿用启动器。用原有 `start()` 启动交换程序，等待 21821 开始监听，然后启动来宾和随附服务。为各 e1000 设备指定 monitor id `lannic`、`wannic`、`policynic`，后续按 id 切换载波。

普通上游在 DUT QEMU 增加以下网络后端。该 hub 只连接普通上游和交换端口，无来宾网卡。

```text
-netdev socket,id=upstreamcable,connect=127.0.0.1:21821
-netdev hubport,id=uppercableport,hubid=0,netdev=upstreamcable
-netdev user,id=sharedup,net=192.168.1.0/24,host=192.168.1.254,dhcpstart=192.168.1.200,ipv6=off
-netdev hubport,id=upperport,hubid=0,netdev=sharedup
-object filter-dump,id=capsharedup,netdev=sharedup,file=shared-upstream.pcap
```

独立 DUT 首次引导沿用启动器的三张卡。单臂 DUT 第一次厂商引导仅有 eth0，确认出厂 UCI 没有 `network.wan` 且 main 没有默认路由后，用隔离 QEMU monitor 热插策略设备。确认其 MAC 与 eth1 一致且处于 DOWN，保持 DUT UCI 原样。两条产品链路分别对应同一端口上的 LAN/普通上游及独立策略口。后续可用同法热插两张不同网段的普通 WAN，依次用后端 id `u4`、`u5`，设备 id `u4nic`、`u5nic`，MAC 尾号 `00:41`、`00:51`。

```text
netdev_add user,id=policy,net=10.21.2.0/24,ipv6=off
object_add filter-dump,id=cappolicy,netdev=policy,file=policy.pcap
device_add e1000,id=policynic,netdev=policy,mac=52:54:00:21:00:02
```

客户端使用文档中的静态方式校准，将管理连接和默认路由都指向当前 DUT 管理地址，控制口保持 `defaultroute=0` 和 `peerdns=0`。测试用密钥仅放在两台合成来宾，客户端用 `dbclient -y -i /root/.ssh/goal68_dut root@MANAGEMENT` 连接 DUT。对每次确认发起独立的新 LAN SSH 会话，从 DUT 本机候选文件读 token。两端均保留带外串口。证据包含 LAN 真实 TCP 22 握手和 DUT 管理入口所见 `SSH_CONNECTION`。

## CLI 与报文

下列各行是对应拓扑的参数。定义 `D='198.18.0.1#25353'` 和 `P='203.0.114.1#25353'`。

```sh
lan wan rp_init_policy policy eth2 dhcp - - - - - "$D" "$P" -
lan lan rp_init_policy policy eth1 dhcp - - - 192.168.1.16 24 "$D" "$P" 192.168.1.254
lan lan rp_init_policy - - - - - - - - "$D" "$P" 192.168.1.254
lan wan rp_init_policy - - - - - - - - "$D" "$P" -
lan rp_init_default rp_init_policy default eth2 static 10.21.4.16 24 10.21.4.2 - - "$D" "$P" -
lan rp_init_default rp_init_policy default eth3 static 10.21.5.28 24 10.21.5.2 - - "$D" "$P" -
```

逐行选取以上对应拓扑的参数，分别执行 `routepolicyctl init-preview` 与 `routepolicyctl init-prepare`。每轮预览前后对照 UCI、`ip -4 route show table main`、`ip -4 rule` 与 `nft -s list ruleset` 的内容。把 prepare 收据保存到来宾 `/tmp`。用 `routepolicyctl init-apply` 应用 token，收据到 `pending` 后从客户端新 SSH 执行 `routepolicyctl init-confirm`。检查第一条 SSH 确认的退出码为 0 且收据阶段为 `confirmed`。通过带外通道复核 active。

使用 `routepolicyctl user-list write ipv4-policy` 写 `203.0.115.19/32` 和 `203.0.114.1/32`，用 `user-list write domain-policy` 写各轮 `*-policy.lab19.test`、`*-policy-tcp.lab19.test` 精确域名。按 [受控服务](openwrt-lab.md#受控服务和取证) 从客户端执行 HTTP `curl`，为每轮使用不同的路径。普通目标 `203.0.114.17:18080`，静态策略目标 `203.0.115.19:18080`，域名策略目标 `203.0.115.18:18080`。从客户端用 `dig -p 25353` 分别请求两侧直接 UDP，随后经 DUT 管理地址的 53 口分别测试默认及策略域名的 DNS TCP/UDP。另从 DUT 用系统解析器和带域名的普通 HTTP 请求验证 bootstrap。按每轮探针前后 pcap 字节位置筛选包，核对 TCP SYN/SYN-ACK/HTTP 200、UDP 请求和回程、NAT 源与策略实际出口。TCP 查询的客户端传输可为 TCP，fixture 配置的 SmartDNS 上游仍为 UDP。统计 LAN 口 DUT 源地址的 ICMP type 5。

断链通过 `set_link <NIC-ID> off/on`，确认 netifd 已撤路由后再发新连接。普通 WAN 断链时执行 `ubus call network.interface.rp_init_policy renew`，在策略口检查 DHCP Request/ACK 的 xid 一致。策略断链时验证 table 中黑洞、普通 TCP 继续与普通口无政策目标探测，恢复后发起新政策 TCP 连接。显式设备下载通过 `curl --interface <策略设备>` 请求策略业务目标。

在每次确认后读取 main、RPDB、策略表、SmartDNS 绑定、`fw4 check`、容量及已授权动线。比较人工条目，并在 firewall 放入一个唯一的无关禁用段作为保留对照。退出按 `exit-preview`、`exit-prepare`、`exit-apply TOKEN`，从客户端再以 SSH 进入厂址。比较恢复后原厂 network、DHCP、firewall 和 SmartDNS 的 UCI 语义及普通默认路由。

### 切换中冷启动与手机断链

从确认的独立模式发起独立→单臂切换。收据到达 `pending` 后保持原独立 WAN 接线，通过 DUT monitor 依次执行 `set_link policynic off` 与 `system_reset`。从客户端在重启与回退过程中交替新建两条 HTTP 连接。用普通目标的 HTTP 200 证明普通 WAN 已上线。用 LAN pcap 里的静态策略目标 SYN 证明客户端实际发出了新连接。该目标在 `wan.pcap` 和 `shared-upstream.pcap` 均应为零，并在 DUT 读取运行态。

```sh
routepolicyctl init-status --json
ubus call network.interface.rp_init_policy status
ip -4 route show table main
ip -4 -N route show table 200
ip -4 -N rule
nft list set inet routepolicy static_policy4
nft list chain inet routepolicy classify
ip -4 route get 203.0.115.19 from 192.168.1.99 iif br-lan mark 0x100
```

链路恢复前核对无手机 IPv4、静态分类已生效，且已标记 FIB 使用黑洞。用 monitor `set_link policynic on` 恢复手机链路。核对 DHCP Request/ACK 的 xid 一致、回执自动收敛到上一确认代际、策略设备绑定恢复、SmartDNS 就绪。再探测普通与策略的真实 HTTP 和 DNS，核对出口及回程。

### 正式声明导出与恢复

从已确认实例运行 `routepolicyctl config-export >portable.rpconf`，只在实验室内传递这份合成文件。选择已安装双包且停用的单臂实例，执行以下命令。第 14、15 列分别明确确认接口映射与不可移植 SmartDNS 字段。第 16 列为共享普通网关。

```sh
routepolicyctl config-import --json <portable.rpconf
printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
  lan lan rp_init_policy policy eth1 dhcp - - - 192.168.1.16 24 \
  '198.18.0.1#25353' '203.0.114.1#25353' 1 1 192.168.1.254 |
  routepolicyctl restore-prepare --json >/tmp/candidate.json
routepolicyctl init-apply "$(jsonfilter -i /tmp/candidate.json -e '@.token')"
```

导入及准备应保持停用、管理地址和 main 路径原样。应用到 `pending` 后再从客户端通过实际 SSH 完成 `init-confirm`，用 `restore-status --json` 核对 `declaration_phase=committed`，并重新探测清单分类、DNS、源 NAT 和回程。

## 实测结果

### 手机断链跨冷启动与恢复

`d1b2d7b071abf911a44f2b300f00d4564f1237de` 在原尺寸 A 经正式安装器安装，直接首次配置及实际 LAN SSH 确认 RC0。其后的 A→B 达到 `pending`，DUT 保持后备普通 WAN 接线并关闭手机载波，以 QEMU `system_reset` 中断。新开机过程中以单调 uptime 记录如下。

| DUT uptime | 实际读回 |
| --- | --- |
| 11.31 s | 手机载波 0。main 尚无默认路由，fwmark 规则尚未出现，table 200 已有黑洞，nft postrouting 有严格策略出站 drop。 |
| 13.78 s | main 的普通默认路由指向 `10.21.1.2 dev eth1`，fwmark rule `12000` 已回到 table 200，黑洞保持。仍等待手机 IPv4。 |
| 36.64 s | 手机仍离线，回退持续在 `rolling_back`，nft 严格出站 drop 和标记黑洞保持。 |

16 轮客户端新连接中，普通 WAN 上线后的 10 轮对照连接均在 `wan.pcap` 实拍 SYN、SYN-ACK 与 HTTP 200。静态策略探测全部无 HTTP 响应，LAN 抓到 15 个发往 `203.0.115.19:18080` 的 SYN。独立普通 WAN、共享上游及手机三侧均无该策略目的的包。严格出站 drop 计数在所取样本为零。普通 WAN 可用时已经恢复标记路由，实测转发由黑洞阻断。

手机重接后抓到同 xid 的 DHCP Request/ACK。47.53 秒读回自动 `rolled_back`，active 与故障前确认代际一致，`iif lo oif eth2` 及经 `10.21.2.2` 的策略路由恢复。50.02 秒 DNS 状态为 `ready`。重新探测的管理、普通及策略新连接、两组 SmartDNS TCP/UDP、系统解析与 HTTP 均成功，实拍 NAT 源和回程一致。原厂 98.3 MiB 根分区恢复后可用 50.7 MiB，`statvfs` 报 2,164 / 6,656 inode 可用。BusyBox 的 `df` 无 `-i` 选项。

本版首次配置后有一次 SmartDNS 普通 UDP 探针超时。LAN 抓到查询，普通上游未抓到该查询。该轮普通 TCP/DNS TCP、策略及直接上游 UDP 都成功。冷恢复后的新名字 DNS UDP 与 TCP 及实际回程均已通过。

### 正式声明原样往返

`4b26b852b8ff39012fe991a478f7d7c051455b65` 的两台原尺寸实例均从未安装双包的原厂状态开始。独立实例第一次实际 SSH 确认 RC0，导出原样 schema 1 声明含 14 个绑定字段。单臂实例原样导入与准备恢复后保持停用，管理仍为 `192.168.1.1/24`，main 无默认路由。显式映射到 `192.168.1.16/24` 和 `192.168.1.254` 网关后应用，第一条真实 SSH RC0，`declaration_phase=committed`，原域名与 IPv4 清单可读。实拍普通及策略 TCP/UDP、两组 SmartDNS、管理及系统 DNS/HTTP。普通 NAT `192.168.1.16`、策略 NAT `10.21.2.15`，DUT ICMP Redirect 为零，恢复后剩余 3,562 inode。

### 两种起点的双向切换


| 构建与环境 | 实测结果 |
| --- | --- |
| `3aa82e8`，官方原尺寸 TCG | 两个干净首次均真实确认，实拍普通及策略回程。独立起点首次 A→B 时旧确认归档复制在 `confirmed-record/fields/99` 起报 ENOSPC。正式 `init-recover` 重试仍 RC1，阶段保持 `confirming`。实测 6,656 inode、可用 0，同时仍有 11,000 个可用 4 KiB 块。`current` 占 7,600 KiB（1,911 文件和 273 目录），已存 `confirmed` 占 9,080 KiB（2,610 文件和 373 目录）。 |
| `bbd0b3c`，扩容 KVM 对照 | 两个干净首次。A→B→A、B→A→B 及不同实体普通出口，均真实确认并通过 TCP/UDP、SmartDNS、NAT、回程和管理探针。手机断链使策略表只余黑洞，普通连接仍通、普通口未观察到已识别策略连接，重连后新策略 HTTP 200。普通 WAN 断链叠加手机真实续租时，main 无默认路由，未标记本机及转发普通 TCP/UDP 均阻断，策略口无对应普通包。策略 DNS 和显式绑定策略口的 HTTP 成功。 |
| `bbd0b3c`，原生兼容及运行态变更 | 确认后 11/13 字段分别通过只读预览、准备、应用及真实 SSH 确认，11 字段继承两组受管 DNS。普通应用改表 201 及优先级 12100 后，两类 RPDB 规则各一条，旧表 200 无路由。fw4 reload、SmartDNS restart、续租及重启后复核目标表和绑定，重启早期等待并在核查时 `DNS ready`，实际绑定下载 HTTP 200。 |
| `c58ec06`，官方原尺寸 KVM | 多轮切换成功收敛并正常退出。真实 SSH 首个回执曾因确认进程禁用 glob 时把 `origin/*` 当作字面路径而 RC1，真实 `ash -x` 观察到该测试后立即报确认提升未完成。守卫收敛到同一已授权候选。旧确认失败不能作为首次 SSH RC0 通过。 |
| `09d8b5d7472d03632765defc64497fe83b453b0d`，官方原尺寸 KVM | SDK 同 SHA 双包 `0.3.3-r2`。两份干净首次均首次 SSH RC0。独立 A→B→A 两次首次确认均 RC0，逐轮报文、关闭旧物理口、规则和无关禁用段保留均通过。可用 inode 从安装前 5,279 到首次 3,422、A→B 1,948、B→A 1,783、退出后 3,582。退出 `exited`，由同一 pristine 快照带外导出核对四个原生 UCI 包（过滤明确注入的一段）及 main 相同，实际 SSH 回 `.1`。 |
| `ba4b7e1890bf4236714f0d640dbf0aee4ba4d180`，官方原尺寸 KVM | 两份干净首次和 A→B→A、B→A→B、新热插 eth3 均第一次实际 LAN SSH 确认 RC0。逐轮探测普通及策略 TCP/UDP、SmartDNS、NAT、回程及管理 SSH。独立实例首次、转单臂、回独立及退出的可用 inode 依次 3,434、1,921、1,768、3,582。单臂实例首次、转独立、回单臂、改用不同热插普通口及退出依次 3,575、1,924、1,897、1,779、3,560。两台退出均 RC0，经实际 SSH 回厂址 `192.168.1.1`。与同机 pristine 对照，确认恢复后四个 UCI 包及 main 一致，并保留特意加入的无关禁用防火墙节。 |

使用最终运行态构建 `d1b2d7b071abf911a44f2b300f00d4564f1237de`，两台原尺寸 DUT 各自从 pristine 以正常入口安装双包，重跑 A 首次→B→A 和 B 直接首次→新建独立 WAN→B。六轮首条实际 LAN SSH 确认均 RC0。单臂起点在独立口未接入时被预览拒绝，热插 `eth2` 并配置 `10.21.4.16/24`、网关 `10.21.4.2` 后通过。两个单臂确认点都断开已不承担普通出口的旧独立网卡，再继续真实业务验证。

| 干净起点 | 普通出口实拍 NAT 源 | 各轮剩余 inode |
| --- | --- | --- |
| 独立 A | `10.21.1.15` → `192.168.1.1` → `10.21.1.15` | 3,434 → 1,948 → 1,771 |
| 单臂 B | `192.168.1.16` → `10.21.4.16` → `192.168.1.16` | 3,587 → 1,948 → 1,912 |

六轮均实拍普通和策略 TCP SYN、SYN-ACK、HTTP 200 及直接上游 UDP 请求回程。策略 NAT 始终为 `10.21.2.15`。管理 SSH、SmartDNS 两组 TCP/UDP、系统 DNS 与域名 HTTP 均通过，DUT 发出的 ICMP redirect 为零。出站 guard 识别各自的策略设备。人工域名与 IPv4 清单以及无关的禁用防火墙段均保持。单臂实例从独立 WAN 切回 B 的第一次普通 SmartDNS UDP 请求超时，随后以新 DNS 名字和新连接重跑整轮，抓到两侧 UDP 请求回程及全部成功结果。该重试未修改产品配置。

### 已确认配置的运行中断链与本机分流

`d1b2d7b` 的已确认独立模式中，关闭手机载波，main 普通默认仍为 `10.21.1.2 dev eth1`，mark 规则与策略黑洞保持。客户端实拍策略探测 SYN 进入 LAN，普通 WAN、共享上游和手机侧对应策略包均为零，普通 HTTP 有完整回程。接通手机后策略路由与 `iif lo oif eth2` 恢复，新策略连接完成 HTTP 200。

随后断普通 WAN 并执行 `ubus call network.interface.rp_init_policy renew`，手机链路实拍同 xid DHCP Request/ACK，main 无默认路由。两种未标记普通 TCP（DUT 发起、客户端转发）均阻断，策略口没有对应包。DUT 的 `curl --interface eth2` 和客户端去策略上游的 UDP 真实回程成功。接通普通 WAN 后普通网关及新普通 HTTP 恢复。

同一网关对静态策略目标 `203.0.115.19` 验证本机分流。关闭 `route_local_traffic` 时，DUT 未绑定的新连接从普通口以 `10.21.1.15` 成功获取 HTTP 200。开启并正常应用后，nft output 开始分类，策略口实拍同个新连接的 5 个 SYN，源仍为 `10.21.1.15`，普通口无该连接。手机侧未见 SYN-ACK，请求 RC28。此轮证明开启时改从策略口发出，实际回程验证失败。随后还原原设置。

在原尺寸干净 DUT 正常安装 `4ce9356c006d276896c54aefe75dc3b62fecfe99`，完成直接独立模式及首次实际 LAN SSH 确认后复验本机分流。依次设置 `route_local_traffic=0`、`1`、`0`，每次提交 RoutePolicy 的 UCI，运行 `routepolicyctl apply --json`，从 DUT 用未指定接口的 `curl` 向同一静态目的地址发起新 TCP。三轮分别在普通 WAN、手机口、普通 WAN 抓到完整 SYN、SYN-ACK 和 HTTP 200，源依次为 `10.21.1.15`、`10.21.2.15`、`10.21.1.15`，另一出口没有对应目的流。开启时本机普通流量仍从普通 WAN，客户端转发的策略流量仍从手机口，管理 LAN SSH 成功。记录了当前 nft 的本机源 NAT 及严格出站规则。

### 既有内部目的的普通转发与 NAT 边界

同 `4ce9356`，在 A→B→A 两次实际 LAN SSH 确认中，使用当前普通网关的合成地址和夹具 HTTP 21799，保持本机分流开启。A 及返回 A 后，客户端经独立普通 WAN 访问 `10.21.1.2`，实拍源 `10.21.1.15`。A 的 DUT 本机访问同目的也从该普通路径完成。B 的客户端直接访问二层同网段 `192.168.1.254`，实拍源为客户端 `192.168.1.99`。在客户端执行 `ip -4 route replace 192.168.1.254/32 via 192.168.1.1 dev br-lan` 强制经 DUT 后，已受管接入前缀内客户端的上游源为 DUT `192.168.1.1`。B 的 DUT 本机直接访问同目的也用该普通源。各轮实际捕获完整 TCP 握手、HTTP 200 和回程，手机口均无对应流量。[既有单臂原生实验](init-openwrt-25.12.0.md)

负例使用相同 B 的 /32 路径。在客户端临时添加接入前缀外的测试源 `192.168.2.99/32`，用 `curl --interface 192.168.2.99` 发起新连接。原生同区转发允许此次 HTTP，但在共享上游的 SYN、SYN-ACK 和 HTTP 200 中保留该源，未取得 RoutePolicy 受管的 NAT。测试后撤销客户端临时地址和 /32 路由。公开静态清单入口拒绝把这两个内部网关加为策略目标，并保留原清单。两种模式实际 nft 的普通受管转发及 NAT 均限 `192.168.1.0/24`。RFC1918 目标在分类前段退出，也在本机策略源 NAT 中被排除。该实验覆盖现有私网普通网关与同层 LAN 路径。

### 已确认配置的常规冷启动

同 `4ce9356`，保持已确认的独立模式。通过 monitor 关闭手机载波并冷启动，期间维持原普通 WAN 与客户端接线，不创建新候选。9.20 秒看到 table 200 黑洞与严格出站 guard，11.50 秒看到 mark 规则，13.93 秒开始普通 WAN 已有默认路由。16 轮客户端探测中 11 轮普通业务具有真实 SYN、SYN-ACK、HTTP 200。静态策略目的在 LAN 有 16 个 SYN，普通 WAN、共享上游、手机侧均无对应包。整段回执为 `confirmed`，DNS 在等待策略 DHCP 时暂缓。

恢复手机时实拍同一 xid 的 DHCP Request/ACK。42.81 秒看到策略默认路由及 `iif lo oif eth2` 恢复，45.15 秒 DNS `ready`，active 仍是此前已确认代际。普通和策略真实 TCP/UDP、SmartDNS 两组、系统解析和实际 HTTP 回程及管理 SSH 均通过。抓包仍显示普通与策略各从本出口及对应 NAT 源发出。

### 故障注入及早期候选取证

- 同 `d1b2d7b`，原尺寸单臂 DUT 从 pristine 正常安装后首次 apply 到达 `pending`。开机 395.22 秒采样，回执余 171 秒。保持接线且不执行确认或人工恢复，开机 575.65 秒观察到 `rolled_back`、`failed_stage=confirmation-timeout`、空冲突。五个 UCI 配置和 main 与首次 apply 前逐行一致，active 未生成，真实客户端 SSH 回原厂 `192.168.1.1`，RC0。
- 同 `d1b2d7b`，独立→单臂只在 WAL 的 `firewall-check` 阶段注入一次 `fw4 check` 失败，单臂→独立只在 `reload:network` 注入一次 `ubus call network reload` 失败。候选均返回失败，阶段 `rolled_back`。两边分别验证同一 boot、上一确认 active、五个 UCI 配置与 main 完全相同，系统 DNS 和域名 HTTP 仍可用。
- 同 `09d8b5d` 首次应用实测单次 `fw4 check` 失败、单次原生 `ubus call network reload` 失败，以及受控普通 DNS 上游实际收包但不回应。阶段分别为 `firewall-check`、`reload:network` 和 `smartdns-verify`，均返回失败、阶段 `rolled_back`，五个 UCI 包语义和 main 回到首次应用前。可用 `PATH` 中的实验专用 `fw4` 或 `ubus` 包装器，仅在对应 WAL stage 消费一次标志后返回错误，后续操作转调原生 `/sbin/fw4` 或 `/bin/ubus`。DNS 用 [受控服务](openwrt-lab.md#受控服务和取证) 的 `blocked-default`。
- 同 `09d8b5d` 独立→单臂不确认，用未改动的原生确认期限等待守卫。结果 `failed_stage=confirmation-timeout`、`rolled_back`、旧 active 指针保持一致，五包 UCI/main 在 netifd 恢复后比对一致，实际系统 DNS 继续返回普通组结果。
- 同 `09d8b5d` 的单臂→独立在实际 `pending` 时 QEMU `system_reset`。回退到旧单臂 UCI/main 后仍有策略运行态恢复冲突。DHCP 之后已拿到 10.21.2.15 和 inactive Nexthop 10.21.2.2，但策略表只剩黑洞、SmartDNS 启动被挂起，显式 `init-recover` 仍 RC1。这条记录用于核对后续修正。
- 同 `ba4b7e1` 在两个切换方向分别到达 `pending` 后执行 QEMU `system_reset`，未人工运行 `init-recover`。新 boot 的约 5.6–6.3 秒采样显示策略接口尚未注册且 table 200 不存在。随后均自动进入 `rolled_back`，无恢复冲突。五个 UCI 包和 main 与上一确认状态一致。策略 DHCP 取得 `10.21.2.15/24` 后恢复 `default via 10.21.2.2`、`iif lo oif` 规则和就绪 DNS。真实客户端重新通过两条出口完成 SYN、SYN-ACK 和 HTTP 200。
- 同 `e58249854c0bb974ab256aad875e449ba1ed7717` 两个原尺寸首次均经正常安装和首次实际 SSH 确认。单臂首次的一次直接策略 UDP 探针超时，重新读回人工清单后新连接的完整 TCP/UDP、SmartDNS 和 NAT 取证通过。
- `e582498` 未通过手机断链后的冷启动验收：等待恢复时出现策略流量走普通出口。该构建未放行。
- 同 `e582498` 正式导出 schema 1 含 14 个 `binding`。单臂 DUT 正式退出后确认 `enabled=0` 并 SSH 回厂址。向该机的 `config-import --json` 送入未改动的合成导出，返回 RC1 和“非法旧设备绑定”。这条记录用于复核后续导入器修正。
- `ef43115` 仍未通过启动期间的严格出口门禁。它能够导入先前导出的声明，但导出时把已持久化参数的尾 TAB 误判为额外字段。后续用真实确认记录复验导出和恢复。
- 负例含自身网关、候选子网外网关、广播网关、策略与接入共用不合格设备、外部 RPDB、新出口未接线以及陈旧基线。包内签名依赖、正式 GitHub/SDK 和本地测试门禁的结论另由同一候选的持续集成及审阅记录提供。

### 范围

- IPv6 仅读回已有边界。完整 IPv6 分流、硬件卸载和真实设备部署依旧范围外。正式声明导出和恢复在原尺寸实测。额外第三方来源的逐项故障矩阵未在此记录重复演练。


## LuCI 双模式验收（#67）

浏览器验证使用同一官方原尺寸镜像的两份干净系统，各连接两台有独立 MAC 的 OpenWrt 客户端（`192.168.1.99`、`.98`）。两台 DUT 的产品初态均为未安装。在正常安装候选双包后，从客户端侧使用真实 Edge 登录 LuCI。A 起点选择已有独立普通 WAN 并新建 DHCP 策略口。B 起点只有共享 LAN 和策略口，在同一向导填写主路由 `192.168.1.254` 和管理地址 `192.168.1.16/24`。两台都通过 LuCI 人工规则页面保存了域名与 IPv4 规则。

下表为产品提交 `6651da67e9a5c3dd4e6927d6e3b565f4b75a1ab8` 的真实浏览器操作。每次先预览、准备、应用，再清除浏览器会话，从实际管理地址重新登录并通过页面确认。两台客户端分别发起新连接，在实际出口核对 NAT 源地址、TCP SYN 与回程 SYN-ACK、HTTP 200、UDP 与 DNS。两组 SmartDNS 都经过 TCP 和 UDP 查询，系统解析可用，DUT 无 ICMP Redirect。

| 实例与阶段 | 普通出口的抓包结果 | 策略出口 |
| --- | --- | --- |
| A 首次独立 | eth1，源 `10.21.1.15` | eth2，源 `10.21.2.15` |
| A 切单臂 | br-lan，源 `192.168.1.1`，经 `.254`，旧 eth1 断链后复核通过 | 保留 eth2 |
| A 切回独立 | 新热插 eth3，源 `10.21.5.28`，经 `10.21.5.2` | 保留 eth2 |
| B 首次单臂 | br-lan，源 `192.168.1.16`，经 `.254` | eth1，源 `10.21.2.15` |
| B 切独立 | 新热插 eth2，源 `10.21.4.16`，经 `10.21.4.2` | 保留 eth1 |
| B 切回单臂 | br-lan，源 `192.168.1.16`，经 `.254`，新独立口断链后复核通过 | 保留 eth1 |

两次失败均由真实浏览器发起。在独立实例切到单臂时，管理地址从 `.1` 改到 `.16`，新会话显示设备剩余 149 秒，随后设备报告剩余 27 秒。保持不确认，守卫自然超时，从原地址 `.1` 再次登录看到已回滚，普通路由恢复为 eth3 经 `10.21.5.2`。另一实例切往独立模式时，候选使用实验室不可达的默认 DNS 端口，服务核验失败并自动恢复。浏览器在 `.16` 显示已回滚，普通路由恢复经 br-lan 的 `.254`。两次均保留上次确认的配置，两台客户端重新验证普通和策略 TCP、UDP、DNS 与回程。

单臂实例断开手机策略链路后，两终端的普通 HTTP 继续往返。LAN 侧记录到六次策略请求，普通与手机出口侧均未观察到这些请求。重新接通后路由恢复。LuCI 流量页只列一次 br-lan，同时标为 lan、default；独立的 eth1 标为 policy。

真实浏览器还发现三个界面问题，修正后用产品提交 `81d12eca1e9338b663ad789de6215416ab58e43a` 定向复验。两口的单臂实例选择独立模式时，普通出口列表排除已确认的策略口，页面提示准备另一张物理网卡或 vNIC 并按 MAC 核对。候选因 DNS 校验失败而回滚后，重新登录仍有“切换网络模式”入口。通过基础设置仅开启按源 IP 统计后，六个必填布尔设置均保留，运行状态页的验证和重新应用均通过，四个终端归因集合存在。

在 `81d12ec` 的两口单臂实例中，Edge 验证了第三口热插前后的差别。热插前普通出口列表没有手机口，热插 eth2 后可新建静态普通出口，经真实重连确认成功。流量页一直保持打开：切换前 br-lan 同时承担 lan/default，切换后 br-lan 只标 lan，新 eth2 标 default。两个受影响设备的首个速率均显示“— / —”，随后的样本恢复实际速率。独立模式的两台客户端均显示 br-lan ⇄ eth2 普通流量和 br-lan ⇄ eth1 策略流量。切回单臂、断开已闲置的 eth2 后，普通上下行归因均为 br-lan ⇄ br-lan，策略上下行仍经 eth1。两个方向与实际报文一致。可选的 nlbwmon 未安装，页面如实报告缺失。部分早期派生统计的文件名曾重复使用，相关摘要已从保留的原始抓包重新计算。

在 `6651da6` 的已确认独立实例上，`routepolicyctl reload` 返回成功后立即用 QEMU `system_reset` 硬复位。冷启动后 dnsmasq 端口仍为 0，DNS 和策略表 200 恢复，两台客户端普通及策略 TCP、UDP、DNS 和回包通过。同一实例分别执行 fw4 和原生 SmartDNS 的 `reload` 后立即硬复位也通过。`81d12ec` 的共享实例正常重载并执行系统 `reboot` 后，启动 ID 改变，端口、DNS、表 200 和双客户端数据均恢复。

另做直接执行原生 SmartDNS 46.1-r1 `restart` 后立即强制断电的对照。该原生 stop/start 会分别提交删除和恢复 dnsmasq 的端口值。确认状态和回滚状态下都曾在重启后看到端口缺失；设备保留确认记录，启动检查报告 `boot-dns-admission`，DNS 与策略表未就绪。直接从回滚快照重启正常；原生 restart 恢复后先 `sync` 再强制断电也正常。运维手册记录了这项外部服务的持久化边界和恢复步骤。未放宽第三方字段冲突检查。

在单臂起点的实验实例上，从 LuCI 导出声明并完成正式退出。浏览器在原管理地址 `192.168.1.1` 新登录，后台最终返回 `phase=exited`、`job=done`。RoutePolicy 停用，dnsmasq 已启用并运行，普通默认路由恢复到首次配置前的无默认路由状态。

退出后在厂址真实重新登录，从同一份合成导出声明走正式导入、接口映射与准备。新会话从设备重新读取已准备候选，从目标地址重连并确认后 `declaration_phase=committed`，单臂默认路由与双客户端普通、策略和 DNS 回程均恢复。

产品提交 `2f9473fa41ba0b1605b3764ea901bc824c62f428` 另做向导定向验证。干净首次配置遇到 DNS 检查失败会回滚到原厂 WAN，RoutePolicy 保持停用且没有已确认实例。真实来源添加、删除各一次，Edge 均在原生 UCI apply 与 confirm 返回成功后才显示已提交。此时立即清 Cookie 并等待超过回滚期限，磁盘及全新会话均分别证实来源存在或删除。新静态普通出口的预览将网关标为候选，重新登录后可以从设备的候选摘要查看实际选择的接口与设备。在保全的外部 DNS 字段漂移条件下，新登录的向导显示启动检查失败、重试状态和失败阶段，并继续只读轮询。最新文案将模式确认与运行健康分开显示。
