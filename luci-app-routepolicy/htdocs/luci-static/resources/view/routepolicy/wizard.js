'use strict';
'require view';
'require routepolicy/runtime as rpRuntime';
'require ui';
'require uci';
'require request';
'require routepolicy/api as api';
'require routepolicy/lifecycle as lifecycle';
'require routepolicy/rule-editor as ruleEditor';
'require routepolicy/source-options as sourceOptions';

/* Lifecycle wizard: first-time configuration, import/restore, exit and status
 * self-check. The page only reads state while loading; every mutating step is
 * an explicit user action behind a read-only preview and a danger
 * confirmation. All dynamic values are rendered as plain text nodes. */

var POLL_INTERVAL_MS = 2000;
var UCI_WINDOW_KEY = 'routepolicy.uci-confirm-until';
var sourceWindowUntil = 0;
function sourceWindowOpen() {
	var deadline = sourceWindowUntil;
	try { deadline = Math.max(deadline, Number(window.localStorage.getItem(UCI_WINDOW_KEY)) || 0); }
	catch (e) { /* Native snapshot checks also protect the device. */ }
	return Date.now() < deadline;
}
function rememberSourceWindow(deadline, previous) {
	sourceWindowUntil = deadline;
	try {
		if (deadline)
			window.localStorage.setItem(UCI_WINDOW_KEY, String(deadline));
		else if (window.localStorage.getItem(UCI_WINDOW_KEY) === String(previous))
			window.localStorage.removeItem(UCI_WINDOW_KEY);
	}
	catch (e) { /* Keep the in-page deadline when browser storage is unavailable. */ }
}
var TRANSACTION_TOKEN_RE = /^[0-9a-f]{32}$/;
var CANDIDATE_REVISION_RE = /^[0-9a-f]{32}$/;
var CANDIDATE_COUNT_LIMIT = 262144;
var CANDIDATE_COUNTS = [
	[ 'domain_policy', _('域名策略规则') ],
	[ 'domain_default', _('域名默认规则') ],
	[ 'ipv4_policy', _('IPv4 策略规则') ],
	[ 'ipv4_default', _('IPv4 默认规则') ],
	[ 'local_hosts', _('本地主机记录') ],
	[ 'sources', _('清单来源') ]
];

/* A staged import is confirmable only when the backend identifies it: the
 * revision binds restore_prepare to the declaration the operator reviewed,
 * the counts let them review what it will replace. Missing or damaged values
 * (older backend, corrupted reply) are never guessed; re-import instead. */
function pendingCandidate(reply) {
	if (reply.schema !== 1 || typeof reply.unportable_fields !== 'string' ||
			typeof reply.candidate_revision !== 'string' || !CANDIDATE_REVISION_RE.test(reply.candidate_revision))
		return null;
	var raw = reply.candidate_counts;
	if (!raw || typeof raw !== 'object')
		return null;
	var counts = [];
	for (var i = 0; i < CANDIDATE_COUNTS.length; i++) {
		var count = raw[CANDIDATE_COUNTS[i][0]];
		if (!Number.isInteger(count) || count < 0 || count > CANDIDATE_COUNT_LIMIT)
			return null;
		counts.push(count);
	}
	return { revision: reply.candidate_revision, counts: counts };
}

/* What the staged declaration will replace. Only category counts are shown;
 * the text itself (addresses, domains, source URLs) never reaches the page. */
function candidateCountsNode(candidate) {
	var body = [ E('div', { 'class': 'tr table-titles' }, [ E('div', { 'class': 'th' }, _('类别')), E('div', { 'class': 'th' }, _('条目数')) ]) ];
	var empty = [];
	for (var i = 0; i < CANDIDATE_COUNTS.length; i++) {
		if (candidate.counts[i] === 0)
			empty.push(CANDIDATE_COUNTS[i][1]);
		body.push(E('div', { 'class': 'tr' }, [ E('div', { 'class': 'td' }, CANDIDATE_COUNTS[i][1]), E('div', { 'class': 'td' }, String(candidate.counts[i])) ]));
	}
	return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-restore-counts' }, [
		E('h4', {}, _('准备恢复将替换的清单')),
		E('div', { 'class': 'table cbi-section-table' }, body),
		E('p', { 'class': 'cbi-value-description' }, _('数量按校验整理后的记录计算，来源含停用项。准备恢复时会替换应用配置和上述清单，数量为 0 的类别将被清空。') +
			(empty.length ? _('本次为 0 的类别：') + empty.join('、') + '。' : ''))
	]);
}

/* Two first-time topologies. Single-arm shares the access interface with the
 * ordinary (default) egress and uses the main router as gateway; separate
 * gives the ordinary egress its own device or an existing independent exit. */
function modeLabel(mode) {
	if (mode === 'single')
		return _('单臂（接入与默认出口共用接口，主路由作为网关）');
	if (mode === 'separate')
		return _('独立（普通出口使用独立网卡或已有独立出口）');
	return _('未选择');
}

function modeDescription(mode) {
	if (mode === 'single')
		return _('单臂：接入、默认出口共用同一逻辑接口与设备，上游主路由的 IPv4 作为默认网关；策略出口仍需独立网卡或独立出口。适合旁路由只接一根网线。');
	if (mode === 'separate')
		return _('独立：普通（默认）出口使用另一块未配置网卡新建 DHCP/静态出口，或选择已有的独立出口；接入接口保持静态管理地址。');
	return _('请先选择拓扑模式，再选择各角色。两种模式都复用同一套预览、准备、应用与重新登录确认流程。');
}

function alertBox(tone, nodes) {
	return E('div', { 'class': 'alert-message ' + (tone === 'error' ? 'error' : 'notice') }, nodes);
}

function rowItem(label, value, description) {
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, label),
		E('div', { 'class': 'cbi-value-field' }, [
			E('strong', {}, [ api.safeText(value) ]),
			description ? E('div', { 'class': 'cbi-value-description' }, [ api.safeText(description) ]) : ''
		])
	]);
}

function recoveryCause(stage) {
	switch (stage) {
	case 'reload:firewall':
		return _('重载防火墙失败。请核对防火墙配置和系统日志。');
	case 'firewall-check':
		return _('防火墙配置检查未通过。请先核对防火墙规则。');
	case 'reload:network':
		return _('重载网络失败。请核对接口设置和系统日志。');
	case 'runtime-verify':
		return _('运行检查未通过。请对照验证错误核对接口、路由和防火墙。');
	case 'confirmation-window':
		return _('运行检查后剩余时间不足，设备无法留出安全的重连时间。');
	case 'confirmation-timeout':
		return _('确认窗口已结束或计时依据已失效。设备未在有效期内完成确认。');
	case 'concurrent-write':
		return _('写入前无法核对原值。请检查其他会话的更改和配置读取情况。');
	case 'interrupted':
		return _('应用中断。设备根据已保存的记录尝试恢复。');
	default:
		return stage ? _('请对照设备记录和系统日志核查此阶段。') : _('未记录失败阶段，无法从最后一步判断原因。');
	}
}

function conflictChecks(st, readOnly) {
	var packages = [], services = [], blocked = [], unavailable = [];
	function add(items, name) {
		if (items.indexOf(name) < 0)
			items.push(name);
	}
	// A pending check may also fail because the package could not be read.
	// Service recovery may be blocked even without a known pending field.
	function deferred(line) {
		var item = /^(network|firewall|dnsmasq|odhcpd):(network|dhcp|firewall)$/.exec(line);
		if (item) {
			add(services, item[1]);
			add(packages, item[2]);
		}
	}
	String(st.conflicts || '').split('\n').forEach(function(line) {
		var absent = /^unavailable-package:(network|dhcp|firewall|routepolicy|smartdns)$/.exec(line);
		if (absent)
			add(unavailable, absent[1]);
		var item = /^pending:(network|dhcp|firewall|routepolicy|smartdns)\.|^pending-package:(network|dhcp|firewall|routepolicy|smartdns)$/.exec(line);
		if (item)
			add(packages, item[1] || item[2]);
		if (line.indexOf('pending-service:') === 0)
			deferred(line.slice('pending-service:'.length));
	});
	String(st.deferred_services || '').split('\n').forEach(function(line) {
		deferred(line);
		var policy = /^policy-runtime:(network|routepolicy|smartdns)$/.exec(line);
		if (policy) {
			add(services, _('出站策略'));
			add(packages, policy[1]);
		}
		var restore = /^restore:(smartdns|dnsmasq|routepolicy):field-or-pending-conflict$/.exec(line);
		if (restore)
			add(blocked, restore[1]);
	});
	if (!packages.length && !blocked.length && !unavailable.length)
		return null;
	return rowItem(_('恢复前先核对'), [
		unavailable.length ? _('配置包暂不可用 %s，请先核对并找回原包，勿新建空包').format(unavailable.join('、')) : '',
		packages.length ? _('配置包 %s').format(packages.join('、')) : '',
		services.length ? _('暂缓重载 %s').format(services.join('、')) : '',
		blocked.length ? _('恢复受阻 %s').format(blocked.join('、')) : ''
	].filter(Boolean).join('。'), readOnly
		? _('先核对待提交更改、字段冲突和配置是否可读。等网络和声明状态都能读取后再处理。')
		: _('检查待提交更改、字段冲突和配置是否可读。与修改者确认要保留的内容，待后台空闲后再点“恢复当前事务”。'));
}

function currentInitJob(st) {
	var job = lifecycle.jobInfo(st);
	return job && job.kind === 'init' && st.token && job.token === st.token ? job : null;
}

function confirmationNotice(st) {
	// Phase, worker and failure are read separately. Rollback can start in between.
	var job = currentInitJob(st);
	if ((st.phase === 'applying' || st.phase === 'pending') && (st.failed_stage || (job && job.state === 'failed')))
		return { label: _('本次应用已报告失败'), tone: 'error', text: recoveryCause(st.failed_stage) +
			_(' 请保留现有连接，等待设备更新恢复状态，请勿重复提交。') };
	if (st.phase !== 'pending')
		return null;
	if (!Number.isInteger(st.remaining_seconds) || st.remaining_seconds < 0)
		return { label: _('确认时间未知'), tone: 'notice', text: _('正在重新核对确认窗口，请保留现有连接，不要重复提交。') };
	if (st.remaining_seconds === 0)
		return { label: _('确认窗口已结束'), tone: 'notice', text: _('请保留现有管理连接，等待设备报告确认或回滚结果。请勿重复应用。') };
	if (!lifecycle.isIPv4(st.management_address) || typeof st.token !== 'string' || !TRANSACTION_TOKEN_RE.test(st.token))
		return { label: _('待核对确认入口'), tone: 'notice', text: _('管理地址或候选凭据不完整。请保留现有连接，等待设备更新。') };
	if (job && job.state === 'running')
		return { label: _('等待应用收尾'), tone: 'notice', text: _('后台仍在保存本次应用结果。请保留现有连接，页面会继续检查是否可以确认。'), keepAddress: true };
	return null;
}

// Withdraw the displayed link and its offline fallback together. Either
// can still be visible while a post-write or declaration read is pending.
function clearReconnect(view) {
	view.reconnectToken = null;
	view.body.replaceChildren(E('p', {}, _('正在重新核对网络状态…')));
}

function withdrawReconnect(view, token) {
	var intent = view.applyIntent;
	if (intent && intent.kind === 'init' && intent.token === token)
		intent.allowReconnect = false;
	if (view.current === 'overview' && view.reconnectToken === token)
		clearReconnect(view);
}

function canReconnect(st) {
	var job = currentInitJob(st);
	if (st.phase === 'prepared')
		return !st.failed_stage && !(job && job.state === 'failed');
	if (st.phase === 'applying')
		return !confirmationNotice(st) && Number.isInteger(st.remaining_seconds) && st.remaining_seconds > 0;
	if (st.phase !== 'pending')
		return false;
	var notice = confirmationNotice(st);
	return !notice || !!notice.keepAddress;
}

function retireReconnectHint(view, st, currentStatus) {
	if (!st || st.ok !== true || !st.phase)
		return;
	// Only the current status read can supersede another token. A delayed
	// action reply speaks for its own transaction, never the current one.
	var intent = view.applyIntent;
	if (currentStatus && intent && intent.kind === 'init' &&
			(st.token !== intent.token || (st.management_address && st.management_address !== intent.address))) {
		// Before registration there may be no record yet, even on a successful read.
		if (st.phase !== 'absent' || st.token || view.status.phase === 'pending')
			withdrawReconnect(view, intent.token);
	}
	if (st.token && !canReconnect(st))
		withdrawReconnect(view, st.token);
}

// A worker may still be publishing its result after the network has
// reached a terminal phase. The old record of a different request is
// not evidence about the submitted candidate (notably during exit).
function hasApplyResult(st, action) {
	if (!action || !st.token || st.token !== action.token)
		return false;
	return st.phase === 'rolled_back' || st.phase === 'conflict' ||
		(action.kind === 'exit' ? st.phase === 'exited' : st.phase === 'confirmed' || st.phase === 'expired');
}

// Before exit promotion the job already belongs to the submitted exit
// token, but status still describes the previously active network.
function priorExitNetwork(intent, st) {
	return intent.kind === 'exit' && st.token !== intent.token &&
		st.phase === intent.before.phase && (st.token || '') === (intent.before.token || '');
}

function statusEvidenceChanged(before, seen, reply) {
	return seen.token !== before.token || seen.management_address !== before.management_address ||
		(seen.confirmation_error && seen.confirmation_error !== before.confirmation_error) ||
		(seen.failed_stage && seen.failed_stage !== before.failed_stage && seen.failed_stage !== reply.failed_stage) ||
		(reply.phase === 'confirmed' && seen.management_address && reply.management_address !== undefined &&
			reply.management_address !== seen.management_address);
}

// Cancel, recover, finish and HTTP confirmation can return init-status.
// Retain the direct record for an interrupted refresh, never as permission.
// A read may have already moved to another candidate or a later outcome.
function acceptStatusReport(before, seen, reply) {
	if (!reply || reply.ok !== true || !reply.phase || !before.token || statusEvidenceChanged(before, seen, reply))
		return false;
	if (reply.token !== before.token && !(reply.phase === 'corrupt' && !reply.token))
		return false;
	if (seen.phase === before.phase)
		return seen.confirmation_error === before.confirmation_error;

	// The core publishes confirmed before confirm_finish clears the error
	// of the previous attempt. A poll in that interval is not the outcome.
	if (reply.phase === 'confirmed')
		return seen.phase === 'confirming' || (seen.phase === 'confirmed' && before.phase === 'pending' &&
			!!seen.confirmation_error && !reply.confirmation_error && seen.management_address === reply.management_address);
	// An exit restores fields first and only then finishes its archive.
	return (seen.phase === 'rolling_back' && (reply.phase === 'rolled_back' || reply.phase === 'exited')) ||
		(seen.phase === 'rolled_back' && reply.phase === 'exited');
}

function acceptApplyReport(intent, reply) {
	var job = lifecycle.jobInfo(reply);
	var exitJob = priorExitNetwork(intent, reply) && job && job.kind === 'exit' && job.token === intent.token;
	if (reply.token !== intent.token && !exitJob && !(reply.phase === 'corrupt' && !reply.token))
		return false;

	var seen = intent.lastRead;
	if (!seen)
		return true;
	if (priorExitNetwork(intent, seen)) {
		var before = lifecycle.jobInfo(seen);
		// A finished job may still describe the prior network record.
		if (before && before.kind === 'exit' && before.token !== seen.token) {
			if (before.token !== intent.token || before.state !== 'running')
				return false;
		}
		else if (seen.exit_candidate_available !== true || (before && before.state === 'running'))
			return false;
		return !exitJob || job.state === 'failed';
	}
	if (exitJob)
		return false;
	if (!seen.token && seen.phase === 'absent')
		return true;
	// The overview may have overtaken the start reply. Do not replace a
	// newer result or another candidate with older progress. A failure or
	// expired window, however, immediately invalidates even a ready button.
	if (seen.token !== intent.token || [ 'prepared', 'applying', 'pending' ].indexOf(seen.phase) < 0 ||
			(intent.kind === 'init' && seen.management_address && seen.management_address !== intent.address))
		return false;
	if (!canReconnect(reply))
		return true;
	// A delayed progress report cannot undo a failure or expiry.
	return canReconnect(seen) && reply.phase === 'pending' &&
		(!!confirmationNotice(reply) || reply.http_confirmation_ready !== true || reply.management_address !== intent.address);
}

function workerRunning(st) {
	var job = lifecycle.jobInfo(st);
	// A busy writer blocks recovery even if we cannot attribute its work.
	return !!(job && job.state === 'running');
}

function preBlock(text) {
	return E('pre', {
		'class': 'command',
		'style': 'white-space:pre-wrap;overflow-wrap:anywhere;user-select:text'
	}, [ api.safeText(text) ]);
}

function inputText(value, placeholder) {
	return E('input', {
		'class': 'cbi-input-text',
		type: 'text',
		value: value == null ? '' : String(value),
		placeholder: placeholder || ''
	});
}

function selectControl(options, selected) {
	var children = options.map(function(option) {
		return E('option', {
			value: option.value,
			selected: option.value === selected ? '' : null
		}, [ option.label ]);
	});
	return E('select', { 'class': 'cbi-input-select' }, children);
}

function textCell(value) {
	return E('div', { 'class': 'td' }, [ value ]);
}

function diffTable(candidateText, baselineText) {
	var rows = lifecycle.candidateRows(candidateText, baselineText);
	if (!rows.length)
		return E('p', { 'class': 'cbi-section-descr' }, _('后端未返回候选差异内容。'));
	var body = [ E('div', { 'class': 'tr table-titles' }, [
		E('div', { 'class': 'th' }, _('配置项')),
		E('div', { 'class': 'th' }, _('操作')),
		E('div', { 'class': 'th' }, _('原值（基线）')),
		E('div', { 'class': 'th' }, _('候选值'))
	]) ];
	var lastGroup = null;
	for (var i = 0; i < rows.length; i++) {
		var row = rows[i];
		if (row.group !== lastGroup) {
			lastGroup = row.group;
			body.push(E('div', { 'class': 'tr' },
				E('div', { 'class': 'td', colspan: '4' }, E('strong', {}, [ lifecycle.groupLabels[row.group] || row.group ]))));
		}
		body.push(E('div', { 'class': 'tr', 'data-key': row.key }, [
			textCell(row.key),
			textCell(row.action),
			textCell(row.old == null ? _('（不存在或未提供）') : row.old),
			textCell(row.action === 'delete' ? _('（删除）') : row.value)
		]));
	}
	return E('div', { 'class': 'table cbi-section-table', 'id': 'routepolicy-candidate-diff' }, body);
}

