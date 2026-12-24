'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const code = fs.readFileSync(path.resolve(__dirname, '../../scripts/installer-ui/status.js'), 'utf8');
const statusPath = '/var/run/routepolicy-installer.status';
const job = '/var/run/routepolicy-install.A12abc';
const other = '/var/run/routepolicy-install.B23def';
const target = '0.3.3-r2';
const gone = new Error('RPC disconnected: private detail');
const snapshot = (phase, versions = ['', ''], reason = [], owner = job) =>
	[owner, phase, target, '1798082809', ...versions, ...reason].join('\n') + '\n';
const complete = snapshot('complete', [target, target]);
const installing = snapshot('installing');
const pending = snapshot('waiting');
const calls = [];

async function open(...events) {
	let mounted = false, count = 0;
	const queue = new Set();
	const poll = {
		add(fn, interval) {
			assert.equal(interval, 3);
			assert.equal(queue.size, 0, 'only one poll per view');
			queue.add(fn);
			// LuCI may start the queue immediately, before render returns.
			fn();
		},
		remove(fn) { queue.delete(fn); }
	};
	const file = { async read(filename) {
		calls.push(filename);
		const event = events[count++];
		if (event instanceof Error)
			throw event;
		return event;
	} };
	const E = (tag, attrs, children = []) => ({
		tag, attrs, children: [].concat(children),
		get isConnected() { return mounted; },
		replaceChildren(...nodes) { this.children = nodes; },
		appendChild(node) { this.children.push(node); }
	});
	const text = node => typeof node === 'string' ? node : node.children.map(text).join(' ');
	const view = new Function('view', 'fs', 'poll', 'document', 'E', '_', code)(
		{ extend: obj => obj }, file, poll, { createTextNode: value => String(value) }, E, value => value);
	const root = view.render(await view.load());
	mounted = true;
	const button = root.children.find(child => child.tag === 'button');
	return {
		text: () => text(root),
		reads: () => count,
		polling: () => queue.size === 1,
		tick() {
			assert.equal(queue.size, 1, 'expected automatic progress checks');
			return Array.from(queue)[0]();
		},
		recheck: () => button.attrs.click(),
		detach() { mounted = false; }
	};
}

async function interruptions() {
	const first = await open(gone, complete);
	assert.match(first.text(), /暂时无法读取/);
	assert.doesNotMatch(first.text(), /private detail|安装失败|安装完成/);
	await first.tick();
	assert.match(first.text(), /安装完成/);
	assert.equal(first.reads(), 2);
	assert.equal(first.polling(), false);

	const page = await open(pending, installing, gone, installing, complete);
	assert.match(page.text(), /等待软件包数据库解锁/);
	await page.tick();
	assert.match(page.text(), /正在预检/);
	await page.tick();
	assert.match(page.text(), /未知.*上次可读记录.*A12abc.*安装中/);
	assert.doesNotMatch(page.text(), /安装失败|安装完成|正在预检/);
	await page.tick();
	assert.doesNotMatch(page.text(), /上次可读记录/);
	assert.match(page.text(), /正在预检/);
	await page.tick();
	assert.match(page.text(), /安装完成.*RPC 核验通过/);
	assert.equal(page.polling(), false);

	const unchanged = await open(installing, installing, complete);
	await unchanged.tick();
	assert.match(unchanged.text(), /上次记录.*尚无最终结果.*无法仅凭记录确认后台仍在运行.*系统日志/);
	await unchanged.tick();
	assert.match(unchanged.text(), /安装完成/);
	assert.equal(unchanged.polling(), false);

	const denied = Object.assign(new Error('private access detail'), { name: 'PermissionError' });
	const restricted = await open(denied, pending, denied, complete);
	assert.match(restricted.text(), /当前登录无权读取.*重新登录.*联系管理员/);
	assert.doesNotMatch(restricted.text(), /private access|安装失败|安装完成/);
	await restricted.tick();
	assert.match(restricted.text(), /登录有效.*会话过期.*重新登录.*勿重复上传/);
	await restricted.tick();
	assert.match(restricted.text(), /当前登录无权读取.*上次可读记录.*等待解锁/);
	await restricted.recheck();
	assert.match(restricted.text(), /安装完成/);
	assert.equal(restricted.polling(), false);

	const retry = await open(gone, '', 'truncated', gone, gone, snapshot('waiting', undefined, [], other), complete.replace(job, other));
	await retry.tick();
	assert.match(retry.text(), /记录为空/);
	await retry.tick();
	assert.match(retry.text(), /不完整/);
	await retry.tick();
	await retry.tick();
	assert.equal(retry.polling(), false, 'consecutive read errors are bounded');
	assert.match(retry.text(), /暂停自动检查/);
	await retry.recheck();
	assert.match(retry.text(), /B23def/);
	await retry.tick();
	assert.match(retry.text(), /安装完成/);
	assert.equal(retry.polling(), false);

	const replaced = await open(complete, gone, snapshot('failed', ['', ''], ['pending', 'none'], other));
	await replaced.recheck();
	assert.doesNotMatch(replaced.text(), /安装完成/);
	await replaced.tick();
	assert.match(replaced.text(), /安装失败.*B23def/);
	assert.doesNotMatch(replaced.text(), /A12abc|上次可读记录/);
	assert.equal(replaced.polling(), false);
}

