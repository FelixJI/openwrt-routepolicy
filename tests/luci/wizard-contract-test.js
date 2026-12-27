'use strict';

/* Executable interaction contract for the lifecycle wizard view. It drives the
 * real view source with a DOM harness: load must stay read-only, previews show
 * real candidate/baseline data, danger steps require explicit confirmations,
 * repeated clicks never re-apply, offline polling degrades to "unknown", and
 * every backend value renders as plain text. */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

Object.defineProperty(String.prototype, 'format', {
	configurable: true,
	value: function(...args) { return this.replace(/%[sd]/g, () => String(args.shift())); }
});

class Element {
	constructor(tagName) {
		this.tagName = tagName;
		this.attributes = {};
		this.children = [];
		this.listeners = {};
		this.style = {};
		this.value = '';
		this.checked = false;
		this.disabled = false;
		this.textContent = '';
		this.selectedIndex = -1;
	}
	addEventListener(name, listener) { this.listeners[name] = listener; }
	getAttribute(name) {
		return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
	}
	setAttribute(name, value) {
		this.attributes[name] = String(value);
		if (name === 'value') this.value = String(value);
		if (name === 'checked') this.checked = true;
	}
	appendChild(child) {
		if (child == null)
			return child;
		this.children.push(child);
		if (child instanceof Element) {
			child.parentNode = this;
			if (this.tagName === 'select' && child.tagName === 'option') {
				if (this.selectedIndex === -1 || child.getAttribute('selected') != null) {
					this.children.forEach(function(option) {
						if (option instanceof Element && option.tagName === 'option')
							option.selected = false;
					});
					child.selected = true;
					this.selectedIndex = this.children.indexOf(child);
					this.value = child.value;
				}
			}
		}
		return child;
	}
	replaceChildren() {
		this.children = [];
		for (let i = 0; i < arguments.length; i++)
			this.appendChild(arguments[i]);
	}
	contains(node) {
		return this === node || this.children.some(function(child) { return child instanceof Element && child.contains(node); });
	}
	get firstChild() { return this.children[0] || null; }
	click() {
		if (typeof this.listeners.click === 'function')
			return this.listeners.click();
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
	// LuCI appends array strings as text nodes. Scalar strings are HTML.
	if (typeof children === 'string')
		element.html = children;
	const items = Array.isArray(children) ? children : [ children ];
	items.forEach(element.appendChild.bind(element));
	return element;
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

function button(root, action) {
	return findAll(root, function(node) {
		return node.tagName === 'button' && node.getAttribute('data-action') === action;
	})[0] || null;
}

/* Choosing a topology mode runs the same change listener as a real user;
 * the product requires an explicit mode before it reads the form. */
function chooseMode(form, mode) {
	form.modeSelect.value = mode;
	if (typeof form.modeSelect.listeners.change === 'function')
		form.modeSelect.listeners.change();
	return form;
}

function selectValues(select) {
	return select.children.map(function(option) { return option.value; });
}

function elementById(root, id) {
	return findAll(root, function(node) { return node.getAttribute('id') === id; })[0] || null;
}

/* The harness keeps the E() style attribute and the .style object apart: once
 * the product assigns .style.display that value is authoritative (a real
 * browser would have cleared the attribute), otherwise the attribute counts. */
function hiddenByStyle(node) {
	if (Object.prototype.hasOwnProperty.call(node.style, 'display'))
		return node.style.display === 'none';
	return /(^|;)display:none(;|$)/.test(String(node.getAttribute('style') || '').replace(/\s/g, ''));
}

function displayed(node) {
	for (var cur = node; cur instanceof Element; cur = cur.parentNode)
		if (hiddenByStyle(cur))
			return false;
	return !!node;
}

/* First-time and switching requests share one positional contract: 13
 * fields, or 14 when the ordinary-gateway column is carried. A trailing '-'
 * lets the backend apply its default; a real gateway must be the 14th. */
function assertInitContent(actualArgs, base13, gateway) {
	assert.strictEqual(actualArgs.length, 1, 'exactly one request, got ' + actualArgs.length);
	assert.strictEqual(base13.split('\t').length, 13, 'test authoring: the base must name 13 fields');
	const line = actualArgs[0][0];
	const values = String(line).split('\t');
	assert.deepStrictEqual(values.slice(0, 13), base13.split('\t'), '13 positional init fields, got ' + JSON.stringify(line));
	if (gateway) {
		assert.strictEqual(values.length, 14, 'a real ordinary gateway must be the 14th field, got ' + JSON.stringify(line));
		assert.strictEqual(values[13], gateway);
	}
	else
		assert.ok(values.length === 13 || (values.length === 14 && values[13] === '-'),
			'13 fields or a trailing - gateway column, got ' + JSON.stringify(line));
	return line;
}

function acceptConfirmation(rendered, pending) {
	const confirm = button(rendered.root, 'confirmation-accept');
	assert.ok(confirm, 'expected a page confirmation');
	confirm.click();
	return pending;
}

function confirmedClick(rendered, action) {
	const trigger = typeof action === 'string' ? button(rendered.body, action) : action;
	return acceptConfirmation(rendered, trigger.click());
}

function hasEventAttribute(node) {
	return Object.keys(node.attributes).some(function(name) { return /^on/i.test(name); });
}

function flush() {
	return new Promise(function(resolve) { setImmediate(resolve); });
}

async function settle() {
	for (let i = 0; i < 8; i++)
		await flush();
}

const repo = path.resolve(__dirname, '../..');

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
	return factory(globals.window, globals.document, globals.L || {}, makeElement, function(value) { return value; }, ...instances);
}

/* Real lifecycle helper module, loaded like the module contract test does. */
function createBaseClass() {
	function BaseClass() {}
	BaseClass.extend = function(properties) {
		function Subclass() {}
		Subclass.prototype = Object.create(BaseClass.prototype);
		Object.assign(Subclass.prototype, properties);
		return Subclass;
	};
	BaseClass.isSubclass = function(value) {
		return typeof value === 'function' && value.prototype instanceof BaseClass;
	};
	return BaseClass;
}

const lifecycleModule = loadSource(
	path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/lifecycle.js'),
	{ baseclass: createBaseClass() },
	{ window: {}, document: {} }
);
const lifecycle = new lifecycleModule();
const sourceOptions = loadSource(
	path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/source-options.js'),
	{ baseclass: createBaseClass() }, { window: {}, document: {} }
);

const API_METHODS = [
	'init_status', 'restore_status', 'init_discover', 'init_preview', 'init_prepare',
	'init_candidate', 'init_apply', 'init_cancel', 'init_finish', 'init_recover', 'config_export', 'config_import',
	'restore_prepare', 'restore_recover', 'exit_preview', 'exit_prepare', 'exit_candidate',
	'exit_apply', 'read_user_list', 'write_user_list'
];

function camel(name) {
	return name.replace(/_([a-z])/g, function(_, c) { return c.toUpperCase(); });
}

function createHarness(queue) {
	const apiLog = [];
	const api = {
		safeText: function(value, fallback) {
			return value === null || value === undefined || value === '' ? (fallback || '—') : String(value);
		}
	};
	for (const method of API_METHODS) {
		api[camel(method)] = function() {
			const args = Array.prototype.slice.call(arguments);
			apiLog.push({ method: method, args: args });
			let value = queue && queue[method] && queue[method].length
				? queue[method].shift()
				: (queue && queue[method + '#last']);
			if (value === undefined)
				value = { ok: true };
			if (value && value.__reject)
				return Promise.reject(new Error(value.__reject));
			return Promise.resolve(value);
		};
	}
	const apiCalls = function() { return apiLog.map(function(entry) { return entry.method; }); };
	const apiArgs = function(method) {
		return apiLog.filter(function(entry) { return entry.method === method; }).map(function(entry) { return entry.args; });
	};

	const uciLog = [];
	const uciValues = {};
	let uciSections = [];
	const uci = {
		load: function(config) { uciLog.push([ 'load', config ]); return Promise.resolve(); },
		/* Target SDK uci.unload() is synchronous and returns nothing. */
		unload: function(config) { uciLog.push([ 'unload', config ]); },
		get: function(config, section, option) { return uciValues[config + '.' + section + '.' + option] || null; },
		set: function(config, section, option, value) { uciLog.push([ 'set', config, section, option, value ]); },
		add: function(config, type, name) { uciLog.push([ 'add', config, type, name ]); return name; },
		remove: function(config, section) { uciLog.push([ 'remove', config, section ]); },
		save: function() { uciLog.push([ 'save' ]); return Promise.resolve(); },
		changes: async () => ({ routepolicy: [ [ 'add', 'source' ] ] }),
		callApply: async function(timeout, rollback) { uciLog.push([ 'apply', timeout, rollback ]); return 0; },
		callConfirm: async function() { uciLog.push([ 'confirm' ]); return 0; },
		sections: function() { return uciSections; }
	};
	api.newSourceName = function() { return 'rp_src_0123456789abcdef01234567'; };
	api.nameAnonymousSources = function() { uciLog.push([ 'name-anonymous' ]); return Promise.resolve(false); };

	const notifications = [];
	const ui = {
		createHandlerFn: function(ctx, fn) {
			return function() { return Promise.resolve(fn.apply(ctx, arguments)); };
		},
		addNotification: function(title, content, level) {
			notifications.push({ text: nodeText(content), level: level });
		}
	};

	const posts = [];
	let postReply = { ok: true };
	const request = {
		post: function(url, data) {
			posts.push({ url: url, data: data });
			const reply = postReply;
			if (reply && reply.__reject)
				return Promise.reject(new Error(reply.__reject));
			return Promise.resolve(reply).then(function(body) { return { json: function() { return Promise.resolve(body); } }; });
		}
	};

	const timers = [];
	let timerSequence = 0;
	const guardStorage = new Map();
	const windowObject = {
		localStorage: { getItem: key => guardStorage.get(key) || null, setItem: (key, value) => guardStorage.set(key, value), removeItem: key => guardStorage.delete(key) },
		setTimeout: function(callback, delay) {
			const timer = { id: ++timerSequence, callback: callback, delay: delay, cancelled: false };
			timers.push(timer);
			return timer.id;
		},
		clearTimeout: function(id) {
			timers.forEach(function(timer) { if (timer.id === id) timer.cancelled = true; });
		},
		location: { href: '' }
	};

	const L = {
		url: function(page) { return '/' + page; },
		env: { token: 'csrf-session-token' }
	};

	const globals = { window: windowObject, document: {}, L: L };
	const ruleEditor = loadSource(
		path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/routepolicy/rule-editor.js'),
		{ baseclass: createBaseClass(), 'routepolicy/api': api }, globals
	);
	const dependencies = {
		view: { extend: function(properties) { return properties; } },
		ui: ui, uci: uci, request: request,
		'routepolicy/runtime': { panel: () => makeElement('div', {}), wrap: value => value }, 'routepolicy/api': api,
		'routepolicy/lifecycle': lifecycle,
		'routepolicy/source-options': new sourceOptions(),
		'routepolicy/rule-editor': new ruleEditor()
	};

	return {
		api: api, apiLog: apiLog, apiCalls: apiCalls, apiArgs: apiArgs,
		uci: uci, uciLog: uciLog, setUciSections: function(sections) { uciSections = sections; },
		notifications: notifications, posts: posts, setPostReply: function(reply) { postReply = reply; },
		timers: timers, window: windowObject, L: L,
		dependencies: dependencies, globals: globals
	};
}

function loadWizard(harness) {
	return loadSource(
		path.join(repo, 'luci-app-routepolicy/htdocs/luci-static/resources/view/routepolicy/wizard.js'),
		harness.dependencies,
		harness.globals
	);
}

async function renderPage(harness, status, restore) {
	const page = loadWizard(harness);
	const loaded = await page.load();
	const root = page.render(loaded);
	await settle();
	return { page: page, root: root, body: page.body };
}

function activeTimer(harness) {
	const candidates = harness.timers.filter(function(timer) {
		return !timer.cancelled && timer.delay === 2000;
	});
	return candidates[candidates.length - 1] || null;
}

async function runPoll(harness) {
	const timer = activeTimer(harness);
	assert.ok(timer, 'expected an active poll timer');
	timer.cancelled = true;
	timer.callback();
	await settle();
}

/* ---------- fixtures ---------- */

const TOKEN = 'a'.repeat(32);
const EXIT_TOKEN = 'b'.repeat(32);

const DISCOVER = {
	ok: true, schema: 1, missing_dependencies: [],
	unclaimed_devices: [ { name: 'eth1', up: false, carrier: null } ],
	devices: {
		lo: { exists: true, up: true },
		'br-lan': { exists: true, up: true, bridge: true, type: 'bridge' },
		eth0: { exists: true, up: true, type: 'ethernet' },
		eth1: { exists: true, up: false, type: 'ethernet' }
	},
	netifd: { interface: [
		{ interface: 'loopback', up: true, l3_device: 'lo', proto: 'static' },
		{ interface: 'lan', up: true, l3_device: 'br-lan', proto: 'static', 'ipv4-address': [ { address: '192.0.2.1', mask: 24 } ] },
		{ interface: 'wan', up: true, l3_device: 'eth0', proto: 'dhcp', 'ipv4-address': [ { address: '198.51.100.2', mask: 24 } ] },
		{ interface: 'usbwan', up: true, l3_device: 'eth0', proto: 'dhcp', 'ipv4-address': [ { address: '203.0.113.2', mask: 24 } ] }
	] },
	dhcp_roles: [],
	observations: {
		fw4: 'valid', mark_table_preflight: 'clear', dns_listeners: 'dnsmasq',
		warning: 'IPv6 forwarding through this router is rejected by the plan.'
	}
};

const CANDIDATE = [
	'set\troutepolicy.main.enabled\t1',
	'set\troutepolicy.main.lan_interface\tlan',
	'set\tdhcp.lan.ignore\t1',
	'set\tdhcp.lan.ra\tdisabled',
	'set\tdhcp.lan.dhcpv6\tdisabled',
	'set\tdhcp.lan.ndp\tdisabled',
	'set\tnetwork.lan.ipv6\t0',
	'set\tnetwork.wan.metric\t200',
	'set\tsmartdns.rp_init\tsmartdns',
	'set\tsmartdns.rp_init.port\t53',
	'set\tsmartdns.rp_init.tcp_server\t1',
	'set\tsmartdns.rp_init.enabled\t1',
	'set\tdhcp.@dnsmasq[0].port\t0',
	'set\tdhcp.@dnsmasq[0].disabled\t1',
	'set\tdhcp.@dnsmasq[0].localuse\t0',
	'set\tfirewall.rp_init_default.input\tREJECT',
	'set\tfirewall.rp_init_policy.input\tREJECT',
	'set\tfirewall.rp_init_default_nat.target\tMASQUERADE',
	'set\tfirewall.rp_init_dns.dest_port\t53'
].join('\n') + '\n';

const BASELINE = [
	'dhcp.lan.ignore\t0\t-',
	'network.wan.metric\tscalar\t10',
	'smartdns.rp_init.port\t0\t-',
	'dhcp.@dnsmasq[0].port\tscalar\t53'
].join('\n') + '\n';

const PREVIEW = {
	ok: true, operation: 'init-preview', candidate: CANDIDATE, baseline: BASELINE,
	confirmation_timeout: 180, management_address: '192.0.2.1',
	egress_failure_policy: 'fail-closed', link_preparation: 'required\t0\n'
};

const PREPARED = {
	ok: true, operation: 'init-prepare', token: TOKEN, candidate: CANDIDATE, baseline: BASELINE,
	confirmation_timeout: 180, management_address: '192.0.2.9',
	egress_failure_policy: 'fail-closed', link_preparation: 'required\t0\n'
};

const EXIT_PREPARED = {
	ok: true, token: EXIT_TOKEN,
	candidate: 'set\tdhcp.@dnsmasq[0].port\t53\nset\tdhcp.lan.ignore\t0\n',
	baseline: 'dhcp.@dnsmasq[0].port\tscalar\t0\ndhcp.lan.ignore\tscalar\t1\n',
	services: 'smartdns\tenabled\t1\t0\ndnsmasq\trunning\t0\t1'
};

const STATUS_ABSENT = { ok: true, operation: 'init-status', phase: 'absent' };
const STATUS_APPLYING = { ok: true, phase: 'applying', stage: 'dns', job: { kind: 'init', token: TOKEN, state: 'running' } };
const STATUS_PENDING_READY = {
	ok: true, phase: 'pending', token: TOKEN, management_address: '192.0.2.9',
	remaining_seconds: 120, http_confirmation_ready: true, confirmation_transport: 'trusted-luci-or-ssh'
};
const STATUS_PENDING_WAIT = {
	ok: true, phase: 'pending', token: TOKEN, management_address: '192.0.2.9',
	remaining_seconds: 42, http_confirmation_ready: false, confirmation_transport: 'trusted-luci-or-ssh'
};
const STATUS_CONFIRMING = { ok: true, phase: 'confirming', token: TOKEN };
const STATUS_CONFIRMED = {
	ok: true, phase: 'confirmed', token: TOKEN,
	health: {
		topology: {
			management_address: '192.0.2.9',
			interfaces: { access: 'lan', default: 'wan', policy: 'rp_init_policy' },
			default_egress: 'verified'
		},
		dns_queries: [
			{ group: 'rp_init_default', transport: 'udp', rcode: 'NOERROR' },
			{ group: 'rp_init_default', transport: 'tcp', rcode: 'NXDOMAIN' },
			{ group: 'rp_init_policy', transport: 'tcp', rcode: 'SERVFAIL' }
		],
		rules_loaded: true,
		sets_loaded: true,
		policy_egress: 'verified'
	}
};
const RESTORE_IDLE = { ok: true, schema: 1, candidate_pending: false, declaration_phase: 'absent', init_token: '', unportable_fields: '', runtime_imported: false };
/* #89: a config_import reply is a restore_status snapshot of the candidate it
 * created, plus the revision restore_prepare must echo and six normalized
 * counts. A and B differ by one IP line only: same counts, same unportable
 * list, so nothing but the revision tells them apart. */
const REVISION = '1a2b3c4d5e5f60718293a4b5c6d7e8f9';
const REVISION_B = '0fedcba9876543210fedcba987654321';
const COUNTS = { domain_policy: 12, domain_default: 1, ipv4_policy: 7, ipv4_default: 0, local_hosts: 3, sources: 2 };
function candidate(overrides) {
	return Object.assign({}, RESTORE_IDLE, {
		candidate_pending: true, declaration_phase: 'prepared', unportable_fields: 'smartdns.forward smartdns.extra',
		candidate_revision: REVISION, candidate_counts: Object.assign({}, COUNTS)
	}, overrides);
}
const MAPPING15 = 'lan\twan\tusbwan\t-\t-\t-\t-\t-\t-\t-\t-\t-\t-\t1\t1';

/* ---------- topology fixtures (#66/#67) ---------- */

function confirmedStatus(access, def, policy) {
	return Object.assign({}, STATUS_CONFIRMED, { health: Object.assign({}, STATUS_CONFIRMED.health, {
		topology: { management_address: '192.0.2.1', interfaces: { access: access, default: def, policy: policy }, default_egress: 'verified' }
	}) });
}
/* netifd rows: [name, device, proto, address, effective gateway, inactive route, inactive dns] */
function netifdLines(rows) {
	return rows.map(function(row) {
		const parts = (row[3] || '').split('/');
		const entry = { interface: row[0], up: true, l3_device: row[1], proto: row[2], 'ipv4-address': row[3] ? [ { address: parts[0], mask: Number(parts[1]) } ] : [] };
		if (row[4])
			entry.route = [ { target: '0.0.0.0', mask: 0, nexthop: row[4] } ];
		if (row[5] || row[6])
			entry.inactive = { route: row[5] ? [ { target: '0.0.0.0/0', nexthop: row[5] } ] : [], 'dns-server': row[6] ? [ row[6] ] : [] };
		return entry;
	}).concat(DISCOVER.netifd.interface.slice(0, 1));
}
const LAN_ROW = [ 'lan', 'br-lan', 'static', '192.0.2.1/24', '192.0.2.254' ];
const CONFIRMED_SINGLE = {
	access: 'lan', default_interface: 'lan', policy_interface: 'rp_init_policy',
	dns_default: '223.5.5.5', dns_policy: '', ordinary_gateway: '192.0.2.254'
};
const STATUS_CONFIRMED_SINGLE = confirmedStatus('lan', 'lan', 'rp_init_policy');
/* Confirmed single-arm with no free NIC: wan has an effective and an inactive
 * default route, usbwan only an inactive one (plus inactive DNS); the created
 * policy exit sits on eth1. */
const CONFIRMED_DISCOVER = Object.assign({}, DISCOVER, {
	confirmed: CONFIRMED_SINGLE, unclaimed_devices: [],
	netifd: { interface: netifdLines([
		LAN_ROW,
		[ 'wan', 'eth0', 'dhcp', '198.51.100.2/24', '198.51.100.1', '198.51.100.9' ],
		[ 'usbwan', 'eth0', 'dhcp', '203.0.113.2/24', null, '203.0.113.254', '203.0.113.53' ],
		[ 'rp_init_policy', 'eth1', 'dhcp', '10.9.8.2/24' ]
	]) }
});
/* A real two-NIC box, confirmed single-arm: the access bridge carries a guest
 * alias, the phone (usb0) is the confirmed policy exit and has an L3 alias. */
function twoNicDiscover(unclaimed) {
	return Object.assign({}, DISCOVER, {
		confirmed: Object.assign({}, CONFIRMED_SINGLE, { policy_interface: 'usb' }), unclaimed_devices: unclaimed,
		netifd: { interface: netifdLines([
			LAN_ROW,
			[ 'guest', 'br-lan', 'static', '192.0.2.3/24' ],
			[ 'usb', 'usb0', 'dhcp', '192.168.42.100/24', '192.168.42.1' ],
			[ 'usb_alias', 'usb0', 'dhcp', '192.168.42.101/24' ]
		]) }
	});
}
const STATIC_WAN_DISCOVER = Object.assign({}, DISCOVER, { netifd: { interface: netifdLines([
	LAN_ROW,
	[ 'wan', 'eth0', 'static', '198.51.100.2/24', '198.51.100.1' ],
	[ 'usbwan', 'eth0', 'dhcp', '203.0.113.2/24' ]
]) } });

/* ---------- scenarios ---------- */

async function loadReadOnlyContract() {
	const harness = createHarness({
		init_status: [ STATUS_ABSENT ],
		restore_status: [ RESTORE_IDLE ]
	});
	const rendered = await renderPage(harness, STATUS_ABSENT, RESTORE_IDLE);
	assert.ok((rendered.root.getAttribute('class') || '').split(/\s+/).includes('cbi-map'));
	for (const method of harness.apiCalls()) {
		assert.ok(method === 'init_status' || method === 'restore_status',
			'page load must stay read-only, got ' + method);
	}
	assert.deepStrictEqual(harness.uciLog, [ [ 'load', 'routepolicy' ] ]);
	const text = nodeText(rendered.root);
	for (const expected of [ '未初始化', '首次配置向导', '导入恢复', '退出', '重新检测状态', '默认启用开关' ])
		assert.ok(text.includes(expected), 'overview must show ' + expected);
	assert.strictEqual(findAll(rendered.body, node => nodeText(node) === '默认启用开关').length, 0,
		'the installation default must not be a current status row');
	assert.ok(button(rendered.root, 'open-init'), 'first-time wizard entry must render');
	assert.ok(!text.includes('[object'), 'no stringified objects in the rendered page');
}

async function standaloneDeviceDiscoveryContract() {
	/* The isolated OpenWrt device reported eth0 as a bridge member without a master field.
	 * The physically present, admin-down eth2 did not appear in netifd's device map. */
	const discovered = Object.assign({}, DISCOVER, {
		devices: {
			lo: { up: true },
			'br-lan': { up: true, type: 'bridge', devtype: 'bridge', 'bridge-members': [ 'eth0' ] },
			eth0: { up: true, type: 'Network device', devtype: 'ethernet' },
			eth1: { up: true, type: 'Network device', devtype: 'ethernet' }
		},
		netifd: { interface: [
			{ interface: 'loopback', up: true, l3_device: 'lo', proto: 'static', 'ipv4-address': [ { address: '127.0.0.1', mask: 8 } ] },
			{ interface: 'lan', up: true, l3_device: 'br-lan', proto: 'static', 'ipv4-address': [ { address: '192.0.2.1', mask: 24 } ] },
			{ interface: 'wan', up: true, l3_device: 'eth1', proto: 'dhcp', 'ipv4-address': [ { address: '198.51.100.2', mask: 24 } ] },
			{ interface: 'wan6', up: false, device: 'eth1', proto: 'dhcpv6' }
		] },
		unclaimed_devices: [ { name: 'eth2', up: false, carrier: null } ]
	});
	const optionValues = function(select) { return select.children.map(function(option) { return option.value; }); };
	for (const scenario of [
		[ discovered.unclaimed_devices, 'eth2（未启用）' ],
		[ undefined, '无法枚举，请核对 RoutePolicy 核心组件版本' ],
		[ [], '没有可确认的独立网卡' ]
	]) {
		const devices = scenario[0];
		const canCreate = !!(devices && devices.length);
		const harness = createHarness({
			init_status: [ STATUS_ABSENT ], restore_status: [ RESTORE_IDLE ],
			init_discover: [ Object.assign({}, discovered, { unclaimed_devices: devices }) ],
			init_preview: [ PREVIEW ]
		});
		const rendered = await renderPage(harness);
		await button(rendered.body, 'open-init').click();
		await settle();
		const form = rendered.page.form;
		const text = nodeText(rendered.body);
		assert.ok(text.includes(scenario[1]));
		assert.ok(text.includes('loopback') && text.includes('wan6'), 'diagnostics still show all discovered interfaces');
		assert.deepStrictEqual(optionValues(form.accessSelect), [ '-', 'lan' ]);
		const egress = canCreate ? [ '-', 'lan', 'wan', '---create---' ] : [ '-', 'lan', 'wan' ];
		assert.deepStrictEqual(optionValues(form.defaultSelect), egress, 'initial lists stay unfiltered until a mode is chosen');
		assert.deepStrictEqual(optionValues(form.policySelect), egress);
		assert.strictEqual(form.defaultSelect.value, '-');
		assert.strictEqual(form.policySelect.value, '-');
		assert.strictEqual(form.modeSelect.value, '-', 'first-time discovery never pre-selects a mode');
		assert.deepStrictEqual(optionValues(form.modeSelect), [ '-', 'single', 'separate' ]);
		assert.ok(!displayed(elementById(rendered.body, 'routepolicy-topology-roles')), 'role inputs stay hidden until a mode is chosen');
		await button(rendered.body, 'make-preview').click();
		assert.deepStrictEqual(harness.apiArgs('init_preview'), [], 'preview is refused without an explicit mode');
		assert.ok(nodeText(rendered.page.feedback).includes('请先选择拓扑模式'));
		/* Separate mode never offers the access interface as the ordinary exit.
		 * Devices are not filtered: wan and usbwan both sit on eth0 here. */
		chooseMode(form, 'separate');
		assert.ok(displayed(elementById(rendered.body, 'routepolicy-topology-roles')), 'choosing a mode reveals the role inputs');
		assert.deepStrictEqual(optionValues(form.defaultSelect), canCreate ? [ '-', 'wan', '---create---' ] : [ '-', 'wan' ], 'separate mode excludes the access interface');
		assert.deepStrictEqual(optionValues(form.policySelect), canCreate ? [ '-', 'wan', '---create---' ] : [ '-', 'wan' ]);
		assert.strictEqual(form.defaultSelect.value, '-');
		assert.strictEqual(form.policySelect.value, '-');
		assert.deepStrictEqual(optionValues(form.deviceSelect), canCreate ? [ 'eth2' ] : [ '-' ]);
		assert.deepStrictEqual(harness.apiCalls(), [ 'init_status', 'restore_status', 'read_user_list', 'init_discover' ]);
		assert.deepStrictEqual(harness.uciLog, [ [ 'load', 'routepolicy' ] ]);
		if (canCreate) {
			form.defaultSelect.value = 'wan';
			form.policySelect.value = '---create---';
			form.dnsPolicy.value = '203.0.113.53';
			await button(rendered.body, 'make-preview').click();
			assertInitContent(harness.apiArgs('init_preview'), 'lan\twan\trp_init_policy\tpolicy\teth2\tdhcp\t-\t-\t-\t-\t-\t-\t203.0.113.53');
			assert.deepStrictEqual(harness.apiArgs('init_prepare'), []);
		}
	}
}

async function initHappyPathContract() {
	const harness = createHarness({
		init_status: [ STATUS_ABSENT, STATUS_ABSENT, STATUS_APPLYING, STATUS_PENDING_READY, STATUS_CONFIRMING, STATUS_CONFIRMED ],
		restore_status: [ RESTORE_IDLE ],
		init_discover: [ DISCOVER ],
		init_preview: [ PREVIEW ],
		init_prepare: [ PREPARED ],
		init_apply: [ { ok: true, message: 'accepted' } ]
	});
	const rendered = await renderPage(harness, STATUS_ABSENT, RESTORE_IDLE);
		const page = rendered.page;
		const body = rendered.body;

	await button(body, 'open-init').click();
	await settle();
	const formText = nodeText(body);
	for (const expected of [ 'lan', 'wan', 'usbwan', 'eth1', '已识别未配置的独立网卡', '生成只读预览', '人工规则与清单来源' ])
		assert.ok(formText.includes(expected), 'init form must show ' + expected);

	chooseMode(page.form, 'separate');
	page.form.accessSelect.value = 'lan';
	page.form.defaultSelect.value = 'wan';
	page.form.policySelect.value = '---create---';
	page.form.deviceSelect.value = 'eth1';
	page.form.protoSelect.value = 'dhcp';
	page.form.dnsPolicy.value = '223.5.5.5';

	await button(body, 'make-preview').click();
	await settle();
	const expectedBase = 'lan\twan\trp_init_policy\tpolicy\teth1\tdhcp\t-\t-\t-\t-\t-\t-\t223.5.5.5';
	const expectedContent = assertInitContent(harness.apiArgs('init_preview'), expectedBase);
	const previewText = nodeText(body);
	for (const expected of [
		'只读预览', '180', '192.0.2.1', 'fail-closed', 'dhcp.lan.ignore', 'dhcp.@dnsmasq[0].disabled',
		'DHCPv4', 'IPv4-only', 'SmartDNS', 'dnsmasq', 'fw4', 'AAAA', '单人维护', '不代替出口验证',
		'候选关键项', '（不存在或未提供）', '✓ dnsmasq 配置关闭 DNS 监听（port=0）', '✓ dnsmasq 配置禁用实例（disabled=1）',
		/* Target roles: names from the request, devices/addresses from netifd. */
		'本次请求的目标拓扑', 'wan（eth0 / 198.51.100.2/24）', 'rp_init_policy（eth1 / DHCP 下发）', '（未确认，首次配置）'
	])
		assert.ok(previewText.includes(expected), 'preview must show ' + expected);
	assert.strictEqual(elementById(body, 'routepolicy-target-roles').getAttribute('class'), 'cbi-section');

	/* Danger confirmation is required before prepare. */
	await button(body, 'do-prepare').click();
	await settle();
	assert.strictEqual(harness.apiArgs('init_prepare').length, 0, 'prepare must be blocked without the acknowledgement');
	assert.ok(nodeText(page.feedback).includes('请先勾选'), 'missing acknowledgement must stay visible');

	const previewAck = findAll(body, function(node) { return node.tagName === 'input' && node.getAttribute('id') === 'routepolicy-preview-ack'; })[0];
	previewAck.checked = true;
	await confirmedClick(rendered, 'do-prepare');
	await settle();
	assert.deepStrictEqual(harness.apiArgs('init_prepare'), [ [ expectedContent ] ]);
	const preparedText = nodeText(body);
	for (const expected of [ '候选已准备', '192.0.2.9', '开始应用（危险确认）', '确认超时窗口', '候选关键项', '本次请求的目标拓扑', 'wan（eth0 / 198.51.100.2/24）' ])
		assert.ok(preparedText.includes(expected), 'prepared view must show ' + expected);

	/* Danger confirmation is required before apply; repeat clicks never re-apply. */
	await button(body, 'do-apply').click();
	await settle();
	assert.strictEqual(harness.apiArgs('init_apply').length, 0, 'apply must be blocked without the acknowledgement');
	const applyAck = findAll(body, function(node) { return node.tagName === 'input' && node.getAttribute('id') === 'routepolicy-apply-ack'; })[0];
	applyAck.checked = true;
	const firstClick = button(body, 'do-apply').click();
	const secondClick = button(body, 'do-apply').click();
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [], 'opening confirmation must not apply');
	acceptConfirmation(rendered, firstClick);
	await Promise.all([ firstClick, secondClick ]);
	await settle();
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ],
		'double-clicking apply must send exactly one short request');

	assert.ok(nodeText(body).includes('应用中'), 'polling must show the applying phase');
	await runPoll(harness);
	const pendingText = nodeText(body);
	for (const expected of [ '待重连确认', '192.0.2.9', '120', 'trusted-luci-or-ssh', '我已重新连接，确认生效', '在新管理地址打开本页面',
		/* Connectivity confirmation is not the real egress check; the terminal
		 * gateway/DNS row is a terminal-side setting this page never changes. */
		'连接确认（只确认管理连通，不代替出口验证）', '终端 IPv4 网关 / DNS' ])
		assert.ok(pendingText.includes(expected), 'pending view must show ' + expected);
	assert.ok(!pendingText.includes('终端与主路由的网关和 DNS 应指向该地址'), 'the pending view no longer folds terminal settings into the management address row');
	const reconnectLink = findAll(body, function(node) { return node.tagName === 'a' && String(node.getAttribute('href') || '').indexOf('https://192.0.2.9/') === 0; })[0];
	assert.ok(reconnectLink, 'the pending view must keep a direct re-login entry at the candidate address');

	await button(body, 'http-confirm').click();
	await settle();
	assert.strictEqual(harness.posts.length, 1, 'exactly one HTTP confirmation POST');
	assert.strictEqual(harness.posts[0].url, '/admin/services/routepolicy/confirm');
	assert.ok(harness.posts[0].data instanceof FormData,
		'the confirmation must use a real form body because http.formvalue does not parse JSON');
	assert.strictEqual(harness.posts[0].data.get('token'), 'csrf-session-token');
	assert.strictEqual(harness.posts[0].data.get('transaction_token'), TOKEN);
	assert.ok(harness.posts[0].url.indexOf(TOKEN) < 0, 'the transaction token must never appear in the URL');
	assert.strictEqual(harness.apiCalls().filter(function(m) { return m === 'init_confirm' || m === 'initConfirm'; }).length, 0,
		'the always-refused ubus confirm method must never be called');

	assert.ok(nodeText(body).includes('确认中'), 'the immediate poll after confirmation must show the confirming phase');
	await runPoll(harness);
	const confirmedText = nodeText(body);
	for (const expected of [ '模式已确认', 'SERVFAIL', '部分检查未通过', '事务验收', '无 A 结果', 'nft 域名/静态集合装载', '拓扑模式', '独立（默认出口 wan）' ])
		assert.ok(confirmedText.includes(expected), 'confirmed view must show ' + expected);
	const checkRows = findAll(body, function(node) { return node.getAttribute && node.getAttribute('data-check'); });
	assert.ok(checkRows.some(function(row) { return row.getAttribute('data-check') === 'pass' && nodeText(row).includes('NXDOMAIN'); }),
		'NXDOMAIN on a reserved .test probe proves the DNS path answers and must not be misreported as a failure');
	const failedChecks = checkRows.filter(function(row) { return row.getAttribute('data-check') === 'fail'; });
	assert.ok(failedChecks.length >= 1 && failedChecks.every(function(row) { return nodeText(row).includes('SERVFAIL'); }),
		'a failing DNS probe must render as a failing row, not all-green');
	assert.strictEqual(activeTimer(harness), null, 'polling must stop once a terminal phase is reached');
}

