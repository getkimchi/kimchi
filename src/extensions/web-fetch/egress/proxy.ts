import { randomBytes, timingSafeEqual } from "node:crypto"
import http from "node:http"
import type net from "node:net"
import type { Duplex } from "node:stream"
import { ProxyConfigError } from "../../../http/proxy-env.js"
import { normalizeHost } from "../../../utils/url.js"
import { type DialOptions, type DialResult, dial } from "./dialer.js"
import { type EgressBlock, EgressBlockedError } from "./errors.js"
import type { EgressPolicy } from "./policy.js"
import { hostPort, pinnedAgent, requestTarget } from "./request-target.js"

const CHALLENGE = 'Basic realm="kimchi-web-fetch"'
const BLOCKED_BODY = "Blocked by web_fetch network policy."
/** A hostile page can ask for any number of unique blocked names, so the per-page map needs a limit. */
const MAX_BLOCKS_PER_PAGE = 256

export interface EgressProxyOptions {
	dial?: Pick<DialOptions, "lookup" | "connect" | "proxyEnv">
}

/** Proxy credentials bound to one policy. They stop working after release(). */
export interface EgressProxyRegistration {
	readonly username: string
	readonly password: string
	/** The last block this registration hit for the host, until release(). */
	blockFor(host: string): EgressBlock | undefined
	/** The proxy config error message for the host, until release(). Undefined when no error was recorded. */
	proxyErrorFor(host: string): string | undefined
	release(): void
}

export interface EgressProxy {
	readonly port: number
	/** Each browser context gets its own credentials, so the proxy knows which policy a request belongs to. */
	register(policy: EgressPolicy): EgressProxyRegistration
	stop(): Promise<void>
}

interface Registration {
	readonly username: string
	readonly password: string
	readonly policy: EgressPolicy
	/** CONNECT tunnels and plain HTTP responses that still use this policy. */
	readonly inFlight: Set<{ destroy(): void }>
	/** Aborted on release(), so dials still racing for a closed page stop at once. */
	readonly abort: AbortController
	/**
	 * Keyed by normalized host, with at most MAX_BLOCKS_PER_PAGE entries. When full, new hosts
	 * are ignored and known hosts still update. So the navigation's block, recorded first,
	 * is never pushed out by blocked subresources.
	 */
	readonly blocks: Map<string, EgressBlock>
	/** ProxyConfigError messages keyed by normalized host, with the same capacity limit as blocks. */
	readonly proxyErrors: Map<string, string>
}

