import { describe, expect, it, vi } from "vitest"
import { authenticateWorkspace, authenticateWorkspaceProbe, createOrUpdateWorkspace } from "./auth.js"
import { RemoteAuthError, RemoteNetworkError, RemoteQuotaError } from "./types.js"

const BASE = "https://api.example.com"
const KEY = { token: "key1" }
const SSO = { token: "tok", organizationId: "org-a" }
const ORG_HEADER = "X-CastAi-Organization-Id"

function mockAuthFlow(uri: string) {
	return (
		vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			// Hibernation wake: POST .../workspaces/{id}:resume (before the token exchange)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({}), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ token: "jwt-tok", expireTime: "2026-01-01T00:00:00Z" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
	)
}

describe("authenticateWorkspace", () => {
	it("returns WorkspaceCredentials after the 3-step flow with correct URLs and methods", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-516442fe-054a-49e2-ac2d-9dc9b104c3d2", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						createTime: "2026-05-15T12:41:40.295Z",
						id: "ws-123",
						organizationId: "org-516442fe-054a-49e2-ac2d-9dc9b104c3d2",
						status: "INITIALIZING",
						uri: "wss://s-3380b7aa.remote.kimchi.dev",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({}), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ token: "jwt-token-abc", expireTime: "2026-05-15T12:44:51.521Z" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await authenticateWorkspace("ws-123", KEY, "test workspace", {
			endpoint: BASE,
			fetch: mockFetch,
		})

		expect(result.connectToken).toBe("jwt-token-abc")
		expect(result.expiresAt).toBe("2026-05-15T12:44:51.521Z")
		expect(result.wsUrl).toBe("wss://s-3380b7aa.remote.kimchi.dev")
		expect(result.host).toBe("s-3380b7aa.remote.kimchi.dev")
		// WorkspaceCredentials must not carry `description`.
		expect((result as unknown as { description?: string }).description).toBeUndefined()

		expect(mockFetch).toHaveBeenCalledTimes(4)
		expect(mockFetch.mock.calls[0][0]).toBe(`${BASE}/ai-optimizer/v1beta/workspace-tokens:verifyKey`)
		expect(mockFetch.mock.calls[1][0]).toBe(
			`${BASE}/ai-optimizer/v1beta/organizations/org-516442fe-054a-49e2-ac2d-9dc9b104c3d2/workspaces/ws-123`,
		)
		expect(mockFetch.mock.calls[1][1]).toMatchObject({ method: "PUT" })
		// Hibernation wake runs right after the upsert — the upsert only
		// refreshes metadata and never scales the sandbox pod; resume does.
		expect(mockFetch.mock.calls[2][0]).toBe(
			`${BASE}/ai-optimizer/v1beta/organizations/org-516442fe-054a-49e2-ac2d-9dc9b104c3d2/workspaces/ws-123:resume`,
		)
		expect(mockFetch.mock.calls[2][1]).toMatchObject({
			method: "POST",
			body: JSON.stringify({}),
		})
		expect(mockFetch.mock.calls[3][0]).toBe(`${BASE}/ai-optimizer/v1beta/workspace-tokens:exchange`)
		expect(mockFetch.mock.calls[3][1]).toMatchObject({
			method: "POST",
			body: JSON.stringify({ workspaceId: "ws-123" }),
		})
	})

	it("authenticateWorkspace sends the org header on verify, create, resume and exchange", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")

		// mockAuthFlow's verifyKey resolves this org, and the SSO credential must match it.
		const sso = { token: "tok", organizationId: "org-1" }
		await authenticateWorkspace("ws-1", sso, "desc", { endpoint: BASE, fetch: mockFetch })

		expect(mockFetch).toHaveBeenCalledTimes(4)
		for (const call of mockFetch.mock.calls) {
			expect(call[1].headers).toMatchObject({ Authorization: "Bearer tok", [ORG_HEADER]: sso.organizationId })
		}
	})

	it("authenticateWorkspace sends no org header for an API key", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")

		await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch })

		for (const call of mockFetch.mock.calls) {
			expect(call[1].headers).not.toHaveProperty(ORG_HEADER)
		}
	})

	it("forwards gitToken into the create/update body when provided", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")
		await authenticateWorkspace("ws-1", KEY, "desc", {
			endpoint: BASE,
			fetch: mockFetch,
			gitToken: "ghp_xyz",
		})

		const putBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
		expect(putBody.options.gitToken).toBe("ghp_xyz")
		// The Kimchi API key must never ride the create/update body.
		expect(putBody.options.agentApiKey).toBeUndefined()
	})

	it("sends templateName on the create/update body when provided (no spec key)", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")
		await authenticateWorkspace("ws-1", KEY, "desc", {
			endpoint: BASE,
			fetch: mockFetch,
			templateName: "team-stack",
		})

		const putBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
		// Resolved server-side to the template's values at creation time.
		expect(putBody.templateName).toBe("team-stack")
		// Template and explicit parameters are mutually exclusive on create
		// (workspaces_api.proto).
		expect(putBody).not.toHaveProperty("spec")
	})

	it("refuses to send templateName together with spec", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", {
				endpoint: BASE,
				fetch: mockFetch,
				templateName: "team-stack",
				spec: { resources: { cpu: "500m" } },
				gitToken: "ghp_xyz",
			}),
		).rejects.toThrow(/mutually exclusive/)
		// The guard fires inside createOrUpdateWorkspace, after the verifyKey
		// round-trip but before the upsert PUT.
		expect(mockFetch).toHaveBeenCalledTimes(1)
	})

	it("nests the workspace spec under `spec` in the create/update body when provided", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")
		await authenticateWorkspace("ws-1", KEY, "desc", {
			endpoint: BASE,
			fetch: mockFetch,
			spec: {
				resources: { cpu: "250m", memory: "1Gi", pvcSize: "20Gi" },
				dependencies: ["jq", "node@22"],
				egressPolicy: { allowed: ["github.com:443"], denied: ["10.0.0.0/8"] },
			},
		})

		const putBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
		expect(putBody.spec).toEqual({
			resources: { cpu: "250m", memory: "1Gi", pvcSize: "20Gi" },
			dependencies: ["jq", "node@22"],
			egressPolicy: { allowed: ["github.com:443"], denied: ["10.0.0.0/8"] },
		})
		// Legacy top-level fields must never be set alongside spec (the
		// server rejects the conflict).
		expect(putBody).not.toHaveProperty("resources")
		expect(putBody).not.toHaveProperty("dependencies")
	})

	it("serializes an explicit denyByDefault: false (default-allow survives JSON)", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")
		await authenticateWorkspace("ws-1", KEY, "desc", {
			endpoint: BASE,
			fetch: mockFetch,
			spec: { egressPolicy: { denyByDefault: false, denied: ["10.0.0.0/8"] } },
		})

		const putBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
		expect(putBody.spec.egressPolicy.denyByDefault).toBe(false)
	})

	it("sends only the spec fields that are set", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")
		await authenticateWorkspace("ws-1", KEY, "desc", {
			endpoint: BASE,
			fetch: mockFetch,
			spec: { resources: { memory: "1Gi" } },
		})

		const putBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
		expect(putBody.spec).toEqual({ resources: { memory: "1Gi" } })
	})

	it("omits the spec key entirely when not provided (re-auth stays byte-identical)", async () => {
		const mockFetch = mockAuthFlow("wss://h.example.com")
		await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch })

		const putBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
		expect(Object.keys(putBody).sort()).toEqual(["description", "options"])
	})

	it("normalizes a bare-hostname URI returned by the server", async () => {
		const bare = "trusting-titan.remote.kimchi.dev"
		const mockFetch = mockAuthFlow(bare)
		const result = await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch })
		expect(result.wsUrl).toBe(`wss://${bare}`)
		expect(result.host).toBe(bare)
	})

	it.each([
		[401, "verify"],
		[403, "verify"],
		[404, "verify"],
		[409, "verify"],
	])("surfaces %i on the verify step as RemoteAuthError (%s)", async (status) => {
		const mockFetch = vi.fn().mockResolvedValueOnce(new Response(null, { status }))
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteAuthError)
	})

	it("surfaces 401 on the create step as RemoteAuthError", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(new Response(null, { status: 401 }))
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteAuthError)
	})

	it("surfaces 401 on the exchange step as RemoteAuthError", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "wss://x.ws" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(new Response(null, { status: 401 }))
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteAuthError)
	})

	it("surfaces 500 as RemoteNetworkError", async () => {
		const mockFetch = vi.fn().mockResolvedValue(new Response(null, { status: 500 }))
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
	})

	it("wraps fetch failures as RemoteNetworkError", async () => {
		const mockFetch = vi.fn().mockRejectedValue(new TypeError("fetch failed"))
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
	})

	it("rejects a non-WS protocol from the server as RemoteNetworkError", async () => {
		const mockFetch = mockAuthFlow("https://h.example.com")
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
	})

	it("throws RemoteNetworkError when the create response is missing uri", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ id: "ws-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
	})

	it("throws RemoteNetworkError when the exchange response is missing token", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "wss://x.ws" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ expireTime: "2026-01-01T00:00:00Z" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
	})

	it("treats resume's 'not suspended' rejection as success — the workspace is already running", async () => {
		// The server rejects resume with FailedPrecondition (400) when the
		// workspace is running — the common case. It is ground truth from the
		// control plane (not a stale DB status), so auth succeeds.
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "wss://h.example.com" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ message: "resume workspace: workspace is not suspended" }), {
					status: 400,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ token: "jwt-tok", expireTime: "2026-01-01T00:00:00Z" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch })
		expect(result.connectToken).toBe("jwt-tok")
		expect(mockFetch).toHaveBeenCalledTimes(4)
		expect(mockFetch.mock.calls[2][0]).toContain(":resume")
	})

	// Verify, create, the given resume reply, then a token exchange that only runs if resume is accepted.
	function mockFlowWithResumeReply(status: number, body: string) {
		return vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "wss://h.example.com" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(new Response(body, { status }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ token: "jwt-tok", expireTime: "2026-01-01T00:00:00Z" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
	}

	it("treats resume's 400 'already running' reply (control-plane 409 relayed by KAP) as success (regression)", async () => {
		// KAP's stored status was stale, so it asked the control plane, which refused with 409.
		const mockFetch = mockFlowWithResumeReply(
			400,
			'{"message":"resume workspace: controlplane: controlplane: http 409 (conflict): workspace is already running","fieldViolations":[]}',
		)

		const result = await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch })
		expect(result.connectToken).toBe("jwt-tok")
		expect(mockFetch).toHaveBeenCalledTimes(4)
		expect(mockFetch.mock.calls[2][0]).toContain(":resume")
		expect(mockFetch.mock.calls[3][0]).not.toContain(":resume")
	})

	it("treats resume's direct 409 'already running' reply as success", async () => {
		const mockFetch = mockFlowWithResumeReply(409, JSON.stringify({ message: "workspace is already running" }))

		const result = await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch })
		expect(result.connectToken).toBe("jwt-tok")
		expect(mockFetch).toHaveBeenCalledTimes(4)
	})

	it("still fails a resume 409 whose body does not say the workspace runs", async () => {
		const mockFetch = mockFlowWithResumeReply(409, JSON.stringify({ message: "resume workspace: conflict" }))

		const err = await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }).then(
			(result) => {
				expect.unreachable(`expected conflict failure, got credentials ${JSON.stringify(result)}`)
			},
			(e: unknown) => e,
		)
		expect(err).toBeInstanceOf(RemoteAuthError)
		expect(err).toMatchObject({ statusCode: 409 })
		expect(mockFetch).toHaveBeenCalledTimes(3)
	})

	it("still fails a resume 5xx even when its body says 'already running'", async () => {
		// Resume is the only way out of hibernation, so a server error must surface.
		const mockFetch = mockFlowWithResumeReply(503, JSON.stringify({ message: "workspace is already running" }))

		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
		expect(mockFetch).toHaveBeenCalledTimes(3)
	})

	it("keeps a resume 429 a quota error even when its body says 'already running'", async () => {
		const mockFetch = mockFlowWithResumeReply(
			429,
			JSON.stringify({ message: "quota exceeded: maximum number of workspaces already running" }),
		)

		const err = await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }).then(
			(result) => {
				expect.unreachable(`expected quota failure, got credentials ${JSON.stringify(result)}`)
			},
			(e: unknown) => e,
		)
		expect(err).toBeInstanceOf(RemoteQuotaError)
		expect(mockFetch).toHaveBeenCalledTimes(3)
	})

	it("accepts a plain-text 400 resume reply that says 'already running'", async () => {
		const mockFetch = mockFlowWithResumeReply(400, "workspace is already running")

		const result = await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch })
		expect(result.connectToken).toBe("jwt-tok")
		expect(mockFetch).toHaveBeenCalledTimes(4)
	})

	it("fails a resume 400 with an empty body", async () => {
		const mockFetch = mockFlowWithResumeReply(400, "")

		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
		expect(mockFetch).toHaveBeenCalledTimes(3)
	})

	it.each([
		[400, "resume workspace: sandbox creation disabled"],
		[429, "quota exceeded: user CPU limit exceeded"],
		[500, "resume workspace: boom"],
	])("propagates resume failures (%i) instead of risking a hibernated workspace", async (status, message) => {
		// Resume is the ONLY way out of hibernation — swallowing a resume
		// error would surface later as a readiness-probe hang. Fail honestly.
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "wss://h.example.com" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ message }), {
					status,
					headers: { "Content-Type": "application/json" },
				}),
			)

		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
		// The token exchange (4th call) must not run after a failed resume.
		expect(mockFetch).toHaveBeenCalledTimes(3)
	})

	it("preserves the RemoteQuotaError classification when resume quota-checks reject (regression)", async () => {
		// resumeWorkspace consumes the body for its 'not suspended' check —
		// checkResponse must still see it (clone), or the 429 quota message is
		// lost and the typed quota error degrades to a generic network error.
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "wss://h.example.com" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ message: "quota exceeded: user CPU limit exceeded" }), {
					status: 429,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const err = await authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }).then(
			(result) => {
				expect.unreachable(`expected quota failure, got credentials ${JSON.stringify(result)}`)
			},
			(e: unknown) => e,
		)
		expect(err).toBeInstanceOf(RemoteQuotaError)
		expect((err as Error).message).toContain("user CPU limit exceeded")
	})

	it("propagates resume transport failures as RemoteNetworkError", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "wss://h.example.com" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockRejectedValueOnce(new TypeError("fetch failed"))

		await expect(
			authenticateWorkspace("ws-1", KEY, "desc", { endpoint: BASE, fetch: mockFetch }),
		).rejects.toBeInstanceOf(RemoteNetworkError)
	})
})

