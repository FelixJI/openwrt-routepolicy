'use strict';
'require view';
'require ui';
'require uci';
'require routepolicy/api as api';

const UPDATE_SCRIPT = [
	'set -eu',
	'',
	'sysupgrade -b /tmp/before-routepolicy.tar.gz',
	'',
	'REPO=FelixJI/openwrt-routepolicy',
	'ASSET_URLS="$(wget -qO- "https://api.github.com/repos/${REPO}/releases/latest" \\',
	'  | jsonfilter -e \'@.assets[*].browser_download_url\')"',
	'',
	'cd /tmp',
	'rm -rf routepolicy-media',
	'mkdir routepolicy-media',
	'cd routepolicy-media',
	'printf \'%s\\n\' "$ASSET_URLS" | while IFS= read -r asset_url; do',
	'  case "$asset_url" in */routepolicy-*-openwrt-25.12-x86_64.tar.gz) continue ;; esac',
	'  wget -O "${asset_url##*/}" "$asset_url"',
	'done',
	'sha256sum -c SHA256SUMS',
	'',
	'# 仅从 0.3.3-r1 升级需先执行 /etc/init.d/routepolicy stop（旧回执未绑定 boot）；',
	'# 其他版本不要预先停止服务，安装失败时旧运行态应保持原样继续运行。',
	'sh install.sh --allow-local-unsigned',
	'ubus list | grep -qx routepolicy',
	'ubus call routepolicy status \'{}\''
].join('\n');

const ENABLE_COMMAND = [
	'routepolicyctl validate &&',
	'uci set routepolicy.main.enabled=\'1\' &&',
	'uci commit routepolicy &&',
	'/etc/init.d/routepolicy restart'
].join('\n');

function stateText(value, yes, no) {
	if (value === true) return yes || _('正常');
	if (value === false) return no || _('否');
	return api.safeText(value);
}

function statusRow(label, value, description) {
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, [ label ]),
		E('div', { 'class': 'cbi-value-field' }, [
			E('strong', {}, [ api.safeText(value) ]),
			description ? E('div', { 'class': 'cbi-value-description' }, [ api.safeText(description) ]) : ''
		])
	]);
}

function sampleCpu(system, previous) {
	const cpu = system.cpu;
	if (!system.boot_id || !cpu || !/^\d{1,16}$/.test(cpu.total) || !/^\d{1,16}$/.test(cpu.idle))
		return { text: _('不可用'), baseline: null };
	const total = BigInt(cpu.total);
	const idle = BigInt(cpu.idle);
	if (idle > total) return { text: _('不可用'), baseline: null };
	const baseline = { boot: system.boot_id, total, idle };
	if (!previous || previous.boot !== baseline.boot || total <= previous.total || idle < previous.idle)
		return { text: _('采样中'), baseline };
	const interval = total - previous.total;
	const busy = interval - (idle - previous.idle);
	return { text: busy < 0n ? _('采样中') : (Number((busy * 1000n + interval / 2n) / interval) / 10).toFixed(1) + '%', baseline };
}

function formatKib(value) {
	return Number.isFinite(value) ? (value / 1024).toFixed(1) + ' MiB' : _('不可用');
}

function formatUptime(seconds) {
	if (!Number.isFinite(seconds)) return _('不可用');
	return Math.floor(seconds / 86400) + _(' 天 ') + Math.floor(seconds % 86400 / 3600) + _(' 小时 ') + Math.floor(seconds % 3600 / 60) + _(' 分钟');
}

function trafficBytes(value) {
	return typeof value === 'string' && /^\d{1,24}$/.test(value) ? BigInt(value) : null;
}

function byteLabel(value, rate) {
	return value === null ? '—' : value.toLocaleString() + (rate ? ' B/s' : ' B');
}

