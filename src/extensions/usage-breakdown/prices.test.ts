import { beforeEach, describe, expect, it, vi } from "vitest"
import { KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import {
	fetchPriceList,
	formatUsd,
	gatewayBase,
	MAX_PRICE_LIST_BYTES,
	MAX_PRICE_LIST_ENTRIES,
	PRICE_CACHE_MS,
	PRICE_FAILURE_CACHE_MS,
	parsePriceList,
	priceFor,
	priceForEntry,
	resetPriceCacheForTests,
} from "./prices.js"

const ORIGIN = "https://gateway.example"

function body(): unknown {
	return {
		object: "list",
		generated_at: "now",
		data: [
			{
				id: "model-one",
				pricing: {
					currency: "USD",
					unit: "token",
					input: "0.00000014",
					output: "0.00000028",
					cached_input: "0.00000007",
				},
			},
		],
	}
}

function response(value: unknown = body(), status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } })
}

beforeEach(() => {
	resetPriceCacheForTests()
})

describe("parsePriceList", () => {
	it("parses valid prices and skips entries that are not USD token prices", () => {
		const validBody = body() as { data: Array<Record<string, unknown>> }
		validBody.data.push(
			{ id: "eur", pricing: { currency: "EUR", unit: "token", input: "1", output: "1" } },
			{ id: "request", pricing: { currency: "USD", unit: "request", input: "1", output: "1" } },
			{ id: "negative", pricing: { currency: "USD", unit: "token", input: "-1", output: "1" } },
			{ id: "text", pricing: { currency: "USD", unit: "token", input: "many", output: "1" } },
			{ id: "missing-output", pricing: { currency: "USD", unit: "token", input: "1" } },
			{ pricing: { currency: "USD", unit: "token", input: "1", output: "1" } },
			{ id: "", pricing: { currency: "USD", unit: "token", input: "1", output: "1" } },
		)

		const prices = parsePriceList(validBody)

		expect(prices.size).toBe(1)
		expect(prices.get("model-one")).toEqual({ input: 0.00000014, output: 0.00000028, cachedInput: 0.00000007 })
	})

	it("skips a model whose input or output price is above the maximum", () => {
		const prices = parsePriceList({
			data: [
				{
					id: "too-large-input",
					pricing: { currency: "USD", unit: "token", input: "1e300", output: "1" },
				},
				{
					id: "too-large-output",
					pricing: { currency: "USD", unit: "token", input: "1", output: "1e300" },
				},
			],
		})

		expect(prices.size).toBe(0)
	})

	it("uses the input price when cached input is missing or invalid", () => {
		const prices = parsePriceList({
			data: [
				{ id: "missing", pricing: { currency: "USD", unit: "token", input: "0.2", output: "0.3" } },
				{
					id: "invalid",
					pricing: { currency: "USD", unit: "token", input: "0.2", output: "0.3", cached_input: "-1" },
				},
				{
					id: "too-large-cache",
					pricing: { currency: "USD", unit: "token", input: "0.2", output: "0.3", cached_input: "5" },
				},
			],
		})

		expect(prices.get("missing")?.cachedInput).toBe(0.2)
		expect(prices.get("invalid")?.cachedInput).toBe(0.2)
		expect(prices.get("too-large-cache")?.cachedInput).toBe(0.2)
	})

	it.each([null, "", "   "])("uses the input price when cached input is %j", (cachedInput) => {
		const prices = parsePriceList({
			data: [
				{
					id: "model",
					pricing: { currency: "USD", unit: "token", input: "0.2", output: "0.3", cached_input: cachedInput },
				},
			],
		})

		expect(prices.get("model")?.cachedInput).toBe(0.2)
	})

	it("accepts numeric prices and skips values only coerced to zero", () => {
		const prices = parsePriceList({
			data: [
				{ id: "numeric", pricing: { currency: "USD", unit: "token", input: 0.2, output: 0.3, cached_input: 0.1 } },
				{ id: "null-input", pricing: { currency: "USD", unit: "token", input: null, output: 1 } },
				{ id: "empty-output", pricing: { currency: "USD", unit: "token", input: 1, output: "" } },
				{ id: "boolean-input", pricing: { currency: "USD", unit: "token", input: true, output: 1 } },
				{ id: "array-input", pricing: { currency: "USD", unit: "token", input: [], output: 1 } },
			],
		})

		expect(prices.size).toBe(1)
		expect(prices.get("numeric")).toEqual({ input: 0.2, output: 0.3, cachedInput: 0.1 })
	})

	it.each([null, "list", {}, { data: null }])("returns an empty map for malformed body %j", (value) => {
		expect(parsePriceList(value).size).toBe(0)
	})

	it("keeps only the maximum number of entries", () => {
		const data = Array.from({ length: MAX_PRICE_LIST_ENTRIES + 1 }, (_, index) => ({
			id: `model-${index}`,
			pricing: { currency: "USD", unit: "token", input: 1, output: 1 },
		}))

		const prices = parsePriceList({ data })

		expect(prices.size).toBe(MAX_PRICE_LIST_ENTRIES)
		expect(prices.has("model-0")).toBe(true)
		expect(prices.has(`model-${MAX_PRICE_LIST_ENTRIES}`)).toBe(false)
	})

	it("skips an id longer than 200 characters", () => {
		const longId = "m".repeat(201)
		const prices = parsePriceList({
			data: [
				{ id: longId, pricing: { currency: "USD", unit: "token", input: 1, output: 1 } },
				{ id: "model", pricing: { currency: "USD", unit: "token", input: 1, output: 1 } },
			],
		})

		expect(prices.has(longId)).toBe(false)
		expect(prices.has("model")).toBe(true)
	})
})

