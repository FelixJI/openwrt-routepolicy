'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const prefix = '/gateway/router';
const nativeUrl = prefix + '/admin/system/package-manager';
const endpoint = prefix + '/admin/services/routepolicy/maintenance-status';
const source = fs.readFileSync(path.join(__dirname,
	'../../luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/maintenance.js'), 'utf8');
const calls = [];
const storage = new Map();
const status = {
	ok: true,
	manager: { state: 'available', url: nativeUrl },
	transactions: [], native_lock: 'idle', native_uci: false,
	versions: { routepolicy: '0.3.3-r2', 'luci-app-routepolicy': '0.3.3-r2', smartdns: '47.1-r1', sample: '1.0-r1' }
};
let tick, pageShow, nextStatus = status;

function element(tag, attributes, children) {
	return {
		tag, attributes, children: Array.isArray(children) ? children : [children],
		value: attributes.value, textContent: typeof(children) === 'string' ? children : '',
		isConnected: true, hidden: 'hidden' in attributes, style: {},
		setAttribute(name, value) { this.attributes[name] = value; },
		removeAttribute(name) { delete this.attributes[name]; }
	};
}

function descendants(node) {
	if (!node || typeof(node) !== 'object') return [];
	return [node, ...node.children.flatMap(descendants)];
}

const view = vm.runInNewContext('(function() {' + source + '})()', {
	view: { extend: value => value }, L: { url: value => prefix + '/' + value }, E: element, _: value => value,
	request: { get: async (url, options) => {
		calls.push([url, options.query.package, options.cache]);
		return { ok: true, json: () => nextStatus };
	} },
	poll: { add: callback => { tick = callback; } },
	window: { sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
		addEventListener: (type, callback) => { assert.equal(type, 'pageshow'); pageShow = callback; } }
});

async function check() {
	const nodes = descendants(view.render(await view.load()));
	const hasText = pattern => nodes.some(node => pattern.test(node.textContent));
	const link = nodes.find(node => node.textContent === '打开原生软件包管理');
	const form = nodes.find(node => node.tag === 'form');
	assert.equal(link.attributes.href, nativeUrl, 'retain the server-provided LuCI prefix');
	assert.equal(link.attributes.click, undefined, 'native navigation is a plain anchor with no RPC callback');
	assert.equal(view.handleSave, null);
	assert.equal(view.handleSaveApply, null);
	assert.equal(view.handleReset, null);
	assert.deepEqual(calls, [[endpoint, undefined, false]]);

	nodes.find(node => node.tag === 'input').value = 'sample';
	await form.attributes.submit({ preventDefault() {} });
	assert.equal(calls.at(-1)[1], 'sample');
	assert.ok(hasText(/sample · 1\.0-r1/));
	await tick(); // A repository refresh leaves the installed package at its old version.
	assert.ok(hasText(/sample · 1\.0-r1/));
	nextStatus = { ...status, versions: { ...status.versions, sample: '2.0-r1' } };
	await pageShow({ persisted: true });
	assert.ok(hasText(/sample · 2\.0-r1/), 'browser back reads the installed database again');
	assert.equal((await view.load()).name, 'sample', 'a full page reload keeps the package selected in this tab');

	for (const [patch, message] of [
		[{ manager: { state: 'unavailable' } }, /未注册/],
		[{ manager: { state: 'denied' } }, /写权限/],
		[{ transactions: ['smartdns'] }, /SmartDNS 软件包事务正在执行或需要恢复/],
		[{ transactions: ['dns_boot'] }, /等待本次启动恢复/],
		[{ transactions: ['exit_retirement'] }, /网络已退出，确认归档仍待收尾/],
		[{ transactions: ['unknown'] }, /无法确认 RoutePolicy 事务状态/],
		[{ native_lock: 'busy' }, /原生软件包管理锁/],
		[{ native_lock: 'unknown' }, /无法确认原生软件包管理锁状态/],
		[{ native_uci: true }, /原生 UCI 快照/],
		[{ ok: false }, /无法读取软件包管理入口/]
	]) {
		nextStatus = { ...status, ...patch };
		await tick();
		assert.equal(link.hidden, true);
		assert.equal(link.style.display, 'none');
		assert.equal(link.attributes.href, undefined);
		assert.ok(hasText(message));
	}
	nextStatus = status;
	await tick();
	assert.equal(link.attributes.href, nativeUrl, 'normal completed maintenance restores navigation');
	assert.equal(link.style.display, '');
	assert.ok(calls.every(([url, , cache]) => url === endpoint && cache === false));
	console.log('LuCI maintenance page contract passed.');
}

check().catch(error => { console.error(error); process.exitCode = 1; });
