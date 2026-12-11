import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./_helpers.js", () => ({
	prepareTool: vi.fn(),
}))

vi.mock("../integrations/spawn.js", () => ({
	runForeground: vi.fn(),
}))

vi.mock("../config/json.js", () => ({
	readJson: vi.fn(() => ({})),
}))

vi.mock("../integrations/claude-code.js", async () => {
	const actual = await vi.importActual<typeof import("../integrations/claude-code.js")>(
		"../integrations/claude-code.js",
	)
	return { ...actual, resolveClaudeCodeAuthMode: vi.fn() }
})

vi.mock("../telemetry-policy.js", () => ({
	isTelemetryEnabled: vi.fn(() => false),
}))

import { readJson } from "../config/json.js"
import { resolveScopePath } from "../config/scope.js"
import {
	CLAUDE_CONFIG_PATH,
	claudeCodeAuthModeFromEnv,
	resolveClaudeCodeAuthMode,
} from "../integrations/claude-code.js"
import { runForeground } from "../integrations/spawn.js"
import { prepareTool } from "./_helpers.js"
import { runClaude } from "./claude.js"

describe("runClaude", () => {
	let launchedOverrides: { env: Record<string, string> } | undefined
	let settingsPath: string | undefined
	let settingsMode: number | undefined

	beforeEach(() => {
		launchedOverrides = undefined
		settingsPath = undefined
		settingsMode = undefined
		vi.clearAllMocks()
		vi.mocked(prepareTool).mockResolvedValue({
			apiKey: "test-key",
			// biome-ignore lint/suspicious/noExplicitAny: test stub
			tool: {} as any,
			models: [],
		})
		vi.mocked(runForeground).mockImplementation(async (_binary, args) => {
			const settingsIndex = args.indexOf("--settings")
			if (settingsIndex >= 0) {
				settingsPath = args[settingsIndex + 1]
				if (!settingsPath) throw new Error("missing settings path")
				launchedOverrides = JSON.parse(readFileSync(settingsPath, "utf8"))
				settingsMode = statSync(settingsPath).mode & 0o777
			}
			return 0
		})
		vi.mocked(readJson).mockReturnValue({})
		vi.mocked(resolveClaudeCodeAuthMode).mockResolvedValue({ kind: "next", value: "kimchi-key" })
	})

	afterEach(() => {
		vi.unstubAllEnvs()
	})

	function launchedEnv(): Record<string, string> {
		expect(runForeground).toHaveBeenCalledTimes(1)
		return vi.mocked(runForeground).mock.calls[0][2] as Record<string, string>
	}

	it("disables Claude Code experimental betas by default", async () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", undefined)

		expect(await runClaude([])).toBe(0)

		expect(launchedEnv().CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("1")
		// No --settings: a value in the user's settings.json still applies.
		expect(runForeground).toHaveBeenCalledWith("claude", [], expect.any(Object))
	})

	it("passes an empty CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS from the shell through unchanged", async () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "")

		expect(await runClaude([])).toBe(0)

		expect(launchedEnv().CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("")
	})

	it("uses subscription headers and neutralizes legacy tokens without dropping forwarded args", async () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", undefined)
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "legacy-process-token")
		vi.mocked(readJson).mockReturnValue({
			env: { ANTHROPIC_AUTH_TOKEN: "legacy-settings-token", ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: old-key" },
		})
		vi.mocked(resolveClaudeCodeAuthMode).mockResolvedValue({ kind: "next", value: "subscription" })

		expect(await runClaude(["--model", "claude-sonnet", "/resume"])).toBe(0)

		const env = launchedEnv()
		expect(env.ANTHROPIC_AUTH_TOKEN).toBe("")
		expect(env.ANTHROPIC_API_KEY).toBe("")
		expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-API-Key: test-key")
		const call = vi.mocked(runForeground).mock.calls[0]
		expect(call?.[0]).toBe("claude")
		const args = call?.[1] ?? []
		expect(args.slice(2)).toEqual(["--model", "claude-sonnet", "/resume"])
		expect(args[0]).toBe("--settings")
		expect(args.join(" ")).not.toContain("test-key")
		expect(launchedOverrides?.env.ANTHROPIC_AUTH_TOKEN).toBe("")
		expect(launchedOverrides?.env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-API-Key: test-key")
		expect(launchedOverrides?.env.ANTHROPIC_BASE_URL).toBe("https://llm.kimchi.dev/anthropic")
		expect(settingsMode).toBe(0o600)
		expect(settingsPath).toBeDefined()
		expect(existsSync(settingsPath ?? "")).toBe(false)
	})

	it("preserves a settings.json experimental betas opt-in in subscription mode", async () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", undefined)
		vi.mocked(readJson).mockReturnValue({
			env: {
				ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: old-key",
				CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "0",
			},
		})
		vi.mocked(resolveClaudeCodeAuthMode).mockResolvedValue({ kind: "next", value: "subscription" })

		expect(await runClaude([])).toBe(0)

		expect(launchedOverrides?.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS")
	})

	it("clears the subscription header when switching back to a Kimchi key at runtime", async () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", undefined)
		vi.mocked(readJson).mockReturnValue({ env: { ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: old-key" } })

		expect(await runClaude([])).toBe(0)

		const args = vi.mocked(runForeground).mock.calls[0]?.[1] ?? []
		expect(args.join(" ")).not.toContain("test-key")
		expect(launchedOverrides?.env.ANTHROPIC_AUTH_TOKEN).toBe("test-key")
		expect(launchedOverrides?.env.ANTHROPIC_CUSTOM_HEADERS).toBe("")
		expect(launchedOverrides?.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS")
	})

	it("uses project-scoped subscription settings when resolving authentication", async () => {
		const globalSettings = resolveScopePath("global", CLAUDE_CONFIG_PATH)
		const projectSettings = resolveScopePath("project", CLAUDE_CONFIG_PATH)
		const projectLocalSettings = join(process.cwd(), ".claude", "settings.local.json")
		const projectEnv = { ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: project-key" }
		vi.mocked(readJson).mockImplementation((path) => {
			if (path === projectSettings) return { env: projectEnv }
			return {}
		})
		vi.mocked(resolveClaudeCodeAuthMode).mockImplementation(async (env) => ({
			kind: "next",
			value: claudeCodeAuthModeFromEnv(env),
		}))

		expect(await runClaude([])).toBe(0)

		expect(readJson).toHaveBeenCalledWith(globalSettings)
		expect(readJson).toHaveBeenCalledWith(projectSettings)
		expect(readJson).toHaveBeenCalledWith(projectLocalSettings)
		expect(resolveClaudeCodeAuthMode).toHaveBeenCalledWith(projectEnv)
		expect(launchedEnv().ANTHROPIC_CUSTOM_HEADERS).toBe("X-API-Key: test-key")
		expect(launchedEnv().ANTHROPIC_AUTH_TOKEN).toBe("")
	})

	it("lets project auth settings override user settings and clears a lower-scope subscription header", async () => {
		const globalSettings = resolveScopePath("global", CLAUDE_CONFIG_PATH)
		const projectSettings = resolveScopePath("project", CLAUDE_CONFIG_PATH)
		vi.mocked(readJson).mockImplementation((path) => {
			if (path === globalSettings) return { env: { ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: old-key" } }
			if (path === projectSettings) return { env: { ANTHROPIC_AUTH_TOKEN: "project-key" } }
			return {}
		})
		vi.mocked(resolveClaudeCodeAuthMode).mockImplementation(async (env) => ({
			kind: "next",
			value: claudeCodeAuthModeFromEnv(env),
		}))

		expect(await runClaude([])).toBe(0)

		expect(resolveClaudeCodeAuthMode).toHaveBeenCalledWith({ ANTHROPIC_AUTH_TOKEN: "project-key" })
		expect(launchedOverrides?.env.ANTHROPIC_AUTH_TOKEN).toBe("test-key")
		expect(launchedOverrides?.env.ANTHROPIC_CUSTOM_HEADERS).toBe("")
	})

	it("does not launch when authentication mode selection is cancelled", async () => {
		vi.mocked(resolveClaudeCodeAuthMode).mockResolvedValue({ kind: "cancel" })
		expect(await runClaude([])).toBe(1)
		expect(runForeground).not.toHaveBeenCalled()
	})

	it("lets the user turn experimental betas (and MCP tool search) back on", async () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "0")

		expect(await runClaude(["-p", "hi"])).toBe(0)

		expect(launchedEnv().CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("0")
		// Also via --settings, which outranks a "1" left in settings.json by an earlier setup-tools.
		expect(runForeground).toHaveBeenCalledWith(
			"claude",
			["--settings", expect.any(String), "-p", "hi"],
			expect.any(Object),
			expect.any(Function),
		)
		expect(launchedOverrides).toEqual({ env: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "0" } })
	})
})
