'use strict';
'require view';
'require routepolicy/runtime as rpRuntime';
'require ui';
'require routepolicy/api as api';

const PROFILES = {
	custom: '自定义（使用已有上游）', dual: '国内双 DoH（阿里 + 腾讯）',
	alidns: '阿里 DoH', dnspod: '腾讯 DoH', traditional: '传统 DNS（恢复原默认上游）'
};

const TUNING = {
	cache_size: '8192', prefetch_domain: '1', serve_expired: '1', serve_expired_reply_ttl: '3',
	rr_ttl_min: '60', rr_ttl_max: '3600', rr_ttl_reply_max: '300', dualstack_ip_selection: '0',
	speed_check_mode: 'none', response_mode: 'fastest-response'
};

const MODES = {
	speed_check_mode: [ 'none', 'ping', 'tcp:443', 'tcp:80', 'ping,tcp:80,tcp:443' ],
	response_mode: [ 'fastest-response', 'first-ping', 'fastest-ip' ]
};

const FIELDS = [
	[ 'enabled', '启用 SmartDNS 服务', 'tri' ], [ 'port', 'UDP 监听端口', 'number' ],
	[ 'tcp_server', 'TCP DNS', 'tri' ], [ 'ipv6_server', 'IPv6 监听', 'tri' ],
	[ 'auto_set_dnsmasq', 'dnsmasq 自动配置', 'tri' ],
	[ 'cache_size', '缓存条数（-1 自动，0 禁用）', 'number' ], [ 'cache_persist', '缓存持久化', 'tri' ],
	[ 'cache_file', '缓存文件', 'text' ], [ 'cache_checkpoint_time', '检查点间隔（秒）', 'number' ],
	[ 'prefetch_domain', '域名预取', 'tri' ], [ 'serve_expired', '过期缓存应答', 'tri' ],
	[ 'speed_check_mode', '测速方式（none 关闭）', 'text' ], [ 'response_mode', '响应方式', 'text' ],
	[ 'rr_ttl_min', '内部最小 TTL', 'number' ], [ 'rr_ttl_max', '内部最大 TTL', 'number' ],
	[ 'rr_ttl_reply_max', '客户端最大 TTL', 'number' ], [ 'serve_expired_reply_ttl', '过期应答 TTL', 'number' ],
	[ 'dualstack_ip_selection', 'IPv4/IPv6 双栈优选', 'tri' ], [ 'force_aaaa_soa', '屏蔽 AAAA', 'tri' ],
	[ 'force_https_soa', '屏蔽 HTTPS/SVCB', 'tri' ], [ 'local_domain', '本地域后缀', 'text' ],
	[ 'dashboard_enabled', '启用 smartdns-ui 仪表盘', 'tri' ], [ 'dashboard_port', '仪表盘端口（默认 6080）', 'number' ],
	[ 'dashboard_data_dir', '仪表盘数据目录', 'text' ], [ 'dashboard_log_retention', '日志保留天数', 'number' ]
];

const SERVER_FIELDS = [ 'name', 'enabled', 'type', 'ip', 'port', 'server_group',
	'exclude_default_group', 'host_name', 'http_host', 'fallback', 'proxy', 'interface', 'set_mark' ];

function triSelect(key, value) {
	return E('select', { 'data-key': key }, [
		E('option', { value: '', selected: value === '' ? '' : null }, _('继承')),
		E('option', { value: '1', selected: value === '1' ? '' : null }, _('开启')),
		E('option', { value: '0', selected: value === '0' ? '' : null }, _('关闭'))
	]);
}

function fieldRow(spec, settings) {
	let key = spec[0], value = settings[key] ? settings[key].explicit : '';
	let control;
	if (MODES[key]) {
		const choices = [ '', ...MODES[key] ];
		if (value && !choices.includes(value)) choices.push(value);
		control = E('select', { 'data-key': key }, choices.map(mode =>
			E('option', { value: mode, selected: mode === value ? '' : null }, [ mode || _('继承') ])));
	} else control = spec[2] === 'tri' ? triSelect(key, value) :
		E('input', { 'data-key': key, type: spec[2], value: value || '', min: spec[2] === 'number' ? '-1' : null });
	return E('div', { class: 'cbi-value' }, [ E('label', { class: 'cbi-value-title' }, _(spec[1])), E('div', { class: 'cbi-value-field' }, control) ]);
}

