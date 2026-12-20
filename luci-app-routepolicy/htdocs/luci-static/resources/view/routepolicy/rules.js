'use strict';
'require view';
'require routepolicy/runtime as rpRuntime';
'require ui';
'require routepolicy/api as api';
'require routepolicy/rule-editor as ruleEditor';

return view.extend({
	render: function() {
		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('人工规则')),
			rpRuntime.panel(),
			E('p', { 'class': 'cbi-section-descr' }, _('专用 RPC 只允许读取和写入四类固定清单，并在写入前逐行校验。')),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('保存后如何生效')),
				E('p', { 'class': 'cbi-section-descr' }, _('“校验并保存”只保存规则，不会立即改变运行态。')),
				E('ol', {}, [
					E('li', {}, _('保存成功后打开“运行状态”页面。')),
					E('li', {}, _('先点击“验证候选配置”，确认当前配置和人工规则均通过校验。')),
					E('li', {}, _('验证通过后点击“重新应用当前配置”，完成后新规则才会进入运行态；若 RoutePolicy 未启用，请改用“启用并应用”。'))
				])
			]),
			ruleEditor.render({
				id: 'routepolicy-rules',
				rows: 20,
				canWrite: typeof L.hasViewPermission !== 'function' || L.hasViewPermission() === true,
				confirmDiscard: function(message) { return window.confirm(message); },
				onResult: function(reply) { api.notice(ui, reply, _('人工规则保存失败')); }
			})
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