function sampleUsage(snapshot, system, previous) {
	const accounting = snapshot.accounting || {};
	const source = accounting.terminal || {};
	const now = system.uptime_seconds;
	const baseline = new Map();
	const rates = new Map();
	if (source.state !== 'available' || source.saturated === true || !source.instance || !source.period_start || !system.boot_id || !Number.isSafeInteger(now))
		return { baseline, rates };
	for (const item of snapshot.items || []) {
		if (!item.identity) continue;
		for (const usage of item.usage || []) {
			const key = item.identity + '/' + usage.family;
			const window = JSON.stringify([ system.boot_id, accounting.roles, source.instance, source.period_start, usage.addresses ]);
			const upload = trafficBytes(usage.upload_bytes);
			const download = trafficBytes(usage.download_bytes);
			if (upload === null || download === null) continue;
			const old = previous.get(key);
			baseline.set(key, { window, now, upload, download });
			if (!old || old.window !== window || now < old.now || upload < old.upload || download < old.download) continue;
			if (now === old.now || (upload === old.upload && download === old.download)) {
				baseline.set(key, old);
				continue;
			}
			const seconds = BigInt(now - old.now);
			rates.set(key, { upload: (upload - old.upload) / seconds, download: (download - old.download) / seconds });
		}
	}
	return { baseline, rates };
}

