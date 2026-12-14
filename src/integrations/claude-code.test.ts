import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { select } from "../setup-wizard/prompt.js"
import { TEST_MODELS } from "./__fixtures__/models.js"
import {
	claudeCodeAuthModeFromEnv,
	claudeCodeEnv,
	hasClaudeCodeLogin,
	injectClaudeCodeEnv,
	resolveClaudeCodeAuthMode,
	selectClaudeCodeAuthMode,
} from "./claude-code.js"
import { byId } from "./registry.js"

// Mock detect.js to control findBinary behavior in binary-check tests
vi.mock("../integrations/detect.js", async () => {
	const actual = await vi.importActual<typeof import("../integrations/detect.js")>("../integrations/detect.js")
	return {
		...actual,
		findBinary: vi.fn(() => "/usr/bin/claude"),
		detectBinaryFactory: actual?.detectBinaryFactory ?? vi.fn(() => () => true),
	}
})

vi.mock("../setup-wizard/prompt.js", async () => {
	const actual = await vi.importActual<typeof import("../setup-wizard/prompt.js")>("../setup-wizard/prompt.js")
	return { ...actual, select: vi.fn(), confirm: vi.fn(actual.confirm) }
})

// Mock json.js to control readJson/writeJson in validation tests
vi.mock("../config/json.js", async () => {
	const actual = await vi.importActual<typeof import("../config/json.js")>("../config/json.js")
	return {
		readJson: vi.fn(actual.readJson),
		writeJson: vi.fn(actual.writeJson),
	}
})

describe("Claude Code login detection", () => {
	it("detects a file-backed login from the credential marker alone", () => {
		const homeDir = mkdtempSync(join(tmpdir(), "claude-login-file-"))
		try {
			mkdirSync(join(homeDir, ".claude"))
			// Deliberately not JSON: detection must check existence, never parse secrets.
			writeFileSync(join(homeDir, ".claude", ".credentials.json"), "secret-opaque-data")
			expect(hasClaudeCodeLogin({ homeDir, platform: "linux" })).toBe(true)
		} finally {
			rmSync(homeDir, { recursive: true, force: true })
		}
	})

	it("detects non-secret OAuth account metadata", () => {
		const homeDir = mkdtempSync(join(tmpdir(), "claude-login-account-"))
		try {
			writeFileSync(join(homeDir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "redacted" } }))
			expect(hasClaudeCodeLogin({ homeDir, platform: "linux" })).toBe(true)
		} finally {
			rmSync(homeDir, { recursive: true, force: true })
		}
	})

	it("supports keychain-only logins without reading keychain contents", () => {
		const homeDir = mkdtempSync(join(tmpdir(), "claude-login-keychain-"))
		try {
			const keychainProbe = vi.fn(() => true)
			expect(hasClaudeCodeLogin({ homeDir, platform: "darwin", keychainProbe })).toBe(true)
			expect(keychainProbe).toHaveBeenCalledOnce()
		} finally {
			rmSync(homeDir, { recursive: true, force: true })
		}
	})

	it("does not infer a login from ordinary Claude configuration", () => {
		const homeDir = mkdtempSync(join(tmpdir(), "claude-login-none-"))
		try {
			writeFileSync(join(homeDir, ".claude.json"), JSON.stringify({ projects: {} }))
			expect(hasClaudeCodeLogin({ homeDir, platform: "linux" })).toBe(false)
		} finally {
			rmSync(homeDir, { recursive: true, force: true })
		}
	})
})

