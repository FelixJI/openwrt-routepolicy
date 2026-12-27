'use strict';
'require view';
'require routepolicy/runtime as rpRuntime';
'require request';
'require poll';

const endpoint = L.url('admin/services/routepolicy/maintenance-status');
const fw4Endpoint = L.url('admin/services/routepolicy/fw4-action');
const selectionKey = endpoint + ':package';
const firmwareKey = endpoint + ':firmware-before';
const packageName = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,127}$/;
const receiptPattern = /^[0-9a-f]{32}$/;
const fw4ReadyPhases = ['idle', 'off', 'restored', 'confirmed-on', 'external-active'];
const fw4PendingPhases = ['pending-off', 'pending-on'];
const fw4IntentPhases = ['intent-off', 'intent-on'];
const fw4Phases = [...fw4ReadyPhases, ...fw4PendingPhases, ...fw4IntentPhases,
	'conflict', 'protected-awaiting-worker', 'recovery-blocked'];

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
		if (response.ok) return await response.json();
	} catch (error) {}
	return { ok: false };
}

function readableFirewall(status) {
	const fw = status?.firewall;
	return status?.ok === true && Array.isArray(status.transactions) && fw?.ok === true &&
		fw4Phases.includes(fw.phase) && ['active', 'inactive'].includes(fw.runtime) &&
		['enabled', 'disabled'].includes(fw.startup) && typeof fw.supported === 'boolean' &&
		['idle', 'busy', 'unknown'].includes(status.native_lock) && typeof status.native_uci === 'boolean';
}

async function fw4Request(operation, receipt) {
	try {
		const form = new FormData();
		form.append('token', L.env.token);
		form.append('operation', operation);
		if (receipt) form.append('receipt', receipt);
		const response = await request.post(fw4Endpoint, form, { timeout: 15000 });
		if (response.ok) return await response.json();
	} catch (error) {}
	return null;
}

