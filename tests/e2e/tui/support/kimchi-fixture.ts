import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { hasTrustRequiringProjectResources } from "@earendil-works/pi-coding-agent"
import { Shell } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { fullText, STARTUP_TIMEOUT_MS, STREAM_TIMEOUT_MS, viewText, waitForText } from "./assertions.js"
import { type StartFakeOllamaServerOptions, startFakeOllamaServer } from "./fake-ollama-server.js"
import {
	DEFAULT_MODEL,
	type FakeModel,
	type FakeOpenAiServer,
	type FakeOrgPolicy,
	type FakeResponseScript,
	type RecordedRequest,
	resolveModels,
	startFakeOpenAiServer,
} from "./fake-openai-server.js"
import { createMcpFixture, type McpFixture, type McpFixtureOptions } from "./mcp-fixture.js"

/** Shared terminal geometry/shell for every TUI e2e test. */
export const TUI_TEST_CONFIG = { shell: Shell.Bash, rows: 40, columns: 120 } as const

/** Prompt shown once the TUI is ready for input. */
export const PROMPT_READY = "ask anything or type / for commands"
export const PROMPT_PREFIX = "❯ "

// Env from run-tui-e2e.js, else derive from file location (stable regardless of cwd).
export const REPO_ROOT = process.env.KIMCHI_REPO_ROOT
	? resolve(process.env.KIMCHI_REPO_ROOT)
	: fileURLToPath(new URL("../../../../", import.meta.url))
