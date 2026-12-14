/**
 * Page fetcher. Retrieves a URL with Playwright (primary) or the egress HTTP
 * client `httpGet` (fallback).
 *
 * Playwright renders JavaScript, so SPA content is captured. When Playwright is
 * not installed, it falls back to `httpGet` with a warning. Both paths go
 * through the egress guard.
 */

import type { Request, Response } from "playwright"
import { THIRD_PARTY_MAX_RETRIES } from "../../config.js"
import { EgressProxyStartError, getBrowser, type PooledBrowser, type PooledPage } from "./browser-pool.js"
import { EgressBlockedError, formatBlockedMessage } from "./egress/errors.js"
import { HttpClientError, type HttpGetResult, httpGet } from "./egress/http-client.js"
import type { EgressPolicy } from "./egress/policy.js"
import type { DialFailure } from "./egress/proxy.js"
import {
	type HTTPSDowngradeGuard,
	installHTTPSDowngradeGuard,
	type MainNavigationDowngrade,
} from "./https-downgrade-guard.js"

/** Maximum decoded main-document response size in bytes (5 MB). */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

/** Default timeout in seconds. */
const DEFAULT_TIMEOUT_SECONDS = 30

/** Binary content-type prefixes that we refuse to process. */
const BINARY_PREFIXES = [
	"image/",
	"audio/",
	"video/",
	"application/octet-stream",
	"application/zip",
	"application/gzip",
	"application/pdf",
	"application/wasm",
	"font/",
] as const

/** Content-type prefixes treated as text (returned as-is when non-HTML). */
const TEXT_PREFIXES = [
	"text/",
	"application/json",
	"application/xml",
	"application/xhtml+xml",
	"application/rss+xml",
	"application/atom+xml",
	"application/javascript",
	"application/x-javascript",
	"application/ld+json",
] as const

export interface FetchResult {
	body: string
	finalURL: string
	contentType: string
	statusCode: number
	isHTML: boolean
	/** Set when Playwright was unavailable and the egress HTTP client was used instead. */
	fallbackWarning?: string
	/** @deprecated Legacy compatibility only; new fetches fail closed instead of populating this. */
	uncheckedHosts?: string[]
}

export class FetchError extends Error {
	constructor(
		message: string,
		public readonly category:
			| "timeout"
			| "cancelled"
			| "http"
			| "network"
			| "binary"
			| "too_large"
			| "blocked"
			| "unknown",
	) {
		super(message)
		this.name = "FetchError"
	}
}

export interface FetchOptions {
	policy: EgressPolicy
	timeoutSeconds?: number
	/** Requested output format — when "text" and Playwright is active, uses page.textContent(). */
	format?: "markdown" | "text" | "html"
	signal?: AbortSignal
	getBrowser?: () => Promise<PooledBrowser | null>
}

