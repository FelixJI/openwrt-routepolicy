'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const prefix = '/gateway/router';
const nativeUrl = prefix + '/admin/system/package-manager';
const flashUrl = prefix + '/admin/system/flash';
const asuUrl = prefix + '/admin/system/attendedsysupgrade/overview';
const endpoint = prefix + '/admin/services/routepolicy/maintenance-status';
const source = fs.readFileSync(path.join(__dirname,
	'../../luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/maintenance.js'), 'utf8');
const calls = [];
const navigations = [];
const storage = new Map();
const release = { distribution: 'OpenWrt', version: '25.12.0', revision: 'r1-example', target: 'x86/64', arch: 'x86_64', supported: true };
const firmware = { release, backup_hook: true,
	asu: { state: 'available', url: asuUrl, server: 'https://private-asu.example.invalid' }, flash: { state: 'available', url: flashUrl } };
const status = {
	ok: true,
	manager: { state: 'available', url: nativeUrl },
	transactions: [], native_lock: 'idle', native_uci: false,
	versions: { routepolicy: '0.3.3-r2', 'luci-app-routepolicy': '0.3.3-r2', smartdns: '47.1-r1', sample: '1.0-r1' },
	firmware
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
	view: { extend: value => value }, L: { url: value => prefix + '/' + value }, E: element, _: value => value, URL,
	request: { get: async (url, options) => {
		calls.push([url, options.query.package, options.cache]);
		return { ok: true, json: () => nextStatus };
	} },
	poll: { add: callback => { tick = callback; } },
	window: { sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
		location: { assign: url => navigations.push(url) },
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

	nodes.find(node => node.attributes.type === 'text').value = 'sample';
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

	const flash = nodes.find(node => node.textContent === '打开原生备份与刷写');
	const asu = nodes.find(node => node.textContent === '打开原生 Attended Sysupgrade');
	const [backup, media, asuMedia] = nodes.filter(node => node.attributes.type === 'checkbox');
	const prepare = () => {
		backup.checked = media.checked = true;
		media.attributes.change();
	};
	assert.ok(hasText(/当前设备固件 · OpenWrt · 25\.12\.0 · r1-example · x86\/64 · x86_64/));
	assert.ok(hasText(/发送给所配置的服务/));
	assert.ok(flash.disabled && asu.disabled, 'opening needs backup and media confirmation');
	await flash.attributes.click();
	assert.deepEqual(navigations, []);
	backup.checked = true;
	backup.attributes.change();
	assert.ok(flash.disabled, 'backup without the recovery media does not allow navigation');
	prepare();
	assert.ok(!flash.disabled && asu.disabled, 'custom packages default to the local flash path');
	nextStatus = { ...status, transactions: ['apply'] };
	await flash.attributes.click();
	assert.deepEqual(navigations, [], 're-read before leaving and stop on a newly pending transaction');
	assert.ok(flash.disabled && !backup.checked && hasText(/请先核对并完成上方/));

	for (const [patch, message] of [
		[{ firmware: { ...firmware, release: null } }, /无法读取设备当前的固件/],
		[{ firmware: { ...firmware, release: { ...release, version: '24.10.0', supported: false } } }, /仅支持 OpenWrt 25\.12/],
		[{ firmware: { ...firmware, backup_hook: false } }, /恢复所需软件包和 RoutePolicy 固件备份钩子/],
		[{ firmware: { ...firmware, asu: { state: 'denied' }, flash: { state: 'denied' } } }, /原生 ASU 写权限和上传固件的权限/],
		[{ firmware: { ...firmware, asu: { state: 'available', url: '//other.invalid/overview' },
			flash: { state: 'available', url: prefix + '/admin/system/reboot' } } }, /没有已注册且本会话可写的原生固件入口/],
		[{ versions: { smartdns: '47.1-r1' } }, /设备缺少需恢复的包 · routepolicy, luci-app-routepolicy/],
		[{ ok: false }, /当前设备固件无法读取/]
	]) {
		nextStatus = { ...status, ...patch };
		await tick();
		assert.ok((flash.disabled || flash.hidden) && (asu.disabled || asu.hidden));
		assert.ok(hasText(message));
	}

	nextStatus = { ...status, firmware: { ...firmware, asu: { state: 'unavailable', reason: 'service' } } };
	await tick();
	prepare();
	assert.ok(asu.hidden && asu.disabled && asu.style.display === 'none' && !flash.disabled,
		'ASU without configured service stays hidden and the native local flash path is available');
	assert.ok(hasText(/原生 ASU 缺少可用的服务地址/));
	await flash.attributes.click();
	assert.deepEqual(navigations, [flashUrl]);
	await pageShow({ persisted: true });
	assert.ok(hasText(/进入原生页面前的固件 · OpenWrt · 25\.12\.0/));
	assert.ok(hasText(/当前设备固件 · OpenWrt · 25\.12\.0/), 'cancellation returns to the actually installed firmware');

	for (const server of ['https://[::1::2]/asu', 'https://[1:2:3]', 'https://asu.example.invalid:99999',
		'https://asu.example.invalid:0', 'https://asu.example.invalid/base?', 'https://user:pass@asu.example.invalid']) {
		nextStatus = { ...status, firmware: { ...firmware, asu: { ...firmware.asu, server } } };
		await tick();
		assert.ok(asu.hidden && asu.disabled && !flash.disabled, server);
		assert.ok(hasText(/原生 ASU 缺少可用的服务地址/));
	}
	for (const server of ['HTTPS://private-asu.example.invalid./base', 'http://[2001:db8::1]:8080/asu']) {
		nextStatus = { ...status, firmware: { ...firmware, asu: { ...firmware.asu, server } } };
		await tick();
		assert.ok(!asu.hidden, server);
		assert.ok(!hasText(/private-asu\.example\.invalid/), 'configured address is not rendered');
	}

	nextStatus = { ...status, firmware: { ...firmware, flash: { state: 'denied' } } };
	await tick();
	asuMedia.checked = true;
	asuMedia.attributes.change();
	assert.ok(flash.hidden && flash.disabled && flash.style.display === 'none' && !asu.disabled,
		'flash without permission stays hidden even when ASU is ready');
	nextStatus = { ...status, firmware: { ...firmware, asu: { ...firmware.asu, server: 'https://new-asu.example.invalid' } } };
	await asu.attributes.click();
	assert.deepEqual(navigations, [flashUrl], 'a changed service configuration requires fresh consent');
	assert.ok(!asuMedia.checked && asu.disabled);
	asuMedia.checked = true;
	asuMedia.attributes.change();
	await asu.attributes.click();
	assert.deepEqual(navigations, [flashUrl, asuUrl]);

	nextStatus = { ...status, firmware: { ...firmware, release: { ...release, version: '25.12.1', revision: 'r2-example' } } };
	const reconnected = descendants(view.render(await view.load()));
	assert.ok(reconnected.some(node => /当前设备固件 · OpenWrt · 25\.12\.1 · r2-example/.test(node.textContent)));
	assert.ok(reconnected.some(node => /进入原生页面前的固件 · OpenWrt · 25\.12\.0/.test(node.textContent)));
	assert.ok(!reconnected.some(node => /升级成功/.test(node.textContent)), 'version readback is separate from success');
	assert.ok(calls.every(([url, , cache]) => url === endpoint && cache === false));
	console.log('LuCI maintenance page contract passed.');
}

check().catch(error => { console.error(error); process.exitCode = 1; });