async function fw4Readback(status, receipt) {
	if (receipt && status?.firewall_write === true && readableFirewall(status)) {
		const result = await fw4Request('readback', receipt);
		if (result?.ok === true) return result.receipt_state;
	}
	return null;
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

// This is the last value the user chose to remember, never an APK job result.
// Use only the displayed database read and the current tab's LuCI mount.
function packageComparison(field, requestNumber) {
	const key = endpoint + ':package-before';
	const lifetime = 2 * 60 * 60 * 1000;
	const validVersion = value => typeof value === 'string' && /^[0-9A-Za-z.+_~-]{1,128}$/.test(value);
	const ordinary = name => packageName.test(name) &&
		!['routepolicy', 'luci-app-routepolicy', 'routepolicy-installer', 'smartdns'].includes(name);
	const line = () => E('p', { 'role': 'status', style: 'overflow-wrap:anywhere' });
	const current = line(), comparison = line(), feedback = line();
	let latest = null, recordedAtRequest = -1;
	const record = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-neutral', 'click': function() {
		if (!latest || record.disabled || field.value.trim() !== latest.name) return;
		try {
			const { name, version, firmware, at } = latest;
			window.sessionStorage.setItem(key, JSON.stringify({ name, version, firmware, at }));
			// A poll already in flight when the user recorded this value is not a subsequent read.
			recordedAtRequest = requestNumber();
			setText(feedback, '');
			show();
		} catch (error) {
			setText(feedback, _('无法保存对照。请先自行记下版本再离开本页。'));
		}
	} }, _('记录维护前版本'));
	const clear = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-neutral', 'click': function() {
		try {
			window.sessionStorage.removeItem(key);
			recordedAtRequest = -1;
			setText(feedback, '');
			show();
		} catch (error) {
			setText(feedback, _('无法清除对照，请检查浏览器的标签页存储权限。'));
		}
	} }, _('清除对照'));

	function message() {
		clear.hidden = true;
		let before;
		try {
			const raw = window.sessionStorage.getItem(key);
			if (!raw) return '';
			clear.hidden = false;
			before = raw.length <= 1024 && JSON.parse(raw);
		} catch (error) {
			return _('暂无法读取对照记录，请检查标签页存储或重新记录。');
		}
		const now = Date.now();
		if (typeof before?.name !== 'string' || !ordinary(before.name) || !validVersion(before.version) ||
			!Number.isSafeInteger(before.at) || before.at > now || before.at < now - lifetime)
			return _('对照记录无效或已超过两小时，请清除或重新记录。');
		if (!latest?.readable) return _('暂无法确认当前安装版本，请重新读取状态。');
		if (field.value.trim() !== latest.name) return _('包名已编辑，请先读取版本。');
		if (before.name !== latest.name) return _('已记录其他包') + ' · ' + before.name + _('。读取该包可继续对照，再次记录会替换原记录。');
		if (!latest.firmware || before.firmware !== latest.firmware)
			return _('固件信息变化或无法核对，暂不比较。请核实设备后重新记录。');
		const label = _('维护前') + ' · ' + before.name + ' · ' + before.version + ' · ' + new Date(before.at).toLocaleString();
		const change = !latest.ready || latest.version === null ? _('暂无法确认，请稍后重新读取状态') :
			latest.request <= recordedAtRequest ? _('已记录，等待重新读取') :
			!latest.version ? _('当前未安装') : latest.version === before.version ? _('版本未变') : _('版本已变化');
		return change + ' · ' + label;
	}

	function show() {
		const selected = latest?.readable && latest.name && field.value.trim() === latest.name;
		record.hidden = !selected || !ordinary(latest.name);
		record.disabled = record.hidden || !latest.ready || !latest.firmware || !latest.version;
		setText(current, selected ? _('当前') + ' · ' + latest.name + ' · ' + (latest.version === null ? _('无法读取已安装版本') :
			latest.version || _('未安装')) : '');
		setText(comparison, message() || (selected && !record.hidden && latest.version && !latest.firmware ?
			_('无法核对固件信息，请刷新后再记录。') : ''));
	}

	function update(name, status, readable, ready) {
		const release = status?.firmware?.release;
		const fields = [release?.distribution, release?.version, release?.revision, release?.target, release?.arch];
		const firmware = fields.every(value => typeof value === 'string' && value.length && value.length <= 128) ? fields.join(' · ') : '';
		const versions = status?.versions;
		let version = null;
		if (readable && versions && typeof versions === 'object' && !Array.isArray(versions)) {
			if (!Object.prototype.hasOwnProperty.call(versions, name)) version = '';
			else if (validVersion(versions[name])) version = versions[name];
		}
		latest = { name, version, firmware, at: Date.now(), readable, ready, request: requestNumber() };
		show();
	}
	function pending(name) {
		latest = null;
		setText(feedback, '');
		show();
		setText(current, name ? _('正在从设备读取已安装版本。') : '');
	}
	return { nodes: [current, comparison, record, ' ', clear, feedback], show, pending, update };
}

