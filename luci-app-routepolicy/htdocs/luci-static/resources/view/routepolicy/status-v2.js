'use strict';
'require view';
'require ui';
'require uci';
'require routepolicy/api as api';

const UPDATE_SCRIPT = [
	'set -eu',
	'',
	'sysupgrade -b /tmp/before-routepolicy.tar.gz',
	'',
	'REPO=FelixJI/openwrt-routepolicy',
	'ASSET_URLS="$(wget -qO- "https://api.github.com/repos/${REPO}/releases/latest" \\',
	'  | jsonfilter -e \'@.assets[*].browser_download_url\')"',
	'',
	'cd /tmp',
	'rm -rf routepolicy-media',
	'mkdir routepolicy-media',
	'cd routepolicy-media',
	'printf \'%s\\n\' "$ASSET_URLS" | while IFS= read -r asset_url; do',
	'  wget -O "${asset_url##*/}" "$asset_url"',
	'done',
	'sha256sum -c SHA256SUMS',
	'',
	'# 仅从 0.3.3-r1 升级需先执行 /etc/init.d/routepolicy stop（旧回执未绑定 boot）；',
	'# 其他版本不要预先停止服务，安装失败时旧运行态应保持原样继续运行。',
	'sh install.sh --allow-local-unsigned',
	'ubus list | grep -qx routepolicy',
	'ubus call routepolicy status \'{}\''
].join('\n');

const ENABLE_COMMAND = [
	'routepolicyctl validate &&',
	'uci set routepolicy.main.enabled=\'1\' &&',
	'uci commit routepolicy &&',
	'/etc/init.d/routepolicy restart'
].join('\n');

function stateText(value, yes, no) {
	if (value === true) return yes || _('正常');
	if (value === false) return no || _('否');
	return api.safeText(value);
}

function statusRow(label, value, description) {
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, label),
		E('div', { 'class': 'cbi-value-field' }, [
			E('strong', {}, api.safeText(value)),
			description ? E('div', { 'class': 'cbi-value-description' }, api.safeText(description)) : ''
		])
	]);
}

function commandBlock(content, label) {
	return E('pre', {
		'class': 'command',
		'aria-label': label,
		'style': 'white-space:pre-wrap;overflow-wrap:anywhere;user-select:text'
	}, api.safeText(content));
}

function resultNode(reply, fallback) {
	let ok = reply && reply.ok;
	let detail = reply && (reply.error || reply.message);
	return E('div', { 'class': 'alert-message ' + (ok ? 'notice' : 'error') }, [
		E('strong', {}, ok ? _('操作成功') : _('操作失败')),
		E('p', {}, api.safeText(detail, fallback))
	]);
}

async function readEnabled() {
	const status = await api.status();
	if (!status || status.ok !== true || !status.service || typeof(status.service.enabled) !== 'boolean')
		throw new Error(status && (status.error || status.message) || _('无法读取当前 RoutePolicy 开关。'));
	return status.service.enabled;
}

