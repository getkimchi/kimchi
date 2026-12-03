import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest"
import type { EgressPolicy } from "./egress/policy.js"
import type { EgressProxy, EgressProxyRegistration } from "./egress/proxy.js"

// We test the browser pool by mocking the playwright import.
// Use dynamic import reset to control what import("playwright") returns.

interface MockContext {
	newPage: Mock
	close: Mock
	once: Mock
}

interface MockRegistration extends EgressProxyRegistration {
	blockFor: Mock
	proxyErrorFor: Mock
	dialFailureFor: Mock
	release: Mock
}

interface MockProxy extends EgressProxy {
	register: Mock
	stop: Mock
	registrations: Array<{ policy: EgressPolicy; registration: MockRegistration }>
}

let mockPage: { close: Mock }
let mockContext: MockContext
let mockBrowser: {
	isConnected: () => boolean
	close: Mock
	on: Mock
	newContext: Mock
}
let mockProxy: MockProxy

let launchMock: Mock
let startProxyMock: Mock
let playwrightImportFails: boolean

vi.mock("playwright", () => {
	return {
		get chromium() {
			if (playwrightImportFails) {
				throw new Error("Cannot find module 'playwright'")
			}
			return { launch: (...args: unknown[]) => launchMock(...args) }
		},
	}
})

import { BrowserPool, buildChromiumLaunchOptions, EgressProxyStartError, type PooledBrowser } from "./browser-pool.js"

function makeProxy(port = 3128): MockProxy {
	const registrations: MockProxy["registrations"] = []
	return {
		port,
		registrations,
		register: vi.fn().mockImplementation((policy: EgressPolicy) => {
			const index = registrations.length + 1
			const registration: MockRegistration = {
				username: `user-${index}`,
				password: `password-${index}`,
				blockFor: vi.fn(),
				proxyErrorFor: vi.fn(),
				dialFailureFor: vi.fn(),
				uncheckedHosts: vi.fn().mockReturnValue([]),
				release: vi.fn(),
			}
			registrations.push({ policy, registration })
			return registration
		}),
		stop: vi.fn().mockResolvedValue(undefined),
	}
}

function makeContext(page = { close: vi.fn() }): MockContext {
	return {
		newPage: vi.fn().mockResolvedValue(page),
		close: vi.fn().mockResolvedValue(undefined),
		once: vi.fn(),
	}
}

function contextOptions(index: number): unknown {
	return {
		serviceWorkers: "block",
		proxy: {
			server: "http://127.0.0.1:3128",
			bypass: "<-loopback>",
			username: `user-${index}`,
			password: `password-${index}`,
		},
	}
}

/** A pooled browser has no proxy handle, so check which proxy its pages register with. */
async function expectUsesProxy(browser: PooledBrowser | null, proxy: MockProxy): Promise<void> {
	if (!browser) throw new Error("expected a pooled browser")
	const registered = proxy.register.mock.calls.length
	const page = await browser.newPage(PUBLIC_ONLY)
	expect(proxy.register).toHaveBeenCalledTimes(registered + 1)
	// An open page keeps the browser from closing on idle, so the probe must not leave one behind.
	await page.close()
}

const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }
const PRIVATE_NETWORKS: EgressPolicy = { allowPrivateNetworks: true }

function createPool(options?: { idleTimeoutMs?: number }): BrowserPool {
	return new BrowserPool({
		...options,
		startProxy: () => startProxyMock(),
	})
}

