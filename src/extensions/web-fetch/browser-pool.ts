/**
 * Browser pool — manages a single Playwright browser instance.
 *
 * - Lazy initialization: browser is created on first use.
 * - Reuse: subsequent fetches reuse the same browser instance.
 * - Idle timeout: browser auto-closes after 60 seconds with no getBrowser() call
 *   and no open page.
 * - Crash recovery: if the browser dies, the next call lazily creates a new one.
 */

import type { Browser, BrowserContext, LaunchOptions, Page } from "playwright"
import type { EgressBlock } from "./egress/errors.js"
import type { EgressPolicy } from "./egress/policy.js"
import { type DialFailure, type EgressProxy, startEgressProxy } from "./egress/proxy.js"

/** Default idle timeout (ms). */
const DEFAULT_IDLE_TIMEOUT_MS = 60_000

export interface BrowserPoolOptions {
	idleTimeoutMs?: number
	startProxy?: () => Promise<EgressProxy>
}

export interface PooledPage {
	page: Page
	/** Credentials for this page's proxy registration; used only for CDP Proxy auth challenges. */
	proxyCredentials: { username: string; password: string }
	/** A block this page's own requests hit for the host. Other pages never show up here. */
	blockFor(host: string): EgressBlock | undefined
	/** A sanitized upstream proxy config error this page hit for the host. */
	proxyErrorFor(host: string): string | undefined
	/** Why this page's last dial to the host failed, when it failed. */
	dialFailureFor(host: string): DialFailure | undefined
	/** @deprecated Legacy compatibility only; always empty because failed local DNS rejects forwarding. */
	uncheckedHosts(): string[]
	close(): Promise<void>
}

export interface PooledBrowser {
	/** The policy applies to every request of this page and to no other page. */
	newPage(policy: EgressPolicy): Promise<PooledPage>
}

export class EgressProxyStartError extends Error {
	constructor(cause: unknown) {
		super("Failed to start the web_fetch egress proxy", { cause })
		this.name = "EgressProxyStartError"
	}
}

interface ActiveBrowser {
	browser: Browser
	pooled: PooledBrowser
	stopProxy: () => Promise<void>
	openPages: number
}

interface PageTracker {
	opened(): void
	closed(): void
}

function proxyServer(proxy: Pick<EgressProxy, "port">): string {
	return `http://127.0.0.1:${proxy.port}`
}

/**
 * The launch-level proxy has no credentials on purpose. Every page gets its own
 * credentials in newPage(), so any traffic outside a page context gets 407.
 */
export function buildChromiumLaunchOptions(proxy: Pick<EgressProxy, "port">): LaunchOptions {
	return {
		headless: true,
		proxy: { server: proxyServer(proxy) },
		args: [
			"--proxy-bypass-list=<-loopback>",
			"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
			"--disable-quic",
		],
	}
}

/**
 * Returns true when the error indicates Chromium is permanently unavailable
 * (not installed). Returns false for transient failures that should be retried.
 */
function isPermanentLaunchError(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err)
	return message.includes("Executable doesn't exist") || message.includes("Cannot find module")
}

export class BrowserPool {
	private readonly idleTimeoutMs: number
	private readonly startProxy: () => Promise<EgressProxy>
	private active: ActiveBrowser | null = null
	private launchPromise: Promise<ActiveBrowser | null> | null = null
	private idleTimer: ReturnType<typeof setTimeout> | null = null
	private playwrightAvailable: boolean | null = null

	constructor(options?: BrowserPoolOptions) {
		this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
		this.startProxy = options?.startProxy ?? (() => startEgressProxy())
	}

	/**
	 * Get a Playwright browser instance. Returns null if Playwright is not
	 * installed (the caller should fall back to native fetch).
	 *
	 * The browser is created lazily on first call, reused across calls, and
	 * automatically closed after the configured idle timeout.
	 */
	async getBrowser(): Promise<PooledBrowser | null> {
		const pw = await this.loadPlaywright()
		if (!pw) return null

		// If we have a live browser, reuse it.
		if (this.active?.browser.isConnected()) {
			this.resetIdleTimer()
			return this.active.pooled
		}

		// The previous browser crashed or was closed. Clean up its proxy too.
		if (this.active) await this.closeBrowser()

		// Concurrent callers share one proxy and launch: awaiting launch() twice
		// would start two Chromium processes and orphan the first one.
		let launching = this.launchPromise
		if (!launching) {
			launching = this.launch(pw).finally(() => {
				this.launchPromise = null
			})
			this.launchPromise = launching
		}
		const active = await launching
		return active?.pooled ?? null
	}

