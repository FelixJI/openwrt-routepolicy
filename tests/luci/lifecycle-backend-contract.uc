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
assert(rpcd.restore_prepare.args.revision == 'String');
for (let bad in [null, '', 'A' + substr(token, 1), token + '\n']) {
	reply = rpcd.restore_prepare.call({ args: { content: 'lan\twan', revision: bad } });
	assert(reply.ok === false && index(reply.message, '重新导入') >= 0, 'an old or malformed web request must fail closed');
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
for (let fixture in [
	['apply', ['read'], token, 403], ['apply', ['write'], token, 200],
	['readback', ['read'], token, 403], ['readback', ['write'], token, 200],
	['readback', ['write'], '-', 400], ['readback', ['write'], 'invalid', 400]
]) {
	const operation = fixture[0], access = fixture[1], supplied = fixture[2], expected = fixture[3];
	let invoked = false;
	status = 200;
	call(controller.fw4_action, controller, {
		ctx: { authsession: 'test-session', authacl: { 'access-group': {
			'luci-app-routepolicy': [ 'write' ], 'luci-app-routepolicy-firewall': access } } },
		http: { formvalue: k => k == 'operation' ? operation : k == 'receipt' ? supplied : null,
			getenv: k => ({SERVER_SOFTWARE:'uhttpd',SERVER_ADDR:'192.0.2.1',REMOTE_ADDR:'192.0.2.2',SERVER_PORT:'443',REMOTE_PORT:'50000'})[k],
			status: code => status = code, header: () => {}, prepare_content: () => {}, write_json: data => reply = data },
		require: () => ({call_core: (cmd, input) => {
			assert(cmd == '/usr/sbin/routepolicyctl web-fw4 --json' && input == join('\t', [ operation, token, '192.0.2.1', '192.0.2.2', '443', '50000' ]));
			invoked = true; return {ok:true};
		}})
	});
	assert(status == expected && invoked == (expected == 200) && reply.ok == invoked);
}

const status_route = menu['admin/services/routepolicy/restore-status'];
assert(status_route.action.function == 'restore_status' && !status_route.action.post &&
	'luci-app-routepolicy' in status_route.depends.acl && 'restore_status' in acl.read.ubus.routepolicy);
for (let fixture in [
	['POST', 'session', 'write', true, 405], ['GET', null, 'read', true, 403],
	['GET', 'session', 'other', true, 403], ['GET', 'session', 'read', false, 403],
	['GET', 'session', 'read', true, 200], ['GET', 'session', 'write', true, 200]
]) {
	let method = fixture[0], session = fixture[1], permission = fixture[2], expected = fixture[4];
	let reads = 0, cached = true;
	status = 200;
	call(controller.restore_status, controller, {
		ctx: { authsession: session, authacl: { 'access-group': { 'luci-app-routepolicy': [permission] } } },
		http: { getenv: key => key == 'REQUEST_METHOD' ? method : null, status: code => status = code,
			header: (key, value) => { if (key == 'Cache-Control' && value == 'no-store') cached = false; },
			prepare_content: () => {}, write_json: data => reply = data },
		ubus: { call: (object, op, args) => {
			assert(object == 'session' && op == 'access' && args.ubus_rpc_session == session &&
				args.scope == 'ubus' && args.object == 'routepolicy' && args.function == 'restore_status');
			return { access: fixture[3] };
		} },
		require: name => {
			assert(name == 'routepolicy.lifecycle');
			return { restore_status: () => { reads++; return { ok: true, candidate_revision: token }; } };
		}
	});
	assert(!cached && status == expected && reads == (expected == 200 ? 1 : 0) && reply.ok == (expected == 200));
}

const declaration_route = menu['admin/services/routepolicy/import-declaration'];
assert(declaration_route?.action.post === true && declaration_route.action.function == 'import_declaration' &&
	'luci-app-routepolicy' in declaration_route.depends.acl, 'missing protected declaration form');
assert('config_import' in acl.write.ubus.routepolicy && !('config_import' in acl.read.ubus.routepolicy));

function import_form(form, session, group, allowed, status, expected) {
	let calls = 0, code = 200, result, cached = true;
	call(controller.import_declaration, controller, {
		ctx: { authsession: session, authacl: { 'access-group': { 'luci-app-routepolicy': [ group ] } } },
		http: { formvalue: () => form, status: n => code = n,
			header: (key, value) => { if (key == 'Cache-Control' && value == 'no-store') cached = false; },
			prepare_content: () => {}, write_json: data => result = data },
		ubus: { call: (object, method, args) => {
			assert(object == 'session' && method == 'access' && args.ubus_rpc_session == session &&
				args.scope == 'ubus' && args.object == 'routepolicy' && args.function == 'config_import');
			return { access: allowed };
		} },
		require: name => {
			assert(name == 'routepolicy.lifecycle');
			return { call_core: (command, content) => {
				assert(command == '/usr/sbin/routepolicyctl web-config-import --json');
				assert(content === expected, 'declaration bytes differ');
				calls++;
				return { ok: true, candidate_pending: true, candidate_revision: token };
			} };
		}
	});
	assert(!cached && code == status && calls == (status == 200 ? 1 : 0), 'wrong declaration status or write count');
	assert(result.ok === (status == 200));
	if (result.ok)
		assert(result.candidate_pending && result.candidate_revision === token);
	else
		assert(result.candidate_blocked === false);
}

function declaration_form(changes) {
	let form = { token, bytes: '8', parts: '2', text0: '"中\\n"', text1: '"tail"' };
	for (let k, v in changes)
		form[k] = v;
	return form;
}
import_form(declaration_form({}), null, 'write', true, 403);
import_form(declaration_form({}), 'session', 'read', true, 403);
import_form(declaration_form({}), 'session', 'write', false, 403);
for (let changes in [
	{ token: '' }, { token: [token] }, { bytes: '7' }, { bytes: '9' }, { bytes: '2097153' },
	{ parts: '1' }, { parts: '02' }, { parts: '129' }, { text1: null }, { text1: '"tail' },
	{ text1: 'false' }, { text1: [ '"tail"' ] }, { text1: '"ab\\u0000c"' }, { command: 'config_export' }
])
	import_form(declaration_form(changes), 'session', 'write', true, 400);
import_form(declaration_form({}), 'session', 'write', true, 200, '中\ntail');
{
	let exact = { token, bytes: '2097152', parts: '128' }, part = 'x', expected = '';
	for (let i = 0; i < 14; i++)
		part += part;
	for (let i = 0; i < 128; i++) {
		exact['text' + i] = '"' + part + '"';
		expected += part;
	}
	import_form(exact, 'session', 'write', true, 200, expected);
	delete exact.text127;
	import_form(exact, 'session', 'write', true, 400);
}

const upload = menu['admin/services/routepolicy/write-list'];
assert(upload.action.post === true && upload.depends.acl[0] == 'luci-app-routepolicy');
assert('write_user_list' in acl.write.ubus.routepolicy && !('write_user_list' in acl.read.ubus.routepolicy));

function upload_list(changes, session, group, allowed, expected, result) {
	let form = { token, list: 'ipv4-policy', original_bytes: '5', bytes: '14', parts: '2', text0: '"#文\\n"', text1: '"8.8.8.8\\r\\n"' };
	for (let key, value in changes)
		form[key] = value;
	let writes = 0, code = 200, response;
	call(controller.write_list, controller, {
		ctx: { authsession: session, authacl: { 'access-group': { 'luci-app-routepolicy': [ group ] } } },
		http: { formvalue: () => form, status: n => code = n,
			header: () => {}, prepare_content: () => {}, write_json: data => response = data },
		ubus: { call: function(object, method, args) {
			assert(args.ubus_rpc_session == 'test-session');
			if (object == 'session') {
				assert(method == 'access' && args.scope == 'ubus' && args.object == 'routepolicy' && args.function == 'write_user_list');
				return { access: allowed };
			}
			assert(allowed && object == 'routepolicy' && method == 'write_user_list');
			assert(args.list == form.list && args.original === "#文\n" && args.draft === "8.8.8.8\r\n" && !('content' in args));
			writes++;
			return result;
		} }
	});
	assert(code == expected && writes == (expected == 200 ? 1 : 0), 'unexpected status or calls: ' + code + '/' + writes);
	if (expected != 200)
		assert(response.ok === false);
	else if (type(result?.ok) != 'bool')
		assert(response?.ok == null);
	else
		assert(response.ok === result.ok && response.message === result.message && response.valid_count === result.valid_count);
}
upload_list({}, null, 'write', true, 403);
upload_list({}, 'test-session', 'read', true, 403);
upload_list({}, 'test-session', 'write', false, 403);
for (let bad in [
	{ original_bytes: null }, { original_bytes: '05' }, { original_bytes: '15' }, { original_bytes: 5 },
	{ list: 'other' }, { list: [ 'ipv4-policy', 'ipv4-policy' ] }, { bytes: '13' }, { bytes: '262145' },
	{ parts: '1' }, { parts: '3' }, { parts: '02' }, { parts: '17' }, { text1: null }, { text2: '""' },
	{ text1: '"8.8.8.8' }, { text1: '1' }, { text1: '""' }, { text0: [ '"#文\\n"', '"#文\\n"' ] },
	{ text0: '"#\\u0000ab\\n"' }, { text0: '"#\\n"' }, { token: [ token, token ] }
])
	upload_list(bad, 'test-session', 'write', true, 400);
for (let result in [ { ok: true, valid_count: 1, message: 'stored' }, { ok: false, message: 'refused' }, null, { ok: 1 } ])
	upload_list({}, 'test-session', 'write', true, 200, result);

const save_route = menu['admin/services/routepolicy/save-smartdns'];
assert(save_route.action.post === true && save_route.action.function == 'save_smartdns' &&
	'luci-app-routepolicy' in save_route.depends.acl);
function save_smartdns(kind, changes, session, group, allowed, expected, result) {
	const method = kind == 'dns' ? 'smartdns_save' : 'write_local_hosts';
	assert(method in acl.write.ubus.routepolicy && !(method in acl.read.ubus.routepolicy));
	let form = { token, kind, revision: token, bytes: '14', parts: '2', text0: '"#文\\n"', text1: '"8.8.8.8\\r\\n"' };
	for (let key, value in changes)
		form[key] = value;
	let writes = 0, code = 200, response;
	call(controller.save_smartdns, controller, {
		ctx: { authsession: session, authacl: { 'access-group': { 'luci-app-routepolicy': [ group ] } } },
		http: { formvalue: () => form, status: n => code = n,
			header: () => {}, prepare_content: () => {}, write_json: data => response = data },
		ubus: { call: function(object, op, args) {
			assert(args.ubus_rpc_session == 'test-session');
			if (object == 'session') {
				assert(op == 'access' && args.scope == 'ubus' && args.object == 'routepolicy' && args.function == method);
				return { access: allowed };
			}
			assert(allowed && object == 'routepolicy' && op == method);
			assert(args.revision === token && args.content === "#文\n8.8.8.8\r\n");
			writes++;
			return result;
		} }
	});
	assert(code == expected && writes == (expected == 200 ? 1 : 0), 'smartdns upload: ' + code + '/' + writes);
	if (expected != 200)
		assert(response.ok === false);
	else if (type(result?.ok) != 'bool')
		assert(response?.ok == null);
	else
		assert(response.ok === result.ok && response.revision === result.revision && response.retry_revision === result.retry_revision);
}
for (let kind in [ 'dns', 'hosts' ]) {
	save_smartdns(kind, {}, null, 'write', true, 403);
	save_smartdns(kind, {}, 'test-session', 'read', true, 403);
	save_smartdns(kind, {}, 'test-session', 'write', false, 403);
	for (let bad in [
		{ kind: 'smartdns_apply' }, { kind: [kind] }, { revision: null }, { revision: 'wrong' }, { revision: token + '\n' },
		{ token: '' }, { token: [token, token] }, { bytes: '13' }, { bytes: '262145' }, { parts: '17' },
		{ text0: '""' }, { text1: '"broken' }, { text0: [ '"#文\\n"' ] }, { text2: '""' }, { content: 'unexpected' }
	])
		save_smartdns(kind, bad, 'test-session', 'write', true, 400);
	for (let result in [ { ok: true, revision: token }, { ok: false, retry_revision: token }, null, { ok: 1 } ])
		save_smartdns(kind, {}, 'test-session', 'write', true, 200, result);
}

const release_route = menu['admin/services/routepolicy/release-action'];
assert(release_route.action.post === true && 'luci-app-routepolicy-upgrade' in release_route.depends.acl);
for (let fixture in [
	['check', 'read', null, 403], ['check', 'write', null, 200],
	['install', 'write', '1.2.3-r1', 200], ['install', 'write', '../other', 400],
	['install', 'read', '1.2.3-r1', 403], ['other', 'write', null, 400]
]) {
	const operation = fixture[0], permission = fixture[1], version = fixture[2], expected = fixture[3];
	status = 200;
	let invoked = false;
	call(controller.release_action, controller, {
		ctx: { authsession: 'test-session', authacl: { 'access-group': {
			'luci-app-routepolicy': ['write'], 'luci-app-routepolicy-upgrade': [permission] } } },
		http: { formvalue: k => k == 'operation' ? operation : version, status: code => status = code,
			header: () => {}, prepare_content: () => {}, write_json: data => reply = data },
		require: () => ({ init_maintenance_state: () => null,
			maintenance_snapshot: () => ({ transactions: [], native_lock: 'idle', native_uci: false }),
			firewall_transaction_clear: fw => fw.ok,
			call_core: (cmd, input) => {
				if (cmd == '/usr/sbin/routepolicyctl web-fw4 --json') return { ok: true };
				assert(cmd == '/usr/sbin/routepolicyctl web-release --json');
				assert(input == (operation == 'check' ? 'check' : 'install 1.2.3-r1'));
				invoked = true; return { ok: true };
			} })
	});
	assert(status == expected && invoked == (expected == 200) && reply.ok == invoked);
}

const adapter = loadfile(tree + 'ucode/routepolicy/lifecycle.uc', { raw_mode: true })();
const command = 'ROUTEPOLICY_LIBEXEC=./routepolicy/files/usr/libexec/routepolicy ./routepolicy/files/usr/sbin/routepolicyctl web-init-preview --json';
const held = [];
for (let i = 0; i < 12; i++) push(held, mkstemp());
{
	// Exercise the real anonymous files without depending on a system installation.
	// The child echoes a synthetic review through the reply descriptor.
	const probe = mkstemp();
	const source = readfile(tree + 'ucode/routepolicy/lifecycle.uc');
	const review = mkstemp();
	const echo = replace(source, "popen(command, 'w')",
		"popen('read -r src dst; cat /proc/self/fd/$src > /proc/self/fd/$dst', 'w')");
	const fixture = replace(echo, '/usr/sbin/routepolicyctl restore-status --json',
		'cat /proc/self/fd/' + review.fileno());
	assert(echo != source && fixture != echo);
	assert(probe.write(fixture) == length(fixture) && probe.seek(0));
	const bridge = loadfile('/proc/self/fd/' + probe.fileno(), { raw_mode: true })();
	probe.close();

	let middle = 'smartdns."escaped"\\name\n';
	for (let i = 0; i < 14; i++)
		middle += middle;
	const fields = 'smartdns.first\n' + middle + 'smartdns.last';
	const large = sprintf('%J', { ok: true, operation: 'restore-status', candidate_revision: token,
		candidate_counts: { domain_policy: 1 }, unportable_fields: fields });
	assert(length(large) > 262144);
	reply = bridge.call_core('/usr/sbin/routepolicyctl web-config-import --json', large);
	assert(reply.ok && reply.candidate_revision === token && reply.candidate_counts.domain_policy === 1 &&
		reply.unportable_fields === fields, 'a complete import review can exceed 256 KiB');
	reply = bridge.call_core(command, large);
	assert(!reply.ok && reply.receipt_unknown, 'unrelated operations keep the existing response limit');
	assert(review.write(large) == length(large) && review.seek(0));
	reply = bridge.restore_status();
	assert(reply.ok && reply.candidate_revision === token && reply.unportable_fields === fields,
		'status reread must retain the same complete review through a real pipe');
	assert(review.seek(0) && review.write('!') == 1 && review.seek(0));
	assert(bridge.restore_status().ok === false, 'a damaged read cannot be used for confirmation');
	review.close();
}
// An interrupted child may have saved the candidate before losing its reply.
reply = adapter.call_core('read -r fds; exit 1', 'input');
assert(reply.ok === false && reply.receipt_unknown === true);
reply = adapter.call_core(command, 'invalid');
const init_fields_error = '初始化请求需要 13 或 14 个非空白名单字段';
assert(reply.ok === false && reply.error == init_fields_error,
	'core validation must return structured data through independent anonymous descriptors');
const legacy_init = join('\t', [ 'lan', 'wan', 'policy', '-', '-', '-', '-', '-', '-', '-', '-', '-', '-' ]);
for (let input in [ legacy_init, legacy_init + '\t192.0.2.1' ]) {
	reply = adapter.call_core(command, input);
	assert(reply.operation == 'init-preview' && reply.error != '初始化参数非法',
		'legacy and gateway-bearing requests must reach the real initialization preview');
}
for (let suffix in [ '\t', '\t192.0.2.1\textra', '\t192.0.2.1;false' ]) {
	reply = adapter.call_core(command, legacy_init + suffix);
	assert(reply.ok === false && reply.error == init_fields_error,
		'empty, excess and non-whitelisted gateway fields must fail at the bridge');
}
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
const asu_view = { satisfied: true, action: { type: 'view', path: 'attendedsysupgrade/overview' } };
const asu_node = { satisfied: true, action: { type: 'firstchild' }, children: { overview: asu_view },
	depends: { acl: [ 'luci-app-attendedsysupgrade' ] } };
const flash_node = { satisfied: true, action: { type: 'view', path: 'system/flash' },
	depends: { acl: [ 'luci-mod-system-flash' ] } };
const system_node = { satisfied: true, children: { 'package-manager': native_node, attendedsysupgrade: asu_node, flash: flash_node } };
const native_menu = { children: { admin: { satisfied: true, children: { system: system_node } } } };
const build_url = (...segments) => '/gateway/router/' + join('/', segments);
const admin = { 'luci-app-routepolicy': ['read', 'write'], 'luci-app-package-manager': ['read', 'write'],
	'luci-app-attendedsysupgrade': ['read', 'write'], 'luci-mod-system-flash': ['read', 'write'] };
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
const firmware_release = '/etc/openwrt_release';
const firmware_hook = '/lib/upgrade/routepolicy.sh';
const firmware_helper = '/usr/libexec/routepolicy/firmware-backup';
const fw_runtime_lock = init + '/fw4-runtime.lock';
const fw_wal = state + '/fw4-maintenance';
const fw_preview = '/tmp/routepolicy/fw4-preview';
const release_dir = '/var/run/routepolicy-release';
const dirs = [ '/var', '/var/run', release_dir, '/tmp', '/tmp/routepolicy', '/lib', '/lib/apk', '/lib/apk/db', '/etc', '/etc/routepolicy', state, init,
	current, init + '/confirmed', confirmed, declarations, '/proc', '/proc/sys', '/proc/sys/kernel', '/proc/sys/kernel/random',
	'/lib/upgrade', '/usr', '/usr/libexec', '/usr/libexec/routepolicy' ];
const files = [ release_dir + '/lock', release_dir + '/status', db, native_lock, writer_lock, current + '/phase', init + '/active', boot,
	confirmed + '/phase', confirmed + '/token', confirmed + '/boot-id', confirmed + '/candidate',
	confirmed + '/dns-boot-pending', confirmed + '/dns-boot-ready',
	declarations + '/phase', declarations + '/init-token', current + '/kind', current + '/exit-complete',
	current + '/token', current + '/retire-active', current + '/retire-source', init + '/job-request', init + '/job-result',
	firmware_release, firmware_hook, firmware_helper, fw_runtime_lock, fw_preview, '/proc/uptime' ];
for (let field in ['phase', 'boot', 'deadline', 'receipt', 'local', 'peer', 'port', 'decision-' + token])
	push(files, fw_wal + '/' + field);

function check_fw4_receipt(key, expected, peer) {
	const fixed = "ROUTEPOLICY_ROOT='" + root + "' ROUTEPOLICY_LIBEXEC=./routepolicy/files/usr/libexec/routepolicy " +
		'./routepolicy/files/usr/sbin/routepolicyctl web-fw4 --json';
	const result = adapter.call_core(fixed, join('\t', ['readback', key, '192.0.2.1', peer || '192.0.2.2', '443', '50000']));
	assert(result.ok === true && result.receipt_state == expected && !('token' in result) && !('receipt' in result),
		'core must return only the submitted receipt verdict: expected ' + expected + ', got ' + result.receipt_state);
}
const database = 'P:routepolicy\nV:0.3.3-r2\n\nP:luci-app-routepolicy\nV:0.3.3-r2\n\nP:smartdns\nV:47.1-r1\n\n';
const release_data = "DISTRIB_ID='OpenWrt'\nDISTRIB_RELEASE='25.12.0'\nDISTRIB_REVISION='r1-example'\n" +
	"DISTRIB_TARGET='x86/64'\nDISTRIB_ARCH='x86_64'\nDISTRIB_DESCRIPTION='OpenWrt 25.12.0 r1-example'\n";
let core_unavailable = false;
let firewall_observation = { ok: true, phase: 'idle' };
let asu_upload_access = true;
let asu_file_access = true;
let asu_server_url = 'HTTPS://private-asu.example.invalid./images';
let asu_queries = [];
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
		ubus: { call: function(object, method, args) {
			assert(args.ubus_rpc_session == session, 'firmware capability uses the current LuCI session');
			if (object == 'session') {
				assert(method == 'access' && args.function == 'write');
				push(asu_queries, args.scope);
				if (args.scope == 'cgi-io' && args.object == 'upload')
					return { access: asu_upload_access };
				assert(args.scope == 'file' && args.object == '/tmp/firmware.bin');
				return { access: asu_file_access };
			}
			assert(object == 'uci' && method == 'get' && args.config == 'attendedsysupgrade' &&
				args.section == '@server[0]' && args.option == 'url', 'no firmware write or remote lookup');
			push(asu_queries, 'service');
			return { value: asu_server_url };
		} },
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
			}, firmware_snapshot: (prefix, menu, groups, build_url, bus, sid) => {
				assert(prefix == '', 'firmware data uses fixed local paths');
				return maintenance.firmware_snapshot(root, menu, groups, build_url, bus, sid);
			}, maintenance_snapshot: (prefix, name, manager, init_state) => {
				assert(prefix == '', 'browser parameters cannot change any filesystem path');
				return maintenance.maintenance_snapshot(root, name, manager, init_state);
			} };
		}
	});
}

