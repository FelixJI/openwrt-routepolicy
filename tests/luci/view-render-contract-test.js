'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

class CBIAbstractValue {}
class Flag extends CBIAbstractValue {}
class Value extends CBIAbstractValue {}
class ListValue extends Value {
	value(key, label) { (this.choices ??= []).push([ key, label ]); }
}
class NetworkSelect extends CBIAbstractValue {}
class NamedSection {}

const renderedOptions = [];
const sectionTabs = [];
let currentMap = null;

function makeOption(OptionClass, name, tab) {
	if (typeof OptionClass !== 'function' || !(OptionClass.prototype instanceof CBIAbstractValue))
		throw new TypeError('Class must be a descendant of CBIAbstractValue');

	const option = new OptionClass();
	option.option = name;
	option.tab = tab || null;
	option.map = currentMap;
	renderedOptions.push(option);
	return option;
}

/* LuCI renders tabbed sections in registration order and omits unbound options. */
const section = {
	addremove: true,
	option: function(OptionClass, name) { return makeOption(OptionClass, name); },
	tab: function(name) {
		if (sectionTabs.every(function(existing) { return existing.name !== name; }))
			sectionTabs.push({ name: name });
	},
	taboption: function(tab, OptionClass, name) {
		return makeOption(OptionClass, name, tab);
	}
};

class Map {
	constructor(config, title, description) { this.description = description; currentMap = this; }
	section() { return section; }
	render() { return 'rendered'; }
	save() { return Promise.resolve(); }
	reset() { return Promise.resolve(); }
	lookupOption(name, sectionId) {
		const option = renderedOptions.find(function(candidate) { return candidate.option === name; });
		return option ? [ option, sectionId ] : null;
	}
}

class Element {
	constructor(tagName) {
		this.tagName = tagName;
		this.attributes = {};
		this.children = [];
		this.listeners = {};
		this.style = {};
		this.value = '';
		this.selected = false;
		this.selectedIndex = -1;
		this.isConnected = true;
	}

	addEventListener(name, listener) { this.listeners[name] = listener; }
	getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
	hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
	setAttribute(name, value) {
		this.attributes[name] = String(value);
		if (name === 'value') this.value = String(value);
		if (name === 'selected') this.selected = true;
	}
	appendChild(child) {
		this.children.push(child);
		if (!(child instanceof Element)) return child;
		child.parentNode = this;
		if (this.tagName === 'select' && child.tagName === 'option') {
			const index = this.children.length - 1;
			if (this.selectedIndex === -1 || child.selected) {
				this.children.forEach(function(option) { option.selected = false; });
				child.selected = true;
			this.selectedIndex = index;
			this.value = child.value;
			}
		}
		return child;
	}
	replaceChildren() {
		this.children = [];
		for (let i = 0; i < arguments.length; i++)
			this.appendChild(arguments[i]);
	}
}

function makeElement(tagName, attributes, children) {
	const element = new Element(tagName);
	for (const key of Object.keys(attributes || {})) {
		const value = attributes[key];
		if (value == null) continue;
		if (typeof value === 'function') element.addEventListener(key, value);
		else element.setAttribute(key, value);
	}
	// LuCI parses a scalar string as HTML. Model the markup used by the status fixture.
	const mark = typeof children === 'string' && children.match(/^(.*?)<mark>(.*?)<\/mark>(.*)$/);
	const items = Array.isArray(children) ? children : mark
		? [ mark[1], makeElement('mark', {}, [ mark[2] ]), mark[3] ] : [ children ];
	for (const child of items)
		if (child != null) element.appendChild(child);
	return element;
}

