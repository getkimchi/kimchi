import http from "node:http"
import type net from "node:net"
import { pipeline, type Transform } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import tls from "node:tls"
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib"
import { ProxyConfigError } from "../../../http/proxy-env.js"
import { computeRetryDelayMs, isRetryableStatus, parseRetryAfterHeader } from "../../../utils/http.js"
import { getVersion } from "../../../utils.js"
import { type DialOptions, type DialResult, dial } from "./dialer.js"
import { abortError, EgressBlockedError } from "./errors.js"
import type { EgressPolicy } from "./policy.js"
import { hostPort, pinnedAgent, requestTarget } from "./request-target.js"

export type HttpClientErrorKind = "timeout" | "cancelled" | "too_large" | "binary" | "redirect" | "dns" | "network"

export class HttpClientError extends Error {
	readonly kind: HttpClientErrorKind

	constructor(kind: HttpClientErrorKind, message: string, options?: { cause?: unknown }) {
		super(message, options)
		this.name = "HttpClientError"
		this.kind = kind
	}
}

export interface HttpGetOptions {
	policy: EgressPolicy
	timeoutMs: number
	maxBytes: number
	maxRetries: number
	signal?: AbortSignal
	headers?: Record<string, string>
	rejectContentType?: (contentType: string) => string | undefined
	retryDelayMs?: (attempt: number) => number
	dial?: Pick<DialOptions, "lookup" | "connect" | "proxyEnv">
	tls?: { ca?: string }
}

export interface HttpGetResult {
	statusCode: number
	statusText: string
	contentType: string
	body: string
	finalURL: string
}

interface AttemptSuccess {
	type: "success"
	result: HttpGetResult
}

interface AttemptRetry {
	type: "retry"
	retryAfterMs: number | null
}

/**
 * A GET on node:http over sockets from `dial()`. It does not use fetch with an undici
 * dispatcher, because Bun (the shipped binary) ignores the dispatcher, so a custom connector
 * never runs and the egress policy would not apply.
 */
export async function httpGet(url: string, options: HttpGetOptions): Promise<HttpGetResult> {
	const retryDelayMs = options.retryDelayMs ?? computeRetryDelayMs
	const maxRetries = Math.max(0, options.maxRetries)

	for (let attempt = 1; ; attempt++) {
		let outcome: AttemptSuccess | AttemptRetry
		try {
			outcome = await executeAttempt(url, options, attempt <= maxRetries)
		} catch (error) {
			if (
				error instanceof HttpClientError &&
				error.kind === "network" &&
				!(error.cause instanceof ProxyConfigError) &&
				attempt <= maxRetries
			) {
				await waitForRetry(retryDelayMs(attempt), options.signal)
				continue
			}
			throw error
		}

		if (outcome.type === "success") return outcome.result
		const delay = Math.max(retryDelayMs(attempt), outcome.retryAfterMs ?? 0)
		await waitForRetry(delay, options.signal)
	}
}

async function executeAttempt(
	url: string,
	options: HttpGetOptions,
	canRetryStatus: boolean,
): Promise<AttemptSuccess | AttemptRetry> {
	const controller = new AbortController()
	let timedOut = false
	const onAbort = () => controller.abort()
	options.signal?.addEventListener("abort", onAbort, { once: true })
	if (options.signal?.aborted) onAbort()
	const timer = setTimeout(() => {
		timedOut = true
		controller.abort()
	}, options.timeoutMs)

	try {
		const { response, finalURL } = await fetchFollowingRedirects(url, options, controller.signal)
		if (isRetryableStatus(response.statusCode ?? 0) && canRetryStatus) {
			const retryAfterMs = parseRetryAfterHeader(header(response.headers["retry-after"]))
			response.destroy()
			return { type: "retry", retryAfterMs }
		}
		const result = await readResponse(response, finalURL, options)
		return { type: "success", result }
	} catch (error) {
		throw mapAttemptError(error, options, timedOut)
	} finally {
		clearTimeout(timer)
		options.signal?.removeEventListener("abort", onAbort)
	}
}

