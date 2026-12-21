'use strict';
'require view';
'require fs';
'require poll';

function readStatus() {
	return fs.read('/var/run/routepolicy-installer.status').catch(() => null);
}

function show(panel, data) {
	const [job, phase, target, timestamp, core, luci] = (data || '').split('\n');
	const pending = phase === 'waiting' || phase === 'installing';
	const complete = phase === 'complete' && core === target && luci === target && target;
	panel.replaceChildren();
	if (!/^\/var\/run\/routepolicy-install\.[a-zA-Z0-9]{6}$/.test(job) ||
	    (!pending && !complete && phase !== 'failed')) {
		panel.appendChild(E('p', {}, _('暂无可读的上传记录。设备重启会清除记录。若刚上传，请重新登录后刷新页面。')));
		return;
	}

	const message = pending
		? (phase === 'waiting' ? _('等待软件包数据库解锁') : _('正在预检、安装并核验，请勿重复上传'))
		: (complete ? _('安装完成，核心和 LuCI 版本均与目标一致，RPC 核验通过')
			: _('安装失败，可能只有部分软件包已安装。请先排查原因，勿重复上传。'));
	panel.appendChild(E('div', { 'class': 'alert-message ' + (pending ? 'notice' : complete ? 'success' : 'error') }, message));
	const rows = [
		[_('状态更新时间'), new Date(Number(timestamp) * 1000).toLocaleString()],
		[_('目标版本'), target]
	];
	if (pending) {
		rows.push([_('自动刷新'), _('每 3 秒检查一次。若连接中断，请重新登录。')]);
	} else {
		rows.push([_('核心版本'), core || _('未检测到')], [_('LuCI 版本'), luci || _('未检测到')]);
		if (!complete)
			rows.push([_('详细日志（SSH）'), job + '/log']);
	}
	panel.appendChild(E('table', { 'class': 'table' }, rows.map(([name, value]) =>
		E('tr', { 'class': 'tr' }, [
			E('th', { 'class': 'th left' }, name),
			E('td', { 'class': 'td left' }, [document.createTextNode(value)])
		]))));
	return pending;
}

return view.extend({
	load: readStatus,
	render: function(data) {
		const panel = E('div', { 'aria-live': 'polite' });
		const tick = async () => {
			if (!panel.isConnected) {
				poll.remove(tick);
				return;
			}
			const next = await readStatus();
			if (next !== data) {
				data = next;
				if (!show(panel, next))
					poll.remove(tick);
			}
		};
		if (show(panel, data))
			poll.add(tick, 3);
		return E('div', {}, [
			E('h2', {}, _('RoutePolicy 安装状态')),
			E('p', {}, _('仅显示本次开机以来最近一次上传安装器的结果。版本为安装结束时的记录，后续手动安装或在线更新不会改写此记录。')),
			panel
		]);
	},
	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
