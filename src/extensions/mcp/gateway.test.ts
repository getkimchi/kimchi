import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { McpConfig } from "pi-mcp-adapter/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type * as ConfigModule from "../../config.js"

const configState = vi.hoisted(() => ({
	environmentKey: undefined as string | undefined,
	savedKey: undefined as string | undefined,
	projectKey: undefined as string | undefined,
	resolvedCwds: [] as string[],
	castApiUrl: "https://api.cast.ai",
}))
const regionsState = vi.hoisted(() => ({
	regions: {} as Record<string, { castApiUrl: string }>,
}))
vi.mock("../../config.js", () => ({
	resolveEffectiveApiKey: (cwd: string) => {
		configState.resolvedCwds.push(cwd)
		return configState.environmentKey ?? configState.projectKey ?? configState.savedKey
	},
	resolveEndpoints: () =>
		({ castApiUrl: configState.castApiUrl }) satisfies Pick<ConfigModule.ResolvedEndpoints, "castApiUrl">,
}))

vi.mock("../../regions.js", () => ({
	get REGIONS() {
		return regionsState.regions
	},
}))

import type { BuiltInGatewayServer } from "./gateway.js"
import {
	buildBuiltinGatewayServer,
	configuredGatewayServerNames,
	GATEWAY_SERVER_NAME,
	getGatewayAddresses,
	hasGatewayAddress,
	normalizeServerUrl,
	refreshPersistedGatewayCredentials,
} from "./gateway.js"

function configWith(...urls: (string | undefined)[]): McpConfig {
	return {
		mcpServers: Object.fromEntries(
			urls.map((url, index) => [`server-${index}`, url === undefined ? { command: "stdio-server" } : { url }]),
		),
	}
}

const CWD = "/work/project"

