import net from "node:net"
import ipaddr from "ipaddr.js"
import { normalizeHost } from "../../../utils/url.js"
import type { EgressBlock } from "./errors.js"

export interface EgressPolicy {
	readonly allowPrivateNetworks: boolean
	/** Upstream proxy CONNECT targets the validated hostname instead of the pinned numeric IP. */
	readonly proxyHostnameConnect?: boolean
}

export type AddressVerdict = { allowed: true } | { allowed: false; reason: string; optInHelps: boolean }

/** The canonical IP for a literal host, including short forms such as `127.1`, or undefined for a name. */
export function literalAddress(input: string): string | undefined {
	try {
		const urlHost = normalizeHost(new URL(`http://${input}/`).hostname)
		if (net.isIP(urlHost) !== 0) return urlHost
	} catch {
		// A bare IPv6 literal needs brackets in a URL but is already a valid socket host.
	}
	const normalized = normalizeHost(input)
	return net.isIP(normalized) === 0 ? undefined : normalized
}

/** The pre-DNS check for a host: address rules for a literal, hostname rules for a name. */
export function checkHost(input: string, policy: EgressPolicy): EgressBlock | undefined {
	const host = normalizeHost(input)
	const address = literalAddress(input)
	const verdict = address === undefined ? checkHostname(host, policy) : checkAddress(address, policy)
	if (verdict === undefined || verdict.allowed) return undefined
	return { host, address, reason: verdict.reason, optInHelps: verdict.optInHelps }
}

export function checkHostname(hostname: string, policy: EgressPolicy): AddressVerdict | undefined {
	const host = normalizeHost(hostname)
	if (host === "metadata.google.internal") {
		return { allowed: false, reason: "cloud metadata", optInHelps: false }
	}

	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "localhost.localdomain" ||
		host.endsWith(".local")
	) {
		return hostnameVerdict("local hostname", policy)
	}

	if (host.endsWith(".internal")) {
		return hostnameVerdict("internal hostname", policy)
	}

	return undefined
}

// Metadata services hand out instance credentials, so the private-network opt-in must never
// reach them. Compared in canonical form so that every encoding of the address matches.
// AWS IPv6 IMDS, Alibaba Cloud, and Azure WireServer (a public-range address that only
// answers inside Azure VMs, so the range checks below would allow it).
const CLOUD_METADATA_ADDRESSES: ReadonlySet<string> = new Set(
	["fd00:ec2::254", "100.100.100.200", "168.63.129.16"].map((address) => ipaddr.parse(address).toNormalizedString()),
)

// RFC 8215 local-use prefix. Its IPv4 position varies, so it is blocked as a whole.
const NAT64_LOCAL_USE = ipaddr.parse("64:ff9b:1::")

export function checkAddress(ip: string, policy: EgressPolicy): AddressVerdict {
	let addr: ipaddr.IPv4 | ipaddr.IPv6
	try {
		const normalized = ip.replace(/^::(?=\d+(?:\.\d+){3}$)/, "0:0:0:0:0:0:")
		addr = ipaddr.process(normalized)
	} catch (error) {
		throw new TypeError(`Invalid IP address: ${ip}`, { cause: error })
	}

	if (CLOUD_METADATA_ADDRESSES.has(addr.toNormalizedString())) {
		return { allowed: false, reason: "cloud metadata", optInHelps: false }
	}

	let range = addr.range()
	if (addr.kind() === "ipv6" && range === "unicast" && !addr.match(ipaddr.parse("2000::"), 3)) {
		range = "reserved"
	}
	if (range === "unicast") {
		return { allowed: true }
	}

	if (addr instanceof ipaddr.IPv6 && range === "rfc6052" && addr.match(NAT64_LOCAL_USE, 48)) {
		// RFC 8215 lets operators pick longer prefixes inside this /48, so the IPv4 position
		// is unknown and no decoding is safe.
		return { allowed: false, reason: "NAT64 local-use address", optInHelps: false }
	}

	if (addr instanceof ipaddr.IPv6 && (range === "rfc6052" || range === "6to4")) {
		// The translator or relay forwards to the carried IPv4, so that address is the real
		// destination. DNS64 networks map every IPv4-only site into 64:ff9b::/96.
		const carried =
			range === "rfc6052" ? ipv4FromParts(addr.parts[6], addr.parts[7]) : ipv4FromParts(addr.parts[1], addr.parts[2])
		return checkAddress(carried.toString(), policy)
	}

	if (
		policy.allowPrivateNetworks &&
		(range === "private" || range === "loopback" || range === "carrierGradeNat" || range === "uniqueLocal")
	) {
		return { allowed: true }
	}

	return blockedAddress(ip, reasonForRange(range), policy)
}

function hostnameVerdict(reason: string, policy: EgressPolicy): AddressVerdict {
	if (policy.allowPrivateNetworks) {
		return { allowed: true }
	}
	return { allowed: false, reason, optInHelps: true }
}

function blockedAddress(ip: string, reason: string, policy: EgressPolicy): AddressVerdict {
	return {
		allowed: false,
		reason,
		optInHelps: policy.allowPrivateNetworks ? false : checkAddress(ip, { allowPrivateNetworks: true }).allowed,
	}
}

function ipv4FromParts(high: number, low: number): ipaddr.IPv4 {
	return new ipaddr.IPv4([high >> 8, high & 0xff, low >> 8, low & 0xff])
}

function reasonForRange(range: string): string {
	switch (range) {
		case "private":
		case "uniqueLocal":
			return "private network"
		case "loopback":
			return "loopback"
		case "carrierGradeNat":
			return "carrier-grade NAT"
		case "linkLocal":
			return "link-local / cloud metadata"
		case "unspecified":
			return "unspecified address"
		case "multicast":
			return "multicast"
		case "broadcast":
			return "broadcast"
		default:
			return "reserved address"
	}
}