function usableAsuServer(value) {
	// The native view appends its API paths to this base URL.
	if (typeof value !== 'string' || /[?#]/.test(value)) return false;
	try {
		const url = new URL(value);
		return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.port !== '0';
	} catch (error) {
		return false;
	}
}

function releaseUpgrade(refresh) {
	const note = E('p', { 'role': 'status' });
	const feedback = E('p', { 'role': 'alert' });
	const check = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-neutral',
		'click': () => submit('check') }, _('检查更新'));
	const install = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-apply',
		'click': () => submit('install') }, _('升级双包'));
	let target, sending = false, timer;
	const messages = {
		idle: _('检查 GitHub 最新正式版。'),
		checking: _('正在检查 GitHub 最新正式版…'),
		available: _('发现可用更新'),
		current: _('两个包均已是最新版本'),
		ahead: _('本机版本较新，已阻止降级'),
		changed: _('发布版本已变化，请重新检查'),
		downloading: _('正在下载并校验发布附件…'),
		installing: _('正在安装。rpcd 会重启，若连接中断请重新登录查看结果。'),
		complete: _('两个包均已升级，请重新加载页面。'),
		'check-failed': _('检查失败，请核对 GitHub 连接、发布附件和本机包版本。'),
		'download-failed': _('附件下载或校验失败，未启动安装。'),
		'install-failed': _('安装未完成，可能已有包发生变化。请核对版本及 /var/run/routepolicy-release/log。'),
		interrupted: _('任务中断，请核对实际安装版本和日志。')
	};

	async function submit(action) {
		const upgrading = action === 'install';
		if (sending || (upgrading ? install : check).disabled) return;
		if (upgrading && !window.confirm(_('确认已备份配置并暂停其他维护操作？将从 GitHub 下载签名安装器，验证签名后更新核心和 LuCI，重启 rpcd。目标版本 ') + target)) return;
		sending = check.disabled = install.disabled = true;
		setText(feedback, '');
		try {
			const form = new FormData();
			form.append('token', L.env.token);
			form.append('operation', action);
			if (upgrading) form.append('version', target);
			const response = await request.post(L.url('admin/services/routepolicy/release-action'), form, { timeout: 15000 });
			const result = response.ok && await response.json();
			if (!result?.ok) setText(feedback, result?.error || _('提交失败，请核对权限和任务状态。'));
		} catch (error) {
			setText(feedback, _('未收到回执，请重新读取状态，勿重复提交。'));
		} finally {
			sending = false;
			await refresh();
		}
	}

	function update(status, idle) {
		const job = status?.release;
		const allowed = status?.ok === true && status.release_write === true;
		target = job?.version;
		check.disabled = sending || !allowed || job?.busy !== false;
		install.disabled = check.disabled || !idle || job?.phase !== 'available' || !target || target === '-';
		let message = messages[job?.phase] || _('暂时无法读取更新状态，请刷新或重新登录。');
		if (target && target !== '-') message += ' · ' + target;
		if (job?.phase === 'complete' && (status.versions?.routepolicy !== target || status.versions?.['luci-app-routepolicy'] !== target))
			message = _('当前双包版本与上次升级目标不一致，请核对已安装版本。');
		if (!allowed && status?.ok) message += _(' 需要 RoutePolicy 和双包升级写权限。');
		else if (!idle && job?.phase === 'available') message += _(' 请先完成其他维护事务。');
		setText(note, message);
		if (timer) window.clearTimeout(timer);
		if (job?.busy) timer = window.setTimeout(() => note.isConnected && refresh(), 2500);
	}
	return { update, nodes: [ note, check, ' ', install, feedback ] };
}

