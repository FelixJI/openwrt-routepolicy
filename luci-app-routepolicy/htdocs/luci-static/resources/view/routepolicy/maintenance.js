'use strict';
'require view';
'require request';
'require poll';

const endpoint = L.url('admin/services/routepolicy/maintenance-status');
const selectionKey = endpoint + ':package';
const packageName = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,127}$/;

function readSelection() {
	try {
		const name = window.sessionStorage.getItem(selectionKey);
		return packageName.test(name || '') ? name : '';
	} catch (error) {
		return '';
	}
}

async function readStatus(name) {
	try {
		const response = await request.get(endpoint, { query: name ? { package: name } : {}, cache: false, timeout: 10000 });
		if (response.ok) return response.json();
	} catch (error) {}
	return { ok: false };
}

function section(title, children) {
	return E('section', { 'class': 'cbi-section' }, [ E('h3', {}, title), ...children ]);
}

function setText(node, text) {
	if (node.textContent !== text) node.textContent = text;
}

function installedVersion(versions, name) {
	if (!versions) return _('无法读取已安装版本');
	return Object.prototype.hasOwnProperty.call(versions, name) ? versions[name] : _('未安装');
}

return view.extend({
	load: async function() {
		const name = readSelection();
		return { name, status: await readStatus(name) };
	},

	render: function(data) {
		let selected = data.name;
		let requestNumber = 0;
		const messages = {
			writer: _('RoutePolicy 正在写入'),
			legacy: _('检测到正在使用或遗留的旧版 RoutePolicy 写锁'),
			initialization: _('初始化或退出事务待完成，或记录需要检查'),
			exit_retirement: _('网络已退出，确认归档仍待收尾。请保留退出记录，通过初始化与恢复向导查看状态，下次准备初始化时会重试归档收尾'),
			declarations: _('声明导入事务待完成，或记录需要检查'),
			apply: _('应用事务正在执行或需要恢复'),
			smartdns: _('SmartDNS 软件包事务正在执行或需要恢复'),
			firewall: _('系统防火墙维护或恢复待结束'),
			dns: _('已确认的 DNS 启动待验证'),
			dns_boot: _('已确认的 DNS 接管正在等待本次启动恢复。请在初始化与恢复向导查看状态，恢复完成后再维护软件包'),
			unknown: _('无法确认 RoutePolicy 事务状态')
		};
		const routepolicy = E('p', { 'role': 'status' });
		const nativeLock = E('p', { 'role': 'status' });
		const managerStatus = E('p', { 'role': 'status' });
		const managerLink = E('a', { 'class': 'cbi-button cbi-button-action', 'hidden': '' }, _('打开原生软件包管理'));
		const version = E('p', { 'role': 'status' });
		const projectVersions = E('p', { 'role': 'status' });
		const smartdnsVersion = E('p', { 'role': 'status' });
		const fwState = E('p', { 'role': 'status' });
		const fwFeedback = E('p', { 'role': 'status' });
		const reconnectLink = E('a', { 'hidden': '', 'rel': 'noopener noreferrer' }, _('重新连接后确认 fw4 操作'));
		const fragment = /^#fw4-confirm-([0-9a-f]{32})$/.exec(window.location?.hash || '');
		let receipt = fragment?.[1] || null, action = receipt ? 'confirm' : 'preview', working = false;
		if (fragment) window.history.replaceState(null, '', window.location.pathname + window.location.search);
		const fwButton = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-action', 'click': async function() {
			if (working || fwButton.disabled) return;
			working = true;
			fwButton.disabled = true;
			try {
				const form = new FormData();
				form.append('token', L.env.token);
				form.append('operation', action);
				if (receipt) form.append('receipt', receipt);
				const response = await request.post(L.url('admin/services/routepolicy/fw4-action'), form, { timeout: 15000 });
				const result = await response.json();
				if (!result.ok) throw new Error(result.error || _('维护请求未成功'));
				if (action === 'preview') {
					receipt = result.token;
					action = 'apply';
					setText(fwFeedback, result.target === 'inactive' ?
						_('停用后 fw4 不再过滤本机或转发流量，新连接失去 fw4 NAT 和端口转发。独立管理防护继续限制入站。设备如依赖受管 IPv6 阻断将拒绝停用。预览有效期 60 秒。') :
						_('启用后原 fw4 过滤和新连接 NAT 恢复。已有连接仍受连接跟踪影响。预览有效期 60 秒。'));
				}
				else if (action === 'apply') {
					action = 'confirm';
					setText(fwFeedback, result.message + _('。如浏览器复用原连接，请复制下方链接，在已登录的新隐私窗口中打开并确认。'));
				}
				else {
					receipt = null; action = 'preview';
					setText(fwFeedback, result.message);
				}
			} catch (error) {
				setText(fwFeedback, error.message || _('无法读取回复。请重新读取设备状态。'));
				if (action !== 'confirm') { receipt = null; action = 'preview'; }
			} finally {
				working = false;
				await refresh();
			}
		} }, _('预览切换'));
		const nameField = E('input', { 'id': 'routepolicy-maintenance-package', 'class': 'cbi-input-text', 'type': 'text', 'maxlength': '128', 'value': selected });
		const validation = E('span', { 'role': 'alert' });
		const versionForm = E('form', { 'hidden': '', 'submit': function(event) {
			event.preventDefault();
			const name = nameField.value.trim();
			if (name && !packageName.test(name)) {
				setText(validation, _('请输入有效的软件包名称。'));
				return;
			}
			setText(validation, '');
			selected = name;
			try {
				window.sessionStorage.setItem(selectionKey, selected);
			} catch (error) {}
			setText(version, selected ? _('正在从设备读取已安装版本。') : '');
			return refresh();
		} }, [
			E('label', { 'for': 'routepolicy-maintenance-package' }, _('要核对的已安装包名')), ' ', nameField, ' ',
			E('button', { 'type': 'submit', 'class': 'cbi-button cbi-button-neutral' }, _('读取版本')), ' ', validation
		]);

		function update(status) {
			const known = status?.ok === true && Array.isArray(status.transactions);
			const manager = known ? status.manager : {};
			const versions = known ? status.versions : null;
			const transactions = known ? status.transactions : [];
			const fw = status?.firewall || {};
			const runtime = { active: _('运行中'), inactive: _('已停用'), unknown: _('不一致或未知') };
			const startup = { enabled: _('已启用'), disabled: _('已关闭') };
			const phases = { 'pending-off': _('等待确认停用'), 'pending-on': _('等待确认启用'),
				'intent-off': _('守卫核对停用'), 'intent-on': _('守卫核对启用'), off: _('已确认停用'),
				'confirmed-on': _('已确认启用'), restored: _('守卫已恢复保护'),
				'external-active': _('设备已重新读到启用状态'), conflict: _('恢复冲突，请使用带外控制台核对'),
				'recovery-blocked': _('恢复超期，请使用带外控制台核对'),
				'protected-awaiting-worker': _('运行防护已恢复，等待原执行进程') };
			setText(fwState, _('fw4 当前') + ' · ' + (runtime[fw.runtime] || runtime.unknown) + ' / ' +
				_('开机启动') + ' · ' + (startup[fw.startup] || _('未知')) + ' ' + (phases[fw.phase] || '') + ' ' + (fw.reason || ''));
			if (action === 'confirm' && !['pending-off', 'pending-on', 'intent-on', 'intent-off'].includes(fw.phase)) {
				receipt = null; action = 'preview';
			}
			reconnectLink.hidden = action !== 'confirm' || !receipt || !status?.firewall_write;
			if (reconnectLink.hidden) reconnectLink.removeAttribute('href');
			else reconnectLink.setAttribute('href', L.url('admin/services/routepolicy/maintenance') + '#fw4-confirm-' + receipt);
			fwButton.disabled = working || !known || !status.firewall_write || !fw.ok || fw.runtime === 'unknown' ||
				!fw.supported || fw.startup !== 'enabled' || fw.phase === 'conflict' || transactions.some(x => x !== 'firewall') ||
				status.native_uci || status.native_lock !== 'idle';
			setText(fwButton, action === 'confirm' ? _('从新连接确认') : action === 'apply' ?
				(fw.runtime === 'active' ? _('按预览暂时停用 fw4') : _('按预览启用 fw4')) : _('预览切换'));
			const nativeBusy = known && (status.native_uci || status.native_lock === 'busy');
			const canRead = manager?.state === 'available';
			const canNavigate = canRead && /^\/(?!\/)[^\\\s]*$/.test(manager.url || '') &&
				transactions.length === 0 && !nativeBusy && status.native_lock === 'idle';

			setText(routepolicy, !known ? _('无法读取 RoutePolicy 维护状态。') : transactions.length ?
				transactions.map(issue => messages[issue] || messages.unknown).join('。') : _('当前未检测到 RoutePolicy 事务。'));
			const nativeMessages = [];
			if (known && status.native_uci) nativeMessages.push(_('检测到待确认、回滚或遗留的原生 UCI 快照。'));
			if (known && status.native_lock === 'busy') nativeMessages.push(_('检测到原生软件包管理锁。请等待当前操作结束，或由管理员核对是否遗留。'));
			if (known && status.native_lock === 'unknown') nativeMessages.push(_('无法确认原生软件包管理锁状态。'));
			setText(nativeLock, nativeMessages.join(' '));

			setText(managerStatus, !known ? _('无法读取软件包管理入口，请刷新状态。') :
				manager?.state === 'unavailable' ? _('当前 LuCI 实例未注册可用的原生软件包管理组件。') :
				manager?.state === 'denied' ? _('当前会话需要 RoutePolicy 和原生软件包管理的写权限。') :
				canNavigate ? '' : _('请先核对并完成当前维护或恢复事务。'));
			if (canNavigate) managerLink.setAttribute('href', manager.url);
			else managerLink.removeAttribute('href');
			managerLink.hidden = !canNavigate;
			managerLink.style.display = canNavigate ? '' : 'none';
			versionForm.hidden = !canRead;
			setText(version, canRead && selected ? selected + ' · ' + installedVersion(versions, selected) : '');
			setText(projectVersions, 'routepolicy · ' + installedVersion(versions, 'routepolicy') +
				' / luci-app-routepolicy · ' + installedVersion(versions, 'luci-app-routepolicy'));
			setText(smartdnsVersion, 'smartdns · ' + installedVersion(versions, 'smartdns'));
		}

		async function refresh() {
			const current = ++requestNumber;
			const status = await readStatus(selected);
			if (current === requestNumber) update(status);
		}

		const sections = [
			section(_('系统防火墙 fw4'), [ fwState, fwFeedback, fwButton, ' ', reconnectLink ]),
			section(_('维护状态'), [ routepolicy, nativeLock,
				E('p', {}, _('请安排单人维护窗口。使用原生软件包管理、SSH 或固件操作期间，请暂停其他维护入口和自动任务。RoutePolicy 的写锁仅协调自身事务。')),
				E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-neutral', 'click': refresh }, _('重新读取状态')) ]),
			section(_('普通系统软件包'), [
				E('p', {}, _('先记录目标包的已安装版本。打开原生软件包管理，刷新列表后在“更新”中查找指定的软件包，核对版本和依赖。一次只选一个目标包，确认前按需取消勾选额外语言包。RoutePolicy 双包和 SmartDNS 来源切换请使用下方对应的入口。')),
				E('p', {}, _('原生界面显示网络、签名、空间、依赖和锁错误。操作结束后返回本页，重新读取设备的已安装版本。刷新列表只更新可用索引。')),
				managerStatus, managerLink, versionForm, version ]),
			section(_('RoutePolicy 双包升级'), [ projectVersions,
				E('p', {}, _('通过 SSH 校验同一 Release 的完整介质，使用随附的 install.sh 一并更新 routepolicy 和 luci-app-routepolicy。')),
				E('a', { 'href': L.url('admin/services/routepolicy/status') + '#routepolicy-release-upgrade' }, _('查看现有 SSH 升级说明')) ]),
			section(_('SmartDNS 软件包来源切换'), [ smartdnsVersion,
				E('p', {}, _('从 SSH 运行 routepolicyctl smartdns-package-check 预检。备齐指定来源的目标 APK 及当前来源的精确恢复介质后，按操作手册执行 smartdns-package-switch。')),
				E('a', { 'href': L.url('admin/services/routepolicy/smartdns') }, _('打开 SmartDNS 配置')),
				' · ', E('a', { 'href': 'https://github.com/FelixJI/openwrt-routepolicy#smartdns-管理', 'target': '_blank', 'rel': 'noopener noreferrer' }, _('查看包切换和恢复说明')) ]),
			section(_('规则清单来源'), [
				E('p', {}, _('在“清单来源”编辑并提交 UCI 中的规则来源。到“运行状态”执行“更新全部来源”，刷新分流使用的规则清单。')),
				E('a', { 'href': L.url('admin/services/routepolicy/sources') }, _('打开清单来源')), ' · ',
				E('a', { 'href': L.url('admin/services/routepolicy/status') }, _('打开运行状态')) ])
		];
		const page = E('div', { 'class': 'cbi-map' }, [ E('h2', {}, _('系统维护')), ...sections ]);
		update(data.status);
		poll.add(() => page.isConnected && refresh(), 15);
		window.addEventListener('pageshow', function(event) {
			if (event.persisted && page.isConnected) return refresh();
		});
		return page;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