function serverInput(server, field) {
	let value = server[field] || '';
	if (field === 'enabled' || field === 'exclude_default_group' || field === 'fallback')
		return triSelect('server.' + server.id + '.' + field, value);
	if (field === 'type')
		return E('select', { 'data-key': 'server.' + server.id + '.type' },
			[ 'udp', 'tcp', 'tls', 'https', 'quic', 'h3' ].map(function(protocol) {
				return E('option', { value: protocol, selected: value === protocol ? '' : null }, protocol.toUpperCase());
			}));
	return E('input', { 'data-key': 'server.' + server.id + '.' + field, value: value, type: field === 'port' ? 'number' : 'text' });
}

function serverCard(server) {
	let card = E('div', { class: 'cbi-section', 'data-server': server.id }, [
		E('h4', {}, [ _('上游：'), ' ', server.id ]),
		E('div', { class: 'cbi-value' }, SERVER_FIELDS.map(function(field) {
			return E('label', { style: 'display:inline-block;margin:.35em' }, [ field, E('br'), serverInput(server, field) ]);
		})),
		E('button', { class: 'btn cbi-button-negative', click: function() {
			card.setAttribute('data-delete', '1'); card.style.display = 'none';
		} }, _('删除上游'))
	]);
	return card;
}

// Walk the rendered form instead of document.querySelectorAll so the real
// serialization can be exercised from contract tests without a DOM.
function collectNodes(root, attribute) {
	let found = [];
	(function walk(node) {
		if (!node || typeof node !== 'object')
			return;
		if (typeof node.hasAttribute === 'function' && node.hasAttribute(attribute))
			found.push(node);
		let children = Array.isArray(node.children) ? node.children : (node.children ? Array.from(node.children) : []);
		children.forEach(walk);
	}(root));
	return found;
}

function operationResult(reply, fallback) {
	const title = reply?.ok ? _('操作成功') : reply?.cancelled ? _('已取消应用') :
		reply?.unconfirmed ? _('无法确认保存结果') : _('操作失败');
	return E('div', { class: 'alert-message ' + (reply?.ok || reply?.cancelled ? 'notice' : 'error') }, [
		E('strong', {}, title),
		E('p', {}, api.safeText(reply && (reply.error || reply.message), fallback))
	]);
}

function replyError(reply, fallback) {
	if (reply && typeof reply.error === 'string' && reply.error)
		return reply.error;
	if (reply && typeof reply.message === 'string' && reply.message)
		return reply.message;
	if (reply instanceof Error)
		return reply.message || String(reply);
	return fallback;
}

