import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const legacySettings = {
	model: "claude-sonnet",
	env: {
		CUSTOM_FLAG: "preserved",
		ANTHROPIC_AUTH_TOKEN: "legacy-settings-token",
		ANTHROPIC_API_KEY: "legacy-api-key",
		CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "0",
	},
}

function seedClaudeLogin(homeDir: string, workDir: string, extraEnv: Record<string, string> = {}) {
	const claudeDir = join(homeDir, ".claude")
	const binDir = join(homeDir, "bin")
	mkdirSync(claudeDir, { recursive: true })
	mkdirSync(binDir, { recursive: true })
	writeFileSync(join(claudeDir, "settings.json"), JSON.stringify(legacySettings, null, 2))
	// Detection treats this as an opaque marker and never parses its contents.
	writeFileSync(join(claudeDir, ".credentials.json"), "opaque-oauth-credentials")
	const recordPath = join(workDir, "claude-invocation.json")
	const fakeClaude = join(binDir, "claude")
	const fakeClaudeScript = join(binDir, "fake-claude.cjs")
	writeFileSync(fakeClaude, `#!/bin/sh\nexec /usr/bin/env node '${fakeClaudeScript}' "$@"\n`)
	writeFileSync(
		fakeClaudeScript,
		`const fs = require("node:fs")
const path = require("node:path")
void (async () => {
  const args = process.argv.slice(2)
  const disk = JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".claude", "settings.json"), "utf8"))
  const settingsIndex = args.indexOf("--settings")
  const overrides = settingsIndex >= 0 ? JSON.parse(fs.readFileSync(args[settingsIndex + 1], "utf8")) : {}
  const env = { ...process.env, ...(disk.env || {}), ...(overrides.env || {}) }
  const headers = { "content-type": "application/json" }
  if (env.ANTHROPIC_CUSTOM_HEADERS) {
    const separator = env.ANTHROPIC_CUSTOM_HEADERS.indexOf(":")
    headers[env.ANTHROPIC_CUSTOM_HEADERS.slice(0, separator).toLowerCase()] = env.ANTHROPIC_CUSTOM_HEADERS.slice(separator + 1).trim()
  }
  if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = "Bearer " + env.ANTHROPIC_AUTH_TOKEN
  fs.writeFileSync(process.env.CLAUDE_RECORD_PATH, JSON.stringify({
    args,
    settingsPath: settingsIndex >= 0 ? args[settingsIndex + 1] : undefined,
    settingsMode: settingsIndex >= 0 ? fs.statSync(args[settingsIndex + 1]).mode & 0o777 : undefined,
    effective: {
      baseUrl: env.ANTHROPIC_BASE_URL,
      apiKey: env.ANTHROPIC_API_KEY,
      authToken: env.ANTHROPIC_AUTH_TOKEN,
      customHeaders: env.ANTHROPIC_CUSTOM_HEADERS,
    disableExperimentalBetas: env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS,
    },
  }))
  await fetch(env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers, body: "{}" }).catch(() => undefined)
})()
`,
	)
	chmodSync(fakeClaude, 0o755)
	return {
		env: {
			PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
			CLAUDE_RECORD_PATH: recordPath,
			KIMCHI_TELEMETRY_ENABLED: "0",
			...extraEnv,
		},
		data: { recordPath },
	}
}

test("setup-tools migrates legacy settings to a metered Claude subscription", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "claude-subscription-setup",
			initialModel: false,
			extraArgs: ["setup-tools"],
			startupText: "Which tools should be configured?",
			responses: [],
			seedHome: (homeDir, workDir) => seedClaudeLogin(homeDir, workDir),
		},
		async (fixture, trace) => {
			terminal.submit("")
			await waitForText(terminal, "How should Claude Code authenticate?")
			trace.step("detected Claude login and offered both authentication modes")
			terminal.keyDown()
			terminal.submit("")
			await waitForText(terminal, "Apply these changes to Claude Code environment variables?")
			terminal.submit("")
			await waitForText(terminal, "Claude subscription enabled")
			await waitForText(terminal, "Done.")

			const settings = JSON.parse(readFileSync(join(fixture.homeDir, ".claude", "settings.json"), "utf-8"))
			expect(settings.model).toBe("claude-sonnet")
			expect(settings.env.CUSTOM_FLAG).toBe("preserved")
			expect(settings.env.ANTHROPIC_BASE_URL).toBe("https://llm.kimchi.dev/anthropic")
			expect(settings.env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-API-Key: fake")
			expect(settings.env.ANTHROPIC_API_KEY).toBe("")
			expect(settings.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN")
			trace.step("subscription settings persisted and legacy bearer token removed")
		},
	)
})

test("kimchi claude keeps subscription selection runtime-only and meters the request with X-API-Key", async ({
	terminal,
}) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "claude-subscription-launch",
			initialModel: false,
			extraArgs: ["claude", "--model", "claude-sonnet", "/resume"],
			startupText: "How should Claude Code authenticate?",
			exitMarker: "CLAUDE_LAUNCH_DONE",
			responses: [],
			seedHome: (homeDir, workDir, fakeBaseUrl) =>
				seedClaudeLogin(homeDir, workDir, {
					ANTHROPIC_AUTH_TOKEN: "legacy-process-token",
					KIMCHI_BASE_URL: fakeBaseUrl,
				}),
		},
		async (fixture, trace) => {
			const settingsPath = join(fixture.homeDir, ".claude", "settings.json")
			const before = readFileSync(settingsPath, "utf-8")
			terminal.keyDown()
			await waitForText(terminal, /○ Run on your Kimchi key[\s\S]*● Keep your Claude subscription/)
			terminal.submit("")
			await waitForText(terminal, /^CLAUDE_LAUNCH_DONE$/m)

			const { recordPath } = fixture.seedResult as { recordPath: string }
			const invocation = JSON.parse(readFileSync(recordPath, "utf-8"))
			expect(invocation.args.slice(2)).toEqual(["--model", "claude-sonnet", "/resume"])
			expect(invocation.args.join(" ")).not.toContain("fake")
			expect(invocation.settingsMode).toBe(0o600)
			expect(existsSync(invocation.settingsPath)).toBe(false)
			expect(invocation.effective.authToken).toBe("")
			expect(invocation.effective.apiKey).toBe("")
			expect(invocation.effective.customHeaders).toBe("X-API-Key: fake")
			expect(invocation.effective.disableExperimentalBetas).toBe("0")
			const request = fixture.fake.requests.find((candidate) => candidate.url === "/anthropic/v1/messages")
			expect(request).toBeDefined()
			expect(request?.headers["x-api-key"]).toBe("fake")
			expect(request?.headers.authorization).toBeUndefined()
			expect(readFileSync(settingsPath, "utf-8")).toBe(before)
			trace.step("arguments forwarded, local Anthropic request metered, and legacy settings left untouched")
		},
	)
})