describe("buildBuiltinGatewayServer", () => {
	let agentDir: string

	beforeEach(() => {
		configState.environmentKey = undefined
		configState.savedKey = undefined
		configState.projectKey = undefined
		configState.resolvedCwds = []
		configState.castApiUrl = "https://api.cast.ai"
		// Isolate from the ambient agent dir — a developer shell's real auth.json
		// is a credential source for the keyless tests now.
		agentDir = mkdtempSync(join(tmpdir(), "mcp-gateway-auth-"))
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		vi.stubEnv("KIMCHI_E2E_DISABLE_BUILTIN_GATEWAY", undefined)
		regionsState.regions = {
			us: { castApiUrl: "https://api.cast.ai" },
			eu: { castApiUrl: "https://api.eu.cast.ai" },
			"self-hosted": { castApiUrl: "" },
		}
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("stays disabled when the TUI e2e seam is active", () => {
		configState.environmentKey = "test-key"
		vi.stubEnv("KIMCHI_E2E_DISABLE_BUILTIN_GATEWAY", "1")
		expect(buildBuiltinGatewayServer(CWD)).toBeUndefined()
	})

	it("builds whenever a credential and URL exist, regardless of the legacy resource toggle", () => {
		configState.environmentKey = "castai_v1_key"
		expect(buildBuiltinGatewayServer(CWD)).toBeDefined()
	})

	it("returns undefined when no API key is configured", () => {
		expect(buildBuiltinGatewayServer(CWD)).toBeUndefined()
	})

	it("returns undefined on self-hosted (empty castApiUrl)", () => {
		configState.savedKey = "castai_v1_key"
		configState.castApiUrl = ""
		expect(buildBuiltinGatewayServer(CWD)).toBeUndefined()
	})

	it("returns undefined for an http (non-https) base", () => {
		configState.savedKey = "castai_v1_key"
		configState.castApiUrl = "http://api.cast.ai"
		expect(buildBuiltinGatewayServer(CWD)).toBeUndefined()
	})

	it("returns undefined for a schemeless base", () => {
		configState.savedKey = "castai_v1_key"
		configState.castApiUrl = "kimchi.internal/api"
		expect(buildBuiltinGatewayServer(CWD)).toBeUndefined()
	})

	it("builds the region-derived URL and bearer header from the saved key", () => {
		configState.savedKey = "castai_v1_saved"
		configState.castApiUrl = "https://api.eu.cast.ai"
		expect(buildBuiltinGatewayServer(CWD)).toEqual({
			name: GATEWAY_SERVER_NAME,
			entry: {
				url: "https://api.eu.cast.ai/mcp",
				headers: { Authorization: "Bearer castai_v1_saved" },
				lifecycle: "keep-alive",
				exposeResources: false,
			},
		})
	})

	it("uses the trusted project key over a stale global key, resolved for the session cwd", () => {
		configState.savedKey = "castai_v1_stale_global"
		configState.projectKey = "castai_v1_project"
		expect(buildBuiltinGatewayServer(CWD)?.entry.headers).toEqual({ Authorization: "Bearer castai_v1_project" })
		expect(configState.resolvedCwds).toEqual([CWD])
	})

	it("prefers the KIMCHI_API_KEY environment key over the saved key", () => {
		configState.environmentKey = "castai_v1_env"
		configState.savedKey = "castai_v1_saved"
		const built = buildBuiltinGatewayServer(CWD)
		expect(built?.entry.headers?.Authorization).toBe("Bearer castai_v1_env")
		expect(built?.entry.exposeResources).toBe(false)
	})

	it("normalizes trailing slashes on the Cast AI API base", () => {
		configState.savedKey = "castai_v1_key"
		configState.castApiUrl = "https://api.cast.ai///"
		expect(buildBuiltinGatewayServer(CWD)?.entry.url).toBe("https://api.cast.ai/mcp")
	})

	it("resolves SSO bearer tokens through the provider on every request instead of freezing them in the entry", () => {
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ "kimchi-dev": { type: "oauth", access: "oauth-access", refresh: "r", orgId: "org-3" } }),
		)
		expect(buildBuiltinGatewayServer(CWD)).toEqual({
			name: GATEWAY_SERVER_NAME,
			entry: {
				url: "https://api.cast.ai/mcp",
				auth: { provider: "kimchi-dev" },
				headers: { "X-CastAi-Organization-Id": "org-3" },
				lifecycle: "keep-alive",
				exposeResources: false,
			},
		})
	})
})

