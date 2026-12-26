'use strict';
'require view';
'require routepolicy/runtime as rpRuntime';
'require ui';
'require uci';
'require routepolicy/api as api';

const UPDATE_SCRIPT = [
	'# 首次使用请先核实并信任 Release 公钥。仅从 0.3.3-r1 升级需先执行 /etc/init.d/routepolicy stop。',
	"set -eu",
	"sysupgrade -b /tmp/before-routepolicy.tar.gz",
	"cd \"$(mktemp -d /tmp/routepolicy-media.XXXXXX)\"",
	"base=https://github.com/FelixJI/openwrt-routepolicy/releases/latest/download",
	"wget -O SHA256SUMS \"$base/SHA256SUMS\"",
	"file=$(awk 'NR!=1 || length($1)!=64 || $1!~/^[0-9a-fA-F]+$/ || NF!=2 || $2!~/^routepolicy-installer-[0-9]+\\.[0-9]+\\.[0-9]+-r[0-9]+\\.apk$/ {exit 1} {print $2} END {if(NR!=1)exit 1}' SHA256SUMS)",
	"wget -O \"$file\" \"$base/$file\"",
	"sha256sum -c SHA256SUMS",
	"apk extract --network=no --repositories-file /dev/null \"./$file\"",
	"cd usr/share/routepolicy-installer",
	"sh install.sh --allow-local-unsigned",
	"ubus list | grep -qx routepolicy",
	"ubus call routepolicy status '{}'"
].join('\n');

