import { randomBytes } from "node:crypto"
import type http from "node:http"
import net from "node:net"
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ProxyConfigError, type ProxyEnv } from "../../../http/proxy-env.js"
import { getVersion } from "../../../utils.js"
import { rejectionOf } from "./__fixtures__/promises.js"
import {
	type CountingServer,
	type FakeUpstreamProxy,
	listenOnLoopback,
	proxyUrl,
	startCountingServer,
	startFakeUpstreamProxy,
} from "./__fixtures__/servers.js"
import { createTestNetwork, type TestNetwork } from "./__fixtures__/test-network.js"
import { TEST_TLS_CERT, TEST_TLS_KEY } from "./__fixtures__/tls.js"
import { EgressBlockedError } from "./errors.js"
import { HttpClientError, type HttpGetOptions, httpGet } from "./http-client.js"
import type { EgressPolicy } from "./policy.js"

const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }
const PUBLIC_ADDRESS = "93.184.215.14"

let network: TestNetwork
let publicServer: CountingServer
let internalServer: CountingServer
let publicHandler: http.RequestListener
let closers: Array<() => Promise<void>>

beforeEach(async () => {
	network = createTestNetwork()
	publicHandler = (_request, response) => response.end("ok")
	publicServer = await startCountingServer((request, response) => publicHandler(request, response))
	internalServer = await startCountingServer()
	closers = [internalServer.close, publicServer.close]
	network.setRecords("public.test", [PUBLIC_ADDRESS])
	network.route(PUBLIC_ADDRESS, 80, publicServer.port)
})

afterEach(async () => {
	for (const close of closers.reverse()) await close()
})

it("fetches a public page: status, body, content type and final URL", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
		response.end("hello")
	}

	const result = await httpGet("http://public.test/welcome", options())

	expect(result).toEqual({
		statusCode: 200,
		statusText: "OK",
		contentType: "text/plain; charset=utf-8",
		body: "hello",
		finalURL: "http://public.test/welcome",
	})
	expect(publicServer.requests).toEqual(["GET /welcome"])
})

it("blocks a 302 to an internal literal IP; the internal server receives no request", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(302, { Location: `http://127.0.0.1:${internalServer.port}/private` })
		response.end()
	}

	const error = await rejectionOf(httpGet("http://public.test/", options()))

	expect(error).toBeInstanceOf(EgressBlockedError)
	expect((error as EgressBlockedError).redirectURL).toBe(`http://127.0.0.1:${internalServer.port}/private`)
	expect(internalServer.connections).toBe(0)
})

it("blocks a 302 to a name that resolves inward; the internal server receives no request", async () => {
	const redirectURL = `http://internal.test:${internalServer.port}/private`
	network.setRecords("internal.test", ["127.0.0.1"])
	publicHandler = (_request, response) => {
		response.writeHead(302, { Location: redirectURL })
		response.end()
	}

	const error = await rejectionOf(httpGet("http://public.test/", options()))

	expect(error).toBeInstanceOf(EgressBlockedError)
	expect((error as EgressBlockedError).redirectURL).toBe(redirectURL)
	expect(internalServer.connections).toBe(0)
})

it("DNS rebinding: connects to the checked address and never reaches the internal server", async () => {
	network.setRecords("rebind.test", (call) => [call === 1 ? PUBLIC_ADDRESS : "127.0.0.1"])
	publicHandler = (_request, response) => {
		response.writeHead(302, { Location: `http://127.0.0.1:${internalServer.port}/` })
		response.end()
	}

	const error = await rejectionOf(httpGet("http://rebind.test/", options()))

	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.connectCalls[0]?.host).toBe(PUBLIC_ADDRESS)
	expect(internalServer.connections).toBe(0)
})

it("resolves relative and protocol-relative Location headers and blocks the inward one", async () => {
	const redirectURL = `http://127.0.0.1:${internalServer.port}/`
	publicHandler = (request, response) => {
		response.writeHead(302, { Location: request.url === "/start" ? "/next" : redirectURL })
		response.end()
	}

	const error = await rejectionOf(httpGet("http://public.test/start", options()))

	expect(error).toBeInstanceOf(EgressBlockedError)
	expect((error as EgressBlockedError).redirectURL).toBe(redirectURL)
	expect(publicServer.requests).toEqual(["GET /start", "GET /next"])
	expect(internalServer.connections).toBe(0)
})

it("dials and checks again on every hop", async () => {
	publicHandler = (request, response) => {
		if (request.url === "/one") {
			response.writeHead(302, { Location: "/two" })
			response.end()
			return
		}
		response.end("done")
	}

	const result = await httpGet("http://public.test/one", options())

	expect(result.body).toBe("done")
	expect(publicServer.requests).toEqual(["GET /one", "GET /two"])
	expect(network.connectCalls).toHaveLength(2)
	expect(network.lookupCalls).toEqual(["public.test", "public.test"])
})

it("stops after 10 redirects", async () => {
	let next = 0
	publicHandler = (_request, response) => {
		response.writeHead(302, { Location: `/redirect-${next++}` })
		response.end()
	}

	const error = await rejectionOf(httpGet("http://public.test/start", options()))

	expect(error).toBeInstanceOf(HttpClientError)
	expect((error as HttpClientError).kind).toBe("redirect")
	expect(publicServer.requests).toHaveLength(11)
	expect(network.connectCalls).toHaveLength(11)
}, 20_000)

it("rejects a redirect to a non-http scheme", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(302, { Location: "ftp://public.test/file" })
		response.end()
	}

	const error = await rejectionOf(httpGet("http://public.test/", options()))

	expect(error).toBeInstanceOf(HttpClientError)
	expect((error as HttpClientError).kind).toBe("redirect")
	expect(network.connectCalls).toHaveLength(1)
})

