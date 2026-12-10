import { describe, expect, it, vi } from "vitest"
import { HARNESS_CLIENT_TYPE } from "../constants.js"
import { RemoteAuthError, RemoteNetworkError } from "./types.js"
import { deleteWorkspace, LIVE_WORKSPACE_STATUSES, listWorkspaces } from "./workspaces.js"

const BASE = "https://api.example.com"
const KEY = { token: "key1" }
const ORG_HEADER = "X-CastAi-Organization-Id"
const ORG_ID = "org-516442fe-054a-49e2-ac2d-9dc9b104c3d2"
// verifyKey must resolve the same org the SSO credential names.
const SSO = { token: "tok", organizationId: ORG_ID }
const USER_ID = "user-1"

function verifyResponse() {
	return new Response(JSON.stringify({ organizationId: ORG_ID, userId: USER_ID }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	})
}

function listUrl(cursor?: string) {
	const params = new URLSearchParams()
	params.set("page.limit", "200")
	params.set("clientType", HARNESS_CLIENT_TYPE)
	params.set("creatorId", USER_ID)
	if (cursor) params.set("page.cursor", cursor)
	return `${BASE}/ai-optimizer/v1beta/organizations/${ORG_ID}/workspaces?${params.toString()}`
}

function workspaceFixture(overrides: Partial<Record<string, unknown>> = {}) {
	return {
		id: "ws-1",
		organizationId: ORG_ID,
		creatorId: "user-1",
		description: "feature-x",
		status: "ACTIVE",
		createTime: "2026-05-17T10:30:00Z",
		uri: "wss://ws-1.remote.kimchi.dev",
		...overrides,
	}
}

