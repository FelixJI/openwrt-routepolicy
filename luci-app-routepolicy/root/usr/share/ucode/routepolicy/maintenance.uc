'use strict';

import { lstat, readfile } from 'fs';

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

function lock_state(paths, locks) {
	if (locks == null || length(locks) >= 262144)
		return 'unknown';
	const identities = {};
	for (let path in paths) {
		const file = lstat(path);
		if (file && file.type != 'file')
			return 'unknown';
		if (file)
			identities[sprintf('%02x:%02x:%d', file.dev.major, file.dev.minor, file.inode)] = true;
	}
	for (let row in split(locks, '\n')) {
		const fields = match(row, /^\d+:\s+FLOCK\s+ADVISORY\s+\w+\s+-?\d+\s+(\S+)/);
		if (fields && fields[1] in identities)
			return 'busy';
	}
	return 'idle';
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

function active_dns_state(init) {
	const marker = init + '/active';
	const active = lstat(marker);
	if (!active)
		return null;
	const token = active.type == 'file' && match(readfile(marker, 34), /^([0-9a-f]{32})\n$/)?.[1];
	if (!token)
		return 'unknown';
	const confirmed = init + '/confirmed';
	const directory = lstat(confirmed);
	if (directory && directory.type != 'directory')
		return 'unknown';
	const record = lstat(`${confirmed}/${token}`) ? `${confirmed}/${token}` : `${init}/confirmed-${token}`;
	if (record_phase(record, [ 'confirmed\n' ]) != 'terminal')
		return 'unknown';
	return lstat(record + '/dns-boot-pending') ? 'dns' : null;
}

function routepolicy_transactions(root, locks) {
	const state = root + '/etc/routepolicy/state';
	const init = state + '/init-transaction';
	for (let parent in [ root + '/etc/routepolicy', state, init, state + '/smartdns-package' ]) {
		const directory = lstat(parent);
		if (directory && directory.type != 'directory')
			return [ 'unknown' ];
	}

	const issues = [];
	const writer = lock_state([ init + '/lock' ], locks);
	if (writer != 'idle')
		push(issues, writer == 'busy' ? 'writer' : 'unknown');
	for (let legacy in [ 'apply', 'update', 'smartdns-apply', 'import' ]) {
		if (lstat(`${root}/tmp/routepolicy/${legacy}.lock`)) {
			push(issues, 'legacy');
			break;
		}
	}
	const current = record_phase(init + '/current', [ 'expired\n', 'confirmed\n', 'rolled_back\n', 'exited\n' ]);
	if (current == 'pending' || current == 'unknown' ||
	    (current == 'absent' && lstat(init + '/previous')))
		push(issues, 'initialization');
	const declarations = record_phase(init + '/declarations', [ 'committed\n', 'rolled_back\n' ]);
	if (declarations == 'pending' || declarations == 'unknown')
		push(issues, 'declarations');
	if (lstat(state + '/apply-intent'))
		push(issues, 'apply');
	if (lstat(state + '/smartdns-package/current'))
		push(issues, 'smartdns');
	const active_dns = active_dns_state(init);
	const dns = active_dns ?? (current != 'unknown' && lstat(init + '/current/dns-boot-pending') ? 'dns' : null);
	if (dns && !(dns in issues))
		push(issues, dns);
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

function maintenance_snapshot(root, name, manager) {
	const locks = readfile(root + '/proc/locks', 262144);
	const transactions = routepolicy_transactions(root, locks);
	const native_lock = lstat(root + '/tmp/ipkg.lock') ? 'busy' :
		lock_state([ root + '/lib/apk/db/lock' ], locks);
	const native_uci = lstat(root + '/var/run/rpcd/snapshot-files') != null ||
		lstat(root + '/var/run/rpcd/snapshot-delta') != null;
	const packages = [ 'routepolicy', 'luci-app-routepolicy', 'smartdns' ];
	// Only a session already entitled to native package maintenance may look up other packages.
	if (manager.state == 'available' && name)
		push(packages, name);
	const versions = installed_versions(root + '/lib/apk/db/installed', packages);
	return { ok: true, manager, transactions, native_lock, native_uci, versions };
}

return { package_manager, package_name_pattern, maintenance_snapshot };
