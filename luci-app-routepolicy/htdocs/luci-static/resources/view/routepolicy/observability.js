'use strict';
'require view';
'require routepolicy/runtime as rpRuntime';
'require routepolicy/api as api';

const DATASETS = {
	domain_policy: { title: _('策略域名'), kind: 'domain' },
	domain_default: { title: _('默认域名'), kind: 'domain' },
	static_policy4: { title: _('静态策略 IP'), kind: 'static' },
	static_default4: { title: _('静态默认 IP'), kind: 'static' },
	dynamic_policy4: { title: _('动态策略 IP'), kind: 'dynamic' },
	dynamic_default4: { title: _('动态默认 IP'), kind: 'dynamic' }
};

const ROLE_NAMES = { lan: 'LAN', default: _('默认出口'), policy: _('策略出口') };
const PAGE_SIZE = 50;
const INTERVAL_MS = 5000;

// Default hits return early. Both policy sets can apply the same mark.
const DESTINATION_CHAIN = [ 'dynamic_default4', 'static_default4', 'dynamic_policy4', 'static_policy4' ];
const DESTINATION_RUNTIME = {
	lan_active: { title: _('LAN 转发'), on: _('跳转可见'), off: _('未见跳转') },
	local_active: { title: _('本机流量'), on: _('跳转可见'), off: _('未见跳转') },
	policy_ready: { title: _('策略出口'), on: _('已就绪'), off: _('未就绪') },
	blackhole: { title: _('黑洞默认路由'), on: _('有'), off: _('未见') }
};
const DESTINATION_RESULTS = {
	excluded: [ _('保留地址'), _('保留地址优先，不打策略标记，按系统路由处理。') ],
	dynamic_default4: [ _('动态默认 IP'), _('先命中并返回，清除策略标记，按系统路由处理。') ],
	static_default4: [ _('静态默认 IP'), _('先命中并返回，清除策略标记，按系统路由处理。') ],
	policy: [ _('策略 IP'), _('打策略标记，交由策略路由。') ],
	unmatched: [ _('未命中'), _('未命中任何集合，不打策略标记，按系统路由处理。建议核对该地址的域名解析结果与清单。') ]
};

function canonicalIPv4(value) {
	return /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(value);
}

function destinationEntry(entry) {
	const optional = value => value === null || typeof value === 'string' || typeof value === 'number';
	return entry === null || (!!entry && typeof entry.address === 'string' && entry.address.length > 0 && entry.address.length <= 64 &&
		typeof entry.permanent === 'boolean' && optional(entry.expires) && optional(entry.timeout));
}

// A definite conclusion needs a successful reply for the requested address with complete evidence.
function destinationProblem(reply, target) {
	if (reply?.ok !== true)
		return failure(reply);
	if (reply.dataset !== 'destination4')
		return _('返回的数据集不符');
	if (reply.address !== target)
		return _('返回的目标地址不符');
	if (typeof reply.generation !== 'string' || !reply.generation || reply.generation === 'unavailable')
		return _('缺少有效代次');
	if (!Object.hasOwn(DESTINATION_RESULTS, reply.decision))
		return _('未知的分类结果');
	const matches = reply.matches, runtime = reply.runtime;
	if (!matches || typeof matches !== 'object' || Array.isArray(matches) ||
			!DESTINATION_CHAIN.every(key => Object.hasOwn(matches, key) && destinationEntry(matches[key])))
		return _('缺少或非法的命中证据');
	if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime) ||
			!Object.keys(DESTINATION_RUNTIME).every(key => Object.hasOwn(runtime, key) && [ true, false, null ].includes(runtime[key])))
		return _('缺少或非法的运行态证据');
	const hit = key => matches[key] !== null;
	const expected = {
		excluded: true,
		unmatched: DESTINATION_CHAIN.every(key => !hit(key)),
		dynamic_default4: hit('dynamic_default4'),
		static_default4: !hit('dynamic_default4') && hit('static_default4'),
		policy: !hit('dynamic_default4') && !hit('static_default4') && (hit('dynamic_policy4') || hit('static_policy4'))
	}[reply.decision];
	return expected ? '' : _('分类结果与命中证据不一致');
}

function roleName(role) {
	const key = typeof role === 'string' ? role : role && (role.role || role.interface);
	return Object.hasOwn(ROLE_NAMES, key) ? ROLE_NAMES[key] : api.safeText(key);
}

function toBigInt(value) {
	if (typeof value === 'bigint') return value >= 0n ? value : null;
	if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
	if (typeof value !== 'string' || !/^[0-9]{1,20}$/.test(value)) return null;
	const number = BigInt(value);
	return number <= 18446744073709551615n ? number : null;
}