describe("listWorkspaces", () => {
	it("returns a single page of Workspace objects with Date instances and parsed host", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						items: [workspaceFixture({ id: "ws-1", description: "feature-x", status: "ACTIVE" })],
						totalCount: 1,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })

		expect(result).toHaveLength(1)
		expect(result[0]).toMatchObject({
			id: "ws-1",
			name: "feature-x",
			status: "active",
			host: "ws-1.remote.kimchi.dev",
		})
		// New Workspace shape must NOT carry hasConnectedClient.
		expect((result[0] as unknown as { hasConnectedClient?: boolean }).hasConnectedClient).toBeUndefined()
		expect(result[0].createdAt).toBeInstanceOf(Date)
		expect(result[0].lastActivityAt).toBeInstanceOf(Date)
		expect(result[0].createdAt.toISOString()).toBe("2026-05-17T10:30:00.000Z")

		expect(mockFetch).toHaveBeenCalledTimes(2)
		expect(mockFetch.mock.calls[1][0]).toBe(listUrl())
		expect(mockFetch.mock.calls[1][1]).toMatchObject({
			method: "GET",
			headers: expect.objectContaining({
				Authorization: "Bearer key1",
				Accept: "application/json",
			}),
		})
	})

	it("skips key verification when pre-resolved orgId + userId are provided", async () => {
		const mockFetch = vi.fn().mockResolvedValueOnce(
			new Response(JSON.stringify({ items: [workspaceFixture({ id: "ws-1", description: "feature-x" })] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch, orgId: ORG_ID, userId: USER_ID })

		// A single fetch: the list URL — no verifyKey round-trip first.
		expect(mockFetch).toHaveBeenCalledTimes(1)
		expect(mockFetch.mock.calls[0][0]).toBe(listUrl())
		expect(result).toHaveLength(1)
		expect(result[0]).toMatchObject({ id: "ws-1", name: "feature-x" })
	})

	describe("statuses filter", () => {
		const page = (items: unknown[], nextPageCursor = "") =>
			new Response(JSON.stringify({ items, nextPageCursor }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})
		const statusesOf = (url: unknown) => new URL(String(url)).searchParams.getAll("statuses")
		const preResolved = { endpoint: BASE, orgId: ORG_ID, userId: USER_ID }

		it("matches the console's main list", () => {
			expect(LIVE_WORKSPACE_STATUSES).toEqual([
				"INITIALIZING",
				"ACTIVE",
				"SUSPENDED",
				"DELETING",
				"UNKNOWN",
				"TERMINATED",
				"FAILED",
			])
		})

		it("sends one statuses param per value, in order", async () => {
			const mockFetch = vi.fn().mockResolvedValueOnce(page([workspaceFixture()]))
			await listWorkspaces(KEY, { ...preResolved, fetch: mockFetch, statuses: ["SUSPENDED", "ACTIVE", "FAILED"] })
			expect(statusesOf(mockFetch.mock.calls[0][0])).toEqual(["SUSPENDED", "ACTIVE", "FAILED"])
		})

		it("sends no statuses param when none are given, so callers that do not opt in keep the same URL", async () => {
			const mockFetch = vi.fn().mockResolvedValueOnce(page([workspaceFixture()]))
			await listWorkspaces(KEY, { ...preResolved, fetch: mockFetch })
			expect(mockFetch.mock.calls[0][0]).toBe(listUrl())
		})

		it("sends no statuses param for an empty list", async () => {
			const mockFetch = vi.fn().mockResolvedValueOnce(page([workspaceFixture()]))
			await listWorkspaces(KEY, { ...preResolved, fetch: mockFetch, statuses: [] })
			expect(mockFetch.mock.calls[0][0]).toBe(listUrl())
		})

		it("keeps the statuses params on every page", async () => {
			const mockFetch = vi
				.fn()
				.mockResolvedValueOnce(page([workspaceFixture({ id: "ws-1" })], "c2"))
				.mockResolvedValueOnce(page([workspaceFixture({ id: "ws-2" })]))
			const result = await listWorkspaces(KEY, {
				...preResolved,
				fetch: mockFetch,
				statuses: LIVE_WORKSPACE_STATUSES,
			})
			expect(result.map((w) => w.id)).toEqual(["ws-1", "ws-2"])
			expect(statusesOf(mockFetch.mock.calls[0][0])).toEqual([...LIVE_WORKSPACE_STATUSES])
			expect(statusesOf(mockFetch.mock.calls[1][0])).toEqual([...LIVE_WORKSPACE_STATUSES])
			expect(new URL(String(mockFetch.mock.calls[1][0])).searchParams.get("page.cursor")).toBe("c2")
		})
	})

	it("sends the org header on verify and on every list page", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [workspaceFixture({ id: "ws-1" })], nextPageCursor: "c2" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [workspaceFixture({ id: "ws-2" })] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await listWorkspaces(SSO, { endpoint: BASE, fetch: mockFetch })

		expect(result).toHaveLength(2)
		expect(mockFetch).toHaveBeenCalledTimes(3)
		for (const call of mockFetch.mock.calls) {
			expect(call[1].headers).toMatchObject({ Authorization: "Bearer tok", [ORG_HEADER]: ORG_ID })
		}
	})

	it("sends the org header on the list when orgId and userId are pre-resolved", async () => {
		const mockFetch = vi.fn().mockResolvedValueOnce(
			new Response(JSON.stringify({ items: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		)

		await listWorkspaces(SSO, { endpoint: BASE, fetch: mockFetch, orgId: ORG_ID, userId: USER_ID })

		expect(mockFetch).toHaveBeenCalledTimes(1)
		expect(mockFetch.mock.calls[0][1].headers).toMatchObject({ [ORG_HEADER]: ORG_ID })
	})

	it("sends no org header for an API key", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })

		for (const call of mockFetch.mock.calls) {
			expect(call[1].headers).not.toHaveProperty(ORG_HEADER)
		}
	})

	it("still verifies when only orgId is pre-resolved — userId is needed for the creator filter", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [workspaceFixture({ id: "ws-1" })] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch, orgId: ORG_ID })

		// verifyKey first (resolves userId), then the creator-filtered list.
		expect(mockFetch).toHaveBeenCalledTimes(2)
		expect(mockFetch.mock.calls[0][0]).toBe(`${BASE}/ai-optimizer/v1beta/workspace-tokens:verifyKey`)
		expect(mockFetch.mock.calls[1][0]).toBe(listUrl())
		expect(result).toHaveLength(1)
	})

	it("discards a partial userId and re-resolves both ids from the key", async () => {
		// Passing userId ALONE must not let it leak into the creator filter
		// alongside the key's orgId — the pair is re-resolved atomically.
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [workspaceFixture({ id: "ws-1" })] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch, userId: "someone-else" })

		expect(mockFetch).toHaveBeenCalledTimes(2)
		expect(mockFetch.mock.calls[0][0]).toBe(`${BASE}/ai-optimizer/v1beta/workspace-tokens:verifyKey`)
		// The filter carries the verified USER_ID, not the discarded partial.
		expect(mockFetch.mock.calls[1][0]).toBe(listUrl())
	})

	it("throws RemoteNetworkError when the server omits userId (cannot creator-filter)", async () => {
		const mockFetch = vi.fn().mockResolvedValueOnce(
			new Response(JSON.stringify({ organizationId: ORG_ID }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		)
		await expect(listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })).rejects.toBeInstanceOf(RemoteNetworkError)
	})

	it("follows cursor across multiple pages", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						items: [workspaceFixture({ id: "ws-a" })],
						nextPageCursor: "cursor-1",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						items: [workspaceFixture({ id: "ws-b" })],
						nextPageCursor: "cursor-2",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [workspaceFixture({ id: "ws-c" })] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })

		expect(result.map((r) => r.id)).toEqual(["ws-a", "ws-b", "ws-c"])
		expect(mockFetch).toHaveBeenCalledTimes(4)
		expect(mockFetch.mock.calls[1][0]).toBe(listUrl())
		expect(mockFetch.mock.calls[2][0]).toBe(listUrl("cursor-1"))
		expect(mockFetch.mock.calls[3][0]).toBe(listUrl("cursor-2"))
	})

	it.each([
		["INITIALIZING", "starting"],
		["ACTIVE", "active"],
		["SUSPENDED", "hibernated"],
		["ARCHIVED", "archived"],
		["DELETING", "deleting"],
		["TERMINATED", "terminated"],
		["FAILED", "failed"],
		["UNKNOWN", "idle"],
		["STATUS_UNSPECIFIED", "idle"],
		["WHO_KNOWS", "idle"],
	])("maps server status %s to %s", async (serverStatus, expected) => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [workspaceFixture({ status: serverStatus })] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })
		expect(result[0].status).toBe(expected)
	})

	it("stops after the hard page cap even if cursor keeps coming back", async () => {
		const mockFetch = vi.fn().mockImplementation((url: string) => {
			if (typeof url === "string" && url.endsWith("/workspace-tokens:verifyKey")) {
				return Promise.resolve(verifyResponse())
			}
			return Promise.resolve(
				new Response(
					JSON.stringify({
						items: [workspaceFixture({ id: `ws-${Math.random()}` })],
						nextPageCursor: "never-ends",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
		})

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })

		// 10 pages, 1 item per page
		expect(result).toHaveLength(10)
		// 1 verify + 10 list pages = 11 total fetches
		expect(mockFetch).toHaveBeenCalledTimes(11)
	})

	it("maps resource fields from spec.resources (the WorkspaceSpec contract)", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						items: [workspaceFixture({ spec: { resources: { cpu: "200m", memory: "512Mi", pvcSize: "10Gi" } } })],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })

		expect(result[0]).toMatchObject({
			cpuMillicores: 200,
			ramBytes: 536870912,
			pvcSizeBytes: 10737418240,
		})
	})

	it("leaves resource fields undefined when the server omits spec", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [workspaceFixture({})] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })

		expect(result[0].cpuMillicores).toBeUndefined()
		expect(result[0].ramBytes).toBeUndefined()
		expect(result[0].pvcSizeBytes).toBeUndefined()
	})

	it("ignores the deprecated legacy wire shapes (flat int64 fields, top-level resources)", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						items: [
							workspaceFixture({
								cpuMillicores: "1500",
								ramBytes: "6442450944",
								pvcSizeBytes: "21474836480",
								resources: { cpu: "200m", memory: "512Mi", pvcSize: "10Gi" },
							}),
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })

		expect(result[0].cpuMillicores).toBeUndefined()
		expect(result[0].ramBytes).toBeUndefined()
		expect(result[0].pvcSizeBytes).toBeUndefined()
	})

	it("leaves a spec.resources field undefined when its quantity is invalid, without dropping the others", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						items: [workspaceFixture({ spec: { resources: { cpu: "banana", memory: "512Mi" } } })],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)

		const result = await listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })

		expect(result[0].cpuMillicores).toBeUndefined()
		expect(result[0].ramBytes).toBe(536870912)
		expect(result[0].pvcSizeBytes).toBeUndefined()
	})

	it("propagates an external abort signal", async () => {
		const ctrl = new AbortController()
		const mockFetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
			expect(init.signal).toBeInstanceOf(AbortSignal)
			ctrl.abort()
			if (init.signal?.aborted) {
				throw new DOMException("Aborted", "AbortError")
			}
			return verifyResponse()
		})

		await expect(listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch, signal: ctrl.signal })).rejects.toBeInstanceOf(
			RemoteNetworkError,
		)
	})

	it("throws RemoteAuthError on 401 from list", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(new Response(null, { status: 401 }))
		await expect(listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })).rejects.toBeInstanceOf(RemoteAuthError)
	})

	it("throws RemoteNetworkError on 500", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(new Response(null, { status: 500 }))
		await expect(listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })).rejects.toBeInstanceOf(RemoteNetworkError)
	})

	it("throws RemoteNetworkError when items array is missing", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ totalCount: 0 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		await expect(listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })).rejects.toBeInstanceOf(RemoteNetworkError)
		consoleSpy.mockRestore()
	})

	it("throws RemoteNetworkError when createTime is invalid", async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(verifyResponse())
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [workspaceFixture({ createTime: "not-a-date" })] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
		await expect(listWorkspaces(KEY, { endpoint: BASE, fetch: mockFetch })).rejects.toBeInstanceOf(RemoteNetworkError)
	})
})

