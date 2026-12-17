import type http from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { createGzip, gzipSync } from "node:zlib"
import { chromium } from "playwright"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { buildChromiumLaunchOptions, type PooledBrowser } from "./browser-pool.js"
import { type CountingServer, startCountingServer } from "./egress/__fixtures__/servers.js"
import { createTestNetwork, type TestNetwork } from "./egress/__fixtures__/test-network.js"
import { type EgressProxy, startEgressProxy } from "./egress/proxy.js"
import { FetchError, fetchPage } from "./page-fetcher.js"

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const PLANNED_BODY_BYTES = 6 * 1024 * 1024
const CHUNK_BYTES = 32 * 1024
const PUBLIC_ADDRESS = "93.184.215.14"

let hasChromium = false
try {
	const browser = await chromium.launch({ headless: true })
	await browser.close()
	hasChromium = true
} catch (error) {
	// Chromium is optional in CI; these integration cases run when it is installed.
	// Surface why, so a CI runner that cannot launch it is diagnosable from the log.
	console.warn(`Chromium unavailable, skipping browser response-size tests: ${(error as Error).message}`)
}

interface SenderObservation {
	sentBodyBytes: number
	encodedBodyBytes: number
	finished: boolean
	closed: boolean
	terminalChunkSent: boolean
}

function observation(): SenderObservation {
	return {
		sentBodyBytes: 0,
		encodedBodyBytes: 0,
		finished: false,
		closed: false,
		terminalChunkSent: false,
	}
}

function observeSender(response: http.ServerResponse, state: SenderObservation): void {
	response.on("finish", () => {
		state.finished = true
	})
	response.on("close", () => {
		state.closed = true
	})
	response.on("error", () => {})
}

async function waitForSenderClose(state: SenderObservation): Promise<void> {
	await viWaitFor(() => state.closed, 5_000)
}

async function viWaitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for sender state")
		await delay(10)
	}
}

// Once the cap is crossed, slow the sender so a loaded runner still has a wide
// window to abort before the terminal chunk; the cap crossing itself stays fast.
function senderDelayMs(state: SenderObservation): number {
	return state.sentBodyBytes > MAX_RESPONSE_BYTES ? 100 : 10
}

async function serveGradualChunkedHTML(
	response: http.ServerResponse,
	state: SenderObservation,
	status = 200,
	extraHeaders: Record<string, string> = {},
	prefix = "",
): Promise<void> {
	observeSender(response, state)
	response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...extraHeaders })
	response.flushHeaders()
	response.write(`<!DOCTYPE html><html><body>${prefix}`)
	try {
		while (state.sentBodyBytes < PLANNED_BODY_BYTES && !response.destroyed && !response.writableEnded) {
			const chunk = "x".repeat(Math.min(CHUNK_BYTES, PLANNED_BODY_BYTES - state.sentBodyBytes))
			response.write(chunk)
			state.sentBodyBytes += Buffer.byteLength(chunk)
			await delay(senderDelayMs(state))
		}
		if (!response.destroyed && !response.writableEnded) {
			state.terminalChunkSent = true
			response.addTrailers({ "X-Planned-Terminal": "sent" })
			response.end("TERMINAL-CHUNK</body></html>")
		}
	} catch {
		// The browser is expected to abort an oversized response mid-write.
	}
}

async function serveGradualChunkedText(response: http.ServerResponse, state: SenderObservation): Promise<void> {
	observeSender(response, state)
	response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
	response.flushHeaders()
	try {
		while (state.sentBodyBytes < PLANNED_BODY_BYTES && !response.destroyed && !response.writableEnded) {
			const chunk = "y".repeat(Math.min(CHUNK_BYTES, PLANNED_BODY_BYTES - state.sentBodyBytes))
			response.write(chunk)
			state.sentBodyBytes += Buffer.byteLength(chunk)
			await delay(senderDelayMs(state))
		}
		if (!response.destroyed && !response.writableEnded) {
			state.terminalChunkSent = true
			response.end("TERMINAL-CHUNK")
		}
	} catch {
		// The browser is expected to abort an oversized response mid-write.
	}
}

