'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

class AbstractValue {}
class Flag extends AbstractValue {}
class Value extends AbstractValue {}
class ListValue extends AbstractValue {}
class NetworkSelect extends AbstractValue {}
class NamedSection {}
class GridSection {
	handleAdd(ev, name) { this.map.data.add(this.map.config, this.sectiontype, name); }
}

class Element {
	constructor(tagName) {
		this.tagName = tagName;
		this.isConnected = true;
		this.attributes = {};
		this.children = [];
		this.listeners = {};
		this.style = {};
		this.value = '';
		this.textContent = '';
	}
	addEventListener(name, listener) { this.listeners[name] = listener; }
	appendChild(child) {
		if (Array.isArray(child)) {
			this.children.push(String(child));
			return child;
		}
		this.children.push(child);
		return child;
	}
	toString() {
		return '[object HTML' + this.tagName.charAt(0).toUpperCase() + this.tagName.slice(1) + 'Element]';
	}
	replaceChildren(...children) {
		this.children = [];
		children.forEach(this.appendChild.bind(this));
	}
	getAttribute(name) {
		return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
	}
	setAttribute(name, value) {
		this.attributes[name] = String(value);
		if (name === 'value') this.value = String(value);
	}
}

function makeElement(tagName, attributes, children) {
	const element = new Element(tagName);
	for (const key of Object.keys(attributes || {})) {
		const value = attributes[key];
		if (value == null) continue;
		if (typeof value === 'function') element.addEventListener(key, value);
		else element.setAttribute(key, value);
	}
	if (typeof children === 'string') element.html = children;
	const items = Array.isArray(children) ? children : [ children ];
	items.forEach(element.appendChild.bind(element));
	return element;
}

if (typeof String.prototype.format !== 'function') {
	Object.defineProperty(String.prototype, 'format', {
		configurable: true,
		value: function() {
			let index = 0, args = arguments;
			return String(this).replace(/%[sd]/g, function() { return String(args[index++]); });
		}
	});
}

function nodeText(node) {
	if (node == null) return '';
	if (!(node instanceof Element)) return String(node);
	return node.textContent + node.children.map(nodeText).join('');
}

function findAll(node, predicate, found) {
	found = found || [];
	if (!(node instanceof Element)) return found;
	if (predicate(node)) found.push(node);
	node.children.forEach(function(child) { findAll(child, predicate, found); });
	return found;
}

function loadSource(filename, dependencies, globals) {
	const source = fs.readFileSync(filename, 'utf8');
	const aliases = [];
	const instances = [];
	const directive = /^'(use strict|require\s+(\S+)(?:\s+as\s+([a-zA-Z_]\S*))?)';\s*/;
	let remaining = source;

	while (true) {
		const match = directive.exec(remaining);
		if (!match) break;
		remaining = remaining.substring(match[0].length);
		if (!match[2]) continue;
		if (!Object.prototype.hasOwnProperty.call(dependencies, match[2]))
			throw new Error('Unsupported dependency: ' + match[2]);
		aliases.push(match[3] || match[2].replace(/[^a-zA-Z0-9_]/g, '_'));
		instances.push(dependencies[match[2]]);
	}

	const factory = new Function('window', 'document', 'L', 'E', '_', ...aliases, source);
	return factory(globals.window, globals.document, { url: s => s }, makeElement, function(value) { return value; }, ...instances);
}

function createViewHarness(overrides) {
	const events = [];
	const renderedOptions = [];
	let currentMap;
	const section = {
		option: function(OptionClass, name) {
			const option = new OptionClass();
			option.option = name;
			option.map = currentMap;
			option.choices = [];
			option.value = function(key, label) { option.choices.push([ key, label ]); return option; };
			renderedOptions.push(option);
			return option;
		},
		tab: function() {},
		taboption: function(tab, OptionClass, name) { return this.option(OptionClass, name); }
	};
	class Map {
		constructor(config) { currentMap = this; this.config = config; this.data = uci; }
		section(SectionClass, sectiontype) {
			Object.assign(section, { map: this, sectiontype: sectiontype });
			return section;
		}
		render() { return Promise.resolve(this.root ??= makeElement('div', { class: 'cbi-map' })); }
		save() {
			events.push('save');
			return overrides && overrides.mapSave ? overrides.mapSave(this) : Promise.resolve();
		}
		reset() { events.push('reset'); return Promise.resolve(); }
		lookupOption(name, sectionId) {
			const option = renderedOptions.find(function(candidate) { return candidate.option === name; });
			return option ? [ option, sectionId ] : null;
		}
	}
	const notifications = [];
	const uci = Object.assign({
		changes: async () => ({}),
		get: function() { return null; },
		add: function(config, type, name) { events.push([ 'uci-add', config, type, name ]); },
		load: function() { return Promise.resolve(); },
		set: function(config, section, option, value) { events.push([ 'uci-set', config, section, option, value ].join(':')); },
		save: function() { events.push('uci-save'); return Promise.resolve(); },
		apply: function() { events.push('uci-apply'); return Promise.resolve(); }
	}, overrides && overrides.uci);
	const ui = {
		changes: { apply: function() { events.push('apply'); return Promise.resolve(); } },
		createHandlerFn: function(ctx, fn) {
			const wrapped = function() { return Promise.resolve(fn.apply(ctx, arguments)); };
			wrapped.isManagedHandler = true;
			return wrapped;
		},
		addNotification: function(title, content, level) { notifications.push({ content: nodeText(content), level: level }); }
	};
	const api = Object.assign({
		newSourceName: function() { return 'rp_src_0123456789abcdef01234567'; },
		nameAnonymousSources: function() { return Promise.resolve(false); },
		reload: function() { events.push('reload'); return Promise.resolve({ ok: true }); },
		safeText: function(value, fallback) { return value === null || value === undefined || value === '' ? (fallback || '—') : String(value); },
		notice: function(targetUi, reply, fallback) {
			targetUi.addNotification(null, makeElement('p', {}, reply && (reply.error || reply.message) || fallback), reply && reply.ok ? 'info' : 'error');
			return reply;
		}
	}, overrides && overrides.api);
	const reloads = [];
	const globals = {
		window: { confirm: function() { return true; }, location: { reload: function() { reloads.push(true); } }, addEventListener() {} },
		document: { querySelectorAll: function() { return []; }, visibilityState: 'hidden', addEventListener() {} }
	};
	const ruleEditor = loadSource(
		path.join(__dirname, '../../luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/rule-editor.js'),
		{ baseclass: { extend: properties => properties }, 'routepolicy/api': api }, globals
	);
	return {
		events: events,
		notifications: notifications,
		dependencies: {
			view: { extend: function(properties) { return properties; } },
			form: { Map: Map, NamedSection: NamedSection, GridSection: GridSection, Flag: Flag, Value: Value, ListValue: ListValue },
			uci: uci, ui: ui, 'routepolicy/runtime': { committedStatus: s => s, panel: () => makeElement('div', {}), wrap: value => value }, 'routepolicy/api': api,
			'routepolicy/source-options': loadSource(
				path.join(__dirname, '../../luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/source-options.js'),
				{ baseclass: { extend: properties => properties } }, globals
			),
			'tools.widgets': { NetworkSelect: NetworkSelect },
			'routepolicy/rule-editor': ruleEditor
		},
		globals: globals,
		reloads: reloads,
		section: section,
		ui: ui,
		api: api
	};
}

function loadApi(filename) {
	const notifications = [];
	const dependencies = {
		baseclass: { extend: function(properties) { return properties; } },
		request: {}, rpc: { declare: function() { return function() {}; } }
	};
	const globals = { window: {}, document: {} };
	const api = loadSource(filename, dependencies, globals);
	api.notice({ addNotification: function(title, content, level) {
		assert.strictEqual(content.html, undefined, 'LuCI must receive notification details as plain text');
		notifications.push({ text: nodeText(content), level: level });
	} }, { ok: false, error: '逻辑接口不存在：usbwan' }, '验证候选配置');
	assert.deepStrictEqual(notifications, [ { text: '逻辑接口不存在：usbwan', level: 'error' } ],
		'RPC error details must be visible instead of a generic operation label');
	api.notice({ addNotification(title, content, level) {
		assert.strictEqual(level, 'error');
	} }, { ok: 'false', error: 'invalid' }, '验证候选配置');
}

