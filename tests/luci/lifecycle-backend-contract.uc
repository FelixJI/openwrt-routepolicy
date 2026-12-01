'use strict';

import { lstat, mkdir, mkdtemp, mkstemp, open, popen, readfile, rename, rmdir, symlink, unlink, writefile } from 'fs';

const tree = './luci-app-routepolicy/root/usr/share/';
const menu = json(readfile(tree + 'luci/menu.d/luci-app-routepolicy-confirm.json'));
const route = menu['admin/services/routepolicy/confirm'];
assert(route.action.post === true && route.depends.acl[0] == 'luci-app-routepolicy',
	'confirmation must pass the LuCI dispatcher POST, CSRF and read ACL gates');
const acl = json(readfile(tree + 'rpcd/acl.d/luci-app-routepolicy.json'))['luci-app-routepolicy'];
assert(length(acl.write.uci) == 1 && acl.write.uci[0] == 'routepolicy');
assert('init_discover' in acl.read.ubus.routepolicy && 'init_status' in acl.read.ubus.routepolicy);
assert(!('init_prepare' in acl.read.ubus.routepolicy) && !('init_apply' in acl.read.ubus.routepolicy));
assert(!('init_cancel' in acl.read.ubus.routepolicy) && !('init_finish' in acl.read.ubus.routepolicy));
assert('init_cancel' in acl.write.ubus.routepolicy && 'init_finish' in acl.write.ubus.routepolicy);

const controller = loadfile(tree + 'ucode/luci/controller/routepolicy.uc', { raw_mode: true })();
const token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
let calls = 0;
let reply;
let status;

const rpcd = loadfile(tree + 'rpcd/ucode/routepolicy', { raw_mode: true })().routepolicy;
for (let method in ['config_import', 'restore_prepare', 'init_preview', 'init_prepare', 'init_apply',
	'init_cancel', 'init_finish', 'init_confirm', 'exit_apply']) {
	reply = rpcd[method].call({ args: { content: 1, token: 'invalid' } });
	assert(reply.ok === false && reply.message == '生命周期输入类型、长度或 token 非法',
		method + ' must return a structured rejection through the installed rpcd signature');
}
reply = rpcd.init_confirm.call({ args: { token } });
assert(reply.ok === false && reply.state == 'trusted_confirmation_required');

function request(session, access, address, submitted_token) {
	status = 200;
	let env = {
		ctx: { authsession: session, authacl: { 'access-group': { 'luci-app-routepolicy': access } } },
		http: {
			formvalue: function(name) {
				assert(name == 'transaction_token', 'controller must never read a claimed address');
				return submitted_token;
			},
			getenv: function(name) {
				assert(name == 'SERVER_ADDR' || name == 'SERVER_SOFTWARE', 'controller must ignore HTTP headers');
				return name == 'SERVER_ADDR' ? address : 'uhttpd';
			},
			status: function(code) { status = code; },
			header: function() {},
			prepare_content: function() {},
			write_json: function(payload) { reply = payload; }
		},
		require: function(name) {
			assert(name == 'routepolicy.lifecycle');
			return { call_core: function(command, content) {
				calls++;
				assert(command == '/usr/sbin/routepolicyctl web-init-confirm --json');
				assert(content == token + '\t192.0.2.2', 'only the local socket address enters the confirmation request');
				return { ok: true };
			} };
		}
	};
	call(controller.confirm, controller, env);
}

request(null, ['read', 'write'], '192.0.2.2', token);
assert(status == 403 && !reply.ok && calls == 0);
request('read-only-session', ['read'], '192.0.2.2', token);
assert(status == 403 && !reply.ok && calls == 0);
request('writer-session', ['write'], null, token);
assert(status == 400 && !reply.ok && calls == 0);
request('writer-session', ['write'], '192.0.2.2', 'invalid');
assert(status == 400 && !reply.ok && calls == 0);
request('writer-session', ['write'], '192.0.2.2', token);
assert(status == 200 && reply.ok && calls == 1);