describe("priceFor", () => {
	it("finds exact and lower-case model ids only for the gateway provider", () => {
		const prices = parsePriceList(body())

		expect(priceFor(prices, KIMCHI_PROVIDER_ID, "model-one")?.output).toBe(0.00000028)
		expect(priceFor(prices, KIMCHI_PROVIDER_ID, "Model-One")?.input).toBe(0.00000014)
		expect(priceFor(prices, "other", "Model-One")).toBeUndefined()
		expect(priceFor(undefined, KIMCHI_PROVIDER_ID, "Model-One")).toBeUndefined()
	})

	it.each([undefined, null, 42, { id: "model-one" }])("returns undefined for a damaged model %j", (model) => {
		expect(priceFor(parsePriceList(body()), KIMCHI_PROVIDER_ID, model)).toBeUndefined()
	})
})

describe("priceForEntry", () => {
	const alphaPrice = { input: 1, cachedInput: 0.5, output: 2 }
	const servedPrice = { input: 3, cachedInput: 1, output: 4 }

	it("falls back to the chosen model when the served model is unlisted", () => {
		const prices = new Map([["alpha", alphaPrice]])

		expect(
			priceForEntry(prices, {
				provider: KIMCHI_PROVIDER_ID,
				model: "alpha",
				responseModel: "alpha-2026-01-01",
			}),
		).toBe(alphaPrice)
	})

	it("uses the served model price when both spellings are listed", () => {
		const prices = new Map([
			["alpha", alphaPrice],
			["alpha-2026-01-01", servedPrice],
		])

		expect(
			priceForEntry(prices, {
				provider: KIMCHI_PROVIDER_ID,
				model: "alpha",
				responseModel: "alpha-2026-01-01",
			}),
		).toBe(servedPrice)
	})

	it("returns undefined when neither spelling is listed", () => {
		expect(
			priceForEntry(new Map(), {
				provider: KIMCHI_PROVIDER_ID,
				model: "alpha",
				responseModel: "alpha-2026-01-01",
			}),
		).toBeUndefined()
	})
})