async function confirmRejectionContract() {
	const harness = createHarness({
		init_status: [ STATUS_PENDING_READY ],
		'init_status#last': STATUS_PENDING_READY,
		restore_status: [ RESTORE_IDLE ]
	});
	const rendered = await renderPage(harness, STATUS_PENDING_READY, RESTORE_IDLE);
	harness.setPostReply({ ok: false, error: '确认来源地址与候选管理地址不符' });
	await button(rendered.body, 'http-confirm').click();
	await settle();
	assert.ok(nodeText(rendered.page.feedback).includes('确认来源地址与候选管理地址不符'),
		'a rejected HTTP confirmation must stay visible as a persistent error');
	assert.ok(nodeText(rendered.body).includes('待重连确认'), 'a rejected confirmation must leave the pending state visible');
}

async function confirmationTransportContract() {
	for (const scenario of [
		[ STATUS_CONFIRMED, 'success' ],
		[ Object.assign({}, STATUS_CONFIRMED, { token: EXIT_TOKEN }), 'different-token' ],
		[ Object.assign({}, STATUS_CONFIRMED, { confirmation_error: '收尾失败' }), 'finish-error' ],
		[ STATUS_CONFIRMED, 'new-feedback' ]
	]) {
		const harness = createHarness({
			init_status: [ STATUS_PENDING_READY, STATUS_CONFIRMING, scenario[0] ], 'restore_status#last': RESTORE_IDLE
		});
		harness.setPostReply({ __reject: 'XHR request timed out' });
		const rendered = await renderPage(harness);
		await button(rendered.body, 'http-confirm').click();
		assert.ok(nodeText(rendered.page.feedback).includes('连接确认结果待核实'));
		assert.ok(nodeText(rendered.body).includes('确认中'));
		assert.ok(!nodeText(rendered.page.feedback).includes('操作失败'));
		if (scenario[1] === 'new-feedback')
			rendered.page.fail('后发操作错误');
		await runPoll(harness);
		const feedback = nodeText(rendered.page.feedback);
		if (scenario[1] === 'success') {
			assert.ok(feedback.includes('设备已确认本次网络变更'));
			assert.ok(!feedback.includes('XHR request timed out'));
		} else if (scenario[1] === 'new-feedback') {
			assert.ok(feedback.includes('后发操作错误'));
		} else {
			assert.ok(feedback.includes('连接确认结果待核实'));
			if (scenario[1] === 'finish-error')
				assert.ok(nodeText(rendered.body).includes('收尾失败') && button(rendered.body, 'confirm-finish'));
		}
		assert.strictEqual(harness.posts.length, 1);
	}

	let rejectLate;
	const lateReply = new Promise(function(resolve, reject) { rejectLate = reject; });
	const different = Object.assign({}, STATUS_CONFIRMED, { token: EXIT_TOKEN });
	const harness = createHarness({
		init_status: [ STATUS_PENDING_READY, different ], 'init_status#last': different, 'restore_status#last': RESTORE_IDLE
	});
	harness.setPostReply(lateReply);
	const rendered = await renderPage(harness);
	const confirming = button(rendered.body, 'http-confirm').click();
	await runPoll(harness);
	rendered.page.fail('新事务错误');
	rejectLate(new Error('上一事务的迟到超时'));
	await confirming;
	assert.ok(nodeText(rendered.page.feedback).includes('新事务错误'));
	assert.ok(!nodeText(rendered.page.feedback).includes('上一事务的迟到超时'));
	assert.strictEqual(harness.posts.length, 1);
}

async function offlinePollingContract() {
	const harness = createHarness({
		init_status: [ STATUS_ABSENT, STATUS_APPLYING, { __reject: 'connection lost' }, STATUS_PENDING_READY ],
		restore_status: [ RESTORE_IDLE ],
		init_apply: [ { ok: true } ]
	});
	const rendered = await renderPage(harness, STATUS_ABSENT, RESTORE_IDLE);
	const page = rendered.page;
	/* Simulate an already prepared transaction via the prepared view API path. */
	page.renderPrepared(Object.assign({}, PREPARED), 'init');
	const applyAck = findAll(page.body, function(node) { return node.tagName === 'input' && node.getAttribute('id') === 'routepolicy-apply-ack'; })[0];
	applyAck.checked = true;
	await confirmedClick(rendered, 'do-apply');
	await settle();
	assert.ok(nodeText(page.body).includes('应用中'));
	await runPoll(harness);
	const unknownText = nodeText(page.body);
	assert.ok(unknownText.includes('状态未知'), 'a failed status poll must show the unknown state');
	assert.ok(button(page.body, 'refresh-status'), 'an explicit re-check entry must exist while offline');
	assert.ok(activeTimer(harness), 'polling must keep retrying while offline');
	await runPoll(harness);
	assert.ok(nodeText(page.body).includes('待重连确认'), 'polling must recover after the backend answers again');
}

function reviewedApplyButton(rendered, kind, token) {
	rendered.page.renderPrepared(Object.assign({}, PREPARED, { token: token }), kind);
	findAll(rendered.body, function(node) { return node.getAttribute('id') === 'routepolicy-apply-ack'; })[0].checked = true;
	return button(rendered.body, 'do-apply');
}

async function inlineConfirmationContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const harness = createHarness({
		init_status: [ prepared, STATUS_PENDING_READY ], 'restore_status#last': RESTORE_IDLE,
		init_apply: [ { ok: true } ]
	});
	const rendered = await renderPage(harness);
	const apply = reviewedApplyButton(rendered, 'init', TOKEN);
	const opening = apply.click();
	const staleAccept = button(rendered.root, 'confirmation-accept');
	assert.ok(rendered.body.inert && staleAccept);
	assert.ok(nodeText(rendered.page.confirmation).includes('即将应用候选'));
	await button(rendered.body, 'back-overview-prepared').click();
	assert.strictEqual(rendered.page.current, 'prepared');
	assert.deepStrictEqual(harness.apiArgs('init_apply'), []);
	button(rendered.root, 'confirmation-cancel').click();
	await opening;
	assert.strictEqual(rendered.body.inert, false);
	assert.strictEqual(button(rendered.root, 'confirmation-accept'), null);
	assert.ok(!apply.disabled && rendered.page.current === 'prepared');
	staleAccept.click();
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [], 'a canceled confirmation cannot be submitted later');
	await confirmedClick(rendered, apply);
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);

	const changing = createHarness({
		init_status: [ prepared, STATUS_PENDING_READY ], 'restore_status#last': RESTORE_IDLE
	});
	const view = await renderPage(changing);
	const cancelCandidate = button(view.body, 'cancel-candidate').click();
	await runPoll(changing);
	await acceptConfirmation(view, cancelCandidate);
	assert.deepStrictEqual(changing.apiArgs('init_cancel'), [], 'an overview confirmation must not survive a change of phase');
	assert.ok(nodeText(view.page.feedback).includes('设备状态已变化'));
	assert.ok(button(view.body, 'http-confirm'));
}

async function applyReplyLossContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const rolled = { ok: true, phase: 'rolled_back', token: TOKEN };
	let harness = createHarness({
		init_status: [ prepared, STATUS_PENDING_READY, rolled ],
		'restore_status#last': RESTORE_IDLE,
		init_apply: [ { __reject: 'network response lost' } ]
	});
	let rendered = await renderPage(harness);
	await confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
	assert.ok(button(rendered.body, 'http-confirm'), 'a lost reply must not hide the actual pending confirmation');
	assert.ok(nodeText(rendered.body).includes('在新管理地址打开本页面'));
	assert.ok(nodeText(rendered.page.feedback).includes('请求结果未知') && nodeText(rendered.page.feedback).includes('network response lost'));
	assert.ok(!nodeText(rendered.page.feedback).includes('操作失败'));
	assert.ok(!nodeText(rendered.body).includes('网络尚未修改'));
	assert.strictEqual(button(rendered.body, 'do-apply'), null);
	await runPoll(harness);
	assert.ok(nodeText(rendered.body).includes('已回滚'));
	assert.strictEqual(activeTimer(harness), null);
	assert.deepStrictEqual(harness.apiCalls(), [ 'init_status', 'restore_status', 'init_apply', 'init_status', 'restore_status', 'init_status', 'restore_status' ]);
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
	assert.strictEqual(harness.posts.length, 0);

	const priorConfirmed = Object.assign({}, STATUS_CONFIRMED, { exit_candidate_available: true });
	const exiting = { ok: true, phase: 'rolling_back', token: EXIT_TOKEN };
	const exitRolled = Object.assign({}, rolled, { token: EXIT_TOKEN });
	harness = createHarness({
		init_status: [ priorConfirmed, { __reject: 'cannot reach device' }, exiting, exitRolled ],
		'restore_status#last': RESTORE_IDLE,
		exit_apply: [ { __reject: 'exit reply lost' } ]
	});
	rendered = await renderPage(harness);
	await confirmedClick(rendered, reviewedApplyButton(rendered, 'exit', EXIT_TOKEN));
	assert.ok(nodeText(rendered.body).includes('状态未知'));
	assert.ok(nodeText(rendered.page.feedback).includes('exit reply lost'));
	assert.strictEqual(button(rendered.body, 'do-apply'), null);
	assert.strictEqual(button(rendered.body, 'view-exit-candidate'), null, 'do not offer a stale exit candidate while offline');
	await runPoll(harness);
	assert.ok(nodeText(rendered.body).includes('回滚中'));
	await runPoll(harness);
	assert.ok(nodeText(rendered.body).includes('已回滚'));
	assert.strictEqual(activeTimer(harness), null);
	assert.deepStrictEqual(harness.apiCalls(), [ 'init_status', 'restore_status', 'exit_apply', 'init_status', 'restore_status', 'init_status', 'restore_status', 'init_status', 'restore_status' ]);
	assert.deepStrictEqual(harness.apiArgs('exit_apply'), [ [ EXIT_TOKEN ] ]);
	assert.strictEqual(harness.posts.length, 0);

	for (const scenario of [
		[ '预览已过期', { ok: true, phase: 'expired', token: TOKEN }, '候选已过期' ],
		[ '无法读取 RoutePolicy 生命周期响应', STATUS_PENDING_READY, '待重连确认' ]
	]) {
		harness = createHarness({
			init_status: [ prepared, scenario[1] ], 'restore_status#last': RESTORE_IDLE,
			init_apply: [ { ok: false, error: scenario[0] } ]
		});
		rendered = await renderPage(harness);
		await confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
		const feedback = nodeText(rendered.page.feedback);
		assert.ok(feedback.includes(scenario[0]) && feedback.includes('实际进度以状态总览为准'));
		assert.ok(!feedback.includes('操作失败'));
		assert.ok(nodeText(rendered.body).includes(scenario[2]));
		assert.strictEqual(button(rendered.body, 'do-apply'), null);
	}
}

async function applyReplyNavigationContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const rolled = { ok: true, phase: 'rolled_back', token: TOKEN };
	for (const leaveBeforeReply of [ true, false ]) {
		let rejectApply, resolveOldStatus;
		const applyReply = new Promise(function(resolve, reject) { rejectApply = reject; });
		const oldStatus = new Promise(function(resolve) { resolveOldStatus = resolve; });
		const harness = createHarness({
			init_status: [ prepared, prepared, oldStatus, STATUS_PENDING_READY, { __reject: 'offline after pending' } ],
			'restore_status#last': RESTORE_IDLE,
			'init_discover#last': DISCOVER,
			init_apply: [ applyReply ]
		});
		const rendered = await renderPage(harness);
		const apply = reviewedApplyButton(rendered, 'init', TOKEN);
		const waiting = confirmedClick(rendered, apply);
		await settle();
		assert.ok(apply.disabled && nodeText(rendered.body).includes('已发送应用请求'));
		assert.ok(!nodeText(rendered.body).includes('网络尚未修改'));
		await button(rendered.body, 'back-overview-prepared').click();
		await settle();
		if (!leaveBeforeReply) {
			rejectApply(new Error('late reply lost'));
			await settle();
		}
		await button(rendered.body, 'open-init').click();
		await settle();
		const form = rendered.page.form;
		const feedback = nodeText(rendered.page.feedback);
		assert.ok(form);
		if (leaveBeforeReply) {
			rejectApply(new Error('late reply lost'));
			await settle();
		}
		assert.strictEqual(harness.apiArgs('init_status').length, 3, 'a sent request always reads status after the reply');
		assert.strictEqual(rendered.page.form, form);
		assert.strictEqual(nodeText(rendered.page.feedback), feedback, 'late apply reply must not replace the form feedback');
		assert.ok(!nodeText(rendered.body).includes('刚审阅的候选管理地址'), 'the reconnect hint belongs to the overview');
		await button(rendered.body, 'back-overview-init').click();
		await settle();
		resolveOldStatus(rolled);
		await waiting;
		assert.ok(button(rendered.body, 'http-confirm'), 'an old post-apply read must not overwrite the newer overview');
		assert.ok(activeTimer(harness));
		await runPoll(harness);
		assert.ok(nodeText(rendered.body).includes('刚审阅的候选管理地址'), 'stale read must not erase a newer valid hint');
		await apply.click();
		assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ], 'a detached apply button must not submit again');
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function applyRegistrationContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const split = Object.assign({}, prepared, { job: { kind: 'init', token: TOKEN, state: 'done' } });
	const rolled = { ok: true, phase: 'rolled_back', token: TOKEN };
	for (const scenario of [
		[ prepared, { __reject: 'reply lost before job registration' } ],
		[ prepared, { ok: false, error: '后台事务尚未登记，请刷新状态核对' } ],
		[ split, { ok: true } ]
	]) {
		const harness = createHarness({
			init_status: [ prepared, scenario[0], scenario[0], STATUS_PENDING_READY, rolled ],
			'restore_status#last': RESTORE_IDLE,
			init_apply: [ scenario[1] ]
		});
		const rendered = await renderPage(harness);
		await confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
		for (let read = 0; read < 2; read++) {
			assert.ok(nodeText(rendered.body).includes('等待设备报告提交状态'));
			assert.ok(!nodeText(rendered.body).includes('尚未修改网络'));
			assert.strictEqual(button(rendered.body, 'view-candidate'), null);
			assert.strictEqual(button(rendered.body, 'http-confirm'), null);
			assert.ok(button(rendered.body, 'cancel-candidate'));
			await runPoll(harness);
		}
		assert.ok(button(rendered.body, 'http-confirm'));
		await runPoll(harness);
		assert.ok(nodeText(rendered.body).includes('已回滚'));
		assert.strictEqual(activeTimer(harness), null);
		assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
		assert.deepStrictEqual(harness.apiArgs('init_recover'), []);
		assert.strictEqual(harness.posts.length, 0);
	}

	/* A newly loaded tab sees the same snapshots without knowing about the original click. */
	const fresh = createHarness({
		init_status: [ prepared, split, STATUS_PENDING_READY ], 'restore_status#last': RESTORE_IDLE
	});
	let rendered = await renderPage(fresh);
	assert.ok(button(rendered.body, 'view-candidate'), 'a freshly prepared candidate remains reviewable');
	await runPoll(fresh);
	assert.strictEqual(button(rendered.body, 'view-candidate'), null, 'a split phase/job reply must not offer apply');
	await runPoll(fresh);
	assert.ok(button(rendered.body, 'http-confirm'));
	assert.ok(fresh.apiCalls().every(function(method) { return method === 'init_status' || method === 'restore_status'; }));

	const expired = { ok: true, phase: 'expired', token: TOKEN, prepared_expired_reason: 'cancelled-unapplied' };
	const canceled = createHarness({
		init_status: [ prepared, prepared, expired ], 'restore_status#last': RESTORE_IDLE,
		init_apply: [ { __reject: 'reply lost' } ], init_cancel: [ expired ]
	});
	rendered = await renderPage(canceled);
	await confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
	await confirmedClick(rendered, 'cancel-candidate');
	assert.deepStrictEqual(canceled.apiArgs('init_cancel'), [ [ TOKEN ] ]);
	assert.strictEqual(activeTimer(canceled), null, 'scoped cancellation ends the submitted intent once read back');
	assert.ok(!nodeText(rendered.body).includes('等待设备报告提交状态'));

	const newer = Object.assign({}, prepared, { token: 'c'.repeat(32) });
	const crossed = Object.assign({}, newer, { job: split.job });
	const replaced = createHarness({
		init_status: [ prepared, crossed, newer ], 'restore_status#last': RESTORE_IDLE,
		init_apply: [ { __reject: 'reply lost' } ]
	});
	rendered = await renderPage(replaced);
	await confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
	assert.strictEqual(button(rendered.body, 'cancel-candidate'), null, 'crossed tokens cannot identify a candidate to cancel');
	await runPoll(replaced);
	assert.ok(button(rendered.body, 'view-candidate'), 'a coherent replacement releases the old submitted intent');
	assert.deepStrictEqual(replaced.apiArgs('init_apply'), [ [ TOKEN ] ]);

	/* Exit candidates have a separate token from the current network record. */
	const prior = Object.assign({}, STATUS_CONFIRMED, { exit_candidate_available: true });
	const exit = createHarness({
		'init_status#last': prior, 'restore_status#last': RESTORE_IDLE,
		exit_apply: [ { __reject: 'exit reply lost before job registration' } ],
		exit_candidate: [ { ok: true, token: EXIT_TOKEN }, { ok: true, token: 'c'.repeat(32) } ]
	});
	rendered = await renderPage(exit);
	await confirmedClick(rendered, reviewedApplyButton(rendered, 'exit', EXIT_TOKEN));
	assert.ok(nodeText(rendered.body).includes('等待设备报告提交状态'));
	assert.strictEqual(button(rendered.body, 'view-exit-candidate'), null);
	await runPoll(exit);
	assert.ok(button(rendered.body, 'view-exit-candidate'), 'a verified replacement candidate can be reviewed');
	assert.deepStrictEqual(exit.apiArgs('exit_apply'), [ [ EXIT_TOKEN ] ]);
}

async function exitLockRefusalReloadContract() {
	const prior = Object.assign({}, STATUS_CONFIRMED, { exit_candidate_available: true });
	const harness = createHarness({
		'init_status#last': prior, 'restore_status#last': RESTORE_IDLE,
		exit_apply: [ { ok: false, error: '统一写入门禁忙、owner 失效或已有 writer 未退出' } ],
		'exit_candidate#last': { ok: true, token: EXIT_TOKEN }
	});
	let reloads = 0;
	harness.window.location.reload = function() { reloads++; };
	const rendered = await renderPage(harness);
	await confirmedClick(rendered, reviewedApplyButton(rendered, 'exit', EXIT_TOKEN));
	await runPoll(harness);
	assert.ok(nodeText(rendered.body).includes('设备可能仍在处理'));
	assert.strictEqual(button(rendered.body, 'view-exit-candidate'), null);
	const reload = button(rendered.body, 'reload-page');
	assert.ok(reload && !reload.disabled);
	const calls = harness.apiCalls();
	await reload.click();
	assert.strictEqual(reloads, 1);
	assert.deepStrictEqual(harness.apiCalls(), calls, 'reloading does not call any RPC');
	const fresh = await renderPage(harness);
	assert.ok(button(fresh.body, 'view-exit-candidate'), 'a new page can review the candidate reported by the device');
	assert.strictEqual(button(fresh.body, 'reload-page'), null);
	assert.deepStrictEqual(harness.apiCalls().slice(calls.length), [ 'init_status', 'restore_status' ]);
	assert.deepStrictEqual(harness.apiArgs('exit_apply'), [ [ EXIT_TOKEN ] ]);
}

async function reviewedReconnectAddressContract() {
	const offline = { __reject: 'old management address unreachable' };
	const rolled = { ok: true, phase: 'rolled_back', token: TOKEN };
	const harness = createHarness({
		init_status: [ STATUS_ABSENT, STATUS_ABSENT, offline, offline, STATUS_PENDING_READY, rolled, offline ],
		restore_status: [ RESTORE_IDLE, offline, offline, RESTORE_IDLE, RESTORE_IDLE, offline ],
		init_discover: [ DISCOVER ],
		init_preview: [ Object.assign({}, PREVIEW, { management_address: PREPARED.management_address }) ],
		init_prepare: [ PREPARED ],
		init_apply: [ { __reject: 'connection reset while the address changed' } ]
	});
	harness.window.location = { protocol: 'http:', port: '8080' };
	const rendered = await renderPage(harness);
	const body = rendered.body;
	await button(body, 'open-init').click();
	await settle();
	const form = rendered.page.form;
	chooseMode(form, 'separate');
	form.accessSelect.value = 'lan';
	form.defaultSelect.value = 'wan';
	form.policySelect.value = 'usbwan';
	form.mgmtUse.value = 'change';
	form.mgmtIp.value = PREPARED.management_address;
	form.mgmtPrefix.value = '24';
	await button(body, 'make-preview').click();
	findAll(body, function(node) { return node.getAttribute('id') === 'routepolicy-preview-ack'; })[0].checked = true;
	await confirmedClick(rendered, 'do-prepare');
	assert.ok(nodeText(body).includes(PREPARED.management_address));
	findAll(body, function(node) { return node.getAttribute('id') === 'routepolicy-apply-ack'; })[0].checked = true;
	await confirmedClick(rendered, 'do-apply');
	for (let read = 0; read < 2; read++) {
		assert.ok(nodeText(body).includes('状态未知') && nodeText(body).includes('刚审阅的候选管理地址'));
		assert.ok(findAll(body, function(node) {
			return node.tagName === 'a' && node.getAttribute('href') === 'http://192.0.2.9:8080/admin/services/routepolicy/wizard';
		}).length);
		assert.strictEqual(rendered.page.status.phase, 'absent');
		assert.strictEqual(button(body, 'http-confirm'), null, 'candidate address cannot authorize confirmation');
		await runPoll(harness);
	}
	assert.ok(button(body, 'http-confirm'));
	assert.ok(!nodeText(body).includes('刚审阅的候选管理地址'));
	await runPoll(harness);
	assert.ok(nodeText(body).includes('已回滚'));
	await button(body, 'refresh-status').click();
	assert.ok(nodeText(body).includes('状态未知'));
	assert.ok(!nodeText(body).includes('刚审阅的候选管理地址'), 'terminal status discards the reviewed address hint');
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
	assert.strictEqual(harness.posts.length, 0);
}

