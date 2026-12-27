'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const pluginPath = path.join(root, 'luci-app-routepolicy', 'root', 'usr', 'share', 'rpcd', 'ucode', 'routepolicy');
const ruleEditorPath = path.join(root, 'luci-app-routepolicy', 'htdocs', 'luci-static', 'resources', 'routepolicy', 'rule-editor.js');
const converterPath = path.join(root, 'routepolicy', 'files', 'usr', 'libexec', 'routepolicy', 'converter-lib');
const legacyPath = path.join(root, 'luci-app-routepolicy', 'root', 'usr', 'libexec', 'rpcd', 'routepolicy');
const expectedMethods = [
	'apply', 'diagnose', 'import_legacy', 'read_local_hosts', 'read_user_list', 'reload', 'rollback',
	'config_export', 'config_import', 'restore_status', 'restore_prepare', 'restore_recover', 'init_status', 'init_apply', 'init_confirm', 'init_recover', 'init_repair',
	'init_discover', 'init_preview', 'init_prepare', 'init_candidate', 'init_cancel', 'init_finish',
	'exit_preview', 'exit_prepare', 'exit_candidate', 'exit_apply', 'package_preview', 'disable_preview',
	'observe_interfaces', 'observe_query', 'observe_sets', 'site_sample', 'site_sample_result',
	'smartdns_apply', 'smartdns_discard_candidate', 'smartdns_save', 'smartdns_status', 'smartdns_validate',
	'status', 'system_snapshot', 'update', 'validate', 'write_local_hosts', 'write_user_list'
];
const fixedCommands = new Set([
	...['config-export', 'web-config-import', 'restore-status', 'web-restore-prepare', 'restore-recover', 'init-status', 'init-discover', 'init-candidate', 'web-init-preview', 'web-init-prepare', 'init-recover', 'init-repair', 'exit-preview', 'exit-prepare', 'exit-candidate', 'package-preview', 'disable-preview', 'web-init-apply', 'web-init-cancel', 'web-init-finish', 'web-exit-apply', 'web-smartdns-save', 'web-smartdns-write-local-hosts', 'web-smartdns-validate', 'web-smartdns-apply', 'web-smartdns-discard'].map(name => `/usr/sbin/routepolicyctl ${name} --json`),
	'/usr/sbin/routepolicyctl status --json',
	'/usr/sbin/routepolicyctl status-overview --json',
	'ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/status overview destination4',
	'ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/observe domain-check',
	'ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/status overview domain-inputs',
	'/usr/sbin/routepolicyctl system-snapshot --json',
	'/usr/sbin/routepolicyctl site-sample-start --json',
	'/usr/sbin/routepolicyctl site-sample-result --json',
	'/usr/sbin/routepolicyctl validate --json',
	'/etc/init.d/routepolicy reapply',
	'/usr/sbin/routepolicyctl update --json',
	'/usr/sbin/routepolicyctl rollback --json',
	'/usr/sbin/routepolicyctl diagnose --json',
	'/usr/sbin/routepolicyctl smartdns-status --json',
	'/usr/sbin/routepolicyctl smartdns-read-local-hosts --json',
	'/usr/sbin/routepolicyctl import-legacy /etc/splitroute --json',
	'/usr/sbin/routepolicyctl observe-interfaces --json',
	'/usr/sbin/routepolicyctl observe-sets --json',
	'/usr/sbin/routepolicyctl observe-export-domain-policy --json',
	'/usr/sbin/routepolicyctl observe-export-domain-default --json',
	'/usr/sbin/routepolicyctl observe-export-static-policy4 --json',
	'/usr/sbin/routepolicyctl observe-export-static-default4 --json',
	'/usr/sbin/routepolicyctl observe-export-dynamic-policy4 --json',
	'/usr/sbin/routepolicyctl observe-export-dynamic-default4 --json',
	'/usr/sbin/routepolicyctl observe-export-source-ingress4-address --json',
	'/usr/sbin/routepolicyctl observe-export-source-ingress4-bytes --json',
	'/usr/sbin/routepolicyctl observe-export-source-ingress4-packets --json',
	'/usr/sbin/routepolicyctl observe-export-source-egress4-address --json',
	'/usr/sbin/routepolicyctl observe-export-source-egress4-bytes --json',
	'/usr/sbin/routepolicyctl observe-export-source-egress4-packets --json',
	...['domain-policy', 'domain-default', 'ipv4-policy', 'ipv4-default'].flatMap(kind => [
		`/usr/sbin/routepolicyctl user-list read ${kind} --json`,
		`/usr/sbin/routepolicyctl user-list write-checked ${kind} --json`
	])
]);

assert.ok(fs.existsSync(pluginPath), 'rpcd ucode plugin must be installed under /usr/share/rpcd/ucode');
assert.ok(!fs.existsSync(legacyPath), 'legacy /usr/libexec/rpcd plugin must not remain in the package');

function declaredReservedRanges(text) {
	const body = text.match(/const RESERVED_IPV4_RANGES = \[([\s\S]*?)\];/);
	assert.ok(body, 'reserved IPv4 range declaration is missing');
	return Array.from(body[1].matchAll(/\[\s*(\d+)\s*,\s*(\d+)\s*\]/g), match => [ Number(match[1]), Number(match[2]) ]);
}

const coreReservedRanges = Array.from(
	fs.readFileSync(converterPath, 'utf8').matchAll(/if\(overlap\(a,b,(\d+),(\d+)\)\)/g),
	match => [ Number(match[1]), Number(match[2]) ]
);
assert.deepStrictEqual(declaredReservedRanges(fs.readFileSync(pluginPath, 'utf8')), coreReservedRanges,
	'rpcd reserved IPv4 policy must stay aligned with the core converter');
assert.deepStrictEqual(declaredReservedRanges(fs.readFileSync(ruleEditorPath, 'utf8')), coreReservedRanges,
	'LuCI reserved IPv4 policy must stay aligned with the core converter');

