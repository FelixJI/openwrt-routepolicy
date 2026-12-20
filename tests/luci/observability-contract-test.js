'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

class Element {
	constructor(tagName) {
		this.tagName = tagName;
		this.attributes = {};
		this.children = [];
		this.listeners = {};
		this.textContent = '';
		this.value = '';
		this.isConnected = true;
	}
	get firstChild() { return this.children[0] || null; }
	get textContent() { return this.text; }
	set textContent(value) { this.text = value; this.children = []; }
	appendChild(child) {
		this.children.push(child);
		if (this.tagName === 'select' && child instanceof Element && child.tagName === 'option' && this.value === '')
			this.value = child.value;
		return child;
	}
	replaceChildren(...children) { this.textContent = ''; children.forEach(child => this.appendChild(child)); }
	focus() { this.focused = true; }
	addEventListener(name, listener) { this.listeners[name] = listener; }
	setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'value') this.value = String(value); }
	getAttribute(name) { return this.attributes[name] || null; }
}

function E(tagName, attributes, children) {
	// LuCI parses a bare child string as HTML. Dynamic values must be wrapped.
	if (typeof children === 'string' && children.includes('<img'))
		throw new Error('untrusted markup passed to LuCI');
	const element = new Element(tagName);
	Object.keys(attributes || {}).forEach(function(key) {
		if (attributes[key] == null) return;
		if (typeof attributes[key] === 'function') element.addEventListener(key, attributes[key]);
		else element.setAttribute(key, attributes[key]);
	});
	(Array.isArray(children) ? children : [ children ]).forEach(function(child) { if (child != null) element.appendChild(child); });
	return element;
}

function nodeText(node) {
	if (!(node instanceof Element)) return node == null ? '' : String(node);
	return node.textContent + node.children.map(nodeText).join('');
}

function findAll(node, predicate, found) {
	found = found || [];
	if (!(node instanceof Element)) return found;
	if (predicate(node)) found.push(node);
	node.children.forEach(function(child) { findAll(child, predicate, found); });
	return found;
}

function flush() { return new Promise(function(resolve) { setImmediate(resolve); }); }

function loadPage(filename, api, clock) {
	const source = fs.readFileSync(filename, 'utf8');
	const dependencies = { view: { extend: function(value) { return value; } }, 'routepolicy/runtime': { panel: () => E('div', {}), wrap: value => value }, 'routepolicy/api': api };
	const aliases = [];
	const instances = [];
	const directive = /^'(use strict|require\s+(\S+)(?:\s+as\s+([a-zA-Z_]\S*))?)';\s*/;
	let remaining = source;
	while (true) {
		const match = directive.exec(remaining);
		if (!match) break;
		remaining = remaining.substring(match[0].length);
		if (!match[2]) continue;
		aliases.push(match[3] || match[2].replace(/[^a-zA-Z0-9_]/g, '_'));
		instances.push(dependencies[match[2]]);
	}
	const documentListeners = {};
	const document = {
		visibilityState: 'visible',
		addEventListener(name, handler) { documentListeners[name] = handler; },
		removeEventListener(name, handler) { if (documentListeners[name] === handler) delete documentListeners[name]; },
		createElementNS(namespace, tag) { const node = new Element(tag); node.namespaceURI = namespace; return node; }
	};
	const windowListeners = {};
	const timers = [];
	let sequence = 0;
	const window = {
		setTimeout: function(callback, delay) { const timer = { id: ++sequence, callback: callback, delay: delay, cancelled: false }; timers.push(timer); return timer.id; },
		clearTimeout: function(id) { timers.forEach(function(timer) { if (timer.id === id) timer.cancelled = true; }); },
		addEventListener(name, handler) { windowListeners[name] = handler; },
		removeEventListener(name, handler) { if (windowListeners[name] === handler) delete windowListeners[name]; }
	};
	const factory = new Function('window', 'document', 'performance', 'E', '_', ...aliases, source);
	return { page: factory(window, document, clock, E, function(value) { return value; }, ...instances), document: document, documentListeners: documentListeners, windowListeners: windowListeners, timers: timers };
}

function activeTimer(harness, delay) {
	return harness.timers.filter(function(timer) { return !timer.cancelled && timer.delay === delay; }).slice(-1)[0];
}

