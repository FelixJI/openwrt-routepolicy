'use strict';

import { error as fs_error, lstat, open, popen, readfile } from 'fs';

const package_manager_path = [ 'admin', 'system', 'package-manager' ];
const package_name_pattern = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,127}$/;

function package_manager(menu, groups, build_url) {
	let node = menu;
	let allowed = 'write' in groups?.['luci-app-routepolicy'] &&
		'write' in groups?.['luci-app-package-manager'];
	for (let segment in package_manager_path) {
		node = node?.children?.[segment];
		if (!node?.satisfied)
			return { state: 'unavailable' };
		for (let group in node.depends?.acl)
			allowed = allowed && ('read' in groups?.[group] || 'write' in groups?.[group]);
	}
	if (node.action?.type != 'view' || node.action.path != 'package-manager')
		return { state: 'unavailable' };
	if (!allowed)
		return { state: 'denied' };
	return { state: 'available', url: build_url(...package_manager_path) };
}

function lock_state(path) {
	const file = lstat(path);
	if (!file)
		return fs_error() == 'No such file or directory' ? 'idle' : 'unknown';
	if (file.type != 'file')
		return 'unknown';
	const handle = open(path, 'r');
	if (!handle)
		return 'unknown';
	// Probe the kernel lock through the file so overlayfs inode translation is irrelevant.
	const acquired = handle.lock('sn');
	const failure = acquired ? null : fs_error();
	if (!handle.close())
		return 'unknown';
	if (acquired)
		return 'idle';
	return failure == 'Resource temporarily unavailable' ? 'busy' : 'unknown';
}

function firewall_transaction_clear(result, root) {
	if (result?.ok === true)
		return result.phase in [ 'idle', 'restored', 'confirmed-on', 'external-active' ];
	// An older pair or image can genuinely lack the feature. Confirm both
	// absences independently; unreadable paths and orphan journals block.
	for (let path in [ '/usr/libexec/routepolicy/fw4-maintenance', '/etc/routepolicy/state/fw4-maintenance' ])
		if (lstat(root + path) || fs_error() != 'No such file or directory') return false;
	return true;
}

function record_phase(path, terminal) {
	const record = lstat(path);
	if (!record)
		return 'absent';
	const phase = path + '/phase';
	if (record.type != 'directory' || lstat(phase)?.type != 'file')
		return 'unknown';
	const value = readfile(phase, 32);
	return value in terminal ? 'terminal' : 'pending';
}

function record_token(path) {
	if (lstat(path)?.type != 'file')
		return null;
	return match(readfile(path, 34), /^([0-9a-f]{32})\n?$/)?.[1];
}

function archive_state(init, pointer) {
	const marker = init + '/' + pointer;
	const active = lstat(marker);
	if (!active)
		return null;
	const token = record_token(marker);
	if (!token)
		return 'unknown';
	const confirmed = init + '/confirmed';
	const directory = lstat(confirmed);
	if (directory && directory.type != 'directory')
		return 'unknown';
	const record = lstat(`${confirmed}/${token}`) ? `${confirmed}/${token}` : `${init}/confirmed-${token}`;
	if (record_phase(record, [ 'confirmed\n' ]) != 'terminal' || record_token(record + '/token') != token)
		return 'unknown';
	const pending = pointer == 'active' && lstat(record + '/dns-boot-pending');
	if (pending && pending.type != 'file')
		return 'unknown';
	return null;
}

function initialization_pending(init) {
	const dir = init + '/current';
	const previous = lstat(init + '/previous');
	if ((previous && previous.type != 'directory') || lstat(dir + '/phase.new'))
		return true;
	const phase = record_phase(dir, [ 'expired\n', 'confirmed\n', 'rolled_back\n', 'exited\n' ]);
	if (phase == 'absent' && previous)
		return true;
	if (phase != 'absent' && phase != 'terminal')
		return true;
	const kind = lstat(dir + '/kind');
	const complete = lstat(dir + '/exit-complete');
	const exited = phase == 'terminal' && readfile(dir + '/phase', 32) == 'exited\n';
	if (!kind)
		return exited || complete != null;
	// rolled_back precedes marker publication, pointer removal and guard shutdown.
	return !exited || kind.type != 'file' || readfile(dir + '/kind', 16) != 'exit\n' ||
		complete?.type != 'file' || readfile(dir + '/exit-complete', 4) != '1\n' ||
		lstat(init + '/active') || lstat(init + '/source') || lstat(init + '/exit-token');
}