async function formApplyContract(filename) {
	const harness = createViewHarness();
	const page = loadSource(filename, harness.dependencies, harness.globals);
	await page.render();
	await page.handleSaveApply(null, '0');
	assert.deepStrictEqual(harness.events, [ 'save', 'apply' ],
		'Save & Apply must commit staged UCI through LuCI before lifecycle reload triggers run');
}

async function sourceSaveContract(filename) {
	let migrationError;
	const harness = createViewHarness({ api: {
		nameAnonymousSources: function() {
			harness.events.push('name-anonymous');
			return migrationError ? Promise.reject(new Error(migrationError)) : Promise.resolve(true);
		}
	} });
	const page = loadSource(filename, harness.dependencies, harness.globals);
	await page.render();
	assert.deepStrictEqual(harness.events, [], 'opening the source page must not migrate the config');
	const [ pathOption ] = page.map.lookupOption('update_via_policy_interface', 'source');
	assert.strictEqual(pathOption.default, '', 'missing source overrides inherit the global path');
	assert.strictEqual(pathOption.rmempty, true, 'choosing inheritance clears an old explicit override');
	assert.deepStrictEqual(pathOption.choices, [
		[ '', '跟随基础设置 · 策略出口' ], [ '1', '策略出口' ], [ '0', '默认出口（单臂为 LAN）' ]
	]);
	const [ target ] = page.map.lookupOption('target', 'source');
	assert.strictEqual(target.default, 'domain-policy');
	const [ url ] = page.map.lookupOption('url', 'source');
	for (const invalid of [ 'http://example.invalid/list', 'https://user@example.invalid/list', 'https://example.invalid/a b' ])
		assert.notStrictEqual(url.validate('source', invalid), true);
	assert.strictEqual(url.validate('source', 'https://example.invalid/a%20b'), true);
	const [ format ] = page.map.lookupOption('format', 'source');
	format.formvalue = () => 'clash-ipv4';
	assert.notStrictEqual(target.validate('source', 'domain-policy'), true);
	assert.strictEqual(target.validate('source', 'ipv4-policy'), true);
	const [ enabled ] = page.map.lookupOption('enabled', 'source');
	assert.strictEqual(enabled.default, '0', 'a missing source flag must show the backend default of disabled');
	assert.strictEqual(enabled.rmempty, false, 'the native flag must persist both explicit values');
	await harness.section.handleAdd(null);
	assert.deepStrictEqual(harness.events.splice(0), [ [ 'uci-add', 'routepolicy', 'source', 'rp_src_0123456789abcdef01234567' ] ],
		'the native grid Add action must receive an explicit name');
	await page.handleSave();
	assert.deepStrictEqual(harness.events.splice(0), [ 'save', 'name-anonymous' ], 'ordinary Save stages the rename without applying');
	await page.handleSaveApply(null, '0');
	assert.deepStrictEqual(harness.events.splice(0), [ 'save', 'name-anonymous', 'apply' ], 'Save & Apply commits after the rename');
	migrationError = 'rename RPC blocked';
	await assert.rejects(page.handleSaveApply(null, '0'), /rename RPC blocked/);
	assert.deepStrictEqual(harness.events, [ 'save', 'name-anonymous' ], 'a rename error must prevent apply');
	assert.ok(harness.notifications.some(entry => entry.level === 'error' && entry.content.includes(migrationError)));
	assert.strictEqual(page.map.root.inert, false, 'the saved draft must remain accessible after an error');
}

async function sourceSubmitContract(filename) {
	let finish;
	const applying = new Promise(resolve => { finish = resolve; });
	const harness = createViewHarness();
	harness.ui.changes.apply = () => { harness.events.push('apply'); return applying; };
	const page = loadSource(filename, harness.dependencies, harness.globals);
	await page.render();
	const first = page.handleSaveApply(null, '0');
	await new Promise(setImmediate);
	assert.strictEqual(page.map.root.inert, true, 'the form must stay locked during UCI apply');
	const second = page.handleSaveApply(null, '0');
	page.handleReset();
	finish();
	await Promise.all([ first, second ]);
	assert.deepStrictEqual(harness.events, [ 'save', 'apply' ]);
	assert.strictEqual(page.map.root.inert, false);

	harness.events.length = 0;
	let completeSave;
	page.map.save = () => new Promise(resolve => { harness.events.push('save'); completeSave = resolve; });
	const staging = page.handleSave();
	await new Promise(setImmediate);
	const applyingAfterSave = page.handleSaveApply(null, '0');
	completeSave();
	await Promise.all([staging, applyingAfterSave]);
	assert.deepStrictEqual(harness.events, ['save', 'apply'], 'a pending save must not swallow Save & Apply');

	page.map.save = () => { throw new Error('invalid form'); };
	await assert.rejects(async () => page.handleSave(), /invalid form/);
	assert.strictEqual(page.map.root.inert, false, 'synchronous errors must unlock the form');
	await page.handleReset();
	assert.strictEqual(harness.events.at(-1), 'reset');
}

async function sourceSaveReadRetryContract(filename) {
	let firstMigration = true, failRead = false, cachedLoad;
	const harness = createViewHarness({
		mapSave: map => map.data.load('routepolicy'),
		uci: {
			load: function() {
				return (cachedLoad ??= failRead ? Promise.reject(new Error('read failed')) : Promise.resolve());
			},
			unload: function(config) {
				assert.strictEqual(config, 'routepolicy');
				harness.events.push('clear-failed-load');
				cachedLoad = null;
			}
		},
		api: {
			nameAnonymousSources: function() {
				harness.events.push('name-anonymous');
				if (firstMigration) {
					firstMigration = false;
					cachedLoad = null;
					failRead = true;
					return Promise.reject(new Error('rename interrupted'));
				}
				return Promise.resolve(true);
			}
		}
	});
	const page = loadSource(filename, harness.dependencies, harness.globals);
	await page.render();
	await assert.rejects(page.handleSaveApply(null, '0'), /rename interrupted/);
	assert.deepStrictEqual(harness.events, [ 'save', 'name-anonymous', 'clear-failed-load' ]);
	assert.ok(harness.notifications.some(entry => entry.level === 'error' && entry.content.includes('rename interrupted')));
	// The next Map.save() must be able to read again before it invokes migration.
	failRead = false;
	await page.handleSaveApply(null, '0');
	assert.deepStrictEqual(harness.events.slice(3), [ 'save', 'name-anonymous', 'apply' ]);
}

async function statusContract(filename) {
	const reply = { ok: false, error: '逻辑接口不存在：usbwan' };
	const harness = createViewHarness({ api: {
		status: function() { return Promise.resolve({}); },
		validate: function() { return Promise.resolve(reply); },
		apply: function() { return Promise.resolve({ ok: true }); },
		reload: function() { return Promise.resolve({ ok: true }); },
		update: function() { return Promise.resolve({ ok: true }); },
		rollback: function() { return Promise.resolve({ ok: true }); },
		notice: function(targetUi, payload, fallback) {
			targetUi.addNotification(null, makeElement('p', {}, payload && (payload.error || payload.message) || fallback), payload && payload.ok ? 'info' : 'error');
			return payload;
		}
	} });
	const page = loadSource(filename, harness.dependencies, harness.globals);
	page.canWrite = true;
	const root = page.render({
		service: { enabled: false },
		versions: { luci_app_routepolicy: '0.3.1-r1', smartdns: '46.1-r2' },
		interfaces: {
			lan: { device: 'br-lan', address: '192.0.2.1/24', online: true, message: 'LAN 正常' },
			wan: { device: 'eth0', address: '198.51.100.2/24', online: true, message: '默认出口正常' },
			policy: { device: 'eth1', address: '203.0.113.2/24', online: false, message: '策略出口离线' }
		}
	});
	assert.ok((root.getAttribute('class') || '').split(/\s+/).includes('cbi-map'),
		'the status page must use LuCI cbi-map structure');
	const buttons = findAll(root, function(node) { return node.tagName === 'button'; });
	const labels = buttons.map(nodeText);
	assert.ok(labels.includes('启用并应用'), 'the status page must expose an explicit enable action');
	assert.ok(labels.includes('停用并清理'), 'the status page must expose an explicit disable action');
	assert.ok(!nodeText(root).includes('[object HTMLDivElement]'),
		'interface rows must render as DOM rows instead of a stringified nested element array');
	for (const expected of [ 'br-lan', 'eth0', 'eth1', '192.0.2.1/24', '198.51.100.2/24', '203.0.113.2/24' ])
		assert.ok(nodeText(root).includes(expected), 'interface table must display ' + expected);
	for (const expected of [
		'RoutePolicy LuCI 版本', '0.3.1-r1', 'SmartDNS 版本', '46.1-r2',
		'升级与启用命令', 'sysupgrade -b /tmp/before-routepolicy.tar.gz',
		'sha256sum -c SHA256SUMS', 'apk extract --network=no', 'sh install.sh --allow-local-unsigned', "uci set routepolicy.main.enabled='1'"
	])
		assert.ok(nodeText(root).includes(expected), 'status page must display version or command guidance: ' + expected);
	const validate = buttons.find(function(button) { return nodeText(button) === '验证候选配置'; });
	assert.ok(validate && validate.listeners.click, 'validate action must be rendered');
	await validate.listeners.click();
	assert.strictEqual(harness.reloads.length, 0, 'failed validation must remain visible instead of reloading the page');
}

