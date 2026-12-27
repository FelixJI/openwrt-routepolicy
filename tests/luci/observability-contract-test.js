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
	return params => new Promise((resolve, reject) => calls.push({ params, resolve, reject }));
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

async function destinationContract() {
	const calls = [];
	const h = loadPage(viewFile, {
		safeText, observeInterfaces: async () => ({ ok: true, interfaces: [] }),
		observeQuery: pendingCall(calls), observeSets: async () => ({ ok: false })
	}, { now: () => 1000 });
	const root = h.page.render();
	await flush();
	const tabs = findAll(root, node => node.getAttribute('role') === 'tab').map(nodeText);
	assert.deepStrictEqual(tabs.slice(0, 4), [ '接口流量', '生效规则与集合', 'IP 归因', '站点采样' ], 'existing tabs keep their order');
	assert.strictEqual(tabs[4], '目标 IP 去向');
	await selectTab(root, '生效规则与集合');
	await flush();
	assert.ok(!nodeText(root).includes('查询去向'), 'the destination lookup is not part of the rule page');
	calls[0].resolve({ ok: false });
	await flush();
	await selectTab(root, '目标 IP 去向');
	await flush();
	assert.strictEqual(calls.length, 1, 'opening the destination tab must read nothing else');
	assert.deepStrictEqual(timers(h), [], 'the destination tab must not poll');
	calls.pop();
	const destinations = () => calls.filter(call => call.params.dataset === 'destination4');
	// Remove and return the newest destination call so counts stay meaningful.
	const take = () => { const call = destinations().pop(); calls.splice(calls.indexOf(call), 1); return call; };
	const input = control(root, '目标 IPv4 地址');
	const lookup = button(root, '查询去向');
	const text = () => nodeText(root);
	const conclusion = () => text().match(/分类结果 [^。]*。/)?.[0];
	const resultTable = () => findAll(root, node => node.tagName === 'table' && nodeText(node.children[0]).includes('命中条目')).pop();
	const column = index => resultTable().children.slice(1).map(row => nodeText(row.children[index]));
	const entry = (address, extra) => Object.assign({ address, expires: null, permanent: true, timeout: null }, extra);
	const reply = (address, decision, matches, flags) => ({ ok: true, dataset: 'destination4', address, generation: 'g1', decision,
		matches: Object.assign({ dynamic_default4: null, static_default4: null, dynamic_policy4: null, static_policy4: null }, matches),
		runtime: Object.assign({ lan_active: true, local_active: true, policy_ready: true, blackhole: true }, flags) });
	const noConclusion = label => { assert.strictEqual(conclusion(), undefined, label); assert.strictEqual(resultTable(), undefined, label); };
	// Submit one address, settle the single resulting request and let the page render.
	const ask = async (address, value) => {
		submit(input, address);
		await flush();
		assert.strictEqual(destinations().length, 1, 'one submission issues exactly one request');
		const call = take();
		assert.deepStrictEqual(call.params, { dataset: 'destination4', query: address });
		if (value instanceof Error) call.reject(value); else call.resolve(value);
		await flush(); await flush();
	};
	const agreed = reply('11.22.33.44', 'static_default4', {
		static_default4: entry('11.22.33.40-11.22.33.49'),
		dynamic_policy4: entry('11.22.33.44', { expires: '42', permanent: false, timeout: '600' }),
		static_policy4: entry('11.22.0.0/16') }, { local_active: false });

	// Empty or non-canonical input never requests, whether submitted by Enter or by the button.
	for (const bad of [ '', '011.22.33.44', '11.022.33.44', '11.22.33.044', '11.22.33.44/32', '2001:db8::1', 'a.b.c.d', '256.1.1.1', '11.22.33', '11.22.33.44.5', '1e2.3.4.5' ]) {
		submit(input, bad);
		await flush();
	}
	lookup.listeners.click();
	await flush();
	assert.strictEqual(calls.length, 0, 'invalid input must not request');
	assert.ok(text().includes('请输入单个规范 IPv4') && !lookup.disabled);
	input.value = ' 11.22.33.44 ';
	lookup.listeners.click();
	await flush();
	submit(input, '11.22.33.44');
	await flush();
	const shown = take();
	assert.deepStrictEqual(shown.params, { dataset: 'destination4', query: '11.22.33.44' }, 'the button submits the trimmed draft once');
	assert.ok(lookup.disabled && text().includes('正在查询'));
	shown.resolve(agreed);
	await flush(); await flush();
	assert.strictEqual(conclusion(), '分类结果 11.22.33.44 → 静态默认 IP。', 'the first default hit wins over policy hits');
	assert.ok(text().includes('动态策略 IP、静态策略 IP 同时命中，已被“静态默认 IP”覆盖，不生效。'), 'overridden hits are named');
	assert.deepStrictEqual(column(0), [ '静态默认 IP', '动态策略 IP', '静态策略 IP' ], 'hits follow the classify chain order');
	assert.deepStrictEqual(column(1), [ '11.22.33.40-11.22.33.49', '11.22.33.44', '11.22.0.0/16' ]);
	assert.deepStrictEqual(column(2), [ '永久', '42 秒', '永久' ], 'ranges, CIDR and dynamic remaining time are listed');
	assert.deepStrictEqual(column(3), [ '清除策略标记', '被覆盖', '被覆盖' ]);
	assert.ok(text().includes('LAN 转发 跳转可见 · 本机流量 未见跳转 · 策略出口 已就绪 · 黑洞默认路由 有'), 'runtime evidence is listed');
	assert.ok(text().includes('不适用于路由器自身') && !text().includes('不适用于 LAN 终端') && !text().includes('策略出口未就绪'));
	assert.strictEqual(lookup.disabled, false);
	assert.deepStrictEqual(timers(h), []);

	// A dynamic default hit outranks the static default and both policy sets.
	await ask('11.22.33.1', reply('11.22.33.1', 'dynamic_default4', {
		dynamic_default4: entry('11.22.33.1', { expires: '30', permanent: false, timeout: '600' }),
		static_policy4: entry('11.22.33.0/24') }));
	assert.strictEqual(conclusion(), '分类结果 11.22.33.1 → 动态默认 IP。');
	assert.ok(text().includes('已被“动态默认 IP”覆盖') && text().includes('30 秒'));

	// Both policy sets may match. An unready policy egress only allows a warning, never an egress promise.
	await ask('11.22.33.2', reply('11.22.33.2', 'policy', { dynamic_policy4: entry('11.22.33.2', { expires: '5' }), static_policy4: entry('11.22.0.0/16') },
		{ policy_ready: false, blackhole: true }));
	assert.strictEqual(conclusion(), '分类结果 11.22.33.2 → 策略 IP。');
	assert.ok(text().includes('两种策略 IP 同时命中，效果相同。') && !text().includes('被覆盖'));
	const offline = nodeText(findAll(root, node => node.getAttribute('role') === 'tabpanel')[0]);
	assert.ok(offline.includes('策略出口未就绪') && offline.includes('可能被阻断') && offline.includes('实际出口不能确定'));
	for (const forbidden of [ '改走默认出口', '回落默认出口', '严格阻断', '不走策略出口', '生效' ])
		assert.ok(!offline.includes(forbidden), 'the panel must not promise egress: ' + forbidden);
	assert.deepStrictEqual(column(3), [ '打策略标记', '打策略标记' ]);
	for (const [ flags, expected ] of [ [ { blackhole: false }, '未见' ], [ { blackhole: null }, '未知' ] ]) {
		await ask('11.22.33.2', reply('11.22.33.2', 'policy', { static_policy4: entry('11.22.0.0/16') }, Object.assign({ policy_ready: false }, flags)));
		assert.ok(text().includes('黑洞默认路由 ' + expected) && text().includes('策略出口 未就绪') && text().includes('可能被阻断'));
	}

	// Reserved addresses win before any set is consulted; unmatched targets follow system routing.
	await ask('192.168.1.1', reply('192.168.1.1', 'excluded', { static_policy4: entry('192.168.0.0/16') }));
	assert.strictEqual(conclusion(), '分类结果 192.168.1.1 → 保留地址。');
	assert.ok(text().includes('已被“保留地址”覆盖'));
	await ask('11.23.0.1', reply('11.23.0.1', 'unmatched', {}, { lan_active: false }));
	assert.strictEqual(conclusion(), '分类结果 11.23.0.1 → 未命中。');
	assert.strictEqual(resultTable(), undefined, 'an unmatched target has no hit rows');
	assert.ok(text().includes('按系统路由处理') && text().includes('域名解析结果与清单') && text().includes('不适用于 LAN 终端'), 'unmatched targets get a next step');

	// Saved list membership is independent of both live classification and the rest of the file.
	const comparison = () => findAll(root, node => node.tagName === 'table' &&
		nodeText(node.children[0]).includes('上次应用')).pop();
	const compare = async (key, value) => {
		await ask(key.address, { ...key, manual_ipv4: value });
		assert.ok(conclusion(), 'known live classification remains visible');
		return comparison()?.children.slice(1).map(row => row.children.map(nodeText));
	};
	const fresh = reply('203.0.115.18', 'unmatched');
	const saved = { saved_default4: true, applied_default4: false, saved_policy4: true, applied_policy4: false };
	assert.deepStrictEqual(await compare(fresh, saved), [
		[ '默认 IPv4', '覆盖', '未覆盖', '待加入' ], [ '策略 IPv4', '覆盖', '未覆盖', '待加入' ]
	]);
	assert.ok(text().includes('默认优先') && text().includes('验证') && text().includes('重新应用'));
	assert.strictEqual(resultTable(), undefined);
	const applied = { ...saved, applied_default4: true, applied_policy4: true };
	assert.deepStrictEqual(await compare(agreed, { ...applied, saved_default4: false }), [
		[ '默认 IPv4', '未覆盖', '覆盖', '待移除' ], [ '策略 IPv4', '覆盖', '覆盖', '未变' ]
	]);
	assert.ok(text().includes('静态默认 IP') && text().includes('清单来源'));
	assert.ok(!text().includes('默认优先'), 'saved lists no longer overlap this address');
	await compare(agreed, { ...applied, saved_default4: false, applied_default4: false });
	assert.ok(text().includes('默认 IPv4 的静态集合已命中') && text().includes('导入记录'));
	assert.ok(!text().includes('待移除') && !text().includes('策略 IPv4 的静态集合已命中'));
	await compare(fresh, applied);
	assert.ok(text().includes('当前对应静态集合却未命中') && text().includes('核对运行规则'));
	await compare(agreed, applied);
	assert.ok(!text().includes('待加入') && !text().includes('待移除') && text().includes('仅比较该地址'));
	for (const missing of [ undefined, null, [], { ...saved, applied_default4: '<mark>bad</mark>', applied_policy4: 0 } ]) {
		await compare(fresh, missing);
		assert.ok(text().includes('未知') && !text().includes('待加入') && !text().includes('<mark>'));
	}
	assert.deepStrictEqual(timers(h), []);

	// Failures, rejections and incomplete evidence never look like a conclusion, and always allow a retry.
	const broken = [
		[ { ok: false, message: '观测快照暂不可用' }, '观测快照暂不可用' ],
		[ { ok: false }, '未收到有效数据' ],
		[ null, '未收到有效数据' ],
		[ new Error('权限不足'), '权限不足' ],
		[ Object.assign({}, agreed, { address: '11.22.33.45' }), '目标地址不符' ],
		[ Object.assign({}, agreed, { dataset: 'static_default4' }), '数据集不符' ],
		[ Object.assign({}, agreed, { generation: '' }), '缺少有效代次' ],
		[ Object.assign({}, agreed, { generation: 'unavailable' }), '缺少有效代次' ],
		[ Object.assign({}, agreed, { decision: 'constructor' }), '未知的分类结果' ],
		[ Object.assign({}, agreed, { decision: 'policy' }), '不一致' ],
		[ Object.assign({}, agreed, { matches: { static_default4: entry('11.22.33.40-11.22.33.49') } }), '命中证据' ],
		[ Object.assign({}, agreed, { matches: { dynamic_default4: null, static_default4: { address: 'x' }, dynamic_policy4: null, static_policy4: null } }), '命中证据' ],
		[ Object.assign({}, agreed, { runtime: { lan_active: true, local_active: true, policy_ready: true } }), '运行态证据' ],
		[ Object.assign({}, agreed, { runtime: { lan_active: 'yes', local_active: true, policy_ready: true, blackhole: true } }), '运行态证据' ]
	];
	for (const [ value, expected ] of broken) {
		await ask('11.22.33.44', value);
		assert.ok(text().includes('未获得 11.22.33.44 的确定去向，') && text().includes(expected) && text().includes('可按回车重试'), 'expected ' + expected);
		noConclusion(JSON.stringify(value));
		assert.strictEqual(lookup.disabled, false);
	}
	await ask('11.22.33.44', Object.assign({}, agreed, { matches: Object.assign({}, agreed.matches, { static_policy4: entry('<img src=x onerror=alert(1)>') }) }));
	assert.ok(text().includes('<img src=x onerror=alert(1)>'), 'hit contents and errors render as text');
	assert.deepStrictEqual(timers(h), []);

	// Editing the input drops the shown result without sending anything.
	input.value = '11.22.33.4';
	input.listeners.input();
	await flush();
	noConclusion('edited input');
	assert.ok(text().includes('输入已更改'));
	assert.strictEqual(calls.length, 0, 'editing must not request');

	// Switching targets while a request is in flight queues one lookup and drops the old reply.
	submit(input, '11.22.33.46');
	await flush();
	submit(input, '11.22.33.47');
	await flush();
	assert.strictEqual(destinations().length, 1, 'no overlapping lookups');
	take().resolve(reply('11.22.33.46', 'excluded', {}));
	await flush(); await flush();
	noConclusion('obsolete reply for a previous target');
	assert.ok(text().includes('正在查询 11.22.33.47') && lookup.disabled);
	const settled = take();
	assert.deepStrictEqual(settled.params, { dataset: 'destination4', query: '11.22.33.47' }, 'the newest target is requested once the old one settles');
	settled.resolve(reply('11.22.33.47', 'static_default4', { static_default4: entry('11.22.33.40-11.22.33.49') }));
	await flush(); await flush();
	assert.strictEqual(conclusion(), '分类结果 11.22.33.47 → 静态默认 IP。');

	// Leaving discards a completed result. Returning neither shows it again nor requests anything.
	await selectTab(root, '接口流量');
	await selectTab(root, '目标 IP 去向');
	await flush();
	noConclusion('old result after leaving');
	assert.ok(text().includes('已离开') && calls.length === 0, 'returning must neither show the old result nor scan');
	assert.strictEqual(input.value, '11.22.33.47', 'the draft is kept for a new submission');

	// Leaving mid-request cancels it. The stale reply is dropped and only a new submission queries again.
	submit(input, '11.22.33.48');
	await flush();
	const interrupted = take();
	assert.deepStrictEqual(interrupted.params, { dataset: 'destination4', query: '11.22.33.48' });
	await selectTab(root, '接口流量');
	await selectTab(root, '目标 IP 去向');
	await flush();
	input.value = 'draft';
	hideAndResume(h);
	await flush();
	interrupted.resolve(reply('11.22.33.48', 'policy', { static_policy4: entry('11.22.33.0/24') }));
	await flush(); await flush();
	noConclusion('reply interrupted by leaving');
	assert.strictEqual(calls.length, 0, 'an interrupted lookup is not re-issued and drafts are never submitted');
	assert.ok(!lookup.disabled && input.value === 'draft' && text().includes('已离开'));
	await ask('11.22.33.49', reply('11.22.33.49', 'unmatched', {}));
	assert.strictEqual(conclusion(), '分类结果 11.22.33.49 → 未命中。', 'a new draft replaces the interrupted target');
	h.windowListeners.pagehide({ persisted: false });
	assert.deepStrictEqual(Object.keys(h.documentListeners), []);
	assert.deepStrictEqual(Object.keys(h.windowListeners), []);
	assert.deepStrictEqual(timers(h), []);
}