// Exercise the shared panel itself, including transitions on an already open page.
async function runtimeContract() {
	let tick, removed, reads = 0;
	const poll = { add(fn, seconds) { tick = fn; assert.equal(seconds, 15); }, remove(fn) { removed = fn; } };
	const state = {
		ok: true, native_pending: false, service: { enabled: true, running: true, applied: true },
		routing: { ip_rule: true, real_default: true, main_default: true, route_local_traffic: false },
		nft_table: true, interfaces: { lan: { online: true }, policy: { online: true, device: 'eth1' } },
		traffic: { lan_active: true, local_active: false, forwarded: 5, dynamic: 0, static: 0, egress: 0 },
		dns_profile: 'dual'
	};
	const api = { safeText: v => String(v ?? '—'), status: async () => { reads++; return state; } };
	const src = fs.readFileSync(path.join(__dirname, '../../luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/runtime.js'), 'utf8');
	const runtime = new Function('baseclass', 'poll', 'api', 'E', '_', 'L', 'document', src)(
		{ extend: obj => obj }, poll, api, makeElement, s => s, { url: s => s }, { hidden: false });
	const panel = runtime.panel(state, null, { manualRules: true });
	const text = node => node instanceof Element ? node.children.map(text).join(' ') : String(node);
	assert.match(text(panel), /暂无分类命中/);
	assert.match(text(panel), /未见 RoutePolicy 原生 UCI 暂存/);
	assert.match(text(panel), /其他会话/);
	assert.match(text(panel), /traceroute/);
	assert.match(text(panel), /阿里 \+ 腾讯/);
	assert.equal(reads, 0);
	assert.match(text(panel), /基础运行检查\s+通过/);
	assert.doesNotMatch(text(panel), /配置\s+已应用/);
	assert.match(text(panel), /人工规则对照未知/); // older backend
	state.manual_rules = { 'domain-policy': 'same', 'domain-default': 'same', 'ipv4-default': 'same', 'ipv4-policy': 'same' };
	await tick();
	assert.match(text(panel), /四份已保存的人工清单与上次应用时一致/);
	state.native_pending = true;
	state.routing.table = 200;
	await tick();
	assert.match(text(panel), /有原生 UCI 暂存.*原编辑者/);
	assert.match(text(panel), /已提交的策略表号\s+200/);
	assert.match(text(panel), /已提交的本机分流\s+关/);
	assert.match(text(panel), /基础运行检查\s+通过/);
	assert.match(text(panel), /四份已保存的人工清单与上次应用时一致/);
	state.native_pending = null;
	await tick();
	assert.match(text(panel), /原生 UCI 暂存状态未知/);
	assert.match(text(panel), /基础运行检查\s+通过/);
	delete state.native_pending;
	await tick();
	assert.match(text(panel), /运行状态未知/);
	assert.doesNotMatch(text(panel), /基础运行检查\s+通过|四份已保存/);
	state.native_pending = false;
	state.manual_rules['ipv4-default'] = state.manual_rules['domain-policy'] = 'changed';
	await tick();
	assert.match(text(panel), /策略域名、默认覆盖 IPv4\/CIDR/);
	assert.match(text(panel), /验证候选配置.*重新应用当前配置/);
	assert.doesNotMatch(text(panel), /实际出口已改变/);
	state.manual_rules['domain-default'] = '<mark>untrusted</mark>';
	await tick();
	assert.match(text(panel), /人工规则对照未知/);
	assert.doesNotMatch(text(panel), /untrusted|与上次应用时一致/);
	delete state.manual_rules['domain-default'];
	await tick();
	assert.match(text(panel), /人工规则对照未知/);
	state.manual_rules['domain-default'] = 'same';
	state.service.applied = false;
	await tick();
	assert.match(text(panel), /人工规则对照未知/);
	state.service.applied = true;
	state.traffic.dynamic = 2;
	await tick();
	assert.match(text(panel), /出口未证实/);
	state.traffic.egress = 1;
	await tick();
	assert.match(text(panel), /已见标记流量/);
	state.policy_device_match = false;
	await tick();
	assert.match(text(panel), /策略出口未就绪/);
	state.service.enabled = false;
	await tick();
	assert.match(text(panel), /仍有运行规则/);
	assert.match(text(panel), /开关已关闭，暂停对照/);
	api.status = async () => { throw new Error('offline'); };
	await tick();
	assert.match(text(panel), /运行状态未知/);
	assert.match(text(panel), /人工规则对照未知/);
	panel.isConnected = false;
	await tick();
	assert.equal(removed, tick);
}
runtimeContract().catch(error => { console.error(error); process.exitCode = 1; });

function findByAttribute(node, name, value) {
	if (!(node instanceof Element)) return null;
	if (node.getAttribute(name) === value) return node;
	for (const child of node.children) {
		const match = findByAttribute(child, name, value);
		if (match) return match;
	}
	return null;
}

function loadView(filename, overrides) {
	const source = fs.readFileSync(filename, 'utf8');
	const api = Object.assign({ safeText: function(value, fallback) { return value == null || value === '' ? (fallback || '—') : String(value); } },
		(overrides && overrides.api) || {});
	const dependencies = {
		view: { extend: function(properties) { return properties; } },
		form: { Map: Map, NamedSection: NamedSection, Flag: Flag, Value: Value, ListValue: ListValue },
		'routepolicy/source-options': sourceOptions,
		uci: (overrides && overrides.uci) || {},
		ui: { createHandlerFn: function(ctx, fn) { return fn.bind(ctx); } },
		'routepolicy/runtime': { committedStatus: s => s, panel: () => makeElement('div', {}), wrap: value => value }, 'routepolicy/api': api,
		'tools.widgets': { NetworkSelect: NetworkSelect }
	};
	const aliases = [];
	const instances = [];
	const directive = /^'(use strict|require\s+(\S+)(?:\s+as\s+([a-zA-Z_]\S*))?)';\s*/;
	let remaining = source;

	while (true) {
		const match = directive.exec(remaining);

		if (!match)
			break;

		remaining = remaining.substring(match[0].length);
		if (!match[2])
			continue;

		if (!Object.prototype.hasOwnProperty.call(dependencies, match[2]))
			throw new Error('Unsupported view dependency: ' + match[2]);

		aliases.push(match[3] || match[2].replace(/[^a-zA-Z0-9_]/g, '_'));
		instances.push(dependencies[match[2]]);
	}

	const factory = new Function('window', 'document', 'L', 'E', '_', ...aliases, source);
	return factory((overrides && overrides.window) || {}, (overrides && overrides.document) || {}, (overrides && overrides.L) || {},
		makeElement, function(value) { return value; }, ...instances);
}

const repo = path.resolve(__dirname, '../..');
const sourceOptions = loadViewWithDependencies(
	path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/source-options.js'),
	{ baseclass: { extend: properties => properties } }
)();
const menu = JSON.parse(fs.readFileSync(path.join(
	repo,
	'luci-app-routepolicy/root/usr/share/luci/menu.d/luci-app-routepolicy.json'
), 'utf8'));