function createStatusHarness(filename, displayed, current, runtimeReply = () => ({ ok: true })) {
	let staged;
	const harness = createViewHarness({
		uci: {
			set: function(config, section, option, value) {
				assert.deepStrictEqual([ config, section, option ], [ 'routepolicy', 'main', 'enabled' ]);
				harness.events.push('uci-set:' + value);
				staged = value === '1';
			},
			callApply: function(timeout, rollback) {
				assert.strictEqual(timeout, 10);
				assert.strictEqual(rollback, true);
				harness.events.push('uci-apply');
				current = staged;
				return Promise.resolve(0);
			},
			callConfirm: function() {
				harness.events.push('uci-confirm');
				return Promise.resolve(0);
			}
		},
		api: {
			status: function() {
				harness.events.push('status:' + current);
				return Promise.resolve({ ok: true, native_pending: false, service: { enabled: current } });
			},
			apply: function() {
				harness.events.push('runtime:' + current);
				return Promise.resolve(runtimeReply());
			}
		}
	});
	const storage = new Map();
	harness.globals.window.localStorage = {
		getItem: key => storage.get(key) || null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: key => storage.delete(key)
	};
	const page = loadSource(filename, harness.dependencies, harness.globals);
	page.canWrite = true;
	const root = page.render({ ok: true, native_pending: false, service: { enabled: displayed } });
	return Object.assign(harness, {
		root: root,
		button: label => findAll(root, node => node.tagName === 'button' && nodeText(node) === label)[0]
	});
}

async function statusNativeContract(filename) {
	for (const response of [
		{ ok: true, native_pending: true }, { ok: true, native_pending: null },
		{ ok: true }, { ok: true, native_pending: 'false' }, { ok: false }
	]) {
		const h = createStatusHarness(filename, true, true);
		h.api.status = async () => ({ ...response, service: { enabled: true } });
		for (const label of [ '停用并清理', '启用并应用' ])
			await assert.rejects(h.button(label).listeners.click());
		assert.deepStrictEqual(h.events, []);
	}
	const late = createStatusHarness(filename, true, true);
	late.dependencies.uci.save = async () => {
		late.api.status = async () => ({ ok: true, service: { enabled: true }, native_pending: true });
	};
	await assert.rejects(late.button('停用并清理').listeners.click(), /未请求提交/);
	assert.deepStrictEqual(late.events, [ 'status:true', 'uci-set:0' ]);
	const malformed = createStatusHarness(filename, true, true);
	malformed.dependencies.uci.changes = async () => ({ routepolicy: {} });
	await assert.rejects(malformed.button('停用并清理').listeners.click(), /会话/);
	assert.deepStrictEqual(malformed.events, [ 'status:true' ]);
}

async function statusLocalContract(filename) {
	for (const local of [ false, true ]) {
		const h = createStatusHarness(filename, true, true);
		const uci = h.dependencies.uci;
		const api = h.dependencies['routepolicy/api'];
		let configured = local, sample, label = local ? '书房' : '';
		const status = () => ({ ok: true, native_pending: false, service: { enabled: true },
			routing: { route_local_traffic: configured }, traffic: { lan_active: true, local_active: configured } });
		api.status = async () => status();
		api.systemSnapshot = async () => ({ ok: true, system: {}, terminals: { items: [
			{ kind: 'client', mac: '02:00:00:00:AB:CD', name: 'client' }
		] } });
		h.globals.document.visibilityState = 'visible';
		h.globals.window.setTimeout = fn => { sample = fn; return 1; };
		h.globals.window.clearTimeout = () => {};
		h.globals.window.prompt = () => local ? '' : '  电视  ';
		uci.get = () => label ? { '.type': 'device_note', label } : null;
		uci.set = (config, section, option, value) => {
			if (section === 'main') {
				assert.equal(option, 'route_local_traffic');
				configured = value === '1';
			} else {
				assert.deepStrictEqual([ config, section, option ], [ 'routepolicy', 'note_02000000abcd', 'label' ]);
				label = value;
			}
		};
		uci.remove = (config, section) => {
			assert.equal(section, 'note_02000000abcd');
			label = '';
		};
		uci.callApply = async () => 0;
		const page = loadSource(filename, h.dependencies, h.globals);
		page.canWrite = true;
		const root = page.render(status());
		const button = text => findAll(root, n => n.tagName === 'button' && nodeText(n) === text)[0];
		await sample();
		const edit = button(local ? '修改备注' : '添加备注');
		api.status = async () => ({ ...status(), native_pending: true });
		await assert.rejects(edit.listeners.click(), /原生 UCI 暂存/);
		await assert.rejects(button(local ? '关闭本机分流' : '开启本机分流').listeners.click(), /原生 UCI 暂存/);
		assert.equal(label, local ? '书房' : '');
		assert.equal(configured, local);
		assert.deepStrictEqual(h.events, []);
		api.status = async () => status();
		await edit.listeners.click();
		assert.equal(label, local ? '' : '电视');
		const toggle = button(local ? '关闭本机分流' : '开启本机分流');
		uci.changes = async () => ({ network: [ 'pending' ] });
		await assert.rejects(toggle.listeners.click(), /撤销/);
		assert.equal(configured, local);
		uci.changes = async () => ({});
		await toggle.listeners.click();
		assert.equal(configured, !local);
		assert.equal(h.events.filter(e => e === 'uci-confirm').length, 2);
		assert.equal(h.events.filter(e => e === 'runtime:true').length, 1);
		api.apply = async () => { throw new Error('local timeout'); };
		await assert.rejects(toggle.listeners.click(), /local timeout/);
		assert.ok(nodeText(root).includes('运行结果未知') && nodeText(root).includes('本机分流'));
		assert.strictEqual(h.events.filter(e => e === 'uci-confirm').length, 2, 'retry did not recommit');
	}
}

async function statusEnableFailureContract(filename) {
	const expected = '应用前校验失败：默认覆盖域名没有可用条目';
	const harness = createStatusHarness(filename, false, false, () => ({ ok: false, error: expected }));
	const enable = harness.button('启用并应用');
	await enable.listeners.click();
	assert.ok(nodeText(harness.root).includes(expected),
		'enable failure must remain visible with the RoutePolicy lifecycle error');
	assert.strictEqual(harness.reloads.length, 0,
		'failed RoutePolicy lifecycle must not refresh away the error');
}

