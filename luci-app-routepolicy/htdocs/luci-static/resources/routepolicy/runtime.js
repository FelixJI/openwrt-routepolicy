'use strict';
'require baseclass';
'require poll';
'require routepolicy/api as api';

function summary(status) {
	const service = status.service || {}, route = status.routing || {}, t = status.traffic || {};
	const devices = status.interfaces || {}, policy = devices.policy || {};
	if (status.ok !== true || typeof service.enabled !== 'boolean')
		return [ 'warning', _('运行状态未知'), _('无法读取设备状态，请稍后刷新。') ];
	if (!service.enabled)
		return status.nft_table || route.ip_rule
			? [ 'error', _('开关已关闭，仍有运行规则'), _('检查停用清理结果。') ]
			: [ 'notice', _('策略路由已停用'), _('管理开关关闭。') ];
	if (status.source_bootstrap)
		return [ 'warning', _('策略路由已启用 · 等待清单'), _('来源引导尚未完成。') ];
	if (!service.running || !service.applied || !status.nft_table || !route.ip_rule || !t.lan_active)
		return [ 'error', _('策略路由已启用 · 运行不完整'), _('请在运行状态页核对服务、配置应用、LAN 分类链和策略规则。') ];
	if (!route.real_default || !policy.online || status.policy_device_match === false)
		return [ 'error', _('策略出口未就绪'), route.blackhole ? _('策略表有黑洞路由，命中流量可能被阻断。') : _('请检查策略接口和默认路由。') ];
	if (!route.main_default || !(devices.lan || {}).online)
		return [ 'warning', _('LAN 或默认路由未就绪'), _('核对接入接口和主路由表。') ];
	if (t.local_active !== route.route_local_traffic)
		return [ 'warning', _('本机分流状态与配置不一致'), _('核对 OUTPUT 链及最近应用结果。') ];
	if (t.drops > 0)
		return [ 'warning', _('策略出口曾发生阻断'), _('严格模式累计丢包') + ' ' + t.drops ];
	if (t.dynamic === 0 && t.static === 0)
		return [ 'warning', _('策略路由已启用 · 暂无分类命中'), t.forwarded === 0
			? _('未见 LAN 转发，请核对终端网关。')
			: _('检查目标是否在策略集合中，以及终端 DNS 缓存、私人 DNS 或浏览器安全 DNS。') ];
	if (!(t.dynamic > 0 || t.static > 0))
		return [ 'warning', _('策略路由已启用 · 命中未知'), _('未能读取分类计数。') ];
	if (!(t.egress > 0))
		return [ 'warning', _('已命中 · 出口未证实'), _('检查策略路由表和防火墙转发。') ];
	return [ 'notice', _('策略路由已启用 · 已见标记流量到达策略出口'), _('计数不代表远端已应答。') ];
}

function panel(initial, onRefresh) {
	const body = E('div', { style: 'flex:1;min-width:0;overflow-wrap:anywhere' });
	const refresh = E('button', { type: 'button', 'class': 'cbi-button cbi-button-neutral',
		click: () => read() }, _('刷新状态'));
	const root = E('div', { style: 'display:flex;align-items:flex-start;flex-wrap:wrap;gap:.7rem;margin:.6rem 0 1rem' }, [ body, refresh ]);
	function draw(status) {
		const [ tone, title, hint ] = summary(status);
		root.className = 'alert-message ' + tone;
		const t = status.traffic || {}, devices = status.interfaces || {}, dns = status.smartdns || {};
		const state = (value, yes = _('开'), no = _('关')) => value === true ? yes : value === false ? no : '—';
		const device = key => api.safeText((devices[key] || {}).device);
		const nodes = [ E('strong', {}, [ title ]), ' · ', new Date().toLocaleTimeString() ];
		if (status.ok === true) {
			const profiles = { dual: _('阿里 + 腾讯 DoH'), alidns: _('阿里 DoH'), dnspod: _('腾讯 DoH'), traditional: _('传统 DNS'), custom: _('自定义') };
			const service = status.service || {};
			const fields = [
				[ _('策略开关'), state(service.enabled) ], [ _('守护进程'), state(service.running, _('运行中'), _('已停止')) ],
				[ _('配置'), state(service.applied, _('已应用'), _('未应用')) ],
				[ _('策略规则'), state((status.routing || {}).ip_rule, _('已安装'), _('缺失')) ],
				[ _('LAN 终端分流'), state(t.lan_active) ], [ _('本机分流'), state(t.local_active) ],
				[ _('SmartDNS'), dns.running ? (dns.fragment_loaded ? _('运行中') : _('片段未加载')) : state(dns.running) ],
				[ _('DNS 配置组'), profiles[status.dns_profile] || '—' ],
				[ _('默认出口'), device('default') ], [ _('策略出口'), device('policy') ],
				[ _('DNS 重定向包'), t.dns ], [ _('LAN 转发'), t.forwarded ],
				[ _('域名命中'), t.dynamic ], [ _('静态命中'), t.static ], [ _('标记出站'), t.egress ]
			];
			nodes.push(E('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.4rem 1rem;margin:.6rem 0' },
				fields.map(([ label, value ]) => E('span', {}, [ label, ' ', E('strong', {}, [ api.safeText(value) ]) ]))));
			if (t.local_active === false)
				nodes.push(E('div', {}, [ _('本机分流关闭，OpenWrt 的 ping 和 traceroute 不参与分类。'),
					E('a', { href: L.url('admin/services/routepolicy/settings') }, _('查看基础设置')) ]));
			nodes.push(E('small', {}, _('包数自规则加载起累计，重载可清零。— 表示无数据。')), ' ');
		}
		nodes.push(E('small', {}, [ hint ]));
		body.replaceChildren(...nodes);
	}
	async function read() {
		if (refresh.disabled) return;
		refresh.disabled = true;
		try {
			const snapshot = await api.status({ detail: 'overview' }).catch(() => null) || {};
			draw(snapshot);
			if (onRefresh) onRefresh(snapshot);
		} finally { refresh.disabled = false; }
	}
	function tick() {
		if (!root.isConnected) { poll.remove(tick); return; }
		if (!document.hidden) return read();
	}
	if (initial) draw(initial);
	else { body.textContent = _('正在读取策略路由状态…'); read(); }
	poll.add(tick, 15);
	return root;
}

return baseclass.extend({
	panel,
	wrap: rendered => Promise.resolve(rendered).then(node => E('div', {}, [ panel(), node ]))
});
