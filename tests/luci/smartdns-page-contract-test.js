'use strict';
// Real SmartDNS page: manifest serialization and the save / verify-and-apply /
// discard mutual exclusion against a stubbed rpcd API.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

class Element {
	constructor(tagName) { this.tagName = tagName; this.attributes = {}; this.children = []; this.listeners = {}; this.style = {}; this.value = ''; }
	addEventListener(name, listener) { this.listeners[name] = listener; }
	getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
	hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
	setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'value') this.value = String(value); }
	appendChild(child) {
		if (typeof child === 'object' && child !== null) child.parentNode = this;
		this.children.push(child);
		// A textarea's text content is its default value in the DOM.
		if (this.tagName === 'textarea' && typeof child === 'string') this.value = child;
		if (child && typeof child === 'object' && child.hasAttribute('selected') && this.tagName === 'select') this.value = child.getAttribute('value');
		return child;
	}
	replaceChildren() { this.children = []; for (let i = 0; i < arguments.length; i++) this.appendChild(arguments[i]); }
}

function E(tagName, attributes, children) {
	const element = new Element(tagName);
	for (const key of Object.keys(attributes || {})) {
		const value = attributes[key];
		if (value == null) continue;
		if (typeof value === 'function') element.addEventListener(key, value);
		else element.setAttribute(key, value);
	}
	// LuCI treats scalar content as HTML. The textarea decodes character references.
	if (tagName === 'textarea' && typeof children === 'string')
		children = children.replaceAll('&amp;', '&');
	const items = Array.isArray(children) ? children : [ children ];
	for (const child of items)
		if (child != null) element.appendChild(child);
	return element;
}

function find(node, name, value) {
	if (!(node instanceof Element)) return null;
	if (node.getAttribute(name) === value) return node;
	for (const child of node.children) {
		const match = find(child, name, value);
		if (match) return match;
	}
	return null;
}

function listener(node, name) {
	if (node instanceof Element && typeof node.listeners[name] === 'function') return node.listeners[name];
	for (const child of (node instanceof Element ? node.children : [])) {
		const found = listener(child, name);
		if (found) return found;
	}
	return null;
}

function text(node) {
	if (typeof node === 'string') return node;
	if (!(node instanceof Element)) return '';
	return node.children.map(text).join('');
}

function loadPage(api, window) {
	const source = fs.readFileSync(path.join(__dirname,
		'../../luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/smartdns.js'), 'utf8');
	const directive = /^'(use strict|require\s+(\S+)(?:\s+as\s+([a-zA-Z_]\S*))?)';\s*/;
	const dependencies = {
		view: { extend: function(properties) { return properties; } },
		ui: { createHandlerFn: function(ctx, fn) { return fn.bind(ctx); } },
		'routepolicy/runtime': { panel: () => E('div', {}), wrap: value => value }, 'routepolicy/api': api
	};
	const aliases = [];
	const instances = [];
	let remaining = source;
	while (true) {
		const match = directive.exec(remaining);
		if (!match) break;
		remaining = remaining.substring(match[0].length);
		if (!match[2]) continue;
		if (!Object.prototype.hasOwnProperty.call(dependencies, match[2])) throw new Error('Unsupported view dependency: ' + match[2]);
		aliases.push(match[3] || match[2].replace(/[^a-zA-Z0-9_]/g, '_'));
		instances.push(dependencies[match[2]]);
	}
	return new Function('window', 'document', 'L', 'E', '_', ...aliases, source)(window, {}, {}, E, function(value) { return value; }, ...instances);
}

const dnsRevision = 'd'.repeat(32);
const hostsRevision = 'e'.repeat(32);
const statusV7 = {
	ok: true, version: 7, revision: 'a'.repeat(32), initialized: true,
	settings: { enabled: { explicit: '1' }, port: { explicit: '' }, cache_size: { explicit: '-1' }, cache_checkpoint_time: { explicit: '0' }, dashboard_port: { explicit: '8080' } },
	servers: [ { id: 'resolver', enabled: '1', type: 'tls', ip: '1.1.1.1' } ]
};
const statusV8 = {
	ok: true, version: 8, revision: 'b'.repeat(32), initialized: true,
	settings: { enabled: { explicit: '0' }, port: { explicit: '5353' }, cache_size: { explicit: '0' }, cache_checkpoint_time: { explicit: '' } },
	servers: []
};

