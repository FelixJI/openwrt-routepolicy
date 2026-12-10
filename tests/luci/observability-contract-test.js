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
	}
	appendChild(child) {
		this.children.push(child);
		if (this.tagName === 'select' && child instanceof Element && child.tagName === 'option' && this.value === '')
			this.value = child.value;
		return child;
	}
	replaceChildren(...children) { this.children = children; }
	addEventListener(name, listener) { this.listeners[name] = listener; }
	setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'value') this.value = String(value); }
	getAttribute(name) { return this.attributes[name] || null; }
}

function E(tagName, attributes, children) {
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
	const dependencies = { view: { extend: function(value) { return value; } }, 'routepolicy/api': api };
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
	const document = { visibilityState: 'visible', addEventListener: function(name, handler) { documentListeners[name] = handler; } };
	const windowListeners = {};
	const timers = [];
	let sequence = 0;
	const window = {
		setTimeout: function(callback, delay) { const timer = { id: ++sequence, callback: callback, delay: delay, cancelled: false }; timers.push(timer); return timer.id; },
		clearTimeout: function(id) { timers.forEach(function(timer) { if (timer.id === id) timer.cancelled = true; }); },
		addEventListener: function(name, handler) { windowListeners[name] = handler; }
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

async function counterRecoveryContract(repo) {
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
		safeText: function(value, fallback) { return value == null || value === '' ? (fallback || '—') : String(value); },
		observeInterfaces: function() {
			const value = snapshots[index++] || snapshots[snapshots.length - 1];
			return Promise.resolve(value.ok === false ? value : { ok: true, interfaces: [ Object.assign({ device: 'br-lan', roles: [ { role: 'lan' } ], online: true }, counters(value)) ] });
		},
		observeSets: function() { return Promise.resolve({ ok: true, source_accounting: false, sets: [] }); },
		observeQuery: function() { return Promise.resolve({ ok: true, items: [] }); }
	};
	const harness = loadPage(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/observability.js'), api, { now: function() { return now; } });
	const root = harness.page.render();
	await flush(); await flush(); await flush();
	for (const delay of [ 2000, 2000, 2000, 4000, 2000 ]) {
		now += delay;
		await runTimer(harness, delay);
	}
	assert.ok(nodeText(root).includes('接口数据已过期') === false, 'a later healthy snapshot must clear the stale state');
	assert.strictEqual(findAll(root, function(node) { return node.tagName === 'polyline'; }).length, 0,
		'malformed counters and failed polls must clear the baseline so recovered samples form a disconnected chart segment');
}

async function deviceDisappearanceContract(repo) {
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
		safeText: function(value, fallback) { return value == null || value === '' ? (fallback || '—') : String(value); },
		observeInterfaces: function() { return Promise.resolve({ ok: true, interfaces: snapshots[index++] || [] }); },
		observeSets: function() { return Promise.resolve({ ok: true, source_accounting: false, sets: [] }); },
		observeQuery: function() { return Promise.resolve({ ok: true, items: [] }); }
	};
	const harness = loadPage(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/observability.js'), api, { now: function() { return now; } });
	const root = harness.page.render();
	await flush(); await flush(); await flush();
	for (const delay of [ 2000, 2000, 2000, 2000 ]) {
		now += delay;
		await runTimer(harness, delay);
	}
	assert.strictEqual(findAll(root, function(node) { return node.tagName === 'polyline'; }).length, 0,
		'a device missing from a successful snapshot must discard its old baseline before it returns');
}

async function modeSwitchRateContract(repo) {
	let now = 1000;
	let boot = 'first';
	let roles = [ 'lan' ];
	const api = {
		safeText: (value, fallback) => value == null ? fallback : String(value),
		observeInterfaces: async () => ({ boot_id: boot, interfaces: [
			{ device: 'br-lan', roles, online: true, rx_bytes: String(now), tx_bytes: String(now) }
		] }),
		observeSets: async () => ({ source_accounting: false, sets: [] }),
		observeQuery: async () => ({ items: [] })
	};
	const harness = loadPage(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/observability.js'), api, { now: () => now });
	const root = harness.page.render();
	await flush();
	async function sample(label) {
		now += 2000;
		await runTimer(harness, 2000);
		const rows = findAll(root, row => row.attributes.class === 'tr' && nodeText(row.children[1]) === 'br-lan');
		assert.strictEqual(rows.length, 1);
		assert.strictEqual(nodeText(rows[0].children[0]), label);
		return nodeText(rows[0].children[3]);
	}
	assert.ok((await sample('lan')).includes('/s'));
	roles = [ 'lan', 'default' ];
	assert.strictEqual(await sample('lan、default'), '— / —');
	assert.ok((await sample('lan、default')).includes('/s'));
	boot = 'second';
	assert.strictEqual(await sample('lan、default'), '— / —');
	roles = [ 'lan' ];
	assert.strictEqual(await sample('lan'), '— / —');
}

async function openPendingQueries(repo) {
	const calls = [];
	const interfaces = [{ device: 'wan-test' }];
	const api = {
		safeText: (value, fallback) => value == null ? (fallback || '—') : String(value),
		observeInterfaces: async () => ({ interfaces }),
		observeSets: async () => ({ source_accounting: true, sets: [] }),
		observeQuery: params => new Promise(resolve => calls.push({ params, resolve }))
	};
	const harness = loadPage(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/observability.js'), api, { now: () => 1000 });
	const root = harness.page.render();
	await flush();
	const button = label => findAll(root, node => node.tagName === 'button' && nodeText(node).startsWith(label))[0];
	const last = dataset => calls.filter(call => call.params.dataset === dataset).at(-1);
	return { root, harness, calls, button, interfaces, last };
}

async function pendingQueryContract(repo) {
	const { root, harness, calls, button, last } = await openPendingQueries(repo);
	const filter = findAll(root, node => node.getAttribute('placeholder') === '搜索 IPv4/CIDR 前缀')[0];

	button('默认域名').listeners.click();
	button('静态策略 IP').listeners.click();
	for (const prefix of [ '192', '192.0.2' ]) {
		filter.value = prefix;
		filter.listeners.keydown({ key: 'Enter' });
	}
	await flush();
	assert.strictEqual(calls.length, 2, 'input changes must not start overlapping lookups');
	last('domain_policy').resolve({ ok: false, error: 'obsolete failure' });
	last('source_ingress4').resolve({ items: [{ address: 'obsolete row' }] });
	await flush();
	assert.deepStrictEqual(calls.slice(2).map(call => [call.params.dataset, call.params.query]).sort(),
		[['source_ingress4', '192.0.2'], ['static_policy4', '']], 'only the latest rule and source filters should run next');
	assert.ok(!nodeText(root).includes('obsolete'), 'superseded results and errors must stay off the page');
	last('static_policy4').resolve({ items: [{ address: '203.0.113.7' }] });
	last('source_ingress4').resolve({ items: [{ address: '192.0.2.3' }] });
	await flush();
	assert.ok(nodeText(root).includes('203.0.113.7') && nodeText(root).includes('192.0.2.3'));

	await runTimer(harness, 5000);
	assert.strictEqual(last('source_ingress4').params.query, '192.0.2', 'polls must keep the submitted source filter');
}

async function paginationRetryContract(repo) {
	const { root, button, last } = await openPendingQueries(repo);
	last('domain_policy').resolve({ items: [], next_cursor: 'p2' });
	await flush();
	button('下一页').listeners.click();
	await flush();
	last('domain_policy').resolve({ items: [{ domain: 'page two' }] });
	await flush();
	button('上一页').listeners.click();
	await flush();
	last('domain_policy').resolve({ ok: false, error: 'temporary failure' });
	await flush();
	assert.ok(!button('上一页').disabled, 'a failed back request must retain its cursor for retry');
	button('上一页').listeners.click();
	await flush();
	const retry = last('domain_policy');
	assert.strictEqual(retry.params.cursor, undefined);
	retry.resolve({ items: [{ domain: 'first page again' }] });
	await flush();
	assert.ok(nodeText(root).includes('first page again'));
}

async function disappearingFilterContract(repo) {
	const { root, harness, interfaces, last } = await openPendingQueries(repo);
	const pending = last('source_ingress4');
	const device = findAll(root, node => node.tagName === 'select' && nodeText(node).includes('全部受管设备'))[0];
	device.value = 'wan-test';
	device.listeners.change();
	interfaces.length = 0;
	await runTimer(harness, 2000);
	pending.resolve({ items: [{ address: 'all managed devices' }] });
	await flush();
	assert.strictEqual(last('source_ingress4'), pending, 'automatic fallback must cancel a queued lookup for a vanished device');
	assert.ok(nodeText(root).includes('all managed devices'));
}

async function resumeSearchContract(repo) {
	const { root, harness, calls, last } = await openPendingQueries(repo);
	last('domain_policy').resolve({ items: [] });
	await flush();
	const ruleInput = findAll(root, node => node.getAttribute('placeholder') === '搜索当前生效规则')[0];
	ruleInput.value = 'submitted';
	ruleInput.listeners.keydown({ key: 'Enter' });
	await flush();
	const submitted = last('domain_policy');
	ruleInput.value = 'draft';
	for (const visibility of ['hidden', 'visible']) {
		harness.document.visibilityState = visibility;
		harness.documentListeners.visibilitychange();
	}
	submitted.resolve({ items: [{ domain: 'submitted result' }] });
	await flush();
	assert.ok(!calls.some(call => call.params.query === 'draft'), 'resuming a tab must not submit unconfirmed search text');
	assert.ok(nodeText(root).includes('submitted result'));
}

async function sourceBackoffContract(repo) {
	const { harness, last } = await openPendingQueries(repo);
	const setTimer = activeTimer(harness, 10000);
	last('source_ingress4').resolve({ ok: false, error: 'temporary source failure' });
	await flush();
	await runTimer(harness, 10000);
	const retrying = last('source_ingress4');
	retrying.resolve({ ok: false, error: 'source still unavailable' });
	await flush();
	const backoff = activeTimer(harness, 20000);
	assert.ok(backoff, 'the second source failure should schedule a 20-second retry');
	// A successful set summary must not bypass the source channel's backoff.
	setTimer.callback();
	await flush();
	assert.strictEqual(last('source_ingress4'), retrying);
	assert.ok(!backoff.cancelled);
}

async function main() {
	const calls = [];
	let interfaceCalls = 0;
	let failInterfaces = false;
	let accountingAvailable = true;
	let sourceAccounting = true;
	let rejectCursor = false;
	let rxBytes = 9007199254740995n;
	let txBytes = 9007199254740997n;
	const api = {
		safeText: function(value, fallback) { return value == null || value === '' ? (fallback || '—') : String(value); },
		observeInterfaces: function() {
			interfaceCalls++;
			if (failInterfaces) return Promise.resolve({ ok: false, message: '接口快照暂不可用' });
			const reply = { ok: true, unavailable_roles: [ 'policy' ], interfaces: [ {
				device: 'br-lan', roles: [ { role: 'lan', interface: 'lan' }, { role: 'default', interface: 'wan' } ], online: true,
				rx_bytes: rxBytes.toString(), tx_bytes: txBytes.toString(), rx_packets: '12', tx_packets: '13',
				rx_errors: '0', tx_errors: '0', rx_dropped: '0', tx_dropped: '0'
			} ] };
			rxBytes += 1024n;
			txBytes += 2048n;
			return Promise.resolve(reply);
		},
		observeSets: function() {
			return Promise.resolve({ source_accounting: sourceAccounting, sets: [
				{ dataset: 'domain_policy', count: 1 }, { dataset: 'domain_default', count: 0 }, { dataset: 'static_policy4', count: 0 }, { dataset: 'static_default4', count: 0 }, { dataset: 'dynamic_policy4', count: 0 }, { dataset: 'dynamic_default4', count: 0 },
				{ dataset: 'source_ingress4', available: accountingAvailable, count: 4096, saturated: true }, { dataset: 'source_egress4', available: accountingAvailable, count: 1, saturated: false }
			] });
		},
		observeQuery: function(params) {
			calls.push(params);
			if (params.dataset.indexOf('source_') === 0)
				return Promise.resolve({ items: [ { address: '192.0.2.7', device: 'br-lan', packets: '9007199254740995', bytes: '9007199254740997', expires: 59 } ] });
			if (params.cursor === 'next') return Promise.resolve(rejectCursor
				? { ok: false, message: 'cursor 已失效或不属于当前数据集' }
				: { ok: true, items: [ { domain: 'next.example', target: 'policy' } ], next_cursor: null });
			return Promise.resolve({ items: [ { domain: '<img src=x onerror=alert(1)>', target: 'policy' } ], next_cursor: 'next', volatile: true, truncated: true });
		}
	};
	let now = 1000;
	const repo = path.resolve(__dirname, '../..');
	const harness = loadPage(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/observability.js'), api, { now: function() { return now; } });
	const root = harness.page.render();
	await flush(); await flush(); await flush(); await flush();

	assert.ok(activeTimer(harness, 2000), 'interface snapshots must poll at 2 seconds');
	assert.ok(activeTimer(harness, 10000), 'set summaries must poll at 10 seconds');
	assert.ok(calls.some(function(call) { return call.dataset === 'domain_policy' && call.limit === 50; }), 'initial rules query must be bounded');
	assert.ok(calls.some(function(call) { return call.dataset === 'source_ingress4' && call.sort === 'bytes' && call.limit === 50; }), 'enabled source accounting must poll its bounded Top list');
	assert.ok(calls.some(function(call) { return call.dataset === 'source_ingress4' && call.query === ''; }), 'source Top queries must pass an explicit bounded query string');
	assert.ok(nodeText(root).includes('已饱和'), 'a saturated source set must warn that new attribution keys may be missing');
	assert.ok(nodeText(root).includes('缺失逻辑角色：policy'), 'unavailable logical roles must remain visible beside interface state');
	assert.ok(nodeText(root).includes('8 PiB'), '64-bit byte counters must render without Number precision loss');
	assert.ok(!findAll(root, function(node) { return node.tagName === 'img'; }).length, 'untrusted query values must render as text, never HTML');

	const next = findAll(root, function(node) { return node.tagName === 'button' && nodeText(node) === '下一页'; })[0];
	assert.ok(next && next.listeners.click, 'rules pagination must provide a next action when a cursor exists');
	rejectCursor = true;
	next.listeners.click();
	await flush(); await flush();
	assert.ok(calls.some(function(call) { return call.cursor === 'next'; }), 'next page must use the opaque cursor returned by the backend');
	assert.ok(nodeText(root).includes('cursor 已失效或不属于当前数据集'), 'a rejected cursor must remain visible instead of becoming an empty successful page');

	const interfaceTimer = activeTimer(harness, 2000);
	failInterfaces = true;
	interfaceTimer.callback();
	await flush(); await flush();
	assert.ok(activeTimer(harness, 4000), 'failed interface polling must back off instead of retaining the 2-second cadence');
	assert.ok(nodeText(root).includes('接口数据已过期'), 'resolved ok:false polling replies must visibly mark stale data');

	harness.document.visibilityState = 'hidden';
	harness.documentListeners.visibilitychange();
	assert.ok(!activeTimer(harness, 2000) && !activeTimer(harness, 4000) && !activeTimer(harness, 10000), 'hidden documents must cancel all polling timers');
	const beforeVisible = interfaceCalls;
	harness.document.visibilityState = 'visible';
	failInterfaces = false;
	now += 600000;
	harness.documentListeners.visibilitychange();
	await flush(); await flush();
	assert.strictEqual(interfaceCalls, beforeVisible + 1, 'becoming visible must rebuild a single interface baseline without overlapping requests');
	assert.ok(activeTimer(harness, 2000), 'visible documents must resume the 2-second interface poll');

	const sourceDirection = findAll(root, function(node) { return node.tagName === 'select' && node.children.some(function(child) { return child instanceof Element && child.value === 'source_ingress4'; }); })[0];
	sourceDirection.value = 'source_egress4';
	sourceDirection.listeners.change();
	await flush(); await flush();
	assert.ok(calls.some(function(call) { return call.dataset === 'source_egress4'; }), 'direction selection must query the selected source dataset');
	const sourceQuery = findAll(root, function(node) { return node.tagName === 'input' && node.getAttribute('placeholder') === '搜索 IPv4/CIDR 前缀'; })[0];
	sourceQuery.value = '192.0.2';
	sourceQuery.listeners.keydown({ key: 'Enter' });
	await flush(); await flush();
	assert.ok(calls.some(function(call) { return call.dataset === 'source_egress4' && call.query === '192.0.2'; }), 'source search must pass the selected IPv4 prefix through observe_query');
	const queriesBeforeInvalidSourceSearch = calls.length;
	sourceQuery.value = 'invalid search';
	sourceQuery.listeners.keydown({ key: 'Enter' });
	assert.strictEqual(calls.length, queriesBeforeInvalidSourceSearch, 'source search must reject text outside the backend IPv4-prefix grammar before RPC');
	assert.ok(nodeText(root).includes('IP 查询只能使用 IPv4、CIDR 或点号数字前缀'), 'invalid source search must remain visible to the user');

	const search = findAll(root, function(node) { return node.tagName === 'input' && node.getAttribute('placeholder') === '搜索当前生效规则'; })[0];
	search.value = 'example';
	findAll(root, function(node) { return node.tagName === 'button' && nodeText(node) === '搜索'; })[1].listeners.click();
	await flush(); await flush();
	assert.ok(calls.some(function(call) { return call.dataset === 'domain_policy' && call.query === 'example'; }), 'rules search must pass the text query only through the bounded query contract');

	accountingAvailable = false;
	activeTimer(harness, 10000).callback();
	await flush(); await flush();
	assert.ok(nodeText(root).includes('归因数据不可用'), 'enabled source accounting with unavailable sets must not be presented as disabled');
	assert.ok(!nodeText(root).includes('请在“基础设置 → 高级设置”启用'), 'unavailable source sets must not direct an already-enabled user to enable statistics');
	sourceAccounting = false;
	activeTimer(harness, 10000).callback();
	await flush(); await flush();
	assert.ok(nodeText(root).includes('按源 IP 统计已关闭'), 'only a disabled source-accounting switch may show the enable path');

	for (let index = 0; index < 151; index++) {
		now += 2000;
		activeTimer(harness, 2000).callback();
		await flush(); await flush();
	}
	const polylines = findAll(root, function(node) { return node.tagName === 'polyline'; });
	assert.ok(polylines.every(function(line) { return line.getAttribute('points').split(' ').length <= 150; }), 'rate history must retain at most 150 points per line');
	rxBytes = 1n;
	txBytes = 2n;
	for (let index = 0; index < 3; index++) {
		now += 2000;
		activeTimer(harness, 2000).callback();
		await flush(); await flush();
	}
	assert.ok(findAll(root, function(node) { return node.tagName === 'polyline'; }).length >= 4,
		'counter rollback must break the RX/TX chart instead of drawing a negative-rate segment');
	await counterRecoveryContract(repo);
	await deviceDisappearanceContract(repo);
	await modeSwitchRateContract(repo);
	await pendingQueryContract(repo);
	await paginationRetryContract(repo);
	await disappearingFilterContract(repo);
	await resumeSearchContract(repo);
	await sourceBackoffContract(repo);

	console.log('LuCI observability contract passed.');
}

async function recordedSourceContract(repo, healthy, failure, failedSets, healthySets, busySets) {
	let summary = busySets;
	let query = failure;
	let rules = failure;
	const api = {
		safeText: (value, fallback) => value == null ? fallback : String(value),
		observeInterfaces: async () => ({ interfaces: [] }),
		observeSets: async () => summary,
		observeQuery: async params => params.dataset === 'source_ingress4' ? query : rules
	};
	const harness = loadPage(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/observability.js'), api, { now: () => 1000 });
	const root = harness.page.render();
	await flush();
	assert.ok(nodeText(root).includes('集合摘要已过期'));
	assert.ok(!nodeText(root).includes('当前筛选条件下没有归因 IP'));
	assert.ok(!nodeText(root).includes('当前筛选条件下没有生效规则'));
	rules = { ok: true, items: [] };
	const input = findAll(root, node => node.getAttribute('placeholder') === '搜索当前生效规则')[0];
	input.value = 'empty.example';
	input.listeners.keydown({ key: 'Enter' });
	await flush();
	assert.ok(nodeText(root).includes('当前筛选条件下没有生效规则'));
	summary = failedSets;
	await runTimer(harness, 20000);
	assert.ok(!nodeText(root).includes('集合摘要已过期'));
	assert.ok(nodeText(root).includes('归因数据不可用'));
	summary = healthySets;
	await runTimer(harness, 10000);
	await flush();
	assert.ok(!nodeText(root).includes('当前筛选条件下没有归因 IP'));
	query = healthy;
	await runTimer(harness, 10000);
	await flush();
	assert.ok(nodeText(root).includes(healthy.items[0].address));
	query = { ok: true, items: [] };
	await runTimer(harness, 5000);
	assert.ok(nodeText(root).includes('当前筛选条件下没有归因 IP'));
	summary = failedSets;
	await runTimer(harness, 10000);
	assert.ok(nodeText(root).includes('归因数据不可用'));
	let finishQuery;
	query = new Promise(resolve => { finishQuery = resolve; });
	summary = healthySets;
	await runTimer(harness, 10000);
	assert.ok(nodeText(root).includes('正在查询归因 IP'));
	assert.ok(!nodeText(root).includes('当前筛选条件下没有归因 IP'));
	finishQuery(healthy);
	await flush();
	assert.ok(nodeText(root).includes(healthy.items[0].address));
	query = new Promise(resolve => { finishQuery = resolve; });
	await runTimer(harness, 5000);
	summary = failedSets;
	await runTimer(harness, 10000);
	summary = healthySets;
	query = healthy;
	await runTimer(harness, 10000);
	finishQuery({ ok: true, items: [] });
	await flush();
	assert.ok(!nodeText(root).includes('当前筛选条件下没有归因 IP'));
	assert.ok(nodeText(root).includes(healthy.items[0].address));
}

module.exports = { recordedSourceContract };
if (require.main === module) main().catch(function(error) { console.error(error.stack || error); process.exit(1); });