async function reviewedReconnectRetiredContract() {
	const offline = { __reject: 'offline' };
	const failed = { kind: 'init', token: TOKEN, state: 'failed' };
	for (const [ source, status, keep ] of [
		[ 'poll', { phase: 'rolling_back' } ],
		[ 'poll', { phase: 'applying', remaining_seconds: 45, failed_stage: 'reload:firewall' } ],
		[ 'poll', { phase: 'applying', remaining_seconds: 45, job: failed } ],
		[ 'partial', Object.assign({}, STATUS_PENDING_WAIT, { job: STATUS_APPLYING.job, remaining_seconds: 20, failed_stage: 'confirmation-window' }) ],
		[ 'poll', { phase: 'pending', remaining_seconds: 0 } ],
		[ 'poll', { phase: 'applying', remaining_seconds: 0 } ],
		[ 'partial', { phase: 'conflict' } ],
		[ 'partial', { phase: 'rolled_back' } ],
		[ 'partial', { phase: 'applying', remaining_seconds: 0 } ],
		[ 'partial', { phase: 'prepared', job: failed } ],
		[ 'apply', { phase: 'rolled_back' } ],
		[ 'apply', { phase: 'rolling_back' } ],
		[ 'apply', { phase: 'conflict' } ],
		[ 'apply', { phase: 'prepared', job: failed } ],
		[ 'apply', { phase: 'applying', remaining_seconds: 42 }, true ],
		[ 'poll', STATUS_PENDING_WAIT, true ],
		[ 'poll', Object.assign({}, STATUS_PENDING_WAIT, { job: STATUS_APPLYING.job }), true ],
		[ 'apply', { phase: 'rolled_back', token: EXIT_TOKEN }, true ]
	]) {
		const current = Object.assign({ ok: true, token: TOKEN }, status);
		const harness = createHarness({
			init_status: [ STATUS_ABSENT, source === 'apply' ? offline : current, offline ],
			restore_status: [ RESTORE_IDLE, source === 'poll' ? RESTORE_IDLE : offline, offline ],
			init_apply: [ source === 'apply' ? current : { ok: true } ]
		});
		const rendered = await renderPage(harness);
		await confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
		await runPoll(harness);
		const text = nodeText(rendered.body);
		assert.ok(text.includes('状态未知'));
		assert.strictEqual(text.includes('重新登录'), !!keep, source + '/' + status.phase);
		assert.strictEqual(findAll(rendered.body, n => n.tagName === 'a' && String(n.getAttribute('href')).includes(PREPARED.management_address)).length, keep ? 1 : 0);
		assert.strictEqual(button(rendered.body, 'http-confirm'), null);
		assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function finalReplyOfflineContract() {
	const offline = { __reject: 'offline' };
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	for (const cancel of [ true, false ]) {
		for (const token of [ TOKEN, EXIT_TOKEN ]) {
			const reply = cancel
				? { ok: true, token, phase: 'expired', prepared_expired_reason: 'cancelled-unapplied' }
				: { ok: true, token, phase: 'confirmed' };
			const harness = createHarness({
				init_status: [ prepared, cancel ? prepared : STATUS_PENDING_READY, offline, offline ],
				restore_status: [ RESTORE_IDLE, RESTORE_IDLE, offline, offline ],
				init_apply: [ { __reject: 'response lost' } ], init_cancel: [ reply ]
			});
			const rendered = await renderPage(harness);
			await confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
			if (cancel)
				await confirmedClick(rendered, 'cancel-candidate');
			else {
				harness.setPostReply(reply);
				await button(rendered.body, 'http-confirm').click();
				await settle();
			}
			for (let read = 0; read < 2; read++) {
				if (read) await runPoll(harness);
				assert.ok(nodeText(rendered.body).includes('状态未知'));
				assert.strictEqual(button(rendered.body, 'http-confirm'), null);
				assert.strictEqual(findAll(rendered.body, n => n.tagName === 'a' &&
					String(n.getAttribute('href')).includes(PREPARED.management_address)).length,
					token === TOKEN ? 0 : 1, reply.phase + ' must retire only its own address');
			}
			assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
			assert.deepStrictEqual(harness.apiArgs('init_cancel'), cancel ? [ [ TOKEN ] ] : []);
			assert.strictEqual(harness.posts.length, cancel ? 0 : 1);
		}
	}
}

async function visibleReconnectContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const offline = { ok: false };
	const link = rendered => findAll(rendered.body, n => n.tagName === 'a' &&
		String(n.getAttribute('href')).includes(PREPARED.management_address)).length > 0;
	for (const phase of [ 'rolled_back', 'rolling_back', 'conflict', 'prepared', 'expired' ]) {
		const cancel = phase === 'expired';
		for (const token of [ TOKEN, EXIT_TOKEN ]) {
			let answer, finish;
			const reply = new Promise(resolve => { answer = resolve; });
			const status = new Promise(resolve => { finish = resolve; });
			const harness = createHarness({
				init_status: cancel ? [ prepared, prepared, offline, status ] : [ prepared, status, status ],
				'restore_status#last': RESTORE_IDLE,
				init_apply: [ cancel ? { __reject: 'lost' } : reply ], init_cancel: [ reply ]
			});
			const rendered = await renderPage(harness);
			let action = confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
			if (cancel) {
				await action;
				action = confirmedClick(rendered, 'cancel-candidate');
				await settle();
				await runPoll(harness);
			} else {
				await settle();
				await button(rendered.body, 'back-overview-prepared').click();
			}
			await settle();
			assert.ok(link(rendered), 'show the reviewed address while there is no reply');
			answer({ ok: true, token, phase, job: cancel ? undefined : { kind: 'init', state: 'failed', token } });
			await settle();
			assert.strictEqual(link(rendered), token !== TOKEN, phase + ' before the status reply');
			finish(offline);
			await action;
			await settle();
			assert.strictEqual(link(rendered), token !== TOKEN, phase + ' after disconnect');
			assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
			assert.deepStrictEqual(harness.apiArgs('init_cancel'), cancel ? [ [ TOKEN ] ] : []);
			assert.strictEqual(harness.posts.length, 0);
		}
	}
}

async function delayedDeclarationContract() {
	for (const state of [
		{ phase: 'rolled_back' }, { remaining_seconds: 0 }, { failed_stage: 'runtime-verify' },
		{ job: { kind: 'init', token: TOKEN, state: 'running' } }, { http_confirmation_ready: false },
		{ management_address: '192.0.2.99' }, { token: EXIT_TOKEN }, { ok: false }
	]) {
		let release;
		const declaration = new Promise(resolve => { release = resolve; });
		const harness = createHarness({
			init_status: [ STATUS_PENDING_READY, Object.assign({}, STATUS_PENDING_READY, state), STATUS_PENDING_READY ],
			restore_status: [ RESTORE_IDLE, declaration, RESTORE_IDLE ]
		});
		const rendered = await renderPage(harness);
		const previous = button(rendered.body, 'http-confirm');
		assert.ok(previous);
		await runPoll(harness);
		assert.ok(!nodeText(rendered.body).includes('重新登录') && !button(rendered.body, 'http-confirm'), JSON.stringify(state));
		await previous.click();
		assert.strictEqual(harness.posts.length, 0, 'a detached confirm control cannot post');
		release({ ok: false });
		await settle();
		assert.ok(nodeText(rendered.body).includes('状态未知'));
		await runPoll(harness);
		assert.ok(button(rendered.body, 'http-confirm'), 'both fresh replies restore the current controls');
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function partialStatusActionContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	for (const first of [ 'restore', 'init' ]) {
		const changed = first === 'init' ? { ok: true, phase: 'rolled_back', token: TOKEN }
			: Object.assign({}, RESTORE_IDLE, { declaration_phase: 'installed', init_token: TOKEN });
		const replies = [ { __reject: 'lost' }, { ok: false }, null, changed ];
		if (first === 'init')
			replies.push(Object.assign({}, prepared, { job: { kind: 'init', state: 'running', token: TOKEN } }));
		for (const early of replies) {
			for (const cancel of [ false, true ]) {
				let release;
				const late = new Promise(resolve => { release = resolve; });
				const initial = cancel ? prepared : STATUS_PENDING_READY;
				const harness = createHarness({
					init_status: [ initial, first === 'init' ? early : late, initial ],
					restore_status: [ RESTORE_IDLE, first === 'restore' ? early : late, RESTORE_IDLE ]
				});
				const view = await renderPage(harness);
				const action = cancel ? 'cancel-candidate' : 'http-confirm';
				const old = button(view.body, action);
				const request = cancel && old.click();
				const accept = cancel && button(view.root, 'confirmation-accept');
				await runPoll(harness);
				if (cancel) {
					accept.click();
					await request;
				} else {
					await old.click();
				}
				const label = first + ' first / ' + action + ' / ' + JSON.stringify(early);
				assert.deepStrictEqual(harness.apiArgs('init_cancel'), [], label);
				assert.strictEqual(harness.posts.length, 0, label);
				assert.strictEqual(button(view.body, action), null, label);
				assert.ok(!nodeText(view.body).includes('可立即确认'), label);
				release(first === 'init' ? RESTORE_IDLE : initial);
				await settle();
				if (early && early.ok)
					await button(view.body, 'refresh-status').click();
				else
					await runPoll(harness);
				assert.ok(button(view.body, action), 'a fresh pair restores the action');
				if (cancel)
					await confirmedClick(view, action);
				else
					await button(view.body, action).click();
				assert.deepStrictEqual(harness.apiArgs('init_cancel'), cancel ? [ [ TOKEN ] ] : []);
				assert.strictEqual(harness.posts.length, cancel ? 0 : 1);
			}
		}
	}
}

async function interruptedOverviewContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const lost = { __reject: 'declaration lost' };
	for (const early of [ lost, RESTORE_IDLE ]) {
		const harness = createHarness({
			'init_status#last': prepared, restore_status: [ RESTORE_IDLE, early, RESTORE_IDLE ]
		});
		const view = await renderPage(harness);
		const cancel = button(view.body, 'cancel-candidate').click();
		await runPoll(harness);
		await runPoll(harness);
		await acceptConfirmation(view, cancel);
		assert.deepStrictEqual(harness.apiArgs('init_cancel'), early === lost ? [] : [ [ TOKEN ] ],
			'only an uninterrupted review can survive repeated reads');
	}
	let release;
	const network = new Promise(resolve => { release = resolve; });
	const harness = createHarness({
		init_status: [ prepared, STATUS_PENDING_READY, network, STATUS_PENDING_READY ],
		restore_status: [ RESTORE_IDLE, RESTORE_IDLE, lost, RESTORE_IDLE ],
		init_apply: [ { __reject: 'disconnected' } ]
	});
	const view = await renderPage(harness);
	await confirmedClick(view, reviewedApplyButton(view, 'init', TOKEN));
	const previous = button(view.body, 'http-confirm');
	await runPoll(harness);
	assert.ok(nodeText(view.body).includes('刚审阅的候选管理地址'));
	assert.strictEqual(button(view.body, 'http-confirm'), null);
	release({ ok: true, phase: 'rolled_back', token: TOKEN });
	await settle();
	assert.ok(!nodeText(view.body).includes('刚审阅的候选管理地址'));
	await runPoll(harness);
	await previous.click();
	assert.strictEqual(harness.posts.length, 0, 'restoring the same identity cannot revive an old callback');
	await button(view.body, 'http-confirm').click();
	assert.strictEqual(harness.posts.length, 1);
}

function rollbackReport(phase, kind = 'init', token = TOKEN) {
	return { ok: true, phase, token, failed_stage: 'reload:firewall', stage: 'reload:odhcpd',
		job: { kind, token, state: 'failed', error: '<b>worker failed</b>' },
		...(phase === 'conflict' ? {
			conflicts: 'pending:dhcp.lan.ignore\npending-service:dnsmasq:dhcp', deferred_services: 'dnsmasq:dhcp'
		} : {}) };
}

function checkPartialRecovery(view, phase) {
	const text = nodeText(view.body);
	const details = phase === 'conflict' ? [ '冲突', 'pending:dhcp.lan.ignore', '配置包 dhcp', '暂缓重载 dnsmasq' ]
		: [ phase === 'rolling_back' ? '回滚中' : '已回滚' ];
	for (const value of [ '状态未知', '防火墙', 'reload:firewall', 'reload:odhcpd', '<b>worker failed</b>', ...details ])
		assert.ok(text.includes(value), 'missing partial network evidence: ' + value);
	assert.ok(!text.includes('firewall-check') && !text.includes('init / running'));
	assert.ok(!findAll(view.body, n => n.tagName === 'a' || (n.html && n.html.includes('<b>'))).length);
	for (const action of [ 'init-recover', 'restore-recover', 'http-confirm', 'restart-init' ])
		assert.strictEqual(button(view.body, action), null);
}

async function partialRecoveryContract() {
	for (const phase of [ 'conflict', 'rolling_back', 'rolled_back' ]) {
		for (const first of [ 'network', 'declaration' ]) {
			let release;
			const late = new Promise(resolve => { release = resolve; });
			const report = rollbackReport(phase);
			const lost = { ok: false };
			const initial = { ok: true, token: TOKEN, phase: 'applying', stage: 'firewall-check',
				job: { kind: 'init', token: TOKEN, state: 'running' } };
			const harness = createHarness({
				init_status: [ initial, first === 'network' ? report : late, report, report ],
				restore_status: [ RESTORE_IDLE, first === 'network' ? late : lost, { __reject: 'lost' }, RESTORE_IDLE ]
			});
			const view = await renderPage(harness);
			await runPoll(harness);
			if (first === 'network') checkPartialRecovery(view, phase);
			release(first === 'network' ? lost : report);
			await settle();
			checkPartialRecovery(view, phase);
			await runPoll(harness);
			checkPartialRecovery(view, phase);
			await runPoll(harness);
			assert.ok(!nodeText(view.body).includes('状态未知'));
			assert.strictEqual(!!button(view.body, 'init-recover'), phase === 'conflict');
			assert.ok(harness.apiCalls().every(method => [ 'init_status', 'restore_status' ].includes(method)));
			assert.strictEqual(harness.posts.length, 0);
		}
	}
}

async function directRecoveryContract() {
	for (const phase of [ 'conflict', 'rolling_back', 'rolled_back' ]) {
		for (const kind of [ 'init', 'exit' ]) {
			let release;
			const token = kind === 'init' ? TOKEN : EXIT_TOKEN;
			const initial = kind === 'init' ? { ok: true, phase: 'prepared', token }
				: Object.assign({}, STATUS_CONFIRMED, { exit_candidate_available: true });
			const report = rollbackReport(phase, kind, token);
			const harness = createHarness({ init_status: [ initial, new Promise(resolve => { release = resolve; }), { ok: false }, report ],
				'restore_status#last': RESTORE_IDLE, [kind + '_apply']: [ report ] });
			const view = await renderPage(harness);
			const applying = confirmedClick(view, reviewedApplyButton(view, kind, token));
			await settle();
			checkPartialRecovery(view, phase);
			assert.ok(!nodeText(view.root).includes('已受理') && !nodeText(view.root).includes('设备已接收请求'));
			release({ ok: false });
			await applying;
			await runPoll(harness);
			checkPartialRecovery(view, phase);
			await runPoll(harness);
			assert.ok(!nodeText(view.body).includes('状态未知'));
			assert.deepStrictEqual(harness.apiArgs(kind + '_apply'), [ [ token ] ]);
			assert.strictEqual(harness.posts.length, 0);
		}
	}
}

async function delayedApplyEvidenceContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const running = { kind: 'init', token: TOKEN, state: 'running' };
	const failed = { ...prepared, job: { ...running, state: 'failed', error: '配置基线已变化' } };
	const ready = { ...STATUS_PENDING_READY, remaining_seconds: 1 };
	for (const [ seen, reply, expected ] of [
		[ prepared, failed, failed.job.error ],
		[ { ...prepared, job: running }, failed, failed.job.error ],
		[ ready, { ...STATUS_PENDING_WAIT, remaining_seconds: 0 }, '确认窗口已结束' ],
		[ { ...STATUS_PENDING_WAIT, remaining_seconds: 0 }, { ...STATUS_PENDING_WAIT, job: running }, '确认窗口已结束' ],
		[ { ...STATUS_PENDING_WAIT, failed_stage: 'confirmation-window' }, { ...STATUS_PENDING_WAIT, job: running }, 'confirmation-window' ],
		[ ready, { ...STATUS_PENDING_WAIT, failed_stage: 'confirmation-window', job: running }, 'confirmation-window' ]
	]) {
		let send, finish;
		const harness = createHarness({
			init_status: [ prepared, seen, new Promise(resolve => { finish = resolve; }), { ok: false } ],
			'restore_status#last': RESTORE_IDLE,
			init_apply: [ new Promise(resolve => { send = resolve; }) ]
		});
		const view = await renderPage(harness);
		const applying = confirmedClick(view, reviewedApplyButton(view, 'init', TOKEN));
		await settle();
		await button(view.body, 'back-overview-prepared').click();
		await settle();
		const oldConfirm = button(view.body, 'http-confirm');
		assert.strictEqual(!!oldConfirm, seen === ready);
		send(reply);
		await settle();
		if (oldConfirm) await oldConfirm.click();
		for (const step of [ 'reading', 'offline', 'poll' ]) {
			if (step === 'offline') { finish({ ok: false }); await applying; }
			if (step === 'poll') await runPoll(harness);
			assert.strictEqual(harness.posts.length, 0, 'a stale confirmation must not post');
			assert.ok(nodeText(view.body).includes(expected), step + ': ' + expected);
			assert.strictEqual(button(view.body, 'http-confirm'), null);
			assert.ok(!findAll(view.body, n => n.tagName === 'a').length);
		}
		assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
	}
}