describe("Claude Code authentication mode selection", () => {
	it("offers Kimchi-key and subscription co-existence choices", async () => {
		vi.mocked(select).mockResolvedValueOnce({ kind: "next", value: "subscription" })
		await expect(selectClaudeCodeAuthMode("kimchi-key")).resolves.toEqual({ kind: "next", value: "subscription" })
		expect(select).toHaveBeenCalledWith({
			message: "How should Claude Code authenticate?",
			initialValue: "kimchi-key",
			backable: false,
			options: [
				expect.objectContaining({ value: "kimchi-key", label: "Run on your Kimchi key" }),
				expect.objectContaining({
					value: "subscription",
					label: "Keep your Claude subscription, meter it through Kimchi",
				}),
			],
		})
	})

	it("keeps Kimchi-key mode non-interactive even when a Claude login is detected", async () => {
		const homeDir = mkdtempSync(join(tmpdir(), "claude-login-non-tty-"))
		const previousHome = process.env.HOME
		const previousTTY = process.stdin.isTTY
		process.env.HOME = homeDir
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false })
		vi.mocked(select).mockClear()
		try {
			mkdirSync(join(homeDir, ".claude"))
			writeFileSync(join(homeDir, ".claude", ".credentials.json"), "opaque-secret")
			await expect(resolveClaudeCodeAuthMode(undefined)).resolves.toEqual({ kind: "next", value: "kimchi-key" })
			expect(select).not.toHaveBeenCalled()
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: previousTTY })
			if (previousHome === undefined) delete process.env.HOME
			else process.env.HOME = previousHome
			rmSync(homeDir, { recursive: true, force: true })
		}
	})

	it("honors the persisted subscription variant non-interactively", async () => {
		const previousTTY = process.stdin.isTTY
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false })
		try {
			await expect(
				resolveClaudeCodeAuthMode({ ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: key", ANTHROPIC_AUTH_TOKEN: "legacy" }),
			).resolves.toEqual({ kind: "next", value: "subscription" })
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: previousTTY })
		}
	})

	it("recognizes the persisted header variant even with a legacy token left behind", () => {
		expect(
			claudeCodeAuthModeFromEnv({ ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: key", ANTHROPIC_AUTH_TOKEN: "legacy" }),
		).toBe("subscription")
	})
})

describe("claudeCodeEnv", () => {
	it("emits the four env vars Claude Code expects, with ANTHROPIC_API_KEY explicitly empty", () => {
		const env = claudeCodeEnv("my-key")
		expect(env).toEqual({
			ANTHROPIC_BASE_URL: "https://llm.kimchi.dev/anthropic",
			ANTHROPIC_API_KEY: "",
			ANTHROPIC_AUTH_TOKEN: "my-key",
			CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
		})
	})

	it("keeps a CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS value the user already set", () => {
		const env = claudeCodeEnv("k", undefined, { userEnv: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "0" } })
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("0")
	})

	it("passes an empty CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS through, which Claude Code reads as not disabled", () => {
		const env = claudeCodeEnv("k", undefined, { userEnv: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "" } })
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("")
	})

	it("defaults CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS to 1 when the user env does not set it", () => {
		const env = claudeCodeEnv("k", undefined, { userEnv: { FOO: "bar" } })
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("1")
	})

	it("uses X-API-Key and omits the bearer token in subscription mode", () => {
		expect(claudeCodeEnv("my-key", undefined, { mode: "subscription" })).toEqual({
			ANTHROPIC_BASE_URL: "https://llm.kimchi.dev/anthropic",
			ANTHROPIC_API_KEY: "",
			ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: my-key",
			CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
		})
	})

	it("accepts a custom base URL for testing", () => {
		const env = claudeCodeEnv("k", "https://example.com/anthropic")
		expect(env.ANTHROPIC_BASE_URL).toBe("https://example.com/anthropic")
	})

	it("includes OTEL env vars when telemetryEnabled is true", () => {
		const env = claudeCodeEnv("my-key", undefined, { telemetryEnabled: true })
		expect(env.ANTHROPIC_AUTH_TOKEN).toBe("my-key")
		expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1")
		expect(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("https://api.cast.ai/ai-optimizer/v1beta/logs:ingest")
		expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe("Authorization=Bearer my-key")
		expect(env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL).toBe("http/json")
		expect(env.OTEL_LOGS_EXPORTER).toBe("otlp")
		expect(env.OTEL_LOGS_EXPORT_INTERVAL).toBe("15000")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe("https://api.cast.ai/ai-optimizer/v1beta/metrics:ingest")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe("Authorization=Bearer my-key")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL).toBe("http/json")
		expect(env.OTEL_METRICS_EXPORTER).toBe("otlp")
		expect(env.OTEL_METRIC_EXPORT_INTERVAL).toBe("15000")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE).toBe("cumulative")
		expect(env.OTEL_LOG_TOOL_DETAILS).toBe("1")
	})

	it("points OTEL endpoints at the configured region", () => {
		vi.stubEnv("KIMCHI_REGION", "eu")
		onTestFinished(() => {
			vi.unstubAllEnvs()
		})
		const env = claudeCodeEnv("my-key", undefined, { telemetryEnabled: true })
		expect(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("https://api.eu.cast.ai/ai-optimizer/v1beta/logs:ingest")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe("https://api.eu.cast.ai/ai-optimizer/v1beta/metrics:ingest")
	})

	it("does not include OTEL env vars when telemetryEnabled is false", () => {
		const env = claudeCodeEnv("my-key", undefined, { telemetryEnabled: false })
		expect(env.OTEL_LOGS_EXPORTER).toBeUndefined()
		expect(env.OTEL_METRICS_EXPORTER).toBeUndefined()
	})

	it("does not include OTEL env vars when options is omitted (default)", () => {
		const env = claudeCodeEnv("my-key")
		expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBeUndefined()
		expect(env.OTEL_LOGS_EXPORTER).toBeUndefined()
		expect(env.OTEL_METRICS_EXPORTER).toBeUndefined()
	})
})