function validRevision(value) {
	return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

return view.extend({
	load: function() {
		return this.readState().catch(function(error) {
			return [ null, null, replyError(error, _('读取 SmartDNS 失败')) ];
		});
	},

	render: function(data) {
		this.feedback = E('div', { id: 'smartdns-operation-result' });
		this.formArea = E('div', { id: 'smartdns-form' });
		this.ready = false;
		this.actions = E('div', { class: 'cbi-page-actions' }, [
			E('button', { class: 'btn cbi-button-save', click: ui.createHandlerFn(this, this.handleSave) }, _('保存候选')),
			' ', E('button', { class: 'btn cbi-button-apply important', click: ui.createHandlerFn(this, this.applyCandidate) }, _('验证并应用 SmartDNS')),
			' ', E('button', { class: 'btn cbi-button-reset', click: ui.createHandlerFn(this, this.handleDiscard) }, _('丢弃候选'))
		]);
		if (data[2])
			this.showResult({ ok: false, refreshError: data[2], error: data[2] }, _('读取 SmartDNS 失败'));
		else
			this.fillForm(data[0], data[1]);
		return E('div', { class: 'cbi-map' }, [
			E('h2', {}, _('SmartDNS 管理')),
			rpRuntime.panel(),
			E('p', {}, _('先选择 DNS 配置组，再按需调整参数。选择“继承”可恢复 SmartDNS 默认设置。')),
			E('p', {}, _('初始化期间，请暂停自动改配置的脚本，也不要在其他页面或 SSH 中保存网络、DHCP、防火墙、RoutePolicy 或 SmartDNS 设置。等到确认成功或回滚完成后再修改；即使改的是不同选项，同时保存也可能丢失修改。已有暂存和可检测的配置变化仍会触发冲突检查。')),
			this.formArea,
			this.actions,
			this.feedback
		]);
	},

	// Rebuilds every dynamic control from a fresh rpcd status. Called after
	// discard and after a successful apply because both change the real
	// baseline version token and the effective values.
	fillForm: function(status, hosts) {
		const serverBox = E('div', { id: 'smartdns-servers' }, status.servers.map(serverCard));
		const editor = E('textarea', {
			id: 'smartdns-local-hosts', rows: 10, style: 'width:100%',
			'aria-label': _('本地主机清单'), 'aria-describedby': 'smartdns-hosts-size'
		}, [ hosts.content ]);
		const size = E('p', { id: 'smartdns-hosts-size' });
		const countHosts = () => {
			const value = editor.value;
			const bytes = new Blob([value]).size;
			const usage = bytes + ' / 262144 ' + _('字节');
			if (bytes > 262144) {
				size.replaceChildren(E('strong', {}, _('已超限') + ' · ' + usage));
				return;
			}
			const rows = value.split('\n').reduce((n, line) => /^\s*(?:[#;]|$)/.test(line) ? n : n + 1, 0);
			size.replaceChildren(usage + ' · ' + rows + ' ' + _('行内容（不含空行和整行注释）'));
		};
		editor.addEventListener('input', countHosts);
		countHosts();
		let statusText = status.ambiguous ? _('存在多个 SmartDNS 根段，写入已禁用。') :
			(status.initialized ? _('已识别唯一 SmartDNS 根配置段；空白或“继承”表示该选项未显式配置。') :
				_('未找到 SmartDNS 根配置段；首次验证并应用时会在明确确认后创建最小根段。'));
		if (status.candidate_pending === true)
			statusText += ' ' + _('设备上有未应用的候选。本页的 DNS 参数按当前配置载入，本地主机优先显示候选。再次保存或验证并应用会用本页内容替换候选。');
		const profile = status.profile || 'custom';
		const picker = E('select', { 'data-key': 'profile', 'aria-label': _('默认出口配置组'), change: () => {
			if (picker.value === 'custom') return;
			collectNodes(this.formArea, 'data-key').forEach(function(node) {
				const key = node.getAttribute('data-key');
				if (Object.prototype.hasOwnProperty.call(TUNING, key)) node.value = TUNING[key];
			});
		} }, Object.keys(PROFILES).map(function(key) {
			return E('option', { value: key, selected: key === profile ? '' : null }, _(PROFILES[key]));
		}));
		this.formArea.replaceChildren(
			E('div', { class: 'alert-message ' + (status.ambiguous ? 'error' : status.candidate_pending === true ? 'warning' : 'notice') }, statusText),
			E('h3', {}, _('默认出口配置组')),
			E('div', { style: 'display:flex;flex-wrap:wrap;align-items:center;gap:.6rem' }, [
				E('span', {}, [ _('当前配置文件'), ' · ', _(PROFILES[profile] || PROFILES.custom) ]),
				E('label', {}, [ _('候选组'), ' ', picker ])
			]),
			E('p', {}, _('预设开启预取与过期应答，缓存 8192 条，内部 TTL 60–3600 秒，客户端最多 300 秒，过期应答 3 秒。关闭测速与双栈优选，优先最快响应。可继续调整，确认应用后生效。自定义保留表单参数并使用下方上游。')),
			E('p', {}, _('223.5.5.5 只解析 dns.alidns.com，119.29.29.29 只解析 doh.pub。默认查询走所选 HTTPS DNS，策略出口使用独立上游。')),
			E('h3', {}, _('服务、缓存与 TTL、全局 DNS 行为')),
			E('div', {}, FIELDS.map(spec => fieldRow(spec, status.settings))),
			E('p', {}, _('dnsmasq 自动配置会在端口 53 时关闭其 DNS 监听，在非 53 端口时改为转发到 SmartDNS，并可能调整 noresolv、重绑定保护、domainneeded、DHCP option 6 和重启 dnsmasq。RoutePolicy 不会自行启动 DHCP。')),
			E('h3', {}, _('上游 DNS')),
			E('div', {}, Object.keys(status.dhcp_dns || {}).map(function(role) {
				return E('p', {}, [ role === 'default' ? _('默认出口') : _('策略出口'),
					_('（自动跟随 DHCP） '), status.dhcp_dns[role] || _('上游片段未加载') ]);
			})),
			E('p', {}, _('支持 UDP/TCP/TLS/HTTPS/QUIC/H3。DoH 预设要求已有上游排除默认组，且不得启用 fallback。测速可填 none、ping 或 tcp:443，响应可填 fastest-response、first-ping 或 fastest-ip。')),
			serverBox,
			E('button', { class: 'btn cbi-button-add', click: this.addServer.bind(this) }, _('新增上游')),
			E('h3', {}, _('本地主机')),
			E('p', {}, _('每行填写 IP、主名称和可选别名。最多 256 KiB，计入注释和换行。保存时去掉空行和整行注释，名称转为小写。PTR 只扩展主名称。DHCP 租约仅供读取。')),
			editor, size,
			E('h3', {}, _('仪表盘与状态')),
			E('p', {}, status.dashboard && status.dashboard.installed ?
				_('已检测到 smartdns-ui；启用前请修改默认凭据并自行配置防火墙。') : _('未检测到 smartdns-ui，仪表盘保持禁用。')),
			E('p', {}, _('90 实际加载：') + String(!!(status.fragments && status.fragments['90'] && status.fragments['90'].loaded)) +
				'；' + _('91 实际加载：') + String(!!(status.fragments && status.fragments['91'] && status.fragments['91'].loaded)))
		);
		// Commit the new revision only once every control has been replaced.
		this.status = status;
		this.revision = status.revision;
		this.serverBox = serverBox;
		this.hosts = editor;
		this.ready = true;
		this.actions.inert = false;
	},

	readState: async function() {
		const status = await api.smartdnsStatus();
		if (!status || status.ok !== true || !validRevision(status.revision) || !/^[0-9]+$/.test(String(status.version)))
			throw new Error(replyError(status, _('无法刷新 SmartDNS 状态')));
		if (typeof status.initialized !== 'boolean' || !status.settings || typeof status.settings !== 'object' || Array.isArray(status.settings) ||
				!status.settings.enabled || !status.settings.port || Object.values(status.settings).some(entry => typeof entry?.explicit !== 'string') ||
				!Array.isArray(status.servers) || status.servers.some(server => typeof server?.id !== 'string' || !server.id ||
					SERVER_FIELDS.some(field => field in server && typeof server[field] !== 'string')))
			throw new Error(_('SmartDNS 参数或上游数据不完整，请重新读取。'));
		const hosts = await api.readLocalHosts();
		if (!hosts || hosts.ok !== true || typeof hosts.content !== 'string')
			throw new Error(replyError(hosts, _('无法刷新本地主机内容')));
		if (hosts.revision !== status.revision)
			throw new Error(_('读取期间 SmartDNS 候选已变化，请重新读取状态'));
		return [ status, hosts ];
	},

	refresh: async function() {
		const [ status, hosts ] = await this.readState();
		this.fillForm(status, hosts);
	},

	refreshAfter: async function(reply) {
		this.ready = false;
		try {
			await this.refresh();
			return reply;
		}
		catch (error) {
			return Object.assign({}, reply, { refreshError: replyError(error, _('无法读取 SmartDNS 与本地主机状态')) });
		}
	},

	showResult: function(reply, fallback) {
		const display = reply.ok && reply.refreshError
			? { ok: true, message: replyError(reply, fallback) + '；' + _('刷新失败，已保留编辑：') + reply.refreshError }
			: reply;
		this.feedback.replaceChildren(operationResult(display, fallback));
		if (!reply.refreshError && !reply.unconfirmed)
			return display;
		this.feedback.appendChild(E('button', { type: 'button', class: 'btn cbi-button-neutral',
			click: ui.createHandlerFn(this, async function() {
				if (!this.enter(true)) return;
				try {
					if (reply.unconfirmed && !window.confirm(_('重新读取会替换本页草稿。DNS 参数取自当前配置，本地主机优先显示候选。已复制需要保留的内容吗？')))
						return;
					await this.refresh();
					let message = _('已重新读取 SmartDNS 与本地主机状态');
					if (reply.unconfirmed)
						message += this.status.candidate_pending
							? _('。设备有未应用候选，无法据此确认上次保存是否完整。请核对当前 DNS 参数和本地主机内容。')
							: _('。设备没有报告待应用候选，请核对后再编辑。');
					this.showResult({ ok: true, message }, fallback);
				}
				catch (error) {
					const detail = replyError(error, fallback);
					if (reply.unconfirmed) {
						this.showResult(Object.assign({}, reply, { error: _('读取失败，草稿仍在。') + detail }), fallback);
						return;
					}
					this.showResult(Object.assign({}, reply, { refreshError: detail, error: reply.ok ? undefined : detail }), fallback);
				}
				finally { this.leave(); }
			})
		}, _('重新读取状态')));
		return display;
	},

	// Save, verify-and-apply and discard are mutually exclusive: the core
	// writer lock is exclusive, and a second in-flight action would otherwise
	// race the first one's candidate against its own refresh.
	enter: function(refreshOnly) {
		if (this.busy || (!refreshOnly && !this.ready))
			return false;
		this.busy = true;
		this.formArea.inert = true;
		return true;
	},

	leave: function() { this.busy = false; this.formArea.inert = false; },

	settle: function(promise, fallback) {
		let self = this;
		return promise.then(function(reply) { self.leave(); return reply; }, function(failure) {
			self.leave();
			return failure && typeof failure === 'object' && failure.ok === false ? failure : { ok: false, error: replyError(failure, fallback) };
		});
	},

	addServer: function() {
		let id = window.prompt(_('请输入稳定的 UCI 段标识（仅限字母、数字和下划线）'));
		if (!id) return;
		if (!/^[A-Za-z0-9_]{1,64}$/.test(id)) {
			ui.addNotification(null, E('p', {}, _('上游段标识非法')), 'error'); return;
		}
		this.serverBox.appendChild(serverCard({ id: id, enabled: '1', type: 'udp' }));
	},

	manifest: function() {
		let lines = [ 'version\t' + (this.status.version || ''), 'initialize\t' + (this.status.initialized ? '0' : '1') ];
		collectNodes(this.formArea, 'data-key').forEach(function(node) { lines.push(node.getAttribute('data-key') + '\t' + String(node.value || '')); });
		collectNodes(this.formArea, 'data-server').forEach(function(node) {
			if (node.getAttribute('data-delete') === '1') lines.push('server.' + node.getAttribute('data-server') + '.delete\t1');
		});
		lines.push('confirm_danger\t1');
		return lines.join('\n') + '\n';
	},

	rememberRetryRevision: function(reply) {
		if (reply && reply.ok === false && validRevision(reply.retry_revision))
			this.revision = reply.retry_revision;
	},

	// Capture and preflight both inputs before replacing the first candidate.
	// Only a fresh acknowledgement authorizes the next step.
	saveCandidates: async function() {
		const initialRevision = this.revision;
		const steps = [
			{ step: 'dns', operation: 'smartdns-save', label: _('SmartDNS 参数'), content: this.manifest() },
			{ step: 'hosts', operation: 'smartdns-write-local-hosts', label: _('本地主机'), content: this.hosts.value }
		];
		for (const { step, label, content } of steps) {
			const error = api.smartdnsTextError(content);
			if (error)
				return { ok: false, step, error: label + ' · ' + error };
		}

		for (const { step, operation, label, content } of steps) {
			const partial = step === 'hosts';
			let reply;
			try {
				reply = partial
					? await api.writeLocalHosts(content, this.revision)
					: await api.smartdnsSave(content, this.revision);
			}
			catch (e) { /* The write may already have reached the device. */ }

			if (reply && !reply.receipt_unknown && (!reply.operation || reply.operation === operation)) {
				if (reply.ok === false) {
					this.rememberRetryRevision(reply);
					if (partial)
						return { ok: false, step, partial, error: _('SmartDNS 候选已保存，但本地主机候选失败：') + replyError(reply, _('本地主机候选保存失败')) };
					return { ok: false, step, error: replyError(reply, _('SmartDNS 候选保存失败')) };
				}
				if (reply.ok === true && reply.operation === operation && validRevision(reply.revision) &&
						reply.revision !== this.revision && reply.revision !== initialRevision && !/^0+$/.test(reply.revision)) {
					this.revision = reply.revision;
					continue;
				}
			}

			this.ready = false;
			this.actions.inert = true;
			return { ok: false, step, partial, unconfirmed: true,
				error: (partial ? _('SmartDNS 参数候选已保存。') : '') + label +
					_('候选可能已写入。草稿仍在，请先复制需要保留的内容，再重新读取状态核对。此时不能重复保存、应用或丢弃。') };
		}
		return { ok: true, revision: this.revision, message: _('SmartDNS 与本地主机候选已保存；当前运行配置尚未改变。') };
	},

	handleSave: function() {
		if (!this.enter()) return Promise.resolve({ ok: false, error: _('SmartDNS 正忙或状态需要刷新') });
		if (!window.confirm(_('保存会替换 DNS 参数和本地主机候选，每份最多 256 KiB。当前运行配置不变。继续？'))) {
			this.leave(); return Promise.resolve();
		}
		let self = this;
		this.feedback.replaceChildren(E('div', { class: 'alert-message notice' }, _('正在保存候选，请稍候…')));
		return this.settle(this.saveCandidates(), _('候选保存失败')).then(function(result) {
			self.showResult(result, _('候选保存失败'));
			api.notice(ui, result, _('候选保存失败'));
			return result;
		});
	},

	applyCandidate: function() {
		if (!this.enter()) return Promise.resolve({ ok: false, error: _('SmartDNS 正忙或状态需要刷新') });
		if (!window.confirm(_('将精确修改 SmartDNS UCI、90/91 登记并重载或启停 SmartDNS；dnsmasq、缓存删除、上游删除和 DNS 屏蔽可能产生高影响。确认继续？'))) {
			this.leave(); return Promise.resolve();
		}
		let self = this;
		let revision;
		this.feedback.replaceChildren(E('div', { class: 'alert-message notice' }, _('正在保存并验证候选，请稍候…')));
		return this.settle(this.saveCandidates()
			.then(function(saved) {
				// Never validate or apply after a failed or partial save: the
				// core would otherwise apply whatever older candidate is on disk.
				if (!saved.ok) throw saved;
				revision = saved.revision;
				return api.smartdnsValidate(revision);
			})
			.then(function(reply) {
				if (!reply || reply.ok !== true || reply.revision !== revision)
					throw { ok: false, error: replyError(reply, _('SmartDNS 候选验证失败')) };
				self.feedback.replaceChildren(operationResult(reply, _('候选验证通过')));
				let preview = reply.preview || {};
				let summary = _('变更字段数：') + String(preview.changes || 0) + '\n' +
					_('默认出口配置组：') + _(PROFILES[preview.profile] || PROFILES.custom) + '\n' +
					_('缓存 / 最小 TTL / 最大 TTL / 测速：') + [ 'cache_size', 'rr_ttl_min', 'rr_ttl_max', 'speed_check_mode' ].map(function(key) {
						return preview[key] || _('继承');
					}).join(' / ') + '\n' +
					_('UDP 监听端口：') + String(preview.port || _('继承')) + '\n' +
					_('服务动作：') + String(preview.service_action || '—') + '\n' +
					_('dnsmasq 自动配置：') + String(preview.dnsmasq_auto || _('继承')) + '\n' +
					_('将删除的缓存文件：') + String(preview.cache_delete || _('无'));
				if (!window.confirm(summary + '\n\n' + _('确认按此预览应用？'))) throw { ok: false, cancelled: true, message: _('SmartDNS 与本地主机候选已保存，当前运行配置未改变。') };
				return api.smartdnsApply(revision);
			})
			.then(function(reply) {
				if (!reply || reply.ok !== true) {
					self.rememberRetryRevision(reply);
					throw reply || { ok: false, error: _('SmartDNS 应用失败') };
				}
				// Apply consumed the candidate and made it the new baseline:
				// reload the real version token and control values so the next
				// save is built against what is actually configured.
				return self.refreshAfter(reply);
			})
			.then(function(reply) {
				api.notice(ui, self.showResult(reply, _('SmartDNS 应用完成')), _('SmartDNS 应用完成'));
				return reply;
			}, function(failure) {
				let result = failure && failure.ok === false ? failure : { ok: false, error: replyError(failure, _('SmartDNS 候选验证或应用失败')) };
				self.showResult(result, _('SmartDNS 候选验证或应用失败'));
				if (!result.cancelled)
					api.notice(ui, result, _('SmartDNS 候选验证或应用失败'));
				return result;
			}), _('SmartDNS 候选验证或应用失败'));
	},

	handleDiscard: function() {
		if (!this.enter()) return Promise.resolve({ ok: false, error: _('SmartDNS 正忙或状态需要刷新') });
		let self = this;
		return this.settle(api.smartdnsDiscardCandidate(this.revision).then(function(reply) {
			if (!reply || reply.ok !== true) {
				self.rememberRetryRevision(reply);
				throw reply || { ok: false, error: _('候选丢弃失败') };
			}
			// Discard bumps the baseline version: reload status and reset the
			// controls to the real configuration instead of the dropped edits.
			return self.refreshAfter(reply);
		}), _('候选丢弃失败')).then(function(reply) {
			const label = reply.ok ? _('候选已丢弃') : _('候选丢弃失败');
			api.notice(ui, self.showResult(reply, label), label);
			return reply;
		});
	},

	handleSaveApply: null,
	handleReset: null
});