const ENABLE_COMMAND = [
	'routepolicyctl validate &&',
	'uci set routepolicy.main.enabled=\'1\' &&',
	'uci commit routepolicy &&',
	'/etc/init.d/routepolicy reapply'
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

function renderTerminals(snapshot, rates, deviceName) {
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
			kinds[item.kind] || _('角色未确认'), deviceName(item),
			addresses.map(addr => api.safeText(addr.address)).join('，'), api.safeText(item.mac), api.safeText(item.interface),
			[ E('strong', {}, [ online ]), ...details.map(detail => E('div', {}, [ detail ])) ], when,
			usage.length ? usage : _('无可归属样本'), pathRows.length ? pathRows : _('无可归属样本')
		]));
	}
	if (rows.length === 1) rows.push(tableRow([ snapshot.interface ? _('暂无可显示的邻居或租约') : _('受管接入设备不可用') ]));
	return [
		E('p', { 'class': 'cbi-section-descr' }, [ _('按 MAC 地址保存备注，留空可删除。最近观测为读取邻居表和租约的时间。') ]),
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

// Keep only nlbwmon rows with a confirmed owner for every address in the total.
function intervalSample(snapshot, system) {
	const { terminal, roles } = snapshot.accounting || {};
	if (terminal?.state !== 'available' || terminal.source !== 'nlbwmon' || terminal.layer !== 'conntrack_l3')
		return { error: _('终端计量不可用，请检查 nlbwmon 组件和服务。') };
	const sources = snapshot.sources || {};
	// A static client need not have a DHCP lease. Require the gateway for its own family.
	const coverage = [ sources.gateway4, sources.gateway6, sources.leases ];
	if (terminal.saturated !== false || snapshot.truncated !== false || snapshot.items.length > 128 ||
			sources.addresses !== 'available' || sources.neighbors !== 'available' ||
			coverage.some(state => state !== 'available' && state !== 'unavailable'))
		return { error: _('终端来源不完整或计量已达上限。') };
	const now = system.uptime_seconds;
	if (!system.boot_id || !Number.isSafeInteger(now) || now < 0 || !snapshot.interface || typeof roles !== 'string' || !roles ||
			!/^\d+\/\d+$/.test(terminal.instance) || !/^\d{4}-\d\d-\d\d$/.test(terminal.period_start))
		return { error: _('无法确认启动、接口或计量账期。') };
	const epoch = JSON.stringify([ system.boot_id, snapshot.interface, roles, coverage, terminal.instance, terminal.period_start ]);
	const owners = new Map();
	let addressCount = 0;
	for (const item of snapshot.items) {
		const claims = item.addresses || [];
		addressCount += claims.length;
		if (claims.length > 8 || addressCount > 256 || (item.usage || []).length > 2)
			return { error: _('终端数据超过读取上限。') };
		for (const addr of claims) {
			const confirmed = addr.attributable === true && addr.state === 'confirmed' && addr.source === 'neighbor_reachable';
			owners.set(addr.address, confirmed && !owners.has(addr.address) ? item : null);
		}
	}
	const rows = new Map();
	for (const item of snapshot.items) {
		if (item.kind !== 'client' || item.online !== true || item.interface !== snapshot.interface ||
				!/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/.test(item.mac) || item.identity !== item.interface + '/' + item.mac)
			continue;
		for (const usage of item.usage || []) {
			const family = usage.family;
			const upload = trafficBytes(usage.upload_bytes);
			const download = trafficBytes(usage.download_bytes);
			if ((family !== 4 && family !== 6) || sources['gateway' + family] !== 'available' ||
					typeof usage.addresses !== 'string' || upload === null || download === null)
				continue;
			const addresses = usage.addresses.split(',').sort();
			if (addresses.some((ip, i) => !ip || ip === addresses[i - 1] || owners.get(ip) !== item || ip.includes(':') !== (family === 6)))
				continue;
			const key = item.identity + '/' + family;
			if (rows.has(key)) return { error: _('同一终端的计量记录重复。') };
			const claims = item.addresses.filter(addr => owners.get(addr.address) === item && addr.address.includes(':') === (family === 6))
				.map(addr => addr.address).sort().join(',');
			rows.set(key, { item: { name: item.name, mac: item.mac }, family, claims, scope: addresses.join(', '), upload, download });
		}
	}
	return { epoch, now, rows };
}

function usageInterval(refresh, deviceName) {
	let observation = null;
	let direction = 'download';
	const button = (label, click) => E('button', { type: 'button', 'class': 'cbi-button cbi-button-neutral', click }, [ label ]);
	const start = button(_('开始观察'), () => refresh(true));
	const updateNow = button(_('刷新读数'), () => refresh());
	const end = button(_('结束并清除'), () => reset(_('本次观察已清除。')));
	const group = 'display:flex;flex-wrap:wrap;gap:.45em;align-items:center';
	const actions = E('div', { style: group }, [ start ]);
	const sorting = E('div', { style: group });
	const notice = E('div', { role: 'status' });
	const results = E('div');
	const root = E('div', { id: 'routepolicy-usage-interval', style: 'overflow-wrap:anywhere;margin-bottom:1.2em' }, [
		E('div', { style: group + ';justify-content:space-between' }, [
			E('h4', { style: 'margin:0' }, [ _('本次终端用量') ]), actions
		]),
		E('p', { 'class': 'cbi-section-descr', style: 'margin:.6em 0' }, [
			_('开始后可手动刷新或开启 30 秒自动刷新。只比较每次读取都能确认归属的终端。IPv4 和 IPv6 分行显示。计量可能延迟入账，零增量只表示读数未增加。')
		]),
		E('div', { style: group + ';justify-content:space-between' }, [ notice, sorting ]), results
	]);

	function reset(reason) {
		if (!observation) return;
		observation = null;
		start.replaceChildren(_('开始观察'));
		actions.replaceChildren(start);
		sorting.replaceChildren();
		notice.replaceChildren(reason);
		results.replaceChildren();
	}

	function begin() {
		observation = {};
		direction = 'download';
		start.replaceChildren(_('重新开始观察'));
		actions.replaceChildren(updateNow, start, end);
		sorting.replaceChildren();
		notice.replaceChildren(_('正在读取起点…'));
		results.replaceChildren();
	}

	function addressList(row) {
		const prefix = 'IPv' + row.family + ' · ';
		const addresses = row.scope.split(', ');
		if (addresses.length === 1) return E('small', {}, [ prefix + row.scope ]);
		// Keep expanded addresses open across refreshes and changes of order.
		if (!row.details) row.details = E('details', {}, [
			E('summary', { style: 'cursor:pointer' }, [ prefix + addresses.length + _(' 个地址') ]),
			...addresses.map(ip => E('small', { style: 'display:block' }, [ ip ]))
		]);
		return row.details;
	}

	function render() {
		const { rows, first, now, count } = observation;
		const seconds = now - first;
		notice.replaceChildren((seconds ? _('已观察 ') + seconds + _(' 秒') : _('已记录起点，请稍后刷新。')) +
			' · ' + _('可比 ') + rows.size + '/' + count + _(' 条') +
			(seconds ? (direction === 'download' ? _(' · 横条以最大下载量为准') : _(' · 横条以最大上传量为准')) : '') +
			(rows.size < count ? _('。已移除归属变化、读数中断或回退的记录。') : ''));
		if (!seconds) return;
		const sorted = Array.from(rows.values()).sort((a, b) => a[direction] === b[direction] ? 0 : a[direction] > b[direction] ? -1 : 1);
		const peak = sorted[0][direction];
		let rank = 0;
		const offset = results.children[0]?.scrollTop || 0;
		const list = E('ol', { style: 'max-height:26rem;overflow-y:auto;margin:.6em 0 0;padding:0;list-style:none',
			tabindex: '0', 'aria-label': direction === 'download' ? _('按新增下载量降序') : _('按新增上传量降序') }, sorted.map((row, i) => {
			if (!i || row[direction] !== sorted[i - 1][direction]) rank = i + 1;
			const name = deviceName(row.item, false);
			const amount = (key, label) => E('div', {}, [
				label, E(key === direction ? 'strong' : 'span', {}, [ byteLabel(row[key]) ])
			]);
			return E('li', { style: 'display:grid;grid-template-columns:2em minmax(0,1fr) minmax(0,min(45%,18em));gap:.6em;' +
				'align-items:center;padding:.7em .25em;border-top:1px solid rgba(128,128,128,.25);font-variant-numeric:tabular-nums' }, [
				E('strong', { style: 'text-align:center;font-size:1.1em' }, [ peak ? String(rank) : '—' ]),
				E('div', {}, [
					...(Array.isArray(name) ? name : [ name ]),
					E('small', { style: 'display:block' }, [ row.item.mac ]),
					addressList(row)
				]),
				E('div', { style: 'text-align:right' }, [
					amount('download', _('新增下载 ')), amount('upload', _('新增上传 ')),
					peak ? E('div', { 'aria-hidden': 'true', style: 'height:.32em;margin-top:.4em;background:rgba(128,128,128,.2)' }, [
						E('div', { style: 'height:100%;background:currentColor;width:' + (Number(row[direction] * 1000n / peak) / 10) + '%' })
					]) : ''
				])
			]);
		}));
		results.replaceChildren(list);
		list.scrollTop = offset;
	}

	function order(key) {
		if (key !== direction && results.children[0]) results.children[0].scrollTop = 0;
		direction = key;
		for (const [mode, element] of [ [ 'download', download ], [ 'upload', upload ] ]) {
			element.setAttribute('aria-pressed', String(key === mode));
			element.setAttribute('class', 'cbi-button ' + (key === mode ? 'cbi-button-action' : 'cbi-button-neutral'));
		}
		render();
	}
	const download = button(_('按下载排序'), () => order('download'));
	const upload = button(_('按上传排序'), () => order('upload'));

	function update(snapshot, system) {
		if (!observation) return;
		const sample = intervalSample(snapshot, system);
		if (sample.error) return reset(sample.error + _(' 请在恢复后重新开始观察。'));
		if (!observation.rows) {
			if (!sample.rows.size) return reset(_('当前没有可归属的终端用量，请在终端联网后重新开始观察。'));
			observation = { ...sample, first: sample.now, count: sample.rows.size };
			for (const row of observation.rows.values()) {
				row.initial = { upload: row.upload, download: row.download };
				row.upload = row.download = 0n;
			}
		} else {
			if (observation.epoch !== sample.epoch || sample.now < observation.now)
				return reset(_('启动、接口、计量实例、账期或时间已变化，请重新开始观察。'));
			// A missing or regressing row cannot rejoin this interval, even if it recovers.
			for (const [key, row] of observation.rows) {
				const next = sample.rows.get(key);
				if (!next || next.scope !== row.scope || next.claims !== row.claims ||
						next.upload < row.initial.upload + row.upload || next.download < row.initial.download + row.download) {
					observation.rows.delete(key);
					continue;
				}
				row.item = next.item;
				row.upload = next.upload - row.initial.upload;
				row.download = next.download - row.initial.download;
			}
			if (!observation.rows.size) return reset(_('没有持续可比的终端用量，请重新开始观察。'));
			if (observation.now === observation.first && sample.now > observation.first)
				sorting.replaceChildren(download, upload);
			observation.now = sample.now;
		}
		order(direction);
	}

	return { root, begin, update, reset, busy: value => { start.disabled = updateNow.disabled = value; } };
}

function systemPanel(viewInstance, deviceName) {
	if (viewInstance.stopSystemSnapshot) viewInstance.stopSystemSnapshot();
	const metrics = E('div');
	const terminals = E('div');
	const interval = usageInterval(refresh, deviceName);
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
		interval.reset(_('已离开页面，本次观察已清除。'));
		clear();
		document.removeEventListener('visibilitychange', visibility);
		window.removeEventListener('pagehide', pagehide);
		window.removeEventListener('pageshow', pageshow);
	};
	const visibility = () => {
		generation++;
		interval.reset(_('页面可见性已变化，请重新开始观察。'));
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
	async function refresh(begin) {
		clear();
		if (!root.isConnected) { stop(); return; }
		if (!visible() || pending) return;
		const current = generation;
		pending = true;
		interval.busy(true);
		if (begin === true) interval.begin();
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
			terminals.replaceChildren(...renderTerminals(reply.terminals, usage.rates, deviceName));
			interval.update(reply.terminals, system);
			message.replaceChildren(_('上次刷新 ') + new Date().toLocaleTimeString() + _('。CPU 使用率和终端速率需要连续两次有效采样。'));
		} catch (error) {
			if (!visible() || current !== generation || !root.isConnected) return;
			baseline = null;
			usageBaseline = new Map();
			interval.reset(_('读取中断，请在恢复后重新开始观察。'));
			message.replaceChildren(_('本机与终端快照不可用，已显示的记录可能过期。'));
		} finally {
			pending = false;
			interval.busy(false);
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
	return [ root, E('div', { 'class': 'cbi-section' }, [ E('h3', {}, [ _('可见终端') ]), interval.root, terminals ]) ];
}

function commandBlock(content, label) {
	return E('pre', {
		'class': 'command',
		'aria-label': label,
		'style': 'white-space:pre-wrap;overflow-wrap:anywhere;user-select:text'
	}, [ api.safeText(content) ]);
}

// LuCI 25.12 L.raise exposes the RPC code only in the message, before
// translated detail and the optional stack. Never infer a refusal from
// detail, HTTP transport errors, timeouts or a lost connection.
function rpcRefused(error, operation) {
	const prefix = 'RPC call to ' + operation + ' failed with ';
	if (error?.name !== 'RPCError' || typeof error.message !== 'string' || !error.message.startsWith(prefix))
		return false;
	const status = error.message.slice(prefix.length);
	// rpcd returns NO_DATA when there is nothing to apply or confirm.
	// A runtime action without a result still needs a status recheck.
	if (status.startsWith('ubus code 5:'))
		return operation === 'uci/apply' || operation === 'uci/confirm';
	return /^(?:error -(?:32700|3260[012]|3200[012])|ubus code [1234689]):/.test(status);
}

function resultNode(reply, fallback, stage) {
	let ok = reply?.ok === true;
	let detail = reply && (reply.error || reply.message);
	return E('div', { 'class': 'alert-message ' + (ok ? 'notice' : 'error') }, [
		E('strong', {}, ok ? _('操作成功') : _('操作失败')),
		stage ? E('p', {}, [ stage ]) : '',
		E('p', {}, [ api.safeText(detail, fallback) ])
	]);
}

function refreshDetails(status, details, table) {
	const service = status.service || {};
	const routing = status.routing || {};
	const dns = status.smartdns || {};
	const interfaces = status.interfaces || {};
	const versions = status.versions || {};
	const roles = { lan: _('LAN 接入'), default: _('默认出口'), policy: _('策略出口') };
	if (status.ok === false) {
		table.replaceChildren();
		details.replaceChildren();
		return;
	}
	const interfaceRows = [];
	for (const name in interfaces) {
		const iface = interfaces[name] || {};
		interfaceRows.push(E('div', { 'class': 'tr' }, [
			E('div', { 'class': 'td' }, [ roles[name] || name, ' · ', api.safeText(iface.name) ]),
			E('div', { 'class': 'td' }, [ api.safeText(iface.device) ]),
			E('div', { 'class': 'td' }, [ api.safeText(iface.address) ]),
			E('div', { 'class': 'td' }, [ stateText(iface.online, _('在线'), _('离线')) ]),
			E('div', { 'class': 'td' }, [ api.safeText(iface.message) ])
		]));
	}
	const interfaceTableRows = [
		E('div', { 'class': 'tr table-titles' }, [
			E('div', { 'class': 'th' }, _('逻辑接口')),
			E('div', { 'class': 'th' }, _('实际设备')),
			E('div', { 'class': 'th' }, _('IPv4 地址')),
			E('div', { 'class': 'th' }, _('状态')),
			E('div', { 'class': 'th' }, _('说明'))
		])
	].concat(interfaceRows.length ? interfaceRows : [
		E('div', { 'class': 'tr' }, E('div', { 'class': 'td' }, _('状态接口未返回接口数据')))
	]);
	table.replaceChildren(...interfaceTableRows);
	details.replaceChildren(
		E('h3', {}, _('服务与配置')),
		statusRow(_('RoutePolicy LuCI 版本'), api.safeText(versions.luci_app_routepolicy, _('未检测到')), _('已安装 luci-app-routepolicy APK 的完整版本。')),
		statusRow(_('SmartDNS 版本'), api.safeText(versions.smartdns, _('未检测到')), _('已安装 smartdns APK 的完整版本。')),
		statusRow(_('已提交的总开关'), stateText(service.enabled, _('已启用'), _('已停用')), _('控制整个分流服务。')),
		statusRow(_('守护进程'), stateText(service.running === undefined ? service.state : service.running, _('运行中'), _('未运行')), service.message),
		statusRow(_('基础运行检查'), stateText(service.applied, _('通过'), _('未通过')), _('核对本次启动的应用记录、策略接口、规则和路由保护等。人工清单的改动请看页面顶部。')),
		statusRow(_('上次应用时间'), status.last_apply, _('时间仅供参考，之后保存的改动可能尚未应用。')),
		statusRow(_('策略表默认路由'), stateText(routing.real_default === undefined ? routing.state : routing.real_default, _('默认路由已就绪'), _('默认路由未就绪')), routing.blackhole ? _('Blackhole 后备已就绪') : _('未确认 Blackhole 后备')),
		statusRow(_('SmartDNS'), stateText(dns.running === undefined ? dns.state : dns.running, _('运行中'), _('未运行')), dns.fragment_loaded ? _('RoutePolicy 片段已加载') : _('RoutePolicy 片段未加载')),
		statusRow(_('最近更新'), status.last_update, status.last_error || _('无最近错误'))
	);
}

async function readEnabled(local) {
	const status = await api.status({ detail: 'overview' });
	if (!status || status.ok !== true || !status.service || typeof(status.service.enabled) !== 'boolean')
		throw new Error(status && (status.error || status.message) || _('无法读取当前 RoutePolicy 开关。'));
	if (status.native_pending !== false)
		throw new Error(status.native_pending === true
			? _('RoutePolicy 有原生 UCI 暂存，请原编辑者核对并提交或撤销，再刷新状态。')
			: _('无法确认 RoutePolicy 原生 UCI 暂存状态，请核对配置并刷新。'));
	if (local) {
		if (!status.service.enabled) throw new Error(_('请先启用 RoutePolicy。'));
		if (typeof status.routing?.route_local_traffic !== 'boolean') throw new Error(_('无法读取本机分流设置。'));
		return status.routing.route_local_traffic;
	}
	return status.service.enabled;
}

return view.extend({
	load: function() {
		this.canWrite = typeof L.hasViewPermission === 'function' && L.hasViewPermission() === true;
		return Promise.all([
			api.status({ detail: 'overview' }).catch(() => ({ ok: false, message: _('无法连接状态服务，请刷新重试。') })),
			uci.load('routepolicy').catch(() => { this.canWrite = false; })
		]);
	},

	render: function(data) {
		let status = Array.isArray(data) ? (data[0] || {}) : (data || {});
		const guardKey = 'routepolicy.uci-confirm-until';
		const checkRollbackWindow = function() {
			if (Date.now() < Number(window.localStorage.getItem(guardKey)))
				throw new Error(_('上一次 UCI 操作可能仍在等待回滚，请稍后重试。'));
		};
		let recheck, operationNotice;
		let changing = false;
		const actionButtons = new Map();
		const feedback = E('div', { 'id': 'routepolicy-operation-result', 'role': 'status' });
		const self = this;

		const switchBlocked = () => status.ok !== true || status.native_pending !== false || typeof status.service?.enabled !== 'boolean';
		const updateButtons = () => actionButtons.forEach((button, key) => {
			button.disabled = changing || ((typeof key === 'boolean' || key === 'local') && switchBlocked());
		});
		const setBusy = busy => {
			if (busy) {
				// Dismiss only this view's prior result once the next action is accepted.
				operationNotice?.remove?.();
				operationNotice = null;
			}
			changing = busy;
			updateButtons();
		};

		const showPending = (label, hint) => {
			feedback.replaceChildren(E('div', { 'class': 'alert-message notice' }, [
				E('strong', {}, label), E('p', {}, [ hint || _('请稍候，操作完成前不要关闭页面。') ])
			]));
		};

		// A lost reply does not say whether a write reached the device. The
		// overview can describe current state but cannot identify this request.
		const unknown = (label, stage, detail) => {
			feedback.replaceChildren(E('div', { 'class': 'alert-message warning' }, [
				E('strong', {}, [ label, ' · ', _('运行结果未知') ]),
				stage ? E('p', {}, [ stage ]) : '',
				E('p', {}, _('未收到明确的运行结果，设备可能仍在处理。请勿立即重复操作。')),
				E('p', {}, [ _('稍后点击页面顶部的“刷新状态”，核对开关和基础运行检查。人工清单只对照已保存的输入，无法判定这次请求的结果。'),
					E('a', { href: L.url('admin/services/routepolicy/observability') }, _('到“流量与集合”核对规则和出口。')) ]),
				detail ? E('p', {}, [ api.safeText(detail) ]) : ''
			]));
		};

		const invoke = async (method, label, stage) => {
			let reply;
			try {
				reply = await api[method]();
			} catch (error) {
				const detail = error?.message || String(error);
				if (method === 'validate' || rpcRefused(error, 'routepolicy/' + method))
					feedback.replaceChildren(resultNode({ ok: false, error: detail }, label, stage));
				else
					unknown(label, stage, detail);
				throw error;
			}
			if (method !== 'validate' && typeof reply?.ok !== 'boolean')
				unknown(label, stage, reply?.error || reply?.message);
			else {
				feedback.replaceChildren(resultNode(reply, label, stage));
				operationNotice = api.notice(ui, reply, label);
			}
			return reply;
		};

		const run = function(method, label, confirmation, buttonClass) {
			const button = E('button', {
				'class': 'cbi-button ' + (buttonClass || 'cbi-button-neutral'),
				'click': ui.createHandlerFn(self, async function() {
					if (changing || (confirmation && !window.confirm(confirmation))) return;
					setBusy(true);
					showPending(label);
					if (method !== 'validate') recheck?.(true);
					try {
						return await invoke(method, label);
					} finally {
						setBusy(false);
						if (method !== 'validate') recheck?.();
					}
				})
			}, label);
			actionButtons.set(method, button);
			return button;
		};

		const checkPending = async () => {
			checkRollbackWindow();
			const changes = await uci.changes();
			if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.values(changes).every(Array.isArray))
				throw new Error(_('无法核对 LuCI 会话中的待提交更改。'));
			if (Object.values(changes).some(entries => entries.length))
				throw new Error(_('请先应用或撤销 LuCI 中的待保存更改。'));
			checkRollbackWindow();
		};

		const commit = async onUnknown => {
			// A nonzero reply is different from losing the native UCI response.
			const checkReply = async (method, request, failure) => {
				let code;
				try {
					code = await request;
					if (!Number.isInteger(code)) throw new Error(_('未收到明确的 UCI 返回码。'));
				} catch (error) {
					if (!rpcRefused(error, 'uci/' + method)) onUnknown?.();
					throw error;
				}
				if (code !== 0) throw new Error(failure);
			};
			await uci.save();
			// Our own edits are now private to rpcd. A global UCI change that
			// appeared during save still belongs to its original editor.
			try {
				await readEnabled(false);
			} catch (error) {
				throw new Error(_('本次更改可能已暂存，未请求提交。请核对 LuCI 待提交更改。') + (error?.message || String(error)));
			}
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
				await checkReply('apply', uci.callApply(rollbackSeconds, true), _('UCI 提交失败。'));
				await checkReply('confirm', uci.callConfirm(), _('UCI 确认提交失败。'));
			} catch (error) {
				window.localStorage.setItem(guardKey, String(Date.now() + rollbackSeconds * 1000));
				throw error;
			}
			if (window.localStorage.getItem(guardKey) === until)
				window.localStorage.removeItem(guardKey);
		};

		const deviceName = (item, editable = true) => {
			const name = api.safeText(item.name, editable ? '—' : _('未命名终端'));
			if (switchBlocked() || item.kind === 'router' || !/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(item.mac)) return name;
			const id = 'note_' + item.mac.replace(/:/g, '').toLowerCase();
			const section = uci.get('routepolicy', id);
			if (section && section['.type'] !== 'device_note') return name;
			const note = section?.label || '';
			const cell = [ E('div', editable ? {} : { style: 'font-weight:600' }, [ name ]) ];
			if (note) cell.unshift(E('strong', { style: 'overflow-wrap:anywhere' }, [ note ]));
			if (editable && this.canWrite) cell.push(E('button', {
				type: 'button', 'class': 'cbi-button cbi-button-neutral',
				click: ui.createHandlerFn(self, async () => {
					if (changing || switchBlocked()) return;
					const input = window.prompt(_('设备备注（最多 48 字，留空删除）') + ' · ' + item.mac, note);
					if (input === null || input.trim() === note) return;
					const value = input.trim();
					if (Array.from(value).length > 48 || /[\x00-\x1f\x7f]/.test(value))
						throw new Error(_('备注限 48 字以内，请使用单行文字。'));
					setBusy(true);
					try {
						await readEnabled(false);
						await checkPending();
						if (value) {
							if (!section) uci.add('routepolicy', 'device_note', id);
							uci.set('routepolicy', id, 'label', value);
						} else uci.remove('routepolicy', id);
						await commit();
						window.location.reload();
					} finally { setBusy(false); }
				})
			}, note ? _('修改备注') : _('添加备注')));
			return cell;
		};

		const prepareSwitch = async (local, enabled, label) => {
			let submitted = false, uncertain = false;
			try {
				checkRollbackWindow();
				const current = await readEnabled(local);
				checkRollbackWindow();
				if (current !== enabled) {
					await checkPending();
					uci.set('routepolicy', 'main', local ? 'route_local_traffic' : 'enabled', enabled ? '1' : '0');
					await commit(() => { uncertain = true; });
					submitted = true;
				}
				if (await readEnabled(local) !== enabled)
					throw new Error(_('RoutePolicy 开关已发生变化，请核对后重试。'));
				checkRollbackWindow();
				return submitted ? _('开关已提交。') : _('已核对开关，无需重新提交。');
			} catch (error) {
				const stage = submitted ? _('开关已提交，尚未发送运行同步请求。') : _('尚未发送运行同步请求。');
				const detail = error?.message || String(error);
				if (uncertain) {
					feedback.replaceChildren(E('div', { 'class': 'alert-message warning' }, [
						E('strong', {}, [ label, ' · ', _('开关提交结果未知') ]),
						E('p', {}, [ stage, _('请等待 UCI 确认或回滚窗口结束，再刷新状态核对开关。') ]),
						E('p', {}, [ detail ])
					]));
				} else {
					feedback.replaceChildren(resultNode({ ok: false, error: detail }, label, stage));
				}
				throw error;
			}
		};

		let setEnabled = function(enabled, local = false) {
			let label = local ? (enabled ? _('开启本机分流') : _('关闭本机分流')) :
				(enabled ? _('启用并应用') : _('停用并清理'));
			let confirmation = enabled ? _('启用 RoutePolicy 并应用路由和 DNS 设置？') :
				_('停用后，LAN 和本机分流都将停止，并清除 RoutePolicy 的路由和 DNS 规则。继续吗？');
			let button = E('button', {
				'class': 'cbi-button ' + (enabled ? 'cbi-button-positive important' : 'cbi-button-negative'),
				'click': ui.createHandlerFn(self, async function() {
					if (changing || switchBlocked() || (!local && !window.confirm(confirmation))) return;
					setBusy(true);
					showPending(label);
					let reloading = false;
					recheck?.(true);
					try {
						const stage = await prepareSwitch(local, enabled, label);
						showPending(label, stage + _('正在同步运行规则。'));
						const reply = await invoke('apply', label, stage);
						if (reply?.ok === true) {
							window.location.reload();
							reloading = true;
						}
						return reply;
					} finally {
						setBusy(false);
						// UCI may have committed even when the runtime reply was lost.
						if (!reloading) recheck?.();
					}
				})
			}, label);
			actionButtons.set(local ? 'local' : enabled, button);
			updateButtons();
			return button;
		};

		const details = E('div', { 'class': 'cbi-section' });
		const table = E('div', { 'class': 'table cbi-section-table' });
		const controls = E('div', { 'class': 'cbi-section' });
		const updateDetails = reply => {
			const snapshot = rpRuntime.committedStatus(reply);
			status = snapshot;
			updateButtons();
			refreshDetails(snapshot, details, table);
			const t = snapshot.traffic || {};
			const configured = snapshot.routing?.route_local_traffic;
			const active = snapshot.service?.enabled === true;
			const state = value => stateText(value, _('已开启'), _('已关闭'));
			const rows = [
				E('h3', {}, _('分流范围')),
				statusRow(_('LAN 终端分流'), state(t.lan_active), _('使用这台路由器作为网关的设备，按目标地址选择出口。')),
				statusRow(_('OpenWrt 本机分流'), state(t.local_active), active ?
					_('控制本机 IPv4 诊断、下载和插件流量。关闭后走系统路由。') :
					snapshot.service?.enabled === false ? _('请先启用 RoutePolicy。') : _('无法核对已提交的总开关。'))
			];
			if (snapshot.ok === false)
				rows.push(E('div', { 'class': 'alert-message error' }, [
					E('strong', {}, _('状态读取失败')),
					E('p', {}, [ api.safeText(snapshot.error || snapshot.message, _('暂时无法读取运行状态，请刷新重试。')) ])
				]));
			if (this.canWrite && active && snapshot.ok === true && typeof configured === 'boolean') {
				const button = setEnabled(!configured, true);
				rows.push(button);
			}
			controls.replaceChildren(...rows);
		};
		updateDetails(status);
		const [ system, terminals ] = systemPanel(this, deviceName);
		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('运行状态')),
			rpRuntime.panel(status, updateDetails, { manualRules: true, onReady: fn => { recheck = fn; } }),
			controls,
			this.canWrite ? E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('配置与运行操作')),
				E('p', { 'class': 'cbi-section-descr' }, _('总开关同时控制 LAN 和本机分流。重新应用前请验证候选配置，并核对其他已保存的改动。')),
				E('div', { 'class': 'cbi-page-actions' }, [
					setEnabled(true), ' ', setEnabled(false), ' ',
					run('validate', _('验证候选配置')), ' ',
					run('apply', _('重新应用当前配置'), _('总开关已启用时会应用全部已保存设置，已停用时会清理分流规则。继续吗？'), 'cbi-button-action'), ' ',
					run('update', _('更新全部来源')), ' ',
					run('rollback', _('回滚上一份清单'), _('将交换当前与上一份来源清单，旧版导入的自动清单也可能恢复。人工规则和来源设置保持不变。启用时按当前配置应用，停用时只切换磁盘清单。继续吗？'), 'cbi-button-negative'), ' ',
					E('button', { 'class': 'cbi-button cbi-button-neutral', 'click': function() { window.location.reload(); } }, _('刷新状态'))
				]),
				feedback
			]) : '',
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('接口状态')),
				table,
				E('p', { 'class': 'cbi-section-descr' }, [ _('请在“流量与集合”查看实时速率、生效规则和集合条目数。') ])
			]),
			system, details, terminals,
			E('details', {
				'class': 'cbi-section', 'id': 'routepolicy-release-upgrade',
				...(window.location?.hash === '#routepolicy-release-upgrade' ? { open: '' } : {})
			}, [
				E('summary', {}, [ _('升级与启用命令') ]),
				E('p', { 'class': 'cbi-section-descr' }, _('在 SSH 中运行。脚本先备份配置，再下载并校验最新版本，最后更新两个软件包。')),
				E('h4', {}, _('更新脚本')),
				commandBlock(UPDATE_SCRIPT, _('RoutePolicy latest Release 更新脚本')),
				E('h4', {}, _('启用命令')),
				E('p', {}, _('先确认 RoutePolicy 没有原生暂存或待确认更改，再核对接口和 SmartDNS 设置，确保可以从控制台恢复网络。')),
				commandBlock(ENABLE_COMMAND, _('RoutePolicy 启用命令'))
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