describe("injectClaudeCodeEnv", () => {
	beforeEach(() => {
		// The writer reads the shell value; keep the developer's own env out of these tests.
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", undefined)
	})

	afterEach(() => {
		vi.unstubAllEnvs()
	})

	it("merges into an existing env block without removing unrelated keys", () => {
		const env: Record<string, unknown> = { FOO: "bar" }
		injectClaudeCodeEnv(env, "https://b", "k")
		expect(env.FOO).toBe("bar")
		expect(env.ANTHROPIC_BASE_URL).toBe("https://b")
		expect(env.ANTHROPIC_AUTH_TOKEN).toBe("k")
	})

	it("overwrites previously set ANTHROPIC_* values", () => {
		const env: Record<string, unknown> = { ANTHROPIC_API_KEY: "old", ANTHROPIC_AUTH_TOKEN: "old" }
		injectClaudeCodeEnv(env, "https://b", "new")
		expect(env.ANTHROPIC_API_KEY).toBe("")
		expect(env.ANTHROPIC_AUTH_TOKEN).toBe("new")
	})

	it("migrates legacy bearer tokens to the exact subscription variant and preserves unrelated config", () => {
		const env: Record<string, unknown> = {
			FOO: "bar",
			ANTHROPIC_API_KEY: "old-api-key",
			ANTHROPIC_AUTH_TOKEN: "legacy-token",
			ANTHROPIC_CUSTOM_HEADERS: "Old-Header: keep-me-unless-overwritten",
		}
		injectClaudeCodeEnv(env, "https://b", "new-key", { mode: "subscription" })
		expect(env).toEqual({
			FOO: "bar",
			ANTHROPIC_BASE_URL: "https://b",
			ANTHROPIC_API_KEY: "",
			ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: new-key",
			CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
		})
		expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN")
	})

	it("removes a stale Kimchi metering header when switching back without removing custom headers", () => {
		const env: Record<string, unknown> = { ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: old-key" }
		injectClaudeCodeEnv(env, "https://b", "new-key", { mode: "kimchi-key" })
		expect(env).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS")
		expect(env.ANTHROPIC_AUTH_TOKEN).toBe("new-key")

		const custom: Record<string, unknown> = { ANTHROPIC_CUSTOM_HEADERS: "X-Custom: keep" }
		injectClaudeCodeEnv(custom, "https://b", "new-key", { mode: "kimchi-key" })
		expect(custom.ANTHROPIC_CUSTOM_HEADERS).toBe("X-Custom: keep")
	})

	it("keeps a CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS value already in settings.json", () => {
		const env: Record<string, unknown> = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "0" }
		injectClaudeCodeEnv(env, "https://b", "k")
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("0")
	})

	it("keeps a JSON number or boolean CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS untouched", () => {
		const zero: Record<string, unknown> = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: 0 }
		injectClaudeCodeEnv(zero, "https://b", "k")
		expect(zero.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe(0)

		const off: Record<string, unknown> = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: false }
		injectClaudeCodeEnv(off, "https://b", "k")
		expect(off.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe(false)
	})

	it("keeps an empty CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, which Claude Code reads as not disabled", () => {
		const env: Record<string, unknown> = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "" }
		injectClaudeCodeEnv(env, "https://b", "k")
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("")
	})

	it("treats a null CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS in settings.json as unset", () => {
		const env: Record<string, unknown> = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: null }
		injectClaudeCodeEnv(env, "https://b", "k")
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("1")
	})

	it("sets CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS to 1 when neither settings.json nor the shell has it", () => {
		const env: Record<string, unknown> = {}
		injectClaudeCodeEnv(env, "https://b", "k")
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("1")
	})

	it("writes the shell CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS when settings.json does not have it", () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "0")
		const env: Record<string, unknown> = {}
		injectClaudeCodeEnv(env, "https://b", "k")
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("0")
	})

	it("replaces a settings.json CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS when the shell sets a different one", () => {
		// The "1" an earlier setup-tools wrote is replaced by CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=0 kimchi setup-tools.
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "0")
		const env: Record<string, unknown> = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1" }
		injectClaudeCodeEnv(env, "https://b", "k")
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("0")
	})

	it("keeps the settings.json JSON type when the shell sets the same value", () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "0")
		const env: Record<string, unknown> = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: 0 }
		injectClaudeCodeEnv(env, "https://b", "k")
		expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe(0)
	})

	it("adds OTEL env vars when telemetryEnabled is true", () => {
		const env: Record<string, unknown> = {}
		injectClaudeCodeEnv(env, "https://b", "k", { telemetryEnabled: true })
		expect(env.OTEL_LOGS_EXPORTER).toBe("otlp")
		expect(env.OTEL_METRICS_EXPORTER).toBe("otlp")
		expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe("Authorization=Bearer k")
	})

	it("does not add OTEL env vars when telemetryEnabled is false", () => {
		const env: Record<string, unknown> = {}
		injectClaudeCodeEnv(env, "https://b", "k", { telemetryEnabled: false })
		expect(env.OTEL_LOGS_EXPORTER).toBeUndefined()
		expect(env.OTEL_METRICS_EXPORTER).toBeUndefined()
	})

	it("overwrites previously set OTEL env vars when telemetryEnabled is true", () => {
		const env: Record<string, unknown> = {
			OTEL_LOGS_EXPORTER: "old-exporter",
			OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer old-key",
		}
		injectClaudeCodeEnv(env, "https://b", "k", { telemetryEnabled: true })
		expect(env.OTEL_LOGS_EXPORTER).toBe("otlp")
		expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe("Authorization=Bearer k")
		expect(env.OTEL_METRICS_EXPORTER).toBe("otlp")
	})

	it("removes matching OTEL endpoint/header vars when telemetryEnabled is false", () => {
		const env: Record<string, unknown> = {
			FOO: "bar",
			CLAUDE_CODE_ENABLE_TELEMETRY: "1",
			OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/logs:ingest",
			OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer k",
			OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/metrics:ingest",
			OTEL_EXPORTER_OTLP_METRICS_HEADERS: "Authorization=Bearer k",
		}
		injectClaudeCodeEnv(env, "https://b", "k", { telemetryEnabled: false })
		expect(env.FOO).toBe("bar")
		expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1")
		expect(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBeUndefined()
	})

	it("preserves custom OTEL endpoint/header vars when telemetryEnabled is false", () => {
		const env: Record<string, unknown> = {
			FOO: "bar",
			OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://my-otel.com/logs",
			OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer my-token",
			OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://my-otel.com/metrics",
			OTEL_EXPORTER_OTLP_METRICS_HEADERS: "X-Api-Key=abc",
		}
		injectClaudeCodeEnv(env, "https://b", "k", { telemetryEnabled: false })
		expect(env.FOO).toBe("bar")
		expect(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("https://my-otel.com/logs")
		expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe("Authorization=Bearer my-token")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe("https://my-otel.com/metrics")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe("X-Api-Key=abc")
	})

	it("removes Cast AI endpoint but keeps custom headers when telemetryEnabled is false", () => {
		const env: Record<string, unknown> = {
			OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/logs:ingest",
			OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Api-Key=custom",
			OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/metrics:ingest",
			OTEL_EXPORTER_OTLP_METRICS_HEADERS: "Authorization=Basic base64",
		}
		injectClaudeCodeEnv(env, "https://b", "k", { telemetryEnabled: false })
		expect(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe("X-Api-Key=custom")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe("Authorization=Basic base64")
	})

	it("removes a Cast AI endpoint from another region when telemetryEnabled is false", () => {
		const env: Record<string, unknown> = {
			OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://api.eu.cast.ai/ai-optimizer/v1beta/logs:ingest",
			OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer old-key",
			OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://api.eu.cast.ai/ai-optimizer/v1beta/metrics:ingest",
			OTEL_EXPORTER_OTLP_METRICS_HEADERS: "Authorization=Bearer old-key",
		}
		injectClaudeCodeEnv(env, "https://b", "k", { telemetryEnabled: false })
		expect(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBeUndefined()
	})

	it("preserves all non-endpoint OTEL vars when telemetryEnabled is false", () => {
		const env: Record<string, unknown> = {
			OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/logs:ingest",
			OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer old-key",
			OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
			OTEL_LOGS_EXPORTER: "otlp",
			OTEL_LOGS_EXPORT_INTERVAL: "15000",
			OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/metrics:ingest",
			OTEL_EXPORTER_OTLP_METRICS_HEADERS: "Authorization=Bearer old-key",
			OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "http/json",
			OTEL_METRICS_EXPORTER: "otlp",
			OTEL_METRIC_EXPORT_INTERVAL: "15000",
			OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "cumulative",
			OTEL_LOG_TOOL_DETAILS: "1",
		}
		injectClaudeCodeEnv(env, "https://b", "k", { telemetryEnabled: false })
		// The 4 Cast-AI-specific endpoint+header keys are removed
		expect(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBeUndefined()

		// The other 9 OTEL vars remain intact
		expect(env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL).toBe("http/json")
		expect(env.OTEL_LOGS_EXPORTER).toBe("otlp")
		expect(env.OTEL_LOGS_EXPORT_INTERVAL).toBe("15000")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL).toBe("http/json")
		expect(env.OTEL_METRICS_EXPORTER).toBe("otlp")
		expect(env.OTEL_METRIC_EXPORT_INTERVAL).toBe("15000")
		expect(env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE).toBe("cumulative")
		expect(env.OTEL_LOG_TOOL_DETAILS).toBe("1")
	})
})

describe("claude-code tool registration", () => {
	let scratchHome: string
	let prevHome: string | undefined

	beforeEach(async () => {
		scratchHome = mkdtempSync(join(tmpdir(), "kimchi-claude-test-"))
		prevHome = process.env.HOME
		process.env.HOME = scratchHome
		// write() reads the shell's betas value; keep the developer's shell out of it.
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", undefined)
		// Default: findBinary returns a valid path so existing tests pass
		const { findBinary } = await import("../integrations/detect.js")
		vi.mocked(findBinary).mockReturnValue(join(scratchHome, "bin", "claude"))
	})

	afterEach(() => {
		if (prevHome === undefined) delete process.env.HOME
		else process.env.HOME = prevHome
		rmSync(scratchHome, { recursive: true, force: true })
		vi.unstubAllEnvs()
	})

	it("registers itself with the integrations registry on import", () => {
		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		expect(tool?.binaryName).toBe("claude")
		expect(tool?.configPath).toBe("~/.claude/settings.json")
	})

	it("write() merges env into ~/.claude/settings.json without clobbering other keys", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(settings, JSON.stringify({ theme: "dark", env: { CUSTOM_FLAG: "yes" } }), "utf-8")

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await tool?.write("global", "test-key", TEST_MODELS)

		const written = JSON.parse(readFileSync(settings, "utf-8"))
		expect(written.theme).toBe("dark")
		expect(written.env.CUSTOM_FLAG).toBe("yes")
		expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe("test-key")
		expect(written.env.ANTHROPIC_API_KEY).toBe("")
		expect(written.env.ANTHROPIC_BASE_URL).toBe("https://llm.kimchi.dev/anthropic")
		expect(written.env.OTEL_LOGS_EXPORTER).toBeUndefined()
	})

	it("write() creates the directory and file when they don't exist yet", async () => {
		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await tool?.write("global", "fresh-key", TEST_MODELS)

		const settings = join(scratchHome, ".claude", "settings.json")
		const written = JSON.parse(readFileSync(settings, "utf-8"))
		expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe("fresh-key")
		expect(written.env.OTEL_LOGS_EXPORTER).toBeUndefined()
	})

	it("write() migrates legacy settings to subscription mode and is idempotent on repeated setup", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(
			settings,
			JSON.stringify({
				theme: "dark",
				env: { ANTHROPIC_AUTH_TOKEN: "legacy-token", ANTHROPIC_API_KEY: "legacy-key", CUSTOM_FLAG: "yes" },
			}),
		)

		await byId("claudecode")?.write("global", "first-key", TEST_MODELS, { mode: "subscription" })
		await byId("claudecode")?.write("global", "second-key", TEST_MODELS, { mode: "subscription" })

		const written = JSON.parse(readFileSync(settings, "utf-8"))
		expect(written.theme).toBe("dark")
		expect(written.env.CUSTOM_FLAG).toBe("yes")
		expect(written.env.ANTHROPIC_BASE_URL).toBe("https://llm.kimchi.dev/anthropic")
		expect(written.env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-API-Key: second-key")
		expect(written.env.ANTHROPIC_API_KEY).toBe("")
		expect(written.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN")
	})

	it("write() switches back to a Kimchi key and removes the stale subscription header", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(
			settings,
			JSON.stringify({ env: { ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: old-key", ANTHROPIC_API_KEY: "" } }),
		)

		await byId("claudecode")?.write("global", "new-key", TEST_MODELS, { mode: "kimchi-key" })

		const written = JSON.parse(readFileSync(settings, "utf-8"))
		expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe("new-key")
		expect(written.env).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS")
	})

	it("write() leaves legacy settings untouched when mode selection is cancelled", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "legacy-token" } }))
		writeFileSync(join(scratchHome, ".claude", ".credentials.json"), "opaque-secret")
		const previousTTY = process.stdin.isTTY
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true })
		vi.mocked(select).mockResolvedValueOnce({ kind: "cancel" })
		try {
			await expect(byId("claudecode")?.write("global", "new-key", TEST_MODELS)).rejects.toThrow(/cancelled/)
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: previousTTY })
		}
		expect(JSON.parse(readFileSync(settings, "utf-8")).env.ANTHROPIC_AUTH_TOKEN).toBe("legacy-token")
	})

	it("write() records a shell CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=0 in a fresh settings.json", async () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "0")
		await byId("claudecode")?.write("global", "k", TEST_MODELS)

		const written = JSON.parse(readFileSync(join(scratchHome, ".claude", "settings.json"), "utf-8"))
		expect(written.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("0")
	})

	it("write() includes OTEL env vars when telemetryEnabled is true", async () => {
		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await tool?.write("global", "key-123", TEST_MODELS, { telemetryEnabled: true })

		const settings = join(scratchHome, ".claude", "settings.json")
		const written = JSON.parse(readFileSync(settings, "utf-8"))
		expect(written.env.OTEL_LOGS_EXPORTER).toBe("otlp")
		expect(written.env.OTEL_METRICS_EXPORTER).toBe("otlp")
		expect(written.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe("Authorization=Bearer key-123")
	})

	it("write() does not include OTEL env vars when telemetryEnabled is false", async () => {
		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await tool?.write("global", "key-456", TEST_MODELS, { telemetryEnabled: false })

		const settings = join(scratchHome, ".claude", "settings.json")
		const written = JSON.parse(readFileSync(settings, "utf-8"))
		expect(written.env.OTEL_LOGS_EXPORTER).toBeUndefined()
		expect(written.env.OTEL_METRICS_EXPORTER).toBeUndefined()
	})

	it("write() removes matching Cast AI OTEL vars when telemetry is disabled after previously enabled", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(
			settings,
			JSON.stringify({
				env: {
					ANTHROPIC_AUTH_TOKEN: "old-key",
					CLAUDE_CODE_ENABLE_TELEMETRY: "1",
					OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/logs:ingest",
					OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer old-key",
					OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/metrics:ingest",
					OTEL_EXPORTER_OTLP_METRICS_HEADERS: "Authorization=Bearer old-key",
					CUSTOM_FLAG: "yes",
				},
			}),
			"utf-8",
		)

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await tool?.write("global", "new-key", TEST_MODELS, { telemetryEnabled: false })

		const written = JSON.parse(readFileSync(settings, "utf-8"))
		expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe("new-key")
		expect(written.env.CUSTOM_FLAG).toBe("yes")
		expect(written.env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1")
		expect(written.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBeUndefined()
		expect(written.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBeUndefined()
		expect(written.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBeUndefined()
		expect(written.env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBeUndefined()
	})

	it("write() only removes the 4 Cast-AI-specific OTEL vars after previously enabled", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(
			settings,
			JSON.stringify({
				env: {
					ANTHROPIC_AUTH_TOKEN: "old-key",
					CLAUDE_CODE_ENABLE_TELEMETRY: "1",
					OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/logs:ingest",
					OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer old-key",
					OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
					OTEL_LOGS_EXPORTER: "otlp",
					OTEL_LOGS_EXPORT_INTERVAL: "15000",
					OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://api.cast.ai/ai-optimizer/v1beta/metrics:ingest",
					OTEL_EXPORTER_OTLP_METRICS_HEADERS: "Authorization=Bearer old-key",
					OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "http/json",
					OTEL_METRICS_EXPORTER: "otlp",
					OTEL_METRIC_EXPORT_INTERVAL: "15000",
					OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "cumulative",
					OTEL_LOG_TOOL_DETAILS: "1",
					CUSTOM_FLAG: "yes",
				},
			}),
			"utf-8",
		)

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await tool?.write("global", "new-key", TEST_MODELS, { telemetryEnabled: false })

		const written = JSON.parse(readFileSync(settings, "utf-8"))
		// The 4 Cast-AI-specific keys should be gone
		expect(written.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBeUndefined()
		expect(written.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBeUndefined()
		expect(written.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBeUndefined()
		expect(written.env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBeUndefined()

		// Base key and custom flag preserved
		expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe("new-key")
		expect(written.env.CUSTOM_FLAG).toBe("yes")

		// All the other OTEL vars should still be present
		expect(written.env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1")
		expect(written.env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL).toBe("http/json")
		expect(written.env.OTEL_LOGS_EXPORTER).toBe("otlp")
		expect(written.env.OTEL_LOGS_EXPORT_INTERVAL).toBe("15000")
		expect(written.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL).toBe("http/json")
		expect(written.env.OTEL_METRICS_EXPORTER).toBe("otlp")
		expect(written.env.OTEL_METRIC_EXPORT_INTERVAL).toBe("15000")
		expect(written.env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE).toBe("cumulative")
		expect(written.env.OTEL_LOG_TOOL_DETAILS).toBe("1")
	})

	it("write() preserves custom OTEL vars when telemetry is disabled", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(
			settings,
			JSON.stringify({
				env: {
					ANTHROPIC_AUTH_TOKEN: "old-key",
					OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://my-otel.com/logs",
					OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Api-Key=custom",
					OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://my-otel.com/metrics",
					OTEL_EXPORTER_OTLP_METRICS_HEADERS: "Authorization=Bearer my-token",
					CUSTOM_FLAG: "yes",
				},
			}),
			"utf-8",
		)

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await tool?.write("global", "new-key", TEST_MODELS, { telemetryEnabled: false })

		const written = JSON.parse(readFileSync(settings, "utf-8"))
		expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe("new-key")
		expect(written.env.CUSTOM_FLAG).toBe("yes")
		expect(written.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("https://my-otel.com/logs")
		expect(written.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe("X-Api-Key=custom")
		expect(written.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe("https://my-otel.com/metrics")
		expect(written.env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe("Authorization=Bearer my-token")
	})

	it("write() rejects an empty API key", async () => {
		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await expect(tool?.write("global", "", TEST_MODELS)).rejects.toThrow(/API key/)
	})

	it("write() rejects when claude binary is not found", async () => {
		const { findBinary } = await import("../integrations/detect.js")
		vi.mocked(findBinary).mockReturnValue(undefined)

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await expect(tool?.write("global", "test-key", TEST_MODELS)).rejects.toThrow(
			/Claude Code is not installed or not on PATH/,
		)
	})

	it("write() rejects when the written file has a malformed env (not an object)", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		// Pre-write a valid file so the initial read succeeds
		writeFileSync(settings, JSON.stringify({ env: {} }), "utf-8")

		const { readJson } = await import("../config/json.js")
		// First read returns valid env; re-read (post-write validation) returns array for env
		vi.mocked(readJson).mockReturnValueOnce({ env: {} }).mockReturnValueOnce({ env: [] })

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await expect(tool?.write("global", "test-key", TEST_MODELS)).rejects.toThrow(/Claude Code config validation failed/)
	})

	it("write() rejects when subscription migration leaves ANTHROPIC_AUTH_TOKEN after write", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(settings, JSON.stringify({ env: {} }), "utf-8")

		const { readJson } = await import("../config/json.js")
		vi.mocked(readJson)
			.mockReturnValueOnce({ env: {} })
			.mockReturnValueOnce({ env: { ANTHROPIC_AUTH_TOKEN: "legacy", ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: k" } })

		await expect(byId("claudecode")?.write("global", "k", TEST_MODELS, { mode: "subscription" })).rejects.toThrow(
			/ANTHROPIC_AUTH_TOKEN must be removed/,
		)
	})

	it("write() rejects when the subscription header is wrong after write", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(settings, JSON.stringify({ env: {} }), "utf-8")

		const { readJson } = await import("../config/json.js")
		vi.mocked(readJson)
			.mockReturnValueOnce({ env: {} })
			.mockReturnValueOnce({ env: { ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: wrong" } })

		await expect(byId("claudecode")?.write("global", "k", TEST_MODELS, { mode: "subscription" })).rejects.toThrow(
			/ANTHROPIC_CUSTOM_HEADERS must contain the Kimchi X-API-Key/,
		)
	})

	it("write() rejects when ANTHROPIC_AUTH_TOKEN is missing after write", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(settings, JSON.stringify({ env: {} }), "utf-8")

		const { readJson } = await import("../config/json.js")
		// First read returns empty env; re-read (post-write) returns valid env without AUTH_TOKEN
		vi.mocked(readJson)
			.mockReturnValueOnce({ env: {} })
			.mockReturnValueOnce({ env: { ANTHROPIC_BASE_URL: "https://llm.kimchi.dev/anthropic" } })

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await expect(tool?.write("global", "test-key", TEST_MODELS)).rejects.toThrow(
			/ANTHROPIC_AUTH_TOKEN must be a non-empty string/,
		)
	})

	it("write() rejects when ANTHROPIC_BASE_URL is missing after write", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(settings, JSON.stringify({ env: {} }), "utf-8")

		const { readJson } = await import("../config/json.js")
		// First read returns empty env; re-read (post-write) returns valid env without BASE_URL
		vi.mocked(readJson)
			.mockReturnValueOnce({ env: {} })
			.mockReturnValueOnce({ env: { ANTHROPIC_AUTH_TOKEN: "test-key" } })

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await expect(tool?.write("global", "test-key", TEST_MODELS)).rejects.toThrow(
			/ANTHROPIC_BASE_URL must be a non-empty string/,
		)
	})

	it("write() rejects when ANTHROPIC_API_KEY is not empty after write", async () => {
		const settings = join(scratchHome, ".claude", "settings.json")
		mkdirSync(join(scratchHome, ".claude"), { recursive: true })
		writeFileSync(settings, JSON.stringify({ env: {} }), "utf-8")

		const { readJson } = await import("../config/json.js")
		// First read returns empty env; re-read (post-write) returns env with non-empty API_KEY
		vi.mocked(readJson)
			.mockReturnValueOnce({ env: {} })
			.mockReturnValueOnce({
				env: {
					ANTHROPIC_AUTH_TOKEN: "test-key",
					ANTHROPIC_BASE_URL: "https://llm.kimchi.dev/anthropic",
					ANTHROPIC_API_KEY: "should-be-empty",
				},
			})

		const tool = byId("claudecode")
		expect(tool).toBeDefined()
		await expect(tool?.write("global", "test-key", TEST_MODELS)).rejects.toThrow(
			/ANTHROPIC_API_KEY must be an empty string/,
		)
	})
})
