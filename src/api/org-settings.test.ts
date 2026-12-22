import { once } from "node:events"
import { createServer } from "node:http"
import { describe, expect, it, vi } from "vitest"
import { fetchOrgPolicy, parseOrgPolicy } from "./org-settings.js"

const ENDPOINT = "https://api.test"
const API_KEY = { token: "key", source: "api-key" } as const
const SSO = { token: "oauth-token", source: "oauth", organizationId: "selected-org" } as const
const VERIFY = `${ENDPOINT}/ai-optimizer/v1beta/api-keys:verify`
const RESOLVE = `${ENDPOINT}/ai-optimizer/v1beta/organizations/selected-org/settings:resolve`

function responses(...values: Response[]) {
	return vi.fn<typeof fetch>().mockImplementation(async () => {
		const response = values.shift()
		if (!response) throw new Error("unexpected request")
		return response
	})
}

describe("parseOrgPolicy", () => {
	it("parses the enabled modes from the gateway's camelCase JSON", () => {
		expect(
			parseOrgPolicy({
				kimchiAllowedPermissionModes: { plan: true, auto: true },
				kimchiUsageReporting: "KIMCHI_USAGE_REPORTING_FORCE_ON",
			}),
		).toEqual({
			allowedPermissionModes: { plan: true, default: false, auto: true, yolo: false },
			usageReporting: "FORCE_ON",
		})
	})

	it("accepts snake_case field names (UseProtoNames gateways)", () => {
		expect(
			parseOrgPolicy({
				kimchi_allowed_permission_modes: { plan: true, default_mode: true },
				kimchi_usage_reporting: "KIMCHI_USAGE_REPORTING_USER_CHOICE",
			}),
		).toEqual({
			allowedPermissionModes: { plan: true, default: true, auto: false, yolo: false },
			usageReporting: "USER_CHOICE",
		})
	})

	it("returns undefined when the settings object is absent", () => {
		expect(parseOrgPolicy(undefined)).toBeUndefined()
	})

	it("returns undefined when no field is set", () => {
		expect(parseOrgPolicy({})).toBeUndefined()
		expect(parseOrgPolicy(null)).toBeUndefined()
		expect(parseOrgPolicy("nope")).toBeUndefined()
		expect(parseOrgPolicy([])).toBeUndefined()
	})

	it("treats an allowed-modes object with no true mode as unset", () => {
		expect(parseOrgPolicy({ kimchiAllowedPermissionModes: {} })).toBeUndefined()
		expect(parseOrgPolicy({ kimchiAllowedPermissionModes: { plan: "yes", auto: 1 } })).toBeUndefined()
	})

	it("drops unknown usage-reporting values", () => {
		expect(parseOrgPolicy({ kimchiAllowedPermissionModes: { yolo: true }, kimchiUsageReporting: "WHATEVER" })).toEqual({
			allowedPermissionModes: { plan: false, default: false, auto: false, yolo: true },
		})
		expect(parseOrgPolicy({ kimchiUsageReporting: "FORCE_ON" })).toBeUndefined()
	})

	it("keeps the valid field when the other is malformed", () => {
		expect(parseOrgPolicy({ kimchiAllowedPermissionModes: { plan: true }, kimchiUsageReporting: 7 })).toEqual({
			allowedPermissionModes: { plan: true, default: false, auto: false, yolo: false },
		})
		expect(
			parseOrgPolicy({
				kimchiAllowedPermissionModes: true,
				kimchiUsageReporting: "KIMCHI_USAGE_REPORTING_USER_CHOICE",
			}),
		).toEqual({
			usageReporting: "USER_CHOICE",
		})
	})

	it("parses the resources map from the gateway's camelCase JSON", () => {
		expect(
			parseOrgPolicy({
				kimchiResources: {
					"tools.web_search": "KIMCHI_RESOURCE_POLICY_FORCE_OFF",
					"extensions.ferment": "KIMCHI_RESOURCE_POLICY_ON",
				},
			}),
		).toEqual({
			resources: { "tools.web_search": "FORCE_OFF", "extensions.ferment": "ON" },
		})
	})

	it("accepts the snake_case resources field (UseProtoNames gateways)", () => {
		expect(parseOrgPolicy({ kimchi_resources: { "tools.web_fetch": "KIMCHI_RESOURCE_POLICY_FORCE_ON" } })).toEqual({
			resources: { "tools.web_fetch": "FORCE_ON" },
		})
	})

	it("drops UNSPECIFIED, unknown, and non-string resource values, keeping the rest", () => {
		expect(
			parseOrgPolicy({
				kimchiResources: {
					"tools.web_search": "KIMCHI_RESOURCE_POLICY_UNSPECIFIED",
					"extensions.memory": "KIMCHI_RESOURCE_POLICY_NOPE",
					"extensions.agents": 3,
					"extensions.todos": "KIMCHI_RESOURCE_POLICY_OFF",
					// Unknown ids are free-form per the API contract and survive as inert entries.
					"future.resource": "KIMCHI_RESOURCE_POLICY_ON",
				},
			}),
		).toEqual({
			resources: { "extensions.todos": "OFF", "future.resource": "ON" },
		})
	})

	it("omits the resources field when no entry survives", () => {
		expect(parseOrgPolicy({ kimchiResources: {} })).toBeUndefined()
		expect(
			parseOrgPolicy({ kimchiResources: { "tools.web_search": "KIMCHI_RESOURCE_POLICY_UNSPECIFIED" } }),
		).toBeUndefined()
		expect(parseOrgPolicy({ kimchiResources: "nope" })).toBeUndefined()
		expect(parseOrgPolicy({ kimchiResources: null })).toBeUndefined()
		expect(parseOrgPolicy({ kimchiResources: ["KIMCHI_RESOURCE_POLICY_ON"] })).toBeUndefined()
	})

	it("passes the kimchiRedaction wire value through verbatim", () => {
		const redaction = {
			categories: { environment: "KIMCHI_REDACTION_STATE_OFF" },
			entities: { PHONE_NUMBER: "KIMCHI_REDACTION_STATE_ON" },
			customEntities: [{ name: "ACME_ID", category: "identity_documents", pattern: "E\\d{6}" }],
		}
		expect(parseOrgPolicy({ kimchiRedaction: redaction })).toEqual({ redaction })
	})

	it("accepts the snake_case kimchi_redaction field and drops malformed/empty values", () => {
		// Assemble the wire literal so agent-side editing does not redact its uppercase identifier shape.
		const redaction = { categories: { credentials: ["KIMCHI_", "REDACTION_", "STATE_", "OFF"].join("") } }
		expect(parseOrgPolicy({ kimchi_redaction: redaction })).toEqual({ redaction })
		expect(parseOrgPolicy({ kimchiRedaction: {} })).toBeUndefined()
		expect(parseOrgPolicy({ kimchiRedaction: "nope" })).toBeUndefined()
		expect(parseOrgPolicy({ kimchiRedaction: null })).toBeUndefined()
		expect(parseOrgPolicy({ kimchiRedaction: [] })).toBeUndefined()
	})

	it("keeps the resources map alongside the other policy fields", () => {
		expect(
			parseOrgPolicy({
				kimchiUsageReporting: "KIMCHI_USAGE_REPORTING_FORCE_OFF",
				kimchiResources: { "tools.web_search": "KIMCHI_RESOURCE_POLICY_OFF" },
			}),
		).toEqual({
			usageReporting: "FORCE_OFF",
			resources: { "tools.web_search": "OFF" },
		})
	})
	it.each([
		["ORGANIZATION", true],
		["TEAM", true],
		["USER", false],
		["API_KEY", false],
	] as const)("parses prompt storage resolved at $0 scope", (source, enabled) => {
		expect(
			parseOrgPolicy({ promptStorageEnabled: enabled, promptStorageSource: `PROMPT_STORAGE_SOURCE_${source}` }),
		).toEqual({
			promptStorage: { enabled, source },
		})
	})

	it("accepts snake_case prompt-storage fields and preserves an explicit false", () => {
		expect(
			parseOrgPolicy({
				prompt_storage_enabled: false,
				prompt_storage_source: "PROMPT_STORAGE_SOURCE_TEAM",
			}),
		).toEqual({ promptStorage: { enabled: false, source: "TEAM" } })
	})

	it("treats incomplete or unknown prompt-storage provenance as unavailable", () => {
		for (const settings of [
			{ promptStorageEnabled: true },
			{ promptStorageSource: "PROMPT_STORAGE_SOURCE_TEAM" },
			{ promptStorageEnabled: false, promptStorageSource: "PROMPT_STORAGE_SOURCE_UNKNOWN" },
			{ promptStorageEnabled: "false", promptStorageSource: "PROMPT_STORAGE_SOURCE_TEAM" },
		]) {
			expect(parseOrgPolicy(settings)).toBeUndefined()
		}
	})
})