async function runTimer(harness, delay) {
	const timer = activeTimer(harness, delay);
	assert.ok(timer, 'expected a ' + delay + 'ms timer');
	timer.cancelled = true;
	timer.callback();
	await flush(); await flush(); await flush();
}

async function counterRecoveryContract() {
	let now = 1000;
	let index = 0;
	const snapshots = [
		{ rx_bytes: 'malformed', tx_bytes: '100' },
		{ rx_bytes: '100', tx_bytes: '200' },
		{ rx_bytes: '200', tx_bytes: '300' },
		{ ok: false, message: '接口快照暂不可用' },
		{ rx_bytes: '500', tx_bytes: '600' },
		{ rx_bytes: '600', tx_bytes: '700' }
	];
	const counters = function(values) {
		return Object.assign({ rx_packets: '1', tx_packets: '1', rx_errors: '0', tx_errors: '0', rx_dropped: '0', tx_dropped: '0' }, values);
	};
	const api = {
		safeText,
		observeInterfaces: function() {
			const value = snapshots[index++] || snapshots[snapshots.length - 1];
			return Promise.resolve(value.ok === false ? value : { ok: true, interfaces: [ Object.assign({ device: 'br-lan', roles: [ { role: 'lan' } ], online: true }, counters(value)) ] });
		}
	};
	const harness = loadPage(viewFile, api, { now: function() { return now; } });
	const root = harness.page.render();
	await flush(); await flush(); await flush();
	for (const delay of [ 5000, 5000, 5000, 10000, 5000 ]) {
		now += delay;
		await runTimer(harness, delay);
	}
	assert.ok(nodeText(root).includes('接口数据已过期') === false, 'a later healthy snapshot must clear the stale state');
	assert.strictEqual(findAll(root, function(node) { return node.tagName === 'polyline'; }).length, 0,
		'malformed counters and failed polls must clear the baseline so recovered samples form a disconnected chart segment');
}

async function deviceDisappearanceContract() {
	let now = 1000;
	let index = 0;
	const snapshots = [
		[ { device: 'br-lan', roles: [ { role: 'lan' } ], online: true, counters: { rx_bytes: '100', tx_bytes: '100', rx_packets: '1', tx_packets: '1', rx_errors: '0', tx_errors: '0', rx_dropped: '0', tx_dropped: '0' } } ],
		[ { device: 'br-lan', roles: [ { role: 'lan' } ], online: true, counters: { rx_bytes: '200', tx_bytes: '200', rx_packets: '2', tx_packets: '2', rx_errors: '0', tx_errors: '0', rx_dropped: '0', tx_dropped: '0' } } ],
		[],
		[ { device: 'br-lan', roles: [ { role: 'lan' } ], online: true, counters: { rx_bytes: '500', tx_bytes: '500', rx_packets: '5', tx_packets: '5', rx_errors: '0', tx_errors: '0', rx_dropped: '0', tx_dropped: '0' } } ],
		[ { device: 'br-lan', roles: [ { role: 'lan' } ], online: true, counters: { rx_bytes: '600', tx_bytes: '600', rx_packets: '6', tx_packets: '6', rx_errors: '0', tx_errors: '0', rx_dropped: '0', tx_dropped: '0' } } ]
	];
	const api = {
		safeText,
		observeInterfaces: function() { return Promise.resolve({ ok: true, interfaces: snapshots[index++] || [] }); }
	};
	const harness = loadPage(viewFile, api, { now: function() { return now; } });
	const root = harness.page.render();
	await flush(); await flush(); await flush();
	for (const delay of [ 5000, 5000, 5000, 5000 ]) {
		now += delay;
		await runTimer(harness, delay);
	}
	assert.strictEqual(findAll(root, function(node) { return node.tagName === 'polyline'; }).length, 0,
		'a device missing from a successful snapshot must discard its old baseline before it returns');
}