function isBinaryContentType(ct: string): boolean {
	const lower = ct.toLowerCase()
	return BINARY_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

function isTextContentType(ct: string): boolean {
	const lower = ct.toLowerCase()
	return TEXT_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

function isHTMLContentType(ct: string): boolean {
	const lower = ct.toLowerCase()
	return lower.startsWith("text/html") || lower.startsWith("application/xhtml+xml")
}

/**
 * Fetch a URL. Tries Playwright first. Falls back to the egress HTTP client
 * when Playwright is not installed.
 */
export async function fetchPage(url: string, options: FetchOptions): Promise<FetchResult> {
	let browser: PooledBrowser | null
	try {
		browser = await (options.getBrowser ?? getBrowser)()
	} catch (err) {
		if (err instanceof EgressProxyStartError) {
			const cause = err.cause
			const detail = cause instanceof Error ? cause.message : String(cause)
			throw new FetchError(`Could not start the web_fetch network guard: ${detail}`, "network")
		}
		throw err
	}
	if (browser) {
		return fetchWithPlaywright(browser, url, options)
	}
	return fetchWithNative(url, options)
}

// ---------------------------------------------------------------------------
// Playwright path
// ---------------------------------------------------------------------------

async function fetchWithPlaywright(browser: PooledBrowser, url: string, options: FetchOptions): Promise<FetchResult> {
	const timeoutMs = (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
	const pooledPage = await browser.newPage(options.policy)
	const page = pooledPage.page
	// Read before the finally block closes the page, which drops the registration's hosts.
	const finish = (result: FetchResult): FetchResult => {
		const uncheckedHosts = pooledPage.uncheckedHosts()
		return uncheckedHosts.length > 0 ? { ...result, uncheckedHosts } : result
	}

	if (options.signal) {
		if (options.signal.aborted) {
			await pooledPage.close().catch(() => {})
			throw new FetchError(`Fetch of "${url}" was cancelled`, "cancelled")
		}
		options.signal.addEventListener(
			"abort",
			() => {
				void pooledPage.close().catch(() => {})
			},
			{ once: true },
		)
	}

	const navigations: Request[] = []
	const navigationResponses = new Map<Request, Response>()
	page.on("request", (request) => {
		if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
			navigations.push(request)
		}
	})
	page.on("response", (response) => {
		const request = response.request()
		if (navigations.includes(request)) navigationResponses.set(request, response)
	})

	let downgradeGuard: HTTPSDowngradeGuard | undefined
	try {
		// Playwright routes do not run again for redirect hops. Install the CDP
		// request-stage guard before any navigation, and never fall back if setup fails.
		downgradeGuard = await installHTTPSDowngradeGuard(page, url, pooledPage.proxyCredentials, MAX_RESPONSE_BYTES)
		const response = await Promise.race([
			page.goto(url, {
				waitUntil: "load",
				timeout: timeoutMs,
			}),
			downgradeGuard.waitForMainResponseTooLarge().then((): Response | null => {
				// stopLoading does not consistently settle Playwright's load wait. The
				// guard's own signal avoids waiting for the navigation timeout.
				assertMainResponseSize(downgradeGuard, url)
				return null
			}),
		]).catch((err: unknown) => {
			// Overflow first: a block recorded for the document's own host (say a refused
			// subresource) must not turn an oversized document into a network error.
			assertMainResponseSize(downgradeGuard, url)
			const blockedError = findNavigationBlock(pooledPage, navigations, url)
			if (blockedError) throw blockedError
			const downgradeError = navigationDowngradeError(downgradeGuard, url)
			if (downgradeError) throw downgradeError
			throw err
		})

		assertMainResponseSize(downgradeGuard, url)
		if (!response) {
			const blockedError = findNavigationBlock(pooledPage, navigations, url)
			if (blockedError) throw blockedError
			const downgradeError = navigationDowngradeError(downgradeGuard, url)
			if (downgradeError) throw downgradeError
			throw new FetchError(`No response from "${url}"`, "network")
		}

		const statusCode = response.status()
		if (statusCode >= 400) {
			const blockedError = findNavigationBlock(pooledPage, navigations, url)
			if (blockedError) throw blockedError
			const downgradeError = navigationDowngradeError(downgradeGuard, url)
			if (downgradeError) throw downgradeError
			throw new FetchError(`HTTP ${statusCode} ${response.statusText()} fetching "${url}"`, "http")
		}
		const initialDowngradeError = navigationDowngradeError(downgradeGuard, url)
		if (initialDowngradeError) throw initialDowngradeError

		const contentType = response.headers()["content-type"] ?? "application/octet-stream"
		if (isBinaryContentType(contentType)) {
			throw new FetchError(
				`Unsupported binary content-type "${contentType}" for "${url}". Only text-based content is supported`,
				"binary",
			)
		}

		// For non-HTML text content, read the body bytes directly.
		if (!isHTMLContentType(contentType)) {
			const finalURL = page.url()
			assertMainResponseSize(downgradeGuard, url)
			const buf = await response.body()
			if (buf.byteLength > MAX_RESPONSE_BYTES) {
				throw new FetchError(
					`Response too large: ${buf.byteLength} bytes exceeds the ${MAX_RESPONSE_BYTES / 1024 / 1024}MB limit for "${url}"`,
					"too_large",
				)
			}
			if (!isTextContentType(contentType)) {
				// Unknown non-binary type — try to decode as text
				let decoded: string
				try {
					decoded = new TextDecoder().decode(buf)
				} catch {
					throw new FetchError(`Unsupported content-type "${contentType}" for "${url}"`, "binary")
				}
				assertMainResponseSize(downgradeGuard, url)
				return finish({
					body: decoded,
					finalURL,
					contentType,
					statusCode,
					isHTML: false,
				})
			}
			assertMainResponseSize(downgradeGuard, url)
			return finish({
				body: new TextDecoder().decode(buf),
				finalURL,
				contentType,
				statusCode,
				isHTML: false,
			})
		}

		// HTML content — wait for network to settle so JS can finish rendering.
		// A script-initiated navigation can overflow during this wait, so the guard's
		// signal ends it early instead of delaying too_large until the timeout.
		await Promise.race([
			page.waitForLoadState("networkidle", { timeout: timeoutMs }).catch(() => {
				// networkidle may not fire on very busy pages — proceed with what we have.
			}),
			downgradeGuard.waitForMainResponseTooLarge(),
		])
		assertMainResponseSize(downgradeGuard, url)

		// Page script can move the main frame after load. Chromium then shows its own
		// error page or the proxy's 403 body, and neither is the content the caller asked for.
		const laterNavigations = navigations.slice(navigations.indexOf(response.request()) + 1)
		const lastNavigation = laterNavigations.at(-1)
		const lastResponse = lastNavigation && navigationResponses.get(lastNavigation)
		// Only the last navigation decides where the page ended. Its host can also hold a block from
		// a subresource, so a navigation that got a successful response is not reported as blocked.
		if (lastNavigation && !(lastResponse && lastResponse.status() < 400)) {
			const laterBlock = navigationEgressError(pooledPage, lastNavigation.url(), url)
			if (laterBlock) throw laterBlock
		}
		const laterDowngradeError = navigationDowngradeError(downgradeGuard, url)
		if (laterDowngradeError) throw laterDowngradeError
		// The same rule as the initial response: an error page is not the content the caller asked for.
		if (lastNavigation && lastResponse && lastResponse.status() >= 400) {
			throw new FetchError(
				`HTTP ${lastResponse.status()} ${lastResponse.statusText()} fetching "${url}" (the page navigated to "${lastNavigation.url()}")`,
				"http",
			)
		}
		const finalURL = page.url()
		if (!isHTTPURL(finalURL)) {
			const target = lastNavigation?.url() ?? finalURL
			throw new FetchError(
				`Network error fetching "${url}": the page navigated to "${target}", which did not load`,
				"network",
			)
		}

		// For format: text, use Playwright's built-in textContent extraction
		// which captures the rendered (post-JS) text.
		if (options.format === "text") {
			assertMainResponseSize(downgradeGuard, url)
			const textContent = (await page.textContent("body")) ?? ""
			const byteLength = new TextEncoder().encode(textContent).byteLength
			if (byteLength > MAX_RESPONSE_BYTES) {
				throw new FetchError(
					`Response too large: ${byteLength} bytes exceeds the ${MAX_RESPONSE_BYTES / 1024 / 1024}MB limit for "${url}"`,
					"too_large",
				)
			}
			assertMainResponseSize(downgradeGuard, url)
			return finish({
				body: textContent,
				finalURL,
				contentType,
				statusCode,
				isHTML: true,
				// Signal that text was extracted directly by Playwright — skip
				// content-converter's DOM-based text extraction.
			})
		}

		// For markdown/html, get the full rendered HTML.
		assertMainResponseSize(downgradeGuard, url)
		const html = await page.content()
		const byteLength = new TextEncoder().encode(html).byteLength
		if (byteLength > MAX_RESPONSE_BYTES) {
			throw new FetchError(
				`Response too large: ${byteLength} bytes exceeds the ${MAX_RESPONSE_BYTES / 1024 / 1024}MB limit for "${url}"`,
				"too_large",
			)
		}

		assertMainResponseSize(downgradeGuard, url)
		return finish({
			body: html,
			finalURL,
			contentType,
			statusCode,
			isHTML: true,
		})
	} catch (err: unknown) {
		if (err instanceof FetchError) throw err
		assertMainResponseSize(downgradeGuard, url)
		if (options.signal?.aborted) {
			throw new FetchError(`Fetch of "${url}" was cancelled`, "cancelled")
		}
		const name = err instanceof Error ? err.name : ""
		const message = err instanceof Error ? err.message : String(err)
		if (name === "TimeoutError" || message.includes("Timeout") || message.includes("timeout")) {
			throw new FetchError(
				`Timeout: request to "${url}" timed out after ${options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS} seconds`,
				"timeout",
			)
		}
		if (message.includes("ERR_NAME_NOT_RESOLVED") || message.includes("ENOTFOUND") || message.includes("getaddrinfo")) {
			throw transportError("dns", url)
		}
		if (message.includes("ERR_CONNECTION_REFUSED") || message.includes("ECONNREFUSED")) {
			throw transportError("refused", url)
		}
		if (message.includes("ERR_CONNECTION_RESET") || message.includes("ECONNRESET")) {
			throw transportError("reset", url)
		}
		throw new FetchError(`Network error fetching "${url}": ${message}`, "network")
	} finally {
		// Close the target before disabling interception, so a queued navigation
		// cannot escape in the teardown gap.
		await pooledPage.close().catch(() => {})
		await downgradeGuard?.close().catch(() => {})
	}
}

function assertMainResponseSize(guard: HTTPSDowngradeGuard | undefined, initialURL: string): void {
	if (!guard?.mainResponseTooLarge()) return
	throw new FetchError(
		`Response too large: response exceeds the ${MAX_RESPONSE_BYTES / 1024 / 1024}MB limit for "${initialURL}"`,
		"too_large",
	)
}

function navigationDowngradeError(guard: HTTPSDowngradeGuard | undefined, initialURL: string): FetchError | undefined {
	const downgrade = guard?.mainNavigationDowngrade()
	if (!downgrade) return undefined
	return new FetchError(downgradeMessage(downgrade, initialURL), "http")
}

function downgradeMessage(downgrade: MainNavigationDowngrade, initialURL: string): string {
	if (downgrade.unverifiedPredecessor) {
		return `Blocked HTTP redirect with an unverified predecessor to "${downgrade.toURL}" while fetching "${initialURL}"`
	}
	return `Blocked HTTPS to HTTP navigation from "${downgrade.fromURL}" to "${downgrade.toURL}" while fetching "${initialURL}"`
}

function findNavigationBlock(
	pooledPage: PooledPage,
	navigations: Request[],
	initialURL: string,
): FetchError | undefined {
	for (const navigation of navigations.toReversed()) {
		const blockedError = navigationEgressError(pooledPage, navigation.url(), initialURL)
		if (blockedError) return blockedError
	}
	return undefined
}

function navigationEgressError(
	pooledPage: PooledPage,
	navigationURL: string,
	initialURL: string,
): FetchError | undefined {
	const host = new URL(navigationURL).hostname
	const block = pooledPage.blockFor(host)
	if (block) {
		return new FetchError(
			formatBlockedMessage(
				block,
				navigationURL === requestURL(initialURL) ? undefined : { redirectURL: navigationURL },
			),
			"blocked",
		)
	}
	const proxyError = pooledPage.proxyErrorFor(host)
	if (proxyError) return new FetchError(proxyError, "network")
	// The guard answers a failed dial with a bare 502 or a failed tunnel, which reads like the site's fault.
	const dialFailure = pooledPage.dialFailureFor(host)
	if (dialFailure) return transportError(dialFailure, initialURL)
	return undefined
}

/** Chromium reports request URLs in canonical form and without the fragment. */
function requestURL(url: string): string {
	const parsed = new URL(url)
	parsed.hash = ""
	return parsed.href
}

function isHTTPURL(url: string): boolean {
	return url.startsWith("http://") || url.startsWith("https://")
}

// ---------------------------------------------------------------------------
// Native fetch fallback
// ---------------------------------------------------------------------------

const FALLBACK_WARNING =
	"Warning: Playwright is not installed. Fetching with native HTTP client — " +
	"JavaScript-rendered content (SPAs) will not be captured. " +
	"Run `npx playwright install chromium` to enable full SPA support."

async function fetchWithNative(url: string, options: FetchOptions): Promise<FetchResult> {
	const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS
	let result: HttpGetResult
	try {
		result = await httpGet(url, {
			policy: options.policy,
			timeoutMs: timeoutSeconds * 1000,
			maxBytes: MAX_RESPONSE_BYTES,
			maxRetries: THIRD_PARTY_MAX_RETRIES,
			signal: options.signal,
			headers: {
				Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			},
			rejectContentType: (contentType) => {
				const effectiveContentType = contentType || "application/octet-stream"
				if (!isBinaryContentType(effectiveContentType)) return undefined
				return `Unsupported binary content-type "${effectiveContentType}" for "${url}". Only text-based content is supported`
			},
		})
	} catch (err) {
		throw mapNativeError(err, url, timeoutSeconds)
	}

	if (result.statusCode >= 400) {
		throw new FetchError(`HTTP ${result.statusCode} ${result.statusText} fetching "${url}"`, "http")
	}

	const contentType = result.contentType || "application/octet-stream"
	return {
		body: result.body,
		finalURL: result.finalURL,
		contentType,
		statusCode: result.statusCode,
		isHTML: isHTMLContentType(contentType),
		fallbackWarning: FALLBACK_WARNING,
		...(result.uncheckedHosts ? { uncheckedHosts: result.uncheckedHosts } : {}),
	}
}

function mapNativeError(err: unknown, url: string, timeoutSeconds: number): FetchError {
	if (err instanceof EgressBlockedError) return new FetchError(err.message, "blocked")
	if (!(err instanceof HttpClientError)) return networkError(url, err instanceof Error ? err.message : String(err))

	switch (err.kind) {
		case "timeout":
			return new FetchError(`Timeout: request to "${url}" timed out after ${timeoutSeconds} seconds`, "timeout")
		case "cancelled":
			return new FetchError(`Fetch of "${url}" was cancelled`, "cancelled")
		case "too_large":
			return new FetchError(
				`Response too large: response exceeds the ${MAX_RESPONSE_BYTES / 1024 / 1024}MB limit for "${url}"`,
				"too_large",
			)
		case "binary":
			return new FetchError(err.message, "binary")
		case "redirect":
			return new FetchError(err.message, "http")
		case "dns":
			return transportError("dns", url)
		case "network":
			return networkError(url, err.message)
	}
}

function networkError(url: string, message: string): FetchError {
	if (message.includes("ECONNREFUSED")) return transportError("refused", url)
	if (message.includes("ECONNRESET") || message.includes("EPIPE")) return transportError("reset", url)
	return new FetchError(`Network error fetching "${url}": ${message}`, "network")
}

/** One wording for both paths, so the model reads the same error with or without a browser. */
function transportError(failure: DialFailure, url: string): FetchError {
	switch (failure) {
		case "dns":
			return new FetchError(`DNS error: could not resolve hostname for "${url}"`, "network")
		case "refused":
			return new FetchError(`Connection refused: "${url}"`, "network")
		case "reset":
			return new FetchError(`Connection reset while fetching "${url}"`, "network")
	}
}