async function concurrentReads() {
	let finish;
	const deferred = new Promise(resolve => { finish = resolve; });
	const page = await open(installing, deferred);
	const active = page.tick();
	await page.recheck();
	await page.tick();
	assert.equal(page.reads(), 2, 'manual and automatic reads must not race');
	const before = page.text();
	page.detach();
	finish(complete);
	await active;
	assert.equal(page.text(), before, 'an in-flight reply cannot update a detached view');
	assert.equal(page.polling(), false);

	const left = await open(pending);
	left.detach();
	await left.tick();
	assert.equal(left.reads(), 1);
	assert.equal(left.polling(), false);
}

async function failures() {
	const legacy = await open(snapshot('failed', ['0.3.2-r1', '']));
	assert.match(legacy.text(), /安装失败.*未知.*0\.3\.2-r1.*未检测到/);
	assert.ok(legacy.text().includes(job + '/log'));
	assert.equal(legacy.polling(), false);

	for (const [stage, scope, where, effect, action] of [
		['apk-lock', 'none', /等待软件包数据库解锁/, /尚未写入/, /不要删除锁/],
		['platform', 'none', /设备与系统/, /尚未写入/, /25\.12/],
		['media', 'none', /安装介质/, /尚未写入/, /签名/],
		['admission', 'none', /写锁/, /尚未写入/, /原入口/],
		['compatibility', 'none', /版本兼容性/, /尚未写入/, /降级/],
		['pending', 'none', /待确认配置/, /尚未写入/, /撤销自己的改动/],
		['pending', 'deps', /待确认配置/, /依赖可能已.*尚未写入应用双包/, /撤销自己的改动/],
		['deps-plan', 'none', /预检依赖/, /尚未写入/, /官方签名源/],
		['deps-write', 'deps', /安装依赖/, /依赖可能已/, /剩余空间/],
		['pair-plan', 'deps', /离线预检/, /依赖可能已/, /同一安装器/],
		['pair-write', 'pair', /写入核心/, /可能只安装/, /保留同版介质/],
		['manifest', 'pair', /安装清单/, /可能只安装/, /意外变更/],
		['rpc', 'landed', /核验 RPC 服务/, /RPC 尚未通过/, /rpcd/],
		['validate', 'verified', /已启用实例/, /双包版本和 RPC 已核验/, /DNS/]
	]) {
		const page = await open(snapshot('failed', [target, target], [stage, scope]));
		const body = page.text();
		assert.match(body, /安装失败/);
		assert.doesNotMatch(body, /安装完成/);
		for (const hint of [where, effect, action])
			assert.match(body, hint, stage);
		assert.equal(page.polling(), false);
	}

	for (const reason of [ ['rpc'], ['pending', 'verified'], ['__proto__', 'none'],
		['rpc', 'landed', 'extra'], ['<private>', 'none'] ]) {
		const page = await open(snapshot('failed', [target, ''], reason));
		assert.match(page.text(), /安装失败.*未知/);
		assert.doesNotMatch(page.text(), /<private>|__proto__|RPC 已核验|尚未写入/);
	}
	for (const data of [null, {}, '', '<private>', complete.replace(job, '/tmp/other'),
		complete.replace('1798082809', 'NaN'), complete.replace(target, '<private>'),
		snapshot('complete', [target, '']), snapshot('complete', ['1.0.0-r1', target]),
		complete.slice(0, -1), snapshot('failed', [target, target], ['rpc', 'landed']).slice(0, -1),
		snapshot('complete', [target, target], ['rpc', 'landed']), snapshot('unknown')]) {
		const page = await open(data);
		assert.doesNotMatch(page.text(), /安装完成|安装失败|<private>|\/tmp\/other|Invalid Date/);
		assert.equal(page.polling(), true, 'an unreadable record can recover');
	}
}

(async () => {
	await interruptions();
	await concurrentReads();
	await failures();
	assert.deepEqual([...new Set(calls)], [statusPath], 'the view must only read the fixed public snapshot');
	console.log('Installer status interaction contract passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
