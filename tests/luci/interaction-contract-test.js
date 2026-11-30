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
	return factory(globals.window, globals.document, {}, makeElement, function(value) { return value; }, ...instances);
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
			option.value = function() { return option; };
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
		window: { confirm: function() { return true; }, location: { reload: function() { reloads.push(true); } } },
		document: { querySelectorAll: function() { return []; } }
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
			uci: uci, ui: ui, 'routepolicy/api': api,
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
		rpc: { declare: function() { return function() {}; } }
	};
	const globals = { window: {}, document: {} };
	const api = loadSource(filename, dependencies, globals);
	api.notice({ addNotification: function(title, content, level) {
		notifications.push({ text: nodeText(content), level: level });
	} }, { ok: false, error: '逻辑接口不存在：usbwan' }, '验证候选配置');
	assert.deepStrictEqual(notifications, [ { text: '逻辑接口不存在：usbwan', level: 'error' } ],
		'RPC error details must be visible instead of a generic operation label');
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
		'sha256sum -c SHA256SUMS', 'sh install.sh --allow-local-unsigned', "uci set routepolicy.main.enabled='1'"
	])
		assert.ok(nodeText(root).includes(expected), 'status page must display version or command guidance: ' + expected);
	const validate = buttons.find(function(button) { return nodeText(button) === '验证候选配置'; });
	assert.ok(validate && validate.listeners.click, 'validate action must be rendered');
	await validate.listeners.click();
	assert.strictEqual(harness.reloads.length, 0, 'failed validation must remain visible instead of reloading the page');
}

async function statusEnableFailureContract(filename) {
	const expected = '应用前校验失败：默认覆盖域名没有可用条目';
	const harness = createViewHarness({ api: {
		apply: function() { return Promise.resolve({ ok: false, error: expected }); }
	} });
	const page = loadSource(filename, harness.dependencies, harness.globals);
	const root = page.render({ service: { enabled: false } });
	const enable = findAll(root, function(node) {
		return node.tagName === 'button' && nodeText(node) === '启用并应用';
	})[0];
	assert.ok(enable && enable.listeners.click, 'enable action must be rendered');
	await enable.listeners.click();
	assert.ok(nodeText(root).includes(expected),
		'enable failure must remain visible with the RoutePolicy lifecycle error');
	assert.strictEqual(harness.reloads.length, 0,
		'failed RoutePolicy lifecycle must not refresh away the error');
}

async function statusEnableSuccessContract(filename) {
	const harness = createViewHarness({ api: {
		apply: function() { return Promise.resolve({ ok: true, message: 'RoutePolicy 已应用并启动' }); }
	} });
	const page = loadSource(filename, harness.dependencies, harness.globals);
	const root = page.render({ service: { enabled: false } });
	const enable = findAll(root, function(node) {
		return node.tagName === 'button' && nodeText(node) === '启用并应用';
	})[0];
	await enable.listeners.click();
	assert.strictEqual(harness.reloads.length, 1,
		'successful RoutePolicy lifecycle must refresh the visible runtime status');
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
	assert.deepStrictEqual(writes, [ { list: 'ipv4-policy', content: '1.1.1.0/24' } ]);
	failWrite(new Error('写入断开'));
	await pendingWrite;
	assert.ok(nodeText(root).includes('写入断开'));
	assert.strictEqual(text.value, '1.1.1.0/24');
	await change('ipv4-default');
	assert.strictEqual(select.value, 'ipv4-policy');
	assert.strictEqual(text.value, '1.1.1.0/24');
	assert.strictEqual(reads.length, 4);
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
	assert.deepStrictEqual(writes[1], { list: 'ipv4-default', content: '' });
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
	const checks = [
		[ 'RPC error visibility', function() { return loadApi(path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/api.js')); } ],
		[ 'settings Save & Apply', function() { return formApplyContract(path.join(viewDir, settingsView)); } ],
		[ 'sources Save & Apply', function() { return formApplyContract(path.join(viewDir, 'sources.js')); } ],
		[ 'source names and migration', function() { return sourceSaveContract(path.join(viewDir, 'sources.js')); } ],
		[ 'source save retries after a failed read', function() { return sourceSaveReadRetryContract(path.join(viewDir, 'sources.js')); } ],
		[ 'status controls', function() { return statusContract(path.join(viewDir, 'status.js')); } ],
		[ 'status enable failure feedback', function() { return statusEnableFailureContract(path.join(viewDir, 'status.js')); } ],
		[ 'status enable success refresh', function() { return statusEnableSuccessContract(path.join(viewDir, 'status.js')); } ],
		[ 'manual rule feedback', function() { return manualRuleFeedbackContract(path.join(viewDir, 'rules.js')); } ],
		[ 'manual rule reserved IPv4', function() { return manualRuleReservedIpv4Contract(path.join(viewDir, 'rules.js')); } ],
		[ 'manual rule domain length', function() { return manualRuleDomainLengthContract(path.join(viewDir, 'rules.js')); } ],
		[ 'manual rule ordering and recovery', function() { return manualRuleOrderingContract(path.join(viewDir, 'rules.js')); } ],
		[ 'status phantom footer', function() { return noPhantomFormFooterContract(path.join(viewDir, 'status.js')); } ],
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