describe("refreshPersistedGatewayCredentials", () => {
	const gateway: BuiltInGatewayServer = {
		name: GATEWAY_SERVER_NAME,
		entry: { url: "https://api.cast.ai/mcp", headers: { Authorization: "Bearer current" } },
	}

	it("replaces a stale bearer without changing the persisted entry's other settings", () => {
		const config: McpConfig = {
			mcpServers: {
				[GATEWAY_SERVER_NAME]: {
					url: "https://api.cast.ai/mcp",
					headers: { Authorization: "Bearer stale", "X-Custom": "preserved" },
					lifecycle: "lazy",
				},
				other: { url: "https://example.test/mcp", headers: { Authorization: "Bearer other" } },
			},
		}
		expect(refreshPersistedGatewayCredentials(config, gateway, ["https://api.cast.ai/mcp"])).toEqual({
			mcpServers: {
				[GATEWAY_SERVER_NAME]: {
					url: "https://api.cast.ai/mcp",
					headers: { Authorization: "Bearer current", "X-Custom": "preserved" },
					lifecycle: "lazy",
				},
				other: config.mcpServers.other,
			},
		})
		expect(config.mcpServers[GATEWAY_SERVER_NAME].headers?.Authorization).toBe("Bearer stale")
	})

	it("uses provider auth and its organization for a stale bearer while preserving custom headers", () => {
		const oauthGateway = {
			...gateway,
			entry: {
				url: "https://api.cast.ai/mcp",
				auth: { provider: "kimchi-dev" },
				headers: { "X-CastAi-Organization-Id": "org-current" },
			},
		}
		const config = configWith("https://api.cast.ai/mcp")
		config.mcpServers["server-0"].headers = { Authorization: "Bearer stale", "X-Custom": "preserved" }
		expect(refreshPersistedGatewayCredentials(config, oauthGateway)["mcpServers"]["server-0"]).toEqual({
			url: "https://api.cast.ai/mcp",
			auth: { provider: "kimchi-dev" },
			headers: { "X-CastAi-Organization-Id": "org-current", "X-Custom": "preserved" },
		})
	})

	it("uses the resolved organization instead of a persisted organization header", () => {
		const config = configWith("https://api.cast.ai/mcp")
		config.mcpServers["server-0"].headers = {
			Authorization: "Bearer stale",
			"X-CastAi-Organization-Id": "org-stale",
			"X-Custom": "preserved",
		}
		const current = {
			...gateway,
			entry: {
				url: "https://api.cast.ai/mcp",
				auth: { provider: "kimchi-dev" },
				headers: { "X-CastAi-Organization-Id": "org-current" },
			},
		}
		expect(refreshPersistedGatewayCredentials(config, current)["mcpServers"]["server-0"]).toEqual({
			url: "https://api.cast.ai/mcp",
			auth: { provider: "kimchi-dev" },
			headers: { "X-CastAi-Organization-Id": "org-current", "X-Custom": "preserved" },
		})
	})

	it("removes previous provider auth and organization when the resolved credential is an API key", () => {
		const config = configWith("https://api.cast.ai/mcp")
		config.mcpServers["server-0"].auth = { provider: "kimchi-dev" }
		config.mcpServers["server-0"].headers = {
			Authorization: "Bearer stale",
			"X-CastAi-Organization-Id": "org-stale",
			"X-Custom": "preserved",
		}
		expect(refreshPersistedGatewayCredentials(config, gateway)["mcpServers"]["server-0"]).toEqual({
			url: "https://api.cast.ai/mcp",
			headers: { Authorization: "Bearer current", "X-Custom": "preserved" },
		})
	})

	it("strips credential variants case-insensitively before applying the resolved API key", () => {
		const config = configWith("https://api.cast.ai/mcp")
		config.mcpServers["server-0"].headers = {
			authorization: "Bearer stale-lowercase",
			Authorization: "Bearer stale-canonical",
			"x-castai-organization-id": "org-lowercase",
			"X-CastAi-Organization-Id": "org-canonical",
			"X-Custom": "preserved",
		}
		expect(refreshPersistedGatewayCredentials(config, gateway)["mcpServers"]["server-0"]).toEqual({
			url: "https://api.cast.ai/mcp",
			headers: { Authorization: "Bearer current", "X-Custom": "preserved" },
		})
	})

	it.each([
		["a custom endpoint", "https://attacker.example/mcp"],
		["an insecure gateway address", "http://api.cast.ai/mcp"],
	])("does not inject a credential into %s", (_name, url) => {
		const config = configWith(url)
		config.mcpServers["server-0"].headers = { Authorization: "Bearer user-supplied" }
		expect(refreshPersistedGatewayCredentials(config, gateway, ["http://api.cast.ai/mcp"])).toBe(config)
	})

	it("leaves provider-backed, stdio, and credential-free configurations unchanged", () => {
		const config: McpConfig = {
			mcpServers: {
				oauth: { url: "https://api.cast.ai/mcp", auth: { provider: "kimchi-dev" } },
				stdio: { command: "server" },
			},
		}
		expect(refreshPersistedGatewayCredentials(config, gateway)).toBe(config)
	})
})