async function hostnameContract() {
	const calls = [];
	const h = loadPage(viewFile, {
		safeText, observeInterfaces: async () => ({ ok: true, interfaces: [] }),
		observeQuery: pendingCall(calls), observeSets: async () => ({ ok: false })
	}, { now: () => 1000 });
	const root = h.page.render();
	await flush();
	const tabs = findAll(root, node => node.getAttribute('role') === 'tab').map(nodeText);
	assert.deepStrictEqual(tabs, [ '接口流量', '生效规则与集合', 'IP 归因', '站点采样', '目标 IP 去向', '域名清单核对' ], 'the hostname check is appended after the destination lookup');
	await selectTab(root, '域名清单核对');
	await flush();
	assert.strictEqual(calls.length, 0, 'opening the hostname tab must read nothing');
	assert.deepStrictEqual(timers(h), [], 'the hostname tab must not poll');
	const checks = () => calls.filter(call => call.params.dataset === 'domain_check');
	// Remove and return the newest hostname call so counts stay meaningful.
	const take = () => { const call = checks().pop(); calls.splice(calls.indexOf(call), 1); return call; };
	const input = control(root, '完整主机名');
	const lookup = button(root, '核对域名清单');
	const text = () => nodeText(root);
	assert.strictEqual(input.getAttribute('maxlength'), null, 'the input cannot silently truncate pasted names');
	const rows = (heading = '最具体覆盖条目') => {
		const found = findAll(root, node => node.tagName === 'table' && nodeText(node.children[0]).includes(heading)).pop();
		return found && found.children.slice(1).map(row => row.children.map(nodeText));
	};
	const reply = (hostname, policy, fallback, flags) => ({ ok: true, dataset: 'domain_check', hostname, generation: 'g1', nft_generation: '33',
		policy, default: fallback, relationship: policy && fallback ? 'both' : policy ? 'policy' : fallback ? 'default' : 'none',
		counts: { policy: policy ? 1 : 0, default: fallback ? 1 : 0 }, ...flags });
	for (const bad of [ 'http://example.com', '192.0.2.1', '*.example.com', 'example..com', 'example.com/path', '-bad.example.com' ])
		submit(input, bad);
	assert.strictEqual(calls.length, 0, 'URLs, addresses, wildcards and malformed labels must not be submitted');
	assert.ok(text().includes('请输入单个完整主机名'), 'an invalid draft explains the accepted form');
	// Enter submits the trimmed draft once; the button does the same.
	submit(input, ' Video.Example.COM. ');
	await flush();
	const first = take();
	assert.deepStrictEqual(first.params, { dataset: 'domain_check', query: 'Video.Example.COM.' }, 'the trimmed draft is submitted once');
	assert.ok(lookup.disabled && text().includes('正在核对'), 'a pending check disables repeated submissions');
	lookup.listeners.click();
	assert.strictEqual(calls.length, 0, 'the same hostname is not re-issued while pending');
	first.resolve(reply('Video.Example.COM.', 'video.example.com', 'example.com'));
	await flush();
	assert.ok(text().includes('两份生效清单都覆盖'), 'one Enter press yields one conclusion');
	assert.deepStrictEqual(rows(), [
		[ '策略域名', '本域', 'video.example.com', '1' ], [ '默认域名', '父域', 'example.com', '1' ]
	], 'each list shows its most specific entry and count');
	assert.ok(text().includes('目标 IP 去向'), 'bilateral coverage points to the destination lookup');
	assert.ok(text().includes('人工域名暂无法核对'), 'an older reader still gives a usable catalog result');
	const key = { generation: 'g1', nft_generation: '33' };
	const parent = { count: 2, match: 'example.com' }, exact = { count: 1, match: 'video.example.com' };
	const empty = { count: 0, match: null }, miss = { count: 3, match: null };
	const compare = async fields => {
		submit(input, 'Video.Example.COM.');
		await flush();
		take().resolve(reply('Video.Example.COM.', 'example.com', null, { manual_domains: { ...key, ...fields } }));
		await flush();
		assert.ok(text().includes('仅策略域名清单覆盖'));
		assert.deepStrictEqual(rows()[0], [ '策略域名', '父域', 'example.com', '1' ]);
	};
	await compare({ saved_policy: exact, applied_policy: empty, saved_default: miss, applied_default: parent });
	assert.ok(text().includes('待加入') && text().includes('待移除'));
	assert.ok(text().includes('上次应用') && text().includes('清单为空') && text().includes('未覆盖'));
	await compare({ saved_policy: exact, applied_policy: parent, saved_default: empty, applied_default: null });
	assert.deepStrictEqual(rows('本次覆盖变化'), [
		[ '策略域名', 'video.example.com', 'example.com', '条目已变' ],
		[ '默认域名', '清单为空', '暂无法核对', '暂无法核对' ]
	]);
	await compare({ saved_policy: miss, applied_policy: parent, saved_default: empty, applied_default: miss });
	assert.ok(text().includes('待移除') && text().includes('其他输入仍可能覆盖'));
	assert.ok(!text().includes('待加入') && !text().includes('条目已变'));
	await compare({ saved_policy: { ...parent, count: 1 }, applied_policy: parent, saved_default: empty, applied_default: miss });
	assert.ok(!text().includes('待加入') && !text().includes('待移除') && !text().includes('条目已变'));
	for (const bad of [ { generation: 'other' }, { nft_generation: '34' }, { saved_policy: { ...exact, count: 0 } },
		{ saved_policy: { ...exact, count: 65537 } }, { saved_policy: { count: 0 } },
		{ saved_policy: { count: 1, match: 'ample.com' } }, { saved_policy: { count: 1, match: '<img>' } } ]) {
		await compare({ saved_policy: exact, applied_policy: empty, ...bad });
		assert.ok(text().includes('暂无法核对') && !text().includes('待加入') && !text().includes('<img>'));
	}
	input.listeners.input();
	assert.ok(!text().includes('上次应用') && !rows(), 'editing drops both catalog and manual results');
	// Inconsistent evidence is never shown as a hit, even after a previous success.
	for (const invalid of [
		{ ok: false, error: [], policy: 'old.example' }, { ok: false, message: [] }, { truncated: true },
		{ nft_generation: '0' }, { nft_generation: '01' }, { nft_generation: '4294967296' },
		{ generation: '<img src=x onerror=alert(1)>' }, { nft_generation: 'broken' }, { policy: 'notexample.com' },
		{ policy: 'sub.a.example.com' }, { policy: 'example.com.' }, { counts: { policy: 0, default: 3 } },
		{ counts: { policy: 1, default: 131073 } }, { hostname: 'other.example.com' }
	]) {
		submit(input, 'a.example.com');
		await flush();
		take().resolve(reply('a.example.com', 'example.com', null, invalid));
		await flush();
		assert.ok(!rows() && text().includes('未能核对域名'));
	}
	const long = ('a'.repeat(63) + '.').repeat(3) + 'a'.repeat(60) + '1';
	submit(input, long + '.');
	await flush();
	take().resolve(reply(long + '.', long, null, { nft_generation: '4294967295' }));
	await flush();
	assert.strictEqual(rows()[0][2], long, 'a 253-byte name and root dot must be preserved');
	input.value += 'x';
	input.listeners.input();
	assert.ok(!rows(), 'editing immediately invalidates an existing result');
	lookup.listeners.click();
	await flush();
	assert.strictEqual(calls.length, 0, 'an overlong draft is rejected in full');
	submit(input, 'b.example.com');
	await flush();
	take().resolve(reply('b.example.com', null, null, { counts: { policy: 0, default: 3 } }));
	await flush();
	assert.ok(text().includes('两份生效清单都未覆盖'));
	assert.deepStrictEqual(rows(), [
		[ '策略域名', '清单为空', '—', '0' ], [ '默认域名', '未覆盖', '—', '3' ]
	], 'an empty list and an uncovered list are distinguished');
	// Editing the draft drops the shown result; a late reply is not evidence for the new draft.
	submit(input, 'c.example.com');
	await flush();
	const stale = take();
	input.value = 'd.example.com';
	input.listeners.input();
	submit(input, 'd.example.com');
	await flush();
	assert.strictEqual(calls.length, 0, 'no overlapping lookups');
	stale.resolve(reply('c.example.com', 'c.example.com'));
	await flush(); await flush();
	assert.ok(!rows(), 'the interrupted reply never becomes evidence');
	const fresh = take();
	assert.deepStrictEqual(fresh.params, { dataset: 'domain_check', query: 'd.example.com' }, 'the newest draft is requested once the old one settles');
	fresh.resolve({ ok: false, message: '观测快照暂不可用，请稍后重试' });
	await flush();
	assert.ok(!rows());
	assert.ok(text().includes('未能核对域名。观测快照暂不可用'), 'failures show the server message without a conclusion');
	// Evidence that disagrees with itself is refused.
	submit(input, 'e.example.com');
	await flush();
	take().resolve(reply('e.example.com', null, 'example.com', { relationship: 'policy' }));
	await flush();
	assert.ok(!rows());
	assert.ok(text().includes('覆盖结论与证据不一致'));
	// The button submits the trimmed draft too.
	input.value = ' f.example.com ';
	lookup.listeners.click();
	await flush();
	assert.deepStrictEqual(take().params, { dataset: 'domain_check', query: 'f.example.com' });
	await selectTab(root, '接口流量');
	await selectTab(root, '域名清单核对');
	await flush();
	assert.ok(!lookup.disabled && text().includes('已离开'), 'leaving mid-request cancels and explains');
	assert.strictEqual(calls.length, 0, 'an interrupted check is not re-issued');
	h.windowListeners.pagehide({ persisted: false });
	assert.deepStrictEqual(Object.keys(h.windowListeners), []);
	assert.deepStrictEqual(timers(h), []);
}

async function main() {
	await destinationContract();
	await hostnameContract();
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