describe("gatewayBase", () => {
	it.each([
		{ baseUrl: "https://host/openai/v1", expected: "https://host" },
		{ baseUrl: "https://host/llm/openai/v1/", expected: "https://host/llm" },
		{ baseUrl: "https://host/anthropic", expected: "https://host" },
		{ baseUrl: "https://host:8443/x/y", expected: "https://host:8443/x/y" },
	])("derives $expected from $baseUrl", ({ baseUrl, expected }) => {
		expect(gatewayBase([{ provider: KIMCHI_PROVIDER_ID, baseUrl }])).toBe(expected)
	})

	it("uses a sub-provider model only when no bare gateway model exists", () => {
		const subProvider = { provider: `${KIMCHI_PROVIDER_ID}/upstream`, baseUrl: "https://host/sub/openai/v1" }
		const bare = { provider: KIMCHI_PROVIDER_ID, baseUrl: "https://host/main/openai/v1" }

		expect(gatewayBase([subProvider, bare])).toBe("https://host/main")
		expect(gatewayBase([subProvider])).toBe("https://host/sub")
	})

	it("uses a later bare gateway model when an earlier one has an unusable URL", () => {
		expect(
			gatewayBase([
				{ provider: KIMCHI_PROVIDER_ID, baseUrl: "not a URL" },
				{ provider: KIMCHI_PROVIDER_ID, baseUrl: "https://host/usable/openai/v1" },
			]),
		).toBe("https://host/usable")
	})

	it("uses a sub-provider model when bare gateway models have unusable URLs", () => {
		expect(
			gatewayBase([
				{ provider: KIMCHI_PROVIDER_ID, baseUrl: "file:///tmp/prices" },
				{ provider: `${KIMCHI_PROVIDER_ID}/upstream`, baseUrl: "https://host/sub/openai/v1" },
			]),
		).toBe("https://host/sub")
	})

	it("returns undefined when every gateway model has an unusable URL", () => {
		expect(
			gatewayBase([
				{ provider: KIMCHI_PROVIDER_ID },
				{ provider: `${KIMCHI_PROVIDER_ID}/upstream`, baseUrl: "file:///tmp/prices" },
			]),
		).toBeUndefined()
	})

	it("rejects other providers, missing URLs, and non-HTTP URLs", () => {
		expect(gatewayBase([{ provider: "other", baseUrl: `${ORIGIN}/v1` }])).toBeUndefined()
		expect(gatewayBase([{ provider: KIMCHI_PROVIDER_ID }])).toBeUndefined()
		expect(gatewayBase([{ provider: KIMCHI_PROVIDER_ID, baseUrl: "file:///tmp/prices" }])).toBeUndefined()
		expect(gatewayBase([undefined])).toBeUndefined()
	})
})

