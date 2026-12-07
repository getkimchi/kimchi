import { describe, expect, it, vi } from "vitest"
import type { GatewayConnectorContext } from "./gateway-connections.js"
import {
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

	it("reports a provider refresh error immediately", async () => {
		const fetchImpl = async (): Promise<Response> => json({ callerState: "CONNECTION_STATE_ERROR" })
		const result = await waitForGatewayOAuth(ctx, "app-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
			pollIntervalMs: 1,
			timeoutMs: 5,
		})
		expect(result).toEqual({
			ok: false,
			callerState: "CONNECTION_STATE_ERROR",
			error: "The provider could not refresh this connection.",
		})
	})

	it("returns login start failures through the normal result shape", async () => {
		const fetchImpl = async (): Promise<Response> => json({ message: "gateway unavailable" }, 500)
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
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
			if (url.pathname.endsWith("/login:start")) {
				return json({ authorizeUri: "https://auth.example.com/authorize", state: "state-1" })
			}
			polls++
			return json({ callerState: "CONNECTION_STATE_CONNECTED" })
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
		expect(polls).toBe(1)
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
		const fetchImpl = async (): Promise<Response> =>
			json({ authorizeUri: "https://auth.example.com/authorize", state: "state-1" })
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