const fw_route = menu['admin/services/routepolicy/fw4-action'];
assert(fw_route.action.post === true && 'luci-app-routepolicy-firewall' in fw_route.depends.acl);
for (let access in [ [ 'read' ], [ 'write' ] ]) {
	let invoked = false;
	call(controller.fw4_action, controller, {
		ctx: { authsession: 'test-session', authacl: { 'access-group': {
			'luci-app-routepolicy': [ 'write' ], 'luci-app-routepolicy-firewall': access } } },
		http: { formvalue: k => k == 'operation' ? 'apply' : k == 'receipt' ? token : null,
			getenv: k => ({SERVER_SOFTWARE:'uhttpd',SERVER_ADDR:'192.0.2.1',REMOTE_ADDR:'192.0.2.2',SERVER_PORT:'443',REMOTE_PORT:'50000'})[k],
			status: code => status = code, header: () => {}, prepare_content: () => {}, write_json: data => reply = data },
		require: () => ({call_core: (cmd, input) => {
			assert(cmd == '/usr/sbin/routepolicyctl web-fw4 --json' && input == join('\t', [ 'apply', token, '192.0.2.1', '192.0.2.2', '443', '50000' ]));
			invoked = true; return {ok:true};
		}})
	});
	assert(invoked == ('write' in access) && reply.ok == invoked);
}

const adapter = loadfile(tree + 'ucode/routepolicy/lifecycle.uc', { raw_mode: true })();
const command = 'ROUTEPOLICY_LIBEXEC=./routepolicy/files/usr/libexec/routepolicy ./routepolicy/files/usr/sbin/routepolicyctl web-init-preview --json';
const held = [];
for (let i = 0; i < 12; i++) push(held, mkstemp());
reply = adapter.call_core(command, 'invalid');
assert(reply.ok === false && reply.error == '初始化请求需要 13 个非空白名单字段',
	'core validation must return structured data through independent anonymous descriptors');
reply = adapter.call_core(command, 'invalid\x00');
assert(reply.ok === false && reply.error == '请求包含非法控制字符', 'the shell boundary must reject NUL');
for (let operation in ['web-init-cancel', 'web-init-finish']) {
	const fixed = 'ROUTEPOLICY_LIBEXEC=./routepolicy/files/usr/libexec/routepolicy ./routepolicy/files/usr/sbin/routepolicyctl ' + operation + ' --json';
	reply = adapter.call_core(fixed, 'invalid');
	assert(reply.ok === false && reply.error == 'token 非法');
}
for (let i = 0; i < length(held); i++) held[i].close();
print('LuCI lifecycle backend contract passed.\n');

const maintenance = loadfile(tree + 'ucode/routepolicy/maintenance.uc', { raw_mode: true })();
const maintenance_route = json(readfile(tree + 'luci/menu.d/luci-app-routepolicy.json'));
assert(maintenance_route['admin/services/routepolicy/maintenance'].action.path == 'routepolicy/maintenance');
assert(maintenance_route['admin/services/routepolicy/maintenance-status'].depends.acl[0] == 'luci-app-routepolicy');
assert(!maintenance_route['admin/services/routepolicy/maintenance-status'].action.post);

const native_node = { satisfied: true, action: { type: 'view', path: 'package-manager' },
	depends: { acl: [ 'luci-app-package-manager' ] } };
const system_node = { satisfied: true, children: { 'package-manager': native_node } };
const native_menu = { children: { admin: { satisfied: true, children: { system: system_node } } } };
const build_url = (...segments) => '/gateway/router/' + join('/', segments);
const admin = { 'luci-app-routepolicy': ['read', 'write'], 'luci-app-package-manager': ['read', 'write'] };
const routepolicy_reader = { ...admin, 'luci-app-routepolicy': ['read'] };
const package_reader = { ...admin, 'luci-app-package-manager': ['read'] };
const manager = maintenance.package_manager(native_menu, admin, build_url);
assert(manager.state == 'available' && manager.url == '/gateway/router/admin/system/package-manager');
for (let groups in [ routepolicy_reader, package_reader, {} ]) {
	const denied = maintenance.package_manager(native_menu, groups, build_url);
	assert(denied.state == 'denied' && denied.url == null);
}
assert(maintenance.package_manager({}, admin, build_url).state == 'unavailable');
system_node.satisfied = false;
assert(maintenance.package_manager(native_menu, admin, build_url).state == 'unavailable');
system_node.satisfied = true;