async function systemStatusContract() {
	const statusEntry = menu['admin/services/routepolicy/status'];
	assert.deepStrictEqual(statusEntry.depends, { acl: [ 'luci-app-routepolicy' ] });
	const requests = [];
	const timers = new globalThis.Map();
	let timerId = 0;
	function eventTarget() {
		const listeners = new globalThis.Map();
		return { listeners, addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) };
	}
	const document = Object.assign(eventTarget(), { visibilityState: 'visible' });
	const window = Object.assign(eventTarget(), {
		setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
		clearTimeout: id => timers.delete(id)
	});
	const view = loadView(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view', statusEntry.action.path + '.js'), {
		L: { hasViewPermission: () => false }, document, window,
		uci: { load: async () => {}, get: (config, id) => id === 'note_020000000001' ?
			{ '.type': 'device_note', label: '客厅 <mark>电视</mark>' } : null },
		api: {
			status: args => {
				assert.deepStrictEqual(args, { detail: 'overview' });
				return Promise.resolve({ ok: true, native_pending: false, service: { enabled: false }, interfaces: { lan: { name: 'lan', device: 'br-sample', online: true } } });
			},
			systemSnapshot: () => new Promise(resolve => requests.push(resolve))
		}
	});
	const loaded = await view.load();
	const text = node => node instanceof Element ? node.children.map(text).join('') : String(node);
	const hasMark = node => node instanceof Element && (node.tagName === 'mark' || node.children.some(hasMark));
	assert.equal(hasMark(makeElement('div', {}, '<mark>lab</mark>')), true);
	assert.equal(hasMark(makeElement('div', {}, [ '<mark>lab</mark>' ])), false);
	const find = (node, label) => {
		if (!(node instanceof Element)) return null;
		if (node.tagName === 'button' && text(node) === label) return node;
		for (const child of node.children) { const match = find(child, label); if (match) return match; }
		return null;
	};
	const runTimer = delay => {
		assert.equal(timers.size, 1);
		const timer = timers.values().next().value;
		assert.equal(timer.delay, delay);
		return timer.fn();
	};
	const snapshot = (total, idle, model, uptime = 3600, uploaded = '9007199254740993', period = '2026-12-01') => ({
		ok: true,
		system: { boot_id: 'boot-a', cpu: { total, idle }, model, firmware: 'OpenWrt 25.12 <mark>lab</mark>', uptime_seconds: uptime,
			load: [ 0.1, 0.2, 0.3 ], memory: { used_kib: 1024, total_kib: 2048 }, storage: null },
		terminals: { interface: 'br-sample', truncated: true, sources: { neighbors: 'available', leases: 'limited' },
			accounting: { roles: 'br-sample', terminal: { state: 'available', instance: '91/2030', period_start: period }, paths: { state: 'available' } },
			items: [ {
			kind: 'client', name: '终端 <mark>lab</mark>', mac: '02:00:00:00:00:01', interface: 'br-sample', online: null,
			identity: 'br-sample/02:00:00:00:00:01',
			usage: [ { family: 4, addresses: '192.0.2.12', upload_bytes: uploaded, download_bytes: '99' } ],
			paths: [ { role: 'policy', iif: 'br-sample', oif: 'eth2', upload_bytes: '201', download_bytes: null } ],
			observed_at: 1767225600, addresses: [
				{ address: '192.0.2.10', source: 'lease_expired', state: 'recent' },
				{ address: '192.0.2.12', source: 'lease', state: 'conflict', attributable: false },
				{ address: '地址 <mark>lab</mark>', source: 'lease_expired', state: 'recent' }
			]
		} ] }
	});
	const node = view.render(loaded);
	assert.ok(text(node).includes('已停用'));
	assert.ok(text(node).includes('br-sample'));
	assert.equal(find(node, '启用并应用'), null);
	const refresh = find(node, '刷新本机与终端');
	assert.ok(refresh);
	const first = runTimer(0);
	assert.equal(requests.length, 1);
	await refresh.listeners.click();
	assert.equal(requests.length, 1, 'manual refresh shares the in-flight sample');
	requests[0](snapshot('1700000000220', '800000000010', 'Synthetic Router'));
	await first;
	assert.ok(text(node).includes('客厅 <mark>电视</mark>'));
	assert.equal(find(node, '修改备注'), null);
	assert.equal(hasMark(node), false, 'markup from a snapshot must remain text');
	for (const label of [ 'Synthetic Router', 'OpenWrt 25.12 <mark>lab</mark>', 'CPU 使用率', '采样中', '0.1 / 0.2 / 0.3', '1.0 MiB / 2.0 MiB',
		'不可用', '终端 <mark>lab</mark>', '地址 <mark>lab</mark> · 已过期的 DHCP 租约', '最近可见 / 状态未确认',
		'DHCP 租约与邻居记录冲突', '已达到输入或显示上限', '2026-12-01',
		(9007199254740993n).toLocaleString() + ' B', '策略出口', 'br-sample → eth2' ])
		assert.ok(text(node).includes(label), 'read-only status must render ' + label);
	assert.equal(timers.size, 0, 'leaving the status page open must not continually scan terminals');
	const toggle = find(node, '开启自动刷新（30 秒）');
	assert.ok(toggle);
	toggle.listeners.click();
	const second = runTimer(30000);
	requests[1](snapshot('1700000000320', '800000000085', 'Synthetic Router', 3610, '9007199254741993'));
	await second;
	assert.ok(text(node).includes('25.0%'));
	assert.ok(text(node).includes('100 B/s / 0 B/s'), 'terminal rate must preserve values beyond 2^53');
	const capped = runTimer(30000);
	const cappedSample = snapshot('1700000000420', '800000000090', 'Capped database', 3620, '9007199254742993');
	cappedSample.terminals.accounting.terminal.saturated = true;
	requests[2](cappedSample);
	await capped;
	assert.ok(text(node).includes('累计覆盖下降，速率暂停'));
	assert.ok(text(node).includes((9007199254742993n).toLocaleString() + ' B'));
	assert.ok(!text(node).includes(' B/s'), 'an eviction window must pause differencing');
	const recovered = runTimer(30000);
	requests[3](snapshot('1700000000520', '800000000190', 'Recovered database', 3630, '9007199254743993'));
	await recovered;
	assert.ok(!text(node).includes(' B/s'), 'sampling must establish a fresh baseline after saturation');
	const stale = runTimer(30000);
	document.visibilityState = 'hidden';
	document.listeners.get('visibilitychange')();
	assert.equal(timers.size, 0);
	await refresh.listeners.click();
	assert.equal(requests.length, 5, 'hidden status page must not poll or refresh');
	document.visibilityState = 'visible';
	document.listeners.get('visibilitychange')();
	requests[4](snapshot('1700000000420', '800000000090', 'Old result'));
	await stale;
	assert.ok(!text(node).includes('Old result'), 'pre-hide responses must not update a resumed page');
	const resumed = runTimer(0);
	requests[5](snapshot('1700000000520', '800000000190', 'Current result'));
	await resumed;
	assert.ok(text(node).includes('Current result'));
	assert.ok(text(node).includes('采样中'));
	const rollover = runTimer(30000);
	requests[6](snapshot('1700000000620', '800000000200', 'New period', 3610, '9007199254741993', '2027-01-01'));
	await rollover;
	assert.ok(text(node).includes('2027-01-01'));
	assert.ok(!text(node).includes('100 B/s'), 'accounting-period changes must reset the rate baseline');
	toggle.listeners.click();
	assert.equal(timers.size, 0);
	document.visibilityState = 'hidden';
	document.listeners.get('visibilitychange')();
	document.visibilityState = 'visible';
	document.listeners.get('visibilitychange')();
	assert.equal(timers.size, 0, 'resuming must not re-enable manual sampling');
	const malformed = refresh.listeners.click();
	requests[7]({ ok: true, system: {}, terminals: { items: 'invalid' } });
	await malformed;
	assert.ok(text(node).includes('快照不可用'));
	assert.equal(timers.size, 0, 'manual sampling must not retry on its own');
	const upgrade = page => findByAttribute(page, 'id', 'routepolicy-release-upgrade');
	assert.ok(!upgrade(node).hasAttribute('open'));
	window.location = { hash: '#routepolicy-release-upgrade' };
	const reopened = view.render(loaded);
	assert.ok(upgrade(reopened).hasAttribute('open'), 'maintenance link must expose the upgrade instructions');
	assert.equal(timers.size, 1);
	assert.equal(document.listeners.size, 1);
	const last = runTimer(0);
	window.listeners.get('pagehide')({ persisted: false });
	requests[8](snapshot('1700000000620', '800000000200', 'Closed result'));
	await last;
	assert.equal(timers.size, 0);
	assert.equal(document.listeners.size, 0);
	assert.ok(!text(reopened).includes('Closed result'));

	document.visibilityState = 'hidden';
	const background = view.render(loaded);
	assert.equal(timers.size, 0);
	document.visibilityState = 'visible';
	document.listeners.get('visibilitychange')();
	const hiddenFirst = runTimer(0);
	document.visibilityState = 'hidden';
	document.listeners.get('visibilitychange')();
	document.visibilityState = 'visible';
	document.listeners.get('visibilitychange')();
	requests[9](snapshot('100', '20', 'Outdated'));
	await hiddenFirst;
	assert.ok(!text(background).includes('Outdated'));
	const firstVisible = runTimer(0);
	requests[10](snapshot('150', '21', 'First visible'));
	await firstVisible;
	assert.ok(text(background).includes('First visible'));
	assert.equal(timers.size, 0, 'the first visible sample is still one-shot');

	// A read-only user chooses one start for all comparable devices.
	const clients = (seconds, step) => {
		const s = snapshot('200', '100', 'LAN', 3600 + seconds);
		const t = s.terminals;
		t.truncated = false;
		t.sources = { addresses: 'available', gateway4: 'available', gateway6: 'available', neighbors: 'available', leases: 'available' };
		Object.assign(t.accounting.terminal, { source: 'nlbwmon', layer: 'conntrack_l3', saturated: false });
		const seed = t.items[0];
		t.items = Array.from({ length: 32 }, (_, i) => {
			const mac = '02:00:00:00:00:' + (i + 1).toString(16).padStart(2, '0');
			const address = '192.0.2.' + (i + 31);
			const base = 9007199254740993n + (i === 1 ? 9876543210n : 0n);
			return { ...seed, name: '终端-' + (i + 1) + '号', mac, identity: t.interface + '/' + mac, online: true,
				addresses: [ { address, state: 'confirmed', source: 'neighbor_reachable', attributable: true } ],
				usage: [ { family: 4, addresses: address, upload_bytes: String(base + BigInt(step * (i === 0 ? 513 : 0))),
					download_bytes: String(base + BigInt(step * (i === 31 ? 94371840 : i))) } ] };
		});
		return s;
	};
	const interval = findByAttribute(background, 'id', 'routepolicy-usage-interval');
	assert.ok(interval, 'status must offer an observation interval without write access');
	const click = label => find(background, label).listeners.click();
	const read = async (label, sample) => {
		const before = requests.length;
		const pending = click(label);
		assert.equal(requests.length, before + 1);
		requests[before](sample);
		await pending;
	};
	const report = () => text(interval);
	const firstClient = () => report().match(/终端-\d+号/)?.[0];
	const bytes = n => n.toLocaleString() + ' B';
	await read('开始观察', clients(0, 0));
	assert.ok(find(interval, '重新开始观察'));
	assert.ok(!report().includes('0 B'), 'a starting point alone is not a zero delta');
	await read('刷新本机与终端', clients(30, 1));
	assert.equal(firstClient(), '终端-32号');
	for (const value of [ '30 秒', '192.0.2.62', 'IPv4', '02:00:00:00:00:20', bytes(94371840n), '客厅 <mark>电视</mark>' ])
		assert.ok(report().includes(value), value);
	assert.equal(hasMark(interval), false);
	assert.ok(!report().includes('策略出口') && !report().includes('201 B'));
	const reads = requests.length;
	await click('按上传排序');
	assert.equal(find(interval, '按上传排序').getAttribute('aria-pressed'), 'true');
	assert.equal(find(interval, '按下载排序').getAttribute('aria-pressed'), 'false');
	assert.equal(firstClient(), '终端-1号');
	assert.ok(report().includes('513 B'));
	await click('按下载排序');
	assert.equal(firstClient(), '终端-32号');
	assert.equal(requests.length, reads, 'changing order is entirely local');

	const partial = clients(45, 1);
	const items = partial.terminals.items;
	items[1].addresses[0].attributable = false;
	items[2].usage[0].download_bytes = clients(0, 0).terminals.items[2].usage[0].download_bytes;
	items[3].usage[0].addresses = items[3].addresses[0].address = '192.0.2.155';
	items[4].kind = 'gateway';
	items[5].usage = [];
	await read('刷新读数', partial);
	assert.ok(report().includes(bytes(94371840n)), 'unchanged counters must not double the total');
	await read('刷新本机与终端', clients(60, 2));
	for (const n of [2, 3, 4, 5, 6])
		assert.ok(!report().includes('终端-' + n + '号'), 'never rejoin across a gap or regression');
	assert.ok(report().includes(bytes(188743680n)) && report().includes('60 秒'));
	const changed = clients(90, 3);
	changed.terminals.accounting.terminal.period_start = '2027-01-01';
	await read('刷新本机与终端', changed);
	assert.ok(find(interval, '开始观察') && !firstClient(), 'period rollover ends the interval');

	await read('开始观察', clients(120, 3));
	await read('刷新本机与终端', clients(150, 3));
	assert.ok(firstClient() && report().includes('0 B'), 'two equal readings are a measured zero');
	const late = click('重新开始观察');
	document.visibilityState = 'hidden';
	document.listeners.get('visibilitychange')();
	document.visibilityState = 'visible';
	document.listeners.get('visibilitychange')();
	requests[requests.length - 1](clients(180, 4));
	await late;
	assert.ok(find(interval, '开始观察') && !firstClient(), 'a late response cannot resume observation');
	assert.equal(timers.size, 0);

	// Coverage is per terminal and family. Address order alone is immaterial.
	const dual = (seconds, step) => {
		const s = clients(seconds, step);
		const first = s.terminals.items[0];
		const v6 = [ '2001:db8::1', '2001:db8::2' ];
		first.addresses.push(...v6.map(address => ({ ...first.addresses[0], address })));
		first.usage.push({ family: 6, addresses: (step ? v6.reverse() : v6).join(','),
			upload_bytes: '122', download_bytes: String(99999999999999999990n + BigInt(step * 79)) });
		s.terminals.items = [ first ];
		return s;
	};
	await read('开始观察', dual(200, 0));
	await read('刷新本机与终端', dual(230, 1));
	assert.ok(report().includes('IPv4 · 192.0.2.31') && report().includes('IPv6 · 2 个地址') && report().includes('2001:db8::1') && report().includes('79 B'));
	const loss = dual(260, 2);
	loss.terminals.items[0].addresses[1].state = 'recent';
	await read('刷新本机与终端', loss);
	assert.ok(report().includes('192.0.2.31') && !report().includes('2001:db8:'));
	await click('结束并清除');
	assert.ok(!firstClient() && !report().includes('192.0.2.31'));

	for (const change of [
		s => { s.system.boot_id = 'reboot'; }, s => { s.system.uptime_seconds = 2; },
		s => { s.terminals.accounting.roles = 'other'; }, s => { s.terminals.accounting.terminal.instance = '91/2500'; },
		s => { s.terminals.truncated = true; }, s => { s.terminals.sources.neighbors = 'unavailable'; },
		s => { s.terminals.accounting.terminal.saturated = true; }, s => { s.terminals.accounting.terminal.state = 'missing'; },
		s => { s.terminals.items[0].online = null; }, s => { s.ok = false; }
	]) {
		await read('开始观察', dual(290, 3));
		const broken = dual(320, 4);
		change(broken);
		await read('刷新本机与终端', broken);
		assert.ok(find(interval, '开始观察') && !firstClient(), 'a discontinuity must clear the interval');
	}
	await read('开始观察', dual(350, 4));
	await click('开启自动刷新（30 秒）');
	const updating = runTimer(30000);
	await click('结束并清除');
	requests[requests.length - 1](dual(380, 5));
	await updating;
	assert.ok(!firstClient() && find(interval, '开始观察'));
	await click('停止自动刷新');
	assert.equal(timers.size, 0);

	// DHCP leases are optional when the kernel confirms a static client.
	const staticOnly = (t, n) => {
		const s = dual(t, n);
		s.terminals.sources.leases = s.terminals.sources.gateway6 = 'unavailable';
		return s;
	};
	await read('开始观察', staticOnly(400, 0));
	await read('刷新本机与终端', staticOnly(430, 1));
	assert.ok(report().includes('192.0.2.31') && !report().includes('2001:db8:'));
	await read('刷新本机与终端', dual(460, 2));
	assert.ok(find(interval, '开始观察') && !firstClient(), 'a source change needs a new start');
	view.stopSystemSnapshot();
}

