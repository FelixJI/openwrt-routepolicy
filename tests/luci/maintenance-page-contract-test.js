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
const submissions = [];
let consent = false;
const navigations = [];
const storage = new Map();
let storageBlocked = false;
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
const document = { hidden: false };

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
	rpRuntime: { panel: () => element('div', {}) }, view: { extend: value => value }, L: { env: { token: 'csrf' }, url: value => prefix + '/' + value }, E: element, _: value => value, URL, FormData, document,
	request: { post: async (url, form) => {
		assert.equal(url, prefix + '/admin/services/routepolicy/release-action');
		submissions.push(Object.fromEntries(form));
		return { ok: true, json: () => ({ ok: true }) };
	}, get: async (url, options) => {
		calls.push([url, options.query.package, options.cache]);
		return { ok: true, json: () => nextStatus };
	} },
	poll: { add: callback => { tick = callback; } },
	window: { sessionStorage: { getItem: key => storage.get(key), removeItem: key => storage.delete(key),
			setItem(key, value) {
				if (storageBlocked) throw new Error('Storage unavailable');
				storage.set(key, value);
			} },
		confirm: () => consent, location: { assign: url => navigations.push(url) },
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
	document.hidden = true;
	await tick();
	assert.equal(calls.length, 1, 'hidden idle maintenance must not look up packages');
	document.hidden = false;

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
	const checkRelease = reconnected.find(n => n.textContent === '检查更新');
	const install = reconnected.find(n => n.textContent === '升级双包');
	assert.ok(checkRelease.disabled && install.disabled);
	nextStatus = { ...status, release_write: true, release: { phase: 'idle', busy: false } };
	await tick();
	assert.ok(!checkRelease.disabled && install.disabled);
	await checkRelease.attributes.click();
	nextStatus.release = { phase: 'available', version: '1.2.3-r1', busy: false };
	nextStatus.native_uci = true;
	await tick();
	assert.ok(install.disabled);
	nextStatus.native_uci = false;
	await tick();
	await install.attributes.click();
	assert.equal(submissions.length, 1, 'cancel does not install');
	consent = true;
	await install.attributes.click();
	assert.deepEqual(submissions, [{ token: 'csrf', operation: 'check' },
		{ token: 'csrf', operation: 'install', version: '1.2.3-r1' }]);
	console.log('LuCI maintenance page contract passed.');
}