return view.extend({
	load: function() {
		return Promise.all([ api.status(), uci.load('routepolicy') ]);
	},

	render: function(data) {
		let status = Array.isArray(data) ? (data[0] || {}) : (data || {});
		let service = status.service || {};
		const guardKey = 'routepolicy.uci-confirm-until';
		const checkRollbackWindow = function() {
			if (Date.now() < Number(window.localStorage.getItem(guardKey)))
				throw new Error(_('上一次 UCI 操作可能仍在等待回滚，请稍后重试。'));
		};
		let changingEnabled = false;
		let enabledButtons = [];
		let routing = status.routing || {};
		let dns = status.smartdns || {};
		let sets = status.sets || {};
		let interfaces = status.interfaces || {};
		let versions = status.versions || {};
		let feedback = E('div', { 'id': 'routepolicy-operation-result' });
		let self = this;

		let showPending = function(label) {
			feedback.replaceChildren(E('div', { 'class': 'alert-message notice' }, [
				E('strong', {}, label), E('p', {}, _('请稍候，操作完成前不要关闭页面。'))
			]));
		};

		let run = function(method, label, confirmation, buttonClass) {
			return E('button', {
				'class': 'cbi-button ' + (buttonClass || 'cbi-button-neutral'),
				'click': ui.createHandlerFn(self, function() {
					if (confirmation && !window.confirm(confirmation)) return Promise.resolve();
					showPending(label);
					return api[method]().then(function(reply) {
						feedback.replaceChildren(resultNode(reply, label));
						api.notice(ui, reply, label);
						return reply;
					}, function(error) {
						let reply = { ok: false, error: error && error.message || String(error) };
						feedback.replaceChildren(resultNode(reply, label));
						throw error;
					});
				})
			}, label);
		};

		let setEnabled = function(enabled) {
			let label = enabled ? _('启用并应用') : _('停用并清理');
			let confirmation = enabled
				? _('启用会应用 nftables、策略路由和 SmartDNS 片段。首次启用前，请确认可通过 VMM 控制台回退。继续吗？')
				: _('停用会删除 RoutePolicy 自有的 nftables 表、策略路由和 SmartDNS 片段。继续吗？');
			let button = E('button', {
				'class': 'cbi-button ' + (enabled ? 'cbi-button-positive important' : 'cbi-button-negative'),
				'click': ui.createHandlerFn(self, async function() {
					if (changingEnabled || !window.confirm(confirmation)) return;
					changingEnabled = true;
					enabledButtons.forEach(b => { b.disabled = true; });
					showPending(label);
					try {
						checkRollbackWindow();
						const current = await readEnabled();
						checkRollbackWindow();
						if (current !== enabled) {
							uci.set('routepolicy', 'main', 'enabled', enabled ? '1' : '0');
							await uci.save();
							feedback.replaceChildren(E('div', { 'class': 'alert-message notice' }, [
								E('strong', {}, _('配置已暂存')),
								E('p', {}, _('正在等待 UCI 确认提交。'))
							]));
							// uci.apply() returns before the scheduled confirmation finishes.
							const rollbackSeconds = 10;
							// Keep this page's native rollback window visible across navigation and tabs.
							checkRollbackWindow();
							const until = String(Date.now() + rollbackSeconds * 1000);
							window.localStorage.setItem(guardKey, until);
							try {
								if (await uci.callApply(rollbackSeconds, true) !== 0)
									throw new Error(_('UCI 提交失败。'));
								if (await uci.callConfirm() !== 0)
									throw new Error(_('UCI 确认提交失败。'));
							} catch (error) {
								window.localStorage.setItem(guardKey, String(Date.now() + rollbackSeconds * 1000));
								throw error;
							}
							if (window.localStorage.getItem(guardKey) === until)
								window.localStorage.removeItem(guardKey);
						}
						if (await readEnabled() !== enabled)
							throw new Error(_('RoutePolicy 开关已发生变化，请核对后重试。'));
						checkRollbackWindow();
						const reply = await api.apply();
						feedback.replaceChildren(resultNode(reply, label));
						api.notice(ui, reply, label);
						if (reply && reply.ok)
							window.location.reload();
						return reply;
					} catch (error) {
						feedback.replaceChildren(resultNode({ ok: false, error: error && error.message || String(error) }, label));
						throw error;
					} finally {
						changingEnabled = false;
						enabledButtons.forEach(b => { b.disabled = false; });
					}
				})
			}, label);
			enabledButtons.push(button);
			return button;
		};

		let interfaceRows = [];
		for (let name in interfaces) {
			let iface = interfaces[name] || {};
			interfaceRows.push(E('div', { 'class': 'tr' }, [
				E('div', { 'class': 'td' }, name),
				E('div', { 'class': 'td' }, api.safeText(iface.device)),
				E('div', { 'class': 'td' }, api.safeText(iface.address)),
				E('div', { 'class': 'td' }, stateText(iface.online, _('在线'), _('离线'))),
				E('div', { 'class': 'td' }, api.safeText(iface.message))
			]));
		}
		let interfaceTableRows = [
			E('div', { 'class': 'tr table-titles' }, [
				E('div', { 'class': 'th' }, _('逻辑接口')),
				E('div', { 'class': 'th' }, _('实际设备')),
				E('div', { 'class': 'th' }, _('IPv4 地址')),
				E('div', { 'class': 'th' }, _('状态')),
				E('div', { 'class': 'th' }, _('说明'))
			])
		].concat(interfaceRows.length ? interfaceRows : [
			E('div', { 'class': 'tr' }, E('div', { 'class': 'td' }, _('状态接口未返回接口数据')))
		]);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('运行状态')),
			E('div', { 'class': 'cbi-map-descr' }, _('查看保存配置与实际运行态，并通过 LuCI 标准应用流程执行启停。验证只检查候选，不会修改网络。')),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('服务与配置')),
				statusRow(_('RoutePolicy LuCI 版本'), api.safeText(versions.luci_app_routepolicy, _('未检测到')), _('已安装 luci-app-routepolicy APK 的完整版本。')),
				statusRow(_('SmartDNS 版本'), api.safeText(versions.smartdns, _('未检测到')), _('已安装 smartdns APK 的完整版本。')),
				statusRow(_('管理开关'), stateText(service.enabled, _('已启用'), _('已停用')), _('决定应用时启动策略，还是停用并清理自有状态。')),
				statusRow(_('守护进程'), stateText(service.running === undefined ? service.state : service.running, _('运行中'), _('未运行')), service.message),
				statusRow(_('配置应用状态'), stateText(service.applied, _('已应用'), _('未应用')), status.last_apply),
				statusRow(_('策略路由'), stateText(routing.real_default === undefined ? routing.state : routing.real_default, _('默认路由已就绪'), _('默认路由未就绪')), routing.blackhole ? _('Blackhole 后备已就绪') : _('未确认 Blackhole 后备')),
				statusRow(_('SmartDNS'), stateText(dns.running === undefined ? dns.state : dns.running, _('运行中'), _('未运行')), dns.fragment_loaded ? _('RoutePolicy 片段已加载') : _('RoutePolicy 片段未加载')),
				statusRow(_('动态策略集合'), sets.domain_policy4 === undefined ? '—' : sets.domain_policy4, _('当前 IPv4 元素数量')),
				statusRow(_('最近更新'), status.last_update, status.last_error || _('无最近错误'))
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('配置与运行操作')),
				E('p', { 'class': 'cbi-section-descr' }, _('“保存”只暂存 UCI；“启用并应用/停用并清理”会保存开关并通过 LuCI 的受控应用流程提交。重新应用不会改变启停开关。')),
				E('div', { 'class': 'cbi-page-actions' }, [
					setEnabled(true), ' ', setEnabled(false), ' ',
					run('validate', _('验证候选配置')), ' ',
					run('apply', _('重新应用当前配置'), _('这会按当前已提交的启停开关重新同步运行态。继续吗？'), 'cbi-button-action'), ' ',
					run('update', _('更新全部来源')), ' ',
					run('rollback', _('回滚上一份清单'), _('将恢复上一份已知可用清单。继续吗？'), 'cbi-button-negative'), ' ',
					E('button', { 'class': 'cbi-button cbi-button-neutral', 'click': function() { window.location.reload(); } }, _('刷新状态'))
				]),
				feedback
			]),
			E('div', { 'class': 'cbi-section', 'id': 'routepolicy-release-upgrade' }, [
				E('h3', {}, _('升级与启用命令')),
				E('p', { 'class': 'cbi-section-descr' }, _('以下内容仅供管理员复制到 SSH 执行，页面不会自动执行命令。升级脚本会先备份配置，下载 latest Release 的完整介质并核对 SHA256SUMS 后，再经 install.sh 单入口更新两个 APK。')),
				E('h4', {}, _('更新脚本')),
				commandBlock(UPDATE_SCRIPT, _('RoutePolicy latest Release 更新脚本')),
				E('h4', {}, _('启用命令')),
				E('p', {}, _('请先核对接口和 SmartDNS 配置，并保留可用的控制台回退入口。该命令会校验配置、提交启用开关并同步服务运行态。')),
				commandBlock(ENABLE_COMMAND, _('RoutePolicy 启用命令'))
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('接口观测')),
				E('div', { 'class': 'table cbi-section-table' }, interfaceTableRows)
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