function formatInteger(value) {
	const number = toBigInt(value);
	return number === null ? '—' : number.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function action(label, handler) {
	return E('button', { type: 'button', 'class': 'cbi-button cbi-button-neutral', click: handler }, [ label ]);
}

function choice(label, options) {
	return E('select', { 'class': 'cbi-input-select', 'aria-label': label },
		Object.entries(options || {}).map(([ value, title ]) => E('option', { value }, [ title ])));
}

function search(label, handler, limit = true) {
	return E('input', {
		type: 'search', ...(limit ? { maxlength: 128 } : {}), 'class': 'cbi-input-text', 'aria-label': label, placeholder: label,
		keydown: event => { if (event.key === 'Enter' && !event.isComposing) handler(); }
	});
}

function tools(...controls) {
	return E('div', { style: 'display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:.5rem 0' }, controls);
}

function message() {
	return E('p', { 'class': 'cbi-section-descr', role: 'status' });
}

function table(headers, rows) {
	const header = E('tr', { 'class': 'tr table-titles' }, headers.map(title => E('th', { 'class': 'th', scope: 'col' }, [ title ])));
	return E('table', { 'class': 'table cbi-section-table' }, [
		header, ...rows.map(cells => E('tr', { 'class': 'tr' }, cells.map((value, i) =>
			E('td', { 'class': 'td', 'data-title': headers[i] }, [ value ]))))
	]);
}

function failure(reply) {
	const detail = reply?.error || reply?.message;
	return typeof detail === 'string' && detail.trim() ? detail : _('未收到有效数据，请重试。');
}

function formatBytes(value) {
	let number = toBigInt(value);
	if (number === null)
		return '—';
	let units = [ 'B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB' ];
	let unit = 0;
	while (number >= 1024n && unit < units.length - 1) {
		number /= 1024n;
		unit++;
	}
	return number.toString() + ' ' + units[unit];
}

function formatRate(value) {
	return value === null || value === undefined ? '—' : formatBytes(value) + '/s';
}

function formatTTL(value, permanent) {
	if (permanent || value === null || value === undefined || value === '')
		return permanent ? _('永久') : '—';
	let seconds = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
	if (!Number.isFinite(seconds) || seconds < 0)
		return '—';
	seconds = Math.floor(seconds);
	if (seconds < 60) return seconds + _(' 秒');
	if (seconds < 3600) return Math.floor(seconds / 60) + _(' 分钟');
	return Math.floor(seconds / 3600) + _(' 小时');
}

function counter(entry, name) {
	return entry && entry.counters && entry.counters[name] !== undefined ? entry.counters[name] : entry && entry[name];
}

function ratePoint(previous, entry, now, boot) {
	let rx = toBigInt(counter(entry, 'rx_bytes'));
	let tx = toBigInt(counter(entry, 'tx_bytes'));
	let scope = JSON.stringify([ boot, entry.ifindex, entry.roles, entry.online ]);
	let result = { at: now, rx: null, tx: null };
	let baseline = { at: now, rx: rx, tx: tx, scope: scope };
	if (!previous || previous.scope !== scope || previous.rx === null || previous.tx === null || rx === null || tx === null || now <= previous.at || rx < previous.rx || tx < previous.tx)
		return { point: result, baseline: baseline };

	let elapsed = BigInt(Math.max(1, Math.round(now - previous.at)));
	result.rx = (rx - previous.rx) * 1000n / elapsed;
	result.tx = (tx - previous.tx) * 1000n / elapsed;
	return { point: result, baseline: baseline };
}

function svg(tag, attrs) {
	const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
	for (const [ name, value ] of Object.entries(attrs))
		node.setAttribute(name, value);
	return node;
}

function svgLine(points, key, maximum, color) {
	let width = 640, height = 180, segment = [], lines = [];
	let flush = function() {
		if (segment.length > 1)
			lines.push(svg('polyline', { fill: 'none', stroke: color, 'stroke-width': '2', points: segment.join(' ') }));
		segment = [];
	};
	points.forEach(function(point) {
		let value = point[key];
		if (value === null || value === undefined) { flush(); return; }
		let x = Math.round(width * (point.at - points[0].at) / Math.max(1, points[points.length - 1].at - points[0].at));
		let y = maximum > 0n ? height - Number(value * BigInt(height) / maximum) : height;
		segment.push(x + ',' + Math.max(0, Math.min(height, y)));
	});
	flush();
	return lines;
}

function chartNode(points) {
	let maximum = 0n;
	points.forEach(function(point) {
		[ point.rx, point.tx ].forEach(function(value) { if (value !== null && value > maximum) maximum = value; });
	});
	let lines = svgLine(points, 'rx', maximum, '#1a73a8').concat(svgLine(points, 'tx', maximum, '#d9822b'));
	const plot = svg('svg', { viewBox: '0 0 640 180', width: '100%', height: '180', role: 'img', 'aria-label': _('接口接收与发送速率') });
	plot.appendChild(svg('line', { x1: 0, y1: 180, x2: 640, y2: 180, stroke: '#999' }));
	for (const line of lines) plot.appendChild(line);
	return E('div', {}, [
		E('p', { 'class': 'cbi-value-description' }, [
			lines.length ? _('近 5 分钟 · 蓝色接收 / 橙色发送 · 峰值 ') + formatRate(maximum) : _('等待连续采样以绘制速率曲线。')
		]), plot
	]);
}

function interfacePanel(reader, attached) {
	const rows = E('div'), status = message(), chart = E('div'), devices = choice(_('图表设备'));
	const pause = action(_('暂停自动刷新'), toggle);
	const refresh = action(_('刷新'), load);
	const history = new Map(), baselines = new Map();
	let timer, paused = false, failures = 0;
	const read = reader(() => api.observeInterfaces(), render);

	function stop() {
		window.clearTimeout(timer);
		read.cancel();
		baselines.clear();
		refresh.disabled = false;
	}

	function toggle() {
		paused = !paused;
		pause.textContent = paused ? _('恢复自动刷新') : _('暂停自动刷新');
		if (paused) {
			stop();
			status.textContent = _('已暂停自动刷新，可手动读取接口计数。');
		} else {
			failures = 0;
			load();
		}
	}

	function load() {
		window.clearTimeout(timer);
		refresh.disabled = true;
		if (!rows.firstChild) status.textContent = _('正在读取接口计数…');
		read();
	}

	function draw() {
		chart.replaceChildren(...(devices.value ? [ chartNode(history.get(devices.value) || []) ] : []));
	}

	function render(reply) {
		refresh.disabled = false;
		if (reply?.ok !== true || !Array.isArray(reply.interfaces) || reply.interfaces.length > 3 ||
				reply.interfaces.some(item => !item || typeof item.device !== 'string' || !item.device)) {
			baselines.clear();
			failures++;
			status.textContent = _('接口数据已过期。') + failure(reply) + (paused ? '' : _('稍后自动重试。'));
		} else {
			failures = 0;
			const now = performance.now();
			const names = reply.interfaces.map(item => item.device);
			for (const device of history.keys()) {
				if (names.includes(device)) continue;
				history.delete(device);
				baselines.delete(device);
			}
			const data = reply.interfaces.map(entry => {
				const sample = ratePoint(baselines.get(entry.device), entry, now, reply.boot_id);
				baselines.set(entry.device, sample.baseline);
				const points = history.get(entry.device) || [];
				points.push(sample.point);
				while (points.length > 150 || now - points[0].at > 300000) points.shift();
				history.set(entry.device, points);
				const pair = (name, format = formatInteger) => format(counter(entry, 'rx_' + name)) + ' / ' + format(counter(entry, 'tx_' + name));
				return [
					Array.isArray(entry.roles) ? entry.roles.map(roleName).join('、') : '—', entry.device,
					entry.online === true ? _('在线') : entry.online === false ? _('离线') : '—',
					formatRate(sample.point.rx) + ' / ' + formatRate(sample.point.tx),
					pair('bytes', formatBytes), pair('packets'), pair('errors'), pair('dropped')
				];
			});
			const missing = Array.isArray(reply.unavailable_roles) ? reply.unavailable_roles.map(roleName) : [];
			status.textContent = (data.length ? '' : _('暂无受管接口快照。')) + (missing.length ? _('缺失逻辑角色：') + missing.join('、') : '');
			rows.replaceChildren(...(data.length ? [ table([
				_('角色'), _('设备'), _('状态'), _('速率'), _('累计流量'), _('包数'), _('错误'), _('丢包')
			], data) ] : []));
			const current = devices.value;
			if (names.length !== devices.children.length || names.some((name, i) => name !== devices.children[i].value)) {
				devices.replaceChildren(...names.map(value => E('option', { value }, [ value ])));
				devices.value = names.includes(current) ? current : names[0] || '';
			}
			devices.disabled = !names.length;
			draw();
		}
		if (!paused)
			timer = window.setTimeout(() => { if (attached()) load(); }, INTERVAL_MS * Math.min(16, 2 ** failures));
	}

	devices.addEventListener('change', draw);
	return {
		node: E('div', { 'class': 'cbi-section' }, [
			tools(refresh, pause, E('span', { 'class': 'cbi-value-description' }, [ _('每 5 秒采样一次，仅在当前分区可见时刷新。') ])),
			E('p', { 'class': 'cbi-section-descr' }, [ _('各列按接收 / 发送排列，包含 IPv4、IPv6 和非 IP 流量。共用设备只统计一次。') ]),
			status, rows, tools(E('label', {}, [ _('速率趋势 '), devices ])), chart
		]),
		open: () => { if (!paused) load(); }, stop
	};
}

function rulePanel(reader) {
	const dataset = choice(_('规则类型'), Object.fromEntries(Object.entries(DATASETS).map(([ key, entry ]) => [ key, entry.title ])));
	const query = search(_('搜索当前生效规则'), searchRules);
	const status = message(), rows = E('div'), page = E('span');
	const previous = action(_('上一页'), () => load(history[history.length - 1], history.slice(0, -1)));
	const next = action(_('下一页'), () => load(cursor, history.concat(current)));
	const refresh = action(_('刷新'), restart);
	let filter = '', history = [], current = null, cursor = null, pending = null;
	const read = reader(params => api.observeQuery(params), render);

	function load(position, previousPages) {
		pending = { position, previousPages };
		refresh.disabled = previous.disabled = next.disabled = true;
		status.textContent = _('正在查询生效规则…');
		read({ dataset: dataset.value, query: filter, cursor: position || undefined, limit: PAGE_SIZE });
	}

	function restart() {
		current = cursor = null;
		history = [];
		page.textContent = '';
		rows.replaceChildren();
		load(null, []);
	}

	function searchRules() {
		filter = query.value.trim();
		restart();
	}

	function render(reply) {
		const kind = DATASETS[dataset.value].kind;
		if (!validPage(reply, dataset.value, kind === 'domain' ? 'domain' : 'address')) {
			status.textContent = _('规则查询失败：') + failure(reply) + _(' 点击“刷新”可返回首页。');
		} else {
			history = pending.previousPages;
			current = pending.position;
			cursor = reply.next_cursor;
			const headers = kind === 'domain' ? [ _('域名'), _('目标') ] : [ _('IPv4 地址'), _('剩余时间') ];
			const data = reply.items.map(item => kind === 'domain'
				? [ item.domain, roleName(item.target) ] : [ item.address, formatTTL(item.expires, kind === 'static') ]);
			rows.replaceChildren(...(data.length ? [ table(headers, data) ] : []));
			status.textContent = (data.length ? '' : _('当前筛选条件下没有生效规则。')) +
				(reply.volatile ? _('动态集合在翻页期间可能变化。') : '') + (reply.truncated ? _('结果已截断。') : '');
			page.textContent = _('第 ') + (history.length + 1) + _(' 页') +
				(Number.isSafeInteger(reply.total_matched) ? ' · ' + formatInteger(reply.total_matched) + _(' 条匹配') : '');
		}
		pending = null;
		refresh.disabled = false;
		previous.disabled = !history.length;
		next.disabled = !cursor;
	}

	dataset.addEventListener('change', () => {
		filter = query.value = '';
		restart();
	});
	return {
		node: E('div', { 'class': 'cbi-section' }, [
			E('p', { 'class': 'cbi-section-descr' }, [ _('域名来自最近一次成功应用的清单。每页最多 50 条，刷新时从首页重新读取。') ]),
			tools(dataset, query, action(_('搜索'), searchRules), refresh), status, rows,
			tools(previous, page, next)
		]),
		open: restart,
		resume: () => { if (pending) load(pending.position, pending.previousPages); }
	};
}

function validPage(reply, dataset, field) {
	return reply?.ok === true && (reply.dataset == null || reply.dataset === dataset) &&
		Array.isArray(reply.items) && reply.items.length <= PAGE_SIZE &&
		reply.items.every(item => item && typeof item[field] === 'string') &&
		(reply.next_cursor == null || typeof reply.next_cursor === 'string');
}

function sourcePanel(reader) {
	const direction = choice(_('流量方向'), { source_ingress4: _('入站 IPv4 源地址'), source_egress4: _('出站 IPv4 源地址') });
	const device = choice(_('受管设备'), { '': _('全部受管设备') });
	const sort = choice(_('排序依据'), { bytes: _('按字节'), packets: _('按数据包') });
	const query = search(_('搜索 IPv4/CIDR 前缀'), searchSource);
	const refresh = action(_('刷新'), load);
	const status = message(), note = message(), rows = E('div');
	const read = reader(params => api.observeQuery(params), render);
	let filter = '';

	function load() {
		refresh.disabled = true;
		status.textContent = _('正在查询归因 IP…');
		rows.replaceChildren();
		read({ dataset: direction.value, query: filter, device: device.value || undefined, sort: sort.value, limit: PAGE_SIZE });
	}

	function searchSource() {
		const value = query.value.trim();
		const [ address, prefix ] = value.split('/');
		const octets = address.split('.');
		if (value && (!/^\d{1,3}(\.\d{1,3}){0,3}\.?(\/\d{1,2})?$/.test(value) ||
				octets.length > 4 || octets.some(part => Number(part) > 255) ||
				(prefix != null && (octets.length !== 4 || !octets[3] || Number(prefix) > 32)))) {
			note.textContent = _('IP 查询只能使用 IPv4、CIDR 或点号数字前缀。');
			return;
		}
		note.textContent = '';
		filter = value;
		load();
	}

	function render(reply) {
		refresh.disabled = false;
		const devices = reply?.devices;
		const validDevices = Array.isArray(devices) && devices.length <= 3 && devices.every(name => typeof name === 'string' && name.length);
		if (validDevices) {
			const current = device.value;
			device.replaceChildren(E('option', { value: '' }, [ _('全部受管设备') ]),
				...devices.map(value => E('option', { value }, [ value ])));
			if (current && !devices.includes(current)) {
				device.value = '';
				note.textContent = _('所选设备已移除，已重新查询全部受管设备。');
				load();
				return;
			}
			device.value = current;
		}
		if (!validDevices || !validPage(reply, direction.value, 'address') || typeof reply.enabled !== 'boolean') {
			status.textContent = _('归因数据不可用。') + failure(reply);
		} else if (!reply.enabled) {
			status.textContent = _('按源 IP 统计已关闭。可在“基础设置 → 常规设置”启用并应用。');
		} else if (!reply.items.length) {
			status.textContent = _('当前筛选条件下没有归因 IP。');
		} else {
			status.textContent = reply.next_cursor || reply.truncated ? _('仅显示排名前 50 的源地址。') : '';
			rows.replaceChildren(table([ _('IPv4 地址'), _('设备'), _('数据包'), _('流量'), _('剩余活动时间') ],
				reply.items.map(item => [ item.address, api.safeText(item.device), formatInteger(item.packets), formatBytes(item.bytes), formatTTL(item.expires) ])));
		}
	}

	for (const control of [ direction, device, sort ]) {
		control.addEventListener('change', () => {
			note.textContent = '';
			load();
		});
	}
	return {
		node: E('div', { 'class': 'cbi-section' }, [
			E('p', { 'class': 'cbi-section-descr' }, [ _('按源 IPv4 地址统计受管路径，最多显示 50 条。流量卸载可能绕过统计，归因流量不能与接口总量直接相减。') ]),
			tools(direction, device, sort, query, action(_('搜索'), searchSource), refresh), note, status, rows
		]),
		open: load,
		resume: () => { if (refresh.disabled) load(); }
	};
}

function summaryPanel(reader) {
	const names = { source_ingress4: _('入站源 IP'), source_egress4: _('出站源 IP') };
	const rows = E('div'), status = message();
	const read = reader(() => api.observeSets(), reply => {
		button.disabled = false;
		if (reply?.ok !== true || !Array.isArray(reply.sets) || !reply.sets.length ||
				reply.sets.some(entry => !entry || !(Object.hasOwn(DATASETS, entry.dataset) || Object.hasOwn(names, entry.dataset)))) {
			status.textContent = _('集合摘要暂不可用。') + failure(reply);
			return;
		}
		status.textContent = _('读取时间 ') + new Date().toLocaleTimeString();
		rows.replaceChildren(table([ _('集合'), _('条目数'), _('容量'), _('状态') ], reply.sets.map(entry => [
			DATASETS[entry.dataset]?.title || names[entry.dataset], formatInteger(entry.count), formatInteger(entry.capacity),
			entry.enabled === false ? _('已关闭') : entry.available === false ? _('不可用') :
				entry.saturated ? _('已饱和，可能遗漏新的归因 IP') : _('可用')
		])));
	});
	const button = action(_('读取集合摘要'), () => {
		button.disabled = true;
		status.textContent = _('正在统计集合…');
		rows.replaceChildren();
		read();
	});
	return {
		node: E('div', { 'class': 'cbi-section' }, [
			tools(button, E('span', { 'class': 'cbi-value-description' }, [ _('仅在点击时统计全部集合，条目较多时请稍候。') ])), status, rows
		]),
		stop: () => { button.disabled = false; status.textContent = ''; rows.replaceChildren(); }
	};
}

function manualCoverage(reply, line) {
	const inputs = reply.manual_ipv4;
	const value = key => typeof inputs?.[key] === 'boolean' ? inputs[key] : null;
	const label = hit => hit === null ? _('未知') : hit ? _('覆盖') : _('未覆盖');
	let unknown = false, changed = false, missing = false;
	const other = [];
	const rows = [ [ 'default4', _('默认 IPv4') ], [ 'policy4', _('策略 IPv4') ] ].map(([ key, title ]) => {
		const saved = value('saved_' + key), applied = value('applied_' + key);
		const known = saved !== null && applied !== null;
		unknown ||= !known;
		changed ||= known && saved !== applied;
		missing ||= applied === true && !reply.matches['static_' + key];
		if (applied === false && reply.matches['static_' + key])
			other.push(title);
		return [ title, label(saved), label(applied),
			!known ? _('未知') : saved === applied ? _('未变') : saved ? _('待加入') : _('待移除') ];
	});
	const nodes = [
		E('h4', {}, [ _('人工清单对照') ]),
		table([ _('人工规则'), _('已保存'), _('上次应用'), _('地址变化') ], rows),
		line(_('仅比较该地址，不含未保存的编辑。静态集合还会合并清单来源，不能从命中反推来源或判断整份配置是否已应用。'))
	];
	if (value('saved_default4') && value('saved_policy4'))
		nodes.push(line(_('已保存的两类人工规则都覆盖该地址。按静态分类顺序，默认优先于策略。')));
	if (unknown)
		nodes.push(line(_('部分清单证据未知。请到“运行状态”核对应用记录，等写入结束后重查。')));
	if (missing)
		nodes.push(line(_('上次应用的人工输入覆盖该地址，当前对应静态集合却未命中。请重查并核对运行规则和应用记录。')));
	if (other.length)
		nodes.push(line(other.join(_('、')) + _(' 的静态集合已命中，上次应用的人工清单却未覆盖。请核对“清单来源”和导入记录。')));
	if (changed)
		nodes.push(line(_('需要采用变更时，请先核对“人工规则”和其他已保存的设置。到“运行状态”验证候选配置，通过后再重新应用当前配置并重查。')));
	return nodes;
}

function destinationPanel(reader) {
	const query = search(_('目标 IPv4 地址'), lookup);
	const submit = action(_('查询去向'), lookup);
	const status = message(), rows = E('div', { 'aria-live': 'polite' });
	const read = reader(params => api.observeQuery(params), render);
	let target = '';

	// Any reset drops the in-flight reply and the shown result; nothing is re-issued without a new submission.
	function reset(text) {
		read.cancel();
		submit.disabled = false;
		rows.replaceChildren();
		status.textContent = text;
	}

	function lookup() {
		const value = query.value.trim();
		if (!canonicalIPv4(value))
			return reset(_('请输入单个规范 IPv4 地址，不含前导零、CIDR 或域名。'));
		if (submit.disabled && target === value) return;
		target = value;
		submit.disabled = true;
		rows.replaceChildren();
		status.textContent = _('正在查询 ') + target + _(' 的去向…');
		read({ dataset: 'destination4', query: target });
	}

	function edited() {
		if (query.value.trim() !== target && (target || submit.disabled))
			reset(_('输入已更改，按回车重新查询。'));
	}

	function render(reply) {
		submit.disabled = false;
		const problem = destinationProblem(reply, target);
		if (problem) {
			rows.replaceChildren();
			status.textContent = _('未获得 ') + target + _(' 的确定去向，') + problem + _('，可按回车重试。');
			return;
		}
		status.textContent = '';
		const matches = reply.matches, runtime = reply.runtime, decision = reply.decision;
		const winner = DESTINATION_RESULTS[decision][0];
		const hits = DESTINATION_CHAIN.filter(key => matches[key] !== null);
		// Both policy sets apply the same mark; a default hit or a reserved address overrides everything else.
		const effective = key => decision === 'policy' || key === decision;
		const effect = key => decision === 'excluded' || !effective(key) ? _('被覆盖') : decision === 'policy' ? _('打策略标记') : _('清除策略标记');
		const overridden = hits.filter(key => !effective(key));
		const names = keys => keys.map(key => DATASETS[key].title).join(_('、'));
		const line = (text, kind) => E('p', { 'class': kind || 'cbi-value-description' }, [ text ]);
		const nodes = [ line(_('分类结果 ') + api.safeText(target) + ' → ' + winner + '。' + DESTINATION_RESULTS[decision][1]) ];
		if (overridden.length)
			nodes.push(line(names(overridden) + _(' 同时命中，已被“') + winner + _('”覆盖，不生效。')));
		if (decision === 'policy' && hits.length > 1)
			nodes.push(line(_('两种策略 IP 同时命中，效果相同。')));
		nodes.push(line(Object.keys(DESTINATION_RUNTIME).map(key => DESTINATION_RUNTIME[key].title + ' ' +
			(runtime[key] === null ? _('未知') : runtime[key] ? DESTINATION_RUNTIME[key].on : DESTINATION_RUNTIME[key].off)).join(' · ')));
		if (decision === 'policy' && runtime.policy_ready === false)
			nodes.push(line(_('策略出口未就绪，命中策略的新连接可能被阻断，实际出口不能确定。可到“运行状态”页核实策略接口。')));
		if (runtime.lan_active === false)
			nodes.push(line(_('LAN 转发未接入分类链，本结果不适用于 LAN 终端。')));
		if (runtime.local_active === false)
			nodes.push(line(_('本机流量未接入分类链，本结果不适用于路由器自身。')));
		if (hits.length)
			nodes.push(table([ _('集合'), _('命中条目'), _('剩余时间'), _('作用') ], hits.map(key => [
				DATASETS[key].title, api.safeText(matches[key].address), formatTTL(matches[key].expires, matches[key].permanent), effect(key) ])));
		nodes.push(...manualCoverage(reply, line));
		nodes.push(line(_('请让终端新建连接，在“运行状态”页对照前后计数。仍有疑问可到“诊断与迁移”页运行诊断。'), 'cbi-section-descr'));
		rows.replaceChildren(...nodes);
	}

	query.addEventListener('input', edited);
	return {
		node: E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, [ _('目标 IP 去向') ]),
			E('p', { 'class': 'cbi-section-descr' }, [ _('输入单个 IPv4，按回车或点击按钮查询一次，不自动刷新。结论只适用于进入分类链的未标记 IPv4 新连接，跳转可见不代表该连接一定经过，也不是实际出站证明。动态集合在读取间可能变化，无法反推域名，已有连接、显式标记和 DNS 重定向例外不适用。') ]),
			tools(query, submit), status, rows
		]),
		stop: () => { if (target) reset(_('已离开，结果已清除，按回车重新查询。')); }
	};
}