const TUI_ARTIFACT_RUN_ID = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`
/** `--debug` (run-tui-e2e.js) writes a readable artifact for every run, not just failures. */
const DEBUG_ARTIFACTS = process.env.KIMCHI_TUI_E2E_DEBUG === "1"

/** Provider key written into models.json and passed to the kimchi CLI; the two must agree. */
export const FAKE_PROVIDER = "fake"

export const BINARY_PATH = resolve(REPO_ROOT, "dist/bin/kimchi")
export const PACKAGE_DIR = resolve(REPO_ROOT, "dist/share/kimchi")
/** Directory name a `seedHome` hook must use for a private copy of the binary
 *  (see SeedHomeResult.binaryPath), so teardown recognises it as ours. */
export const THROWAWAY_INSTALL_DIR = "kimchi-e2e-install"

/** Absolute path of the harness settings.json inside a fixture's isolated HOME. */
export function harnessSettingsPath(homeDir: string): string {
	return join(homeDir, ".config", "kimchi", "harness", "settings.json")
}

/** The fixture's isolated harness settings.json, parsed. */
export function readHarnessSettings(homeDir: string): Record<string, unknown> {
	return JSON.parse(readFileSync(harnessSettingsPath(homeDir), "utf-8")) as Record<string, unknown>
}

/** Merge `patch` into the fixture's isolated harness settings.json. Call from
 *  `seedHome`, after the fixture has seeded its settings file. */
function patchHarnessSettings(
	homeDir: string,
	caller: string,
	patch: (settings: Record<string, unknown>) => Record<string, unknown>,
): void {
	const settingsPath = harnessSettingsPath(homeDir)
	let settings: Record<string, unknown>
	try {
		settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>
	} catch (error) {
		throw new Error(
			`${caller}: unable to read ${settingsPath} — call from seedHome; the fixture writes valid harness settings.json before seedHome runs`,
			{ cause: error },
		)
	}
	writeFileSync(settingsPath, JSON.stringify(patch(settings), null, "\t"))
}

/** Make the fixture an install upgrading from a Kimchi before the auto
 *  default: drop the permission-mode migration marker the fixture seeds. Call
 *  after the fixture exists (or from seedHome). */
export function markAsUpgradedInstall(homeDir: string): void {
	const { permissionModeMigration: _marker, ...rest } = readHarnessSettings(homeDir)
	writeFileSync(harnessSettingsPath(homeDir), JSON.stringify(rest, null, "\t"), "utf-8")
}

/** Set how completed work folds in the fixture's isolated harness settings.json. */
export function setCollapseWorkMode(homeDir: string, mode: "all" | "tools" | "off"): void {
	patchHarnessSettings(homeDir, "setCollapseWorkMode", (settings) => ({ ...settings, collapseWork: mode }))
}

/** Replace the `compaction` settings in the fixture's isolated harness settings.json. */
export function setCompaction(
	homeDir: string,
	compaction: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number },
): void {
	patchHarnessSettings(homeDir, "setCompaction", (settings) => ({ ...settings, compaction }))
}

/** Turn the quiet-work view (resource `extensions.quiet-work`) on or off. */
export function setQuietWork(homeDir: string, enabled: boolean): void {
	patchHarnessSettings(homeDir, "setQuietWork", (settings) => {
		const resources = typeof settings.resources === "object" && settings.resources !== null ? settings.resources : {}
		return { ...settings, resources: { ...resources, "extensions.quiet-work": enabled } }
	})
}

/** Pin status line elements in the fixture's isolated harness settings.json.
 *  Opt-in segments (lsp/dap) are hidden by default, so a test asserting their
 *  footer text must pin the segment here or it never renders. Call from
 *  `seedHome` — the fixture writes settings.json (it owns the statusLine.pinned
 *  schema seeded here) before seedHome runs; calling earlier fails loudly
 *  instead of with an opaque ENOENT. */
export function pinStatusLineElements(homeDir: string, ...ids: string[]): void {
	const settingsPath = harnessSettingsPath(homeDir)
	if (!existsSync(settingsPath)) {
		throw new Error(
			`pinStatusLineElements: ${settingsPath} not found — call from seedHome; the fixture writes harness settings.json before seedHome runs`,
		)
	}
	const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>
	const statusLine = (settings.statusLine ?? {}) as Record<string, unknown>
	const pinned = Array.isArray(statusLine.pinned) ? (statusLine.pinned as string[]) : []
	statusLine.pinned = [...new Set([...pinned, ...ids])]
	settings.statusLine = statusLine
	writeFileSync(settingsPath, JSON.stringify(settings, null, "\t"))
}

// Per-launch pidfile so teardown can kill a kimchi that ignored Ctrl-C/SIGINT
// (e.g. a process stuck in a synchronous loop, where signal handlers starve).
const launchedPidFiles = new WeakMap<Terminal, string>()
let launchCounter = 0
const INITIAL_SURVEY_ID = "019e87cc-5033-0000-d9bd-5e6501640b6e"

/** Read the PID recorded by the launch wrapper for this terminal's current Kimchi process. */
export function readLaunchedKimchiPid(terminal: Terminal): number {
	const pidFile = launchedPidFiles.get(terminal)
	if (!pidFile) throw new Error("No Kimchi launch has been recorded for this terminal")
	const rawPid = readFileSync(pidFile, "utf8")
	const pid = Number.parseInt(rawPid, 10)
	if (!Number.isInteger(pid) || pid <= 0)
		throw new Error(`Invalid launched Kimchi pid in ${pidFile}: ${JSON.stringify(rawPid)}`)
	return pid
}

export interface KimchiFixture {
	homeDir: string
	workDir: string
	agentDir: string
	fake: FakeOpenAiServer
	ollama?: { baseUrl: string; requests: RecordedRequest[] }
	/** Repository-owned MCP server configured for this session, when requested. */
	mcp?: McpFixture
	/** Value returned by the `seedHome` option, if used; else undefined. */
	seedResult?: unknown
	/** Env vars returned by `seedHome`, merged into the launched process env. */
	seedEnv: Record<string, string>
	/** Binary returned by `seedHome`, launched instead of BINARY_PATH. */
	binaryPath?: string
	/** The test's trustWorkDir option — consulted by launchKimchi (see CreateKimchiFixtureOptions). */
	trustWorkDir?: boolean
	providerId: string
	initialModel: string | false
	stop(): Promise<void>
}

export interface McpKimchiFixture extends KimchiFixture {
	mcp: McpFixture
}

export interface LaunchKimchiOptions {
	/** Resets the terminal and prints this marker after Kimchi exits, so a test can safely relaunch in the same PTY. */
	exitMarker?: string
	/** Keep pre-exit output when testing crash diagnostics. Defaults to clearing for clean relaunches. */
	clearOnExit?: boolean
}

export interface TuiScenarioTrace {
	step(label: string): void
}

interface TuiStepSnapshot {
	label: string
	at: string
	view: string
}

/** Result a `seedHome` hook may return to influence the launched process. */
export interface SeedHomeResult {
	/** Merged into the launched process env (alongside HOME, etc.). */
	env?: Record<string, string>
	/** Exposed on the fixture as `seedResult` for the test body to read. */
	data?: unknown
	/** Launch this binary instead of BINARY_PATH. Must live under a
	 *  THROWAWAY_INSTALL_DIR directory. */
	binaryPath?: string
}

export interface CreateKimchiFixtureOptions {
	account?: Parameters<typeof startFakeOpenAiServer>[0]["account"]
	billingRows?: Parameters<typeof startFakeOpenAiServer>[0]["billingRows"]
	rejectedApiKeys?: string[]
	models?: FakeModel[]
	responses: FakeResponseScript[]
	/** Deterministic local embeddings for memory metadata-edit workflows. */
	enableMemoryEmbeddings?: boolean
	/** Hold the embedding request whose body contains this text, for in-flight UI assertions. */
	memoryEmbeddingHold?: { inputIncludes: string; until: Promise<unknown> }
	/** Provider id written to models.json and used for the initial CLI selection. */
	providerId?: string
	/** Initial CLI model id. Set false to exercise the model saved in settings.json. */
	initialModel?: string | false
	creditsResponses?: unknown[]
	budgetResponses?: unknown[]
	/** Handle additional HTTP routes on the fake API server before built-in endpoints. */
	httpHandler?: Parameters<typeof startFakeOpenAiServer>[0]["httpHandler"]
	/** Register the built-in gateway server. Defaults to false so MCP tests stay hermetic. */
	builtinGateway?: boolean
	/** Org policy served by the fake platform endpoints (api-keys:verify +
	 *  settings:resolve). Omit to leave them 404 (fail-open, no policy). */
	policy?: FakeOrgPolicy
	/** `git init` the work dir so repo-checking flows (e.g. ferment) don't prompt to init one. */
	gitInit?: boolean
	/**
	 * Extra args appended to the binary command line after `--provider`/`--model`.
	 * Use for test-only flags like `--extension <path>` to load a custom extension
	 * without having to commit fixture data alongside the harness.
	 */
	extraArgs?: string[]
	/**
	 * Extra environment variables merged into the launched process env alongside
	 * HOME, PI_PACKAGE_DIR, KIMCHI_PERMISSIONS, and TERM.
	 */
	env?: Record<string, string>
	/**
	 * Runs AFTER homeDir/workDir are created (and git init, if requested) but
	 * BEFORE kimchi is launched. Use to seed on-disk state that the session
	 * must see at startup, such as configuration or fixture files. Receives the
	 * resolved homeDir and workDir, plus the fake server's base URL for records
	 * that name it. May return `{ env, data }` where `env` is
	 * merged into the launched process env, and `data` is exposed on the
	 * fixture as `seedResult`. Returning a plain
	 * object without this shape is treated as `data` for back-compat.
	 */
	seedHome?: (homeDir: string, workDir: string, fakeBaseUrl: string) => SeedHomeResult | unknown
	/** When provided, start a fake Ollama server alongside the OpenAI fake. The
	 *  server handles startup model discovery (/api/tags + /api/show) and chat
	 *  completions (/v1/chat/completions) so the TUI E2E can run without a real
	 *  `ollama serve` running. */
	ollama?: StartFakeOllamaServerOptions
	/** Seed the isolated Kimchi home with a repository-owned MCP server. */
	mcp?: McpFixtureOptions
	/**
	 * Pre-record a persisted trust decision for the session workDir.
	 * Default (undefined): pretrust only when the workDir content is
	 * trust-requiring — evaluated at fixture creation AND before every
	 * launchKimchi relaunch, so sessions that write trust-requiring files
	 * mid-test (e.g. .kimchi/plans via submit_plan) do not hit the trust
	 * prompt on restart, while workDirs without them (e.g. .mcp.json-only
	 * untrusted-MCP scenarios) keep their own trust flows. `true` forces the
	 * pretrust even for an empty workDir; `false` never pretrusts (the
	 * project-trust-gate scenarios answer the live prompt instead).
	 */
	trustWorkDir?: boolean
	/**
	 * Override the seeded `tuiMode` (default: "regular"; the binary default
	 * is fullscreen). Tests targeting fullscreen behavior pin "fullscreen"
	 * (or write settings themselves) and assert via the fullscreen APIs —
	 * pi 1.3's alt-screen renderer keeps the transcript out of the terminal
	 * scrollback the hermetic assertions read.
	 */
	sessionTuiMode?: "regular" | "fullscreen"
	/**
	 * Seeded Collapse work mode (default: "off"). "unset" writes neither the
	 * key nor the migration marker, so a test sees the real default and the
	 * real startup migration. A test that needs the marker without the key
	 * writes it in `seedHome`.
	 */
	collapseWork?: "all" | "tools" | "off" | "unset"
}

export type RunKimchiSessionOptions = CreateKimchiFixtureOptions & {
	artifactName: string
	/** Marker printed after exit for scenarios that relaunch Kimchi in the same terminal. */
	exitMarker?: string
	/** Keep pre-exit output when testing crash diagnostics. Defaults to clearing for clean relaunches. */
	clearOnExit?: boolean
	/** Expected startup text; override for scenarios that exit before showing the editor. */
	startupText?: string
	/**
	 * Optional hook that runs AFTER launch but BEFORE the PROMPT_READY wait.
	 * Use to dismiss startup dialogs that would otherwise block PROMPT_READY.
	 * The hook receives the terminal so it can interact with the UI.
	 */
	beforeReady?: (terminal: Terminal) => Promise<void>
}

function collapseWorkSeed(mode: NonNullable<CreateKimchiFixtureOptions["collapseWork"]>): Record<string, unknown> {
	if (mode === "unset") return {}
	return { collapseWork: mode, collapseWorkMigration: 1 }
}

export async function createKimchiFixture(options: CreateKimchiFixtureOptions): Promise<KimchiFixture> {
	const fake = await startFakeOpenAiServer(options)
	const ollama = options.ollama ? await startFakeOllamaServer(options.ollama) : undefined
	const homeDir = mkdtempSync(join(tmpdir(), "kimchi-tui-home-"))
	const workDir = mkdtempSync(join(tmpdir(), "kimchi-tui-work-"))
	const providerId = options.providerId ?? FAKE_PROVIDER
	const initialModel = options.initialModel ?? DEFAULT_MODEL.slug
	let mcp: McpFixture | undefined
	// Tear down server + temp dirs if any setup step throws.
	try {
		if (options.gitInit) execFileSync("git", ["init", "-q"], { cwd: workDir })
		const configDir = join(homeDir, ".config", "kimchi")
		const agentDir = join(configDir, "harness")
		mkdirSync(agentDir, { recursive: true })

		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify(
				{
					apiKey: "fake",
					llmEndpoint: fake.baseUrl,
					...(options.enableMemoryEmbeddings ? { memoryEmbedding: { model: "fake-embedding" } } : {}),
					skillPaths: [],
					migrationState: "done",
					onboarding: { hideSessionModeDialog: true },
					// Keep workflow specs focused on the feature under test; survey UI has unit coverage.
					surveys: { [INITIAL_SURVEY_ID]: { seenAt: "2026-01-01T00:00:00.000Z" } },
				},
				null,
				"\t",
			),
			"utf-8",
		)

		// Explicitly pin nothing so status line segments don't appear in the terminal during
		// E2E tests. Without this, readStatusLineConfig() would return DEFAULT_STATUS_LINE_PINNED
		// (context, agents, phase, usage) and change the terminal layout for every test.
		writeFileSync(
			harnessSettingsPath(homeDir),
			JSON.stringify(
				{
					statusLine: { pinned: [] },
					hideThinkingBlock: true,
					// Keep the suite hermetic: the side-chat extension loads in every
					// session (its patched wrappers then run per mouse/wheel/render,
					// but with no pane or pill mounted the interceptor sets are empty),
					// so this override only suppresses the "Add to side chat" pill.
					// Side-chat e2e tests that exercise the pill opt in explicitly.
					resources: { "extensions.side-chat-pill": false },
					// Default the hermetic suite to regular mode: pi 1.3's fullscreen
					// alt-screen keeps the transcript/overlays out of the terminal
					// scrollback, which most tests read for assertions. Fullscreen
					// coverage opts in via sessionTuiMode or its own settings write.
					tuiMode: options.sessionTuiMode ?? "regular",
					// On the first boot of a fresh HOME the adapter has not yet written
					// its own `-builtin:mcp` disable, so pi's built-in MCP extension
					// would load alongside the adapter for that boot (double tool
					// registration, /mcp routing taken by the built-in). Seed the flag
					// up front so every E2E launch has the adapter as sole MCP owner.
					extensions: ["-builtin:mcp"],
					// Most specs test other features and assert on classic tool
					// blocks, so pin "off". The marker stops the startup migration
					// from turning this pinned "off" into "all".
					...collapseWorkSeed(options.collapseWork ?? "off"),
					// A fresh install: first-run seeding writes this marker, so the
					// permission-mode upgrade (and its one-time notice) never runs.
					// Upgrade specs remove it with markAsUpgradedInstall().
					permissionModeMigration: 1,
				},
				null,
				"\t",
			),
			"utf-8",
		)

		writeModelsConfig(join(agentDir, "models.json"), fake.baseUrl, options.models, providerId)
		mcp = options.mcp ? await createMcpFixture(agentDir, options.mcp) : undefined

		const rawSeed = options.seedHome?.(homeDir, workDir, fake.baseUrl)
		const seedIsResult =
			rawSeed !== null &&
			typeof rawSeed === "object" &&
			("env" in (rawSeed as SeedHomeResult) ||
				"data" in (rawSeed as SeedHomeResult) ||
				"binaryPath" in (rawSeed as SeedHomeResult))
		const seedEnv = {
			// Keep the /v1/me identity lookup (telemetry pre-session) on the fake
			// server; otherwise it would reach the real app API.
			KIMCHI_REMOTE_ENDPOINT: fake.baseUrl,
			// The built-in gateway would otherwise claim the fixture's API key and
			// reach the real control plane. Gateway tests opt in explicitly.
			KIMCHI_E2E_DISABLE_BUILTIN_GATEWAY: options.builtinGateway ? "0" : "1",
			...(mcp?.env ?? {}),
			...(seedIsResult ? ((rawSeed as SeedHomeResult).env ?? {}) : {}),
		}
		const seedResult = seedIsResult ? (rawSeed as SeedHomeResult).data : rawSeed

		// Pre-record a persisted trust decision for the workDir when its seeded
		// content is trust-requiring (so the gate does not block tests that
		// expect their project resources to load), unless the test opts out —
		// the project-trust-gate scenarios answer the live prompt instead, and
		// workDirs without trust-requiring resources (e.g. .mcp.json-only)
		// must stay untrusted so their own trust flows fire. Keyed by the
		// realpath — pi's trust store canonicalizes.
		if (options.trustWorkDir !== false && hasTrustRequiringProjectResources(workDir)) {
			writeFileSync(
				join(agentDir, "trust.json"),
				JSON.stringify({ [realpathSync(workDir)]: true }, null, "\t"),
				"utf-8",
			)
		}

		return {
			homeDir,
			workDir,
			agentDir,
			fake,
			ollama: ollama ? { baseUrl: ollama.baseUrl, requests: ollama.requests } : undefined,
			mcp,
			seedResult,
			seedEnv,
			binaryPath: seedIsResult ? (rawSeed as SeedHomeResult).binaryPath : undefined,
			trustWorkDir: options.trustWorkDir,
			providerId,
			initialModel,
			async stop() {
				// Run all server stops even if one throws so no fixture process leaks.
				await fake.stop().catch(() => {})
				if (ollama) {
					await ollama.stop().catch(() => {})
				}
				await mcp?.stop().catch(() => {})
				rmSync(homeDir, { recursive: true, force: true })
				rmSync(workDir, { recursive: true, force: true })
			},
		}
	} catch (error) {
		await fake.stop().catch(() => {})
		if (ollama) {
			await ollama.stop().catch(() => {})
		}
		await mcp?.stop().catch(() => {})
		rmSync(homeDir, { recursive: true, force: true })
		rmSync(workDir, { recursive: true, force: true })
		throw error
	}
}

export async function createMcpKimchiFixture(
	options: Omit<CreateKimchiFixtureOptions, "mcp"> & { mcp: McpFixtureOptions },
): Promise<McpKimchiFixture> {
	const fixture = await createKimchiFixture(options)
	assertMcpFixture(fixture)
	return fixture
}

export function launchKimchi(
	terminal: Terminal,
	fixture: KimchiFixture,
	extraArgs: string[] = [],
	extraEnv: Record<string, string> = {},
	options: LaunchKimchiOptions = {},
): void {
	// Refresh the persisted trust decision before every launch: the session
	// may have written trust-requiring files since fixture creation (e.g.
	// .kimchi/plans via submit_plan), and a relaunch into a now-trust-requiring
	// workDir would otherwise block on the trust prompt no test answers.
	// Mirrors the creation-time conditional: opt-in (true) forces, opt-out
	// (false) never writes, default writes only when the workDir content is
	// trust-requiring (so .mcp.json-only untrusted-MCP scenarios keep working).
	if (
		fixture.trustWorkDir !== false &&
		(fixture.trustWorkDir === true || hasTrustRequiringProjectResources(fixture.workDir))
	) {
		writeFileSync(
			join(fixture.agentDir, "trust.json"),
			JSON.stringify({ [realpathSync(fixture.workDir)]: true }, null, "\t"),
			"utf-8",
		)
	}
	// KIMCHI_PERMISSIONS=yolo skips every permission check (rules, denylist,
	// classifier, prompts) so tool calls execute without blocking on the TUI
	// permission prompt — no test driver is wired to answer it. TUI E2E
	// should not depend on permission UX; permission flows are covered by
	// unit tests in src/extensions/permissions/. Tests that deliberately
	// exercise the prompt UI should override via `extraArgs` (e.g. `--plan`).
	const envEntries = Object.entries(extraEnv).map(([key, value]) => `${key}=${sh(value)}`)
	const command = [
		`cd ${sh(fixture.workDir)} &&`,
		"env",
		`HOME=${sh(fixture.homeDir)}`,
		`PI_PACKAGE_DIR=${sh(PACKAGE_DIR)}`,
		// Hermetic against the launching harness: drop its parent-session
		// linkage so the child's mode resolution can't inherit the harness's
		// runtime permission mode via KIMCHI_PERMISSIONS_<parent-session>.
		"KIMCHI_PARENT_SESSION_ID=",
		// Drop harness endpoint/cwd overrides so the fixture owns its HTTP traffic.
		"KIMCHI_BASE_URL=",
		"KIMCHI_CODING_AGENT_DIR=",
		"KIMCHI_PERMISSIONS=yolo",
		// Disable startup network hooks (self-update probe) so the
		// session boots without background HTTP or synchronous tar/exec
		// work. Keeps the TUI e2e hermetic and its timing deterministic.
		"KIMCHI_NO_UPDATE_CHECK=1",
		// Remote run is enabled by default in the app, but TUI E2E must stay
		// hermetic: CI has no remote-run credentials, and the extra
		// "Execute the plan in a remote workspace" menu option shifts the
		// keyDown indices existing plan-menu tests navigate by. Tests that
		// deliberately cover the remote-run menu opt in via
		// `env: { KIMCHI_REMOTE_RUN: "1" }`.
		"KIMCHI_REMOTE_RUN=0",
		// Default-off assertions for every resources-gated feature: the
		// launching shell's KIMCHI_ENABLE_RESOURCES would otherwise leak in
		// and flip resource defaults in the child. Tests opting a resource
		// in pass env: { KIMCHI_ENABLE_RESOURCES: "..." }.
		"KIMCHI_ENABLE_RESOURCES=",
		// Login e2e tests drive the real browser flow — without this seam every
		// one of them pops open the developer's actual browser (the token is
		// delivered straight to the callback server instead).
		"KIMCHI_E2E_FAKE_BROWSER_OPEN=1",
		// Static todo spinner glyph: each animation tick force-renders the
		// whole TUI, which pushed the suite past its job budget.
		"KIMCHI_E2E_STATIC_TODO_SPINNER=1",
		// Background-bash scenarios script short sleeps (3–6s) that must hand
		// off; keep the e2e handoff at 2s instead of the 15s product default
		// (covered by unit tests). Tests may override via `env`.
		"KIMCHI_E2E_BASH_HANDOFF_SECONDS=2",
		// Forward the test-harness marker: KIMCHI_E2E_* seams (readE2eSeam)
		// fire only under a harness — production binaries must never see them.
		// (set by scripts/run-tui-e2e.js for the tui-test runner; smoke harness
		// children get VITEST from their vitest parent)
		...((process.env.KIMCHI_TEST_HARNESS === "1" ? ["KIMCHI_TEST_HARNESS=1"] : []) as string[]),
		...((fixture.ollama ? [`OLLAMA_HOST=${sh(fixture.ollama.baseUrl)}`] : []) as string[]),
		// Default-off for every non-christmas test: December calendar dates (or
		// an ambient exported KIMCHI_XMAS) would otherwise decorate the header
		// with the santa hat + snowfall and shift/corrupt text assertions in
		// every other e2e scenario. Tests that exercise Christmas mode opt in
		// via `env: { KIMCHI_XMAS: "on" }`.
		"KIMCHI_XMAS=off",
		...envEntries,
		"TERM=xterm-256color",
		sh(fixture.binaryPath ?? BINARY_PATH),
		...(fixture.initialModel === false
			? []
			: [`--provider ${sh(fixture.providerId)}`, `--model ${sh(fixture.initialModel)}`]),
		...extraArgs,
	].join(" ")
	// Wrap the launch so the kimchi PID is recorded before the binary starts.
	// `exec` keeps kimchi as the same process in the same foreground job, so
	// Ctrl-C delivery and the exit marker are unchanged.
	launchCounter += 1
	const pidFile = join(tmpdir(), `kimchi-e2e-${process.pid}-${launchCounter}.pid`)
	// A restart overwrites the terminal's entry: reap the superseded pidfile so
	// it does not linger in tmpdir, and so a stuck prior process is not
	// silently forgotten (quit() may have failed to collect it).
	const supersededPidFile = launchedPidFiles.get(terminal)
	if (supersededPidFile && supersededPidFile !== pidFile) rmSync(supersededPidFile, { force: true })
	launchedPidFiles.set(terminal, pidFile)
	const wrapped = command.replace(
		`cd ${sh(fixture.workDir)} &&`,
		// A callback keeps the shell's $$ from becoming a JavaScript replacement token.
		() => `cd ${sh(fixture.workDir)} && sh -c ${sh('echo $$ > "$0"; exec "$@"')} ${sh(pidFile)}`,
	)
	if (wrapped === command)
		throw new Error(
			`launchKimchi: pidfile wrapper did not apply — the 'cd … &&' prefix no longer matches the launch command`,
		)
	const clear = options.clearOnExit === false ? "" : "\\033c"
	const exitMarker = options.exitMarker ? `; printf '${clear}%s\\n' ${sh(options.exitMarker)}` : ""
	terminal.submit(`${wrapped}${exitMarker}`)
}

export interface KimchiSessionController {
	start(): Promise<void>
	turn(prompt: string, expectedText: string, options?: { timeoutMs?: number }): Promise<void>
	restart(): Promise<void>
	quit(): Promise<void>
}

export function createKimchiSessionController(
	terminal: Terminal,
	fixture: KimchiFixture,
	options: { extraArgs?: string[]; extraEnv?: Record<string, string> } = {},
): KimchiSessionController {
	let running = false
	let exitMarker = ""
	let launchNumber = 0
	const extraArgs = options.extraArgs ?? []
	const extraEnv = options.extraEnv ?? fixture.seedEnv

	const start = async () => {
		if (running) throw new Error("Kimchi session is already running")
		launchNumber += 1
		exitMarker = `KIMCHI_E2E_EXIT_${process.pid}_${launchNumber}`
		launchKimchi(terminal, fixture, extraArgs, extraEnv, { exitMarker })
		await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		running = true
	}

	const quit = async () => {
		if (!running) return
		terminal.submit("/quit")
		await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		running = false
	}

	return {
		start,
		async turn(prompt, expectedText, turnOptions = {}) {
			if (!running) throw new Error("Kimchi session is not running")
			terminal.submit(prompt)
			await waitForText(terminal, expectedText, {
				timeoutMs: turnOptions.timeoutMs ?? STREAM_TIMEOUT_MS,
			})
		},
		async restart() {
			await quit()
			await start()
		},
		quit,
	}
}

export async function stopKimchi(terminal: Terminal): Promise<void> {
	const exit = new Promise<{ exitCode: number; signal?: number }>((resolveExit) => terminal.onExit(resolveExit))
	terminal.keyCtrlC(2)
	const timeout = new Promise<undefined>((resolveTimeout) => setTimeout(() => resolveTimeout(undefined), 1_000))
	const result = await Promise.race([exit, timeout])
	if (!result) terminal.kill()
	reapLaunchedKimchi(terminal)
}

/** SIGKILL the launched kimchi if it survived terminal kill (e.g. stuck in a synchronous loop). */
function reapLaunchedKimchi(terminal: Terminal): void {
	const pidFile = launchedPidFiles.get(terminal)
	launchedPidFiles.delete(terminal)
	if (!pidFile || !existsSync(pidFile)) return
	try {
		const pid = Number.parseInt(readFileSync(pidFile, "utf-8"), 10)
		if (Number.isInteger(pid)) {
			let alive = false
			try {
				process.kill(pid, 0)
				alive = true
			} catch {
				// ESRCH — already exited.
			}
			if (alive) {
				// Guard against PID reuse: only kill when the process is our binary.
				const line = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf-8" })
				if (line.includes(BINARY_PATH) || line.includes(`/${THROWAWAY_INSTALL_DIR}/`)) process.kill(pid, "SIGKILL")
			}
		}
	} catch {
		// Teardown is best-effort.
	} finally {
		rmSync(pidFile, { force: true })
	}
}

/** Create fixture, launch kimchi, wait for ready, run `body`, always tear down (artifact on throw). */
export async function runKimchiSession(
	terminal: Terminal,
	options: RunKimchiSessionOptions,
	body: (fixture: KimchiFixture, trace: TuiScenarioTrace) => Promise<void>,
): Promise<void> {
	const { artifactName, beforeReady, clearOnExit, exitMarker, startupText = PROMPT_READY, ...fixtureOptions } = options
	const fixture = await createKimchiFixture(fixtureOptions)
	let artifactWritten = false
	const steps: TuiStepSnapshot[] = []
	const trace: TuiScenarioTrace = {
		step(label) {
			steps.push({ label, at: new Date().toISOString(), view: viewText(terminal) })
		},
	}

	try {
		launchKimchi(
			terminal,
			fixture,
			fixtureOptions.extraArgs ?? [],
			{ ...fixtureOptions.env, ...fixture.seedEnv },
			{ exitMarker, clearOnExit },
		)
		if (beforeReady) await beforeReady(terminal)
		await waitForText(terminal, startupText, { timeoutMs: STARTUP_TIMEOUT_MS })
		trace.step(startupText === PROMPT_READY ? "ready prompt visible" : "expected startup text visible")
		await body(fixture, trace)
		trace.step("scenario body completed")
	} catch (error) {
		// Set first so a throw in writeTuiArtifact can't trigger a "pass" artifact or mask the error.
		artifactWritten = true
		try {
			await writeTuiArtifact({ name: artifactName, outcome: "fail", terminal, fixture, steps, error })
		} catch (writeError) {
			process.stderr.write(`[tui-e2e] failed to write fail artifact: ${String(writeError)}\n`)
		}
		throw error
	} finally {
		if (DEBUG_ARTIFACTS && !artifactWritten) {
			try {
				await writeTuiArtifact({ name: artifactName, outcome: "pass", terminal, fixture, steps })
			} catch (writeError) {
				process.stderr.write(`[tui-e2e] failed to write pass artifact: ${String(writeError)}\n`)
			}
		}
		// Run both teardowns even if one throws.
		try {
			await stopKimchi(terminal)
		} catch (stopError) {
			process.stderr.write(`[tui-e2e] stopKimchi failed: ${String(stopError)}\n`)
		}
		try {
			await fixture.stop()
		} catch (stopError) {
			process.stderr.write(`[tui-e2e] fixture.stop failed: ${String(stopError)}\n`)
		}
	}
}

function assertMcpFixture(fixture: KimchiFixture): asserts fixture is McpKimchiFixture {
	if (!fixture.mcp) throw new Error("MCP test fixture was requested but not created")
}

export async function runMcpKimchiSession(
	terminal: Terminal,
	options: Omit<RunKimchiSessionOptions, "mcp"> & { mcp: McpFixtureOptions },
	body: (fixture: McpKimchiFixture, trace: TuiScenarioTrace) => Promise<void>,
): Promise<void> {
	await runKimchiSession(terminal, options, async (fixture, trace) => {
		assertMcpFixture(fixture)
		await body(fixture, trace)
	})
}

export async function runRestartableMcpKimchiSession(
	terminal: Terminal,
	options: Omit<RunKimchiSessionOptions, "beforeReady" | "mcp"> & { mcp: McpFixtureOptions },
	body: (fixture: McpKimchiFixture, session: KimchiSessionController, trace: TuiScenarioTrace) => Promise<void>,
): Promise<void> {
	const { artifactName, ...fixtureOptions } = options
	const fixture = await createMcpKimchiFixture(fixtureOptions)
	const session = createKimchiSessionController(terminal, fixture, {
		extraArgs: fixtureOptions.extraArgs,
		extraEnv: { ...fixtureOptions.env, ...fixture.seedEnv },
	})
	let artifactWritten = false
	const steps: TuiStepSnapshot[] = []
	const trace: TuiScenarioTrace = {
		step(label) {
			steps.push({ label, at: new Date().toISOString(), view: viewText(terminal) })
		},
	}

	try {
		await session.start()
		trace.step("ready prompt visible")
		await body(fixture, session, trace)
		trace.step("scenario body completed")
	} catch (error) {
		artifactWritten = true
		try {
			await writeTuiArtifact({ name: artifactName, outcome: "fail", terminal, fixture, steps, error })
		} catch (writeError) {
			process.stderr.write(`[tui-e2e] failed to write fail artifact: ${String(writeError)}\n`)
		}
		throw error
	} finally {
		if (DEBUG_ARTIFACTS && !artifactWritten) {
			await writeTuiArtifact({ name: artifactName, outcome: "pass", terminal, fixture, steps }).catch((writeError) => {
				process.stderr.write(`[tui-e2e] failed to write pass artifact: ${String(writeError)}\n`)
			})
		}
		await session.quit().catch(() => {})
		await stopKimchi(terminal).catch(() => {})
		await fixture.stop().catch(() => {})
	}
}

interface WriteTuiArtifactOptions {
	name: string
	outcome: "pass" | "fail"
	terminal: Terminal
	fixture: KimchiFixture
	steps: TuiStepSnapshot[]
	error?: unknown
}

export async function writeTuiArtifact(options: WriteTuiArtifactOptions): Promise<void> {
	const { name, outcome } = options
	const baseName = name.replace(/\.(log|txt)$/i, "")
	const path = join(REPO_ROOT, `${baseName}.${outcome}.${TUI_ARTIFACT_RUN_ID}.tui-e2e.log`)
	writeFileSync(path, formatTuiArtifact(options), "utf-8")
	process.stderr.write(`[tui-e2e] wrote ${outcome} artifact: ${path}\n`)
}

export function sh(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`
}