describe("fetchPriceList", () => {
	it("fetches the public list without credentials", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async () => response())

		await expect(fetchPriceList(ORIGIN, { fetchImpl })).resolves.toEqual(parsePriceList(body()))

		expect(fetchImpl).toHaveBeenCalledOnce()
		const [url, init] = fetchImpl.mock.calls[0]
		expect(url).toBe(`${ORIGIN}/v1/model-prices`)
		expect(new Headers(init?.headers).get("Accept")).toBe("application/json")
		expect(new Headers(init?.headers).get("Authorization")).toBeNull()
		expect(init?.signal).toBeInstanceOf(AbortSignal)
	})

	it.each([
		{ name: "a non-OK response", fetchImpl: async () => response(body(), 404) },
		{ name: "a non-JSON body", fetchImpl: async () => new Response("not JSON") },
		{ name: "a network failure", fetchImpl: async () => Promise.reject(new Error("offline")) },
		{ name: "an empty list", fetchImpl: async () => response({ data: [] }) },
	])("returns undefined for $name", async ({ fetchImpl }) => {
		await expect(fetchPriceList(ORIGIN, { fetchImpl })).resolves.toBeUndefined()
	})

	it("returns undefined after caller cancellation without caching a failure", async () => {
		const controller = new AbortController()
		const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce((_input, init) => {
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
			})
		})

		const pending = fetchPriceList(ORIGIN, { fetchImpl, signal: controller.signal })
		controller.abort()
		await expect(pending).resolves.toBeUndefined()

		fetchImpl.mockResolvedValueOnce(response())
		await expect(fetchPriceList(ORIGIN, { fetchImpl })).resolves.toEqual(parsePriceList(body()))
		expect(fetchImpl).toHaveBeenCalledTimes(2)
	})

	it("caches a successful list until the success cache expires", async () => {
		let now = 0
		const fetchImpl = vi.fn<typeof fetch>(async () => response())
		const options = { now: () => now, fetchImpl }

		await fetchPriceList(ORIGIN, options)
		await fetchPriceList(ORIGIN, options)
		expect(fetchImpl).toHaveBeenCalledOnce()

		now = PRICE_CACHE_MS
		await fetchPriceList(ORIGIN, options)
		expect(fetchImpl).toHaveBeenCalledTimes(2)
	})

	it("caches a failure for one minute before a successful retry", async () => {
		let now = 0
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(response())
		const options = { now: () => now, fetchImpl }

		await expect(fetchPriceList(ORIGIN, options)).resolves.toBeUndefined()
		await expect(fetchPriceList(ORIGIN, options)).resolves.toBeUndefined()
		expect(fetchImpl).toHaveBeenCalledOnce()

		now = PRICE_FAILURE_CACHE_MS
		await expect(fetchPriceList(ORIGIN, options)).resolves.toEqual(parsePriceList(body()))
		expect(fetchImpl).toHaveBeenCalledTimes(2)
	})

	it("returns undefined and caches the failure for an oversized body", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async () => new Response("x".repeat(MAX_PRICE_LIST_BYTES + 1)))

		await expect(fetchPriceList(ORIGIN, { fetchImpl })).resolves.toBeUndefined()
		await expect(fetchPriceList(ORIGIN, { fetchImpl })).resolves.toBeUndefined()
		expect(fetchImpl).toHaveBeenCalledOnce()
	})

	it("shares an in-flight request between callers for the same base", async () => {
		let releaseFetch = (_response: Response) => {}
		const pendingResponse = new Promise<Response>((resolve) => {
			releaseFetch = resolve
		})
		const fetchImpl = vi.fn<typeof fetch>(() => pendingResponse)

		const first = fetchPriceList(ORIGIN, { fetchImpl })
		const second = fetchPriceList(ORIGIN, { fetchImpl })
		expect(fetchImpl).toHaveBeenCalledOnce()
		releaseFetch(response())

		const [firstPrices, secondPrices] = await Promise.all([first, second])
		expect(secondPrices).toBe(firstPrices)
		expect(firstPrices).toEqual(parsePriceList(body()))
	})

	it("keeps a failure for one base from hiding another base's list", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async (input) => {
			if (input === `${ORIGIN}/v1/model-prices`) throw new Error("offline")
			return response()
		})

		await expect(fetchPriceList(ORIGIN, { fetchImpl })).resolves.toBeUndefined()
		await expect(fetchPriceList("https://host", { fetchImpl })).resolves.toEqual(parsePriceList(body()))
		expect(fetchImpl).toHaveBeenCalledTimes(2)
	})

	it("does not fetch without a base", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async () => response())

		await expect(fetchPriceList(undefined, { fetchImpl })).resolves.toBeUndefined()
		expect(fetchImpl).not.toHaveBeenCalled()
	})
})

describe("formatUsd", () => {
	it.each([
		[0, "$0.00"],
		[0.004, "<$0.01"],
		[0.005, "$0.01"],
		[0.42, "$0.42"],
		[12.3, "$12.30"],
		[99.994, "$99.99"],
		[100, "$100.00"],
		[1234.5, "$1234.50"],
		[123.456, "$123.46"],
		[Number.NaN, "$0.00"],
		[-1, "$0.00"],
	])("formats %s as %s", (amount, expected) => {
		expect(formatUsd(amount)).toBe(expected)
	})
})