async function fetchFollowingRedirects(
	url: string,
	options: HttpGetOptions,
	signal: AbortSignal,
): Promise<{ response: http.IncomingMessage; finalURL: URL }> {
	let currentURL: URL
	try {
		currentURL = new URL(url)
	} catch (error) {
		throw new HttpClientError("redirect", `Invalid URL: ${url}`, { cause: error })
	}
	assertHTTP(currentURL)
	let headers = { ...options.headers }

	for (let redirects = 0; ; ) {
		const response = await requestOnce(currentURL, options, headers, signal, redirects > 0)
		const location = response.headers.location
		if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0) || location === undefined) {
			return { response, finalURL: currentURL }
		}

		response.destroy()
		if (redirects === 10) throw new HttpClientError("redirect", "Too many redirects")
		let nextURL: URL
		try {
			nextURL = new URL(location, currentURL)
		} catch (error) {
			throw new HttpClientError("redirect", `Invalid redirect URL: ${location}`, { cause: error })
		}
		assertHTTP(nextURL)
		if (nextURL.origin !== currentURL.origin) {
			headers = Object.fromEntries(
				Object.entries(headers).filter(([name]) => {
					const lower = name.toLowerCase()
					return lower !== "authorization" && lower !== "cookie"
				}),
			)
		}
		currentURL = nextURL
		redirects += 1
	}
}

async function requestOnce(
	url: URL,
	options: HttpGetOptions,
	headers: Record<string, string>,
	signal: AbortSignal,
	redirect: boolean,
): Promise<http.IncomingMessage> {
	const secure = url.protocol === "https:"
	const { host, port } = hostPort(url)
	let dialed: DialResult
	try {
		dialed = await dial({ host, port, secure }, { policy: options.policy, signal, ...options.dial })
	} catch (error) {
		if (redirect && error instanceof EgressBlockedError) {
			throw new EgressBlockedError(error.block, { redirectURL: url.href })
		}
		throw error
	}

	const rawSocket = dialed.socket
	let socket: net.Socket = rawSocket
	try {
		if (secure) socket = await wrapTLS(rawSocket, host, options, signal)
	} catch (error) {
		rawSocket.destroy()
		throw error
	}

	const target = requestTarget(url, dialed)
	return await new Promise<http.IncomingMessage>((resolve, reject) => {
		const agent = pinnedAgent(socket)
		const onError = (error: unknown) => {
			agent.destroy()
			socket.destroy()
			reject(error)
		}
		let request: http.ClientRequest
		try {
			request = http.request({
				method: "GET",
				hostname: host,
				port,
				path: target.path,
				headers: requestHeaders(target.host, headers, target.proxyHeaders),
				// The Agent's default port is 80 for every scheme, so Node would add ":443" to Host.
				setHost: false,
				agent,
				signal,
			})
		} catch (error) {
			onError(error)
			return
		}
		request.once("response", (response) => {
			request.off("error", onError)
			resolve(response)
		})
		request.once("error", onError)
		request.end()
		// Direct sockets are already flowing; upstream CONNECT sockets remain paused until this point.
		socket.resume()
	})
}

function requestHeaders(
	host: string,
	callerHeaders: Record<string, string>,
	proxyHeaders: Record<string, string>,
): Record<string, string> {
	const result: Record<string, string> = { Host: host }
	for (const [name, value] of Object.entries(callerHeaders)) {
		const lower = name.toLowerCase()
		if (lower === "host" || lower === "proxy-authorization") continue
		result[name] = value
	}
	// Some sites (Wikimedia) refuse requests without a User-Agent.
	if (!Object.keys(result).some((name) => name.toLowerCase() === "user-agent")) {
		result["User-Agent"] = `kimchi/${getVersion()}`
	}
	return { ...result, ...proxyHeaders }
}

