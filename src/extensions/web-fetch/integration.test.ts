import { existsSync, readFileSync, rmSync } from "node:fs"
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { WebSocketServer } from "ws"
import { writeWebFetchAllowPrivateNetworks } from "../../config.js"
import * as browserPool from "./browser-pool.js"
import { cacheClear, cacheSize } from "./cache.js"
import { convertContent } from "./content-converter.js"
import {
	type CountingServer,
	type FakeUpstreamProxy,
	listenOnLoopback,
	startCountingServer,
	startFakeUpstreamProxy,
} from "./egress/__fixtures__/servers.js"
import { createTestNetwork } from "./egress/__fixtures__/test-network.js"
import { OPT_IN_HINT } from "./egress/errors.js"
import { startEgressProxy } from "./egress/proxy.js"
import { FetchError, fetchPage } from "./page-fetcher.js"

// tests/setup/isolated-home.ts points HOME at a per-file temp dir before this file loads.
const GLOBAL_CONFIG_PATH = join(homedir(), ".config", "kimchi", "config.json")
const PRIVATE_NETWORKS = { allowPrivateNetworks: true } as const
const PUBLIC_ONLY = { allowPrivateNetworks: false } as const
const PUBLIC_ADDRESS = "93.184.215.14"

// Keep the real HTTP implementation and remove only retry delays.
vi.mock("../../utils/http.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../utils/http.js")>()),
	computeRetryDelayMs: () => 0,
}))

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import webFetchExtension from "./index.js"

// Detect whether Playwright browsers are installed (they may be absent in CI).
let hasPlaywrightBrowsers = false
try {
	const pw = await import("playwright")
	const browser = await pw.chromium.launch({ headless: true })
	await browser.close()
	hasPlaywrightBrowsers = true
} catch {
	// Playwright not installed or no browsers available — SPA tests will be skipped.
}

let server: Server
let baseURL: string

/** Rich HTML page with boilerplate, relative URLs, and varied content for format testing. */
const RICH_HTML = `<!DOCTYPE html>
<html>
<head>
  <title>Rich Test Page</title>
  <style>body { font-family: sans-serif; }</style>
  <meta charset="utf-8">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <script>console.log('tracking');</script>
  <nav><a href="/">Home</a> | <a href="/about">About</a></nav>

  <h1>Documentation</h1>
  <p>Welcome to the docs. See the <a href="/api/reference">API reference</a> for details.</p>
  <p>You can also check the <a href="https://external.example.com/guide">external guide</a>.</p>

  <h2>Getting Started</h2>
  <ul>
    <li>Install the package</li>
    <li>Import the module</li>
    <li>Call <code>init()</code></li>
  </ul>

  <h3>Code Example</h3>
  <pre><code>import { init } from "lib";
init({ debug: true });</code></pre>

  <p>Here is an <em>important</em> note with <strong>bold text</strong>.</p>
  <img src="/images/diagram.png" alt="Architecture diagram">

  <header><h2>Header Section</h2></header>
  <aside>This sidebar is preserved.</aside>

  <footer><p>Copyright 2026 Example Corp</p></footer>
  <iframe src="https://ads.example.com/banner"></iframe>
  <svg><circle r="50"/></svg>
  <noscript>Enable JavaScript for full experience.</noscript>
</body>
</html>`

/** SPA page — content is populated by inline JavaScript after load. */
const SPA_HTML = `<!DOCTYPE html>
<html>
<head><title>SPA Test</title></head>
<body>
  <div id="app">Loading...</div>
  <script>
    // Simulate a client-side rendered SPA
    document.getElementById('app').innerHTML = '<h1>SPA Content Rendered</h1><p>This was rendered by JavaScript.</p>';
  </script>
</body>
</html>`

function handler(req: IncomingMessage, res: ServerResponse) {
	const url = new URL(req.url ?? "/", `http://${req.headers.host}`)

	switch (url.pathname) {
		case "/html":
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			res.end(`<!DOCTYPE html>
<html>
<head><title>Test Page</title></head>
<body>
<h1>Hello World</h1>
<p>This is a test page with a <a href="/other">link</a>.</p>
</body>
</html>`)
			break

		case "/rich":
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			res.end(RICH_HTML)
			break

		case "/spa":
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			res.end(SPA_HTML)
			break

		case "/json":
			res.writeHead(200, { "Content-Type": "application/json" })
			res.end(JSON.stringify({ message: "hello", items: [1, 2, 3] }))
			break

		case "/plain":
			res.writeHead(200, { "Content-Type": "text/plain" })
			res.end("Just plain text.")
			break

		case "/redirect":
			res.writeHead(302, { Location: "/html" })
			res.end()
			break

		case "/not-found":
			res.writeHead(404, { "Content-Type": "text/plain" })
			res.end("Not Found")
			break

		case "/server-error":
			res.writeHead(500, { "Content-Type": "text/plain" })
			res.end("Internal Server Error")
			break

		case "/slow": {
			const delay = Number.parseInt(url.searchParams.get("delay") ?? "5000", 10)
			setTimeout(() => {
				res.writeHead(200, { "Content-Type": "text/html" })
				res.end("<p>Slow response</p>")
			}, delay)
			break
		}

		case "/binary":
			res.writeHead(200, { "Content-Type": "application/octet-stream" })
			res.end(Buffer.from([0x00, 0x01, 0x02, 0x03]))
			break

		case "/large": {
			// Generate a large HTML page that converts to >100K characters of markdown
			const paragraphCount = 5000
			const paragraphs = Array.from(
				{ length: paragraphCount },
				(_, i) => `<p>Paragraph ${i + 1}: ${"Lorem ipsum dolor sit amet. ".repeat(5)}</p>`,
			).join("\n")
			const largeHTML = `<!DOCTYPE html><html><body><h1>Large Page</h1>\n${paragraphs}\n</body></html>`
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			res.end(largeHTML)
			break
		}

		default:
			res.writeHead(404)
			res.end("Unknown route")
	}
}