describe("authenticateWorkspaceProbe", () => {
	it("sends the org header on verify, get and exchange", async () => {
		const json = (body: unknown) =>
			new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(json({ organizationId: "org-a", userId: "user-1" }))
			.mockResolvedValueOnce(json({ uri: "wss://h.example.com" }))
			.mockResolvedValueOnce(json({ token: "jwt-probe", expireTime: "2026-01-01T00:00:00Z" }))

		await authenticateWorkspaceProbe("ws-1", SSO, { endpoint: BASE, fetch: mockFetch })

		expect(mockFetch).toHaveBeenCalledTimes(3)
		for (const call of mockFetch.mock.calls) {
			expect(call[1].headers).toMatchObject({ Authorization: "Bearer tok", [ORG_HEADER]: "org-a" })
		}
	})

	it("runs exactly 3 fetches: verifyKey (POST), GET workspace, token exchange (POST) — no PUT, no resume", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "wss://h.example.com" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ token: "jwt-probe", expireTime: "2026-01-01T00:00:00Z" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await authenticateWorkspaceProbe("ws-1", KEY, { endpoint: BASE, fetch: mockFetch })

		expect(mockFetch).toHaveBeenCalledTimes(3)
		expect(mockFetch.mock.calls[0][0]).toBe(`${BASE}/ai-optimizer/v1beta/workspace-tokens:verifyKey`)
		expect(mockFetch.mock.calls[0][1]).toMatchObject({ method: "POST" })
		expect(mockFetch.mock.calls[1][0]).toBe(`${BASE}/ai-optimizer/v1beta/organizations/org-1/workspaces/ws-1`)
		expect(mockFetch.mock.calls[1][1]).toMatchObject({ method: "GET" })
		expect(mockFetch.mock.calls[2][0]).toBe(`${BASE}/ai-optimizer/v1beta/workspace-tokens:exchange`)
		expect(mockFetch.mock.calls[2][1]).toMatchObject({
			method: "POST",
			body: JSON.stringify({ workspaceId: "ws-1" }),
		})
		// No side effects: no upsert PUT and no :resume anywhere.
		for (const call of mockFetch.mock.calls) {
			expect(call[0]).not.toContain(":resume")
			expect((call[1] as RequestInit).method).not.toBe("PUT")
		}

		expect(result.connectToken).toBe("jwt-probe")
		expect(result.expiresAt).toBe("2026-01-01T00:00:00Z")
		expect(result.wsUrl).toBe("wss://h.example.com")
		expect(result.host).toBe("h.example.com")
	})

	it("mirrors a bare-hostname uri from the GET response", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ uri: "trusting-titan.remote.kimchi.dev" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ token: "t", expireTime: "e" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await authenticateWorkspaceProbe("ws-1", KEY, { endpoint: BASE, fetch: mockFetch })
		expect(result.wsUrl).toBe("wss://trusting-titan.remote.kimchi.dev")
		expect(result.host).toBe("trusting-titan.remote.kimchi.dev")
	})

	it("surfaces a 404 on the GET as RemoteAuthError — and never exchanges a token", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ organizationId: "org-1", userId: "user-1" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(new Response(null, { status: 404 }))

		await expect(authenticateWorkspaceProbe("ws-1", KEY, { endpoint: BASE, fetch: mockFetch })).rejects.toBeInstanceOf(
			RemoteAuthError,
		)
		expect(mockFetch).toHaveBeenCalledTimes(2)
	})

	it.each([
		{ step: "verify key", activeCall: 0 },
		{ step: "get workspace", activeCall: 1 },
		{ step: "exchange token", activeCall: 2 },
	])("aborts the $step request and starts no later step", async ({ activeCall }) => {
		const responses = [
			Response.json({ organizationId: "org-1", userId: "user-1" }),
			Response.json({ uri: "wss://h.example.com" }),
			Response.json({ token: "jwt-probe", expireTime: "2026-01-01T00:00:00Z" }),
		]
		let fetchCount = 0
		let activeSignal: AbortSignal | undefined
		let rejectActive: (reason: unknown) => void = () => {}
		let markActiveStarted: () => void = () => {}
		const activeStarted = new Promise<void>((resolve) => {
			markActiveStarted = resolve
		})
		const mockFetch = vi.fn<typeof globalThis.fetch>((_input, init) => {
			const call = fetchCount++
			if (call !== activeCall) return Promise.resolve(responses[call])
			const signal = init?.signal ?? undefined
			activeSignal = signal
			markActiveStarted()
			return new Promise<Response>((_resolve, reject) => {
				rejectActive = reject
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
			})
		})
		const controller = new AbortController()
		const result = authenticateWorkspaceProbe("ws-1", KEY, {
			endpoint: BASE,
			fetch: mockFetch,
			signal: controller.signal,
		})
		const outcome = result.catch((error: unknown) => error)
		await activeStarted

		controller.abort()
		const activeRequestAborted = activeSignal?.aborted ?? false
		if (!activeRequestAborted) rejectActive(new Error("test cleanup"))

		expect(await outcome).toBeInstanceOf(RemoteNetworkError)
		expect(activeRequestAborted).toBe(true)
		expect(mockFetch).toHaveBeenCalledTimes(activeCall + 1)
	})

	it("starts no fetch for a pre-aborted signal", async () => {
		const mockFetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ organizationId: "org-1" }))
		const controller = new AbortController()
		controller.abort()

		await authenticateWorkspaceProbe("ws-1", KEY, {
			endpoint: BASE,
			fetch: mockFetch,
			signal: controller.signal,
		}).catch(() => {})

		expect(mockFetch).not.toHaveBeenCalled()
	})
})