async function serveGradualGzipHTML(response: http.ServerResponse, state: SenderObservation): Promise<void> {
	observeSender(response, state)
	response.writeHead(200, {
		"Content-Type": "text/html; charset=utf-8",
		"Content-Encoding": "gzip",
	})
	response.flushHeaders()
	const gzip = createGzip({ level: 9 })
	gzip.on("data", (chunk: Buffer) => {
		state.encodedBodyBytes += chunk.byteLength
	})
	gzip.on("error", () => {})
	gzip.pipe(response)
	response.on("close", () => gzip.destroy())
	gzip.write("<!DOCTYPE html><html><body>")
	try {
		while (state.sentBodyBytes < PLANNED_BODY_BYTES && !response.destroyed && !response.writableEnded) {
			const chunk = "z".repeat(Math.min(CHUNK_BYTES, PLANNED_BODY_BYTES - state.sentBodyBytes))
			gzip.write(chunk)
			gzip.flush()
			state.sentBodyBytes += Buffer.byteLength(chunk)
			// Highly-compressible bodies can cross the sender/socket much faster
			// than Chromium emits coalesced decoded-data notifications. Keep the
			// fixture gradual enough to require a mid-response abort, not a final
			// serialized-DOM rejection after a complete response.
			await delay(75)
		}
		if (!response.destroyed && !response.writableEnded) {
			state.terminalChunkSent = true
			gzip.end("TERMINAL-CHUNK</body></html>")
		} else {
			gzip.destroy()
		}
	} catch {
		gzip.destroy()
	}
}

