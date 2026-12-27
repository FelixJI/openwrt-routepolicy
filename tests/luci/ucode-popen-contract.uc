'use strict';

import { mkstemp, popen, readfile } from 'fs';

const expected = 'routepolicy-ucode-runtime\n';
let proc = popen("printf 'routepolicy-ucode-runtime\\n'", 'r');

assert(proc, 'target ucode must open a fixed command string');
let output = proc.read('all');
let exitcode = proc.close();

assert(output == expected, 'target ucode returned unexpected command output');
assert(exitcode == 0, 'target ucode command must exit successfully');

const stdin_payload = 'routepolicy-stdin-contract\n';
proc = popen("grep -qx 'routepolicy-stdin-contract'", 'w');
assert(proc, 'target ucode must open a fixed stdin command string');
assert(proc.write(stdin_payload) == length(stdin_payload), 'target ucode must write the complete stdin payload');
assert(proc.close() == 0, 'target ucode stdin command must accept the payload');

const plugin_file = '../luci-app-routepolicy/root/usr/share/rpcd/ucode/routepolicy';
let signature = loadfile(plugin_file, { raw_mode: true })();
let rejected = signature.routepolicy.write_user_list.call({
    args: { list: 'domain-policy', draft: 'bad_domain.example\n', original: '' }
});
assert(type(rejected) == 'object', 'write_user_list must return a structured reply in target ucode');
assert(rejected.ok === false, 'invalid domain must be rejected without throwing a target runtime exception');
assert(rejected.invalid_count == 1, 'target ucode must report the rejected domain count');
proc = popen("exit 75", 'w');
assert(proc && proc.close() == 75, 'the checked-list conflict must be distinguishable from a lost receipt');
assert(signature.routepolicy.write_user_list.call({ args: { list: 'domain-policy', content: 'stale.example' } }).ok === false,
    'a client without an original list cannot use an unconditional save');
// rpcd derives the ubus signature from each exemplar's native type.
assert(type(signature.routepolicy.observe_query.args.limit) == 'int' &&
    signature.routepolicy.observe_query.args.limit == 32, 'observe_query.limit must register as int32');
rejected = signature.routepolicy.observe_query.call({
    args: { dataset: 'source_ingress4; reboot', query: '', cursor: '', limit: 50, device: '', sort: 'bytes' }
});
assert(type(rejected) == 'object' && rejected.ok === false,
    'target ucode must reject an unknown observation dataset before popen');
// Exercise the successful lookup on the target interpreter too. A JS shim
// cannot detect a ucode function referenced before its declaration.
const replies = {};
for (let dataset in [ 'dynamic_default4', 'dynamic_policy4', 'static_default4', 'static_policy4' ]) {
    replies['/usr/sbin/routepolicyctl observe-export-' + replace(dataset, '_', '-') + ' --json'] = {
        ok: true, enabled: true, dataset, generation: 'test', nft_generation: '23',
        devices: [], volatile: index(dataset, 'dynamic') == 0, truncated: false, items: []
    };
}
replies['/usr/sbin/routepolicyctl observe-export-static-policy4 --json'].items = [
    { address: '11.22.0.0/16', permanent: true, expires: null, timeout: null }
];
replies['/usr/sbin/routepolicyctl observe-export-static-default4 --json'].items = [
    { address: '11.22.33.40-11.22.33.49', permanent: true, expires: null, timeout: null }
];
replies['/usr/sbin/routepolicyctl status-overview --json'] = {
    ok: true, native_pending: true, nft_table: true, traffic: { lan_active: true, local_active: false },
    routing: { ip_rule: true, real_default: false, blackhole: true },
    policy_device_match: false, interfaces: { policy: { online: false } }
};
replies['ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/status overview destination4'] = replies['/usr/sbin/routepolicyctl status-overview --json'];
replies['ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/status overview destination4'].manual_inputs = {
    generation: 'test', saved_default4: [ 185999665, 185999665 ], applied_default4: [],
    saved_policy4: [ 185999616, 185999871, 219025168, 219025168 ], applied_policy4: null
};
// Force records across multiple native ucode reads, including the trailer.
const domain_check_command = 'ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/observe domain-check';
replies[domain_check_command] = 'H\t1\ttest\t4294967295\nP\t2\t30\nExample.COM\na.sub.example.com\nD\t1\t12\nexample.com\nT\t1\n';
replies['ROUTEPOLICY_OUTPUT=json /usr/libexec/routepolicy/status overview domain-inputs'] =
    'H\t1\ttest\t4294967295\nsaved_default\t0\t0\nsaved_policy\t1\t18\na.sub.example.com\n' +
    'applied_default\t-\t-\napplied_policy\t1\t12\nexample.com\nT\t1\n';
