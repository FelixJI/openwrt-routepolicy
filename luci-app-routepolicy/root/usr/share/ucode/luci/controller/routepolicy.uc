'use strict';

// All fields belong to one CSRF-protected request. Never accumulate a partial list.
function form_content(form, metadata, max_bytes) {
	const limit = max_bytes ?? 262144;
	if (type(form.token) != 'string' || !length(form.token) ||
	    type(form.parts) != 'string' || !match(form.parts, /^[1-9][0-9]{0,2}$/) || +form.parts > limit / 16384 ||
	    type(form.bytes) != 'string' || !match(form.bytes, /^[1-9][0-9]{0,6}$/) || +form.bytes > limit ||
	    length(keys(form)) != +form.parts + metadata)
		return null;
	let content = '';
	for (let i = 0; i < +form.parts; i++) {
		let part = form['text' + i];
		if (type(part) != 'string' || length(part) > 98306)
			return null;
		try {
			part = json(part);
		}
		catch {
			return null;
		}
		if (type(part) != 'string' || !length(part) || index(part, chr(0)) >= 0 ||
		    length(content) + length(part) > +form.bytes)
			return null;
		content += part;
	}
	return length(content) == +form.bytes ? content : null;
}

function has_method(ctx, ubus, method) {
	return ctx.authsession && ubus.call('session', 'access', {
		ubus_rpc_session: ctx.authsession, scope: 'ubus', object: 'routepolicy', function: method
	})?.access === true;
}

function can_write(ctx, ubus, method) {
	return 'write' in ctx.authacl?.['access-group']?.['luci-app-routepolicy'] && has_method(ctx, ubus, method);
}