describe("deleteWorkspace", () => {
	it("sends a DELETE with the bearer token to the correct URL", async () => {
		const mockFetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))

		await deleteWorkspace("org-1", "ws-1", KEY, { endpoint: BASE, fetch: mockFetch })

		expect(mockFetch).toHaveBeenCalledTimes(1)
		expect(mockFetch.mock.calls[0][0]).toBe(`${BASE}/ai-optimizer/v1beta/organizations/org-1/workspaces/ws-1`)
		expect(mockFetch.mock.calls[0][1]).toMatchObject({
			method: "DELETE",
			headers: expect.objectContaining({ Authorization: "Bearer key1" }),
		})
	})

	it("sends the SSO org header on delete", async () => {
		const mockFetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))

		await deleteWorkspace("org-a", "ws-1", SSO, { endpoint: BASE, fetch: mockFetch })

		expect(mockFetch.mock.calls[0][1].headers).toMatchObject({ Authorization: "Bearer tok", [ORG_HEADER]: ORG_ID })
	})

	it("surfaces 404 as RemoteAuthError", async () => {
		const mockFetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
		await expect(deleteWorkspace("org-1", "missing", KEY, { endpoint: BASE, fetch: mockFetch })).rejects.toBeInstanceOf(
			RemoteAuthError,
		)
	})
})