const settingsView = menu['admin/services/routepolicy/settings'].action.path;
assert.match(settingsView, /^routepolicy\/settings-v[0-9]+$/,
	'the settings route must use a package-owned asset generation so an old form.NetworkSelect view cannot survive an upgrade');
const settings = loadView(path.join(
	repo,
	'luci-app-routepolicy/htdocs/luci-static/resources/view', settingsView + '.js'
));

assert.strictEqual(settings.render(), 'rendered');
assert.match(currentMap.description, /初始化期间.*其他页面或 SSH.*SmartDNS.*确认成功或回滚完成.*配置冲突/);
assert.deepStrictEqual(
	renderedOptions.filter(function(option) { return option instanceof NetworkSelect; }).map(function(option) { return option.option; }),
	[ 'lan_interface', 'default_interface', 'policy_interface' ]
);

/* ---------- native LuCI tab grouping contract ---------- */

const tabOrder = sectionTabs.map(function(tab) { return tab.name; });
assert.ok(tabOrder.includes('advanced'), 'the advanced tab must survive the basic-settings regression fix');
assert.strictEqual(tabOrder[0], 'general',
	'the general tab must be registered first so the default visible tab holds the basic controls');

/* renderUCISection placement rule: a tabbed section renders only options
   bound to a registered tab, so this list is what actually reaches the DOM. */