export async function startEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxy> {
	const registrations = new Set<Registration>()
	const clientSockets = new Set<Duplex>()
	const upstreamSockets = new Set<net.Socket>()
	const stopController = new AbortController()
	let stopping = false
	let stopPromise: Promise<void> | undefined

	const server = http.createServer((request, response) => {
		void handleAbsoluteRequest(request, response).catch(() => {
			response.destroy()
		})
	})

	server.on("connection", (socket) => {
		clientSockets.add(socket)
		socket.once("close", () => clientSockets.delete(socket))
	})

	server.on("connect", (request, client, head) => {
		void handleConnect(request, client, head).catch(() => client.destroy())
	})

	// Browser WebSocket upgrades use CONNECT instead. Other upgrades are not forwarded.
	server.on("upgrade", (_request, client) => {
		client.end(socketResponse(403))
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject)
			resolve()
		})
	})
	const address = server.address()
	if (address === null || typeof address === "string") throw new Error("Egress proxy has no TCP port")

	function register(policy: EgressPolicy): EgressProxyRegistration {
		const registration: Registration = {
			username: randomBytes(12).toString("hex"),
			password: randomBytes(24).toString("hex"),
			policy: { ...policy },
			inFlight: new Set(),
			abort: new AbortController(),
			blocks: new Map(),
			proxyErrors: new Map(),
		}
		registrations.add(registration)
		return {
			username: registration.username,
			password: registration.password,
			blockFor(host) {
				return registration.blocks.get(normalizeHost(host))
			},
			proxyErrorFor(host) {
				return registration.proxyErrors.get(normalizeHost(host))
			},
			release() {
				registrations.delete(registration)
				registration.abort.abort()
				registration.blocks.clear()
				registration.proxyErrors.clear()
				// Traffic started before release would otherwise keep the policy alive.
				for (const stream of registration.inFlight) stream.destroy()
				registration.inFlight.clear()
			},
		}
	}

	function authenticate(header: string | string[] | undefined): Registration | undefined {
		const credentials = parseBasicCredentials(header)
		if (credentials === undefined) return undefined
		let found: Registration | undefined
		// Compare against every entry so the time does not show which one matched.
		for (const registration of registrations) {
			const usernameMatches = safeEqual(credentials.username, registration.username)
			const passwordMatches = safeEqual(credentials.password, registration.password)
			if (usernameMatches && passwordMatches) found = registration
		}
		return found
	}

	function recordBlock(registration: Registration, block: EgressBlock): void {
		// A dial that ends after release() must not keep data for a page that is gone.
		if (!registrations.has(registration)) return
		const host = normalizeHost(block.host)
		if (!registration.blocks.has(host) && registration.blocks.size >= MAX_BLOCKS_PER_PAGE) return
		registration.blocks.set(host, block)
	}

	function recordProxyError(registration: Registration, host: string, error: ProxyConfigError): void {
		if (!registrations.has(registration)) return
		const normalized = normalizeHost(host)
		if (!registration.proxyErrors.has(normalized) && registration.proxyErrors.size >= MAX_BLOCKS_PER_PAGE) return
		registration.proxyErrors.set(normalized, error.message)
	}

	/** Without the registration's signal, a released page's dials to blackholed addresses would wait for the OS connect timeout. */
	function dialOptions(registration: Registration): DialOptions {
		return {
			policy: registration.policy,
			signal: AbortSignal.any([stopController.signal, registration.abort.signal]),
			...options.dial,
		}
	}

	/**
	 * Tracks a dialed socket so stop() can close it. The dial is async, so the proxy may have
	 * stopped or the page's registration may have been released meanwhile. Then the socket is
	 * closed and false is returned.
	 */
	function adoptUpstream(socket: net.Socket, registration: Registration): boolean {
		upstreamSockets.add(socket)
		socket.once("close", () => upstreamSockets.delete(socket))
		if (stopping || !registrations.has(registration)) {
			socket.destroy()
			return false
		}
		return true
	}

	async function handleConnect(request: http.IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
		const registration = authenticate(request.headers["proxy-authorization"])
		if (registration === undefined) {
			client.end(socketResponse(407, `Proxy-Authenticate: ${CHALLENGE}\r\n`))
			return
		}
		const target = parseAuthority(request.url ?? "")
		if (target === undefined) {
			client.end(socketResponse(400))
			return
		}

		let dialed: DialResult
		try {
			// secure: true keeps an upstream proxy on CONNECT, so the browser gets a raw tunnel.
			dialed = await dial({ ...target, secure: true }, dialOptions(registration))
		} catch (error) {
			if (stopping) return
			// The page is gone, so a status would only be noise. adoptUpstream does the same.
			if (registration.abort.signal.aborted) {
				client.destroy()
				return
			}
			const proxyError = proxyConfigErrorOf(error)
			if (proxyError) recordProxyError(registration, target.host, proxyError)
			if (error instanceof EgressBlockedError) {
				recordBlock(registration, error.block)
				client.end(socketResponse(403))
			} else {
				client.end(socketResponse(502))
			}
			return
		}

		const upstream = dialed.socket
		if (!adoptUpstream(upstream, registration)) {
			client.destroy()
			return
		}
		upstream.once("error", () => client.destroy())
		client.once("error", () => upstream.destroy())
		client.once("close", () => upstream.destroy())
		upstream.once("close", () => client.destroy())
		registration.inFlight.add(client)
		client.once("close", () => registration.inFlight.delete(client))

		client.write(socketResponse(200))
		if (head.length > 0) upstream.write(head)
		client.pipe(upstream)
		upstream.pipe(client)
		// Upstream CONNECT sockets are paused by dial until their consumer is ready.
		upstream.resume()
	}

	async function handleAbsoluteRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
		const registration = authenticate(request.headers["proxy-authorization"])
		if (registration === undefined) {
			request.resume()
			response.writeHead(407, { "Proxy-Authenticate": CHALLENGE, Connection: "close" })
			response.end()
			return
		}

		const target = URL.parse(request.url ?? "")
		if (target?.protocol !== "http:") {
			request.resume()
			response.writeHead(400, { Connection: "close" })
			response.end()
			return
		}

		const { host, port } = hostPort(target)
		let dialed: DialResult
		try {
			dialed = await dial({ host, port, secure: false }, dialOptions(registration))
		} catch (error) {
			if (stopping) return
			request.resume()
			if (registration.abort.signal.aborted) {
				response.destroy()
				return
			}
			const proxyError = proxyConfigErrorOf(error)
			if (proxyError) recordProxyError(registration, host, proxyError)
			if (error instanceof EgressBlockedError) {
				recordBlock(registration, error.block)
				response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" })
				response.end(BLOCKED_BODY)
			} else {
				response.writeHead(502, { Connection: "close" })
				response.end()
			}
			return
		}

		const upstream = dialed.socket
		// Close without a status, like a released CONNECT tunnel. The page is gone, and a 407 would
		// only invite a retry with dead credentials.
		if (!adoptUpstream(upstream, registration)) {
			response.destroy()
			return
		}
		registration.inFlight.add(response)
		response.once("close", () => registration.inFlight.delete(response))

		const forwardTarget = requestTarget(target, dialed)
		const agent = pinnedAgent(upstream)
		const forwarded = http.request(
			{
				agent,
				method: request.method,
				hostname: host,
				port,
				path: forwardTarget.path,
				headers: {
					...withoutHopByHopHeaders(request.headers),
					// RFC 9112 3.2.2: for an absolute-form request, Host comes from the target URL.
					host: forwardTarget.host,
					...forwardTarget.proxyHeaders,
				},
			},
			(upstreamResponse) => {
				const headers = withoutHopByHopHeaders(upstreamResponse.headers)
				response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, headers)
				// pipe() does not forward source errors, and the client request does not emit
				// error once a response exists. Destroy the client response so it does not
				// hang half-open when the upstream body is cut short.
				upstreamResponse.once("aborted", () => response.destroy())
				upstreamResponse.once("error", () => response.destroy())
				upstreamResponse.pipe(response)
			},
		)
		forwarded.once("error", () => {
			agent.destroy()
			upstream.destroy()
			if (response.headersSent) response.destroy()
			else response.writeHead(502, { Connection: "close" }).end()
		})
		request.once("aborted", () => {
			agent.destroy()
			upstream.destroy()
			forwarded.destroy()
		})
		response.once("close", () => {
			agent.destroy()
			upstream.destroy()
		})
		request.pipe(forwarded)
		upstream.resume()
	}

	function stop(): Promise<void> {
		if (stopPromise !== undefined) return stopPromise
		stopping = true
		stopController.abort()
		registrations.clear()
		for (const socket of clientSockets) socket.destroy()
		for (const socket of upstreamSockets) socket.destroy()
		stopPromise = new Promise<void>((resolve, reject) => {
			server.close((error) => {
				if (error !== undefined && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
					reject(error)
				} else {
					resolve()
				}
			})
		})
		return stopPromise
	}

	return { port: address.port, register, stop }
}

