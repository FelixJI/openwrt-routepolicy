'use strict';
'require baseclass';
'require routepolicy/api as api';

const LISTS = {
	'domain-policy': { title: _('策略域名'), hint: _('每行一个域名，解析结果将写入策略动态集合。') },
	'domain-default': { title: _('默认覆盖域名'), hint: _('每行一个域名，优先于策略域名。') },
	'ipv4-policy': { title: _('策略 IPv4/CIDR'), hint: _('每行一个 IPv4 地址或 CIDR。') },
	'ipv4-default': { title: _('默认覆盖 IPv4/CIDR'), hint: _('每行一个 IPv4 地址或 CIDR，优先于策略 IPv4。') }
};

/* Keep this policy aligned with converter-lib reserved(). */
const RESERVED_IPV4_RANGES = [
	[ 0, 16777215 ], [ 167772160, 184549375 ],
	[ 1681915904, 1686110207 ], [ 2130706432, 2147483647 ],
	[ 2851995648, 2852061183 ], [ 2886729728, 2887778303 ],
	[ 3221225472, 3221225727 ], [ 3221225984, 3221226239 ],
	[ 3227017984, 3227018239 ], [ 3232235520, 3232301055 ],
	[ 3323068416, 3323199487 ], [ 3325256704, 3325256959 ],
	[ 3405803776, 3405804031 ], [ 3758096384, 4294967295 ]
];

function canonicalIPv4Range(value) {
	let parts = value.split('/');
	let octets = parts[0].split('.');
	let address = 0;
	for (let i = 0; i < octets.length; i++)
		address = address * 256 + Number(octets[i]);

	let prefix = parts.length > 1 ? Number(parts[1]) : 32;
	let block = 1;
	for (let i = prefix; i < 32; i++)
		block *= 2;
	let first = address - (address % block);
	let last = first + block - 1;

	for (let i = 0; i < RESERVED_IPV4_RANGES.length; i++) {
		let reserved = RESERVED_IPV4_RANGES[i];
		if (first <= reserved[1] && reserved[0] <= last)
			return null;
	}
	const network = [ 24, 16, 8, 0 ].map(shift => (first >>> shift) & 255).join('.');
	return prefix === 32 ? network : network + '/' + prefix;
}

function clientCheck(kind, content) {
	let domain = kind.indexOf('domain-') === 0;
	let rule = domain
		? /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
		: /^(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9][0-9]?)(?:\/(?:[0-9]|[12][0-9]|3[0-2]))?$/;
	let invalid = [], seen = {}, lines = [], duplicate = 0;
	content.split(/\r?\n/).forEach(function(raw) {
		let text = raw.trim();
		if (!text || text.charAt(0) === '#') return;
		if (!rule.test(text) || (domain && text.length > 253)) {
			invalid.push(text);
			return;
		}
		const key = text.toLowerCase();
		const stored = domain ? key : canonicalIPv4Range(text);
		if (!stored) invalid.push(text);
		else if (seen[key]) duplicate++;
		else { seen[key] = true; lines.push(stored); }
	});
	return { ok: invalid.length === 0, valid: lines.length, duplicate: duplicate, invalid: invalid, lines: lines };
}

function resultNode(check, heading) {
	let valid = Array.isArray(check.valid) ? check.valid.length : (check.valid_count === undefined ? (check.valid || 0) : check.valid_count);
	let duplicate = check.duplicate_count === undefined ? (check.duplicate || 0) : check.duplicate_count;
	let list = Array.isArray(check.invalid) ? check.invalid : [];
	let invalid = Array.isArray(check.invalid) ? list.length : (check.invalid_count || 0);
	let wording = _('有效 %d 条，重复 %d 条，非法 %d 条').format(valid, duplicate, invalid);
	return E('div', { 'class': check.ok ? 'alert-message notice' : 'alert-message error' }, [
		heading ? E('p', {}, E('strong', {}, heading)) : '',
		check.message || check.error ? E('p', {}, api.safeText(check.error || check.message)) : '',
		check.valid !== undefined || check.valid_count !== undefined ? E('strong', {}, wording) : '',
		list.length ? E('pre', {}, list.join('\n')) : ''
	]);
}