function writeModelsConfig(path: string, baseUrl: string, models: FakeModel[] | undefined, providerId: string): void {
	writeFileSync(
		path,
		JSON.stringify(
			{
				providers: {
					[providerId]: {
						baseUrl: `${baseUrl}/openai/v1`,
						apiKey: "fake",
						api: "openai-completions",
						authHeader: true,
						headers: { "User-Agent": "kimchi/tui-e2e" },
						models: resolveModels(models).map((model) => ({
							id: model.slug,
							name: model.displayName,
							reasoning: model.reasoning,
							input: model.input,
							contextWindow: model.contextWindow,
							maxTokens: model.maxTokens,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							provider: model.provider,
							...(model.description ? { description: model.description } : {}),
						})),
					},
				},
			},
			null,
			"\t",
		),
		"utf-8",
	)
}

function formatTuiArtifact({ name, outcome, terminal, fixture, steps, error }: WriteTuiArtifactOptions): string {
	return [
		"# Kimchi TUI E2E Artifact",
		[
			`name: ${name}`,
			`outcome: ${outcome}`,
			`runId: ${TUI_ARTIFACT_RUN_ID}`,
			`createdAt: ${new Date().toISOString()}`,
			`terminal: ${TUI_TEST_CONFIG.columns}x${TUI_TEST_CONFIG.rows}`,
			`binary: ${BINARY_PATH}`,
			`packageDir: ${PACKAGE_DIR}`,
			`homeDir: ${fixture.homeDir}`,
			`workDir: ${fixture.workDir}`,
			`fakeModelBaseUrl: ${fixture.fake.baseUrl}`,
			`fakeRequestCount: ${fixture.fake.requests.length}`,
		].join("\n"),
		error ? `## Error\n\n${formatError(error)}` : undefined,
		`## Scenario Steps\n\n${formatSteps(steps)}`,
		`## Fake OpenAI Requests\n\n${formatJson(redactedRequests(fixture))}`,
		`## Final Viewable Terminal\n\n${viewText(terminal)}`,
		`## Final Full Terminal Buffer\n\n${fullText(terminal)}`,
	]
		.filter((section): section is string => Boolean(section))
		.join("\n\n")
}

/** Keep credentials out of failure artifacts while preserving the live request records used by assertions. */
function redactedRequests(fixture: KimchiFixture): KimchiFixture["fake"]["requests"] {
	return fixture.fake.requests.map((request) => ({
		...request,
		headers: Object.fromEntries(
			Object.entries(request.headers).map(([name, value]) => [
				name,
				name.toLowerCase() === "authorization" && value !== undefined ? "[redacted]" : value,
			]),
		),
	}))
}

function formatSteps(steps: TuiStepSnapshot[]): string {
	if (steps.length === 0) return "(none)"
	return steps.map((step, index) => `### ${index + 1}. ${step.label}\n\nat: ${step.at}\n\n${step.view}`).join("\n\n")
}

function formatJson(value: unknown): string {
	return JSON.stringify(value, null, "\t")
}

function formatError(error: unknown): string {
	if (error instanceof Error) return `${error.name}: ${error.message}\n\n${error.stack ?? "(no stack)"}`
	return String(error)
}