it("an http to https hop uses TLS with the hop's server name", async () => {
	const tlsServer = await startCountingServer((_request, response) => response.end("secure"), { tls: true })
	closers.push(tlsServer.close)
	network.route(PUBLIC_ADDRESS, 443, tlsServer.port)
	publicHandler = (_request, response) => {
		response.writeHead(302, { Location: "https://public.test/secure" })
		response.end()
	}

	const result = await httpGet("http://public.test/", options({ tls: { ca: TEST_TLS_CERT } }))

	expect(result.body).toBe("secure")
	expect(result.finalURL).toBe("https://public.test/secure")
	expect(tlsServer.servernames).toEqual(["public.test"])
})

it.each([
	["IPv4", PUBLIC_ADDRESS, PUBLIC_ADDRESS],
	["IPv6", "[2001:4860:4860::8888]", "2001:4860:4860::8888"],
])("fetches https from a public %s literal: no SNI, certificate checked against the IP", async (_family, urlHost, address) => {
	const tlsServer = await startCountingServer((_request, response) => response.end("secure"), { tls: true })
	closers.push(tlsServer.close)
	network.route(address, 443, tlsServer.port)

	const result = await httpGet(`https://${urlHost}/`, options({ tls: { ca: TEST_TLS_CERT } }))

	expect(result.body).toBe("secure")
	expect(tlsServer.servernames).toEqual([false])
})

it("rejects an https IP literal whose certificate does not name that IP", async () => {
	const tlsServer = await startCountingServer((_request, response) => response.end("secure"), { tls: true })
	closers.push(tlsServer.close)
	network.route("93.184.215.15", 443, tlsServer.port)

	const error = await rejectionOf(httpGet("https://93.184.215.15/", options({ tls: { ca: TEST_TLS_CERT } })))

	expect(String(error)).toMatch(/IP: 93\.184\.215\.15 is not in the cert's list/)
	expect(tlsServer.requests).toEqual([])
})

it("rejects an https to http hop without dialing or connecting to the cleartext sink", async () => {
	const tlsServer = await startCountingServer(
		(_request, response) => {
			response.writeHead(302, { Location: "http://public.test/plain" })
			response.end()
		},
		{ tls: true },
	)
	closers.push(tlsServer.close)
	network.route(PUBLIC_ADDRESS, 443, tlsServer.port)

	const error = await expectHttpError(
		httpGet("https://public.test/secure", options({ tls: { ca: TEST_TLS_CERT } })),
		"redirect",
	)

	expect(error.message).toContain("Refusing HTTPS to HTTP redirect")
	expect(tlsServer.requests).toEqual(["GET /secure"])
	expect(publicServer.requests).toEqual([])
	expect(publicServer.connections).toBe(0)
	expect(network.connectCalls).toEqual([{ host: PUBLIC_ADDRESS, port: 443 }])
})

it("rejects an http to https to http chain before the final hop and retains allowed upgrade behavior", async () => {
	const cleartextSink = await startCountingServer()
	closers.push(cleartextSink.close)
	network.route(PUBLIC_ADDRESS, 8080, cleartextSink.port)
	const tlsServer = await startCountingServer(
		(_request, response) => {
			response.writeHead(302, { Location: "http://public.test:8080/plain" })
			response.end()
		},
		{ tls: true },
	)
	closers.push(tlsServer.close)
	network.route(PUBLIC_ADDRESS, 443, tlsServer.port)
	publicHandler = (_request, response) => {
		response.writeHead(302, { Location: "https://public.test/secure" })
		response.end()
	}

	const error = await expectHttpError(
		httpGet("http://public.test/start", options({ tls: { ca: TEST_TLS_CERT } })),
		"redirect",
	)

	expect(error.message).toContain("Refusing HTTPS to HTTP redirect")
	expect(publicServer.requests).toEqual(["GET /start"])
	expect(publicServer.connections).toBe(1)
	expect(tlsServer.requests).toEqual(["GET /secure"])
	expect(cleartextSink.requests).toEqual([])
	expect(cleartextSink.connections).toBe(0)
	expect(network.connectCalls).toEqual([
		{ host: PUBLIC_ADDRESS, port: 80 },
		{ host: PUBLIC_ADDRESS, port: 443 },
	])
})

it("drops Authorization and Cookie on a cross-origin hop", async () => {
	network.setRecords("other.test", [PUBLIC_ADDRESS])
	let received: http.IncomingHttpHeaders | undefined
	publicHandler = (request, response) => {
		if (request.url === "/") {
			response.writeHead(302, { Location: "http://other.test/next" })
			response.end()
			return
		}
		received = request.headers
		response.end("done")
	}

	await httpGet(
		"http://public.test/",
		options({ headers: { Authorization: "Bearer secret", Cookie: "session=secret" } }),
	)

	expect(received?.authorization).toBeUndefined()
	expect(received?.cookie).toBeUndefined()
})

it("keeps Authorization and Cookie on a same-origin hop", async () => {
	let received: http.IncomingHttpHeaders | undefined
	publicHandler = (request, response) => {
		if (request.url === "/") {
			response.writeHead(302, { Location: "/next" })
			response.end()
			return
		}
		received = request.headers
		response.end("done")
	}

	await httpGet(
		"http://public.test/",
		options({ headers: { Authorization: "Bearer secret", Cookie: "session=secret" } }),
	)

	expect(received?.authorization).toBe("Bearer secret")
	expect(received?.cookie).toBe("session=secret")
})

it.each(["gzip", "deflate", "br"])("decodes a %s body", async (encoding) => {
	const compressors = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync }
	publicHandler = (_request, response) => {
		response.writeHead(200, { "Content-Encoding": encoding, "Content-Type": "text/plain" })
		response.end(compressors[encoding as keyof typeof compressors](Buffer.from("compressed text")))
	}

	const result = await httpGet("http://public.test/", options())

	expect(result.body).toBe("compressed text")
})