let failure, package_guard, writer_guard, fw_guard;
try {
	for (let dir in dirs) assert(mkdir(root + dir, 0700));
	const release_state = () => maintenance.maintenance_snapshot(root, null, {}, 'clear').release;
	assert(release_state().phase == 'idle');
	assert(writefile(root + release_dir + '/status', 'installing 1.2.3-r1'));
	const guard = open(root + release_dir + '/lock', 'w');
	assert(guard.lock('xn') && release_state().busy && release_state().phase == 'installing');
	assert(guard.close() && release_state().phase == 'interrupted');
	assert(writefile(root + release_dir + '/status', 'complete 1.2.3-r1'));
	assert(release_state().phase == 'complete' && release_state().version == '1.2.3-r1');
	const fixture_boot = '00000000-0000-0000-0000-000000000049';
	const foreign = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
	check_fw4_receipt(token, 'mismatch');
	assert(!lstat(root + fw_runtime_lock), 'a readback never creates the transaction lock');
	assert(writefile(root + fw_runtime_lock, '') == 0);
	assert(writefile(root + boot, fixture_boot + '\n') && writefile(root + '/proc/uptime', '100.25 10.25\n'));
	assert(writefile(root + fw_preview, join('\n', [token, fixture_boot, '150', '192.0.2.1', '192.0.2.2', '443', 'active', '3', ''])));
	check_fw4_receipt(token, 'preview');
	check_fw4_receipt(foreign, 'mismatch');
	check_fw4_receipt(token, 'unknown', '192.0.2.3');
	assert(writefile(root + '/proc/uptime', '150.00 10.25\n'));
	check_fw4_receipt(token, 'expired');
	assert(unlink(root + fw_preview));
	assert(mkdir(root + fw_wal, 0700));
	assert(!maintenance.firewall_transaction_clear({ok:false}, root), 'orphan WAL blocks maintenance after a failed observation');
	check_fw4_receipt(token, 'unknown');
	for (let field, value in { receipt: token, boot: fixture_boot, deadline: '230',
		local: '192.0.2.1', peer: '192.0.2.2', port: '443' })
		assert(writefile(root + fw_wal + '/' + field, value + '\n'));
	for (let phase in ['intent-off', 'intent-on', 'pending-off', 'pending-on']) {
		assert(writefile(root + fw_wal + '/phase', phase + '\n'));
		check_fw4_receipt(token, phase);
		check_fw4_receipt(foreign, 'mismatch');
	}
	check_fw4_receipt(token, 'unknown', '192.0.2.3');
	fw_guard = open(root + fw_runtime_lock, 'r');
	assert(fw_guard.lock('xn'));
	check_fw4_receipt(token, 'unknown');
	assert(fw_guard.close());
	fw_guard = null;
	assert(writefile(root + '/proc/uptime', '219.99 10.25\n'));
	check_fw4_receipt(token, 'pending-on');
	assert(writefile(root + '/proc/uptime', '220.00 10.25\n'));
	check_fw4_receipt(token, 'expired');
	assert(writefile(root + '/proc/uptime', '219.99 10.25\n'));
	assert(symlink('recover', root + fw_wal + '/decision-' + token));
	check_fw4_receipt(token, 'ended');
	assert(unlink(root + fw_wal + '/decision-' + token));
	assert(symlink('confirmed-on', root + fw_wal + '/decision-' + token));
	check_fw4_receipt(token, 'ended');
	for (let file in files) if (index(file, fw_wal + '/') == 0) assert(unlink(root + file));
	assert(rmdir(root + fw_wal));
	const fw_adapter = root + '/usr/libexec/routepolicy/fw4-maintenance';
	assert(writefile(fw_adapter, 'fixture'));
	assert(!maintenance.firewall_transaction_clear(null, root), 'an installed adapter requires a positive observation');
	assert(unlink(fw_adapter));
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
	assert(reply.firmware.asu.state == 'denied' && reply.firmware.flash.state == 'denied' &&
		!reply.firmware.asu.url && !reply.firmware.flash.url && !('server' in reply.firmware.asu));
	assert(reply.firmware.release == null && !reply.firmware.backup_hook);
	assert(writefile(root + firmware_release, release_data));
	assert(writefile(root + firmware_hook, '') == 0 && writefile(root + firmware_helper, '') == 0);
	const native_reader = { ...admin, 'luci-app-attendedsysupgrade': ['read'], 'luci-mod-system-flash': ['read'] };
	maintenance_request('native-reader', native_reader, 'GET', null);
	assert(reply.firmware.asu.state == 'denied' && reply.firmware.flash.state == 'denied' && reply.firmware.release.supported);
	assert(!length(asu_queries), 'the native write group is still required before asking rpcd');
	maintenance_request('delegated-writer', admin, 'GET', null);
	assert(reply.firmware.release.version == '25.12.0' && reply.firmware.release.target == 'x86/64' && reply.firmware.backup_hook);
	assert(reply.firmware.asu.url == '/gateway/router/admin/system/attendedsysupgrade/overview',
		'rpcd resolves exact or wildcard grants without matching ACL globs in RoutePolicy');
	assert(reply.firmware.asu.server == asu_server_url, 'an authorized session receives the configured URL without changing its spelling');
	assert(reply.firmware.flash.url == '/gateway/router/admin/system/flash');
	assert(join(',', asu_queries) == 'cgi-io,file,service');
	asu_upload_access = false;
	asu_queries = [];
	maintenance_request('no-upload', admin, 'GET', null);
	assert(reply.firmware.asu.state == 'denied' && !reply.firmware.asu.url && !('server' in reply.firmware.asu) &&
		reply.firmware.flash.state == 'available');
	assert(join(',', asu_queries) == 'cgi-io');
	asu_upload_access = true;
	asu_file_access = false;
	asu_queries = [];
	maintenance_request('no-firmware-file', admin, 'GET', null);
	assert(reply.firmware.asu.state == 'denied' && !reply.firmware.asu.url && !('server' in reply.firmware.asu));
	assert(join(',', asu_queries) == 'cgi-io,file');
	asu_file_access = true;
	for (let service in [ null, [], '', 'https://', 'https://  ', '/relative', 'file:///tmp/asu' ]) {
		asu_server_url = service;
		maintenance_request('configured-writer', admin, 'GET', null);
		assert(reply.firmware.asu.state == 'unavailable' && reply.firmware.asu.reason == 'service' &&
			!reply.firmware.asu.url && !('server' in reply.firmware.asu));
		assert(reply.firmware.flash.state == 'available');
	}
	for (let address in [ 'http://[::1]:8080/asu', 'https://[::1::2]' ]) {
		asu_server_url = address;
		maintenance_request('configured-writer', admin, 'GET', null);
		assert(reply.firmware.asu.server == address, 'the browser classifies the exact configured HTTP(S) URL');
	}
	asu_view.satisfied = false;
	flash_node.action = { type: 'alias', path: 'admin/system/other' };
	maintenance_request('admin', admin, 'GET', null);
	assert(reply.firmware.asu.state == 'unavailable' && reply.firmware.flash.state == 'unavailable');
	asu_view.satisfied = true;
	flash_node.action = { type: 'view', path: 'system/flash' };
	asu_view.depends = { acl: ['required-extra-permission'] };
	maintenance_request('admin', admin, 'GET', null);
	assert(reply.firmware.asu.state == 'denied' && reply.firmware.flash.state == 'available');
	delete asu_view.depends;
	for (let pair in [ ['25.12.0', '24.10.6'], ['25.12.0', '25.12.0-rc1'], ['x86/64', 'x86/generic'], ['x86_64', 'aarch64_generic'] ]) {
		assert(writefile(root + firmware_release, replace(release_data, pair[0], pair[1])));
		maintenance_request('admin', admin, 'GET', null);
		assert(reply.firmware.release?.supported === false);
	}
	assert(writefile(root + firmware_release, release_data + "DISTRIB_RELEASE='25.12.1'\n"));
	maintenance_request('admin', admin, 'GET', null);
	assert(reply.firmware.release == null, 'ambiguous installer target is unknown');
	assert(writefile(root + firmware_release, replace(release_data, '25.12.0', '25.12.1')));
	maintenance_request('admin', admin, 'GET', 'sample');
	assert(status == 200 && reply.ok && reply.versions.sample == '1.0-r1');
	assert(reply.firmware.release.version == '25.12.1', 'read the currently installed firmware on every status request');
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
fw_guard?.close();
for (let file in files) unlink(root + file);
rmdir(root + fw_wal);
rmdir(root + retired);
for (let dir in reverse(dirs)) rmdir(root + dir);
rmdir(root);
if (failure) die(failure);
print('LuCI maintenance backend contract passed.\n');