assert.deepStrictEqual(
	renderedOptions.filter(function(option) { return tabOrder.indexOf(option.tab) >= 0; }).map(function(option) { return option.option; }),
	[ 'enabled', 'lan_interface', 'default_interface', 'policy_interface',
	  'strict_enforcement', 'dns_redirect', 'warm_restore', 'route_local_traffic', 'source_accounting', 'site_accounting',
	  'route_table', 'rule_priority', 'mark', 'mark_mask', 'smartdns_enabled', 'smartdns_policy_group',
	  'auto_update', 'update_hour', 'update_minute', 'update_via_policy_interface',
	  'source_idle_timeout', 'source_max_entries' ],
	'every settings control must actually reach the tabbed DOM');

assert.deepStrictEqual(
	renderedOptions.filter(function(option) { return option.tab === tabOrder[0]; }).map(function(option) { return option.option; }),
	[ 'enabled', 'lan_interface', 'default_interface', 'policy_interface',
	  'strict_enforcement', 'dns_redirect', 'warm_restore', 'route_local_traffic', 'source_accounting', 'site_accounting' ],
	'the default visible tab must hold the basic controls including the enable switch');

assert.deepStrictEqual(
	renderedOptions.filter(function(option) { return option.tab === 'advanced'; }).map(function(option) { return option.option; }),
	[ 'route_table', 'rule_priority', 'mark', 'mark_mask', 'smartdns_enabled', 'smartdns_policy_group',
	  'auto_update', 'update_hour', 'update_minute', 'update_via_policy_interface',
	  'source_idle_timeout', 'source_max_entries' ],
	'all advanced controls must stay on the advanced tab');

