import dns from "node:dns"
import net from "node:net"
import {
	ProxyConfigError,
	type ProxyEnv,
	proxyForTarget,
	proxySettingName,
	resolveProxyEnv,
} from "../../../http/proxy-env.js"
import { normalizeHost } from "../../../utils/url.js"
import { abortError, EgressBlockedError } from "./errors.js"
import { checkAddress, checkHost, type EgressPolicy, literalAddress } from "./policy.js"
import { hostPort } from "./request-target.js"
import { connectTLS } from "./tls.js"

type LookupAnswer = { address: string; family: number }
export type LookupFn = (hostname: string) => Promise<LookupAnswer[]>
export type ConnectFn = (target: { host: string; port: number }) => net.Socket

export interface DialTarget {
	host: string
	port: number
	secure: boolean
}

export interface DialOptions {
	policy: EgressPolicy
	signal?: AbortSignal
	lookup?: LookupFn
	connect?: ConnectFn
	proxyEnv?: ProxyEnv
	/** Extra trusted CA for an https:// upstream proxy, for tests. */
	proxyTls?: { ca?: string }
	/** Delay before the next direct address is tried while earlier attempts still run. */
	attemptDelayMs?: number
}

interface ConnectCheckedOptions {
	connect: ConnectFn
	signal?: AbortSignal
	attemptDelayMs: number
}

const MAX_PROXY_RESPONSE_HEAD = 16 * 1024
// RFC 8305 recommends 250 ms as the connection attempt delay.
const DEFAULT_ATTEMPT_DELAY_MS = 250
const defaultLookup: LookupFn = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true })
const defaultConnect: ConnectFn = (target) => net.connect(target)

/**
 * A checked connection. The socket reaches the target itself, directly or through a CONNECT
 * tunnel, so the caller sends an origin-form request. `forwardProxy` is retained for the explicit
 * absolute-form request-target API, but upstream proxy dials always use CONNECT.
 */
export interface DialResult {
	socket: net.Socket
	forwardProxy?: {
		headers: Record<string, string>
		/** The checked numeric origin address to put in the absolute-form request target. */
		originHost: string
	}
}

/**
 * Connects to a target after the egress policy allows it. Both secure and plain http targets go
 * through an upstream proxy with CONNECT, preserving the logical Host in the origin-form request
 * sent through the tunnel. CONNECT targets the validated numeric address by default, or the
 * validated hostname when `policy.proxyHostnameConnect` is on.
 * A refused CONNECT fails closed.
 */
export async function dial(target: DialTarget, options: DialOptions): Promise<DialResult> {
	const host = normalizeHost(target.host)
	const literal = literalAddress(target.host)
	const lookup = options.lookup ?? defaultLookup
	const connectOptions: ConnectCheckedOptions = {
		connect: options.connect ?? defaultConnect,
		signal: options.signal,
		attemptDelayMs: options.attemptDelayMs ?? DEFAULT_ATTEMPT_DELAY_MS,
	}
	const proxyEnv = options.proxyEnv ?? resolveProxyEnv()
	const proxy = proxyForTarget(proxyEnv, target)
	const hostnameConnect = options.policy.proxyHostnameConnect ?? false

	throwIfAborted(options.signal)
	const block = checkHost(target.host, options.policy)
	if (block !== undefined) throw new EgressBlockedError(block)

	if (proxy === undefined) {
		if (literal !== undefined) {
			return { socket: await connectChecked([literal], target.port, connectOptions) }
		}

		const answers = await withAbort(lookupAnswers(lookup, host), options.signal)
		if (answers.length === 0) throw dnsNotFound(host)
		const addresses = checkedAddresses(host, answers, options.policy)
		return { socket: await connectChecked(addresses, target.port, connectOptions) }
	}

	let originHost = literal
	if (originHost === undefined) {
		// Resolve and validate locally in both modes. Numeric pinning keeps the upstream proxy from
		// choosing a different address; the explicit hostname opt-in delegates the final resolution
		// to a hostname-filtering proxy (for example a nono sandbox proxy).
		const answers = await withAbort(lookupAnswers(lookup, host), options.signal)
		if (answers.length === 0) throw dnsNotFound(host)
		originHost = checkedAddresses(host, answers, options.policy)[0]
	}
	if (originHost === undefined) throw dnsNotFound(host)

	const proxyHeaders = proxyAuthorizationHeaders(proxy)
	const { host: proxyHost, port: proxyPort } = hostPort(proxy)
	// The proxy comes from trusted config, so connect() may resolve its host name itself.
	let socket = await connectChecked([proxyHost], proxyPort, connectOptions)
	if (proxy.protocol === "https:") {
		socket = await connectProxyTLS(socket, proxyHost, proxySettingName(proxyEnv, target.secure), options)
	}
	const tunnelHost = hostnameConnect && literal === undefined ? host : originHost
	return { socket: await connectTunnel(socket, tunnelHost, target.port, proxyHeaders, options.signal) }
}