function renderTerminals(snapshot, rates) {
	const headings = [ _('类型'), _('名称'), _('IP 地址'), _('MAC'), _('接入设备'), _('在线依据'), _('最近观测'), _('终端累计 · 上传 / 下载'), _('IPv4 转发路径 · 上传 / 下载') ];
	const kinds = { router: _('本机路由器'), gateway: _('上游网关'), client: _('终端'), unclassified: _('角色未确认') };
	const evidence = {
		local_address: _('本机接口地址'), default_gateway: _('默认网关地址'),
		neighbor_reachable: _('邻居可达'), neighbor_stale: _('陈旧邻居'), neighbor_delay: _('邻居待确认'),
		neighbor_probe: _('内核正在确认邻居'), neighbor_permanent: _('静态邻居记录'), neighbor_noarp: _('邻居记录'),
		lease: _('DHCP 租约'), lease_expired: _('已过期的 DHCP 租约')
	};
	const sources = { addresses: _('本机地址'), gateway4: _('IPv4 网关'), gateway6: _('IPv6 网关'), neighbors: _('邻居表'), leases: _('DHCP 租约') };
	const missing = Object.keys(sources).filter(key => !snapshot.sources || snapshot.sources[key] !== 'available').map(key => sources[key]);
	const accounting = snapshot.accounting || {};
	const terminalUsage = accounting.terminal || {};
	const paths = accounting.paths || {};
	const usageState = { missing: _('组件缺失'), disabled: _('服务未启用'), unavailable: _('不可用'), invalid: _('数据异常'), limited: _('已超出读取上限') };
	const pathRoles = { lan: _('LAN 本地转发'), default: _('默认出口'), policy: _('策略出口'), unknown: _('未知路径') };
	const tableRow = (values, head) => E('div', { 'class': head ? 'tr table-titles' : 'tr' }, values.map(value =>
		E('div', { 'class': head ? 'th' : 'td' }, Array.isArray(value) ? value : [ value ])));
	const rows = [ tableRow(headings, true) ];
	for (const item of snapshot.items || []) {
		const addresses = item.addresses || [];
		const details = addresses.map(addr => {
			let reason = evidence[addr.source] || _('依据未知');
			if (addr.state === 'conflict')
				reason = addr.source === 'lease' ? _('DHCP 租约与邻居记录冲突') : _('邻居地址归属有冲突');
			return api.safeText(addr.address) + ' · ' + reason;
		});
		const when = Number.isFinite(item.observed_at) ? new Date(item.observed_at * 1000).toLocaleString() : _('不可用');
		const online = item.kind === 'router' ? _('本机') : (item.online === true ? _('可达') : _('最近可见 / 状态未确认'));
		const usage = (item.usage || []).map(entry => {
			const rate = rates.get(item.identity + '/' + entry.family);
			return E('div', {}, [
				'IPv' + entry.family + ' · ' + byteLabel(trafficBytes(entry.upload_bytes)) + ' / ' + byteLabel(trafficBytes(entry.download_bytes)),
				rate ? E('div', {}, [ byteLabel(rate.upload, true) + ' / ' + byteLabel(rate.download, true) ]) : ''
			]);
		});
		const pathRows = (item.paths || []).map(path => E('div', {}, [
			E('strong', {}, [ pathRoles[path.role] || pathRoles.unknown ]),
			E('div', {}, [ api.safeText(path.iif) + ' → ' + api.safeText(path.oif) ]),
			E('div', {}, [ byteLabel(trafficBytes(path.upload_bytes)) + ' / ' + byteLabel(trafficBytes(path.download_bytes)) ])
		]));
		rows.push(tableRow([
			kinds[item.kind] || _('角色未确认'), api.safeText(item.name),
			addresses.map(addr => api.safeText(addr.address)).join('，'), api.safeText(item.mac), api.safeText(item.interface),
			[ E('strong', {}, [ online ]), ...details.map(detail => E('div', {}, [ detail ])) ], when,
			usage.length ? usage : _('无可归属样本'), pathRows.length ? pathRows : _('无可归属样本')
		]));
	}
	if (rows.length === 1) rows.push(tableRow([ snapshot.interface ? _('暂无可显示的邻居或租约') : _('受管接入设备不可用') ]));
	return [
		E('p', { 'class': 'cbi-section-descr' }, [ _('仅查看受管接入设备已有的本机记录。“最近观测”是读取记录的时间。') ]),
		missing.length ? E('p', { 'class': 'cbi-section-descr' }, [ _('以下来源不可用或超限') + ' · ' + missing.join('、') ]) : '',
		snapshot.truncated ? E('p', { 'class': 'cbi-section-descr' }, [ _('已达到输入或显示上限，列表仅包含部分记录。') ]) : '',
		E('p', { 'class': 'cbi-section-descr' }, [ _('终端累计 · nlbwmon 连接跟踪 L3，按当前可归属的 IPv4 / IPv6 地址汇总。') + ' ' +
			(terminalUsage.state === 'available' ? _('账期起始') + ' ' + api.safeText(terminalUsage.period_start) : usageState[terminalUsage.state] || _('不可用')) ]),
		terminalUsage.saturated ? E('p', { 'class': 'cbi-section-descr' }, [ _('终端账期数据库已达容量上限，累计覆盖下降，速率暂停。') ]) : '',
		E('p', { 'class': 'cbi-section-descr' }, [ _('IPv4 路径 · nft 路由转发 L3，活动连接闲置 300 秒后过期。') + ' ' +
			(paths.state === 'available' ? _('部分可见。受 NAT、卸载、地址或回程不明确影响；本机流量、纯交换和绕行在覆盖范围外。') : usageState[paths.state] || _('不可用')) ]),
		paths.saturated || paths.limited ? E('p', { 'class': 'cbi-section-descr' }, [ _('路径容量已达上限，覆盖下降。') ]) : '',
		paths.unmatched ? E('p', { 'class': 'cbi-section-descr' }, [ _('部分连接缺少当前可用的终端或回程归属。') ]) : '',
		E('div', { 'class': 'table cbi-section-table' }, rows)
	];
}