const root = mkdtemp((getenv('TMPDIR') || '/tmp') + '/routepolicy-maintenance.XXXXXX');
assert(root, 'maintenance tests require a private temporary directory');
assert(maintenance.firewall_transaction_clear({ok:false}, root), 'absent feature with no WAL');
assert(!maintenance.firewall_transaction_clear({ok:true,phase:'unrecognized'}, root));
assert(!maintenance.firewall_transaction_clear({ok:true}, root));
assert(maintenance.firewall_transaction_clear({ok:true,phase:'idle'}, root));
const state = '/etc/routepolicy/state';
const init = state + '/init-transaction';
const confirmed = init + '/confirmed/' + token;
const declarations = init + '/declarations';
const db = '/lib/apk/db/installed';
const native_lock = '/lib/apk/db/lock';
const writer_lock = init + '/lock';
const boot = '/proc/sys/kernel/random/boot_id';
const current = init + '/current';
const retired = init + '/retired-' + token;
const dirs = [ '/tmp', '/lib', '/lib/apk', '/lib/apk/db', '/etc', '/etc/routepolicy', state, init,
	current, init + '/confirmed', confirmed, declarations, '/proc', '/proc/sys', '/proc/sys/kernel', '/proc/sys/kernel/random' ];
const files = [ db, native_lock, writer_lock, current + '/phase', init + '/active', boot,
	confirmed + '/phase', confirmed + '/token', confirmed + '/boot-id', confirmed + '/candidate',
	confirmed + '/dns-boot-pending', confirmed + '/dns-boot-ready',
	declarations + '/phase', declarations + '/init-token', current + '/kind', current + '/exit-complete',
	current + '/token', current + '/retire-active', current + '/retire-source', init + '/job-request', init + '/job-result' ];