it("decodes a non-UTF-8 charset from Content-Type", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(200, { "Content-Type": "text/plain; charset=windows-1251" })
		response.end(Buffer.from([0xcf, 0xf0, 0xe8]))
	}

	const result = await httpGet("http://public.test/", options())

	expect(result.body).toBe("При")
})

it("falls back to UTF-8 for an unknown charset", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(200, { "Content-Type": "text/plain; charset=not-a-charset" })
		response.end(Buffer.from("Привет", "utf8"))
	}

	const result = await httpGet("http://public.test/", options())

	expect(result.body).toBe("Привет")
})

it("enforces the size limit while streaming without Content-Length", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(200, { "Content-Type": "text/plain" })
		response.end("123456")
	}

	await expectHttpError(httpGet("http://public.test/", options({ maxBytes: 5 })), "too_large")
})

it("rejects early when Content-Length exceeds the limit", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "6" })
		response.flushHeaders()
		// Deliberately leave the body unwritten.
	}

	await expectHttpError(httpGet("http://public.test/", options({ maxBytes: 5 })), "too_large")
})

it("enforces the size limit on decoded bytes, not compressed bytes", async () => {
	const body = Buffer.alloc(6 * 1024 * 1024)
	let seed = 1
	for (let index = 0; index < 48 * 1024; index += 4) {
		seed = (seed * 1_664_525 + 1_013_904_223) >>> 0
		body.writeUInt32LE(seed, index)
	}
	const compressed = gzipSync(body)
	expect(compressed.length).toBeLessThan(60 * 1024)
	expect(compressed.length).toBeGreaterThan(45 * 1024)
	publicHandler = (_request, response) => {
		response.writeHead(200, { "Content-Encoding": "gzip", "Content-Type": "text/plain" })
		response.end(compressed)
	}

	await expectHttpError(httpGet("http://public.test/", options({ maxBytes: 5 * 1024 * 1024 })), "too_large")
})

it("times out", async () => {
	publicHandler = () => {
		// Deliberately never respond.
	}

	await expectHttpError(httpGet("http://public.test/", options({ timeoutMs: 250, maxRetries: 3 })), "timeout")
	expect(publicServer.requests).toHaveLength(1)
})

it("abort cancels the request", async () => {
	const controller = new AbortController()
	publicHandler = () => {
		controller.abort()
		// Deliberately never respond.
	}

	await expectHttpError(
		httpGet("http://public.test/", options({ signal: controller.signal, maxRetries: 3 })),
		"cancelled",
	)
	expect(publicServer.requests).toHaveLength(1)
})

it("retries on 503 and then succeeds", async () => {
	let attempts = 0
	publicHandler = (_request, response) => {
		attempts += 1
		if (attempts === 1) {
			response.writeHead(503)
			response.end("unavailable")
			return
		}
		response.end("recovered")
	}

	const result = await httpGet("http://public.test/", options({ maxRetries: 1 }))

	expect(result.statusCode).toBe(200)
	expect(result.body).toBe("recovered")
	expect(publicServer.requests).toHaveLength(2)
	expect(network.connectCalls).toHaveLength(2)
})

it("does not retry on 404", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(404)
		response.end("missing")
	}

	const result = await httpGet("http://public.test/", options({ maxRetries: 3 }))

	expect(result.statusCode).toBe(404)
	expect(result.body).toBe("")
	expect(publicServer.requests).toHaveLength(1)
})

it("returns a binary error response without invoking rejectContentType or reading its body", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(404, "Not Found", { "Content-Type": "image/png", "Content-Length": "100" })
		response.flushHeaders()
		// Deliberately leave the error body unwritten.
	}
	const rejectContentType = vi.fn().mockReturnValue("images are binary")

	const result = await httpGet("http://public.test/missing", options({ rejectContentType }))

	expect(result).toEqual({
		statusCode: 404,
		statusText: "Not Found",
		contentType: "image/png",
		body: "",
		finalURL: "http://public.test/missing",
	})
	expect(rejectContentType).not.toHaveBeenCalled()
})

it("returns an oversized error response without enforcing the size limit", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(404, "Not Found", { "Content-Type": "text/plain", "Content-Length": "6" })
		response.flushHeaders()
		// Deliberately leave the error body unwritten.
	}

	const result = await httpGet("http://public.test/missing", options({ maxBytes: 5 }))

	expect(result).toEqual({
		statusCode: 404,
		statusText: "Not Found",
		contentType: "text/plain",
		body: "",
		finalURL: "http://public.test/missing",
	})
})

it("does not retry a blocked request", async () => {
	const error = await rejectionOf(httpGet(`http://127.0.0.1:${internalServer.port}/`, options({ maxRetries: 3 })))

	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.connectCalls).toHaveLength(0)
	expect(internalServer.connections).toBe(0)
})

it("honors Retry-After", async () => {
	let attempts = 0
	publicHandler = (_request, response) => {
		attempts += 1
		if (attempts === 1) {
			response.writeHead(503, { "Retry-After": "1" })
			response.end()
			return
		}
		response.end("recovered")
	}
	const started = Date.now()

	const result = await httpGet("http://public.test/", options({ maxRetries: 1 }))

	expect(result.body).toBe("recovered")
	expect(Date.now() - started).toBeGreaterThanOrEqual(900)
	expect(publicServer.requests).toHaveLength(2)
})