const enabledOption = renderedOptions.find(function(option) { return option.option === 'enabled'; });
assert.strictEqual(enabledOption.default, '0', 'RoutePolicy must stay opt-in by default');
assert.strictEqual(enabledOption.rmempty, false,
	'an explicit disable must persist enabled=0 in UCI instead of being removed by the LuCI form Flag rmempty rule');
for (const name of [ 'strict_enforcement', 'dns_redirect', 'warm_restore', 'smartdns_enabled', 'auto_update' ]) {
	const flag = renderedOptions.find(option => option.option === name);
	assert.strictEqual(flag.rmempty, false, 'saving an unrelated setting must preserve required flag ' + name);
}
for (const expected of [ [ 'strict_enforcement', '1' ], [ 'dns_redirect', '1' ], [ 'warm_restore', '1' ],
		[ 'route_local_traffic', '0' ], [ 'source_accounting', '0' ], [ 'site_accounting', '0' ] ]) {
	const option = renderedOptions.find(function(candidate) { return candidate.option === expected[0]; });
	assert.strictEqual(option.default, expected[1], expected[0] + ' must keep its existing default semantics');
}

const download = renderedOptions.find(option => option.option === 'update_via_policy_interface');
assert.strictEqual(download.default, '1');
assert.strictEqual(download.rmempty, false);
assert.deepStrictEqual(download.choices, [ [ '1', '策略出口' ], [ '0', '默认出口（单臂为 LAN）' ] ]);