async function run() {
	let confirmAnswers = [ true ];
	const calls = [];
	const args = {};
	const replies = {};
	const deferred = {};
	function reply(name, fallback) {
		return function() {
			calls.push(name);
			args[name] = Array.from(arguments);
			if (deferred[name]) return new Promise(function(resolve) { deferred[name].push(resolve); });
			const value = Object.prototype.hasOwnProperty.call(replies, name) ? replies[name] : fallback;
			return value instanceof Error ? Promise.reject(value) : Promise.resolve(typeof value === 'function' ? value() : value);
		};
	}
	const source = fs.readFileSync(path.join(__dirname,
		'../../luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/api.js'), 'utf8');
	const real = new Function('rpc', 'request', 'baseclass', '_', source)(
		{ declare: () => () => {} }, {}, { extend: properties => properties }, value => value);
	const api = {
		smartdnsTextError: real.smartdnsTextError,
		safeText: function(value, fallback) { return value == null || value === '' ? (fallback || '—') : String(value); },
		smartdnsSave: reply('smartdnsSave', { ok: true, operation: 'smartdns-save', revision: dnsRevision, message: 'SmartDNS 候选已保存，尚未应用' }),
		writeLocalHosts: reply('writeLocalHosts', { ok: true, operation: 'smartdns-write-local-hosts', revision: hostsRevision, message: '本地主机候选已原子保存；下次 SmartDNS 应用生效' }),
		smartdnsValidate: reply('smartdnsValidate', { ok: true, revision: hostsRevision, preview: { changes: 3, port: '5353', service_action: 'reload', dnsmasq_auto: '1', cache_delete: '无' } }),
		smartdnsApply: reply('smartdnsApply', { ok: true, message: 'ok' }),
		smartdnsDiscardCandidate: reply('smartdnsDiscardCandidate', { ok: true, message: 'SmartDNS 候选已丢弃' }),
		smartdnsStatus: reply('smartdnsStatus', statusV8),
		readLocalHosts: reply('readLocalHosts', { ok: true, revision: statusV8.revision, content: '192.0.2.9 router.lan\n' }),
		notice: function() {}
	};
	const window = { confirm: function() { return confirmAnswers.shift() !== false; }, prompt: function() { return null; } };
	const view = loadPage(api, window);
	function page() {
		calls.length = 0;
		return view.render([ JSON.parse(JSON.stringify(statusV7)), { ok: true, revision: statusV7.revision, content: '192.0.2.1 old.lan\n' } ]);
	}
	function lines() { return view.manifest().split('\n'); }

	const existingHosts = '# fish &amp; chips 运营商 🌐\n192.0.2.86 current.lan';
	view.render([ statusV7, { ok: true, revision: statusV7.revision, content: existingHosts } ]);
	assert.strictEqual(view.hosts.value, existingHosts, 'load existing hosts as literal text');

	// A fresh page may mix current DNS settings with an unapplied hosts file.
	view.render([ { ...statusV8, candidate_pending: true },
		{ ok: true, revision: statusV8.revision, content: '192.0.2.86 pending.lan\n' } ]);
	assert.strictEqual(find(view.formArea, 'data-key', 'port').value, '5353');
	assert.strictEqual(view.hosts.value, '192.0.2.86 pending.lan\n');
	assert.match(text(view.formArea), /未应用的候选.*DNS 参数.*当前配置.*本地主机.*替换候选/);
	assert.deepStrictEqual(calls, []);
	page();
	assert.doesNotMatch(text(view.formArea), /未应用的候选/);
	const meter = find(view.formArea, 'id', 'smartdns-hosts-size');
	assert.ok(text(meter).includes('1 行内容'));
	view.hosts.value = '# 文\n \t; memo\n\n192.0.2.22 host.test\n192.0.2.23 next.test';
	view.hosts.listeners.input();
	assert.ok(text(meter).includes(Buffer.byteLength(view.hosts.value) + ' / 262144'));
	assert.ok(text(meter).includes('2 行内容'));
	view.hosts.value = '文'.repeat(87382);
	view.hosts.listeners.input();
	assert.ok(text(meter).includes('已超限') && text(meter).includes('262146'));
	const picker = find(view.formArea, 'data-key', 'profile');
	assert.strictEqual(picker.value, 'custom');
	assert.deepStrictEqual(picker.children.map(o => o.value), [ 'custom', 'dual', 'alidns', 'dnspod', 'traditional' ]);
	picker.value = 'dual';
	picker.listeners.change();
	for (const line of [ 'profile\tdual', 'cache_size\t8192', 'rr_ttl_min\t60', 'rr_ttl_max\t3600',
		'speed_check_mode\tnone', 'response_mode\tfastest-response', 'server.resolver.ip\t1.1.1.1' ])
		assert.ok(lines().includes(line), line);
	assert.deepStrictEqual(calls, []);

	// Real page serialization: blank, absent, 0, -1, legal and out-of-range are
	// emitted verbatim; the core decides what is acceptable.
	page();
	assert.deepStrictEqual(lines().slice(0, 2), [ 'version\t7', 'initialize\t0' ]);
	for (const expected of [ 'enabled\t1', 'port\t', 'cache_size\t-1', 'cache_checkpoint_time\t0', 'dashboard_port\t8080', 'rr_ttl_min\t',
		'server.resolver.enabled\t1', 'server.resolver.type\ttls', 'server.resolver.ip\t1.1.1.1' ]) {
		assert.strictEqual(lines().filter(function(line) { return line === expected; }).length, 1, 'manifest must contain exactly once: ' + expected);
	}
	assert.deepStrictEqual(lines().slice(-2), [ 'confirm_danger\t1', '' ], 'manifest must end with confirm_danger and a newline');
	assert.ok(!lines().some(function(line) { return line.startsWith('server.resolver.delete'); }));
	for (const tuple of [ [ 'port', '0', 'port\t0' ], [ 'port', '70000', 'port\t70000' ], [ 'port', '65535', 'port\t65535' ], [ 'cache_size', '-2', 'cache_size\t-2' ] ]) {
		find(view.formArea, 'data-key', tuple[0]).value = tuple[1];
		assert.ok(lines().includes(tuple[2]), 'manifest must carry ' + tuple[2] + ' unchanged');
	}
	listener(find(view.formArea, 'data-server', 'resolver'), 'click')();
	assert.ok(lines().includes('server.resolver.delete\t1'), 'a deleted upstream must be serialized as a delete request');

	// Sequential saves: hosts wait for the DNS candidate; a plain save keeps the editing state.
	page();
	deferred.smartdnsSave = [];
	const saving = view.handleSave();
	assert.deepStrictEqual(calls, [ 'smartdnsSave' ], 'hosts must not be written while the DNS save is pending');
	deferred.smartdnsSave.shift()({ ok: true, operation: 'smartdns-save', revision: dnsRevision, message: 'SmartDNS 候选已保存，尚未应用' });
	delete deferred.smartdnsSave;
	let result = await saving;
	assert.deepStrictEqual(calls, [ 'smartdnsSave', 'writeLocalHosts' ], 'DNS and hosts must be saved one after the other');
	assert.strictEqual(result.ok, true);
	assert.strictEqual(view.status.version, 7, 'a plain save must keep the editing state');
	assert.strictEqual(args.smartdnsSave[1], statusV7.revision);
	assert.deepStrictEqual(args.writeLocalHosts, [ '192.0.2.1 old.lan\n', dnsRevision ]);
	assert.strictEqual(view.revision, hostsRevision);

	// Preflight both byte lengths before replacing either candidate.
	for (const op of ['handleSave', 'applyCandidate']) {
		for (const bad of ['文'.repeat(87382), 'x'.repeat(262145), '\0', '\ud800']) {
			page();
			view.hosts.value = bad;
			assert.strictEqual((await view[op]()).ok, false);
			assert.deepStrictEqual(calls, []);
			assert.strictEqual(view.ready, true);
			assert.strictEqual(view.hosts.value, bad);
		}
		page();
		find(view.formArea, 'data-key', 'port').value = '文'.repeat(87382);
		assert.strictEqual((await view[op]()).ok, false);
		assert.deepStrictEqual(calls, []);
		assert.ok(text(view.feedback).includes('256 KiB'));
	}

	// The device may have committed a write even if the browser received no
	// acknowledgement. Stop until an explicit, successful reread of both parts.
	for (const [failed, operation, partial, expected] of [
		['smartdnsSave', 'handleSave', false, ['smartdnsSave']],
		['writeLocalHosts', 'applyCandidate', true, ['smartdnsSave', 'writeLocalHosts']]
	]) {
		for (const missing of [new Error('connection lost'), null, {}, { ok: true, revision: 'bad' },
			{ ok: true, revision: 'f'.repeat(32) },
			{ ok: true, operation: partial ? 'smartdns-write-local-hosts' : 'smartdns-save', revision: '0'.repeat(32) },
			{ ok: true, operation: partial ? 'smartdns-write-local-hosts' : 'smartdns-save', revision: partial ? dnsRevision : statusV7.revision },
			{ ok: false, receipt_unknown: true, error: 'lost core response' },
			{ ok: true, revision: 'f'.repeat(32), operation: 'wrong' }]) {
			page();
			view.hosts.value = '192.0.2.51 draft.example\n';
			const port = find(view.formArea, 'data-key', 'port');
			port.value = '6053';
			replies[failed] = missing;
			const unknown = await view[operation]();
			delete replies[failed];
			assert.strictEqual(unknown.ok, false);
			assert.strictEqual(unknown.unconfirmed, true);
			assert.strictEqual(!!unknown.partial, partial);
			assert.ok(text(view.feedback).includes('无法确认') && !text(view.feedback).includes('操作失败'));
			assert.ok(text(view.feedback).includes('重新读取状态'));
			for (const blocked of ['handleSave', 'applyCandidate', 'handleDiscard'])
				assert.strictEqual((await view[blocked]()).ok, false);
			assert.deepStrictEqual(calls, expected);
			confirmAnswers = [false];
			await listener(view.feedback, 'click')();
			assert.deepStrictEqual(calls, expected);
			replies.readLocalHosts = { ok: true, revision: statusV7.revision, content: 'changed' };
			await listener(view.feedback, 'click')();
			assert.strictEqual(view.ready, false);
			assert.strictEqual(view.hosts.value, '192.0.2.51 draft.example\n');
			assert.strictEqual(port.value, '6053');
			assert.ok(text(view.feedback).includes('无法确认'));
			delete replies.readLocalHosts;
			await listener(view.feedback, 'click')();
			assert.strictEqual(view.ready, true);
			assert.strictEqual(view.revision, statusV8.revision);
			assert.strictEqual(view.hosts.value, '192.0.2.9 router.lan\n');
			assert.deepStrictEqual(calls.slice(expected.length), ['smartdnsStatus', 'readLocalHosts', 'smartdnsStatus', 'readLocalHosts']);
		}
	}

	// Neither save nor validate may accept the revision from before both writes.
	for (const op of [ 'handleSave', 'applyCandidate' ]) {
		page();
		replies.writeLocalHosts = { ok: true, operation: 'smartdns-write-local-hosts', revision: statusV7.revision };
		assert.strictEqual((await view[op]()).unconfirmed, true, 'hosts receipt repeated the starting revision');
		delete replies.writeLocalHosts;
		assert.deepStrictEqual(calls, [ 'smartdnsSave', 'writeLocalHosts' ]);
		assert.strictEqual(view.revision, dnsRevision);
	}

	// An unusable reread must never pair the old form with a new revision.
	page();
	view.hosts.value = '192.0.2.22 edited.lan';
	const draft = view.manifest();
	replies.writeLocalHosts = new Error('lost');
	assert.strictEqual((await view.handleSave()).unconfirmed, true);
	delete replies.writeLocalHosts;
	for (const malformed of [ { servers: {} }, { settings: null }, { settings: {} }, { servers: [ null ] } ]) {
		replies.smartdnsStatus = { ...statusV8, ...malformed };
		await listener(view.feedback, 'click')();
		assert.strictEqual(view.ready, false);
		assert.strictEqual(view.actions.inert, true);
		assert.strictEqual(view.revision, dnsRevision);
		assert.strictEqual(view.manifest(), draft);
		assert.strictEqual(view.hosts.value, '192.0.2.22 edited.lan');
		const before = calls.length;
		for (const op of [ 'handleSave', 'applyCandidate', 'handleDiscard' ])
			assert.strictEqual((await view[op]()).ok, false);
		assert.strictEqual(calls.length, before);
	}
	delete replies.smartdnsStatus;
	const replace = view.formArea.replaceChildren;
	view.formArea.replaceChildren = () => { throw new Error('render failed'); };
	await listener(view.feedback, 'click')();
	assert.strictEqual(view.ready, false);
	assert.strictEqual(view.revision, dnsRevision);
	assert.strictEqual(view.manifest(), draft);
	assert.strictEqual(view.hosts.value, '192.0.2.22 edited.lan');
	view.formArea.replaceChildren = replace;
	await listener(view.feedback, 'click')();
	assert.strictEqual(view.revision, statusV8.revision);
	assert.strictEqual(view.ready, true);
	assert.strictEqual(view.actions.inert, false);

	// Partial success is reported explicitly and keeps the edits.
	page();
	replies.writeLocalHosts = { ok: false, error: '本地主机格式、IP、名称或唯一性校验失败' };
	result = await view.handleSave();
	assert.deepStrictEqual(result, { ok: false, step: 'hosts', partial: true,
		error: 'SmartDNS 候选已保存，但本地主机候选失败：本地主机格式、IP、名称或唯一性校验失败' });
	assert.ok(text(view.feedback).includes('SmartDNS 候选已保存，但本地主机候选失败'), 'the page must name the partial success');
	assert.strictEqual(view.status.version, 7);
	delete replies.writeLocalHosts;

	// DNS save failure: no hosts write, real core error shown, and no validate/apply of an older candidate.
	page();
	replies.smartdnsSave = { ok: false, operation: 'smartdns-save', stage: 'rename', error: '发布 SmartDNS 候选：重命名发布失败' };
	result = await view.handleSave();
	assert.deepStrictEqual(result, { ok: false, step: 'dns', error: '发布 SmartDNS 候选：重命名发布失败' });
	assert.deepStrictEqual(calls, [ 'smartdnsSave' ], 'hosts must not be written after a failed DNS save');
	assert.ok(text(view.feedback).includes('发布 SmartDNS 候选：重命名发布失败'), 'the core failure stage must reach the page');
	page();
	result = await view.applyCandidate();
	assert.strictEqual(result.ok, false);
	assert.deepStrictEqual(calls, [ 'smartdnsSave' ], 'a failed save must stop before validate and apply');
	delete replies.smartdnsSave;

	// Known publication failures preserve the form and provide a replacement
	// revision for a user-initiated retry starting with the DNS candidate.
	const retryRevision = 'c'.repeat(32);
	for (const failed of [ 'smartdnsSave', 'writeLocalHosts' ]) {
		page();
		const port = find(view.formArea, 'data-key', 'port');
		port.value = '5355';
		view.hosts.value = '192.0.2.22 edited.lan\n';
		const manifest = view.manifest();
		replies[failed] = { ok: false, stage: 'rename', retry_revision: retryRevision, error: '原候选未改变，可重新保存' };
		result = await view.handleSave();
		assert.strictEqual(result.ok, false);
		assert.strictEqual(view.revision, retryRevision);
		assert.strictEqual(port.value, '5355');
		assert.strictEqual(view.hosts.value, '192.0.2.22 edited.lan\n');
		delete replies[failed];
		result = await view.handleSave();
		assert.strictEqual(result.ok, true);
		assert.deepStrictEqual(args.smartdnsSave, [ manifest, retryRevision ]);
		assert.deepStrictEqual(args.writeLocalHosts, [ '192.0.2.22 edited.lan\n', dnsRevision ]);
		assert.ok(!calls.includes('smartdnsStatus') && !calls.includes('readLocalHosts'));
	}
	page();
	replies.smartdnsSave = { ok: false, revision: retryRevision, error: '其他会话已改动候选' };
	result = await view.handleSave();
	assert.strictEqual(result.ok, false);
	assert.strictEqual(view.revision, statusV7.revision, 'a conflict must not let this page adopt another session’s revision');
	assert.deepStrictEqual(calls, [ 'smartdnsSave' ]);
	delete replies.smartdnsSave;

	// Failed apply keeps the edits (no refresh) and reports the core error.
	page();
	replies.smartdnsApply = { ok: false, operation: 'smartdns-apply', error: 'SmartDNS 重载失败，已恢复应用前配置与自有文件' };
	result = await view.applyCandidate();
	assert.strictEqual(result.ok, false);
	assert.deepStrictEqual(calls, [ 'smartdnsSave', 'writeLocalHosts', 'smartdnsValidate', 'smartdnsApply' ], 'apply must save, validate, then apply');
	assert.strictEqual(view.status.version, 7, 'a failed apply must keep the current edits');
	assert.ok(text(view.feedback).includes('已恢复应用前配置'));
	delete replies.smartdnsApply;

	for (const next of [ 'handleSave', 'applyCandidate' ]) {
		page();
		const port = find(view.formArea, 'data-key', 'port');
		port.value = '5355';
		view.hosts.value = '192.0.2.22 edited.lan\n';
		const manifest = view.manifest();
		replies.smartdnsApply = { ok: false, retry_revision: retryRevision, error: '写入失败，已恢复应用前配置' };
		result = await view.applyCandidate();
		assert.strictEqual(result.ok, false);
		assert.strictEqual(view.revision, retryRevision);
		assert.strictEqual(port.value, '5355');
		assert.strictEqual(view.hosts.value, '192.0.2.22 edited.lan\n');
		assert.ok(!calls.includes('smartdnsStatus') && !calls.includes('readLocalHosts'));
		delete replies.smartdnsApply;
		assert.strictEqual((await view[next]()).ok, true);
		assert.deepStrictEqual(args.smartdnsSave, [ manifest, retryRevision ]);
		assert.deepStrictEqual(args.writeLocalHosts, [ '192.0.2.22 edited.lan\n', dnsRevision ]);
	}

	// Successful apply refreshes the real version token, selectors and edit values.
	page();
	result = await view.applyCandidate();
	assert.strictEqual(result.ok, true);
	assert.deepStrictEqual(calls, [ 'smartdnsSave', 'writeLocalHosts', 'smartdnsValidate', 'smartdnsApply', 'smartdnsStatus', 'readLocalHosts' ]);
	assert.deepStrictEqual(args.smartdnsValidate, [ hostsRevision ]);
	assert.deepStrictEqual(args.smartdnsApply, [ hostsRevision ]);
	assert.strictEqual(view.status.version, 8, 'apply must refresh status.version for the next save');
	assert.strictEqual(find(view.formArea, 'data-key', 'port').value, '5353', 'apply must refresh edit values');
	assert.strictEqual(find(view.formArea, 'data-key', 'enabled').value, '0', 'apply must refresh selectors');
	assert.strictEqual(find(view.formArea, 'data-key', 'cache_checkpoint_time').value, '', 'a cleared option must come back as inherit');
	assert.strictEqual(view.hosts.value, '192.0.2.9 router.lan\n', 'apply must refresh the local hosts editor');
	assert.strictEqual(find(view.formArea, 'data-server', 'resolver'), null, 'a removed upstream must disappear');
	assert.strictEqual(lines()[0], 'version\t8', 'the next manifest must use the refreshed version');

	// Discard bumps the baseline version and resets the editors; failure keeps the edits.
	page();
	find(view.formArea, 'data-key', 'port').value = '70000';
	view.hosts.value = 'broken';
	result = await view.handleDiscard();
	assert.strictEqual(result.ok, true);
	assert.deepStrictEqual(calls, [ 'smartdnsDiscardCandidate', 'smartdnsStatus', 'readLocalHosts' ]);
	assert.deepStrictEqual(args.smartdnsDiscardCandidate, [ statusV7.revision ]);
	assert.strictEqual(view.status.version, 8, 'discard must refresh status.version');
	assert.strictEqual(find(view.formArea, 'data-key', 'port').value, '5353', 'discard must reset edit values');
	assert.strictEqual(view.hosts.value, '192.0.2.9 router.lan\n', 'discard must reset the local hosts editor');
	page();
	replies.smartdnsDiscardCandidate = { ok: false, error: 'SmartDNS 候选丢弃失败' };
	result = await view.handleDiscard();
	assert.strictEqual(result.ok, false);
	assert.deepStrictEqual(calls, [ 'smartdnsDiscardCandidate' ]);
	assert.strictEqual(view.status.version, 7, 'a failed discard must keep the edits');
	delete replies.smartdnsDiscardCandidate;

	page();
	find(view.formArea, 'data-key', 'port').value = '5355';
	view.hosts.value = '192.0.2.22 edited.lan\n';
	replies.smartdnsDiscardCandidate = { ok: false, retry_revision: retryRevision, error: '丢弃 SmartDNS 候选失败，可重试' };
	assert.strictEqual((await view.handleDiscard()).ok, false);
	assert.strictEqual(view.revision, retryRevision);
	assert.strictEqual(find(view.formArea, 'data-key', 'port').value, '5355');
	assert.strictEqual(view.hosts.value, '192.0.2.22 edited.lan\n');
	assert.deepStrictEqual(calls, [ 'smartdnsDiscardCandidate' ]);
	delete replies.smartdnsDiscardCandidate;
	assert.strictEqual((await view.handleDiscard()).ok, true);
	assert.deepStrictEqual(args.smartdnsDiscardCandidate, [ retryRevision ]);

	for (const [ method, operation, original ] of [
		[ 'smartdnsApply', 'applyCandidate', hostsRevision ],
		[ 'smartdnsDiscardCandidate', 'handleDiscard', statusV7.revision ]
	]) {
		page();
		replies[method] = { ok: false, revision: retryRevision, error: '候选已被另一会话修改' };
		assert.strictEqual((await view[operation]()).ok, false);
		assert.strictEqual(view.revision, original, 'a stale action cannot adopt another session’s revision');
		delete replies[method];
	}

	for (const operation of [ 'applyCandidate', 'handleDiscard' ]) {
		page();
		find(view.formArea, 'data-key', 'port').value = '5353';
		view.hosts.value = '192.0.2.22 draft.lan';
		replies.readLocalHosts = { ok: false, content: '', error: '读取 hosts 失败' };
		result = await view[operation]();
		assert.strictEqual(result.ok, true, 'completed operations stay successful when the hosts refresh fails');
		assert.strictEqual(result.refreshError, '读取 hosts 失败');
		assert.ok(text(view.feedback).includes('操作成功') && text(view.feedback).includes('刷新失败'));
		assert.strictEqual(view.hosts.value, '192.0.2.22 draft.lan');
		assert.strictEqual(find(view.formArea, 'data-key', 'port').value, '5353');
		assert.strictEqual((await view.handleSave()).ok, false, 'the stale controls cannot write');
		delete replies.readLocalHosts;
		await listener(view.feedback, 'click')();
		assert.strictEqual(view.status.version, 8);
		assert.strictEqual(view.hosts.value, '192.0.2.9 router.lan\n');
	}
	page();
	replies.smartdnsStatus = new Error('状态链路中断');
	result = await view.applyCandidate();
	assert.ok(result.ok && result.refreshError === '状态链路中断');
	assert.ok(!calls.includes('readLocalHosts'));
	delete replies.smartdnsStatus;

	// Mutual exclusion while an action is in flight, and declining the preview never applies.
	page();
	deferred.smartdnsSave = [];
	const pending = view.applyCandidate();
	assert.strictEqual((await view.handleDiscard()).ok, false, 'discard must be refused while apply is pending');
	assert.strictEqual((await view.handleSave()).ok, false, 'save must be refused while apply is pending');
	assert.deepStrictEqual(calls, [ 'smartdnsSave' ], 'a busy page must not start a second core write');
	deferred.smartdnsSave.shift()({ ok: true, operation: 'smartdns-save', revision: dnsRevision, message: 'saved' });
	delete deferred.smartdnsSave;
	confirmAnswers = [ false ];
	result = await pending;
	assert.strictEqual(result.ok, false);
	assert.strictEqual(result.cancelled, true, 'declining the preview confirmation must not apply');
	assert.ok(text(view.feedback).includes('已取消应用') && text(view.feedback).includes('候选已保存'));
	assert.ok(!text(view.feedback).includes('操作失败'));
	assert.strictEqual(calls.includes('smartdnsApply'), false);
	assert.strictEqual(view.busy, false, 'the busy flag must be released');
}

if (process.argv[2] === '--manifest-from-status') {
	const status = JSON.parse(fs.readFileSync(0, 'utf8'));
	assert.strictEqual(status.ok, true);
	const page = loadPage({ safeText: (value, fallback) => String(value || fallback || '—') }, {});
	page.render([ status, { ok: true, revision: status.revision, content: '' } ]);
	process.stdout.write(page.manifest());
} else {
	run().then(function() { console.log('SmartDNS page contract passed.'); }, function(error) {
		console.error(error);
		process.exitCode = 1;
	});
}