function stateLabel(kind, value) {
	if (value === '1')
		return kind === 'running' ? _('1（运行中）') : _('1（启用自启）');
	if (value === '0')
		return kind === 'running' ? _('0（已停止）') : _('0（禁用自启）');
	return api.safeText(value);
}

function servicesTable(servicesText) {
	var rows = lifecycle.parseServicesTsv(servicesText);
	if (!rows.length)
		return E('span', { style: 'display:none' });
	var body = [ E('div', { 'class': 'tr table-titles' }, [
		E('div', { 'class': 'th' }, _('服务')),
		E('div', { 'class': 'th' }, _('项目')),
		E('div', { 'class': 'th' }, _('当前')),
		E('div', { 'class': 'th' }, _('退出后恢复为'))
	]) ];
	for (var i = 0; i < rows.length; i++)
		body.push(E('div', { 'class': 'tr' }, [
			textCell(rows[i].service),
			textCell(rows[i].kind === 'running' ? _('运行状态') : rows[i].kind === 'enabled' ? _('开机自启') : rows[i].kind),
			textCell(stateLabel(rows[i].kind, rows[i].current)),
			textCell(stateLabel(rows[i].kind, rows[i].restore))
		]));
	return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-exit-services' }, [
		E('h3', {}, _('退出将恢复的服务状态（真实归属差异）')),
		E('div', { 'class': 'table cbi-section-table' }, body)
	]);
}

function checklistNode(checks) {
	return E('ul', { 'style': 'padding-left:1.2rem' }, checks.map(function(check) {
		return E('li', {}, [
			E('strong', {}, [ (check.hits.length ? '✓ ' : '✗ ') + check.label ]),
			check.hits.length
				? E('div', { 'class': 'cbi-value-description' }, [ check.hits.slice(0, 4).join('；') + (check.hits.length > 4 ? ' …' : '') ])
				: E('div', { 'class': 'cbi-value-description' }, _('本次候选中没有该类证据'))
		]);
	}));
}

var PREVIEW_WARNINGS = [
	_('所选接入接口将关闭 DHCPv4、RA、DHCPv6 与 NDP 服务。'),
	_('所选接口转为 IPv4-only：新建 IPv6 转发会被拒绝；外部路由器 RA 或终端直连链路 IPv6 仍可能绕行，不宣称 AAAA 过滤等于全流量受控。'),
	_('SmartDNS 将独占监听受管接入侧与回环的 IPv4 TCP/UDP 53，并设置开机自启；dnsmasq 将停止并禁用自启动，DNS 切换可能造成短暂解析中断。'),
	_('fw4 按候选建立出口失败策略与 NAT/分流规则；请以差异表中的实际 firewall 条目为准。'),
	_('应用开始后进入连接确认窗口：本步只确认管理员能通过候选管理地址访问本页面，不代替出口验证。终端的网关与 DNS 应指向候选管理地址（见上方实际值；单臂模式下主路由仍是本设备的上游网关），这是终端侧设置，本页面不会修改；然后在新的管理地址重新登录本页面确认。'),
	_('共享维护约定：从本次预览到确认成功或回滚完成期间单人维护，请暂停其他页面、SSH 或脚本保存 network、dhcp、firewall、routepolicy、smartdns 配置；已保留冲突检测。')
];

function dnsLabel(value, inherited) {
	if (!value || value.indexOf('dhcp:') !== 0)
		return value || inherited;
	return _('自动跟随 DHCP') + (value === 'dhcp:-' ? '' : _('，备用 ') + value.slice(5));
}