function systemPanel(viewInstance) {
	if (viewInstance.stopSystemSnapshot) viewInstance.stopSystemSnapshot();
	const metrics = E('div');
	const terminals = E('div');
	const message = E('p', { 'role': 'status' }, [ _('采样中') ]);
	let timer = null;
	let automatic = false;
	let needsFirstSample = true;
	const toggle = E('button', {
		type: 'button', 'class': 'cbi-button cbi-button-neutral', 'aria-pressed': 'false',
		click: () => {
			automatic = !automatic;
			toggle.setAttribute('aria-pressed', String(automatic));
			toggle.replaceChildren(automatic ? _('停止自动刷新') : _('开启自动刷新（30 秒）'));
			clear();
			if (!pending && (automatic || needsFirstSample)) schedule(needsFirstSample ? 0 : 30000);
		}
	}, [ _('开启自动刷新（30 秒）') ]);
	let baseline = null;
	let usageBaseline = new Map();
	let generation = 0;
	let pending = false;
	let stopped = false;
	let suspended = false;
	const clear = () => { if (timer !== null) window.clearTimeout(timer); timer = null; };
	const visible = () => !stopped && !suspended && document.visibilityState !== 'hidden';
	const schedule = delay => {
		clear();
		if (visible()) timer = window.setTimeout(refresh, delay);
	};
	const stop = () => {
		stopped = true;
		clear();
		document.removeEventListener('visibilitychange', visibility);
		window.removeEventListener('pagehide', pagehide);
		window.removeEventListener('pageshow', pageshow);
	};
	const visibility = () => {
		generation++;
		baseline = null;
		usageBaseline = new Map();
		clear();
		if ((automatic || needsFirstSample) && visible() && !pending) schedule(0);
	};
	const pagehide = event => {
		if (!event.persisted) { stop(); return; }
		suspended = true;
		visibility();
	};
	const pageshow = () => {
		if (!suspended) return;
		suspended = false;
		visibility();
	};
	async function refresh() {
		clear();
		if (!root.isConnected) { stop(); return; }
		if (!visible() || pending) return;
		const current = generation;
		pending = true;
		try {
			const reply = await api.systemSnapshot();
			if (!visible() || current !== generation || !root.isConnected) return;
			if (reply?.ok !== true || !reply.system || typeof reply.system !== 'object' ||
					Array.isArray(reply.system) || !Array.isArray(reply.terminals?.items))
				throw new Error();
			const system = reply.system;
			const cpu = sampleCpu(system, baseline);
			baseline = cpu.baseline;
			const usage = sampleUsage(reply.terminals, system, usageBaseline);
			usageBaseline = usage.baseline;
			const unavailable = _('不可用');
			metrics.replaceChildren(
				statusRow(_('型号'), system.model || unavailable),
				statusRow(_('固件'), system.firmware || unavailable),
				statusRow(_('运行时长'), formatUptime(system.uptime_seconds)),
				statusRow(_('CPU 使用率'), cpu.text),
				statusRow(_('系统负载（1 / 5 / 15 分钟）'), Array.isArray(system.load) ? system.load.join(' / ') : unavailable),
				statusRow(_('内存使用 / 总量'), system.memory ? formatKib(system.memory.used_kib) + ' / ' + formatKib(system.memory.total_kib) : unavailable),
				statusRow(_('可用空间'), system.storage ? formatKib(system.storage.available_kib) + ' · ' + api.safeText(system.storage.path) : unavailable),
				...(Number.isFinite(system.temperature_celsius) ? [ statusRow(_('温度（thermal_zone0）'), system.temperature_celsius + ' °C') ] : [])
			);
			terminals.replaceChildren(...renderTerminals(reply.terminals, usage.rates));
			message.replaceChildren(_('上次刷新 ') + new Date().toLocaleTimeString() + _('。CPU 使用率和终端速率需要连续两次有效采样。'));
		} catch (error) {
			if (!visible() || current !== generation || !root.isConnected) return;
			baseline = null;
			usageBaseline = new Map();
			message.replaceChildren(_('本机与终端快照不可用，已显示的记录可能过期。'));
		} finally {
			pending = false;
			if (current === generation && visible()) needsFirstSample = false;
			if (!root.isConnected) stop();
			else if (needsFirstSample || (automatic && current !== generation)) schedule(0);
			else if (automatic) schedule(30000);
		}
	}
	const root = E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, [ _('本机运行状态') ]),
		E('div', { 'class': 'cbi-page-actions' }, [
			E('button', { type: 'button', 'class': 'cbi-button cbi-button-neutral', click: refresh }, [ _('刷新本机与终端') ]), ' ', toggle
		]),
		message, metrics
	]);
	viewInstance.stopSystemSnapshot = stop;
	document.addEventListener('visibilitychange', visibility);
	window.addEventListener('pagehide', pagehide);
	window.addEventListener('pageshow', pageshow);
	schedule(0);
	return [ root, E('div', { 'class': 'cbi-section' }, [ E('h3', {}, [ _('可见终端') ]), terminals ]) ];
}