beforeAll(async () => {
	expect(GLOBAL_CONFIG_PATH.startsWith(join(tmpdir(), "kimchi-test-home-"))).toBe(true)
	writeWebFetchAllowPrivateNetworks(true)
	expect(existsSync(GLOBAL_CONFIG_PATH)).toBe(true)
	expect(JSON.parse(readFileSync(GLOBAL_CONFIG_PATH, "utf-8"))).toMatchObject({
		webFetch: { allowPrivateNetworks: true },
	})
	server = createServer(handler)
	// HTML conversion can block the event loop past an idle socket's expiry in CI.
	server.keepAliveTimeout = 0
	baseURL = `http://127.0.0.1:${await listenOnLoopback(server)}`
})

afterAll(async () => {
	const { shutdownBrowserPool } = await import("./browser-pool.js")
	await shutdownBrowserPool()
	await new Promise<void>((resolve, reject) => {
		server.close((err) => (err ? reject(err) : resolve()))
	})
	rmSync(GLOBAL_CONFIG_PATH, { force: true })
})

describe("integration: fetchPage with local HTTP server", () => {
	it("fetches a static HTML page", async () => {
		const result = await fetchPage(`${baseURL}/html`, { policy: PRIVATE_NETWORKS })
		expect(result.statusCode).toBe(200)
		expect(result.isHTML).toBe(true)
		expect(result.body).toContain("Hello World")
		expect(result.contentType).toContain("text/html")
	})

	it("fetches JSON content", async () => {
		const result = await fetchPage(`${baseURL}/json`, { policy: PRIVATE_NETWORKS })
		expect(result.isHTML).toBe(false)
		expect(result.contentType).toContain("application/json")
		const parsed = JSON.parse(result.body)
		expect(parsed.message).toBe("hello")
		expect(parsed.items).toEqual([1, 2, 3])
	})

	it("fetches plain text content", async () => {
		const result = await fetchPage(`${baseURL}/plain`, { policy: PRIVATE_NETWORKS })
		expect(result.isHTML).toBe(false)
		expect(result.body).toBe("Just plain text.")
	})

	it("follows redirects and reports final URL", async () => {
		const result = await fetchPage(`${baseURL}/redirect`, { policy: PRIVATE_NETWORKS })
		expect(result.statusCode).toBe(200)
		expect(result.finalURL).toContain("/html")
		expect(result.body).toContain("Hello World")
	})

	it("throws on 404", async () => {
		await expect(fetchPage(`${baseURL}/not-found`, { policy: PRIVATE_NETWORKS })).rejects.toThrow("HTTP 404")
	})

	it("throws on 500", async () => {
		await expect(fetchPage(`${baseURL}/server-error`, { policy: PRIVATE_NETWORKS })).rejects.toThrow("HTTP 500")
	})

	it("throws on binary content", async () => {
		await expect(fetchPage(`${baseURL}/binary`, { policy: PRIVATE_NETWORKS })).rejects.toThrow("binary")
	})

	it("throws on timeout", async () => {
		await expect(
			fetchPage(`${baseURL}/slow?delay=5000`, { policy: PRIVATE_NETWORKS, timeoutSeconds: 0.5 }),
		).rejects.toThrow(/timed out|Timeout/)
	}, 10_000)
})

describe.skipIf(!hasPlaywrightBrowsers)("integration: Playwright SPA rendering", () => {
	it("renders JavaScript-populated content in SPA page", async () => {
		const result = await fetchPage(`${baseURL}/spa`, { policy: PRIVATE_NETWORKS })
		expect(result.isHTML).toBe(true)
		// Playwright should have executed the JS, so the rendered content should be present
		expect(result.body).toContain("SPA Content Rendered")
		expect(result.body).toContain("This was rendered by JavaScript")
		// The "Loading..." placeholder should have been replaced
		expect(result.body).not.toContain(">Loading...</")
	})

	it("converts SPA content to markdown", async () => {
		const result = await fetchPage(`${baseURL}/spa`, { policy: PRIVATE_NETWORKS })
		const md = convertContent(result.body, result.finalURL, "markdown")

		expect(md).toContain("SPA Content Rendered")
		expect(md).toContain("This was rendered by JavaScript")
	})

	it("extracts SPA text content via format: text", async () => {
		const result = await fetchPage(`${baseURL}/spa`, { policy: PRIVATE_NETWORKS, format: "text" })

		// Playwright's textContent should capture the JS-rendered text
		expect(result.body).toContain("SPA Content Rendered")
		expect(result.body).toContain("This was rendered by JavaScript")
	})
})