function firmwareUpgrade(refresh) {
	const asuPath = L.url('admin/system/attendedsysupgrade/overview');
	const flashPath = L.url('admin/system/flash');
	const current = E('p', { 'role': 'status' });
	const previous = E('p', {});
	const readiness = E('p', { 'role': 'status' });
	const recovery = E('p', { 'role': 'status' });
	const asuStatus = E('p', { 'role': 'status' });
	const flashStatus = E('p', { 'role': 'status' });
	const backup = E('input', { 'type': 'checkbox', 'change': updateButtons });
	const media = E('input', { 'type': 'checkbox', 'change': updateButtons });
	const asuMedia = E('input', { 'type': 'checkbox', 'change': updateButtons });
	const asuConfirmation = E('p', {}, E('label', {}, [ asuMedia, ' ',
		_('我已核实所配置的 ASU 服务可从可信来源取得与目标版本兼容的第三方 APK。') ]));
	const asuButton = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-action',
		'click': () => open('asu') }, _('打开原生 Attended Sysupgrade'));
	const flashButton = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-action',
		'click': () => open('flash') }, _('打开原生备份与刷写'));
	let reading = false;
	let ready = false;
	let canAsu = false;
	let canFlash = false;
	let asuServer = null;
	let version = '';
	let preparation = '';
	let before = '';
	try {
		before = (window.sessionStorage.getItem(firmwareKey) || '').slice(0, 512);
	} catch (error) {}

	function updateButtons() {
		backup.disabled = media.disabled = !ready;
		asuMedia.disabled = !canAsu || !ready;
		asuConfirmation.hidden = !canAsu;
		asuConfirmation.style.display = canAsu ? '' : 'none';
		asuButton.hidden = !canAsu;
		asuButton.style.display = canAsu ? '' : 'none';
		flashButton.hidden = !canFlash;
		flashButton.style.display = canFlash ? '' : 'none';
		const prepared = ready && backup.checked && media.checked;
		asuButton.disabled = !canAsu || reading || !prepared || !asuMedia.checked;
		flashButton.disabled = !canFlash || reading || !prepared;
	}

	async function open(kind) {
		const button = kind === 'asu' ? asuButton : flashButton;
		if (button.disabled || button.hidden) return;
		reading = true;
		updateButtons();
		const observed = await refresh();
		reading = false;
		updateButtons();
		if (!observed || button.disabled || button.hidden) return;
		before = version;
		try {
			window.sessionStorage.setItem(firmwareKey, before);
		} catch (error) {}
		window.location.assign(kind === 'asu' ? asuPath : flashPath);
	}

	function update(status, known, idle) {
		const firmware = known ? status.firmware : null;
		const release = firmware?.release;
		const versions = known ? status.versions : null;
		const asu = firmware?.asu;
		version = release ? [release.distribution, release.version, release.revision, release.target, release.arch].join(' · ') : '';
		const availableAsu = asu?.state === 'available' && asu.url === asuPath && /^\/(?!\/)[^\\\s]*$/.test(asuPath);
		canAsu = availableAsu && usableAsuServer(asu.server);
		canFlash = firmware?.flash?.state === 'available' && firmware.flash.url === flashPath && /^\/(?!\/)[^\\\s]*$/.test(flashPath);
		if (!canAsu || asuServer !== asu.server) asuMedia.checked = false;
		asuServer = canAsu ? asu.server : null;
		const missing = versions && ['routepolicy', 'luci-app-routepolicy', 'smartdns'].filter(name => !versions[name]);
		let reason = '';
		if (!version) reason = _('无法读取设备当前的固件版本和平台。请重新登录后刷新，或在控制台核对。');
		else if (release.supported !== true) reason = _('本流程仅支持 OpenWrt 25.12 正式版、x86/64 目标及 x86_64 架构。');
		else if (!canAsu && !canFlash) reason = _('当前没有已注册且本会话可写的原生固件入口。');
		else if (!idle) reason = _('请先核对并完成上方列出的维护或恢复事务。');
		else if (!versions) reason = _('无法核对当前 APK 安装记录。');
		else if (missing.length || firmware.backup_hook !== true) reason = _('请先恢复所需软件包和 RoutePolicy 固件备份钩子。');
		ready = !reason;
		const eligible = ready ? [version, versions.routepolicy, versions['luci-app-routepolicy'], versions.smartdns].join(' · ') : '';
		if (eligible !== preparation) {
			preparation = eligible;
			backup.checked = media.checked = asuMedia.checked = false;
		}
		setText(current, version ? _('当前设备固件') + ' · ' + version : _('当前设备固件无法读取'));
		setText(previous, before ? _('进入原生页面前的固件') + ' · ' + before : '');
		setText(readiness, reason);
		setText(recovery, missing?.length ? _('设备缺少需恢复的包') + ' · ' + missing.join(', ') + '。' +
			_('从带外控制台用目标固件的本地签名仓库补齐依赖，先恢复原来源 SmartDNS，再按下方步骤恢复和核对。') : '');
		setText(asuStatus, canAsu ?
			_('原生 ASU 请求构建时会把设备目标与机型、版本、文件系统、分区大小和包清单发送给所配置的服务。公共 ASU 源通常没有 RoutePolicy 双包等第三方 APK。无法核实兼容包来源、构建被拒或离线时，请用本机刷写配合完整介质。') :
			asu?.state === 'denied' ? _('进入 ASU 需要 RoutePolicy、原生 ASU 写权限和上传固件的权限。') :
			(availableAsu || asu?.reason === 'service') ? _('原生 ASU 缺少可用的服务地址。请核对原生 ASU 配置或使用本机刷写。') :
			_('当前没有检测到可用的原生 ASU 入口。'));
		setText(flashStatus, canFlash ? '' : firmware?.flash?.state === 'denied' ?
			_('进入备份与刷写需要 RoutePolicy 和原生备份与刷写的写权限。') : _('当前没有检测到可用的原生备份与刷写入口。'));
		updateButtons();
	}

	return { update, section: section(_('更新 OpenWrt 系统'), [ current, previous, readiness, recovery,
		E('ol', {}, [
			E('li', {}, [ _('记录当前管理地址、固件目标、预期版本和 SmartDNS 的原来源与版本。保留带外控制台和可验证的整机备份或 VM 快照。通过 SSH 运行 '),
				E('code', {}, 'sysupgrade -l'), _(' 核对备份范围，再运行 '),
				E('code', {}, 'sysupgrade -b /tmp/before-firmware.tar.gz'), _('。导出 portable 声明，把备份和声明复制到设备外。') ]),
			E('li', {}, _('本机上传前按官方发布清单核对目标版本、x86/64、x86_64、文件系统与 BIOS／UEFI 启动方式，并校验所选镜像。备好同一 Release 的签名安装器、SHA256SUMS 和已核实的公钥，以及与目标固件匹配的本地签名索引和 APK。为 SmartDNS 保留原来源的兼容包。')),
			E('li', {}, _('在原生 ASU 选择同系列目标，或在本机刷写的原生对话框核对上传镜像的摘要和大小。选择保留当前配置。该选项不可用、校验失败、不兼容或空间不足时取消，再返回本页重新读取。')),
			E('li', {}, [ _('重启断线后从原管理地址或带外控制台重新登录，先在系统概览核对实际固件。缺包时从已核验的目标固件本地签名仓库离线补齐依赖，核对并恢复原来源 SmartDNS，再恢复已核实的公钥，校验并解开签名安装器，在 usr/share/routepolicy-installer 目录运行 '),
				E('code', {}, 'sh install.sh --allow-local-unsigned'), _(' 和 '), E('code', {}, 'routepolicyctl init-repair --json'),
				_('。返回本页比较设备读回版本，再核对已确认声明、网络管理入口、SmartDNS、分流配置和终端实际出口。若无法恢复，使用已验证的整机备份或 VM 快照，并核对可登录及原固件版本。') ])
		]),
		E('p', {}, E('label', {}, [ backup, ' ', _('我已核对并在设备外保存系统备份和声明。') ])),
		E('p', {}, E('label', {}, [ media, ' ', _('我已备齐并校验目标镜像或 ASU 目标，以及恢复介质和带外入口。') ])),
		asuStatus, asuConfirmation, asuButton, flashStatus, flashButton,
		E('p', {}, [ E('a', { 'href': L.url('admin/services/routepolicy/wizard') }, _('打开初始化与恢复向导')), ' · ',
			E('a', { 'href': L.url('admin/services/routepolicy/status') }, _('打开运行状态')), ' · ',
			E('a', { 'href': 'https://github.com/FelixJI/openwrt-routepolicy/blob/main/OPERATIONS.md#openwrt-固件',
				'target': '_blank', 'rel': 'noopener noreferrer' }, _('查看备份和固件恢复步骤')) ])
	]) };
}