async function modeSwitchRateContract() {
	let now = 1000;
	let boot = 'first';
	let roles = [ 'lan' ];
	const api = {
		safeText,
		observeInterfaces: async () => ({ ok: true, boot_id: boot, interfaces: [
			{ device: 'br-lan', roles, online: true, rx_bytes: String(now), tx_bytes: String(now) }
		] })
	};
	const harness = loadPage(viewFile, api, { now: () => now });
	const root = harness.page.render();
	await flush();
	async function sample(label) {
		now += 5000;
		await runTimer(harness, 5000);
		const rows = findAll(root, row => row.attributes.class === 'tr' && nodeText(row.children[1]) === 'br-lan');
		assert.strictEqual(rows.length, 1);
		assert.strictEqual(nodeText(rows[0].children[0]), label);
		return nodeText(rows[0].children[3]);
	}
	assert.ok((await sample('LAN')).includes('/s'));
	roles = [ 'lan', 'default' ];
	assert.strictEqual(await sample('LAN、默认出口'), '— / —');
	assert.ok((await sample('LAN、默认出口')).includes('/s'));
	boot = 'second';
	assert.strictEqual(await sample('LAN、默认出口'), '— / —');
	roles = [ 'lan' ];
	assert.strictEqual(await sample('LAN'), '— / —');
}

const repo = path.resolve(__dirname, '../..');
const viewFile = path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/observability.js');
const safeText = (value, fallback) => value == null || value === '' ? fallback || '—' : String(value);
const timers = h => h.timers.filter(timer => !timer.cancelled).map(timer => timer.delay);
const find = (root, predicate) => {
	const element = findAll(root, predicate)[0];
	assert.ok(element, 'missing element ' + predicate);
	return element;
};
const button = (root, name) => find(root, node => node.tagName === 'button' && nodeText(node) === name);
const control = (root, label) => find(root, node => node.getAttribute('aria-label') === label);
async function selectTab(root, name) {
	const tab = find(root, node => node.getAttribute('role') === 'tab' && nodeText(node) === name);
	tab.listeners.click({ preventDefault() {} });
	await flush();
	assert.strictEqual(tab.getAttribute('aria-selected'), 'true');
}
function change(node, value) {
	node.value = value;
	node.listeners.change();
}
function submit(node, value) {
	node.value = value;
	node.listeners.keydown({ key: 'Enter' });
}
function pendingCall(calls) {
	return params => new Promise(resolve => calls.push({ params, resolve }));
}
function hideAndResume(harness) {
	for (const state of [ 'hidden', 'visible' ]) {
		harness.document.visibilityState = state;
		harness.documentListeners.visibilitychange();
	}
}

async function lifecycleContract() {
	const calls = [];
	const api = {
		safeText,
		observeInterfaces: pendingCall(calls),
		observeSets: () => calls.push('sets'),
		observeQuery: () => calls.push('query')
	};
	const h = loadPage(viewFile, api, { now: () => 1000 });
	const root = h.page.render();
	await flush();
	assert.strictEqual(calls.length, 1, 'default view must only read interface counters');
	hideAndResume(h);
	await flush();
	assert.strictEqual(calls.length, 1, 'resuming during a request must not start a second one');
	calls[0].resolve({ ok: false, error: 'obsolete' });
	await flush();
	assert.strictEqual(calls.length, 2);
	assert.ok(!nodeText(root).includes('obsolete'));
	calls[1].resolve({ ok: true, interfaces: [] });
	await flush();
	assert.deepStrictEqual(timers(h), [5000]);
	button(root, '暂停自动刷新').listeners.click();
	assert.deepStrictEqual(timers(h), []);
	hideAndResume(h);
	await flush();
	assert.strictEqual(calls.length, 2, 'pause must survive visibility changes');
	button(root, '刷新').listeners.click();
	await flush();
	calls[2].resolve({});
	await flush();
	assert.ok(nodeText(root).includes('接口数据已过期'), 'a malformed response must not look empty');
	assert.deepStrictEqual(timers(h), []);
	button(root, '恢复自动刷新').listeners.click();
	await flush();
	calls[3].resolve({ ok: false, error: 'unavailable' });
	await flush();
	assert.deepStrictEqual(timers(h), [10000]);
	h.windowListeners.pagehide({ persisted: true });
	assert.deepStrictEqual(timers(h), []);
	hideAndResume(h);
	await flush();
	assert.strictEqual(calls.length, 4);
	h.windowListeners.pageshow({ persisted: true });
	await flush();
	assert.strictEqual(calls.length, 5);
	const previous = h.documentListeners.visibilitychange;
	const newer = h.page.render();
	await flush();
	calls[4].resolve({ ok: true, interfaces: [{ device: 'discarded' }] });
	calls[5].resolve({ ok: true, interfaces: [] });
	await flush();
	assert.ok(!nodeText(root).includes('discarded'));
	assert.deepStrictEqual(timers(h), [5000], 'rerender must leave one timer');
	await runTimer(h, 5000);
	const onVisibility = h.documentListeners.visibilitychange;
	h.windowListeners.pagehide({ persisted: false });
	assert.deepStrictEqual(Object.keys(h.documentListeners), []);
	assert.deepStrictEqual(Object.keys(h.windowListeners), []);
	previous();
	onVisibility();
	calls[6].resolve({ ok: true, interfaces: [{ device: 'discarded' }] });
	await flush();
	assert.ok(!nodeText(newer).includes('discarded'));
	assert.deepStrictEqual(timers(h), []);
	assert.strictEqual(calls.length, 7, 'pagehide must be terminal even when an old visibility callback runs');
}