describe.skipIf(!hasPlaywrightBrowsers)("integration: Playwright egress guard", () => {
	const network = createTestNetwork()
	let pool: browserPool.BrowserPool
	let publicServer: CountingServer
	let internalServer: CountingServer
	let webSockets: WebSocketServer
	let publicHandler: RequestListener
	let publicBaseURL: string
	let webSocketConnections: number

	beforeAll(async () => {
		publicHandler = (_request, response) => response.end("ok")
		publicServer = await startCountingServer((request, response) => publicHandler(request, response))
		internalServer = await startCountingServer()
		publicBaseURL = `http://public.test:${publicServer.port}`
		network.setRecords("public.test", [PUBLIC_ADDRESS])
		network.route(PUBLIC_ADDRESS, publicServer.port, publicServer.port)

		webSocketConnections = 0
		webSockets = new WebSocketServer({ host: "127.0.0.1", port: 0 })
		await new Promise<void>((resolve, reject) => {
			webSockets.once("listening", resolve)
			webSockets.once("error", reject)
		})
		webSockets.on("connection", (socket) => {
			webSocketConnections += 1
			socket.on("message", (message) => socket.send(`echo:${message.toString()}`))
		})
		const webSocketAddress = webSockets.address()
		if (webSocketAddress === null || typeof webSocketAddress === "string") {
			throw new Error("WebSocket test server has no TCP port")
		}
		network.route(PUBLIC_ADDRESS, 80, webSocketAddress.port)

		pool = new browserPool.BrowserPool({
			startProxy: () =>
				startEgressProxy({
					dial: { lookup: network.lookup, connect: network.connect, proxyEnv: {} },
				}),
		})
	}, 30_000)

	beforeEach(() => {
		publicHandler = (_request, response) => response.end("ok")
	})

	describe("a dial failure in the guard reads like the native path, not like the site's error", () => {
		const REFUSING_ADDRESS = "93.184.215.15"

		beforeAll(async () => {
			const closed = createServer()
			const closedPort = await listenOnLoopback(closed)
			await new Promise<void>((resolve) => closed.close(() => resolve()))
			network.setRecords("refusing.test", [REFUSING_ADDRESS])
			network.route(REFUSING_ADDRESS, 80, closedPort)
			network.route(REFUSING_ADDRESS, 443, closedPort)
		})

		it.each([
			["http", "http://missing.test/docs", 'DNS error: could not resolve hostname for "http://missing.test/docs"'],
			["https", "https://missing.test/docs", 'DNS error: could not resolve hostname for "https://missing.test/docs"'],
			["http", "http://refusing.test/docs", 'Connection refused: "http://refusing.test/docs"'],
			["https", "https://refusing.test/docs", 'Connection refused: "https://refusing.test/docs"'],
		])(
			"%s: %s",
			async (_, url, message) => {
				const error = await fetchPage(url, {
					policy: PUBLIC_ONLY,
					timeoutSeconds: 15,
					getBrowser: () => pool.getBrowser(),
				}).catch((caught: unknown) => caught)

				expect(error).toBeInstanceOf(FetchError)
				if (!(error instanceof FetchError)) throw error
				expect(error.category).toBe("network")
				expect(error.message).toBe(message)
			},
			30_000,
		)

		it("a 502 from the site stays an HTTP 502", async () => {
			publicHandler = (_request, response) => {
				response.writeHead(502, { "Content-Type": "text/plain" })
				response.end("upstream says 502")
			}

			const error = await fetchPage(`${publicBaseURL}/broken`, {
				policy: PUBLIC_ONLY,
				timeoutSeconds: 15,
				getBrowser: () => pool.getBrowser(),
			}).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(FetchError)
			if (!(error instanceof FetchError)) throw error
			expect(error.category).toBe("http")
			expect(error.message).toBe(`HTTP 502 Bad Gateway fetching "${publicBaseURL}/broken"`)
		}, 30_000)
	})

	afterAll(async () => {
		await pool.shutdown()
		await new Promise<void>((resolve, reject) => {
			webSockets.close((error) => (error ? reject(error) : resolve()))
		})
		await internalServer.close()
		await publicServer.close()
	})

	it("a public page with img, fetch, iframe and WebSocket to an internal server renders, and the internal server gets zero requests", async () => {
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(`<!DOCTYPE html><html><body>
				<h1>Public page rendered</h1>
				<img src="http://127.0.0.1:${internalServer.port}/image.png">
				<iframe src="http://127.0.0.1:${internalServer.port}/frame"></iframe>
				<script>
					fetch("http://127.0.0.1:${internalServer.port}/fetch").catch(() => {});
					const socket = new WebSocket("ws://127.0.0.1:${internalServer.port}/socket");
					socket.onerror = () => {};
				</script>
			</body></html>`)
		}

		const result = await fetchPage(`${publicBaseURL}/subresources`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
		})

		expect(result.statusCode).toBe(200)
		expect(result.body).toContain("Public page rendered")
		expect(internalServer.connections).toBe(0)
		expect(internalServer.requests).toEqual([])
	}, 15_000)

	it("loopback subresources still go through the guard when PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK is set", async () => {
		vi.stubEnv("PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK", "1")
		try {
			publicHandler = (_request, response) => {
				response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
				response.end(`<!DOCTYPE html><html><body>
					<h1>Public page rendered</h1>
					<img src="http://127.0.0.1:${internalServer.port}/image.png">
					<script>fetch("http://127.0.0.1:${internalServer.port}/fetch").catch(() => {});</script>
				</body></html>`)
			}

			const result = await fetchPage(`${publicBaseURL}/env-bypass`, {
				policy: PUBLIC_ONLY,
				getBrowser: () => pool.getBrowser(),
			})

			expect(result.body).toContain("Public page rendered")
			expect(internalServer.connections).toBe(0)
			expect(internalServer.requests).toEqual([])
		} finally {
			vi.unstubAllEnvs()
		}
	}, 15_000)

	it("goto → 302 → internal returns the blocked error, and the internal server gets zero requests", async () => {
		const internalURL = `http://127.0.0.1:${internalServer.port}/private`
		publicHandler = (_request, response) => {
			response.writeHead(302, { Location: internalURL })
			response.end()
		}

		const error = await fetchPage(`${publicBaseURL}/redirect-internal`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("blocked")
		expect(error.message).toBe(`redirect to "${internalURL}" blocked: 127.0.0.1 (loopback).\n${OPT_IN_HINT}`)
		expect(internalServer.connections).toBe(0)
	}, 15_000)

	function navigateAfterLoad(target: string): string {
		return `<!DOCTYPE html><html><body><h1>Public start page</h1><script>
			window.addEventListener("load", () => setTimeout(() => { location.href = ${JSON.stringify(target)} }, 50));
		</script></body></html>`
	}

	it("a script navigation to a plain-http internal URL after load fails with the block, not the proxy page", async () => {
		const internalURL = `http://127.0.0.1:${internalServer.port}/private`
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(navigateAfterLoad(internalURL))
		}

		const error = await fetchPage(`${publicBaseURL}/navigate-internal`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("blocked")
		expect(error.message).toBe(`redirect to "${internalURL}" blocked: 127.0.0.1 (loopback).\n${OPT_IN_HINT}`)
		expect(internalServer.connections).toBe(0)
	}, 15_000)

	it("a script navigation to an https private URL after load fails with the block, not the browser error page", async () => {
		const privateURL = "https://10.0.0.5/admin"
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(navigateAfterLoad(privateURL))
		}

		const error = await fetchPage(`${publicBaseURL}/navigate-private`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
			format: "text",
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("blocked")
		expect(error.message).toBe(`redirect to "${privateURL}" blocked: 10.0.0.5 (private network).\n${OPT_IN_HINT}`)
		expect(network.connectCalls).not.toContainEqual(expect.objectContaining({ host: "10.0.0.5" }))
	}, 15_000)

	it("a script navigation to an allowed URL after load returns the new page and its URL", async () => {
		publicHandler = (request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			if (request.url === "/next") {
				response.end("<!DOCTYPE html><html><body><h1>Second page</h1></body></html>")
				return
			}
			response.end(navigateAfterLoad(`${publicBaseURL}/next`))
		}

		const result = await fetchPage(`${publicBaseURL}/navigate-public`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
		})

		expect(result.statusCode).toBe(200)
		expect(result.finalURL).toBe(`${publicBaseURL}/next`)
		expect(result.body).toContain("Second page")
		expect(result.body).not.toContain("Public start page")
	}, 15_000)

	it("a script navigation to an error page after load fails with an HTTP error", async () => {
		publicHandler = (request, response) => {
			if (request.url === "/gone") {
				response.writeHead(404, { "Content-Type": "text/html; charset=utf-8" })
				response.end("<!DOCTYPE html><html><body><h1>Missing page</h1></body></html>")
				return
			}
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(navigateAfterLoad(`${publicBaseURL}/gone`))
		}

		const error = await fetchPage(`${publicBaseURL}/navigate-missing`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
		}).catch((e: unknown) => e)

		expect(error).toBeInstanceOf(FetchError)
		expect(error).toMatchObject({
			category: "http",
			message: `HTTP 404 Not Found fetching "${publicBaseURL}/navigate-missing" (the page navigated to "${publicBaseURL}/gone")`,
		})
	}, 15_000)

	it("an allowed ws:// connection from the page works through the proxy", async () => {
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(`<!DOCTYPE html><html><body><div id="ws-status">pending</div><script>
				const socket = new WebSocket("ws://public.test/socket");
				socket.onopen = () => socket.send("hello through proxy");
				socket.onmessage = (event) => {
					document.getElementById("ws-status").textContent = event.data;
				};
			</script></body></html>`)
		}

		const result = await fetchPage(`${publicBaseURL}/websocket`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
		})

		expect(result.body).toContain("echo:hello through proxy")
		expect(webSocketConnections).toBe(1)
		expect(network.connectCalls).toContainEqual({ host: PUBLIC_ADDRESS, port: 80 })
	}, 15_000)

	it("a blocked fetch does not turn a concurrent fetch's real 403 on the same host into a block message", async () => {
		const forbiddenServer = await startCountingServer((_request, response) => {
			response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
			response.end("forbidden by the site")
		})
		try {
			const privateURL = `http://127.0.0.1:${forbiddenServer.port}/private`
			const [strictFetch, optInFetch] = await Promise.all([
				fetchPage(privateURL, { policy: PUBLIC_ONLY, getBrowser: () => pool.getBrowser() }).catch(
					(caught: unknown) => caught,
				),
				fetchPage(privateURL, { policy: PRIVATE_NETWORKS, getBrowser: () => pool.getBrowser() }).catch(
					(caught: unknown) => caught,
				),
			])

			expect(strictFetch).toBeInstanceOf(FetchError)
			if (!(strictFetch instanceof FetchError)) throw strictFetch
			expect(strictFetch.category).toBe("blocked")
			expect(strictFetch.message).toBe(`Blocked: 127.0.0.1 (loopback).\n${OPT_IN_HINT}`)
			expect(optInFetch).toBeInstanceOf(FetchError)
			if (!(optInFetch instanceof FetchError)) throw optInFetch
			expect(optInFetch.category).toBe("http")
			expect(optInFetch.message).toBe(`HTTP 403 Forbidden fetching "${privateURL}"`)
			expect(forbiddenServer.requests).toEqual(["GET /private"])
		} finally {
			await forbiddenServer.close()
		}
	}, 30_000)

	it("a page keeps its navigation block after more than 64 other blocked hosts, and drops it on close", async () => {
		const blockedHosts = Array.from(
			{ length: 70 },
			(_, index) => `10.0.${Math.floor(index / 250)}.${(index % 250) + 1}`,
		)
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end(
				`<!DOCTYPE html><html><body><h1>Many blocked images</h1>${blockedHosts
					.map((host) => `<img src="http://${host}/pixel.png">`)
					.join("")}</body></html>`,
			)
		}
		const internalURL = `http://127.0.0.1:${internalServer.port}/private`
		const browser = await pool.getBrowser()
		if (!browser) throw new Error("expected a pooled browser")
		const pooledPage = await browser.newPage(PUBLIC_ONLY)
		try {
			await pooledPage.page.goto(internalURL)
			await pooledPage.page.goto(`${publicBaseURL}/many-blocked-images`, { waitUntil: "load" })

			for (const host of blockedHosts) expect(pooledPage.blockFor(host)?.reason).toBe("private network")
			expect(pooledPage.blockFor("127.0.0.1")).toEqual({
				host: "127.0.0.1",
				address: "127.0.0.1",
				reason: "loopback",
				optInHelps: true,
			})
		} finally {
			await pooledPage.close()
		}

		expect(pooledPage.blockFor("127.0.0.1")).toBeUndefined()
		expect(pooledPage.blockFor(blockedHosts[0])).toBeUndefined()
		expect(internalServer.connections).toBe(0)
	}, 30_000)

	it("two pages open at the same time each get their own policy for the same private URL", async () => {
		const privateServer = await startCountingServer((_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end("<!DOCTYPE html><html><body><h1>Private page</h1></body></html>")
		})
		try {
			const privateURL = `http://127.0.0.1:${privateServer.port}/private`
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")
			const strictPage = await browser.newPage(PUBLIC_ONLY)
			const optInPage = await browser.newPage(PRIVATE_NETWORKS)
			try {
				const [strictResult, optInResult] = await Promise.all([
					strictPage.page.goto(privateURL).then((response) => ({ status: response?.status() })),
					optInPage.page.goto(privateURL).then((response) => ({ status: response?.status() })),
				])

				// Plain http goes through the proxy in absolute form, so the block shows as the proxy's 403.
				expect(strictResult).toEqual({ status: 403 })
				expect(await strictPage.page.textContent("body")).toBe("Blocked by web_fetch network policy.")
				expect(optInResult).toEqual({ status: 200 })
				expect(await optInPage.page.textContent("h1")).toBe("Private page")
				expect(privateServer.requests).toEqual(["GET /private"])
			} finally {
				await strictPage.close()
				await optInPage.close()
			}

			// The same through fetchPage, with both fetches in flight together.
			const [strictFetch, optInFetch] = await Promise.all([
				fetchPage(privateURL, { policy: PUBLIC_ONLY, getBrowser: () => pool.getBrowser() }).catch(
					(caught: unknown) => caught,
				),
				fetchPage(privateURL, { policy: PRIVATE_NETWORKS, getBrowser: () => pool.getBrowser() }),
			])

			expect(strictFetch).toBeInstanceOf(FetchError)
			if (!(strictFetch instanceof FetchError)) throw strictFetch
			expect(strictFetch.category).toBe("blocked")
			expect(optInFetch.statusCode).toBe(200)
			expect(optInFetch.body).toContain("Private page")
			expect(privateServer.requests).toEqual(["GET /private", "GET /private"])
		} finally {
			await privateServer.close()
		}
	}, 30_000)

	it("the browser path names a broken HTTP_PROXY instead of an empty 502", async () => {
		const brokenPool = new browserPool.BrowserPool({
			startProxy: () =>
				startEgressProxy({
					dial: {
						lookup: network.lookup,
						connect: network.connect,
						proxyEnv: { httpProxy: "socks5://user:secret@proxy.example:1080", httpProxySource: "HTTP_PROXY" },
					},
				}),
		})
		try {
			const error = await fetchPage(`http://public.test:${publicServer.port}/`, {
				policy: PUBLIC_ONLY,
				getBrowser: () => brokenPool.getBrowser(),
			}).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(FetchError)
			if (!(error instanceof FetchError)) throw error
			expect(error.category).toBe("network")
			expect(error.message).toContain("HTTP_PROXY")
		} finally {
			await brokenPool.shutdown()
		}
	}, 30_000)

	it("a redirect from http to https with a broken HTTPS_PROXY names HTTPS_PROXY", async () => {
		publicHandler = (_request, response) => {
			response.writeHead(302, { Location: `https://public.test:${publicServer.port}/dest` })
			response.end()
		}
		const brokenPool = new browserPool.BrowserPool({
			startProxy: () =>
				startEgressProxy({
					dial: {
						lookup: network.lookup,
						connect: network.connect,
						proxyEnv: { httpsProxy: "http://us%zzer:pw@127.0.0.1:1", httpsProxySource: "HTTPS_PROXY" },
					},
				}),
		})
		try {
			const error = await fetchPage(`http://public.test:${publicServer.port}/start`, {
				policy: PUBLIC_ONLY,
				getBrowser: () => brokenPool.getBrowser(),
			}).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(FetchError)
			if (!(error instanceof FetchError)) throw error
			expect(error.category).toBe("network")
			expect(error.message).toContain("HTTPS_PROXY")
		} finally {
			await brokenPool.shutdown()
		}
	}, 30_000)
})