async function delayedExitEvidenceContract() {
	const prior = { ...STATUS_CONFIRMED, exit_candidate_available: true };
	const job = { kind: 'exit', token: EXIT_TOKEN, state: 'running' };
	const failed = { ...prior, job: { ...job, state: 'failed', error: '退出候选的原值或服务状态已变化' } };
	const conflict = rollbackReport('conflict', 'exit', EXIT_TOKEN);
	for (const [ seen, reply ] of [
		[ null, failed ], [ prior, failed ], [ prior, conflict ], [ { ...prior, job }, conflict ],
		[ { ...prior, phase: 'rolled_back', job: { ...job, token: TOKEN, state: 'failed' } }, conflict ],
		[ { ...prior, job }, rollbackReport('rolling_back', 'exit', EXIT_TOKEN) ]
	]) {
		let send;
		const harness = createHarness({
			init_status: [ seen && seen.phase === 'rolled_back' ? seen : prior, ...(seen ? [ seen ] : []), { ok: false }, { ok: false } ],
			'restore_status#last': RESTORE_IDLE, 'exit_candidate#last': EXIT_PREPARED,
			exit_apply: [ new Promise(resolve => { send = resolve; }) ]
		});
		const view = await renderPage(harness);
		const applying = confirmedClick(view, reviewedApplyButton(view, 'exit', EXIT_TOKEN));
		await settle();
		if (seen) {
			await button(view.body, 'back-overview-prepared').click();
			await settle();
		}
		send(reply);
		await applying;
		for (let read = 0; read < 2; read++) {
			if (read) await runPoll(harness);
			assert.ok(nodeText(view.body).includes(reply.job.error), reply.job.error);
			assert.ok(!nodeText(view.root).includes('设备已接收请求'));
			if (reply !== failed) {
				checkPartialRecovery(view, reply.phase);
				assert.ok(nodeText(view.body).includes('接管前'));
			}
			else assert.ok(nodeText(view.body).includes('模式已确认'));
			assert.strictEqual(button(view.body, 'do-apply'), null);
		}
		assert.deepStrictEqual(harness.apiArgs('exit_apply'), [ [ EXIT_TOKEN ] ]);
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function interleavedApplyErrorContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const exit = { ...STATUS_CONFIRMED, exit_candidate_available: true };
	const replacement = { ...prepared, token: 'c'.repeat(32) };
	for (const [ kind, observed ] of [ [ 'init', prepared ], [ 'exit', exit ], [ 'init', STATUS_PENDING_READY ], [ 'init', replacement ] ]) {
		let release;
		const token = kind === 'init' ? TOKEN : EXIT_TOKEN;
		const harness = createHarness({
			init_status: [ kind === 'init' ? prepared : exit, observed, observed ], 'restore_status#last': RESTORE_IDLE,
			'exit_candidate#last': { ok: true, token: EXIT_TOKEN },
			[kind + '_apply']: [ new Promise(resolve => { release = resolve; }) ]
		});
		const view = await renderPage(harness);
		const applying = confirmedClick(view, reviewedApplyButton(view, kind, token));
		await settle();
		await button(view.body, 'back-overview-prepared').click();
		await settle();
		const error = '<b>另一个配置或运行态写入正在进行</b>';
		release({ ok: false, error });
		await applying;
		assert.strictEqual(nodeText(view.page.feedback).includes(error), observed !== replacement,
			kind + ' refusal belongs to the live submission, independent of its status snapshot');
		assert.strictEqual(view.page.status.token, observed.token);
		assert.strictEqual(!!button(view.body, 'http-confirm'), observed === STATUS_PENDING_READY);
		assert.strictEqual(button(view.body, 'do-apply'), null);
		assert.deepStrictEqual(harness.apiArgs(kind + '_apply'), [ [ token ] ]);
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function interleavedRecoveryContract() {
	for (const phase of [ 'absent', 'prepared', 'applying', 'pending', 'rolled_back', 'other' ]) {
		let release;
		const prepared = { ok: true, phase: 'prepared', token: TOKEN };
		const read = phase === 'absent' ? STATUS_ABSENT : phase === 'other'
			? Object.assign({}, STATUS_PENDING_READY, { token: EXIT_TOKEN, management_address: '192.0.2.21' })
			: Object.assign({}, STATUS_PENDING_READY, { phase, stage: 'overview-step' });
		const harness = createHarness({ init_status: [ prepared, read, { ok: false } ],
			restore_status: [ RESTORE_IDLE, { ok: false }, { ok: false } ],
			init_apply: [ new Promise(resolve => { release = resolve; }) ] });
		const view = await renderPage(harness);
		const applying = confirmedClick(view, reviewedApplyButton(view, 'init', TOKEN));
		await settle();
		await button(view.body, 'back-overview-prepared').click();
		await settle();
		release(rollbackReport('conflict'));
		await applying;
		if (phase === 'rolled_back' || phase === 'other') {
			assert.ok(!nodeText(view.body).includes('worker failed'));
			assert.ok(nodeText(view.body).includes(phase === 'rolled_back' ? 'overview-step' : read.management_address));
		}
		else checkPartialRecovery(view, 'conflict');
		assert.strictEqual(harness.posts.length, 0);
		assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
	}
}

async function damagedReplyContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const corrupt = { ok: true, operation: 'init-status', phase: 'corrupt', phase_error: 'phase-missing', message: '初始化事务记录损坏 <保留>' };
	const lost = { ok: false };
	let release;
	const delayed = new Promise(resolve => { release = resolve; });
	const harness = createHarness({
		init_status: [ prepared, delayed, lost, STATUS_PENDING_READY ], 'restore_status#last': RESTORE_IDLE, init_apply: [ corrupt ]
	});
	const view = await renderPage(harness);
	const applying = confirmedClick(view, reviewedApplyButton(view, 'init', TOKEN));
	await settle();
	for (const step of [ 'waiting', 'failed', 'poll' ]) {
		if (step === 'failed') { release(lost); await applying; }
		if (step === 'poll') await runPoll(harness);
		const msg = nodeText(view.root);
		assert.ok(msg.includes('phase-missing') && msg.includes(corrupt.message), step + ' must preserve the damage report');
		assert.ok(!msg.includes('已受理') && !msg.includes('设备已接收请求'));
		assert.ok(!findAll(view.root, n => n.tagName === 'a' || (n.html && n.html.includes('<保留>'))).length);
		assert.strictEqual(button(view.body, 'http-confirm'), null);
	}
	await runPoll(harness);
	assert.ok(button(view.body, 'http-confirm') && !nodeText(view.root).includes('phase-missing'));
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
	assert.strictEqual(harness.posts.length, 0);

	// The submitted candidate was replaced before its reply arrived.
	const replacement = Object.assign({}, STATUS_PENDING_READY, { token: EXIT_TOKEN, management_address: '192.0.2.21' });
	const other = createHarness({ init_status: [ prepared ], 'init_status#last': replacement, 'restore_status#last': RESTORE_IDLE,
		init_apply: [ new Promise(resolve => { release = resolve; }) ] });
	const fresh = await renderPage(other);
	const waiting = confirmedClick(fresh, reviewedApplyButton(fresh, 'init', TOKEN));
	await settle();
	await button(fresh.body, 'back-overview-prepared').click();
	await settle();
	assert.ok(button(fresh.body, 'http-confirm'));
	release(corrupt);
	await waiting;
	assert.ok(!nodeText(fresh.root).includes('phase-missing') && !nodeText(fresh.root).includes('已受理'));
	assert.ok(nodeText(fresh.body).includes(replacement.management_address) && button(fresh.body, 'http-confirm'));
	assert.strictEqual(other.posts.length, 0);
}

async function damagedDeclarationContract() {
	const corrupt = { ok: true, phase: 'corrupt', phase_error: 'phase-missing' };
	for (const candidate_pending of [ true, false ]) {
		const installed = Object.assign({}, RESTORE_IDLE, { declaration_phase: 'installed', init_token: TOKEN, candidate_pending });
		const harness = createHarness({ init_status: [ corrupt, { ok: true, phase: 'rolled_back', token: TOKEN } ],
			'restore_status#last': installed });
		const view = await renderPage(harness);
		const msg = nodeText(view.body);
		assert.ok(msg.includes('phase-missing') && msg.includes('installed') && msg.includes('声明等待'));
		assert.ok(!msg.includes('可在“导入恢复”中查看'));
		assert.ok(button(view.body, 'open-restore').disabled);
		for (const action of [ 'init-recover', 'restore-recover', 'http-confirm', 'do-apply' ])
			assert.strictEqual(button(view.body, action), null);
		await button(view.body, 'refresh-status').click();
		assert.ok(button(view.body, 'restore-recover'));
		assert.ok(harness.apiCalls().every(method => [ 'init_status', 'restore_status' ].includes(method)));
	}
}

async function recoveryBeforeWorkerExitContract() {
	// An incomplete or unrelated job is not proof of this action's outcome,
	// but a running writer still precludes recovery and new submissions.
	for (const token of [ undefined, EXIT_TOKEN ]) {
		for (const phase of [ 'conflict', 'rolled_back', 'confirmed', 'expired' ]) {
			const status = { ok: true, phase, token: TOKEN, confirmation_error: 'check', job: { state: 'running', kind: 'init', token } };
			const restore = Object.assign({}, RESTORE_IDLE, { declaration_phase: 'installed', init_token: TOKEN });
			const harness = createHarness({ init_status: [ status ], restore_status: [ restore ] });
			const view = await renderPage(harness);
			assert.ok(activeTimer(harness));
			for (const action of [ 'init-recover', 'restore-recover', 'restart-init', 'confirm-finish' ])
				assert.strictEqual(button(view.body, action), null);
		}
	}

	for (const phase of [ 'rolled_back', 'conflict' ]) {
		const prepared = { ok: true, phase: 'prepared', token: TOKEN };
		const running = { ok: true, phase, token: TOKEN, job: { kind: 'init', token: TOKEN, state: 'running' },
			failed_stage: 'reload:firewall', stage: 'reload:odhcpd' };
		if (phase === 'conflict')
			Object.assign(running, { conflicts: 'pending:dhcp.lan.ignore\npending-service:dnsmasq:dhcp', deferred_services: 'dnsmasq:dhcp' });
		const finished = Object.assign({}, running, { job: Object.assign({}, running.job, { state: 'failed' }) });
		const installed = Object.assign({}, RESTORE_IDLE, { declaration_phase: 'installed', init_token: TOKEN });
		const harness = createHarness({ init_status: [ prepared, running, running, finished ],
			'restore_status#last': installed, init_apply: [ { ok: true } ] });
		const view = await renderPage(harness);
		await confirmedClick(view, reviewedApplyButton(view, 'init', TOKEN));
		for (let read = 0; read < 2; read++) {
			if (read) await runPoll(harness);
			const msg = nodeText(view.body);
			const required = phase === 'conflict' ? [ '冲突处理', '配置包 dhcp', '暂缓重载 dnsmasq' ] : [ '已回滚', '变更前的管理地址' ];
			for (const text of [ '防火墙', '最后记录', '声明等待', 'installed', '收尾', ...required ])
				assert.ok(msg.includes(text), phase + ' is missing ' + text);
			assert.ok(!msg.includes('设备尚未报告明确进度'));
			assert.ok(button(view.body, 'open-init').disabled);
			assert.strictEqual(button(view.body, 'init-recover'), null);
			assert.strictEqual(button(view.body, 'restore-recover'), null);
		}
		await runPoll(harness);
		assert.ok(button(view.body, phase === 'conflict' ? 'init-recover' : 'restore-recover'));
		assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function reconnectEvidenceContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const ready = Object.assign({}, STATUS_PENDING_READY, { job: { kind: 'init', token: TOKEN, state: 'done' } });
	const lost = { ok: false };
	const address = '192.0.2.11';
	const other = Object.assign({}, ready, { token: EXIT_TOKEN, management_address: address,
		job: { kind: 'init', token: EXIT_TOKEN, state: 'done' } });
	const corrupt = { ok: true, phase: 'corrupt', phase_error: 'phase-missing', message: '初始化事务记录损坏，<保留记录>' };
	const links = view => findAll(view.body, n => n.tagName === 'a').map(n => n.getAttribute('href'));
	const url = ip => 'http://' + ip + ':8080/admin/services/routepolicy/wizard';
	async function applied(network, declaration) {
		const harness = createHarness({
			init_status: [ prepared, ready, ...network ],
			restore_status: [ RESTORE_IDLE, RESTORE_IDLE, ...declaration ],
			init_apply: [ { ok: true } ]
		});
		harness.window.location = { protocol: 'http:', port: '8080' };
		const view = await renderPage(harness);
		await confirmedClick(view, reviewedApplyButton(view, 'init', TOKEN));
		assert.ok(links(view).includes(url(ready.management_address)));
		return { view, harness };
	}

	for (const status of [
		Object.assign({}, prepared, { token: EXIT_TOKEN }), other,
		Object.assign({}, other, { phase: 'rolled_back', failed_stage: 'runtime-verify' }),
		Object.assign({}, ready, { management_address: address }), corrupt
	]) {
		for (const networkFirst of [ true, false ]) {
			let release;
			const late = new Promise(resolve => { release = resolve; });
			const { view, harness } = await applied([ networkFirst ? status : late, status ],
				[ networkFirst ? late : lost, RESTORE_IDLE ]);
			await runPoll(harness);
			if (networkFirst)
				assert.deepStrictEqual(links(view), [], status.phase + ' supersedes the old address immediately');
			release(networkFirst ? lost : status);
			await settle();
			assert.deepStrictEqual(links(view), []);
			assert.strictEqual(button(view.body, 'http-confirm'), null);
			if (status === corrupt) assert.ok(nodeText(view.body).includes('phase-missing'));
			await runPoll(harness);
			assert.deepStrictEqual(links(view), status.phase === 'pending' ? [ url(address) ] : []);
			assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
			assert.strictEqual(harness.posts.length, 0);
		}
	}

	for (const kind of [ 'init', 'exit' ]) {
		let release;
		const delayed = new Promise(resolve => { release = resolve; });
		const initial = kind === 'init' ? prepared : Object.assign({}, STATUS_CONFIRMED, { exit_candidate_available: true });
		const damage = Object.assign({}, corrupt, { source_bootstrap: true });
		const reader = createHarness({ init_status: [ initial, damage, initial ], 'restore_status#last': RESTORE_IDLE,
			[kind + '_candidate']: [ delayed ] });
		const screen = await renderPage(reader);
		const pending = button(screen.body, kind === 'init' ? 'view-candidate' : 'view-exit-candidate').click();
		await runPoll(reader);
		assert.ok(nodeText(screen.body).includes('phase-missing') && nodeText(screen.body).includes('启动引导进行中'));
		assert.ok(!findAll(screen.body, n => n.html && n.html.includes(corrupt.message)).length);
		await button(screen.body, 'refresh-status').click();
		release(kind === 'init' ? PREPARED : EXIT_PREPARED);
		await pending;
		assert.strictEqual(screen.page.current, 'overview', 'a delayed candidate must not reopen after damaged state');
		assert.strictEqual(button(screen.body, 'do-apply'), null);
		assert.deepStrictEqual(reader.apiArgs(kind + '_apply'), []);
	}

	const { view, harness } = await applied([ corrupt, lost ], [ RESTORE_IDLE, lost ]);
	await runPoll(harness);
	assert.ok(nodeText(view.body).includes('phase-missing') && nodeText(view.body).includes(corrupt.message));
	assert.ok(!nodeText(view.body).includes('等待设备报告提交状态'));
	assert.strictEqual(button(view.body, 'http-confirm'), null);
	assert.ok(button(view.body, 'open-init').disabled);
	await button(view.body, 'refresh-status').click();
	assert.deepStrictEqual(links(view), []);
	assert.strictEqual(harness.posts.length, 0);

	for (const reply of [ ready, Object.assign({}, ready, { confirmation_error: '运行核验失败' }),
		Object.assign({}, ready, { management_address: address }), other, Object.assign({}, ready, { remaining_seconds: 0 }) ]) {
		const { view, harness } = await applied([ reply, lost ], [ RESTORE_IDLE, lost ]);
		harness.setPostReply({ ok: false, error: reply.confirmation_error || '会话地址不符' });
		await button(view.body, 'http-confirm').click();
		const same = reply.token === TOKEN && reply.management_address === ready.management_address && reply.remaining_seconds > 0;
		if (same) assert.ok(button(view.body, 'http-confirm'));
		await runPoll(harness);
		assert.deepStrictEqual(links(view), same ? [ url(ready.management_address) ] : []);
		assert.strictEqual(button(view.body, 'http-confirm'), null);
		assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
		assert.strictEqual(harness.posts.length, 1);
	}
}

async function answeredConfirmContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const offline = { __reject: 'offline' };
	for (const reply of [
		{ ok: false, error: '连通性确认已超时；本事务字段已恢复' },
		{ ok: false, error: '连通性确认已超时；恢复有冲突，需人工处理' },
		{ ok: false, error: '不能确认上次启动的事务；本事务字段已恢复' },
		{ ok: false, error: '确认来源地址与候选管理地址不符' },
		{ ok: false, token: EXIT_TOKEN, error: 'other transaction' },
		STATUS_CONFIRMED
	]) {
		let release;
		const delayed = new Promise(resolve => { release = resolve; });
		const other = reply.token === EXIT_TOKEN;
		const harness = createHarness({
			init_status: [ prepared, Object.assign({}, STATUS_PENDING_READY, { remaining_seconds: 1 }), delayed, offline, STATUS_PENDING_READY ],
			restore_status: [ RESTORE_IDLE, RESTORE_IDLE, offline, offline, RESTORE_IDLE ],
			init_apply: [ { __reject: 'response lost' } ]
		});
		const rendered = await renderPage(harness);
		await confirmedClick(rendered, reviewedApplyButton(rendered, 'init', TOKEN));
		const hasLink = () => findAll(rendered.body, n => n.tagName === 'a' &&
			String(n.getAttribute('href')).includes(PREPARED.management_address)).length > 0;
		assert.ok(hasLink());
		harness.setPostReply(reply);
		const confirming = button(rendered.body, 'http-confirm').click();
		await settle();
		if (!other) {
			assert.ok(!hasLink() && !nodeText(rendered.body).includes('可立即确认'), 'stale login during recheck');
			if (!reply.ok) assert.ok(nodeText(rendered.page.feedback).includes(reply.error));
		}
		release({ ok: false });
		await confirming;
		for (let i = 0; i < 2; i++) {
			if (i) await runPoll(harness);
			assert.ok(nodeText(rendered.body).includes('状态未知'));
			assert.strictEqual(hasLink(), other, 'only the answered transaction loses its offline hint');
		}
		if (reply.error === '确认来源地址与候选管理地址不符') {
			await runPoll(harness);
			assert.ok(hasLink() && button(rendered.body, 'http-confirm'), 'a new pending read permits a retry');
		}
		assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
		assert.strictEqual(harness.posts.length, 1);
	}
}

async function unattributedRecoveryContract() {
	for (const phase of [ 'rolled_back', 'conflict', 'rolling_back' ]) {
		const harness = createHarness({ init_status: [ { ok: true, phase, token: TOKEN, management_address: '', stage: 'reload:odhcpd' } ],
			restore_status: [ RESTORE_IDLE ] });
		const rendered = await renderPage(harness);
		const text = nodeText(rendered.body);
		assert.ok(text.includes('当前地址未知') && text.includes('接管前') && text.includes('变更前的管理地址'));
		assert.ok(!text.includes('候选已撤回') && !text.includes('重新登录'));
		assert.deepStrictEqual(harness.apiCalls(), [ 'init_status', 'restore_status' ]);
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function discoveryTextContract() {
	const device = 'floor&amp;room', prior = 'old&amp;metric';
	const discover = JSON.parse(JSON.stringify(DISCOVER));
	discover.netifd.interface[1].l3_device = device;
	discover.observations.warning = 'note&amp;test';
	const harness = createHarness({ init_status: [ STATUS_ABSENT ], restore_status: [ RESTORE_IDLE ], init_discover: [ discover ] });
	const rendered = await renderPage(harness);
	const literal = value => {
		assert.ok(nodeText(rendered.body).includes(value), value);
		assert.ok(!findAll(rendered.body, n => n.html && n.html.includes(value)).length, 'literal text expected for ' + value);
	};
	await button(rendered.body, 'open-init').click();
	await settle();
	literal(device);
	literal(discover.observations.warning);
	const prepared = Object.assign({}, PREPARED, { baseline: BASELINE.replace('scalar\t10', 'scalar\t' + prior) });
	rendered.page.renderPrepared(prepared, 'init');
	literal(prior);
	rendered.page.renderPrepared(Object.assign({}, EXIT_PREPARED, { services: 'dns&amp;local\trunning\t1\t0' }), 'exit');
	literal('dns&amp;local');
	assert.deepStrictEqual(harness.apiArgs('init_apply'), []);
	assert.deepStrictEqual(harness.apiArgs('exit_apply'), []);
	assert.strictEqual(harness.posts.length, 0);
}

async function confirmationEvidenceContract() {
	const next = Object.assign({}, STATUS_PENDING_READY, {
		active: { token: EXIT_TOKEN, failed_stage: 'boot-dns-admission' }, confirmation_error: 'retry available'
	});
	for (const fields of [
		{ phase: 'applying', failed_stage: 'reload:firewall' },
		{ failed_stage: 'confirmation-window', job: STATUS_APPLYING.job },
		{ failed_stage: 'confirmation-window', job: { kind: 'init', token: TOKEN, state: 'done' } },
		{ job: { kind: 'init', token: TOKEN, state: 'failed' } },
		{ token: 'bad' }, { token: 1 }, { token: [ TOKEN ] }
	]) {
		const status = Object.assign({}, STATUS_PENDING_READY, fields);
		const harness = createHarness({ init_status: [ status, next ], 'restore_status#last': RESTORE_IDLE });
		const rendered = await renderPage(harness);
		const text = nodeText(rendered.body);
		assert.ok(!text.includes('重新登录') && !text.includes('可立即确认'));
		assert.strictEqual(button(rendered.body, 'http-confirm'), null);
		if (fields.failed_stage)
			assert.ok(text.includes(fields.failed_stage) && text.includes('等待'));
		await runPoll(harness);
		assert.ok(button(rendered.body, 'http-confirm'), 'previous generation and retryable error cannot block a fresh status');
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function operationFeedbackContract() {
	const message = '<b>record</b>';
	const discover = createHarness({ init_status: [ STATUS_ABSENT ], restore_status: [ RESTORE_IDLE ],
		init_discover: [ { __reject: message } ] });
	const page = await renderPage(discover);
	await button(page.body, 'open-init').click();
	await settle();
	assert.ok(nodeText(page.body).includes(message));
	assert.ok(!findAll(page.body, n => n.html && n.html.includes(message)).length);
	const conflict = { ok: true, token: TOKEN, phase: 'conflict' };
	for (const [ recover, reply ] of [
		[ true, { ok: false, error: message } ], [ true, { ok: true, message } ],
		[ false, { ok: false, error: message } ], [ false, { __reject: message } ]
	]) {
		const harness = createHarness({
			'init_status#last': recover ? conflict : STATUS_PENDING_READY, 'restore_status#last': RESTORE_IDLE,
			init_recover: [ reply ]
		});
		const rendered = await renderPage(harness);
		if (recover)
			await confirmedClick(rendered, 'init-recover');
		else {
			harness.setPostReply(reply);
			await button(rendered.body, 'http-confirm').click();
			await settle();
		}
		assert.ok(nodeText(rendered.page.feedback).includes(message));
		assert.ok(!findAll(rendered.page.feedback, n => n.html && n.html.includes(message)).length);
		assert.strictEqual(harness.posts.length, recover ? 0 : 1);
		assert.strictEqual(harness.apiArgs('init_recover').length, recover ? 1 : 0);
	}
}

async function exitRestoreGuidanceContract() {
	for (const token of [ TOKEN, EXIT_TOKEN ]) {
		const status = { ok: true, phase: 'rolled_back', token: TOKEN, management_address: '',
			job: { kind: 'exit', state: 'failed', token } };
		const harness = createHarness({ init_status: [ status ], restore_status: [ RESTORE_IDLE ] });
		const rendered = await renderPage(harness);
		const text = nodeText(rendered.body);
		assert.ok(text.includes('当前地址未知') && !text.includes('重新登录'));
		if (token === TOKEN) {
			assert.ok(text.includes('接管前') && text.includes('退出收尾'));
			assert.ok(!text.includes('候选已撤回') && !text.includes('变更前的管理地址'));
		}
		else
			assert.ok(text.includes('变更前的管理地址'));
		assert.strictEqual(harness.posts.length, 0);
	}
}

async function httpNotReadyContract() {
	const job = { kind: 'init', state: 'running', token: TOKEN };
	const finalizing = Object.assign({}, STATUS_PENDING_WAIT, { job, remaining_seconds: 20 });
	const next = createHarness({
		init_status: [ finalizing, Object.assign({}, STATUS_PENDING_READY, { job }), STATUS_PENDING_READY ],
		'restore_status#last': RESTORE_IDLE
	});
	const view = await renderPage(next);
	for (let i = 0; i < 2; i++) {
		assert.ok(nodeText(view.body).includes('等待应用收尾'));
		assert.ok(!nodeText(view.body).includes('重新登录'));
		assert.strictEqual(button(view.body, 'http-confirm'), null);
		await runPoll(next);
	}
	assert.ok(button(view.body, 'http-confirm'), 'the same candidate becomes ready after the worker releases the lock');
	assert.strictEqual(next.posts.length, 0);

	const harness = createHarness({
		init_status: [ STATUS_PENDING_WAIT ],
		'init_status#last': STATUS_PENDING_WAIT,
		restore_status: [ RESTORE_IDLE ]
	});
	const rendered = await renderPage(harness, STATUS_PENDING_WAIT, RESTORE_IDLE);
	const text = nodeText(rendered.body);
	assert.ok(text.includes('待重连确认'), 'pending must be visible');
	assert.ok(text.includes('42'), 'backend remaining seconds must be shown');
	assert.ok(text.includes('尚未就绪'), 'not-ready state must be explained');
	assert.strictEqual(button(rendered.body, 'http-confirm'), null, 'no confirm button before the backend allows HTTP confirmation');
	assert.strictEqual(harness.posts.length, 0);
}

async function phaseHandlingContract() {
	/* expired */
	let harness = createHarness({ init_status: [ { ok: true, phase: 'expired', prepared_expired_reason: 'superseded' } ], restore_status: [ RESTORE_IDLE ] });
	let rendered = await renderPage(harness, { ok: true, phase: 'expired' }, RESTORE_IDLE);
	assert.ok(nodeText(rendered.body).includes('候选已过期'));
	assert.ok(nodeText(rendered.body).includes('superseded'));
	assert.ok(button(rendered.body, 'restart-init'));

	/* rolled back */
	harness = createHarness({ init_status: [ { ok: true, phase: 'rolled_back' } ], restore_status: [ RESTORE_IDLE ] });
	rendered = await renderPage(harness, { ok: true, phase: 'rolled_back' }, RESTORE_IDLE);
	assert.ok(nodeText(rendered.body).includes('已回滚'));

	/* conflict with pending restore declaration */
	const conflictStatus = { ok: true, phase: 'conflict', conflicts: 'external dhcp.lan changes' };
	const conflictRestore = Object.assign({}, RESTORE_IDLE, { candidate_pending: true, declaration_phase: 'installed' });
	harness = createHarness({
		init_status: [ conflictStatus ],
		'init_status#last': conflictStatus,
		restore_status: [ conflictRestore ],
		'restore_status#last': conflictRestore,
		init_recover: [ { ok: true, message: '恢复完成' } ],
		restore_recover: [ { ok: true, message: '声明已撤销' } ]
	});
	rendered = await renderPage(harness, conflictStatus, conflictRestore);
	const conflictText = nodeText(rendered.body);
	assert.ok(conflictText.includes('external dhcp.lan changes'), 'conflict evidence must be visible');
	/* Fixed (F5): the undo entry no longer appears mid-conflict; the network
	 * must converge via init-recover first, matching the backend guard. */
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'the declaration undo must not be offered while the network transaction is in conflict');
	assert.ok(conflictText.includes('请先恢复网络事务让其收敛'),
		'the conflict panel must explain the network-first ordering in plain language');
	assert.ok(conflictText.includes('声明等待网络收敛'),
		'held declarations render a no-touch notice while the network is not quiescent');
	await confirmedClick(rendered, 'init-recover');
	await settle();
	assert.deepStrictEqual(harness.apiArgs('init_recover'), [ [] ]);
	assert.strictEqual(harness.apiArgs('restore_recover').length, 0,
		'conflict handling must not auto-trigger the declaration undo');
}

async function declarationPreparingCancelContract() {
	/* F5 supplement: frozen lifecycle:247 cancels a leftover 'preparing'
	 * declaration directly (nothing public was written); the UI must offer
	 * that explicit entry instead of assuming it is permanently running. */
	const preparing = Object.assign({}, RESTORE_IDLE, { candidate_pending: false, declaration_phase: 'preparing' });
	/* preparing + quiescent network (absent): explicit cancel entry. */
	let harness = createHarness({
		init_status: [ STATUS_ABSENT ], 'init_status#last': STATUS_ABSENT,
		restore_status: [ preparing ], 'restore_status#last': preparing,
		restore_recover: [ { ok: false, error: '统一写入门禁忙、owner 失效或已有 writer 未退出' } ]
	});
	let rendered = await renderPage(harness, STATUS_ABSENT, preparing);
	let cancel = button(rendered.body, 'restore-recover');
	assert.ok(cancel, 'a leftover preparing declaration must offer an explicit cancel entry');
	assert.ok(nodeText(rendered.body).includes('导入声明有未完成的准备'));
	assert.ok(nodeText(rendered.body).includes('取消残留的导入声明'));
	assert.ok(nodeText(rendered.body).includes('声明文件尚未修改'));
	await confirmedClick(rendered, cancel);
	await settle();
	assert.ok(nodeText(rendered.page.feedback).includes('统一写入门禁忙'),
		'a busy backend lock must surface as a persistent real error');
	assert.ok(!nodeText(rendered.page.feedback).includes('操作已受理'));

	/* preparing + rolled_back network: cancel succeeds and re-reads both statuses. */
	const rolled = { ok: true, phase: 'rolled_back' };
	const cancelled = Object.assign({}, RESTORE_IDLE, { candidate_pending: false, declaration_phase: 'rolled_back' });
	harness = createHarness({
		init_status: [ rolled, rolled ], 'init_status#last': rolled,
		restore_status: [ preparing, cancelled ],
		'restore_status#last': cancelled,
		restore_recover: [ { ok: true, message: '准备阶段未修改公共声明，已取消候选' } ]
	});
	rendered = await renderPage(harness, rolled, preparing);
	await confirmedClick(rendered, 'restore-recover');
	await settle();
	assert.ok(nodeText(rendered.page.feedback).includes('准备阶段未修改公共声明，已取消候选'));
	assert.ok(harness.apiCalls().filter(function(m) { return m === 'init_status'; }).length >= 2,
		'cancel must re-read the real init status');
	assert.ok(harness.apiCalls().filter(function(m) { return m === 'restore_status'; }).length >= 2,
		'cancel must re-read the real declaration status');
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'the cancel entry must disappear once the leftover is cancelled');

	/* preparing while the network is live: cautious no-touch notice only. */
	harness = createHarness({
		init_status: [ STATUS_APPLYING ], 'init_status#last': STATUS_APPLYING,
		restore_status: [ preparing ], 'restore_status#last': preparing
	});
	rendered = await renderPage(harness, STATUS_APPLYING, preparing);
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'no declaration action while the network transaction is live');
	assert.ok(nodeText(rendered.body).includes('声明等待网络收敛'));
}

async function restoreRecoverQuiescentContract() {
	/* Fixed (F5): after a failed/expired transaction rolls back (phase
	 * rolled_back) with the declaration still installed, the backend blocks
	 * new prepare/exit/restore until an explicit restore_recover. */
	const rolled = { ok: true, phase: 'rolled_back' };
	const installed = Object.assign({}, RESTORE_IDLE, { candidate_pending: false, declaration_phase: 'installed' });
	let harness = createHarness({
		init_status: [ rolled ], 'init_status#last': rolled,
		restore_status: [ installed ],
		'restore_status#last': installed,
		restore_recover: [ { ok: false, error: '声明存在外部修改，未覆盖: routepolicy' } ]
	});
	let rendered = await renderPage(harness, rolled, installed);
	const undo = button(rendered.body, 'restore-recover');
	assert.ok(undo, 'a quiescent rolled_back state with an installed declaration must offer the explicit undo entry');
	assert.ok(nodeText(rendered.body).includes('导入的恢复声明待处理'));
	await confirmedClick(rendered, undo);
	await settle();
	assert.deepStrictEqual(harness.apiArgs('restore_recover'), [ [] ]);
	assert.ok(nodeText(rendered.page.feedback).includes('声明存在外部修改，未覆盖: routepolicy'),
		'a rejected undo must surface the real backend error persistently');
	assert.ok(!nodeText(rendered.page.feedback).includes('操作已受理'),
		'an error reply must never be painted green');

	const recovered = Object.assign({}, RESTORE_IDLE, { candidate_pending: false, declaration_phase: 'rolled_back' });
	harness = createHarness({
		init_status: [ rolled, rolled ], 'init_status#last': rolled,
		restore_status: [ installed, recovered ],
		'restore_status#last': recovered,
		restore_recover: [ { ok: true, message: '应用声明已逐文件恢复；未覆盖外部值' } ]
	});
	rendered = await renderPage(harness, rolled, installed);
	await confirmedClick(rendered, 'restore-recover');
	await settle();
	assert.ok(harness.apiCalls().filter(function(m) { return m === 'init_status'; }).length >= 2,
		'a successful undo must re-read the real init status');
	assert.ok(harness.apiCalls().filter(function(m) { return m === 'restore_status'; }).length >= 2,
		'a successful undo must re-read the real declaration status');
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'the undo entry must disappear once the declaration is rolled back');
}

async function restoreMappingBlockedContract() {
	const rolled = { ok: true, phase: 'rolled_back', token: TOKEN };
	const installed = Object.assign({}, RESTORE_IDLE, { candidate_pending: true, declaration_phase: 'installed' });
	const harness = createHarness({ init_status: [ rolled ], 'init_status#last': rolled, 'restore_status#last': installed });
	const rendered = await renderPage(harness, rolled, installed);
	await button(rendered.body, 'open-restore').click();
	await settle();
	assert.ok(nodeText(rendered.body).includes('撤销已导入的声明，再准备恢复候选'));
	assert.strictEqual(button(rendered.body, 'restore-prepare'), null, 'an installed declaration must first be undone after network rollback');
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), []);
	assert.deepStrictEqual(harness.apiArgs('restore_recover'), [], 'rendering the guidance must stay read-only');
	await button(rendered.body, 'back-overview-restore').click();
	assert.ok(button(rendered.body, 'restore-recover'), 'the overview contains the explicit undo entry');
}

async function confirmationFinishContract() {
	const errored = { ok: true, phase: 'confirmed', token: TOKEN, confirmation_error: 'watcher 启动失败' };
	let harness = createHarness({
		init_status: [ errored ], 'init_status#last': errored,
		restore_status: [ RESTORE_IDLE ],
		init_finish: [ { ok: false, error: '收尾恢复被后端拒绝' } ]
	});
	let rendered = await renderPage(harness, errored, RESTORE_IDLE);
	const finish = button(rendered.body, 'confirm-finish');
	assert.ok(finish, 'confirmed + confirmation_error must offer the finishing action');
	assert.ok(nodeText(rendered.body).includes('确认收尾未完成'));
	assert.ok(nodeText(rendered.body).includes('不会自动回滚'));
	assert.strictEqual(button(rendered.body, 'http-confirm'), null,
		'a finished confirmation must never grow a pending confirm button');
	await confirmedClick(rendered, finish);
	await settle();
	assert.deepStrictEqual(harness.apiArgs('init_finish'), [ [ TOKEN ] ]);
	assert.strictEqual(harness.apiArgs('init_recover').length, 0);
	assert.ok(nodeText(rendered.page.feedback).includes('收尾恢复被后端拒绝'),
		'a rejected finishing action must stay visible as a persistent error');
	assert.ok(!nodeText(rendered.page.feedback).includes('操作已受理'));

	const healthy = STATUS_CONFIRMED;
	harness = createHarness({
		init_status: [ errored, healthy ], 'init_status#last': healthy,
		restore_status: [ RESTORE_IDLE, RESTORE_IDLE ],
		init_finish: [ healthy ]
	});
	rendered = await renderPage(harness, errored, RESTORE_IDLE);
	await confirmedClick(rendered, 'confirm-finish');
	await settle();
	assert.ok(nodeText(rendered.page.feedback).includes('确认收尾已完成'));
	const afterText = nodeText(rendered.body);
	assert.ok(afterText.includes('生效与健康检查'), 'a successful finish must reveal the real health panel');
	assert.ok(!afterText.includes('确认收尾未完成'), 'the stale error panel must clear after real recovery');
	assert.strictEqual(button(rendered.body, 'confirm-finish'), null);
}

async function freshRenderPollingContract() {
	/* Fixed (F3): a fresh render must resume polling for live phases and
	 * for prepared+job.running, and must stay silent for terminal phases. */
	const live = [
		STATUS_APPLYING,
		STATUS_PENDING_READY,
		STATUS_CONFIRMING,
		{ ok: true, phase: 'rolling_back' },
		{ ok: true, phase: 'prepared', job: { kind: 'init', token: TOKEN, state: 'running' } }
	];
	for (const status of live) {
		const harness = createHarness({
			init_status: [ status ], 'init_status#last': status,
			restore_status: [ RESTORE_IDLE ]
		});
		await renderPage(harness, status, RESTORE_IDLE);
		assert.ok(activeTimer(harness),
			'a fresh render must resume polling for phase ' + status.phase + (status.job ? ' + job.running' : ''));
		for (const method of harness.apiCalls())
			assert.ok(method === 'init_status' || method === 'restore_status',
				'polling must stay read-only, got ' + method);
		assert.deepStrictEqual(harness.uciLog, [ [ 'load', 'routepolicy' ] ]);
	}
	const terminal = [
		STATUS_ABSENT,
		STATUS_CONFIRMED,
		{ ok: true, phase: 'rolled_back' },
		{ ok: true, phase: 'exited' },
		{ ok: true, phase: 'conflict', conflicts: 'x' }
	];
	for (const status of terminal) {
		const harness = createHarness({
			init_status: [ status ], 'init_status#last': status,
			restore_status: [ RESTORE_IDLE ]
		});
		await renderPage(harness, status, RESTORE_IDLE);
		assert.strictEqual(activeTimer(harness), null,
			'a fresh render must not poll a terminal phase ' + status.phase);
	}
}

async function overviewRefreshPollingContract() {
	const rolled = { ok: true, phase: 'rolled_back', token: TOKEN };
	let settlePoll;
	const delayedPoll = new Promise(function(resolve) { settlePoll = resolve; });
	let harness = createHarness({
		init_status: [ STATUS_ABSENT, STATUS_PENDING_READY, delayedPoll ],
		'restore_status#last': RESTORE_IDLE
	});
	let rendered = await renderPage(harness);
	assert.strictEqual(activeTimer(harness), null);
	await button(rendered.body, 'refresh-status').click();
	assert.ok(button(rendered.body, 'http-confirm'));
	await runPoll(harness);
	const manual = button(rendered.body, 'refresh-status').click();
	assert.strictEqual(harness.apiArgs('init_status').length, 3, 'manual refresh must share the in-flight poll');
	settlePoll(rolled);
	await manual;
	assert.ok(nodeText(rendered.body).includes('已回滚'));
	assert.strictEqual(button(rendered.body, 'http-confirm'), null);
	assert.strictEqual(activeTimer(harness), null);
	assert.deepStrictEqual(harness.apiCalls(), [ 'init_status', 'restore_status', 'init_status', 'restore_status', 'init_status', 'restore_status' ]);

	let finishOldRead;
	const oldRead = new Promise(function(resolve) { finishOldRead = resolve; });
	harness = createHarness({
		init_status: [ STATUS_ABSENT, oldRead, STATUS_PENDING_READY, rolled ],
		'restore_status#last': RESTORE_IDLE,
		init_discover: [ DISCOVER ]
	});
	rendered = await renderPage(harness);
	const oldRefresh = button(rendered.body, 'refresh-status').click();
	await button(rendered.body, 'open-init').click();
	await settle();
	assert.ok(nodeText(rendered.body).includes('设备与接口自检'));
	assert.strictEqual(activeTimer(harness), null);
	await button(rendered.body, 'back-overview-init').click();
	await settle();
	assert.ok(button(rendered.body, 'http-confirm'), 'returning from the form must read the pending status');
	finishOldRead(rolled);
	await oldRefresh;
	assert.ok(button(rendered.body, 'http-confirm'), 'a reply from the previous overview must not overwrite this one');
	assert.strictEqual(harness.timers.filter(function(timer) { return !timer.cancelled; }).length, 1,
		'the current overview has exactly one poll timer');
	await runPoll(harness);
	assert.ok(nodeText(rendered.body).includes('已回滚'));
	assert.strictEqual(activeTimer(harness), null);
	assert.strictEqual(harness.posts.length, 0);
	assert.deepStrictEqual(harness.uciLog, [ [ 'load', 'routepolicy' ] ]);
}

async function reconnectUrlContract() {
	/* Fixed (F4): the re-login entry keeps the CURRENT scheme and port
	 * (http/https only) instead of hardcoding https and dropping ports. */
	const cases = [
		[ 'http:', '8080', 'http://192.0.2.9:8080/admin/services/routepolicy/wizard' ],
		[ 'http:', '', 'http://192.0.2.9/admin/services/routepolicy/wizard' ],
		[ 'http:', '80', 'http://192.0.2.9/admin/services/routepolicy/wizard' ],
		[ 'https:', '', 'https://192.0.2.9/admin/services/routepolicy/wizard' ],
		[ 'https:', '443', 'https://192.0.2.9/admin/services/routepolicy/wizard' ]
	];
	for (const scenario of cases) {
		const status = Object.assign({}, STATUS_PENDING_READY);
		const harness = createHarness({
			init_status: [ status ], 'init_status#last': status,
			restore_status: [ RESTORE_IDLE ]
		});
		harness.window.location = { protocol: scenario[0], port: scenario[1], href: '' };
		const rendered = await renderPage(harness, status, RESTORE_IDLE);
		const link = findAll(rendered.body, function(node) {
			return node.tagName === 'a' && String(node.getAttribute('href') || '').indexOf('://192.0.2.9') > 0;
		})[0];
		assert.ok(link, 'a reconnect link must render for ' + scenario[0] + ':' + scenario[1]);
		assert.strictEqual(link.getAttribute('href'), scenario[2]);
		assert.ok(nodeText(rendered.body).includes('192.0.2.9'),
			'the candidate address must stay visible as plain copyable text');
	}
}

async function restoreFlowContract() {
	const offline = { __reject: 'old address disconnected' };
	const installed = Object.assign({}, RESTORE_IDLE, { declaration_phase: 'installed', init_token: TOKEN });
	/* The candidate is the config_import reply itself; the later reads belong to
	 * the overview polls after apply. */
	const harness = createHarness({
		init_status: [ STATUS_ABSENT, STATUS_ABSENT, offline, STATUS_PENDING_READY ],
		restore_status: [ RESTORE_IDLE, RESTORE_IDLE, offline, installed ],
		init_discover: [ DISCOVER ],
		config_import: [ candidate() ],
		restore_prepare: [ PREPARED ],
		init_apply: [ { __reject: 'restore apply reply lost' } ]
	});
	const rendered = await renderPage(harness, STATUS_ABSENT, RESTORE_IDLE);
	await button(rendered.body, 'open-restore').click();
	await settle();
	const importText = findAll(rendered.body, function(node) { return node.tagName === 'textarea' && node.getAttribute('id') === 'routepolicy-restore-import'; })[0];
	importText.value = 'routepolicy-config\t1\nsensitive\t1\nmain\tenabled\t0\n';
	const canceled = button(rendered.body, 'config-import').click();
	assert.deepStrictEqual(harness.apiArgs('config_import'), []);
	button(rendered.root, 'confirmation-cancel').click();
	await canceled;
	assert.ok(importText.value.includes('routepolicy-config'));
	await confirmedClick(rendered, 'config-import');
	await settle();
	assert.deepStrictEqual(harness.apiArgs('config_import'), [ [ 'routepolicy-config\t1\nsensitive\t1\nmain\tenabled\t0\n' ] ]);
	const mappingText = nodeText(rendered.body);
	for (const expected of [ 'smartdns.forward', 'smartdns.extra', '准备恢复候选（危险确认）', '危险确认' ])
		assert.ok(mappingText.includes(expected), 'restore mapping must show ' + expected);
	assert.strictEqual(harness.apiCalls().filter(function(m) { return m === 'restore_status'; }).length, 2,
		'the import reply is rendered directly; only load and the screen entry read restore_status');

	const page = rendered.page;
	chooseMode(page.form, 'separate');
	page.form.accessSelect.value = 'lan';
	page.form.defaultSelect.value = 'wan';
	page.form.policySelect.value = 'usbwan';

	/* Both confirmations are required before restore_prepare. */
	await button(rendered.body, 'restore-prepare').click();
	await settle();
	assert.strictEqual(harness.apiArgs('restore_prepare').length, 0);
	findAll(rendered.body, function(node) { return node.getAttribute('id') === 'routepolicy-restore-danger-ack'; })[0].checked = true;
	await button(rendered.body, 'restore-prepare').click();
	await settle();
	assert.strictEqual(harness.apiArgs('restore_prepare').length, 0, 'the unportable confirmation is also mandatory');
	findAll(rendered.body, function(node) { return node.getAttribute('id') === 'routepolicy-restore-unportable-ack'; })[0].checked = true;
	await button(rendered.body, 'restore-prepare').click();
	await settle();
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'),
		[ [ MAPPING15, REVISION ] ],
		'restore_prepare must append both confirmations to the 13-field mapping and echo the reviewed revision');
	assert.ok(nodeText(rendered.body).includes('候选已准备'));
	assert.strictEqual(harness.apiArgs('config_export').length, 0, 'export must only run on explicit request');
	findAll(rendered.body, function(node) { return node.getAttribute('id') === 'routepolicy-apply-ack'; })[0].checked = true;
	await confirmedClick(rendered, 'do-apply');
	assert.ok(nodeText(rendered.body).includes('刚审阅的候选管理地址'));
	assert.strictEqual(button(rendered.body, 'http-confirm'), null);
	await runPoll(harness);
	assert.ok(button(rendered.body, 'http-confirm'));
	assert.strictEqual(button(rendered.body, 'restore-recover'), null);
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
}