const smartdns = loadView(path.join(
	repo,
	'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/smartdns.js'
));
const smartdnsPage = smartdns.render([ {
	initialized: true,
	settings: { enabled: { explicit: '1' } },
	servers: [ { id: 'resolver', enabled: '1', type: 'tls', ip: '1.1.1.1' } ]
}, { content: '' } ]);
for (const expected of [ [ 'enabled', '1' ], [ 'server.resolver.enabled', '1' ], [ 'server.resolver.type', 'tls' ] ]) {
	const select = findByAttribute(smartdnsPage, 'data-key', expected[0]);
	assert.ok(select, expected[0] + ' control must render');
	assert.strictEqual(select.value, expected[1], expected[0] + ' must reflect the rpcd value');
	assert.strictEqual(select.children.filter(function(option) { return option.hasAttribute('selected'); }).length, 1,
		expected[0] + ' must render exactly one selected option');
}

const mark = renderedOptions.find(function(option) { return option.option === 'mark'; });
const mask = renderedOptions.find(function(option) { return option.option === 'mark_mask'; });
const localTraffic = renderedOptions.find(function(option) { return option.option === 'route_local_traffic'; });
const sourceAccounting = renderedOptions.find(function(option) { return option.option === 'source_accounting'; });
const sourceTimeout = renderedOptions.find(function(option) { return option.option === 'source_idle_timeout'; });
const sourceMaximum = renderedOptions.find(function(option) { return option.option === 'source_max_entries'; });
assert.strictEqual(typeof mark.validate, 'function', 'mark must use a backend-compatible custom validator');
assert.strictEqual(typeof mask.validate, 'function', 'mark_mask must use a backend-compatible custom validator');
for (const value of [ '0x1', '0x100', '0x80000000' ]) {
	mark.formvalue = function() { return value; };
	mask.formvalue = function() { return value; };
	assert.strictEqual(mark.validate('main', value), true, value + ' must be a valid mark bit');
	assert.strictEqual(mask.validate('main', value), true, value + ' must be a valid mark mask');
}
for (const value of [ '256', '0x0', '0x101', '0x100000000', '0X100' ]) {
	mark.formvalue = function() { return value; };
	mask.formvalue = function() { return value; };
	assert.notStrictEqual(mark.validate('main', value), true, value + ' must be rejected as a mark bit');
}
mark.formvalue = function() { return '0x100'; };
mask.formvalue = function() { return '0x200'; };
assert.notStrictEqual(mark.validate('main', '0x100'), true, 'mark and mask must be identical');
assert.notStrictEqual(mask.validate('main', '0x200'), true, 'mask and mark must be identical');
assert.strictEqual(localTraffic.default, '0', 'router-local traffic classification must remain opt-in by default');
assert.strictEqual(sourceAccounting.default, '0', 'source accounting must remain opt-in by default');
assert.strictEqual(sourceTimeout.datatype, 'range(60,86400)', 'source accounting timeout must have the backend-compatible bound');
assert.strictEqual(sourceMaximum.datatype, 'range(256,16384)', 'source accounting capacity must have the backend-compatible bound');

/* ---------- lifecycle wizard ---------- */

function loadLifecycleModule() {
	function BaseClass() {}
	BaseClass.extend = function(properties) {
		function Subclass() {}
		Subclass.prototype = Object.create(BaseClass.prototype);
		Object.assign(Subclass.prototype, properties);
		return Subclass;
	};
	const lifecycleFactory = loadViewWithDependencies(
		path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/lifecycle.js'),
		{ baseclass: BaseClass }
	);
	return new (lifecycleFactory())();
}

/* Re-run the directive loader with a custom dependency set for the wizard. */
function loadViewWithDependencies(filename, dependencies) {
	const source = fs.readFileSync(filename, 'utf8');
	const aliases = [];
	const instances = [];
	const directive = /^'(use strict|require\s+(\S+)(?:\s+as\s+([a-zA-Z_]\S*))?)';\s*/;
	let remaining = source;
	while (true) {
		const match = directive.exec(remaining);
		if (!match) break;
		remaining = remaining.substring(match[0].length);
		if (!match[2]) continue;
		if (!Object.prototype.hasOwnProperty.call(dependencies, match[2]))
			throw new Error('Unsupported view dependency: ' + match[2]);
		aliases.push(match[3] || match[2].replace(/[^a-zA-Z0-9_]/g, '_'));
		instances.push(dependencies[match[2]]);
	}
	const factory = new Function('window', 'document', 'L', 'E', '_', ...aliases, source);
	return function(L, window, document) {
		return factory(window, document, L, makeElement, function(value) { return value; }, ...instances);
	};
}