	private async launch(pw: typeof import("playwright")): Promise<ActiveBrowser | null> {
		let proxy: EgressProxy
		try {
			proxy = await this.startProxy()
		} catch (error) {
			throw new EgressProxyStartError(error)
		}

		let stopPromise: Promise<void> | null = null
		const stopProxy = () => {
			if (!stopPromise) stopPromise = proxy.stop()
			return stopPromise
		}

		try {
			const browser = await pw.chromium.launch(buildChromiumLaunchOptions(proxy))
			const active: ActiveBrowser = {
				browser,
				pooled: createPooledBrowser(browser, proxy, {
					opened: () => {
						active.openPages++
					},
					closed: () => {
						active.openPages--
						if (active.openPages === 0 && this.active === active) this.resetIdleTimer()
					},
				}),
				stopProxy,
				openPages: 0,
			}

			// Auto-cleanup if the browser crashes or disconnects unexpectedly.
			// A stale browser disconnecting must not null its replacement.
			browser.on("disconnected", () => {
				if (this.active === active) {
					this.active = null
					this.clearIdleTimer()
				}
				void stopProxy().catch(() => {})
			})

			if (!browser.isConnected()) {
				await stopProxy().catch(() => {})
				return null
			}
			this.active = active
			this.resetIdleTimer()
			return active
		} catch (err) {
			await stopProxy().catch(() => {})
			// Only permanently disable Playwright when Chromium is genuinely
			// not installed. Transient errors (resource exhaustion, file locks)
			// should allow retry on the next call.
			if (isPermanentLaunchError(err)) {
				this.playwrightAvailable = false
			}
			return null
		}
	}

	/** Shut down the browser pool. Closes any live browser, and waits for
	 *  (then closes) any browser still being launched. */
	async shutdown(): Promise<void> {
		const launching = this.launchPromise
		if (launching) {
			try {
				await launching
			} catch (error) {
				if (!(error instanceof EgressProxyStartError)) throw error
			}
		}
		await this.closeBrowser()
	}

	/** Check whether Playwright was detected as available. */
	isPlaywrightAvailable(): boolean {
		return this.playwrightAvailable === true
	}

	private async loadPlaywright(): Promise<typeof import("playwright") | null> {
		if (this.playwrightAvailable === false) return null
		try {
			const pw = await import("playwright")
			this.playwrightAvailable = true
			return pw
		} catch {
			this.playwrightAvailable = false
			return null
		}
	}

	private resetIdleTimer(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer)
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null
			// A fetch can take longer than the idle timeout. Closing the last page restarts the timer.
			if (this.active && this.active.openPages > 0) return
			void this.closeBrowser()
		}, this.idleTimeoutMs)
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer)
		this.idleTimer = null
	}

	private async closeBrowser(): Promise<void> {
		this.clearIdleTimer()
		const active = this.active
		if (!active) return
		this.active = null
		try {
			await active.browser.close()
		} catch {
			// Already closed or crashed, so there is nothing to do.
		}
		await active.stopProxy().catch(() => {})
	}
}

function createPooledBrowser(browser: Browser, proxy: EgressProxy, pages: PageTracker): PooledBrowser {
	return {
		async newPage(policy) {
			const registration = proxy.register(policy)
			pages.opened()
			let released = false
			// close(), the context "close" event and the error paths can all fire for one page.
			const releasePage = () => {
				if (released) return
				released = true
				registration.release()
				pages.closed()
			}
			let context: BrowserContext
			try {
				context = await browser.newContext({
					serviceWorkers: "block",
					proxy: {
						server: proxyServer(proxy),
						// Explicit, because Playwright drops its own "<-loopback>" when
						// PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK is set.
						bypass: "<-loopback>",
						username: registration.username,
						password: registration.password,
					},
				})
			} catch (error) {
				releasePage()
				throw error
			}
			// Covers a context closed by a browser crash too, not only by close().
			context.once("close", releasePage)
			try {
				const page = await context.newPage()
				let closePromise: Promise<void> | null = null
				return {
					page,
					proxyCredentials: { username: registration.username, password: registration.password },
					blockFor: (host) => registration.blockFor(host),
					proxyErrorFor: (host) => registration.proxyErrorFor(host),
					dialFailureFor: (host) => registration.dialFailureFor(host),
					uncheckedHosts: () => registration.uncheckedHosts(),
					close() {
						if (!closePromise) {
							closePromise = context.close().finally(releasePage)
						}
						return closePromise
					},
				}
			} catch (error) {
				await context.close().catch(() => {})
				releasePage()
				throw error
			}
		},
	}
}

// ---------------------------------------------------------------------------
// Default singleton — keeps the same module-level API for consumers.
// ---------------------------------------------------------------------------

const defaultPool = new BrowserPool()

export async function getBrowser(): Promise<PooledBrowser | null> {
	return defaultPool.getBrowser()
}

export async function shutdownBrowserPool(): Promise<void> {
	return defaultPool.shutdown()
}

export function isPlaywrightAvailable(): boolean {
	return defaultPool.isPlaywrightAvailable()
}