async function statusOutcomeContract(filename) {
	const h = createStatusHarness(filename, true, true);
	let tick, finishOld;
	h.dependencies['routepolicy/runtime'] = loadSource(
		path.join(path.dirname(filename), '../../routepolicy/runtime.js'),
		{ baseclass: { extend: obj => obj }, poll: { add: fn => { tick = fn; } },
			'routepolicy/api': h.api }, h.globals);
	const same = { ok: true, native_pending: false, service: { enabled: true, applied: true },
		manual_rules: { 'domain-policy': 'same', 'domain-default': 'same', 'ipv4-policy': 'same', 'ipv4-default': 'same' } };
	const page = loadSource(filename, h.dependencies, h.globals);
	const operations = { apply: '重新应用当前配置', update: '更新全部来源', rollback: '回滚上一份清单' };
	for (const native_pending of [ false, true, null ]) {
		const viewer = loadSource(filename, h.dependencies, h.globals);
		viewer.canWrite = false;
		const locked = viewer.render({ ...same, native_pending });
		for (const label of [ ...Object.values(operations), '启用并应用', '停用并清理' ])
			assert.ok(!findAll(locked, n => n.tagName === 'button' && nodeText(n) === label).length);
	}
	page.canWrite = true;
	const root = page.render(same);
	const click = label => findAll(root, n => n.tagName === 'button' && nodeText(n) === label)[0].listeners.click();
	const result = () => findAll(root, n => n.getAttribute('id') === 'routepolicy-operation-result')[0];
	const text = () => nodeText(result());
	const writes = [];
	const detail = 'RPC request timed out &amp; lost';
	h.globals.window.confirm = () => false;
	h.api.apply = async () => writes.push('cancelled');
	await click(operations.apply);
	assert.deepStrictEqual(writes, []);
	h.globals.window.confirm = () => true;
	for (const [ method, label ] of Object.entries(operations)) {
		h.api.status = () => new Promise(resolve => { finishOld = resolve; });
		const old = tick();
		let finishWrite;
		h.api[method] = () => new Promise((resolve, reject) => { writes.push(method); finishWrite = reject; });
		const action = click(label);
		h.api.status = async () => same;
		finishWrite(new Error(detail));
		await assert.rejects(action, /timed out/);
		finishOld({ ok: true, native_pending: false, service: { enabled: false } });
		await old;
		assert.ok(nodeText(root).includes('四份已保存') && !nodeText(root).includes('暂停对照'));
		assert.ok(text().includes('结果未知') && text().includes(label) && text().includes(detail), text());
		assert.ok(text().includes('刷新状态') && text().includes('流量与集合'));
		assert.ok(!/操作成功|操作失败/.test(text()) && !findAll(result(), n => n.html?.includes(detail)).length);
		const unknown = text();
		h.api.status = async () => { throw new Error('offline'); };
		await tick();
		assert.ok(nodeText(root).includes('运行状态未知'));
		h.api.status = async () => same;
		await click('刷新状态');
		assert.strictEqual(text(), unknown, 'the overview cannot settle an individual write');
	}
	assert.deepStrictEqual(writes, [ 'apply', 'update', 'rollback' ]);
	assert.strictEqual(h.reloads.length, 0);
	for (const reply of [ null, {}, { ok: 1 }, { ok: 'false', error: detail }, { ok: false, error: detail }, { ok: true, message: 'synced' } ]) {
		h.api.apply = async () => reply;
		await click(operations.apply);
		if (reply?.ok === true)
			assert.ok(text().includes('操作成功') && text().includes('synced') && !text().includes('未知'));
		else if (reply?.ok === false)
			assert.ok(text().includes('操作失败') && text().includes(detail));
		else
			assert.ok(text().includes('结果未知') && !/操作成功|操作失败/.test(text()));
	}
	assert.deepStrictEqual(h.notifications.map(n => n.level).filter(level => level === 'info'), [ 'info' ]);
}

async function statusReadRecoveryContract(filename) {
	const h = createStatusHarness(filename, true, true, () => Promise.reject(new Error('运行请求超时')));
	h.dependencies['routepolicy/runtime'] = loadSource(
		path.join(path.dirname(filename), '../../routepolicy/runtime.js'),
		{ baseclass: { extend: obj => obj }, poll: { add() {} }, 'routepolicy/api': h.api }, h.globals);
	const page = loadSource(filename, h.dependencies, h.globals);
	page.canWrite = true;
	const root = page.render({ ok: false, message: '首次读取失败' });
	const click = label => findAll(root, n => n.tagName === 'button' && nodeText(n) === label)[0].listeners.click();
	const enable = findAll(root, n => n.tagName === 'button' && nodeText(n) === '启用并应用')[0];
	assert.ok(nodeText(root).includes('首次读取失败'));
	assert.strictEqual(enable.disabled, true);
	const valid = h.api.status;
	for (const pending of [ true, null, undefined ]) {
		h.api.status = async () => ({ ok: true, native_pending: pending, service: { enabled: true } });
		await click('刷新状态');
		assert.strictEqual(enable.disabled, true);
		await click('启用并应用');
		assert.deepStrictEqual(h.events, []);
	}
	h.api.status = valid;
	await click('刷新状态');
	assert.strictEqual(enable.disabled, false);
	assert.ok(!nodeText(root).includes('首次读取失败'));
	await assert.rejects(click('重新应用当前配置'), /运行请求超时/);
	const read = h.api.status;
	h.api.status = async () => ({ ok: false, error: '刷新读取失败' });
	await click('刷新状态');
	assert.ok(nodeText(root).includes('刷新读取失败') && !nodeText(root).includes('操作失败'));
	h.api.status = read;
	await click('刷新状态');
	assert.ok(!nodeText(root).includes('刷新读取失败'));
	assert.ok(nodeText(root).includes('运行结果未知') && nodeText(root).includes('运行请求超时'));
	assert.strictEqual(h.events.filter(e => e.startsWith('runtime:')).length, 1);
}

async function statusNoticeContract(filename) {
	const h = createStatusHarness(filename, true, true);
	const banners = new Set([ '其他页面' ]);
	h.dependencies.ui.addNotification = (title, content) => {
		const text = nodeText(content);
		banners.add(text);
		return { remove() { banners.delete(text); } };
	};
	h.api.notice = loadSource(path.join(path.dirname(filename), '../../routepolicy/api.js'),
		{ baseclass: { extend: o => o }, request: {}, rpc: { declare: () => () => {} } }, h.globals).notice;
	h.dependencies['routepolicy/runtime'] = loadSource(
		path.join(path.dirname(filename), '../../routepolicy/runtime.js'),
		{ baseclass: { extend: obj => obj }, poll: { add() {} }, 'routepolicy/api': h.api }, h.globals);
	const page = loadSource(filename, h.dependencies, h.globals);
	page.canWrite = true;
	const root = page.render({ ok: true, native_pending: false, service: { enabled: true } });
	const click = label => findAll(root, n => n.tagName === 'button' && nodeText(n) === label)[0].listeners.click();
	let writes = 0;
	h.api.rollback = async () => {
		if (++writes === 1) return { ok: true, message: '已回滚上一份清单' };
		throw new Error('XHR request timed out');
	};
	await click('回滚上一份清单');
	await click('刷新状态');
	h.globals.window.confirm = () => false;
	await click('重新应用当前配置');
	assert.ok(banners.has('已回滚上一份清单'), 'refresh and cancellation must preserve the latest result');
	h.globals.window.confirm = () => true;
	await assert.rejects(click('回滚上一份清单'), /timed out/);
	await click('刷新状态');
	assert.deepStrictEqual([ ...banners ], [ '其他页面' ]);
	assert.ok(nodeText(root).includes('运行结果未知') && !nodeText(root).includes('操作成功'));
	assert.strictEqual(writes, 2);
}

