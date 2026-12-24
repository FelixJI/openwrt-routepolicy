'use strict';
'require view';
'require fs';
'require poll';

const MAX_MISSES = 5;
const DENIED = {};
const STEPS = {
	'apk-lock': [ ['none'], _('等待软件包数据库解锁'), _('确认其他软件包操作已结束。不要删除锁文件。') ],
	platform: [ ['none'], _('检查设备与系统'), _('在系统概览核对官方 OpenWrt 25.12、x86_64 和 APK 工具。') ],
	media: [ ['none'], _('检查安装介质'), _('重新核对完整安装器、签名和发布清单，勿关闭校验。') ],
	admission: [ ['none', 'deps'], _('检查写锁和已有操作'), _('检查是否有配置写入、待确认的向导操作或未完成的恢复。回到原入口处理，勿删除锁或恢复记录。') ],
	pending: [ ['none', 'deps'], _('检查待提交或待确认配置'), _('回到原配置页面，核对并确认或撤销自己的改动。其他管理员的操作请由本人处理。') ],
	compatibility: [ ['none'], _('检查保留配置和版本兼容性'), _('备份现有配置，核对两包版本和配置格式，使用兼容版本，勿强制降级。') ],
	'deps-plan': [ ['none'], _('预检依赖与官方软件源'), _('检查当前系统补丁版的官方签名源、连接和依赖冲突，勿覆盖已安装的软件包。') ],
	'deps-write': [ ['none', 'deps'], _('安装依赖'), _('在系统软件包页面检查剩余空间和已安装的依赖，保留现有软件源。') ],
	'pair-plan': [ ['none', 'deps'], _('离线预检核心和 LuCI'), _('核对依赖是否齐全、双包是否来自同一安装器，勿强行替换其他包。') ],
	'pair-write': [ ['none', 'deps', 'pair'], _('写入核心和 LuCI'), _('保留同版介质，在系统软件包页面核对两个版本与剩余空间。') ],
	manifest: [ ['pair'], _('核验安装清单'), _('检查核心、LuCI 和其他包是否意外变更，核实前请勿启用分流。') ],
	rpc: [ ['landed'], _('核验 RPC 服务'), _('重新登录，查看系统日志中的 rpcd 消息。请先核实服务可用，再配置或启用分流。') ],
	validate: [ ['verified'], _('验证已启用实例的配置'), _('在路由策略页面检查接口、DNS 和规则，修正并验证后再应用。') ]
};

const EFFECTS = {
	none: _('后台尚未写入依赖或应用双包。'),
	deps: _('依赖可能已部分或全部安装，尚未写入应用双包。'),
	pair: _('核心和 LuCI 可能只安装了一部分，依赖也可能有变化。'),
	landed: _('已核对核心和 LuCI 的安装版本，RPC 尚未通过核验。'),
	verified: _('双包版本和 RPC 已核验，尚未确认已启用实例的配置通过验证。')
};

async function readStatus() {
	try {
		return await fs.read('/var/run/routepolicy-installer.status');
	}
	catch (e) {
		return e && e.name === 'PermissionError' ? DENIED : null;
	}
}

function parseStatus(data) {
	if (typeof data !== 'string' || data.length > 1024 || !data.endsWith('\n'))
		return null;
	const fields = data.slice(0, -1).split('\n');
	const [job, phase, target, timestamp, core, luci, step, scope] = fields;
	const version = /^[0-9][0-9A-Za-z._+~-]{0,127}$/;
	if (fields.length < 6 || !/^\/var\/run\/routepolicy-install\.[a-zA-Z0-9]{6}$/.test(job) ||
	    !version.test(target) || !/^[0-9]{1,10}$/.test(timestamp) ||
	    (core && !version.test(core)) || (luci && !version.test(luci)))
		return null;

	const pending = phase === 'waiting' || phase === 'installing';
	const complete = phase === 'complete' && core === target && luci === target;
	if (phase !== 'failed' && (fields.length !== 6 || !(complete || (pending && !core && !luci))))
		return null;

	/* Old installers have six fields. A broken extension cannot authorize
	 * claims about the stage or the extent of package writes. */
	const detail = fields.length === 8 && Object.prototype.hasOwnProperty.call(STEPS, step) && STEPS[step][0].includes(scope)
		? [STEPS[step][1], EFFECTS[scope], STEPS[step][2]] : null;
	return { job, phase, target, timestamp, core, luci, pending, complete, detail };
}

function table(rows) {
	return E('table', { 'class': 'table' }, rows.map(([name, value]) =>
		E('tr', { 'class': 'tr' }, [
			E('th', { 'class': 'th left' }, name),
			E('td', { 'class': 'td left' }, [document.createTextNode(value)])
		])));
}

function header(record) {
	return [
		[_('上传编号'), record.job.slice(-6)],
		[_('状态更新时间'), new Date(Number(record.timestamp) * 1000).toLocaleString()],
		[_('目标版本'), record.target]
	];
}