function replyDetail(reply, fallback) {
	return api.safeText(reply && (reply.error || reply.message), fallback);
}

function render(options) {
	const {
		isActive = function() { return true; },
		isBlocked = function() { return false; },
		confirmDiscard, beforeSave, onSaving, onResult
	} = options;
	let kind = 'domain-policy';
	let generation = 0;
	let loaded = false;
	let savedContent = '';
	let edited = false;
	let confirming = false;
	let saving = false;
	const select = E('select', { 'class': 'cbi-input-select' }, Object.keys(LISTS).map(function(key) {
		return E('option', { value: key }, LISTS[key].title);
	}));
	select.value = kind;
	const title = E('h3');
	const hint = E('p', { 'class': 'cbi-section-descr' });
	const text = E('textarea', {
		'class': 'cbi-input-textarea', id: options.id, rows: options.rows, spellcheck: 'false', wrap: 'off'
	});
	text.readOnly = options.canWrite === false;
	const feedback = E('div', { 'aria-live': 'polite' });
	const check = E('button', {
		type: 'button', 'class': 'cbi-button cbi-button-neutral', click: function() {
			if (isActive() && !isBlocked() && canCheck())
				feedback.replaceChildren(resultNode(clientCheck(kind, text.value)));
		}
	}, _('校验此列表'));
	const save = E('button', {
		type: 'button', 'class': 'cbi-button cbi-button-apply', 'data-action': 'save-rules', click: saveList
	}, options.saveLabel || _('校验并保存'));

	function canCheck() {
		return loaded && select.value === kind && !saving && !confirming;
	}

	function updateControls() {
		select.disabled = saving || confirming;
		text.disabled = check.disabled = !canCheck();
		save.disabled = check.disabled || options.canWrite === false;
	}

	function readFailed(message, request) {
		feedback.replaceChildren(E('div', { 'class': 'alert-message error' }, [
			E('p', {}, _('读取规则失败：') + api.safeText(message, _('未收到规则内容'))),
			E('button', {
				type: 'button', 'class': 'cbi-button cbi-button-neutral', 'data-action': 'retry-rules',
				click: function() {
					if (request === generation && isActive() && !isBlocked())
						return loadList(kind);
				}
			}, _('重新读取规则'))
		]));
	}

	async function loadList(next) {
		const request = ++generation;
		const isCurrent = function() { return isActive() && request === generation && select.value === next; };
		kind = next;
		select.value = kind;
		title.textContent = LISTS[kind].title;
		hint.textContent = LISTS[kind].hint;
		loaded = edited = false;
		text.value = savedContent = '';
		updateControls();
		feedback.replaceChildren(E('p', {}, _('正在读取所选规则…')));
		try {
			const reply = await api.readUserList({ list: next });
			if (!isCurrent())
				return;
			if (!reply || reply.ok !== true || typeof reply.content !== 'string') {
				readFailed(reply && (reply.error || reply.message), request);
				return;
			}
			text.value = reply.content;
			savedContent = text.value;
			loaded = true;
			updateControls();
			feedback.replaceChildren();
		}
		catch (error) {
			if (isCurrent())
				readFailed(error && error.message || String(error), request);
		}
	}

	select.addEventListener('change', async function() {
		const next = select.value;
		if (next === kind)
			return;
		select.value = kind;
		if (!isActive() || isBlocked() || saving || confirming || !Object.prototype.hasOwnProperty.call(LISTS, next))
			return;
		if (loaded && text.value !== savedContent) {
			confirming = true;
			updateControls();
			try {
				if (!await confirmDiscard(_('切换规则类型会丢弃当前未保存的修改。继续吗？')) || !isActive())
					return;
			}
			finally {
				confirming = false;
				updateControls();
			}
		}
		return loadList(next);
	});
	text.addEventListener('input', function() {
		if (isActive() && !isBlocked() && canCheck() && options.canWrite !== false)
			edited = true;
	});

	function saveFailed(detail, reply) {
		const result = Object.assign({}, reply, { ok: false, error: detail });
		feedback.replaceChildren(resultNode(result, _('人工规则保存失败')));
		return result;
	}

	function saveUnknown(detail, target, lines) {
		// The core masks CIDRs, drops /32 and stores unique ASCII lines in C order.
		const expected = Array.from(new Set(lines)).sort().join('\n');
		const message = E('p', {}, _('草稿已保留。请先核对已保存内容，勿连续提交。'));
		const verify = E('button', {
			type: 'button', 'class': 'cbi-button cbi-button-neutral', 'data-action': 'verify-rules',
			click: async function() {
				if (!isActive() || isBlocked() || !canCheck() || target !== kind || verify.disabled)
					return;
				verify.disabled = true;
				message.textContent = _('正在读取设备上的清单…');
				try {
					const reply = await api.readUserList({ list: target });
					if (reply?.ok !== true || typeof reply.content !== 'string')
						throw new Error(replyDetail(reply, _('未收到规则内容')));
					message.textContent = reply.content.replace(/\n$/, '') === expected
						? _('设备上已保存的规则与本次提交一致，无需重发。尚需验证配置并核对运行状态。')
						: _('设备上已保存的规则与本次提交不同。写入可能仍在进行，请稍后再核对。');
				}
				catch (error) {
					message.textContent = _('暂时无法核对，请稍后重试。') + api.safeText(error?.message);
				}
				finally {
					verify.disabled = false;
				}
			}
		}, _('核对已保存内容'));
		feedback.replaceChildren(E('div', { 'class': 'alert-message warning' }, [
			E('strong', {}, _('人工规则保存结果未知')), E('p', {}, detail), message, verify
		]));
	}

	async function saveList() {
		if (!isActive() || isBlocked() || !canCheck() || options.canWrite === false)
			return;
		const target = kind;
		const content = text.value;
		const local = clientCheck(target, content);
		if (!local.ok) {
			feedback.replaceChildren(resultNode(local));
			return;
		}
		if (!local.valid && !edited) {
			saveFailed(_('请先编辑规则内容，再保存空清单。'));
			return;
		}
		const blocked = beforeSave && beforeSave();
		if (blocked) {
			saveFailed(blocked);
			return;
		}

		saving = true;
		updateControls();
		if (onSaving)
			onSaving(true);
		feedback.replaceChildren(E('p', {}, _('正在保存规则，请等待保存结果。')));
		try {
			const reply = await api.writeUserList({ list: target, content: content });
			if (!isActive())
				return;
			let result;
			if (reply && reply.ok === true) {
				savedContent = content;
				edited = false;
				result = Object.assign({ message: options.savedMessage }, reply);
				feedback.replaceChildren(resultNode(result, options.savedHeading));
			}
			else if (reply?.ok === false) {
				result = saveFailed(replyDetail(reply, _('人工规则保存失败')), reply);
			}
			else {
				saveUnknown(replyDetail(reply, _('未收到规则保存结果')), target, local.lines);
				return;
			}
			if (onResult)
				onResult(result);
		}
		catch (error) {
			if (isActive())
				saveUnknown(error && error.message || String(error), target, local.lines);
		}
		finally {
			saving = false;
			if (onSaving)
				onSaving(false);
			updateControls();
		}
	}

	loadList(kind);
	return E('div', { 'class': 'cbi-section' }, [
		E('label', {}, [ _('规则类型 '), select ]), title, hint, text,
		E('div', { 'style': 'margin-top:.75rem;display:flex;gap:.5rem' }, [ check, save ]), feedback
	]);
}

return baseclass.extend({ render: render });