/* #71: the exporter's text reaches the download byte for byte, final newline
 * included, and text pasted without that newline is sent to the backend
 * unchanged; the browser layer neither strips nor repairs anything. */
async function exportImportBytesContract() {
	const exported = 'routepolicy-config\t1\nsensitive\t1\nmain\tenabled\t0\nsource\tfeed.name\t来源\nrule\tdomain-policy\texample.com\nunportable\tsmartdns.main.unknown\tkeep\n';
	const harness = createHarness({
		'init_status#last': STATUS_ABSENT,
		'restore_status#last': RESTORE_IDLE,
		config_export: [ { ok: true, format: 'routepolicy-config-tsv', content: exported } ],
		config_import: [ candidate() ]
	});
	const rendered = await renderPage(harness, STATUS_ABSENT, RESTORE_IDLE);
	await button(rendered.body, 'open-restore').click();
	await settle();

	const downloads = [];
	const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
	URL.createObjectURL = function(blob) {
		const entry = { blob: blob, url: 'blob:routepolicy-' + downloads.length, revoked: false };
		downloads.push(entry);
		return entry.url;
	};
	URL.revokeObjectURL = function(url) { downloads.forEach(function(entry) { if (entry.url === url) entry.revoked = true; }); };
	try {
		await confirmedClick(rendered, 'config-export');
		await settle();
	}
	finally {
		URL.createObjectURL = create;
		URL.revokeObjectURL = revoke;
	}
	assert.strictEqual(downloads.length, 1, 'one download per confirmed export');
	assert.strictEqual(await downloads[0].blob.text(), exported, 'the download must carry the export byte for byte, final newline included');
	assert.ok(downloads[0].revoked, 'the object URL must be revoked after the download');

	const importText = findAll(rendered.body, function(node) { return node.tagName === 'textarea' && node.getAttribute('id') === 'routepolicy-restore-import'; })[0];
	const pasted = exported.slice(0, -1);
	importText.value = pasted;
	await confirmedClick(rendered, 'config-import');
	await settle();
	assert.deepStrictEqual(harness.apiArgs('config_import'), [ [ pasted ] ], 'pasted text must reach the backend unchanged, without a final newline');
}

function assertPreparedExitView(body) {
	const text = nodeText(body);
	for (const expected of [ '退出候选已准备', '退出将恢复的服务状态', 'smartdns', '0（禁用自启）', '1（运行中）',
		'管理地址可能变化', '执行退出（危险确认）' ])
		assert.ok(text.includes(expected), 'prepared exit must show ' + expected);
	for (const unexpected of [ '确认超时窗口', '候选管理地址', '候选关键项', '没有证据' ])
		assert.ok(!text.includes(unexpected), 'prepared exit must omit initialization guidance: ' + unexpected);
	const dnsPort = findAll(body, node => node.getAttribute('data-key') === 'dhcp.@dnsmasq[0].port')[0];
	assert.deepStrictEqual(dnsPort.children.map(nodeText), [ 'dhcp.@dnsmasq[0].port', 'set', '0', '53' ],
		'prepared exit must retain the real baseline-to-restored DNS port change');
}

async function exitFlowContract() {
	const harness = createHarness({
		init_status: [ STATUS_CONFIRMED, STATUS_CONFIRMED, { ok: true, phase: 'rolling_back' }, { ok: true, phase: 'exited' } ],
		restore_status: [ RESTORE_IDLE ],
		exit_preview: [ {
			ok: true, state: 'ready', conflicts: '', routing_will_stop: true,
			management_may_change: true, confirmation_required: true, warning: 'use out-of-band console'
		} ],
		exit_prepare: [ EXIT_PREPARED ],
		exit_apply: [ { ok: true } ]
	});
	const rendered = await renderPage(harness, { ok: true, phase: 'confirmed' }, RESTORE_IDLE);
	await button(rendered.body, 'open-exit').click();
	await settle();
	const exitIntro = nodeText(rendered.body);
	for (const expected of [ '退出接管', '停用并清理', '卸载' ])
		assert.ok(exitIntro.includes(expected), 'exit page must distinguish exit from disable and uninstall: ' + expected);
	await button(rendered.body, 'exit-preview').click();
	await settle();
	const previewText = nodeText(rendered.body);
	for (const expected of [ '就绪', '分流将停止', '管理地址可能变化' ])
		assert.ok(previewText.includes(expected), 'exit preview must show ' + expected);
	await button(rendered.body, 'exit-prepare').click();
	await settle();
	assertPreparedExitView(rendered.body);
	await button(rendered.body, 'do-apply').click();
	assert.deepStrictEqual(harness.apiArgs('exit_apply'), [], 'exit must wait for the acknowledgement');
	const applyAck = findAll(rendered.body, function(node) { return node.getAttribute('id') === 'routepolicy-apply-ack'; })[0];
	applyAck.checked = true;
	await confirmedClick(rendered, 'do-apply');
	await settle();
	assert.deepStrictEqual(harness.apiArgs('exit_apply'), [ [ EXIT_TOKEN ] ]);
	assert.strictEqual(harness.apiArgs('init_apply').length, 0, 'exit must never trigger an init apply');
	assert.ok(nodeText(rendered.body).includes('回滚中'), 'the immediate poll after exit must show the rolling-back phase');
	await runPoll(harness);
	assert.ok(nodeText(rendered.body).includes('已退出'));
}

async function exitBlockedContract() {
	const harness = createHarness({
		init_status: [ { ok: true, phase: 'confirmed' } ],
		restore_status: [ RESTORE_IDLE ],
		exit_preview: [ { ok: false, error: '没有可验证的已确认旁路由接管 <b>record</b>' } ]
	});
	const rendered = await renderPage(harness, { ok: true, phase: 'confirmed' }, RESTORE_IDLE);
	await button(rendered.body, 'open-exit').click();
	await settle();
	await button(rendered.body, 'exit-preview').click();
	await settle();
	const text = nodeText(rendered.body);
	assert.ok(text.includes('没有可验证的已确认旁路由接管'), 'a blocked exit preview must surface the backend error');
	assert.ok(!findAll(rendered.body, n => n.html && n.html.includes('<b>record</b>')).length);
	assert.strictEqual(button(rendered.body, 'exit-prepare'), null, 'no exit prepare button while blocked');
}

async function exitCandidateRefreshContract() {
	const harness = createHarness({
		init_status: [ Object.assign({ exit_candidate_available: true }, { ok: true, phase: 'confirmed' }) ],
		restore_status: [ RESTORE_IDLE ],
		exit_candidate: [ EXIT_PREPARED ]
	});
	const rendered = await renderPage(harness,
		Object.assign({ exit_candidate_available: true }, { ok: true, phase: 'confirmed' }), RESTORE_IDLE);
	const refresh = button(rendered.body, 'view-exit-candidate');
	assert.ok(refresh, 'an available exit candidate must offer a refresh entry instead of relying on browser memory');
	await refresh.click();
	await settle();
	assert.deepStrictEqual(harness.apiArgs('exit_candidate'), [ [] ]);
	assertPreparedExitView(rendered.body);
}

async function readOnlyAccountContract() {
	const harness = createHarness({
		init_status: [ STATUS_PENDING_READY ],
		'init_status#last': STATUS_PENDING_READY,
		restore_status: [ RESTORE_IDLE ]
	});
	harness.L.hasViewPermission = function() {
		/* Verified luci-base semantics: synchronous, no arguments,
		 * false = read-only permissions only. */
		return false;
	};
	const rendered = await renderPage(harness, STATUS_PENDING_READY, RESTORE_IDLE);
	await settle();
	const text = nodeText(rendered.body);
	assert.ok(text.includes('没有本页面的写权限'), 'a denied write permission must be explained');
	for (const action of [ 'open-init', 'open-restore', 'open-exit', 'http-confirm' ])
		assert.strictEqual(button(rendered.body, action).disabled, true, action + ' must be disabled without write permission');
	assert.strictEqual(button(rendered.body, 'refresh-status').disabled, false, 're-checking status stays available');
	for (const method of harness.apiCalls())
		assert.ok(method === 'init_status' || method === 'restore_status',
			'a read-only account must never trigger write-ACL calls during load, got ' + method);

	for (const scenario of [
		[ 'cancel-candidate', { ok: true, phase: 'prepared', token: TOKEN } ],
		[ 'confirm-finish', { ok: true, phase: 'confirmed', token: TOKEN, confirmation_error: 'watcher 启动失败' } ],
		/* The switching entry of a confirmed instance is write-gated as well. */
		[ 'open-switch', STATUS_CONFIRMED_SINGLE ]
	]) {
		const readOnly = createHarness({ init_status: [ scenario[1] ], restore_status: [ RESTORE_IDLE ] });
		readOnly.L.hasViewPermission = function() { return false; };
		const view = await renderPage(readOnly);
		const action = button(view.body, scenario[0]);
		assert.ok(action && action.disabled);
		await action.click();
		assert.strictEqual(button(view.root, 'confirmation-accept'), null);
		assert.deepStrictEqual(readOnly.apiCalls(), [ 'init_status', 'restore_status' ]);
	}
}

async function plainTextRenderingContract() {
	const hostileStatus = {
		ok: true, phase: 'pending', token: 'c'.repeat(32),
		management_address: '<img src=x onerror=alert(1)>',
		remaining_seconds: 60, http_confirmation_ready: false,
		confirmation_transport: '<script>alert(2)</script>',
		conflicts: '<script>alert(3)</script>'
	};
	const hostileDiscover = JSON.parse(JSON.stringify(DISCOVER));
	hostileDiscover.netifd.interface.push({
		interface: '<b>evil</b>', up: true, l3_device: '<script>dev</script>', proto: 'static'
	});
	const harness = createHarness({
		init_status: [ hostileStatus, hostileStatus ],
		restore_status: [ RESTORE_IDLE ],
		init_discover: [ hostileDiscover ]
	});
	const rendered = await renderPage(harness, hostileStatus, RESTORE_IDLE);
	const text = nodeText(rendered.body);
	assert.ok(text.includes('<img src=x onerror=alert(1)>'), 'hostile values must render as literal text');
	assert.ok(text.includes('<script>alert(3)</script>'));
	await button(rendered.body, 'open-init').click();
	await settle();
	assert.ok(nodeText(rendered.body).includes('<b>evil</b>'), 'hostile interface names must stay plain text');
	const eventAttributes = findAll(rendered.root, hasEventAttribute);
	assert.deepStrictEqual(eventAttributes, [], 'no inline event handlers may be attached from data');
}

async function rulesAndSourcesContract() {
	const harness = createHarness({
		init_status: [ STATUS_ABSENT ],
		restore_status: [ RESTORE_IDLE ],
		init_discover: [ DISCOVER ],
		read_user_list: [ { ok: true, content: 'example.com\n' }, { ok: true, content: '' } ],
		write_user_list: [ { ok: true, message: '已保存', valid_count: 1, duplicate_count: 0, invalid_count: 0, invalid: [] } ]
	});
	harness.uci.get = (config, sid, option) => sid === 'main' && option === 'update_via_policy_interface' ? '0' : null;
	harness.setUciSections([ {
		'.name': 'cfg08a1', '.type': 'source', name: 'blocklist', url: 'https://example.invalid/list',
		format: 'plain-domain', target: 'domain-policy', enabled: '1'
	}, {
		'.name': 'rp_src_disabled', '.type': 'source', name: 'disabled-list', enabled: '0', update_via_policy_interface: '1'
	}, {
		'.name': 'rp_src_legacy', '.type': 'source', name: 'legacy-list'
	} ]);
	const rendered = await renderPage(harness, STATUS_ABSENT, RESTORE_IDLE);
	await button(rendered.body, 'open-init').click();
	await settle();
	const flowText = nodeText(rendered.body);
	for (const expected of [ 'blocklist', 'https://example.invalid/list', '准备候选', '之前完成' ])
		assert.ok(flowText.includes(expected), 'the wizard flow must embed existing sources: ' + expected);
	const sourceTable = findAll(rendered.body, node => node.getAttribute('id') === 'routepolicy-wizard-sources')[0];
	assert.deepStrictEqual(sourceTable.children.slice(1).map(row => [ nodeText(row.children[0]), nodeText(row.children[4]) ]),
		[ [ 'blocklist', '是' ], [ 'disabled-list', '否' ], [ 'legacy-list', '否' ] ],
		'only a source with explicit enabled=1 may display as enabled');
	const rules = findAll(rendered.body, function(node) { return node.getAttribute('id') === 'routepolicy-wizard-rules'; })[0];
	assert.strictEqual(rules.value, 'example.com\n', 'the real user list must load into the wizard editor');
	await button(rendered.body, 'save-rules').click();
	await settle();
	assert.deepStrictEqual(harness.apiArgs('write_user_list'), [ [ { list: 'domain-policy', original: 'example.com\n', draft: 'example.com\n' } ] ]);
	const download = elementById(rendered.body, 'routepolicy-source-path');
	assert.ok(download);
	assert.strictEqual(download.value, '');
	assert.deepStrictEqual(selectValues(download), [ '', '1', '0' ]);
	assert.ok(nodeText(download.children[0]).includes('跟随基础设置 · 默认出口'));
	assert.ok(nodeText(sourceTable.children[1]).includes('跟随基础设置 · 默认出口'));
	assert.ok(nodeText(sourceTable.children[2]).includes('策略出口'));
	const draft = findAll(rendered.body, node => node.getAttribute('placeholder') === 'https://…')[0];
	const draftName = findAll(draft.parentNode, node => node.getAttribute('placeholder') === '名称')[0];
	const draftFormat = findAll(draft.parentNode, node => node.tagName === 'select' && node.value === 'plain-domain')[0];
	draftName.value = 'feed';
	draft.value = 'http://example.invalid/list';
	await button(rendered.body, 'add-source').click();
	assert.ok(nodeText(rendered.body).includes('请输入以 https:// 开头'));
	draft.value = 'https://example.invalid/list';
	draftFormat.value = 'plain-ipv4';
	await button(rendered.body, 'add-source').click();
	assert.ok(nodeText(rendered.body).includes('目标集合不匹配'));
	assert.ok(!harness.uciLog.some(row => row[0] === 'add'), 'invalid drafts must not leave partial sources');
	draftFormat.value = 'plain-domain';
	download.value = '0';
	await button(rendered.body, 'add-source').click();
	assert.ok(!nodeText(rendered.body).includes('目标集合不匹配'));
	assert.deepStrictEqual(harness.uciLog.filter(row => row[0] === 'set' && [ 'target', 'update_via_policy_interface' ].includes(row[3]))
		.map(row => row.slice(3)), [ [ 'target', 'domain-policy' ], [ 'update_via_policy_interface', '0' ] ]);
	let confirmSource;
	harness.uci.callConfirm = () => new Promise(resolve => { confirmSource = resolve; });
	const submitted = button(rendered.body, 'save-sources').click();
	await settle();
	assert.deepStrictEqual(harness.uciLog.find(row => row[0] === 'apply'), [ 'apply', 10, true ]);
	assert.ok(!nodeText(rendered.body).includes('清单来源已提交'), 'wait for the actual UCI confirmation');
	confirmSource(0);
	await submitted;
	await settle();
	const uciActions = harness.uciLog.map(function(entry) { return entry[0]; });
	assert.ok(uciActions.includes('add') && uciActions.includes('set'), 'adding a source must stage UCI through the restricted routepolicy config');
	assert.deepStrictEqual(harness.uciLog.find(entry => entry[0] === 'add'), [ 'add', 'routepolicy', 'source', 'rp_src_0123456789abcdef01234567' ]);
	assert.deepStrictEqual(harness.uciLog.filter(entry => entry[0] === 'set' && entry[3] === 'enabled'),
		[ [ 'set', 'routepolicy', 'rp_src_0123456789abcdef01234567', 'enabled', '1' ] ],
		'only adding a source explicitly enables it; rendering and saving existing sources must leave their flags alone');
	assert.ok(uciActions.includes('save') && uciActions.includes('apply'), 'sources must be committed explicitly before prepare');
	assert.ok(uciActions.indexOf('save') < uciActions.indexOf('name-anonymous') && uciActions.indexOf('name-anonymous') < uciActions.indexOf('apply'),
		'old anonymous sources must be renamed after staging edits and before applying');
	/* Fixed (F1): the real uci.unload() is synchronous and returns nothing;
	 * saving must still complete the cache reload after apply. */
	assert.ok(uciActions.indexOf('apply') < uciActions.indexOf('unload') &&
		uciActions.indexOf('unload') < uciActions.indexOf('load', uciActions.indexOf('unload')),
		'saving sources must run apply → unload → reload in order');
	assert.ok(nodeText(rendered.body).includes('清单来源已提交'),
		'the synchronous unload must not break the save flow (regression for F1)');

	draft.value = 'https://example.invalid/unsaved';
	let rejectMigration;
	const failure = new Promise(function(resolve, reject) { rejectMigration = reject; });
	harness.api.nameAnonymousSources = () => failure;
	harness.uciLog.length = 0;
	const saving = button(rendered.body, 'save-sources').click();
	assert.strictEqual(button(rendered.body, 'add-source').disabled, true);
	assert.strictEqual(button(rendered.body, 'make-preview').disabled, true);
	assert.strictEqual(button(rendered.body, 'back-overview-init').disabled, true);
	await settle();
	rejectMigration(new Error('rename denied <b>record</b>'));
	await saving;
	assert.ok(nodeText(rendered.body).includes('rename denied'), 'the wizard must surface the actual migration failure');
	assert.ok(!findAll(rendered.body, n => n.html && n.html.includes('<b>record</b>')).length);
	assert.strictEqual(draft.value, 'https://example.invalid/unsaved', 'a migration error must retain the source draft');
	assert.deepStrictEqual(harness.uciLog, [ [ 'save' ] ], 'no apply occurs after a rename error');
	assert.strictEqual(button(rendered.body, 'back-overview-init').disabled, false);
	harness.api.nameAnonymousSources = async () => false;
	harness.uci.callConfirm = async () => { throw new Error('confirm response lost'); };
	await button(rendered.body, 'save-sources').click();
	includes(nodeText(rendered.body), '来源提交结果待核实');
	harness.uci.changes = async () => ({});
	await button(rendered.body, 'save-sources').click();
	assert.ok(!nodeText(rendered.body).includes('清单来源已提交'));
	includes(nodeText(rendered.body), '确认窗口');
	const previews = harness.apiArgs('init_preview').length;
	await button(rendered.body, 'make-preview').click();
	assert.strictEqual(harness.apiArgs('init_preview').length, previews);

}

async function wizardRuleDraftExitContract() {
	let finishPreview;
	const delayed = new Promise(resolve => { finishPreview = resolve; });
	const harness = createHarness({
		'init_status#last': STATUS_ABSENT, 'restore_status#last': RESTORE_IDLE, 'init_discover#last': DISCOVER,
		read_user_list: [ { ok: true, content: 'base.test' }, { ok: true, content: 'device.test' },
			{ ok: true, content: 'device.test' } ],
		write_user_list: [ { ok: false, conflict: true } ], init_preview: [ delayed, PREVIEW ]
	});
	const rendered = await openInit(harness);
	const body = rendered.body;
	const edit = value => {
		const rules = elementById(body, 'routepolicy-wizard-rules');
		rules.value = value;
		rules.listeners.input();
	};
	const cancelExit = async (pending, draft) => {
		await settle();
		assert.ok(nodeText(rendered.page.confirmation).includes('草稿'), 'the wizard must ask before discarding rules');
		await button(rendered.root, 'confirmation-cancel').click();
		await pending;
		assert.strictEqual(rendered.page.current, 'init-form');
		assert.strictEqual(elementById(body, 'routepolicy-wizard-rules').value, draft);
	};

	edit('draft.test');
	await button(body, 'save-rules').click();
	await cancelExit(button(body, 'back-overview-init').click(), 'draft.test');
	assert.ok(button(body, 'save-rules').disabled);
	await button(body, 'compare-rules').click();
	edit('device.test\ndraft.test');
	await button(body, 'keep-rule-draft').click();
	await cancelExit(button(body, 'back-overview-init').click(), 'device.test\ndraft.test');
	await confirmedClick(rendered, 'back-overview-init');
	await settle();
	assert.strictEqual(rendered.page.current, 'overview');
	await button(body, 'open-init').click();
	await settle();
	assert.strictEqual(elementById(body, 'routepolicy-wizard-rules').value, 'device.test');

	const form = rendered.page.form;
	chooseMode(form, 'separate');
	form.accessSelect.value = 'lan';
	form.defaultSelect.value = 'wan';
	form.policySelect.value = 'usbwan';
	const preview = button(body, 'make-preview').click();
	await settle();
	assert.strictEqual(harness.apiArgs('init_preview').length, 1);
	edit('while-preview.test');
	finishPreview(PREVIEW);
	await cancelExit(preview, 'while-preview.test');
	const retried = button(body, 'make-preview').click();
	await settle();
	await acceptConfirmation(rendered, retried);
	assert.strictEqual(rendered.page.current, 'init-preview');
	assert.strictEqual(harness.apiArgs('write_user_list').length, 1);
	assert.deepStrictEqual(harness.apiArgs('init_prepare'), []);
}

async function ruleEditorOrderingContract() {
	let finishOldList, finishSave, rejectSave, finishPreview, finishOldScreen;
	const oldList = new Promise(function(resolve) { finishOldList = resolve; });
	const saving = new Promise(function(resolve) { finishSave = resolve; });
	const rejectedSave = new Promise(function(resolve) { rejectSave = resolve; });
	const pendingPreview = new Promise(function(resolve) { finishPreview = resolve; });
	const oldScreen = new Promise(function(resolve) { finishOldScreen = resolve; });
	const harness = createHarness({
		'init_status#last': STATUS_ABSENT, 'restore_status#last': RESTORE_IDLE, 'init_discover#last': DISCOVER,
		read_user_list: [
			{ ok: true }, { ok: true, content: 'policy-original.lab.test' }, oldList, { ok: true, content: '8.8.8.8' },
			{ ok: false, error: '读取默认规则失败' }, { ok: true, content: '' }, oldScreen,
			{ ok: true, content: 'new-form.lab.test' }
		],
		write_user_list: [ saving, rejectedSave, { ok: true } ],
		init_preview: [ pendingPreview ]
	});
	const rendered = await renderPage(harness);
	const body = rendered.body;
	const editor = function() { return findAll(body, function(node) { return node.getAttribute('id') === 'routepolicy-wizard-rules'; })[0]; };
	await button(body, 'open-init').click();
	await settle();
	const select = findAll(body, function(node) {
		return node.tagName === 'select' && node.children.some(function(option) { return option.value === 'domain-default'; });
	})[0];
	const change = function(kind) {
		select.value = kind;
		return select.listeners.change();
	};
	const save = button(body, 'save-rules');
	assert.ok(nodeText(body).includes('未收到规则内容'));
	assert.ok(editor().disabled && save.disabled, 'an incomplete initial read must not enable editing');
	await save.click();
	assert.deepStrictEqual(harness.apiArgs('write_user_list'), []);
	await button(body, 'retry-rules').click();
	assert.strictEqual(editor().value, 'policy-original.lab.test');
	const waiting = change('domain-default');
	assert.ok(editor().disabled && save.disabled);
	assert.ok(nodeText(body).includes('正在读取所选规则'));
	await save.click();
	assert.deepStrictEqual(harness.apiArgs('write_user_list'), [], 'save cannot send an old or empty buffer while loading');
	await change('ipv4-policy');
	assert.strictEqual(editor().value, '8.8.8.8');
	assert.ok(findAll(body, node => node.tagName === 'h3').some(node => nodeText(node) === '策略 IPv4/CIDR'));
	assert.ok(!editor().disabled && !save.disabled);
	editor().value = '1.1.1.1';
	finishOldList({ ok: true, content: 'wrong-default.lab.test' });
	await waiting;
	assert.strictEqual(editor().value, '1.1.1.1', 'a late list reply must preserve current edits');
	const check = findAll(body, node => node.tagName === 'button' && nodeText(node) === '校验此列表')[0];
	editor().value = 'wrong-kind.lab.test';
	await check.click();
	assert.ok(nodeText(body).includes('非法 1 条'));
	await save.click();
	assert.deepStrictEqual(harness.apiArgs('write_user_list'), []);
	editor().value = '1.1.1.1';
	const saveRequest = save.click();
	assert.ok(select.disabled && editor().disabled && save.disabled);
	await save.click();
	await change('domain-default');
	assert.strictEqual(select.value, 'ipv4-policy');
	assert.strictEqual(harness.apiArgs('read_user_list').length, 4);
	finishSave({ ok: true });
	await saveRequest;
	assert.deepStrictEqual(harness.apiArgs('write_user_list'), [ [ { list: 'ipv4-policy', original: '8.8.8.8', draft: '1.1.1.1' } ] ]);
	await change('domain-default');
	assert.ok(nodeText(body).includes('读取默认规则失败'));
	assert.ok(editor().disabled && save.disabled, 'a rejected read must not become an empty editable list');
	await save.click();
	assert.strictEqual(harness.apiArgs('write_user_list').length, 1);
	await button(body, 'retry-rules').click();
	assert.strictEqual(editor().value, '');
	assert.ok(!editor().disabled && !save.disabled, 'a successfully read empty list remains editable');
	await save.click();
	assert.strictEqual(harness.apiArgs('write_user_list').length, 1);

	editor().value = 'unsaved-default.lab.test';
	const form = rendered.page.form;
	chooseMode(form, 'separate');
	form.accessSelect.value = 'lan';
	form.defaultSelect.value = 'wan';
	form.policySelect.value = 'usbwan';
	const preview = button(body, 'make-preview');
	const back = button(body, 'back-overview-init');
	const pendingWrite = save.click();
	assert.ok(preview.disabled && back.disabled);
	assert.ok(nodeText(body).includes('正在保存规则'));
	await back.click();
	await preview.click();
	assert.strictEqual(rendered.page.current, 'init-form');
	assert.deepStrictEqual(harness.apiArgs('init_preview'), []);
	assert.strictEqual(harness.apiArgs('init_status').length, 1, 'returning to the overview is blocked while saving');
	rejectSave({ ok: false, error: '写入门禁忙' });
	await pendingWrite;
	assert.ok(nodeText(body).includes('写入门禁忙'));
	assert.strictEqual(editor().value, 'unsaved-default.lab.test', 'a rejected write preserves the draft');
	assert.ok(!preview.disabled && !back.disabled);
	const previewRequest = preview.click();
	await save.click();
	assert.strictEqual(harness.apiArgs('write_user_list').length, 2, 'a preview already in flight cannot overlap a rule save');
	finishPreview({ ok: false, error: '预览被拒绝' });
	await previewRequest;
	assert.strictEqual(editor().value, 'unsaved-default.lab.test');
	const discard = change('domain-policy');
	assert.ok(nodeText(rendered.page.confirmation).includes('未保存的修改'));
	button(rendered.root, 'confirmation-cancel').click();
	await discard;
	assert.strictEqual(select.value, 'domain-default');
	assert.strictEqual(editor().value, 'unsaved-default.lab.test');
	assert.strictEqual(harness.apiArgs('read_user_list').length, 6, 'declining discard does not change the list');
	const detached = acceptConfirmation(rendered, change('domain-policy'));
	await settle();
	await button(body, 'back-overview-init').click();
	await settle();
	await button(body, 'open-init').click();
	await settle();
	finishOldScreen({ ok: false, error: '上一屏读取失败' });
	await detached;
	assert.strictEqual(editor().value, 'new-form.lab.test');
	assert.ok(!nodeText(body).includes('上一屏读取失败'));
	editor().value = '';
	editor().listeners.input();
	await button(body, 'save-rules').click();
	assert.deepStrictEqual(harness.apiArgs('write_user_list')[2], [ { list: 'domain-policy', original: 'new-form.lab.test', draft: '' } ]);
}

async function openPrepareForm(rendered, kind) {
	const body = rendered.body;
	await button(body, 'open-' + kind).click();
	await settle();
	if (kind === 'exit') {
		await button(body, 'exit-preview').click();
	} else {
		const form = rendered.page.form;
		chooseMode(form, 'separate');
		form.accessSelect.value = 'lan';
		form.defaultSelect.value = 'wan';
		form.policySelect.value = 'usbwan';
		if (kind === 'init') {
			await button(body, 'make-preview').click();
			findAll(body, function(node) { return node.getAttribute('id') === 'routepolicy-preview-ack'; })[0].checked = true;
		} else {
			findAll(body, function(node) { return node.getAttribute('id') === 'routepolicy-restore-import'; })[0].value = 'replacement declaration';
			findAll(body, function(node) { return node.getAttribute('id') === 'routepolicy-restore-danger-ack'; })[0].checked = true;
		}
	}
	return button(body, kind === 'init' ? 'do-prepare' : kind + '-prepare');
}

async function prepareScreenOwnershipContract() {
	const restore = candidate({ unportable_fields: '' });
	for (const kind of [ 'init', 'restore', 'exit' ]) {
		for (const success of [ true, false ]) {
			let finishPrepare;
			const prepare = new Promise(function(resolve) { finishPrepare = resolve; });
			const method = kind + '_prepare';
			const harness = createHarness({
				'init_status#last': kind === 'exit' ? STATUS_CONFIRMED : STATUS_ABSENT,
				'restore_status#last': kind === 'restore' ? restore : RESTORE_IDLE,
				'init_discover#last': DISCOVER,
				'init_preview#last': PREVIEW, 'exit_preview#last': { ok: true, state: 'ready' },
				[method]: [ prepare ]
			});
			const rendered = await renderPage(harness);
			const body = rendered.body;
			const prepareButton = await openPrepareForm(rendered, kind);
			const back = button(body, kind === 'init' ? 'back-form' : 'back-overview-' + kind);
			const redraw = kind === 'restore' ? button(body, 'config-import') : kind === 'exit' ? button(body, 'exit-preview') : null;
			const screen = rendered.page.screen;
			const preparing = kind === 'init' ? confirmedClick(rendered, prepareButton) : prepareButton.click();
			await settle();
			assert.ok(back.disabled && prepareButton.disabled && (!redraw || redraw.disabled), kind + ' keeps its controls locked until reply');
			assert.ok(nodeText(rendered.page.feedback).includes('正在准备候选'));
			const calls = harness.apiCalls();
			await back.click();
			if (redraw)
				await redraw.click();
			await prepareButton.click();
			assert.strictEqual(rendered.page.screen, screen, kind + ' must preserve its pending screen');
			assert.deepStrictEqual(harness.apiCalls(), calls, kind + ' cannot start a read, import, preview or second preparation while pending');
			assert.strictEqual(harness.apiArgs(method).length, 1);
			const refusal = kind + ' 候选准备被拒绝';
			finishPrepare(success ? Object.assign({}, PREPARED, { token: kind === 'exit' ? EXIT_TOKEN : TOKEN }) : { ok: false, error: refusal });
			await preparing;
			if (success) {
				assert.strictEqual(rendered.page.current, 'prepared');
				assert.ok(button(body, 'do-apply'));
				assert.ok(button(body, 'back-overview-prepared') && !button(body, 'back-overview-prepared').disabled);
			} else {
				assert.strictEqual(rendered.page.screen, screen);
				assert.ok(nodeText(rendered.page.feedback).includes(refusal));
				assert.ok(!back.disabled && !prepareButton.disabled && (!redraw || !redraw.disabled));
				if (kind === 'restore')
					assert.strictEqual(rendered.page.form.policySelect.value, 'usbwan');
				await back.click();
				assert.strictEqual(rendered.page.current, kind === 'init' ? 'init-form' : 'overview');
			}
			assert.deepStrictEqual(harness.apiArgs('init_apply'), []);
			assert.deepStrictEqual(harness.apiArgs('exit_apply'), []);
		}
	}
}