async function packageComparison() {
	storage.clear();
	const changed = { ...status, versions: { ...status.versions, sample: '1.10-r1' } };
	nextStatus = { ...status, versions: { ...status.versions, sample: '1.9-r1' } };
	const before = submissions.length;
	function controls(page) {
		const nodes = descendants(page);
		const input = nodes.find(n => n.attributes.type === 'text');
		const submit = nodes.find(n => n.tag === 'form').attributes.submit;
		const record = nodes.find(n => n.textContent === '记录维护前版本');
		assert.ok(record, 'the user can explicitly keep the ordinary package version');
		return { record, input, clear: nodes.find(n => n.textContent === '清除对照'),
			link: nodes.find(n => n.textContent === '打开原生软件包管理'),
			text: () => nodes.filter(n => !n.hidden).map(n => n.textContent).join('\n'),
			lookup(name) { input.value = name; return submit({ preventDefault() {} }); } };
	}
	let page = controls(view.render(await view.load()));
	await page.lookup('sample');
	const reads = calls.length;
	assert.ok(!page.record.disabled);
	let priorRead;
	nextStatus = new Promise(resolve => { priorRead = resolve; });
	const alreadyReading = tick();
	await Promise.resolve();
	page.record.attributes.click();
	assert.equal(calls.length, reads + 1, 'recording does not request a version');
	assert.doesNotMatch(page.text(), /版本未变|版本已变化/, 'a baseline is not a second reading');
	priorRead(changed);
	await alreadyReading;
	assert.doesNotMatch(page.text(), /版本未变|版本已变化/, 'a poll started before recording is not a second reading');
	nextStatus = { ...status, versions: { ...status.versions, sample: '1.9-r1' } };
	assert.match(page.text(), /维护前.*1\.9-r1/);
	assert.match(page.text(), /等待重新读取/);
	await tick();
	assert.match(page.text(), /版本未变/);
	nextStatus = changed;
	const returning = pageShow({ persisted: true });
	assert.doesNotMatch(page.text(), /版本未变/, 'a cached page withdraws its comparison before re-reading');
	await returning;
	assert.match(page.text(), /版本已变化/);
	page = controls(view.render(await view.load()));
	assert.match(page.text(), /维护前.*1\.9-r1/);
	assert.match(page.text(), /当前 · sample · 1\.10-r1/);
	assert.match(page.text(), /版本已变化/);
	assert.doesNotMatch(page.text(), /升级成功|版本更低/);
	page.input.value = 'another';
	page.input.attributes.input();
	assert.ok(page.record.disabled);
	assert.doesNotMatch(page.text(), /版本已变化/);
	let deliver;
	nextStatus = new Promise(resolve => { deliver = resolve; });
	const late = page.lookup('another');
	await Promise.resolve();
	nextStatus = changed;
	await page.lookup('sample');
	deliver({ ...status, versions: { another: '9-r1' } });
	await late;
	assert.match(page.text(), /版本已变化/);
	assert.doesNotMatch(page.text(), /another · 9-r1/);
	for (const patch of [
		{ versions: null }, { versions: { sample: [] } }, { native_lock: 'busy' }, { transactions: ['writer'] },
		{ firmware: { ...firmware, release: { ...release, revision: 'different' } } }, { ok: false },
		{ manager: { state: 'denied' } }
	]) {
		nextStatus = { ...changed, ...patch };
		await tick();
		assert.doesNotMatch(page.text(), /版本已变化|版本未变/);
		if (patch.native_lock || patch.transactions || patch.manager || patch.ok === false)
			assert.equal(page.link.attributes.href, undefined);
		if (patch.manager) assert.doesNotMatch(page.text(), /1\.9-r1/);
	}
	nextStatus = { ...status, versions: {} };
	await tick();
	assert.match(page.text(), /当前未安装/);
	assert.ok(page.record.disabled);
	nextStatus = { ...status, versions: { another: '7.1-r2' } };
	await page.lookup('another');
	assert.match(page.text(), /another · 7\.1-r2/);
	assert.doesNotMatch(page.text(), /版本未变|版本已变化|1\.9-r1/);
	nextStatus = changed;
	await page.lookup('sample');
	assert.match(page.text(), /版本已变化/);
	page.clear.attributes.click();
	page = controls(view.render(await view.load()));
	assert.doesNotMatch(page.text(), /1\.9-r1|版本已变化|版本未变/);
	for (const name of [ 'routepolicy', 'luci-app-routepolicy', 'smartdns', 'missing' ]) {
		await page.lookup(name);
		assert.ok(page.record.disabled);
	}
	await page.lookup('sample');
	storageBlocked = true;
	page.record.attributes.click();
	assert.match(page.text(), /无法保存对照/);
	assert.equal(page.link.attributes.href, nativeUrl);
	storageBlocked = false;
	page.record.attributes.click();
	const saved = storage.get(endpoint + ':package-before');
	assert.ok(saved && !/private-asu|csrf|routepolicy-install/.test(saved));
	for (const broken of ['{', JSON.stringify({ ...JSON.parse(saved), version: '<img>' }),
		JSON.stringify({ ...JSON.parse(saved), at: 1 })]) {
		storage.set(endpoint + ':package-before', broken);
		page = controls(view.render(await view.load()));
		assert.doesNotMatch(page.text(), /<img>|版本未变|版本已变化/);
	}
	storage.set(endpoint + ':package-before', saved);
	page = controls(view.render(await view.load()));
	assert.match(page.text(), /版本未变/);
	storage.delete(endpoint + ':package-before');
	await pageShow({ persisted: true });
	assert.doesNotMatch(page.text(), /版本未变|版本已变化/, 'returning must not revive a record cleared in the same tab');
	assert.equal(submissions.length, before, 'no extra package or release operations');
	console.log('LuCI ordinary package comparison passed.');
}

// Drive the real page's write handler, status poll and receipt readback with independently ordered replies.
const receipt = '0123456789abcdef'.repeat(2);
const hash = '#fw4-confirm-' + receipt;
const pagePath = prefix + '/admin/services/routepolicy/maintenance';
const actionEndpoint = prefix + '/admin/services/routepolicy/fw4-action';

