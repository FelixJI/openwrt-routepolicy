# One bounded snapshot from system-snapshot. An IP is a claim on this device,
# while the MAC is the hardware address observed for the claim.
BEGIN {
	max_rows = 128
	max_addresses = 256
	max_per_row = 8
	max_records = 512
	source_order[1] = "addresses"
	source_order[2] = "gateway4"
	source_order[3] = "gateway6"
	source_order[4] = "neighbors"
	source_order[5] = "leases"
	for (i = 1; i <= 5; i++) sources[source_order[i]] = "unavailable"
}

function quote(value,    s, i, c) {
	s = "\""
	for (i = 1; i <= length(value); i++) {
		c = substr(value, i, 1)
		if (c == "\"" || c == "\\") s = s "\\"
		s = s c
	}
	return s "\""
}

function ipv4(value,    a, i) {
	if (split(value, a, /\./) != 4) return ""
	for (i = 1; i <= 4; i++)
		if (a[i] !~ /^[0-9]+$/ || length(a[i]) > 3 || a[i] > 255) return ""
	return sprintf("%d.%d.%d.%d", a[1], a[2], a[3], a[4])
}

function address(value) {
	value = tolower(value)
	if (value ~ /^[a-f0-9:]+$/ && index(value, ":") && length(value) <= 39 && value !~ /^ff/) return value
	return ipv4(value)
}

function mac(value,    bytes, i) {
	if (split(value, bytes, /:/) != 6) return ""
	for (i = 1; i <= 6; i++)
		if (bytes[i] !~ /^[a-fA-F0-9][a-fA-F0-9]$/) return ""
	value = tolower(value)
	if (value == "00:00:00:00:00:00" || substr(value, 2, 1) ~ /[13579bdf]/) return ""
	return value
}

function epoch(value) {
	return value ~ /^[0-9]+$/ && length(value) <= 12
}

function count_record(source) {
	if (++record_count[source] > max_records) sources[source] = "limited"
	return sources[source] == "available"
}

function ipv4_number(value,    a) {
	split(value, a, /\./)
	return (((a[1] * 256 + a[2]) * 256 + a[3]) * 256 + a[4])
}

function known_subnet(ip,    pos, local_ip, block) {
	if (sources["addresses"] != "available") return 0
	for (pos = 1; pos <= local_count; pos++) {
		local_ip = local_order[pos]
		if (!(local_ip in prefix4)) continue
		block = 2 ^ (32 - prefix4[local_ip])
		if (int(ipv4_number(ip) / block) == int(ipv4_number(local_ip) / block)) return 1
	}
	return 0
}

function add(kind, hw, ip, evidence, state, name, expiry,    id, index_key, seen_at, attributable) {
	id = hw != "" ? hw : ip
	if ((!(id in row_index) && row_count >= max_rows) || address_count >= max_addresses || row_addresses[id] >= max_per_row) {
		limited = 1
		return
	}
	if (!(id in row_index)) {
		row_index[id] = ++row_count
		row_order[row_count] = id
		row_kind[id] = kind
		row_mac[id] = hw
	}
	if (kind == "unclassified" && row_kind[id] == "client") row_kind[id] = kind
	if (row_name[id] == "" && name != "") row_name[id] = name
	if (state == "confirmed") row_confirmed[id] = 1
	row_addresses[id]++
	index_key = id SUBSEP row_addresses[id]
	seen_at = state == "confirmed" ? sampled_at : "null"
	attributable = kind == "client" && state == "confirmed" && evidence == "neighbor_reachable" ? "true" : "false"
	if (attributable == "true") { client_claim[ip] = hw; client_mac[hw] = 1 }
	row_data[index_key] = "{\"address\":" quote(ip) ",\"source\":" quote(evidence) ",\"state\":" quote(state) ",\"last_seen_at\":" seen_at ",\"lease_expires_at\":" expiry ",\"attributable\":" attributable "}"
	address_count++
}

function kind_of(ip, hw) {
	if (sources["addresses"] == "available" && ((ip in locals) || (hw != "" && hw == local_mac))) return "router"
	if ((ip in gateways) || (hw != "" && hw in gateway_mac)) return "gateway"
	if (sources["addresses"] != "available" || sources[index(ip, ":") ? "gateway6" : "gateway4"] != "available") return "unclassified"
	return "client"
}

function lease_matches(ip, hw) {
	return sources["leases"] == "available" && !lease_conflict[ip] && lease_mac[ip] == hw
}

