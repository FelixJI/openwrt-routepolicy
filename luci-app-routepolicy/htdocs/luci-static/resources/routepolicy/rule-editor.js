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

// Compare the two device reads, never the user's work in progress.
function deviceChanges(previous, current) {
	const distinct = value => new Set(value.split(/\r?\n/).filter(Boolean));
	const before = distinct(previous), after = distinct(current);
	const section = E('div', { 'data-role': 'device-changes' });
	const samples = [];
	function summarize(label, source, other) {
		let count = 0;
		const lines = [];
		for (const line of source) {
			if (other.has(line))
				continue;
			if (++count <= 3)
				lines.push(line.length <= 253 ? line : _('（长行，摘要已省略）'));
		}
		if (!count)
			return;
		const text = E('code', { style: 'display:block;white-space:pre-wrap;overflow-wrap:anywhere' });
		text.textContent = lines.join('\n');
		samples.push(E('div', { style: 'min-width:0' }, [ E('strong', {}, label.format(count)), text ]));
	}
	summarize(_('新增 %d 行'), after, before);
	summarize(_('移除 %d 行'), before, after);
	if (!samples.length) {
		section.textContent = previous === current ? _('设备清单已恢复到上次核对的内容。')
			: _('两次读取的非空行内容相同。请核对顺序、重复项和换行。');
		return section;
	}
	section.appendChild(E('p', {}, _('设备清单自上次核对以来的变化。按非空行去重，每类最多展示 3 行。')));
	section.appendChild(E('div', {
		style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr));gap:.5rem'
	}, samples));
	return section;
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
	let original = '';
	let conflict = false;
	let edited = false;
	let confirming = false;
	let saving = false;
	const select = E('select', { 'class': 'cbi-input-select' }, Object.keys(LISTS).map(function(key) {
		return E('option', { value: key }, LISTS[key].title);
	}));
	select.value = kind;
	const title = E('h3');
	const hint = E('p', { 'class': 'cbi-section-descr' });
	const inputStyle = 'display:block;width:100%;min-width:0;box-sizing:border-box;resize:vertical';
	const text = E('textarea', {
		'class': 'cbi-input-textarea', id: options.id, rows: options.rows, spellcheck: 'false', wrap: 'off',
		'aria-label': _('我的草稿'), style: inputStyle
	});
	text.readOnly = options.canWrite === false;
	const caption = E('strong');
	const draftPane = E('div', { style: 'min-width:0' }, [ caption, text ]);
	const panes = E('div', {
		style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,23rem),1fr));gap:.75rem'
	}, [ draftPane ]);
	function clearComparison() {
		caption.textContent = '';
		panes.replaceChildren(draftPane);
	}
	const feedback = E('div', { 'aria-live': 'polite' });
	const check = E('button', {
		type: 'button', 'class': 'cbi-button cbi-button-neutral', click: function() {
			if (isActive() && !isBlocked() && canCheck() && !conflict)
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
		text.disabled = !canCheck();
		check.disabled = text.disabled || conflict;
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
		clearComparison();
		loaded = edited = conflict = false;
		text.value = savedContent = original = '';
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
			original = reply.content;
			text.value = original;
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

	const hasDraft = () => loaded && (conflict || text.value !== savedContent);
	if (options.registerDraftCheck)
		options.registerDraftCheck(hasDraft);

	select.addEventListener('change', async function() {
		const next = select.value;
		if (next === kind)
			return;
		select.value = kind;
		if (!isActive() || isBlocked() || saving || confirming || !Object.prototype.hasOwnProperty.call(LISTS, next))
			return;
		if (hasDraft()) {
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

	function showConflict() {
		conflict = true;
		const request = ++generation;
		const current = () => request === generation && conflict && isActive();
		const detail = E('div');
		let latest;
		function showSaved(reply) {
			latest = reply;
			const saved = E('textarea', {
				'class': 'cbi-input-textarea', rows: options.rows, spellcheck: 'false', wrap: 'off', style: inputStyle,
				'aria-label': _('设备上已保存的清单'), placeholder: _('设备上的清单为空')
			});
			saved.value = reply.content;
			saved.readOnly = true;
			caption.textContent = _('我的草稿');
			panes.replaceChildren(draftPane, E('div', { style: 'min-width:0' }, [
				E('strong', {}, _('设备清单（只读）')), saved
			]));

			async function resolve(discard) {
				if (latest !== reply || !current() || !canCheck() || isBlocked() || read.disabled)
					return;
				if (discard) {
					confirming = true;
					updateControls();
					try {
						if (!await confirmDiscard(_('丢弃我的草稿，改用刚读取的设备清单？')) || !current())
							return;
					}
					finally {
						confirming = false;
						updateControls();
					}
					text.value = saved.value;
					edited = false;
				}
				clearComparison();
				original = reply.content;
				savedContent = saved.value;
				conflict = false;
				updateControls();
				feedback.replaceChildren(E('p', {}, discard
					? _('已载入设备上的清单。')
					: _('已保留草稿，尚未提交。保存时会再次核对设备上的清单。')));
			}
			detail.replaceChildren(
				deviceChanges(original, reply.content),
				E('p', {}, _('保存会替换整份清单。请把要保留的条目复制到草稿。')),
				E('div', { style: 'display:flex;flex-wrap:wrap;gap:.5rem;margin-top:.5rem' }, [
					E('button', { type: 'button', 'class': 'cbi-button cbi-button-neutral',
						'data-action': 'keep-rule-draft', click: () => resolve(false) }, _('已核对，保留草稿')),
					E('button', { type: 'button', 'class': 'cbi-button cbi-button-neutral',
						'data-action': 'use-saved-rules', click: () => resolve(true) }, _('改用设备清单'))
				])
			);
		}

		const read = E('button', {
			type: 'button', 'class': 'cbi-button cbi-button-neutral', 'data-action': 'compare-rules',
			click: async function() {
				if (!current() || !canCheck() || isBlocked() || read.disabled)
					return;
				read.disabled = true;
				latest = null;
				clearComparison();
				detail.replaceChildren(E('p', {}, _('正在读取设备上的清单…')));
				try {
					const reply = await api.readUserList({ list: kind });
					if (!current())
						return;
					if (reply?.ok !== true || typeof reply.content !== 'string')
						throw new Error();
					showSaved(reply);
				}
				catch (error) {
					if (current())
						detail.replaceChildren(E('p', {}, _('无法读取设备上的清单。草稿已保留，请稍后重试。')));
				}
				finally {
					read.disabled = false;
				}
			}
		}, _('查看设备清单'));
		feedback.replaceChildren(E('div', { 'class': 'alert-message warning' }, [
			E('strong', {}, _('设备上的清单已更改，本次未覆盖')),
			E('p', {}, _('草稿已保留。请先核对设备上的新内容。')), read
		]), detail);
	}

	function storedText(lines) {
		// The core masks CIDRs, drops /32 and stores unique ASCII lines in C order.
		return Array.from(new Set(lines)).sort().join('\n');
	}

	function saveUnknown(detail, target, lines) {
		const expected = storedText(lines);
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
		if (!isActive() || isBlocked() || !canCheck() || conflict || options.canWrite === false)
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
			const reply = await api.writeUserList({ list: target, original, draft: content });
			if (!isActive())
				return;
			let result;
			if (reply && reply.ok === true) {
				original = storedText(local.lines);
				savedContent = content;
				edited = false;
				result = Object.assign({ message: options.savedMessage }, reply);
				feedback.replaceChildren(resultNode(result, options.savedHeading));
			}
			else if (reply?.ok === false && reply.conflict === true) {
				showConflict();
				return;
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
		E('label', {}, [ _('规则类型 '), select ]), title, hint, panes,
		E('div', { 'style': 'margin-top:.75rem;display:flex;gap:.5rem' }, [ check, save ]), feedback
	]);
}

return baseclass.extend({ render: render });
