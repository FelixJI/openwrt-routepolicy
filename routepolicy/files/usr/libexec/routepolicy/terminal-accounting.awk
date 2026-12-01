# Join the accounting snapshots to current, attributable terminal addresses.
BEGIN {
	usage_status = "unavailable"
	path_status = "unavailable"
	roles[1] = "lan"; roles[2] = "default"; roles[3] = "policy"
}

function unsigned(value,    size) {
	size = length(value)
	return value ~ /^[0-9]+$/ && size <= 20 && (size < 20 || "x" value <= "x18446744073709551615")
}

function decimal_add(a, b,    i, j, carry, digit, out) {
	i = length(a); j = length(b)
	while (i || j || carry) {
		digit = carry
		if (i) digit += substr(a, i--, 1)
		if (j) digit += substr(b, j--, 1)
		out = (digit % 10) out
		carry = int(digit / 10)
	}
	sub(/^0+/, "", out)
	return (out == "" ? "0" : out)
}

function valid_flow(flow) {
	return flow ~ /^[0-9]+$/ && length(flow)<=10 && flow<=4294967295
}

function nft_element(kind, record,    fields,n,dev,ip,hw,flow,hop,pos,bytes,dst,flow_key) {
	sub(/^[[:space:]]+/, "", record)
	sub(/[[:space:]]+$/, "", record)
	if (record == "") return
	if (++kind_count[kind] > 512 || length(record) > 220) { path_invalid = 1; return }
	n = split(record, fields, /[[:space:]]+/)
	if (kind == "dst") {
		ip = ipv4(fields[1]); flow = fields[3]; dst = ipv4(fields[5])
		if (n != 7 || ip == "" || dst == "" || !valid_flow(flow) || fields[2] != "." || fields[4] != "." ||
		    fields[6] != "expires" || fields[7] !~ /^[0-9dhms]+$/) {
			path_invalid = 1
			return
		}
		if (fields[7] ~ /^0(ms|s)$/) return
		flow_key = ip SUBSEP flow
		if (flow_key in flow_dst && flow_dst[flow_key] != dst) dst_conflict[flow_key] = 1
		else flow_dst[flow_key] = dst
		return
	} else if (kind == "via") {
		dev = "-"
		ip = ipv4(fields[1]); hw = mac(fields[3]); flow = fields[5]; hop = ipv4(fields[7]); pos = 8
		if (fields[2] != "." || fields[4] != "." || fields[6] != "." || hop == "") path_invalid = 1
	} else {
		dev = fields[1]; gsub(/^"|"$/, "", dev)
		ip = ipv4(fields[3]); hw = mac(fields[5]); flow = fields[7]; pos = 8
		if (fields[2] != "." || fields[4] != "." || fields[6] != "." ||
		    dev !~ /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/ || length(dev) > 32) path_invalid = 1
	}
	bytes = fields[pos+4]
	if (ip == "" || !valid_flow(flow) ||
	    fields[pos] != "counter" || fields[pos+1] != "packets" || !unsigned(fields[pos+2]) ||
	    fields[pos+3] != "bytes" || !unsigned(bytes) ||
	    n != pos+6 || fields[pos+5] != "expires" || fields[pos+6] !~ /^[0-9dhms]+$/) {
		path_invalid = 1
		return
	}
	# An element at zero TTL may be awaiting garbage collection.
	if (fields[pos+6] ~ /^0(ms|s)$/) return
	if (hw == "" && kind != "down") { path_unmatched = 1; return }
	flow_key = ip SUBSEP flow
	if (kind != "down") {
		if (flow_key in flow_mac && flow_mac[flow_key] != hw) flow_conflict[flow_key] = 1
		else flow_mac[flow_key] = hw
	}
	n = ++flow_count
	flow_rows[n,"kind"] = kind; flow_rows[n,"peer"] = flow_key
	flow_rows[n,"device"] = dev; flow_rows[n,"ip"] = ip; flow_rows[n,"mac"] = hw
	flow_rows[n,"hop"] = hop; flow_rows[n,"bytes"] = bytes
}

$1 == "P" && $2 ~ /^(lan|default|policy)$/ {
	path_role_device[$2] = $3; path_role_up[$2] = ($4 == "true" || $4 == "1")
	path_role_logical[$2] = $5
	next
}