function client_lease(ip) {
	return (ip in lease_mac) && !lease_conflict[ip] && known_subnet(ip) && kind_of(ip, lease_mac[ip]) == "client"
}

function current_lease(ip) {
	return lease_expiry[ip] == "null" || (sampled_at != "null" && lease_expiry[ip] + 0 > sampled_at + 0)
}

function add_neighbor(ip,    hw, state, evidence, name, expires) {
	if (reassigned[ip]) return
	hw = neighbor_mac[ip]
	state = neighbor_conflict[ip] ? "conflict" : (neighbor_state[ip] == "REACHABLE" ? "confirmed" : "recent")
	evidence = "neighbor_" tolower(neighbor_state[ip])
	expires = "null"
	if (!neighbor_conflict[ip] && lease_matches(ip, hw)) {
		name = lease_name[ip]
		expires = lease_expiry[ip]
	}
	add(kind_of(ip, hw), hw, ip, evidence, state, name, expires)
}

$1 == "T" && epoch($2) { sampled_at = sprintf("%.0f", $2); next }
$1 == "I" { device = $2; next }
$1 == "M" { local_mac = mac($2); next }
$1 == "S" { sources[$2] = $3; next }

$1 == "A" && count_record("addresses") && ($4 == "inet" || $4 == "inet6") {
	if ($3 != device || split($5, parts, /\//) != 2) next
	ip = address(parts[1])
	if (ip == "" || (ip in locals)) next
	locals[ip] = 1
	local_order[++local_count] = ip
	if ($4 == "inet" && parts[2] ~ /^[0-9]+$/ && parts[2] <= 32) prefix4[ip] = parts[2]
	next
}

$1 == "G" && ++netifd_gateway_records <= max_records {
	ip = address($2)
	if (ip != "" && ip != "0.0.0.0" && ip != "::") gateways[ip] = 1
	next
}

$1 ~ /^R[46]$/ && count_record("gateway" substr($1, 2)) && $2 == "default" {
	# A multi-path default may include nexthops on other devices.
	via = ""
	scoped_single_path = 1
	for (i = 3; i < NF; i++) {
		if ($i == "nexthop" || $i == "dev") scoped_single_path = 0
		if ($i == "via") {
			hop = i + 1
			if ($(hop) == "inet" || $(hop) == "inet6") hop++
			via = (hop <= NF ? address($(hop)) : "")
		}
		if ($i == "dev") {
			if ($(i + 1) == device && via != "" && !(via in gateways)) kernel_gateways[via] = "gateway" substr($1, 2)
			via = ""
		}
	}
	# ip-full omits the repeated device on a single route selected by "dev".
	if (scoped_single_path && via != "" && !(via in gateways)) kernel_gateways[via] = "gateway" substr($1, 2)
	next
}

$1 == "N" && count_record("neighbors") {
	ip = address($2)
	hw = ""
	state = ""
	for (i = 3; i <= NF; i++) {
		if ($i == "dev") {
			i++
			if ($i != device) next
		} else if ($i == "lladdr") {
			i++
			hw = mac($i)
		} else if ($i == "proto" || $i == "probes") i++
		else if ($i ~ /^(REACHABLE|STALE|DELAY|PROBE|PERMANENT|NOARP)$/) state = $i
	}
	if (ip == "" || hw == "" || state == "") next
	if (state == "REACHABLE") neighbor_reachable[ip] = 1
	if (ip in neighbor_mac) {
		if (neighbor_mac[ip] != hw) neighbor_conflict[ip] = 1
		else if (state == "REACHABLE") neighbor_state[ip] = state
		next
	}
	neighbor_order[++neighbor_count] = ip
	neighbor_mac[ip] = hw
	neighbor_state[ip] = state
	next
}

$1 == "L" && count_record("leases") && NF >= 5 && epoch($2) {
	ip = ipv4($4)
	hw = mac($3)
	if (ip == "" || hw == "") next
	expires = $2 + 0
	# A dnsmasq infinite lease has expiry 0; prefer it to older finite records.
	rank = expires == 0 ? 1e13 : expires
	if (!(ip in lease_mac)) lease_order[++lease_count] = ip
	else if (rank < lease_rank[ip]) next
	else if (rank == lease_rank[ip] && hw != lease_mac[ip]) {
		lease_conflict[ip] = 1
		next
	}
	if (rank > lease_rank[ip]) delete lease_conflict[ip]
	lease_rank[ip] = rank
	lease_mac[ip] = hw
	lease_expiry[ip] = expires == 0 ? "null" : sprintf("%.0f", expires)
	lease_name[ip] = ($5 != "*" && $5 ~ /^[!-~]+$/ && length($5) <= 128 ? $5 : "")
}

END {
	if (sampled_at == "") sampled_at = "null"
	if (netifd_gateway_records > max_records) limited = 1
	for (ip in kernel_gateways) {
		if (sources[kernel_gateways[ip]] == "available") gateways[ip] = 1
	}
	if (sources["addresses"] == "available") {
		for (i = 1; i <= local_count; i++)
			add("router", local_mac, local_order[i], "local_address", "confirmed", "", "null")
	}
	if (sources["neighbors"] == "available") {
		for (i = 1; i <= neighbor_count; i++) {
			ip = neighbor_order[i]
			if (ip in gateways && !neighbor_conflict[ip]) gateway_mac[neighbor_mac[ip]] = 1
		}
		if (sources["leases"] == "available") {
			for (i = 1; i <= neighbor_count; i++) {
				ip = neighbor_order[i]
				if (!neighbor_reachable[ip] && client_lease(ip) && current_lease(ip) && lease_mac[ip] != neighbor_mac[ip])
					reassigned[ip] = 1
			}
		}
		# Preserve gateways and confirmed clients before filling the budget with older records.
		for (i = 1; i <= neighbor_count; i++) {
			ip = neighbor_order[i]
			if (sources["addresses"] == "available" && (ip in locals)) continue
			if (kind_of(ip, neighbor_mac[ip]) == "gateway") add_neighbor(ip)
		}
	}
	for (ip in gateways) {
		if (sources["neighbors"] == "available" && (ip in neighbor_mac)) continue
		if (sources["addresses"] == "available" && (ip in locals)) continue
		add("gateway", "", ip, "default_gateway", "unconfirmed", "", "null")
	}
	if (sources["neighbors"] == "available") {
		for (i = 1; i <= neighbor_count; i++) {
			ip = neighbor_order[i]
			if (kind_of(ip, neighbor_mac[ip]) != "client" && kind_of(ip, neighbor_mac[ip]) != "unclassified") continue
			if (neighbor_state[ip] == "REACHABLE" && !neighbor_conflict[ip]) add_neighbor(ip)
		}
		for (i = 1; i <= neighbor_count; i++) {
			ip = neighbor_order[i]
			if (kind_of(ip, neighbor_mac[ip]) != "client" && kind_of(ip, neighbor_mac[ip]) != "unclassified") continue
			if (neighbor_state[ip] != "REACHABLE" || neighbor_conflict[ip]) add_neighbor(ip)
		}
	}
	if (sources["leases"] == "available") {
		for (i = 1; i <= lease_count; i++) {
			ip = lease_order[i]
			if (!client_lease(ip) || (sources["neighbors"] == "available" && (ip in neighbor_mac) && !reassigned[ip])) continue
			evidence = "lease"
			if (sampled_at != "null" && lease_expiry[ip] != "null" && lease_expiry[ip] + 0 <= sampled_at + 0) evidence = "lease_expired"
			add("client", lease_mac[ip], ip, evidence, (reassigned[ip] ? "conflict" : "recent"), lease_name[ip], lease_expiry[ip])
		}
	}
	printf "{\"interface\":%s,\"sampled_at\":%s,\"sources\":{", quote(device), sampled_at
	for (i = 1; i <= 5; i++) {
		source = source_order[i]
		if (sources[source] == "limited") limited = 1
		printf "%s%s:%s", (i == 1 ? "" : ","), quote(source), quote(sources[source])
	}
	build_accounting()
	printf "},\"truncated\":%s,", (limited ? "true" : "false")
	accounting_json()
	printf ",\"items\":["
	for (i = 1; i <= row_count; i++) {
		id = row_order[i]
		# No durable identity is claimed for an address without a MAC.
		identity = row_mac[id] == "" ? "null" : quote(device "/" row_mac[id])
		online = row_confirmed[id] ? "true" : "null"
		printf "%s{\"identity\":%s,\"kind\":%s,\"name\":%s,\"mac\":%s,\"interface\":%s,\"online\":%s,\"observed_at\":%s,\"addresses\":[", \
			(i == 1 ? "" : ","), identity, quote(row_kind[id]), quote(row_name[id]), quote(row_mac[id]), quote(device), online, sampled_at
		for (j = 1; j <= row_addresses[id]; j++)
			printf "%s%s", (j == 1 ? "" : ","), row_data[id SUBSEP j]
		printf "],"
		usage_json(row_kind[id]=="client" ? row_mac[id] : "")
		printf "}"
	}
	printf "]}"
}