function commandBlock(content, label) {
	return E('pre', {
		'class': 'command',
		'aria-label': label,
		'style': 'white-space:pre-wrap;overflow-wrap:anywhere;user-select:text'
	}, [ api.safeText(content) ]);
}

function resultNode(reply, fallback) {
	let ok = reply && reply.ok;
	let detail = reply && (reply.error || reply.message);
	return E('div', { 'class': 'alert-message ' + (ok ? 'notice' : 'error') }, [
		E('strong', {}, ok ? _('操作成功') : _('操作失败')),
		E('p', {}, [ api.safeText(detail, fallback) ])
	]);
}

async function readEnabled() {
	const status = await api.status({ detail: 'overview' });
	if (!status || status.ok !== true || !status.service || typeof(status.service.enabled) !== 'boolean')
		throw new Error(status && (status.error || status.message) || _('无法读取当前 RoutePolicy 开关。'));
	return status.service.enabled;
}

return view.extend({
	load: function() {
		this.canWrite = typeof L.hasViewPermission === 'function' && L.hasViewPermission() === true;
		return Promise.all([
			api.status({ detail: 'overview' }).catch(() => ({ ok: false, message: _('无法连接状态服务，请刷新重试。') })),
			this.canWrite ? uci.load('routepolicy').catch(() => { this.canWrite = false; }) : null
		]);
	},

	render: function(data) {
		let status = Array.isArray(data) ? (data[0] || {}) : (data || {});
		let service = status.service || {};
		const guardKey = 'routepolicy.uci-confirm-until';
		const checkRollbackWindow = function() {
			if (Date.now() < Number(window.localStorage.getItem(guardKey)))
				throw new Error(_('上一次 UCI 操作可能仍在等待回滚，请稍后重试。'));
		};
		let changingEnabled = false;
		let enabledButtons = [];
		let routing = status.routing || {};
		let dns = status.smartdns || {};
		let interfaces = status.interfaces || {};
		let versions = status.versions || {};
		let feedback = E('div', { 'id': 'routepolicy-operation-result' });
		let self = this;

		let showPending = function(label) {
			feedback.replaceChildren(E('div', { 'class': 'alert-message notice' }, [
				E('strong', {}, label), E('p', {}, _('请稍候，操作完成前不要关闭页面。'))
			]));
		};

		let run = function(method, label, confirmation, buttonClass) {
			return E('button', {
				'class': 'cbi-button ' + (buttonClass || 'cbi-button-neutral'),
				'click': ui.createHandlerFn(self, function() {
					if (confirmation && !window.confirm(confirmation)) return Promise.resolve();
					showPending(label);
					return api[method]().then(function(reply) {
						feedback.replaceChildren(resultNode(reply, label));
						api.notice(ui, reply, label);
						return reply;
					}, function(error) {
						let reply = { ok: false, error: error && error.message || String(error) };
						feedback.replaceChildren(resultNode(reply, label));
						throw error;
					});
				})
			}, label);
		};

		let setEnabled = function(enabled) {
			let label = enabled ? _('启用并应用') : _('停用并清理');
			let confirmation = enabled
				? _('启用会应用 nftables、策略路由和 SmartDNS 片段。首次启用前，请确认可通过 VMM 控制台回退。继续吗？')
				: _('停用会删除 RoutePolicy 自有的 nftables 表、策略路由和 SmartDNS 片段。继续吗？');
			let button = E('button', {
				'class': 'cbi-button ' + (enabled ? 'cbi-button-positive important' : 'cbi-button-negative'),
				'click': ui.createHandlerFn(self, async function() {
					if (changingEnabled || !window.confirm(confirmation)) return;
					changingEnabled = true;
					enabledButtons.forEach(b => { b.disabled = true; });
					showPending(label);
					try {
						checkRollbackWindow();
						const current = await readEnabled();
						checkRollbackWindow();
						if (current !== enabled) {
							uci.set('routepolicy', 'main', 'enabled', enabled ? '1' : '0');
							await uci.save();
							feedback.replaceChildren(E('div', { 'class': 'alert-message notice' }, [
								E('strong', {}, _('配置已暂存')),
								E('p', {}, _('正在等待 UCI 确认提交。'))
							]));
							// uci.apply() returns before the scheduled confirmation finishes.
							const rollbackSeconds = 10;
							// Keep this page's native rollback window visible across navigation and tabs.
							checkRollbackWindow();
							const until = String(Date.now() + rollbackSeconds * 1000);
							window.localStorage.setItem(guardKey, until);
							try {
								if (await uci.callApply(rollbackSeconds, true) !== 0)
									throw new Error(_('UCI 提交失败。'));
								if (await uci.callConfirm() !== 0)
									throw new Error(_('UCI 确认提交失败。'));
							} catch (error) {
								window.localStorage.setItem(guardKey, String(Date.now() + rollbackSeconds * 1000));
								throw error;
							}
							if (window.localStorage.getItem(guardKey) === until)
								window.localStorage.removeItem(guardKey);
						}
						if (await readEnabled() !== enabled)
							throw new Error(_('RoutePolicy 开关已发生变化，请核对后重试。'));
						checkRollbackWindow();
						const reply = await api.apply();
						feedback.replaceChildren(resultNode(reply, label));
						api.notice(ui, reply, label);
						if (reply && reply.ok)
							window.location.reload();
						return reply;
					} catch (error) {
						feedback.replaceChildren(resultNode({ ok: false, error: error && error.message || String(error) }, label));
						throw error;
					} finally {
						changingEnabled = false;
						enabledButtons.forEach(b => { b.disabled = false; });
					}
				})
			}, label);
			enabledButtons.push(button);
			return button;
		};

		const roleNames = { lan: _('LAN 接入'), default: _('默认出口'), policy: _('策略出口') };
		const interfaceRows = [];
		for (const name of Object.keys(interfaces)) {
			let iface = interfaces[name] || {};
			interfaceRows.push(E('div', { 'class': 'tr' }, [
				E('div', { 'class': 'td' }, [ roleNames[name] || name ]),
				E('div', { 'class': 'td' }, [ api.safeText(iface.name) ]),
				E('div', { 'class': 'td' }, [ api.safeText(iface.device) ]),
				E('div', { 'class': 'td' }, [ api.safeText(iface.address) ]),
				E('div', { 'class': 'td' }, [ stateText(iface.online, _('在线'), iface.device ? _('离线') : _('设备不可用')) ])
			]));
		}
		let interfaceTableRows = [
			E('div', { 'class': 'tr table-titles' }, [
				E('div', { 'class': 'th' }, _('角色')),
				E('div', { 'class': 'th' }, _('逻辑接口')),
				E('div', { 'class': 'th' }, _('实际设备')),
				E('div', { 'class': 'th' }, _('IPv4 地址')),
				E('div', { 'class': 'th' }, _('状态'))
			])
		].concat(interfaceRows.length ? interfaceRows : [
			E('div', { 'class': 'tr' }, E('div', { 'class': 'td' }, _('状态接口未返回接口数据')))
		]);

		const [ system, terminals ] = systemPanel(this);
		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('运行状态')),
			status.ok === false ? resultNode(status, _('暂时无法读取运行状态，请刷新重试。')) : '',
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('服务与配置')),
				statusRow(_('RoutePolicy LuCI 版本'), api.safeText(versions.luci_app_routepolicy, _('未检测到')), _('已安装 luci-app-routepolicy APK 的完整版本。')),
				statusRow(_('SmartDNS 版本'), api.safeText(versions.smartdns, _('未检测到')), _('已安装 smartdns APK 的完整版本。')),
				statusRow(_('管理开关'), stateText(service.enabled, _('已启用'), _('已停用')), _('决定应用时启动策略，还是停用并清理自有状态。')),
				statusRow(_('守护进程'), stateText(service.running === undefined ? service.state : service.running, _('运行中'), _('未运行')), service.message),
				statusRow(_('配置应用状态'), stateText(service.applied, _('已应用'), _('未应用')), status.last_apply),
				statusRow(_('策略路由'), stateText(routing.real_default === undefined ? routing.state : routing.real_default, _('默认路由已就绪'), _('默认路由未就绪')), routing.blackhole ? _('Blackhole 后备已就绪') : _('未确认 Blackhole 后备')),
				statusRow(_('SmartDNS'), stateText(dns.running === undefined ? dns.state : dns.running, _('运行中'), _('未运行')), dns.fragment_loaded ? _('RoutePolicy 片段已加载') : _('RoutePolicy 片段未加载')),
				statusRow(_('最近更新'), status.last_update, status.last_error)
			]),
			this.canWrite ? E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('配置与运行操作')),
				E('p', { 'class': 'cbi-section-descr' }, _('“保存”只暂存 UCI；“启用并应用/停用并清理”会保存开关并通过 LuCI 的受控应用流程提交。重新应用不会改变启停开关。')),
				E('div', { 'class': 'cbi-page-actions' }, [
					setEnabled(true), ' ', setEnabled(false), ' ',
					run('validate', _('验证候选配置')), ' ',
					run('apply', _('重新应用当前配置'), _('这会按当前已提交的启停开关重新同步运行态。继续吗？'), 'cbi-button-action'), ' ',
					run('update', _('更新全部来源')), ' ',
					run('rollback', _('回滚上一份清单'), _('将恢复上一份已知可用清单。继续吗？'), 'cbi-button-negative'), ' ',
					E('button', { 'class': 'cbi-button cbi-button-neutral', 'click': function() { window.location.reload(); } }, _('刷新状态'))
				]),
				feedback
			]) : '',
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('接口状态')),
				E('div', { 'class': 'table cbi-section-table' }, interfaceTableRows),
				E('p', { 'class': 'cbi-section-descr' }, [ _('请在“流量与集合”查看实时速率、生效规则和集合条目数。') ])
			]),
			system, terminals,
			E('details', {
				'class': 'cbi-section', 'id': 'routepolicy-release-upgrade',
				...(window.location?.hash === '#routepolicy-release-upgrade' ? { open: '' } : {})
			}, [
				E('summary', {}, [ _('升级与启用命令') ]),
				E('p', { 'class': 'cbi-section-descr' }, _('以下内容仅供管理员复制到 SSH 执行，页面不会自动执行命令。升级脚本会先备份配置，下载 latest Release 的完整介质并核对 SHA256SUMS 后，再经 install.sh 单入口更新两个 APK。')),
				E('h4', {}, _('更新脚本')),
				commandBlock(UPDATE_SCRIPT, _('RoutePolicy latest Release 更新脚本')),
				E('h4', {}, _('启用命令')),
				E('p', {}, _('请先核对接口和 SmartDNS 配置，并保留可用的控制台回退入口。该命令会校验配置、提交启用开关并同步服务运行态。')),
				commandBlock(ENABLE_COMMAND, _('RoutePolicy 启用命令'))
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
