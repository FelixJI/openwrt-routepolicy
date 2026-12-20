'use strict';
'require view';
'require routepolicy/runtime as rpRuntime';
'require form';
'require uci';
'require ui';
'require routepolicy/api as api';
'require routepolicy/source-options as sourceOptions';

return view.extend({
	load: function() { return uci.load('routepolicy'); },

	render: function() {
		let m = new form.Map('routepolicy', _('清单来源'), _('保存并应用后，请在“运行状态”点击“更新全部来源”。下载路径决定从哪个出口获取清单，目标集合决定规则生效后流量走哪个出口。更新失败时保留原清单。'));
		let s = m.section(form.GridSection, 'source', _('远程来源'));
		s.anonymous = true;
		s.handleAdd = function(ev) {
			return form.GridSection.prototype.handleAdd.call(this, ev, api.newSourceName(uci));
		};
		s.addremove = true;
		s.sortable = true;
		s.nodescriptions = true;

		let o = s.option(form.Flag, 'enabled', _('启用'));
		o.default = '0';
		o.rmempty = false;
		o = s.option(form.Value, 'name', _('名称'));
		o.rmempty = false;
		o.datatype = 'maxlength(80)';
		o = s.option(form.Value, 'url', _('HTTPS URL'));
		o.rmempty = false;
		o.validate = (sid, value) => sourceOptions.validateURL(value);
		o = s.option(form.ListValue, 'format', _('输入格式'));
		sourceOptions.formats.forEach(format => o.value(format.value, format.label));
		o.default = 'plain-domain';
		o = s.option(form.ListValue, 'target', _('目标集合'));
		sourceOptions.targets.forEach(target => o.value(target.value, target.label));
		o.default = 'domain-policy';
		o.validate = function(sid, value) {
			const peer = this.map.lookupOption('format', sid);
			const format = peer && peer[0].formvalue(peer[1]);
			return format && value ? sourceOptions.validateTarget(format, value) : true;
		};
		o = s.option(form.ListValue, 'update_via_policy_interface', _('下载路径'));
		sourceOptions.sourcePaths(uci).forEach(path => o.value(path.value, path.label));
		o.default = '';
		o.rmempty = true;
		o = s.option(form.Value, 'min_entries', _('最低有效条目数'));
		o.datatype = 'range(1,10000000)';
		o.default = '1';
		o = s.option(form.Value, 'max_shrink_percent', _('允许最大缩减比例（%）'));
		o.datatype = 'range(0,100)';
		o.default = '50';
		o.description = _('新清单条目减少超过此比例时，继续使用旧清单。');

		this.map = m;
		return rpRuntime.wrap(m.render());
	},
	handleSave: function() {
		return this.saveSources();
	},
	handleSaveApply: function(ev, mode) {
		return this.saveSources(() => ui.changes.apply(mode == '0'));
	},
	saveSources: function(apply) {
		// The footer remains accessible while the form is inert. A later
		// Save & Apply upgrades a pending Save, but never applies twice.
		if (apply && !this.pendingApply)
			this.pendingApply = apply;
		if (this.savingSources)
			return this.savingSources;
		const map = this.map;
		map.root.inert = true;
		this.savingSources = Promise.resolve().then(async () => {
			await map.save();
			try {
				if (await api.nameAnonymousSources(uci))
					await map.render();
			}
			catch (error) {
				// Save already staged the edits. Clear a failed read so the next Save can load again.
				await uci.load('routepolicy').then(
					() => map.render(),
					() => uci.unload('routepolicy')
				).catch(function() {});
				ui.addNotification(null, E('p', {}, [ _('来源名称转换失败。'), api.safeText(error && error.message) ]), 'error');
				throw error;
			}
			if (this.pendingApply)
				await this.pendingApply();
		}).finally(() => {
			map.root.inert = false;
			this.pendingApply = this.savingSources = null;
		});
		return this.savingSources;
	},
	handleReset: function(ev) {
		if (!this.savingSources)
			return this.map.reset();
	}
});
