import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest"

vi.mock("./cache.js", () => ({
	cacheGet: vi.fn(),
	cacheSet: vi.fn(),
}))

vi.mock("./page-fetcher.js", () => ({
	FetchError: class FetchError extends Error {
		constructor(
			message: string,
			public readonly category: string,
		) {
			super(message)
			this.name = "FetchError"
		}
	},
	fetchPage: vi.fn(),
}))

vi.mock("./browser-pool.js", () => ({
	getBrowser: vi.fn(),
}))

vi.mock("./url-validator.js", () => ({
	validateURL: vi.fn(),
}))

vi.mock("./egress-setting.js", () => ({
	readEgressPolicy: vi.fn(),
}))

vi.mock("./content-converter.js", () => ({
	convertContent: vi.fn(),
}))

import { getBrowser } from "./browser-pool.js"
import { cacheGet, cacheSet } from "./cache.js"
import { convertContent } from "./content-converter.js"
import { OPT_IN_HINT } from "./egress/errors.js"
import type { EgressPolicy } from "./egress/policy.js"
import { readEgressPolicy } from "./egress-setting.js"
import { executeWebFetch } from "./execute-handler.js"
import { fetchPage } from "./page-fetcher.js"
import { validateURL } from "./url-validator.js"

const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }
const PRIVATE_NETWORKS: EgressPolicy = { allowPrivateNetworks: true }

const cacheGetMock = cacheGet as unknown as MockInstance
const cacheSetMock = cacheSet as unknown as MockInstance
const fetchPageMock = fetchPage as unknown as MockInstance
const convertContentMock = convertContent as unknown as MockInstance

beforeEach(() => {
	vi.mocked(cacheGet).mockReset().mockReturnValue(undefined)
	vi.mocked(cacheSet).mockReset()
	vi.mocked(fetchPage).mockReset()
	vi.mocked(readEgressPolicy).mockReset().mockReturnValue(PUBLIC_ONLY)
	vi.mocked(getBrowser).mockReset().mockResolvedValue(null)
	vi.mocked(validateURL)
		.mockReset()
		.mockReturnValue({ valid: true, url: new URL("https://example.com/") })
	vi.mocked(convertContent)
		.mockReset()
		.mockImplementation((html: string) => html)
})

afterEach(() => {
	vi.restoreAllMocks()
})

function mockFetchResult(
	body: string,
	overrides?: Partial<{ finalURL: string; contentType: string; statusCode: number; isHTML: boolean }>,
) {
	return {
		body,
		finalURL: overrides?.finalURL ?? "https://example.com/",
		contentType: overrides?.contentType ?? "text/html; charset=utf-8",
		statusCode: overrides?.statusCode ?? 200,
		isHTML: overrides?.isHTML ?? true,
	}
}