// Validate the whole draft before submitting it, including anything pasted after byte 253.
function canonicalHostname(value) {
	if (!/^[A-Za-z0-9.-]{1,254}$/.test(value)) return '';
	const host = value.toLowerCase().replace(/\.$/, ''), labels = host.split('.');
	return host.length <= 253 && labels.length >= 2 && !/^[0-9]+$/.test(labels[labels.length - 1]) &&
		labels.every(label => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? host : '';
}

function hostnameMatch(host, entry, count) {
	return entry === null || (count > 0 && typeof entry === 'string' && !!entry && entry === canonicalHostname(entry) &&
		(host === entry || host.endsWith('.' + entry)));
}

function manualDomainCoverage(reply, host) {
	const inputs = reply.manual_domains;
	const hint = text => E('p', { 'class': 'cbi-value-description' }, [ text ]);
	if (!inputs || inputs.generation !== reply.generation || inputs.nft_generation !== reply.nft_generation)
		return [ hint(_('人工域名暂无法核对。请等写入结束后重查，或到“运行状态”核对应用记录。')) ];

	const read = key => {
		const row = inputs[key];
		return Number.isSafeInteger(row?.count) && row.count >= 0 && row.count <= 65536 &&
			hostnameMatch(host, row.match, row.count) ? row : null;
	};
	const describe = row => !row ? _('暂无法核对') : row.match ?
		E('span', { style: 'white-space:normal;overflow-wrap:anywhere' }, [ row.match ]) : row.count ? _('未覆盖') : _('清单为空');
	let unknown = false, changed = false;
	const notes = [];
	const rows = [ [ 'policy', _('策略域名') ], [ 'default', _('默认域名') ] ].map(([ key, title ]) => {
		const saved = read('saved_' + key), applied = read('applied_' + key);
		let change = _('暂无法核对');
		if (saved && applied) {
			changed ||= saved.match !== applied.match;
			change = saved.match === applied.match ? _('未变') : !applied.match ? _('待加入') :
				!saved.match ? _('待移除') : _('条目已变');
		}
		else unknown = true;
		if (applied && !applied.match && reply[key])
			notes.push(hint(title + _('的生效清单有覆盖，上次应用的人工清单未覆盖。请核对“清单来源”和导入记录。')));
		if (applied?.match && !reply[key])
			notes.push(hint(title + _('上次应用时有人工覆盖，生效清单却未覆盖。请重查并核对应用记录。')));
		if (applied?.match && saved && !saved.match && reply[key])
			notes.push(hint(title + _('移除人工规则后，其他输入仍可能覆盖该主机名。')));
		return [ title, describe(saved), describe(applied), change ];
	});
	if (changed)
		notes.push(hint(_('如要采用变更，请核对“人工规则”和其他已保存的设置，到“运行状态”验证候选配置。通过后再重新应用并重查。')));
	if (unknown)
		notes.push(hint(_('部分人工清单暂无法核对。请等写入结束后重查，并核对应用记录。')));
	return [
		E('h4', {}, [ _('人工域名对照') ]),
		table([ _('人工清单'), _('已保存'), _('上次应用'), _('本次覆盖变化') ], rows),
		hint(_('只比较该主机名最具体的人工覆盖条目，不含未保存的编辑。生效清单还会合并其他输入，无法据此确定具体来源。')),
		...notes
	];
}

function hostnameProblem(reply, target) {
	if (reply.truncated === true) return _('生效域名清单读取不完整');
	if (reply.dataset !== 'domain_check' || reply.hostname !== target)
		return _('返回的查询与当前主机名不符');
	if (typeof reply.generation !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(reply.generation) ||
		reply.generation === 'unavailable' || typeof reply.nft_generation !== 'string' || !/^[1-9][0-9]{0,9}$/.test(reply.nft_generation) ||
		Number(reply.nft_generation) > 4294967295)
		return _('缺少有效代次');
	const host = canonicalHostname(target);
	for (const key of [ 'policy', 'default' ]) {
		const entry = reply[key], count = reply.counts?.[key];
		if (!Number.isSafeInteger(count) || count < 0 || count > 131072)
			return _('清单计数无效');
		if (!hostnameMatch(host, entry, count))
			return _('覆盖条目与查询不符');
	}
	if (reply.counts.policy + reply.counts.default > 131072) return _('清单计数无效');
	const expected = reply.policy ? (reply.default ? 'both' : 'policy') : (reply.default ? 'default' : 'none');
	return reply.relationship === expected ? '' : _('覆盖结论与证据不一致');
}

function hostnamePanel(reader) {
	const query = search(_('完整主机名'), lookup, false);
	const submit = action(_('核对域名清单'), lookup);
	const status = message(), rows = E('div', { 'aria-live': 'polite', style: 'overflow-wrap:anywhere' });
	const read = reader(params => api.observeQuery(params), render);
	let target = '';

	function reset(text) {
		read.cancel();
		target = '';
		submit.disabled = false;
		rows.replaceChildren();
		status.textContent = text;
	}

	function lookup() {
		const value = query.value.trim();
		if (!canonicalHostname(value))
			return reset(_('请输入单个完整主机名，例如 www.example.com。请去掉网址前缀、端口、路径或通配符。'));
		if (submit.disabled && target === value) return;
		target = value;
		submit.disabled = true;
		rows.replaceChildren();
		status.textContent = _('正在核对生效清单和人工域名…');
		read({ dataset: 'domain_check', query: target });
	}

	function render(reply) {
		submit.disabled = false;
		const problem = reply?.ok === true ? hostnameProblem(reply, target) : failure(reply);
		if (reply?.ok !== true || problem) {
			status.textContent = _('未能核对域名。') + problem;
			return;
		}
		status.textContent = '';
		const host = canonicalHostname(target);
		const summary = {
			both: _('两份生效清单都覆盖。请核对来源和人工清单中的重叠规则。'),
			policy: _('仅策略域名清单覆盖。'),
			default: _('仅默认域名清单覆盖。'),
			none: _('两份生效清单都未覆盖。请确认规则已更新并应用。IPv4 规则仍可能命中。')
		};
		const entry = (key, title) => {
			const match = reply[key], count = reply.counts[key];
			return [ title, match ? (match === host ? _('本域') : _('父域')) : (count ? _('未覆盖') : _('清单为空')),
				match ? E('span', { style: 'white-space:normal;overflow-wrap:anywhere' }, [ match ]) : '—', formatInteger(count) ];
		};
		rows.replaceChildren(
			E('p', {}, [ E('strong', {}, [ host ]), ' · ', summary[reply.relationship] ]),
			table([ _('生效清单'), _('关系'), _('最具体覆盖条目'), _('条目数') ], [
				entry('policy', _('策略域名')), entry('default', _('默认域名'))
			]),
			...manualDomainCoverage(reply, host),
			E('p', {}, [ _('清单无法说明实际出口。请在终端重新解析该主机名，再到“目标 IP 去向”逐个核对返回的 IPv4。') ]),
			E('p', { 'class': 'cbi-value-description' }, [ _('生效代次 ') + reply.generation + _(' · nft 代次 ') + reply.nft_generation ])
		);
	}

	query.addEventListener('input', () => {
		if (target) reset(_('输入已更改，按回车重新核对。'));
	});
	return {
		node: E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, [ _('域名清单核对') ]),
			E('p', { 'class': 'cbi-section-descr' }, [ _('输入终端访问的主机名，例如 www.example.com。按回车或点击按钮，在生效清单和人工规则中查找本域和父域。仅查询本机清单，不发起 DNS 请求。') ]),
			tools(query, submit), status, rows
		]),
		stop: () => { if (target) reset(_('已离开，结果已清除，按回车重新核对。')); }
	};
}

