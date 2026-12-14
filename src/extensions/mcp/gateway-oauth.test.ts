import { describe, expect, it, vi } from "vitest"
import type { GatewayConnectorContext } from "./gateway-connections.js"
import {
	ALREADY_CONNECTED_MESSAGE,
	disconnectGatewayOAuth,
	runGatewayOAuth,
	startGatewayOAuthLogin,
	waitForGatewayOAuth,
} from "./gateway-oauth.js"

const ctx: GatewayConnectorContext = {
	apiBaseUrl: "https://api.example.com",
	webAppUrl: "https://app.example.com",
	organizationId: "org-test",
	headers: { Authorization: "Bearer test-token" },
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function pathOf(input: RequestInfo | URL): string {
	return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname
}

describe("gateway OAuth", () => {
	it("starts login with the regional console callback", async () => {
		const requests: Array<{ url: URL; init?: RequestInit }> = []
		const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
			requests.push({ url, init })
			return json({ authorizeUri: "https://auth.example.com/authorize?state=s", state: "state-1" })
		}

		const result = await startGatewayOAuthLogin(ctx, "app-1", { fetchImpl: fetchImpl as typeof globalThis.fetch })

		expect(result).toEqual({ authorizeUri: "https://auth.example.com/authorize?state=s", state: "state-1" })
		expect(requests[0]?.url.pathname).toBe("/ai-optimizer/v1beta/organizations/org-test/oauth-apps/app-1/login:start")
		expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
			organizationId: "org-test",
			id: "app-1",
			redirectUri: "https://app.example.com/oauth/callback",
		})
	})

	it("polls until the caller is connected", async () => {
		let calls = 0
		const fetchImpl = async (): Promise<Response> => {
			calls++
			return json({ callerState: calls < 2 ? "CONNECTION_STATE_UNSPECIFIED" : "CONNECTION_STATE_CONNECTED" })
		}
		const result = await waitForGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			pollIntervalMs: 1,
			timeoutMs: 1_000,
		})
		expect(result).toEqual({ ok: true, callerState: "CONNECTION_STATE_CONNECTED" })
		expect(calls).toBe(2)
	})

	it("keeps polling through a pre-existing disconnected state", async () => {
		let calls = 0
		const fetchImpl = async (): Promise<Response> => {
			calls++
			return json({ callerState: calls < 2 ? "CONNECTION_STATE_DISCONNECTED" : "CONNECTION_STATE_CONNECTED" })
		}
		const result = await waitForGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			pollIntervalMs: 1,
			timeoutMs: 1_000,
		})
		expect(result).toEqual({ ok: true, callerState: "CONNECTION_STATE_CONNECTED" })
		expect(calls).toBe(2)
	})

	it("keeps polling through transient API failures", async () => {
		let calls = 0
		const fetchImpl = async (): Promise<Response> => {
			calls++
			if (calls <= 3) return json({ message: "temporary" }, 500)
			return json({ callerState: "CONNECTION_STATE_CONNECTED" })
		}
		const result = await waitForGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			pollIntervalMs: 1,
			timeoutMs: 10_000,
		})
		expect(result).toEqual({ ok: true, callerState: "CONNECTION_STATE_CONNECTED" })
		expect(calls).toBeGreaterThan(3)
	})

	it("times out and supports cancellation", async () => {
		const fetchImpl = async (): Promise<Response> => json({ callerState: "CONNECTION_STATE_UNSPECIFIED" })
		const timedOut = await waitForGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			pollIntervalMs: 1,
			timeoutMs: 5,
		})
		expect(timedOut.ok).toBe(false)
		expect(timedOut.error).toContain("Timed out")

		const controller = new AbortController()
		controller.abort()
		const cancelled = await waitForGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			signal: controller.signal,
		})
		expect(cancelled).toEqual({ ok: false, error: "cancelled" })
	})

	it("removes each poll's abort listener after normal timer completion", async () => {
		vi.useFakeTimers()
		try {
			const controller = new AbortController()
			const addListener = vi.spyOn(controller.signal, "addEventListener")
			const removeListener = vi.spyOn(controller.signal, "removeEventListener")
			const pending = waitForGatewayOAuth(ctx, "app-1", {
				fetchImpl: async () => json({ callerState: "CONNECTION_STATE_DISCONNECTED" }),
				signal: controller.signal,
				pollIntervalMs: 1,
				timeoutMs: 60,
			})
			await vi.advanceTimersByTimeAsync(70)

			expect((await pending).ok).toBe(false)
			const added = new Set(addListener.mock.calls.filter(([type]) => type === "abort").map(([, listener]) => listener))
			const removed = removeListener.mock.calls.filter(([type]) => type === "abort").map(([, listener]) => listener)
			expect(added.size).toBeGreaterThan(1)
			expect(new Set(removed)).toEqual(added)
		} finally {
			vi.useRealTimers()
		}
	})

	// The backend sets ERROR only when a token refresh fails; a sign-in never sets it, so it must not end the wait.
	it("keeps polling through a pre-existing refresh error state", async () => {
		let calls = 0
		const fetchImpl = async (): Promise<Response> => {
			calls++
			return json({ callerState: calls < 3 ? "CONNECTION_STATE_ERROR" : "CONNECTION_STATE_CONNECTED" })
		}
		const result = await waitForGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			pollIntervalMs: 1,
			timeoutMs: 1_000,
		})
		expect(result).toEqual({ ok: true, callerState: "CONNECTION_STATE_CONNECTED" })
		expect(calls).toBe(3)
	})

	it("times out instead of failing immediately while a refresh error persists", async () => {
		let calls = 0
		const fetchImpl = async (): Promise<Response> => {
			calls++
			return json({ callerState: "CONNECTION_STATE_ERROR" })
		}
		const result = await waitForGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			pollIntervalMs: 1,
			timeoutMs: 30,
		})
		expect(result).toEqual({
			ok: false,
			callerState: "CONNECTION_STATE_ERROR",
			error: "The browser sign-in did not complete in time.",
		})
		expect(calls).toBeGreaterThan(1)
	})

	it("waits as long as the backend keeps a login valid by default", async () => {
		vi.useFakeTimers()
		try {
			const fetchImpl = async (): Promise<Response> => json({ callerState: "CONNECTION_STATE_UNSPECIFIED" })
			let settled: { ok: boolean; error?: string } | undefined
			void waitForGatewayOAuth(ctx, "app-1", { fetchImpl: fetchImpl as typeof globalThis.fetch }).then((r) => {
				settled = r
			})
			await vi.advanceTimersByTimeAsync(9 * 60_000)
			expect(settled).toBeUndefined()
			await vi.advanceTimersByTimeAsync(61_000 + 1_500)
			expect(settled?.ok).toBe(false)
			expect(settled?.error).toContain("Timed out")
		} finally {
			vi.useRealTimers()
		}
	})

	// Polling can only observe CONNECTED, so signing in over an existing connection could never be confirmed.
	it("refuses to sign in again over an existing connection", async () => {
		const paths: string[] = []
		const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
			paths.push(pathOf(input))
			return json({ callerState: "CONNECTION_STATE_CONNECTED" })
		}
		const openUrl = vi.fn(async () => undefined)
		const result = await runGatewayOAuth(ctx, "app-1", { fetchImpl: fetchImpl as typeof globalThis.fetch, openUrl })
		expect(result).toEqual({
			ok: false,
			callerState: "CONNECTION_STATE_CONNECTED",
			error: ALREADY_CONNECTED_MESSAGE,
		})
		expect(paths.some((p) => p.endsWith("/login:start"))).toBe(false)
		expect(openUrl).not.toHaveBeenCalled()
	})

	it.each([
		{},
		{ callerState: null },
		[],
	])("does not start a sign-in for a malformed successful state response %j", async (body) => {
		const paths: string[] = []
		const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
			paths.push(pathOf(input))
			return json(body)
		}
		const openUrl = vi.fn(async () => undefined)
		const result = await runGatewayOAuth(ctx, "app-1", { fetchImpl: fetchImpl as typeof globalThis.fetch, openUrl })
		expect(result).toEqual({ ok: false, error: "Could not read the current connection state." })
		expect(paths.some((p) => p.endsWith("/login:start"))).toBe(false)
		expect(openUrl).not.toHaveBeenCalled()
	})

	it("does not start a sign-in when the current state cannot be read", async () => {
		const paths: string[] = []
		const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
			paths.push(pathOf(input))
			return json({ message: "state unavailable" }, 403)
		}
		const openUrl = vi.fn(async () => undefined)
		const result = await runGatewayOAuth(ctx, "app-1", { fetchImpl: fetchImpl as typeof globalThis.fetch, openUrl })
		expect(result.ok).toBe(false)
		expect(result.error).toBe("Could not read the current connection state: state unavailable")
		expect(paths.some((p) => p.endsWith("/login:start"))).toBe(false)
		expect(openUrl).not.toHaveBeenCalled()
	})

	it("returns login start failures through the normal result shape", async () => {
		const fetchImpl = async (input: RequestInfo | URL): Promise<Response> =>
			pathOf(input).endsWith("/login:start")
				? json({ message: "gateway unavailable" }, 500)
				: json({ callerState: "CONNECTION_STATE_UNSPECIFIED" })
		const openUrl = vi.fn(async () => undefined)
		const result = await runGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			openUrl,
		})
		expect(result.ok).toBe(false)
		expect(result.error).toContain("gateway unavailable")
		expect(openUrl).not.toHaveBeenCalled()
	})

	it("opens the browser and completes through the same credential", async () => {
		const opened: string[] = []
		let polls = 0
		const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
			if (pathOf(input).endsWith("/login:start")) {
				return json({ authorizeUri: "https://auth.example.com/authorize", state: "state-1" })
			}
			polls++
			return json({ callerState: polls === 1 ? "CONNECTION_STATE_UNSPECIFIED" : "CONNECTION_STATE_CONNECTED" })
		}
		const result = await runGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			openUrl: async (url) => {
				opened.push(url)
			},
			pollIntervalMs: 1,
			timeoutMs: 1_000,
		})
		expect(result.ok).toBe(true)
		expect(opened).toEqual(["https://auth.example.com/authorize"])
		expect(polls).toBe(2)
	})

	it("disconnects only the caller's OAuth connection", async () => {
		const requests: Array<{ url: URL; init?: RequestInit }> = []
		const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
			requests.push({ url, init })
			return json({})
		}
		await disconnectGatewayOAuth(ctx, "app-1", { fetchImpl: fetchImpl as typeof globalThis.fetch })
		expect(requests[0]?.init?.method).toBe("DELETE")
		expect(requests[0]?.url.pathname).toBe("/ai-optimizer/v1beta/organizations/org-test/oauth-apps/app-1/connection")
	})

	it("reports browser-open failures without throwing", async () => {
		const fetchImpl = async (input: RequestInfo | URL): Promise<Response> =>
			pathOf(input).endsWith("/login:start")
				? json({ authorizeUri: "https://auth.example.com/authorize", state: "state-1" })
				: json({ callerState: "CONNECTION_STATE_UNSPECIFIED" })
		const result = await runGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			openUrl: async () => {
				throw new Error("no browser")
			},
		})
		expect(result).toEqual({ ok: false, error: "Could not open the browser for sign-in." })
	})

	it("does not call the API with a missing state", async () => {
		const fetchImpl = async (): Promise<Response> => json({ authorizeUri: "https://auth.example.com" })
		await expect(
			startGatewayOAuthLogin(ctx, "app-1", { fetchImpl: fetchImpl as typeof globalThis.fetch }),
		).rejects.toThrow("login state")
	})
})