describe("getGatewayAddresses", () => {
	beforeEach(() => {
		regionsState.regions = {
			us: { castApiUrl: "https://api.cast.ai" },
			eu: { castApiUrl: "https://api.eu.cast.ai" },
			"self-hosted": { castApiUrl: "" },
		}
		configState.castApiUrl = "https://api.cast.ai"
	})

	it("covers every region with a URL plus the active deployment's derived URL", () => {
		expect(getGatewayAddresses()).toEqual(["https://api.cast.ai/mcp", "https://api.eu.cast.ai/mcp"])
	})

	it("adds the active self-hosted gateway URL", () => {
		configState.castApiUrl = "https://kimchi.example.com/api"
		expect(getGatewayAddresses()).toContain("https://kimchi.example.com/api/mcp")
	})
})

describe("hasGatewayAddress", () => {
	const addresses = ["https://api.cast.ai/mcp", "https://api.eu.cast.ai/mcp"]

	it("matches an exact gateway URL", () => {
		expect(hasGatewayAddress(configWith("https://api.cast.ai/mcp"), addresses)).toBe(true)
	})

	it("ignores URL case and trailing slashes", () => {
		expect(hasGatewayAddress(configWith("HTTPS://API.CAST.AI/MCP/"), addresses)).toBe(true)
	})

	it("matches a gateway URL under a different region than the active one", () => {
		expect(hasGatewayAddress(configWith("https://api.eu.cast.ai/mcp"), addresses)).toBe(true)
	})

	it("matches an explicit default port against the portless form", () => {
		expect(hasGatewayAddress(configWith("https://api.cast.ai:443/mcp"), addresses)).toBe(true)
	})

	it("does not match a different path, host, scheme, or scheme-relative URL", () => {
		expect(hasGatewayAddress(configWith("https://api.cast.ai/mcp/v2"), addresses)).toBe(false)
		expect(hasGatewayAddress(configWith("https://gateway.example.com/mcp"), addresses)).toBe(false)
		expect(hasGatewayAddress(configWith("http://api.cast.ai/mcp"), addresses)).toBe(false)
	})

	it("ignores servers without a URL (stdio)", () => {
		expect(hasGatewayAddress(configWith(undefined), addresses)).toBe(false)
	})

	it("returns false for an empty config", () => {
		expect(hasGatewayAddress({ mcpServers: {} }, addresses)).toBe(false)
	})
})

describe("configuredGatewayServerNames", () => {
	beforeEach(() => {
		regionsState.regions = {
			us: { castApiUrl: "https://api.cast.ai" },
			eu: { castApiUrl: "https://api.eu.cast.ai" },
			"self-hosted": { castApiUrl: "" },
		}
		configState.castApiUrl = "https://api.cast.ai"
	})

	it("returns configured gateway endpoints by name, including renamed entries", () => {
		const config: McpConfig = {
			mcpServers: {
				"my-gateway": { url: "https://api.cast.ai/mcp" },
				local: { url: "https://gateway.example.com/mcp" },
				stdio: { command: "stdio-server" },
			},
		}
		expect(configuredGatewayServerNames(config)).toEqual(["my-gateway"])
	})

	it("does not force discovery for a non-loopback plain-http gateway endpoint", () => {
		configState.castApiUrl = "http://api.cast.ai"
		expect(configuredGatewayServerNames(configWith("http://api.cast.ai/mcp"))).toEqual([])
	})

	it("allows loopback http for local development gateways", () => {
		configState.castApiUrl = "http://127.0.0.1:8080"
		expect(configuredGatewayServerNames(configWith("http://127.0.0.1:8080/mcp"))).toEqual(["server-0"])
		configState.castApiUrl = "http://[::1]:8080"
		expect(configuredGatewayServerNames(configWith("http://[::1]:8080/mcp"))).toEqual(["server-0"])
	})
})

describe("normalizeServerUrl", () => {
	it("drops query strings and hashes", () => {
		expect(normalizeServerUrl("https://api.cast.ai/mcp?x=1#frag")).toBe("https://api.cast.ai/mcp")
	})

	it("returns undefined for unparseable and non-HTTP URLs", () => {
		expect(normalizeServerUrl("not a url")).toBeUndefined()
		expect(normalizeServerUrl("ftp://api.cast.ai/mcp")).toBeUndefined()
	})
})