async function prepareTransportContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const newToken = 'c'.repeat(32);
	const newer = Object.assign({}, prepared, { token: newToken });
	const newCandidate = Object.assign({}, PREPARED, { token: newToken });
	const restore = candidate({ unportable_fields: '' });
	const exitStatus = Object.assign({}, STATUS_CONFIRMED, { exit_candidate_available: true });
	for (const kind of [ 'init', 'restore', 'exit' ]) {
		const method = kind + '_prepare';
		const harness = createHarness({
			init_status: kind === 'init' ? [ STATUS_ABSENT, STATUS_ABSENT, STATUS_ABSENT, newer ] :
				kind === 'restore' ? [ prepared, prepared, prepared, newer, newer ] : [ exitStatus, exitStatus, exitStatus, exitStatus ],
			'restore_status#last': kind === 'restore' ? restore : RESTORE_IDLE,
			'init_discover#last': DISCOVER,
			'init_preview#last': PREVIEW, 'exit_preview#last': { ok: true, state: 'ready' },
			[method]: [ { __reject: 'XHR request timed out <b>record</b>' } ],
			init_candidate: kind === 'restore' ? [ PREPARED, newCandidate ] : [ newCandidate ],
			'init_candidate#last': newCandidate,
			exit_candidate: [ { ok: true, token: EXIT_TOKEN }, { ok: true, token: EXIT_TOKEN }, newCandidate ],
			'exit_candidate#last': newCandidate
		});
		const rendered = await renderPage(harness);
		const body = rendered.body;
		const prepare = await openPrepareForm(rendered, kind);
		await (kind === 'init' ? confirmedClick(rendered, prepare) : prepare.click());
		const candidateAction = kind === 'exit' ? 'view-exit-candidate' : 'view-candidate';
		const assertWaiting = function() {
			assert.ok(nodeText(body).includes('准备请求结果待核实'));
			assert.ok(!findAll(rendered.page.feedback, n => n.html && n.html.includes('<b>record</b>')).length);
			assert.ok(!nodeText(rendered.page.feedback).includes('操作失败'));
			assert.strictEqual(button(body, candidateAction), null);
			assert.ok(button(body, 'reload-page'));
		};
		assertWaiting();
		await runPoll(harness);
		if (kind === 'restore') {
			assertWaiting();
			await runPoll(harness);
		}
		assert.ok(nodeText(rendered.page.feedback).includes('设备报告了当前候选'));
		assert.ok(!nodeText(rendered.page.feedback).includes('XHR request timed out'));
		assert.ok(button(body, candidateAction));
		assert.strictEqual(button(body, 'do-apply'), null);
		await button(body, candidateAction).click();
		assert.ok(button(body, 'do-apply'), 'review is only opened by the user');
		assert.strictEqual(harness.apiArgs(method).length, 1);
		assert.deepStrictEqual(harness.apiArgs('init_apply'), []);
		assert.deepStrictEqual(harness.apiArgs('exit_apply'), []);
	}

	const harness = createHarness({
		init_status: [ STATUS_ABSENT, { __reject: 'baseline unavailable' } ], 'restore_status#last': RESTORE_IDLE,
		'init_discover#last': DISCOVER, 'init_preview#last': PREVIEW
	});
	const rendered = await renderPage(harness);
	await confirmedClick(rendered, await openPrepareForm(rendered, 'init'));
	assert.strictEqual(rendered.page.current, 'init-preview');
	assert.ok(nodeText(rendered.page.feedback).includes('尚未发送准备请求'));
	assert.deepStrictEqual(harness.apiArgs('init_prepare'), []);
}

async function restoreRemappingOwnershipContract() {
	let finishOldDiscover;
	const oldDiscover = new Promise(function(resolve) { finishOldDiscover = resolve; });
	const restore = candidate({ unportable_fields: '' });
	const harness = createHarness({
		'init_status#last': STATUS_ABSENT, 'restore_status#last': restore,
		init_discover: [ oldDiscover, DISCOVER ], config_import: [ candidate() ]
	});
	const rendered = await renderPage(harness);
	const body = rendered.body;
	await button(body, 'open-restore').click();
	await settle();
	const oldPrepare = button(body, 'restore-prepare');
	findAll(body, function(node) { return node.getAttribute('id') === 'routepolicy-restore-import'; })[0].value = 'replacement declaration';
	await confirmedClick(rendered, 'config-import');
	await settle();
	const currentForm = rendered.page.form;
	assert.ok(currentForm);
	finishOldDiscover({ ok: false });
	await settle();
	assert.strictEqual(rendered.page.form, currentForm, 'late device discovery must not replace a newer mapping');
	await oldPrepare.click();
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), []);
}

async function confirmationErrorContract() {
	/* A persistent confirmation error omits health entirely: no all-green. */
	const harness = createHarness({
		init_status: [ { ok: true, phase: 'confirmed', confirmation_error: '上一次确认来自错误地址' } ],
		restore_status: [ RESTORE_IDLE ]
	});
	const rendered = await renderPage(harness,
		{ ok: true, phase: 'confirmed', confirmation_error: '上一次确认来自错误地址' }, RESTORE_IDLE);
	const text = nodeText(rendered.body);
	assert.ok(text.includes('上一次确认来自错误地址'), 'a persistent confirmation error must stay visible');
	assert.ok(text.includes('后端尚未返回本次确认的健康检查数据'), 'omitted health must be stated explicitly');
	assert.ok(!text.includes('事务验收检查全部通过'), 'an omitted health block must never claim overall success');
	const harnessMissingSets = createHarness({
		init_status: [ { ok: true, phase: 'confirmed', health: {
			topology: { management_address: '192.0.2.9', default_egress: 'verified' },
			dns_queries: [ { group: 'g', transport: 'udp', rcode: 'NOERROR' } ],
			rules_loaded: true, policy_egress: 'verified'
		} } ],
		restore_status: [ RESTORE_IDLE ]
	});
	const renderedSets = await renderPage(harnessMissingSets,
		{ ok: true, phase: 'confirmed', health: {
			topology: { management_address: '192.0.2.9', default_egress: 'verified' },
			dns_queries: [ { group: 'g', transport: 'udp', rcode: 'NOERROR' } ],
			rules_loaded: true, policy_egress: 'verified'
		} }, RESTORE_IDLE);
	assert.ok(nodeText(renderedSets.body).includes('部分检查未通过'),
		'a missing sets_loaded must count as an incomplete health verdict');
}

async function restoreExpiredWindowContract() {
	const installed = Object.assign({}, RESTORE_IDLE, { declaration_phase: 'installed', init_token: TOKEN });
	const expired = Object.assign({}, STATUS_PENDING_WAIT, { remaining_seconds: 0 });
	const harness = createHarness({
		init_status: [ STATUS_PENDING_WAIT, expired, { ok: true, phase: 'rolling_back', token: TOKEN },
			{ ok: true, phase: 'rolled_back', token: TOKEN } ],
		restore_status: [ installed ], 'restore_status#last': installed
	});
	const rendered = await renderPage(harness);
	for (const phase of [ 'pending', 'ended', 'rolling_back' ]) {
		assert.ok(nodeText(rendered.body).includes('声明等待网络收敛'), 'keep declarations during ' + phase);
		assert.strictEqual(button(rendered.body, 'restore-recover'), null);
		assert.strictEqual(button(rendered.body, 'http-confirm'), null);
		assert.strictEqual(nodeText(rendered.body).includes('重新登录'), phase === 'pending');
		await runPoll(harness);
	}
	assert.ok(nodeText(rendered.body).includes('已回滚') && button(rendered.body, 'restore-recover'));
	assert.ok(harness.apiCalls().every(method => [ 'init_status', 'restore_status' ].includes(method)));
	assert.strictEqual(harness.posts.length, 0);

	const declaration_phase = '<b>legacy</b>';
	const unexpected = Object.assign({}, installed, { declaration_phase });
	for (const phase of [ 'pending', 'rolling_back', 'conflict', 'rolled_back' ]) {
		const st = Object.assign({}, expired, { phase });
		const result = await renderPage(createHarness({ init_status: [ st ], restore_status: [ unexpected ] }));
		assert.ok(nodeText(result.body).includes(declaration_phase));
		assert.ok(!findAll(result.body, n => n.html && n.html.includes(declaration_phase)).length);
	}
}

async function restoreConfirmDualPollContract() {
	const installed = Object.assign({}, RESTORE_IDLE, { declaration_phase: 'installed', init_token: TOKEN });
	const committed = candidate({ declaration_phase: 'committed', init_token: TOKEN });
	const harness = createHarness({
		init_status: [ STATUS_PENDING_READY, STATUS_PENDING_READY, STATUS_CONFIRMING, STATUS_CONFIRMED, STATUS_CONFIRMED ],
		'init_status#last': STATUS_CONFIRMED,
		restore_status: [ installed, installed, installed, installed, committed ],
		'restore_status#last': committed
	});
	const rendered = await renderPage(harness, STATUS_PENDING_READY, installed);
	await runPoll(harness);
	/* While pending the network is live: no undo button, convergence notice. */
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'no declaration undo while the network transaction is pending');
	assert.ok(nodeText(rendered.body).includes('声明等待网络收敛'));
	assert.ok(button(rendered.body, 'http-confirm'), 'the pending confirm button must be available');
	await button(rendered.body, 'http-confirm').click();
	await settle();
	assert.ok(nodeText(rendered.body).includes('确认中'),
		'the post-confirm poll must advance to confirming');
	const restoreDuring = harness.apiCalls().filter(function(m) { return m === 'restore_status'; }).length;
	assert.ok(restoreDuring >= 3,
		'polling must refresh the declaration status automatically (got ' + restoreDuring + ' calls, no manual refresh)');
	await runPoll(harness);
	assert.ok(nodeText(rendered.body).includes('模式已确认'));
	assert.ok(harness.apiCalls().filter(function(m) { return m === 'restore_status'; }).length >= 4,
		'every poll must have refreshed both authoritative states');
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'a crossed confirmed/installed read must not offer undo');
	assert.ok(!nodeText(rendered.body).includes('撤销已导入的声明'));
	assert.ok(nodeText(rendered.body).includes('声明还没有报告完成'));
	assert.ok(activeTimer(harness), 'crossed reads must not stop polling');
	await runPoll(harness);
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'a committed declaration must drop the undo entry immediately after confirmation');
	assert.ok(!nodeText(rendered.body).includes('声明还没有报告完成'));
	assert.ok(nodeText(rendered.body).includes('设备保留了一份导入声明'));
	assert.ok(!nodeText(rendered.body).includes('等待接口映射'));
	assert.ok(!nodeText(rendered.body).includes('默认启用开关'));
	assert.strictEqual(activeTimer(harness), null, 'polling ends when both states converge');
	assert.ok(harness.apiCalls().every(function(method) { return method === 'init_status' || method === 'restore_status'; }),
		'reading across the commit point must never trigger writes');
	assert.strictEqual(harness.posts.length, 1, 'only the explicit click confirms over HTTP');
	/* Re-login at the same state must stay consistent. */
	const relogin = createHarness({
		init_status: [ STATUS_CONFIRMED ], 'init_status#last': STATUS_CONFIRMED,
		restore_status: [ committed ], 'restore_status#last': committed, init_discover: [ DISCOVER ]
	});
	const reRendered = await renderPage(relogin, STATUS_CONFIRMED, committed);
	assert.strictEqual(button(reRendered.body, 'restore-recover'), null,
		'a fresh login at confirmed+committed must not resurrect a stale undo entry');
	await button(reRendered.body, 'open-restore').click();
	await settle();
	assert.ok(nodeText(reRendered.body).includes('设备保留的导入声明'));
	assert.ok(!nodeText(reRendered.body).includes('等待映射'));
	assert.deepStrictEqual(relogin.apiArgs('restore_prepare'), [], 'the retained declaration remains read-only until a user prepares it');

	/* A new, unbound declaration can be interrupted alongside an older confirmation. */
	const unbound = Object.assign({}, installed, { init_token: '' });
	const interrupted = createHarness({ init_status: [ STATUS_CONFIRMED ], restore_status: [ unbound ] });
	const unboundView = await renderPage(interrupted);
	assert.ok(button(unboundView.body, 'restore-recover'), 'an independent interrupted import must still be recoverable');
	assert.strictEqual(activeTimer(interrupted), null);

	const mismatched = Object.assign({}, installed, { init_token: EXIT_TOKEN });
	const stale = createHarness({ init_status: [ STATUS_CONFIRMED ], restore_status: [ mismatched ] });
	const staleView = await renderPage(stale);
	assert.strictEqual(button(staleView.body, 'restore-recover'), null, 'a mismatched binding cannot authorize undo');
	assert.strictEqual(button(staleView.body, 'confirm-finish'), null, 'a mismatched binding cannot authorize finish');
	assert.ok(activeTimer(stale));
}

async function terminalCountdownGuidanceContract() {
	/* F2 residue: a terminal confirmed state must not show a rollback
	 * countdown, and confirmation_error guidance must match the real phase. */
	let harness = createHarness({
		init_status: [ { ok: true, phase: 'confirmed', token: TOKEN, remaining_seconds: 0, confirmation_error: 'watcher error' } ],
		restore_status: [ RESTORE_IDLE ]
	});
	let rendered = await renderPage(harness,
		{ ok: true, phase: 'confirmed', remaining_seconds: 0, confirmation_error: 'watcher error' }, RESTORE_IDLE);
	const text = nodeText(rendered.body);
	assert.ok(!text.includes('剩余确认时间'),
		'a terminal confirmed state must not render a confirmation countdown');
	assert.ok(!text.includes('窗口结束后后端自动回滚'),
		'terminal guidance must not promise an automatic rollback that will never come');
	assert.ok(text.includes('watcher error'), 'the persistent error itself stays visible');
	assert.ok(text.includes('完成确认收尾'), 'guidance must point at the real finishing entry');
	assert.ok(!text.includes('等待后端回滚'), 'the contradictory wait-for-rollback wording must be gone');
	assert.ok(button(rendered.body, 'confirm-finish'), 'the finishing entry must render');

	const rolled = { ok: true, phase: 'rolled_back', token: TOKEN, remaining_seconds: 0, confirmation_error: 'DNS 验证失败' };
	harness = createHarness({ init_status: [ rolled ], restore_status: [ RESTORE_IDLE ] });
	rendered = await renderPage(harness);
	const rolledText = nodeText(rendered.body);
	assert.ok(rolledText.includes('DNS 验证失败') && rolledText.includes('本次配置已回滚'));
	assert.ok(!rolledText.includes('重新确认') && !rolledText.includes('自动回滚') && !rolledText.includes('剩余确认时间'));
	assert.strictEqual(button(rendered.body, 'http-confirm'), null);
	assert.strictEqual(button(rendered.body, 'confirm-finish'), null);

	const pendingZero = Object.assign({}, STATUS_PENDING_READY, { remaining_seconds: 0 });
	harness = createHarness({ init_status: [ pendingZero ], 'init_status#last': pendingZero, restore_status: [ RESTORE_IDLE ] });
	rendered = await renderPage(harness, pendingZero, RESTORE_IDLE);
	const zeroText = nodeText(rendered.body);
	assert.ok(zeroText.includes('确认窗口') && zeroText.includes('已结束'),
		'an exhausted pending window must say so instead of counting down');
	assert.ok(zeroText.includes('请勿重复应用'));
	assert.ok(!zeroText.includes('重新登录') && !zeroText.includes('可立即确认'));
	assert.strictEqual(button(rendered.body, 'http-confirm'), null);
	const expired = Object.assign({}, STATUS_PENDING_WAIT, { remaining_seconds: 0 });
	harness = createHarness({ init_status: [ expired, STATUS_PENDING_WAIT ], restore_status: [ RESTORE_IDLE ], 'restore_status#last': RESTORE_IDLE });
	rendered = await renderPage(harness);
	assert.ok(!nodeText(rendered.body).includes('重新登录'));
	await runPoll(harness);
	assert.ok(nodeText(rendered.body).includes('重新登录'));
	assert.strictEqual(button(rendered.body, 'http-confirm'), null);

	for (const remaining_seconds of [ '0', null, undefined ]) {
		const pending = Object.assign({}, STATUS_PENDING_READY, { remaining_seconds });
		harness = createHarness({ init_status: [ pending, STATUS_PENDING_READY ], 'restore_status#last': RESTORE_IDLE });
		rendered = await renderPage(harness);
		const status = nodeText(rendered.body);
		assert.ok(!status.includes('重新登录') && status.includes('确认时间未知'));
		assert.strictEqual(button(rendered.body, 'http-confirm'), null);
		await runPoll(harness);
		assert.ok(button(rendered.body, 'http-confirm'));
	}

	const pendingLive = Object.assign({}, STATUS_PENDING_READY, { remaining_seconds: 60 });
	harness = createHarness({ init_status: [ pendingLive ], 'init_status#last': pendingLive, restore_status: [ RESTORE_IDLE ] });
	rendered = await renderPage(harness, pendingLive, RESTORE_IDLE);
	assert.ok(nodeText(rendered.body).includes('剩余确认时间（秒）') && nodeText(rendered.body).includes('60'),
		'a live pending window still shows the backend-driven countdown');
}

async function preparedCancelOrderContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const expired = { ok: true, phase: 'expired', token: TOKEN, prepared_expired_reason: 'cancelled-unapplied' };
	const installed = Object.assign({}, RESTORE_IDLE, { candidate_pending: false, declaration_phase: 'installed' });
	const undone = Object.assign({}, RESTORE_IDLE, { candidate_pending: false, declaration_phase: 'rolled_back' });
	let harness = createHarness({
		init_status: [ prepared, expired, expired ], 'init_status#last': expired,
		restore_status: [ installed, installed, undone ], 'restore_status#last': undone,
		init_cancel: [ expired ],
		restore_recover: [ { ok: true, message: '应用声明已逐文件恢复' } ],
		init_discover: [ DISCOVER ]
	});
	let rendered = await renderPage(harness, prepared, installed);
	assert.ok(button(rendered.body, 'view-candidate'), 'the prepared candidate review entry must render');
	const cancel = button(rendered.body, 'cancel-candidate');
	assert.ok(cancel, 'a prepared candidate must offer an explicit manual cancel entry');
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'the declaration undo must not be offered before the candidate is cancelled');
	assert.ok(nodeText(rendered.body).includes('请先取消已准备的网络候选'),
		'the ordering guidance must be explicit');
	await confirmedClick(rendered, cancel);
	await settle();
	assert.deepStrictEqual(harness.apiArgs('init_cancel'), [ [ TOKEN ] ], 'cancelling targets the reviewed candidate');
	assert.strictEqual(harness.apiArgs('init_recover').length, 0, 'cancelling must not call general recovery');
	assert.strictEqual(harness.apiArgs('restore_recover').length, 0, 'cancelling must not automatically undo the declaration');
	assert.strictEqual(harness.apiArgs('init_apply').length, 0, 'cancelling must never auto-apply');
	const afterCancel = nodeText(rendered.body);
	assert.ok(afterCancel.includes('cancelled-unapplied') || afterCancel.includes('候选已过期'),
		'the real cancelled state must be reflected');
	const undo = button(rendered.body, 'restore-recover');
	assert.ok(undo, 'after cancelling the candidate the declaration undo must appear');
	await confirmedClick(rendered, undo);
	await settle();
	assert.deepStrictEqual(harness.apiArgs('restore_recover'), [ [] ]);
	assert.strictEqual(button(rendered.body, 'restore-recover'), null,
		'the undo entry must disappear once the declaration is rolled back');
	const start = button(rendered.body, 'open-init');
	assert.ok(start && !start.disabled, 'after cancelling both layers a new first-time flow must be startable');
	await start.click();
	await settle();
	assert.ok(nodeText(rendered.body).includes('设备与接口自检'), 'the new flow must actually open');

	/* A rejected cancel stays a persistent real error, never green. */
	harness = createHarness({
		init_status: [ prepared ], 'init_status#last': prepared,
		restore_status: [ installed ], 'restore_status#last': installed,
		init_cancel: [ { ok: false, error: '后端拒绝取消候选' } ]
	});
	rendered = await renderPage(harness, prepared, installed);
	await confirmedClick(rendered, 'cancel-candidate');
	await settle();
	assert.ok(nodeText(rendered.page.feedback).includes('后端拒绝取消候选'));
	assert.ok(!nodeText(rendered.page.feedback).includes('操作已受理'));
	assert.ok(button(rendered.body, 'cancel-candidate'), 'a failed cancel keeps the entry available for retry');
}

async function cancelDuringCandidateReadContract() {
	const prepared = { ok: true, token: TOKEN, phase: 'prepared' };
	const expired = { ...prepared, phase: 'expired', prepared_expired_reason: 'cancelled-unapplied' };
	for (const order of [ 'candidate-first', 'cancel-first', 'read-first', 'refused', 'replaced', 'queued', 'mismatch' ]) {
		let open, cancel, read;
		const harness = createHarness({
			init_status: [ prepared, new Promise(resolve => { read = resolve; }) ],
			'restore_status#last': RESTORE_IDLE,
			init_candidate: [ new Promise(resolve => { open = resolve; }), PREPARED ],
			init_cancel: [ new Promise(resolve => { cancel = resolve; }) ]
		});
		const view = await renderPage(harness);
		const original = button(view.body, 'view-candidate');
		const opening = original.click();
		await settle();
		const cancelling = button(view.body, 'cancel-candidate').click();
		if (order === 'queued') open(PREPARED);
		button(view.root, 'confirmation-accept').click();
		await settle();
		if (order === 'candidate-first' || order === 'queued') {
			if (order === 'candidate-first') open(PREPARED);
			await opening;
			assert.ok(!button(view.body, 'do-apply'), order);
		}
		cancel(order === 'refused' ? { ok: false, error: '无法取消' }
			: order === 'mismatch' ? { ...expired, token: EXIT_TOKEN } : expired);
		await settle();
		if (order === 'cancel-first' || order === 'refused' || order === 'mismatch') {
			open(PREPARED);
			await opening;
			assert.ok(!button(view.body, 'do-apply'), order);
		}
		const next = order === 'refused' || order === 'mismatch' ? prepared : order === 'replaced' ? { ...prepared, token: EXIT_TOKEN } : expired;
		read(next);
		await cancelling;
		if (order === 'read-first' || order === 'replaced') {
			open(PREPARED);
			await opening;
		}
		await original.click();
		assert.strictEqual(view.page.current, 'overview', order);
		assert.strictEqual(view.page.status.token, next.token);
		assert.ok(!button(view.body, 'do-apply'), order);
		assert.strictEqual(harness.apiArgs('init_candidate').length, 1);
		assert.deepStrictEqual(harness.apiArgs('init_cancel'), [ [ TOKEN ] ]);
		assert.strictEqual(harness.apiArgs('init_apply').length, 0);
		assert.strictEqual(harness.posts.length, 0);
		if (order === 'mismatch') {
			assert.ok(nodeText(view.page.feedback).includes('无法核实'));
			assert.ok(!nodeText(view.page.feedback).includes('已取消'));
		}
		if (order === 'refused') {
			await button(view.body, 'view-candidate').click();
			assert.ok(button(view.body, 'do-apply'));
		}
	}
}

async function actionEvidenceContract() {
	for (const phase of [ 'corrupt', 'confirmed' ]) {
		const harness = createHarness({ init_status: [ STATUS_PENDING_READY, { ok: false } ], 'restore_status#last': RESTORE_IDLE });
		const view = await renderPage(harness);
		harness.setPostReply({ ok: true, operation: 'init-status', phase });
		await button(view.body, 'http-confirm').click();
		assert.ok(nodeText(view.page.feedback).includes('无法核实'));
		assert.ok(!nodeText(view.page.feedback).includes('已受理'));
		assert.strictEqual(button(view.body, 'http-confirm'), null);
		assert.strictEqual(harness.posts.length, 1);
	}

	const recovering = kind => ({ ...rollbackReport('conflict', kind), stage: 'reload:firewall' });
	// The restored network can be visible before exit finishes its archive.
	let finishExit;
	const exit = createHarness({
		init_status: [ recovering('exit'), rollbackReport('rolled_back', 'exit'), { ok: false } ],
		'restore_status#last': RESTORE_IDLE,
		init_recover: [ new Promise(resolve => { finishExit = resolve; }) ]
	});
	const overview = await renderPage(exit);
	const recovery = confirmedClick(overview, 'init-recover');
	await settle();
	await button(overview.body, 'refresh-status').click();
	finishExit(rollbackReport('exited', 'exit'));
	await recovery;
	assert.ok(nodeText(overview.body).includes('状态未知') && nodeText(overview.body).includes('已退出'));
	assert.strictEqual(exit.apiArgs('init_recover').length, 1);

	const prepared = { ok: true, token: TOKEN, phase: 'prepared' };
	for (const [ action, method, start, phase, label ] of [
		[ 'init-recover', 'init_recover', recovering('init'), 'rolled_back', '已回滚' ],
		[ 'init-recover', 'init_recover', recovering('exit'), 'exited', '已退出' ],
		[ 'cancel-candidate', 'init_cancel', prepared, 'expired', '候选已过期' ],
		[ 'http-confirm', null, STATUS_PENDING_READY, 'confirmed', '模式已确认' ],
		[ 'confirm-finish', 'init_finish', { ...STATUS_CONFIRMED, confirmation_error: '收尾失败' }, 'confirmed', '模式已确认' ]
	]) {
		const reply = { ok: true, operation: 'init-status', token: TOKEN, phase, stage: 'reload:odhcpd' };
		const replacement = { ...prepared, token: EXIT_TOKEN };
		const harness = createHarness({
			init_status: [ start, { ok: false }, { ok: false }, replacement ],
			'restore_status#last': RESTORE_IDLE, ...(method ? { [method]: [ reply ] } : {})
		});
		const view = await renderPage(harness);
		if (method) await confirmedClick(view, action);
		else {
			harness.setPostReply(reply);
			await button(view.body, action).click();
		}
		for (let attempt = 0; attempt < 2; attempt++) {
			if (attempt) await runPoll(harness);
			const text = nodeText(view.body);
			assert.ok(text.includes('状态未知') && text.includes(label) && text.includes(reply.stage), action);
			assert.ok(!text.includes('pending:dhcp.lan.ignore') && !text.includes('收尾失败'));
			assert.strictEqual(button(view.body, action), null);
			assert.strictEqual(button(view.body, 'view-candidate'), null);
		}
		await runPoll(harness);
		assert.ok(button(view.body, 'view-candidate'));
		assert.ok(!nodeText(view.body).includes(reply.stage));
		assert.strictEqual(method ? harness.apiArgs(method).length : harness.posts.length, 1);
	}
}

async function retryConfirmationEvidenceContract() {
	const previous = 'DNS 组或 TCP/UDP 查询验证失败';
	const changed = '确认已保存，但 watcher 启动或缓存清理失败；请重试确认';
	const start = { ...STATUS_PENDING_READY, operation: 'init-status', job: { kind: 'init', token: TOKEN, state: 'done' } };
	const retry = { ...start, remaining_seconds: 99, confirmation_error: previous };
	const success = { ...start, phase: 'confirmed', remaining_seconds: 0, http_confirmation_ready: false };
	const offline = { ok: false };
	for (const phase of [ 'confirmed', 'confirming' ]) {
		for (const variant of [ 'retry', 'declaration-lost', 'new-error', 'new-address', 'new-token', 'new-failure' ]) {
			const seen = { ...success, phase, confirmation_error: previous };
			if (variant === 'new-error') seen.confirmation_error = changed;
			if (variant === 'new-address') seen.management_address = '192.0.2.17';
			if (variant === 'new-failure') seen.failed_stage = 'reload:firewall';
			if (variant === 'new-token') seen.token = EXIT_TOKEN;
			const harness = createHarness({
				init_status: [ start, retry, seen, offline, offline, success ],
				restore_status: [ RESTORE_IDLE, RESTORE_IDLE, variant === 'declaration-lost' ? offline : RESTORE_IDLE ],
				'restore_status#last': RESTORE_IDLE
			});
			const view = await renderPage(harness);
			harness.setPostReply({ ok: false, error: previous });
			await button(view.body, 'http-confirm').click();
			assert.ok(nodeText(view.body).includes(previous));
			let finish;
			harness.setPostReply(new Promise(resolve => { finish = resolve; }));
			const confirming = button(view.body, 'http-confirm').click();
			await settle();
			assert.ok(!nodeText(view.body).includes('按提示重新确认'));
			await runPoll(harness);
			assert.ok(!nodeText(view.body).includes('请使用下方“完成确认收尾”'));
			finish(success);
			await confirming;
			for (let attempt = 0; attempt < 2; attempt++) {
				if (attempt) await runPoll(harness);
				const text = nodeText(view.body);
				assert.ok(text.includes('状态未知'));
				if (variant === 'retry' || variant === 'declaration-lost')
					assert.ok(text.includes('模式已确认') && !text.includes(previous), phase + ' ' + variant);
				else {
					assert.ok(text.includes(seen.confirmation_error));
					assert.strictEqual(view.page.networkReport.failed_stage, seen.failed_stage);
					assert.ok(!nodeText(view.page.feedback).includes('已受理'));
					assert.strictEqual(view.page.networkReport.token, seen.token);
					assert.strictEqual(view.page.networkReport.management_address, seen.management_address);
				}
				assert.strictEqual(button(view.body, 'http-confirm'), null);
				assert.strictEqual(button(view.body, 'confirm-finish'), null);
			}
			await runPoll(harness);
			assert.ok(!nodeText(view.body).includes(previous) && !nodeText(view.body).includes(changed));
			assert.strictEqual(harness.posts.length, 2);
			assert.strictEqual(harness.apiArgs('init_finish').length, 0);
		}
	}
}