function restore_status() {
	const group = ctx.authacl?.['access-group']?.['luci-app-routepolicy'];
	let reply;
	if (http.getenv('REQUEST_METHOD') != 'GET') {
		http.status(405, 'Method Not Allowed');
		http.header('Allow', 'GET');
		reply = { ok: false, error: '声明状态仅支持读取' };
	}
	else if (!('read' in group || 'write' in group) || !has_method(ctx, ubus, 'restore_status')) {
		http.status(403, 'Forbidden');
		reply = { ok: false, error: '需要声明状态读取权限' };
	}
	else {
		reply = require('routepolicy.lifecycle').restore_status();
	}
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

function import_declaration() {
	let reply;
	if (!can_write(ctx, ubus, 'config_import')) {
		http.status(403, 'Forbidden');
		reply = { ok: false, candidate_blocked: false, error: '需要声明导入权限' };
	}
	else {
		const content = form_content(http.formvalue(), 3, 2097152);
		if (content == null) {
			http.status(400, 'Bad Request');
			reply = { ok: false, candidate_blocked: false, error: '未收到完整的声明，未提交导入' };
		}
		else {
			// The declaration may exceed the ubus message limit. Use the
			// same private descriptors and fixed operation as config_import.
			reply = require('routepolicy.lifecycle').call_core(
				'/usr/sbin/routepolicyctl web-config-import --json', content);
		}
	}
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

function save_smartdns() {
	const form = http.formvalue();
	const method = form.kind === 'dns' ? 'smartdns_save' : form.kind === 'hosts' ? 'write_local_hosts' : null;
	let reply;
	if (!method) {
		http.status(400, 'Bad Request');
		reply = { ok: false, error: '未知的 SmartDNS 候选类型' };
	}
	else if (!can_write(ctx, ubus, method)) {
		http.status(403, 'Forbidden');
		reply = { ok: false, error: '需要对应的 SmartDNS 候选写权限' };
	}
	else {
		const content = form_content(form, 5);
		if (content == null || type(form.revision) != 'string' || length(form.revision) != 32 ||
		    !match(form.revision, /^[0-9a-f]{32}$/)) {
			http.status(400, 'Bad Request');
			reply = { ok: false, error: 'SmartDNS 候选正文或修订不完整，未提交保存' };
		}
		else {
			reply = ubus.call('routepolicy', method, {
				ubus_rpc_session: ctx.authsession, content, revision: form.revision
			});
			if (type(reply?.ok) != 'bool')
				reply = { error: '未收到候选保存回执' };
		}
	}
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

function write_list() {
	let reply;
	if (!can_write(ctx, ubus, 'write_user_list')) {
		http.status(403, 'Forbidden');
		reply = { ok: false, error: '需要人工规则写权限' };
	}
	else {
		const form = http.formvalue();
		const split = form.original_bytes;
		const content = type(form.list) == 'string' &&
			form.list in [ 'ipv4-policy', 'ipv4-default', 'domain-policy', 'domain-default' ] &&
			type(split) == 'string' && match(split, /^(0|[1-9][0-9]{0,5})$/) && +split <= 262144
			? form_content(form, 5, 524288) : null;
		if (content == null || +split > length(content) || length(content) - +split > 262144) {
			http.status(400, 'Bad Request');
			reply = { ok: false, error: '缺少完整的编辑原文或草稿，未提交到写入服务' };
		}
		else {
			reply = ubus.call('routepolicy', 'write_user_list', {
				ubus_rpc_session: ctx.authsession, list: form.list,
				original: substr(content, 0, +split), draft: substr(content, +split)
			});
			if (type(reply?.ok) != 'bool')
				reply = { error: '未收到写入服务的完整回执' };
			else
				delete reply.valid;
		}
	}
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

function release_action() {
	const groups = ctx.authacl?.['access-group'];
	const action = http.formvalue('operation'), version = http.formvalue('version');
	let reply = { ok: false };
	if (!ctx.authsession || !('write' in groups?.['luci-app-routepolicy']) ||
	    !('write' in groups?.['luci-app-routepolicy-upgrade']))
		http.status(403, 'Forbidden');
	else if (!(action === 'check' && version == null ||
	           action === 'install' && type(version) == 'string' && length(version) <= 54 &&
	           match(version, /^[0-9]+\.[0-9]+\.[0-9]+-r[0-9]+$/)))
		http.status(400, 'Bad Request');
	else {
		const maintenance = require('routepolicy.maintenance');
		const lifecycle = require('routepolicy.lifecycle');
		if (action == 'install') {
			const state = maintenance.maintenance_snapshot('', null, {}, maintenance.init_maintenance_state());
			const fw = lifecycle.call_core('/usr/sbin/routepolicyctl web-fw4 --json', 'status\t-\t-\t-\t-\t-');
			if (length(state.transactions) || state.native_uci || state.native_lock != 'idle' ||
			    !maintenance.firewall_transaction_clear(fw, ''))
				reply.error = '维护事务或软件包锁尚未解除';
		}
		if (!reply.error)
			reply = lifecycle.call_core('/usr/sbin/routepolicyctl web-release --json',
				action == 'check' ? 'check' : 'install ' + version);
	}
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

function fw4_action() {
	const groups = ctx.authacl?.['access-group'];
	let reply;
	if (!ctx.authsession || !('write' in groups?.['luci-app-routepolicy']) ||
	    !('write' in groups?.['luci-app-routepolicy-firewall'])) {
		http.status(403, 'Forbidden');
		reply = { ok: false, error: '需要专用系统防火墙维护写权限' };
	}
	else {
		const action = http.formvalue('operation'), token = http.formvalue('receipt') ?? '-';
		const addr = http.getenv('SERVER_ADDR'), peer = http.getenv('REMOTE_ADDR');
		const port = http.getenv('SERVER_PORT'), remote = http.getenv('REMOTE_PORT');
		const ip = /^([0-9]{1,3}\.){3}[0-9]{1,3}$/;
		if (!(action in [ 'preview', 'apply', 'confirm', 'readback' ]) ||
		    !(token == '-' || type(token) == 'string' && match(token, /^[0-9a-f]{32}$/)) ||
		    (action == 'readback' && token == '-') ||
		    http.getenv('SERVER_SOFTWARE') != 'uhttpd' || !match(addr ?? '', ip) || !match(peer ?? '', ip) ||
		    !match('' + (port ?? ''), /^[0-9]{1,5}$/) || !match('' + (remote ?? ''), /^[0-9]{1,5}$/)) {
			http.status(400, 'Bad Request');
			reply = { ok: false, error: '请通过 IPv4 直连设备的管理入口' };
		}
		else
			reply = require('routepolicy.lifecycle').call_core('/usr/sbin/routepolicyctl web-fw4 --json',
				join('\t', [ action, token, addr, peer, port, remote ]));
	}
	http.header('Connection', 'close');
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

function confirm() {
	const group = ctx.authacl?.['access-group']?.['luci-app-routepolicy'];
	let reply;
	if (!ctx.authsession || !group || !('write' in group)) {
		http.status(403, 'Forbidden');
		reply = { ok: false, error: '确认需要已登录且具有 RoutePolicy 写权限的会话' };
	}
	else {
		const token = http.formvalue('transaction_token');
		/* uhttpd derives this value from getsockname() on the accepted socket. */
		const address = http.getenv('SERVER_ADDR');
		if (type(token) != 'string' || !match(token, /^[0-9a-f]{32}$/) ||
		    http.getenv('SERVER_SOFTWARE') != 'uhttpd' || type(address) != 'string' ||
		    !match(address, /^([0-9]{1,3}\.){3}[0-9]{1,3}$/)) {
			http.status(400, 'Bad Request');
			reply = { ok: false, error: '请从候选管理 IPv4 地址直接打开 LuCI 后确认' };
		}
		else {
			reply = require('routepolicy.lifecycle').call_core(
				'/usr/sbin/routepolicyctl web-init-confirm --json', `${token}\t${address}`);
		}
	}
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

function maintenance_status() {
	const groups = ctx.authacl?.['access-group'];
	const group = groups?.['luci-app-routepolicy'];
	let reply;
	if (http.getenv('REQUEST_METHOD') != 'GET') {
		http.status(405, 'Method Not Allowed');
		http.header('Allow', 'GET');
		reply = { ok: false, error: '维护状态仅支持读取' };
	}
	else if (!ctx.authsession || !('read' in group || 'write' in group)) {
		http.status(403, 'Forbidden');
		reply = { ok: false, error: '读取维护状态需要登录并具有 RoutePolicy 权限' };
	}
	else {
		const maintenance = require('routepolicy.maintenance');
		const name = http.formvalue('package');
		if (name != null && (type(name) != 'string' || !match(name, maintenance.package_name_pattern))) {
			http.status(400, 'Bad Request');
			reply = { ok: false, error: '请输入有效的软件包名称' };
		}
		else {
			const menu = dispatcher.menu_json();
			const manager = maintenance.package_manager(menu, groups, dispatcher.build_url);
			reply = maintenance.maintenance_snapshot('', name, manager, maintenance.init_maintenance_state());
			reply.firewall = require('routepolicy.lifecycle').call_core('/usr/sbin/routepolicyctl web-fw4 --json',
				join('\t', [ 'status', '-', http.getenv('SERVER_ADDR') ?? '-', http.getenv('REMOTE_ADDR') ?? '-',
					http.getenv('SERVER_PORT') ?? '-', http.getenv('REMOTE_PORT') ?? '-' ]));
			if (!maintenance.firewall_transaction_clear(reply.firewall, ''))
				push(reply.transactions, 'firewall');
			reply.firewall_write = 'write' in group && 'write' in groups?.['luci-app-routepolicy-firewall'];
			reply.release_write = 'write' in group && 'write' in groups?.['luci-app-routepolicy-upgrade'];
			reply.firmware = maintenance.firmware_snapshot('', menu, groups, dispatcher.build_url, ubus, ctx.authsession);
		}
	}
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

return { confirm, maintenance_status, fw4_action, release_action, write_list, save_smartdns, import_declaration, restore_status };