async function statusRpcFailureContract(filename) {
	// LuCI 25.12 L.raise() appends the stack to .message. Only an explicit
	// refusal for this request is conclusive. Transport errors share its name.
	const cases = [
		[ 'error -32002: Access denied', true ],
		[ 'ubus code 6: Permission denied', true ],
		[ 'ubus code 5: No data received', false, null, true ],
		[ 'error -32003: ubus request timed out', false ],
		[ 'ubus code 7: Request timeout', false ],
		[ 'ubus code 10: Connection lost', false ],
		[ 'HTTP error 504: Gateway timeout', false ],
		[ 'error -32002: unrelated call', false, 'other/apply' ]
	];
	const failure = (call, reason) => Object.assign(
		new Error('RPC call to ' + call + ' failed with ' + reason + '\n  at LuCI.rpc'), { name: 'RPCError' });
	for (const [ reason, denied, other, uciDenied = denied ] of cases) {
		for (const [ method, label ] of [ [ 'apply', '重新应用当前配置' ], [ 'update', '更新全部来源' ],
			[ 'rollback', '回滚上一份清单' ], [ 'apply', '停用并清理' ] ]) {
			const h = createStatusHarness(filename, true, true);
			const error = failure(other || 'routepolicy/' + method, reason);
			let requests = 0;
			h.api[method] = async () => { requests++; throw error; };
			await assert.rejects(h.button(label).listeners.click(), e => e === error);
			const text = nodeText(h.root);
			assert.strictEqual(text.includes('操作失败'), denied, label + reason);
			assert.strictEqual(text.includes('运行结果未知'), !denied);
			assert.ok(text.includes(reason));
			if (label === '停用并清理') assert.ok(text.includes('开关已提交'));
			assert.strictEqual(requests, 1);
			assert.strictEqual(h.reloads.length, 0);
		}
		for (const method of [ 'apply', 'confirm' ]) {
			const h = createStatusHarness(filename, false, false);
			const error = failure(other || 'uci/' + method, reason);
			h.dependencies.uci[method === 'apply' ? 'callApply' : 'callConfirm'] = async () => { throw error; };
			await assert.rejects(h.button('启用并应用').listeners.click(), e => e === error);
			const text = nodeText(h.root);
			assert.strictEqual(text.includes('操作失败'), uciDenied, method + reason);
			assert.strictEqual(text.includes('开关提交结果未知'), !uciDenied);
			assert.ok(text.includes(reason) && text.includes('尚未发送运行同步'));
			await assert.rejects(h.button('启用并应用').listeners.click(), /回滚/);
			assert.ok(!h.events.some(e => e.startsWith('runtime:')));
		}
	}
}

async function statusWriteOrderContract(filename) {
	let finish;
	const h = createStatusHarness(filename, false, false);
	h.api.update = () => new Promise(resolve => { finish = resolve; });
	h.api.rollback = async () => { throw new Error('concurrent rollback'); };
	const update = h.button('更新全部来源').listeners.click();
	await h.button('回滚上一份清单').listeners.click();
	await h.button('启用并应用').listeners.click();
	assert.deepStrictEqual(h.events, []);
	finish({ ok: false, error: 'source failed' });
	await update;
	assert.ok(nodeText(h.root).includes('source failed'));
	await h.button('启用并应用').listeners.click();
	assert.strictEqual(h.reloads.length, 1);
	const bad = createStatusHarness(filename, false, true, () => ({ ok: 'false', error: 'incomplete reply' }));
	await bad.button('启用并应用').listeners.click();
	assert.ok(nodeText(bad.root).includes('结果未知') && nodeText(bad.root).includes('incomplete reply'));
	assert.ok(!bad.events.includes('uci-confirm'));
	assert.strictEqual(bad.reloads.length, 0);
}

async function statusToggleOverviewContract(filename) {
	for (const enabled of [ false, true ]) {
		for (const lost of [ false, true ]) {
			const error = lost ? '应用响应丢失' : '同步失败';
			const h = createStatusHarness(filename, enabled, enabled, () =>
				lost ? Promise.reject(new Error(error)) : { ok: false, error });
			let tick, release;
			h.dependencies['routepolicy/runtime'] = loadSource(
				path.join(path.dirname(filename), '../../routepolicy/runtime.js'),
				{ baseclass: { extend: obj => obj }, poll: { add: fn => { tick = fn; } },
					'routepolicy/api': h.api }, h.globals);
			const old = { ok: true, native_pending: false, service: { enabled, applied: enabled },
				manual_rules: { 'domain-policy': 'same', 'domain-default': 'same', 'ipv4-policy': 'same', 'ipv4-default': 'same' } };
			const page = loadSource(filename, h.dependencies, h.globals);
			page.canWrite = true;
			const root = page.render(old);
			const read = h.api.status;
			h.api.status = () => new Promise(resolve => { release = resolve; });
			const pending = tick();
			h.api.status = read;
			const action = enabled ? '停用并清理' : '启用并应用';
			const click = findAll(root, n => n.tagName === 'button' && nodeText(n) === action)[0].listeners.click();
			if (lost) await assert.rejects(click, /响应丢失/);
			else await click;
			release(old);
			await pending;
			assert.ok(nodeText(root).includes(error));
			assert.ok(nodeText(root).includes('开关已提交'));
			assert.ok(nodeText(root).includes(lost ? '运行结果未知' : '操作失败'));
			if (lost) assert.ok(!nodeText(root).includes('操作失败'));
			assert.strictEqual(h.reloads.length, 0);
			assert.ok(nodeText(root).includes(enabled ? '开关已关闭，暂停对照' : '人工规则对照未知'), action + ': ' + error);
			assert.ok(!nodeText(root).includes(enabled ? '四份已保存' : '开关已关闭，暂停对照'));
			assert.strictEqual(h.events.filter(e => e.startsWith('runtime:')).length, 1);
		}
	}
}

async function statusStalePageContract(filename) {
	const stale = createStatusHarness(filename, false, true);
	await stale.button('停用并清理').listeners.click();
	assert.deepStrictEqual(stale.events, [ 'status:true', 'uci-set:0', 'uci-save', 'status:true', 'uci-apply',
		'uci-confirm', 'status:false', 'runtime:false' ],
		'a stale disabled page must explicitly turn off a currently enabled service before cleaning up');
	assert.strictEqual(stale.reloads.length, 1);
}

async function statusFailedApplyRetryContract(filename) {
	for (const initiallyEnabled of [ true, false ]) {
		let attempts = 0;
		const retry = createStatusHarness(filename, initiallyEnabled, initiallyEnabled, () => ({ ok: ++attempts > 1 }));
		const enable = retry.button('启用并应用');
		assert.strictEqual(enable.getAttribute('disabled'), null, 'failed apply must allow retry');
		await enable.listeners.click();
		await enable.listeners.click();
		const firstCommit = initiallyEnabled ? [] : [ 'uci-set:1', 'uci-save', 'status:false', 'uci-apply', 'uci-confirm' ];
		assert.deepStrictEqual(retry.events, [ 'status:' + initiallyEnabled, ...firstCommit,
			'status:true', 'runtime:true', 'status:true', 'status:true', 'runtime:true' ],
			'runtime retries must not apply an empty UCI delta');
		assert.strictEqual(retry.reloads.length, 1);
	}
}

async function statusPendingConfirmationContract(filename) {
	const harness = createStatusHarness(filename, false, false);
	const uci = harness.dependencies.uci;
	const confirm = uci.callConfirm;
	let startConfirm;
	const confirming = new Promise(resolve => { startConfirm = resolve; });
	let finishConfirm;
	uci.callConfirm = function() {
		confirm();
		startConfirm();
		return new Promise(resolve => { finishConfirm = resolve; });
	};
	const pending = harness.button('启用并应用').listeners.click();
	await Promise.race([ confirming, pending.then(() => { throw new Error('operation completed before UCI confirm'); }) ]);
	const disable = harness.button('停用并清理');
	assert.strictEqual(disable.disabled, true);
	await disable.listeners.click();
	assert.deepStrictEqual(harness.events, [ 'status:false', 'uci-set:1', 'uci-save', 'status:false', 'uci-apply', 'uci-confirm' ]);
	assert.strictEqual(harness.reloads.length, 0);
	finishConfirm(0);
	await pending;
	assert.deepStrictEqual(harness.events.slice(-2), [ 'status:true', 'runtime:true' ]);
	assert.strictEqual(harness.reloads.length, 1);
	assert.strictEqual(disable.disabled, false);
	// While this tab is waiting for its status reply, a different tab begins apply.
	const waiting = createStatusHarness(filename, true, true);
	let finishStatus;
	waiting.api.status = () => new Promise(resolve => { finishStatus = resolve; });
	const retry = waiting.button('启用并应用').listeners.click();
	waiting.globals.window.localStorage.setItem('routepolicy.uci-confirm-until', String(Date.now() + 10000));
	finishStatus({ ok: true, native_pending: false, service: { enabled: true } });
	await assert.rejects(retry, /回滚/);
	assert.ok(!waiting.events.some(event => event.startsWith('runtime:')));
}

