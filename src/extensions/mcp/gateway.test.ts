import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { McpConfig } from "pi-mcp-adapter/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type * as ConfigModule from "../../config.js"

const configState = vi.hoisted(() => ({
	environmentKey: undefined as string | undefined,
	savedKey: undefined as string | undefined,
	castApiUrl: "https://api.cast.ai",
}))
const regionsState = vi.hoisted(() => ({
	regions: {} as Record<string, { castApiUrl: string }>,
}))
const resourceState = vi.hoisted(() => ({ enabled: false }))

vi.mock("../../config.js", () => ({
	getEnvironmentApiKey: () => configState.environmentKey,
	readApiKeyFromConfigFile: () => configState.savedKey,
	resolveEndpoints: () =>
		({ castApiUrl: configState.castApiUrl }) satisfies Pick<ConfigModule.ResolvedEndpoints, "castApiUrl">,
}))

vi.mock("../../regions.js", () => ({
	get REGIONS() {
		return regionsState.regions
	},
}))

vi.mock("../../resources/store.js", () => ({
	isResourceEnabled: vi.fn(() => resourceState.enabled),
}))

import {
	buildBuiltinGatewayServer,
	configuredGatewayServerNames,
	GATEWAY_SERVER_NAME,
	getGatewayAddresses,
	hasGatewayAddress,
	KIMCHI_MCP_GATEWAY_RESOURCE_ID,
	normalizeServerUrl,
} from "./gateway.js"

function configWith(...urls: (string | undefined)[]): McpConfig {
	return {
		mcpServers: Object.fromEntries(
			urls.map((url, index) => [`server-${index}`, url === undefined ? { command: "stdio-server" } : { url }]),
		),
	}
}

describe("buildBuiltinGatewayServer", () => {
	let agentDir: string

	beforeEach(() => {
		configState.environmentKey = undefined
		configState.savedKey = undefined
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
		resourceState.enabled = false
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("stays disabled when the TUI e2e seam is active", () => {
		configState.environmentKey = "test-key"
		vi.stubEnv("KIMCHI_E2E_DISABLE_BUILTIN_GATEWAY", "1")
		expect(buildBuiltinGatewayServer()).toBeUndefined()
	})

	it("exposes the resource id used by /resources", () => {
		expect(KIMCHI_MCP_GATEWAY_RESOURCE_ID).toBe("plugins.kimchi-mcp-gateway")
	})

	it("builds whenever a credential and URL exist, regardless of the legacy resource toggle", () => {
		configState.environmentKey = "castai_v1_key"
		resourceState.enabled = false
		expect(buildBuiltinGatewayServer()).toBeDefined()
	})

	it("returns undefined when no API key is configured", () => {
		resourceState.enabled = true
		expect(buildBuiltinGatewayServer()).toBeUndefined()
	})

	it("returns undefined on self-hosted (empty castApiUrl)", () => {
		resourceState.enabled = true
		configState.savedKey = "castai_v1_key"
		configState.castApiUrl = ""
		expect(buildBuiltinGatewayServer()).toBeUndefined()
	})

	it("returns undefined for an http (non-https) base", () => {
		resourceState.enabled = true
		configState.savedKey = "castai_v1_key"
		configState.castApiUrl = "http://api.cast.ai"
		expect(buildBuiltinGatewayServer()).toBeUndefined()
	})

	it("returns undefined for a schemeless base", () => {
		resourceState.enabled = true
		configState.savedKey = "castai_v1_key"
		configState.castApiUrl = "kimchi.internal/api"
		expect(buildBuiltinGatewayServer()).toBeUndefined()
	})

	it("builds the region-derived URL and bearer header from the saved key", () => {
		resourceState.enabled = true
		configState.savedKey = "castai_v1_saved"
		configState.castApiUrl = "https://api.eu.cast.ai"
		expect(buildBuiltinGatewayServer()).toEqual({
			name: GATEWAY_SERVER_NAME,
			entry: {
				url: "https://api.eu.cast.ai/mcp",
				headers: { Authorization: "Bearer castai_v1_saved" },
				lifecycle: "keep-alive",
			},
		})
	})

	it("prefers the KIMCHI_API_KEY environment key over the saved key", () => {
		resourceState.enabled = true
		configState.environmentKey = "castai_v1_env"
		configState.savedKey = "castai_v1_saved"
		const built = buildBuiltinGatewayServer()
		expect(built?.entry.headers?.Authorization).toBe("Bearer castai_v1_env")
	})

	it("normalizes trailing slashes on the Cast AI API base", () => {
		resourceState.enabled = true
		configState.savedKey = "castai_v1_key"
		configState.castApiUrl = "https://api.cast.ai///"
		expect(buildBuiltinGatewayServer()?.entry.url).toBe("https://api.cast.ai/mcp")
	})

	it("resolves SSO bearer tokens through the provider on every request instead of freezing them in the entry", () => {
		resourceState.enabled = true
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ "kimchi-dev": { type: "oauth", access: "oauth-access", refresh: "r", orgId: "org-3" } }),
		)
		expect(buildBuiltinGatewayServer()).toEqual({
			name: GATEWAY_SERVER_NAME,
			entry: {
				url: "https://api.cast.ai/mcp",
				auth: { provider: "kimchi-dev" },
				headers: { "X-CastAi-Organization-Id": "org-3" },
				lifecycle: "keep-alive",
			},
		})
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
