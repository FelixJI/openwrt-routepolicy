'use strict';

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
			reply.firmware = maintenance.firmware_snapshot('', menu, groups, dispatcher.build_url, ubus, ctx.authsession);
		}
	}
	http.header('Cache-Control', 'no-store');
	http.prepare_content('application/json');
	http.write_json(reply);
}

return { confirm, maintenance_status };