function proxyConfigErrorOf(error: unknown): ProxyConfigError | undefined {
	if (error instanceof ProxyConfigError) return error
	if (error instanceof Error && error.cause instanceof ProxyConfigError) return error.cause
	return undefined
}

function parseBasicCredentials(
	header: string | string[] | undefined,
): { username: string; password: string } | undefined {
	if (typeof header !== "string") return undefined
	const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header)
	if (match === null) return undefined
	const decoded = Buffer.from(match[1], "base64").toString("utf8")
	const separator = decoded.indexOf(":")
	if (separator === -1) return undefined
	return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) }
}

function safeEqual(actual: string, expected: string): boolean {
	const actualBuffer = Buffer.from(actual)
	const expectedBuffer = Buffer.from(expected)
	return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer)
}

function parseAuthority(authority: string): { host: string; port: number } | undefined {
	const match = /^(?:\[([0-9A-Fa-f:.]+)\]|([^:]+)):(\d+)$/.exec(authority)
	if (match === null) return undefined
	const host = match[1] ?? match[2]
	const port = Number(match[3])
	if (host === undefined || host === "" || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined
	return { host, port }
}

const ERROR_REASONS: Record<number, string> = {
	400: "Bad Request",
	403: "Forbidden",
	407: "Proxy Authentication Required",
	502: "Bad Gateway",
}

function socketResponse(status: number, extraHeaders = ""): string {
	if (status === 200) return "HTTP/1.1 200 Connection Established\r\n\r\n"
	return `HTTP/1.1 ${status} ${ERROR_REASONS[status]}\r\n${extraHeaders}Connection: close\r\nContent-Length: 0\r\n\r\n`
}

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
])

function withoutHopByHopHeaders(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
	const connection = headers.connection
	const connectionValues = Array.isArray(connection) ? connection : connection === undefined ? [] : [connection]
	const connectionTokens = new Set(
		connectionValues.flatMap((value) => value.split(",").map((token: string) => token.trim().toLowerCase())),
	)
	return Object.fromEntries(
		Object.entries(headers).filter(([name]) => {
			const lower = name.toLowerCase()
			return !HOP_BY_HOP_HEADERS.has(lower) && !connectionTokens.has(lower)
		}),
	)
}