describe("createOrUpdateWorkspace secretMappings", () => {
	async function putBody(options: Parameters<typeof createOrUpdateWorkspace>[4]): Promise<string> {
		const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
			Response.json({ uri: "wss://h.example.com" }),
		)
		await createOrUpdateWorkspace("org-1", "ws-1", KEY, "desc", { endpoint: BASE, fetch, ...options })
		return String(fetch.mock.calls[0]?.[1]?.body)
	}

	it("sends the selection under spec", async () => {
		expect(JSON.parse(await putBody({ secretMappings: { NPM_TOKEN: "s-1" } }))).toEqual({
			description: "desc",
			options: {},
			spec: { secretMappings: { NPM_TOKEN: "s-1" } },
		})
	})

	it("sends the selection beside a template", async () => {
		expect(JSON.parse(await putBody({ templateName: "python", secretMappings: { NPM_TOKEN: "s-1" } }))).toEqual({
			description: "desc",
			options: {},
			spec: { secretMappings: { NPM_TOKEN: "s-1" } },
			templateName: "python",
		})
	})

	it("sends an empty selection, which means no credentials", async () => {
		expect(JSON.parse(await putBody({ secretMappings: {} })).spec).toEqual({ secretMappings: {} })
	})

	it("leaves the body as it was without a selection", async () => {
		expect(await putBody({})).toBe('{"description":"desc","options":{}}')
		expect(await putBody({ templateName: "python" })).toBe(
			'{"description":"desc","options":{},"templateName":"python"}',
		)
	})

	it("merges the selection into a full spec", async () => {
		const body = JSON.parse(await putBody({ spec: { resources: { cpu: "2" } }, secretMappings: { A: "s-1" } }))
		expect(body.spec).toEqual({ resources: { cpu: "2" }, secretMappings: { A: "s-1" } })
	})

	it("still refuses a template with a full spec", async () => {
		await expect(
			putBody({ templateName: "python", spec: { resources: { cpu: "2" } }, secretMappings: { A: "s-1" } }),
		).rejects.toThrow(/mutually exclusive/)
	})
})
