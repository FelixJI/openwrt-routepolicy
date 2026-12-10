'use strict';

import { popen } from 'fs';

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
    args: { list: 'domain-policy', content: 'bad_domain.example\n' }
});
assert(type(rejected) == 'object', 'write_user_list must return a structured reply in target ucode');
assert(rejected.ok === false, 'invalid domain must be rejected without throwing a target runtime exception');
assert(rejected.invalid_count == 1, 'target ucode must report the rejected domain count');
// rpcd derives the ubus signature from each exemplar's native type.
assert(type(signature.routepolicy.observe_query.args.limit) == 'int' &&
    signature.routepolicy.observe_query.args.limit == 32, 'observe_query.limit must register as int32');
rejected = signature.routepolicy.observe_query.call({
    args: { dataset: 'source_ingress4; reboot', query: '', cursor: '', limit: 50, device: '', sort: 'bytes' }
});
assert(type(rejected) == 'object' && rejected.ok === false,
    'target ucode must reject an unknown observation dataset before popen');
print('ucode fixed-string popen contract passed.\n');