const wizardEntry = menu['admin/services/routepolicy/wizard'];
assert.ok(wizardEntry, 'the menu must expose the lifecycle wizard entry');
assert.strictEqual(wizardEntry.action.path, 'routepolicy/wizard');
assert.strictEqual(wizardEntry.depends.acl[0], 'luci-app-routepolicy');

const wizardLoadCalls = [];
const wizardApi = {
	safeText: function(value, fallback) { return value == null || value === '' ? (fallback || '—') : String(value); },
	initStatus: function() { wizardLoadCalls.push('init_status'); return Promise.resolve({ ok: true, phase: 'absent' }); },
	restoreStatus: function() { wizardLoadCalls.push('restore_status'); return Promise.resolve({ ok: true, candidate_pending: false, declaration_phase: 'absent', init_token: '' }); }
};
for (const forbidden of [ 'init_discover', 'init_preview', 'init_prepare', 'init_candidate', 'init_apply', 'init_cancel', 'init_finish', 'init_recover',
	'config_export', 'config_import', 'restore_prepare', 'restore_recover', 'exit_preview', 'exit_prepare',
	'exit_candidate', 'exit_apply', 'write_user_list' ]) {
	const camel = forbidden.replace(/_([a-z])/g, function(_, c) { return c.toUpperCase(); });
	wizardApi[camel] = function() {
		wizardLoadCalls.push(forbidden);
		return Promise.reject(new Error(forbidden + ' must not be callable during load or render'));
	};
}
let wizardPosted = false;
const ruleEditor = loadViewWithDependencies(
	path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/rule-editor.js'),
	{ baseclass: { extend: properties => properties }, 'routepolicy/api': wizardApi }
)();
const wizardFactory = loadViewWithDependencies(
	path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/wizard.js'),
	{
		view: { extend: function(properties) { return properties; } },
		uci: {
			load: function() { wizardLoadCalls.push('uci.load'); return Promise.resolve(); },
			get: function() { return null; },
			sections: function() { return []; },
			set: function() { throw new Error('wizard render must not write UCI'); }
		},
		ui: {
			createHandlerFn: function(ctx, fn) { return fn.bind(ctx); },
			addNotification: function() {}
		},
		request: {
			post: function() { wizardPosted = true; return Promise.reject(new Error('render must not post')); }
		},
		'routepolicy/runtime': { panel: () => makeElement('div', {}) }, 'routepolicy/api': wizardApi,
		'routepolicy/lifecycle': loadLifecycleModule(),
		'routepolicy/source-options': sourceOptions,
		'routepolicy/rule-editor': ruleEditor
	}
);
const wizard = wizardFactory({}, { setTimeout: function() { return 1; }, clearTimeout: function() {} }, {});
assert.strictEqual(wizard.handleSave, null, 'the wizard must not render a form Save footer');
assert.strictEqual(wizard.handleSaveApply, null, 'the wizard must not render a form Save & Apply footer');
assert.strictEqual(wizard.handleReset, null, 'the wizard must not render a form Reset footer');

(async function() {
	await systemStatusContract();
	const loaded = await wizard.load();
	const wizardRoot = wizard.render(loaded);
	for (const call of wizardLoadCalls)
		assert.ok(call === 'init_status' || call === 'restore_status' || call === 'uci.load',
			'wizard load/render must stay read-only, got ' + call);
	assert.strictEqual(wizardPosted, false, 'render must not POST the confirmation endpoint');
	let wizardText = '';
	const collect = function(node) {
		if (node == null) return;
		if (!(node instanceof Element)) { wizardText += String(node); return; }
		wizardText += node.textContent;
		node.children.forEach(collect);
	};
	collect(wizardRoot);
	for (const expected of [ '初始化与恢复向导', '未初始化', '首次配置向导', '导入恢复', '退出', '重新检测状态', '默认启用开关' ])
		assert.ok(wizardText.includes(expected), 'wizard overview must display ' + expected);

	/* Hostile backend values render as literal plain text. */
	const hostile = wizard.render([
		{ ok: true, phase: 'pending', token: 'd'.repeat(32), management_address: '<img src=x onerror=alert(1)>',
			remaining_seconds: 60, http_confirmation_ready: false, confirmation_transport: '<script>alert(2)</script>',
			conflicts: '<script>alert(3)</script>' },
		{ ok: true, candidate_pending: false, declaration_phase: 'absent', init_token: '' }
	]);
	let hostileText = '';
	const hostileCollect = function(node) {
		if (node == null) return;
		if (!(node instanceof Element)) { hostileText += String(node); return; }
		hostileText += node.textContent;
		node.children.forEach(hostileCollect);
	};
	hostileCollect(hostile);
	for (const expected of [ '<img src=x onerror=alert(1)>', '<script>alert(3)</script>' ])
		assert.ok(hostileText.includes(expected), 'backend values must render as literal text: ' + expected);
	const scanEventAttributes = function(node, found) {
		found = found || [];
		if (!(node instanceof Element)) return found;
		for (const name of Object.keys(node.attributes))
			if (/^on/i.test(name)) found.push(name);
		node.children.forEach(function(child) { scanEventAttributes(child, found); });
		return found;
	};
	assert.deepStrictEqual(scanEventAttributes(hostile), [], 'no inline event attribute may be derived from data');
})().then(function() {
	console.log('LuCI view render contract passed.');
}, function(error) {
	console.error(error.stack || error);
	process.exit(1);
});