$1 == "H" && $2 ~ /^(default|policy)$/ {
	hop = ipv4($3)
	if (hop != "" && hop != "0.0.0.0" && ++hop_records <= 32) path_gateways[$2,hop] = 1
	next
}

$1 == "F" { path_status = $2; next }
$1 == "K" { kind_status[$2] = $3; next }
$1 == "J" {
	kind = $2; line = $0; sub(/^J [a-z]+ /, "", line)
	if (!in_elements[kind]) {
		if (line !~ /^[[:space:]]*elements[[:space:]]*=[[:space:]]*\{/) next
		sub(/^[[:space:]]*elements[[:space:]]*=[[:space:]]*\{/, "", line)
		in_elements[kind] = 1
	}
	while (match(line, /[,}]/)) {
		stop = substr(line, RSTART, 1); remainder = substr(line, RSTART+1)
		nft_element(kind, pending_element[kind] substr(line, 1, RSTART-1))
		pending_element[kind] = ""
		line = remainder
		if (stop == "}") { in_elements[kind] = 0; next }
	}
	pending_element[kind] = pending_element[kind] line " "
	if (length(pending_element[kind]) > 220) { path_invalid = 1; in_elements[kind] = 0 }
	next
}

$1 == "W" { usage_status = $2; next }
$1 == "D" && $2 == "saturated" { usage_saturated = 1; next }
$1 == "C" {
	if (NF != 3 || $2 !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ || $3 !~ /^[0-9]+\/[0-9]+$/)
		usage_invalid = 1
	else { usage_period = $2; usage_instance = $3 }
	next
}
$1 == "B" {
	if (++usage_rows > 1024) { usage_limited = 1; next }
	ip = address($4); hw = mac($3)
	if (NF != 6 || $2 !~ /^[46]$/ || ip == "" || (index(ip, ":") != 0) != ($2 == "6") ||
	    $5 !~ /^[0-9]+$/ || $6 !~ /^[0-9]+$/ || length($5)>24 || length($6)>24 ||
	    (hw == "" && $3 != "00:00:00:00:00:00")) {
		usage_invalid = 1
		next
	}
	if (hw == "") next
	usage_key = ip SUBSEP hw
	if (usage_key in usage_upload) usage_invalid = 1
	usage_order[++usable_rows] = usage_key
	usage_upload[usage_key] = $6; usage_download[usage_key] = $5; usage_family[usage_key] = $2
	next
}

function role_for_path(dev, direction, hop, hw, dst,    i,key,a,role,found,n,role_count,local_gateway) {
	for (i=1; i<=3; i++) if (path_role_device[roles[i]] == dev) { role_count++; role = roles[i] }
	if (role_count == 1) return path_role_up[role] ? role : "unknown"
	if (role_count < 2 || hop_records > 32) return "unknown"
	for (key in path_gateways) {
		split(key, a, SUBSEP)
		if (path_role_device[a[1]] != dev) continue
		if (direction == "up" ? a[2] == hop :
		    (hw != "" && sources["neighbors"] == "available" && !neighbor_conflict[a[2]] &&
		     neighbor_mac[a[2]] == hw && neighbor_state[a[2]] ~ /^(REACHABLE|PERMANENT)$/)) {
			if (found != a[1]) { found = a[1]; n++ }
			if (dst == a[2]) local_gateway = 1
		}
	}
	if (n) {
		if (n != 1 || !path_role_up[found] || dst == "") return "unknown"
		if (local_gateway) return dev == device && path_role_up["lan"] ? "lan" : "unknown"
		return found
	}
	if (dev == device && path_role_up["lan"] && (direction == "up" ? hop in client_claim : hw in client_mac)) return "lan"
	return "unknown"
}

function build_accounting(    key,a,hw,family,id,n,kind,peer,ip,dev,role,in_dev,out_dev,side,shared,known) {
	if (usage_status == "available") {
		if (usage_limited) usage_status = "limited"
		else if (usage_invalid || usage_period == "" || usage_instance == "") usage_status = "invalid"
	}
	if (usage_status == "available") {
		for (n=1; n<=usable_rows; n++) {
			key = usage_order[n]
			split(key, a, SUBSEP)
			if (client_claim[a[1]] != a[2]) continue
			id = a[2] SUBSEP usage_family[key]
			total_up[id] = decimal_add(total_up[id], usage_upload[key])
			total_down[id] = decimal_add(total_down[id], usage_download[key])
			total_scope[id] = total_scope[id] (total_scope[id]=="" ? "" : ",") a[1]
		}
	}
	if (path_status != "available") return
	for (kind in kind_status) {
		if (kind_status[kind] != "available") path_status = kind_status[kind]
		if (kind_count[kind] >= 512) path_saturated = 1
		if (in_elements[kind]) path_invalid = 1
	}
	if (path_invalid) path_status = "invalid"
	if (path_status != "available") return
	for (n=1; n<=3; n++) {
		dev = path_role_device[roles[n]]
		if (dev != "" && ++shared_roles[dev] > 1) shared = dev
	}
	for (n=1; n<=flow_count; n++) {
		peer = flow_rows[n,"peer"]; ip = flow_rows[n,"ip"]; hw = flow_mac[peer]
		if (hw == "" || flow_conflict[peer] || client_claim[ip] != hw) { path_unmatched = 1; continue }
		kind = flow_rows[n,"kind"]; dev = flow_rows[n,"device"]
		if (kind == "via") dev = shared
		if (dev == "") { path_unmatched = 1; continue }
		side = kind == "down" ? "down" : "up"
		role = role_for_path(dev, side, flow_rows[n,"hop"], flow_rows[n,"mac"], dst_conflict[peer] ? "" : flow_dst[peer])
		in_dev = side == "up" ? device : dev
		out_dev = side == "up" ? dev : device
		key = hw SUBSEP in_dev SUBSEP out_dev SUBSEP role
		if (!(key in path_rows)) {
			if (path_row_count >= 256 || path_count[hw] >= 24) { path_limited = 1; continue }
			path_rows[key] = 1
			path_order[hw,++path_count[hw]] = key
			path_row_count++
		}
		if (side == "up") path_up[key] = decimal_add(path_up[key], flow_rows[n,"bytes"])
		else path_down[key] = decimal_add(path_down[key], flow_rows[n,"bytes"])
	}
}

function usage_json(hw,    family,key,sep) {
	printf "\"usage\":["
	for (family=4; family<=6; family+=2) {
		key = hw SUBSEP family
		if (!(key in total_up)) continue
		printf "%s{\"family\":%d,\"addresses\":%s,\"upload_bytes\":%s,\"download_bytes\":%s}", sep, family, quote(total_scope[key]), quote(total_up[key]), quote(total_down[key])
		sep = ","
	}
	printf "],\"paths\":["
	for (family=1; family<=path_count[hw]; family++) {
		key = path_order[hw,family]
		split(key, fields_json, SUBSEP)
		printf "%s{\"iif\":%s,\"oif\":%s,\"role\":%s,\"upload_bytes\":%s,\"download_bytes\":%s}", family==1 ? "" : ",", \
			quote(fields_json[2]), quote(fields_json[3]), quote(fields_json[4]), \
			(key in path_up ? quote(path_up[key]) : "null"), (key in path_down ? quote(path_down[key]) : "null")
	}
	printf "]"
}

function accounting_json(    signature,n,role) {
	for (n=1; n<=3; n++) {
		role = roles[n]
		signature = signature (n==1 ? "" : ",") path_role_logical[role] "/" path_role_device[role] "/" (path_role_up[role] ? 1 : 0)
	}
	printf "\"accounting\":{\"roles\":%s,\"terminal\":{\"source\":\"nlbwmon\",\"layer\":\"conntrack_l3\",\"state\":%s,\"instance\":%s,\"period_start\":%s,\"saturated\":%s},", \
		quote(signature), quote(usage_status), (usage_instance=="" ? "null" : quote(usage_instance)), (usage_period=="" ? "null" : quote(usage_period)), (usage_saturated ? "true" : "false")
	printf "\"paths\":{\"source\":\"nft\",\"layer\":\"forward_l3\",\"family\":4,\"idle_timeout_seconds\":300,\"state\":%s,\"partial\":true,\"saturated\":%s,\"limited\":%s,\"unmatched\":%s}}", \
		quote(path_status), (path_saturated ? "true" : "false"), (path_limited ? "true" : "false"), (path_unmatched ? "true" : "false")
}