function init_maintenance_state() {
	const process = popen('timeout -s KILL 3 /usr/libexec/routepolicy/init-transaction maintenance-status', 'r');
	if (!process)
		return 'unknown';
	const response = process.read(64);
	const code = process.close();
	const result = match(response, /^(clear|dns|dns_boot|exit_retirement|unknown)\n$/);
	return code == 0 && result ? result[1] : 'unknown';
}

function routepolicy_transactions(root, init_state) {
	const state = root + '/etc/routepolicy/state';
	const init = state + '/init-transaction';
	for (let parent in [ root + '/etc/routepolicy', state, init, state + '/smartdns-package' ]) {
		const directory = lstat(parent);
		if (directory && directory.type != 'directory')
			return [ 'unknown' ];
	}

	const issues = [];
	const writer = lock_state(init + '/lock');
	if (writer != 'idle')
		push(issues, writer == 'busy' ? 'writer' : 'unknown');
	for (let legacy in [ 'apply', 'update', 'smartdns-apply', 'import' ]) {
		if (lstat(`${root}/tmp/routepolicy/${legacy}.lock`)) {
			push(issues, 'legacy');
			break;
		}
	}
	if (initialization_pending(init))
		push(issues, 'initialization');
	const declarations = record_phase(init + '/declarations', [ 'committed\n', 'rolled_back\n' ]);
	if (declarations == 'pending' || declarations == 'unknown' || lstat(init + '/declarations/phase.new') ||
	    (declarations == 'terminal' && lstat(init + '/declarations/init-token')?.type == 'link'))
		push(issues, 'declarations');
	if (lstat(state + '/apply-intent'))
		push(issues, 'apply');
	if (lstat(state + '/smartdns-package/current'))
		push(issues, 'smartdns');
	const pending = lstat(init + '/current/dns-boot-pending');
	for (let status in [ archive_state(init, 'active'), archive_state(init, 'source'),
		pending && pending.type != 'file' ? 'unknown' : null, init_state == 'clear' ? null : init_state ]) {
		if (status && !(status in issues)) push(issues, status);
	}
	return issues;
}

function installed_versions(path, packages) {
	const size_limit = 16 * 1024 * 1024;
	const database = lstat(path);
	if (database?.type != 'file' || database.size <= 0 || database.size >= size_limit)
		return null;
	const data = readfile(path, size_limit);
	if (!data || length(data) >= size_limit || !match(data, /(^|\n)P:/))
		return null;
	const versions = {};
	for (let record in split(data, '\n\n')) {
		const names = match(record, /(^|\n)P:([^\n]+)/g);
		const name = names?.[0]?.[2];
		if (!(name in packages))
			continue;
		const values = match(record, /(^|\n)V:([^\n]+)/g);
		const value = values?.[0]?.[2];
		if (length(names) != 1 || length(values) != 1 || name in versions ||
		    !match(value, /^[0-9A-Za-z.+_~-]{1,128}$/))
			return null;
		versions[name] = value;
	}
	return versions;
}

function maintenance_snapshot(root, name, manager, init_state) {
	const transactions = routepolicy_transactions(root, init_state);
	const native_lock = lstat(root + '/tmp/ipkg.lock') ? 'busy' :
		lock_state(root + '/lib/apk/db/lock');
	const native_uci = lstat(root + '/var/run/rpcd/snapshot-files') != null ||
		lstat(root + '/var/run/rpcd/snapshot-delta') != null;
	const packages = [ 'routepolicy', 'luci-app-routepolicy', 'smartdns' ];
	// Only a session already entitled to native package maintenance may look up other packages.
	if (manager.state == 'available' && name)
		push(packages, name);
	const versions = installed_versions(root + '/lib/apk/db/installed', packages);
	return { ok: true, manager, transactions, native_lock, native_uci, versions };
}

return { package_manager, package_name_pattern, init_maintenance_state, maintenance_snapshot, firewall_transaction_clear };
