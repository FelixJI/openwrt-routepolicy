'use strict';
'require view';
'require routepolicy/runtime as rpRuntime';
'require ui';
'require routepolicy/api as api';

function report(value) {
	if (!value || value.operation !== 'diagnose' || !Array.isArray(value.checks)) return '';
	const lines = [ _('RoutePolicy 诊断报告') ];
	for (const [state, label] of [['fail', _('失败')], ['warn', _('提醒')], ['pass', _('通过')]]) {
		const rows = value.checks.filter(row => row.status === state);
		if (!rows.length) continue;
		lines.push('', label + ' (' + rows.length + ')');
		for (const row of rows) lines.push('[' + row.name + '] ' + row.detail);
	}
	return lines.join('\n');
}

return view.extend({
	load: function() { return api.diagnose(); },

	render: function(initial) {
		let text = report(initial);
		let output = E('pre', { 'class': 'routepolicy-diagnostic-output', tabindex: '0', 'style': 'white-space:pre-wrap;overflow-wrap:anywhere' }, [ text || _('未取得诊断报告，请重新诊断。') ]);
		let self = this;
		let invoke = function(method, label, confirmText) {
			return E('button', { 'class': method === 'importLegacy' ? 'cbi-button cbi-button-negative' : 'cbi-button cbi-button-neutral', 'click': ui.createHandlerFn(self, function() {
				if (confirmText && !window.confirm(confirmText)) return;
				return api[method]().then(function(reply) {
					text = method === 'diagnose' ? report(reply) : '';
					download.disabled = !text;
					output.textContent = text || _('未取得诊断报告，请重新诊断。');
					if (!text) api.notice(ui, reply, label);
				});
			}) }, label);
		};
		let download = E('button', { 'class': 'cbi-button cbi-button-neutral', 'click': function() {
			if (!text) return;
			let file = new Blob([text], { type: 'text/plain;charset=utf-8' });
			let link = document.createElement('a');
			link.href = URL.createObjectURL(file); link.download = 'routepolicy-diagnose.txt'; link.click(); URL.revokeObjectURL(link.href);
		} }, _('下载脱敏报告'));
		download.disabled = !text;

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('诊断与迁移')),
			rpRuntime.panel(),
			E('p', { 'class': 'cbi-section-descr' }, _('先查看失败和提醒项。可在终端访问目标站点前后各下载一份报告，对比 DNS、分类和出口计数。报告省略地址、清单 URL 和凭据，保留版本、上游服务商统计和规则状态。')),
			E('div', { 'class': 'cbi-page-actions', 'style': 'display:flex;gap:.5rem;flex-wrap:wrap;margin:.75rem 0' }, [
				invoke('diagnose', _('重新诊断')),
				invoke('importLegacy', _('导入 /etc/splitroute'), _('仅复制和转换 /etc/splitroute 中的旧数据，不会删除旧文件。继续吗？')),
				download
			]),
			E('p', { 'class': 'alert-message notice' }, _('旧版数据请放在 /etc/splitroute，导入后保留原文件。')),
			output
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