async function pendingPauseContract() {
	const calls = [];
	const h = loadPage(viewFile, { safeText, observeInterfaces: pendingCall(calls) }, { now: () => 1000 });
	const root = h.page.render();
	await flush();
	button(root, '暂停自动刷新').listeners.click();
	calls[0].resolve({ ok: true, interfaces: [{ device: 'obsolete' }] });
	await flush();
	assert.ok(!nodeText(root).includes('obsolete'), 'a paused view must not accept in-flight samples');
	assert.deepStrictEqual(timers(h), []);
	assert.ok(!button(root, '刷新').disabled);
}

async function chartContract() {
	let now = 1000, count = 9007199254740995n;
	const api = {
		safeText, observeInterfaces: async () => {
			count += 5120n;
			return { ok: true, unavailable_roles: ['policy'], interfaces: [{
				device: 'constructor', roles: [{ role: 'lan' }, { role: 'default' }], online: true,
				counters: { rx_bytes: String(count), tx_bytes: String(count), rx_packets: '2', tx_packets: '4' }
			}] };
		}
	};
	const h = loadPage(viewFile, api, { now: () => now });
	const root = h.page.render();
	await flush();
	assert.ok(nodeText(root).includes('策略出口'), 'missing roles must be visible');
	assert.ok(nodeText(root).includes('8 PiB'), '64-bit counters must not lose precision');
	async function sample() {
		now += 5000;
		await runTimer(h, 5000);
	}
	for (let index = 0; index < 151; index++) await sample();
	const lines = () => findAll(root, node => node.tagName === 'polyline');
	assert.strictEqual(lines().length, 2);
	assert.ok(lines().every(line => line.namespaceURI === 'http://www.w3.org/2000/svg'));
	assert.ok(lines().every(line => line.getAttribute('points').split(' ').length <= 61), 'history must fit five minutes');
	assert.ok(nodeText(root).includes('1 KiB/s'));
	count = 1n;
	await sample(); await sample(); await sample();
	assert.strictEqual(lines().length, 4, 'counter rollback must break both lines');
	root.isConnected = false;
	await runTimer(h, 5000);
	assert.deepStrictEqual(timers(h), [], 'a detached LuCI view must stop polling');
}

