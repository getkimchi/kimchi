import type { ToolInfo } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { collectDiagnostics } from "./diagnostics.js"

const state = vi.hoisted(() => ({
	throwPolicy: false,
	effectiveModel: undefined as string | undefined,
}))

vi.mock("../../org-policy.js", () => ({
	getOrgPolicyStatus: () => {
		if (state.throwPolicy) throw new Error("policy unavailable")
		return { kind: "fresh", orgId: "private-org-id", fetchedAt: 0 }
	},
}))
vi.mock("../../reporting/report.js", () => ({
	getSessionReports: () => [{ site: "model_request", reason: "bad_request", class: "issue", count: 3 }],
	getLastTraceId: () => "1234567890abcdef1234567890abcdef",
}))
vi.mock("../permissions/mode-controller.js", () => ({
	getPermissionMode: () => ({ mode: "plan" }),
}))
vi.mock("../auto-model/state.js", () => ({
	resolveEffectiveModel: () => (state.effectiveModel ? { id: state.effectiveModel } : undefined),
}))
vi.mock("../terminal-compat/keyboard-capability.js", () => ({
	getKittyKeyboardSupport: () => false,
}))

afterEach(() => {
	state.throwPolicy = false
	state.effectiveModel = undefined
})

function tool(path: string, source: string): ToolInfo {
	return { sourceInfo: { path, source } } as ToolInfo
}

describe("collectDiagnostics", () => {
	it("collects the gateway model and safe diagnostic facts", () => {
		state.effectiveModel = "resolved-model"
		const ctx = createContext({
			model: { provider: "kimchi-dev", id: "auto", name: "Auto" },
			thinkingLevel: "high",
			getContextUsage: () => ({ percent: 41.6 }),
		})
		const lines = collectDiagnostics(ctx, {
			mcp: { connected: 2, failed: 1, disabled: 0 },
			tools: [tool("builtin:bash", "bash"), tool("/tmp/private-extension.ts", "private-extension")],
		})
		const values = Object.fromEntries(lines.map((line) => [line.key, line.value]))
		expect(values).toMatchObject({
			provider: "kimchi-dev",
			model: "auto",
			routedModel: "resolved-model",
			thinkingLevel: "high",
			permissionMode: "plan",
			policyStatus: "fresh",
			contextPercent: "42%",
			mcpConnected: 2,
			mcpFailed: 1,
			mcpDisabled: 0,
			otherExtensions: 1,
			automaticReports: "model_request: bad_request ×3",
			lastTraceId: "1234567890abcdef1234567890abcdef",
			kittyKeyboard: false,
		})
	})

	it("never includes private organization, provider, model, extension, MCP, or environment values", () => {
		const privateEnvName = "PRIVATE_USER_VARIABLE"
		const previousPrivate = process.env[privateEnvName]
		const previousKey = process.env.KIMCHI_API_KEY
		process.env[privateEnvName] = "private-variable-value"
		process.env.KIMCHI_API_KEY = "private-api-key-value"
		try {
			const ctx = createContext({
				model: { provider: "private-custom-provider", id: "private-custom-model", name: "Private model" },
				sessionManager: { getSessionId: () => "test-session" },
			})
			const lines = collectDiagnostics(ctx, {
				mcp: { connected: 1, failed: 0, disabled: 0 },
				tools: [tool("/Users/private/extensions/private-extension.ts", "private-extension-source")],
			})
			const serialized = JSON.stringify(lines)
			for (const secret of [
				"private-org-id",
				"private-custom-provider",
				"private-custom-model",
				"private-extension-source",
				"/Users/private/extensions/private-extension.ts",
				"private-mcp-server-name",
				"PRIVATE_USER_VARIABLE",
				"private-variable-value",
				"private-api-key-value",
			]) {
				expect(serialized).not.toContain(secret)
			}
			expect(lines.find((line) => line.key === "provider")?.value).toBe("third party")
			expect(lines.some((line) => line.key === "model" || line.key === "routedModel")).toBe(false)
			expect(lines.find((line) => line.key === "otherExtensions")?.value).toBe(1)
			expect(lines.find((line) => line.key === "settingsFromEnv")?.value).toContain("KIMCHI_API_KEY")
		} finally {
			if (previousPrivate === undefined) delete process.env[privateEnvName]
			else process.env[privateEnvName] = previousPrivate
			if (previousKey === undefined) delete process.env.KIMCHI_API_KEY
			else process.env.KIMCHI_API_KEY = previousKey
		}
	})

	it("leaves out a source that throws and keeps the remaining facts", () => {
		state.throwPolicy = true
		const lines = collectDiagnostics(createContext(), { tools: [] })
		expect(lines.some((line) => line.key === "policyStatus")).toBe(false)
		expect(lines.some((line) => line.key === "version")).toBe(true)
	})
})