async function staleStatusActionsContract() {
	const prepared = { ok: true, phase: 'prepared', token: TOKEN };
	const failedFinish = { ok: true, phase: 'confirmed', token: TOKEN, confirmation_error: 'watcher 启动失败' };
	for (const scenario of [
		[ 'cancel-candidate', 'init_cancel', prepared, STATUS_PENDING_READY ],
		[ 'cancel-candidate', 'init_cancel', prepared, { ok: true, phase: 'prepared', token: EXIT_TOKEN } ],
		[ 'confirm-finish', 'init_finish', failedFinish, Object.assign({}, STATUS_PENDING_READY, { token: EXIT_TOKEN }) ]
	]) {
		const action = scenario[0], method = scenario[1], oldStatus = scenario[2], currentStatus = scenario[3];
		const rejection = { ok: false, message: '原操作已被替换或状态已变，请重新检测' };
		const harness = createHarness({
			init_status: [ oldStatus, currentStatus ], 'init_status#last': currentStatus,
			'restore_status#last': RESTORE_IDLE,
			[method]: [ rejection ]
		});
		const rendered = await renderPage(harness);
		await confirmedClick(rendered, action);
		assert.deepStrictEqual(harness.apiArgs(method), [ [ TOKEN ] ], 'send the identity shown on the card');
		assert.strictEqual(harness.apiArgs('init_recover').length, 0, 'never fall back to broad recovery');
		assert.strictEqual(rendered.page.status.token, currentStatus.token);
		assert.strictEqual(rendered.page.status.phase, currentStatus.phase);
		if (currentStatus.phase === 'pending')
			await runPoll(harness);
		const feedback = nodeText(rendered.page.feedback);
		assert.ok(feedback.includes(rejection.message) && !feedback.includes('操作已受理'));
	}

	let finishOldRead;
	const oldRead = new Promise(function(resolve) { finishOldRead = resolve; });
	const expired = { ok: true, phase: 'expired', token: TOKEN, prepared_expired_reason: 'cancelled-unapplied' };
	const harness = createHarness({
		init_status: [ prepared, oldRead, expired ], 'restore_status#last': RESTORE_IDLE,
		init_cancel: [ expired ]
	});
	const rendered = await renderPage(harness);
	const oldRefresh = button(rendered.body, 'refresh-status').click();
	await confirmedClick(rendered, 'cancel-candidate');
	finishOldRead(prepared);
	await oldRefresh;
	assert.strictEqual(rendered.page.status.phase, 'expired', 'the post-cancel read must supersede the older refresh');
	assert.strictEqual(button(rendered.body, 'cancel-candidate'), null);
}

/* ---------- topology mode contracts (#66/#67) ---------- */

function rowById(root, id) {
	const node = elementById(root, id);
	assert.ok(node, 'expected #' + id);
	return node;
}
function shown(root, id) { return displayed(rowById(root, id)); }
function text(root, id) { return nodeText(rowById(root, id)); }
function includes(haystack, needle, what) { assert.ok(haystack.includes(needle), (what || 'text') + ' must include ' + needle); }
function setInput(input, value) {
	input.value = value;
	for (const event of [ 'input', 'change' ])
		if (typeof input.listeners[event] === 'function')
			input.listeners[event]();
}
function selectOption(select, value) {
	select.value = value;
	if (typeof select.listeners.change === 'function')
		select.listeners.change();
}
function acknowledge(root, id) {
	findAll(root, function(node) { return node.getAttribute('id') === id; })[0].checked = true;
}
function rowTextByName(table, name) {
	const row = findAll(table, function(node) {
		return node.getAttribute('class') === 'tr' && node.children.length && nodeText(node.children[0]) === name;
	})[0];
	return row ? nodeText(row) : null;
}
/* The request must be refused before it is sent and the reason stays visible. */
function refused(rendered, harness, method, sent, expected) {
	assert.strictEqual(harness.apiArgs(method).length, sent, 'no further ' + method + ' request');
	includes(nodeText(rendered.page.feedback), expected, 'feedback');
}
async function openInit(harness) {
	const rendered = await renderPage(harness, STATUS_ABSENT, RESTORE_IDLE);
	await button(rendered.body, 'open-init').click();
	await settle();
	return rendered;
}

async function topologyModeSelectionContract() {
	/* Single-arm: the access interface doubles as the ordinary exit and the
	 * upstream main router is the mandatory 14th column. */
	const harness = createHarness({ init_status: [ STATUS_ABSENT ], 'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE ], init_discover: [ DISCOVER ], init_preview: [ PREVIEW ] });
	const rendered = await openInit(harness);
	const body = rendered.body, form = rendered.page.form;
	assert.strictEqual(rendered.page.confirmed, null);
	assert.ok(!shown(body, 'routepolicy-topology-roles') && !shown(body, 'routepolicy-ordinary-gateway'), 'roles wait for the mode');
	await button(body, 'make-preview').click();
	refused(rendered, harness, 'init_preview', 0, '请先选择拓扑模式');
	chooseMode(form, 'single');
	assert.ok(shown(body, 'routepolicy-default-fixed') && !shown(body, 'routepolicy-default-row'), 'single-arm fixes the ordinary exit to the access interface');
	includes(text(body, 'routepolicy-default-fixed-name'), 'lan（br-lan / 192.0.2.1/24）');
	includes(text(body, 'routepolicy-ordinary-gateway'), '主路由网关');
	assert.deepStrictEqual(selectValues(form.policySelect), [ '-', 'usbwan', 'wan', '---create---' ], 'single-arm keeps every non-access exit for the policy role');
	selectOption(form.policySelect, '---create---');
	await button(body, 'make-preview').click();
	refused(rendered, harness, 'init_preview', 0, '单臂模式必须填写上游主路由网关');
	includes(text(body, 'routepolicy-topology-issues'), '单臂模式必须填写上游主路由网关');
	setInput(form.ordinaryGateway, 'main-router');
	await button(body, 'make-preview').click();
	refused(rendered, harness, 'init_preview', 0, '普通出口网关必须是 IPv4 地址');
	setInput(form.ordinaryGateway, '192.0.2.254');
	setInput(form.dnsPolicy, '223.5.5.5');
	await button(body, 'make-preview').click();
	await settle();
	assertInitContent(harness.apiArgs('init_preview'), 'lan\tlan\trp_init_policy\tpolicy\teth1\tdhcp\t-\t-\t-\t-\t-\t-\t223.5.5.5', '192.0.2.254');
	includes(text(body, 'routepolicy-target-roles'), 'rp_init_policy（eth1 / DHCP 下发）', 'preview target roles');

	/* Separate without a free NIC: no create option, the access interface is
	 * never accepted, exits must sit on distinct L3 devices. */
	const noNic = createHarness({ init_status: [ STATUS_ABSENT ], 'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE ], init_discover: [ Object.assign({}, DISCOVER, { unclaimed_devices: [] }) ] });
	const second = await openInit(noNic);
	const form2 = second.page.form;
	chooseMode(form2, 'separate');
	assert.deepStrictEqual(selectValues(form2.defaultSelect), [ '-', 'usbwan', 'wan' ], 'no free NIC: no create option');
	assert.deepStrictEqual(selectValues(form2.policySelect), [ '-', 'usbwan', 'wan' ]);
	selectOption(form2.defaultSelect, 'lan');
	assert.strictEqual(form2.defaultSelect.value, '-', 'the access interface is never the separate ordinary exit');
	selectOption(form2.defaultSelect, 'wan');
	assert.deepStrictEqual(selectValues(form2.policySelect), [ '-' ], 'usbwan shares eth0 with the chosen ordinary exit');
	assert.ok(!shown(second.body, 'routepolicy-ordinary-gateway'), 'a DHCP ordinary exit carries no gateway');
	await button(second.body, 'make-preview').click();
	refused(second, noNic, 'init_preview', 0, '请选择策略出口逻辑接口');

	/* An existing static ordinary exit carries the optional gateway column,
	 * pre-filled from netifd's effective default route. */
	const staticHarness = createHarness({ init_status: [ STATUS_ABSENT ], 'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE ], init_discover: [ STATIC_WAN_DISCOVER ], init_preview: [ PREVIEW ] });
	const third = await openInit(staticHarness);
	const form3 = third.page.form;
	chooseMode(form3, 'separate');
	selectOption(form3.accessSelect, 'lan');
	selectOption(form3.defaultSelect, 'wan');
	assert.strictEqual(form3.ordinaryGateway.value, '198.51.100.1', 'pre-filled from netifd');
	includes(text(third.body, 'routepolicy-ordinary-gateway'), 'netifd 报告的默认路由');
	assert.deepStrictEqual(selectValues(form3.policySelect), [ '-', '---create---' ], 'usbwan shares eth0 with the ordinary exit');
	selectOption(form3.policySelect, '---create---');
	setInput(form3.dnsPolicy, '223.5.5.5');
	await button(third.body, 'make-preview').click();
	await settle();
	assertInitContent(staticHarness.apiArgs('init_preview'), 'lan\twan\trp_init_policy\tpolicy\teth1\tdhcp\t-\t-\t-\t-\t-\t-\t223.5.5.5', '198.51.100.1');
}

async function confirmedTopologySwitchContract() {
	const line = 'lan\twan\trp_init_policy\t-\t-\t-\t-\t-\t-\t-\t-\t223.5.5.5\t-';
	const harness = createHarness({
		init_status: [ STATUS_CONFIRMED_SINGLE, STATUS_CONFIRMED_SINGLE, STATUS_APPLYING, STATUS_PENDING_READY, STATUS_PENDING_READY ],
		restore_status: [ RESTORE_IDLE, RESTORE_IDLE ], 'init_discover#last': CONFIRMED_DISCOVER,
		init_preview: [ PREVIEW, PREVIEW ], init_prepare: [ PREPARED ], init_apply: [ { ok: true, message: 'accepted' } ]
	});
	const rendered = await renderPage(harness, STATUS_CONFIRMED_SINGLE, RESTORE_IDLE);
	assert.ok(button(rendered.body, 'open-switch') && !button(rendered.body, 'open-init'), 'a confirmed instance offers switching only');
	includes(nodeText(rendered.body), '切换网络模式');
	includes(nodeText(rendered.body), '单臂（接入与默认出口共用接口 lan）', 'health panel');
	await button(rendered.body, 'open-switch').click();
	await settle();
	const body = rendered.body, form = rendered.page.form;
	includes(text(body, 'routepolicy-confirmed-topology'), '设备上已有已确认的接管记录');
	/* Effective and inactive default routes are told apart in the netifd table. */
	const table = elementById(body, 'routepolicy-discover-interfaces');
	includes(rowTextByName(table, 'wan'), 'netifd 报告 198.51.100.1；未生效（inactive）198.51.100.9');
	const usbwanRow = rowTextByName(table, 'usbwan');
	assert.ok(usbwanRow.includes('仅未生效（inactive）203.0.113.254') && !usbwanRow.includes('已生效'), 'an inactive-only route is never shown as effective: ' + usbwanRow);
	assert.deepStrictEqual([ form.modeSelect.value, form.accessSelect.value, form.policySelect.value, form.ordinaryGateway.value, form.dnsDefault.value ],
		[ 'single', 'lan', 'rp_init_policy', '192.0.2.254', '223.5.5.5' ], 'pre-filled from the confirmed record');
	assert.strictEqual(rowById(body, 'routepolicy-topology-issues').children.length, 0, 'an unchanged topology has no blocking issue');
	includes(text(body, 'routepolicy-topology-diff'), '记录网关 192.0.2.254；netifd 报告 192.0.2.254');
	await button(body, 'make-preview').click();
	await settle();
	assertInitContent(harness.apiArgs('init_preview').slice(0, 1), 'lan\tlan\trp_init_policy\t-\t-\t-\t-\t-\t-\t-\t-\t223.5.5.5\t-', '192.0.2.254');
	/* Back to a fresh form, then switch to separate: the confirmed policy
	 * device stays reserved, the old DNS may be kept, the gateway column
	 * is still sent as `-`, and nothing else is re-sent on the way. */
	await button(body, 'back-form').click();
	await settle();
	const form2 = rendered.page.form;
	assert.deepStrictEqual([ form2.modeSelect.value, form2.policySelect.value, form2.ordinaryGateway.value ], [ 'single', 'rp_init_policy', '192.0.2.254' ], 'a fresh form is pre-filled again');
	chooseMode(form2, 'separate');
	assert.deepStrictEqual(selectValues(form2.defaultSelect), [ '-', 'usbwan', 'wan' ], 'the confirmed policy device is reserved');
	assert.ok(!shown(body, 'routepolicy-dns-reconfirm'), 'no DNS notice before a new ordinary exit');
	selectOption(form2.defaultSelect, 'wan');
	assert.ok(shown(body, 'routepolicy-dns-reconfirm') && form2.dnsDefault.value === '223.5.5.5', 'the DNS notice is informational: the old DNS stays');
	assert.deepStrictEqual(selectValues(form2.policySelect), [ '-', 'rp_init_policy' ], 'usbwan shares eth0 with the new ordinary exit');
	await button(body, 'make-preview').click();
	await settle();
	assertInitContent(harness.apiArgs('init_preview').slice(1, 2), line);
	includes(text(body, 'routepolicy-target-roles'), 'wan（eth0 / 198.51.100.2/24）', 'preview target roles');
	acknowledge(body, 'routepolicy-preview-ack');
	await confirmedClick(rendered, 'do-prepare');
	await settle();
	assertInitContent(harness.apiArgs('init_prepare'), line);
	acknowledge(body, 'routepolicy-apply-ack');
	await confirmedClick(rendered, 'do-apply');
	await settle();
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ]);
	await runPoll(harness);
	assert.ok(nodeText(body).includes('待重连确认'), 'polling reaches the pending confirmation');
	assert.deepStrictEqual(harness.apiArgs('init_apply'), [ [ TOKEN ] ], 'polling never re-sends the apply');
	/* Reload from persistent state: the pending confirmation converges by
	 * itself; connectivity confirmation is not an egress check. */
	const reloaded = createHarness({ init_status: [ STATUS_PENDING_READY, STATUS_PENDING_READY ], restore_status: [ RESTORE_IDLE ] });
	const fresh = await renderPage(reloaded, STATUS_PENDING_READY, RESTORE_IDLE);
	includes(nodeText(fresh.body), '连接确认（只确认管理连通，不代替出口验证）');
	includes(nodeText(fresh.body), '终端 IPv4 网关 / DNS');
	assert.ok(!reloaded.apiCalls().some(function(method) { return /^init_(preview|prepare|apply)$/.test(method); }), 'a reload never re-sends');
}

async function twoNicConfirmedSwitchContract() {
	/* Real two-NIC box, confirmed single-arm, the phone being the policy exit:
	 * without a third NIC nothing is left for a separate ordinary exit, so the
	 * switch is blocked before any request and neither the phone nor the L3
	 * aliases of access or phone are offered. */
	const status = confirmedStatus('lan', 'lan', 'usb');
	for (const free of [ [], [ { name: 'eth2', up: true } ] ]) {
		const harness = createHarness({ init_status: [ status, status ], 'init_status#last': status, restore_status: [ RESTORE_IDLE ], 'init_discover#last': twoNicDiscover(free), init_preview: [ PREVIEW ] });
		const rendered = await renderPage(harness, status, RESTORE_IDLE);
		await button(rendered.body, 'open-switch').click();
		await settle();
		const body = rendered.body, form = rendered.page.form;
		chooseMode(form, 'separate');
		assert.strictEqual(form.policySelect.value, 'usb', 'the phone stays the policy exit');
		assert.deepStrictEqual(selectValues(form.defaultSelect), free.length ? [ '-', '---create---' ] : [ '-' ], 'access and phone devices (and their aliases) are excluded');
		await button(body, 'make-preview').click();
		if (!free.length) {
			refused(rendered, harness, 'init_preview', 0, '缺少独立普通出口');
			includes(text(body, 'routepolicy-topology-issues'), '缺少独立普通出口');
			continue;
		}
		refused(rendered, harness, 'init_preview', 0, '请选择默认出口逻辑接口');
		selectOption(form.defaultSelect, '---create---');
		assert.strictEqual(form.deviceSelect.value, 'eth2', 'the free third NIC is used for the new ordinary exit');
		/* The backend's preserve-roles rule is mirrored before any request. */
		selectOption(form.policySelect, 'usb_alias');
		await button(body, 'make-preview').click();
		refused(rendered, harness, 'init_preview', 0, '切换普通出口时必须保留已确认的接入接口 lan 与策略接口 usb');
		selectOption(form.policySelect, 'usb');
		await button(body, 'make-preview').click();
		await settle();
		assertInitContent(harness.apiArgs('init_preview'), 'lan\trp_init_default\tusb\tdefault\teth2\tdhcp\t-\t-\t-\t-\t-\t223.5.5.5\t-');
		includes(text(body, 'routepolicy-target-roles'), 'usb（usb0 / 192.168.42.100/24）', 'preview target roles');
	}
}

async function confirmedSummaryAbsentContract() {
	/* Older rpcd builds omit init_discover.confirmed or report null / a partial
	 * record: the form degrades to a first-time form without a reference. */
	for (const variant of [ undefined, null, { access: 'lan', default_interface: 'lan' }, 'lan' ]) {
		const discover = Object.assign({}, DISCOVER);
		if (variant === undefined)
			delete discover.confirmed;
		else
			discover.confirmed = variant;
		const rendered = await openInit(createHarness({ init_status: [ STATUS_ABSENT ], 'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE ], init_discover: [ discover ] }));
		assert.strictEqual(rendered.page.confirmed, null, 'no usable confirmed record: ' + JSON.stringify(variant));
		assert.strictEqual(elementById(rendered.body, 'routepolicy-confirmed-topology'), null);
		assert.deepStrictEqual([ rendered.page.form.modeSelect.value, rendered.page.form.policySelect.value ], [ '-', '-' ]);
		includes(nodeText(rendered.body), '选择拓扑与必要输入');
	}
}

async function restoreMappingContract() {
	/* A restore mapping is the operator's explicit choice: never overridden by
	 * the confirmed record, and restore_prepare keeps the 14-16 field contract
	 * (13 mapping fields + danger + unknown_confirm + optional gateway). */
	const restore = candidate();
	for (const scenario of [
		/* single-arm mapping: the gateway is pre-filled from netifd's effective route */
		[ 'single', null, 'usbwan', '192.0.2.254', 'lan\tlan\tusbwan\t-\t-\t-\t-\t-\t-\t-\t-\t-\t-\t1\t1\t192.0.2.254' ],
		/* separate mapping onto a DHCP ordinary exit: no gateway column at all */
		[ 'separate', 'wan', 'rp_init_policy', null, 'lan\twan\trp_init_policy\t-\t-\t-\t-\t-\t-\t-\t-\t-\t-\t1\t1' ]
	]) {
		const harness = createHarness({
			init_status: [ STATUS_CONFIRMED_SINGLE ], restore_status: [ RESTORE_IDLE, RESTORE_IDLE, restore ],
			'init_status#last': STATUS_CONFIRMED_SINGLE, 'restore_status#last': restore,
			init_discover: [ CONFIRMED_DISCOVER ], config_import: [ candidate() ],
			restore_prepare: [ PREPARED ]
		});
		const rendered = await renderPage(harness, STATUS_CONFIRMED_SINGLE, RESTORE_IDLE);
		await button(rendered.body, 'open-restore').click();
		await settle();
		elementById(rendered.body, 'routepolicy-restore-import').value = 'replacement declaration';
		await confirmedClick(rendered, 'config-import');
		await settle();
		const form = rendered.page.form;
		assert.ok(form && rendered.page.confirmed, 'the mapping form renders with the confirmed record');
		assert.deepStrictEqual([ form.modeSelect.value, form.policySelect.value, form.ordinaryGateway.value ], [ '-', '-', '' ], 'restore mapping never inherits the confirmed roles');
		includes(nodeText(rendered.body), '仅供对照');
		chooseMode(form, scenario[0]);
		selectOption(form.accessSelect, 'lan');
		if (scenario[1])
			selectOption(form.defaultSelect, scenario[1]);
		selectOption(form.policySelect, scenario[2]);
		assert.strictEqual(form.ordinaryGateway.value, scenario[3] || '', 'the gateway follows the mapping role');
		assert.strictEqual(shown(rendered.body, 'routepolicy-ordinary-gateway'), !!scenario[3]);
		assert.ok(!shown(rendered.body, 'routepolicy-dns-reconfirm'), 'the switching DNS notice never applies to a restore mapping');
		acknowledge(rendered.body, 'routepolicy-restore-danger-ack');
		acknowledge(rendered.body, 'routepolicy-restore-unportable-ack');
		await button(rendered.body, 'restore-prepare').click();
		await settle();
		assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [ [ scenario[4], REVISION ] ], 'restore field count for mode ' + scenario[0]);
	}
}

async function recoveryAndCandidateDisplayContract() {
	const status = { ok: true, phase: 'rolled_back', active: { token: TOKEN, dns_boot_state: 'retrying', failed_stage: 'boot-dns-admission' } };
	const harness = createHarness({ 'init_status#last': status, 'restore_status#last': RESTORE_IDLE });
	const rendered = await renderPage(harness, status, RESTORE_IDLE);
	includes(nodeText(rendered.body), '启动失败阶段');
	includes(nodeText(rendered.body), 'boot-dns-admission');
	assert.ok(rendered.page.needsPoll(), 'cold recovery must refresh even after the last transaction has rolled back');
	const content = [ 'lan', 'rp_init_default', 'phone', 'default', 'eth9', 'static', '203.0.113.10', '24', '203.0.113.254', '-', '-', '192.0.2.53', '198.51.100.53', '-' ].join('\t');
	const preview = nodeText(rendered.page.targetRolesSection(content));
	includes(preview, '候选网关 203.0.113.254');
	assert.ok(!preview.includes('已生效 203.0.113.254'));
	const saved = { candidate: [
		'set\troutepolicy.main.lan_interface\tlan', 'set\troutepolicy.main.default_interface\trp_init_default',
		'set\troutepolicy.main.policy_interface\tphone', 'set\tsmartdns.rp_init_default_1.addition_arg\t-interface eth9'
	].join('\n') };
	includes(nodeText(rendered.page.savedRoleSummary(saved)), 'rp_init_default（eth9）');
}

async function rejectedPreparedApplyContract() {
	const status = { ok: true, phase: 'prepared', token: TOKEN, job: { kind: 'init', state: 'failed', token: TOKEN, error: '存在未确认配置' } };
	const harness = createHarness({ 'init_status#last': status, 'restore_status#last': RESTORE_IDLE });
	const rendered = await renderPage(harness, status, RESTORE_IDLE);
	includes(nodeText(rendered.body), '设备已拒绝应用候选');
	includes(nodeText(rendered.body), '存在未确认配置');
	assert.ok(button(rendered.body, 'cancel-candidate'));
	assert.ok(!button(rendered.body, 'view-candidate'));
	rendered.page.applyIntent = { kind: 'init', token: TOKEN };
	rendered.page.settleApplyIntent(null);
	assert.strictEqual(rendered.page.applyIntent, null);
	assert.strictEqual(rendered.page.needsPoll(), false);
}

async function recoveryEvidenceContract() {
	const address = '192.0.2.9';
	const status = { ok: true, phase: 'rolled_back', management_address: address, token: TOKEN,
		failed_stage: 'reload:firewall', stage: 'reload:odhcpd', job: { kind: 'init', state: 'failed', token: TOKEN } };
	const conflict = Object.assign({}, status, {
		phase: 'conflict', failed_stage: 'runtime-verify', verification_error: 'expected management address not active',
		conflicts: 'pending:dhcp.lan.ignore\npending-service:dnsmasq:dhcp\npending-service:odhcpd:dhcp\nunavailable-package:firewall\n<b>note</b>',
		deferred_services: 'dnsmasq:dhcp\nodhcpd:dhcp\nrestore:smartdns:field-or-pending-conflict\npolicy-runtime:network',
		link_restore_error: '<b>link record</b>', policy_restore_error: 'policy record'
	});
	const harness = createHarness({
		init_status: [ STATUS_PENDING_READY, Object.assign({}, status, { phase: 'rolling_back' }),
			{ __reject: 'offline' }, conflict, status ],
		restore_status: [ RESTORE_IDLE ], 'restore_status#last': RESTORE_IDLE
	});
	const rendered = await renderPage(harness);
	const text = () => nodeText(rendered.body);
	assert.ok(button(rendered.body, 'http-confirm'));
	await runPoll(harness);
	assert.ok(text().includes('回滚中') && text().includes('等待'));
	assert.ok(!text().includes('重新登录') && !button(rendered.body, 'http-confirm'));
	assert.ok(!findAll(rendered.body, n => n.tagName === 'a' && String(n.getAttribute('href')).includes(address)).length);
	await runPoll(harness);
	assert.ok(text().includes('状态未知') && !text().includes('重新登录'));
	assert.strictEqual(button(rendered.body, 'init-recover'), null);
	await runPoll(harness);
	for (const value of [ '运行检查', 'runtime-verify', conflict.verification_error, '待提交', '配置包 dhcp、network', '暂缓重载 dnsmasq、odhcpd、出站策略', '恢复受阻 smartdns',
		'配置包暂不可用 firewall', '勿新建空包', conflict.conflicts, conflict.link_restore_error, conflict.policy_restore_error ])
		assert.ok(text().includes(value), 'missing recovery evidence: ' + value);
	assert.ok(button(rendered.body, 'init-recover') && !text().includes('重新登录'));
	assert.ok(!findAll(rendered.body, n => n.html && n.html.includes('<b>')).length, 'diagnostics must reach LuCI as literal text');
	await rendered.page.refreshStatus();
	await settle();
	assert.ok(!button(rendered.body, 'init-recover') && !text().includes('待提交'));
	for (const value of [ '已回滚', '防火墙', 'reload:firewall', '最后记录', 'reload:odhcpd', address, '变更前的管理地址' ])
		assert.ok(text().includes(value), 'missing rollback guidance: ' + value);
	assert.ok(!text().includes('重新登录') && !text().includes('当前阶段'));
	assert.ok(harness.apiCalls().every(method => [ 'init_status', 'restore_status' ].includes(method)));
	assert.strictEqual(harness.posts.length, 0);

	for (const management_address of [ '', undefined, address ]) {
		const st = Object.assign({}, status, { management_address });
		const result = await renderPage(createHarness({ init_status: [ st ], restore_status: [ RESTORE_IDLE ] }));
		const summary = nodeText(result.body);
		assert.ok(summary.includes('当前地址未知') && summary.includes('变更前的管理地址') && !summary.includes('重新登录'));
	}

	for (const [ phase, failure, evidence ] of [
		[ 'rolled_back', 'confirmation-window', '剩余时间不足' ],
		[ 'rolled_back', 'confirmation-timeout', '确认窗口已结束' ],
		[ 'rolled_back', '', '未记录失败阶段' ],
		[ 'conflict', 'unrecognized-stage', 'unrecognized-stage' ],
		[ 'confirmed', '', '模式已确认' ], [ 'expired', '', '已过期' ], [ 'other', '', '未知状态' ], [ 'constructor', '', '未知状态' ]
	]) {
		const st = { ok: true, token: TOKEN, phase, failed_stage: failure, management_address: address };
		const result = await renderPage(createHarness({ init_status: [ st ], restore_status: [ RESTORE_IDLE ] }));
		const summary = nodeText(result.body);
		assert.ok(summary.includes(evidence) && !summary.includes('确认前请先在该地址重新登录'), phase + '/' + failure);
		assert.strictEqual(button(result.body, 'http-confirm'), null);
		if (phase === 'conflict')
			assert.ok(summary.includes('未提供具体冲突') && button(result.body, 'init-recover'));
	}
}

async function rolledBackEntryContract() {
	/* The newest transaction rolled back while a takeover stays active: the
	 * entry must still be the switching one. A first-time rollback without an
	 * active takeover (or with an unusable token) keeps the first-time entry. */
	for (const scenario of [
		[ { active: { token: TOKEN, phase: 'confirmed' } }, 'open-switch', '切换网络模式' ],
		[ { active: null }, 'open-init', '首次配置向导' ],
		[ { active: { token: 'broken' } }, 'open-init', '首次配置向导' ]
	]) {
		const status = Object.assign({ ok: true, phase: 'rolled_back', token: TOKEN }, scenario[0]);
		const harness = createHarness({ init_status: [ status ], 'init_status#last': status, restore_status: [ RESTORE_IDLE ] });
		const rendered = await renderPage(harness, status, RESTORE_IDLE);
		const other = scenario[1] === 'open-switch' ? 'open-init' : 'open-switch';
		assert.ok(button(rendered.body, scenario[1]) && !button(rendered.body, other),
			'rolled_back + ' + JSON.stringify(scenario[0]) + ' offers ' + scenario[1] + ' only');
		includes(nodeText(rendered.body), scenario[2]);
	}
}

/* #89: the mapping and both confirmations belong to one candidate revision.
 * The import reply is the reviewed candidate and is rendered directly; a
 * re-read, a second import, a lost reply, an edited text or a late reply can
 * never hand another declaration (same counts, same unportable list, one IP
 * line different) the confirmations given for the previous one. */
async function restoreCandidateIdentityContract() {
	const importText = rendered => elementById(rendered.body, 'routepolicy-restore-import');
	const restoreReads = harness => harness.apiCalls().filter(function(m) { return m === 'restore_status'; }).length;
	const confirmations = (rendered, checked) => {
		for (const id of [ 'routepolicy-restore-danger-ack', 'routepolicy-restore-unportable-ack' ])
			assert.strictEqual(rowById(rendered.body, id).checked, checked, id + ' checked=' + checked);
	};
	function mapSeparate(rendered) {
		const form = rendered.page.form;
		chooseMode(form, 'separate');
		form.accessSelect.value = 'lan';
		form.defaultSelect.value = 'wan';
		form.policySelect.value = 'usbwan';
	}
	const confirmBoth = rendered => {
		acknowledge(rendered.body, 'routepolicy-restore-danger-ack');
		acknowledge(rendered.body, 'routepolicy-restore-unportable-ack');
	};
	async function openRestore(harness) {
		const rendered = await renderPage(harness, STATUS_ABSENT, RESTORE_IDLE);
		await button(rendered.body, 'open-restore').click();
		await settle();
		return rendered;
	}
	async function importDeclaration(rendered, text) {
		importText(rendered).value = text;
		await confirmedClick(rendered, 'config-import');
		await settle();
	}

	/* Import success: the reply itself is the reviewed candidate, no follow-up read. */
	let harness = createHarness({
		'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE, RESTORE_IDLE ], 'restore_status#last': RESTORE_IDLE,
		'init_discover#last': DISCOVER, config_import: [ candidate() ], restore_prepare: [ PREPARED ]
	});
	let rendered = await openRestore(harness);
	includes(nodeText(rendered.body), '当前没有待映射的导入声明');
	assert.strictEqual(button(rendered.body, 'restore-prepare'), null, 'nothing can be prepared without a staged candidate');
	await importDeclaration(rendered, 'routepolicy-config\t1\nsensitive\t1\n192.0.2.7\thttps://secret.example/feed\n');
	includes(nodeText(rendered.body), '刚导入的候选（本页第 1 次导入）');
	includes(nodeText(rendered.body), REVISION, 'the reviewed revision');
	const counts = nodeText(rowById(rendered.body, 'routepolicy-restore-counts'));
	for (const expected of [ '域名策略规则12', '域名默认规则1', 'IPv4 策略规则7', 'IPv4 默认规则0', '本地主机记录3', '清单来源2', '替换', '本次为 0 的类别：IPv4 默认规则', '准备恢复时会替换应用配置', '来源含停用项' ])
		includes(counts, expected, 'candidate counts');
	for (const secret of [ '192.0.2.7', 'secret.example', 'sensitive' ])
		assert.ok(!nodeText(rendered.body).includes(secret), 'the declaration text is never echoed: ' + secret);
	assert.strictEqual(restoreReads(harness), 2, 'the import reply is rendered directly, without a candidate re-read');
	mapSeparate(rendered);
	confirmations(rendered, false);
	await button(rendered.body, 'restore-prepare').click();
	includes(nodeText(rendered.page.feedback), '必须勾选危险确认');
	acknowledge(rendered.body, 'routepolicy-restore-danger-ack');
	await button(rendered.body, 'restore-prepare').click();
	includes(nodeText(rendered.page.feedback), '必须逐项确认');
	acknowledge(rendered.body, 'routepolicy-restore-unportable-ack');
	await button(rendered.body, 'restore-prepare').click();
	await settle();
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [ [ MAPPING15, REVISION ] ], 'restore_prepare echoes the reviewed revision as its second argument');

	/* Re-reading the same revision keeps the import label but rebuilds the form. */
	harness = createHarness({
		'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE, RESTORE_IDLE, candidate() ], 'restore_status#last': candidate(),
		'init_discover#last': DISCOVER, config_import: [ candidate() ]
	});
	rendered = await openRestore(harness);
	await importDeclaration(rendered, 'declaration A');
	mapSeparate(rendered);
	confirmBoth(rendered);
	await button(rendered.body, 'restore-reread').click();
	await settle();
	includes(nodeText(rendered.body), '刚导入的候选（本页第 1 次导入）');
	includes(nodeText(rendered.body), '一致');
	confirmations(rendered, false);
	assert.strictEqual(rendered.page.form.modeSelect.value, '-', 'a re-read rebuilds the mapping');
	assert.ok(!shown(rendered.body, 'routepolicy-restore-text-changed'), 'the unedited draft still belongs to this revision');
	includes(nodeText(rowById(rendered.body, 'routepolicy-discover-interfaces')), '198.51.100.2', 'the interface evidence stays visible');
	assert.ok(!nodeText(rendered.body).includes('读取目标设备接口以完成重新映射'), 'cached results replace the loading text');
	assert.strictEqual(harness.apiArgs('init_discover').length, 1, 'rebuilding the form can reuse the existing device self-check');

	/* A staged candidate read from the device is not presented as just imported. */
	harness = createHarness({
		'init_status#last': STATUS_ABSENT,
		restore_status: [ RESTORE_IDLE, candidate(), candidate({ candidate_revision: REVISION_B }) ],
		'init_discover#last': DISCOVER, restore_prepare: [ PREPARED ]
	});
	rendered = await openRestore(harness);
	includes(nodeText(rendered.body), '设备保留的导入声明');
	assert.ok(!nodeText(rendered.body).includes('刚导入的候选'), 'a read-back is never presented as the import just made');
	includes(nodeText(rendered.body), '重新导入', 'an unrecognizable staged declaration asks for a re-import');
	mapSeparate(rendered);
	confirmBoth(rendered);
	const replaced = button(rendered.body, 'restore-prepare');
	const oldDanger = rowById(rendered.body, 'routepolicy-restore-danger-ack');
	const firstCounts = nodeText(rowById(rendered.body, 'routepolicy-restore-counts'));
	await button(rendered.body, 'restore-reread').click();
	await settle();
	includes(nodeText(rendered.body), REVISION_B, 'the replacement revision');
	assert.ok(!nodeText(rendered.body).includes(REVISION), 'the replaced revision is gone');
	assert.strictEqual(nodeText(rowById(rendered.body, 'routepolicy-restore-counts')), firstCounts, 'the counts cannot tell A from B');
	assert.strictEqual(rendered.page.form.modeSelect.value, '-', 'the mapping is rebuilt for the replacement');
	confirmations(rendered, false);
	oldDanger.checked = true;
	await replaced.click();
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [], 'the detached prepare button is inert');
	mapSeparate(rendered);
	await button(rendered.body, 'restore-prepare').click();
	includes(nodeText(rendered.page.feedback), '必须勾选危险确认', 'the replacement must be confirmed again');
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [], 'no confirmation carries over to the replacement');
	confirmBoth(rendered);
	await button(rendered.body, 'restore-prepare').click();
	await settle();
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [ [ MAPPING15, REVISION_B ] ], 'only the reviewed replacement is prepared');

	/* Editing the text withdraws the confirmations; a second import starts over. */
	const otherRevision = 'c'.repeat(32);
	harness = createHarness({
		'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE, RESTORE_IDLE, candidate(), candidate({ candidate_revision: otherRevision }) ], 'restore_status#last': RESTORE_IDLE,
		'init_discover#last': DISCOVER, config_import: [ candidate(), candidate({ candidate_revision: REVISION_B }) ], restore_prepare: [ PREPARED ]
	});
	rendered = await openRestore(harness);
	await importDeclaration(rendered, 'declaration A');
	mapSeparate(rendered);
	confirmBoth(rendered);
	setInput(importText(rendered), 'declaration B');
	confirmations(rendered, false);
	assert.ok(shown(rendered.body, 'routepolicy-restore-text-changed'), 'the page says the shown candidate is still the imported one');
	await button(rendered.body, 'restore-prepare').click();
	includes(nodeText(rendered.page.feedback), '必须勾选危险确认');
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), []);
	for (const revision of [ REVISION, otherRevision ]) {
		await button(rendered.body, 'restore-reread').click();
		await settle();
		includes(nodeText(rendered.body), revision);
		assert.strictEqual(importText(rendered).value, 'declaration B');
		assert.ok(shown(rendered.body, 'routepolicy-restore-text-changed'), 're-reading a staged revision cannot vouch for the edited draft');
		confirmations(rendered, false);
	}
	await importDeclaration(rendered, 'declaration B');
	includes(nodeText(rendered.body), '刚导入的候选（本页第 2 次导入）');
	includes(nodeText(rendered.body), REVISION_B);
	assert.ok(!shown(rendered.body, 'routepolicy-restore-text-changed'));
	assert.strictEqual(rendered.page.form.modeSelect.value, '-', 'the second import rebuilds the mapping');
	confirmations(rendered, false);
	await button(rendered.body, 'restore-prepare').click();
	includes(nodeText(rendered.page.feedback), '请先选择拓扑模式');
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [], 'the second import inherits nothing from the first');
	assert.deepStrictEqual(harness.apiArgs('config_import'), [ [ 'declaration A' ], [ 'declaration B' ] ]);
	mapSeparate(rendered);
	confirmBoth(rendered);
	await button(rendered.body, 'restore-prepare').click();
	await settle();
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [ [ MAPPING15, REVISION_B ] ]);

	/* A lost import reply shows nothing to prepare; the explicit re-read shows
	 * what the device actually holds, labelled as staged rather than imported. */
	harness = createHarness({
		'init_status#last': STATUS_ABSENT,
		restore_status: [ RESTORE_IDLE, RESTORE_IDLE, candidate({ candidate_revision: REVISION_B }) ], 'restore_status#last': RESTORE_IDLE,
		'init_discover#last': DISCOVER, config_import: [ { __reject: 'import reply lost' } ]
	});
	rendered = await openRestore(harness);
	await importDeclaration(rendered, 'declaration A');
	includes(nodeText(rendered.body), '导入结果未知');
	assert.ok(!nodeText(rendered.page.feedback).includes('import reply lost'));
	assert.strictEqual(button(rendered.body, 'restore-prepare'), null, 'an interrupted import shows nothing to prepare');
	assert.strictEqual(rendered.page.form, null);
	assert.strictEqual(restoreReads(harness), 2, 'a failed import is not followed by a read that could surface another declaration');
	await button(rendered.body, 'restore-reread').click();
	await settle();
	includes(nodeText(rendered.body), '设备保留的导入声明');
	includes(nodeText(rendered.body), REVISION_B);
	assert.ok(!nodeText(rendered.body).includes('刚导入的候选'));
	assert.ok(shown(rendered.body, 'routepolicy-restore-text-changed'), 'a lost import reply cannot vouch for the draft');
	assert.strictEqual(rendered.page.feedback.firstChild, null, 'successful read removes the old import error');
	assert.strictEqual(button(rendered.body, 'restore-prepare').disabled, false);

	/* A second attempt disowns the "just imported" label, even if a later
	 * read sees the exact revision of our previous successful import. */
	for (const [reply, rejected] of [
		[ { __reject: 'lost form response' }, false ],
		[ { ok: false, receipt_unknown: true, error: 'no receipt' }, false ],
		[ { ok: false, error: '旧版回执无法区分写入时机' }, false ],
		[ { ok: false, candidate_blocked: false, error: '非法末行' }, true ]
	]) {
		harness = createHarness({
			'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE, RESTORE_IDLE, candidate() ],
			'init_discover#last': DISCOVER, config_import: [ candidate(), reply ]
		});
		rendered = await openRestore(harness);
		await importDeclaration(rendered, 'declaration A');
		includes(nodeText(rendered.body), '刚导入的候选');
		const draft = 'rule\tdomain-policy\ttail.example\n'.repeat(3000);
		await importDeclaration(rendered, draft);
		assert.ok(importText(rendered).value === draft);
		assert.strictEqual(restoreReads(harness), 2);
		assert.strictEqual(harness.apiArgs('config_import').length, 2);
		assert.strictEqual(button(rendered.body, 'restore-prepare'), null);
		includes(nodeText(rendered.body), rejected ? '本次导入被拒绝' : '导入结果未知');
		const submit = button(rendered.body, 'config-import');
		assert.strictEqual(submit.style.display === 'none', !rejected);
		if (!rejected) {
			await submit.click();
			assert.strictEqual(harness.apiArgs('config_import').length, 2, 'no blind retry after losing the receipt');
		}
		await button(rendered.body, 'restore-reread').click();
		await settle();
		assert.ok(!submit.disabled && submit.style.display !== 'none');
		assert.ok(!nodeText(rendered.body).includes('刚导入的候选'), 'a previous successful ID is not the receipt for this draft');
		includes(nodeText(rendered.body), '设备保留的导入声明');
		assert.ok(shown(rendered.body, 'routepolicy-restore-text-changed'));
		assert.deepStrictEqual(harness.apiArgs('restore_prepare'), []);
		confirmations(rendered, false);
	}

	/* Retire only errors that belong to this mapping. A concurrent export
	 * failure still matters after a read succeeds. */
	let finishRead;
	const delayedRead = new Promise(resolve => { finishRead = resolve; });
	harness = createHarness({
		'init_status#last': STATUS_ABSENT, 'init_discover#last': DISCOVER,
		restore_status: [ RESTORE_IDLE, { __reject: 'first read failed' }, candidate({ candidate_revision: REVISION_B }), delayedRead ],
		config_import: [ candidate() ], restore_prepare: [ { ok: false, message: 'candidate replaced' } ],
		config_export: [ { ok: false, message: 'export failed' } ]
	});
	rendered = await openRestore(harness);
	includes(nodeText(rendered.page.feedback), 'first read failed');
	await importDeclaration(rendered, 'declaration A');
	assert.strictEqual(rendered.page.feedback.firstChild, null, 'successful import removes the old read error');
	mapSeparate(rendered);
	confirmBoth(rendered);
	await button(rendered.body, 'restore-prepare').click();
	includes(nodeText(rendered.page.feedback), 'candidate replaced');
	await button(rendered.body, 'restore-reread').click();
	await settle();
	includes(nodeText(rendered.body), REVISION_B);
	confirmations(rendered, false);
	assert.strictEqual(rendered.page.feedback.firstChild, null, 're-reading B supersedes a rejected preparation of A');
	await button(rendered.body, 'restore-prepare').click();
	includes(nodeText(rendered.page.feedback), '请先选择拓扑模式');
	const reading = button(rendered.body, 'restore-reread').click();
	await settle();
	await confirmedClick(rendered, 'config-export');
	includes(nodeText(rendered.page.feedback), 'export failed');
	finishRead(candidate({ candidate_revision: REVISION_B }));
	await reading;
	await settle();
	includes(nodeText(rendered.page.feedback), 'export failed', 'a newer error from a different operation survives');
	await button(rendered.body, 'back-overview-restore').click();
	await settle();
	includes(nodeText(rendered.page.feedback), 'export failed', 'leaving this mapping cannot withdraw an unrelated error');

	harness = createHarness({
		'init_status#last': STATUS_ABSENT, 'init_discover#last': DISCOVER,
		restore_status: [ RESTORE_IDLE, candidate() ], 'restore_status#last': candidate({ candidate_revision: REVISION_B }),
		restore_prepare: [ { ok: false, message: 'stale A' } ]
	});
	rendered = await openRestore(harness);
	mapSeparate(rendered);
	confirmBoth(rendered);
	await button(rendered.body, 'restore-prepare').click();
	includes(nodeText(rendered.page.feedback), 'stale A');
	await button(rendered.body, 'back-overview-restore').click();
	await settle();
	assert.strictEqual(rendered.page.feedback.firstChild, null, 'the rejected form is no longer current');
	await button(rendered.body, 'open-restore').click();
	await settle();
	includes(nodeText(rendered.body), REVISION_B);
	confirmations(rendered, false);
	assert.strictEqual(rendered.page.feedback.firstChild, null, 're-entering with B cannot display a rejection of A');

	/* A new attempt immediately withdraws the old, already confirmed form,
	 * even when this read or replacement never returns a usable snapshot. */
	for (const retry of [ 'restore-reread', 'config-import' ]) {
		let finish;
		const interrupted = new Promise(resolve => { finish = resolve; });
		harness = createHarness({
			'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE, candidate(), interrupted ],
			'init_discover#last': DISCOVER, config_import: [ interrupted ]
		});
		rendered = await openRestore(harness);
		mapSeparate(rendered);
		confirmBoth(rendered);
		const oldSubmit = button(rendered.body, 'restore-prepare');
		importText(rendered).value = 'replacement';
		const active = retry === 'config-import' ? confirmedClick(rendered, retry) : button(rendered.body, retry).click();
		await settle();
		assert.strictEqual(button(rendered.body, 'restore-prepare'), null);
		assert.strictEqual(button(rendered.body, 'restore-reread').disabled, true);
		assert.strictEqual(importText(rendered).disabled, true);
		await oldSubmit.click();
		finish({ ok: false, receipt_unknown: true, message: 'interrupted' });
		await active;
		await oldSubmit.click();
		assert.strictEqual(button(rendered.body, 'restore-prepare'), null);
		includes(nodeText(rendered.body), '无法确认当前暂存的声明');
		assert.ok(!nodeText(rendered.body).includes('当前没有待映射'));
		assert.deepStrictEqual(harness.apiArgs('restore_prepare'), []);
		assert.strictEqual(button(rendered.body, 'restore-reread').disabled, false);
	}

	/* Publication succeeded but retiring the previous declaration failed.
	 * Require a status read even though the command reported an error. */
	harness = createHarness({
		'init_status#last': STATUS_ABSENT, 'init_discover#last': DISCOVER,
		restore_status: [ RESTORE_IDLE, RESTORE_IDLE, candidate({ candidate_blocked: true }),
			candidate({ candidate_revision: REVISION_B }) ],
		config_import: [ { ok: false, candidate_blocked: true, error: '新候选已写入，但旧件清理失败' } ]
	});
	rendered = await openRestore(harness);
	await importDeclaration(rendered, 'declaration B');
	for (let i = 0; i < 2; i++) {
		includes(nodeText(rendered.body), '导入替换未完成');
		assert.ok(!nodeText(rendered.body).includes('本次导入被拒绝'));
		assert.strictEqual(importText(rendered).value, 'declaration B');
		assert.strictEqual(button(rendered.body, 'restore-prepare'), null);
		const submit = button(rendered.body, 'config-import');
		assert.strictEqual(submit.style.display, 'none');
		await submit.click();
		assert.strictEqual(harness.apiArgs('config_import').length, 1);
		assert.strictEqual(restoreReads(harness), 2 + i);
		await button(rendered.body, 'restore-reread').click();
		await settle();
	}
	includes(nodeText(rendered.body), REVISION_B);
	includes(nodeText(rendered.body), '设备保留的导入声明');
	assert.ok(!nodeText(rendered.body).includes('刚导入的候选'));
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), []);

	/* A disputed directory handoff is not fixed by uploading the backup again. */
	harness = createHarness({
		'init_status#last': STATUS_ABSENT,
		restore_status: [ RESTORE_IDLE, candidate({ candidate_blocked: true, candidate_counts: null, candidate_revision: '' }),
			candidate({ candidate_blocked: true }), candidate({ candidate_revision: REVISION_B }) ],
		'init_discover#last': DISCOVER
	});
	rendered = await openRestore(harness);
	for (let i = 0; i < 2; i++) {
		includes(nodeText(rendered.body), 'restore.previous');
		includes(nodeText(rendered.body), '重启前');
		assert.ok(!nodeText(rendered.body).includes('请重新粘贴备份文本并导入'));
		assert.strictEqual(button(rendered.body, 'restore-prepare'), null);
		assert.strictEqual(button(rendered.body, 'config-import').disabled, true);
		assert.strictEqual(button(rendered.body, 'restore-reread').disabled, false);
		assert.deepStrictEqual(harness.apiArgs('init_discover'), []);
		await button(rendered.body, 'restore-reread').click();
		await settle();
	}
	includes(nodeText(rendered.body), REVISION_B);
	assert.strictEqual(button(rendered.body, 'config-import').disabled, false);
	assert.ok(button(rendered.body, 'restore-prepare'));
	assert.deepStrictEqual(harness.apiArgs('config_import'), []);
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), []);

	/* Old or damaged replies cannot be confirmed: no form, no discovery. */
	const damaged = [
		{ schema: 2 }, { unportable_fields: undefined },
		{ candidate_revision: undefined }, { candidate_revision: '' }, { candidate_revision: null },
		{ candidate_revision: 'ABCDEF0123456789abcdef0123456789' }, { candidate_revision: '1a2b3c4d5e5f60718293a4b5c6d7e8f90' },
		{ candidate_counts: undefined }, { candidate_counts: null }, { candidate_counts: {} }, { candidate_counts: '12 1 7 0 3 2' },
		{ candidate_counts: Object.assign({}, COUNTS, { sources: '2' }) },
		{ candidate_counts: Object.assign({}, COUNTS, { local_hosts: 262145 }) },
		{ candidate_counts: Object.assign({}, COUNTS, { domain_policy: 1.5 }) }
	];
	for (const damage of damaged) {
		harness = createHarness({
			'init_status#last': STATUS_ABSENT, restore_status: [ RESTORE_IDLE, RESTORE_IDLE ], 'restore_status#last': candidate(damage),
			'init_discover#last': DISCOVER, config_import: [ candidate(damage) ], restore_prepare: [ PREPARED ]
		});
		rendered = await openRestore(harness);
		await importDeclaration(rendered, 'declaration A');
		const what = 'damaged ' + JSON.stringify(damage);
		includes(nodeText(rendered.body), '无法完整核对', what);
		includes(nodeText(rendered.body), '导入结果未知', what);
		includes(nodeText(rendered.body), '请先重新读取设备上的声明', what);
		assert.ok(!nodeText(rendered.body).includes('请重新粘贴备份文本并导入'), what);
		assert.strictEqual(importText(rendered).value, 'declaration A', what);
		assert.strictEqual(button(rendered.body, 'config-import').style.display, 'none', what);
		assert.ok(!nodeText(rendered.body).includes('刚导入的候选'), what);
		assert.strictEqual(button(rendered.body, 'restore-prepare'), null, 'an unidentifiable candidate cannot be prepared: ' + what);
		assert.strictEqual(rendered.page.form, null, what);
		assert.deepStrictEqual(harness.apiArgs('init_discover'), [], 'no mapping is started for an unidentifiable candidate: ' + what);
		assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [], what);
		assert.strictEqual(button(rendered.body, 'restore-reread').disabled, false, 'the re-read stays available: ' + what);
		/* The entry read (device) hit the same damage; so does a re-read. */
		await button(rendered.body, 'back-overview-restore').click();
		await settle();
		await button(rendered.body, 'open-restore').click();
		await settle();
		includes(nodeText(rendered.body), '无法完整核对', 'read back ' + what);
		assert.strictEqual(button(rendered.body, 'restore-prepare'), null, 'read back ' + what);
	}

	/* The old screen may still be waiting while the new one is fully usable. */
	let finishOld, finishNew;
	const oldRead = new Promise(resolve => { finishOld = resolve; });
	const newRead = new Promise(resolve => { finishNew = resolve; });
	const other = candidate({ candidate_revision: REVISION_B });
	harness = createHarness({
		'init_status#last': STATUS_ABSENT, 'init_discover#last': DISCOVER,
		restore_status: [ RESTORE_IDLE, candidate(), oldRead, other, other, newRead ]
	});
	rendered = await openRestore(harness);
	const previousRead = button(rendered.body, 'restore-reread').click();
	await settle();
	await button(rendered.body, 'back-overview-restore').click();
	await button(rendered.body, 'open-restore').click();
	await settle();
	includes(nodeText(rendered.body), REVISION_B);
	const readsBefore = restoreReads(harness);
	const currentRead = button(rendered.body, 'restore-reread').click();
	await settle();
	assert.strictEqual(restoreReads(harness), readsBefore + 1, 'an outstanding read on the previous form cannot swallow this refresh');
	finishOld(other);
	await previousRead;
	assert.strictEqual(button(rendered.body, 'restore-reread').disabled, true, 'the old reply cannot end a new request');
	await button(rendered.body, 'restore-reread').click();
	assert.strictEqual(restoreReads(harness), readsBefore + 1, 'double clicks on the same form still issue only one read');
	finishNew(candidate({ candidate_revision: otherRevision }));
	await currentRead;
	await settle();
	includes(nodeText(rendered.body), otherRevision);
	confirmations(rendered, false);

	/* A late import reply for a screen the operator left renders nothing. */
	let finishImport;
	const pendingImport = new Promise(function(resolve) { finishImport = resolve; });
	harness = createHarness({
		'init_status#last': STATUS_ABSENT,
		restore_status: [ RESTORE_IDLE, RESTORE_IDLE, candidate({ candidate_revision: REVISION_B }) ], 'restore_status#last': candidate({ candidate_revision: REVISION_B }),
		'init_discover#last': DISCOVER, config_import: [ pendingImport ], restore_prepare: [ PREPARED ]
	});
	rendered = await openRestore(harness);
	importText(rendered).value = 'declaration A';
	const importing = confirmedClick(rendered, 'config-import');
	await settle();
	await button(rendered.body, 'back-overview-restore').click();
	await settle();
	await button(rendered.body, 'open-restore').click();
	await settle();
	includes(nodeText(rendered.body), '设备保留的导入声明');
	const before = nodeText(rendered.body);
	finishImport(candidate());
	await importing;
	await settle();
	assert.strictEqual(nodeText(rendered.body), before, 'an import reply for a screen the operator left renders nothing');
	assert.strictEqual(button(rendered.body, 'config-import').disabled, false, 'a previous request cannot disable import on re-entry');
	assert.ok(!nodeText(rendered.body).includes(REVISION) && !nodeText(rendered.body).includes('刚导入的候选'), 'the late candidate never appears');
	mapSeparate(rendered);
	confirmBoth(rendered);
	await button(rendered.body, 'restore-prepare').click();
	await settle();
	assert.deepStrictEqual(harness.apiArgs('restore_prepare'), [ [ MAPPING15, REVISION_B ] ], 'the device candidate, not the late reply, is prepared');
}