return view.extend({
	load: function() {
		/* Read-only RPCs only; failures degrade the panel instead of failing
		 * the whole page, so read-only accounts can still see the status. */
		var empty = function() { return {}; };
		return Promise.all([
			api.initStatus().catch(empty),
			api.restoreStatus().catch(empty),
			uci.load('routepolicy').catch(function() { return null; })
		]);
	},

	render: function(data) {
		this.status = (data && data[0]) || {};
		this.restore = (data && data[1]) || {};
		this.offline = this.status.ok !== true || this.restore.ok !== true;
		// A single reply can explain a failure, but only the complete pair
		// in status/restore can authorize a new action.
		this.networkReport = this.status;
		this.declarationReport = this.restore;
		this.applyIntent = null;
		this.prepareCheck = null;
		this.confirmCheck = null;
		this.setScreen('overview');
		this.busy = {};
		this.discover = null;
		this.canWrite = null; /* null = unknown; false = LuCI reports no write permission */
		this.lastImport = null;
		this.importSequence = 0;
		this.feedback = E('div', { 'id': 'routepolicy-wizard-feedback' });
		this.confirmation = E('div', { 'id': 'routepolicy-wizard-confirmation' });
		this.body = E('div', { 'id': 'routepolicy-wizard-body' });
		this.root = E('div', { 'class': 'cbi-map', 'id': 'routepolicy-wizard' }, [
			E('h2', {}, _('初始化与恢复向导')),
			rpRuntime.panel(),
			E('div', { 'class': 'cbi-map-descr' }, [
				_('首次配置、导入恢复、退出与状态自检都在本页完成。页面加载时只读取状态，不做任何修改；每个危险步骤都先只读预览、再明确确认。'),
				E('br'),
				_('首次安装时，默认启用开关为 0。即使不运行向导，也可以继续使用原有功能。')
			]),
			this.feedback,
			this.confirmation,
			this.body
		]);
		this.determineWritePermission();
		this.paintOverview();
		return this.root;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null,

	/* Verified against luci-base in the target SDK: hasViewPermission() takes
	 * no arguments and returns synchronously - `true` when a required ACL
	 * group is granted with write permissions, `false` for read-only access
	 * and `null` when the view resources cannot be loaded at all. With 'write'
	 * denied, mutating buttons are disabled; the backend ACL always remains
	 * the enforcement point and no write-ACL method is called during load. */
	determineWritePermission: function() {
		try {
			if (typeof L.hasViewPermission === 'function')
				this.canWrite = L.hasViewPermission() === true;
		}
		catch (e) { /* fall through to unknown */ }
	},

	readOnlyNotice: function() {
		return this.canWrite === false
			? alertBox('error', [
				E('strong', {}, _('当前账户没有本页面的写权限')),
				E('p', {}, _('只能查看状态与自检结果；初始化预览（含 ARP 冲突探测）、准备、应用、导入、导出与退出等操作按钮已禁用。'))
			])
			: null;
	},

	fail: function(message) {
		this.feedback.replaceChildren(alertBox('error', [
			E('strong', {}, _('操作失败')),
			E('p', {}, [ api.safeText(message) ])
		]));
	},

	ok: function(message) {
		this.feedback.replaceChildren(alertBox('notice', [
			E('strong', {}, _('操作已受理')),
			E('p', {}, [ api.safeText(message) ])
		]));
	},

	confirmAction: function(message) {
		let self = this;
		if (this.pendingConfirmation)
			return Promise.resolve(false);
		var screen = this.screen;
		var status = this.status, restore = this.restore, actions = this.overviewActions;
		this.body.inert = true;
		return new Promise(function(resolve) {
			var finish = function(accepted) {
				if (self.pendingConfirmation !== finish)
					return;
				self.pendingConfirmation = null;
				self.body.inert = false;
				self.confirmation.replaceChildren();
				if (accepted && self.current === 'overview' && (self.offline || self.overviewActions !== actions ||
						self.status.phase !== status.phase || self.status.token !== status.token ||
						self.restore.declaration_phase !== restore.declaration_phase || self.restore.init_token !== restore.init_token)) {
					self.fail(_('设备状态已变化。请查看当前状态后再操作。'));
					accepted = false;
				}
				// Invalidate queued candidate callbacks before the awaiting
				// action itself resumes on the next microtask.
				if (accepted && self.current === 'overview')
					self.overviewActions = {};
				resolve(accepted && self.screen === screen);
			};
			self.pendingConfirmation = finish;
			var cancel = E('button', { type: 'button', 'class': 'cbi-button cbi-button-neutral', 'data-action': 'confirmation-cancel',
				click: function() { finish(false); } }, _('取消'));
			self.confirmation.replaceChildren(E('div', { 'class': 'alert-message notice', role: 'group', 'aria-label': _('操作确认') }, [
				E('strong', {}, _('操作确认')),
				E('p', {}, message),
				cancel, ' ', E('button', { type: 'button', 'class': 'cbi-button cbi-button-negative important', 'data-action': 'confirmation-accept',
					click: function() { finish(true); } }, _('确认继续'))
			]));
			if (typeof cancel.focus === 'function')
				cancel.focus();
		});
	},

	button: function(label, name, className, handler, needsWrite, busy) {
		let self = this;
		var actions = this.current === 'overview' ? this.overviewActions : null;
		busy = busy || this.busy;
		var node = E('button', {
			'class': 'cbi-button ' + (className || 'cbi-button-neutral'),
			'data-action': name,
			'click': ui.createHandlerFn(this, function() {
				if (self.pendingConfirmation || busy[name])
					return Promise.resolve();
				if (needsWrite !== false && (self.canWrite === false ||
						(actions && (self.statusWrite || self.offline || self.status.phase === 'corrupt' || self.overviewActions !== actions))))
					return Promise.resolve();
				busy[name] = true;
				node.disabled = true;
				return Promise.resolve(handler.call(self)).catch(function(error) {
					if (!actions || self.overviewActions === actions)
						self.fail(error && error.message || String(error));
				}).then(function() {
					busy[name] = false;
					/* Re-enable unless the account is known read-only. */
					if (needsWrite === false || self.canWrite !== false)
						node.disabled = false;
				});
			})
		}, label);
		if (needsWrite !== false && this.canWrite === false)
			node.disabled = true;
		return node;
	},

	clearPollTimer: function() {
		if (this.pollTimer != null) {
			window.clearTimeout(this.pollTimer);
			this.pollTimer = null;
		}
	},

	setScreen: function(name) {
		if (this.pendingConfirmation)
			this.pendingConfirmation(false);
		this.clearPollTimer();
		this.statusRequest = null;
		this.statusWrite = null;
		this.reconnectToken = null;
		this.clearRestoreFailure();
		this.current = name;
		this.restoreAck = null;
		this.screen = {};
		this.overviewActions = {};
	},

	declarationCommitUnsettled: function() {
		// An empty binding can belong to a new import interrupted before network preparation.
		return this.status.phase === 'confirmed' && this.restore.declaration_phase === 'installed' &&
			this.restore.init_token !== '';
	},

	preparedApplyFailure: function() {
		var st = this.status;
		var job = currentInitJob(st);
		return st.phase === 'prepared' && job && job.state === 'failed' ? job : null;
	},

	awaitingApplyStatus: function() {
		var st = this.status;
		var job = lifecycle.jobInfo(st);
		if (lifecycle.pollPhases[st.phase] === true || this.preparedApplyFailure() || hasApplyResult(st, this.applyIntent || job))
			return false;
		// The status command reads phase before reading the worker record.
		return !!(this.applyIntent || (job && (
			(st.phase === 'prepared' && job.kind === 'init') ||
			(job.kind === 'exit' && st.phase !== 'exited' && (job.state === 'done' ||
				(st.exit_candidate_available === true && job.state === 'running')))
		)));
	},

	statusInProgress: function() {
		return this.offline || !!this.prepareCheck || lifecycle.pollPhases[this.status.phase] === true || this.awaitingApplyStatus() ||
			this.declarationCommitUnsettled() || workerRunning(this.status);
	},

	needsPoll: function() {
		var active = this.status.active;
		return this.statusInProgress() || (this.status.phase === 'prepared' && !this.preparedApplyFailure()) || this.status.exit_candidate_available === true ||
			!!(active && [ 'waiting_for_boot_recovery', 'pending', 'retrying' ].indexOf(active.dns_boot_state) >= 0);
	},

	settleApplyIntent: function(exitCandidate) {
		var intent = this.applyIntent;
		if (!intent)
			return;
		var st = this.status;
		var job = lifecycle.jobInfo(st);
		var sameJob = job && job.kind === intent.kind && job.token === intent.token;
		if (st.token === intent.token) {
			// Only a full, fresh read can restore an interrupted login hint.
			// The destination must be the one reviewed before applying.
			if (intent.kind === 'init' && st.phase === 'pending' && st.management_address === intent.address &&
					(!job || sameJob) && !confirmationNotice(st))
				intent.allowReconnect = true;
			if ((hasApplyResult(st, intent) || (sameJob && this.preparedApplyFailure())) && !(sameJob && job.state === 'running'))
				this.applyIntent = null;
		}
		else if (intent.kind === 'init') {
			if (st.token && !sameJob)
				this.applyIntent = null;
		}
		else if (sameJob ? job.state === 'failed' : st.exit_candidate_available !== true ||
			(exitCandidate && exitCandidate.ok === true && exitCandidate.token && exitCandidate.token !== intent.token)) {
			this.applyIntent = null;
		}
	},

	settlePrepareCheck: function(candidate) {
		var check = this.prepareCheck;
		if (!check || !candidate || candidate.ok !== true || !TRANSACTION_TOKEN_RE.test(candidate.token) || candidate.token === check.previousToken)
			return;
		if (check.kind === 'exit' ? this.status.exit_candidate_available !== true :
				this.status.phase !== 'prepared' || this.status.token !== candidate.token)
			return;
		this.prepareCheck = null;
		if (this.feedback.contains(check.notice))
			this.feedback.replaceChildren(alertBox('notice', [
				E('strong', {}, _('设备报告了当前候选')),
				E('p', {}, _('请打开当前候选并重新审阅差异，再决定是否应用。'))
			]));
	},

	settleConfirmCheck: function() {
		var check = this.confirmCheck;
		if (!check)
			return;
		if (!this.feedback.contains(check.notice)) {
			this.confirmCheck = null;
			return;
		}
		if (!this.offline && this.status.token === check.token && this.status.phase === 'confirmed' && !this.status.confirmation_error) {
			this.confirmCheck = null;
			this.feedback.replaceChildren(alertBox('notice', [ E('p', {}, _('设备已确认本次网络变更。请查看状态自检。')) ]));
		}
	},

	suspendOverview: function() {
		if (this.current !== 'overview')
			return;
		this.offline = true;
		this.overviewActions = {};
		this.paintOverview();
	},

	readStatuses: function(stillCurrent) {
		// Either read can invalidate the last pair. Only a complete new pair
		// can authorize writes. Keep listening for rollback after a lost reply.
		var self = this;
		var lost = function() {
			if (stillCurrent())
				self.suspendOverview();
			return null;
		};
		var network = api.initStatus().then(function(st) {
			if (!stillCurrent())
				return st;
			if (!st || st.ok !== true)
				return lost();
			self.networkReport = st;
			if (self.applyIntent && st.phase)
				self.applyIntent.lastRead = st;
			retireReconnectHint(self, st, true);
			var previous = self.status;
			var before = lifecycle.jobInfo(previous) || {};
			var job = lifecycle.jobInfo(st) || {};
			if (self.offline || st.phase === 'corrupt' || st.phase !== previous.phase || st.token !== previous.token ||
					job.kind !== before.kind || job.token !== before.token || job.state !== before.state ||
					st.confirmation_error !== previous.confirmation_error ||
					st.exit_candidate_available !== previous.exit_candidate_available ||
					(st.phase === 'pending' && (st.management_address !== previous.management_address ||
						confirmationNotice(st) || (previous.http_confirmation_ready === true && st.http_confirmation_ready !== true))))
				self.suspendOverview();
			return st;
		}, lost);
		var declaration = api.restoreStatus().then(function(st) {
			if (!stillCurrent())
				return st;
			if (!st || st.ok !== true)
				return lost();
			self.declarationReport = st;
			if (self.offline || st.declaration_phase !== self.restore.declaration_phase || st.init_token !== self.restore.init_token)
				self.suspendOverview();
			return st;
		}, lost);
		return Promise.all([ network, declaration ]);
	},

	/* The reads are independent. After a write, discard any read started before its reply. */
	refreshStatus: function(afterWrite) {
		let self = this;
		if (this.current !== 'overview')
			return Promise.resolve();
		if (this.statusRequest && !afterWrite)
			return this.statusRequest;
		this.clearPollTimer();
		var update = function(replies, candidate) {
			if (self.statusRequest !== read)
				return;
			self.statusRequest = null;
			self.offline = !replies || !replies.every(function(reply) { return reply && reply.ok === true; });
			if (!self.offline) {
				self.status = replies[0];
				self.restore = replies[1];
				self.settleApplyIntent(candidate);
				self.settlePrepareCheck(candidate);
				self.settleConfirmCheck();
			}
			self.paintOverview();
		};
		var read = this.readStatuses(function() { return self.statusRequest === read; }).then(function(replies) {
			if (self.statusRequest !== read)
				return;
			if (!replies[1])
				return update(replies);
			var intent = self.applyIntent;
			var prepare = self.prepareCheck;
			var st = replies[0];
			var job = lifecycle.jobInfo(st);
			var readCandidate;
			// Exit status only reports candidate presence. Read its identity to detect a replacement.
			if (st && st.exit_candidate_available === true && (prepare && prepare.kind === 'exit' ||
					intent && intent.kind === 'exit' && st.token !== intent.token && (!job || job.token !== intent.token)))
				readCandidate = api.exitCandidate;
			else if (st && prepare && prepare.kind !== 'exit' && st.phase === 'prepared' && st.token && st.token !== prepare.previousToken)
				readCandidate = api.initCandidate;
			if (readCandidate)
				return readCandidate().then(function(candidate) { update(replies, candidate); }, function() { update(replies); });
			update(replies);
		}, function() { update(null); });
		this.statusRequest = read;
		return read;
	},

	syncPolling: function() {
		let self = this;
		if (this.current !== 'overview' || !this.needsPoll()) {
			this.clearPollTimer();
			return;
		}
		if (!this.statusRequest && this.pollTimer == null)
			this.pollTimer = window.setTimeout(function() {
				self.pollTimer = null;
				self.refreshStatus();
			}, POLL_INTERVAL_MS);
	},

	/* ---------- overview / status self check ---------- */

	showOverview: function(afterWrite) {
		if (this.current !== 'overview') {
			this.setScreen('overview');
			this.body.replaceChildren(E('p', {}, _('正在读取状态…')), this.applyReconnectHint() || '',
				this.prepareCheck ? this.reloadStatusControl() : '');
		}
		return this.refreshStatus(afterWrite);
	},

	paintOverview: function() {
		this.reconnectToken = null;
		this.body.replaceChildren(this.statusPanel(), this.phaseActions() || '', this.entryPanel(), this.readOnlyNotice() || '');
		this.syncPolling();
	},

	// A write supersedes open-candidate requests immediately. Keep polling,
	// but require a new pair of reads after the write to re-enable actions.
	beginStatusAction: function() {
		var action = { before: this.status, feedback: this.feedback.firstChild };
		this.statusWrite = action;
		this.overviewActions = {};
		this.paintOverview();
		return action;
	},

	finishStatusAction: function(action, reply) {
		if (this.statusWrite !== action)
			return;
		this.statusWrite = null;
		if (acceptStatusReport(action.before, this.networkReport, reply)) {
			this.networkReport = reply;
			if (this.applyIntent)
				this.applyIntent.lastRead = reply;
			retireReconnectHint(this, reply, true);
		}
		this.suspendOverview();
		return this.refreshStatus(true);
	},

	actionSuccess: function(action, reply, successText) {
		if ((reply.phase || reply.operation === 'init-status') && (!reply.phase || reply.phase === 'corrupt' ||
				!reply.token || reply.token !== action.before.token || statusEvidenceChanged(action.before, this.networkReport, reply))) {
			this.feedback.replaceChildren(alertBox('notice', [
				E('p', {}, _('无法核实本次操作对应的网络记录。请以重新读取的状态为准，勿重复提交。'))
			]));
			return;
		}
		this.ok(successText || reply.message || _('操作已完成，结果见状态自检。'));
	},

	statusAction: function(call, errorText, successText) {
		let self = this;
		var action = this.beginStatusAction();
		return call.then(function(reply) {
			if (self.statusWrite === action && self.feedback.firstChild === action.feedback) {
				if (!reply || reply.ok !== true)
					self.fail(reply && (reply.error || reply.message) || errorText);
				else
					self.actionSuccess(action, reply, successText);
			}
			return reply;
		}, function(error) {
			if (self.statusWrite === action && self.feedback.firstChild === action.feedback)
				self.fail(error && error.message || errorText);
		}).then(function(reply) { return self.finishStatusAction(action, reply); });
	},

	reloadStatusControl: function() {
		return E('p', {}, [
			_('设备可能仍在处理。若状态长时间没有更新，可以重新加载页面并核对当前状态。'),
			' ', this.button(_('重新加载页面'), 'reload-page', 'cbi-button-neutral', function() {
				window.location.reload();
			}, false)
		]);
	},

	statusPanel: function() {
		var st = this.offline ? this.networkReport : this.status;
		var notice = confirmationNotice(st);
		var info = notice || lifecycle.phaseInfo(st.phase);
		var awaitingApply = this.awaitingApplyStatus();
		var nodes = [];
		if (this.offline) {
			var declaration = this.declarationReport;
			nodes.push(alertBox('error', [
				E('strong', {}, _('状态未知')),
				E('p', {}, _('暂时无法读取完整状态。下方分别列出最近收到的记录，可能来自不同时间。请勿重复提交。页面会自动重试，也可点击“重新检测状态”。')),
				st.ok === true && st.phase && st.phase !== 'corrupt'
					? rowItem(_('最近的网络记录'), lifecycle.phaseInfo(st.phase).label) : null,
				notice ? rowItem(_('记录中的确认提示'), notice.label) : null,
				declaration.ok === true && declaration.declaration_phase && declaration.declaration_phase !== 'absent'
					? rowItem(_('最近的导入声明记录'), declaration.declaration_phase, _('待两项状态都能核实后再操作。')) : null
			]));
		}
		if (st.ok === true && st.phase === 'corrupt') {
			nodes.push(alertBox('error', [
				E('strong', {}, this.offline ? _('上次读取发现事务记录损坏') : _('初始化事务记录损坏')),
				rowItem(_('阶段记录'), st.phase, st.phase_error),
				st.message ? E('p', {}, [ api.safeText(st.message) ]) : '',
				E('p', {}, _('当前管理地址和回滚结果未知。请保留现有连接和恢复记录，勿重复应用。重新检测后若仍报错，请通过带外入口核对系统日志。'))
			]));
			awaitingApply = false;
		}
		else if (!this.offline && awaitingApply)
			nodes.push(alertBox('notice', [
				E('strong', {}, _('等待设备报告提交状态')),
				E('p', {}, _('设备尚未报告明确进度。页面会继续检测，请勿重复提交。'))
			]));
		else if (!this.offline)
			nodes.push(E('div', { 'class': 'alert-message ' + info.tone, 'id': 'routepolicy-phase' }, [
				E('strong', {}, [ _('当前状态：') + info.label ]),
				E('p', {}, info.text)
			]));
		if (!this.offline && !awaitingApply && workerRunning(st) && lifecycle.pollPhases[st.phase] !== true)
			nodes.push(alertBox('notice', [ E('p', {}, _('后台仍有任务在运行。请等待任务收尾，核对本页更新后再操作。')) ]));
		if (this.prepareCheck)
			nodes.push(alertBox('notice', [ E('p', {}, _('准备请求结果待核实。页面会检测当前候选，请勿重复准备。')) ]));
		if (awaitingApply || this.prepareCheck)
			nodes.push(this.reloadStatusControl());
		var active = st.active;
		if (!this.offline && active && active.dns_boot_state && active.dns_boot_state !== 'ready') {
			var bootStates = {
				waiting_for_boot_recovery: _('等待启动恢复'),
				pending: _('正在恢复'),
				retrying: _('启动检查失败，正在等待重试'),
				resolver_conflict: _('系统解析配置冲突'),
				requires_explicit_initialization: _('需要重新初始化 DNS')
			};
			nodes.push(alertBox('warning', [
				E('strong', {}, _('已确认配置的 DNS 状态')),
				E('p', {}, bootStates[active.dns_boot_state] || _('设备返回未知恢复状态')),
				active.failed_stage ? rowItem(_('启动失败阶段'), api.safeText(active.failed_stage)) : null
			]));
		}
		var extras = [];
		var reconnectHint = this.offline && this.applyReconnectHint();
		if (reconnectHint)
			nodes.push(reconnectHint);
		var job = lifecycle.jobInfo(st);
		var recovering = st.ok === true && [ 'rolling_back', 'rolled_back', 'conflict' ].indexOf(st.phase) >= 0 &&
			(this.offline ? !this.applyIntent || st.token === this.applyIntent.token : !awaitingApply && !this.prepareCheck);
		if (recovering) {
			extras.push(rowItem(this.offline ? _('记录中的失败阶段') : _('本次失败阶段'), recoveryCause(st.failed_stage), st.failed_stage));
			if (this.offline && st.phase === 'conflict')
				extras.push(conflictChecks(st, true));
			var matchingJob = job && typeof st.token === 'string' && TRANSACTION_TOKEN_RE.test(st.token) && job.token === st.token;
			if (matchingJob && job.kind === 'exit')
				extras.push(rowItem(_('退出接管'), _('当前地址未知'), st.phase === 'rolled_back'
					? _('已记录网络回滚，退出收尾是否完成仍需核对。若失联，请核对接管前的管理入口或使用带外控制台。')
					: _('设备正在尝试恢复接管前的网络。请保留现有连接，核对恢复记录和冲突。')));
			else if (matchingJob && job.kind === 'init')
				extras.push(rowItem(_('本次候选地址'), st.management_address || _('未记录'), st.phase === 'rolled_back'
					? _('候选已撤回。当前地址未知，若失联请尝试变更前的管理地址或带外入口。')
					: _('当前地址未知。请保留现有管理连接，先核对恢复状态。')));
			else
				extras.push(rowItem(_('恢复记录中的管理地址'), st.management_address || _('未记录'),
					_('当前地址未知，无法从记录确认操作类型。请保留现有连接。若是初始化回滚，请核对变更前的管理地址。若是退出接管，请核对接管前的入口与退出进度。失联时可用带外控制台。')));
		}
		else if (st.management_address && !reconnectHint) {
			if (!this.offline && st.phase === 'confirmed')
				extras.push(rowItem(_('确认时的管理地址'), st.management_address));
			else
				extras.push(rowItem(_('候选管理地址'), st.management_address,
					!this.offline && st.phase === 'pending' && !notice ? _('确认前请先在该地址重新登录。') : _('仅为候选记录，当前地址未知。')));
		}
		if (!this.offline && (st.phase === 'pending' || st.phase === 'applying') && Number.isInteger(st.remaining_seconds)) {
			if (st.remaining_seconds > 0)
				extras.push(rowItem(_('剩余确认时间（秒）'), String(st.remaining_seconds), _('倒计时以后端为准。超时未确认时设备会自动回滚。')));
			else if (st.phase === 'applying' && st.remaining_seconds === 0)
				extras.push(rowItem(_('确认窗口'), _('已结束'), _('请等待设备报告处理结果，请勿重复应用。')));
		}
		if (!this.offline && !this.statusWrite && st.phase === 'pending' && !notice) {
			extras.push(rowItem(_('HTTP 连接确认'), st.http_confirmation_ready === true ? _('后端已就绪，可立即确认') : _('尚未就绪：请先在新管理地址重新登录，再等待按钮可用')));
			if (st.confirmation_transport)
				extras.push(rowItem(_('确认通道'), st.confirmation_transport === 'trusted-luci-or-ssh'
					? _('trusted-luci-or-ssh：本页面仅经 HTTP 确认入口提交，需真实连接候选管理地址并具备写权限与 CSRF 会话')
					: st.confirmation_transport, _('即使按钮可用，地址不符或无写权限时后端仍会拒绝并保持待确认。')));
		}
		if (st.stage)
			extras.push(rowItem(recovering || this.offline ? _('最后记录的步骤') : _('当前阶段'), st.stage));
		if (!recovering && st.failed_stage)
			extras.push(rowItem(_('失败阶段'), st.failed_stage));
		if (st.prepared_expired_reason)
			extras.push(rowItem(_('候选过期原因'), st.prepared_expired_reason));
		if (st.verification_error)
			extras.push(rowItem(_('验证错误'), st.verification_error));
		if (st.link_error)
			extras.push(rowItem(_('链路错误'), st.link_error));
		if (st.policy_error)
			extras.push(rowItem(_('策略错误'), st.policy_error));
		if (st.link_restore_error)
			extras.push(rowItem(_('链路恢复错误'), st.link_restore_error));
		if (st.policy_restore_error)
			extras.push(rowItem(_('出站策略恢复错误'), st.policy_restore_error));
		if (st.deferred_services)
			extras.push(rowItem(_('延迟处理的服务'), st.deferred_services));
		if (st.source_bootstrap === true)
			extras.push(rowItem(_('清单来源'), _('启动引导进行中'), _('首次应用会先准备来源再激活策略。')));
		if (st.confirmation_error) {
			var advice = '';
			if (!this.offline && !this.statusWrite && st.phase === 'confirmed' && st.token && !workerRunning(st))
				advice = _('请使用下方“完成确认收尾”入口处理。');
			else if (!this.offline && !this.statusWrite && st.phase === 'pending' && !notice)
				advice = _('可以在确认窗口内按提示重新确认；超时后会自动回滚。');
			else if (!this.offline && st.phase === 'rolled_back')
				advice = _('本次配置已回滚。请检查失败原因，再决定是否重新准备。');
			extras.push(rowItem(_('确认错误（持久）'), st.confirmation_error, advice));
		}
		if (st.conflicts)
			extras.push(E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('冲突记录')),
				E('div', { 'class': 'cbi-value-field' }, preBlock(st.conflicts))
			]));
		if (job)
			extras.push(rowItem(_('后台任务'), (job.kind || '—') + ' / ' + (job.state || '—'), job.error || _('无错误信息')));
		if (extras.length)
			nodes.push(E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('状态自检详情')) ].concat(extras)));
		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-status-panel' }, nodes);
	},

	/* Build the re-login URL from the backend-supplied legal IPv4 and the
	 * CURRENT page scheme/port: never force https onto an http deployment and
	 * never drop a custom port. Only http/https schemes are produced. */
	reconnectUrl: function(address) {
		if (!lifecycle.isIPv4(String(address)))
			return null;
		var location = window.location || {};
		var scheme = location.protocol === 'http:' ? 'http' : 'https';
		var port = String(location.port || '');
		if ((scheme === 'http' && port === '80') || (scheme === 'https' && port === '443'))
			port = '';
		return scheme + '://' + address + (port ? ':' + port : '') + L.url('admin/services/routepolicy/wizard');
	},

	applyReconnectHint: function() {
		var address = this.applyIntent && this.applyIntent.allowReconnect && this.applyIntent.address;
		var url = this.reconnectUrl(address);
		if (url)
			this.reconnectToken = this.applyIntent.token;
		return url ? alertBox('notice', [
			E('strong', {}, _('刚审阅的候选管理地址')),
			E('p', {}, E('a', { href: url, target: '_blank', rel: 'noopener' }, address)),
			E('p', {}, _('若原地址无法访问，可以尝试在此地址重新登录。是否已生效以设备报告的状态为准。'))
		]) : null;
	},

	phaseActions: function() {
		let self = this;
		var st = this.status || {};
		var nodes = [];
		if (this.offline)
			return null;
		if (this.statusWrite)
			return alertBox('notice', [ E('p', {}, _('请求已发出，正在等待设备回复。请勿重复提交。')) ]);
		if (st.phase === 'corrupt')
			return this.declarationPanel(st);
		var finishing = workerRunning(st);
		var awaitingApply = this.awaitingApplyStatus();

		if (st.phase === 'pending' && !confirmationNotice(st)) {
			this.reconnectToken = st.token;
			var address = st.management_address || _('见状态详情');
			var reconnectUrl = this.reconnectUrl(address);
			var reconnectLink = reconnectUrl
				? E('p', {}, E('a', { href: reconnectUrl, target: '_blank', rel: 'noopener' },
					_('在新管理地址打开本页面（重新登录后继续确认）')))
				: null;
			nodes.push(E('div', { 'class': 'cbi-section', 'id': 'routepolicy-pending-confirm' }, [
				E('h3', {}, _('连接确认（只确认管理连通，不代替出口验证）')),
				E('p', { 'class': 'cbi-section-descr' }, _('应用已把路由器切换到候选配置。本步只证明管理员能通过候选管理地址访问本页面，不证明默认/策略出口可用；确认后由后端执行真实的出口检查（两路出口 DNS 探测、规则与集合装载），结果显示在“生效与健康检查”。确认只在本页面完成，不需要 SSH。')),
				rowItem(_('新管理地址'), address, _('确认请求必须来自该地址的真实登录连接；地址不符时确认会被拒绝并保持待确认。地址断线后仍在本页展示。')),
				rowItem(_('终端 IPv4 网关 / DNS'), address, _('终端的网关与 DNS 应指向该地址（按候选实际值，或由现有 DHCP 服务下发）；单臂模式下主路由仍是本设备的上游网关。本页面不修改终端设置。')),
				reconnectLink,
				st.http_confirmation_ready === true
					? this.button(_('我已重新连接，确认生效'), 'http-confirm', 'cbi-button-apply important', function() {
						if (self.reconnectToken === st.token && self.status === st && !self.offline)
							return self.confirmConnected(st.token);
					})
					: E('p', { 'class': 'alert-message notice' }, _('后端尚未允许 HTTP 确认。请稍候或先在新地址重新登录；本页面不会通过其他通道伪造确认。'))
			]));
		}
		else if (this.prepareCheck) {
			return null;
		}
		else if (st.phase === 'prepared') {
			var job = lifecycle.jobInfo(st);
			var failure = this.preparedApplyFailure();
			var cancelToken = st.token && (!this.applyIntent || this.applyIntent.token === st.token) &&
				(!job || job.kind !== 'init' || job.token === st.token) ? st.token : null;
			nodes.push(E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, failure ? _('设备已拒绝应用候选') : awaitingApply ? _('候选提交状态待核实') : _('已准备的候选')),
				E('p', { 'class': 'cbi-section-descr' }, failure ? _('请查看后台任务的失败原因，取消这份候选并重新预览。') : awaitingApply
					? (cancelToken ? _('若想放弃，可以请求取消。设备仅在候选仍未应用时允许取消。') : _('请等待设备核实当前候选。'))
					: _('请先查看差异再决定是否应用。若刚提交过，请等待状态更新。')),
				!failure && !awaitingApply ? this.button(_('查看候选并准备应用'), 'view-candidate', 'cbi-button-action', function() {
					return self.openPreparedView();
				}) : '',
				' ',
				cancelToken ? this.button(_('取消已准备的候选'), 'cancel-candidate', 'cbi-button-negative', async function() {
					if (!await self.confirmAction(_('只取消这份尚未应用的候选。若它已经开始应用或被替换，取消将被拒绝。继续吗？')))
						return;
					return self.statusAction(api.initCancel(cancelToken), _('后端拒绝取消候选'), _('已取消这份候选。'));
				}) : E('p', {}, _('无法识别这份候选，请重新检测状态后再取消。'))
			]));
		}
		else if (awaitingApply) {
			return null;
		}
		else if (st.phase === 'expired' && !finishing) {
			nodes.push(E('div', { 'class': 'cbi-section' }, [
				E('p', { 'class': 'cbi-section-descr' }, _('候选已过期，需要重新生成预览并准备。')),
				this.button(_('重新进入首次配置向导'), 'restart-init', 'cbi-button-neutral', function() {
					self.initFormScreen();
				})
			]));
		}
		else if (st.phase === 'confirmed') {
			var declarationPending = st.token && this.declarationCommitUnsettled() && this.restore.init_token === st.token;
			if (!finishing && (st.confirmation_error || declarationPending)) {
				nodes.push(E('div', { 'class': 'cbi-section', 'id': 'routepolicy-confirm-finish' }, [
					E('h3', {}, _('确认收尾未完成')),
					E('p', { 'class': 'cbi-section-descr' }, st.confirmation_error
						? _('网络已经确认，不会自动回滚。收尾步骤失败，可以重试。')
						: _('网络已经确认，正在等候导入声明的最终状态。若长时间没有更新，可以重试收尾。')),
					st.token ? this.button(_('完成确认收尾'), 'confirm-finish', 'cbi-button-negative important', async function() {
						if (!await self.confirmAction(_('只完成这次已确认操作的收尾，不会重新应用或回滚网络。继续吗？')))
							return;
						return self.statusAction(api.initFinish(st.token), _('后端拒绝收尾恢复'), _('确认收尾已完成。'));
					}) : E('p', {}, _('无法识别本次确认，请重新检测状态后再试。'))
				]));
			}
			nodes.push(this.healthPanel(st));
		}
		else if (st.phase === 'conflict') {
			var conflictNodes = [
				E('h3', {}, _('冲突处理')),
				conflictChecks(st),
				!st.conflicts ? E('p', {}, _('设备未提供具体冲突记录。请核对恢复错误和系统日志，确认后再尝试恢复。')) : null,
				E('p', { 'class': 'cbi-section-descr' }, _('网络事务处于冲突状态：请先恢复网络事务让其收敛；存在导入声明时，收敛完成后按页面提示再处理声明。恢复不会覆盖外部修改，会逐字段保留并报告。')),
				finishing ? null : this.button(_('恢复当前事务'), 'init-recover', 'cbi-button-negative', async function() {
					if (!await self.confirmAction(_('将让后端尝试收敛当前事务（恢复或回滚）。继续吗？')))
						return;
					return self.statusAction(api.initRecover(), _('恢复被后端拒绝'));
				})
			];
			nodes.push(E('div', { 'class': 'cbi-section' }, conflictNodes));
		}

		if (st.exit_candidate_available === true && !this.statusInProgress())
			nodes.push(E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('已准备的退出候选')),
				E('p', { 'class': 'cbi-section-descr' }, _('后端已准备好退出候选。点击后重新取回（含服务恢复差异），经危险确认后才会执行退出。')),
				this.button(_('查看退出候选并准备执行'), 'view-exit-candidate', 'cbi-button-action', function() {
					var overviewActions = self.overviewActions;
					return api.exitCandidate().then(function(payload) {
						if (self.overviewActions !== overviewActions || self.pendingConfirmation || self.statusInProgress())
							return;
						if (!payload || payload.ok !== true)
							throw new Error(payload && (payload.error || payload.message) || _('读取退出候选失败'));
						self.renderPrepared(payload, 'exit');
					});
				})
			]));

		var declarationPanel = this.declarationPanel(st);
		if (declarationPanel)
			nodes.push(declarationPanel);

		return nodes.length ? E('div', { 'id': 'routepolicy-phase-actions' }, nodes) : E('span', { style: 'display:none' });
	},

	declarationPanel: function(st) {
		let self = this;
		var decl = this.restore && this.restore.declaration_phase;
		if (!decl || decl === 'absent' || decl === 'rolled_back' || decl === 'committed')
			return null;
		if (st.phase === 'prepared')
			return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-declaration-panel' }, [
				E('h3', {}, _('导入的恢复声明')),
				E('p', { 'class': 'alert-message notice' }, [
					E('strong', {}, _('请先取消已准备的网络候选')),
					E('p', {}, _('请先使用上方“取消已准备的候选”，再撤销导入的声明。'))
				])
			]);
		var networkBusy = lifecycle.pollPhases[st.phase] === true || st.phase === 'conflict' ||
			st.phase === 'corrupt' || workerRunning(st);
		if (networkBusy)
			return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-declaration-panel' }, [
				E('h3', {}, _('导入的恢复声明')),
				E('p', { 'class': 'alert-message notice' }, [
					E('strong', {}, [ _('声明等待网络收敛（%s）').format(decl) ]),
					E('p', {}, st.phase === 'corrupt'
						? _('请保留声明和恢复记录。先核对网络事务，待状态恢复后再处理声明。')
						: _('网络配置完成或恢复后，可在这里处理导入的声明。'))
				])
			]);
		if (this.declarationCommitUnsettled())
			return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-declaration-panel' }, [
				E('h3', {}, _('导入的恢复声明')),
				E('p', { 'class': 'alert-message notice' }, _('网络已确认，但声明还没有报告完成。页面会继续检测状态。'))
			]);
		var preparing = decl === 'preparing';
		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-declaration-panel' }, [
			E('h3', {}, preparing ? _('导入声明有未完成的准备') : _('导入的恢复声明待处理')),
			E('p', { 'class': 'cbi-section-descr' }, [ preparing
				? _('上次准备中断（%s），声明文件尚未修改，可以取消候选。如果系统正忙，请稍后重试。').format(decl)
				: _('当前存在已导入但未撤销的声明（%s）。后端在完成或撤销前会拒绝新的准备、退出或恢复。撤销将逐文件恢复声明原值，不覆盖外部修改。').format(decl) ]),
			this.button(preparing ? _('取消残留的导入声明') : _('撤销已导入的声明'), 'restore-recover', 'cbi-button-negative important', async function() {
				if (!await self.confirmAction(preparing
						? _('将让后端取消残留的导入候选（该阶段未修改声明文件）。继续吗？')
						: _('将让后端逐文件撤销导入的声明，不覆盖外部修改。继续吗？')))
					return;
				return self.statusAction(api.restoreRecover(), _('撤销被后端拒绝'));
			})
		]);
	},

	healthPanel: function(st) {
		var health = st && st.health;
		if (!health || typeof health !== 'object')
			return E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('生效与健康检查')),
				alertBox('notice', [
					E('strong', {}, _('后端尚未返回本次确认的健康检查数据')),
					E('p', {}, _('健康项属于事务验收检查：缺失字段或快照不视为端到端全部通过，本页面不会显示全绿。'))
				])
			]);
		var rows = [];
		var topology = health.topology && typeof health.topology === 'object' ? health.topology : null;
		if (topology) {
			if (topology.management_address)
				rows.push(rowItem(_('实际管理地址'), topology.management_address));
			var interfaces = topology.interfaces || {};
			if (typeof interfaces.access === 'string' && typeof interfaces.default === 'string')
				rows.push(rowItem(_('拓扑模式'), interfaces.access === interfaces.default
					? _('单臂（接入与默认出口共用接口 ') + interfaces.access + '）'
					: _('独立（默认出口 ') + interfaces.default + '）',
					_('来自后端确认后的健康检查记录；角色名以该记录为准。')));
			[ 'access', 'default', 'policy' ].forEach(function(role) {
				if (interfaces[role] != null)
					rows.push(rowItem(_('接口（' + role + '）'), typeof interfaces[role] === 'object' ? JSON.stringify(interfaces[role]) : interfaces[role]));
			});
			if (topology.default_egress != null)
				rows.push(rowItem(_('默认出口验证'), topology.default_egress));
		}
		if (health.policy_egress != null)
			rows.push(rowItem(_('策略出口验证'), health.policy_egress));
		if (health.rules_loaded != null)
			rows.push(rowItem(_('分流规则装载（classify 链）'), health.rules_loaded === true ? _('已装载') : String(health.rules_loaded)));
		if (health.sets_loaded != null)
			rows.push(rowItem(_('nft 域名/静态集合装载'), health.sets_loaded === true ? _('已装载') : String(health.sets_loaded)));
		var queryNodes = [];
		var queries = Array.isArray(health.dns_queries) ? health.dns_queries : [];
		var failedQueries = 0, waitingDns = false;
		for (var i = 0; i < queries.length; i++) {
			var query = queries[i] || {};
			var rcode = String(query.rcode == null ? '' : query.rcode);
			/* Probes use reserved .test domains: NXDOMAIN still proves the
			 * managed DNS path answers; only missing/other rcodes fail. */
			var answered = rcode === 'NOERROR' || rcode === 'NXDOMAIN';
			if (rcode === 'WAIT_DHCP')
				waitingDns = true;
			else if (!answered)
				failedQueries++;
			var verdictText = rcode === 'NOERROR' ? 'NOERROR（收到响应）'
				: rcode === 'NXDOMAIN' ? 'NXDOMAIN（无 A 结果，保留 .test 探针域）'
				: rcode === 'WAIT_DHCP' ? _('等待 DHCP 下发 DNS，尚未探测') : rcode;
			queryNodes.push(E('div', { 'class': 'tr', 'data-check': answered ? 'pass' : rcode === 'WAIT_DHCP' ? 'waiting' : 'fail' }, [
				E('div', { 'class': 'td' }, [ api.safeText(query.group) ]),
				E('div', { 'class': 'td' }, [ api.safeText(query.transport) ]),
				E('div', { 'class': 'td' }, [ (answered ? '✓ ' : rcode === 'WAIT_DHCP' ? '' : '✗ ') + verdictText ])
			]));
		}
		if (queryNodes.length)
			rows.push(E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('DNS 查询证据（TCP/UDP）')),
				E('div', { 'class': 'cbi-value-field' }, E('div', { 'class': 'table cbi-section-table' }, [
					E('div', { 'class': 'tr table-titles' }, [
						E('div', { 'class': 'th' }, _('解析组')),
						E('div', { 'class': 'th' }, _('传输')),
						E('div', { 'class': 'th' }, _('结果'))
					])
				].concat(queryNodes)))
			]));
		var incomplete = !topology || health.policy_egress !== 'verified' ||
			failedQueries > 0 || !queries.length || health.rules_loaded !== true || health.sets_loaded !== true ||
			(topology.default_egress != null && topology.default_egress !== 'verified');
		var verdict = incomplete
			? alertBox('error', [ E('strong', {}, _('部分检查未通过或未提供')), E('p', {}, _('以上为后端事务验收检查的真实证据；存在未验证项时不显示全绿。')) ])
			: waitingDns ? alertBox('warning', [ _('部分解析组正在等待 DHCP 下发 DNS，暂时无法解析。') ])
			: alertBox('notice', [ E('strong', {}, _('后端事务验收检查全部通过')), E('p', {}, _('仅代表本次事务验收检查通过，不额外宣称未检查的能力。')) ]);
		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-health' }, [
			E('h3', {}, _('生效与健康检查')),
			E('p', { 'class': 'cbi-section-descr' }, _('以下数据仅来自后端在当前启动内的真实检查（拓扑、DNS TCP/UDP、规则出口证据）；缺失即按未通过显示。'))
		].concat(rows).concat([ verdict ]));
	},

	entryPanel: function() {
		let self = this;
		var busyPhase = !!this.statusWrite || this.statusInProgress() || this.status.phase === 'corrupt';
		var retainedRestore = (this.offline ? this.declarationReport : this.restore).candidate_pending === true;
		/* A confirmed takeover switches topology through the same transaction flow
		 * instead of a "first-time" entry. */
		var active = this.status.active;
		var switching = this.status.phase === 'confirmed' || !!(active && TRANSACTION_TOKEN_RE.test(active.token));
		var nodes = [
			E('h3', {}, _('操作入口')),
			E('p', { 'class': 'cbi-section-descr' }, busyPhase
				? _('请等待状态更新后再开始新的向导流程。')
				: switching
					? _('已有确认配置。切换网络模式或更换普通出口会复用同一套只读预览、准备、应用与新管理地址重新登录确认流程；超时未确认同样自动回滚。')
					: _('选择一个入口。所有入口都会先读取后端状态，再进入只读预览。'))
		];
		var refresh = this.button(_('重新检测状态'), 'refresh-status', 'cbi-button-neutral', function() {
			return self.refreshStatus();
		}, false);
		var initButton = this.button(switching ? _('切换网络模式') : _('首次配置向导'), switching ? 'open-switch' : 'open-init', 'cbi-button-apply', function() {
			self.initFormScreen();
		});
		var restoreButton = this.button(_('导入恢复'), 'open-restore', 'cbi-button-apply', function() {
			self.openRestore();
		});
		var exitButton = this.button(_('退出'), 'open-exit', 'cbi-button-negative', function() {
			self.openExit();
		});
		if (busyPhase) {
			initButton.disabled = true;
			restoreButton.disabled = true;
			exitButton.disabled = true;
		}
		nodes.push(refresh, ' ', initButton, ' ', restoreButton, ' ', exitButton);
		if (retainedRestore)
			nodes.push(E('p', { 'class': 'alert-message notice' }, busyPhase
				? _('最近的记录显示设备保留了一份导入声明。请等待状态恢复后再查看。')
				: _('设备保留了一份导入声明，可在“导入恢复”中查看。')));
		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-entry-panel' }, nodes);
	},

	confirmConnected: function(token) {
		let self = this;
		if (!token) {
			self.fail(_('无法识别本次网络变更，请重新检测状态后再确认。'));
			return Promise.resolve();
		}
		var action = this.beginStatusAction();
		var canReport = function() {
			return self.statusWrite === action && self.networkReport.token === token && self.feedback.firstChild === action.feedback;
		};
		/* The controller reads http.formvalue: the confirmation must be sent as a
	 * real form body (multipart FormData), never JSON and never in the URL. */
		var form = new FormData();
		form.append('token', L.env.token);
		form.append('transaction_token', token);
		return request.post(L.url('admin/services/routepolicy/confirm'), form, { timeout: 30000 }).then(function(response) {
			var body = response && typeof response.json === 'function'
				? response.json()
				: Promise.resolve(response);
			return Promise.resolve(body).then(function(reply) {
				if (!reply || (reply.ok !== true && reply.ok !== false))
					throw new Error(_('设备未返回明确的连接确认结果。'));
				if (reply.token !== undefined && reply.token !== token)
					throw new Error(_('确认回复与本次候选不匹配。'));
				// A refusal can follow rollback and need not carry a token or phase.
				// Only a fresh status can justify offering this address again.
				if (self.statusWrite === action)
					withdrawReconnect(self, token);
				if (!canReport())
					return reply;
				if (reply.ok === true)
					self.actionSuccess(action, reply, _('后端已受理连接确认；正在完成确认与健康检查，结果以状态自检为准。'));
				else
					self.fail(_('连接确认被后端拒绝：') + (reply.error || reply.message || _('未返回原因')));
				return reply;
			});
		}).catch(function(error) {
			if (!canReport())
				return;
			var notice = alertBox('notice', [
				E('strong', {}, _('连接确认结果待核实')),
				E('p', {}, _('未收到明确回复。请以设备报告的状态为准。')),
				E('p', {}, [ api.safeText(error && error.message) ])
			]);
			self.confirmCheck = { token: token, notice: notice };
			self.feedback.replaceChildren(notice);
			self.settleConfirmCheck();
		}).then(function(reply) { return self.finishStatusAction(action, reply); });
	},

	openPreparedView: function() {
		let self = this;
		var overviewActions = this.overviewActions;
		return api.initCandidate().then(function(payload) {
			if (self.overviewActions !== overviewActions || self.pendingConfirmation || self.statusInProgress() || self.preparedApplyFailure() || self.status.phase !== 'prepared')
				return;
			if (!payload || payload.ok !== true)
				throw new Error(payload && (payload.error || payload.message) || _('读取已准备候选失败'));
			/* Derive the kind from authoritative state, not browser memory: a
			 * prepared candidate bound to a pending declaration is a restore
			 * candidate (its apply is still the same init transaction). */
			var decl = self.restore && self.restore.declaration_phase;
			var kind = (self.status && self.status.phase === 'prepared' && decl &&
				[ 'preparing', 'installing', 'installed', 'recovering', 'prepared' ].indexOf(decl) >= 0) ? 'restore' : 'init';
			self.renderPrepared(payload, kind);
		});
	},

	/* ---------- first-time configuration ---------- */

	initFormScreen: function() {
		let self = this;
		this.setScreen('init-form');
		var screen = this.screen;
		// Ask before leaving if a cached editor cannot register its check.
		screen.hasRuleDraft = () => true;
		this.discover = null;
		this.form = null;
		this.confirmed = null;
		this.interfacesByName = null;
		var discoverSection = E('div', { 'class': 'cbi-section', 'id': 'routepolicy-discover' }, [
			E('h3', {}, _('设备与接口自检')),
			E('p', { 'class': 'cbi-section-descr' }, _('正在读取设备与接口自检数据（只读）…'))
		]);
		var formSection = E('div', {});
		var previewButton = this.button(_('生成只读预览'), 'make-preview', 'cbi-button-apply important', function() {
			return self.makeInitPreview();
		});
		var backButton = this.button(_('返回状态总览'), 'back-overview-init', 'cbi-button-neutral', async function() {
			if (self.screen !== screen || self.busy['save-rules'] || self.busy['save-sources'])
				return;
			if (screen.hasRuleDraft() && !await self.confirmAction(_('返回状态总览会丢弃尚未保存的人工规则草稿。确认返回？')))
				return;
			return self.showOverview();
		}, false);
		this.body.replaceChildren(
			discoverSection,
			formSection,
			this.rulesAndSourcesSection(function(saving) {
				previewButton.disabled = saving || self.canWrite === false;
				backButton.disabled = saving;
			}),
			E('div', { 'class': 'cbi-page-actions', 'style': 'display:flex;gap:.5rem;margin:.75rem 0' }, [
				previewButton,
				backButton
			])
		);
		this.runDiscover(discoverSection, formSection);
	},

	runDiscover: function(section, formSection, mappingBox) {
		let self = this;
		var screen = this.screen;
		var isCurrent = function() { return self.screen === screen && (!mappingBox || mappingBox.contains(formSection)); };
		return api.initDiscover().then(function(discover) {
			if (!isCurrent())
				return;
			self.discover = discover || {};
			/* Roles of a confirmed instance come from the backend summary; devices,
			 * addresses and effective gateways stay netifd's. Absent/null degrades
			 * to a first-time form. */
			self.confirmed = lifecycle.confirmedRoles(self.discover);
			self.renderDiscover(section);
			formSection.replaceChildren(self.topologyForm());
		}, function(error) {
			if (!isCurrent())
				return;
			section.replaceChildren(
				E('h3', {}, _('设备与接口自检')),
				alertBox('error', [
					E('strong', {}, _('自检数据读取失败')),
					E('p', {}, [ api.safeText(error && error.message || String(error)) ])
				])
			);
		});
	},

	renderDiscover: function(section) {
		var d = this.discover || {};
		var nodes = [ E('h3', {}, _('设备与接口自检')) ];
		var missing = Array.isArray(d.missing_dependencies) ? d.missing_dependencies : [];
		if (missing.length)
			nodes.push(alertBox('error', [
				E('strong', {}, [ _('缺少依赖：') + missing.join('、') ]),
				E('p', {}, _('缺少上述命令时后端会拒绝初始化；请先安装依赖再继续。'))
			]));
		if (d.ok !== true)
			nodes.push(alertBox('error', [ E('p', {}, _('后端自检未全部通过（ok=false），以下信息仅供排查；预览仍由后端做权威校验。')) ]));
		var observations = d.observations || {};
		var obs = [];
		if (observations.fw4)
			obs.push(rowItem(_('fw4 配置检查'), observations.fw4));
		if (observations.mark_table_preflight)
			obs.push(rowItem(_('mark/路由表预检'), observations.mark_table_preflight));
		if (observations.dns_listeners)
			obs.push(rowItem(_('53 端口监听'), observations.dns_listeners));
		if (obs.length)
			nodes.push(E('div', {}, obs));
		if (observations.warning)
			nodes.push(alertBox('notice', [ E('p', {}, [ observations.warning ]) ]));
		var interfaces = lifecycle.netifdInterfaces(d);
		var confirmed = this.confirmed;
		if (confirmed)
			nodes.push(E('div', { 'class': 'alert-message notice', 'id': 'routepolicy-confirmed-topology' }, [
				E('strong', {}, _('设备上已有已确认的接管记录（切换模式时以此为准）')),
				E('p', {}, _('当前模式：') + modeLabel(confirmed.mode)),
				E('p', {}, [ _('接入 ') + confirmed.access + _('，默认出口 ') + confirmed.defaultInterface + _('，策略出口 ') + confirmed.policyInterface +
					_('；默认出口 DNS ') + dnsLabel(confirmed.dnsDefault, _('继承接口')) + _('，策略出口 DNS ') + dnsLabel(confirmed.dnsPolicy, _('继承接口')) +
					_('；记录中的普通出口网关 ') + (confirmed.ordinaryGateway || _('无（DHCP 或未配置）')) + '。' ]),
				E('p', {}, _('角色名来自已确认记录；设备、地址、前缀与实际生效网关以下方 netifd 实时数据为准。'))
			]));
		/* netifd route[] is the effective default route; inactive.route[] is not
		 * contributing to forwarding and is shown separately. */
		var gatewayText = function(itf) {
			if (itf.gateway && itf.inactiveGateway)
				return _('netifd 报告 ') + itf.gateway + _('；未生效（inactive）') + itf.inactiveGateway;
			if (itf.gateway)
				return _('netifd 报告 ') + itf.gateway;
			if (itf.inactiveGateway)
				return _('仅未生效（inactive）') + itf.inactiveGateway;
			return '—';
		};
		var dnsText = function(itf) {
			return itf.dns || (itf.inactiveDns ? _('（inactive）') + itf.inactiveDns : '—');
		};
		var rows = [ E('div', { 'class': 'tr table-titles' }, [
			E('div', { 'class': 'th' }, _('逻辑接口')),
			E('div', { 'class': 'th' }, _('实际设备')),
			E('div', { 'class': 'th' }, _('协议')),
			E('div', { 'class': 'th' }, _('IPv4')),
			E('div', { 'class': 'th' }, _('默认路由')),
			E('div', { 'class': 'th' }, _('DNS')),
			E('div', { 'class': 'th' }, _('状态'))
		]) ];
		for (var i = 0; i < interfaces.length; i++) {
			var itf = interfaces[i];
			rows.push(E('div', { 'class': 'tr' }, [
				textCell(itf.name),
				textCell(itf.device || '—'),
				textCell(itf.proto || '—'),
				textCell(itf.address || '—'),
				textCell(gatewayText(itf)),
				textCell(dnsText(itf)),
				textCell(itf.up ? _('在线') : _('离线'))
			]));
		}
		nodes.push(E('div', { 'class': 'table cbi-section-table', 'id': 'routepolicy-discover-interfaces' }, rows));
		var freeDevices = lifecycle.unclaimedDevices(d);
		var deviceList = _('无法枚举，请核对 RoutePolicy 核心组件版本。');
		if (freeDevices)
			deviceList = freeDevices.length ? freeDevices.map(function(item) {
				return item.name + (item.up ? '' : _('（未启用）'));
			}).join('、') : _('没有可确认的独立网卡');
		nodes.push(rowItem(_('已识别未配置的独立网卡'), deviceList,
			_('设备会核对网卡是否独立且未被配置，生成预览时会再次检查。')));
		section.replaceChildren.apply(section, nodes);
	},

	topologyForm: function() {
		var self = this;
		var restoreMapping = this.current === 'restore-form';
		/* Only the first-time / switching form pre-fills from the confirmed
		 * record (init_discover.confirmed). A restore mapping is the operator's
		 * explicit choice and is never overridden by the locally confirmed
		 * topology. Devices, addresses and effective gateways always come from
		 * netifd. */
		var prefill = restoreMapping ? null : this.confirmed;
		var interfaces = lifecycle.netifdInterfaces(this.discover).filter(function(itf) {
			return itf.up && itf.device && itf.device !== 'lo' && itf.address;
		});
		var byName = {};
		interfaces.forEach(function(itf) { byName[itf.name] = itf; });
		this.interfacesByName = byName;
		var freeDevices = lifecycle.unclaimedDevices(this.discover) || [];
		var canCreate = freeDevices.length > 0;
		var interfaceOption = function(itf) {
			return {
				value: itf.name,
				label: itf.name + '（' + api.safeText(itf.proto, _('未知协议')) + ' / ' + itf.device + ' / ' + itf.address + '）'
			};
		};
		var createOption = { value: '---create---', label: canCreate ? _('＋ 新建出口（使用未配置网卡）') : _('＋ 新建出口（未发现可用的未配置网卡）') };
		/* Before a mode is chosen both lists stay unfiltered; choosing a mode
		 * rebuilds them (separate: the ordinary exit never equals the access). */
		var egressOptions = interfaces.map(interfaceOption).concat(canCreate ? [ createOption ] : []);
		var accessOptions = interfaces.filter(function(itf) { return itf.proto === 'static'; }).map(interfaceOption);
		var prefillAccess = prefill && accessOptions.some(function(option) { return option.value === prefill.access; }) ? prefill.access : null;
		var accessSelect = selectControl([ { value: '-', label: accessOptions.length ? _('请选择接入接口') : _('未发现在线的静态 IPv4 接口') } ].concat(accessOptions),
			prefillAccess || (accessOptions.length === 1 ? accessOptions[0].value : '-'));
		var modeSelect = selectControl([
			{ value: '-', label: _('请选择拓扑模式') },
			{ value: 'single', label: modeLabel('single') },
			{ value: 'separate', label: modeLabel('separate') }
		], prefill ? prefill.mode : '-');
		var defaultSelect = selectControl([ { value: '-', label: _('请选择默认出口') } ].concat(egressOptions), '-');
		var policySelect = selectControl([ { value: '-', label: _('请选择策略出口') } ].concat(egressOptions), '-');
		var deviceOptions = freeDevices.length
			? freeDevices.map(function(item) { return { value: item.name, label: item.name + (item.up ? '' : _('（未启用）')) }; })
			: [ { value: '-', label: _('（未发现未配置网卡）') } ];
		var deviceSelect = selectControl(deviceOptions, deviceOptions[0].value);
		var protoSelect = selectControl([
			{ value: 'dhcp', label: _('DHCP 客户端') },
			{ value: 'static', label: _('静态 IPv4') }
		], 'dhcp');
		var newIp = inputText('', '例如 203.0.113.2');
		var newPrefix = inputText('', '例如 24');
		var newGateway = inputText('', '例如 203.0.113.1');
		var mgmtUse = selectControl([
			{ value: 'keep', label: _('保持当前管理地址') },
			{ value: 'change', label: _('改为新的管理地址') }
		], 'keep');
		var mgmtIp = inputText('', '例如 192.0.2.9');
		var mgmtPrefix = inputText('', '例如 24');
		var ordinaryGateway = inputText(prefill && prefill.mode === 'single' ? prefill.ordinaryGateway : '', _('例如 192.0.2.1'));
		var followDefault = E('input', { type: 'checkbox' });
		var followPolicy = E('input', { type: 'checkbox' });
		function dnsInput(value, checkbox) {
			checkbox.checked = value.indexOf('dhcp:') === 0;
			return inputText(checkbox.checked ? value.slice(5).replace(/^-$/, '') : value, _('IPv4 或 IPv4#端口，最多 4 个，逗号分隔'));
		}
		function followLabel(checkbox) {
			return E('label', {}, [ checkbox, _(' 自动跟随 DHCP') ]);
		}
		var dnsDefault = dnsInput(prefill ? prefill.dnsDefault : '', followDefault);
		var dnsPolicy = dnsInput(prefill ? prefill.dnsPolicy : '', followPolicy);

		var staticBox = E('div', { 'style': 'display:none;margin-top:.35rem', 'id': 'routepolicy-new-static' }, [
			E('label', {}, [ _('IPv4 地址 '), newIp ]),
			E('label', { 'style': 'margin-left:.5rem' }, [ _('前缀 '), newPrefix ]),
			E('label', { 'style': 'margin-left:.5rem' }, [ _('网关 '), newGateway ])
		]);
		var createHint = E('p', { 'class': 'cbi-value-description' }, '');
		var createBox = E('div', { 'style': 'display:none;margin-left:1rem' }, [
			createHint,
			E('label', {}, [ _('网卡 '), deviceSelect ]),
			E('label', { 'style': 'margin-left:.75rem' }, [ _('协议 '), protoSelect ]),
			staticBox
		]);
		var mgmtBox = E('div', { 'style': 'display:none;margin-left:1rem' }, [
			E('label', {}, [ _('管理 IPv4 '), mgmtIp ]),
			E('label', { 'style': 'margin-left:.5rem' }, [ _('前缀 '), mgmtPrefix ]),
			E('p', { 'class': 'cbi-value-description' }, _('新管理地址将在应用后生效；确认阶段需要在新的地址重新登录。'))
		]);
		var defaultFixedName = E('strong', { 'id': 'routepolicy-default-fixed-name' }, '');
		var defaultFixed = E('div', { 'class': 'cbi-value', 'id': 'routepolicy-default-fixed', 'style': 'display:none' }, [
			E('label', { 'class': 'cbi-value-title' }, _('默认出口（与接入共用）')),
			E('div', { 'class': 'cbi-value-field' }, [
				defaultFixedName,
				E('div', { 'class': 'cbi-value-description' }, _('单臂模式：默认出口与接入接口共用逻辑接口、设备与防火墙区域；上游主路由作为网关（见下方）。'))
			])
		]);
		var defaultRow = E('div', { 'class': 'cbi-value', 'id': 'routepolicy-default-row' }, [
			E('label', { 'class': 'cbi-value-title' }, _('默认出口')),
			E('div', { 'class': 'cbi-value-field' }, [
				defaultSelect,
				E('div', { 'class': 'cbi-value-description' }, _('独立模式：选择与接入不同的已有出口，或用未配置网卡新建（保留名 rp_init_default）。'))
			])
		]);
		var ordinaryLabel = E('label', { 'class': 'cbi-value-title' }, _('主路由网关'));
		var ordinaryDesc = E('div', { 'class': 'cbi-value-description' }, '');
		var ordinaryRow = E('div', { 'class': 'cbi-value', 'id': 'routepolicy-ordinary-gateway', 'style': 'display:none' }, [
			ordinaryLabel,
			E('div', { 'class': 'cbi-value-field' }, [ ordinaryGateway, ordinaryDesc ])
		]);
		var modeHint = E('div', { 'class': 'cbi-value-description' }, '');
		var reconfirmBox = E('div', { 'class': 'alert-message notice', 'id': 'routepolicy-dns-reconfirm', 'style': 'display:none' }, []);
		var diffBox = E('div', { 'id': 'routepolicy-topology-diff' });
		var issueBox = E('div', { 'id': 'routepolicy-topology-issues' });
		var roleBox = E('div', { 'id': 'routepolicy-topology-roles', 'style': 'display:none' }, [
			defaultRow,
			defaultFixed,
			createBox,
			ordinaryRow,
			E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title' }, _('策略出口')), E('div', { 'class': 'cbi-value-field' }, [ policySelect, E('div', { 'class': 'cbi-value-description' }, _('两种模式下策略出口都必须与接入、默认出口相互独立：选择已有接口，或新建（保留名 rp_init_policy）。')) ]) ]),
			E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title' }, _('管理地址')), E('div', { 'class': 'cbi-value-field' }, [ mgmtUse, mgmtBox ]) ]),
			E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title' }, _('默认出口 DNS')), E('div', { 'class': 'cbi-value-field' }, [ dnsDefault, followLabel(followDefault), E('div', { 'class': 'cbi-value-description' }, _('开启后优先使用 DHCP 下发的 DNS，手填地址仅作备用。关闭时留空只继承一次。')) ]) ]),
			E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title' }, _('策略出口 DNS')), E('div', { 'class': 'cbi-value-field' }, [ dnsPolicy, followLabel(followPolicy), E('div', { 'class': 'cbi-value-description' }, _('开启后可留空等待 DHCP，续租时自动更新。手填地址仅在未获取 DNS 时使用。')) ]) ]),
			reconfirmBox,
			diffBox,
			issueBox
		]);

		var hasOption = function(select, value) {
			for (var i = 0; i < select.children.length; i++)
				if (select.children[i].value === value)
					return true;
			return false;
		};
		var setOptions = function(select, placeholder, options, desired) {
			var all = [ { value: '-', label: placeholder } ].concat(options);
			select.replaceChildren.apply(select, all.map(function(option) {
				return E('option', { value: option.value, selected: option.value === desired ? '' : null }, [ option.label ]);
			}));
			/* replaceChildren does not reset selectedIndex on every DOM: set it. */
			select.value = hasOption(select, desired) ? desired : '-';
		};
		/* Exits require distinct L3 devices. Keep the confirmed phone device reserved.
		 * Before a mode is chosen the initial unfiltered lists stay in place. */
		var rebuildRoleOptions = function() {
			var mode = modeSelect.value;
			if (mode !== 'single' && mode !== 'separate')
				return;
			var access = byName[accessSelect.value];
			var policy = byName[prefill ? prefill.policyInterface : policySelect.value];
			var candidates = interfaces.filter(function(itf) { return !access || itf.device !== access.device; });
			if (mode === 'separate') {
				var ordinary = candidates.filter(function(itf) { return !policy || itf.device !== policy.device; }).map(interfaceOption);
				setOptions(defaultSelect, _('请选择默认出口'), ordinary.concat(canCreate ? [ createOption ] : []), defaultSelect.value);
			}
			var selectedDefault = mode === 'separate' ? byName[defaultSelect.value] : null;
			var policies = candidates.filter(function(itf) { return !selectedDefault || itf.device !== selectedDefault.device; }).map(interfaceOption);
			setOptions(policySelect, _('请选择策略出口'), policies.concat(canCreate ? [ createOption ] : []), policySelect.value);
		};
		rebuildRoleOptions();
		if (prefill) {
			if (prefill.mode === 'separate' && hasOption(defaultSelect, prefill.defaultInterface))
				defaultSelect.value = prefill.defaultInterface;
			if (hasOption(policySelect, prefill.policyInterface))
				policySelect.value = prefill.policyInterface;
		}

		var gatewayRole = null;
		/* Gateway pre-fill: the confirmed record for the same role, else netifd's
		 * effective default route, else its inactive route (flagged as such). */
		var gatewaySuggestion = function(s) {
			if (prefill && prefill.ordinaryGateway && ((s.mode === 'single' && prefill.mode === 'single') ||
					(s.mode === 'separate' && s.defaultName === prefill.defaultInterface)))
				return { value: prefill.ordinaryGateway, source: _('已确认记录中的网关') };
			var itf = s.mode === 'single' ? s.access : s.defaultExisting;
			if (itf && itf.gateway)
				return { value: itf.gateway, source: _('netifd 报告的默认路由') };
			if (itf && itf.inactiveGateway)
				return { value: itf.inactiveGateway, source: _('netifd 未生效（inactive）默认路由') };
			return { value: '', source: '' };
		};
		var syncTopology = function() {
			var s = self.formState();
			followDefault.disabled = s.defaultInfo.proto !== 'dhcp';
			followPolicy.disabled = s.policyInfo.proto !== 'dhcp';
			roleBox.style.display = s.mode === '-' ? 'none' : '';
			modeHint.replaceChildren(modeDescription(s.mode) + (self.confirmed && !restoreMapping
				? _(' 当前已确认模式：') + modeLabel(self.confirmed.mode) + '。' : ''));
			defaultRow.style.display = s.mode === 'single' ? 'none' : '';
			defaultFixed.style.display = s.mode === 'single' ? '' : 'none';
			if (s.mode === 'single')
				defaultFixedName.replaceChildren(s.access ? s.accessName + '（' + s.access.device + ' / ' + s.access.address + '）' : _('请先选择接入接口'));
			createBox.style.display = s.creating ? '' : 'none';
			staticBox.style.display = s.creating && s.proto === 'static' ? '' : 'none';
			if (s.creating)
				createHint.replaceChildren(s.creatingDefault ? _('将创建保留逻辑名 rp_init_default（普通出口）。') : _('将创建保留逻辑名 rp_init_policy（策略出口）。'));
			mgmtBox.style.display = s.mgmtChanged ? '' : 'none';
			ordinaryRow.style.display = s.gatewayApplies ? '' : 'none';
			if (s.gatewayApplies) {
				var suggestion = gatewaySuggestion(s);
				var role = s.mode + '/' + s.defaultName;
				if (role !== gatewayRole) {
					ordinaryGateway.value = suggestion.value;
					s.ordinaryGateway = suggestion.value;
				}
				gatewayRole = role;
				ordinaryLabel.replaceChildren(s.mode === 'single' ? _('主路由网关（必填）') : _('普通出口网关（可选）'));
				ordinaryDesc.replaceChildren(s.mode === 'single'
					? _('单臂模式必填：上游主路由的 IPv4，作为接入接口的默认网关写入候选；是否可达由后端预览与应用后的健康检查判定。')
					: _('仅用于已有静态普通接口；DHCP 或新建出口请留空。') + (suggestion.source ? _(' 已按') + suggestion.source + _('填入，请核对。') : ''));
			}
			else {
				gatewayRole = null;
			}
			var changedExit = self.isSwitching() && s.defaultName !== '-' && s.defaultName !== self.confirmed.defaultInterface;
			reconfirmBox.style.display = changedExit ? '' : 'none';
			if (changedExit)
				reconfirmBox.replaceChildren(_('普通出口已变更，请核对默认出口 DNS 是否可经新出口访问。留空时由后端选择该接口的 DNS。'));
			diffBox.replaceChildren(self.topologyDiffNode(s));
			issueBox.replaceChildren.apply(issueBox, self.topologyIssueNodes(s));
		};
		modeSelect.addEventListener('change', function() { rebuildRoleOptions(); syncTopology(); });
		accessSelect.addEventListener('change', function() { rebuildRoleOptions(); syncTopology(); });
		defaultSelect.addEventListener('change', function() { rebuildRoleOptions(); syncTopology(); });
		policySelect.addEventListener('change', function() { rebuildRoleOptions(); syncTopology(); });
		deviceSelect.addEventListener('change', syncTopology);
		protoSelect.addEventListener('change', syncTopology);
		mgmtUse.addEventListener('change', syncTopology);
		[ newIp, newPrefix, newGateway, mgmtIp, mgmtPrefix, ordinaryGateway, dnsDefault, dnsPolicy, followDefault, followPolicy ].forEach(function(input) {
			input.addEventListener('input', syncTopology);
			input.addEventListener('change', syncTopology);
		});

		this.form = {
			modeSelect: modeSelect,
			accessSelect: accessSelect,
			defaultSelect: defaultSelect,
			policySelect: policySelect,
			deviceSelect: deviceSelect,
			protoSelect: protoSelect,
			newIp: newIp,
			newPrefix: newPrefix,
			newGateway: newGateway,
			ordinaryGateway: ordinaryGateway,
			mgmtUse: mgmtUse,
			mgmtIp: mgmtIp,
			mgmtPrefix: mgmtPrefix,
			dnsDefault: dnsDefault,
			dnsPolicy: dnsPolicy, followDefault: followDefault, followPolicy: followPolicy
		};
		syncTopology();

		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-topology-form' }, [
			E('h3', {}, this.confirmed && !restoreMapping ? _('切换拓扑模式或更换普通出口') : _('选择拓扑与必要输入')),
			E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title' }, _('接入（管理）逻辑接口')), E('div', { 'class': 'cbi-value-field' }, [ accessSelect, E('div', { 'class': 'cbi-value-description' }, _('后端要求：已有静态 IPv4、独立管理防火墙区域且入站 ACCEPT；支持与默认出口共享设备。')) ]) ]),
			E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title' }, _('拓扑模式')), E('div', { 'class': 'cbi-value-field' }, [ modeSelect, modeHint ]) ]),
			roleBox
		]);
	},

	/* Display facts for one role: device/address come from netifd (or the new
	 * interface's inputs); the effective default route and netifd's inactive
	 * route are kept apart so an inactive route is never shown as effective. */
	describeRole: function(itf, created, params) {
		if (created)
			return { created: true, device: params.device, address: params.address, proto: params.proto,
				gateway: params.gateway || '', inactiveGateway: '', dns: '', inactiveDns: '' };
		if (!itf)
			return { created: false, device: '', address: '', proto: '', gateway: '', inactiveGateway: '', dns: '', inactiveDns: '' };
		return { created: false, device: itf.device, address: itf.address, proto: itf.proto,
			gateway: itf.gateway || '', inactiveGateway: itf.inactiveGateway || '', dns: itf.dns || '', inactiveDns: itf.inactiveDns || '' };
	},

	formState: function() {
		var f = this.form;
		var byName = this.interfacesByName || {};
		var mode = f.modeSelect.value;
		var access = byName[f.accessSelect.value] || null;
		var defValue = f.defaultSelect.value, polValue = f.policySelect.value;
		var creatingDefault = mode !== 'single' && defValue === '---create---';
		var creatingPolicy = polValue === '---create---';
		var creating = creatingDefault || creatingPolicy;
		var proto = creating ? f.protoSelect.value : '';
		var staticCreate = creating && proto === 'static';
		var newParams = {
			device: f.deviceSelect.value, proto: proto,
			address: staticCreate ? f.newIp.value.trim() + (f.newPrefix.value.trim() ? '/' + f.newPrefix.value.trim() : '') : '',
			gateway: staticCreate ? f.newGateway.value.trim() : ''
		};
		var defaultExisting = creatingDefault ? null : (mode === 'single' ? access : byName[defValue] || null);
		var policyExisting = creatingPolicy ? null : byName[polValue] || null;
		var mgmtChanged = f.mgmtUse.value === 'change';
		var accessInfo = this.describeRole(access, false, newParams);
		return {
			mode: mode,
			access: access, accessName: f.accessSelect.value, accessInfo: accessInfo,
			defaultName: mode === 'single' ? f.accessSelect.value : (creatingDefault ? 'rp_init_default' : defValue),
			defaultIf: creatingDefault ? '' : (mode === 'single' ? f.accessSelect.value : defValue),
			defaultMode: creatingDefault ? 'create' : 'existing',
			defaultProto: creatingDefault ? proto : (defaultExisting ? defaultExisting.proto : ''),
			defaultExisting: defaultExisting,
			defaultInfo: this.describeRole(defaultExisting, creatingDefault, newParams),
			creatingDefault: creatingDefault,
			policyName: creatingPolicy ? 'rp_init_policy' : polValue,
			policyIf: creatingPolicy ? '' : polValue,
			policyMode: creatingPolicy ? 'create' : 'existing',
			policyInfo: this.describeRole(policyExisting, creatingPolicy, newParams),
			creatingPolicy: creatingPolicy,
			creating: creating, proto: proto, device: f.deviceSelect.value,
			gatewayApplies: mode === 'single' ? true : (!!defaultExisting && defaultExisting.proto === 'static'),
			mgmtChanged: mgmtChanged,
			mgmtAddress: mgmtChanged ? f.mgmtIp.value.trim() + (f.mgmtPrefix.value.trim() ? '/' + f.mgmtPrefix.value.trim() : '') : accessInfo.address,
			ordinaryGateway: f.ordinaryGateway.value.trim(),
			dnsDefault: (creatingDefault ? proto : defaultExisting && defaultExisting.proto) === 'dhcp' && f.followDefault.checked ? 'dhcp:' + (f.dnsDefault.value.trim() || '-') : f.dnsDefault.value.trim(),
			dnsPolicy: (creatingPolicy ? proto : policyExisting && policyExisting.proto) === 'dhcp' && f.followPolicy.checked ? 'dhcp:' + (f.dnsPolicy.value.trim() || '-') : f.dnsPolicy.value.trim()
		};
	},

	/* A confirmed instance switching its topology goes through the same
	 * transaction; the restore mapping is not a switch. */
	isSwitching: function() {
		return !!this.confirmed && this.current !== 'restore-form';
	},

	formIssues: function(s) {
		var errors = [];
		var c = this.confirmed;
		if (s.mode === 'separate' && this.form.defaultSelect.children.length === 1)
			errors.push(_('缺少独立普通出口。请先接通另一张物理网卡或添加 vNIC，按 MAC 核对映射后重新发现接口；策略口需保留给手机出口。'));
		if (s.mode === 'single' && !s.ordinaryGateway)
			errors.push(_('单臂模式必须填写上游主路由网关。'));
		if (s.creating && s.device === '-')
			errors.push(_('缺少可用的独立网卡：无法新建出口。请接入一块未配置的网卡，或改为选择已有接口。'));
		if (s.mode === 'separate' && s.accessName !== '-' && s.defaultName === s.accessName)
			errors.push(_('独立模式的普通出口不能与接入接口相同；共用 LAN 请选择单臂模式。'));
		if (c && this.isSwitching() && s.defaultName !== c.defaultInterface &&
				(s.accessName !== c.access || s.policyName !== c.policyInterface))
			errors.push(_('切换普通出口时必须保留已确认的接入接口 ') + c.access + _(' 与策略接口 ') + c.policyInterface + '。');
		return errors;
	},

	readForm: function() {
		var f = this.form;
		if (!f)
			return { ok: false, errors: [ _('表单尚未就绪') ] };
		if (f.modeSelect.value !== 'single' && f.modeSelect.value !== 'separate')
			return { ok: false, errors: [ _('请先选择拓扑模式：单臂或独立。') ] };
		var s = this.formState();
		var errors = this.formIssues(s);
		var built = lifecycle.buildInitContent({
			access: s.accessName,
			defaultMode: s.defaultMode,
			defaultIf: s.defaultIf,
			defaultProto: s.defaultProto,
			policyMode: s.policyMode,
			policyIf: s.policyIf,
			device: s.creating ? f.deviceSelect.value : '',
			proto: s.creating ? f.protoSelect.value : '',
			newIp: s.creating && s.proto === 'static' ? f.newIp.value : '',
			newPrefix: s.creating && s.proto === 'static' ? f.newPrefix.value : '',
			newGateway: s.creating && s.proto === 'static' ? f.newGateway.value : '',
			mgmtIp: s.mgmtChanged ? f.mgmtIp.value : '',
			mgmtPrefix: s.mgmtChanged ? f.mgmtPrefix.value : '',
			dnsDefault: f.dnsDefault.value,
			dnsPolicy: f.dnsPolicy.value,
			followDefault: f.followDefault.checked && !f.followDefault.disabled,
			followPolicy: f.followPolicy.checked && !f.followPolicy.disabled,
			/* The 14th column: single-arm always, separate only for an existing
			 * static ordinary interface; switching always carries the column. */
			ordinaryGateway: s.gatewayApplies ? f.ordinaryGateway.value : '',
			ordinaryColumn: this.isSwitching()
		});
		if (!built.ok)
			errors = errors.concat(built.errors);
		if (errors.length)
			return { ok: false, errors: errors };
		return built;
	},

	/* Current (confirmed record + netifd) versus target (this request) table.
	 * Display only: it never decides whether a gateway or subnet is valid. */
	topologyDiffNode: function(s) {
		var c = this.confirmed;
		var byName = this.interfacesByName || {};
		var none = _('（未确认，首次配置）');
		var describe = function(name, info) {
			if (!name || name === '-' || name === '---create---')
				return _('未选择');
			return name + '（' + (info.device || '—') + ' / ' + (info.address || (info.proto === 'dhcp' ? _('DHCP 下发') : _('无 IPv4'))) + '）';
		};
		var route = function(info, configured, target) {
			var parts = [];
			if (configured)
				parts.push((target ? _('候选网关 ') : _('记录网关 ')) + configured);
			if (target && configured)
				return parts.join('；');
			if (info.gateway)
				parts.push((info.created ? _('候选网关 ') : _('netifd 报告 ')) + info.gateway);
			else if (info.inactiveGateway)
				parts.push(_('未生效（inactive）') + info.inactiveGateway);
			else if (info.created && info.proto === 'dhcp')
				parts.push(_('由 DHCP 下发'));
			else if (!configured)
				parts.push(_('无已生效默认路由'));
			return parts.join('；');
		};
		var dns = function(def, policy, defName, policyName) {
			return _('默认 ') + dnsLabel(def, _('继承 ') + defName) + ' / ' + _('策略 ') + dnsLabel(policy, _('继承 ') + policyName);
		};
		var currentDefault = c ? byName[c.defaultInterface] : null;
		var currentDefaultInfo = this.describeRole(currentDefault, false, {});
		var currentAccessInfo = this.describeRole(c ? byName[c.access] : null, false, {});
		var row = function(label, current, target) {
			return E('div', { 'class': 'tr' }, [ textCell(label), textCell(current), textCell(target) ]);
		};
		var notes = [];
		if (c && this.isSwitching() && s.defaultName !== c.defaultInterface)
			notes.push(_('更换普通出口：旧普通出口 ') + c.defaultInterface + _(' 不再承担默认路由（应用时由后端收回其归属）；接入与策略角色保持不变。'));
		if (s.creating)
			notes.push(_('新增资源：用未配置网卡 ') + (s.device === '-' ? _('（缺少）') : s.device) + _(' 以 ') + s.proto + _(' 新建 ') + (s.creatingDefault ? s.defaultName : s.policyName) + '。');
		if (s.mgmtChanged)
			notes.push(_('管理地址改为 ') + s.mgmtAddress + _('：应用后需在该地址重新登录确认。'));
		if (c && s.mode === c.mode && s.defaultName === c.defaultInterface && s.policyName === c.policyInterface)
			notes.push(_('角色与当前已确认记录一致；仅 DNS、网关或管理地址等输入可能变化。'));
		if (s.defaultInfo.device && s.defaultInfo.device === s.policyInfo.device)
			notes.push(_('提示：目标默认出口与策略出口都报告设备 ') + s.defaultInfo.device + _('；能否共用由后端预览判定。'));
		if (s.accessInfo.device && s.accessInfo.device === s.policyInfo.device)
			notes.push(_('提示：目标策略出口与接入都报告设备 ') + s.accessInfo.device + _('；能否共用由后端预览判定。'));
		return E('div', { 'class': 'cbi-section' }, [
			E('h4', {}, _('当前 → 目标拓扑（角色 / 设备 / 网关 / DNS）')),
			E('div', { 'class': 'table cbi-section-table' }, [
				E('div', { 'class': 'tr table-titles' }, [
					E('div', { 'class': 'th' }, _('项目')),
					E('div', { 'class': 'th' }, _('当前') + (c ? _('（已确认记录 + netifd）') : '')),
					E('div', { 'class': 'th' }, _('目标'))
				]),
				row(_('拓扑模式'), c ? modeLabel(c.mode) : none, s.mode === '-' ? _('未选择') : modeLabel(s.mode)),
				row(_('接入（管理）'), c ? describe(c.access, currentAccessInfo) : none, describe(s.accessName, s.accessInfo)),
				row(_('默认出口'), c ? describe(c.defaultInterface, currentDefaultInfo) : none, describe(s.defaultName, s.defaultInfo)),
				row(_('策略出口'), c ? describe(c.policyInterface, this.describeRole(byName[c.policyInterface] || null, false, {})) : none, describe(s.policyName, s.policyInfo)),
				row(_('管理地址'), c ? (currentAccessInfo.address || '—') : none, s.mgmtChanged ? s.mgmtAddress + _('（更改）') : (s.accessInfo.address || '—') + _('（保持）')),
				row(_('默认网关'), c ? route(currentDefaultInfo, c.ordinaryGateway) : none, route(s.defaultInfo, s.gatewayApplies ? s.ordinaryGateway : '', true)),
				row(_('DNS'), c ? dns(c.dnsDefault, c.dnsPolicy, c.defaultInterface, c.policyInterface) : none, dns(s.dnsDefault, s.dnsPolicy, s.defaultName, s.policyName))
			])
		].concat(notes.map(function(text) { return E('p', { 'class': 'cbi-section-descr' }, [ '· ' + text ]); })));
	},

	topologyIssueNodes: function(s) {
		var c = this.confirmed;
		var nodes = this.formIssues(s).map(function(text) {
			return alertBox('error', [ E('p', {}, [ text ]) ]);
		});
		if (c && this.isSwitching() && s.defaultName !== c.defaultInterface)
			nodes.push(alertBox('notice', [ E('p', {}, [ _('后端要求：更换普通出口时接入与策略接口必须与已确认记录一致（接入 ') + c.access + _('，策略 ') + c.policyInterface + _('）；旧普通出口 ') + c.defaultInterface + _(' 将退役。') ]) ]));
		if (c && this.current === 'restore-form')
			nodes.push(alertBox('notice', [ E('p', {}, [ _('当前设备已有已确认记录（接入 ') + c.access + _('，默认 ') + c.defaultInterface + _('，策略 ') + c.policyInterface + _('），仅供对照；导入映射按您的选择重新指定，后端在更换普通出口时同样要求保留已确认的接入与策略角色。') ]) ]));
		return nodes;
	},

	/* Target roles of a validated 13/14-field init line (preview / prepared). */
	rolesFromContent: function(content) {
		var roles = lifecycle.initRoles(content);
		if (!roles)
			return null;
		var byName = this.interfacesByName || {};
		var creatingDefault = roles.newRole === 'default', creatingPolicy = roles.newRole === 'policy';
		var staticCreate = roles.proto === 'static';
		var params = {
			device: roles.device, proto: roles.proto,
			address: staticCreate ? roles.newIp + '/' + roles.newPrefix : '',
			gateway: staticCreate ? roles.newGateway : ''
		};
		var access = byName[roles.access] || null;
		return {
			mode: roles.mode, accessName: roles.access, accessInfo: this.describeRole(access, false, params),
			defaultName: roles.defaultIf, defaultInfo: this.describeRole(creatingDefault ? null : byName[roles.defaultIf] || null, creatingDefault, params),
			creatingDefault: creatingDefault,
			policyName: roles.policyIf, policyInfo: this.describeRole(creatingPolicy ? null : byName[roles.policyIf] || null, creatingPolicy, params),
			creating: creatingDefault || creatingPolicy, device: roles.device, proto: roles.proto,
			gatewayApplies: roles.ordinaryGateway !== null && roles.ordinaryGateway !== '-',
			ordinaryGateway: roles.ordinaryGateway && roles.ordinaryGateway !== '-' ? roles.ordinaryGateway : '',
			mgmtChanged: roles.mgmtIp !== '-',
			mgmtAddress: roles.mgmtIp === '-' ? (access ? access.address : '') : roles.mgmtIp + '/' + roles.mgmtPrefix,
			dnsDefault: roles.dnsDefault === '-' ? '' : roles.dnsDefault,
			dnsPolicy: roles.dnsPolicy === '-' ? '' : roles.dnsPolicy
		};
	},

	savedRoleSummary: function(payload) {
		var roles = Object.create(null);
		lifecycle.parseTsvRecords(payload.candidate).forEach(function(row) {
			if (row[0] === 'set')
				roles[row[1]] = row[2];
		});
		var access = roles['routepolicy.main.lan_interface'];
		var ordinary = roles['routepolicy.main.default_interface'];
		var policy = roles['routepolicy.main.policy_interface'];
		if (!access || !ordinary || !policy)
			return null;
		function exitLabel(role, logical) {
			var binding = roles['smartdns.rp_init_' + role + '_1.addition_arg'] || '';
			var device = /^-interface ([a-zA-Z0-9_.:@-]+)$/.exec(binding);
			return device ? logical + '（' + device[1] + '）' : logical;
		}
		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-target-roles' }, [
			E('h3', {}, _('设备保存的候选拓扑')),
			rowItem(_('模式'), modeLabel(access === ordinary ? 'single' : 'separate')),
			rowItem(_('接入接口'), access),
			rowItem(_('普通出口'), exitLabel('default', ordinary)),
			rowItem(_('策略出口'), exitLabel('policy', policy))
		]);
	},

	targetRolesSection: function(content) {
		var s = content ? this.rolesFromContent(content) : null;
		if (!s)
			return null;
		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-target-roles' }, [
			E('h3', {}, _('本次请求的目标拓扑（角色 / 设备 / 网关 / DNS）')),
			E('p', { 'class': 'cbi-section-descr' }, _('按本次请求内容与 netifd 实时数据展示；实际生效以应用后的“生效与健康检查”为准。')),
			this.topologyDiffNode(s)
		]);
	},

	rulesAndSourcesSection: function(setNavigationBusy) {
		let self = this;
		var screen = this.screen;
		var sourceSaving = false;
		var editor = ruleEditor.render({
			id: 'routepolicy-wizard-rules',
			registerDraftCheck: function(check) { screen.hasRuleDraft = check; },
			rows: 8,
			canWrite: self.canWrite,
			saveLabel: _('校验并保存人工规则'),
			savedHeading: _('人工规则已保存（后端逐行校验通过）'),
			savedMessage: _('规则文件已原子写入，将在初始化应用时进入运行态。'),
			isActive: function() { return self.screen === screen; },
			isBlocked: function() { return !!self.pendingConfirmation; },
			confirmDiscard: self.confirmAction.bind(self),
			beforeSave: function() {
				if (self.busy['save-rules'])
					return _('上一次规则保存还未完成，请稍候。');
				if (self.busy['make-preview'])
					return _('正在生成预览。请等待预览结果，再保存规则。');
			},
			onSaving: function(saving) {
				self.busy['save-rules'] = saving;
				if (self.screen === screen)
					setNavigationBusy(saving || sourceSaving);
			}
		});

		const paths = sourceOptions.sourcePaths(uci);
		var sourceRows = E('div');
		var renderSources = function() {
			var sections = uci.sections('routepolicy', 'source');
			var rows = [ E('div', { 'class': 'tr table-titles' }, [
				E('div', { 'class': 'th' }, _('名称')),
				E('div', { 'class': 'th' }, _('HTTPS URL')),
				E('div', { 'class': 'th' }, _('格式')),
				E('div', { 'class': 'th' }, _('目标集合')),
				E('div', { 'class': 'th' }, _('启用')),
				E('div', { 'class': 'th' }, _('下载路径')),
				E('div', { 'class': 'th' }, _('操作'))
			]) ];
			for (var i = 0; i < sections.length; i++) {
				var section = sections[i];
				let sid = section['.name'];
				const target = sourceOptions.targets.find(item => item.value === section.target);
				const path = paths.find(item => item.value === (section.update_via_policy_interface || ''));
				var remove = E('button', { 'class': 'cbi-button cbi-button-remove', 'click': function() {
					if (!sourceSaving && self.canWrite !== false) {
						uci.remove('routepolicy', sid);
						renderSources();
					}
				} }, _('移除'));
				remove.disabled = sourceSaving || self.canWrite === false;
				rows.push(E('div', { 'class': 'tr' }, [
					E('div', { 'class': 'td' }, [ api.safeText(section.name) ]),
					E('div', { 'class': 'td', 'style': 'overflow-wrap:anywhere' }, [ api.safeText(section.url) ]),
					E('div', { 'class': 'td' }, [ api.safeText(section.format) ]),
					E('div', { 'class': 'td' }, [ target ? target.label : api.safeText(section.target) ]),
					E('div', { 'class': 'td' }, section.enabled === '1' ? _('是') : _('否')),
					E('div', { 'class': 'td' }, path ? path.label : _('无效路径')),
					E('div', { 'class': 'td' }, remove)
				]));
			}
			if (!sections.length)
				rows.push(E('div', { 'class': 'tr' }, E('div', { 'class': 'td', colspan: '7' }, _('暂无清单来源。也可稍后在“清单来源”页配置。'))));
			sourceRows.replaceChildren(E('div', { 'class': 'table cbi-section-table', 'id': 'routepolicy-wizard-sources' }, rows));
		};
		renderSources();
		var addName = inputText('', _('名称'));
		var addUrl = inputText('', 'https://…');
		var addFormat = selectControl(sourceOptions.formats, 'plain-domain');
		var addTarget = selectControl(sourceOptions.targets, 'domain-policy');
		const addPath = selectControl(paths, '');
		addPath.setAttribute('id', 'routepolicy-source-path');
		var sourceFeedback = E('div');
		var saveSources = this.button(_('保存并提交来源'), 'save-sources', 'cbi-button-save', async function() {
			if (self.busy['make-preview'])
				return;
			sourceSaving = true;
			addSource.disabled = true;
			setNavigationBusy(true);
			renderSources();
			var until;
			var applied = false;
			try {
				if (sourceWindowOpen()) throw new Error(_('上一次 UCI 配置仍在确认窗口内，请稍后重新读取。'));
				await uci.save();
				await api.nameAnonymousSources(uci);
				var changes = await uci.changes();
				if (Object.keys(changes).some(function(config) { return config !== 'routepolicy' && changes[config].length; }))
					throw new Error(_('当前会话还有其他配置包的暂存修改，请先单独处理。'));
				if (changes.routepolicy && changes.routepolicy.length) {
					// LuCI uci.apply() resolves before its scheduled confirm request.
					if (sourceWindowOpen()) throw new Error(_('另一次配置提交尚待确认。'));
					until = Date.now() + 10000;
					rememberSourceWindow(until);
					if (await uci.callApply(10, true) !== 0)
						throw new Error(_('设备拒绝应用来源配置。'));
					if (await uci.callConfirm() !== 0)
						throw new Error(_('设备未确认这次配置修改。'));
					applied = true;
					rememberSourceWindow(0, until);
				}
				/* Target SDK uci.unload() is synchronous and returns nothing;
			 * never treat it as a Promise. */
				uci.unload('routepolicy');
				await uci.load('routepolicy');
				sourceFeedback.replaceChildren(alertBox('notice', [ E('p', {}, applied ? _('清单来源已提交。') : _('当前没有待提交的来源修改，请核对设备上的来源。')) ]));
			}
			catch (error) {
				if (until && !applied)
					rememberSourceWindow(Date.now() + 10000);
				sourceFeedback.replaceChildren(alertBox('error', [ E('p', {}, [ (until && !applied ? _('来源提交结果待核实。请等待设备确认窗口结束，再重新打开页面核对。') : _('来源提交失败：')) + api.safeText(error && error.message || String(error)) ]) ]));
			}
			finally {
				sourceSaving = false;
				addSource.disabled = self.canWrite === false;
				setNavigationBusy(self.busy['save-rules']);
				renderSources();
			}
		});
		var addSource = this.button(_('添加来源（暂存）'), 'add-source', 'cbi-button-add', function() {
			if (sourceSaving)
				return;
			let valid = addName.value && addName.value.length <= 80 ? true : _('请输入不超过 80 个字符的来源名称。');
			if (valid === true)
				valid = sourceOptions.validateURL(addUrl.value);
			if (valid === true)
				valid = sourceOptions.validateTarget(addFormat.value, addTarget.value);
			if (valid !== true) {
				sourceFeedback.replaceChildren(alertBox('error', [ E('p', {}, valid) ]));
				return;
			}
			sourceFeedback.replaceChildren();
			var sid = uci.add('routepolicy', 'source', api.newSourceName(uci));
			uci.set('routepolicy', sid, 'name', addName.value);
			uci.set('routepolicy', sid, 'url', addUrl.value);
			uci.set('routepolicy', sid, 'format', addFormat.value);
			uci.set('routepolicy', sid, 'target', addTarget.value);
			if (addPath.value !== '')
				uci.set('routepolicy', sid, 'update_via_policy_interface', addPath.value);
			uci.set('routepolicy', sid, 'enabled', '1');
			renderSources();
		});

		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-rules-sources' }, [
			E('h3', {}, _('人工规则与清单来源')),
			E('p', { 'class': 'cbi-section-descr' }, _('请在“准备候选”之前完成规则保存和来源提交。准备后将暂停写入。初始化会自动创建 SmartDNS 解析组。')),
			editor,
			sourceRows,
			E('div', { 'style': 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin-top:.5rem' }, [
				addName, addUrl, addFormat, addTarget,
				E('label', { 'for': 'routepolicy-source-path' }, _('下载路径')), addPath,
				addSource, saveSources
			]),
			sourceFeedback
		]);
	},

	makeInitPreview: function() {
		let self = this;
		if (sourceWindowOpen()) {
			this.fail(_('上一项配置尚待确认或回滚，请稍后重新读取来源再预览。'));
			return Promise.resolve();
		}
		if (this.busy['save-rules'] || this.busy['save-sources'])
			return Promise.resolve();
		var screen = this.screen;
		var built = this.readForm();
		if (!built.ok) {
			this.fail(built.errors.join('\n'));
			return Promise.resolve();
		}
		return api.initPreview(built.content).then(async function(payload) {
			if (self.screen !== screen || self.pendingConfirmation)
				return;
			if (!payload || payload.ok !== true)
				throw new Error(payload && (payload.error || payload.message) || _('后端拒绝生成预览'));
			// The editor stays usable while the preview is being generated.
			if (screen.hasRuleDraft() && !await self.confirmAction(_('预览不包含未保存的人工规则。丢弃草稿并查看预览？')))
				return;
			self.renderPreviewScreen(payload, built.content);
		});
	},

	renderPreviewScreen: function(payload, content) {
		let self = this;
		this.setScreen('init-preview');
		var screen = this.screen;
		var acknowledge = E('input', { type: 'checkbox', 'id': 'routepolicy-preview-ack' });
		var backButton = this.button(_('返回修改'), 'back-form', 'cbi-button-neutral', function() {
			if (self.screen === screen && !self.busy['do-prepare'])
				self.initFormScreen();
		}, false);
		var prepareButton = this.button(_('准备候选（写入待应用事务）'), 'do-prepare', 'cbi-button-apply important', async function() {
			if (self.screen !== screen)
				return;
			if (!acknowledge.checked) {
				self.fail(_('请先勾选“我已阅读差异与风险”再准备候选。'));
				return Promise.resolve();
			}
			if (!await self.confirmAction(_('准备会把候选与逐字段基线写入后端事务（尚不修改网络）。确认继续？')))
				return Promise.resolve();
			return self.prepareCandidate('init', [ backButton, acknowledge ], function() {
				return api.initPrepare(content);
			}, _('后端拒绝准备候选'), content);
		});
		this.body.replaceChildren(
			E('h3', {}, _('只读预览（尚未写入配置）')),
			E('p', { 'class': 'cbi-section-descr' }, _('生成预览会对选定接口做受限 ARP 冲突探测，但不修改任何配置；差异与风险确认后才写入候选。')),
			this.previewSummary(payload),
			this.targetRolesSection(content),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('候选与基线的真实差异')), diffTable(payload.candidate, payload.baseline) ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('候选关键项（来自真实候选内容）')), checklistNode(lifecycle.candidateChecks(payload.candidate)) ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('必须了解的影响与风险')) ].concat(PREVIEW_WARNINGS.map(function(text) {
				return E('p', { 'class': 'cbi-section-descr' }, '· ' + text);
			}))),
			E('div', { 'class': 'cbi-section' }, [
				E('label', {}, [ acknowledge, ' ', _('我已阅读以上差异与风险，并确认预览到确认期间保持单人维护。') ]),
				E('div', { 'class': 'cbi-page-actions', 'style': 'display:flex;gap:.5rem;margin-top:.75rem' }, [
					prepareButton,
					backButton
				])
			])
		);
	},

	previewSummary: function(payload) {
		var rows = [
			rowItem(_('确认超时窗口（秒）'), payload.confirmation_timeout, _('后端固定 180 秒并保留 20 秒余量，界面不改动。')),
			rowItem(_('候选管理地址'), payload.management_address, _('应用后请在该地址重新登录并确认。'))
		];
		if (payload.egress_failure_policy !== undefined)
			rows.push(rowItem(_('出口失败策略'), lifecycle.egressPolicyLabel(payload.egress_failure_policy), _('以后端返回的实际值为准。')));
		if (payload.link_preparation)
			rows.push(E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('新出口链路准备')),
				E('div', { 'class': 'cbi-value-field' }, preBlock(payload.link_preparation))
			]));
		return E('div', { 'class': 'cbi-section', 'id': 'routepolicy-preview-summary' }, rows);
	},

	prepareBaseline: function(kind) {
		return api.initStatus().then(function(status) {
			if (!status || status.ok !== true || !status.phase)
				throw new Error(status && (status.error || status.message) || _('设备未返回可用状态。'));
			if (kind === 'exit') {
				if (status.exit_candidate_available !== true)
					return null;
				return api.exitCandidate().then(function(candidate) {
					if (!candidate || candidate.ok !== true || !TRANSACTION_TOKEN_RE.test(candidate.token))
						throw new Error(candidate && (candidate.error || candidate.message) || _('无法识别当前退出候选。'));
					return candidate.token;
				});
			}
			if (TRANSACTION_TOKEN_RE.test(status.token))
				return status.token;
			if (status.phase === 'absent')
				return null;
			throw new Error(_('无法识别当前网络事务。'));
		}).catch(function(error) {
			throw new Error(_('无法读取准备前的设备状态，尚未发送准备请求。') + ' ' + api.safeText(error && error.message));
		});
	},

	prepareCandidate: function(kind, controls, submit, rejection, content) {
		let self = this;
		var screen = this.screen;
		var disabled = controls.map(function(control) { return control.disabled; });
		controls.forEach(function(control) { control.disabled = true; });
		var progress = alertBox('notice', [ E('p', {}, _('正在准备候选，请等待设备回复。')) ]);
		this.feedback.replaceChildren(progress);
		return this.prepareBaseline(kind).then(function(previousToken) {
			if (self.screen !== screen)
				return;
			var uncertain = function(error) {
				if (self.screen !== screen)
					return;
				var notice = alertBox('notice', [
					E('strong', {}, _('未收到明确的准备结果')),
					error && error.message ? E('p', {}, [ api.safeText(error.message) ]) : ''
				]);
				self.prepareCheck = { kind: kind, previousToken: previousToken, notice: notice };
				if (self.feedback.contains(progress))
					self.feedback.replaceChildren(notice);
				return self.showOverview(true);
			};
			return Promise.resolve().then(submit).then(function(payload) {
				if (self.screen !== screen)
					return;
				if (payload && payload.ok === false)
					throw new Error(payload.error || payload.message || rejection);
				if (!payload || payload.ok !== true || !TRANSACTION_TOKEN_RE.test(payload.token))
					return uncertain();
				if (self.feedback.contains(progress))
					self.feedback.replaceChildren();
				self.renderPrepared(payload, kind, content);
			}, uncertain);
		}).finally(function() {
			controls.forEach(function(control, index) { control.disabled = disabled[index]; });
		});
	},

	renderPrepared: function(payload, kind, content) {
		let self = this;
		this.setScreen('prepared');
		var screen = this.screen;
		var token = payload && payload.token || '';
		var isExit = kind === 'exit';
		var title = E('h3', {}, isExit ? _('退出候选已准备') : _('候选已准备（等待应用确认）'));
		var introduction = E('p', {}, isExit
			? _('执行退出前，请核对下方的配置差异和服务恢复状态。')
			: _('候选与逐字段基线已保存。提交应用会开始处理网络变更。若刚提交过，请先返回状态总览核对。'));
		var acknowledge = E('input', { type: 'checkbox', 'id': 'routepolicy-apply-ack' });
		var applyButton = this.button(isExit ? _('执行退出（危险确认）') : _('开始应用（危险确认）'), 'do-apply', 'cbi-button-negative important', async function() {
			if (self.screen !== screen)
				return;
			if (self.applyIntent) {
				self.fail(_('上一次请求的状态尚未核实。请返回状态总览查看。'));
				return;
			}
			if (!acknowledge.checked) {
				self.fail(_('请先勾选确认框，再执行危险操作。'));
				return Promise.resolve();
			}
			var question = isExit
				? _('即将退出接管：恢复最初接入地址与 DHCP/DNS 服务状态，分流停止，管理地址可能变化且需要重新连接。确认执行？')
				: _('即将应用候选：接口、DHCP、DNS（SmartDNS 独占 53、dnsmasq 停止并禁自启）与 fw4 将被修改；请确认已保留带外回退路径。应用后需在新管理地址重新登录确认。确认执行？');
			if (!await self.confirmAction(question))
				return Promise.resolve();
			var intent = {
				kind: isExit ? 'exit' : 'init', token: token, before: self.status,
				allowReconnect: !isExit,
				address: !isExit && lifecycle.isIPv4(payload.management_address) ? payload.management_address : null
			};
			self.applyIntent = intent;
			title.replaceChildren(isExit ? _('已发送退出请求') : _('已发送应用请求'));
			introduction.replaceChildren(_('正在等待设备回复。请勿重复提交。'));
			self.feedback.replaceChildren(alertBox('notice', [
				E('p', {}, _('请求已发送，实际进度以状态总览为准。'))
			]));
			var showingStatus = function() {
				return self.applyIntent === intent && (self.screen === screen || self.current === 'overview');
			};
			var reportIssue = function(title, guidance, detail) {
				if (showingStatus())
					self.feedback.replaceChildren(alertBox('error', [
						E('strong', {}, title),
						E('p', {}, guidance),
						detail ? E('p', {}, [ api.safeText(detail) ]) : ''
					]));
			};
			var unknown = function(error) {
				reportIssue(_('请求结果未知'), _('未收到明确回复，设备可能已开始处理。请查看状态总览。'), error && error.message);
			};
			return Promise.resolve().then(function() {
				return isExit ? api.exitApply(token) : api.initApply(token);
			}).then(function(reply) {
				if (self.applyIntent !== intent)
					return;
				// An error describes this submission, not a replacement status.
				// Keep the current snapshot and its permissions after a newer read.
				if (reply && reply.ok === false) {
					reportIssue(_('设备返回请求错误'), _('实际进度以状态总览为准。'), reply.error || reply.message);
					return;
				}
				if (reply && reply.ok === true && reply.phase) {
					if (!acceptApplyReport(intent, reply))
						return;
					retireReconnectHint(self, reply);
					if (reply.phase === 'corrupt' || (intent.kind === 'init' && reply.management_address && reply.management_address !== intent.address))
						intent.allowReconnect = false;
					if (!showingStatus())
						return;
					if (self.current !== 'overview')
						self.setScreen('overview');
					self.feedback.replaceChildren();
					self.networkReport = reply;
					self.suspendOverview();
					return;
				}
				if (!showingStatus() || intent.lastRead)
					return;
				if (reply && reply.ok === true)
					self.ok(_('设备已接收请求，请在状态总览查看进度。'));
				else
					unknown();
			}, unknown).then(function() {
				if (showingStatus())
					return self.showOverview(true);
				if (self.current === 'overview')
					return;
				// A different form owns the screen. Returning to the overview will read again.
				var readingScreen = self.screen;
				return self.readStatuses(function() { return self.screen === readingScreen && self.applyIntent === intent; }).catch(function() {});
			});
		});
		var changes = E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('候选与基线的真实差异')), diffTable(payload.candidate, payload.baseline) ]);
		var details = isExit ? [ changes, servicesTable(payload.services) ] : [
			this.previewSummary(payload),
			this.targetRolesSection(content) || this.savedRoleSummary(payload),
			changes,
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('候选关键项')), checklistNode(lifecycle.candidateChecks(payload.candidate)) ])
		].filter(Boolean);
		this.body.replaceChildren(
			title,
			alertBox('notice', [ introduction ]),
			...details,
			E('div', { 'class': 'cbi-section' }, [
				E('label', {}, [ acknowledge, ' ', isExit ? _('我确认退出影响并接受管理地址可能变化。') : _('我已备好带外回退路径，确认立即应用以上候选。') ]),
				E('div', { 'class': 'cbi-page-actions', 'style': 'display:flex;gap:.5rem;margin-top:.75rem' }, [
					applyButton,
					this.button(_('返回状态总览'), 'back-overview-prepared', 'cbi-button-neutral', function() {
						self.showOverview();
					}, false)
				])
			])
		);
	},

	/* ---------- import / restore ---------- */

	/* A later read can supersede a failed import, form check or preparation.
	 * Keep unrelated feedback, even if it arrives while the read is pending. */
	restoreFailure: function(message) {
		this.fail(message);
		this.screen.mappingError = this.feedback.firstChild;
	},

	clearRestoreFailure: function() {
		if (!this.screen || !this.screen.mappingError)
			return;
		if (this.feedback.firstChild === this.screen.mappingError)
			this.feedback.replaceChildren();
		this.screen.mappingError = null;
	},

	openRestore: function() {
		let self = this;
		this.setScreen('restore-form');
		var screen = this.screen;
		this.discover = null;
		this.form = null;
		this.confirmed = null;
		this.interfacesByName = null;
		this.restoreAck = null;
		var importText = E('textarea', {
			'class': 'cbi-input-textarea', rows: 10, spellcheck: 'false', wrap: 'off',
			'id': 'routepolicy-restore-import'
		}, '');
		var mappingBox = E('div', { 'id': 'routepolicy-restore-mapping' });
		/* Retain only the link to a successful import, never a second copy
		 * of the paste. null means untouched, '' means unverified. */
		var draftRevision = null;
		var loading = false;
		var handoffBlocked = false;
		var backButton = this.button(_('返回状态总览'), 'back-overview-restore', 'cbi-button-neutral', function() {
			if (self.screen === screen && !self.busy['restore-prepare'])
				return self.showOverview();
		}, false);
		/* Replace the form as soon as a new read or import starts. A failed
		 * or interrupted request cannot leave old confirmations usable. */
		var loadMapping = async function(content) {
			var importing = content !== undefined;
			if (loading || self.screen !== screen || self.busy['restore-prepare'])
				return;
			loading = true;
			if (importing) {
				draftRevision = '';
				// A previous receipt cannot identify this attempt, even if
				// a later status read returns the same candidate again.
				self.lastImport = null;
			}
			importButton.disabled = rereadButton.disabled = importText.disabled = true;
			self.form = self.restoreAck = null;
			mappingBox.replaceChildren(E('p', {}, importing ? _('正在校验导入的声明…') : _('正在读取暂存声明…')));
			try {
				/* A second query after import could return someone else's candidate. */
				var reply = importing ? await api.configImport(content) : await api.restoreStatus();
				if (self.screen !== screen)
					return;
				if (reply?.candidate_blocked === true) {
					handoffBlocked = true;
					self.clearRestoreFailure();
					mappingBox.replaceChildren(alertBox('error', [
						E('strong', {}, _('导入替换未完成，已暂停导入和准备恢复')),
						E('p', {}, _('请先重新读取设备上的声明。如果仍然提示，请在重启前妥善保留 /tmp/routepolicy 下的 restore.previous 和可能存在的 restore，核对设备外的原备份。不要直接覆盖或删除。'))
					]));
					return;
				}
				// Older cores can report the same plain error before or after
				// replacing the declaration. Re-read unless refusal is explicit.
				if (importing && reply?.ok === false && reply.candidate_blocked === false && !reply.receipt_unknown) {
					mappingBox.replaceChildren(alertBox('error', [
						E('strong', {}, _('本次导入被拒绝')),
						E('p', {}, _('粘贴内容已保留。请检查备份，或重新读取设备上的声明。'))
					]));
					self.restoreFailure(reply.error || reply.message || _('设备拒绝了这份声明。'));
					return;
				}
				if (!reply || reply.receipt_unknown || reply.ok !== true || typeof reply.candidate_pending !== 'boolean' ||
						(importing && !reply.candidate_pending))
					throw new Error(reply && (reply.error || reply.message) || _('设备未返回完整的导入状态。'));
				handoffBlocked = importing && !pendingCandidate(reply);
				self.renderRestoreMapping(mappingBox, reply, controls, importing);
				self.clearRestoreFailure();
				if (importing && self.restoreAck && importText.value === content)
					draftRevision = reply.candidate_revision;
				if (draftRevision !== null && draftRevision !== reply.candidate_revision)
					self.restoreTextEdited(screen);
			}
			catch (error) {
				if (self.screen !== screen)
					return;
				if (importing)
					handoffBlocked = true;
				mappingBox.replaceChildren(alertBox('error', [
					importing ? E('strong', {}, _('导入结果未知')) : '',
					E('p', {}, _('无法确认当前暂存的声明。请先重新读取设备上的声明，核对编号和条数。'))
				]));
				self.restoreFailure(importing ? _('粘贴内容已保留。设备可能仍在处理，请勿重复提交。')
					: error && error.message || _('读取导入声明失败。'));
			}
			finally {
				loading = false;
				// LuCI re-enables the clicked button when its handler settles.
				// Keep the retry unavailable until an explicit status read.
				importButton.style.display = handoffBlocked ? 'none' : '';
				importButton.disabled = handoffBlocked || self.canWrite === false;
				rereadButton.disabled = importText.disabled = false;
			}
		};
		/* Only deduplicate this read within its form. A pending request on
		 * a discarded form cannot block a new screen or update its result. */
		var rereadButton = this.button(_('重新读取设备上的声明'), 'restore-reread', 'cbi-button-neutral', function() {
			return loadMapping();
		}, false, {});
		var importButton = this.button(_('校验并导入声明'), 'config-import', 'cbi-button-apply', async function() {
			if (self.screen !== screen || loading || handoffBlocked || self.busy['restore-prepare'])
				return;
			var content = importText.value;
			if (!lifecycle.exportSizeOk(content)) {
				self.restoreFailure(_('导入内容为空或超过 2 MiB 上限。'));
				return Promise.resolve();
			}
			if (!await self.confirmAction(_('导入文本包含来源 URL、地址与本地主机等敏感明文；页面不会把它写入日志。确认导入为受限候选？')))
				return Promise.resolve();
			if (self.screen !== screen || importText.value !== content)
				return;
			return loadMapping(content);
		});
		var exportButton = this.button(_('导出声明备份'), 'config-export', 'cbi-button-neutral', async function() {
			if (self.screen !== screen || self.busy['restore-prepare'])
				return;
			if (!await self.confirmAction(_('备份包含来源 URL、地址和本地主机等敏感明文，仅授予管理员导出；请妥善保存，不要提交到仓库或日志。现在导出？')))
				return Promise.resolve();
			return api.configExport().then(function(reply) {
				if (!reply || reply.ok !== true || typeof reply.content !== 'string')
					throw new Error(reply && (reply.error || reply.message) || _('导出失败'));
				var blob = new Blob([ reply.content ], { type: 'text/plain;charset=utf-8' });
				var url = URL.createObjectURL(blob);
				var link = E('a', { href: url, download: 'routepolicy-config-export.tsv' });
				link.click();
				URL.revokeObjectURL(url);
			});
		});
		var controls = [ backButton, importButton, importText, exportButton, rereadButton ];
		importText.addEventListener('input', function() {
			draftRevision = '';
			self.restoreTextEdited(screen);
		});
		this.body.replaceChildren(
			E('h3', {}, _('导入恢复')),
			E('p', { 'class': 'cbi-section-descr' }, _('导入后先暂存，准备恢复时才写入应用配置。请重新选择目标接口和 DNS。导出和导入的备份包含敏感明文。')),
			E('div', { 'class': 'cbi-section' }, [ exportButton ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('粘贴声明备份文本')), importText, importButton ]),
			mappingBox,
			E('div', { 'class': 'cbi-page-actions', 'style': 'display:flex;gap:.5rem;margin:.75rem 0' }, [ rereadButton, backButton ])
		);
		loadMapping();
	},

	renderRestoreMapping: function(container, restore, controls, importing) {
		let self = this;
		var screen = this.screen;
		this.form = null;
		this.restoreAck = null;
		if (restore.declaration_phase === 'installed' && this.status.phase === 'rolled_back') {
			container.replaceChildren(alertBox('notice', [
				E('p', {}, _('网络已回滚，但上次导入的声明仍在设备上。请先返回状态总览，撤销已导入的声明，再准备恢复候选。'))
			]));
			return;
		}
		if (restore.candidate_pending !== true) {
			container.replaceChildren(E('p', { 'class': 'cbi-section-descr' }, _('当前没有待映射的导入声明。可先粘贴备份文本并导入。')));
			return;
		}
		var candidate = pendingCandidate(restore);
		if (!candidate) {
			container.replaceChildren(alertBox('error', [
				E('strong', {}, importing ? _('导入结果未知，无法完整核对回执') : _('无法完整核对设备保留的导入声明')),
				E('p', {}, importing
					? _('缺少有效的导入编号或清单摘要。粘贴内容已保留，请先重新读取设备上的声明，勿重复提交。')
					: _('缺少有效的导入编号或清单摘要，暂时无法准备恢复。确认核心和 LuCI 版本配套并刷新页面后，请重新粘贴备份文本并导入。'))
			]));
			return;
		}
		if (importing) {
			this.importSequence++;
			this.lastImport = candidate.revision;
		}
		var sequence = this.lastImport === candidate.revision ? this.importSequence : 0;
		var unportable = String(restore.unportable_fields || '').split(/\s+/).filter(Boolean);
		var discoverSection = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('目标设备自检（只读）')), E('p', { 'class': 'cbi-section-descr' }, _('读取目标设备接口以完成重新映射。'))
		]);
		var formSection = E('div', {});
		var danger = E('input', { type: 'checkbox', 'id': 'routepolicy-restore-danger-ack' });
		var unportableAck = E('input', { type: 'checkbox', 'id': 'routepolicy-restore-unportable-ack' });
		var textNotice = E('div', { 'class': 'alert-message notice', 'id': 'routepolicy-restore-text-changed', 'style': 'display:none' }, E('p', {},
			_('粘贴框中的文字与设备暂存的声明尚未核对，确认已重置。准备恢复只使用上方编号对应的声明。要使用粘贴框中的文字，请再次点击“校验并导入声明”。')));
		this.restoreAck = { screen: screen, danger: danger, unportableAck: unportableAck, notice: textNotice };
		var prepare = this.button(_('准备恢复候选（危险确认）'), 'restore-prepare', 'cbi-button-negative important', function() {
			if (self.screen !== screen || !container.contains(formSection) || self.busy['config-import'] || self.busy['config-export'])
				return;
			var built = self.readForm();
			if (!built.ok) {
				self.restoreFailure(built.errors.join('\n'));
				return Promise.resolve();
			}
			var result = lifecycle.appendRestoreConfirmations(built.content, danger.checked, unportableAck.checked, unportable.length > 0);
			if (!result.ok) {
				self.restoreFailure(result.errors.join('\n'));
				return Promise.resolve();
			}
			/* The revision belongs to the very form and confirmations above;
			 * the backend rejects the request once the candidate is replaced. */
			return self.prepareCandidate('restore', controls.concat(Object.values(self.form), [ danger, unportableAck ]), function() {
				return api.restorePrepare(result.content, candidate.revision);
			}, _('后端拒绝准备恢复候选'), built.content).catch(function(error) {
				if (self.screen === screen)
					self.restoreFailure(error && error.message || String(error));
			});
		});
		container.replaceChildren.apply(container, [
			alertBox('notice', [
				E('strong', {}, sequence ? _('刚导入的候选（本页第 %d 次导入）').format(sequence) : _('设备保留的导入声明')),
				E('p', {}, sequence
					? (importing ? _('已暂存，请对照备份核对下列内容。') : _('当前编号与本页最近一次导入一致。'))
					: _('这份声明可能来自其他页面或管理员。即使数量相同，内容也可能不同。无法确认时，请重新导入自己的备份。')),
				rowItem(_('导入编号'), candidate.revision, _('再次导入会使先前的确认失效。')),
				E('p', {}, [ _('声明状态（%s）').format(api.safeText(restore.declaration_phase)) ])
			]),
			candidateCountsNode(candidate),
			unportable.length ? E('div', { 'class': 'alert-message error' }, [
				E('strong', {}, _('不可移植 SmartDNS 字段（仅列名，不执行原配置）')),
				preBlock(restore.unportable_fields)
			]) : E('span', { style: 'display:none' }),
			discoverSection,
			formSection,
			textNotice,
			E('div', { 'class': 'cbi-section' }, [
				E('label', {}, [ danger, ' ', _('我确认按上述映射写入应用配置并替换现有清单。网络变更需要另行应用和确认（危险确认）。') ]),
				E('br'),
				E('label', {}, [ unportableAck, ' ', unportable.length ? _('我已逐项核对上述不可移植字段并确认。') : _('（本次导入没有不可移植字段）') ]),
				E('div', { 'class': 'cbi-page-actions', 'style': 'display:flex;gap:.5rem;margin-top:.75rem' }, [ prepare ])
			])
		]);
		if (!this.discover)
			this.runDiscover(discoverSection, formSection, container);
		else {
			this.renderDiscover(discoverSection);
			discoverSection.appendChild(E('p', { 'class': 'cbi-section-descr' },
				_('沿用本页上一次的接口自检结果。若接口已变化，请返回状态总览后重新进入。')));
			formSection.replaceChildren(this.topologyForm());
		}
	},

	/* Editing the text changes neither the staged candidate shown below nor
	 * the revision its confirmations belong to: withdraw them until the
	 * operator reviews the shown candidate again or imports the new text. */
	restoreTextEdited: function(screen) {
		var ack = this.restoreAck;
		if (!ack || ack.screen !== screen)
			return;
		ack.danger.checked = false;
		ack.unportableAck.checked = false;
		ack.notice.style.display = '';
	},

	/* ---------- exit ---------- */

	openExit: function() {
		let self = this;
		this.setScreen('exit-form');
		var screen = this.screen;
		var box = E('div', { 'id': 'routepolicy-exit-box' }, [
			E('p', { 'class': 'cbi-section-descr' }, _('退出（恢复最初接入地址与 DHCP/DNS 服务状态）与“停用并清理”（运行状态页，停用分流但保留接管配置）以及卸载（包管理/诊断页删除程序）不同。'))
		]);
		var backButton = this.button(_('返回状态总览'), 'back-overview-exit', 'cbi-button-neutral', function() {
			if (self.screen === screen && !self.busy['exit-prepare'])
				return self.showOverview();
		}, false);
		var previewButton = this.button(_('查看退出影响预览'), 'exit-preview', 'cbi-button-action', function() {
			if (self.screen !== screen || self.busy['exit-prepare'])
				return;
			return api.exitPreview().then(function(reply) {
				if (self.screen === screen)
					self.renderExitPreview(box, reply, [ backButton, previewButton ]);
			});
		});
		this.body.replaceChildren(
			E('h3', {}, _('退出接管')),
			box,
			E('div', { 'style': 'display:flex;gap:.5rem' }, [
				previewButton,
				backButton
			])
		);
	},

	renderExitPreview: function(box, reply, controls) {
		let self = this;
		var screen = this.screen;
		if (!reply || reply.ok !== true) {
			box.replaceChildren(alertBox('error', [
				E('strong', {}, _('退出预览被后端拒绝')),
				E('p', {}, [ api.safeText(reply && (reply.error || reply.message) || _('可能尚无可验证的已确认接管')) ])
			]));
			return;
		}
		var rows = [
			rowItem(_('退出状态'), reply.state === 'ready' ? _('就绪（可继续）') : api.safeText(reply.state, _('未知'))),
			rowItem(_('分流将停止'), reply.routing_will_stop === true ? _('是') : api.safeText(reply.routing_will_stop)),
			rowItem(_('管理地址可能变化'), reply.management_may_change === true ? _('是') : api.safeText(reply.management_may_change)),
			rowItem(_('需要明确确认'), reply.confirmation_required === true ? _('是') : api.safeText(reply.confirmation_required))
		];
		if (reply.conflicts)
			rows.push(E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('冲突/归属问题')),
				E('div', { 'class': 'cbi-value-field' }, preBlock(reply.conflicts))
			]));
		if (reply.warning)
			rows.push(E('p', { 'class': 'cbi-section-descr' }, [ reply.warning ]));
		var nodes = [ E('div', { 'class': 'cbi-section' }, rows) ];
		if (reply.state === 'ready') {
			nodes.push(this.button(_('准备退出候选'), 'exit-prepare', 'cbi-button-apply important', function() {
				if (self.screen !== screen || self.busy['exit-preview'])
					return;
				return self.prepareCandidate('exit', controls, function() {
					return api.exitPrepare();
				}, _('后端拒绝准备退出'));
			}));
		}
		else {
			nodes.push(E('p', { 'class': 'alert-message error' }, _('当前状态不允许退出（例如存在外部修改或归属证据缺失）；请先按状态自检处理冲突。')));
		}
		box.replaceChildren.apply(box, [
			E('div', { 'class': 'alert-message notice' }, E('p', {}, _('退出预览展示实际归属差异；确认后才会执行。')))
		].concat(nodes));
	}
});