function sitePanel(reader, attached) {
	const labels = { bilibili: _('哔哩哔哩'), tencent_video: _('腾讯视频'), youtube: 'YouTube', protocol: _('仅识别协议'), unknown: _('未映射或未知') };
	const states = { disabled: _('请先在基础设置开启本地站点采样。'), missing: _('缺少可选的 netifyd 组件。'),
		unavailable: _('本地数据源或接入接口不可用。'), busy: _('另一窗口正在采样，请稍后重试。'),
		unsupported: _('本地服务配置或运行参数与操作手册不符。'), invalid: _('服务断开、数据异常或版本不受支持。'), limited: _('数据超过读取上限，本次没有可用排行。') };
	const note = message(), rows = E('div'), select = choice(_('采样终端'));
	const button = action(_('采样 6 秒'), start);
	let sample = null, timer = null, ticket = '', attempt = 0;
	// Collect for six seconds. Early failures and completed samples remain available for four seconds.
	const delays = [ 2500, 2500, 1000, 750, 750, 750 ];
	const begin = reader(() => api.siteSample(), reply => {
		if (reply?.ok !== true || reply.state !== 'started' || typeof reply.ticket !== 'string' || !reply.ticket)
			return fail(reply?.state);
		ticket = reply.ticket;
		poll();
	});
	const result = reader(() => api.siteSampleResult(), reply => {
		if (reply?.ok === true && reply.state === 'pending' && attempt < delays.length) return poll();
		if (reply?.ok !== true || reply.ticket !== ticket) return fail(reply?.state);
		const data = reply.sample;
		if (data?.ok !== true || data.state !== 'available') return fail(data?.state);
		const valid = values => Array.isArray(values) && values.every(entry => entry && Object.hasOwn(labels, entry.site) &&
			[entry.up, entry.down, entry.undirected].every(count => toBigInt(count) !== null));
		if (!valid(data.rows) || !data.terminals || typeof data.terminals !== 'object' || Array.isArray(data.terminals) ||
				!Object.values(data.terminals).every(valid) || !Number.isFinite(data.start_ms) || !Number.isFinite(data.end_ms))
			return fail('invalid');
		sample = data;
		select.replaceChildren(E('option', { value: '' }, [ _('全部终端') ]), ...Object.keys(data.terminals).map(value =>
			E('option', { value }, [ value === 'unknown' ? _('终端未知或超出上限') : value ])));
		select.value = '';
		select.disabled = button.disabled = false;
		show();
	});

	function start() {
		if (button.disabled) return;
		button.disabled = select.disabled = true;
		sample = null;
		attempt = 0;
		select.replaceChildren();
		rows.replaceChildren();
		note.textContent = _('正在采样，请在接入终端产生流量…');
		begin();
	}

	function poll() {
		timer = window.setTimeout(() => { if (attached()) result(); }, delays[attempt++]);
	}

	function fail(state) {
		button.disabled = false;
		note.textContent = Object.hasOwn(states, state) ? states[state] : _('采样已过期或未完成，请重试。');
	}

	function show() {
		if (!sample) return;
		const data = select.value ? sample.terminals[select.value] : sample.rows;
		let known = 0n, total = 0n;
		for (const r of data) {
			const bytes = BigInt(r.up) + BigInt(r.down) + BigInt(r.undirected);
			total += bytes;
			if (['bilibili', 'tencent_video', 'youtube'].includes(r.site)) known += bytes;
		}
		note.textContent = new Date(sample.start_ms).toLocaleTimeString() + ' – ' + new Date(sample.end_ms).toLocaleTimeString() +
			' · ' + _('已识别字节占比') + ' ' + (total ? (Number(known * 1000n / total) / 10).toFixed(1) + '%' : '—') +
			' · ' + _('捕获或排队丢包') + ' ' + formatInteger(sample.dropped) + ' · ' + _('探针丢弃包 / 字节') + ' ' + formatInteger(sample.discarded) + ' / ' + formatInteger(sample.discarded_bytes) +
			' · ' + _('略过区间 / 计数缺口') + ' ' + formatInteger(sample.omitted) + ' / ' + formatInteger(sample.gaps) +
			(sample.limited ? ' · ' + _('已达上限，部分可见') : '');
		rows.replaceChildren(data.length ? table([ _('站点或类别'), _('上传 B'), _('下载 B'), _('方向未知 B') ],
			data.map(row => [ labels[row.site], formatInteger(row.up), formatInteger(row.down), formatInteger(row.undirected) ]))
			: E('p', {}, [ _('窗口内没有可比较的已上报字节。') ]));
	}
	select.disabled = true;
	select.addEventListener('change', show);
	return {
		node: E('div', { 'class': 'cbi-section' }, [
			E('p', { 'class': 'cbi-section-descr' }, [
				_('手动采样接入设备的帧字节，按流量排序。仅明文 HTTP Host 可识别站点，TLS、QUIC 和共享 CDN 通常只显示协议。实际出口未知，旧连接、卸载流量和窗口末尾的流量可能遗漏。')
			]),
			tools(button, select), note, rows
		]),
		stop: () => {
			window.clearTimeout(timer);
			if (!button.disabled) return;
			button.disabled = false;
			note.textContent = _('已停止读取采样结果，设备上的本次采样会自行结束。');
		}
	};
}