describe.skipIf(!hasChromium)("integration: Chromium main-document decoded response limits", () => {
	let network: TestNetwork
	let proxy: EgressProxy
	let browser: Awaited<ReturnType<typeof chromium.launch>>
	let pooledBrowser: PooledBrowser
	let secureServer: CountingServer
	let plainServer: CountingServer
	let secureHandler: http.RequestListener
	let plainHandler: http.RequestListener
	let secureBaseURL: string
	let plainBaseURL: string

	beforeAll(async () => {
		network = createTestNetwork()
		secureHandler = (_request, response) => response.end("secure")
		plainHandler = (_request, response) => response.end("plain")
		secureServer = await startCountingServer((request, response) => secureHandler(request, response), { tls: true })
		plainServer = await startCountingServer((request, response) => plainHandler(request, response))
		secureBaseURL = `https://public.test:${secureServer.port}`
		plainBaseURL = `http://public.test:${plainServer.port}`
		network.setRecords("public.test", [PUBLIC_ADDRESS])
		network.route(PUBLIC_ADDRESS, secureServer.port, secureServer.port)
		network.route(PUBLIC_ADDRESS, plainServer.port, plainServer.port)
		proxy = await startEgressProxy({ dial: { lookup: network.lookup, connect: network.connect, proxyEnv: {} } })
		browser = await chromium.launch(buildChromiumLaunchOptions(proxy))
		pooledBrowser = {
			async newPage(policy) {
				const registration = proxy.register(policy)
				const context = await browser.newContext({
					ignoreHTTPSErrors: true,
					serviceWorkers: "block",
					proxy: {
						server: `http://127.0.0.1:${proxy.port}`,
						bypass: "<-loopback>",
						username: registration.username,
						password: registration.password,
					},
				})
				let released = false
				const release = () => {
					if (released) return
					released = true
					registration.release()
				}
				context.once("close", release)
				try {
					const page = await context.newPage()
					return {
						page,
						proxyCredentials: { username: registration.username, password: registration.password },
						blockFor: (host: string) => registration.blockFor(host),
						proxyErrorFor: (host: string) => registration.proxyErrorFor(host),
						dialFailureFor: (host: string) => registration.dialFailureFor(host),
						uncheckedHosts: () => registration.uncheckedHosts(),
						async close() {
							await context.close()
							release()
						},
					}
				} catch (error) {
					await context.close().catch(() => {})
					release()
					throw error
				}
			},
		}
	}, 30_000)

	beforeEach(() => {
		secureServer.requests.length = 0
		plainServer.requests.length = 0
		secureHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end("<!DOCTYPE html><html><body>secure</body></html>")
		}
		plainHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end("<!DOCTYPE html><html><body>plain</body></html>")
		}
	})

	afterAll(async () => {
		await browser?.close()
		await proxy?.stop()
		await plainServer?.close()
		await secureServer?.close()
	})

	function options() {
		return { policy: { allowPrivateNetworks: false }, timeoutSeconds: 20, getBrowser: async () => pooledBrowser }
	}

	async function expectTooLarge(url: string): Promise<FetchError> {
		const error = await fetchPage(url, options()).catch((caught: unknown) => caught)
		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("too_large")
		expect(error.message).toBe(`Response too large: response exceeds the 5MB limit for "${url}"`)
		return error
	}

	it("rejects oversized declared Content-Length at headers and aborts without a body finish", async () => {
		const state = observation()
		plainHandler = (_request, response) => {
			observeSender(response, state)
			response.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Length": String(MAX_RESPONSE_BYTES + 1024 * 1024),
			})
			response.flushHeaders()
		}

		await expectTooLarge(`${plainBaseURL}/declared-large`)
		await waitForSenderClose(state)

		expect(state.finished).toBe(false)
		expect(state.sentBodyBytes).toBe(0)
		expect(state.terminalChunkSent).toBe(false)
	}, 20_000)

	it.each([
		["a navigation to a 204", "<script>location.href='/nocontent'</script>"],
		[
			"a script-clicked download link",
			"<script>const a=document.createElement('a');a.href='/download';a.download='x';a.click()</script>",
		],
	])(
		"keeps bounding a streaming document when %s is requested and never commits",
		async (_name, prefix) => {
			const state = observation()
			plainHandler = (request, response) => {
				if (request.url === "/nocontent") {
					response.writeHead(204)
					response.end()
					return
				}
				if (request.url === "/download") {
					response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment" })
					response.end("download")
					return
				}
				void serveGradualChunkedHTML(response, state, 200, {}, prefix)
			}

			await expectTooLarge(`${plainBaseURL}/never-commits`)
			await waitForSenderClose(state)

			expect(state.finished).toBe(false)
			expect(state.terminalChunkSent).toBe(false)
			expect(state.sentBodyBytes).toBeGreaterThan(MAX_RESPONSE_BYTES - 2 * CHUNK_BYTES)
			expect(state.sentBodyBytes).toBeLessThan(PLANNED_BODY_BYTES)
		},
		25_000,
	)

	it("aborts gradual chunked HTML near the decoded cap before its terminal chunk and trailer", async () => {
		const state = observation()
		plainHandler = (_request, response) => void serveGradualChunkedHTML(response, state)

		await expectTooLarge(`${plainBaseURL}/chunked-large`)
		await waitForSenderClose(state)

		expect(state.finished).toBe(false)
		expect(state.terminalChunkSent).toBe(false)
		expect(state.sentBodyBytes).toBeGreaterThan(MAX_RESPONSE_BYTES - 2 * CHUNK_BYTES)
		expect(state.sentBodyBytes).toBeLessThan(PLANNED_BODY_BYTES)
	}, 25_000)

	it("counts the body of a redirect status without a Location header and aborts before its terminal chunk", async () => {
		const state = observation()
		plainHandler = (_request, response) => void serveGradualChunkedHTML(response, state, 302)

		await expectTooLarge(`${plainBaseURL}/locationless-redirect`)
		await waitForSenderClose(state)

		expect(state.finished).toBe(false)
		expect(state.terminalChunkSent).toBe(false)
		expect(state.sentBodyBytes).toBeGreaterThan(MAX_RESPONSE_BYTES - 2 * CHUNK_BYTES)
		expect(state.sentBodyBytes).toBeLessThan(PLANNED_BODY_BYTES)
	}, 25_000)

	it("fails a redirect status with a malformed Location as a network error without delivering its body", async () => {
		// Chromium does not render this body: it fails the navigation with ERR_INVALID_REDIRECT.
		const state = observation()
		plainHandler = (_request, response) =>
			void serveGradualChunkedHTML(response, state, 302, { Location: "http://[::1" })

		const error = await fetchPage(`${plainBaseURL}/malformed-location-redirect`, options()).catch(
			(caught: unknown) => caught,
		)
		await waitForSenderClose(state)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("network")
		expect(error.message).toContain("ERR_INVALID_REDIRECT")
		expect(state.finished).toBe(false)
		expect(state.terminalChunkSent).toBe(false)
		expect(state.sentBodyBytes).toBeLessThan(PLANNED_BODY_BYTES)
	}, 25_000)

	it("aborts gradual HTTPS gzip using decoded bytes before its terminal chunk, despite a tiny encoded body", async () => {
		const state = observation()
		secureHandler = (_request, response) => void serveGradualGzipHTML(response, state)

		await expectTooLarge(`${secureBaseURL}/gzip-large`)
		await waitForSenderClose(state)

		expect(state.finished).toBe(false)
		expect(state.terminalChunkSent).toBe(false)
		expect(state.sentBodyBytes).toBeGreaterThan(MAX_RESPONSE_BYTES - 2 * CHUNK_BYTES)
		expect(state.sentBodyBytes).toBeLessThan(PLANNED_BODY_BYTES)
		expect(state.encodedBodyBytes).toBeLessThan(128 * 1024)
		expect(secureServer.servernames).toContain("public.test")
	}, 30_000)

	it("aborts an oversized unknown-length non-HTML body before response.body can return it", async () => {
		const state = observation()
		plainHandler = (_request, response) => void serveGradualChunkedText(response, state)

		await expectTooLarge(`${plainBaseURL}/text-large`)
		await waitForSenderClose(state)

		expect(state.finished).toBe(false)
		expect(state.terminalChunkSent).toBe(false)
		expect(state.sentBodyBytes).toBeLessThan(PLANNED_BODY_BYTES)
	}, 25_000)

	it("allows a correctly-sized response", async () => {
		const result = await fetchPage(`${plainBaseURL}/small`, options())

		expect(result.statusCode).toBe(200)
		expect(result.body).toContain("plain")
	})

	it("allows finite chunked HTML and executes its JavaScript", async () => {
		const state = observation()
		plainHandler = (_request, response) => {
			observeSender(response, state)
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.flushHeaders()
			response.write("<!DOCTYPE html><html><body><div id=result>waiting</div><script>")
			response.write("document.getElementById('result').textContent = 'chunked JS rendered';")
			response.end("</script></body></html>")
			state.terminalChunkSent = true
		}

		const result = await fetchPage(`${plainBaseURL}/chunked-small`, options())

		expect(result.body).toContain("chunked JS rendered")
		expect(state.finished).toBe(true)
		expect(state.closed).toBe(true)
		expect(state.terminalChunkSent).toBe(true)
	})

	it("allows a normal compressed page", async () => {
		secureHandler = (_request, response) => {
			const body = gzipSync(
				"<!DOCTYPE html><html><body><div id=result>waiting</div><script>document.getElementById('result').textContent='gzip JS rendered'</script></body></html>",
			)
			response.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Encoding": "gzip",
				"Content-Length": String(body.byteLength),
			})
			response.end(body)
		}

		const result = await fetchPage(`${secureBaseURL}/gzip-small`, options())

		expect(result.body).toContain("gzip JS rendered")
	})

	it("gives two under-cap main navigations independent decoded-byte budgets", async () => {
		const firstBody = `<!DOCTYPE html><html><body>${"a".repeat(3 * 1024 * 1024)}<script>location.href='/second'</script></body></html>`
		const secondBody = `<!DOCTYPE html><html><body><h1>Second navigation rendered</h1>${"b".repeat(3 * 1024 * 1024)}</body></html>`
		plainHandler = (request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(request.url === "/first" ? firstBody : secondBody)
		}

		const result = await fetchPage(`${plainBaseURL}/first`, options())

		expect(result.finalURL).toBe(`${plainBaseURL}/second`)
		expect(result.body).toContain("Second navigation rendered")
		expect(plainServer.requests).toEqual(["GET /first", "GET /second"])
	}, 20_000)

	it("does not charge an oversized script subresource to the main-document budget", async () => {
		const largeScript = `/*${"s".repeat(MAX_RESPONSE_BYTES + 1024 * 1024)}*/\ndocument.getElementById('result').textContent='large script rendered';`
		plainHandler = (request, response) => {
			if (request.url === "/large.js") {
				response.writeHead(200, {
					"Content-Type": "application/javascript",
					"Content-Length": String(Buffer.byteLength(largeScript)),
				})
				response.end(largeScript)
				return
			}
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(
				"<!DOCTYPE html><html><body><div id=result>waiting</div><script src=/large.js></script></body></html>",
			)
		}

		const result = await fetchPage(`${plainBaseURL}/subresource`, options())

		expect(result.body).toContain("large script rendered")
		expect(Buffer.byteLength(result.body)).toBeLessThan(MAX_RESPONSE_BYTES)
	}, 20_000)

	it("retains the final serialized-DOM cap for DOM generated by a small script", async () => {
		plainHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(`<!DOCTYPE html><html><body><script>
				const large = document.createElement('div');
				large.textContent = 'd'.repeat(${MAX_RESPONSE_BYTES + 1});
				document.body.appendChild(large);
			</script></body></html>`)
		}

		const error = await fetchPage(`${plainBaseURL}/script-dom`, options()).catch((caught: unknown) => caught)
		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("too_large")
		expect((error as FetchError).message).toContain("bytes exceeds the 5MB limit")
	}, 20_000)
})