function fw4Harness({ fragment = '', phase = 'idle', runtime = 'active', proof = 'mismatch', write = true } = {}) {
	const posts = [], reads = [], statusPlan = [], proofPlan = [];
	const state = { clock: 1000000, tick: null, proof, status: null };
	const fwStatus = (phase, runtime, write = true) => ({ ...status, firewall_write: write,
		firewall: { ok: true, runtime, startup: 'enabled', phase, supported: true, reason: '' } });
	state.status = fwStatus(phase, runtime, write);
	const response = result => ({ ok: true, json: async () => result });
	let stripped = null;
	const view = vm.runInNewContext('(function() {' + source + '})()', {
		rpRuntime: { panel: () => element('div', {}) }, view: { extend: value => value }, L: { url: value => prefix + '/' + value, env: { token: 'csrf' } },
		E: element, _: value => value, URL, document, FormData, Date: { now: () => state.clock },
		request: {
			get: (url, options) => {
				assert.equal(url, endpoint);
				assert.equal(options.cache, false);
				assert.deepEqual(Object.keys(options.query), [], 'ordinary GET must never carry the receipt');
				return statusPlan.length ? statusPlan.shift()() : response(state.status);
			},
			post: (url, form) => {
				assert.equal(url, actionEndpoint);
				assert.equal(form.get('token'), 'csrf');
				const operation = form.get('operation'), submitted = form.get('receipt');
				if (operation === 'readback') {
					assert.equal(submitted, receipt, 'only the page-owned receipt is presented for readback');
					reads.push(submitted);
					return proofPlan.length ? proofPlan.shift()() : response({ ok: true, receipt_state: state.proof });
				}
				return new Promise((resolve, reject) => posts.push({ operation, receipt: submitted, resolve, reject }));
			}
		},
		poll: { add: callback => { state.tick = callback; } },
		window: { sessionStorage: { getItem: () => null, setItem() { assert.fail('fw4 receipt is kept only in memory'); } },
			addEventListener() {}, history: { replaceState(_state, _title, url) { stripped = url; } },
			location: { hash: fragment, pathname: pagePath, search: '', assign() {} } }
	});
	return { state, posts, reads, statusPlan, proofPlan, fwStatus, response, stripped: () => stripped,
		reply: (post, result) => post.resolve(response(result)),
		set(nextPhase, nextRuntime, nextProof) {
			state.status = fwStatus(nextPhase, nextRuntime);
			state.proof = nextProof;
		},
		async ui() {
			const nodes = descendants(view.render(await view.load()));
			const [, feedback, note] = nodes.filter(node => node.tag === 'p' && node.attributes.role === 'status');
			const button = nodes.find(node => node.tag === 'button' && typeof node.attributes.click === 'function');
			const link = nodes.find(node => node.textContent === '重新连接后确认 fw4 操作');
			return {
				button, feedback, note, label: () => button.textContent,
				href: () => link.attributes.href || '', click: () => button.attributes.click()
			};
		}
	};
}

async function preview(h, ui, target) {
	const click = ui.click();
	assert.deepEqual([h.posts.at(-1).operation, h.posts.at(-1).receipt], ['preview', null]);
	h.state.proof = 'preview';
	h.reply(h.posts.at(-1), { ok: true, token: receipt, target });
	await click;
	assert.ok(!ui.button.disabled);
}