describe("executeWebFetch", () => {
	describe("redirect revalidation", () => {
		it("returns a blocked redirect message from the fetcher unchanged and does not cache it", async () => {
			// The dialer checks every redirect hop, so the fetcher already fails with the redirect form.
			const { FetchError } = await import("./page-fetcher.js")
			const finalURL = "http://169.254.169.254/latest/meta-data/"
			const msg = `redirect to "${finalURL}" blocked: 169.254.169.254 (link-local / cloud metadata).\nweb_fetch never reaches this address.`
			fetchPageMock.mockRejectedValue(new FetchError(msg, "blocked"))

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).toBe(`Error: ${msg}`)
			expect(result.content[0].text).not.toContain(OPT_IN_HINT)
			expect(cacheSetMock).not.toHaveBeenCalled()
		})

		it("validates only the requested URL, not the final URL after redirects", async () => {
			fetchPageMock.mockResolvedValue(
				mockFetchResult("<p>Hello</p>", { finalURL: "https://other.example.com/landing" }),
			)

			await executeWebFetch({ url: "https://example.com/" })

			expect(validateURL).toHaveBeenCalledOnce()
			expect(validateURL).toHaveBeenCalledWith("https://example.com/", PUBLIC_ONLY)
		})

		it("serves the body when the redirect target passes validation", async () => {
			fetchPageMock.mockResolvedValue(
				mockFetchResult("<p>Hello</p>", { finalURL: "https://other.example.com/landing" }),
			)
			convertContentMock.mockReturnValue("Hello")

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).toContain("Final URL: https://other.example.com/landing")
			expect(result.content[0].text).toContain("Hello")
		})
	})

	describe("policy enforcement", () => {
		it("a blocked input URL returns the policy message", async () => {
			vi.mocked(validateURL).mockReturnValue({
				valid: false,
				error: `Blocked: 10.0.0.5 (private network).\n${OPT_IN_HINT}`,
			})

			const result = await executeWebFetch({ url: "http://10.0.0.5/" })

			expect(result.content[0].text).toBe(`Error: Blocked: 10.0.0.5 (private network).\n${OPT_IN_HINT}`)
			expect(fetchPageMock).not.toHaveBeenCalled()
		})

		it("a blocked fetch returns the policy message", async () => {
			const { FetchError } = await import("./page-fetcher.js")
			const msg = `Blocked: 10.0.0.5 (private network).\n${OPT_IN_HINT}`
			fetchPageMock.mockRejectedValue(new FetchError(msg, "blocked"))

			const result = await executeWebFetch({ url: "http://10.0.0.5/" })

			expect(result.content[0].text).toBe(`Error: ${msg}`)
		})

		it("the cache key includes the opt-in state", async () => {
			vi.mocked(readEgressPolicy).mockReturnValue(PRIVATE_NETWORKS)
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))
			convertContentMock.mockReturnValue("Hello")

			await executeWebFetch({ url: "https://example.com/" })

			expect(cacheGetMock).toHaveBeenCalledWith("https://example.com/", "markdown", PRIVATE_NETWORKS)
			expect(cacheSetMock).toHaveBeenCalledWith(
				"https://example.com/",
				"markdown",
				PRIVATE_NETWORKS,
				expect.any(String),
			)
		})

		it("reads the opt-in on every call", async () => {
			vi.mocked(readEgressPolicy).mockReturnValueOnce(PUBLIC_ONLY).mockReturnValueOnce(PRIVATE_NETWORKS)
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))

			await executeWebFetch({ url: "https://example.com/" })
			await executeWebFetch({ url: "https://example.com/" })

			expect(readEgressPolicy).toHaveBeenCalledTimes(2)
			expect(validateURL).toHaveBeenNthCalledWith(1, "https://example.com/", PUBLIC_ONLY)
			expect(validateURL).toHaveBeenNthCalledWith(2, "https://example.com/", PRIVATE_NETWORKS)
			expect(fetchPageMock).toHaveBeenNthCalledWith(1, "https://example.com/", {
				timeoutSeconds: undefined,
				format: "markdown",
				policy: PUBLIC_ONLY,
			})
			expect(fetchPageMock).toHaveBeenNthCalledWith(2, "https://example.com/", {
				timeoutSeconds: undefined,
				format: "markdown",
				policy: PRIVATE_NETWORKS,
			})
		})
	})

	describe("timeout parameter", () => {
		it("passes timeout to fetchPage when provided", async () => {
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))

			await executeWebFetch({ url: "https://example.com/", timeout: 60 })

			expect(fetchPageMock).toHaveBeenCalledWith("https://example.com/", {
				timeoutSeconds: 60,
				format: "markdown",
				policy: PUBLIC_ONLY,
			})
		})

		it("clamps timeout values above 120 to 120", async () => {
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))

			await executeWebFetch({ url: "https://example.com/", timeout: 300 })

			expect(fetchPageMock).toHaveBeenCalledWith("https://example.com/", {
				timeoutSeconds: 120,
				format: "markdown",
				policy: PUBLIC_ONLY,
			})
		})

		it("clamps timeout of exactly 121 to 120", async () => {
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))

			await executeWebFetch({ url: "https://example.com/", timeout: 121 })

			expect(fetchPageMock).toHaveBeenCalledWith("https://example.com/", {
				timeoutSeconds: 120,
				format: "markdown",
				policy: PUBLIC_ONLY,
			})
		})

		it("passes through timeout values at or below 120", async () => {
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))

			await executeWebFetch({ url: "https://example.com/", timeout: 120 })

			expect(fetchPageMock).toHaveBeenCalledWith("https://example.com/", {
				timeoutSeconds: 120,
				format: "markdown",
				policy: PUBLIC_ONLY,
			})
		})

		it("does not pass timeoutSeconds when timeout is not provided", async () => {
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))

			await executeWebFetch({ url: "https://example.com/" })

			expect(fetchPageMock).toHaveBeenCalledWith("https://example.com/", {
				timeoutSeconds: undefined,
				format: "markdown",
				policy: PUBLIC_ONLY,
			})
		})

		it("returns timeout error message from fetchPage", async () => {
			const { FetchError } = await import("./page-fetcher.js")
			fetchPageMock.mockRejectedValue(
				new FetchError('Timeout: request to "https://slow.example.com/" timed out after 10 seconds', "timeout"),
			)

			const result = await executeWebFetch({ url: "https://slow.example.com/", timeout: 10 })

			expect(result.content[0].text).toContain("timed out")
			expect(result.content[0].text).toContain("10 seconds")
		})
	})

	describe("error handling", () => {
		it("handles non-FetchError exceptions with readable message", async () => {
			fetchPageMock.mockRejectedValue(new Error("connection refused"))

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).toBe("Error: connection refused")
			expect(result.details).toMatchObject({ words: 3, warning: undefined })
		})

		it("handles non-Error thrown values", async () => {
			fetchPageMock.mockRejectedValue("something broke")

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).toBe("Error: something broke")
		})
	})

	describe("output truncation", () => {
		it("does not truncate content under 100K characters", async () => {
			const body = "x".repeat(1000)
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue(body)

			const result = await executeWebFetch({ url: "https://example.com/" })
			const text = result.content[0].text

			expect(text).toContain(`Characters: ${(1000).toLocaleString()}`)
			expect(text).not.toContain("Truncated:")
			expect(text).not.toContain("[Content truncated")
		})

		it("truncates content exceeding 100K characters", async () => {
			const body = "a".repeat(150_000)
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue(body)

			const result = await executeWebFetch({ url: "https://example.com/" })
			const text = result.content[0].text

			expect(text).toContain("Characters: 150,000")
			expect(text).toContain("Truncated: content truncated to 100,000 of 150,000 characters")
			expect(text).toContain("[Content truncated: showing 100,000 of 150,000 characters]")
		})

		it("truncates content at exactly 100,001 characters", async () => {
			const body = "b".repeat(100_001)
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue(body)

			const result = await executeWebFetch({ url: "https://example.com/" })
			const text = result.content[0].text

			expect(text).toContain("Truncated:")
			expect(text).toContain("[Content truncated")
		})

		it("does not truncate content at exactly 100,000 characters", async () => {
			const body = "c".repeat(100_000)
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue(body)

			const result = await executeWebFetch({ url: "https://example.com/" })
			const text = result.content[0].text

			expect(text).toContain("Characters: 100,000")
			expect(text).not.toContain("Truncated:")
			expect(text).not.toContain("[Content truncated")
		})

		it("truncated output contains exactly 100K characters of content", async () => {
			const body = "d".repeat(200_000)
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue(body)

			const result = await executeWebFetch({ url: "https://example.com/" })
			const text = result.content[0].text

			const metadataEnd = text.indexOf("\n\n") + 2
			const truncNoticeStart = text.indexOf("\n\n[Content truncated")
			const contentSection = text.slice(metadataEnd, truncNoticeStart)

			expect(contentSection.length).toBe(100_000)
			expect(contentSection).toBe("d".repeat(100_000))
		})

		it("truncates non-HTML content too", async () => {
			const body = "e".repeat(150_000)
			fetchPageMock.mockResolvedValue(mockFetchResult(body, { isHTML: false, contentType: "application/json" }))

			const result = await executeWebFetch({ url: "https://example.com/data.json" })
			const text = result.content[0].text

			expect(text).toContain("Truncated:")
			expect(text).toContain("[Content truncated")
			expect(convertContentMock).not.toHaveBeenCalled()
		})
	})

	describe("metadata header", () => {
		it("includes character count for normal responses", async () => {
			const body = "Hello world"
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue(body)

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).toContain("Characters: 11")
		})

		it("reports total character count even when truncated", async () => {
			const body = "f".repeat(250_000)
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue(body)

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).toContain("Characters: 250,000")
		})

		it("includes fallback warning in metadata when present", async () => {
			const body = "<p>Content</p>"
			fetchPageMock.mockResolvedValue({
				...mockFetchResult(body),
				fallbackWarning: "Warning: Playwright is not installed.",
			})
			convertContentMock.mockReturnValue("Content")

			const result = await executeWebFetch({ url: "https://example.com/" })
			const text = result.content[0].text

			expect(text).toContain("Warning: Playwright is not installed.")
		})

		it("does not include fallback warning when Playwright was used", async () => {
			const body = "<p>Content</p>"
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue("Content")

			const result = await executeWebFetch({ url: "https://example.com/" })
			const text = result.content[0].text

			expect(text).not.toContain("Warning:")
		})
	})

	describe("hosts reached without an address check", () => {
		const ONE_HOST_NOTICE =
			"Warning: The address of corp.test was not checked. Local DNS could not resolve it, so the upstream proxy resolved it."

		it("adds a notice line and a warning for one host", async () => {
			fetchPageMock.mockResolvedValue({ ...mockFetchResult("<p>Content</p>"), uncheckedHosts: ["corp.test"] })

			const result = await executeWebFetch({ url: "https://corp.test/" })

			expect(result.content[0].text.split("\n\n")[0].split("\n")).toContain(ONE_HOST_NOTICE)
			expect(result.details.warning).toBe(ONE_HOST_NOTICE)
		})

		it("uses the plural for two hosts", async () => {
			fetchPageMock.mockResolvedValue({
				...mockFetchResult("<p>Content</p>"),
				uncheckedHosts: ["corp.test", "cdn.corp.test"],
			})

			const result = await executeWebFetch({ url: "https://corp.test/" })

			expect(result.content[0].text).toContain(
				"Warning: The addresses of corp.test and cdn.corp.test were not checked. Local DNS could not resolve them, so the upstream proxy resolved them.",
			)
		})

		it("names three hosts and counts the rest", async () => {
			fetchPageMock.mockResolvedValue({
				...mockFetchResult("<p>Content</p>"),
				uncheckedHosts: ["a.test", "b.test", "c.test", "d.test", "e.test"],
			})

			const result = await executeWebFetch({ url: "https://a.test/" })

			expect(result.content[0].text).toContain(
				"Warning: The addresses of a.test, b.test, c.test and 2 more hosts were not checked.",
			)
		})

		it("names exactly three hosts without a count", async () => {
			fetchPageMock.mockResolvedValue({
				...mockFetchResult("<p>Content</p>"),
				uncheckedHosts: ["a.test", "b.test", "c.test"],
			})

			const result = await executeWebFetch({ url: "https://a.test/" })

			expect(result.content[0].text).toContain("Warning: The addresses of a.test, b.test and c.test were not checked.")
		})

		it("keeps both the fallback warning and the notice", async () => {
			fetchPageMock.mockResolvedValue({
				...mockFetchResult("<p>Content</p>"),
				fallbackWarning: "Warning: Playwright is not installed.",
				uncheckedHosts: ["corp.test"],
			})

			const result = await executeWebFetch({ url: "https://corp.test/" })

			expect(result.content[0].text).toContain("Warning: Playwright is not installed.")
			expect(result.content[0].text).toContain(ONE_HOST_NOTICE)
			expect(result.details.warning).toBe(`Warning: Playwright is not installed. ${ONE_HOST_NOTICE}`)
		})

		it("keeps the notice in the cached output", async () => {
			fetchPageMock.mockResolvedValue({ ...mockFetchResult("<p>Content</p>"), uncheckedHosts: ["corp.test"] })

			await executeWebFetch({ url: "https://corp.test/" })

			expect(cacheSetMock).toHaveBeenCalledWith(
				"https://corp.test/",
				"markdown",
				expect.anything(),
				expect.stringContaining(ONE_HOST_NOTICE),
			)
		})

		it("adds no notice and no warning when every address was checked", async () => {
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Content</p>"))

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).not.toContain("was not checked")
			expect(result.details.warning).toBeUndefined()
		})
	})

	describe("cache behavior", () => {
		it("returns cached output on cache hit without fetching", async () => {
			cacheGetMock.mockReturnValue("cached output with Cache: hit")

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).toBe("cached output with Cache: hit")
			expect(fetchPageMock).not.toHaveBeenCalled()
			expect(convertContentMock).not.toHaveBeenCalled()
		})

		it("includes Cache: miss in metadata on cache miss", async () => {
			const body = "<p>Hello</p>"
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue("Hello")

			const result = await executeWebFetch({ url: "https://example.com/" })

			expect(result.content[0].text).toContain("Cache: miss")
		})

		it("stores result in cache with Cache: hit after successful fetch", async () => {
			const body = "<p>Hello</p>"
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue("Hello")

			await executeWebFetch({ url: "https://example.com/" })

			expect(cacheSetMock).toHaveBeenCalledOnce()
			const [url, format, policy, output] = cacheSetMock.mock.calls[0]
			expect(url).toBe("https://example.com/")
			expect(format).toBe("markdown")
			expect(policy).toBe(PUBLIC_ONLY)
			expect(output).toContain("Cache: hit")
			expect(output).not.toContain("Cache: miss")
		})

		it("does not cache error responses", async () => {
			const { FetchError } = await import("./page-fetcher.js")
			fetchPageMock.mockRejectedValue(new FetchError("HTTP 404", "http"))

			await executeWebFetch({ url: "https://example.com/missing" })

			expect(cacheSetMock).not.toHaveBeenCalled()
		})

		it("caches with the correct format key", async () => {
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))
			convertContentMock.mockReturnValue("Hello")

			await executeWebFetch({ url: "https://example.com/", format: "text" })

			expect(cacheSetMock).toHaveBeenCalledWith("https://example.com/", "text", PUBLIC_ONLY, expect.any(String))
		})

		it("checks cache with the correct format key", async () => {
			cacheGetMock.mockReturnValue(undefined)
			fetchPageMock.mockResolvedValue(mockFetchResult("<p>Hello</p>"))
			convertContentMock.mockReturnValue("Hello")

			await executeWebFetch({ url: "https://example.com/", format: "html" })

			expect(cacheGetMock).toHaveBeenCalledWith("https://example.com/", "html", PUBLIC_ONLY)
		})

		it("does not check cache when URL validation fails", async () => {
			const { validateURL } = await import("./url-validator.js")
			;(validateURL as unknown as MockInstance).mockReturnValueOnce({ valid: false, error: "bad url" })

			await executeWebFetch({ url: "not-a-url" })

			expect(cacheGetMock).not.toHaveBeenCalled()
		})

		it("does not corrupt page body containing literal 'Cache: miss' string", async () => {
			const body = "<p>Status: Cache: miss — retry later</p>"
			fetchPageMock.mockResolvedValue(mockFetchResult(body))
			convertContentMock.mockReturnValue("Status: Cache: miss — retry later")

			const result = await executeWebFetch({ url: "https://example.com/" })

			// Immediate output has Cache: miss in metadata and in body
			const text = result.content[0].text
			expect(text).toContain("Cache: miss")
			expect(text).toContain("Status: Cache: miss — retry later")

			// Cached output has Cache: hit in metadata but body is untouched
			const [, , , cachedOutput] = cacheSetMock.mock.calls[0]
			expect(cachedOutput).toContain("Cache: hit")
			expect(cachedOutput).toContain("Status: Cache: miss — retry later")
		})
	})

	describe("Playwright text extraction", () => {
		it("skips content converter when Playwright extracted text directly", async () => {
			// Playwright path: isHTML true, format text, no fallbackWarning
			fetchPageMock.mockResolvedValue({
				...mockFetchResult("Plain text from Playwright"),
				fallbackWarning: undefined,
			})

			const result = await executeWebFetch({ url: "https://example.com/", format: "text" })

			// convertContent should not be called because Playwright extracted text
			expect(convertContentMock).not.toHaveBeenCalled()
			expect(result.content[0].text).toContain("Plain text from Playwright")
		})

		it("uses content converter for text format when falling back to native fetch", async () => {
			fetchPageMock.mockResolvedValue({
				...mockFetchResult("<p>Content</p>"),
				fallbackWarning: "Warning: Playwright is not installed.",
			})
			convertContentMock.mockReturnValue("Converted text")

			const result = await executeWebFetch({ url: "https://example.com/", format: "text" })

			expect(convertContentMock).toHaveBeenCalledWith("<p>Content</p>", "https://example.com/", "text")
			expect(result.content[0].text).toContain("Converted text")
		})
	})
})