it("rejects a binary content type before reading the body", async () => {
	publicHandler = (_request, response) => {
		response.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": "100" })
		response.flushHeaders()
		// Deliberately leave the body unwritten.
	}

	const error = await expectHttpError(
		httpGet(
			"http://public.test/",
			options({
				rejectContentType: (contentType) => (contentType === "application/pdf" ? "PDF is binary" : undefined),
			}),
		),
		"binary",
	)
	expect(error.message).toBe("PDF is binary")
})

it("maps a DNS failure and does not retry", async () => {
	const error = await expectHttpError(httpGet("http://unknown.test/", options({ maxRetries: 3 })), "dns")

	expect(error.cause).toMatchObject({ code: "ENOTFOUND" })
	expect(network.lookupCalls).toEqual(["unknown.test"])
	expect(network.connectCalls).toHaveLength(0)
})

describe("temporary DNS failure (EAI_AGAIN)", () => {
	function lookupFailingTimes(failures: number) {
		let calls = 0
		return {
			get calls() {
				return calls
			},
			lookup: async (hostname: string) => {
				calls += 1
				if (calls <= failures) {
					throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: "EAI_AGAIN" })
				}
				return network.lookup(hostname)
			},
		}
	}

	it("retries and then succeeds", async () => {
		const resolver = lookupFailingTimes(1)

		const result = await httpGet(
			"http://public.test/",
			options({ maxRetries: 1, dial: { lookup: resolver.lookup, connect: network.connect, proxyEnv: {} } }),
		)

		expect(result.body).toBe("ok")
		expect(resolver.calls).toBe(2)
		expect(publicServer.requests).toHaveLength(1)
	})

	it("uses the whole retry budget, then reports a DNS error", async () => {
		const resolver = lookupFailingTimes(Number.POSITIVE_INFINITY)

		const error = await expectHttpError(
			httpGet(
				"http://public.test/",
				options({ maxRetries: 4, dial: { lookup: resolver.lookup, connect: network.connect, proxyEnv: {} } }),
			),
			"dns",
		)

		expect(error.cause).toMatchObject({ code: "EAI_AGAIN" })
		expect(resolver.calls).toBe(5)
		expect(network.connectCalls).toHaveLength(0)
	})

	it("does not retry when there is no retry budget", async () => {
		const resolver = lookupFailingTimes(Number.POSITIVE_INFINITY)

		await expectHttpError(
			httpGet(
				"http://public.test/",
				options({ maxRetries: 0, dial: { lookup: resolver.lookup, connect: network.connect, proxyEnv: {} } }),
			),
			"dns",
		)

		expect(resolver.calls).toBe(1)
	})

	it("stops retrying when the caller cancels during the retry wait", async () => {
		const resolver = lookupFailingTimes(Number.POSITIVE_INFINITY)
		const controller = new AbortController()

		const error = await expectHttpError(
			httpGet(
				"http://public.test/",
				options({
					maxRetries: 4,
					signal: controller.signal,
					retryDelayMs: () => {
						controller.abort()
						return 10_000
					},
					dial: { lookup: resolver.lookup, connect: network.connect, proxyEnv: {} },
				}),
			),
			"cancelled",
		)

		expect(error.kind).toBe("cancelled")
		expect(resolver.calls).toBe(1)
	})
})

it("retries a network error and then succeeds", async () => {
	let attempts = 0
	publicHandler = (request, response) => {
		attempts += 1
		if (attempts === 1) {
			request.socket.destroy()
			return
		}
		response.end("recovered")
	}

	const result = await httpGet("http://public.test/", options({ maxRetries: 1 }))

	expect(result.body).toBe("recovered")
	expect(publicServer.requests).toHaveLength(2)
	expect(network.connectCalls).toHaveLength(2)
})