const database = 'P:routepolicy\nV:0.3.3-r2\n\nP:luci-app-routepolicy\nV:0.3.3-r2\n\nP:smartdns\nV:47.1-r1\n\n';
let core_unavailable = false;
let firewall_observation = { ok: true, phase: 'idle' };
function fixture_init_state() {
	if (core_unavailable) return 'unknown';
	const fixture = "'" + replace(root, /'/g, "'\\''") + "'";
	const process = popen('ROUTEPOLICY_ROOT=' + fixture +
		' timeout -s KILL 3 ./routepolicy/files/usr/libexec/routepolicy/init-transaction maintenance-status', 'r');
	assert(process, 'launch the real core against the private test root');
	const observed = process.read(64);
	assert(process.close() == 0 && match(observed, /^(clear|dns|dns_boot|exit_retirement|unknown)\n$/));
	return trim(observed);
}
function maintenance_request(session, groups, method, name) {
	status = 200;
	reply = null;
	call(controller.maintenance_status, controller, {
		ctx: { authsession: session, authacl: { 'access-group': groups } },
		dispatcher: { menu_json: () => native_menu, build_url },
		http: {
			getenv: key => key == 'REQUEST_METHOD' ? method : null,
			formvalue: key => key == 'package' ? name : null,
			status: code => status = code,
			header: () => {}, prepare_content: () => {}, write_json: data => reply = data
		},
		require: function(module) {
			if (module == 'routepolicy.lifecycle')
				return { call_core: (cmd, input) => {
					assert(cmd == '/usr/sbin/routepolicyctl web-fw4 --json' && input == 'status\t-\t-\t-\t-\t-');
					return firewall_observation;
				} };
			assert(module == 'routepolicy.maintenance');
			return { ...maintenance, init_maintenance_state: fixture_init_state, firewall_transaction_clear: (result, prefix) => {
				assert(prefix == '');
				return maintenance.firewall_transaction_clear(result, root);
			}, maintenance_snapshot: (prefix, name, manager, init_state) => {
				assert(prefix == '', 'browser parameters cannot change any filesystem path');
				return maintenance.maintenance_snapshot(root, name, manager, init_state);
			} };
		}
	});
}

let failure, package_guard, writer_guard;
try {
	for (let dir in dirs) assert(mkdir(root + dir, 0700));
	assert(mkdir(root + state + '/fw4-maintenance', 0700));
	assert(!maintenance.firewall_transaction_clear({ok:false}, root), 'orphan WAL blocks maintenance after a failed observation');
	assert(rmdir(root + state + '/fw4-maintenance'));
	for (let dir in [ '/usr', '/usr/libexec', '/usr/libexec/routepolicy' ]) assert(mkdir(root + dir, 0700));
	const fw_adapter = root + '/usr/libexec/routepolicy/fw4-maintenance';
	assert(writefile(fw_adapter, 'fixture'));
	assert(!maintenance.firewall_transaction_clear(null, root), 'an installed adapter requires a positive observation');
	assert(unlink(fw_adapter));
	for (let dir in [ '/usr/libexec/routepolicy', '/usr/libexec', '/usr' ]) assert(rmdir(root + dir));
	assert(writefile(root + db, database + 'P:sample\nV:1.0-r1\n'));
	assert(writefile(root + init + '/current/phase', 'confirmed\n'));
	assert(writefile(root + declarations + '/phase', 'committed\n'));
	maintenance_request('admin', admin, 'POST', 'sample');
	assert(status == 405 && !reply.ok);
	maintenance_request(null, admin, 'GET', 'sample');
	assert(status == 403 && !reply.ok);
	maintenance_request('admin', admin, 'GET', '../sample');
	assert(status == 400 && !reply.ok);
	maintenance_request('reader', routepolicy_reader, 'GET', 'sample');
	assert(status == 200 && reply.ok && !reply.manager.url && reply.versions.sample == null);
	assert(reply.versions.routepolicy == '0.3.3-r2');
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(status == 200 && reply.ok && reply.versions.sample == '1.0-r1');
	assert(!length(reply.transactions) && reply.native_lock == 'idle', 'missing lock files are idle');
	for (let phase in [ 'unknown', 'off', 'recovery-blocked', 'protected-awaiting-worker', 'pending-off', 'bad-record' ]) {
		firewall_observation = { ok: true, phase };
		maintenance_request('admin', admin, 'GET', 'sample');
		assert('firewall' in reply.transactions, 'unsafe firewall observation blocks native maintenance');
	}
	firewall_observation = {ok:false};
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(!length(reply.transactions), 'a target without the feature can maintain packages');
	assert(mkdir(root + state + '/fw4-maintenance', 0700));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('firewall' in reply.transactions, 'failed read with an orphan WAL blocks native maintenance');
	assert(rmdir(root + state + '/fw4-maintenance'));
	firewall_observation = { ok: true, phase: 'idle' };
	core_unavailable = true;
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('unknown' in reply.transactions, 'missing or timed-out core observation blocks maintenance');
	core_unavailable = false;
	for (let marker in [ '/previous', '/current/phase.new', '/declarations/phase.new' ]) {
		const path = root + init + marker;
		assert(writefile(path, 'pending\n'));
		maintenance_request('admin', admin, 'GET', 'sample');
		assert(length(reply.transactions), 'an interrupted phase transition blocks maintenance');
		assert(unlink(path));
	}
	const wal = root + init + '/current';
	assert(writefile(wal + '/kind', 'exit\n') && writefile(wal + '/phase', 'rolled_back\n'));
	assert(writefile(wal + '/exit-complete', '1\n'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('initialization' in reply.transactions, 'rolled_back precedes completion of exit');
	assert(writefile(wal + '/phase', 'exited\n'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(!length(reply.transactions), 'completed exit is idle');
	const exit_token = 'cccccccccccccccccccccccccccccccc';
	assert(writefile(wal + '/token', exit_token + '\n'));
	assert(writefile(wal + '/retire-active', token + '\n') && writefile(wal + '/retire-source', '-\n'));
	assert(writefile(root + init + '/job-request', 'exit ' + exit_token + ' old-boot 1 1\n'));
	assert(writefile(root + init + '/job-result', exit_token + ' failed\n'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('exit_retirement' in reply.transactions && lstat(root + confirmed), 'a live bound archive survives a read-only status request');
	assert(rmdir(root + confirmed) && mkdir(root + retired, 0700));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('exit_retirement' in reply.transactions && lstat(root + retired), 'a partially retired bound archive still needs cleanup');
	assert(rmdir(root + retired));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(!length(reply.transactions), 'a retained failed job does not block once its archives are gone');
	assert(mkdir(root + confirmed, 0700));
	assert(unlink(wal + '/retire-active') && unlink(wal + '/retire-source') && unlink(wal + '/token'));
	assert(unlink(wal + '/kind') && unlink(wal + '/exit-complete') && writefile(wal + '/phase', 'confirmed\n'));
	assert(!lstat(root + native_lock) && !lstat(root + writer_lock), 'status must never create lock files');
	assert(writefile(root + native_lock, '') == 0);
	assert(writefile(root + writer_lock, '') == 0);
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(!length(reply.transactions) && reply.native_lock == 'idle', 'existing but unlocked file does not imply a held lock');
	assert(writefile(root + db, database + 'P:sample\nV:2.0-r1\n'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(reply.versions.sample == '2.0-r1', 'installed version is freshly read on the next request');
	assert(writefile(root + init + '/current/phase', 'pending\n'));
	package_guard = open(root + native_lock, 'r');
	writer_guard = open(root + writer_lock, 'r');
	assert(package_guard.lock('xn') && writer_guard.lock('xn'), 'fixture must actually hold both exclusive locks');
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(reply.native_lock == 'busy' && 'initialization' in reply.transactions && 'writer' in reply.transactions);
	assert(package_guard.close() && writer_guard.close());
	package_guard = writer_guard = null;
	assert(writefile(root + init + '/current/phase', 'confirmed\n'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(reply.native_lock == 'idle' && !length(reply.transactions), 'closing the writer releases both locks');
	assert(unlink(root + native_lock) && symlink(root + db, root + native_lock));
	assert(unlink(root + writer_lock) && symlink(root + db, root + writer_lock));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(reply.native_lock == 'unknown' && 'unknown' in reply.transactions, 'unexpected lock types are not reported as idle or busy');
	assert(unlink(root + native_lock) && unlink(root + writer_lock));
	assert(writefile(root + init + '/active', token + '\n'));
	assert(writefile(root + confirmed + '/phase', 'confirmed\n'));
	assert(writefile(root + confirmed + '/token', token + '\n'));
	const boot_now = '00000000-0000-0000-0000-000000000001\n';
	const previous_boot = '00000000-0000-0000-0000-000000000002\n';
	assert(writefile(root + boot, boot_now));
	assert(writefile(root + confirmed + '/candidate', 'set\tsmartdns.test.enabled\t1\n'));
	assert(writefile(root + confirmed + '/boot-id', boot_now));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(!length(reply.transactions), 'an active archive with matching ownership is terminal');
	assert(writefile(root + confirmed + '/phase', 'confirmed\n\n'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('unknown' in reply.transactions, 'active phase must match the complete record');
	assert(writefile(root + confirmed + '/phase', 'confirmed\n'));
	const invalid_pending = root + current + '/dns-boot-pending';
	assert(symlink(root + '/absent', invalid_pending));
	maintenance_request('admin', admin, 'GET', 'sample');
	const pending_blocked = 'unknown' in reply.transactions;
	assert(unlink(invalid_pending) && pending_blocked, 'invalid pending markers cannot be treated as absent');
	const archives = root + init + '/confirmed';
	assert(rename(archives, archives + '-saved') && symlink(archives + '-saved', archives));
	maintenance_request('admin', admin, 'GET', 'sample');
	const linked_archive_blocked = 'unknown' in reply.transactions;
	assert(unlink(archives) && rename(archives + '-saved', archives));
	assert(linked_archive_blocked, 'a valid record below a linked archive parent cannot authorize maintenance');
	assert(writefile(root + confirmed + '/boot-id', previous_boot));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('dns_boot' in reply.transactions && !lstat(root + confirmed + '/dns-boot-pending'),
		'older managed DNS waits for startup even before its pending marker is written');
	assert(writefile(root + confirmed + '/dns-boot-ready', boot_now));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(!length(reply.transactions), 'an exact readiness receipt for this boot permits maintenance');
	assert(writefile(root + confirmed + '/dns-boot-pending', '') == 0);
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(length(reply.transactions) == 1 && 'dns' in reply.transactions, 'a valid active archive can have pending DNS verification');
	assert(unlink(root + confirmed + '/dns-boot-pending'));
	assert(writefile(root + confirmed + '/token', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('unknown' in reply.transactions, 'a mismatched archived token blocks maintenance');
	assert(unlink(root + confirmed + '/token') && symlink(root + init + '/active', root + confirmed + '/token'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('unknown' in reply.transactions, 'a linked archived token blocks maintenance even if the contents match');
	assert(unlink(root + init + '/active'));
	assert(symlink(root + confirmed + '/phase', root + declarations + '/init-token'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert('declarations' in reply.transactions, 'a linked declaration token blocks maintenance even in a terminal phase');
	assert(writefile(root + db, database + 'P:sample\nV:2.0-r1\nV:bad\n'));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(reply.versions == null, 'a damaged installation record cannot be reported as installed');
} catch (e) {
	failure = e;
}
package_guard?.close();
writer_guard?.close();
for (let file in files) unlink(root + file);
rmdir(root + retired);
for (let dir in reverse(dirs)) rmdir(root + dir);
rmdir(root);
if (failure) die(failure);
print('LuCI maintenance backend contract passed.\n');
