'use strict';
'require rpc';
'require request';
'require baseclass';

const METHODS = [
	'status', 'validate', 'apply', 'reload', 'update', 'rollback',
	'system_snapshot',
	'observe_interfaces', 'observe_sets', 'observe_query', 'site_sample', 'site_sample_result',
	'diagnose', 'import_legacy', 'read_user_list', 'write_user_list',
	'smartdns_status', 'smartdns_save', 'smartdns_validate', 'smartdns_apply',
	'smartdns_discard_candidate', 'read_local_hosts', 'write_local_hosts',
	'init_discover', 'init_preview', 'init_prepare', 'init_candidate',
	'init_status', 'init_apply', 'init_cancel', 'init_finish', 'init_recover',
	'config_export', 'config_import', 'restore_status', 'restore_prepare', 'restore_recover',
	'exit_preview', 'exit_prepare', 'exit_candidate', 'exit_apply'
];
const PARAMS = {
	status: { detail: true },
	read_user_list: { list: true },
	write_user_list: { list: true, original: true, draft: true },
	observe_query: { dataset: true, query: true, cursor: true, limit: true, device: true, sort: true },
	init_preview: [ 'content' ],
	init_prepare: [ 'content' ],
	config_import: [ 'content' ],
	restore_prepare: [ 'content', 'revision' ],
	init_apply: [ 'token' ],
	init_cancel: [ 'token' ],
	init_finish: [ 'token' ],
	exit_apply: [ 'token' ],
	smartdns_save: [ 'content', 'revision' ],
	write_local_hosts: [ 'content', 'revision' ],
	smartdns_validate: [ 'revision' ],
	smartdns_apply: [ 'revision' ],
	smartdns_discard_candidate: [ 'revision' ]
};

const api = {};
const renameSource = rpc.declare({
	object: 'uci',
	method: 'rename',
	params: [ 'config', 'section', 'name' ],
	reject: true
});

for (let method of METHODS) {
	// A review can contain almost 2 MiB of field names. It may not fit
	// in a ubus message, including on the first read after reconnecting.
	if (method === 'restore_status') {
		api.restoreStatus = async function() {
			const response = await request.get(L.url('admin/services/routepolicy/restore-status'), {
				cache: false, timeout: (L.env.rpctimeout ?? 20) * 1000
			});
			if (!response.ok)
				throw new Error(_('读取导入声明失败。'));
			return response.json();
		};
		continue;
	}
	api[method.replace(/_([a-z])/g, function(_, c) { return c.toUpperCase(); })] = rpc.declare({
		object: 'routepolicy',
		method: method,
		params: PARAMS[method] || [],
		nobatch: [ 'write_user_list', 'smartdns_save', 'write_local_hosts', 'config_import' ].includes(method),
		// Keep the ubus status for runtime writes even without a payload.
		reject: [ 'apply', 'update', 'rollback' ].includes(method),
		expect: { }
	});
}

// uhttpd limits the encoded /ubus body to 64 KiB, including its RPC envelope.
function fitsUbus(content) {
	return new Blob([JSON.stringify(content)]).size <= 60 * 1024;
}

// One POST. JSON protects line endings from multipart normalization. Even six
// bytes per escaped code unit keep a field below LuCI's 100 KiB parser limit.
function postText(path, fields, content, timeout) {
	const form = new FormData();
	form.append('token', L.env.token);
	for (const key of Object.keys(fields))
		form.append(key, fields[key]);
	form.append('bytes', new Blob([content]).size);
	let count = 0;
	for (let i = 0; i < content.length;) {
		let end = Math.min(i + 16384, content.length);
		if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1]))
			end--;
		form.append('text' + count++, JSON.stringify(content.slice(i, end)));
		i = end;
	}
	form.append('parts', count);
	return request.post(L.url(path), form, {
		timeout: timeout ?? (L.env.rpctimeout ?? 20) * 1000, cache: true
	}).then(response => response.json());
}