async function statusFailedConfirmationContract(filename) {
	const harness = createStatusHarness(filename, false, false);
	harness.dependencies.uci.callConfirm = () => Promise.reject(new Error('确认 RPC 失败'));
	const enable = harness.button('启用并应用');
	await assert.rejects(enable.listeners.click(), /确认 RPC 失败/);
	assert.ok(nodeText(harness.root).includes('确认 RPC 失败'));
	assert.ok(nodeText(harness.root).includes('开关提交结果未知') && nodeText(harness.root).includes('尚未发送运行同步'));
	assert.ok(!nodeText(harness.root).includes('操作失败'));
	for (const confirm of [ false, true ]) {
		const refused = createStatusHarness(filename, false, false);
		refused.dependencies.uci[confirm ? 'callConfirm' : 'callApply'] = async () => 5;
		await assert.rejects(refused.button('启用并应用').listeners.click(), /提交失败/);
		const text = nodeText(refused.root);
		assert.ok(text.includes('操作失败') && text.includes('尚未发送运行同步') && !text.includes('开关提交结果未知'));
		assert.ok(!refused.events.some(e => e.startsWith('runtime:')));
	}
	const dropped = createStatusHarness(filename, false, false);
	dropped.dependencies.uci.callApply = async () => { throw new Error('UCI timeout'); };
	await assert.rejects(dropped.button('启用并应用').listeners.click(), /UCI timeout/);
	assert.ok(nodeText(dropped.root).includes('开关提交结果未知') && nodeText(dropped.root).includes('等待'));
	assert.ok(!dropped.events.includes('uci-confirm') && !dropped.events.some(e => e.startsWith('runtime:')));
	await assert.rejects(enable.listeners.click(), /回滚/);
	assert.ok(!harness.events.some(event => event.startsWith('runtime:')),
		'failed confirmation and a click during rollback must not sync runtime');
	assert.strictEqual(harness.reloads.length, 0);
	const reopened = createStatusHarness(filename, true, true);
	reopened.globals.window.localStorage = harness.globals.window.localStorage;
	await assert.rejects(reopened.button('启用并应用').listeners.click(), /回滚/);
	assert.strictEqual(reopened.reloads.length, 0);
	assert.ok(!reopened.events.some(event => event.startsWith('runtime:')));
	reopened.globals.window.localStorage.setItem('routepolicy.uci-confirm-until', String(Date.now() - 1));
	await reopened.button('启用并应用').listeners.click();
	assert.strictEqual(reopened.reloads.length, 1);
}

async function statusChangedAfterCommitContract(filename) {
	const harness = createStatusHarness(filename, false, false);
	const status = harness.api.status;
	let reads = 0;
	harness.api.status = () => ++reads <= 2 ? status() : Promise.resolve({ ok: true, native_pending: false, service: { enabled: false } });
	await assert.rejects(harness.button('启用并应用').listeners.click(), /开关.*变化/);
	assert.ok(harness.events.includes('uci-confirm'));
	assert.ok(!harness.events.some(event => event.startsWith('runtime:')));
	assert.strictEqual(harness.reloads.length, 0);
}

async function manualRuleFeedbackContract(filename) {
	const harness = createViewHarness({ api: {
		readUserList: function() { return Promise.resolve({ ok: true, content: '' }); },
		writeUserList: function() {
			return Promise.resolve({ ok: true, message: '人工规则已保存；启用时需重新应用配置后进入运行态', valid_count: 1, duplicate_count: 0, invalid_count: 0, invalid: [] });
		}
	} });
	const page = loadSource(filename, harness.dependencies, harness.globals);
	const root = page.render();
	await Promise.resolve();
	const pageText = nodeText(root);
	assert.ok(pageText.includes('保存后如何生效'), 'manual rule page must label the post-save activation guidance');
	for (const expected of [ '不会立即改变运行态', '运行状态', '验证候选配置', '重新应用当前配置' ])
		assert.ok(pageText.includes(expected), 'manual rule activation guidance must explain: ' + expected);
	const textarea = findAll(root, function(node) { return node.tagName === 'textarea'; })[0];
	textarea.value = 'example.com\n';
	const save = findAll(root, function(node) { return node.tagName === 'button' && nodeText(node) === '校验并保存'; })[0];
	assert.ok(save && save.listeners.click, 'manual rule save action must be rendered');
	await Promise.resolve(save.listeners.click());
	await new Promise(function(resolve) { setTimeout(resolve, 0); });
	assert.ok(nodeText(root).includes('人工规则已保存；启用时需重新应用配置后进入运行态'),
		'manual rule save result must remain visible in the page and explain when it takes effect');
}

async function manualRuleSnapshotContract(filename) {
	const statuses = [];
	let saveDone, tick;
	const harness = createViewHarness({ api: {
		readUserList: async () => ({ ok: true, content: '' }),
		writeUserList: () => new Promise(resolve => { saveDone = resolve; }),
		status: () => new Promise(resolve => statuses.push(resolve))
	} });
	harness.dependencies['routepolicy/runtime'] = loadSource(
		path.join(path.dirname(filename), '../../routepolicy/runtime.js'),
		{ baseclass: { extend: obj => obj }, poll: { add: fn => { tick = fn; } },
			'routepolicy/api': harness.dependencies['routepolicy/api'] }, harness.globals);
	const root = loadSource(filename, harness.dependencies, harness.globals).render();
	const flush = () => new Promise(resolve => setImmediate(resolve));
	const reply = value => ({ ok: true, native_pending: false, service: { enabled: true, applied: true },
		manual_rules: { 'domain-policy': value, 'domain-default': 'same', 'ipv4-policy': 'same', 'ipv4-default': 'same' } });
	await flush();
	const area = findAll(root, n => n.tagName === 'textarea')[0];
	const save = findAll(root, n => n.getAttribute('data-action') === 'save-rules')[0];
	area.value = 'before.example\n';
	const saving = save.listeners.click();
	assert.equal(statuses.length, 1);
	saveDone({ ok: true, valid_count: 1 });
	await saving;
	area.value = 'unsaved.example\n';
	area.listeners.input();
	statuses.shift()(reply('same')); // overview started before the successful save
	await flush();
	assert.doesNotMatch(nodeText(root), /与上次应用时一致/);
	assert.equal(statuses.length, 1);
	statuses.shift()(reply('changed'));
	await flush();
	assert.match(nodeText(root), /与上次应用时不同.*策略域名/);
	assert.equal(area.value, 'unsaved.example\n');
	const next = tick();
	statuses.shift()(null);
	await next;
	assert.match(nodeText(root), /人工规则对照未知/);
	assert.doesNotMatch(nodeText(root), /与上次应用时不同/);
	assert.deepStrictEqual(harness.reloads, []);
}

async function manualRuleReservedIpv4Contract(filename) {
	let writes = 0;
	const harness = createViewHarness({ api: {
		readUserList: function() { return Promise.resolve({ ok: true, content: '' }); },
		writeUserList: function() {
			writes++;
			return Promise.resolve({ ok: false, message: '核心校验或原子写入人工规则失败', invalid: [] });
		}
	} });
	const page = loadSource(filename, harness.dependencies, harness.globals);
	const root = page.render();
	const select = findAll(root, function(node) { return node.tagName === 'select'; })[0];
	select.value = 'ipv4-policy';
	await select.listeners.change();

	const textarea = findAll(root, function(node) { return node.tagName === 'textarea'; })[0];
	textarea.value = '192.168.1.1\n';
	const check = findAll(root, function(node) { return node.tagName === 'button' && nodeText(node) === '校验此列表'; })[0];
	check.listeners.click();
	assert.ok(nodeText(root).includes('非法 1 条'),
		'manual rule validation must reject IPv4 ranges that the core refuses to save');

	const save = findAll(root, function(node) { return node.tagName === 'button' && nodeText(node) === '校验并保存'; })[0];
	await Promise.resolve(save.listeners.click());
	assert.strictEqual(writes, 0, 'locally rejected IPv4 ranges must not be sent as a doomed save request');
}