let source = fs.readFileSync(pluginPath, 'utf8')
	.replace(/^#![^\n]*\n/, '')
	.replace(/^import\s+\{\s*popen\s*\}\s+from\s+'fs';\s*$/m, '')
	/* ucode iterates array values with `in`; JavaScript uses `of`. */
	.replace('for (let raw in split(content,', 'for (let raw of split(content,')
	.replace('for (let value in values)', 'for (let value of values)')
	.replace('for (let item in payload.items)', 'for (let item of payload.items)');

assert.ok(!/\.length\b/.test(source),
	'ucode collections must use length(value); JavaScript-style .length triggers a target runtime exception');
assert.ok(!/\bline\[0\]/.test(source),
	'ucode strings must use substr(); JavaScript-style string indexing triggers a target runtime exception');
assert.ok(!source.includes('(?:'),
	'ucode runtime regular expressions must not use JavaScript non-capturing groups');

const calls = [];
const coreCalls = [];
let observeGeneration = 'g1';
let recordedObserve = null;
let destinationReplies = null;
let domainCheck = null, manualCheck = null;
let reapplyReply = { status: 0, output: '{"ok":true,"operation":"apply","message":"已应用"}' };
/* OpenWrt 25.12 pins a ucode fs.popen() implementation that accepts strings only. */
function popen(command, mode) {
	if (domainCheck) {
		/* Chunked reads of the observe stream; the hostname never appears in the command. */
		calls.push({ command, mode });
		const manual = command === 'ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/status overview domain-inputs';
		if (!manual) assert.strictEqual(command, 'ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/observe domain-check');
		const data = manual ? manualCheck : domainCheck;
		if (!data) return null;
		assert.strictEqual(mode, 'r');
		let offset = 0;
		return {
			read(size) { const chunk = data.stream.slice(offset, offset + size); offset += chunk.length; return chunk || null; },
			close: () => data.status
		};
	}
	if (destinationReplies) {
		calls.push({ command, mode });
		const data = destinationReplies[command];
		assert.ok(data, 'unexpected destination lookup command: ' + command);
		return { read: () => JSON.stringify(data), close: () => data.ok ? 0 : 1 };
	}
	if (recordedObserve && fixedCommands.has(command) && command.includes(' observe-'))
		return { read: () => recordedObserve.output, close: () => recordedObserve.status };
	if (typeof command !== 'string')
		return null;

	let writtenContent = null;
	const proc = {
		read() {
			if (command.includes('observe-export-domain-policy'))
				return JSON.stringify({ ok: true, dataset: 'domain_policy', nft_generation: '77', generation: observeGeneration, volatile: false, truncated: false, enabled: true, devices: [ 'br-lan' ], items: [ { domain: 'Example.COM', target: 'policy' }, { domain: 'sub.example.com', target: 'policy' } ] });
			if (command.includes('observe-export-source-ingress4'))
				return JSON.stringify({ ok: true, dataset: 'source_ingress4', nft_generation: '77', generation: 'g1', volatile: true, truncated: false, enabled: true, devices: [ 'br-lan' ], items: [ { device: 'br-lan', address: '192.168.1.2', packets: '7', bytes: '9007199254740993', expires: '42' } ] });
			if (command.includes('user-list read'))
				return '{"ok":true,"content":"example.com\\n"}';
			if (command === '/etc/init.d/routepolicy reapply')
				return reapplyReply.output;
			if (command.includes('diagnose'))
				return 'not-json';
			return '{"ok":true,"message":"command ok"}';
		},
		write(content) {
			writtenContent = content;
			calls.push({ command, mode, content });
			if (content === 'partial-write')
				return content.length - 1;
			return content.length;
		},
		close() {
			if (command === '/etc/init.d/routepolicy reapply')
				return reapplyReply.status;
			if (writtenContent === '7\n0\n1.1.1.1')
				return 75;
			if (writtenContent === '0\n12\nnew.example\n')
				return 143;
			if (command.includes('diagnose') || writtenContent === 'reject-write')
				return 7;
			return 0;
		}
	};
	calls.push({ command, mode });
	return proc;
}

const signature = new Function(
	'popen', 'type', 'length', 'split', 'trim', 'substr', 'match', 'lc', 'json', 'push', 'join', 'index', 'require',
	source
)(
	popen,
	value => Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'int' : typeof value,
	value => value.length,
	(value, separator) => value.split(separator),
	value => value.trim(),
	(value, start, count) => value.slice(start, start + count),
	(value, expression) => value.match(expression),
	value => value.toLowerCase(),
	JSON.parse,
	(array, value) => array.push(value),
	(separator, array) => array.join(separator),
	(value, needle) => value.indexOf(needle),
	moduleName => {
		assert.strictEqual(moduleName, 'routepolicy.lifecycle');
		return {
			// Mirrors routepolicy.lifecycle.call_core: the core's JSON reply is
			// parsed from the anonymous reply descriptor, so stage and error
			// fields survive the bridge; a bridge fault yields no payload.
			call_core(command, content) {
				coreCalls.push({ command: command, content: content });
				const proc = popen(command, 'w');
				const written = proc.write(content);
				if (content.endsWith('\npartial-write')) {
					proc.close();
					return { ok: false };
				}
				if (content.endsWith('\nreject-write')) {
						const rc = proc.close();
					return { ok: rc == 0 && false, operation: 'smartdns-save', stage: 'rename', error: '发布 SmartDNS 候选：重命名发布失败' };
				}
				const rc = proc.close();
				return { ok: rc == 0 && written === content.length, operation: 'smartdns-save', message: 'SmartDNS 候选已保存，尚未应用' };
			}
		};
	}
);

assert.ok(signature && typeof signature === 'object', 'ucode plugin must return a signature dictionary');
assert.deepStrictEqual(Object.keys(signature), [ 'routepolicy' ], 'signature must expose exactly the routepolicy ubus object');

const routepolicy = signature.routepolicy;
assert.deepStrictEqual(Object.keys(routepolicy).sort(), expectedMethods.slice().sort(), 'routepolicy object method set changed');
for (const name of expectedMethods) {
	assert.ok(routepolicy[name] && typeof routepolicy[name].call === 'function', name + ' must expose a callable handler');
	assert.ok(routepolicy[name].args && typeof routepolicy[name].args === 'object', name + ' must declare an argument dictionary');
}

for (const name of [
	'status', 'system_snapshot', 'validate', 'update', 'rollback', 'smartdns_status', 'read_local_hosts', 'import_legacy',
	'observe_interfaces', 'observe_sets', 'init_discover', 'init_candidate', 'exit_candidate'
]) {
	assert.strictEqual(routepolicy[name].call({ args: {} }).ok, true, name + ' must execute through fixed string popen');
}
assert.strictEqual(routepolicy.status.call({ args: { detail: 'overview' } }).ok, true);
assert.strictEqual(calls.at(-1).command, '/usr/sbin/routepolicyctl status-overview --json');
assert.strictEqual(routepolicy.status.call({ args: {} }).ok, true);
assert.strictEqual(calls.at(-1).command, '/usr/sbin/routepolicyctl status --json');
assert.deepStrictEqual(routepolicy.system_snapshot.args, {});
const acl = JSON.parse(fs.readFileSync(path.join(root, 'luci-app-routepolicy/root/usr/share/rpcd/acl.d/luci-app-routepolicy.json'), 'utf8'))['luci-app-routepolicy'];
assert.ok(acl.read.ubus.routepolicy.includes('system_snapshot'));
assert.ok(!acl.write.ubus.routepolicy.includes('system_snapshot'));
assert.deepStrictEqual(routepolicy.observe_query.call({ args: {
	dataset: 'domain_policy', query: 'example', limit: 1, sort: 'domain'
} }), {
	ok: true,
	dataset: 'domain_policy',
	items: [ { domain: 'Example.COM', target: 'policy' } ],
	next_cursor: 'v3|domain_policy|g1|77||1',
	total_matched: 2,
	generation: 'g1',
	enabled: true,
	volatile: false,
	truncated: false
});
assert.deepStrictEqual(routepolicy.observe_query.call({ args: {
	dataset: 'domain_policy', query: 'example', cursor: 'v3|domain_policy|g1|77||1', limit: 1, sort: 'domain'
} }).items, [ { domain: 'sub.example.com', target: 'policy' } ]);
assert.strictEqual(routepolicy.observe_query.call({ args: {
	dataset: 'domain_policy', cursor: 'v3|domain_policy|g1|76||1', limit: 1, sort: 'domain'
} }).ok, false, 'a kernel generation change must invalidate an old cursor even after catalog rollback');
observeGeneration = 'unavailable';
const unavailableReply = routepolicy.observe_query.call({ args: {
	dataset: 'domain_policy', query: 'example', limit: 1, sort: 'domain'
} });
assert.strictEqual(unavailableReply.next_cursor, null,
	'a missing active generation must not issue a reusable cursor');
assert.strictEqual(unavailableReply.truncated, true,
	'a missing active generation must report undisplayable continuation as truncated');
const callsBeforeUnavailableCursor = calls.length;
assert.strictEqual(routepolicy.observe_query.call({ args: {
	dataset: 'domain_policy', cursor: 'v3|domain_policy|unavailable|77||1', limit: 1, sort: 'domain'
} }).ok, false, 'an unavailable-generation cursor must be rejected');
assert.strictEqual(calls.length, callsBeforeUnavailableCursor,
	'an unavailable-generation cursor must be rejected before popen');
observeGeneration = 'g1';
assert.strictEqual(routepolicy.observe_query.call({ args: {
	dataset: 'source_ingress4', device: 'br-lan', sort: 'bytes', limit: 50
} }).items[0].bytes, '9007199254740993', '64-bit decimal counters must remain strings');
assert.strictEqual(routepolicy.observe_query.call({ args: {
    dataset: 'source_ingress4', cursor: 'v3|source_ingress4|g1|77|previous-lan|0'
} }).ok, false, 'a change of source devices invalidates the old result offset');
const querySource = query => routepolicy.observe_query.call({ args: { dataset: 'source_ingress4', query } });
assert.strictEqual(querySource('192.168.1.0/24').total_matched, 1);
assert.strictEqual(querySource('192.168.1.2/31').total_matched, 1);
assert.strictEqual(querySource('192.168.1.3').total_matched, 0);
assert.strictEqual(querySource('192.168.').total_matched, 1);
assert.strictEqual(querySource('92.168.').total_matched, 0, 'IP prefixes must begin at the first octet');
const staleDevice = routepolicy.observe_query.call({ args: { dataset: 'source_ingress4', device: 'old' } });
assert.strictEqual(staleDevice.ok, false);
assert.deepStrictEqual(staleDevice.devices, [ 'br-lan' ]);
assert.deepStrictEqual(routepolicy.observe_query.call({ args: { dataset: 'source_ingress4' } }).devices, [ 'br-lan' ]);
// Replay the same framed catalogs in the reader, including boundaries inside a chunk.
const catalog = (tag, entries) => {
	const data = entries.map(name => name + '\n').join('');
	return [ tag, entries.length, Buffer.byteLength(data) ].join('\t') + '\n' + data;
};
const header = 'H\t1\tg1\t33\n';
const domainStream = (policy, fallback) => header + catalog('P', policy) + catalog('D', fallback) + 'T\t1\n';
const host = (query, extra) => routepolicy.observe_query.call({ args: { dataset: 'domain_check', query, ...extra } });
const replayHost = (stream, status = 0, query = 'Video.Example.COM.') => {
	domainCheck = { stream, status };
	return host(query);
};
assert.deepStrictEqual(replayHost(domainStream([ 'Example.COM', 'video.sub.example.com', 'sub.example.com' ], [ 'example.com' ]), 0, 'X.Video.Sub.Example.COM.'), {
	ok: true, dataset: 'domain_check', hostname: 'X.Video.Sub.Example.COM.', generation: 'g1', nft_generation: '33',
	policy: 'video.sub.example.com', default: 'example.com', relationship: 'both', counts: { policy: 3, default: 1 }, manual_domains: null
});
assert.strictEqual(replayHost(domainStream([ 'notexample.com', 'xample.com' ], [ 'video.example.com' ]), 0, 'example.com').relationship, 'none');
assert.strictEqual(replayHost(domainStream([], [ 'example.com' ]), 0, 'example.com').relationship, 'default');
const longest = ('a'.repeat(63) + '.').repeat(3) + 'a'.repeat(60) + '1';
assert.strictEqual(replayHost(domainStream([ longest ], []), 0, longest + '.').policy, longest);
if (process.argv[2]) {
	const fromShell = (file, name) => replayHost(fs.readFileSync(path.join(process.argv[2], file), 'utf8'), 0, name);
	const large = fromShell('domain-large.txt', 'sub.zz-tail.example');
	assert.strictEqual(large.policy, 'zz-tail.example');
	assert.deepStrictEqual(large.counts, { policy: 20001, default: 1 });
	const empty = fromShell('domain-empty.txt', 'default.example');
	assert.strictEqual(empty.counts.default, 0);
	assert.strictEqual(empty.relationship, 'none');
}
const uncertain = (stream, status = 0) => {
	const reply = replayHost(stream, status);
	assert.strictEqual(reply.ok, false);
	assert.ok(!('policy' in reply) && !('relationship' in reply), 'a failed read cannot imply a hit or a miss');
	return reply.message;
};
const complete = domainStream([ 'example.com' ], []);
uncertain(complete, 1);
uncertain(complete.slice(0, -4));
uncertain(complete + 'after\n');
uncertain(complete.replace('P\t1\t12', 'P\t2\t12'));
uncertain(complete.replace('P\t1\t12', 'P\t1\t11'));
uncertain(complete.replace('g1', 'unavailable'));
for (const bad of [ '0', '01', '4294967296', '9999999999', '12345678901' ])
	uncertain(complete.replace('33', bad));
assert.strictEqual(replayHost(complete.replace('33', '4294967295')).ok, true);
uncertain(complete.replace('P\t', 'D\t'));
uncertain(complete.replace('P\t1', 'P\t131073'));
uncertain(complete.replace('P\t1\t12', 'P\t1\t4194305'));
uncertain('x'.repeat(16385));
assert.ok(uncertain(header + catalog('P', [ 'example.com' ]) + 'limit\n', 1).includes('131072'));
for (const bad of [ 'bad..example', '1.2.3.4', 'a-.test', 'a.-test', '.test', 'a.1', '-bad.example', 'good.test\0x', 'a'.repeat(64) + '.example', 'bad.example.' ])
	uncertain(domainStream([ 'example.com' ], [ bad ]));
// Saved and applied evidence is optional and may be incomplete independently.
// Match it only against the same active catalog and nft generation.
const manualStream = header + catalog('saved_default', []) +
	catalog('saved_policy', [ 'example.com', 'video.example.com', 'other.example' ]) +
	'applied_default\t-\t-\n' + catalog('applied_policy', [ 'example.com' ]) + 'T\t1\n';
const withManual = (stream, status = 0) => {
	manualCheck = { stream, status };
	return replayHost(domainStream([ 'example.com' ], []));
};
const compared = withManual(manualStream);
assert.deepStrictEqual(compared.manual_domains, { generation: 'g1', nft_generation: '33',
	saved_default: { count: 0, match: null }, saved_policy: { count: 3, match: 'video.example.com' },
	applied_default: null, applied_policy: { count: 1, match: 'example.com' }
});
assert.ok(!JSON.stringify(compared).includes('other.example'));
assert.strictEqual(host('notexample.com').manual_domains.saved_policy.match, null);
assert.strictEqual(host('cdn.VIDEO.Example.com.').manual_domains.saved_policy.match, 'video.example.com');
const many = Array.from({ length: 16000 }, (_, i) => i + '.test').concat('video.example.com');
const tail = withManual(header + catalog('saved_default', many) + manualStream.slice(manualStream.indexOf('saved_policy')));
assert.deepStrictEqual(tail.manual_domains.saved_default, { count: 16001, match: 'video.example.com' });
for (const [broken, status] of [
	[ manualStream, 1 ], [ manualStream.slice(0, -4) ], [ manualStream + 'extra' ], [ manualStream.replace('g1', 'g2') ],
	[ manualStream.replace('33', '34') ], [ manualStream.replace('saved_default', 'saved_policy') ],
	[ manualStream.replace('other.example', 'other..xample') ], [ manualStream.replace('-\t-', '0\t-') ],
	[ manualStream.replace('saved_default\t0\t0', 'saved_default\t65537\t0') ],
	[ manualStream.replace('saved_default\t0\t0', 'saved_default\t0\t262146') ],
	[ '{"ok":true}\n' ], [ 'x'.repeat(16385) ]
]) {
	const reply = withManual(broken, status);
	assert.ok(reply.ok && reply.policy === 'example.com' && reply.manual_domains === null);
}
manualCheck = null;
const callsBeforeHostRejections = calls.length;
for (const bad of [ 'http://example.com', 'https://example.com/path', '192.0.2.1', '*.example.com', 'example..com', '.example.com',
	'example.com..', '-a.example.com', 'a-.example.com', 'a'.repeat(64) + '.com', 'a.'.repeat(127) + 'com', 'user@example.com',
	'example.com:443', 'localhost', '', 'exa mple.com', 'example.com\n', 'example.com\r', 'example.com\t', 'EXAMPLE.COM. .' ])
	assert.strictEqual(host(bad).ok, false, 'unsafe hostname must be rejected: ' + JSON.stringify(bad));
for (const extra of [ { limit: 50 }, { sort: 'domain' }, { cursor: '' }, { device: 'br-lan' } ])
	assert.strictEqual(host('example.com', extra).ok, false, 'a hostname check accepts no paging options: ' + JSON.stringify(extra));
assert.strictEqual(calls.length, callsBeforeHostRejections, 'rejected hostnames must not start a process');
domainCheck = null;
// Single-address explanations share the production CIDR/range filter. Each
// response below is returned only for the corresponding fixed read command.
const destination = (query, extra) => routepolicy.observe_query.call({
	args: { dataset: 'destination4', query, ...extra }
});
const beforeLookup = calls.length;
for (const bad of [undefined, '', false, '11.22.33', '11.22.33.04', '11.22.33.400', '::1',
	'11.22.33.44/32', '11.22.33.44\n', '11.22.33.44;id'])
	assert.strictEqual(destination(bad).ok, false);
for (const field of [{ cursor: '1' }, { sort: 'bytes' }, { device: 'br-lan' }, { limit: 1 }])
	assert.strictEqual(destination('11.22.33.44', field).ok, false);
assert.strictEqual(calls.length, beforeLookup);

const address = '11.22.33.44';
const runtime = { ok: true, native_pending: false, nft_table: true, traffic: { lan_active: true, local_active: false },
	routing: { ip_rule: true, real_default: true, blackhole: true }, policy_device_match: true,
	interfaces: { policy: { online: true } } };
const dynamicItem = { address, expires: '43', timeout: '600', permanent: false };
const membership = {
	static_policy4: [{ address: '11.22.0.0/16', permanent: true, expires: null }],
	static_default4: [{ address: '11.22.33.40-11.22.33.49', permanent: true, expires: null }],
	dynamic_policy4: [dynamicItem, { ...dynamicItem, address: '192.168.1.1' }],
	dynamic_default4: []
};
function lookupFixture(changes = {}, status = runtime) {
	const replies = { '/usr/sbin/routepolicyctl status-overview --json': status, 'ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/status overview destination4': status };
	for (const [dataset, items] of Object.entries(membership))
		replies['/usr/sbin/routepolicyctl observe-export-' + dataset.replace('_', '-') + ' --json'] = {
			ok: true, dataset, generation: 'g1', nft_generation: '33', enabled: true,
			devices: ['br-lan'], volatile: dataset.startsWith('dynamic'), truncated: false,
			items, ...changes[dataset]
		};
	return replies;
}
destinationReplies = lookupFixture();
let explanation = destination(address);
assert.strictEqual(explanation.decision, 'static_default4');
assert.strictEqual(explanation.matches.dynamic_policy4.expires, '43');
assert.strictEqual(explanation.matches.static_policy4.address, '11.22.0.0/16');
assert.strictEqual(explanation.matches.static_default4.address, '11.22.33.40-11.22.33.49');
assert.strictEqual(explanation.matches.dynamic_default4, null);
assert.deepStrictEqual(explanation.runtime, { lan_active: true, local_active: false, policy_ready: true, blackhole: true });
assert.strictEqual(destination('192.168.1.1').decision, 'excluded');
destinationReplies = lookupFixture({ dynamic_default4: { items: [dynamicItem] } });
assert.strictEqual(destination(address).decision, 'dynamic_default4');
destinationReplies = lookupFixture({ static_default4: { items: [] } }, { ...runtime, policy_device_match: false });
explanation = destination(address);
assert.strictEqual(explanation.decision, 'policy');
assert.strictEqual(explanation.runtime.policy_ready, false);
assert.strictEqual(explanation.matches.dynamic_policy4.address, address);
assert.strictEqual(explanation.matches.static_policy4.address, '11.22.0.0/16');
for (const fault of [
	{ generation: 'unavailable' }, { generation: 'g2' }, { nft_generation: '34' },
	{ devices: ['new-lan'] }, { enabled: false }, { truncated: true }, { ok: false },
	{ items: [dynamicItem, dynamicItem] }, { items: [{ ...dynamicItem, expires: '0' }] }
]) {
	destinationReplies = lookupFixture({ dynamic_policy4: fault });
	const failed = destination(address);
	assert.strictEqual(failed.ok, false, JSON.stringify(fault));
	assert.strictEqual(failed.decision, undefined, 'incomplete evidence must not select a path');
}
destinationReplies = lookupFixture({}, { ok: false });
assert.strictEqual(destination(address).ok, false);
destinationReplies = lookupFixture();
assert.strictEqual(destination('11.23.0.1').decision, 'unmatched');
assert.ok(calls.slice(beforeLookup).every(call => call.mode === 'r' && !call.command.includes(address)));
// The private status read adds per-input evidence, never raw lists, to the same query.
assert.strictEqual(destination(address).manual_ipv4, null, 'missing manual evidence is unknown');
for (const native_pending of [ true, null, undefined, 'false' ]) {
	destinationReplies = lookupFixture({ static_default4: { items: [] } }, { ...runtime, native_pending });
	const lookup = destination(address);
	assert.strictEqual(lookup.decision, 'policy');
	const supported = native_pending === true || native_pending === null;
	assert.strictEqual(lookup.runtime.policy_ready, supported ? true : null);
	assert.strictEqual(lookup.runtime.blackhole, supported ? true : null);
}
// Numeric endpoint pairs are private to the core and rpcd.
const ip = value => value.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
const single = value => [ip(value), ip(value)];
const inputs = { generation: 'g1', saved_default4: single(address), applied_default4: [],
	saved_policy4: [ip('11.22.0.0'), ip('11.22.255.255'), ip('11.22.33.0'), ip('11.22.33.255'), ...single('13.14.15.16')],
	applied_policy4: [ip('11.22.33.32'), ip('11.22.33.47')] };
const lookupInputs = (query, extra) => {
	destinationReplies = lookupFixture({}, { ...runtime, manual_inputs: { ...inputs, ...extra } });
	const before = calls.length;
	const answer = destination(query);
	assert.strictEqual(calls.length - before, 5, 'reuse the one status read between the four sets');
	assert.ok(answer.ok && !JSON.stringify(answer).includes(String(ip('13.14.15.16'))) && !JSON.stringify(answer).includes('13.14.15.16'), 'no unrelated input in the reply');
	return answer;
};
assert.deepStrictEqual(lookupInputs(address).manual_ipv4,
	{ saved_default4: true, applied_default4: false, saved_policy4: true, applied_policy4: true });
for (const ending of [31, 32, 47, 48]) {
	const evidence = lookupInputs('11.22.33.' + ending).manual_ipv4;
	assert.strictEqual(evidence.saved_default4, false);
	assert.strictEqual(evidence.applied_policy4, ending >= 32 && ending <= 47);
}
const removed = lookupInputs(address, { saved_default4: [], applied_default4: single(address) });
assert.strictEqual(removed.decision, 'static_default4', 'current set can still contain a removed manual address');
assert.strictEqual(removed.manual_ipv4.applied_default4, true);
assert.strictEqual(removed.manual_ipv4.saved_default4, false);
assert.strictEqual(lookupInputs(address, { generation: 'g2' }).manual_ipv4, null);
assert.strictEqual(lookupInputs('192.168.1.1').decision, 'excluded');
for (const broken of [null, {}, '', 0, [ip(address)], [ip(address), null], ['185999660', 185999660],
		[1.2, 2], [185999660, 185999661 + 1], [185999660, 185999667], [185999661, 185999660],
		[...single(address), ...single('11.22.33.43')], [...single(address), ...single('192.168.1.1')], [...single(address), -1, 4294967296], Array(65538).fill(ip(address))]) {
	const answer = lookupInputs(address, { saved_policy4: broken });
	assert.strictEqual(answer.decision, 'static_default4');
	assert.strictEqual(answer.manual_ipv4.saved_policy4, null, 'a broken tail cannot confirm a hit or a miss');
	assert.strictEqual(answer.manual_ipv4.applied_policy4, true);
}
assert.ok(calls.slice(beforeLookup).every(call => call.mode === 'r' && !call.command.includes(address)));
destinationReplies = null;

const callsBeforeObserveRejections = calls.length;
assert.strictEqual(routepolicy.status.call({ args: { detail: 'other' } }).ok, false);
for (const args of [
	{ dataset: 'source_ingress4; reboot', limit: 50 },
	{ dataset: 'domain_policy', query: "'; reboot #", limit: 50 },
	{ dataset: 'source_ingress4', query: '1.2.3.4\nreboot', limit: 50 },
	{ dataset: 'source_ingress4', device: '../../sys', limit: 50 },
	{ dataset: 'source_ingress4', limit: 201 },
	{ dataset: 'source_ingress4', limit: '50' },
	{ dataset: 'source_ingress4', sort: false },
	{ dataset: 'source_ingress4', limit: 1.5 },
	{ dataset: 'domain_policy', cursor: 'x'.repeat(257), limit: 50 }
])
	assert.strictEqual(routepolicy.observe_query.call({ args }).ok, false, 'unsafe observation request must be rejected');
assert.strictEqual(calls.length, callsBeforeObserveRejections,
	'rejected observation fields must not start a process');
assert.deepStrictEqual(routepolicy.diagnose.call({ args: {} }), {
	output: 'not-json',
	ok: false,
	message: 'RoutePolicy 控制程序执行失败'
});
assert.deepStrictEqual(routepolicy.read_user_list.call({ args: { list: 'domain-policy' } }), {
	ok: true,
	content: 'example.com\n'
});
const stdinSentinel = "enabled\t'; touch /tmp/routepolicy-rpc-injection; #\n";
const revision = 'a'.repeat(32);
const coreCallsBeforeSmartdns = coreCalls.length;
assert.deepStrictEqual(routepolicy.smartdns_save.call({ args: { content: stdinSentinel, revision } }), {
	ok: true,
	operation: 'smartdns-save',
	message: 'SmartDNS 候选已保存，尚未应用'
});
assert.deepStrictEqual(coreCalls[coreCallsBeforeSmartdns], { command: '/usr/sbin/routepolicyctl web-smartdns-save --json', content: revision + '\n' + stdinSentinel },
	'SmartDNS candidate writes must use the fixed anonymous-fd bridge entry');
assert.ok(calls.some(call => call.mode === 'w' && call.content === revision + '\n' + stdinSentinel), 'write handler must consume the revision and request.args.content');
assert.ok(calls.every(call => !call.command.includes(stdinSentinel)), 'request content must never enter a shell command');
assert.deepStrictEqual(routepolicy.write_local_hosts.call({ args: { content: 'router.lan 192.0.2.1\n', revision } }), {
	ok: true,
	operation: 'smartdns-save',
	message: 'SmartDNS 候选已保存，尚未应用'
});
assert.strictEqual(coreCalls[coreCalls.length - 1].command, '/usr/sbin/routepolicyctl web-smartdns-write-local-hosts --json',
	'local hosts writes must use their own fixed bridge entry');
for (const [ method, verb ] of [ [ 'smartdns_validate', 'validate' ], [ 'smartdns_apply', 'apply' ], [ 'smartdns_discard_candidate', 'discard' ] ]) {
	const bridgeCalls = coreCalls.length;
	assert.strictEqual(routepolicy[method].call({ args: { revision: 'a;bad' } }).ok, false);
	assert.strictEqual(coreCalls.length, bridgeCalls, 'invalid revisions must be rejected before popen');
	assert.strictEqual(routepolicy[method].call({ args: { revision } }).ok, true);
	assert.deepStrictEqual(coreCalls[bridgeCalls], { command: `/usr/sbin/routepolicyctl web-smartdns-${verb} --json`, content: revision + '\n' });
}
assert.deepStrictEqual(routepolicy.smartdns_save.call({ args: { content: 'partial-write', revision } }), {
	ok: false,
	message: '生命周期操作失败'
});
// The core's real failure stage must reach the page unchanged.
assert.deepStrictEqual(routepolicy.smartdns_save.call({ args: { content: 'reject-write', revision } }), {
	ok: false,
	operation: 'smartdns-save',
	stage: 'rename',
	error: '发布 SmartDNS 候选：重命名发布失败',
	message: '发布 SmartDNS 候选：重命名发布失败'
});
const callsBeforeRejectedList = calls.length;
assert.deepStrictEqual(routepolicy.read_user_list.call({ args: { list: 'domain-policy; id' } }), {
	ok: false,
	message: '未知的人工规则类型'
});
assert.strictEqual(calls.length, callsBeforeRejectedList, 'unknown list names must be rejected before popen');
assert.deepStrictEqual(routepolicy.smartdns_save.call({ args: { content: 'x'.repeat(262145) } }), {
	ok: false,
	message: '候选内容必须是小于 256 KiB 的文本'
});
// The SmartDNS additions must not alter the existing lifecycle entries' exact
// rejection contract (lifecycle-backend-contract.uc asserts the same strings
// with the native ucode interpreter).
for (const method of [ 'config_import', 'restore_prepare', 'init_preview', 'init_prepare', 'init_apply', 'init_cancel', 'init_finish', 'init_confirm', 'exit_apply' ]) {
	assert.deepStrictEqual(routepolicy[method].call({ args: { content: 1, token: 'invalid' } }), {
		ok: false, message: '生命周期输入类型、长度或 token 非法'
	}, method + ' must keep its original rejection message');
}
assert.strictEqual(routepolicy.config_import.call({ args: { content: 'x'.repeat(2097153) } }).message, '生命周期输入类型、长度或 token 非法');
for (const [ method, args ] of [ [ 'smartdns_save', { content: 1 } ], [ 'write_local_hosts', { content: null } ], [ 'smartdns_save', { content: 'x'.repeat(262145) } ] ]) {
	assert.deepStrictEqual(routepolicy[method].call({ args }), { ok: false, message: '候选内容必须是小于 256 KiB 的文本' }, method + ' keeps the SmartDNS rejection message');
}
// The checked wire format omits the old unconditional "content" argument.
const beforeCheckedWrites = calls.length;
for (const args of [
	{ list: 'domain-policy', content: 'old-client.example' },
	{ list: 'domain-policy', draft: 'missing.example' },
	{ list: 'domain-policy', original: '', draft: null },
	{ list: 'domain-policy', original: 'x'.repeat(262145), draft: '' },
	{ list: 'domain-policy', original: 'x\0', draft: '' },
	{ list: 'domain-policy', original: '', draft: '#\0' }
]) assert.strictEqual(routepolicy.write_user_list.call({ args }).ok, false);
assert.strictEqual(calls.length, beforeCheckedWrites);
const conflict = routepolicy.write_user_list.call({ args: { list: 'ipv4-default', original: '1.1.1.1', draft: '' } });
assert.strictEqual(conflict.ok, false);
assert.strictEqual(conflict.conflict, true);
assert.ok(!JSON.stringify(conflict).includes('1.1.1.1'));
assert.deepStrictEqual(routepolicy.write_user_list.call({ args: {
	list: 'domain-policy',
	original: 'base.test', draft: 'Example.COM\nexample.com\n'
} }), {
	ok: true,
	message: '人工规则已保存；RoutePolicy 启用时需重新应用配置后进入运行态',
	valid: [ 'example.com' ],
	valid_count: 1,
	duplicate_count: 1,
	invalid_count: 0,
	invalid: []
});
assert.ok(calls.some(call => call.command === '/usr/sbin/routepolicyctl user-list write-checked domain-policy --json' &&
	call.content === '9\n12\nbase.testexample.com\n'), 'the core must receive the byte length of the normalized input, not the submitted text');
const interrupted = routepolicy.write_user_list.call({ args: { list: 'domain-policy', original: '', draft: 'new.example' } });
assert.strictEqual(interrupted.ok, undefined, 'termination can follow publication, so the editor must offer readback');
assert.ok(interrupted.error);
const maximumLengthDomain = [ 'a'.repeat(63), 'b'.repeat(63), 'c'.repeat(61), 'd'.repeat(63) ].join('.');
assert.strictEqual(maximumLengthDomain.length, 253);
assert.strictEqual(routepolicy.write_user_list.call({ args: {
	list: 'domain-policy',
	original: '', draft: maximumLengthDomain + '\n'
} }).ok, true, '253-character domains accepted by the core must remain writable');
const overlongDomain = [ 'a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(63) ].join('.');
const callsBeforeOverlongDomain = calls.length;
assert.deepStrictEqual(routepolicy.write_user_list.call({ args: {
	list: 'domain-policy',
	original: '', draft: overlongDomain + '\n'
} }), {
	ok: false,
	message: '发现非法规则，未保存',
	valid: [],
	valid_count: 0,
	duplicate_count: 0,
	invalid_count: 1,
	invalid: [ overlongDomain ]
});
assert.strictEqual(calls.length, callsBeforeOverlongDomain,
	'domains rejected by the core length limit must be rejected before starting a write process');
// A public host only proves an entire block after a separate range check.
// Cached hits must retain order, duplicates, and rejection before any write.
const beforeHostRun = calls.length;
const mixedRun = routepolicy.write_user_list.call({ args: {
	list: 'ipv4-default',
	original: '', draft: '103.200.12.9\r\n103.200.12.0\n103.200.12.255\n103.200.12.9\n103.200.12.256\n' +
		'103.200.12.0/0\n103.200.1200.0\n103.200.12.\n103.200.12.3/32\n10.0.0.1\n'
} });
assert.strictEqual(mixedRun.ok, false);
assert.deepStrictEqual(mixedRun.valid, [ '103.200.12.9', '103.200.12.0', '103.200.12.255', '103.200.12.3/32' ]);
assert.strictEqual(mixedRun.duplicate_count, 1);
assert.deepStrictEqual(mixedRun.invalid, [ '103.200.12.256', '103.200.12.0/0', '103.200.1200.0', '103.200.12.', '10.0.0.1' ]);
assert.strictEqual(calls.length, beforeHostRun);
const callsBeforeReservedIpv4 = calls.length;
for (const value of [
	'0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.0.1',
	'172.16.0.1', '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.1.1',
	'198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255',
	'8.8.8.8/1'
]) {
	const reply = routepolicy.write_user_list.call({ args: { list: 'ipv4-policy', original: '', draft: value + '\n' } });
	assert.strictEqual(reply.ok, false, value + ' must be rejected consistently with the core');
	assert.deepStrictEqual(reply.invalid, [ value ]);
}
assert.strictEqual(calls.length, callsBeforeReservedIpv4,
	'IPv4 ranges rejected by the core must be rejected before starting a write process');
assert.strictEqual(routepolicy.write_user_list.call({ args: {
	list: 'ipv4-policy',
	original: '', draft: '8.8.8.0/24\n'
} }).ok, true, 'public IPv4 CIDRs must remain writable');
for (const method of [ 'apply', 'reload' ]) {
	const submit = () => routepolicy[method].call({ args: {} });
	reapplyReply = { status: 0, output: '{"ok":true,"operation":"apply","message":"已应用"}' };
	assert.strictEqual(submit().message, '已应用');
	reapplyReply.output = '{"ok":true,"operation":"apply","message":"停用清理完成"}';
	assert.strictEqual(submit().message, '停用清理完成');
	reapplyReply = { status: 1, output: '{"ok":false,"operation":"apply","error":"应用前校验失败"}' };
	assert.strictEqual(submit().error, '应用前校验失败');
	reapplyReply = { status: 1, output: '监听更新失败' };
	assert.strictEqual(submit().message, '监听更新失败');
	reapplyReply = { status: 1, output: '{"ok":true,"operation":"apply","message":"已应用"}' };
	assert.strictEqual(submit().ok, false);
	assert.notStrictEqual(submit().message, '已应用');
	for (const output of [ '', 'Syntax: init.d/routepolicy [command]', '停用清理完成', '{}',
		'{"ok":true,"operation":"validate"}', '{"ok":true,"operation":"apply"}' ]) {
		reapplyReply = { status: 0, output };
		assert.notStrictEqual(submit().ok, true, 'only a complete apply receipt can report success');
	}
}
for (const name of ['init_apply', 'init_cancel', 'init_finish', 'exit_apply']) {
	const before = calls.length;
	assert.strictEqual(routepolicy[name].call({ args: { token: 'a; reboot' } }).ok, false);
	assert.strictEqual(calls.length, before, 'invalid lifecycle token must not start a process');
	assert.strictEqual(routepolicy[name].call({ args: { token: 'a'.repeat(32) } }).ok, true);
}
const beforeHttpConfirm = calls.length;
const httpConfirm = routepolicy.init_confirm.call({ args: { token: 'a'.repeat(32), address: '192.0.2.1' } });
assert.strictEqual(httpConfirm.ok, false);
assert.strictEqual(httpConfirm.confirmation_transport, 'trusted-ssh');
assert.strictEqual(httpConfirm.http_confirmation_ready, false);
assert.strictEqual(calls.length, beforeHttpConfirm, 'untrusted HTTP fields cannot construct an SSH confirmation');
const reviewed = 'a'.repeat(32);
const beforeRestore = calls.length;
for (const revision of [ undefined, null, 1, '', 'g'.repeat(32), 'A'.repeat(32), reviewed + '\n', reviewed + 'x' ]) {
	const stale = routepolicy.restore_prepare.call({ args: { content: 'lan\twan', revision } });
	assert.strictEqual(stale.ok, false);
	assert.match(stale.message, /重新导入/);
}
assert.strictEqual(routepolicy.restore_prepare.call({ args: { content: 'x'.repeat(4097), revision: reviewed } }).ok, false);
assert.strictEqual(calls.length, beforeRestore, 'an unbound restore must not start a process');
const mapped = 'lan\twan\trp_init_policy\tpolicy\teth2\tdhcp\t-\t-\t-\t-\t-\t-\t-\t1\t1\t10.21.1.2';
assert.strictEqual(routepolicy.restore_prepare.call({ args: { content: mapped, revision: reviewed } }).ok, true);
assert.ok(calls.some(call => call.command === '/usr/sbin/routepolicyctl web-restore-prepare --json' &&
	call.content === reviewed + '\n' + mapped), 'the revision and original mapping both travel on the anonymous input');
const dangerousBody = 'routepolicy-config\t1\nsensitive\t1\nsource\tfeed.name\t$(reboot)\n';
assert.strictEqual(routepolicy.config_import.call({ args: { content: dangerousBody } }).ok, true);
assert.ok(calls.some(call => call.command === '/usr/sbin/routepolicyctl web-config-import --json' && call.content === dangerousBody),
	'dynamic declaration content must travel only through stdin');
assert.strictEqual(routepolicy.config_import.call({ args: { content: 'partial-write' } }).ok, false);
assert.strictEqual(routepolicy.config_import.call({ args: { content: 'x'.repeat(2097153) } }).ok, false);
assert.ok(calls.length > 0, 'contract must exercise the process adapter');
for (const call of calls) {
	assert.strictEqual(typeof call.command, 'string', 'OpenWrt 25.12 popen command must be a string');
	assert.ok(fixedCommands.has(call.command), `unexpected shell command: ${call.command}`);
}

console.log('rpcd ucode registration contract passed.');

// Feed the exact stdout and exit status captured by the core shell fixture to
// the production RPC handlers, then exercise the same LuCI render/poll harness.
if (process.argv[2]) {
	const directory = process.argv[2];
	function replay(method, args, file, status) {
		recordedObserve = { output: fs.readFileSync(path.join(directory, file), 'utf8'), status };
		return routepolicy[method].call({ args });
	}
	const staticSearch = query => replay('observe_query', { dataset: 'static_policy4', query }, 'static.json', 0);
	assert.strictEqual(staticSearch('8.8.8.9').items[0].address, '8.8.8.0/24');
	assert.strictEqual(staticSearch('192.0.2.7/32').total_matched, 1);
	assert.strictEqual(staticSearch('192.0.2.8/32').total_matched, 0);
	assert.strictEqual(staticSearch('192.0.2.0/24').total_matched, 2);
	const query = { dataset: 'source_ingress4', limit: 1, sort: 'bytes' };
	const first = replay('observe_query', query, 'source.json', 0);
	assert.strictEqual(first.items[0].bytes, '18446744073709551615');
	const second = replay('observe_query', { ...query, cursor: first.next_cursor }, 'source.json', 0);
	assert.strictEqual(second.items[0].bytes, '9007199254740993');
	const failure = replay('observe_query', query, 'failure.json', 1);
	assert.strictEqual(failure.ok, false);
	const failedSets = replay('observe_sets', {}, 'failed-summary.json', 0);
	const healthySets = replay('observe_sets', {}, 'sets.json', 0);
	const { recordedSourceContract } = require('./observability-contract-test');
	recordedSourceContract(root, first, failure, failedSets, healthySets, replay('observe_sets', {}, 'failure.json', 1))
		.catch(error => { console.error(error); process.exitCode = 1; });
}