return view.extend({
	load: async function() {
		const name = readSelection();
		const fragment = /^#fw4-confirm-([0-9a-f]{32})$/.exec(window.location?.hash || '');
		if (fragment) window.history.replaceState(null, '', window.location.pathname + window.location.search);
		const receipt = fragment?.[1] || null;
		const status = await readStatus(name);
		return { name, status, receipt, readback: await fw4Readback(status, receipt) };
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
		const projectVersions = E('p', { 'role': 'status' });
		const smartdnsVersion = E('p', { 'role': 'status' });
		const fwState = E('p', { 'role': 'status' });
		const fwFeedback = E('p', { 'role': 'status' });
		const fwNote = E('p', { 'role': 'status' });
		const reconnectLink = E('a', { 'hidden': '', 'rel': 'noopener noreferrer' }, _('重新连接后确认 fw4 操作'));
		let receipt = data.receipt, action = receipt ? 'confirm' : 'preview', working = false;
		let target = null;
		function retire(message) {
			receipt = null; action = 'preview';
			target = null;
			setText(fwFeedback, message);
		}
		const fwButton = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-action', 'click': async function() {
			if (working || fwButton.disabled) return;
			const submitted = action, submittedReceipt = receipt;
			working = true;
			fwButton.disabled = true;
			// A poll started before the write can only describe the previous state.
			requestNumber++;
			if (submitted === 'apply') {
				action = 'verify';
				setText(fwFeedback, _('已发送切换请求，正在向设备核对本次回执。'));
			}
			const result = await fw4Request(submitted, submittedReceipt);
			if (submitted === 'confirm' && result?.ok === true)
				retire(result.message || _('fw4 操作已确认。'));
			else if (submittedReceipt === receipt && !(submitted === 'apply' && action === 'confirm')) {
				if (submitted === 'preview' && result?.ok === true && typeof result.token === 'string' &&
				    receiptPattern.test(result.token) && ['inactive', 'active'].includes(result.target)) {
					receipt = result.token; target = result.target; action = 'apply';
					setText(fwFeedback, target === 'inactive' ?
						_('停用后 fw4 不再过滤本机或转发流量，新连接失去 fw4 NAT 和端口转发。独立管理防护继续限制入站。设备如依赖受管 IPv6 阻断将拒绝停用。预览有效期 60 秒。') :
						_('启用后原 fw4 过滤和新连接 NAT 恢复。已有连接仍受连接跟踪影响。预览有效期 60 秒。'));
				}
				else if (submitted === 'apply' && result?.ok === true)
					setText(fwFeedback, _('设备已回复切换成功，正在核对本次回执是否仍可确认。'));
				else
					setText(fwFeedback, result?.error || _('未收到有效回复，正在重新读取设备状态。'));
			}
			working = false;
			await refresh();
		} }, _('预览切换'));
		const nameField = E('input', { 'id': 'routepolicy-maintenance-package', 'class': 'cbi-input-text', 'type': 'text', 'maxlength': '128', 'value': selected,
			'input': () => ordinary.show() });
		const ordinary = packageComparison(nameField, () => requestNumber);
		const validation = E('span', { 'role': 'alert' });
		const firmware = firmwareUpgrade(refresh);
		const release = releaseUpgrade(refresh);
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
			ordinary.pending(selected);
			return refresh();
		} }, [
			E('label', { 'for': 'routepolicy-maintenance-package' }, _('要核对的已安装包名')), ' ', nameField, ' ',
			E('button', { 'type': 'submit', 'class': 'cbi-button cbi-button-neutral' }, _('读取版本')), ' ', validation
		]);

		function update(status, readback) {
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
			const readable = readableFirewall(status);
			const canWrite = readable && status.firewall_write === true;
			const pending = fw4PendingPhases.includes(fw.phase);
			const intent = fw4IntentPhases.includes(fw.phase);
			const matchesPending = canWrite && fw.supported === true && pending && readback === fw.phase &&
				(fw.phase === 'pending-off' ? fw.runtime === 'inactive' : fw.runtime === 'active') &&
				(!target || target === fw.runtime);
			let note = '';
			if (receipt) {
				if (!canWrite)
					note = readable && status.firewall_write === false ?
						_('当前会话缺少 fw4 维护写权限，已保留本次回执。') :
						_('设备状态或会话权限暂不可读，已保留本次 fw4 回执。');
				else if (readback === 'expired')
					retire(action === 'apply' ? _('本次 fw4 预览已过期，请重新预览。') :
						_('设备判定本次 fw4 回执已过期，请等待读回最新状态。'));
				else if (readback === 'mismatch')
					retire(_('设备上已没有匹配的 fw4 回执。若设备仍在等待确认，请使用对应的确认链接或等待守卫恢复。'));
				else if (readback === 'ended')
					retire(_('设备已结束本次 fw4 事务。'));
				else if (matchesPending && action !== 'apply') {
					if (action === 'verify') {
						action = 'confirm';
						setText(fwFeedback, _('设备已读回本次待确认事务。请复制下方链接，在已登录的新隐私窗口中打开并从新连接确认。'));
					}
				}
				else if (action === 'verify' || pending || intent)
					note = _('正在等待设备核对本次 fw4 回执。请等待读回或守卫恢复。');
				else if (action !== 'apply' || readback !== 'preview')
					note = _('本次 fw4 回执暂不可读，已保留回执。');
			}
			else if (readable && (pending || intent))
				note = _('设备正在处理 fw4 事务。请使用本次操作的确认链接或等待守卫恢复。');
			setText(fwNote, note);
			const ready = fw4ReadyPhases.includes(fw.phase) && (fw.phase === 'off' ? fw.runtime === 'inactive' : fw.runtime === 'active');
			const safe = canWrite && (!status.release?.busy || pending) && fw.supported === true && fw.startup === 'enabled' &&
				transactions.every(x => x === 'firewall') && status.native_uci === false && status.native_lock === 'idle';
			const canConfirm = action === 'confirm' && matchesPending;
			reconnectLink.hidden = working || !safe || !canConfirm;
			if (reconnectLink.hidden) reconnectLink.removeAttribute('href');
			else reconnectLink.setAttribute('href', L.url('admin/services/routepolicy/maintenance') + '#fw4-confirm-' + receipt);
			const canApply = action === 'apply' && ready && readback === 'preview' && target !== fw.runtime;
			fwButton.disabled = working || !safe || !(canConfirm || canApply || action === 'preview' && ready);
			setText(fwButton, action === 'verify' ? _('等待设备核对') : action === 'confirm' ? _('从新连接确认') : action === 'apply' ?
				(target === 'inactive' ? _('按预览暂时停用 fw4') : _('按预览启用 fw4')) : _('预览切换'));
			const nativeBusy = known && (status.native_uci || status.native_lock === 'busy');
			const canRead = manager?.state === 'available';
			const idle = known && transactions.length === 0 && !nativeBusy && status.native_lock === 'idle' && !status.release?.busy;
			release.update(status, idle);
			const canNavigate = canRead && /^\/(?!\/)[^\\\s]*$/.test(manager.url || '') &&
				idle;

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
			ordinary.update(selected, status, canRead, canNavigate);
			setText(projectVersions, 'routepolicy · ' + installedVersion(versions, 'routepolicy') +
				' / luci-app-routepolicy · ' + installedVersion(versions, 'luci-app-routepolicy'));
			setText(smartdnsVersion, 'smartdns · ' + installedVersion(versions, 'smartdns'));
			firmware.update(status, known, idle);
		}

		async function refresh() {
			const current = ++requestNumber;
			const status = await readStatus(selected);
			if (current !== requestNumber) return false;
			const readback = await fw4Readback(status, receipt);
			if (current !== requestNumber) return false;
			update(status, readback);
			return true;
		}

		const sections = [
			section(_('系统防火墙 fw4'), [ fwState, fwFeedback, fwNote, fwButton, ' ', reconnectLink ]),
			section(_('维护状态'), [ routepolicy, nativeLock,
				E('p', {}, _('维护期间请暂停自动任务，避免同时通过 SSH、软件包管理器或其他页面更新系统。')),
				E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-neutral', 'click': refresh }, _('重新读取状态')) ]),
			firmware.section,
			section(_('普通系统软件包'), [
				E('p', {}, _('输入普通包名，读取并记录版本。到原生软件包管理刷新列表，在“更新”中核对版本和依赖。一次只选一个包，按需取消额外语言包。')),
				E('p', {}, _('刷新列表只更新索引。请保留原生页面的错误提示，返回后核对设备读回的版本。RoutePolicy 双包和 SmartDNS 来源切换请用下方入口。')),
				versionForm, ...ordinary.nodes,
				E('p', { 'class': 'cbi-value-description' }, _('对照在当前标签页内两小时有效，再次记录会覆盖旧值。相同地址和固件的设备无法自动区分，换设备请先清除。版本变化不能证明某次操作成功。')),
				managerStatus, managerLink ]),
			section(_('RoutePolicy 双包升级'), [ projectVersions, ...release.nodes,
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
		const page = E('div', { 'class': 'cbi-map' }, [ E('h2', {}, _('系统维护')), rpRuntime.panel(), ...sections ]);
		update(data.status, data.readback);
		// A live fw4 transaction still needs its readback while the tab is hidden.
		poll.add(() => page.isConnected && (!document.hidden || working || receipt) && refresh(), 15);
		window.addEventListener('pageshow', function(event) {
			if (event.persisted && page.isConnected) {
				ordinary.pending(selected);
				return refresh();
			}
		});
		return page;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