async function wrapTLS(
	rawSocket: net.Socket,
	host: string,
	options: HttpGetOptions,
	signal: AbortSignal,
): Promise<tls.TLSSocket> {
	const socket = tls.connect({
		socket: rawSocket,
		servername: host,
		ca: options.tls?.ca,
		ALPNProtocols: ["http/1.1"],
	})

	await new Promise<void>((resolve, reject) => {
		const cleanup = () => {
			socket.off("secureConnect", onSecureConnect)
			socket.off("error", onError)
			socket.off("close", onClose)
			signal.removeEventListener("abort", onAbort)
		}
		const fail = (error: Error) => {
			cleanup()
			socket.destroy()
			reject(error)
		}
		const onSecureConnect = () => {
			cleanup()
			resolve()
		}
		const onError = (error: Error) => fail(error)
		const onClose = () => fail(new Error("TLS socket closed before the handshake completed"))
		const onAbort = () => fail(abortError())
		socket.once("secureConnect", onSecureConnect)
		socket.once("error", onError)
		socket.once("close", onClose)
		signal.addEventListener("abort", onAbort, { once: true })
		if (signal.aborted) {
			onAbort()
			return
		}
		// A CONNECT tunnel is paused until its consumer installs handlers.
		rawSocket.resume()
	})
	return socket
}

async function readResponse(
	response: http.IncomingMessage,
	finalURL: URL,
	options: HttpGetOptions,
): Promise<HttpGetResult> {
	const contentType = header(response.headers["content-type"]) ?? ""
	const result = {
		statusCode: response.statusCode ?? 0,
		statusText: response.statusMessage ?? "",
		contentType,
		finalURL: finalURL.href,
	}
	try {
		if (result.statusCode >= 400) return { ...result, body: "" }

		const rejected = options.rejectContentType?.(contentType)
		if (rejected !== undefined) throw new HttpClientError("binary", rejected)

		const contentLength = Number(header(response.headers["content-length"]))
		if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
			throw new HttpClientError("too_large", `Response exceeds ${options.maxBytes} bytes`)
		}

		const stream = decodedStream(response)

		const chunks: Buffer[] = []
		let decodedBytes = 0
		for await (const chunk of stream) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
			decodedBytes += buffer.byteLength
			if (decodedBytes > options.maxBytes) {
				throw new HttpClientError("too_large", `Response exceeds ${options.maxBytes} bytes`)
			}
			chunks.push(buffer)
		}
		return { ...result, body: decodeBody(Buffer.concat(chunks), contentType) }
	} finally {
		response.destroy()
	}
}

const DECODERS: Record<string, (() => Transform) | undefined> = {
	gzip: createGunzip,
	deflate: createInflate,
	br: createBrotliDecompress,
}

function decodedStream(response: http.IncomingMessage): NodeJS.ReadableStream {
	const encoding = (header(response.headers["content-encoding"]) ?? "").toLowerCase().trim()
	const createDecoder = DECODERS[encoding]
	if (createDecoder === undefined) return response
	const decoder = createDecoder()
	// pipeline() destroys the decoder when the response fails or is destroyed on timeout or cancel,
	// so the read loop ends. Plain pipe() would leave it waiting forever.
	// The error reaches the read loop through the decoder, so the callback has nothing to do.
	pipeline(response, decoder, () => {})
	return decoder
}

function decodeBody(body: Buffer, contentType: string): string {
	const match = /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
	const charset = match?.[1] ?? match?.[2] ?? "utf-8"
	try {
		return new TextDecoder(charset).decode(body)
	} catch {
		return new TextDecoder("utf-8").decode(body)
	}
}

function mapAttemptError(error: unknown, options: HttpGetOptions, timedOut: boolean): unknown {
	if (error instanceof EgressBlockedError || error instanceof HttpClientError) return error
	if (options.signal?.aborted) return new HttpClientError("cancelled", "Request cancelled", { cause: error })
	if (timedOut)
		return new HttpClientError("timeout", `Request timed out after ${options.timeoutMs} ms`, { cause: error })
	const kind = isDNSError(error) ? "dns" : "network"
	const message = error instanceof Error ? error.message : String(error)
	return new HttpClientError(kind, message, { cause: error })
}

function isDNSError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) return false
	const code = error.code
	return code === "ENOTFOUND" || (typeof code === "string" && code.startsWith("EAI_"))
}

function header(value: string | string[] | undefined): string | null {
	if (Array.isArray(value)) return value.join(", ")
	return value ?? null
}

function assertHTTP(url: URL): void {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new HttpClientError("redirect", `Unsupported URL scheme: ${url.protocol}`)
	}
}

async function waitForRetry(ms: number, signal: AbortSignal | undefined): Promise<void> {
	try {
		await delay(ms, undefined, { signal })
	} catch (error) {
		throw new HttpClientError("cancelled", "Request cancelled", { cause: error })
	}
}
