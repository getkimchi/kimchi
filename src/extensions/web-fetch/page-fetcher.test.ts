import type http from "node:http"
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest"

interface MockMainDowngrade {
	fromURL?: string
	toURL: string
	unverifiedPredecessor?: boolean
}

const downgradeGuardMock = vi.hoisted(() => ({
	current: undefined as MockMainDowngrade | undefined,
	tooLarge: false,
	setupError: undefined as unknown,
	close: vi.fn(async () => {}),
	install: vi.fn(),
}))

vi.mock("./https-downgrade-guard.js", () => ({
	installHTTPSDowngradeGuard: downgradeGuardMock.install,
}))

beforeEach(() => {
	downgradeGuardMock.current = undefined
	downgradeGuardMock.tooLarge = false
	downgradeGuardMock.setupError = undefined
	downgradeGuardMock.close.mockClear()
	downgradeGuardMock.install.mockReset()
	downgradeGuardMock.install.mockImplementation(async () => {
		if (downgradeGuardMock.setupError) throw downgradeGuardMock.setupError
		return {
			mainNavigationDowngrade: () => downgradeGuardMock.current,
			mainResponseTooLarge: () => downgradeGuardMock.tooLarge,
			waitForMainResponseTooLarge: () =>
				downgradeGuardMock.tooLarge ? Promise.resolve() : new Promise<void>(() => {}),
			close: downgradeGuardMock.close,
		}
	})
})

vi.mock("./egress/http-client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./egress/http-client.js")>()),
	httpGet: vi.fn(),
}))

// Mock browser-pool to control Playwright availability.
vi.mock("./browser-pool.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./browser-pool.js")>()),
	getBrowser: vi.fn(),
}))

import { normalizeHost } from "../../utils/url.js"
import { EgressProxyStartError, getBrowser } from "./browser-pool.js"
import { startCountingServer } from "./egress/__fixtures__/servers.js"
import { type EgressBlock, EgressBlockedError, OPT_IN_HINT } from "./egress/errors.js"
import { HttpClientError, type HttpGetResult, httpGet } from "./egress/http-client.js"
import type { EgressPolicy } from "./egress/policy.js"
import type { DialFailure } from "./egress/proxy.js"
import { FetchError, fetchPage } from "./page-fetcher.js"

const getBrowserMock = getBrowser as unknown as MockInstance
const httpGetMock = httpGet as unknown as MockInstance
const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }

describe("fetchPage — native fetch fallback", () => {
	beforeEach(() => {
		// Simulate Playwright not installed — getBrowser returns null.
		getBrowserMock.mockResolvedValue(null)
		httpGetMock.mockReset()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	function mockResponse(body: string, init?: ResponseInit & { url?: string }): HttpGetResult {
		const headers = new Headers(init?.headers)
		if (!headers.has("content-type")) {
			headers.set("content-type", "text/html; charset=utf-8")
		}
		return {
			body,
			contentType: headers.get("content-type") ?? "",
			statusCode: init?.status ?? 200,
			statusText: init?.statusText ?? "OK",
			finalURL: init?.url ?? "",
		}
	}

	async function withNativeServer(handler: http.RequestListener, run: (url: string) => Promise<void>): Promise<void> {
		const server = await startCountingServer(handler)
		try {
			await run(`http://127.0.0.1:${server.port}`)
		} finally {
			await server.close()
		}
	}

	describe("successful fetches", () => {
		it("returns HTML body with metadata", async () => {
			httpGetMock.mockResolvedValue(mockResponse("<h1>Hello</h1>", { url: "https://example.com/" }))

			const result = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })
			expect(result.body).toBe("<h1>Hello</h1>")
			expect(result.contentType).toBe("text/html; charset=utf-8")
			expect(result.statusCode).toBe(200)
			expect(result.isHTML).toBe(true)
		})

		it("passes on hosts the HTTP client reached without an address check", async () => {
			httpGetMock.mockResolvedValue({
				...mockResponse("<h1>Hello</h1>", { url: "http://corp.test/" }),
				uncheckedHosts: ["corp.test"],
			})

			const result = await fetchPage("http://corp.test/", { policy: PUBLIC_ONLY })

			expect(result.uncheckedHosts).toEqual(["corp.test"])
		})

		it("leaves out unchecked hosts when the HTTP client reports none", async () => {
			httpGetMock.mockResolvedValue(mockResponse("<h1>Hello</h1>", { url: "https://example.com/" }))

			const result = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })

			expect(result).not.toHaveProperty("uncheckedHosts")
		})

		it("returns final URL after redirect", async () => {
			httpGetMock.mockResolvedValue(mockResponse("<p>Redirected</p>", { url: "https://example.com/final" }))

			const result = await fetchPage("https://example.com/old", { policy: PUBLIC_ONLY })
			expect(result.finalURL).toBe("https://example.com/final")
		})

		it("returns JSON content as-is", async () => {
			const json = '{"key": "value"}'
			httpGetMock.mockResolvedValue(
				mockResponse(json, {
					headers: { "content-type": "application/json" },
					url: "https://api.example.com/data",
				}),
			)

			const result = await fetchPage("https://api.example.com/data", { policy: PUBLIC_ONLY })
			expect(result.body).toBe(json)
			expect(result.isHTML).toBe(false)
		})

		it("returns XML content as-is", async () => {
			const xml = "<root><item>1</item></root>"
			httpGetMock.mockResolvedValue(
				mockResponse(xml, {
					headers: { "content-type": "application/xml" },
					url: "https://example.com/feed.xml",
				}),
			)

			const result = await fetchPage("https://example.com/feed.xml", { policy: PUBLIC_ONLY })
			expect(result.body).toBe(xml)
			expect(result.isHTML).toBe(false)
		})

		it("returns plain text as-is", async () => {
			httpGetMock.mockResolvedValue(
				mockResponse("Hello, world!", {
					headers: { "content-type": "text/plain" },
					url: "https://example.com/file.txt",
				}),
			)

			const result = await fetchPage("https://example.com/file.txt", { policy: PUBLIC_ONLY })
			expect(result.body).toBe("Hello, world!")
			expect(result.isHTML).toBe(false)
		})

		it("includes fallback warning when using native fetch", async () => {
			httpGetMock.mockResolvedValue(mockResponse("<h1>Hello</h1>", { url: "https://example.com/" }))

			const result = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })
			expect(result.fallbackWarning).toBeDefined()
			expect(result.fallbackWarning).toContain("Playwright is not installed")
			expect(result.fallbackWarning).toContain("npx playwright install chromium")
		})
	})

	describe("HTTP errors", () => {
		it("throws FetchError for 404", async () => {
			httpGetMock.mockResolvedValue(
				mockResponse("Not Found", { status: 404, statusText: "Not Found", url: "https://example.com/missing" }),
			)

			await expect(fetchPage("https://example.com/missing", { policy: PUBLIC_ONLY })).rejects.toThrow(FetchError)
			await expect(fetchPage("https://example.com/missing", { policy: PUBLIC_ONLY })).rejects.toThrow("HTTP 404")
		})

		it("throws FetchError for 500", async () => {
			httpGetMock.mockResolvedValue(
				mockResponse("Internal Server Error", {
					status: 500,
					statusText: "Internal Server Error",
					url: "https://example.com/error",
				}),
			)

			try {
				await fetchPage("https://example.com/error", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("http")
				expect((err as FetchError).message).toContain("500")
			}
		})

		it("throws FetchError for 403", async () => {
			httpGetMock.mockResolvedValue(
				mockResponse("Forbidden", { status: 403, statusText: "Forbidden", url: "https://example.com/" }),
			)

			try {
				await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("http")
			}
		})
	})

	describe("network errors", () => {
		it("categorizes DNS failure", async () => {
			httpGetMock.mockRejectedValue(new HttpClientError("dns", "getaddrinfo ENOTFOUND no-such-host.example"))

			try {
				await fetchPage("https://no-such-host.example/", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("network")
				expect((err as FetchError).message).toContain("DNS")
			}
		})

		it("categorizes connection refused", async () => {
			httpGetMock.mockRejectedValue(new HttpClientError("network", "connect ECONNREFUSED"))

			try {
				await fetchPage("https://example.com:12345/", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("network")
				expect((err as FetchError).message).toContain("Connection refused")
			}
		})

		it("categorizes connection reset", async () => {
			httpGetMock.mockRejectedValue(new HttpClientError("network", "read ECONNRESET"))

			try {
				await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("network")
				expect((err as FetchError).message).toContain("Connection reset")
			}
		})

		it("categorizes generic network error", async () => {
			httpGetMock.mockRejectedValue(new HttpClientError("network", "Something weird happened"))

			try {
				await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("network")
			}
		})

		it("native path: a blocked request becomes FetchError blocked with the policy message", async () => {
			httpGetMock.mockRejectedValue(
				new EgressBlockedError({
					host: "127.0.0.1",
					address: "127.0.0.1",
					reason: "private network",
					optInHelps: true,
				}),
			)

			const error = await fetchPage("http://127.0.0.1/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

			expect(error).toBeInstanceOf(FetchError)
			expect((error as FetchError).category).toBe("blocked")
			expect((error as FetchError).message).toBe(`Blocked: 127.0.0.1 (private network).\n${OPT_IN_HINT}`)
		})

		it("native path: a DNS error keeps the DNS message", async () => {
			httpGetMock.mockRejectedValue(new HttpClientError("dns", "queryA ENOTFOUND private.example"))

			const error = await fetchPage("https://private.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

			expect(error).toBeInstanceOf(FetchError)
			expect((error as FetchError).category).toBe("network")
			expect((error as FetchError).message).toBe('DNS error: could not resolve hostname for "https://private.example/"')
		})
	})

	it("native path: a cancelled request becomes FetchError cancelled", async () => {
		httpGetMock.mockRejectedValue(new HttpClientError("cancelled", "Request cancelled"))

		const error = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("cancelled")
		expect((error as FetchError).message).toBe('Fetch of "https://example.com/" was cancelled')
	})

	it("native path: a redirect error becomes FetchError http", async () => {
		httpGetMock.mockRejectedValue(new HttpClientError("redirect", "Too many redirects"))

		const error = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("http")
		expect((error as FetchError).message).toBe("Too many redirects")
	})

	it("native path: a 404 image response keeps HTTP error precedence", async () => {
		const { httpGet: realHttpGet } =
			await vi.importActual<typeof import("./egress/http-client.js")>("./egress/http-client.js")
		httpGetMock.mockImplementation(realHttpGet)

		await withNativeServer(
			(_request, response) => {
				response.writeHead(404, "Not Found", { "Content-Type": "image/png" })
				response.end("not an image")
			},
			async (baseURL) => {
				const url = `${baseURL}/missing`
				const error = await fetchPage(url, { policy: { allowPrivateNetworks: true } }).catch((err: unknown) => err)

				expect(error).toBeInstanceOf(FetchError)
				expect((error as FetchError).category).toBe("http")
				expect((error as FetchError).message).toBe(`HTTP 404 Not Found fetching "${url}"`)
			},
		)
	})

	it("native path: a response without Content-Type is rejected as octet-stream", async () => {
		const { httpGet: realHttpGet } =
			await vi.importActual<typeof import("./egress/http-client.js")>("./egress/http-client.js")
		httpGetMock.mockImplementation(realHttpGet)

		await withNativeServer(
			(_request, response) => {
				response.writeHead(200, "OK")
				response.end("headerless")
			},
			async (baseURL) => {
				const error = await fetchPage(`${baseURL}/headerless`, {
					policy: { allowPrivateNetworks: true },
				}).catch((err: unknown) => err)

				expect(error).toBeInstanceOf(FetchError)
				expect((error as FetchError).category).toBe("binary")
				expect((error as FetchError).message).toBe(
					`Unsupported binary content-type "application/octet-stream" for "${baseURL}/headerless". Only text-based content is supported`,
				)
			},
		)
	})

	it("native path: passes the policy and limits to httpGet", async () => {
		httpGetMock.mockResolvedValue(mockResponse("<h1>Hello</h1>", { url: "https://example.com/" }))
		const signal = new AbortController().signal
		const policy: EgressPolicy = { allowPrivateNetworks: true }

		await fetchPage("https://example.com/", { policy, timeoutSeconds: 2, signal })

		expect(httpGetMock).toHaveBeenCalledWith("https://example.com/", {
			policy,
			timeoutMs: 2000,
			maxBytes: 5 * 1024 * 1024,
			maxRetries: 4,
			signal,
			headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
			rejectContentType: expect.any(Function),
		})
		const rejectContentType = httpGetMock.mock.calls[0]?.[1].rejectContentType as (
			contentType: string,
		) => string | undefined
		expect(rejectContentType("image/png")).toBe(
			'Unsupported binary content-type "image/png" for "https://example.com/". Only text-based content is supported',
		)
		expect(rejectContentType("text/html")).toBeUndefined()
		expect(rejectContentType("")).toBe(
			'Unsupported binary content-type "application/octet-stream" for "https://example.com/". Only text-based content is supported',
		)
	})

	describe("timeout handling", () => {
		it("throws timeout error when request exceeds timeout", async () => {
			httpGetMock.mockRejectedValue(new HttpClientError("timeout", "Request timed out after 50 ms"))

			try {
				await fetchPage("https://slow.example.com/", { policy: PUBLIC_ONLY, timeoutSeconds: 0.05 })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("timeout")
				expect((err as FetchError).message).toContain("timed out")
			}
		})
	})

	describe("binary content rejection", () => {
		it("rejects image/png", async () => {
			httpGetMock.mockRejectedValue(
				new HttpClientError(
					"binary",
					'Unsupported binary content-type "image/png" for "https://example.com/image.png". Only text-based content is supported',
				),
			)

			try {
				await fetchPage("https://example.com/image.png", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("binary")
				expect((err as FetchError).message).toContain("binary")
			}
		})

		it("rejects application/pdf", async () => {
			httpGetMock.mockRejectedValue(
				new HttpClientError(
					"binary",
					'Unsupported binary content-type "application/pdf" for "https://example.com/doc.pdf". Only text-based content is supported',
				),
			)

			try {
				await fetchPage("https://example.com/doc.pdf", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("binary")
			}
		})

		it("rejects application/octet-stream", async () => {
			httpGetMock.mockRejectedValue(
				new HttpClientError(
					"binary",
					'Unsupported binary content-type "application/octet-stream" for "https://example.com/file.bin". Only text-based content is supported',
				),
			)

			try {
				await fetchPage("https://example.com/file.bin", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("binary")
			}
		})
	})

	describe("response size limits", () => {
		it("rejects response when Content-Length exceeds 5MB", async () => {
			httpGetMock.mockRejectedValue(new HttpClientError("too_large", "Response exceeds 5242880 bytes"))

			try {
				await fetchPage("https://example.com/huge", { policy: PUBLIC_ONLY })
				expect.unreachable("should have thrown")
			} catch (err) {
				expect(err).toBeInstanceOf(FetchError)
				expect((err as FetchError).category).toBe("too_large")
				expect((err as FetchError).message).toContain("5MB")
			}
		})
	})
})

it("a proxy start failure becomes a clear network error", async () => {
	const proxyError = new EgressProxyStartError(new Error("listen EACCES"))
	const getBrowser = vi.fn().mockRejectedValue(proxyError)
	httpGetMock.mockClear()

	const error = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY, getBrowser }).catch(
		(err: unknown) => err,
	)

	expect(error).toBeInstanceOf(FetchError)
	expect((error as FetchError).category).toBe("network")
	expect((error as FetchError).message).toBe("Could not start the web_fetch network guard: listen EACCES")
	expect(httpGetMock).not.toHaveBeenCalled()
})

it("a proxy start failure with a non-Error cause still gives a message", async () => {
	const proxyError = new EgressProxyStartError("boom")
	const getBrowser = vi.fn().mockRejectedValue(proxyError)
	httpGetMock.mockClear()

	const error = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY, getBrowser }).catch(
		(err: unknown) => err,
	)

	expect(error).toBeInstanceOf(FetchError)
	expect((error as FetchError).category).toBe("network")
	expect((error as FetchError).message).toBe("Could not start the web_fetch network guard: boom")
	expect(httpGetMock).not.toHaveBeenCalled()
})

const PRIVATE_EXAMPLE_BLOCK: EgressBlock = { host: "private.example", reason: "private network", optInHelps: true }
const LOOPBACK_HOP_BLOCK: EgressBlock = {
	host: "127.0.0.1",
	address: "127.0.0.1",
	reason: "private network",
	optInHelps: true,
}

describe("fetchPage — Playwright path", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	function mockPage(overrides: {
		gotoResponse?: {
			status?: number
			statusText?: string
			headers?: Record<string, string>
			body?: Buffer
		}
		url?: string
		content?: string
		textContent?: string
		gotoError?: Error
		/**
		 * `afterLoad` requests fire during the networkidle wait, like a script navigation.
		 * `status` emits a response for the request; without it the request got no response.
		 */
		requests?: Array<{
			url: string
			navigation?: boolean
			mainFrame?: boolean
			afterLoad?: boolean
			status?: number
			statusText?: string
		}>
		/** page.url() once the networkidle wait is over. */
		urlAfterLoad?: string
		blocks?: EgressBlock[]
		/** Proxy config error messages keyed by normalized host. */
		proxyErrors?: Record<string, string>
		/** Dial failure kinds keyed by normalized host. */
		dialFailures?: Record<string, DialFailure>
		/** Hosts the proxy reached without a local address check. Cleared on close, like a released registration. */
		uncheckedHosts?: string[]
		downgrade?: MockMainDowngrade
		downgradeAfterLoad?: MockMainDowngrade
		tooLarge?: boolean
		tooLargeAfterLoad?: boolean
		downgradeGuardSetupError?: Error
		onGoto?: () => void
		onResponseBody?: () => void
	}) {
		downgradeGuardMock.current = overrides.downgrade
		downgradeGuardMock.tooLarge = overrides.tooLarge ?? false
		downgradeGuardMock.setupError = overrides.downgradeGuardSetupError
		interface MockRequest {
			url(): string
			isNavigationRequest(): boolean
			frame(): unknown
		}
		interface MockNavigationResponse {
			request(): MockRequest
			status(): number
			statusText(): string
		}

		const requestListeners = new Set<(request: MockRequest) => void>()
		const responseListeners = new Set<(response: MockNavigationResponse) => void>()
		const mainFrame = {}
		const subFrame = {}
		let gotoRequest: MockRequest = { url: () => "", isNavigationRequest: () => true, frame: () => mainFrame }

		const resp = overrides.gotoResponse ?? {}
		const mockResponse = {
			status: () => resp.status ?? 200,
			statusText: () => resp.statusText ?? "OK",
			headers: () => resp.headers ?? { "content-type": "text/html; charset=utf-8" },
			body: vi.fn(() => {
				overrides.onResponseBody?.()
				return Promise.resolve(resp.body ?? Buffer.from(""))
			}),
			request: () => gotoRequest,
		}

		function emitRequests(afterLoad: boolean): void {
			for (const request of overrides.requests ?? []) {
				if ((request.afterLoad ?? false) !== afterLoad) continue
				const mockRequest: MockRequest = {
					url: () => request.url,
					isNavigationRequest: () => request.navigation ?? true,
					frame: () => (request.mainFrame === false ? subFrame : mainFrame),
				}
				if (!afterLoad && mockRequest.isNavigationRequest() && mockRequest.frame() === mainFrame) {
					gotoRequest = mockRequest
				}
				for (const listener of requestListeners) listener(mockRequest)
				const status = request.status
				if (status !== undefined) {
					const statusText = request.statusText ?? ""
					for (const listener of responseListeners) {
						listener({ request: () => mockRequest, status: () => status, statusText: () => statusText })
					}
				}
			}
		}

		let currentURL = overrides.url ?? "https://example.com/"
		const page = {
			goto: vi.fn().mockImplementation(async () => {
				overrides.onGoto?.()
				emitRequests(false)
				if (overrides.gotoError) throw overrides.gotoError
				return mockResponse
			}),
			on: vi.fn().mockImplementation((event: string, listener: never) => {
				if (event === "request") requestListeners.add(listener)
				if (event === "response") responseListeners.add(listener)
				return page
			}),
			mainFrame: vi.fn().mockReturnValue(mainFrame),
			url: vi.fn(() => currentURL),
			content: vi.fn().mockResolvedValue(overrides.content ?? "<html><body><h1>Test</h1></body></html>"),
			textContent: vi.fn().mockResolvedValue(overrides.textContent ?? "Test"),
			waitForLoadState: vi.fn().mockImplementation(async () => {
				emitRequests(true)
				if (overrides.downgradeAfterLoad) downgradeGuardMock.current = overrides.downgradeAfterLoad
				if (overrides.tooLargeAfterLoad) downgradeGuardMock.tooLarge = true
				if (overrides.urlAfterLoad !== undefined) currentURL = overrides.urlAfterLoad
			}),
			close: vi.fn().mockResolvedValue(undefined),
		}
		const blocks = overrides.blocks ?? []
		const proxyErrors = overrides.proxyErrors ?? {}
		const dialFailures = overrides.dialFailures ?? {}
		let uncheckedHosts = overrides.uncheckedHosts ?? []
		const pooledPage = {
			page,
			proxyCredentials: { username: "test", password: "test" },
			blockFor: vi.fn((host: string) => blocks.find((block) => normalizeHost(block.host) === normalizeHost(host))),
			proxyErrorFor: vi.fn((host: string) => proxyErrors[normalizeHost(host)]),
			dialFailureFor: vi.fn((host: string) => dialFailures[normalizeHost(host)]),
			uncheckedHosts: vi.fn(() => [...uncheckedHosts]),
			close: vi.fn().mockImplementation(async () => {
				uncheckedHosts = []
				await page.close()
			}),
		}

		const browser = {
			newPage: vi.fn().mockResolvedValue(pooledPage),
		}

		getBrowserMock.mockResolvedValue(browser)

		return { browser, page, pooledPage, mockResponse }
	}

	it("passes the native response cap into the browser network guard", async () => {
		const { page, pooledPage } = mockPage({})

		await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })

		expect(downgradeGuardMock.install).toHaveBeenCalledWith(
			page,
			"https://example.com/",
			pooledPage.proxyCredentials,
			5 * 1024 * 1024,
		)
	})

	it("returns HTML content via Playwright", async () => {
		const { page } = mockPage({
			content: "<html><body><h1>Hello Playwright</h1></body></html>",
		})

		const result = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })
		expect(result.body).toBe("<html><body><h1>Hello Playwright</h1></body></html>")
		expect(result.isHTML).toBe(true)
		expect(result.fallbackWarning).toBeUndefined()
		expect(page.close).toHaveBeenCalled()
		expect(downgradeGuardMock.close).toHaveBeenCalledOnce()
	})

	it("surfaces recorded overflow when page.goto rejects and never extracts HTML", async () => {
		const { page } = mockPage({ tooLarge: true, gotoError: new Error("net::ERR_ABORTED") })

		const error = await fetchPage("https://example.com/large", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect(error).toMatchObject({
			category: "too_large",
			message: 'Response too large: response exceeds the 5MB limit for "https://example.com/large"',
		})
		expect(page.content).not.toHaveBeenCalled()
		expect(page.textContent).not.toHaveBeenCalled()
	})

	it("reports recorded overflow as too_large even when a block or dial failure is recorded for the document host", async () => {
		mockPage({
			tooLarge: true,
			gotoError: new Error("net::ERR_ABORTED"),
			requests: [{ url: "https://private.example/large" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
			dialFailures: { "private.example": "refused" },
		})

		const error = await fetchPage("https://private.example/large", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect(error).toMatchObject({ category: "too_large" })
	})

	it("surfaces recorded overflow after a successful page.goto before HTML extraction", async () => {
		const { page } = mockPage({ tooLarge: true })

		const error = await fetchPage("https://example.com/large", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect((error as FetchError).category).toBe("too_large")
		expect(page.content).not.toHaveBeenCalled()
		expect(page.textContent).not.toHaveBeenCalled()
	})

	it("checks overflow after networkidle before text extraction", async () => {
		const { page } = mockPage({ tooLargeAfterLoad: true })

		const error = await fetchPage("https://example.com/large", {
			policy: PUBLIC_ONLY,
			format: "text",
		}).catch((caught: unknown) => caught)

		expect((error as FetchError).category).toBe("too_large")
		expect(page.textContent).not.toHaveBeenCalled()
		expect(page.content).not.toHaveBeenCalled()
	})

	it("ends the networkidle wait as soon as the guard reports overflow", async () => {
		const { page } = mockPage({})
		page.waitForLoadState.mockImplementation(() => new Promise<void>(() => {}))
		// The overflow arrives only after page.goto settled, during the networkidle wait.
		const overflow = new Promise<void>((resolve) => {
			setTimeout(() => {
				downgradeGuardMock.tooLarge = true
				resolve()
			}, 50)
		})
		downgradeGuardMock.install.mockImplementation(async () => ({
			mainNavigationDowngrade: () => undefined,
			mainResponseTooLarge: () => downgradeGuardMock.tooLarge,
			waitForMainResponseTooLarge: () => overflow,
			close: downgradeGuardMock.close,
		}))

		const started = Date.now()
		const error = await fetchPage("https://example.com/large", { policy: PUBLIC_ONLY, timeoutSeconds: 30 }).catch(
			(caught: unknown) => caught,
		)

		expect((error as FetchError).category).toBe("too_large")
		expect(Date.now() - started).toBeLessThan(5_000)
		expect(page.waitForLoadState).toHaveBeenCalledWith("networkidle", expect.any(Object))
		expect(page.content).not.toHaveBeenCalled()
		expect(page.textContent).not.toHaveBeenCalled()
	})

	it("checks overflow before a non-HTML response.body call", async () => {
		const { page, mockResponse } = mockPage({
			tooLarge: true,
			gotoResponse: { headers: { "content-type": "text/plain" } },
		})

		const error = await fetchPage("https://example.com/large.txt", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect((error as FetchError).category).toBe("too_large")
		expect(mockResponse.body).not.toHaveBeenCalled()
		expect(page.content).not.toHaveBeenCalled()
	})

	it("does not remap a late overflow to binary for an unknown non-HTML type", async () => {
		const { mockResponse } = mockPage({
			gotoResponse: { headers: { "content-type": "application/x-custom" } },
			onResponseBody: () => {
				downgradeGuardMock.tooLarge = true
			},
		})

		const error = await fetchPage("https://example.com/large", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect((error as FetchError).category).toBe("too_large")
		expect(mockResponse.body).toHaveBeenCalledOnce()
	})

	const MAIN_DOWNGRADE: MockMainDowngrade = {
		fromURL: "https://public.example/start",
		toURL: "http://public.example/plain",
	}

	it("maps a recorded main downgrade to an HTTP FetchError when page.goto rejects", async () => {
		mockPage({ downgrade: MAIN_DOWNGRADE, gotoError: new Error("net::ERR_BLOCKED_BY_CLIENT") })

		const error = await fetchPage("https://public.example/start", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect(error).toMatchObject({
			category: "http",
			message:
				'Blocked HTTPS to HTTP navigation from "https://public.example/start" to "http://public.example/plain" while fetching "https://public.example/start"',
		})
	})

	it("surfaces a recorded main downgrade even if page.goto returns a successful response", async () => {
		const { page } = mockPage({ downgrade: MAIN_DOWNGRADE })

		const error = await fetchPage("https://public.example/start", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("http")
		expect(page.content).not.toHaveBeenCalled()
	})

	it("surfaces a main downgrade recorded only during later script-navigation handling", async () => {
		const { page } = mockPage({
			requests: [
				{ url: "https://public.example/start", status: 200 },
				{ url: "http://public.example/plain", afterLoad: true },
			],
			downgradeAfterLoad: MAIN_DOWNGRADE,
			urlAfterLoad: "chrome-error://chromewebdata/",
		})

		const error = await fetchPage("https://public.example/start", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("http")
		expect((error as FetchError).message).toContain("https://public.example/start")
		expect(page.content).not.toHaveBeenCalled()
	})

	it("keeps an existing navigation block ahead of the downgrade error", async () => {
		mockPage({
			downgrade: MAIN_DOWNGRADE,
			gotoError: new Error("net::ERR_FAILED"),
			requests: [{ url: "https://private.example/" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const error = await fetchPage("https://private.example/", { policy: PUBLIC_ONLY }).catch(
			(caught: unknown) => caught,
		)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
	})

	it("fails closed before page.goto when guard setup fails", async () => {
		const { page, pooledPage } = mockPage({ downgradeGuardSetupError: new Error("Fetch.enable failed") })

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("network")
		expect((error as FetchError).message).toContain("Fetch.enable failed")
		expect(page.goto).not.toHaveBeenCalled()
		expect(pooledPage.close).toHaveBeenCalledOnce()
	})

	describe("hosts reached without an address check", () => {
		it("returns them for an HTML page", async () => {
			mockPage({ uncheckedHosts: ["corp.test"] })

			const result = await fetchPage("https://corp.test/", { policy: PUBLIC_ONLY })

			expect(result.uncheckedHosts).toEqual(["corp.test"])
		})

		it("returns them for format: text", async () => {
			mockPage({ uncheckedHosts: ["corp.test", "cdn.corp.test"] })

			const result = await fetchPage("https://corp.test/", { policy: PUBLIC_ONLY, format: "text" })

			expect(result.uncheckedHosts).toEqual(["corp.test", "cdn.corp.test"])
		})

		it("returns them for a non-HTML text response", async () => {
			mockPage({
				gotoResponse: { headers: { "content-type": "application/json" }, body: Buffer.from("{}") },
				uncheckedHosts: ["corp.test"],
			})

			const result = await fetchPage("https://corp.test/data.json", { policy: PUBLIC_ONLY })

			expect(result.uncheckedHosts).toEqual(["corp.test"])
		})

		it("returns them for an unknown non-binary content type", async () => {
			mockPage({
				gotoResponse: { headers: { "content-type": "application/x-custom" }, body: Buffer.from("raw") },
				uncheckedHosts: ["corp.test"],
			})

			const result = await fetchPage("https://corp.test/raw", { policy: PUBLIC_ONLY })

			expect(result.uncheckedHosts).toEqual(["corp.test"])
		})

		it("leaves the field out when every address was checked", async () => {
			mockPage({})

			const result = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })

			expect(result).not.toHaveProperty("uncheckedHosts")
		})
	})

	it("passes the caller's policy to the browser page", async () => {
		const { browser } = mockPage({})
		const policy: EgressPolicy = { allowPrivateNetworks: true }

		await fetchPage("https://example.com/", { policy })

		expect(browser.newPage).toHaveBeenCalledOnce()
		expect(browser.newPage).toHaveBeenCalledWith(policy)
	})

	it("passes a strict policy to the browser page", async () => {
		const { browser } = mockPage({})

		await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })

		expect(browser.newPage).toHaveBeenCalledWith(PUBLIC_ONLY)
	})

	it("uses page.textContent for format: text", async () => {
		const { page } = mockPage({
			textContent: "Hello plain text from Playwright",
		})

		const result = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY, format: "text" })
		expect(result.body).toBe("Hello plain text from Playwright")
		expect(page.textContent).toHaveBeenCalledWith("body")
		expect(page.content).not.toHaveBeenCalled()
	})

	it("uses page.content for format: markdown", async () => {
		const { page } = mockPage({
			content: "<html><body><h1>Markdown source</h1></body></html>",
		})

		const result = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY, format: "markdown" })
		expect(result.body).toContain("Markdown source")
		expect(page.content).toHaveBeenCalled()
		expect(page.textContent).not.toHaveBeenCalled()
	})

	it("uses page.content for format: html", async () => {
		const { page } = mockPage({
			content: "<html><body><h1>Raw HTML</h1></body></html>",
		})

		const result = await fetchPage("https://example.com/", { policy: PUBLIC_ONLY, format: "html" })
		expect(result.body).toContain("Raw HTML")
		expect(page.content).toHaveBeenCalled()
	})

	it("reports final URL from Playwright page", async () => {
		mockPage({
			url: "https://example.com/final-destination",
		})

		const result = await fetchPage("https://example.com/redirect", { policy: PUBLIC_ONLY })
		expect(result.finalURL).toBe("https://example.com/final-destination")
	})

	it("throws FetchError on HTTP error", async () => {
		mockPage({
			gotoResponse: { status: 404, statusText: "Not Found" },
		})

		try {
			await fetchPage("https://example.com/missing", { policy: PUBLIC_ONLY })
			expect.unreachable("should have thrown")
		} catch (err) {
			expect(err).toBeInstanceOf(FetchError)
			expect((err as FetchError).category).toBe("http")
			expect((err as FetchError).message).toContain("404")
		}
	})

	it("Playwright path: a proxy-blocked main navigation becomes a blocked error, not a network error", async () => {
		const { pooledPage } = mockPage({
			gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
			requests: [{ url: "https://private.example/" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const error = await fetchPage("https://private.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(`Blocked: "private.example" (private network).\n${OPT_IN_HINT}`)
		expect(pooledPage.blockFor).toHaveBeenCalledWith("private.example")
	})

	it.each([
		["no trailing slash", "https://private.example"],
		["upper-case host", "https://PRIVATE.example/"],
		["default port", "https://private.example:443/"],
		// Chromium leaves the fragment out of request URLs.
		["fragment", "https://private.example/#section"],
		["empty fragment", "https://private.example/#"],
	])("Playwright path: a blocked URL with %s is not reported as a redirect", async (_, requestedURL) => {
		mockPage({
			gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
			requests: [{ url: "https://private.example/" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const error = await fetchPage(requestedURL, { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(`Blocked: "private.example" (private network).\n${OPT_IN_HINT}`)
	})

	it("Playwright path: a redirect from a URL with a fragment is still reported as a redirect", async () => {
		mockPage({
			gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
			requests: [{ url: "https://private.example/next" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const error = await fetchPage("https://private.example/start#section", { policy: PUBLIC_ONLY }).catch(
			(err: unknown) => err,
		)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(
			`redirect to "https://private.example/next" blocked: "private.example" (private network).\n${OPT_IN_HINT}`,
		)
	})

	it("Playwright path: the navigation block is found among many other blocked hosts on the page", async () => {
		const subresourceBlocks = Array.from({ length: 100 }, (_, index) => ({
			host: `tracker-${index}.example`,
			reason: "private network",
			optInHelps: true,
		}))
		mockPage({
			gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
			requests: [{ url: "https://private.example/" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK, ...subresourceBlocks],
		})

		const error = await fetchPage("https://private.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(`Blocked: "private.example" (private network).\n${OPT_IN_HINT}`)
	})

	it("Playwright path: concurrent fetches each read only the blocks of their own page", async () => {
		const blocked = mockPage({
			gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
			requests: [{ url: "https://private.example/" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})
		const allowed = mockPage({
			gotoResponse: { status: 403, statusText: "Forbidden" },
			requests: [{ url: "https://private.example/public" }],
		})
		getBrowserMock.mockResolvedValue({
			newPage: vi.fn().mockResolvedValueOnce(blocked.pooledPage).mockResolvedValueOnce(allowed.pooledPage),
		})

		const [blockedError, allowedError] = await Promise.all([
			fetchPage("https://private.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err),
			fetchPage("https://private.example/public", { policy: PUBLIC_ONLY }).catch((err: unknown) => err),
		])

		expect((blockedError as FetchError).category).toBe("blocked")
		expect((blockedError as FetchError).message).toBe(`Blocked: "private.example" (private network).\n${OPT_IN_HINT}`)
		expect((allowedError as FetchError).category).toBe("http")
		expect((allowedError as FetchError).message).toBe('HTTP 403 Forbidden fetching "https://private.example/public"')
	})

	it("Playwright path: a proxy 403 on the main navigation becomes a blocked error", async () => {
		mockPage({
			gotoResponse: { status: 403, statusText: "Forbidden" },
			requests: [{ url: "https://private.example/" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const error = await fetchPage("https://private.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(`Blocked: "private.example" (private network).\n${OPT_IN_HINT}`)
	})

	it("Playwright path: a real 403 without a recent block stays an http error", async () => {
		mockPage({
			gotoResponse: { status: 403, statusText: "Forbidden" },
			requests: [{ url: "https://public.example/" }],
		})

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("http")
		expect((error as FetchError).message).toBe('HTTP 403 Forbidden fetching "https://public.example/"')
	})

	const PROXY_ERROR_MSG =
		'HTTP_PROXY uses the unsupported proxy scheme "socks5://". Only HTTP and HTTPS proxies are supported. Use the form http://host:port or https://host:port.'

	it("Playwright path: a navigation that fails with a recorded proxy error reports the proxy setting", async () => {
		mockPage({
			gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
			requests: [{ url: "http://public.example/" }],
			proxyErrors: { "public.example": PROXY_ERROR_MSG },
		})

		const error = await fetchPage("http://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("network")
		expect((error as FetchError).message).toBe(PROXY_ERROR_MSG)
	})

	it("Playwright path: a 502 navigation with a recorded proxy error reports the proxy setting", async () => {
		mockPage({
			gotoResponse: { status: 502, statusText: "Bad Gateway" },
			requests: [{ url: "http://public.example/" }],
			proxyErrors: { "public.example": PROXY_ERROR_MSG },
		})

		const error = await fetchPage("http://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("network")
		expect((error as FetchError).message).toBe(PROXY_ERROR_MSG)
	})

	it("Playwright path: a 502 without a recorded proxy error gives an HTTP error", async () => {
		mockPage({
			gotoResponse: { status: 502, statusText: "Bad Gateway" },
			requests: [{ url: "http://public.example/" }],
		})

		const error = await fetchPage("http://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("http")
		expect((error as FetchError).message).toBe('HTTP 502 Bad Gateway fetching "http://public.example/"')
	})

	describe("Playwright path: a dial failure in the guard", () => {
		it.each([
			["dns", 'DNS error: could not resolve hostname for "https://missing.example/docs"'],
			["refused", 'Connection refused: "https://missing.example/docs"'],
			["reset", 'Connection reset while fetching "https://missing.example/docs"'],
		] as const)("a failed tunnel with a %s failure reads like the native path", async (failure, message) => {
			mockPage({
				gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
				requests: [{ url: "https://missing.example/docs" }],
				dialFailures: { "missing.example": failure },
			})

			const error = await fetchPage("https://missing.example/docs", { policy: PUBLIC_ONLY }).catch(
				(err: unknown) => err,
			)

			expect(error).toBeInstanceOf(FetchError)
			expect((error as FetchError).category).toBe("network")
			expect((error as FetchError).message).toBe(message)
		})

		it("a 502 from the guard is reported as the DNS failure, not as HTTP 502", async () => {
			mockPage({
				gotoResponse: { status: 502, statusText: "Bad Gateway" },
				requests: [{ url: "http://missing.example/" }],
				dialFailures: { "missing.example": "dns" },
			})

			const error = await fetchPage("http://missing.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

			expect(error).toBeInstanceOf(FetchError)
			expect((error as FetchError).category).toBe("network")
			expect((error as FetchError).message).toBe('DNS error: could not resolve hostname for "http://missing.example/"')
		})

		it("a failed redirect hop is reported for the requested URL, like the native path", async () => {
			mockPage({
				gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
				requests: [{ url: "https://public.example/start" }, { url: "https://missing.example/next" }],
				dialFailures: { "missing.example": "dns" },
			})

			const error = await fetchPage("https://public.example/start", { policy: PUBLIC_ONLY }).catch(
				(err: unknown) => err,
			)

			expect((error as FetchError).message).toBe(
				'DNS error: could not resolve hostname for "https://public.example/start"',
			)
		})

		it("a script navigation to a host that failed is reported", async () => {
			mockPage({
				requests: [
					{ url: "https://public.example/", status: 200 },
					{ url: "https://missing.example/next", afterLoad: true },
				],
				dialFailures: { "missing.example": "dns" },
			})

			const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

			expect(error).toBeInstanceOf(FetchError)
			expect((error as FetchError).message).toBe('DNS error: could not resolve hostname for "https://public.example/"')
		})

		it("a failure on a subresource host does not fail the page", async () => {
			mockPage({
				requests: [{ url: "https://public.example/", status: 200 }],
				dialFailures: { "cdn.example": "dns" },
			})

			const result = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY })

			expect(result.statusCode).toBe(200)
		})

		it("a block on the same host takes precedence", async () => {
			mockPage({
				gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
				requests: [{ url: "https://private.example/" }],
				blocks: [PRIVATE_EXAMPLE_BLOCK],
				dialFailures: { "private.example": "dns" },
			})

			const error = await fetchPage("https://private.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

			expect((error as FetchError).category).toBe("blocked")
		})

		it("a proxy setting error on the same host takes precedence", async () => {
			mockPage({
				gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
				requests: [{ url: "https://public.example/" }],
				proxyErrors: { "public.example": PROXY_ERROR_MSG },
				dialFailures: { "public.example": "refused" },
			})

			const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

			expect((error as FetchError).message).toBe(PROXY_ERROR_MSG)
		})
	})

	it("Playwright path: a block takes precedence over a proxy error on the same host", async () => {
		mockPage({
			gotoResponse: { status: 403, statusText: "Forbidden" },
			requests: [{ url: "https://private.example/" }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
			proxyErrors: { "private.example": PROXY_ERROR_MSG },
		})

		const error = await fetchPage("https://private.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
	})

	it("Playwright path: a blocked redirect hop names the redirect URL", async () => {
		mockPage({
			gotoError: new Error("net::ERR_TUNNEL_CONNECTION_FAILED"),
			requests: [{ url: "https://public.example/start" }, { url: "http://127.0.0.1/private" }],
			blocks: [{ host: "public.example", reason: "private network", optInHelps: true }, LOOPBACK_HOP_BLOCK],
		})

		const error = await fetchPage("https://public.example/start", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(
			`redirect to "http://127.0.0.1/private" blocked: 127.0.0.1 (private network).\n${OPT_IN_HINT}`,
		)
	})

	it("Playwright path: a redirect block names the redirect URL when only the hop is blocked", async () => {
		mockPage({
			gotoResponse: { status: 403, statusText: "Forbidden" },
			requests: [{ url: "https://public.example/start" }, { url: "http://127.0.0.1/private" }],
			blocks: [LOOPBACK_HOP_BLOCK],
		})

		const error = await fetchPage("https://public.example/start", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(
			`redirect to "http://127.0.0.1/private" blocked: 127.0.0.1 (private network).\n${OPT_IN_HINT}`,
		)
	})

	it("Playwright path: a blocked subresource does not fail the page", async () => {
		mockPage({
			requests: [{ url: "https://public.example/" }, { url: "https://private.example/tracker.js", navigation: false }],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const result = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY })

		expect(result.statusCode).toBe(200)
		expect(result.body).toContain("<h1>Test</h1>")
	})

	it("Playwright path: a script navigation to a blocked host after load names that URL", async () => {
		const { page } = mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://private.example/", afterLoad: true },
			],
			urlAfterLoad: "chrome-error://chromewebdata/",
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(
			`redirect to "https://private.example/" blocked: "private.example" (private network).\n${OPT_IN_HINT}`,
		)
		expect(page.content).not.toHaveBeenCalled()
	})

	it("Playwright path: a script navigation to a blocked plain-http host after load is not returned as the proxy page", async () => {
		mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "http://127.0.0.1/private", afterLoad: true, status: 403 },
			],
			urlAfterLoad: "http://127.0.0.1/private",
			content: "<html><body>Blocked by web_fetch network policy.</body></html>",
			blocks: [LOOPBACK_HOP_BLOCK],
		})

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY, format: "text" }).catch(
			(err: unknown) => err,
		)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(
			`redirect to "http://127.0.0.1/private" blocked: 127.0.0.1 (private network).\n${OPT_IN_HINT}`,
		)
	})

	it("Playwright path: a script navigation that redirects to a blocked host names the blocked hop", async () => {
		mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://public.example/next", afterLoad: true, status: 302 },
				{ url: "https://private.example/", afterLoad: true },
			],
			urlAfterLoad: "chrome-error://chromewebdata/",
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect((error as FetchError).category).toBe("blocked")
		expect((error as FetchError).message).toBe(
			`redirect to "https://private.example/" blocked: "private.example" (private network).\n${OPT_IN_HINT}`,
		)
	})

	it("Playwright path: a script navigation to an allowed URL after load returns its content and URL", async () => {
		mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://public.example/next", afterLoad: true, status: 200 },
			],
			url: "https://public.example/",
			urlAfterLoad: "https://public.example/next",
			content: "<html><body><h1>Next page</h1></body></html>",
		})

		const result = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY })

		expect(result.finalURL).toBe("https://public.example/next")
		expect(result.body).toContain("Next page")
	})

	it("Playwright path: a script navigation to an error page after load fails with an HTTP error naming both URLs", async () => {
		const { page } = mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://public.example/gone", afterLoad: true, status: 404, statusText: "Not Found" },
			],
			urlAfterLoad: "https://public.example/gone",
			content: "<html><body><h1>Not Found</h1></body></html>",
		})

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((e: unknown) => e)

		expect(error).toBeInstanceOf(FetchError)
		expect(error).toMatchObject({
			category: "http",
			message:
				'HTTP 404 Not Found fetching "https://public.example/" (the page navigated to "https://public.example/gone")',
		})
		expect(page.content).not.toHaveBeenCalled()
	})

	it("Playwright path: a script navigation that redirects to a working page is not an HTTP error", async () => {
		mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://public.example/old", afterLoad: true, status: 301, statusText: "Moved Permanently" },
				{ url: "https://public.example/new", afterLoad: true, status: 200 },
			],
			urlAfterLoad: "https://public.example/new",
			content: "<html><body><h1>New page</h1></body></html>",
		})

		const result = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY })

		expect(result.finalURL).toBe("https://public.example/new")
		expect(result.body).toContain("New page")
	})

	it("Playwright path: a blocked script navigation keeps the block message, not an HTTP error", async () => {
		mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "http://127.0.0.1/private", afterLoad: true, status: 403, statusText: "Forbidden" },
			],
			urlAfterLoad: "http://127.0.0.1/private",
			blocks: [{ host: "127.0.0.1", address: "127.0.0.1", reason: "loopback", optInHelps: true }],
		})

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((e: unknown) => e)

		expect(error).toMatchObject({
			category: "blocked",
			message: expect.stringContaining('redirect to "http://127.0.0.1/private" blocked'),
		})
	})

	it("Playwright path: an allowed script navigation is not blamed for a subresource block on the same host", async () => {
		mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://cdn.example/page", afterLoad: true, status: 200 },
			],
			urlAfterLoad: "https://cdn.example/page",
			content: "<html><body><h1>CDN page</h1></body></html>",
			blocks: [{ host: "cdn.example", reason: "private network", optInHelps: true }],
		})

		const result = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY })

		expect(result.finalURL).toBe("https://cdn.example/page")
		expect(result.body).toContain("CDN page")
	})

	it("Playwright path: blocks from the initial navigation are not reported after a later allowed navigation", async () => {
		mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://private.example/tracker.js", navigation: false },
				{ url: "https://public.example/next", afterLoad: true, status: 200 },
			],
			urlAfterLoad: "https://public.example/next",
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const result = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY })

		expect(result.finalURL).toBe("https://public.example/next")
		expect(result.statusCode).toBe(200)
	})

	it("Playwright path: a subframe navigation to a blocked host after load does not fail the page", async () => {
		mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://private.example/frame", afterLoad: true, mainFrame: false },
			],
			blocks: [PRIVATE_EXAMPLE_BLOCK],
		})

		const result = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY })

		expect(result.body).toContain("<h1>Test</h1>")
	})

	it("Playwright path: a page that ends on a browser error page without a block is a network error", async () => {
		const { page } = mockPage({
			requests: [
				{ url: "https://public.example/", status: 200 },
				{ url: "https://down.example/", afterLoad: true },
			],
			urlAfterLoad: "chrome-error://chromewebdata/",
		})

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY }).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(FetchError)
		expect((error as FetchError).category).toBe("network")
		expect((error as FetchError).message).toBe(
			'Network error fetching "https://public.example/": the page navigated to "https://down.example/", which did not load',
		)
		expect(page.content).not.toHaveBeenCalled()
	})

	it("Playwright path: a page that ends on a non-http URL without a navigation request names that URL", async () => {
		mockPage({
			requests: [{ url: "https://public.example/", status: 200 }],
			urlAfterLoad: "about:blank",
		})

		const error = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY, format: "text" }).catch(
			(err: unknown) => err,
		)

		expect((error as FetchError).category).toBe("network")
		expect((error as FetchError).message).toBe(
			'Network error fetching "https://public.example/": the page navigated to "about:blank", which did not load',
		)
	})

	it("Playwright path: without a later navigation the final URL is read after the networkidle wait", async () => {
		mockPage({
			requests: [{ url: "https://public.example/", status: 200 }],
			url: "https://public.example/",
			urlAfterLoad: "https://public.example/#section",
		})

		const result = await fetchPage("https://public.example/", { policy: PUBLIC_ONLY })

		expect(result.finalURL).toBe("https://public.example/#section")
		expect(result.body).toContain("<h1>Test</h1>")
	})

	it("Playwright path: a non-HTML response keeps the URL read before any wait", async () => {
		const { page } = mockPage({
			gotoResponse: { headers: { "content-type": "text/plain" }, body: Buffer.from("plain") },
			url: "https://public.example/file.txt",
		})

		const result = await fetchPage("https://public.example/file.txt", { policy: PUBLIC_ONLY })

		expect(result.finalURL).toBe("https://public.example/file.txt")
		expect(result.body).toBe("plain")
		expect(page.waitForLoadState).not.toHaveBeenCalled()
	})

	it("Playwright path: closes the pooled page after success and after failure", async () => {
		const success = mockPage({})
		await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })
		expect(success.pooledPage.close).toHaveBeenCalledOnce()

		const failure = mockPage({ gotoError: new Error("net::ERR_CONNECTION_RESET") })
		await expect(fetchPage("https://example.com/", { policy: PUBLIC_ONLY })).rejects.toThrow(FetchError)
		expect(failure.pooledPage.close).toHaveBeenCalledOnce()
	})

	it("throws FetchError on timeout", async () => {
		mockPage({
			gotoError: new Error("Timeout 30000ms exceeded"),
		})

		try {
			await fetchPage("https://slow.example.com/", { policy: PUBLIC_ONLY, timeoutSeconds: 5 })
			expect.unreachable("should have thrown")
		} catch (err) {
			expect(err).toBeInstanceOf(FetchError)
			expect((err as FetchError).category).toBe("timeout")
			expect((err as FetchError).message).toContain("timed out")
		}
	})

	it("classifies TimeoutError by error name even without 'timeout' in message", async () => {
		const err = new Error("Navigation failed")
		err.name = "TimeoutError"
		mockPage({ gotoError: err })

		try {
			await fetchPage("https://slow.example.com/", { policy: PUBLIC_ONLY, timeoutSeconds: 5 })
			expect.unreachable("should have thrown")
		} catch (err) {
			expect(err).toBeInstanceOf(FetchError)
			expect((err as FetchError).category).toBe("timeout")
			expect((err as FetchError).message).toContain("timed out")
		}
	})

	it("throws FetchError on DNS failure", async () => {
		mockPage({
			gotoError: new Error("net::ERR_NAME_NOT_RESOLVED"),
		})

		try {
			await fetchPage("https://nonexistent.example/", { policy: PUBLIC_ONLY })
			expect.unreachable("should have thrown")
		} catch (err) {
			expect(err).toBeInstanceOf(FetchError)
			expect((err as FetchError).category).toBe("network")
			expect((err as FetchError).message).toContain("DNS")
		}
	})

	it("rejects binary content-type via Playwright", async () => {
		mockPage({
			gotoResponse: {
				status: 200,
				headers: { "content-type": "image/png" },
			},
		})

		try {
			await fetchPage("https://example.com/image.png", { policy: PUBLIC_ONLY })
			expect.unreachable("should have thrown")
		} catch (err) {
			expect(err).toBeInstanceOf(FetchError)
			expect((err as FetchError).category).toBe("binary")
		}
	})

	it("closes page even on error", async () => {
		const { page } = mockPage({
			gotoResponse: { status: 500, statusText: "Server Error" },
		})

		try {
			await fetchPage("https://example.com/error", { policy: PUBLIC_ONLY })
		} catch {
			// expected
		}
		expect(page.close).toHaveBeenCalled()
	})

	it("waits for networkidle after load", async () => {
		const { page } = mockPage({})

		await fetchPage("https://example.com/", { policy: PUBLIC_ONLY })
		expect(page.waitForLoadState).toHaveBeenCalledWith("networkidle", expect.any(Object))
	})

	it("returns non-HTML text content via Playwright", async () => {
		mockPage({
			gotoResponse: {
				status: 200,
				headers: { "content-type": "application/json" },
				body: Buffer.from('{"hello":"world"}'),
			},
		})

		const result = await fetchPage("https://api.example.com/data", { policy: PUBLIC_ONLY })
		expect(result.body).toBe('{"hello":"world"}')
		expect(result.isHTML).toBe(false)
	})
})