/**
 * A certificate or TLS protocol failure is a setting problem (untrusted CA, wrong host, an http proxy
 * given as https://), so the error names the variable and is not retried. Socket errors such as a
 * reset pass through unchanged, so callers retry them like any network error.
 */
async function connectProxyTLS(
	socket: net.Socket,
	proxyHost: string,
	settingName: string,
	options: DialOptions,
): Promise<net.Socket> {
	try {
		return await connectTLS(socket, proxyHost, { ca: options.proxyTls?.ca, signal: options.signal })
	} catch (error) {
		socket.destroy()
		if (!isTLSSetupError(error)) throw error
		// OpenSSL protocol messages are long and differ between Node and Bun. Their code is short and the same.
		const reason = error.code.startsWith("ERR_SSL_") ? error.code : error.message
		throw new ProxyConfigError(`The TLS connection to the proxy in ${settingName} failed: ${reason}`)
	}
}

// Node and Bun use the same OpenSSL-style codes, for example DEPTH_ZERO_SELF_SIGNED_CERT,
// ERR_TLS_CERT_ALTNAME_INVALID and ERR_SSL_WRONG_VERSION_NUMBER.
const TLS_SETUP_ERROR_CODE = /CERT|^UNABLE_TO_|^ERR_SSL_/

function isTLSSetupError(error: unknown): error is Error & { code: string } {
	if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return false
	return TLS_SETUP_ERROR_CODE.test(error.code)
}

function proxyAuthorizationHeaders(proxy: URL): Record<string, string> {
	if (!proxy.username && !proxy.password) return {}
	const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
	return { "Proxy-Authorization": `Basic ${Buffer.from(credentials).toString("base64")}` }
}

/**
 * Races the checked addresses in the style of RFC 8305 (Happy Eyeballs v2), so a broken IPv6 path
 * does not stall a dual-stack host until the request timeout. Only node:net and timers are used,
 * because Bun does not honor Node's `autoSelectFamily`. Exported for tests only.
 */
export function connectChecked(
	addresses: string[],
	port: number,
	{ connect, signal, attemptDelayMs }: ConnectCheckedOptions,
): Promise<net.Socket> {
	const ordered = interleaveFamilies(addresses)

	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError())
			return
		}
		if (ordered.length === 0) {
			reject(new Error(`No addresses to connect to on port ${port}`))
			return
		}

		const pending = new Map<net.Socket, () => void>()
		let next = 0
		let lastError: unknown
		let timer: ReturnType<typeof setTimeout> | undefined
		let settled = false

		const settle = () => {
			settled = true
			clearTimeout(timer)
			signal?.removeEventListener("abort", onAbort)
			for (const [socket, detach] of pending) {
				detach()
				socket.destroy()
			}
			pending.clear()
		}
		const onAbort = () => {
			if (settled) return
			settle()
			reject(abortError())
		}
		const startNext = () => {
			clearTimeout(timer)
			if (settled) return
			if (next >= ordered.length) {
				if (pending.size === 0) {
					settle()
					reject(lastError)
				}
				return
			}

			const address = ordered[next++]
			let socket: net.Socket
			try {
				socket = connect({ host: address, port })
			} catch (error) {
				lastError = error
				startNext()
				return
			}
			// connect() can abort the signal synchronously, which settles the race before the socket exists.
			if (settled) {
				socket.destroy()
				return
			}

			const detach = () => {
				socket.off("connect", onConnect)
				socket.off("error", onError)
			}
			const onConnect = () => {
				detach()
				pending.delete(socket)
				settle()
				resolve(socket)
			}
			const onError = (error: Error) => {
				detach()
				pending.delete(socket)
				socket.destroy()
				lastError = error
				startNext()
			}
			pending.set(socket, detach)
			socket.once("connect", onConnect)
			socket.once("error", onError)
			if (next < ordered.length) timer = setTimeout(startNext, attemptDelayMs)
		}

		signal?.addEventListener("abort", onAbort, { once: true })
		startNext()
	})
}