async function queryContract() {
	const calls = [], sets = [];
	const h = loadPage(viewFile, {
		safeText,
		observeInterfaces: async () => ({ ok: true, interfaces: [{ device: 'wan-test' }] }),
		observeQuery: pendingCall(calls),
		observeSets: pendingCall(sets)
	}, { now: () => 1000 });
	const root = h.page.render();
	await flush();
	const firstTab = find(root, node => node.getAttribute('role') === 'tab' && node.getAttribute('aria-selected') === 'true');
	firstTab.listeners.keydown({ key: 'ArrowRight', preventDefault() {} });
	await flush();
	assert.strictEqual(calls.length, 1);
	assert.strictEqual(calls[0].params.dataset, 'domain_policy');
	assert.strictEqual(calls[0].params.limit, 50);
	assert.deepStrictEqual(timers(h), []);
	assert.strictEqual(sets.length, 0, 'looking at a domain page must not scan nft sets');
	const dataset = control(root, '规则类型');
	change(dataset, 'domain_default');
	change(dataset, 'static_policy4');
	await flush();
	assert.strictEqual(calls.length, 1, 'no overlapping lookups');
	calls[0].resolve({ ok: false, error: 'obsolete' });
	await flush();
	assert.strictEqual(calls[1].params.dataset, 'static_policy4');
	assert.ok(!nodeText(root).includes('obsolete'));
	calls[1].resolve({ ok: true, items: [{ address: '192.0.2.1' }] });
	await flush();
	assert.ok(nodeText(root).includes('192.0.2.1'));
	change(dataset, 'domain_policy');
	await flush();
	calls[2].resolve({ ok: true, items: [], next_cursor: 'p2' });
	await flush();
	button(root, '下一页').listeners.click();
	await flush();
	assert.strictEqual(calls[3].params.cursor, 'p2');
	calls[3].resolve({ ok: true, items: [{ domain: '<img src=x onerror=alert(1)>', target: 'policy' }], volatile: true, truncated: true });
	await flush();
	assert.ok(nodeText(root).includes('<img src=x') && nodeText(root).includes('已截断'));
	button(root, '上一页').listeners.click();
	await flush();
	calls[4].resolve({ ok: false, error: 'cursor 已失效' });
	await flush();
	assert.ok(nodeText(root).includes('cursor 已失效'));
	assert.ok(!button(root, '上一页').disabled, 'a failed request must retain its cursor');
	button(root, '上一页').listeners.click();
	await flush();
	assert.strictEqual(calls[5].params.cursor, undefined);
	calls[5].resolve({ ok: true, items: [] });
	await flush();
	const query = control(root, '搜索当前生效规则');
	submit(query, 'submitted');
	query.value = 'draft';
	await flush();
	hideAndResume(h);
	calls[6].resolve({ ok: true, items: [{ domain: 'outdated' }] });
	await flush();
	assert.strictEqual(calls[7].params.query, 'submitted', 'visibility changes must not submit draft text');
	calls[7].resolve({ ok: true, items: [{ domain: 'submitted.example' }] });
	await flush();
	assert.ok(nodeText(root).includes('submitted.example') && !nodeText(root).includes('outdated'));
	submit(query, 'retry');
	await flush();
	calls[8].resolve({ ok: true, items: null });
	await flush();
	assert.ok(nodeText(root).includes('规则查询失败'));
	assert.ok(!nodeText(root).includes('当前筛选条件下没有生效规则'));
	button(root, '读取集合摘要').listeners.click();
	await flush();
	sets[0].resolve({ ok: false, error: 'busy' });
	await flush();
	assert.ok(nodeText(root).includes('集合摘要暂不可用'));
	await selectTab(root, 'IP 归因');
	assert.strictEqual(sets.length, 1, 'source queries must not read unrelated sets');
	assert.strictEqual(calls[9].params.dataset, 'source_ingress4');
	assert.strictEqual(calls[9].params.limit, 50);
	assert.strictEqual(calls[9].params.sort, 'bytes');
	assert.strictEqual(calls[9].params.query, '');
	const filter = control(root, '搜索 IPv4/CIDR 前缀');
	submit(filter, '192');
	submit(filter, '192.0.2');
	await flush();
	assert.strictEqual(calls.length, 10);
	calls[9].resolve({ ok: true, items: [{ address: 'obsolete' }] });
	await flush();
	assert.strictEqual(calls[10].params.query, '192.0.2');
	calls[10].resolve({ ok: true, enabled: true, devices: ['wan-test'], items: [{ address: '192.0.2.3', device: 'wan-test', bytes: '9007199254740997' }] });
	await flush();
	assert.ok(nodeText(root).includes('192.0.2.3') && !nodeText(root).includes('obsolete'));
	const sourceDevice = control(root, '受管设备');
	change(sourceDevice, 'wan-test');
	await flush();
	assert.strictEqual(calls[11].params.device, 'wan-test');
	calls[11].resolve({ ok: false, devices: [], message: 'device 不属于当前受管实际设备' });
	await flush();
	assert.ok(nodeText(root).includes('已移除'));
	assert.strictEqual(calls[12].params.device, undefined);
	calls[12].resolve({ ok: true, enabled: true, devices: [], items: [] });
	await flush();
	assert.ok(nodeText(root).includes('已移除'));
	change(control(root, '流量方向'), 'source_egress4');
	await flush();
	assert.strictEqual(calls[13].params.dataset, 'source_egress4');
	submit(filter, '999.999.0.1');
	await flush();
	assert.strictEqual(calls.length, 14);
	assert.ok(nodeText(root).includes('IP 查询只能使用'));
	submit(filter, '192.0.');
	await flush();
	calls[13].resolve({ ok: true, enabled: true, devices: [], items: [] });
	await flush();
	assert.strictEqual(calls[14].params.query, '192.0.', 'the backend accepts a trailing dot for IPv4 prefixes');
	await selectTab(root, '接口流量');
	calls[14].resolve({ ok: true, devices: ['wan-test'], items: [{ address: 'obsolete' }] });
	await flush();
	assert.ok(!nodeText(root).includes('obsolete'));
	assert.deepStrictEqual(timers(h), [5000]);
}