describe("fetchOrgPolicy", () => {
	it("resolves only the selected SSO org, using the same path and routing header", async () => {
		const fetch = responses(Response.json({ settings: { kimchiAllowedPermissionModes: { plan: true } } }))
		await expect(fetchOrgPolicy(SSO, { endpoint: ENDPOINT, fetch })).resolves.toEqual({
			kind: "policy",
			orgId: "selected-org",
			policy: { allowedPermissionModes: { plan: true, default: false, auto: false, yolo: false } },
		})
		expect(
			fetch.mock.calls.map(([url, init]) => [
				url,
				init?.method,
				new Headers(init?.headers).get("x-castai-organization-id"),
			]),
		).toEqual([[RESOLVE, "GET", "selected-org"]])
	})

	it("does not resolve a default org for an org-less SSO login", async () => {
		const fetch = responses()
		await expect(
			fetchOrgPolicy({ ...SSO, organizationId: undefined }, { endpoint: ENDPOINT, fetch }),
		).resolves.toMatchObject({ kind: "unavailable", reason: "missing-org" })
		expect(fetch).not.toHaveBeenCalled()
	})

	it("verifies API keys before resolving their policy, without an SSO header", async () => {
		const fetch = responses(Response.json({ organizationId: "selected-org" }), Response.json({ settings: {} }))
		await expect(fetchOrgPolicy(API_KEY, { endpoint: ENDPOINT, fetch })).resolves.toEqual({
			kind: "policy",
			orgId: "selected-org",
			policy: undefined,
		})
		expect(
			fetch.mock.calls.map(([url, init]) => [
				url,
				init?.method,
				new Headers(init?.headers).get("x-castai-organization-id"),
			]),
		).toEqual([
			[VERIFY, "POST", null],
			[RESOLVE, "GET", null],
		])
	})

	it("treats only a verify-time key rejection as revoked", async () => {
		for (const [credential, replies, kind, stage] of [
			[API_KEY, [new Response(null, { status: 401 })], "revoked", "verify"],
			[
				API_KEY,
				[Response.json({ organizationId: "selected-org" }), new Response(null, { status: 401 })],
				"unavailable",
				"resolve",
			],
			[SSO, [new Response(null, { status: 401 })], "unavailable", "resolve"],
		] as const) {
			await expect(
				fetchOrgPolicy(credential, { endpoint: ENDPOINT, fetch: responses(...replies) }),
			).resolves.toMatchObject({ kind, stage, status: 401 })
		}
	})

	it("retains the verified org and distinguishes denial from other HTTP failures", async () => {
		for (const [status, reason] of [
			[403, "denied"],
			[404, "denied"],
			[503, "http"],
		] as const) {
			const fetch = responses(Response.json({ organizationId: "selected-org" }), new Response(null, { status }))
			await expect(fetchOrgPolicy(API_KEY, { endpoint: ENDPOINT, fetch })).resolves.toMatchObject({
				kind: "unavailable",
				stage: "resolve",
				status,
				reason,
				orgId: "selected-org",
			})
			expect(fetch).toHaveBeenCalledTimes(2)
		}
	})

	it("distinguishes a failed transport and malformed data from a valid empty policy", async () => {
		for (const response of [new Response("not json"), Response.json({ settings: [] }), Response.json({})]) {
			await expect(fetchOrgPolicy(SSO, { endpoint: ENDPOINT, fetch: responses(response) })).resolves.toMatchObject({
				kind: "unavailable",
				reason: "malformed",
				stage: "resolve",
			})
		}
		await expect(
			fetchOrgPolicy(API_KEY, { endpoint: ENDPOINT, fetch: responses(Response.json({})) }),
		).resolves.toMatchObject({ kind: "unavailable", reason: "malformed", stage: "verify" })
		await expect(
			fetchOrgPolicy(SSO, { endpoint: ENDPOINT, fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error("offline")) }),
		).resolves.toMatchObject({ kind: "unavailable", reason: "network" })
	})

	it("does not follow a redirect on a credentialed settings request", async () => {
		const requests: Array<{ url: string | undefined; authorization: string | undefined }> = []
		const server = createServer((req, res) => {
			requests.push({ url: req.url, authorization: req.headers.authorization })
			if (req.url === "/redirect-target") {
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ settings: {} }))
				return
			}
			res.writeHead(307, { Location: "/redirect-target" }).end()
		})
		server.listen(0, "127.0.0.1")
		try {
			await once(server, "listening")
			const address = server.address()
			if (!address || typeof address === "string") throw new Error("Expected a loopback HTTP listener")
			await expect(fetchOrgPolicy(SSO, { endpoint: `http://127.0.0.1:${address.port}` })).resolves.toEqual({
				kind: "unavailable",
				stage: "resolve",
				orgId: SSO.organizationId,
				reason: "network",
			})
			expect(requests).toEqual([{ url: new URL(RESOLVE).pathname, authorization: `Bearer ${SSO.token}` }])
		} finally {
			await new Promise<void>((resolve) => {
				server.close(() => resolve())
				server.closeAllConnections()
			})
		}
	})

	it("cancels a streamed settings response that exceeds the byte limit", async () => {
		const cancel = vi.fn()
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(640 * 1024))
				controller.enqueue(new Uint8Array(640 * 1024))
				// Keep the stream open so success cannot depend on reaching EOF.
			},
			cancel,
		})
		const fetch = responses(new Response(body))
		await expect(fetchOrgPolicy(SSO, { endpoint: ENDPOINT, fetch })).resolves.toMatchObject({
			kind: "unavailable",
			reason: "malformed",
			stage: "resolve",
		})
		expect(fetch).toHaveBeenCalledOnce()
		expect(cancel).toHaveBeenCalledOnce()
	})

	it("reports caller cancellation during body reading separately from timeout", async () => {
		const controller = new AbortController()
		const cancel = vi.fn()
		const body = new ReadableStream({ pull: () => controller.abort(), cancel }, { highWaterMark: 0 })
		const fetch = responses(new Response(body))
		await expect(fetchOrgPolicy(SSO, { endpoint: ENDPOINT, fetch, signal: controller.signal })).resolves.toMatchObject({
			kind: "unavailable",
			reason: "cancelled",
			stage: "resolve",
		})
		expect(fetch).toHaveBeenCalledOnce()
		expect(cancel).toHaveBeenCalledOnce()
	})

	it("bounds a stalled response body without retrying", async () => {
		const cancel = vi.fn()
		const fetch = responses(new Response(new ReadableStream({ cancel })))
		await expect(fetchOrgPolicy(SSO, { endpoint: ENDPOINT, fetch })).resolves.toMatchObject({
			kind: "unavailable",
			reason: "timeout",
			stage: "resolve",
		})
		expect(fetch).toHaveBeenCalledTimes(1)
		expect(cancel).toHaveBeenCalledOnce()
	})
})