async function manualRuleDomainLengthContract(filename) {
	let writes = 0;
	const harness = createViewHarness({ api: {
		readUserList: function() { return Promise.resolve({ ok: true, content: '' }); },
		writeUserList: function() {
			writes++;
			return Promise.resolve({ ok: false, message: '核心校验或原子写入人工规则失败', invalid: [] });
		}
	} });
	const page = loadSource(filename, harness.dependencies, harness.globals);
	const root = page.render();
	await Promise.resolve();
	const textarea = findAll(root, function(node) { return node.tagName === 'textarea'; })[0];
	const labels = [ 'a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(63) ];
	textarea.value = labels.join('.') + '\n';

	const check = findAll(root, function(node) { return node.tagName === 'button' && nodeText(node) === '校验此列表'; })[0];
	check.listeners.click();
	assert.ok(nodeText(root).includes('非法 1 条'),
		'manual rule validation must reject domains longer than the core 253-character limit');

	const save = findAll(root, function(node) { return node.tagName === 'button' && nodeText(node) === '校验并保存'; })[0];
	await Promise.resolve(save.listeners.click());
	assert.strictEqual(writes, 0, 'overlong domains must not be sent as a doomed save request');
}

async function manualRuleReadbackContract(filename) {
	for (const [ list, draft, stored ] of [
		[ 'ipv4-default', '9.9.9.9/32\n# test\n8.8.8.8/24\n8.8.8.0/24\n', '8.8.8.0/24\n9.9.9.9' ],
		[ 'domain-policy', 'Z.example\na.example\nA.example\n', 'a.example\nz.example\n' ]
	]) {
		let writes = 0;
		const harness = createViewHarness({ api: {
			readUserList: async () => ({ ok: true, content: writes ? stored : '' }),
			writeUserList: async () => { writes++; return {}; }
		} });
		const root = loadSource(filename, harness.dependencies, harness.globals).render();
		await Promise.resolve();
		const select = findAll(root, node => node.tagName === 'select')[0];
		select.value = list;
		await select.listeners.change();
		const text = findAll(root, node => node.tagName === 'textarea')[0];
		const action = name => findAll(root, node => node.getAttribute('data-action') === name)[0];
		text.value = draft;
		text.listeners.input();
		await action('save-rules').listeners.click();
		assert.ok(nodeText(root).includes('保存结果未知'));
		await action('verify-rules').listeners.click();
		assert.ok(nodeText(root).includes('与本次提交一致'), 'match the canonical list produced by the core: ' + list);
		assert.strictEqual(writes, 1);
		assert.strictEqual(text.value, draft);
	}
}

async function manualRuleConflictContract(filename) {
	const writes = [];
	let stored = 'base.example', fail = false;
	const harness = createViewHarness({ api: {
		readUserList: async () => fail ? { ok: false } : { ok: true, content: stored },
		writeUserList: async args => {
			writes.push(args);
			if (args.original !== stored) return { ok: false, conflict: true };
			stored = 'a.example\nz.example';
			return { ok: true };
		}
	} });
	const root = loadSource(filename, harness.dependencies, harness.globals).render();
	await new Promise(resolve => setImmediate(resolve));
	const text = findAll(root, n => n.tagName === 'textarea')[0];
	const action = id => findAll(root, n => n.getAttribute('data-action') === id)[0];
	const save = action('save-rules');
	const edit = value => { text.value = value; text.listeners.input(); };
	const draft = 'Z.example\na.example\nA.example\n';
	stored = 'first.example';
	edit(draft);
	await save.listeners.click();
	assert.ok(save.disabled && !text.disabled && nodeText(root).includes('未覆盖'));
	await save.listeners.click();
	assert.strictEqual(writes.length, 1);
	assert.strictEqual(text.value, draft);
	fail = true;
	await action('compare-rules').listeners.click();
	assert.ok(nodeText(root).includes('无法读取') && !action('keep-rule-draft'));
	fail = false;
	await action('compare-rules').listeners.click();
	const comparison = findAll(root, n => n.tagName === 'textarea' && n.readOnly)[0];
	assert.ok(comparison && comparison.value === stored && save.disabled);
	const changes = () => nodeText(findAll(root, n => n.getAttribute('data-role') === 'device-changes')[0]);
	assert.match(changes(), /新增 1 行.*first\.example.*移除 1 行.*base\.example/s);
	assert.ok(!changes().includes('Z.example'), 'do not count the local draft as a change on the device');
	stored = 'base.example\r\nbase.example\n\n';
	await action('compare-rules').listeners.click();
	assert.match(changes(), /非空行内容相同/);
	stored = 'base.example\nfirst.example\n# ' + 'x'.repeat(4096) + '\nsecond.example\nlast.example';
	await action('compare-rules').listeners.click();
	assert.match(changes(), /新增 4 行.*first\.example.*长行.*second\.example/s);
	assert.ok(!changes().includes('last.example') && !changes().includes('x'.repeat(256)));
	assert.strictEqual(findAll(root, n => n.tagName === 'textarea' && n.readOnly)[0].value, stored);
	stored = 'first.example';
	await action('compare-rules').listeners.click();
	assert.ok(!changes().includes('second.example') && save.disabled);
	harness.globals.window.confirm = () => false;
	await action('use-saved-rules').listeners.click();
	assert.strictEqual(text.value, draft);
	assert.ok(save.disabled);
	await action('keep-rule-draft').listeners.click();
	assert.strictEqual(text.value, draft);
	assert.ok(!save.disabled);
	assert.strictEqual(changes(), '');
	assert.strictEqual(writes.length, 1, 'review must never resubmit a draft');
	stored = 'another-writer.example';
	await save.listeners.click();
	assert.strictEqual(writes[1].original, 'first.example');
	assert.ok(save.disabled, 'a second conflict must be checked again');
	await action('compare-rules').listeners.click();
	harness.globals.window.confirm = () => true;
	await action('use-saved-rules').listeners.click();
	assert.strictEqual(text.value, stored);
	assert.strictEqual(writes.length, 2);
	edit(draft);
	await save.listeners.click();
	assert.strictEqual(writes[2].original, 'another-writer.example');
	edit('more.example');
	await save.listeners.click();
	assert.strictEqual(writes[3].original, 'a.example\nz.example', 'next edit starts with normalized content');
	assert.strictEqual(writes[3].draft, 'more.example');
	assert.ok(!save.disabled);
}

async function manualRuleOrderingContract(filename) {
	let finishA, finishB, failWrite;
	const reads = [];
	const writes = [];
	const responses = [
		() => Promise.reject(new Error('初次读取断开')),
		() => new Promise(resolve => { finishA = resolve; }),
		() => new Promise(resolve => { finishB = resolve; }),
		() => ({ ok: true, content: '8.8.8.8\n' }),
		() => ({ ok: false, content: 'old.example', error: '列表不可读' }),
		() => ({ content: 'missing-ok.example' }),
		() => ({ ok: true }),
		() => ({ ok: true, content: 42 }),
		() => Promise.reject(new Error('重试断开')),
		() => ({ ok: true, content: '' })
	];
	const harness = createViewHarness({ api: {
		readUserList: request => { reads.push(request.list); return responses.shift()(); },
		writeUserList: request => {
			writes.push(request);
			return writes.length === 1
				? new Promise((resolve, reject) => { failWrite = reject; })
				: Promise.resolve({ ok: true });
		}
	} });
	harness.globals.window.confirm = () => false;
	const root = loadSource(filename, harness.dependencies, harness.globals).render();
	const control = tag => findAll(root, node => node.tagName === tag)[0];
	const action = name => findAll(root, node => node.getAttribute('data-action') === name)[0];
	const select = control('select');
	const text = control('textarea');
	const check = findAll(root, node => nodeText(node) === '校验此列表')[0];
	const save = action('save-rules');
	const change = async kind => { select.value = kind; await select.listeners.change(); };
	const edit = value => { text.value = value; text.listeners.input(); };
	const retry = () => action('retry-rules').listeners.click();
	assert.ok(text.disabled && check.disabled && save.disabled);
	await Promise.resolve();
	assert.ok(nodeText(root).includes('初次读取断开'));
	const pendingA = retry();
	const pendingB = change('domain-default');
	assert.ok(text.disabled && check.disabled && save.disabled && !select.disabled);
	await save.listeners.click();
	assert.deepStrictEqual(writes, []);
	await change('ipv4-policy');
	finishB({ ok: false, error: '过期 B 失败' });
	await pendingB;
	finishA({ ok: true, content: 'stale-a.example' });
	await pendingA;
	assert.deepStrictEqual(reads, [ 'domain-policy', 'domain-policy', 'domain-default', 'ipv4-policy' ]);
	assert.strictEqual(select.value, 'ipv4-policy');
	assert.strictEqual(text.value, '8.8.8.8\n');
	assert.ok(findAll(root, node => node.tagName === 'h3').some(node => nodeText(node) === '策略 IPv4/CIDR'));
	assert.ok(!nodeText(root).includes('过期 B 失败'));
	edit('valid-domain.example');
	check.listeners.click();
	assert.ok(nodeText(root).includes('非法 1 条'));
	await save.listeners.click();
	assert.deepStrictEqual(writes, []);
	edit('1.1.1.0/24');
	const pendingWrite = save.listeners.click();
	assert.ok(select.disabled && text.disabled && check.disabled && save.disabled);
	await save.listeners.click();
	await change('ipv4-default');
	assert.strictEqual(select.value, 'ipv4-policy');
	assert.strictEqual(reads.length, 4);
	assert.deepStrictEqual(writes, [ { list: 'ipv4-policy', original: '8.8.8.8\n', draft: '1.1.1.0/24' } ]);
	failWrite(new Error('写入断开'));
	await pendingWrite;
	assert.ok(nodeText(root).includes('写入断开'));
	assert.ok(nodeText(root).includes('保存结果未知'));
	assert.ok(!nodeText(root).includes('人工规则保存失败') && !nodeText(root).includes('有效 0 条'));
	for (const [ reply, message ] of [
		[ { ok: false }, '无法核对' ],
		[ { ok: true, content: '8.8.8.8\n' }, '与本次提交不同' ],
		[ { ok: true, content: '1.1.1.0/24\n' }, '与本次提交一致' ]
	]) {
		responses.unshift(() => reply);
		await action('verify-rules').listeners.click();
		assert.ok(nodeText(root).includes(message));
		assert.strictEqual(text.value, '1.1.1.0/24');
		assert.strictEqual(writes.length, 1);
	}
	assert.strictEqual(text.value, '1.1.1.0/24');
	await change('ipv4-default');
	assert.strictEqual(select.value, 'ipv4-policy');
	assert.strictEqual(text.value, '1.1.1.0/24');
	assert.strictEqual(reads.length, 7);
	harness.globals.window.confirm = () => true;
	await change('ipv4-default');
	for (const reason of [ '列表不可读', '未收到规则内容', '未收到规则内容', '未收到规则内容', '重试断开' ]) {
		assert.ok(nodeText(root).includes(reason));
		assert.ok(text.disabled && check.disabled && save.disabled);
		assert.strictEqual(text.value, '');
		await save.listeners.click();
		assert.strictEqual(writes.length, 1);
		await retry();
	}
	assert.ok(!text.disabled && !check.disabled && !save.disabled);
	await save.listeners.click();
	assert.strictEqual(writes.length, 1, 'a successfully loaded empty list still needs an edit before an empty write');
	edit('1.1.1.1');
	edit('');
	await save.listeners.click();
	assert.deepStrictEqual(writes[1], { list: 'ipv4-default', original: '', draft: '' });
}

function noPhantomFormFooterContract(filename) {
	const harness = createViewHarness();
	const page = loadSource(filename, harness.dependencies, harness.globals);
	assert.strictEqual(page.handleSave, null, path.basename(filename) + ' must not render a form Save footer');
	assert.strictEqual(page.handleSaveApply, null, path.basename(filename) + ' must not render a form Save & Apply footer');
	assert.strictEqual(page.handleReset, null, path.basename(filename) + ' must not render a form Reset footer');
}

async function main() {
	const repo = path.resolve(__dirname, '../..');
	const viewDir = path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy');
	const menu = JSON.parse(fs.readFileSync(path.join(
		repo,
		'luci-app-routepolicy/root/usr/share/luci/menu.d/luci-app-routepolicy.json'
	), 'utf8'));
	const settingsView = menu['admin/services/routepolicy/settings'].action.path.split('/').pop() + '.js';
	const statusView = menu['admin/services/routepolicy/status'].action.path.split('/').pop() + '.js';
	const checks = [
		[ 'RPC error visibility', function() { return loadApi(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/api.js')); } ],
		[ 'settings Save & Apply', function() { return formApplyContract(path.join(viewDir, settingsView)); } ],
		[ 'sources Save & Apply', function() { return formApplyContract(path.join(viewDir, 'sources.js')); } ],
		[ 'source names and migration', function() { return sourceSaveContract(path.join(viewDir, 'sources.js')); } ],
		[ 'source submission lock', function() { return sourceSubmitContract(path.join(viewDir, 'sources.js')); } ],
		[ 'source save retries after a failed read', function() { return sourceSaveReadRetryContract(path.join(viewDir, 'sources.js')); } ],
		[ 'status failed apply retry', function() { return statusFailedApplyRetryContract(path.join(viewDir, statusView)); } ],
		[ 'status native pending changes', () => statusNativeContract(path.join(viewDir, statusView)) ],
		[ 'status controls', function() { return statusContract(path.join(viewDir, statusView)); } ],
		[ 'status local routing and notes', () => statusLocalContract(path.join(viewDir, statusView)) ],
		[ 'status enable failure feedback', function() { return statusEnableFailureContract(path.join(viewDir, statusView)); } ],
		[ 'status overview after failed toggle', () => statusToggleOverviewContract(path.join(viewDir, statusView)) ],
		[ 'status operation outcomes', () => statusOutcomeContract(path.join(viewDir, statusView)) ],
		[ 'LuCI RPC refusals vs transport loss', () => statusRpcFailureContract(path.join(viewDir, statusView)) ],
		[ 'only the current status action keeps its notification', () => statusNoticeContract(path.join(viewDir, statusView)) ],
		[ 'a recovered status read leaves only the current operation result', () => statusReadRecoveryContract(path.join(viewDir, statusView)) ],
		[ 'status write ordering and malformed toggle reply', () => statusWriteOrderContract(path.join(viewDir, statusView)) ],
		[ 'status stale page action', function() { return statusStalePageContract(path.join(viewDir, statusView)); } ],
		[ 'status delayed UCI confirmation', function() { return statusPendingConfirmationContract(path.join(viewDir, statusView)); } ],
		[ 'status failed UCI confirmation', function() { return statusFailedConfirmationContract(path.join(viewDir, statusView)); } ],
		[ 'status post-commit conflict', function() { return statusChangedAfterCommitContract(path.join(viewDir, statusView)); } ],
		[ 'manual rule feedback', function() { return manualRuleFeedbackContract(path.join(viewDir, 'rules.js')); } ],
		[ 'manual rule comparison after save', () => manualRuleSnapshotContract(path.join(viewDir, 'rules.js')) ],
		[ 'manual rule reserved IPv4', function() { return manualRuleReservedIpv4Contract(path.join(viewDir, 'rules.js')); } ],
		[ 'manual rule domain length', function() { return manualRuleDomainLengthContract(path.join(viewDir, 'rules.js')); } ],
		[ 'manual rule readback', () => manualRuleReadbackContract(path.join(viewDir, 'rules.js')) ],
		[ 'manual rule conflicts', () => manualRuleConflictContract(path.join(viewDir, 'rules.js')) ],
		[ 'manual rule ordering and recovery', function() { return manualRuleOrderingContract(path.join(viewDir, 'rules.js')); } ],
		[ 'status phantom footer', function() { return noPhantomFormFooterContract(path.join(viewDir, statusView)); } ],
		[ 'observability phantom footer', function() { return noPhantomFormFooterContract(path.join(viewDir, 'observability.js')); } ],
		[ 'rules phantom footer', function() { return noPhantomFormFooterContract(path.join(viewDir, 'rules.js')); } ],
		[ 'diagnostics phantom footer', function() { return noPhantomFormFooterContract(path.join(viewDir, 'diagnostics.js')); } ]
	];
	const failures = [];
	for (const check of checks) {
		try { await check[1](); }
		catch (error) { failures.push(check[0] + ': ' + error.message); }
	}
	if (failures.length)
		throw new Error(failures.join('\n'));
	console.log('LuCI interaction contract passed.');
}

main().catch(function(error) {
	console.error(error.stack || error);
	process.exit(1);
});
