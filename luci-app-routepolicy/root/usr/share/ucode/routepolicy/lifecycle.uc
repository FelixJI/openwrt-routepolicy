'use strict';

import { mkstemp, popen } from 'fs';

const reply_limit = 262144;
const declaration_limit = 2097152;

// A review may list every unportable field. Quotes, backslashes and
// newlines need at most two JSON bytes per input byte, plus the envelope.
function read_reply(stream, limit) {
	let raw = '';
	while (true) {
		const chunk = stream.read(reply_limit);
		if (!length(chunk))
			break;
		if (length(raw) + length(chunk) > limit)
			return null;
		raw += chunk;
	}
	return json(raw);
}

function restore_status() {
	const proc = popen('/usr/sbin/routepolicyctl restore-status --json', 'r');
	if (proc) {
		let reply;
		try {
			reply = read_reply(proc, reply_limit + 2 * declaration_limit);
		}
		catch (e) {}
		const rc = proc.close();
		if (rc == 0 && reply?.ok === true && reply.operation === 'restore-status')
			return reply;
	}
	return { ok: false, error: '无法读取暂存的声明' };
}

function call_core(command, content) {
	/* Two anonymous files provide independent streams without shared results
	 * or user data in a command line. The child receives only their FDs. */
	const input = mkstemp('/tmp/routepolicy-lifecycle.XXXXXX');
	const reply = mkstemp('/tmp/routepolicy-lifecycle.XXXXXX');
	let payload;
	try {
		if (input && reply && input.write(content) == length(content) && input.seek(0)) {
			const proc = popen(command, 'w');
			if (proc) {
				const streams = `${input.fileno()}\t${reply.fileno()}\n`;
				const written = proc.write(streams);
				const rc = proc.close();
				if (written == length(streams) && reply.seek(0)) {
					let limit = reply_limit;
					if (command === '/usr/sbin/routepolicyctl web-config-import --json' && length(content) <= declaration_limit)
						limit += 2 * length(content);
					payload = read_reply(reply, limit);
					// A lost or inconsistent receipt cannot prove that the
					// child did not publish its candidate.
					if (type(payload) == 'object') {
						if (type(payload.ok) != 'bool' || (payload.ok && rc != 0))
							payload.receipt_unknown = true;
						payload.ok = rc == 0 && payload.ok === true;
					}
				}
			}
		}
	}
	catch (e) {}
	input?.close();
	reply?.close();
	return type(payload) == 'object' ? payload : { ok: false, receipt_unknown: true, error: '无法读取 RoutePolicy 生命周期响应' };
}

return { call_core, restore_status };