describe.skipIf(!hasPlaywrightBrowsers)("integration: Chromium behind a divergent upstream proxy", () => {
	const network = createTestNetwork()
	let pool: browserPool.BrowserPool
	let upstream: FakeUpstreamProxy
	let publicServer: CountingServer
	let internalServer: CountingServer
	let publicHandler: RequestListener

	beforeAll(async () => {
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			response.end("<!DOCTYPE html><html><body><h1>Checked public route</h1></body></html>")
		}
		publicServer = await startCountingServer((request, response) => publicHandler(request, response))
		internalServer = await startCountingServer()
		upstream = await startFakeUpstreamProxy()
		network.setRecords("public.test", [PUBLIC_ADDRESS])
		upstream.route("public.test", internalServer.port)
		upstream.route(PUBLIC_ADDRESS, publicServer.port)
		pool = new browserPool.BrowserPool({
			startProxy: () =>
				startEgressProxy({
					dial: {
						lookup: network.lookup,
						connect: network.connect,
						proxyEnv: {
							httpProxy: `http://127.0.0.1:${upstream.port}`,
							httpsProxy: `http://127.0.0.1:${upstream.port}`,
						},
					},
				}),
		})
	}, 30_000)

	afterAll(async () => {
		await pool.shutdown()
		await upstream.close()
		await internalServer.close()
		await publicServer.close()
	})

	it("uses numeric HTTP CONNECT, preserves the original Host, and never connects to the hostname sink", async () => {
		let receivedHost: string | undefined
		publicHandler = (request, response) => {
			receivedHost = request.headers.host
			const expectedHost = `public.test:${publicServer.port}`
			response.writeHead(receivedHost === expectedHost ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" })
			response.end("<!DOCTYPE html><html><body><h1>Checked public route</h1></body></html>")
		}
		const beforeInternalConnections = internalServer.connections

		const result = await fetchPage(`http://public.test:${publicServer.port}/page?q=1`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
		})

		expect(result.body).toContain("Checked public route")
		expect(receivedHost).toBe(`public.test:${publicServer.port}`)
		expect(upstream.connects).toContain(`${PUBLIC_ADDRESS}:${publicServer.port}`)
		expect(upstream.connects).not.toContain(`public.test:${publicServer.port}`)
		expect(upstream.forwards).toEqual([])
		expect(internalServer.connections).toBe(beforeInternalConnections)
		expect(internalServer.requests).toEqual([])
	}, 30_000)

	it("uses numeric CONNECT, preserves SNI, verifies the certificate, and never connects to the hostname sink", async () => {
		const tlsServer = await startCountingServer(
			(_request, response) => response.end("<!DOCTYPE html><html><body>secure</body></html>"),
			{ tls: true },
		)
		upstream.route(PUBLIC_ADDRESS, tlsServer.port)
		const beforeInternalConnections = internalServer.connections
		try {
			const error = await fetchPage(`https://public.test:${tlsServer.port}/secure`, {
				policy: PUBLIC_ONLY,
				getBrowser: () => pool.getBrowser(),
			}).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(FetchError)
			if (!(error instanceof FetchError)) throw error
			expect(error.category).toBe("network")
			expect(error.message).toContain("ERR_CERT_AUTHORITY_INVALID")
			expect(upstream.connects).toContain(`${PUBLIC_ADDRESS}:${tlsServer.port}`)
			expect(upstream.connects).not.toContain(`public.test:${tlsServer.port}`)
			expect(tlsServer.clientHelloServernames).toEqual(["public.test"])
			// Chromium must still reject the self-signed test certificate rather than ignoring verification.
			expect(tlsServer.servernames).toEqual([])
			expect(internalServer.connections).toBe(beforeInternalConnections)
			expect(internalServer.requests).toEqual([])
		} finally {
			await tlsServer.close()
		}
	}, 30_000)

	it("fails local DNS without any upstream or origin connection for either HTTP scheme", async () => {
		upstream.route("missing.test", internalServer.port)
		const beforeUpstreamConnections = upstream.connections
		const beforeInternalConnections = internalServer.connections

		for (const scheme of ["http", "https"]) {
			const error = await fetchPage(`${scheme}://missing.test:${publicServer.port}/missing`, {
				policy: PUBLIC_ONLY,
				getBrowser: () => pool.getBrowser(),
			}).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(FetchError)
			if (!(error instanceof FetchError)) throw error
			expect(error.category).toBe("network")
			expect(error.message).toContain("DNS error")
		}
		expect(upstream.connections).toBe(beforeUpstreamConnections)
		expect(internalServer.connections).toBe(beforeInternalConnections)
		expect(internalServer.requests).toEqual([])
	}, 30_000)

	it("fails closed on refused numeric HTTP CONNECT without a hostname or absolute-form retry", async () => {
		upstream.respondWith(403)
		const beforeForwards = upstream.forwards.length
		const beforeConnects = upstream.connects.length
		const beforeInternalConnections = internalServer.connections

		const error = await fetchPage(`http://public.test:${publicServer.port}/refused`, {
			policy: PUBLIC_ONLY,
			getBrowser: () => pool.getBrowser(),
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		if (!(error instanceof FetchError)) throw error
		expect(error.category).toBe("http")
		expect(error.message).toContain("502")
		expect(upstream.connects.slice(beforeConnects)).toEqual([`${PUBLIC_ADDRESS}:${publicServer.port}`])
		expect(upstream.connects).not.toContain(`public.test:${publicServer.port}`)
		expect(upstream.forwards).toHaveLength(beforeForwards)
		expect(internalServer.connections).toBe(beforeInternalConnections)
		expect(internalServer.requests).toEqual([])
	}, 30_000)
})

describe("integration: fetchPage + convertContent with format parameter", () => {
	it("returns markdown with boilerplate stripped and URLs resolved", async () => {
		const result = await fetchPage(`${baseURL}/rich`, { policy: PRIVATE_NETWORKS })
		const md = convertContent(result.body, result.finalURL, "markdown")

		// Content is present
		expect(md).toContain("Documentation")
		expect(md).toContain("Getting Started")
		expect(md).toContain("`init()`")
		expect(md).toContain("*important*")
		expect(md).toContain("**bold text**")

		// Code block preserved
		expect(md).toContain("```")
		expect(md).toContain('import { init } from "lib"')

		// Relative URLs resolved to absolute
		expect(md).toContain(`${baseURL}/api/reference`)
		expect(md).toContain(`${baseURL}/images/diagram.png`)

		// Absolute external URLs preserved
		expect(md).toContain("https://external.example.com/guide")

		// Boilerplate stripped
		expect(md).not.toContain("tracking") // script
		expect(md).not.toContain("sans-serif") // style
		expect(md).not.toContain("Copyright") // footer
		expect(md).not.toContain("ads.example.com") // iframe
		expect(md).not.toContain("circle") // svg
		expect(md).not.toContain("Enable JavaScript") // noscript

		// Header and aside preserved
		expect(md).toContain("Header Section")
		expect(md).toContain("sidebar is preserved")
	})

	it("returns plain text with boilerplate stripped", async () => {
		const result = await fetchPage(`${baseURL}/rich`, { policy: PRIVATE_NETWORKS })
		const text = convertContent(result.body, result.finalURL, "text")

		// Content present as plain text
		expect(text).toContain("Documentation")
		expect(text).toContain("Getting Started")
		expect(text).toContain("init()")
		expect(text).toContain("important")

		// No HTML tags
		expect(text).not.toContain("<")
		expect(text).not.toContain(">")

		// Boilerplate stripped
		expect(text).not.toContain("tracking")
		expect(text).not.toContain("Copyright")

		// Preserved sections
		expect(text).toContain("Header Section")
		expect(text).toContain("sidebar is preserved")
	})

	it("returns raw HTML unchanged for html format", async () => {
		const result = await fetchPage(`${baseURL}/rich`, { policy: PRIVATE_NETWORKS })
		const html = convertContent(result.body, result.finalURL, "html")

		// Exact passthrough — content converter returns the HTML it received
		expect(html).toBe(result.body)
	})

	it("does not convert non-HTML content regardless of format", async () => {
		const result = await fetchPage(`${baseURL}/json`, { policy: PRIVATE_NETWORKS })
		expect(result.isHTML).toBe(false)

		// Non-HTML content should be returned as-is regardless of format
		const asMarkdown = result.isHTML ? convertContent(result.body, result.finalURL, "markdown") : result.body
		const asText = result.isHTML ? convertContent(result.body, result.finalURL, "text") : result.body

		expect(asMarkdown).toBe(result.body)
		expect(asText).toBe(result.body)
	})
})

describe("integration: redirect final URL in metadata", () => {
	it("includes Final URL in metadata when redirect occurs", async () => {
		let toolExecute!: (
			id: string,
			params: Record<string, unknown>,
		) => Promise<{ content: { type: string; text: string }[]; details: unknown }>

		const mockPi = {
			registerTool: (tool: { execute: typeof toolExecute }) => {
				toolExecute = tool.execute
			},
			on: () => {},
		} as unknown as ExtensionAPI
		webFetchExtension(mockPi)

		const result = await toolExecute?.("call-1", {
			url: `${baseURL}/redirect`,
			format: "markdown",
		})

		const text = result.content[0].text
		expect(text).toContain(`URL: ${baseURL}/redirect`)
		expect(text).toContain("Final URL:")
		expect(text).toContain("/html")
		expect(text).toContain("Hello World")
	})
})

describe("integration: web_fetch tool handler — timeout and truncation", () => {
	let toolExecute!: (
		id: string,
		params: Record<string, unknown>,
	) => Promise<{ content: { type: string; text: string }[]; details: unknown }>

	beforeAll(() => {
		const mockPi = {
			registerTool: (tool: { execute: typeof toolExecute }) => {
				toolExecute = tool.execute
			},
			on: () => {},
		} as unknown as ExtensionAPI
		webFetchExtension(mockPi)
	})

	it("respects custom timeout for slow endpoint", async () => {
		const result = await toolExecute("call-1", {
			url: `${baseURL}/slow?delay=5000`,
			timeout: 0.5,
		})

		expect(result.content[0].text).toContain("Error:")
		expect(result.content[0].text).toMatch(/timed out|Timeout/)
	}, 10_000)

	it("succeeds when timeout is long enough for slow endpoint", async () => {
		const result = await toolExecute("call-1", {
			url: `${baseURL}/slow?delay=100`,
			timeout: 10,
		})

		expect(result.content[0].text).toContain("URL:")
		expect(result.content[0].text).toContain("Slow response")
		expect(result.content[0].text).not.toContain("Error:")
	}, 15_000)

	it("truncates large response with notice in metadata", async () => {
		const result = await toolExecute("call-1", {
			url: `${baseURL}/large`,
			format: "markdown",
		})

		const text = result.content[0].text

		// Should have truncation metadata
		expect(text).toContain("Truncated: content truncated to 100,000 of")
		// Should have truncation notice at end
		expect(text).toContain("[Content truncated: showing 100,000 of")
		// Characters count should be the total, not truncated
		expect(text).toMatch(/Characters: \d{3},\d{3}/)
		// Should still contain the beginning of content
		expect(text).toContain("Large Page")
	}, 15_000)

	it("does not truncate responses under 100K characters", async () => {
		const result = await toolExecute("call-1", {
			url: `${baseURL}/html`,
			format: "markdown",
		})

		const text = result.content[0].text

		expect(text).not.toContain("Truncated:")
		expect(text).not.toContain("[Content truncated")
		expect(text).toContain("Hello World")
	})
})

describe("integration: session-scoped cache", () => {
	let toolExecute!: (
		id: string,
		params: Record<string, unknown>,
	) => Promise<{ content: { type: string; text: string }[]; details: unknown }>

	beforeAll(() => {
		const mockPi = {
			registerTool: (tool: { execute: typeof toolExecute }) => {
				toolExecute = tool.execute
			},
			on: () => {},
		} as unknown as ExtensionAPI
		webFetchExtension(mockPi)
	})

	beforeEach(() => {
		cacheClear()
	})

	it("second fetch of same URL returns cache hit without re-fetching", async () => {
		const first = await toolExecute("call-1", {
			url: `${baseURL}/html`,
			format: "markdown",
		})
		expect(first.content[0].text).toContain("Cache: miss")

		const second = await toolExecute("call-2", {
			url: `${baseURL}/html`,
			format: "markdown",
		})
		expect(second.content[0].text).toContain("Cache: hit")
		// Content should be the same (minus the cache status which differs only in stored version)
		expect(second.content[0].text).toContain("Hello World")
	})

	it("different formats for same URL are cached separately", async () => {
		await toolExecute("call-1", {
			url: `${baseURL}/html`,
			format: "markdown",
		})

		// Same URL, different format — should be a miss
		const textResult = await toolExecute("call-2", {
			url: `${baseURL}/html`,
			format: "text",
		})
		expect(textResult.content[0].text).toContain("Cache: miss")
		expect(textResult.content[0].text).toContain("Format: text")

		// Now text format should hit
		const textHit = await toolExecute("call-3", {
			url: `${baseURL}/html`,
			format: "text",
		})
		expect(textHit.content[0].text).toContain("Cache: hit")
	})

	it("cache is cleared by cacheClear (session shutdown)", async () => {
		await toolExecute("call-1", {
			url: `${baseURL}/html`,
			format: "markdown",
		})
		expect(cacheSize()).toBeGreaterThan(0)

		cacheClear()
		expect(cacheSize()).toBe(0)

		// After clearing, next fetch should be a miss
		const result = await toolExecute("call-2", {
			url: `${baseURL}/html`,
			format: "markdown",
		})
		expect(result.content[0].text).toContain("Cache: miss")
	})

	it("errors are not cached", async () => {
		await toolExecute("call-1", {
			url: `${baseURL}/not-found`,
			format: "markdown",
		})
		// The 404 should not be cached
		const sizeAfterError = cacheSize()

		const result = await toolExecute("call-2", {
			url: `${baseURL}/not-found`,
			format: "markdown",
		})
		// Still an error, still a miss
		expect(result.content[0].text).toContain("Error:")
		expect(cacheSize()).toBe(sizeAfterError)
	})
})

describe("integration: native fetch fallback when Playwright is unavailable", () => {
	let getBrowserSpy: ReturnType<typeof vi.spyOn>

	beforeAll(() => {
		// Force native fetch path by making getBrowser return null
		getBrowserSpy = vi.spyOn(browserPool, "getBrowser").mockResolvedValue(null)
	})

	afterAll(() => {
		getBrowserSpy.mockRestore()
	})

	it("fetches static HTML via native fetch and includes fallback warning", async () => {
		const result = await fetchPage(`${baseURL}/html`, { policy: PRIVATE_NETWORKS })

		expect(result.statusCode).toBe(200)
		expect(result.isHTML).toBe(true)
		expect(result.body).toContain("Hello World")
		expect(result.fallbackWarning).toBeDefined()
		expect(result.fallbackWarning).toContain("Playwright is not installed")
		expect(result.fallbackWarning).toContain("npx playwright install chromium")
	})

	it("fallback warning appears in tool handler metadata", async () => {
		let toolExecute!: (
			id: string,
			params: Record<string, unknown>,
		) => Promise<{ content: { type: string; text: string }[]; details: unknown }>

		const mockPi = {
			registerTool: (tool: { execute: typeof toolExecute }) => {
				toolExecute = tool.execute
			},
			on: () => {},
		} as unknown as ExtensionAPI
		webFetchExtension(mockPi)

		const result = await toolExecute?.("call-1", {
			url: `${baseURL}/html`,
			format: "markdown",
		})

		const text = result.content[0].text
		expect(text).toContain("Playwright is not installed")
		expect(text).toContain("npx playwright install chromium")
		expect(text).toContain("Hello World")
	})

	it("does not render SPA JavaScript content via native fetch", async () => {
		const result = await fetchPage(`${baseURL}/spa`, { policy: PRIVATE_NETWORKS })
		expect(result.isHTML).toBe(true)
		// Native fetch returns raw HTML — JS is not executed, so the placeholder
		// is still inside the app div (Playwright would have replaced it).
		expect(result.body).toContain(">Loading...</div>")
		// The script source is present but was never executed
		expect(result.body).toContain("<script>")
		expect(result.fallbackWarning).toBeDefined()
	})

	it("follows redirects via native fetch", async () => {
		const result = await fetchPage(`${baseURL}/redirect`, { policy: PRIVATE_NETWORKS })
		expect(result.finalURL).toContain("/html")
		expect(result.body).toContain("Hello World")
		expect(result.fallbackWarning).toBeDefined()
	})
})