describe("BrowserPool", () => {
	let pool: BrowserPool

	beforeEach(() => {
		playwrightImportFails = false
		mockPage = { close: vi.fn() }
		mockContext = makeContext(mockPage)
		mockProxy = makeProxy()

		let connected = true
		mockBrowser = {
			isConnected: () => connected,
			close: vi.fn().mockImplementation(async () => {
				connected = false
			}),
			on: vi.fn(),
			newContext: vi.fn().mockResolvedValue(mockContext),
		}

		launchMock = vi.fn().mockResolvedValue(mockBrowser)
		startProxyMock = vi.fn().mockImplementation(async () => mockProxy)
		pool = createPool()
	})

	afterEach(async () => {
		await pool.shutdown()
		vi.restoreAllMocks()
	})

	it("launch options exactly match the egress contract", () => {
		const options = buildChromiumLaunchOptions({ port: 3128 })
		expect(options).toEqual({
			headless: true,
			proxy: { server: "http://127.0.0.1:3128" },
			args: [
				"--proxy-bypass-list=<-loopback>",
				"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
				"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
				"--disable-quic",
			],
		})
		expect(options.proxy?.bypass).toBeUndefined()
	})

	it("returns a browser on first call (lazy init)", async () => {
		const browser = await pool.getBrowser()
		await expectUsesProxy(browser, mockProxy)
		expect(launchMock).toHaveBeenCalledOnce()
		expect(launchMock).toHaveBeenCalledWith({
			headless: true,
			proxy: { server: "http://127.0.0.1:3128" },
			args: [
				"--proxy-bypass-list=<-loopback>",
				"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
				"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
				"--disable-quic",
			],
		})
	})

	it("starts the egress proxy before launching Chromium and gives the launch proxy no credentials", async () => {
		const events: string[] = []
		startProxyMock.mockImplementation(async () => {
			events.push("proxy started")
			return mockProxy
		})
		launchMock.mockImplementation(async () => {
			events.push("Chromium launched")
			return mockBrowser
		})

		await pool.getBrowser()

		expect(events).toEqual(["proxy started", "Chromium launched"])
		expect(launchMock).toHaveBeenCalledWith({
			headless: true,
			proxy: { server: "http://127.0.0.1:3128" },
			args: [
				"--proxy-bypass-list=<-loopback>",
				"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
				"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
				"--disable-quic",
			],
		})
	})

	it("reuses the browser on subsequent calls", async () => {
		const first = await pool.getBrowser()
		const second = await pool.getBrowser()
		expect(first).toBe(second)
		expect(launchMock).toHaveBeenCalledOnce()
		expect(startProxyMock).toHaveBeenCalledOnce()
	})

	it("returns null when playwright is not installed", async () => {
		playwrightImportFails = true
		pool = createPool()
		const browser = await pool.getBrowser()
		expect(browser).toBeNull()
		expect(pool.isPlaywrightAvailable()).toBe(false)
	})

	it("returns null on subsequent calls after playwright was detected as missing", async () => {
		playwrightImportFails = true
		pool = createPool()
		await pool.getBrowser()
		// Even if we "fix" it, the cached flag stays false within the session
		playwrightImportFails = false
		const browser = await pool.getBrowser()
		expect(browser).toBeNull()
	})

	it("returns null when chromium executable is missing and permanently disables", async () => {
		launchMock.mockRejectedValue(new Error("browserType.launch: Executable doesn't exist at /path/to/chromium"))
		const browser = await pool.getBrowser()
		expect(browser).toBeNull()
		expect(pool.isPlaywrightAvailable()).toBe(false)
		expect(mockProxy.stop).toHaveBeenCalledOnce()

		// Subsequent call should not retry
		launchMock.mockResolvedValue(mockBrowser)
		const second = await pool.getBrowser()
		expect(second).toBeNull()
		expect(launchMock).toHaveBeenCalledOnce()
		expect(startProxyMock).toHaveBeenCalledOnce()
	})

	it("retries after transient launch error (e.g. ENOMEM)", async () => {
		launchMock.mockRejectedValueOnce(new Error("spawn ENOMEM"))
		const first = await pool.getBrowser()
		expect(first).toBeNull()
		expect(mockProxy.stop).toHaveBeenCalledOnce()
		// playwrightAvailable should still be true so next call retries
		expect(pool.isPlaywrightAvailable()).toBe(true)

		// Next call succeeds
		launchMock.mockResolvedValue(mockBrowser)
		const second = await pool.getBrowser()
		await expectUsesProxy(second, mockProxy)
		expect(launchMock).toHaveBeenCalledTimes(2)
		expect(startProxyMock).toHaveBeenCalledTimes(2)
	})

	it("creates a new browser after the old one disconnects", async () => {
		const first = await pool.getBrowser()
		await expectUsesProxy(first, mockProxy)

		// Simulate disconnect: fire the "disconnected" handler
		const disconnectHandler = mockBrowser.on.mock.calls.find(
			(call: unknown[]) => call[0] === "disconnected",
		)?.[1] as () => void
		expect(disconnectHandler).toBeDefined()
		disconnectHandler()

		// Create a new mock browser and proxy for the re-launch
		const newBrowser = {
			isConnected: () => true,
			close: vi.fn(),
			on: vi.fn(),
			newContext: vi.fn().mockResolvedValue(makeContext()),
		}
		const newProxy = makeProxy(3129)
		launchMock.mockResolvedValue(newBrowser)
		startProxyMock.mockResolvedValue(newProxy)

		const second = await pool.getBrowser()
		await expectUsesProxy(second, newProxy)
		expect(second).not.toBe(first)
		expect(launchMock).toHaveBeenCalledTimes(2)
	})

	it("shutdown closes the browser", async () => {
		await pool.getBrowser()
		await pool.shutdown()
		expect(mockBrowser.close).toHaveBeenCalled()
	})

	it("shutdown is safe to call with no browser", async () => {
		// Should not throw
		await pool.shutdown()
	})

	it("registers disconnected event handler", async () => {
		await pool.getBrowser()
		expect(mockBrowser.on).toHaveBeenCalledWith("disconnected", expect.any(Function))
	})

	it("new pages use a fresh context with serviceWorkers: block", async () => {
		const firstPage = { close: vi.fn() }
		const secondPage = { close: vi.fn() }
		const firstContext = makeContext(firstPage)
		const secondContext = makeContext(secondPage)
		mockBrowser.newContext.mockResolvedValueOnce(firstContext).mockResolvedValueOnce(secondContext)
		const browser = await pool.getBrowser()
		if (!browser) throw new Error("expected a pooled browser")

		const first = await browser.newPage(PUBLIC_ONLY)
		const second = await browser.newPage(PUBLIC_ONLY)

		expect(mockBrowser.newContext).toHaveBeenCalledTimes(2)
		expect(mockBrowser.newContext).toHaveBeenNthCalledWith(1, contextOptions(1))
		expect(mockBrowser.newContext).toHaveBeenNthCalledWith(2, contextOptions(2))
		expect(firstContext.newPage).toHaveBeenCalledOnce()
		expect(secondContext.newPage).toHaveBeenCalledOnce()
		expect(first.page).toBe(firstPage)
		expect(second.page).toBe(secondPage)
	})

	it("closing a pooled page closes its context, so no connection outlives one fetch", async () => {
		const browser = await pool.getBrowser()
		if (!browser) throw new Error("expected a pooled browser")
		const pooledPage = await browser.newPage(PUBLIC_ONLY)

		await pooledPage.close()
		await pooledPage.close()

		expect(mockContext.close).toHaveBeenCalledOnce()
		expect(mockPage.close).not.toHaveBeenCalled()
	})

	it("closes the context when creating its page fails", async () => {
		mockContext.newPage.mockRejectedValue(new Error("newPage failed"))
		const browser = await pool.getBrowser()
		if (!browser) throw new Error("expected a pooled browser")

		await expect(browser.newPage(PUBLIC_ONLY)).rejects.toThrow("newPage failed")
		expect(mockContext.close).toHaveBeenCalledOnce()
	})

	describe("per-page proxy credentials", () => {
		it("newPage registers the given policy and passes its credentials to the context", async () => {
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")

			await browser.newPage(PRIVATE_NETWORKS)

			expect(mockProxy.register).toHaveBeenCalledOnce()
			expect(mockProxy.register).toHaveBeenCalledWith(PRIVATE_NETWORKS)
			expect(mockBrowser.newContext).toHaveBeenCalledWith(contextOptions(1))
		})

		it("two pages get separate registrations, each with its own policy", async () => {
			mockBrowser.newContext.mockResolvedValueOnce(makeContext()).mockResolvedValueOnce(makeContext())
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")

			await browser.newPage(PUBLIC_ONLY)
			await browser.newPage(PRIVATE_NETWORKS)

			expect(mockProxy.registrations.map((entry) => entry.policy)).toEqual([PUBLIC_ONLY, PRIVATE_NETWORKS])
			expect(mockBrowser.newContext).toHaveBeenNthCalledWith(1, contextOptions(1))
			expect(mockBrowser.newContext).toHaveBeenNthCalledWith(2, contextOptions(2))
		})

		it("closing the page releases its credentials after the context closes", async () => {
			const events: string[] = []
			mockContext.close.mockImplementation(async () => {
				events.push("context closed")
			})
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")
			const pooledPage = await browser.newPage(PUBLIC_ONLY)
			const registration = mockProxy.registrations[0]?.registration
			if (!registration) throw new Error("expected a registration")
			registration.release.mockImplementation(() => events.push("released"))
			expect(registration.release).not.toHaveBeenCalled()

			await pooledPage.close()

			expect(events).toEqual(["context closed", "released"])
		})

		it("releases the credentials even when closing the context fails", async () => {
			mockContext.close.mockRejectedValue(new Error("context already gone"))
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")
			const pooledPage = await browser.newPage(PUBLIC_ONLY)

			await expect(pooledPage.close()).rejects.toThrow("context already gone")

			expect(mockProxy.registrations[0]?.registration.release).toHaveBeenCalled()
		})

		it("releases the credentials when the context closes on its own (browser crash)", async () => {
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")
			await browser.newPage(PUBLIC_ONLY)
			const onClose = mockContext.once.mock.calls.find((call: unknown[]) => call[0] === "close")?.[1]
			if (typeof onClose !== "function") throw new Error("expected a context close handler")

			onClose()

			expect(mockProxy.registrations[0]?.registration.release).toHaveBeenCalled()
		})

		it("releases the credentials when creating the page fails", async () => {
			mockContext.newPage.mockRejectedValue(new Error("newPage failed"))
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")

			await expect(browser.newPage(PUBLIC_ONLY)).rejects.toThrow("newPage failed")

			expect(mockProxy.registrations[0]?.registration.release).toHaveBeenCalled()
		})

		it("a page reports the blocks of its own registration only", async () => {
			const block = { host: "internal.test", address: "127.0.0.1", reason: "loopback", optInHelps: true }
			mockBrowser.newContext.mockResolvedValueOnce(makeContext()).mockResolvedValueOnce(makeContext())
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")
			const blocked = await browser.newPage(PUBLIC_ONLY)
			const other = await browser.newPage(PUBLIC_ONLY)
			const [blockedEntry, otherEntry] = mockProxy.registrations
			if (!blockedEntry || !otherEntry) throw new Error("expected two registrations")
			blockedEntry.registration.blockFor.mockImplementation((host: string) =>
				host === "internal.test" ? block : undefined,
			)

			expect(blocked.blockFor("internal.test")).toBe(block)
			expect(blocked.blockFor("public.test")).toBeUndefined()
			expect(other.blockFor("internal.test")).toBeUndefined()
			expect(otherEntry.registration.blockFor).toHaveBeenCalledWith("internal.test")
		})

		it("a page reports the dial failures of its own registration only", async () => {
			mockBrowser.newContext.mockResolvedValueOnce(makeContext()).mockResolvedValueOnce(makeContext())
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")
			const failed = await browser.newPage(PUBLIC_ONLY)
			const other = await browser.newPage(PUBLIC_ONLY)
			const [failedEntry, otherEntry] = mockProxy.registrations
			if (!failedEntry || !otherEntry) throw new Error("expected two registrations")
			failedEntry.registration.dialFailureFor.mockImplementation((host: string) =>
				host === "missing.test" ? "dns" : undefined,
			)

			expect(failed.dialFailureFor("missing.test")).toBe("dns")
			expect(failed.dialFailureFor("public.test")).toBeUndefined()
			expect(other.dialFailureFor("missing.test")).toBeUndefined()
			expect(otherEntry.registration.dialFailureFor).toHaveBeenCalledWith("missing.test")
		})

		it("releases the credentials when creating the context fails", async () => {
			mockBrowser.newContext.mockRejectedValue(new Error("newContext failed"))
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")

			await expect(browser.newPage(PUBLIC_ONLY)).rejects.toThrow("newContext failed")

			expect(mockProxy.registrations[0]?.registration.release).toHaveBeenCalledOnce()
		})
	})

	it("stops the egress proxy when the browser closes on shutdown", async () => {
		await pool.getBrowser()
		await pool.shutdown()
		expect(mockProxy.stop).toHaveBeenCalledOnce()
	})

	it("stops the egress proxy when the browser closes on disconnect", async () => {
		await pool.getBrowser()
		const disconnectHandler = mockBrowser.on.mock.calls.find(
			(call: unknown[]) => call[0] === "disconnected",
		)?.[1] as () => void

		disconnectHandler()
		disconnectHandler()

		expect(mockProxy.stop).toHaveBeenCalledOnce()
	})

	it("a proxy start failure rejects with EgressProxyStartError and does not launch Chromium", async () => {
		startProxyMock.mockRejectedValue(new Error("listen EACCES"))

		await expect(pool.getBrowser()).rejects.toBeInstanceOf(EgressProxyStartError)
		expect(launchMock).not.toHaveBeenCalled()
		expect(pool.isPlaywrightAvailable()).toBe(true)
	})

	it("retries the proxy start on the next call after a failure", async () => {
		startProxyMock.mockRejectedValueOnce(new Error("listen EADDRINUSE"))
		await expect(pool.getBrowser()).rejects.toBeInstanceOf(EgressProxyStartError)

		const browser = await pool.getBrowser()

		await expectUsesProxy(browser, mockProxy)
		expect(startProxyMock).toHaveBeenCalledTimes(2)
		expect(launchMock).toHaveBeenCalledOnce()
	})

	it("starts the proxy without a global policy source", async () => {
		await pool.getBrowser()

		expect(startProxyMock).toHaveBeenCalledWith()
	})

	it("concurrent cold callers share a single Chromium launch (reviewer race repro)", async () => {
		// Two+ callers both passing the isConnected check used to each start
		// Chromium; the last assignment orphaned the earlier process for the
		// process lifetime.
		let resolveLaunch!: (b: typeof mockBrowser) => void
		launchMock.mockImplementation(
			() =>
				new Promise<typeof mockBrowser>((resolve) => {
					resolveLaunch = resolve
				}),
		)
		const calls = [pool.getBrowser(), pool.getBrowser(), pool.getBrowser(), pool.getBrowser()]
		await vi.waitFor(() => expect(launchMock).toHaveBeenCalledOnce(), { timeout: 1000 })
		resolveLaunch(mockBrowser)
		const results = await Promise.all(calls)
		expect(launchMock).toHaveBeenCalledOnce()
		expect(startProxyMock).toHaveBeenCalledOnce()
		await expectUsesProxy(results[0], mockProxy)
		expect(results).toEqual([results[0], results[0], results[0], results[0]])
	})

	it("a stale browser's disconnect does not null its replacement", async () => {
		const handlersByBrowser = new Map<object, () => void>()
		const makeBrowser = () => {
			let connected = true
			const b = {
				isConnected: () => connected,
				close: vi.fn().mockImplementation(async () => {
					connected = false
				}),
				on: vi.fn().mockImplementation((_event: string, handler: () => void) => {
					handlersByBrowser.set(b, handler)
				}),
				newContext: vi.fn().mockResolvedValue(makeContext()),
			}
			return b
		}
		const b1 = makeBrowser()
		launchMock.mockResolvedValueOnce(b1)
		await pool.getBrowser()
		// Fire b1's disconnect: the pool should null it (identity matches).
		const b1Handler = handlersByBrowser.get(b1)
		if (!b1Handler) throw new Error("expected a disconnect handler for b1")
		b1Handler()

		const b2 = makeBrowser()
		const secondProxy = makeProxy(3129)
		launchMock.mockResolvedValueOnce(b2)
		startProxyMock.mockResolvedValueOnce(secondProxy)
		const second = await pool.getBrowser()
		await expectUsesProxy(second, secondProxy)
		expect(await pool.getBrowser()).toBe(second)
		b1Handler() // the stale callback fires late

		expect(await pool.getBrowser()).toBe(second)
		expect(launchMock).toHaveBeenCalledTimes(2)
	})

	describe("idle timeout", () => {
		beforeEach(() => {
			vi.useFakeTimers()
			pool = createPool({ idleTimeoutMs: 500 })
		})

		afterEach(() => {
			vi.useRealTimers()
		})

		it("closes browser after idle timeout expires", async () => {
			await pool.getBrowser()
			expect(mockBrowser.close).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(500)

			expect(mockBrowser.close).toHaveBeenCalledOnce()
		})

		it("stops the egress proxy when the browser closes on idle", async () => {
			await pool.getBrowser()

			await vi.advanceTimersByTimeAsync(500)

			expect(mockProxy.stop).toHaveBeenCalledOnce()
		})

		it("resets idle timer on subsequent getBrowser calls", async () => {
			await pool.getBrowser()

			// Advance partway — browser should still be alive
			await vi.advanceTimersByTimeAsync(400)
			expect(mockBrowser.close).not.toHaveBeenCalled()

			// Second call resets the timer
			await pool.getBrowser()

			// Advance another 400ms (800ms total, but only 400ms since reset)
			await vi.advanceTimersByTimeAsync(400)
			expect(mockBrowser.close).not.toHaveBeenCalled()

			// Advance past the reset timer
			await vi.advanceTimersByTimeAsync(100)
			expect(mockBrowser.close).toHaveBeenCalledOnce()
		})

		async function openPage() {
			const browser = await pool.getBrowser()
			if (!browser) throw new Error("expected a pooled browser")
			return browser.newPage(PUBLIC_ONLY)
		}

		function fireContextClose(callIndex = 0): void {
			const onClose = mockContext.once.mock.calls.filter((call: unknown[]) => call[0] === "close")[callIndex]?.[1]
			if (typeof onClose !== "function") throw new Error("expected a context close listener")
			onClose()
		}

		it("keeps the browser and proxy open while a page is open past the idle timeout", async () => {
			await openPage()

			await vi.advanceTimersByTimeAsync(2000)

			expect(mockBrowser.close).not.toHaveBeenCalled()
			expect(mockProxy.stop).not.toHaveBeenCalled()
		})

		it("closes the browser one idle timeout after the last page closes", async () => {
			const page = await openPage()
			await vi.advanceTimersByTimeAsync(2000)

			await page.close()
			await vi.advanceTimersByTimeAsync(499)
			expect(mockBrowser.close).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(1)
			expect(mockBrowser.close).toHaveBeenCalledOnce()
			expect(mockProxy.stop).toHaveBeenCalledOnce()
		})

		it("stays open until every open page is closed", async () => {
			const first = await openPage()
			const second = await openPage()

			await first.close()
			await vi.advanceTimersByTimeAsync(2000)
			expect(mockBrowser.close).not.toHaveBeenCalled()

			await second.close()
			await vi.advanceTimersByTimeAsync(500)
			expect(mockBrowser.close).toHaveBeenCalledOnce()
		})

		it("counts a page once when close() and the context close event both fire", async () => {
			const first = await openPage()
			const second = await openPage()

			await first.close()
			fireContextClose(0)
			await first.close()
			await vi.advanceTimersByTimeAsync(2000)

			expect(mockBrowser.close).not.toHaveBeenCalled()

			await second.close()
			await vi.advanceTimersByTimeAsync(500)
			expect(mockBrowser.close).toHaveBeenCalledOnce()
		})

		it("a context closed without close(), such as by a crash, no longer counts as open", async () => {
			await openPage()

			fireContextClose()
			await vi.advanceTimersByTimeAsync(500)

			expect(mockBrowser.close).toHaveBeenCalledOnce()
		})

		it("a page whose context failed to open does not keep the browser open", async () => {
			mockBrowser.newContext.mockRejectedValueOnce(new Error("newContext failed"))

			await expect(openPage()).rejects.toThrow("newContext failed")
			await vi.advanceTimersByTimeAsync(500)

			expect(mockBrowser.close).toHaveBeenCalledOnce()
		})

		it("a page that failed to open does not keep the browser open", async () => {
			mockContext.newPage.mockRejectedValueOnce(new Error("newPage failed"))

			await expect(openPage()).rejects.toThrow("newPage failed")
			await vi.advanceTimersByTimeAsync(500)

			expect(mockBrowser.close).toHaveBeenCalledOnce()
		})

		it("shutdown closes the browser even while a page is open", async () => {
			await openPage()

			await pool.shutdown()

			expect(mockBrowser.close).toHaveBeenCalledOnce()
			expect(mockProxy.stop).toHaveBeenCalledOnce()
		})

		it("closing a page of a browser that is no longer active starts no idle timer", async () => {
			const page = await openPage()
			await pool.shutdown()

			await page.close()

			expect(vi.getTimerCount()).toBe(0)
		})

		it("creates a new browser after idle timeout closed the previous one", async () => {
			const first = await pool.getBrowser()
			await expectUsesProxy(first, mockProxy)

			// Let idle timeout fire
			await vi.advanceTimersByTimeAsync(500)
			expect(mockBrowser.close).toHaveBeenCalledOnce()

			// New browser and proxy for next call
			const newBrowser = {
				isConnected: () => true,
				close: vi.fn(),
				on: vi.fn(),
				newContext: vi.fn().mockResolvedValue(makeContext()),
			}
			const newProxy = makeProxy(3129)
			launchMock.mockResolvedValue(newBrowser)
			startProxyMock.mockResolvedValue(newProxy)

			const second = await pool.getBrowser()
			await expectUsesProxy(second, newProxy)
			expect(second).not.toBe(first)
			expect(launchMock).toHaveBeenCalledTimes(2)
		})
	})

	describe("crash recovery", () => {
		it("recovers after browser disconnect and serves subsequent fetch", async () => {
			const first = await pool.getBrowser()
			await expectUsesProxy(first, mockProxy)

			// Simulate crash via disconnected event
			const disconnectHandler = mockBrowser.on.mock.calls.find(
				(call: unknown[]) => call[0] === "disconnected",
			)?.[1] as () => void
			disconnectHandler()

			// Prepare a fresh browser and proxy for recovery
			const recoveredBrowser = {
				isConnected: () => true,
				close: vi.fn(),
				on: vi.fn(),
				newContext: vi.fn().mockResolvedValue(makeContext()),
			}
			const recoveredProxy = makeProxy(3129)
			launchMock.mockResolvedValue(recoveredBrowser)
			startProxyMock.mockResolvedValue(recoveredProxy)

			// Next call should lazily create a new browser
			const second = await pool.getBrowser()
			await expectUsesProxy(second, recoveredProxy)
			expect(second).not.toBe(first)
			expect(launchMock).toHaveBeenCalledTimes(2)
		})
	})
})