return view.extend({
	render: function() {
		if (this.stopObserving) this.stopObserving();
		let epoch = 0, active = -1, stopped = false, suspended = false;
		const visible = () => !stopped && !suspended && document.visibilityState !== 'hidden';
		function attached() {
			if (!root.isConnected) stop();
			return visible();
		}

		// Each reader allows one in-flight RPC. Only the latest submitted request
		// in the current visible panel may update the DOM or schedule another poll.
		function reader(method, consume) {
			let pending, sequence = 0;
			const read = async params => {
				const id = ++sequence, generation = epoch;
				const current = () => id === sequence && generation === epoch && visible();
				if (pending) await pending;
				if (!current()) return;
				pending = Promise.resolve().then(() => current() && method(params)).catch(error => ({ ok: false, error: error?.message }));
				const reply = await pending;
				pending = null;
				if (current()) consume(reply);
			};
			read.cancel = () => { sequence++; };
			return read;
		}

		const panels = [
			{ title: _('接口流量'), ...interfacePanel(reader, attached) },
			{ title: _('生效规则与集合'), summary: true, ...rulePanel(reader) },
			{ title: _('IP 归因'), summary: true, ...sourcePanel(reader) },
			{ title: _('站点采样'), ...sitePanel(reader, attached) },
			{ title: _('目标 IP 去向'), ...destinationPanel(reader) },
		{ title: _('域名清单核对'), ...hostnamePanel(reader) }
		];
		const summary = summaryPanel(reader);
		const tabs = panels.map(({ title }, index) => E('a', {
			role: 'tab', href: '#routepolicy-observation', id: 'routepolicy-tab-' + index, 'aria-controls': 'routepolicy-observation',
			click: event => { event.preventDefault(); select(index); },
			keydown: event => {
				const destinations = { Home: 0, End: tabs.length - 1, ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length };
				if (!Object.hasOwn(destinations, event.key)) return;
				event.preventDefault();
				tabs[destinations[event.key]].focus();
				select(destinations[event.key]);
			}
		}, [ title ]));
		const items = tabs.map(tab => E('li', { role: 'presentation' }, [ tab ]));
		const panel = E('div', { id: 'routepolicy-observation', role: 'tabpanel' });
		const root = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, [ _('流量与集合') ]),
			rpRuntime.panel(),
			E('ul', { 'class': 'cbi-tabmenu', role: 'tablist', 'aria-label': _('观测内容') }, items), panel
		]);

		function select(index) {
			if (index === active) return;
			if (active !== -1) leave();
			active = index;
			tabs.forEach((tab, i) => {
				items[i].setAttribute('class', i === index ? 'cbi-tab' : 'cbi-tab-disabled');
				tab.setAttribute('aria-selected', String(i === index));
				tab.setAttribute('tabindex', i === index ? '0' : '-1');
			});
			panel.setAttribute('aria-labelledby', tabs[index].getAttribute('id'));
			panel.replaceChildren(panels[index].node, ...(panels[index].summary ? [ summary.node ] : []));
			if (visible()) panels[index].open?.();
		}

		function leave() {
			epoch++;
			panels[active].stop?.();
			summary.stop();
		}

		function visibility() {
			if (stopped) return;
			if (!visible()) leave();
			else if (attached()) (panels[active].resume || panels[active].open)?.();
		}

		function pagehide(event) {
			if (!event.persisted) return stop();
			suspended = true;
			leave();
		}

		function pageshow() {
			if (!suspended) return;
			suspended = false;
			visibility();
		}

		function stop() {
			if (stopped) return;
			stopped = true;
			leave();
			document.removeEventListener('visibilitychange', visibility);
			window.removeEventListener('pagehide', pagehide);
			window.removeEventListener('pageshow', pageshow);
		}

		this.stopObserving = stop;
		document.addEventListener('visibilitychange', visibility);
		window.addEventListener('pagehide', pagehide);
		window.addEventListener('pageshow', pageshow);
		select(0);
		return root;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