async function main() {
	const checks = [
		[ 'read-only load', loadReadOnlyContract ],
		[ 'cold recovery and candidate gateway display', recoveryAndCandidateDisplayContract ],
		[ 'prepared apply was rejected', rejectedPreparedApplyContract ],
		[ 'standalone down NIC and IPv4 role discovery', standaloneDeviceDiscoveryContract ],
		[ 'init happy path with real preview data', initHappyPathContract ],
		[ 'HTTP confirm rejection', confirmRejectionContract ],
		[ 'HTTP confirm transport reconciles its own token and feedback', confirmationTransportContract ],
		[ 'offline polling', offlinePollingContract ],
		[ 'inline confirmation can cancel and rejects stale state', inlineConfirmationContract ],
		[ 'lost init and exit apply replies', applyReplyLossContract ],
		[ 'apply reply and status reads after navigation', applyReplyNavigationContract ],
		[ 'apply registration and split phase/job replies', applyRegistrationContract ],
		[ 'reload from unresolved exit submission', exitLockRefusalReloadContract ],
		[ 'reviewed address survives first-time disconnect', reviewedReconnectAddressContract ],
		[ 'rollback and deadline retire the reviewed address during disconnect', reviewedReconnectRetiredContract ],
		[ 'declaration panel outlives the confirmation window', restoreExpiredWindowContract ],
		[ 'terminal replies followed by lost status', finalReplyOfflineContract ],
		[ 'withdraw a visible login before the next read', visibleReconnectContract ],
		[ 'a pending declaration read cannot hold a stale confirm button', delayedDeclarationContract ],
		[ 'either status read can immediately withdraw stale actions', partialStatusActionContract ],
		[ 'only uninterrupted confirmations survive polling and recovery', interruptedOverviewContract ],
		[ 'answered confirmation retires stale login until a fresh pending read', answeredConfirmContract ],
		[ 'partial network recovery evidence stays read-only', partialRecoveryContract ],
		[ 'preserve recovery reported by the apply worker', directRecoveryContract ],
		[ 'interleaved recovery must not revive an obsolete status', interleavedRecoveryContract ],
		[ 'explicit apply errors survive overview reads', interleavedApplyErrorContract ],
		[ 'direct failure or expiry invalidates the last overview', delayedApplyEvidenceContract ],
		[ 'exit job identity survives prior network status', delayedExitEvidenceContract ],
		[ 'a damaged application reply outlives a lost read', damagedReplyContract ],
		[ 'a damaged network record keeps declaration evidence', damagedDeclarationContract ],
		[ 'network recovery before the worker exits', recoveryBeforeWorkerExitContract ],
		[ 'reviewed reconnect address follows current network evidence', reconnectEvidenceContract ],
		[ 'rollback without operation evidence', unattributedRecoveryContract ],
		[ 'discovery and candidate fields remain literal', discoveryTextContract ],
		[ 'confirmation requires consistent failure and token evidence', confirmationEvidenceContract ],
		[ 'operation feedback remains literal', operationFeedbackContract ],
		[ 'exit rollback guidance follows the current job', exitRestoreGuidanceContract ],
		[ 'HTTP confirmation not ready', httpNotReadyContract ],
		[ 'expired / rolled back / conflict phases', phaseHandlingContract ],
		[ 'declaration undo in quiescent states', restoreRecoverQuiescentContract ],
		[ 'restore mapping waits for declaration undo', restoreMappingBlockedContract ],
		[ 'leftover preparing declaration cancel', declarationPreparingCancelContract ],
		[ 'restore confirm dual polling', restoreConfirmDualPollContract ],
		[ 'terminal countdown and guidance', terminalCountdownGuidanceContract ],
		[ 'prepared cancel and declaration order', preparedCancelOrderContract ],
		[ 'cancellation invalidates candidate requests', cancelDuringCandidateReadContract ],
		[ 'direct network evidence after interrupted action reads', actionEvidenceContract ],
		[ 'confirmation retry and interrupted readback', retryConfirmationEvidenceContract ],
		[ 'stale status actions', staleStatusActionsContract ],
		[ 'confirmation finish after error', confirmationFinishContract ],
		[ 'fresh render polling', freshRenderPollingContract ],
		[ 'overview refresh and polling lifetime', overviewRefreshPollingContract ],
		[ 'reconnect URL scheme and port', reconnectUrlContract ],
		[ 'import & restore flow', restoreFlowContract ],
		[ 'export and import bytes', exportImportBytesContract ],
		[ 'exit flow', exitFlowContract ],
		[ 'exit blocked', exitBlockedContract ],
		[ 'exit candidate refresh', exitCandidateRefreshContract ],
		[ 'confirmation error without health', confirmationErrorContract ],
		[ 'read-only account gating', readOnlyAccountContract ],
		[ 'plain text rendering', plainTextRenderingContract ],
		[ 'rules & sources inside the flow', rulesAndSourcesContract ],
		[ 'rule editor keeps current type and edits', ruleEditorOrderingContract ],
		[ 'wizard retains unsaved manual rules', wizardRuleDraftExitContract ],
		[ 'prepare keeps the owning screen until reply', prepareScreenOwnershipContract ],
		[ 'prepare transport reads a changed authoritative candidate', prepareTransportContract ],
		[ 'restore remapping retains current discovery', restoreRemappingOwnershipContract ],
		[ 'topology mode selection and role mapping', topologyModeSelectionContract ],
		[ 'confirmed topology switch converges from persistent state', confirmedTopologySwitchContract ],
		[ 'two-NIC confirmed single-arm → separate: missing exit, reserved phone, third NIC', twoNicConfirmedSwitchContract ],
		[ 'absent or partial confirmed summary degrades to first-time', confirmedSummaryAbsentContract ],
		[ 'restore mapping keeps its own roles and the 14-16 field contract', restoreMappingContract ],
		[ 'restore candidate identity (#89)', restoreCandidateIdentityContract ],
		[ 'recovery evidence follows the live phase without extra writes', recoveryEvidenceContract ],
		[ 'rolled_back with an active takeover keeps the switching entry', rolledBackEntryContract ]
	];
	const failures = [];
	for (const check of checks) {
		try { await check[1](); }
		catch (error) { failures.push(check[0] + ': ' + (error && error.message || String(error))); }
	}
	if (failures.length)
		throw new Error(failures.join('\n'));
	console.log('LuCI wizard interaction contract passed.');
}

main().catch(function(error) {
	console.error(error.stack || error);
	process.exit(1);
});