function show(panel, record) {
	const { job, phase, core, luci, pending, complete, detail } = record;
	const message = pending
		? (phase === 'waiting' ? _('上次进度为等待软件包数据库解锁，尚无最终结果。') : _('上次记录显示正在预检、安装并核验，尚无最终结果。'))
		: (complete ? _('安装完成，核心和 LuCI 版本均与目标一致，RPC 核验通过')
			: _('安装失败。请先核对停止位置和已安装的软件包，勿重复上传。'));
	const rows = header(record);
	if (pending) {
		rows.push([_('自动刷新'), _('登录有效时每 3 秒检查一次。安装可能使会话过期，若提示过期，请重新登录后回到本页，勿重复上传。')],
			[_('进度长时间未变'), _('无法仅凭记录确认后台仍在运行。请在「状态 → 系统日志」查看 routepolicy-installer 消息，勿重复上传。')]);
	} else {
		if (!complete) {
			rows.push([_('停止位置'), detail ? detail[0] : _('未知，未取得可靠的失败步骤')],
				[_('后台写入范围'), detail ? detail[1] : _('未知，可能只安装了部分软件包。')]);
		}
		rows.push([_('核心版本'), core || _('未检测到')], [_('LuCI 版本'), luci || _('未检测到')]);
		rows.push([_('下一步'), complete
			? _('首次配置请打开「服务 → 路由策略 → 初始化与恢复向导」。升级后请核对运行状态，确认分流是否生效。')
			: (detail ? detail[2] : _('核对系统软件包和系统日志中的 routepolicy-installer 记录，保留介质。'))]);
		if (!complete)
			rows.push([_('详细日志（SSH）'), job + '/log']);
	}
	panel.replaceChildren(E('div', { 'class': 'alert-message ' + (pending ? 'notice' : complete ? 'success' : 'error') }, message), table(rows));
}

function unavailable(panel, data, last, misses) {
	const message = data === DENIED ? _('当前登录无权读取安装记录，结果未知。首次安装请重新登录，仍无权限请联系管理员。')
		: data === null ? _('暂时无法读取安装状态，当前结果未知。')
		: (data === '' ? _('安装记录为空，无法判断安装结果。') : _('安装记录不完整或不一致，无法判断安装结果。'));
	panel.replaceChildren(E('div', { 'class': 'alert-message warning' }, message),
		E('p', {}, misses < MAX_MISSES
			? _('登录仍有效时每 3 秒自动重读。若提示会话过期，请重新登录后回到本页，勿重复上传。')
			: _('已暂停自动检查。请手动重新读取，仍无法读取时请重新登录。勿重复上传。')));
	if (last) {
		const rows = header(last);
		rows.push([_('上次进度'), last.pending ? (last.phase === 'waiting' ? _('等待解锁') : _('安装中'))
			: (last.complete ? _('上次核验通过') : _('上次安装失败'))]);
		panel.appendChild(E('h3', {}, _('上次可读记录（仅供参考，当前上传可能已变化）')));
		panel.appendChild(table(rows));
	}
}

return view.extend({
	load: readStatus,
	render: function(data) {
		const panel = E('div', { 'aria-live': 'polite' });
		let last = null, previous, misses = 0, polling = false;
		/* poll.add() can tick synchronously before render attaches the panel.
		 * Treat registration as part of the read that just completed. */
		let reading = true;
		const tick = () => polling && refresh(false);
		const button = E('button', { 'class': 'cbi-button cbi-button-neutral', type: 'button',
			click: () => refresh(true) }, _('重新读取状态'));

		function schedule(active) {
			if (active === polling)
				return;
			polling = active;
			if (active)
				poll.add(tick, 3);
			else
				poll.remove(tick);
		}

		function display(raw) {
			const next = parseStatus(raw);
			if (next) {
				if (misses || previous !== raw)
					show(panel, next);
				last = next;
				previous = raw;
				misses = 0;
			} else {
				unavailable(panel, raw, last, ++misses);
			}
			schedule(next ? next.pending : misses < MAX_MISSES);
		}

		async function refresh(manual) {
			if (reading)
				return;
			if (!panel.isConnected)
				return schedule(false);
			reading = button.disabled = true;
			try {
				const raw = await readStatus();
				if (!panel.isConnected)
					return schedule(false);
				if (manual)
					misses = 0;
				display(raw);
			} finally {
				reading = button.disabled = false;
			}
		}

		display(data);
		reading = false;
		return E('div', {}, [
			E('h2', {}, _('RoutePolicy 安装状态')),
			E('p', {}, _('仅显示本次开机以来最近一次上传安装器的结果，重启会清除记录。版本为安装结束时的记录，手动安装或在线更新不会改写此记录。')),
			panel,
			button
		]);
	},
	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