async function siteContract() {
	let results = 0;
	const h = loadPage(viewFile, {
		safeText, observeInterfaces: async () => ({ ok: true, interfaces: [] }),
		siteSample: async () => ({ ok: true, state: 'started', ticket: '123-456' }),
		siteSampleResult: async () => {
			results++;
			if (results === 1) return { ok: true, state: 'pending' };
			return { ok: true, ticket: results === 2 ? 'obsolete' : '123-456', sample: {
				ok: true, state: 'available', rows: [{ site: 'bilibili', up: '1024', down: '123', undirected: '0' }],
				terminals: {}, start_ms: 1000, end_ms: 7000
			} };
		}
	}, { now: () => 1000 });
	const root = h.page.render();
	await flush();
	await selectTab(root, '站点采样');
	assert.deepStrictEqual(timers(h), []);
	const sample = button(root, '采样 6 秒');
	sample.listeners.click();
	await flush();
	await selectTab(root, '接口流量');
	assert.deepStrictEqual(timers(h), [5000], 'leaving site view cancels result retrieval');
	await selectTab(root, '站点采样');
	sample.listeners.click();
	await flush();
	await runTimer(h, timers(h)[0]);
	await runTimer(h, timers(h)[0]);
	assert.ok(!nodeText(root).includes('哔哩哔哩'), 'another sample ticket cannot provide rows');
	sample.listeners.click();
	await flush();
	await runTimer(h, timers(h)[0]);
	assert.ok(nodeText(root).includes('哔哩哔哩'));
	assert.deepStrictEqual(timers(h), []);
}

// Replay actual core responses through the same UI as the direct LuCI tests.
async function recordedSourceContract(repo, healthy, failure, failedSets, healthySets, busySets) {
	let summary = busySets, query = failure;
	const h = loadPage(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/observability.js'), {
		safeText,
		observeInterfaces: async () => ({ ok: true, interfaces: [] }),
		observeSets: async () => summary,
		observeQuery: async () => query
	}, { now: () => 1000 });
	const root = h.page.render();
	await flush();
	await selectTab(root, 'IP 归因');
	assert.ok(nodeText(root).includes('归因数据不可用'));
	assert.ok(!nodeText(root).includes('当前筛选条件下没有归因 IP'));
	assert.ok(!nodeText(root).includes('按源 IP 统计已关闭'));
	const refresh = async () => { button(root, '刷新').listeners.click(); await flush(); };
	const readSets = async () => { button(root, '读取集合摘要').listeners.click(); await flush(); };
	await readSets();
	assert.ok(nodeText(root).includes('集合摘要暂不可用'));
	summary = failedSets;
	await readSets();
	assert.ok(nodeText(root).includes('不可用'));
	query = healthy;
	await refresh();
	assert.ok(nodeText(root).includes(healthy.items[0].address));
	summary = healthySets;
	await readSets();
	assert.ok(nodeText(root).includes('已饱和'));
	query = { ok: true, enabled: true, items: [], devices: [] };
	await refresh();
	assert.ok(nodeText(root).includes('当前筛选条件下没有归因 IP'));
	query = { ok: true, enabled: false, items: [], devices: [] };
	await refresh();
	assert.ok(nodeText(root).includes('按源 IP 统计已关闭') && nodeText(root).includes('常规设置'));
	assert.deepStrictEqual(timers(h), []);
}

async function main() {
	await lifecycleContract();
	await pendingPauseContract();
	await counterRecoveryContract();
	await deviceDisappearanceContract();
	await modeSwitchRateContract();
	await chartContract();
	await queryContract();
	await siteContract();
	await recordedSourceContract(repo, { ok: true, items: [{ address: '192.0.2.3' }], enabled: true, devices: [] },
		{ ok: false }, { ok: true, sets: [{ dataset: 'source_ingress4', available: false }] },
		{ ok: true, sets: [{ dataset: 'source_ingress4', saturated: true }] }, { ok: false });
	console.log('LuCI observability contract passed.');
}

module.exports = { recordedSourceContract };
if (require.main === module) main().catch(function(error) { console.error(error.stack || error); process.exit(1); });
