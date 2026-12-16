import {
	accessSync,
	constants,
	copyFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BINARY_PATH, getAgentDir, getModelServerUrl, runBinary } from "./harness.js"

describe("binary smoke tests", () => {
	it("binary exists and is executable", () => {
		accessSync(BINARY_PATH, constants.X_OK)
	})

	it("--version exits cleanly", () => {
		const result = runBinary({
			args: ["--version"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
		})
		expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
	})

	it("--help exits cleanly", () => {
		const result = runBinary({
			args: ["--help"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
		})
		expect(result.stdout).toContain("Usage")
	})

	it("prints help and version without renewing an expired SSO credential", () => {
		const stageDir = mkdtempSync(join(getAgentDir(), "help-version-"))
		const endpoint = getModelServerUrl()
		try {
			writeFileSync(
				join(stageDir, "auth.json"),
				JSON.stringify({
					"kimchi-dev": {
						type: "oauth",
						access: "expired-smoke-bearer",
						refresh: "smoke-refresh",
						expires: 1,
						tokenUrl: `${endpoint}/oauth/token`,
						clientId: "smoke-client",
						orgId: "smoke-org",
						region: "us",
						useIdToken: false,
					},
				}),
				{ mode: 0o600 },
			)
			for (const [flag, output] of [
				["--help", /Usage/],
				["--version", /^\d+\.\d+\.\d+/],
				["version", /^kimchi (?:dev|\d+\.\d+\.\d+)/],
			] as const) {
				const result = runBinary({
					args: [flag],
					extraEnv: {
						KIMCHI_CODING_AGENT_DIR: stageDir,
						KIMCHI_REMOTE_ENDPOINT: endpoint,
						KIMCHI_DEBUG_AUTH: "1",
						KIMCHI_TELEMETRY_ENABLED: "false",
					},
				})
				expect(result.stdout.trim()).toMatch(output)
				expect(result.stdout + result.stderr).not.toContain("kimchi.oauth.refresh")
			}
		} finally {
			rmSync(stageDir, { recursive: true, force: true })
		}
	})

	it("--help shows kimchi subcommands and harness flags (no pi internals)", () => {
		const result = runBinary({
			args: ["--help"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
		})
		// Subcommand catalogue
		expect(result.stdout).toContain("Subcommands:")
		expect(result.stdout).toContain("kimchi setup")
		expect(result.stdout).toContain("kimchi claude")
		expect(result.stdout).toContain("kimchi opencode")
		expect(result.stdout).toContain("kimchi cursor")
		expect(result.stdout).toContain("kimchi openclaw")
		expect(result.stdout).toContain("kimchi gsd2")
		// Curated harness flags forwarded to pi
		expect(result.stdout).toContain("--provider")
		expect(result.stdout).toContain("--mode")
		expect(result.stdout).toContain("--continue")
		expect(result.stdout).toContain("--resume, -r [id]")
		expect(result.stdout).toContain("--enable-experimental-features")
		// Env var details are delegated to `kimchi env` — help only points there.
		expect(result.stdout).toContain("kimchi env")
		expect(result.stdout).not.toContain("KIMCHI_API_KEY")
		// Pi-internal extension management commands and provider-specific env
		// vars must not leak into kimchi's help screen.
		expect(result.stdout).not.toContain("install <source>")
		expect(result.stdout).not.toContain("ANTHROPIC_API_KEY")
		expect(result.stdout).not.toContain("OPENAI_API_KEY")
	})

	it("env subcommand lists vars and never prints their values", () => {
		// Credentials built at runtime — a static userinfo-shaped fixture gets
		// rewritten by secret-scanning tooling, making the assertions vacuous.
		const proxyUrl = `http://${["smoke-user", "smoke-pass"].join(":")}${String.fromCharCode(64)}proxy.internal:8080`
		const result = runBinary({
			args: ["env", "--values"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy", KIMCHI_PROXY: proxyUrl },
		})
		expect(result.status).toBe(0)
		expect(result.stdout).toContain("KIMCHI_API_KEY")
		// No value content may ever be printed — only set/not-set markers.
		for (const leaked of ["smoke-test-dummy", "smoke-user", "smoke-pass", "proxy.internal"]) {
			expect(result.stdout, `must not print any part of a value: ${leaked}`).not.toContain(leaked)
		}
		expect(result.stdout).toMatch(/^\s+set$/m)
		// Piped (non-TTY) output must be free of escape codes.
		expect(result.stdout).not.toContain("\u001b[")
	})

	it("env subcommand omits set/not-set markers unless --values is passed", () => {
		const result = runBinary({
			args: ["env"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
		})
		expect(result.status).toBe(0)
		expect(result.stdout).toContain("KIMCHI_API_KEY")
		// No value lines without --values — not even the anonymous marker.
		expect(result.stdout).not.toContain("smoke-test-dummy")
		expect(result.stdout).not.toMatch(/^\s+set$/m)
		expect(result.stdout).not.toContain("(not set)")
	})

	it("version subcommand prints version + platform without launching the harness", () => {
		const result = runBinary({
			args: ["version"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
		})
		expect(result.stdout).toMatch(/^kimchi (?:dev|\d+\.\d+\.\d+)/)
		expect(result.stdout).toContain("platform:")
	})

	it.each(["--ferment-oneshot", "--init-git"])("rejects retired flag %s with Unknown option", (flag) => {
		const result = runBinary({
			args: [flag],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
			throwOnError: false,
		})
		const output = result.stdout + result.stderr

		expect(result.status).toBe(1)
		expect(output).toContain(`Unknown option: ${flag}`)
	})

	it("unknown arg falls through to the harness (pi prints the unrecognised-flag warning)", () => {
		// Pi treats unknown flags as extension flags and surfaces a diagnostic.
		// We just need to assert the dispatcher didn't intercept — the easiest
		// signal is that the harness session attempts to run (stderr contains
		// pi's startup diagnostics, not our "not implemented" stub message).
		const result = runBinary({
			args: ["--definitely-not-a-real-flag=value"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
			throwOnError: false,
			timeoutMs: 5_000,
		})
		expect(result.stdout + result.stderr).not.toContain("not implemented yet on this branch")
	})

	it("-r with an id is treated as a session selector", () => {
		const missingSessionId = "019f1780-8034-7435-85aa-3e86037676ee"
		const result = runBinary({
			args: ["-r", missingSessionId],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
			throwOnError: false,
			timeoutMs: 5_000,
		})
		expect(result.status).not.toBe(0)
		expect(result.stdout + result.stderr).toContain(`No session found matching '${missingSessionId}'`)
	})

	it("prompt templates are embedded in binary (no extension errors on startup)", { timeout: 35_000 }, () => {
		const result = runBinary({
			args: ["-p", "hello"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
			throwOnError: false,
			timeoutMs: 25_000,
		})
		// The orchestration extension fires "input" and "before_agent_start" events, triggering template loading. If templates are missing from the compiled binary, the extension runner reports ENOENT via "Extension error" on stderr.
		expect(result.stderr).not.toContain("Extension error")
	})

	it("does not persist prompt text when auto-captioning fails", () => {
		// upstream pi startup + dummy-provider retry takes ~7s; keep well above vitest's 5s default.
		const before = new Set(listSessionFiles())
		const prompt = "Explore 3 random files"
		runBinary({
			args: ["--debug-prompts", "-p", prompt],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
			throwOnError: false,
			timeoutMs: 30_000,
		})

		const newEntries = listSessionFiles()
			.filter((file) => !before.has(file))
			.flatMap(readSessionEntries)

		expect(newEntries).not.toContainEqual(expect.objectContaining({ type: "session_info", name: prompt }))
	}, 35_000)

	describe("runtime config autoloading", () => {
		let workDir: string

		beforeEach(() => {
			workDir = mkdtempSync(join(tmpdir(), "kimchi-smoke-runtime-config-"))
		})

		afterEach(() => {
			rmSync(workDir, { recursive: true, force: true })
		})

		it("does not load .env from the working directory", () => {
			writeFileSync(join(workDir, ".env"), "KIMCHI_TELEMETRY_ENABLED=0\n", "utf-8")

			const result = runBinary({ args: ["config", "telemetry"], cwd: workDir })

			expect(result.stdout.trim()).toBe("Telemetry: enabled (from config)")
		})

		it("does not load bunfig.toml from the working directory", () => {
			writeFileSync(join(workDir, "bunfig.toml"), 'preload = ["./disable-telemetry.js"]\n', "utf-8")
			writeFileSync(join(workDir, "disable-telemetry.js"), 'process.env.KIMCHI_TELEMETRY_ENABLED = "0"\n', "utf-8")

			const result = runBinary({ args: ["config", "telemetry"], cwd: workDir })

			expect(result.stdout.trim()).toBe("Telemetry: enabled (from config)")
		})
	})

	describe("agent dir", () => {
		let stageDir: string

		beforeEach(() => {
			stageDir = mkdtempSync(join(tmpdir(), "kimchi-smoke-agent-dir-"))
		})

		afterEach(() => {
			rmSync(stageDir, { recursive: true, force: true })
		})

		const readResources = (dir: string) =>
			existsSync(join(dir, "settings.json"))
				? JSON.parse(readFileSync(join(dir, "settings.json"), "utf-8")).resources
				: undefined

		it("keeps an inherited KIMCHI_CODING_AGENT_DIR for Kimchi and Pi, expanding ~", { timeout: 35_000 }, () => {
			// The stage dir sits under the temp HOME so `~/` can name it.
			const home = resolve(getAgentDir(), "..", "..", "..")
			const stageName = `stage-agent-${process.pid}`
			const stage = join(home, stageName)
			const homeSessionsBefore = new Set(listSessionFiles())
			try {
				runBinary({
					args: ["-p", "hello"],
					extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy", KIMCHI_CODING_AGENT_DIR: `~/${stageName}` },
					timeoutMs: 30_000,
				})

				// cli.ts writes keybindings.json and Pi writes the session where entry.ts pointed them.
				expect(existsSync(join(stage, "keybindings.json"))).toBe(true)
				expect(listSessionFiles(join(stage, "sessions")).length).toBeGreaterThan(0)
				expect(listSessionFiles().filter((file) => !homeSessionsBefore.has(file))).toEqual([])
			} finally {
				rmSync(stage, { recursive: true, force: true })
			}
		})

		it("keeps an API key stored only in the agent dir's auth.json", { timeout: 35_000 }, () => {
			const stored = { "kimchi-dev": { type: "api_key", key: "smoke-stored-key" } }
			writeFileSync(join(stageDir, "auth.json"), JSON.stringify(stored))

			runBinary({
				args: ["-p", "hello"],
				extraEnv: { KIMCHI_CODING_AGENT_DIR: stageDir, KIMCHI_BASE_URL: getModelServerUrl() },
				timeoutMs: 30_000,
			})

			expect(JSON.parse(readFileSync(join(stageDir, "auth.json"), "utf-8"))["kimchi-dev"]).toEqual(stored["kimchi-dev"])
		})

		it("recomputes a derived dir inherited from another HOME", () => {
			runBinary({
				args: ["resources", "disable", "tools.web_fetch"],
				extraEnv: { KIMCHI_CODING_AGENT_DIR: stageDir, KIMCHI_CODING_AGENT_DIR_DERIVED: stageDir },
			})
			try {
				expect(readResources(stageDir)).toBeUndefined()
				expect(readResources(getAgentDir())?.["tools.web_fetch"]).toBe(false)
			} finally {
				runBinary({ args: ["resources", "reset", "tools.web_fetch"] })
			}
		})
	})

	describe("--export", () => {
		const fixtureSrc = resolve("tests/smoke/fixtures/session.jsonl")
		let workDir: string

		beforeEach(() => {
			workDir = mkdtempSync(join(tmpdir(), "kimchi-smoke-export-"))
		})

		afterEach(() => {
			rmSync(workDir, { recursive: true, force: true })
		})

		it("exports a session to HTML using staged template assets", () => {
			// Copy the fixture into a scratch dir — the binary rewrites the jsonl on load to populate IDs, which would mutate the checked-in file.
			const sessionPath = join(workDir, "session.jsonl")
			copyFileSync(fixtureSrc, sessionPath)
			const outPath = join(workDir, "session.html")
			const result = runBinary({
				args: ["--export", sessionPath, outPath],
				extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy" },
			})
			expect(result.stdout).toContain(outPath)
			// Output must load the template + vendor bundle (marked + highlight ≈ 200KB), so 10KB is a safe regression floor.
			expect(statSync(outPath).size).toBeGreaterThan(10_000)
			const html = readFileSync(outPath, "utf-8")
			expect(html).toContain("window.__KIMCHI_VERSION")
			expect(html).toContain('class="info-label">Version:')
		})
	})

	it("bundled themes sync even when PI_PACKAGE_DIR is inherited from a source checkout", { timeout: 35_000 }, () => {
		// A nested kimchi session exports its own PI_PACKAGE_DIR; when that dir is a
		// source checkout (themes/ instead of the packaged theme/) startup must
		// recover to the binary-adjacent share dir instead of emitting
		// "bundled theme <name> not found" warnings and running unthemed.
		const result = runBinary({
			args: ["-p", "hello"],
			extraEnv: { KIMCHI_API_KEY: "smoke-test-dummy", PI_PACKAGE_DIR: resolve(".") },
			throwOnError: false,
			timeoutMs: 25_000,
		})
		expect(result.stderr).not.toContain("bundled theme")
	})

	it.skipIf(!process.env.KIMCHI_API_KEY)("sends a request to a model via -p flag", { retry: 2 }, () => {
		const result = runBinary({
			args: ["--debug-prompts", "-p", "respond with only the word hello"],
			extraEnv: { KIMCHI_API_KEY: process.env.KIMCHI_API_KEY as string },
		})
		expect(result.stdout.trim()).not.toBe("")
	})
})

function listSessionFiles(dir = join(getAgentDir(), "sessions")): string[] {
	if (!existsSync(dir)) return []

	const files: string[] = []
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name)
		if (entry.isDirectory()) {
			files.push(...listSessionFiles(path))
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			files.push(path)
		}
	}
	return files
}

function readSessionEntries(file: string): Array<Record<string, unknown>> {
	return readFileSync(file, "utf-8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
}
