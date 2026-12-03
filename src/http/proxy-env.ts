import net from "node:net"
import ipaddr from "ipaddr.js"
import { normalizeHost } from "../utils/url.js"

type ProxyEnvVar = "KIMCHI_PROXY" | "HTTPS_PROXY" | "https_proxy" | "HTTP_PROXY" | "http_proxy"

export interface ProxyEnv {
	httpProxy?: string
	httpsProxy?: string
	noProxy?: string
	/** The variable that held `httpProxy`, so errors can name it. */
	httpProxySource?: ProxyEnvVar
	/** The variable that held `httpsProxy`, so errors can name it. */
	httpsProxySource?: ProxyEnvVar
}

/** A proxy setting that kimchi cannot use. The message never contains the value, which may hold credentials. */
export class ProxyConfigError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "ProxyConfigError"
	}
}

export function resolveProxyEnv(env: NodeJS.ProcessEnv = process.env): ProxyEnv {
	const http = firstSet(env, ["KIMCHI_PROXY", "HTTP_PROXY", "http_proxy"])
	const https = firstSet(env, ["KIMCHI_PROXY", "HTTPS_PROXY", "https_proxy"])
	return {
		httpProxy: http?.value,
		httpsProxy: https?.value,
		noProxy: env.KIMCHI_NO_PROXY ?? env.NO_PROXY ?? env.no_proxy,
		httpProxySource: http?.source,
		httpsProxySource: https?.source,
	}
}

function firstSet(env: NodeJS.ProcessEnv, names: ProxyEnvVar[]): { value: string; source: ProxyEnvVar } | undefined {
	for (const name of names) {
		const value = env[name]
		if (value !== undefined) return { value, source: name }
	}
	return undefined
}

/**
 * Returns the http:// or https:// proxy URL for the target, or undefined for a direct connection.
 * Throws ProxyConfigError for any other value, so callers fail closed.
 */
export function proxyForTarget(
	env: ProxyEnv,
	target: { host: string; port: number; secure: boolean },
): URL | undefined {
	const proxy = target.secure ? env.httpsProxy : env.httpProxy
	if (!proxy || matchesNoProxy(env.noProxy, target)) return undefined
	return parseProxyURL(proxy, proxySettingName(env, target.secure))
}

/** The variable that holds the proxy for a target, for error messages that must not show its value. */
export function proxySettingName(env: ProxyEnv, secure: boolean): string {
	return (secure ? env.httpsProxySource : env.httpProxySource) ?? "the proxy setting"
}

function parseProxyURL(value: string, source: string): URL {
	// Like curl, a value without a scheme means an HTTP proxy.
	const withScheme = value.includes("://") ? value : `http://${value}`
	let url: URL
	try {
		url = new URL(withScheme)
	} catch {
		throw new ProxyConfigError(`${source} is not a valid proxy URL. Use the form http://host:port.`)
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ProxyConfigError(
			`${source} uses the unsupported proxy scheme "${url.protocol}//". Only HTTP and HTTPS proxies are supported. Use the form http://host:port or https://host:port.`,
		)
	}
	if (url.hostname === "") {
		throw new ProxyConfigError(`${source} is not a valid proxy URL. Use the form http://host:port.`)
	}
	// Callers decode these for Proxy-Authorization. A bare "%" would throw there as a plain URIError.
	if (!isPercentDecodable(url.username) || !isPercentDecodable(url.password)) {
		throw new ProxyConfigError(
			`${source} has a proxy user name or password with invalid percent-encoding. Write a literal "%" as "%25".`,
		)
	}
	return url
}

function isPercentDecodable(value: string): boolean {
	try {
		decodeURIComponent(value)
		return true
	} catch {
		return false
	}
}

function matchesNoProxy(noProxy: string | undefined, target: { host: string; port: number }): boolean {
	if (!noProxy) return false
	const host = normalizeHost(target.host)
	const hostIP = parseIP(host)
	for (const raw of noProxy.split(/[\s,]+/)) {
		if (!raw) continue
		const entry = parseEntry(raw)
		if (entry.port !== undefined && entry.port !== target.port) continue
		if (entry.host === "*") return true
		if (entry.cidr !== undefined) {
			if (hostIP !== undefined && hostIP.kind() === entry.cidr[0].kind() && hostIP.match(entry.cidr)) return true
			continue
		}
		const entryIP = parseIP(entry.host)
		if (hostIP !== undefined && entryIP !== undefined) {
			if (hostIP.toNormalizedString() === entryIP.toNormalizedString()) return true
			continue
		}
		if (entry.host === "") continue
		if (host === entry.host && !entry.subdomainsOnly) return true
		// Suffix rules are for names. "0.1" must not match the address 10.0.0.1.
		if (hostIP === undefined && host.endsWith(`.${entry.host}`)) return true
	}
	return false
}

interface NoProxyEntry {
	host: string
	port?: number
	cidr?: [ipaddr.IPv4 | ipaddr.IPv6, number]
	/** `*.example.com` matches subdomains only, like undici. */
	subdomainsOnly?: boolean
}

function parseEntry(raw: string): NoProxyEntry {
	if (raw.includes("/")) {
		try {
			return { host: raw, cidr: ipaddr.parseCIDR(raw) }
		} catch {
			return { host: raw.toLowerCase() }
		}
	}
	const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw)
	if (bracketed) {
		return { host: normalizeHost(bracketed[1]), port: bracketed[2] === undefined ? undefined : Number(bracketed[2]) }
	}
	// A bare IPv6 literal has colons but no port.
	if (net.isIP(raw) === 6) return { host: raw.toLowerCase() }
	const withPort = /^(.+):(\d+)$/.exec(raw)
	const name = withPort?.[1] ?? raw
	const host = normalizeHost(name.replace(/^\*?\./, ""))
	return { host, port: withPort ? Number(withPort[2]) : undefined, subdomainsOnly: name.startsWith("*.") }
}

function parseIP(host: string): ipaddr.IPv4 | ipaddr.IPv6 | undefined {
	if (net.isIP(host) === 0) return undefined
	try {
		return ipaddr.process(host)
	} catch {
		return undefined
	}
}