describe("upstream proxy", () => {
	let proxy: FakeUpstreamProxy

	beforeEach(async () => {
		proxy = await startFakeUpstreamProxy()
		closers.push(proxy.close)
		proxy.route("public.test", internalServer.port)
		proxy.route(PUBLIC_ADDRESS, publicServer.port)
	})

	function viaProxy(proxyEnv: ProxyEnv, overrides: Partial<HttpGetOptions> = {}): HttpGetOptions {
		return options({ dial: { lookup: network.lookup, connect: network.connect, proxyEnv }, ...overrides })
	}

	it("tunnels plain http with numeric CONNECT and preserves Host and proxy credential boundaries", async () => {
		let received: http.IncomingHttpHeaders | undefined
		publicHandler = (request, response) => {
			received = request.headers
			response.writeHead(request.headers.host === "public.test" ? 200 : 404)
			response.end(request.headers.host === "public.test" ? "ok" : "wrong host")
		}

		const result = await httpGet(
			"http://public.test/proxied?x=1",
			viaProxy({ httpProxy: `http://user:pass@127.0.0.1:${proxy.port}` }),
		)

		expect(result.body).toBe("ok")
		expect(received?.host).toBe("public.test")
		expect(received?.["user-agent"]).toBe(`kimchi/${getVersion()}`)
		expect(proxy.connects).toEqual(["93.184.215.14:80"])
		expect(proxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
		expect(proxy.forwards).toEqual([])
		expect(publicServer.requests).toEqual(["GET /proxied?x=1"])
		expect(internalServer.connections).toBe(0)
		expect(internalServer.requests).toEqual([])
		expect(received?.["proxy-authorization"]).toBeUndefined()
	})

	it("tunnels a native IPv6 target with a bracketed CONNECT authority and original Host", async () => {
		let receivedHost: string | undefined
		publicHandler = (request, response) => {
			receivedHost = request.headers.host
			response.writeHead(receivedHost === "public.test" ? 200 : 404)
			response.end(receivedHost === "public.test" ? "ok" : "wrong host")
		}
		network.setRecords("public.test", ["2606:4700:0:0:0:0:0:1111"])
		proxy.route("[2606:4700::1111]", publicServer.port)

		const result = await httpGet("http://public.test/native-v6?x=1", viaProxy({ httpProxy: proxyUrl(proxy.port) }))

		expect(result.body).toBe("ok")
		expect(receivedHost).toBe("public.test")
		expect(proxy.connects).toEqual(["[2606:4700::1111]:80"])
		expect(proxy.forwards).toEqual([])
		expect(publicServer.requests).toEqual(["GET /native-v6?x=1"])
		expect(internalServer.connections).toBe(0)
		expect(internalServer.requests).toEqual([])
	})

	it.each([
		"http",
		"https",
	])("fails closed for %s when local DNS fails without contacting either server", async (scheme) => {
		proxy.route("corp.test", internalServer.port)

		const error = await expectHttpError(
			httpGet(
				`${scheme}://corp.test/`,
				viaProxy({ httpProxy: proxyUrl(proxy.port), httpsProxy: proxyUrl(proxy.port) }, { maxRetries: 2 }),
			),
			"dns",
		)

		expect(error.cause).toMatchObject({ code: "ENOTFOUND" })
		expect(proxy.connections).toBe(0)
		expect(proxy.forwards).toEqual([])
		expect(proxy.connects).toEqual([])
		expect(publicServer.connections).toBe(0)
		expect(internalServer.connections).toBe(0)
	})

	it("reports no unchecked host when local DNS answered", async () => {
		const result = await httpGet("http://public.test/", viaProxy({ httpProxy: proxyUrl(proxy.port) }))

		expect(result.uncheckedHosts).toBeUndefined()
	})

	it("fails closed on a redirect hop whose local DNS fails", async () => {
		proxy.route("corp.test", internalServer.port)
		publicHandler = (_request, response) => {
			response.writeHead(302, { Location: "http://corp.test/a" })
			response.end()
		}

		await expectHttpError(httpGet("http://public.test/", viaProxy({ httpProxy: proxyUrl(proxy.port) })), "dns")

		expect(proxy.connects).toEqual([`${PUBLIC_ADDRESS}:80`])
		expect(proxy.forwards).toEqual([])
		expect(publicServer.requests).toEqual(["GET /"])
		expect(internalServer.connections).toBe(0)
	})

	it("fails closed on a refused plain HTTP CONNECT without a hostname or absolute-form retry", async () => {
		proxy.respondWith(403)
		proxy.route("public.test", internalServer.port)

		const error = await expectHttpError(
			httpGet("http://public.test/no-fallback", viaProxy({ httpProxy: proxyUrl(proxy.port) })),
			"network",
		)

		expect(error.message).toContain("Upstream proxy refused CONNECT to 93.184.215.14:80: HTTP/1.1 403 Error")
		expect(proxy.connects).toEqual([`${PUBLIC_ADDRESS}:80`])
		expect(proxy.forwards).toEqual([])
		expect(publicServer.connections).toBe(0)
		expect(internalServer.connections).toBe(0)
		expect(internalServer.requests).toEqual([])
	})

	it("keeps a non-default port in numeric CONNECT and the origin Host", async () => {
		let receivedHost: string | undefined
		publicHandler = (request, response) => {
			receivedHost = request.headers.host
			response.writeHead(receivedHost === "public.test:8080" ? 200 : 404)
			response.end(receivedHost === "public.test:8080" ? "ok" : "wrong host")
		}

		const result = await httpGet("http://public.test:8080/p", viaProxy({ httpProxy: proxyUrl(proxy.port) }))

		expect(result.body).toBe("ok")
		expect(receivedHost).toBe("public.test:8080")
		expect(proxy.connects).toEqual(["93.184.215.14:8080"])
		expect(proxy.authHeaders).toEqual([""])
		expect(proxy.forwards).toEqual([])
	})

	it("uses CONNECT for https and sends Proxy-Authorization only to the proxy", async () => {
		let received: http.IncomingHttpHeaders | undefined
		const tlsServer = await startCountingServer(
			(request, response) => {
				received = request.headers
				response.end("secure")
			},
			{ tls: true },
		)
		closers.push(tlsServer.close)
		proxy.route(PUBLIC_ADDRESS, tlsServer.port)

		const result = await httpGet(
			"https://public.test/secure",
			viaProxy({ httpsProxy: `http://user:pass@127.0.0.1:${proxy.port}` }, { tls: { ca: TEST_TLS_CERT } }),
		)

		expect(result.body).toBe("secure")
		expect(proxy.connects).toEqual([`${PUBLIC_ADDRESS}:443`])
		expect(proxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
		expect(proxy.forwards).toEqual([])
		expect(received?.host).toBe("public.test")
		expect(received?.["proxy-authorization"]).toBeUndefined()
		expect(tlsServer.servernames).toEqual(["public.test"])
		expect(internalServer.connections).toBe(0)
	})

	it("CONNECTs to the validated hostname when the policy opt-in is set", async () => {
		let received: http.IncomingHttpHeaders | undefined
		const tlsServer = await startCountingServer(
			(request, response) => {
				received = request.headers
				response.end("secure")
			},
			{ tls: true },
		)
		closers.push(tlsServer.close)
		proxy.route("public.test", tlsServer.port)

		const result = await httpGet(
			"https://public.test/secure",
			viaProxy(
				{ httpsProxy: proxyUrl(proxy.port) },
				{ tls: { ca: TEST_TLS_CERT }, policy: { ...PUBLIC_ONLY, proxyHostnameConnect: true } },
			),
		)

		expect(result.body).toBe("secure")
		expect(proxy.connects).toEqual(["public.test:443"])
		expect(proxy.forwards).toEqual([])
		expect(received?.host).toBe("public.test")
		expect(tlsServer.servernames).toEqual(["public.test"])
		expect(internalServer.connections).toBe(0)
	})

	describe("over an https:// proxy URL", () => {
		const TLS_PROXY_PORT = 8443
		let tlsProxy: FakeUpstreamProxy

		beforeEach(async () => {
			tlsProxy = await startFakeUpstreamProxy({ tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } })
			closers.push(tlsProxy.close)
			tlsProxy.route("public.test", internalServer.port)
			tlsProxy.route(PUBLIC_ADDRESS, publicServer.port)
			// The test certificate names public.test, so the proxy uses that name too.
			network.route("public.test", TLS_PROXY_PORT, tlsProxy.port)
		})

		function viaTLSProxy(proxyEnv: ProxyEnv, overrides: Partial<HttpGetOptions> = {}): HttpGetOptions {
			return options({
				dial: { lookup: network.lookup, connect: network.connect, proxyEnv, proxyTls: { ca: TEST_TLS_CERT } },
				...overrides,
			})
		}

		it("tunnels a plain http request through CONNECT inside TLS to the proxy", async () => {
			const result = await httpGet(
				"http://public.test/plain",
				viaTLSProxy({ httpProxy: `https://user:pass@public.test:${TLS_PROXY_PORT}` }),
			)

			expect(result.body).toBe("ok")
			expect(tlsProxy.connects).toEqual([`${PUBLIC_ADDRESS}:80`])
			expect(tlsProxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
			expect(tlsProxy.forwards).toEqual([])
			expect(publicServer.requests).toEqual(["GET /plain"])
		})

		it("runs TLS to the target inside the CONNECT tunnel through TLS to the proxy", async () => {
			const tlsServer = await startCountingServer((_request, response) => response.end("secure"), { tls: true })
			closers.push(tlsServer.close)
			tlsProxy.route(PUBLIC_ADDRESS, tlsServer.port)

			const result = await httpGet(
				"https://public.test/secure",
				viaTLSProxy({ httpsProxy: `https://public.test:${TLS_PROXY_PORT}` }, { tls: { ca: TEST_TLS_CERT } }),
			)

			expect(result.body).toBe("secure")
			expect(tlsProxy.connects).toEqual([`${PUBLIC_ADDRESS}:443`])
			expect(tlsServer.servernames).toEqual(["public.test"])
		})

		it("fails without retrying when the proxy certificate is not trusted", async () => {
			const retryDelayMs = vi.fn().mockReturnValue(0)

			const error = await expectHttpError(
				httpGet(
					"http://public.test/",
					options({
						dial: {
							lookup: network.lookup,
							connect: network.connect,
							proxyEnv: { httpProxy: `https://public.test:${TLS_PROXY_PORT}`, httpProxySource: "HTTP_PROXY" },
						},
						maxRetries: 3,
						retryDelayMs,
					}),
				),
				"network",
			)

			expect(error.cause).toBeInstanceOf(ProxyConfigError)
			expect(error.message).toContain("The TLS connection to the proxy in HTTP_PROXY failed")
			expect(retryDelayMs).not.toHaveBeenCalled()
			expect(tlsProxy.forwards).toEqual([])
		})

		it("retries a proxy that resets the TLS handshake, like any network error", async () => {
			const resetting = net.createServer((socket) => socket.resetAndDestroy())
			const port = await listenOnLoopback(resetting)
			closers.push(() => new Promise<void>((resolve) => resetting.close(() => resolve())))
			network.route("public.test", TLS_PROXY_PORT, port)
			const retryDelayMs = vi.fn().mockReturnValue(0)

			const error = await expectHttpError(
				httpGet(
					"http://public.test/",
					viaTLSProxy(
						{ httpProxy: `https://public.test:${TLS_PROXY_PORT}`, httpProxySource: "HTTP_PROXY" },
						{ maxRetries: 2, retryDelayMs },
					),
				),
				"network",
			)

			expect(error.cause).not.toBeInstanceOf(ProxyConfigError)
			expect(error.message).not.toContain("HTTP_PROXY")
			expect(retryDelayMs).toHaveBeenCalledTimes(2)
		})
	})

	it("rejects mixed public and private answers without selecting the public subset", async () => {
		network.setRecords("mixed.test", [PUBLIC_ADDRESS, "10.0.0.5"])
		proxy.route(PUBLIC_ADDRESS, publicServer.port)

		const error = await rejectionOf(httpGet("http://mixed.test/", viaProxy({ httpProxy: proxyUrl(proxy.port) })))

		expect(error).toBeInstanceOf(EgressBlockedError)
		expect(proxy.connections).toBe(0)
		expect(publicServer.connections).toBe(0)
		expect(internalServer.connections).toBe(0)
	})

	it("blocks a host whose local DNS answer is private; the proxy receives nothing", async () => {
		network.setRecords("inward.test", ["10.0.0.5"])

		const error = await rejectionOf(httpGet("http://inward.test/", viaProxy({ httpProxy: proxyUrl(proxy.port) })))

		expect(error).toBeInstanceOf(EgressBlockedError)
		expect(proxy.connections).toBe(0)
		expect(proxy.forwards).toEqual([])
	})

	it("blocks a redirect to an internal address; the proxy forwards only the first hop", async () => {
		publicHandler = (_request, response) => {
			response.writeHead(302, { Location: `http://127.0.0.1:${internalServer.port}/private` })
			response.end()
		}

		const error = await rejectionOf(httpGet("http://public.test/", viaProxy({ httpProxy: proxyUrl(proxy.port) })))

		expect(error).toBeInstanceOf(EgressBlockedError)
		expect((error as EgressBlockedError).redirectURL).toBe(`http://127.0.0.1:${internalServer.port}/private`)
		expect(proxy.connects).toEqual([`${PUBLIC_ADDRESS}:80`])
		expect(proxy.forwards).toEqual([])
		expect(proxy.connections).toBe(1)
		expect(internalServer.connections).toBe(0)
	})

	it("blocks a redirect to a name that resolves inward", async () => {
		network.setRecords("internal.test", ["127.0.0.1"])
		proxy.route("internal.test", internalServer.port)
		publicHandler = (_request, response) => {
			response.writeHead(302, { Location: "http://internal.test/private" })
			response.end()
		}

		const error = await rejectionOf(httpGet("http://public.test/", viaProxy({ httpProxy: proxyUrl(proxy.port) })))

		expect(error).toBeInstanceOf(EgressBlockedError)
		expect(proxy.connects).toEqual([`${PUBLIC_ADDRESS}:80`])
		expect(proxy.forwards).toEqual([])
		expect(internalServer.connections).toBe(0)
	})

	it("drops Authorization and Cookie on a cross-origin hop but keeps Proxy-Authorization for the proxy", async () => {
		proxy.route("other.test", internalServer.port)
		network.setRecords("other.test", [PUBLIC_ADDRESS])
		let received: http.IncomingHttpHeaders | undefined
		publicHandler = (request, response) => {
			if (request.url === "/") {
				response.writeHead(302, { Location: "http://other.test/next" })
				response.end()
				return
			}
			received = request.headers
			response.end("done")
		}

		await httpGet(
			"http://public.test/",
			viaProxy(
				{ httpProxy: `http://user:pass@127.0.0.1:${proxy.port}` },
				{ headers: { Authorization: "Bearer secret", Cookie: "session=secret" } },
			),
		)

		expect(proxy.connects).toEqual([`${PUBLIC_ADDRESS}:80`, `${PUBLIC_ADDRESS}:80`])
		expect(proxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz", "Basic dXNlcjpwYXNz"])
		expect(proxy.forwards).toEqual([])
		expect(publicServer.requests).toEqual(["GET /", "GET /next"])
		expect(received?.authorization).toBeUndefined()
		expect(received?.cookie).toBeUndefined()
		expect(received?.["proxy-authorization"]).toBeUndefined()
	})

	it("connects direct for a NO_PROXY match and sends no Proxy-Authorization", async () => {
		let received: http.IncomingHttpHeaders | undefined
		publicHandler = (request, response) => {
			received = request.headers
			response.end("direct")
		}

		const result = await httpGet(
			"http://public.test/",
			viaProxy({ httpProxy: `http://user:pass@127.0.0.1:${proxy.port}`, noProxy: "public.test" }),
		)

		expect(result.body).toBe("direct")
		expect(proxy.connections).toBe(0)
		expect(network.connectCalls).toEqual([{ host: PUBLIC_ADDRESS, port: 80 }])
		expect(received?.["proxy-authorization"]).toBeUndefined()
	})

	it("fails closed for an unsupported proxy URL without retrying or connecting", async () => {
		const retryDelayMs = vi.fn().mockReturnValue(0)

		const error = await expectHttpError(
			httpGet(
				"http://public.test/",
				viaProxy(
					{ httpProxy: "socks5://user:secret@proxy.test:1080", httpProxySource: "HTTP_PROXY" },
					{ maxRetries: 3, retryDelayMs },
				),
			),
			"network",
		)

		expect(error.cause).toBeInstanceOf(ProxyConfigError)
		expect(error.message).toContain("HTTP_PROXY")
		expect(error.message).not.toContain("secret")
		expect(retryDelayMs).not.toHaveBeenCalled()
		expect(network.connectCalls).toEqual([])
	})

	it.each([
		["user name", "http://al%ice:secret@proxy.test:3128"],
		["password", "http://alice:sec%ret@proxy.test:3128"],
	])("fails closed for a bare %% in the proxy %s without retrying or connecting", async (_part, httpProxy) => {
		const retryDelayMs = vi.fn().mockReturnValue(0)

		const error = await expectHttpError(
			httpGet(
				"http://public.test/",
				viaProxy({ httpProxy, httpProxySource: "http_proxy" }, { maxRetries: 3, retryDelayMs }),
			),
			"network",
		)

		expect(error.cause).toBeInstanceOf(ProxyConfigError)
		expect(error.message).toContain("http_proxy")
		expect(error.message).not.toContain("alice")
		expect(error.message).not.toContain("secret")
		expect(error.message).not.toContain("sec%ret")
		expect(retryDelayMs).not.toHaveBeenCalled()
		expect(network.connectCalls).toEqual([])
	})
})

describe("User-Agent", () => {
	let received: http.IncomingMessage | undefined

	beforeEach(() => {
		received = undefined
		publicHandler = (request, response) => {
			received = request
			response.end("ok")
		}
	})

	it("sends kimchi/<version> by default", async () => {
		await httpGet("http://public.test/", options())

		expect(received?.headers["user-agent"]).toBe(`kimchi/${getVersion()}`)
		expect(getVersion()).not.toBe("")
	})

	it("uses the caller's User-Agent instead of the default", async () => {
		await httpGet("http://public.test/", options({ headers: { "User-Agent": "custom/1.0" } }))

		expect(received?.headers["user-agent"]).toBe("custom/1.0")
		expect(userAgentHeaderCount(received)).toBe(1)
	})

	it.each([
		"user-agent",
		"USER-AGENT",
		"User-agent",
	])("treats the caller header name %s case-insensitively", async (name) => {
		await httpGet("http://public.test/", options({ headers: { [name]: "custom/2.0" } }))

		expect(received?.headers["user-agent"]).toBe("custom/2.0")
		expect(userAgentHeaderCount(received)).toBe(1)
	})

	it("sends the default on every redirect hop", async () => {
		const agents: Array<string | undefined> = []
		publicHandler = (request, response) => {
			agents.push(request.headers["user-agent"])
			if (request.url === "/") {
				response.writeHead(302, { Location: "/next" })
				response.end()
				return
			}
			response.end("done")
		}

		await httpGet("http://public.test/", options())

		expect(agents).toEqual([`kimchi/${getVersion()}`, `kimchi/${getVersion()}`])
	})

	function userAgentHeaderCount(request: http.IncomingMessage | undefined): number {
		const raw = request?.rawHeaders ?? []
		return raw.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "user-agent").length
	}
})

describe("Host header", () => {
	it("omits the default port for http", async () => {
		let host: string | undefined
		publicHandler = (request, response) => {
			host = request.headers.host
			response.end("ok")
		}

		await httpGet("http://public.test/", options())

		expect(host).toBe("public.test")
	})

	it("keeps a non-default port for http", async () => {
		network.route(PUBLIC_ADDRESS, 8080, publicServer.port)
		let host: string | undefined
		publicHandler = (request, response) => {
			host = request.headers.host
			response.end("ok")
		}

		await httpGet("http://public.test:8080/", options())

		expect(host).toBe("public.test:8080")
	})

	it("omits the default port for https", async () => {
		let host: string | undefined
		const tlsServer = await startCountingServer(
			(request, response) => {
				host = request.headers.host
				response.end("secure")
			},
			{ tls: true },
		)
		closers.push(tlsServer.close)
		network.route(PUBLIC_ADDRESS, 443, tlsServer.port)

		await httpGet("https://public.test/", options({ tls: { ca: TEST_TLS_CERT } }))

		expect(host).toBe("public.test")
	})

	it("keeps a non-default port for https", async () => {
		let host: string | undefined
		const tlsServer = await startCountingServer(
			(request, response) => {
				host = request.headers.host
				response.end("secure")
			},
			{ tls: true },
		)
		closers.push(tlsServer.close)
		network.route(PUBLIC_ADDRESS, 8443, tlsServer.port)

		await httpGet("https://public.test:8443/", options({ tls: { ca: TEST_TLS_CERT } }))

		expect(host).toBe("public.test:8443")
	})

	it("ignores a caller Host header and sends exactly one", async () => {
		let request: http.IncomingMessage | undefined
		publicHandler = (incoming, response) => {
			request = incoming
			response.end("ok")
		}

		await httpGet("http://public.test/", options({ headers: { host: "evil.test" } }))

		expect(request?.headers.host).toBe("public.test")
		expect(
			request?.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "host"),
		).toHaveLength(1)
	})
})

describe("compressed body failures", () => {
	const compressors = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync }
	const encodings = ["gzip", "deflate", "br"] as const
	// Random bytes do not compress, so the first 100 compressed bytes never finish the stream.
	const partial = (encoding: (typeof encodings)[number]) =>
		compressors[encoding](randomBytes(64 * 1024)).subarray(0, 100)

	it.each(encodings)("a stalled %s body times out", async (encoding) => {
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Encoding": encoding, "Content-Type": "text/plain" })
			response.write(partial(encoding))
			// Deliberately stall.
		}
		const started = Date.now()

		await expectHttpError(httpGet("http://public.test/", options({ timeoutMs: 300 })), "timeout")
		expect(Date.now() - started).toBeLessThan(3_000)
	})

	it.each(encodings)("abort cancels a stalled %s body", async (encoding) => {
		const controller = new AbortController()
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Encoding": encoding, "Content-Type": "text/plain" })
			response.write(partial(encoding))
			setTimeout(() => controller.abort(), 50)
		}

		await expectHttpError(
			httpGet("http://public.test/", options({ signal: controller.signal, timeoutMs: 10_000 })),
			"cancelled",
		)
	})

	it.each(encodings)("a connection reset in the middle of a %s body is a network error", async (encoding) => {
		publicHandler = (request, response) => {
			response.writeHead(200, { "Content-Encoding": encoding, "Content-Type": "text/plain" })
			response.write(partial(encoding))
			setTimeout(() => request.socket.resetAndDestroy(), 50)
		}

		await expectHttpError(httpGet("http://public.test/", options({ timeoutMs: 10_000 })), "network")
	})

	it("a plain body reset mid-stream is a network error too", async () => {
		publicHandler = (request, response) => {
			response.writeHead(200, { "Content-Type": "text/plain" })
			response.write("partial")
			setTimeout(() => request.socket.resetAndDestroy(), 50)
		}

		await expectHttpError(httpGet("http://public.test/", options({ timeoutMs: 10_000 })), "network")
	})

	it("corrupt gzip data is a network error", async () => {
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Encoding": "gzip", "Content-Type": "text/plain" })
			response.end(Buffer.from("this is not gzip"))
		}

		await expectHttpError(httpGet("http://public.test/", options()), "network")
	})
})

function options(overrides: Partial<HttpGetOptions> = {}): HttpGetOptions {
	return {
		policy: PUBLIC_ONLY,
		timeoutMs: 1_000,
		maxBytes: 1024 * 1024,
		maxRetries: 0,
		retryDelayMs: () => 0,
		dial: { lookup: network.lookup, connect: network.connect, proxyEnv: {} },
		...overrides,
	}
}

async function expectHttpError(promise: Promise<unknown>, kind: HttpClientError["kind"]): Promise<HttpClientError> {
	const error = await rejectionOf(promise)
	expect(error).toBeInstanceOf(HttpClientError)
	expect((error as HttpClientError).kind).toBe(kind)
	return error as HttpClientError
}
