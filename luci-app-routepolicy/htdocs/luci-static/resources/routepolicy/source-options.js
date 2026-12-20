'use strict';
'require baseclass';

const paths = [
	{ value: '1', label: _('策略出口') },
	{ value: '0', label: _('默认出口（单臂为 LAN）') }
];

return baseclass.extend({
	formats: [ 'plain-domain', 'plain-ipv4', 'hosts-domain', 'adblock-domain', 'dnsmasq-domain', 'clash-domain', 'clash-ipv4' ]
		.map(value => ({ value, label: value })),
	targets: [
		{ value: 'domain-policy', label: _('域名 → 策略出口') },
		{ value: 'domain-default', label: _('域名 → 默认出口') },
		{ value: 'ipv4-policy', label: _('IPv4/CIDR → 策略出口') },
		{ value: 'ipv4-default', label: _('IPv4/CIDR → 默认出口') }
	],
	paths: paths,
	validateURL: function(value) {
		if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('https://') || /[^!-~]/.test(value))
			return _('请输入以 https:// 开头且不含空白的地址，最多 2048 个可见 ASCII 字符。');
		try {
			const url = new URL(value);
			return !url.username && !url.password ? true : _('请移除 HTTPS URL 中的用户名和密码。');
		}
		catch (e) {
			return _('URL 格式无效。');
		}
	},
	validateTarget: function(format, target) {
		if (typeof format === 'string' && typeof target === 'string' &&
			((format.endsWith('-domain') && target.startsWith('domain-')) ||
			 (format.endsWith('-ipv4') && target.startsWith('ipv4-'))))
			return true;
		return _('输入格式与目标集合不匹配。请选择同为域名或同为 IPv4 的选项。');
	},
	sourcePaths: function(uci) {
		const value = uci.get('routepolicy', 'main', 'update_via_policy_interface') || '1';
		const selected = paths.find(path => path.value === value);
		const label = _('跟随基础设置') + (selected ? ' · ' + selected.label : '');
		return [ { value: '', label }, ...paths ];
	}
});
