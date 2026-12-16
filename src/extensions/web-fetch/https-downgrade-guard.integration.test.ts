import type http from "node:http"
import { chromium } from "playwright"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { buildChromiumLaunchOptions, type PooledBrowser } from "./browser-pool.js"
import { type CountingServer, startCountingServer } from "./egress/__fixtures__/servers.js"
import { createTestNetwork, type TestNetwork } from "./egress/__fixtures__/test-network.js"
import { type EgressProxy, startEgressProxy } from "./egress/proxy.js"
import { FetchError, fetchPage } from "./page-fetcher.js"

let hasChromium = false
try {
	const browser = await chromium.launch({ headless: true })
	await browser.close()
	hasChromium = true
} catch {
	// Chromium is optional in CI; these integration cases run when it is installed.
}

const PUBLIC_ONLY = { allowPrivateNetworks: false } as const
const PUBLIC_ADDRESS = "93.184.215.14"

describe.skipIf(!hasChromium)("integration: Chromium HTTPS downgrade guard", () => {
	let network: TestNetwork
	let proxy: EgressProxy
	let browser: Awaited<ReturnType<typeof chromium.launch>>
	let pooledBrowser: PooledBrowser
	let secureServer: CountingServer
	let plainServer: CountingServer
	let sinkServer: CountingServer
	let secureHandler: http.RequestListener
	let plainHandler: http.RequestListener
	let secureBaseURL: string
	let plainBaseURL: string
	let sinkBaseURL: string

	beforeAll(async () => {
		network = createTestNetwork()
		secureHandler = (_request, response) => response.end("secure")
		plainHandler = (_request, response) => response.end("plain")
		secureServer = await startCountingServer((request, response) => secureHandler(request, response), {
			tls: true,
		})
		plainServer = await startCountingServer((request, response) => plainHandler(request, response))
		sinkServer = await startCountingServer()
		secureBaseURL = `https://public.test:${secureServer.port}`
		plainBaseURL = `http://public.test:${plainServer.port}`
		sinkBaseURL = `http://sink.test:${sinkServer.port}`
		for (const host of ["public.test", "sink.test"]) network.setRecords(host, [PUBLIC_ADDRESS])
		for (const server of [secureServer, plainServer, sinkServer]) {
			network.route(PUBLIC_ADDRESS, server.port, server.port)
		}

		proxy = await startEgressProxy({
			dial: { lookup: network.lookup, connect: network.connect, proxyEnv: {} },
		})
		browser = await chromium.launch(buildChromiumLaunchOptions(proxy))
		pooledBrowser = {
			async newPage(policy) {
				const registration = proxy.register(policy)
				const context = await browser.newContext({
					// These tests use the repository's self-signed localhost certificate.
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
		network.lookupCalls.length = 0
		network.connectCalls.length = 0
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
		await sinkServer?.close()
		await plainServer?.close()
		await secureServer?.close()
	})

	function options() {
		return { policy: PUBLIC_ONLY, timeoutSeconds: 15, getBrowser: async () => pooledBrowser }
	}

	async function expectNoSinkContact(): Promise<void> {
		// Catch proxy dials that were queued just before page.goto settled.
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(sinkServer.requests).toEqual([])
		expect(sinkServer.connections).toBe(0)
		expect(network.connectCalls.some((call) => call.port === sinkServer.port)).toBe(false)
		expect(network.lookupCalls).not.toContain("sink.test")
	}

	it("blocks a direct HTTPS to HTTP main redirect with zero sink requests, connections, or dials", async () => {
		secureHandler = (_request, response) => {
			response.writeHead(302, { Location: `${sinkBaseURL}/direct` })
			response.end()
		}

		const error = await fetchPage(`${secureBaseURL}/direct`, options()).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("http")
		expect(error.message).toContain("Blocked HTTPS to HTTP navigation")
		expect(error.message).toContain(`${sinkBaseURL}/direct`)
		await expectNoSinkContact()
	}, 20_000)

	it("blocks HTTPS to HTTPS to HTTP multi-hop redirect with zero sink requests, connections, or dials", async () => {
		secureHandler = (request, response) => {
			if (request.url === "/one") {
				response.writeHead(302, { Location: `${secureBaseURL}/two` })
				response.end()
				return
			}
			response.writeHead(302, { Location: `${sinkBaseURL}/multi` })
			response.end()
		}

		const error = await fetchPage(`${secureBaseURL}/one`, options()).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("http")
		await expectNoSinkContact()
		expect(secureServer.requests).toEqual(["GET /one", "GET /two"])
	}, 20_000)

	it("blocks HTTP to HTTPS to HTTP with zero sink requests, connections, or dials", async () => {
		plainHandler = (_request, response) => {
			response.writeHead(302, { Location: `${secureBaseURL}/downgrade` })
			response.end()
		}
		secureHandler = (_request, response) => {
			response.writeHead(302, { Location: `${sinkBaseURL}/upgrade-downgrade` })
			response.end()
		}

		const error = await fetchPage(`${plainBaseURL}/start`, options()).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("http")
		await expectNoSinkContact()
		expect(plainServer.requests).toEqual(["GET /start"])
		expect(secureServer.requests).toEqual(["GET /downgrade"])
	}, 20_000)

	it("blocks a later script navigation from HTTPS to HTTP with zero sink requests, connections, or dials", async () => {
		secureHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(`<!DOCTYPE html><html><body><h1>Secure start</h1><script>
				window.addEventListener("load", () => setTimeout(() => {
					location.href = ${JSON.stringify(`${sinkBaseURL}/script`)};
				}, 50));
			</script></body></html>`)
		}

		const error = await fetchPage(`${secureBaseURL}/script`, options()).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("http")
		expect(error.message).toContain(`${sinkBaseURL}/script`)
		await expectNoSinkContact()
	}, 20_000)

	it("blocks a script navigation after a top-level blob document with zero sink contact", async () => {
		secureHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			const blobDocument = `<!DOCTYPE html><html><body>blob<script>
				setTimeout(() => { location.href = ${JSON.stringify(`${sinkBaseURL}/blob-script`)}; }, 50);
			</script></body></html>`
			const serializedBlobDocument = JSON.stringify(blobDocument).replaceAll("<", "\\u003c")
			response.end(`<!DOCTYPE html><html><body><script>
				window.addEventListener("load", () => {
					const blob = new Blob([${serializedBlobDocument}], { type: "text/html" });
					location.href = URL.createObjectURL(blob);
				});
			</script></body></html>`)
		}

		const error = await fetchPage(`${secureBaseURL}/blob`, options()).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("http")
		expect(error.message).toContain("Blocked HTTPS to HTTP navigation")
		expect(error.message).toContain(`${sinkBaseURL}/blob-script`)
		await expectNoSinkContact()
	}, 20_000)

	it("blocks an HTTPS subresource redirect to HTTP without failing the page or contacting the sink", async () => {
		secureHandler = (request, response) => {
			if (request.url === "/image") {
				response.writeHead(302, { Location: `${sinkBaseURL}/image` })
				response.end()
				return
			}
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(`<!DOCTYPE html><html><body><h1>Still rendered</h1>
				<img src="${secureBaseURL}/image">
			</body></html>`)
		}

		const result = await fetchPage(`${secureBaseURL}/subresource`, options())

		expect(result.statusCode).toBe(200)
		expect(result.body).toContain("Still rendered")
		await expectNoSinkContact()
		expect(secureServer.requests).toEqual(["GET /subresource", "GET /image"])
	}, 20_000)

	it("allows an explicit initial HTTP navigation", async () => {
		const result = await fetchPage(`${plainBaseURL}/initial-http`, options())

		expect(result.statusCode).toBe(200)
		expect(result.body).toContain("plain")
		expect(plainServer.requests).toEqual(["GET /initial-http"])
		await expectNoSinkContact()
	}, 20_000)

	it("allows an HTTPS to HTTPS redirect", async () => {
		secureHandler = (request, response) => {
			if (request.url === "/old") {
				response.writeHead(302, { Location: `${secureBaseURL}/new` })
				response.end()
				return
			}
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end("<!DOCTYPE html><html><body>Secure destination</body></html>")
		}

		const result = await fetchPage(`${secureBaseURL}/old`, options())

		expect(result.statusCode).toBe(200)
		expect(result.finalURL).toBe(`${secureBaseURL}/new`)
		expect(result.body).toContain("Secure destination")
		await expectNoSinkContact()
	}, 20_000)
})