const probe = mkstemp();
const fixture = replace(readfile(plugin_file), "import { popen } from 'fs';",
    "const replies = " + sprintf('%J', replies) + "; function popen(cmd, mode) {" +
    "assert(mode == 'r' && replies[cmd]); const data = replies[cmd];" +
    "if (type(data) != 'string') return { read: () => sprintf('%J', data), close: () => 0 };" +
    "let offset = 0; return { read: (size) => {" +
    "if (offset >= length(data)) return null; const chunk = substr(data, offset, 7); offset += length(chunk); return chunk; }, close: () => 0 }; }");
assert(probe.write(fixture) == length(fixture) && probe.seek(0));
const lookup = loadfile('/proc/self/fd/' + probe.fileno(), { raw_mode: true })().routepolicy.observe_query;
probe.close();
for (let pair in [ [ '11.22.33.49', 'static_default4' ], [ '11.22.33.50', 'policy' ],
                   [ '203.0.113.1', 'excluded' ], [ '11.23.0.1', 'unmatched' ] ]) {
    let answer = lookup.call({ args: { dataset: 'destination4', query: pair[0] } });
    assert(answer.ok && answer.decision === pair[1] && answer.runtime.local_active === false &&
        answer.runtime.policy_ready === false && answer.runtime.blackhole === true, pair[0]);
    let manual = answer.manual_ipv4;
    assert(manual.saved_default4 === (pair[0] == '11.22.33.49') && manual.applied_default4 === false &&
        manual.saved_policy4 === (pair[1] == 'policy' || pair[1] == 'static_default4') &&
        manual.applied_policy4 === null && index(sprintf('%J', answer), '219025168') == -1, pair[0]);
}
print('ucode fixed-string popen contract passed.\n');

// The hostname check runs the real chunked reader and dot-boundary matcher on the target runtime.
const host = (query, extra) => {
    const args = { dataset: 'domain_check', query: query };
    if (extra) for (let key in extra) args[key] = extra[key];
    return lookup.call({ args: args });
};
const domain = host('X.A.Sub.Example.COM.');
assert(domain.ok && domain.policy === 'a.sub.example.com' && domain.default === 'example.com' &&
    domain.relationship === 'both' && domain.generation === 'test' && domain.nft_generation === '4294967295' &&
    domain.counts.policy === 2 && domain.counts.default === 1 && domain.hostname === 'X.A.Sub.Example.COM.',
    'target ucode must match both streamed lists by dot boundary and keep the most specific entry');
const inputs = domain.manual_domains;
assert(inputs && inputs.saved_policy.match === domain.policy && inputs.applied_policy.match === 'example.com' &&
    inputs.saved_default.count === 0 && inputs.saved_default.match === null && inputs.applied_default === null &&
    host('notexample.com').manual_domains.applied_policy.match === null, 'manual domains must be matched by label');
assert(host('notexample.com').relationship === 'none' && host('example.com').default === 'example.com',
    'target ucode must not match across a label boundary');
assert(host('a.-bad.org').ok === false && host('a.b-.org').ok === false && host('example.xn--a1').ok === true,
    'target runtime must validate label boundaries and reject only fully numeric suffixes');
assert(host('https://example.com/').ok === false && host('192.0.2.1').ok === false && host('*.example.com').ok === false &&
    host('example.com', { limit: 1 }).ok === false, 'target ucode must reject URLs, addresses, wildcards and paging options');
print('ucode hostname check contract passed.\n');