/** Alternates address families, starting with the first answer's family, as RFC 8305 section 4 asks. */
function interleaveFamilies(addresses: string[]): string[] {
	if (addresses.length < 2) return addresses
	const firstFamily = net.isIP(addresses[0])
	const preferred = addresses.filter((address) => net.isIP(address) === firstFamily)
	const other = addresses.filter((address) => net.isIP(address) !== firstFamily)
	const ordered: string[] = []
	for (let index = 0; index < Math.max(preferred.length, other.length); index++) {
		if (index < preferred.length) ordered.push(preferred[index])
		if (index < other.length) ordered.push(other[index])
	}
	return ordered
}

function connectTunnel(
	socket: net.Socket,
	host: string,
	port: number,
	proxyHeaders: Record<string, string>,
	signal: AbortSignal | undefined,
): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		let buffer = Buffer.alloc(0)
		const authority = `${net.isIP(host) === 6 ? `[${host}]` : host}:${port}`
		const headers = [
			`CONNECT ${authority} HTTP/1.1`,
			`Host: ${authority}`,
			...Object.entries(proxyHeaders).map(([name, value]) => `${name}: ${value}`),
		]

		const cleanup = () => {
			socket.off("data", onData)
			socket.off("error", fail)
			socket.off("close", onClose)
			signal?.removeEventListener("abort", onAbort)
		}
		const fail = (error: Error) => {
			cleanup()
			socket.destroy()
			reject(error)
		}
		const onClose = () => fail(new Error("Upstream proxy closed before CONNECT completed"))
		const onAbort = () => fail(abortError())
		const onData = (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk])
			const headEnd = buffer.indexOf("\r\n\r\n")
			if (headEnd > MAX_PROXY_RESPONSE_HEAD || (headEnd === -1 && buffer.length > MAX_PROXY_RESPONSE_HEAD)) {
				fail(new Error("Upstream proxy CONNECT response headers exceed 16 KB"))
				return
			}
			if (headEnd === -1) return

			const statusLine = buffer.subarray(0, headEnd).toString("latin1").split("\r\n", 1)[0]
			const status = /^HTTP\/\d(?:\.\d)? (\d{3})(?: |$)/.exec(statusLine)?.[1]
			if (status !== "200") {
				fail(new Error(`Upstream proxy refused CONNECT to ${authority}: ${statusLine}`))
				return
			}

			const leftover = buffer.subarray(headEnd + 4)
			socket.pause()
			cleanup()
			if (leftover.length > 0) socket.unshift(leftover)
			resolve(socket)
		}

		socket.on("data", onData)
		socket.once("error", fail)
		socket.once("close", onClose)
		signal?.addEventListener("abort", onAbort, { once: true })
		if (signal?.aborted) {
			onAbort()
			return
		}
		try {
			socket.write(`${headers.join("\r\n")}\r\n\r\n`)
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)))
		}
	})
}

function checkedAddresses(host: string, answers: Array<{ address: string }>, policy: EgressPolicy): string[] {
	return answers.map(({ address }) => {
		const canonical = net.isIP(address) === 6 ? literalAddress(`[${address}]`) : literalAddress(address)
		if (canonical === undefined) throw dnsNotFound(host)
		const verdict = checkAddress(canonical, policy)
		if (!verdict.allowed) {
			throw new EgressBlockedError({ host, address: canonical, reason: verdict.reason, optInHelps: verdict.optInHelps })
		}
		return canonical
	})
}

function dnsNotFound(host: string): Error & { code: string } {
	return Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" })
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw abortError()
}

/** Turns a synchronous throw from a custom lookup into a rejection, so callers can `.catch` it. */
function lookupAnswers(lookup: LookupFn, host: string): Promise<LookupAnswer[]> {
	return new Promise((resolve) => resolve(lookup(host)))
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return promise
	if (signal.aborted) return Promise.reject(abortError())
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(abortError())
		signal.addEventListener("abort", onAbort, { once: true })
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
	})
}