async function fw4Timing() {
	const link = pagePath + hash;
	// Read failures preserve the exact receipt and temporarily remove both confirmation controls.
	{
		const h = fw4Harness({ fragment: hash, phase: 'pending-off', runtime: 'inactive', proof: 'pending-off' });
		const ui = await h.ui();
		assert.equal(h.stripped(), pagePath);
		assert.equal(ui.href(), link);
		const good = h.state.status;
		document.hidden = true;
		const initialReads = h.reads.length;
		await h.state.tick();
		assert.equal(h.reads.length, initialReads + 1, 'continue checking a live fw4 receipt in the background');
		document.hidden = false;
		for (const fail of [
			() => Promise.reject(new Error('网络中断')),
			() => ({ ok: false, json: () => good }),
			() => ({ ok: true, json: async () => { throw new SyntaxError(); } }),
			() => h.response({ ...good, firewall: { ok: true } }),
			() => h.response({ ...good, firewall: { ok: false } }),
			() => h.response({ ...good, firewall: { ...good.firewall, phase: 'unknown' } }),
			() => h.response({ ...good, firewall: { ...good.firewall, phase: 'future-phase' } }),
			() => h.response({ ...good, firewall: { ...good.firewall, runtime: 'unknown' } }),
			() => h.response({ ...good, firewall_write: undefined }),
			() => h.response({ ...good, firewall_write: false })
		]) {
			h.statusPlan.push(fail);
			const reads = h.reads.length;
			await h.state.tick();
			assert.equal(ui.label(), '从新连接确认');
			assert.ok(ui.button.disabled && ui.href() === '');
			assert.match(ui.note.textContent, /已保留本次(?: fw4 )?回执/);
			assert.equal(h.reads.length, reads, 'unknown status or permission suppresses the protected inquiry');
			await ui.click();
			assert.equal(h.posts.length, 0);
			await h.state.tick();
			assert.equal(ui.href(), link);
			assert.ok(!ui.button.disabled && !ui.note.textContent);
		}
		for (const incomplete of [null, { ok: true }, { ok: true, receipt_state: 'future' }]) {
			h.proofPlan.push(() => h.response(incomplete));
			await h.state.tick();
			assert.ok(ui.button.disabled && ui.href() === '');
			await h.state.tick();
			assert.equal(ui.href(), link);
		}
	}
	// Poll sees the real terminal state before the confirm response, even if that response fails.
	for (const succeeds of [true, false]) {
		const h = fw4Harness({ fragment: hash, phase: 'pending-off', runtime: 'inactive', proof: 'pending-off' });
		const ui = await h.ui();
		const click = ui.click();
		assert.deepEqual([h.posts[0].operation, h.posts[0].receipt], ['confirm', receipt]);
		await ui.click();
		assert.equal(h.posts.length, 1);
		h.set('off', 'inactive', 'ended');
		await h.state.tick();
		assert.equal(ui.label(), '预览切换');
		assert.equal(ui.href(), '');
		assert.match(ui.feedback.textContent, /已结束本次 fw4 事务/);
		if (succeeds) h.reply(h.posts[0], { ok: true, message: '已确认停用 fw4。' });
		else h.posts[0].reject(new Error('回复丢失'));
		await click;
		assert.equal(ui.label(), '预览切换');
		assert.equal(ui.href(), '');
		assert.match(ui.feedback.textContent, succeeds ? /已确认停用/ : /已结束本次 fw4 事务/);
		assert.equal(h.posts.length, 1);
	}
	// A lost apply reply never replays the write or treats elapsed browser time as a deadline.
	{
		const h = fw4Harness();
		const ui = await h.ui();
		await preview(h, ui, 'inactive');
		assert.equal(ui.label(), '按预览暂时停用 fw4');
		const click = ui.click();
		assert.deepEqual([h.posts[1].operation, h.posts[1].receipt], ['apply', receipt]);
		h.posts[1].reject(new Error('回复丢失'));
		await click;
		assert.equal(ui.label(), '等待设备核对');
		h.state.clock += 3600000;
		await h.state.tick();
		assert.equal(ui.label(), '等待设备核对', 'idle and a still-valid preview leave the result unresolved');
		assert.ok(ui.button.disabled && ui.href() === '');
		h.set('pending-off', 'inactive', 'unknown');
		await h.state.tick();
		assert.equal(ui.label(), '等待设备核对', 'same direction provides no receipt proof');
		assert.ok(ui.button.disabled && ui.href() === '');
		h.state.proof = 'pending-off';
		await h.state.tick();
		assert.equal(ui.href(), link);
		assert.match(ui.feedback.textContent, /已读回本次待确认事务/);
		h.state.clock += 3600000;
		await h.state.tick();
		assert.equal(ui.href(), link, 'device readback alone controls the deadline');
		h.state.proof = 'expired';
		await h.state.tick();
		assert.equal(ui.label(), '预览切换');
		assert.match(ui.feedback.textContent, /设备判定.*回执已过期/);
		assert.ok(ui.button.disabled && ui.href() === '');
		assert.equal(h.posts.length, 2);
	}
	// An authoritative terminal read also wins over both forms of late apply reply.
	for (const succeeds of [true, false]) {
		const h = fw4Harness();
		const ui = await h.ui();
		await preview(h, ui, 'inactive');
		const click = ui.click();
		h.set('restored', 'active', 'ended');
		await h.state.tick();
		assert.equal(ui.label(), '预览切换');
		if (succeeds) h.reply(h.posts[1], { ok: true, message: '已切换。' });
		else h.posts[1].reject(new Error('回复丢失'));
		await click;
		assert.ok(!ui.button.disabled && ui.href() === '');
		assert.match(ui.feedback.textContent, /已结束本次 fw4 事务/);
		assert.equal(h.posts.length, 2);
	}
	// A response already being read at write dispatch cannot retire the new state.
	{
		const h = fw4Harness({ phase: 'off', runtime: 'inactive' });
		const ui = await h.ui();
		await preview(h, ui, 'active');
		let completeRead;
		h.proofPlan.push(() => new Promise(resolve => { completeRead = resolve; }));
		const stale = h.state.tick();
		while (!completeRead) await Promise.resolve();
		const click = ui.click();
		h.set('pending-on', 'active', 'pending-on');
		h.reply(h.posts[1], { ok: true, message: '已切换。' });
		await click;
		completeRead(h.response({ ok: true, receipt_state: 'mismatch' }));
		await stale;
		assert.equal(ui.href(), link);
		assert.equal(ui.label(), '从新连接确认');
		const confirm = ui.click();
		h.set('confirmed-on', 'active', 'ended');
		h.reply(h.posts[2], { ok: true, message: '已确认启用 fw4。' });
		await confirm;
		assert.equal(ui.feedback.textContent, '已确认启用 fw4。');
		assert.equal(ui.label(), '预览切换');
	}
	// A matching WAL receipt alone cannot confirm an unsupported live table.
	{
		const h = fw4Harness({ fragment: hash, phase: 'pending-on', runtime: 'active', proof: 'pending-on' });
		h.state.status.firewall.supported = false;
		const ui = await h.ui();
		assert.ok(ui.button.disabled && ui.href() === '');
		await ui.click();
		assert.equal(h.posts.length, 0);
		h.set('external-active', 'active', 'ended');
		await h.state.tick();
		assert.equal(ui.label(), '预览切换');
		assert.equal(ui.href(), '');
	}
	// Intent, foreign and expired receipts, missing receipt and read-only sessions.
	for (const [phase, runtime, proof, label] of [
		['intent-on', 'active', 'intent-on', '从新连接确认'],
		['intent-off', 'inactive', 'intent-off', '从新连接确认'],
		['pending-on', 'active', 'pending-off', '从新连接确认'],
		['pending-off', 'inactive', 'mismatch', '预览切换'],
		['pending-on', 'active', 'expired', '预览切换'],
		['recovery-blocked', 'inactive', 'expired', '预览切换'],
		['protected-awaiting-worker', 'active', 'ended', '预览切换'],
		['conflict', 'inactive', 'ended', '预览切换']
	]) {
		const h = fw4Harness({ fragment: hash, phase, runtime, proof });
		const ui = await h.ui();
		assert.equal(ui.label(), label, phase);
		assert.ok(ui.button.disabled && ui.href() === '', phase);
		await ui.click();
		assert.equal(h.posts.length, 0);
	}
	{
		const h = fw4Harness({ fragment: hash, phase: 'pending-on', runtime: 'active', proof: 'pending-on' });
		const ui = await h.ui();
		const click = ui.click();
		h.reply(h.posts[0], { ok: false, error: '浏览器沿用了原 TCP 连接。' });
		await click;
		assert.match(ui.feedback.textContent, /原 TCP 连接/);
		assert.equal(ui.href(), link);
		assert.ok(!ui.button.disabled);
	}
	for (const [fragment, write] of [['', true], [hash, false]]) {
		const h = fw4Harness({ fragment, write, phase: 'pending-off', runtime: 'inactive', proof: 'pending-off' });
		const ui = await h.ui();
		assert.ok(ui.button.disabled && ui.href() === '');
		assert.equal(h.reads.length, 0);
		await ui.click();
		assert.equal(h.posts.length, 0);
	}
	{
		const h = fw4Harness();
		const ui = await h.ui();
		await preview(h, ui, 'inactive');
		h.state.proof = 'expired';
		await h.state.tick();
		assert.equal(ui.label(), '预览切换');
		assert.match(ui.feedback.textContent, /预览已过期/);
	}
	console.log('LuCI maintenance fw4 timing contract passed.');
}

check().then(packageComparison).then(fw4Timing).catch(error => { console.error(error); process.exitCode = 1; });
