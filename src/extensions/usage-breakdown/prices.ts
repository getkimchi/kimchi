import { KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import { boundedResponse } from "../../utils/http.js"

export interface ModelPrice {
	/** Dollars per token. */
	input: number
	output: number
	cachedInput: number
}

export type PriceList = ReadonlyMap<string, ModelPrice>

export const PRICE_FETCH_TIMEOUT_MS = 2500
export const PRICE_CACHE_MS = 10 * 60 * 1000
export const PRICE_FAILURE_CACHE_MS = 60 * 1000
export const MAX_PRICE_LIST_BYTES = 1024 * 1024
export const MAX_PRICE_LIST_ENTRIES = 5000
export const MAX_PRICE_PER_TOKEN = 1

interface CacheEntry {
	expiresAt: number
	prices: PriceList | undefined
}

const priceCache = new Map<string, CacheEntry>()
const pendingPriceLists = new Map<string, Promise<PriceList | undefined>>()

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function priceValue(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_PER_TOKEN ? value : undefined
	}
	if (typeof value !== "string" || value.trim() === "") return undefined
	const parsed = Number(value)
	return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_PRICE_PER_TOKEN ? parsed : undefined
}

export function parsePriceList(body: unknown): PriceList {
	const prices = new Map<string, ModelPrice>()
	const data = asRecord(body)?.data
	if (!Array.isArray(data)) return prices

	for (const element of data) {
		if (prices.size >= MAX_PRICE_LIST_ENTRIES) break
		const item = asRecord(element)
		const pricing = asRecord(item?.pricing)
		if (typeof item?.id !== "string" || item.id.length === 0 || item.id.length > 200) continue
		if (pricing?.currency !== "USD" || pricing.unit !== "token") continue
		const input = priceValue(pricing.input)
		const output = priceValue(pricing.output)
		if (input === undefined || output === undefined) continue
		prices.set(item.id, { input, output, cachedInput: priceValue(pricing.cached_input) ?? input })
	}
	return prices
}

export function pricedModelId(entry: { model?: unknown; responseModel?: unknown }): string | undefined {
	if (typeof entry.responseModel === "string" && entry.responseModel.length > 0) return entry.responseModel
	return typeof entry.model === "string" ? entry.model : undefined
}

export function priceFor(prices: PriceList | undefined, provider: unknown, model: unknown): ModelPrice | undefined {
	if (
		prices === undefined ||
		typeof provider !== "string" ||
		typeof model !== "string" ||
		provider !== KIMCHI_PROVIDER_ID
	) {
		return undefined
	}
	return prices.get(model) ?? prices.get(model.toLowerCase())
}

/** The price of an entry: by the model that served the call, else by the model the user chose. */
export function priceForEntry(
	prices: PriceList | undefined,
	entry: { provider?: unknown; model?: unknown; responseModel?: unknown },
): ModelPrice | undefined {
	return priceFor(prices, entry.provider, entry.responseModel) ?? priceFor(prices, entry.provider, entry.model)
}

export function gatewayBase(
	models: ReadonlyArray<{ provider?: string; baseUrl?: string } | undefined>,
): string | undefined {
	for (const model of [
		...models.filter((candidate) => candidate?.provider === KIMCHI_PROVIDER_ID),
		...models.filter((candidate) => candidate?.provider?.startsWith(`${KIMCHI_PROVIDER_ID}/`)),
	]) {
		try {
			const url = new URL(model?.baseUrl ?? "")
			if (url.protocol !== "http:" && url.protocol !== "https:") continue
			const path = url.pathname.replace(/\/+$/, "")
			return `${url.origin}${path}`.replace(/\/(?:openai\/v1|anthropic)$/, "")
		} catch {
			// Try the next gateway model.
		}
	}
	return undefined
}

export async function fetchPriceList(
	base: string | undefined,
	options?: { now?: () => number; fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<PriceList | undefined> {
	if (base === undefined || options?.signal?.aborted) return undefined
	const now = options?.now ?? Date.now
	const fetchImpl = options?.fetchImpl ?? fetch
	const cached = priceCache.get(base)
	if (cached !== undefined && now() < cached.expiresAt) return cached.prices
	const pending = pendingPriceLists.get(base)
	if (pending !== undefined) return pending

	const request = (async (): Promise<PriceList | undefined> => {
		try {
			const signal =
				options?.signal === undefined
					? AbortSignal.timeout(PRICE_FETCH_TIMEOUT_MS)
					: AbortSignal.any([AbortSignal.timeout(PRICE_FETCH_TIMEOUT_MS), options.signal])
			const response = await fetchImpl(`${base}/v1/model-prices`, {
				headers: { Accept: "application/json" },
				signal,
			})
			if (!response.ok) throw new Error("Price list unavailable")
			const bounded = await boundedResponse(response, MAX_PRICE_LIST_BYTES, signal, "price list too large")
			const parsed = parsePriceList(await bounded.json())
			const prices = parsed.size === 0 ? undefined : parsed
			priceCache.set(base, {
				expiresAt: now() + (prices === undefined ? PRICE_FAILURE_CACHE_MS : PRICE_CACHE_MS),
				prices,
			})
			return prices
		} catch {
			if (options?.signal?.aborted) return undefined
			priceCache.set(base, { expiresAt: now() + PRICE_FAILURE_CACHE_MS, prices: undefined })
			return undefined
		}
	})()
	pendingPriceLists.set(base, request)
	try {
		return await request
	} finally {
		if (pendingPriceLists.get(base) === request) pendingPriceLists.delete(base)
	}
}

export function resetPriceCacheForTests(): void {
	priceCache.clear()
	pendingPriceLists.clear()
}

export function formatUsd(amount: number): string {
	if (!Number.isFinite(amount) || amount <= 0) return "$0.00"
	if (amount < 0.005) return "<$0.01"
	return `$${amount.toFixed(2)}`
}