const importSmall = api.configImport;
api.configImport = function(content) {
	if (typeof content !== 'string' || !content || /[\0\uD800-\uDFFF]/u.test(content) ||
			new Blob([content]).size > 2097152)
		return { ok: false, candidate_blocked: false, error: _('请使用不超过 2 MiB 的完整声明文本。') };
	if (fitsUbus(content))
		return importSmall(content);
	// A full declaration can outlast the normal RPC window. Allow one
	// uhttpd script interval plus transport time, without retrying.
	return postText('admin/services/routepolicy/import-declaration', {}, content, 70000);
};

const writeSmallList = api.writeUserList;
api.writeUserList = function(input) {
	const { list, original, draft } = input;
	for (const part of [ original, draft ]) {
		if (typeof part !== 'string' || /[\0\uD800-\uDFFF]/u.test(part))
			return { ok: false, error: _('缺少有效的编辑原文或草稿。请保留草稿并重新读取。') };
		if (new Blob([part]).size > 262144)
			return { ok: false, error: _('人工规则原文和草稿每份不能超过 256 KiB。') };
	}
	if (fitsUbus({ list, original, draft }))
		return writeSmallList({ list, original, draft });
	// One request, one checked write. Split the decoded text at its UTF-8 byte offset.
	return postText('admin/services/routepolicy/write-list', {
		list, original_bytes: new Blob([original]).size
	}, original + draft);
};

api.smartdnsTextError = function(content) {
	if (typeof content !== 'string' || /[\0\uD800-\uDFFF]/u.test(content))
		return _('请使用有效的纯文本。');
	if (new Blob([content]).size > 262144)
		return _('每份内容最多 256 KiB，请缩短后再保存。');
	return null;
};

for (const [name, kind] of [ ['smartdnsSave', 'dns'], ['writeLocalHosts', 'hosts'] ]) {
	const small = api[name];
	api[name] = function(content, revision) {
		const error = api.smartdnsTextError(content);
		if (error || typeof revision !== 'string' || !/^[0-9a-f]{32}$/.test(revision))
			return Promise.resolve({ ok: false, error: error || _('SmartDNS 候选修订非法，请刷新') });
		if (fitsUbus(content))
			return small(content, revision);
		return postText('admin/services/routepolicy/save-smartdns', { kind, revision }, content);
	};
}

api.safeText = function(value, fallback) {
	if (value === null || value === undefined || value === '')
		return fallback || '—';
	return String(value);
};

api.notice = function(ui, payload, fallback) {
	let ok = payload?.ok === true;
	let detail = payload && (payload.error || payload.message);
	return ui.addNotification(null, E('p', {}, [ api.safeText(detail, fallback) ]), ok ? 'info' : 'error');
};

api.newSourceName = function(uci, reserved) {
	const bytes = new Uint8Array(12);
	let name;
	do {
		window.crypto.getRandomValues(bytes);
		name = 'rp_src_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
	} while (uci.get('routepolicy', name) || (reserved && reserved.has(name)));
	return name;
};

api.nameAnonymousSources = async function(uci) {
	const config = 'routepolicy';
	const anonymous = () => uci.sections(config, 'source').filter(section => section['.anonymous'] === true);
	const reload = async () => {
		uci.unload(config);
		try {
			await uci.load(config);
		}
		catch (error) {
			// LuCI caches the rejected load promise until explicitly unloaded.
			uci.unload(config);
			throw error;
		}
	};

	// Save has staged the edits. Only a fresh read can rule out remaining anonymous sources.
	await reload();
	const sections = anonymous();
	if (!sections.length)
		return false;
	const reserved = new Set();
	let renameError;
	try {
		for (const section of sections) {
			const name = api.newSourceName(uci, reserved);
			reserved.add(name);
			await renameSource(config, section['.name'], name);
		}
	}
	catch (error) {
		renameError = error;
	}
	// A later rename may fail after an earlier one was staged. Reload the actual IDs.
	await reload().catch(error => { throw renameError || error; });
	if (renameError)
		throw renameError;
	if (anonymous().length)
		throw new Error(_('仍有匿名来源未转换，请重新保存。'));
	return true;
};

return baseclass.extend(api);
