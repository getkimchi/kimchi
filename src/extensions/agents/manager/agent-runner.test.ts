import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import * as diagnostics from "@getkimchi/kimchi-bridge/reconcile"
import { Type } from "typebox"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../../../cli-args.js"
import { createContext, createToolContext } from "../../__mocks__/context.js"
import { createExtensionApi } from "../../__mocks__/extension-api.js"
import { AUTO_MODEL_PROVIDER } from "../../auto-model/constants.js"
import dapExtension from "../../dap.js"
import codexCorrelationExtension from "../../login/codex-correlation-extension.js"
import { createWorkerPermissionsExtension, getPermissionsExtensionOptions } from "../../permissions/index.js"
import { flushWorkSummaries, readWorkRecords } from "../../work-attribution/summary.js"
import { createWorkAttributionExtension, type WorkSegment } from "../../work-attribution.js"

let attributionDir: string
beforeEach(() => {
	attributionDir = mkdtempSync(join(tmpdir(), "agent-attribution-"))
	vi.stubEnv("PI_CODING_AGENT_DIR", attributionDir)
	// The bridge scope functions read credentials and scopes through HostPorts; install after the per-test agent dir is stubbed.
	installKimchiHostPorts()
})
afterEach(async () => {
	await flushWorkSummaries()
	vi.unstubAllEnvs()
	rmSync(attributionDir, { recursive: true, force: true })
})

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()
	return {
		...actual,
		// biome-ignore lint/complexity/useArrowFunction: vitest 4 invokes this mock with new — arrows are not constructable
		DefaultResourceLoader: vi.fn().mockImplementation(function () {
			return {
				packageManager: {
					resolve: vi.fn().mockResolvedValue({ extensions: [], skills: [], prompts: [], themes: [] }),
				},
				reload: vi.fn().mockResolvedValue(undefined),
				getExtensions: vi.fn(() => ({ extensions: [], errors: [] })),
			}
		}),
		SessionManager: {
			inMemory: vi.fn().mockReturnValue({}),
			open: vi.fn().mockReturnValue({}),
		},
		SettingsManager: {
			create: vi.fn().mockReturnValue({ applyOverrides: vi.fn() }),
		},
		createAgentSession: vi.fn(),
		defineTool: vi.fn((tool) => tool),
		getAgentDir: vi.fn(() => process.env.PI_CODING_AGENT_DIR),
	}
})

// The gate's behavior is covered by the permissions suite. Stub its module so
// runner tests do not import the main-session editor and planning UI graph.
vi.mock("../../permissions/index.js", () => ({
	createWorkerPermissionsExtension: vi.fn(() => function workerPermissionsStub() {}),
	getPermissionsExtensionOptions: vi.fn(() => undefined),
}))

vi.mock("../../env.js", () => ({
	detectEnv: vi.fn().mockResolvedValue({ os: "linux", shell: "bash" }),
}))

vi.mock("../prompt/prompts.js", () => ({
	buildAgentPrompt: vi.fn().mockReturnValue("System prompt text"),
	formatTokenBudget: vi.fn().mockImplementation((n: number) => {
		if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
		if (n >= 1_000) return `${Math.round(n / 1_000)}k`
		return String(n)
	}),
}))

vi.mock("../prompt/skill-loader.js", () => ({
	listAvailableSkillNames: vi.fn().mockReturnValue([]),
	preloadSkills: vi.fn().mockReturnValue([]),
}))

vi.mock("../prompt/brief-skill-loader.js", () => ({
	scanBriefSkills: vi.fn().mockResolvedValue({ available: [], matched: [] }),
	renderBriefSkillBlock: vi.fn().mockImplementation((m: { name: string }) => `AUTOLOAD-${m.name.toUpperCase()}`),
}))

vi.mock("../prompt/context.js", () => ({
	buildParentContext: vi.fn().mockReturnValue(undefined),
	extractText: vi.fn().mockImplementation((content: unknown) => {
		if (typeof content === "string") return content
		if (Array.isArray(content)) {
			return (content as Array<{ type: string; text?: string }>)
				.filter((c) => c.type === "text" && c.text)
				.map((c) => c.text)
				.join("")
		}
		return ""
	}),
}))

vi.mock("../personas/agent-types.js", () => ({
	BUILTIN_TOOL_NAMES: ["read", "bash", "edit", "write", "grep", "find", "ls"],
	getConfig: vi.fn().mockReturnValue({
		extensions: false,
		skills: false,
	}),
	getAgentConfig: vi.fn().mockReturnValue({
		name: "General-Purpose",
		description: "General purpose agent",
		thinking: undefined,
		maxTurns: undefined,
		disallowedTools: undefined,
		roles: undefined,
		models: undefined,
	}),
	getToolNamesForType: vi.fn().mockReturnValue([]),
}))

vi.mock("../personas/default-agents.js", () => ({
	DEFAULT_AGENTS: new Map(),
}))

vi.mock("../../memory/memory.js", () => ({
	buildMemoryBlock: vi.fn().mockReturnValue(""),
	buildReadOnlyMemoryBlock: vi.fn().mockReturnValue(""),
}))

vi.mock("../../prompt-construction/context-files.js", () => ({
	loadProjectContextFiles: vi.fn().mockReturnValue([]),
}))

vi.mock("../../telemetry/index.js", () => ({
	default: vi.fn().mockReturnValue(() => {}),
}))

vi.mock("../../../config.js", () => ({
	readTelemetryConfig: vi.fn().mockReturnValue({
		enabled: true,
		endpoint: "https://test/logs",
		metricsEndpoint: "https://test/metrics",
		headers: { Authorization: "Bearer test" },
		apiKey: "",
	}),
	resolveEndpoints: vi.fn(() => ({ platformApiUrl: "https://policy.test" })),
	// agent-runner reads the pinned `language` for replace-mode prompts.
	loadConfig: vi.fn(() => ({})),
}))

vi.mock("../../orchestration/model-registry/guidelines/guidelines-resolver.js", () => ({
	buildRoleGuidelinesSection: vi.fn().mockReturnValue(""),
}))

vi.mock("../../auto-model/index.js", () => ({
	createAutoModelRoutingExtension: vi.fn(() => () => {}),
}))

vi.mock("../../response-recovery.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../response-recovery.js")>()
	return { ...actual, createResponseRecoveryExtension: vi.fn(actual.createResponseRecoveryExtension) }
})

// Partial mocks: real extension behaviour with an identity spy on top, so the
// buildInlineExtensionFactories composition tests can assert factory wiring
// without changing what the factories do.
vi.mock("../../work-attribution.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../work-attribution.js")>()
	return { ...actual, createWorkAttributionExtension: vi.fn(actual.createWorkAttributionExtension) }
})
vi.mock("../subagent-bash-clamp.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../subagent-bash-clamp.js")>()
	return { ...actual, createSubagentBashClampExtension: vi.fn(actual.createSubagentBashClampExtension) }
})
// Real loader with a spy on top, so one test can make the import fail.
vi.mock("./permissions-loader.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./permissions-loader.js")>()
	return { ...actual, loadPermissionsModule: vi.fn(actual.loadPermissionsModule) }
})
vi.mock("../worker-report.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../worker-report.js")>()
	return { ...actual, createWorkerReportExtension: vi.fn(actual.createWorkerReportExtension) }
})
// Full mock: the real MCP adapter module pulls pi-mcp-adapter and network
// boundaries; these tests only observe that the factory is wired into the
// list. The extension's own behaviour is covered by src/extensions/mcp.
vi.mock("../../mcp/index.js", () => ({
	createKimchiMcpAdapterExtension: vi.fn(() => () => {}),
}))
// Full mock: the memory extension adds backend and gateway plumbing. These
// tests verify worker-factory wiring; extension.test.ts owns memory behavior.
vi.mock("../../memory/index.js", () => ({
	createMemoryExtension: vi.fn(() => () => {}),
}))

import {
	type AgentSession,
	type BeforeProviderHeadersEvent,
	type CreateAgentSessionResult,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionFactory,
	type ExtensionUIContext,
	type InlineExtension,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent"
import { loadConfig, readTelemetryConfig } from "../../../config.js"
import { resetOrgPolicyForTests } from "../../../org-policy.js"
import { setOrgPolicyForTests } from "../../../org-policy.test-utils.js"
import { holdAgentWorkerInactivity, registerWorkerParentSession, runAsAgentWorker } from "../../agent-worker-context.js"
import {
	createSubagentBashClampExtension,
	DEFAULT_BASH_TIMEOUT_SECONDS,
	subagentBashDefaultTimeoutExtension,
} from "../../agents/subagent-bash-clamp.js"
import { createAutoModelRoutingExtension } from "../../auto-model/index.js"
import { FERMENT_TOOL_NAMES } from "../../ferment/tool-names.js"
import infrastructureBreakerExtension from "../../infrastructure-breaker.js"
import { createKimchiMcpAdapterExtension } from "../../mcp/index.js"
import { createMemoryExtension } from "../../memory/index.js"
import { buildRoleGuidelinesSection } from "../../orchestration/model-registry/guidelines/guidelines-resolver.js"
import { loadProjectContextFiles } from "../../prompt-construction/context-files.js"
import requestTimingExtension from "../../request-timing.js"
import { createResponseRecoveryExtension } from "../../response-recovery.js"
import telemetryExtension from "../../telemetry/index.js"
import { perfExtension } from "../../telemetry/perf/extension.js"
import { installKimchiHostPorts } from "../../work-attribution/host-ports.js"
import { createInteractiveTimeBudget } from "../interactive-time-budget.js"
import { getAgentConfig, getConfig, getToolNamesForType } from "../personas/agent-types.js"
import { scanBriefSkills } from "../prompt/brief-skill-loader.js"
import { buildAgentPrompt } from "../prompt/prompts.js"
import { createWorkerReportExtension } from "../worker-report.js"
import {
	buildInlineExtensionFactories,
	getActiveSubagentToolNames,
	type InlineExtensionFactoryDeps,
	type RunOptions,
	resumeAgent,
	runAgent,
	shouldRegisterDapForTools,
} from "./agent-runner.js"
import { registerAgentWorkerSessionAdapter } from "./agent-worker-session.js"
import { PARENT_SESSION_ID_ENV_KEY } from "./constants.js"
import { loadPermissionsModule } from "./permissions-loader.js"
import { formatRunResultText } from "./result-text.js"

const mockCreateAgentSession = vi.mocked(createAgentSession)
const mockGetConfig = vi.mocked(getConfig)
const mockGetAgentConfig = vi.mocked(getAgentConfig)
const mockGetToolNamesForType = vi.mocked(getToolNamesForType)
const mockLoadProjectContextFiles = vi.mocked(loadProjectContextFiles)
const mockBuildAgentPrompt = vi.mocked(buildAgentPrompt)
const mockScanBriefSkills = vi.mocked(scanBriefSkills)
const mockBuildRoleGuidelinesSection = vi.mocked(buildRoleGuidelinesSection)
const mockCreateAutoModelRoutingExtension = vi.mocked(createAutoModelRoutingExtension)
const mockCreateResponseRecoveryExtension = vi.mocked(createResponseRecoveryExtension)
const mockDefaultResourceLoader = vi.mocked(DefaultResourceLoader)
const mockTelemetryExtension = vi.mocked(telemetryExtension)
const mockReadTelemetryConfig = vi.mocked(readTelemetryConfig)
const mockLoadConfig = vi.mocked(loadConfig)
const mockSettingsManagerCreate = vi.mocked(SettingsManager.create)
const mockCreateWorkAttributionExtension = vi.mocked(createWorkAttributionExtension)
const mockCreateWorkerReportExtension = vi.mocked(createWorkerReportExtension)
const mockCreateWorkerPermissionsExtension = vi.mocked(createWorkerPermissionsExtension)
const mockGetPermissionsExtensionOptions = vi.mocked(getPermissionsExtensionOptions)
const mockLoadPermissionsModule = vi.mocked(loadPermissionsModule)
const mockCreateSubagentBashClampExtension = vi.mocked(createSubagentBashClampExtension)
const mockCreateKimchiMcpAdapterExtension = vi.mocked(createKimchiMcpAdapterExtension)

type SessionEvent = { type: string; [k: string]: unknown }
type Subscriber = (event: SessionEvent) => void

function runInlineExtension(extension: InlineExtension | undefined, pi: ExtensionAPI): void | Promise<void> {
	const factory = typeof extension === "function" ? extension : extension?.factory
	return factory?.(pi)
}

const DEFAULT_REGISTERED_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls"]

const AUTO_MODEL: Model<Api> = {
	id: "auto",
	name: "Auto",
	// Backend-owned `auto` inherits the provider-level runtime api — no
	// kimchi-auto override. Routing keys on the auto* id prefix, not the api.
	api: "openai-completions",
	provider: AUTO_MODEL_PROVIDER,
	baseUrl: "https://llm.kimchi.dev/openai/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 16_384,
}

function makeFakeSession({
	promptTokens = 0,
	outputTokens = 0,
	cacheReadTokens = 0,
	cacheWriteTokens = 0,
	abortSpy = vi.fn(),
	emitUsage = true,
	events,
	statsTokens,
	activeToolNames = [],
	promptAction,
	registeredToolNames,
}: {
	promptTokens?: number
	outputTokens?: number
	cacheReadTokens?: number
	cacheWriteTokens?: number
	abortSpy?: ReturnType<typeof vi.fn>
	emitUsage?: boolean
	events?: SessionEvent[]
	statsTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number }
	activeToolNames?: string[]
	promptAction?: (emit: (event: SessionEvent) => void) => Promise<void>
	registeredToolNames?: string[]
} = {}) {
	const subscribers: Subscriber[] = []
	let promptCalled = false
	const registeredTools = new Set(registeredToolNames ?? [...DEFAULT_REGISTERED_TOOL_NAMES, ...activeToolNames])
	const sessionStatsTokens =
		statsTokens ??
		({
			input: promptTokens,
			output: outputTokens,
			cacheRead: cacheReadTokens,
			cacheWrite: cacheWriteTokens,
		} as { input: number; output: number; cacheRead: number; cacheWrite: number })

	const session = {
		subscribe: vi.fn((cb: Subscriber) => {
			subscribers.push(cb)
			return () => {
				const idx = subscribers.indexOf(cb)
				if (idx !== -1) subscribers.splice(idx, 1)
			}
		}),
		abort: abortSpy,
		steer: vi.fn(),
		getActiveToolNames: vi.fn().mockReturnValue(activeToolNames),
		getToolDefinition: vi.fn((name: string) => (registeredTools.has(name) ? { name } : undefined)),
		setActiveToolsByName: vi.fn(),
		bindExtensions: vi.fn().mockResolvedValue(undefined),
		messages: [],
		getSessionStats: vi.fn().mockReturnValue({
			tokens: sessionStatsTokens,
		}),
		prompt: vi.fn().mockImplementation(async () => {
			if (!promptCalled) {
				promptCalled = true
				if (promptAction) {
					await promptAction((event) => {
						for (const sub of subscribers) sub(event)
					})
					return
				}
				if (events) {
					for (const event of events) {
						for (const sub of subscribers) {
							sub(event)
						}
					}
					return
				}
				if (emitUsage) {
					for (const sub of subscribers) {
						sub({
							type: "message_end",
							message: {
								role: "assistant",
								usage: {
									input: promptTokens,
									output: outputTokens,
									cacheRead: cacheReadTokens,
									cacheWrite: cacheWriteTokens,
								},
							},
						})
					}
				}
				for (const sub of subscribers) {
					sub({ type: "turn_end" })
				}
			}
		}),
	}

	// Attach extensionRunner directly so callers can inspect it without destructuring.
	const fullSession = Object.assign(session, {
		extensionRunner: { emit: vi.fn().mockResolvedValue(true), setUIContext: vi.fn() },
	})
	return fullSession
}

function makeFakeCtx() {
	return {
		cwd: "/fake/cwd",
		model: undefined,
		modelRegistry: {
			find: vi.fn().mockReturnValue(undefined),
			getAvailable: vi.fn().mockReturnValue([]),
			runtime: {},
		},
		getSystemPrompt: vi.fn().mockReturnValue(""),
		sessionManager: {
			getSessionId: vi.fn().mockReturnValue("session-1"),
			getSessionDir: vi.fn().mockReturnValue(undefined),
			getSessionFile: vi.fn().mockReturnValue(undefined),
		},
	}
}

function makeFakePi() {
	return {
		exec: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
	}
}

function makeTypeConfig(overrides: Partial<ReturnType<typeof getConfig>> = {}): ReturnType<typeof getConfig> {
	return {
		displayName: "Agent",
		description: "Agent",
		builtinToolNames: [],
		extensions: false,
		skills: false,
		promptMode: "replace",
		...overrides,
	}
}

function makeAgentConfig(
	overrides: Partial<NonNullable<ReturnType<typeof getAgentConfig>>> = {},
): NonNullable<ReturnType<typeof getAgentConfig>> {
	return {
		name: "General-Purpose",
		description: "General purpose agent",
		extensions: false,
		skills: false,
		systemPrompt: "",
		promptMode: "replace",
		thinking: undefined,
		maxTurns: undefined,
		disallowedTools: undefined,
		roles: undefined,
		models: undefined,
		...overrides,
	}
}

describe("runAgent — telemetry extension", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockDefaultResourceLoader.mockClear()
		mockTelemetryExtension.mockClear()
		mockReadTelemetryConfig.mockClear()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	it("passes required Kimchi extensions to DefaultResourceLoader", async () => {
		const segment: WorkSegment = { id: "parent-input", attribution: "unknown", reason: "model-uncertain" }
		Object.assign(ctx, { segment })
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockDefaultResourceLoader).toHaveBeenCalledTimes(1)
		const ctorArg = mockDefaultResourceLoader.mock.calls[0]?.[0]
		expect(ctorArg).toHaveProperty("extensionFactories")
		expect(Array.isArray(ctorArg?.extensionFactories)).toBe(true)
		expect(ctorArg?.extensionFactories).toHaveLength(9)
		expect(ctorArg?.extensionFactories).toContain(codexCorrelationExtension)
		expect(ctorArg?.extensionFactories).not.toContain(dapExtension)
		expect(mockReadTelemetryConfig).toHaveBeenCalled()
		expect(mockTelemetryExtension).toHaveBeenCalledWith(mockReadTelemetryConfig.mock.results[0].value)
		expect(mockCreateWorkerPermissionsExtension).toHaveBeenCalledWith({
			parentSessionId: ctx.sessionManager.getSessionId(),
			persona: "General-Purpose",
			agentId: undefined,
			description: "do something",
		})
		const childApi = createExtensionApi()
		await runInlineExtension(ctorArg?.extensionFactories?.[1], childApi.api)
		const child = createContext({ cwd: attributionDir, sessionManager: { getSessionId: () => "child-segment" } })
		await childApi.getHandler<BeforeProviderHeadersEvent>("before_provider_headers")(
			{ type: "before_provider_headers", headers: {} },
			child,
		)
		expect(readWorkRecords(attributionDir)).toContainEqual(
			expect.objectContaining({ type: "request", sessionId: "child-segment", segment }),
		)
	})

	it("keeps a review checkout's configuration out of the child loader", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		const reviewCwd = "/fake/reviewer-worktree-with-project-config"

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "review", {
			pi: pi as unknown as RunOptions["pi"],
			cwd: reviewCwd,
			isolated: true,
			isolateProjectConfiguration: true,
			additionalToolNames: ["submit_summary"],
		})

		expect(mockLoadConfig).toHaveBeenCalledWith({ cwd: ctx.cwd })
		expect(mockLoadConfig).not.toHaveBeenCalledWith({ cwd: reviewCwd })
		expect(mockSettingsManagerCreate).toHaveBeenCalledWith(ctx.cwd, attributionDir)
		expect(mockLoadProjectContextFiles).not.toHaveBeenCalled()
		const loaderOptions = mockDefaultResourceLoader.mock.calls[0]?.[0]
		expect(loaderOptions).toMatchObject({ cwd: reviewCwd, noExtensions: true, noSkills: true, noContextFiles: true })
		expect(mockCreateAgentSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: reviewCwd, tools: ["submit_summary"] }),
		)
	})

	it("fails before loader initialization when the worker gate cannot be constructed", async () => {
		mockCreateWorkerPermissionsExtension.mockImplementationOnce(() => {
			throw new Error("gate initialization failed")
		})

		await expect(
			runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			}),
		).rejects.toThrow("gate initialization failed")
		expect(mockDefaultResourceLoader).not.toHaveBeenCalled()
		expect(mockCreateAgentSession).not.toHaveBeenCalled()
	})

	it("fails before loader initialization when the permissions module cannot be loaded", async () => {
		mockLoadPermissionsModule.mockRejectedValueOnce(new Error("permissions import failed"))

		await expect(
			runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			}),
		).rejects.toThrow("permissions import failed")
		expect(mockLoadPermissionsModule).toHaveBeenCalledTimes(1)
		expect(mockCreateWorkerPermissionsExtension).not.toHaveBeenCalled()
		expect(mockDefaultResourceLoader).not.toHaveBeenCalled()
		expect(mockCreateAgentSession).not.toHaveBeenCalled()
	})

	it("fails after reload when the worker gate reports a loader error", async () => {
		// biome-ignore lint/complexity/useArrowFunction: vitest 4 invokes this mock with new — arrows are not constructable
		mockDefaultResourceLoader.mockImplementationOnce(function () {
			return {
				packageManager: {
					resolve: vi.fn().mockResolvedValue({ extensions: [], skills: [], prompts: [], themes: [] }),
				},
				reload: vi.fn().mockResolvedValue(undefined),
				getExtensions: vi.fn(() => ({
					extensions: [],
					errors: [{ path: "<inline:kimchi-worker-permissions>", error: "worker gate setup failed" }],
				})),
			}
		})

		await expect(
			runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			}),
		).rejects.toThrow("<inline:kimchi-worker-permissions>: worker gate setup failed")
		expect(mockCreateAgentSession).not.toHaveBeenCalled()
	})

	describe("subagent telemetry policy", () => {
		afterEach(() => {
			resetOrgPolicyForTests()
		})

		it("clamps the subagent telemetry config to FORCE_OFF", async () => {
			await setOrgPolicyForTests({ usageReporting: "FORCE_OFF" })
			const session = makeFakeSession({})
			mockCreateAgentSession.mockResolvedValue({
				session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})

			await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			})

			expect(mockTelemetryExtension).toHaveBeenCalledTimes(1)
			expect(mockTelemetryExtension.mock.calls[0]?.[0]?.enabled).toBe(false)
		})

		it("clamps the subagent telemetry config to FORCE_ON even when telemetry is opted out", async () => {
			await setOrgPolicyForTests({ usageReporting: "FORCE_ON" })
			mockReadTelemetryConfig.mockReturnValue({
				enabled: false,
				endpoint: "https://test/logs",
				metricsEndpoint: "https://test/metrics",
				headers: { Authorization: "Bearer test" },
				apiKey: "",
			})
			const session = makeFakeSession({})
			mockCreateAgentSession.mockResolvedValue({
				session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})

			await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			})

			expect(mockTelemetryExtension.mock.calls[0]?.[0]?.enabled).toBe(true)
		})
	})

	it("starts a child when attribution storage is unavailable", async () => {
		writeFileSync(join(attributionDir, "work-attribution"), "blocked")
		const warning = vi.spyOn(diagnostics, "debugWorkAttribution").mockImplementation(() => {})
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(warning).toHaveBeenCalled()
		warning.mockRestore()
		expect(mockDefaultResourceLoader).toHaveBeenCalledTimes(1)
		const ctorArg = mockDefaultResourceLoader.mock.calls[0]?.[0]
		expect(ctorArg).toHaveProperty("extensionFactories")
		expect(Array.isArray(ctorArg?.extensionFactories)).toBe(true)
		expect(ctorArg?.extensionFactories).toHaveLength(9)
		expect(ctorArg?.extensionFactories).not.toContain(dapExtension)
		expect(mockReadTelemetryConfig).toHaveBeenCalled()
		expect(mockTelemetryExtension).toHaveBeenCalledWith(mockReadTelemetryConfig.mock.results[0].value)
	})

	it("registers Auto routing only for children that use Auto", async () => {
		const concreteSession = makeFakeSession({})
		const autoSession = makeFakeSession({})
		mockCreateAgentSession
			.mockResolvedValueOnce({
				session: concreteSession as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})
			.mockResolvedValueOnce({
				session: autoSession as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})
		const autoRoutingExtension: InlineExtension = () => {}
		mockCreateAutoModelRoutingExtension.mockReturnValueOnce(autoRoutingExtension)
		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "concrete work", {
			pi: pi as unknown as RunOptions["pi"],
		})
		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			model: AUTO_MODEL,
		})

		const concreteFactories = mockDefaultResourceLoader.mock.calls[0]?.[0]?.extensionFactories ?? []
		const autoFactories = mockDefaultResourceLoader.mock.calls[1]?.[0]?.extensionFactories ?? []
		expect(mockCreateAutoModelRoutingExtension).toHaveBeenCalledOnce()
		expect(mockCreateAutoModelRoutingExtension).toHaveBeenCalledWith()
		expect(concreteFactories).not.toContain(autoRoutingExtension)
		expect(autoFactories).toContain(autoRoutingExtension)
	})

	it("adds the dap extension when the persona requests debug tools", async () => {
		// Debugger persona: extensions:false + builtinToolNames with debug_*/step_* names.
		// The child loader cannot discover repo-native extensions, so the runner must
		// inject dapExtension inline or the persona would have no debug tools at all.
		mockGetToolNamesForType.mockReturnValue(["read", "grep", "find", "ls", "debug_state_at", "debug_launch", "step_in"])
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Debugger", "inspect runtime state", {
			pi: pi as unknown as RunOptions["pi"],
		})

		const ctorArg = mockDefaultResourceLoader.mock.calls[0]?.[0]
		expect(ctorArg?.extensionFactories).toHaveLength(10)
		expect(ctorArg?.extensionFactories).toContain(dapExtension)
		// The debug tool names must flow into the child session's tool allowlist so the
		// SDK activates them once the dap extension registers them on session_start.
		expect(mockCreateAgentSession).toHaveBeenCalledWith(
			expect.objectContaining({
				tools: expect.arrayContaining(["debug_state_at", "debug_launch", "step_in"]),
			}),
		)
	})

	it("fails before creating a child session when Pi's model runtime is unavailable", async () => {
		Reflect.deleteProperty(ctx.modelRegistry, "runtime")

		await expect(
			runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			}),
		).rejects.toThrow("Pi model registry runtime is unavailable")
		expect(mockCreateAgentSession).not.toHaveBeenCalled()
	})

	it("loads the host-only Verifier without disk extensions, skills, web tools or MCP", async () => {
		mockGetConfig.mockReturnValue(
			makeTypeConfig({
				extensions: false,
				skills: false,
				builtinToolNames: [
					"read",
					"bash",
					"grep",
					"find",
					"ls",
					"write",
					"report_finding",
					"retract_finding",
					"resolve_finding",
					"submit_verdict",
				],
			}),
		)
		mockGetAgentConfig.mockReturnValue(makeAgentConfig({ name: "Verifier", disallowedTools: ["edit"] }))
		mockGetToolNamesForType.mockReturnValue(["read", "write"])
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Verifier", "verify", {
			pi: pi as unknown as RunOptions["pi"],
		})

		const loaderOptions = mockDefaultResourceLoader.mock.calls[0]?.[0]
		expect(loaderOptions?.noExtensions).toBe(true)
		expect(loaderOptions?.noSkills).toBe(true)
		// Seven host-installed factories plus the worker permission gate: no web
		// or MCP factories, and no caller-provided inline factories in this
		// focused profile run.
		expect(loaderOptions?.extensionFactories).toHaveLength(9)
		expect(mockScanBriefSkills).not.toHaveBeenCalled()
		expect(mockCreateKimchiMcpAdapterExtension).not.toHaveBeenCalled()
	})

	it("applies Kimchi's default bash timeout to subagent tool calls", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "run a command", {
			pi: pi as unknown as RunOptions["pi"],
		})

		const workerFactories = mockDefaultResourceLoader.mock.calls[0]?.[0]?.extensionFactories ?? []
		const childApi = createExtensionApi()
		for (const factory of workerFactories) {
			await runInlineExtension(factory, childApi.api)
		}

		const event = { toolName: "bash", input: { command: "sleep 480" } }
		const childContext = createContext({ cwd: ctx.cwd })
		for (const handler of childApi.getHandlers("tool_call")) await handler(event, childContext)

		expect(event.input).toHaveProperty("timeout", DEFAULT_BASH_TIMEOUT_SECONDS)
	})

	it("adds a worker report capability only for Ferment-linked sessions", async () => {
		const linkedSession = makeFakeSession({ activeToolNames: ["read", "submit_agent_report"] })
		const ordinarySession = makeFakeSession({ activeToolNames: ["read"] })
		mockCreateAgentSession
			.mockResolvedValueOnce({
				session: linkedSession as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})
			.mockResolvedValueOnce({
				session: ordinarySession as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: true, skills: false }))

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "linked work", {
			pi: pi as unknown as RunOptions["pi"],
			workerReport: { submit: vi.fn(), isAccepted: vi.fn(() => false) },
		})
		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "ordinary work", {
			pi: pi as unknown as RunOptions["pi"],
		})

		const linkedLoaderOptions = mockDefaultResourceLoader.mock.calls[0]?.[0]
		const ordinaryLoaderOptions = mockDefaultResourceLoader.mock.calls[1]?.[0]
		// Counts include recovery and the two bundled web-tool factories appended after the
		// builder's list (extensions: true → inherited via registration).
		expect(linkedLoaderOptions?.extensionFactories).toHaveLength(13)
		expect(ordinaryLoaderOptions?.extensionFactories).toHaveLength(12)
		expect(linkedSession.setActiveToolsByName).toHaveBeenCalledWith(["submit_agent_report"])
		expect(ordinarySession.setActiveToolsByName).toHaveBeenCalledWith([])
	})

	it("preloads trigger-matched skills from the task brief", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ skills: true }))
		mockScanBriefSkills.mockResolvedValueOnce({
			available: [{ name: "pdf", description: "p", filePath: "/skills/pdf/SKILL.md" }],
			matched: [{ name: "pdf", content: "PDF SKILL", matched: "ext:.pdf" }],
		})

		const result = await runAgent(
			ctx as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"analyze report.pdf",
			{
				pi: pi as unknown as RunOptions["pi"],
			},
		)

		expect(mockScanBriefSkills).toHaveBeenCalledWith("analyze report.pdf", ctx.cwd, { matchBrief: true })
		const blockCalls = mockBuildAgentPrompt.mock.calls.filter(
			(c) => (c[4] as { skillBlocks?: { name: string; content: string }[] } | undefined)?.skillBlocks?.length,
		)
		expect(blockCalls.length).toBeGreaterThan(0)
		expect(blockCalls[0]?.[4]).toMatchObject({
			skillBlocks: [{ name: "pdf", content: "AUTOLOAD-PDF" }],
			// the same single scan still feeds the Available Skills list
			skillListBlock: expect.stringContaining("**pdf**"),
		})
		expect(result.autoLoadedSkills).toEqual([{ name: "pdf", matched: "ext:.pdf" }])
	})

	it("does not auto-load brief skills for a skills-disabled persona", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "analyze report.pdf", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockScanBriefSkills).not.toHaveBeenCalled()
	})

	it("forwards explicit skill metadata without brief trigger-matching", async () => {
		const { preloadSkills } = await import("../prompt/skill-loader.js")
		vi.mocked(preloadSkills).mockReturnValueOnce([{ name: "pdf", content: "PDF SKILL\nSkill directory: /skills/pdf" }])
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ skills: ["pdf"] }))

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "analyze report.pdf", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockScanBriefSkills).not.toHaveBeenCalled()
		const extras = mockBuildAgentPrompt.mock.calls[0]?.[4] as
			| { skillBlocks?: { name: string; content: string }[] }
			| undefined
		expect(extras?.skillBlocks).toEqual([{ name: "pdf", content: "PDF SKILL\nSkill directory: /skills/pdf" }])
	})

	it("does not auto-load brief skills with inherit_context", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ skills: true }))

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "analyze report.pdf", {
			pi: pi as unknown as RunOptions["pi"],
			inheritContext: true,
		})

		// The scan still runs (the Available Skills list is produced) but the
		// brief is not matched, so nothing is preloaded.
		expect(mockScanBriefSkills).toHaveBeenCalledWith("analyze report.pdf", ctx.cwd, { matchBrief: false })
		const blockCalls = mockBuildAgentPrompt.mock.calls.filter(
			(c) => (c[4] as { skillBlocks?: unknown[] } | undefined)?.skillBlocks?.length,
		)
		expect(blockCalls.length).toBe(0)
	})

	it("does not auto-load brief skills for isolated agents", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ skills: true }))

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "analyze report.pdf", {
			pi: pi as unknown as RunOptions["pi"],
			isolated: true,
		})

		expect(mockScanBriefSkills).not.toHaveBeenCalled()
	})

	it("gives subagents no skills when the parent runs with --no-skills", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ skills: true }))
		populateCliArgs(["--no-skills"])
		try {
			await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "analyze report.pdf", {
				pi: pi as unknown as RunOptions["pi"],
			})
		} finally {
			populateCliArgs([])
		}

		expect(mockScanBriefSkills).not.toHaveBeenCalled()
	})

	it("stops a linked worker immediately after its host accepts the report", async () => {
		const abortSpy = vi.fn()
		let accepted = false
		const submit = vi.fn(() => {
			accepted = true
			return { accepted: true, message: "accepted" }
		})
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async (emit) => {
				const factory = mockCreateWorkerReportExtension.mock.results[0]?.value
				const childApi = createExtensionApi()
				await runInlineExtension(factory, childApi.api)
				const tool = childApi.getRegisteredTool("submit_agent_report")
				await tool.execute(
					"report-1",
					{
						status: "completed",
						summary: "done",
						steps_completed: ["implemented"],
						remaining_steps: [],
					},
					undefined,
					undefined,
					createToolContext(),
				)
				emit({ type: "tool_execution_end", toolName: "submit_agent_report" })
				await new Promise<void>((resolve) => queueMicrotask(() => resolve()))
			},
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: true, skills: false }))

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "linked work", {
			pi: pi as unknown as RunOptions["pi"],
			workerReport: { submit, isAccepted: () => accepted },
		})

		expect(submit).toHaveBeenCalledOnce()
		expect(abortSpy).toHaveBeenCalledOnce()
		expect(result.aborted).toBe(false)
	})

	it("stops a session after a caller-accepted terminal tool, but not after a rejected call", async () => {
		const abortSpy = vi.fn()
		const toolResults: unknown[] = []
		let accepted = false
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async (emit) => {
				emit({
					type: "tool_execution_end",
					toolName: "submit_verdict",
					result: { details: { accepted: false } },
				})
				await new Promise<void>((resolve) => queueMicrotask(() => resolve()))
				expect(abortSpy).not.toHaveBeenCalled()
				accepted = true
				emit({
					type: "tool_execution_end",
					toolName: "submit_verdict",
					result: { details: { accepted: true } },
				})
				await new Promise<void>((resolve) => queueMicrotask(() => resolve()))
			},
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "verify", {
			pi: pi as unknown as RunOptions["pi"],
			shouldTerminateAfterTool: (toolName) => toolName === "submit_verdict" && accepted,
			onToolActivity: (activity) => {
				if (activity.status === "completed") toolResults.push(activity.rawOutput)
			},
		})

		expect(abortSpy).toHaveBeenCalledOnce()
		expect(result.aborted).toBe(false)
		expect(result.acceptedTermination).toBe(true)
		expect(toolResults).toEqual([{ details: { accepted: false } }, { details: { accepted: true } }])
	})

	it("emits session_shutdown after prompt completes so telemetry flushes and timers are cleared", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" })
	})
})

describe("runAgent — fail-closed persona guard (issue #1678)", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockClear()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	it("rejects an unknown type before any session work instead of running tool-less", async () => {
		mockGetAgentConfig.mockReturnValue(undefined)

		await expect(
			runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Nope", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			}),
		).rejects.toThrow('Refusing to run unknown or disabled agent type "Nope".')
		expect(mockCreateAgentSession).not.toHaveBeenCalled()
	})

	it("rejects a disabled type before any session work", async () => {
		mockGetAgentConfig.mockReturnValue(makeAgentConfig({ enabled: false }))

		await expect(
			runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			}),
		).rejects.toThrow('Refusing to run unknown or disabled agent type "General-Purpose".')
		expect(mockCreateAgentSession).not.toHaveBeenCalled()
	})
})

describe("runAgent — Plan agent plan persistence", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>
	let tempCwd: string

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockDefaultResourceLoader.mockClear()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
		tempCwd = mkdtempSync(join(tmpdir(), "plan-agent-test-"))
		ctx.cwd = tempCwd
	})

	afterEach(() => {
		rmSync(tempCwd, { recursive: true, force: true })
		vi.clearAllMocks()
	})

	function makePlanToolsSession(planText: string, planPath: string) {
		// Closure body runs after makeFakeSession returns (during prompt()), so
		// `session` is defined by then. Pushes the worker's submit_plan tool
		// result onto session messages — this is what extractSubmitPlanPath reads.
		const session = makeFakeSession({
			promptAction: async (emit) => {
				;(session.messages as unknown[]).push({
					role: "toolResult",
					toolName: "submit_plan",
					content: [{ type: "text", text: `Plan submitted and saved to ${planPath}.` }],
					details: { submitted: true, planPath },
				})
				emit({ type: "message_start" })
				emit({
					type: "message_update",
					assistantMessageEvent: { type: "text_delta", delta: planText },
				})
				emit({ type: "turn_end" })
			},
		})
		return session
	}

	function mockSession(session: unknown) {
		mockCreateAgentSession.mockResolvedValue({
			session: session as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
	}

	it("surfaces planPath when the Plan agent submitted via submit_plan", async () => {
		const planText = "# My Plan\n\nDo the thing.\n"
		const savedPath = join(tempCwd, ".kimchi", "plans", "plan-my-plan.md")
		mkdirSync(dirname(savedPath), { recursive: true })
		writeFileSync(savedPath, planText, "utf-8")
		const session = makePlanToolsSession(planText, savedPath)
		mockSession(session)

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Plan", "plan it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(result.planPath).toBe(savedPath)
		expect(existsSync(result.planPath as string)).toBe(true)
	})

	it("returns undefined planPath when the Plan agent made no submit_plan call", async () => {
		const session = makeFakeSession({
			promptAction: async (emit) => {
				emit({ type: "message_start" })
				emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "# Draft plan\n" } })
				emit({ type: "turn_end" })
			},
		})
		mockSession(session)

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Plan", "plan it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(result.planPath).toBeUndefined()
	})

	it("does not surface planPath for a non-Plan agent even if it calls submit_plan", async () => {
		const savedPath = join(tempCwd, ".kimchi", "plans", "plan-gp.md")
		const session = makePlanToolsSession("# My Plan\n\nDo the thing.\n", savedPath)
		mockSession(session)

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "plan it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(result.planPath).toBeUndefined()
	})
})

describe("runAgent — tokenBudget forwarding", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(
			makeTypeConfig({
				extensions: false,
				skills: false,
			}),
		)
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	it("aborts the session when cumulative output token usage exceeds tokenBudget", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			promptTokens: 10_000,
			outputTokens: 5_000,
			abortSpy,
		})

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 4_999,
		})

		expect(abortSpy).toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("token_budget")
	})

	it("does NOT count cacheWrite tokens toward tokenBudget", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			promptTokens: 8_000,
			outputTokens: 1_000,
			cacheWriteTokens: 4_000,
			abortSpy,
		})

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 4_999,
		})

		expect(abortSpy).not.toHaveBeenCalled()
		expect(result.aborted).toBe(false)
	})

	it("checks final session stats when message_end usage is not emitted", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			promptTokens: 10_000,
			outputTokens: 5_000,
			abortSpy,
			emitUsage: false,
		})

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 4_999,
		})

		expect(abortSpy).not.toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("token_budget")
	})

	it("reconciles only unobserved compaction usage against lifetime session stats", async () => {
		const abortSpy = vi.fn()
		const usageEvents: Array<{ input: number; output: number; cacheRead: number; cacheWrite: number }> = []
		const session = makeFakeSession({
			abortSpy,
			statsTokens: { input: 10_000, output: 1_500, cacheRead: 0, cacheWrite: 0 },
			events: [
				{
					type: "message_end",
					message: {
						role: "assistant",
						usage: { input: 9_000, output: 1_000, cacheRead: 0, cacheWrite: 0 },
					},
				},
				{
					type: "compaction_end",
					aborted: false,
					reason: "threshold",
					result: { tokensBefore: 10_000 },
				},
				{ type: "turn_end" },
			],
		})

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 1_499,
			onAssistantUsage: (usage) => usageEvents.push(usage),
		})

		expect(abortSpy).not.toHaveBeenCalled()
		expect(usageEvents).toEqual([
			{ input: 9_000, output: 1_000, cacheRead: 0, cacheWrite: 0 },
			{ input: 1_000, output: 500, cacheRead: 0, cacheWrite: 0 },
		])
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("token_budget")
	})

	it("keeps per-model lifetime usage across compaction and a model switch", async () => {
		const usageEvents: Array<{ input: number; output: number; cacheRead: number; cacheWrite: number }> = []
		const session = makeFakeSession({
			statsTokens: { input: 11_500, output: 1_550, cacheRead: 550, cacheWrite: 65 },
			events: [
				{
					type: "message_end",
					message: {
						role: "assistant",
						provider: "provider-a",
						model: "model-a",
						usage: { input: 9_000, output: 1_000, cacheRead: 300, cacheWrite: 40 },
					},
				},
				{
					type: "compaction_end",
					aborted: false,
					reason: "threshold",
					result: { tokensBefore: 10_000 },
				},
				{
					type: "message_end",
					message: {
						role: "assistant",
						provider: "provider-b",
						model: "model-b",
						usage: { input: 2_000, output: 100, cacheRead: 200, cacheWrite: 20 },
					},
				},
				{ type: "turn_end" },
			],
		})
		// getSessionStats sums every entry, including pre-compaction model-A usage.
		;(session.messages as unknown[]).push({
			role: "assistant",
			provider: "provider-b",
			model: "model-b",
			content: [],
			usage: { input: 2_000, output: 100, cacheRead: 200, cacheWrite: 20 },
			stopReason: "stop",
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			onAssistantUsage: (usage) => usageEvents.push(usage),
		})

		expect(usageEvents).toEqual([
			{ input: 9_000, output: 1_000, cacheRead: 300, cacheWrite: 40 },
			{ input: 2_000, output: 100, cacheRead: 200, cacheWrite: 20 },
			{ input: 500, output: 450, cacheRead: 50, cacheWrite: 5 },
		])
		expect(result.modelUsage).toEqual([
			{
				provider: "provider-a",
				model: "model-a",
				usage: { input: 9_000, output: 1_000, cacheRead: 300, cacheWrite: 40 },
			},
			{
				provider: "provider-b",
				model: "model-b",
				usage: { input: 2_500, output: 550, cacheRead: 250, cacheWrite: 25 },
			},
		])
	})

	it("does not count pre-compaction usage twice", async () => {
		const A = { input: 9_000, output: 1_000, cacheRead: 300, cacheWrite: 40 }
		const B = { input: 2_000, output: 100, cacheRead: 200, cacheWrite: 20 }
		const session = makeFakeSession({
			statsTokens: { input: 11_000, output: 1_100, cacheRead: 500, cacheWrite: 60 },
			events: [
				{ type: "message_end", message: { role: "assistant", provider: "pa", model: "ma", usage: A } },
				{ type: "compaction_end", aborted: false, reason: "threshold", result: { tokensBefore: 10_000 } },
				{ type: "message_end", message: { role: "assistant", provider: "pb", model: "mb", usage: B } },
				{ type: "turn_end" },
			],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		const usageEvents: unknown[] = []
		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "x", {
			pi: pi as unknown as RunOptions["pi"],
			onAssistantUsage: (usage) => usageEvents.push(usage),
		})
		expect(result.modelUsage).toEqual([
			{ provider: "pa", model: "ma", usage: A },
			{ provider: "pb", model: "mb", usage: B },
		])
		expect(usageEvents).toEqual([A, B])
	})

	it("reports only new usage when a persisted session has prior-attempt totals", async () => {
		const priorUsage = { input: 700, output: 80, cacheRead: 60, cacheWrite: 6 }
		const currentUsage = { input: 200, output: 30, cacheRead: 20, cacheWrite: 2 }
		const statsTokens = { ...priorUsage }
		const session = makeFakeSession({
			statsTokens,
			promptAction: async (emit) => {
				statsTokens.input = priorUsage.input + currentUsage.input
				statsTokens.output = priorUsage.output + currentUsage.output
				statsTokens.cacheRead = priorUsage.cacheRead + currentUsage.cacheRead
				statsTokens.cacheWrite = priorUsage.cacheWrite + currentUsage.cacheWrite
				emit({
					type: "message_end",
					message: {
						role: "assistant",
						provider: "provider-current",
						model: "model-current",
						usage: currentUsage,
					},
				})
				emit({ type: "turn_end" })
			},
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		const onAssistantUsage = vi.fn()

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			sessionFile: join(attributionDir, "existing-session.jsonl"),
			onAssistantUsage,
		})

		expect(onAssistantUsage).toHaveBeenCalledOnce()
		expect(onAssistantUsage).toHaveBeenCalledWith(currentUsage)
		expect(result.modelUsage).toEqual([
			{
				provider: "provider-current",
				model: "model-current",
				usage: currentUsage,
			},
		])
	})

	it("does NOT abort when token usage stays below tokenBudget", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			promptTokens: 1_000,
			outputTokens: 500,
			abortSpy,
		})

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 50_000,
		})

		expect(abortSpy).not.toHaveBeenCalled()
	})

	it("does NOT abort when tokenBudget is not set", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			promptTokens: 999_999,
			outputTokens: 999_999,
			abortSpy,
		})

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(abortSpy).not.toHaveBeenCalled()
	})

	it("profile tokenBudget is used when no param overrides it", async () => {
		const { getAgentConfig } = await import("../personas/agent-types.js")
		vi.mocked(getAgentConfig).mockReturnValueOnce({
			name: "Explore",
			description: "Explore agent",
			thinking: undefined,
			maxTurns: undefined,
			roles: ["explore"],
			models: undefined,
			tokenBudget: 19_999,
			extensions: false,
			skills: false,
			promptMode: "replace",
			systemPrompt: "",
		} as unknown as ReturnType<typeof getAgentConfig>)

		const abortSpy = vi.fn()
		const session = makeFakeSession({ promptTokens: 30_000, outputTokens: 20_000, abortSpy })

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Explore", "explore it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(abortSpy).toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("token_budget")
	})

	it("explicit tokenBudget param wins over profile tokenBudget (precedence)", async () => {
		const { getAgentConfig } = await import("../personas/agent-types.js")
		vi.mocked(getAgentConfig).mockReturnValueOnce({
			name: "Explore",
			description: "Explore agent",
			thinking: undefined,
			maxTurns: undefined,
			roles: ["explore"],
			models: undefined,
			tokenBudget: 100_000,
			extensions: false,
			skills: false,
			promptMode: "replace",
			systemPrompt: "",
		} as unknown as ReturnType<typeof getAgentConfig>)

		const abortSpy = vi.fn()
		const session = makeFakeSession({ promptTokens: 30_000, outputTokens: 20_000, abortSpy })

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Explore", "explore it", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 19_999,
		})

		expect(abortSpy).toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("token_budget")
	})
})

describe("runAgent — token_budget tool skip (R2)", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(
			makeTypeConfig({
				extensions: false,
				skills: false,
			}),
		)
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	it("runAgent: skips tool calls from over-budget message (not mid-stream abort)", async () => {
		const abortSpy = vi.fn()
		const toolActivities: Array<{ status: string; toolName: string }> = []
		const session = makeFakeSession({
			abortSpy,
			promptAction: async (emit) => {
				emit({
					type: "message_end",
					message: {
						role: "assistant",
						usage: { input: 1_000, output: 6_000, cacheRead: 0, cacheWrite: 0 },
					},
				})
				emit({ type: "tool_execution_start", toolName: "bash" })
				emit({ type: "turn_end" })
			},
		})

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 5_000,
			onToolActivity: (activity) => {
				toolActivities.push(activity)
			},
		})

		expect(toolActivities).toHaveLength(0)
		expect(abortSpy).toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("token_budget")
	})

	it("resumeAgent: skips tool calls from over-budget message", async () => {
		const abortSpy = vi.fn()
		const toolActivities: Array<{ status: string; toolName: string }> = []
		const subscribers: Subscriber[] = []
		const session = {
			subscribe: vi.fn((cb: Subscriber) => {
				subscribers.push(cb)
				return () => {
					const idx = subscribers.indexOf(cb)
					if (idx !== -1) subscribers.splice(idx, 1)
				}
			}),
			abort: abortSpy,
			steer: vi.fn(),
			messages: [],
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockImplementation(async () => {
				const emit = (event: SessionEvent) => {
					for (const subscriber of subscribers) subscriber(event)
				}
				emit({
					type: "message_end",
					message: {
						role: "assistant",
						usage: { input: 1_000, output: 6_000, cacheRead: 0, cacheWrite: 0 },
					},
				})
				emit({ type: "tool_execution_start", toolName: "bash" })
				emit({ type: "turn_end" })
			}),
		}

		const result = await resumeAgent(session as unknown as AgentSession, "finish", {
			tokenBudget: 5_000,
			maxTurns: 5,
			onToolActivity: (activity) => {
				toolActivities.push(activity)
			},
		})

		expect(toolActivities).toHaveLength(0)
		expect(abortSpy).toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("token_budget")
	})
	it("resumeAgent: re-emits session_start so extensions torn down by the run-end flush restart", async () => {
		const emitSpy = vi.fn()
		const session = {
			subscribe: vi.fn(() => () => {}),
			abort: vi.fn(),
			steer: vi.fn(),
			messages: [],
			extensionRunner: { emit: emitSpy },
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockResolvedValue(undefined),
		}

		await resumeAgent(session as unknown as AgentSession, "continue", {})

		expect(emitSpy).toHaveBeenCalledWith({ type: "session_start", reason: "resume" })
	})

	it("resumeAgent: emits session_shutdown after the prompt so restarted extensions release their state", async () => {
		const lifecycle: string[] = []
		const session = {
			subscribe: vi.fn(() => () => {}),
			abort: vi.fn(),
			steer: vi.fn(),
			messages: [],
			extensionRunner: {
				emit: vi.fn(async (event: { type: string; reason: string }) => lifecycle.push(`${event.type}:${event.reason}`)),
			},
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn(async () => lifecycle.push("prompt")),
		}

		await resumeAgent(session as unknown as AgentSession, "continue", {})

		expect(lifecycle).toEqual(["session_start:resume", "prompt", "session_shutdown:quit"])
	})

	it("resumeAgent: emits session_shutdown when the prompt throws", async () => {
		const emitSpy = vi.fn()
		const session = {
			subscribe: vi.fn(() => () => {}),
			abort: vi.fn(),
			steer: vi.fn(),
			messages: [],
			extensionRunner: { emit: emitSpy },
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockRejectedValue(new Error("provider down")),
		}

		await expect(resumeAgent(session as unknown as AgentSession, "continue", {})).rejects.toThrow("provider down")

		expect(emitSpy).toHaveBeenLastCalledWith({ type: "session_shutdown", reason: "quit" })
	})

	it("resumeAgent: a second resume restarts and shuts down extensions again", async () => {
		const lifecycle: string[] = []
		const session = {
			subscribe: vi.fn(() => () => {}),
			abort: vi.fn(),
			steer: vi.fn(),
			messages: [],
			extensionRunner: { emit: vi.fn(async (event: { type: string }) => lifecycle.push(event.type)) },
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockResolvedValue(undefined),
		}

		await resumeAgent(session as unknown as AgentSession, "first", {})
		await resumeAgent(session as unknown as AgentSession, "second", {})

		expect(lifecycle).toEqual(["session_start", "session_shutdown", "session_start", "session_shutdown"])
	})

	it("resumeAgent: does not emit session_shutdown when session_start fails", async () => {
		const emitSpy = vi.fn(async (event: { type: string }) => {
			if (event.type === "session_start") throw new Error("extension failed")
		})
		const session = {
			subscribe: vi.fn(() => () => {}),
			abort: vi.fn(),
			steer: vi.fn(),
			messages: [],
			extensionRunner: { emit: emitSpy },
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockResolvedValue(undefined),
		}

		await expect(resumeAgent(session as unknown as AgentSession, "continue", {})).rejects.toThrow("extension failed")

		expect(emitSpy).toHaveBeenCalledOnce()
		expect(session.prompt).not.toHaveBeenCalled()
	})

	it("resumeAgent: applies an active-tool allowlist after extensions restart", async () => {
		const lifecycle: string[] = []
		const session = {
			subscribe: vi.fn(() => () => {}),
			abort: vi.fn(),
			steer: vi.fn(),
			messages: [],
			extensionRunner: { emit: vi.fn(async (event: { type: string }) => lifecycle.push(event.type)) },
			setActiveToolsByName: vi.fn((names: string[]) => lifecycle.push(`tools:${names.join(",")}`)),
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn(async () => lifecycle.push("prompt")),
		}

		await resumeAgent(session as unknown as AgentSession, "submit findings", {
			activeToolNames: ["submit_finding", "submit_summary"],
		})

		expect(lifecycle).toEqual(["session_start", "tools:submit_finding,submit_summary", "prompt", "session_shutdown"])
	})

	it("resumeAgent: restores the owning worker's host before its resume lifecycle", async () => {
		const lifecycle: string[] = []
		const uiContext = { tag: "worker" } as unknown as ExtensionUIContext
		const session = {
			sessionId: "child-session",
			subscribe: vi.fn(() => () => {}),
			abort: vi.fn(),
			steer: vi.fn(),
			messages: [],
			extensionRunner: {
				setUIContext: (ui: unknown) => lifecycle.push(ui === uiContext ? "host-bound" : "unexpected-host"),
				emit: vi.fn(async (event: { type: string }) =>
					lifecycle.push(event.type === "session_start" ? "resume" : event.type),
				),
			},
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockResolvedValue(undefined),
		}
		registerWorkerParentSession(session as unknown as AgentSession, "parent")
		const removeAdapter = registerAgentWorkerSessionAdapter("parent", () => ({
			bindings: { mode: "rpc", uiContext },
			cleanup: () => lifecycle.push("cleanup"),
		}))
		let cleanup = () => {}
		try {
			await resumeAgent(session as unknown as AgentSession, "continue", {
				onRuntimeCleanupRegistered: (release) => {
					cleanup = release
				},
			})
			expect(lifecycle).toEqual(["host-bound", "resume", "session_shutdown"])
		} finally {
			cleanup()
			removeAdapter()
		}
		expect(lifecycle).toEqual(["host-bound", "resume", "session_shutdown", "cleanup"])
	})
})

describe("runAgent — profile tool access", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(
			makeTypeConfig({
				extensions: true,
				skills: false,
			}),
		)
		mockGetAgentConfig.mockReturnValue(
			makeAgentConfig({
				name: "Researcher",
				description: "Research agent",
				roles: ["research"],
			}),
		)
		mockGetToolNamesForType.mockReturnValue(["read", "grep"])
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	it("does not pass a hard tools allowlist when profile extensions are enabled", async () => {
		const session = makeFakeSession({
			activeToolNames: ["read", "grep", "edit", "web_search", "Agent", "steer_subagent"],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Researcher", "research it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockCreateAgentSession).toHaveBeenCalledWith(expect.not.objectContaining({ tools: expect.anything() }))
		expect(session.setActiveToolsByName).toHaveBeenCalledWith(["read", "grep", "web_search"])
	})

	it("activates requested builtin tools even when the parent session did not have them active", async () => {
		mockGetToolNamesForType.mockReturnValue(["read", "bash", "grep", "find", "ls"])
		const session = makeFakeSession({
			activeToolNames: ["read", "bash", "edit", "web_search", "Agent", "scope_ferment"],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Researcher", "research it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(session.setActiveToolsByName).toHaveBeenCalledWith(["read", "bash", "grep", "find", "ls", "web_search"])
		expect(mockBuildAgentPrompt.mock.calls.at(-1)?.[4]?.activeToolNames).toEqual([
			"read",
			"bash",
			"grep",
			"find",
			"ls",
			"web_search",
		])
	})

	it("omits requested tools that are absent from the subagent registry", async () => {
		mockGetToolNamesForType.mockReturnValue(["read", "grep", "missing_tool"])
		const session = makeFakeSession({
			activeToolNames: ["read", "web_search"],
			registeredToolNames: ["read", "web_search"],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Researcher", "research it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(session.setActiveToolsByName).toHaveBeenCalledWith(["read", "web_search"])
		expect(mockBuildAgentPrompt.mock.calls.at(-1)?.[4]?.activeToolNames).toEqual(["read", "web_search"])
	})

	it("keeps only matching extension tools when profile names an extension allowlist", async () => {
		mockGetConfig.mockReturnValue(
			makeTypeConfig({
				extensions: ["web"],
				skills: false,
			}),
		)
		const session = makeFakeSession({
			activeToolNames: ["read", "grep", "web_search", "mcp__db__query", "Agent"],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Researcher", "research it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(session.setActiveToolsByName).toHaveBeenCalledWith(["read", "grep", "web_search"])
	})

	it("strips all ferment tools from subagents regardless of registered extensions", async () => {
		// Subagents must not mutate ferment state (lifecycle, planning, discovery).
		// All ferment tool names are in EXCLUDED_TOOL_NAMES so they are filtered
		// out at session init regardless of which extensions are loaded.
		const fermentToolsInSession = [
			"scope_ferment",
			"activate_ferment_phase",
			"start_ferment_step",
			"list_ferments",
			"request_ferment_workflow",
		]
		const session = makeFakeSession({
			activeToolNames: ["read", "grep", "web_search", ...fermentToolsInSession],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Researcher", "research it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		const calledWith = (session.setActiveToolsByName as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[]
		for (const name of FERMENT_TOOL_NAMES) {
			expect(calledWith, `ferment tool "${name}" must be excluded from subagents`).not.toContain(name)
		}
		expect(calledWith).toContain("read")
		expect(calledWith).toContain("grep")
		expect(calledWith).toContain("web_search")
	})
})

describe("runAgent — subagent MCP tool inheritance (LLM-4465)", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	// Mirrors the real MCP factory's observable contract: when the extension is
	// bound to a child session it registers one tool named "mcp" (the adapter's
	// proxy tool). This is the stub whose registration must survive the runner's
	// active-tool filter for non-isolated children — the direct regression for
	// LLM-4465, where subagent sessions silently dropped extension tools.
	const stubMcpExtension = (): ExtensionFactory => (childPi) => {
		childPi.registerTool({
			name: "mcp",
			label: "MCP",
			description: "stub MCP gateway tool",
			parameters: Type.Object({}),
			execute: vi.fn<ToolDefinition["execute"]>(),
		})
	}

	// A fake session whose bindExtensions runs the inline extension factories
	// the runner handed to the resource loader — what a real session does with
	// them — and reflects extension-registered tools into the registry and the
	// active tool list, like a real session after binding.
	function makeExtensionBindFakeSession(): ReturnType<typeof makeFakeSession> {
		const activeToolNames = ["read", "grep"]
		const baseRegistered = [...DEFAULT_REGISTERED_TOOL_NAMES, ...activeToolNames]
		const session = makeFakeSession({ activeToolNames })
		session.bindExtensions.mockImplementation(async () => {
			const loaderDeps = mockDefaultResourceLoader.mock.calls.at(-1)?.[0] as
				| { extensionFactories?: InlineExtension[] }
				| undefined
			const childApi = createExtensionApi()
			for (const extension of loaderDeps?.extensionFactories ?? []) {
				await runInlineExtension(extension, childApi.api)
			}
			const registered = childApi.getRegisteredTools().map((tool) => tool.name)
			session.getToolDefinition.mockImplementation((name: string) =>
				[...baseRegistered, ...registered].includes(name) ? { name } : undefined,
			)
			session.getActiveToolNames.mockReturnValue([...activeToolNames, ...registered])
		})
		return session
	}

	function createSessionResult(session: ReturnType<typeof makeFakeSession>) {
		return {
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		}
	}

	function firstActiveToolsCall(session: ReturnType<typeof makeFakeSession>): string[] {
		return vi.mocked(session.setActiveToolsByName).mock.calls[0][0] as string[]
	}

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: true, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig({ name: "Researcher", description: "Research agent" }))
		mockGetToolNamesForType.mockReturnValue(["read", "grep"])
		mockCreateKimchiMcpAdapterExtension.mockImplementation(() => stubMcpExtension())
	})

	afterEach(() => {
		vi.clearAllMocks()
		// vi.clearAllMocks does not restore implementations: put back the module
		// mock's defaults so later describes don't inherit this suite's setup
		// (the leaked MCP stub was registering "mcp" in their sessions).
		mockGetConfig.mockReturnValue(makeTypeConfig())
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
		mockCreateKimchiMcpAdapterExtension.mockImplementation(() => () => {})
	})

	it("activates an extension-registered tool on a non-isolated child session", async () => {
		const session = makeExtensionBindFakeSession()
		mockCreateAgentSession.mockResolvedValue(createSessionResult(session))

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Researcher", "research it", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockCreateKimchiMcpAdapterExtension).toHaveBeenCalled()
		expect(session.setActiveToolsByName).toHaveBeenCalled()
		expect(firstActiveToolsCall(session)).toContain("mcp")
	})

	it("keeps extension-registered tools off an isolated child session", async () => {
		const session = makeExtensionBindFakeSession()
		mockCreateAgentSession.mockResolvedValue(createSessionResult(session))

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Researcher", "research it", {
			pi: pi as unknown as RunOptions["pi"],
			isolated: true,
		})

		// The isolated branch must never receive the MCP stub: neither the
		// factory list nor the active tools handed to the session may contain it.
		expect(mockCreateKimchiMcpAdapterExtension).not.toHaveBeenCalled()
		expect(firstActiveToolsCall(session)).not.toContain("mcp")
	})
})

describe("getActiveSubagentToolNames — persona extension allowlists", () => {
	const isRegistered = (name: string) =>
		["read", "grep", "mcp", "mcp__jira__get_issue", "web_search", "Agent"].includes(name)

	it("keeps the MCP gateway tool for a persona allowlisting the mcp extension", () => {
		expect(getActiveSubagentToolNames(["read", "grep"], ["read", "grep", "mcp"], ["mcp"], isRegistered)).toEqual([
			"read",
			"grep",
			"mcp",
		])
	})

	it("admits namespaced MCP tools for an mcp allowlist", () => {
		expect(getActiveSubagentToolNames(["read"], ["read", "mcp__jira__get_issue"], ["mcp"], isRegistered)).toEqual([
			"read",
			"mcp__jira__get_issue",
		])
	})

	it("drops extension tools outside the persona's allowlist", () => {
		expect(getActiveSubagentToolNames(["read", "grep"], ["read", "grep", "mcp"], ["unrelated"], isRegistered)).toEqual([
			"read",
			"grep",
		])
	})

	it("keeps extension tools when the persona inherits all extensions", () => {
		expect(getActiveSubagentToolNames(["read", "grep"], ["read", "grep", "mcp"], true, isRegistered)).toEqual([
			"read",
			"grep",
			"mcp",
		])
	})

	it("never resurrects excluded tools via the extension allowlist", () => {
		expect(getActiveSubagentToolNames(["read"], ["read", "Agent"], ["Agent"], isRegistered)).toEqual(["read"])
	})
})

function turnEvents(outputTokens: number): SessionEvent[] {
	return [
		{
			type: "message_end",
			message: { role: "assistant", usage: { input: 1_000, output: outputTokens, cacheWrite: 0 } },
		},
		{ type: "turn_end" },
	]
}

function multiTurnEvents(turnCount: number, outputTokensPerTurn: number): SessionEvent[] {
	const events: SessionEvent[] = []
	for (let i = 0; i < turnCount; i++) {
		events.push(...turnEvents(outputTokensPerTurn))
	}
	return events
}

describe("runAgent — budget awareness steers", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	const steerCases: Record<string, { maxTurns: number; turns: number; expectedSteerCount: number; pattern?: RegExp }> =
		{
			"does not steer before 50% of turn budget": {
				maxTurns: 10,
				turns: 4,
				expectedSteerCount: 0,
			},
			"steers at 50% of turn budget": {
				maxTurns: 10,
				turns: 5,
				expectedSteerCount: 1,
				pattern: /<system-reminder>[\s\S]*50% of your turn budget./,
			},
			"does not steer between 50% and 75%": {
				maxTurns: 10,
				turns: 7,
				expectedSteerCount: 1,
			},
			"steers at 75% of turn budget": {
				maxTurns: 10,
				turns: 8,
				expectedSteerCount: 2,
				pattern: /<system-reminder>[\s\S]*75% of your turn budget./,
			},
			"steers at 90% of turn budget": {
				maxTurns: 10,
				turns: 9,
				expectedSteerCount: 3,
				pattern: /<system-reminder>[\s\S]*90% of your turn budget./,
			},
		}

	for (const [name, tc] of Object.entries(steerCases)) {
		it(name, async () => {
			mockGetAgentConfig.mockReturnValue(makeAgentConfig({ maxTurns: tc.maxTurns }))
			const session = makeFakeSession({ events: multiTurnEvents(tc.turns, 100) })
			mockCreateAgentSession.mockResolvedValue({
				session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})

			await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			})

			const steerCalls = session.steer.mock.calls
			expect(steerCalls.length).toBe(tc.expectedSteerCount)
			if (tc.pattern && steerCalls.length > 0) {
				expect(steerCalls[steerCalls.length - 1]?.[0]).toMatch(tc.pattern)
			}
		})
	}

	it("steers at 80% of token budget before hard abort", async () => {
		mockGetAgentConfig.mockReturnValue(makeAgentConfig({ maxTurns: undefined }))
		const session = makeFakeSession({ events: multiTurnEvents(5, 2_000) })
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 10_000,
		})

		const steerCalls = session.steer.mock.calls
		const tokenSteer = steerCalls.find((c: string[]) => c[0].includes("output token limit"))
		expect(tokenSteer).toBeDefined()
		expect(tokenSteer?.[0]).toMatch(/Budget check/)
	})

	it("does not token-steer when usage stays below 80%", async () => {
		mockGetAgentConfig.mockReturnValue(makeAgentConfig({ maxTurns: undefined }))
		const session = makeFakeSession({ events: multiTurnEvents(3, 1_000) })
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			tokenBudget: 10_000,
		})

		const steerCalls = session.steer.mock.calls
		const tokenSteer = steerCalls.find((c: string[]) => c[0].includes("output token limit"))
		expect(tokenSteer).toBeUndefined()
	})
})

describe("runAgent — linked worker hard turn limit", () => {
	it("completes when the host accepts a report on the final allowed turn", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			events: [{ type: "tool_execution_end", toolName: "submit_agent_report" }, { type: "turn_end" }],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: true, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())

		const result = await runAgent(
			makeFakeCtx() as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"work",
			{
				pi: makeFakePi() as unknown as RunOptions["pi"],
				maxTurns: 1,
				hardTurnLimit: true,
				workerReport: { submit: vi.fn(), isAccepted: vi.fn(() => true) },
			},
		)

		expect(abortSpy).toHaveBeenCalledOnce()
		expect(result).toMatchObject({ aborted: false, abortReason: undefined, turnsUsed: 1 })
	})

	it("does not apply token-budget handling after the host accepts a report", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			abortSpy,
			events: [{ type: "tool_execution_end", toolName: "submit_agent_report" }, ...turnEvents(2_000)],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: true, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())

		const result = await runAgent(
			makeFakeCtx() as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"work",
			{
				pi: makeFakePi() as unknown as RunOptions["pi"],
				tokenBudget: 1_024,
				workerReport: { submit: vi.fn(), isAccepted: vi.fn(() => true) },
			},
		)

		expect(abortSpy).toHaveBeenCalledOnce()
		expect(session.steer).not.toHaveBeenCalledWith(expect.stringContaining("output token limit"))
		expect(result).toMatchObject({ aborted: false, abortReason: undefined })
	})

	it("aborts a Ferment-linked worker at max_turns without grace turns", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			events: [{ type: "turn_end" }, { type: "turn_end" }],
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: true, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())

		const result = await runAgent(
			makeFakeCtx() as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"work",
			{
				pi: makeFakePi() as unknown as RunOptions["pi"],
				maxTurns: 2,
				hardTurnLimit: true,
				workerReport: { submit: vi.fn(), isAccepted: vi.fn(() => false) },
			},
		)

		expect(abortSpy).toHaveBeenCalledOnce()
		expect(result).toMatchObject({ aborted: true, abortReason: "max_turns", turnsUsed: 2 })
	})
})

describe("runAgent — maxDuration enforcement", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		vi.useFakeTimers()
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.clearAllMocks()
	})

	const cases: Record<
		string,
		{
			maxDuration: number
			advanceMs: number
			expectAborted: boolean
			expectReason: string | undefined
		}
	> = {
		"aborts when wall-clock duration exceeds maxDuration": {
			maxDuration: 30,
			advanceMs: 31_000,
			expectAborted: true,
			expectReason: "max_duration",
		},
		"does not abort when duration stays within maxDuration": {
			maxDuration: 30,
			advanceMs: 10_000,
			expectAborted: false,
			expectReason: undefined,
		},
	}

	for (const [name, tc] of Object.entries(cases)) {
		it(name, async () => {
			const abortSpy = vi.fn()
			let resolvePrompt: (() => void) | undefined
			const promptPromise = new Promise<void>((resolve) => {
				resolvePrompt = resolve
			})

			const subscribers: Subscriber[] = []
			const session = {
				subscribe: vi.fn((cb: Subscriber) => {
					subscribers.push(cb)
					return () => {
						const idx = subscribers.indexOf(cb)
						if (idx !== -1) subscribers.splice(idx, 1)
					}
				}),
				abort: abortSpy.mockImplementation(() => {
					resolvePrompt?.()
				}),
				steer: vi.fn(),
				getActiveToolNames: vi.fn().mockReturnValue([]),
				setActiveToolsByName: vi.fn(),
				bindExtensions: vi.fn().mockResolvedValue(undefined),
				messages: [],
				getSessionStats: vi.fn().mockReturnValue({
					tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				}),
				prompt: vi.fn().mockImplementation(async () => {
					await promptPromise
				}),
			}

			mockCreateAgentSession.mockResolvedValue({
				session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})

			const resultPromise = runAgent(
				ctx as unknown as Parameters<typeof runAgent>[0],
				"General-Purpose",
				"do something",
				{
					pi: pi as unknown as RunOptions["pi"],
					maxDuration: tc.maxDuration,
				},
			)

			await vi.advanceTimersByTimeAsync(tc.advanceMs)

			if (!tc.expectAborted) {
				resolvePrompt?.()
			}

			const result = await resultPromise

			if (tc.expectAborted) {
				expect(abortSpy).toHaveBeenCalled()
				expect(result.aborted).toBe(true)
				expect(result.abortReason).toBe(tc.expectReason)
			} else {
				expect(abortSpy).not.toHaveBeenCalled()
				expect(result.aborted).toBe(false)
			}
		})
	}

	it("does not charge the time spent setting the session up", async () => {
		const SETUP_MS = 20_000
		const abortSpy = vi.fn()
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})
		const session = {
			subscribe: vi.fn(() => () => {}),
			abort: abortSpy.mockImplementation(() => {
				resolvePrompt?.()
			}),
			steer: vi.fn(),
			getActiveToolNames: vi.fn().mockReturnValue([]),
			setActiveToolsByName: vi.fn(),
			bindExtensions: vi.fn().mockResolvedValue(undefined),
			messages: [],
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockImplementation(async () => {
				await promptPromise
			}),
		}
		// A slow session setup: most of max_duration passes before the worker
		// can do anything.
		mockCreateAgentSession.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, SETUP_MS))
			return {
				session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			}
		})

		const resultPromise = runAgent(
			ctx as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"do something",
			{
				pi: pi as unknown as RunOptions["pi"],
				maxDuration: 30,
			},
		)

		await vi.advanceTimersByTimeAsync(SETUP_MS)
		expect(session.prompt).toHaveBeenCalledOnce()
		// 40 s after the start, but only 20 s into the worker's own time.
		await vi.advanceTimersByTimeAsync(20_000)
		expect(abortSpy).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(11_000)
		const result = await resultPromise
		expect(abortSpy).toHaveBeenCalled()
		expect(result.abortReason).toBe("max_duration")
	})

	it("uses agentConfig.maxDuration when no param override", async () => {
		mockGetAgentConfig.mockReturnValue(makeAgentConfig({ maxDuration: 20 }))
		const abortSpy = vi.fn()
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})

		const session = {
			subscribe: vi.fn((_cb: Subscriber) => {
				return () => {}
			}),
			abort: abortSpy.mockImplementation(() => {
				resolvePrompt?.()
			}),
			steer: vi.fn(),
			getActiveToolNames: vi.fn().mockReturnValue([]),
			setActiveToolsByName: vi.fn(),
			bindExtensions: vi.fn().mockResolvedValue(undefined),
			messages: [],
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockImplementation(async () => {
				await promptPromise
			}),
		}

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const resultPromise = runAgent(
			ctx as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"do something",
			{
				pi: pi as unknown as RunOptions["pi"],
			},
		)

		await vi.advanceTimersByTimeAsync(21_000)
		const result = await resultPromise

		expect(abortSpy).toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("max_duration")
	})

	it("calls abortBash when max_duration fires to hard-kill in-flight bash", async () => {
		const abortSpy = vi.fn()
		const abortBashSpy = vi.fn()
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})

		const session = {
			subscribe: vi.fn((_cb: Subscriber) => () => {}),
			abort: abortSpy.mockImplementation(() => {
				resolvePrompt?.()
			}),
			abortBash: abortBashSpy,
			steer: vi.fn(),
			getActiveToolNames: vi.fn().mockReturnValue([]),
			setActiveToolsByName: vi.fn(),
			bindExtensions: vi.fn().mockResolvedValue(undefined),
			messages: [],
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockImplementation(async () => {
				await promptPromise
			}),
		}

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const resultPromise = runAgent(
			ctx as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"do something",
			{
				pi: pi as unknown as RunOptions["pi"],
				maxDuration: 30,
			},
		)

		await vi.advanceTimersByTimeAsync(31_000)
		const result = await resultPromise

		expect(abortSpy).toHaveBeenCalled()
		expect(abortBashSpy).toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("max_duration")
	})

	it("runAgent promise unblocks when max_duration fires during in-flight bash (simulated hang)", async () => {
		// Regression for subagent budget bug: a subagent running a blocking bash command
		// (e.g. `sleep 3600`) would hang forever if max_duration didn't
		// hard-kill bash. We simulate that by making session.prompt() resolve
		// ONLY when abortBash() is called — mimicking killProcessTree unblocking
		// the tool execution. abort() alone does NOT resolve the prompt, so if
		// abortBash were never called the promise would hang and the test would
		// time out (proving the bug).
		const abortSpy = vi.fn()
		const abortBashSpy = vi.fn()
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})

		const session = {
			subscribe: vi.fn((_cb: Subscriber) => () => {}),
			// abort() calls agent.abort() + waitForIdle() but does NOT kill bash.
			// In the real bug the promise hangs because bash is still running.
			// Only abortBash() (hard-kill) should unblock the prompt here.
			abort: abortSpy.mockImplementation(() => {
				// Intentionally do NOT resolve the prompt — bash keeps the loop blocked.
			}),
			abortBash: abortBashSpy.mockImplementation(() => {
				resolvePrompt?.()
			}),
			steer: vi.fn(),
			getActiveToolNames: vi.fn().mockReturnValue([]),
			setActiveToolsByName: vi.fn(),
			bindExtensions: vi.fn().mockResolvedValue(undefined),
			messages: [],
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockImplementation(async () => {
				await promptPromise
			}),
		}

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const resultPromise = runAgent(
			ctx as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"do something",
			{
				pi: pi as unknown as RunOptions["pi"],
				maxDuration: 30,
			},
		)

		// Advance past max_duration — the durationTimer fires hardAbort(session)
		// which calls abortBash() → resolves prompt → runAgent unblocks.
		await vi.advanceTimersByTimeAsync(31_000)

		// If the bug were present (abortBash not called), this await would hang
		// and the test would fail on the vitest test timeout. Because abortBash
		// resolves the prompt at 31s, the promise resolves here.
		const result = await resultPromise

		expect(abortSpy).toHaveBeenCalled()
		expect(abortBashSpy).toHaveBeenCalled()
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("max_duration")
	})
})

describe("runAgent — runtime cleanup", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		vi.useFakeTimers()
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.clearAllMocks()
	})

	it("registered runtime cleanup clears the inactivity interval before the prompt settles", async () => {
		const abortSpy = vi.fn()
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async () => {
				await promptPromise
			},
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		let cleanup: (() => void) | undefined

		const resultPromise = runAgent(
			ctx as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"do something",
			{
				pi: pi as unknown as RunOptions["pi"],
				inactivityTimeout: 10,
				maxDuration: 0,
				onRuntimeCleanupRegistered: (fn) => {
					cleanup = fn
				},
			},
		)
		await vi.waitFor(() => expect(cleanup).toBeDefined())

		cleanup?.()
		await vi.advanceTimersByTimeAsync(25_000)

		expect(session.steer).not.toHaveBeenCalled()
		expect(abortSpy).not.toHaveBeenCalled()

		resolvePrompt?.()
		const result = await resultPromise
		expect(result.aborted).toBe(false)
	})

	it("registered runtime cleanup clears the resume inactivity interval before the prompt settles", async () => {
		const abortSpy = vi.fn()
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async () => {
				await promptPromise
			},
		})
		let cleanup: (() => void) | undefined

		const resultPromise = resumeAgent(session as unknown as AgentSession, "continue", {
			inactivityTimeout: 10,
			maxDuration: 0,
			onRuntimeCleanupRegistered: (fn) => {
				cleanup = fn
			},
		})
		await vi.waitFor(() => expect(cleanup).toBeDefined())

		cleanup?.()
		await vi.advanceTimersByTimeAsync(25_000)

		expect(session.steer).not.toHaveBeenCalled()
		expect(abortSpy).not.toHaveBeenCalled()

		resolvePrompt?.()
		const result = await resultPromise
		expect(result.aborted).toBe(false)
	})
})

describe("runAgent — inline extension factories and model-only inactivity", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		vi.useFakeTimers()
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockDefaultResourceLoader.mockClear()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.clearAllMocks()
	})

	function mockSession(session: ReturnType<typeof makeFakeSession>) {
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
	}

	it("appends caller-provided inline extension factories to the child loader", async () => {
		const inlineExtension: InlineExtension = (childPi) => {
			childPi.on("session_start", () => {})
		}
		mockSession(makeFakeSession({ emitUsage: false }))

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			extensionFactories: [inlineExtension],
		})

		const ctorArg = mockDefaultResourceLoader.mock.calls[0]?.[0]
		expect(ctorArg?.extensionFactories).toContain(inlineExtension)
	})

	it("folds a caller's permission gate into the worker gate instead of loading it", async () => {
		const guard: InlineExtension = () => {}
		const report: InlineExtension = { name: "report", factory: () => {} }
		const hostGate: InlineExtension = () => {}
		const preApproved = (toolName: string) => toolName === "submit_verdict"
		mockGetPermissionsExtensionOptions.mockImplementation((extension) =>
			extension === hostGate ? { preApproved } : undefined,
		)
		mockSession(makeFakeSession({ emitUsage: false }))

		try {
			await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Verifier", "verify", {
				pi: pi as unknown as RunOptions["pi"],
				extensionFactories: [guard, hostGate, report],
			})
		} finally {
			mockGetPermissionsExtensionOptions.mockImplementation(() => undefined)
		}

		expect(mockCreateWorkerPermissionsExtension).toHaveBeenCalledWith(
			expect.objectContaining({ preApproved, askParent: false }),
		)
		const factories = mockDefaultResourceLoader.mock.calls[0]?.[0]?.extensionFactories
		expect(factories).toContain(guard)
		expect(factories).toContain(report)
		expect(factories).not.toContain(hostGate)
		expect(factories).toContainEqual(expect.objectContaining({ name: "kimchi-worker-permissions" }))
	})

	it("passes no pre-approval to the worker gate when the caller supplies no gate", async () => {
		mockSession(makeFakeSession({ emitUsage: false }))

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			extensionFactories: [() => {}],
		})

		expect(mockCreateWorkerPermissionsExtension.mock.calls[0]?.[0]).not.toHaveProperty("preApproved")
		expect(mockCreateWorkerPermissionsExtension.mock.calls[0]?.[0]).not.toHaveProperty("askParent")
	})

	it("passes scoped mode and user approval facts to the worker gate", async () => {
		mockSession(makeFakeSession({ emitUsage: false }))
		const permissionMode: RunOptions["permissionMode"] = { mode: "auto", source: "runtime", initiatedBy: "system" }
		const userApprovals = ["Dependency installation is approved inside the assigned fixture worktree."]
		const workspaceRoots = { checkoutRoot: "/fixture/checkout", outputRoots: ["/fixture/scratch"] }

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "review", {
			pi: pi as unknown as RunOptions["pi"],
			permissionMode,
			userApprovals,
			workspaceRoots,
		})

		expect(mockCreateWorkerPermissionsExtension).toHaveBeenCalledWith(
			expect.objectContaining({ modeOverride: permissionMode, userApprovals, workspaceRoots }),
		)
	})

	it("refuses to start a child whose host supplies two permission gates", async () => {
		mockGetPermissionsExtensionOptions.mockImplementation(() => ({}))

		try {
			await expect(
				runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Verifier", "verify", {
					pi: pi as unknown as RunOptions["pi"],
					extensionFactories: [() => {}, () => {}],
				}),
			).rejects.toThrow("at most one permission gate")
		} finally {
			mockGetPermissionsExtensionOptions.mockImplementation(() => undefined)
		}
		expect(mockDefaultResourceLoader).not.toHaveBeenCalled()
		expect(mockCreateAgentSession).not.toHaveBeenCalled()
	})

	it("does not steer or abort during a silent long tool call in model_only mode", async () => {
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async (emit) => {
				emit({ type: "tool_execution_start", toolName: "bash" })
				// A silent 30s tool call: no session events while it executes.
				await new Promise((resolve) => setTimeout(resolve, 30_000))
				emit({ type: "tool_execution_end", toolName: "bash" })
				await promptPromise
			},
		})
		mockSession(session)

		const resultPromise = runAgent(
			ctx as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"verify the work",
			{
				pi: pi as unknown as RunOptions["pi"],
				inactivityTimeout: 10,
				maxDuration: 0,
				inactivityMode: "model_only",
			},
		)

		// 25s of silence while the tool runs — past the 10s inactivity timeout.
		await vi.advanceTimersByTimeAsync(25_000)
		expect(session.steer).not.toHaveBeenCalled()
		expect(abortSpy).not.toHaveBeenCalled()

		// Once the tool ends, model inactivity steers and then aborts as usual.
		await vi.advanceTimersByTimeAsync(31_000)
		expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("stalled"))
		await vi.advanceTimersByTimeAsync(11_000)
		expect(abortSpy).toHaveBeenCalled()

		resolvePrompt?.()
		const result = await resultPromise
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("inactivity")
	})

	it("still steers on a silent tool call in the default any_event mode", async () => {
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})
		const session = makeFakeSession({
			emitUsage: false,
			promptAction: async (emit) => {
				emit({ type: "tool_execution_start", toolName: "bash" })
				await new Promise((resolve) => setTimeout(resolve, 30_000))
				emit({ type: "tool_execution_end", toolName: "bash" })
				await promptPromise
			},
		})
		mockSession(session)

		const resultPromise = runAgent(
			ctx as unknown as Parameters<typeof runAgent>[0],
			"General-Purpose",
			"verify the work",
			{
				pi: pi as unknown as RunOptions["pi"],
				inactivityTimeout: 10,
				maxDuration: 0,
			},
		)

		await vi.advanceTimersByTimeAsync(25_000)
		expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("stalled"))

		resolvePrompt?.()
		// Release the silent tool's sleep so the prompt can settle.
		await vi.advanceTimersByTimeAsync(10_000)
		await resultPromise
	})

	it("does not abort a model_only resume during a silent tool call", async () => {
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async (emit) => {
				emit({ type: "tool_execution_start", toolName: "bash" })
				await new Promise((resolve) => setTimeout(resolve, 30_000))
				emit({ type: "tool_execution_end", toolName: "bash" })
				await promptPromise
			},
		})

		const resultPromise = resumeAgent(session as unknown as AgentSession, "continue", {
			inactivityTimeout: 10,
			maxDuration: 0,
			inactivityMode: "model_only",
		})

		await vi.advanceTimersByTimeAsync(25_000)
		expect(abortSpy).not.toHaveBeenCalled()

		resolvePrompt?.()
		// Release the silent tool's sleep so the resume prompt can settle.
		await vi.advanceTimersByTimeAsync(10_000)
		const result = await resultPromise
		expect(result.aborted).toBe(false)
	})

	it("honours unlimited turns and duration (maxTurns 0, maxDuration 0)", async () => {
		// A 40-turn agent must never hit a turn cap or wall-clock abort.
		const session = makeFakeSession({
			emitUsage: false,
			events: Array.from({ length: 40 }, () => ({ type: "turn_end" })),
		})
		mockSession(session)

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "work", {
			pi: pi as unknown as RunOptions["pi"],
			maxTurns: 0,
			maxDuration: 0,
		})

		expect(result.aborted).toBe(false)
		expect(result.maxTurns).toBeUndefined()
	})
})

describe("resumeAgent — maxDuration enforcement", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.clearAllMocks()
	})

	it("classifies submit_agent_report as success even after maxDuration fires", async () => {
		const abortSpy = vi.fn()
		const subscribers: Subscriber[] = []
		let resolvePrompt: (() => void) | undefined
		const promptPromise = new Promise<void>((resolve) => {
			resolvePrompt = resolve
		})
		const emit = (event: SessionEvent) => {
			for (const subscriber of subscribers) subscriber(event)
		}
		const session = {
			subscribe: vi.fn((cb: Subscriber) => {
				subscribers.push(cb)
				return () => {
					const idx = subscribers.indexOf(cb)
					if (idx !== -1) subscribers.splice(idx, 1)
				}
			}),
			abort: abortSpy,
			steer: vi.fn(),
			messages: [],
			getSessionStats: vi.fn().mockReturnValue({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
			prompt: vi.fn().mockImplementation(async () => {
				await promptPromise
			}),
		}

		const resultPromise = resumeAgent(session as unknown as AgentSession, "finish", {
			maxTurns: 5,
			maxDuration: 60,
			shouldTerminateAfterTool: (toolName) => toolName === "submit_agent_report",
		})

		await vi.advanceTimersByTimeAsync(60_001)
		expect(abortSpy).toHaveBeenCalledOnce()

		emit({ type: "tool_execution_end", toolName: "submit_agent_report" })
		emit({ type: "turn_end" })
		resolvePrompt?.()

		const result = await resultPromise
		expect(result).toMatchObject({
			aborted: false,
			abortReason: undefined,
			turnsUsed: 1,
			maxTurns: 5,
		})
	})
})

describe("runAgent — includeContextFiles", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockLoadProjectContextFiles.mockReset()
		mockBuildAgentPrompt.mockReset()
		mockBuildAgentPrompt.mockReturnValue("System prompt text")
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	it("passes context files to buildAgentPrompt when includeContextFiles is true", async () => {
		const fakeContextFiles = [{ path: "/repo/AGENTS.md", content: "# Guidelines" }]
		mockLoadProjectContextFiles.mockReturnValue(fakeContextFiles)
		mockGetAgentConfig.mockReturnValue(
			makeAgentConfig({ name: "Plan", description: "Plan agent", includeContextFiles: true }),
		)

		mockCreateAgentSession.mockResolvedValue({
			session: makeFakeSession() as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Plan", "write a plan", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockLoadProjectContextFiles).toHaveBeenCalledWith(ctx.cwd)
		const extras = mockBuildAgentPrompt.mock.calls[0]?.[4]
		expect(extras?.contextFiles).toEqual(fakeContextFiles)
	})

	it("does not load context files when includeContextFiles is false", async () => {
		mockGetAgentConfig.mockReturnValue(
			makeAgentConfig({ name: "General-Purpose", description: "General purpose", includeContextFiles: false }),
		)

		mockCreateAgentSession.mockResolvedValue({
			session: makeFakeSession() as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockLoadProjectContextFiles).not.toHaveBeenCalled()
		const extras = mockBuildAgentPrompt.mock.calls[0]?.[4]
		expect(extras?.contextFiles).toBeUndefined()
	})

	it("does not load context files when includeContextFiles is absent", async () => {
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())

		mockCreateAgentSession.mockResolvedValue({
			session: makeFakeSession() as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockLoadProjectContextFiles).not.toHaveBeenCalled()
		const extras = mockBuildAgentPrompt.mock.calls[0]?.[4]
		expect(extras?.contextFiles).toBeUndefined()
	})

	it("resolves guidelines from the agent persona role", async () => {
		mockGetAgentConfig.mockReturnValue(
			makeAgentConfig({ name: "Builder", description: "Build agent", roles: ["build"] }),
		)
		mockBuildRoleGuidelinesSection.mockReturnValue("## Model Guidelines\n\nBuilder guideline")

		mockCreateAgentSession.mockResolvedValue({
			session: makeFakeSession() as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Builder", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockBuildRoleGuidelinesSection).toHaveBeenCalledWith(undefined, "build", expect.anything())
		const extras = mockBuildAgentPrompt.mock.calls[0]?.[4]
		expect(extras?.guidelinesBlock).toContain("Builder guideline")
	})

	it("omits guidelines when agent has no persona role", async () => {
		mockGetAgentConfig.mockReturnValue(makeAgentConfig({ name: "General-Purpose" }))
		mockBuildRoleGuidelinesSection.mockReturnValue("")

		mockCreateAgentSession.mockResolvedValue({
			session: makeFakeSession() as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		expect(mockBuildRoleGuidelinesSection).toHaveBeenCalledWith(undefined, undefined, expect.anything())
	})
})

// Regression test: PARENT_SESSION_ID_ENV_KEY must be set BEFORE the resource loader
// is created and extensions are bound. This ensures child agents inherit the parent
// session's permission mode correctly.
describe("runAgent — parent session ID env ordering", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockDefaultResourceLoader.mockClear()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
		// Clean up env
		delete process.env[PARENT_SESSION_ID_ENV_KEY]
	})

	afterEach(() => {
		vi.clearAllMocks()
		delete process.env[PARENT_SESSION_ID_ENV_KEY]
	})

	it("sets parent session ID env BEFORE resource loader is created", async () => {
		const envSnapshots: Array<{ phase: string; value: string | undefined }> = []

		// Capture env when DefaultResourceLoader is instantiated
		// biome-ignore lint/complexity/useArrowFunction: vitest 4 invokes this mock with new — arrows are not constructable
		mockDefaultResourceLoader.mockImplementation(function () {
			envSnapshots.push({
				phase: "resource-loader-created",
				value: process.env[PARENT_SESSION_ID_ENV_KEY],
			})
			return {
				packageManager: {
					resolve: vi.fn().mockResolvedValue({ extensions: [], skills: [], prompts: [], themes: [] }),
				},
				reload: vi.fn().mockResolvedValue(undefined),
				getExtensions: vi.fn(() => ({ extensions: [], errors: [] })),
			} as unknown as DefaultResourceLoader
		})

		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		// Env should be set when resource loader is created
		const loaderSnapshot = envSnapshots.find((s) => s.phase === "resource-loader-created")
		expect(loaderSnapshot).toBeDefined()
		expect(loaderSnapshot?.value).toBe("session-1") // ctx.sessionManager.getSessionId() returns "session-1"
	})

	it("sets parent session ID env BEFORE session is created", async () => {
		const envSnapshots: Array<{ phase: string; value: string | undefined }> = []

		// Capture env when createAgentSession is called
		mockCreateAgentSession.mockImplementation(async () => {
			envSnapshots.push({
				phase: "session-created",
				value: process.env[PARENT_SESSION_ID_ENV_KEY],
			})
			return {
				session: makeFakeSession({}) as unknown as AgentSession,
				extensionsResult: { extensions: [], tools: [] },
			} as unknown as CreateAgentSessionResult
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		// Env should be set when session is created
		const sessionSnapshot = envSnapshots.find((s) => s.phase === "session-created")
		expect(sessionSnapshot).toBeDefined()
		expect(sessionSnapshot?.value).toBe("session-1")
	})

	it("makes parent session ID available during extension binding", async () => {
		const envDuringBind: (string | undefined)[] = []

		const session = makeFakeSession({})
		// Capture env when bindExtensions is called
		session.bindExtensions = vi.fn().mockImplementation(async () => {
			envDuringBind.push(process.env[PARENT_SESSION_ID_ENV_KEY])
		})

		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		// bindExtensions should have been called with the env var set
		expect(session.bindExtensions).toHaveBeenCalled()
		expect(envDuringBind).toEqual(["session-1"])
	})

	it("restores previous parent session ID after run completes", async () => {
		// Set an initial value
		process.env[PARENT_SESSION_ID_ENV_KEY] = "previous-session"

		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		// Original value should be restored
		expect(process.env[PARENT_SESSION_ID_ENV_KEY]).toBe("previous-session")
	})

	it("restores previous parent session ID even when run throws", async () => {
		// Set an initial value
		process.env[PARENT_SESSION_ID_ENV_KEY] = "previous-session"

		// Make session creation fail
		mockCreateAgentSession.mockRejectedValue(new Error("session creation failed"))

		await expect(
			runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
				pi: pi as unknown as RunOptions["pi"],
			}),
		).rejects.toThrow("session creation failed")

		// Original value should still be restored
		expect(process.env[PARENT_SESSION_ID_ENV_KEY]).toBe("previous-session")
	})

	it("clears parent session ID after run if it was not previously set", async () => {
		// Ensure no initial value
		delete process.env[PARENT_SESSION_ID_ENV_KEY]

		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
		})

		// Should be cleaned up (deleted, not just undefined)
		expect(process.env[PARENT_SESSION_ID_ENV_KEY]).toBeUndefined()
		expect(Object.hasOwn(process.env, PARENT_SESSION_ID_ENV_KEY)).toBe(false)
	})
})

describe("steerAgent — explicit steering", () => {
	it("does NOT add orchestrator prefix to explicit steer messages", async () => {
		const { steerAgent } = await import("./agent-runner.js")
		const session = makeFakeSession()
		await steerAgent(session as unknown as AgentSession, "custom user steer")
		expect(session.steer).toHaveBeenCalledWith("custom user steer")
		expect(session.steer).not.toHaveBeenCalledWith(expect.stringContaining("<system-reminder>"))
	})
})

describe("runAgent — inactivity watchdog hold", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		vi.useFakeTimers()
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig())
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.clearAllMocks()
	})

	it("pauses the fresh-run watchdog while the worker waits in an escalated prompt", async () => {
		const abortSpy = vi.fn()
		let releaseHold: (() => void) | undefined
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async () => {
				// The gate takes this hold for the duration of an escalated
				// permission prompt; without it the watchdog would steer this
				// legitimately-waiting worker at 10 s.
				releaseHold = holdAgentWorkerInactivity()
				await vi.advanceTimersByTimeAsync(25_000)
			},
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			inactivityTimeout: 10,
			maxDuration: 0,
		})

		expect(session.steer).not.toHaveBeenCalled()
		expect(abortSpy).not.toHaveBeenCalled()
		expect(result.aborted).toBe(false)
		releaseHold?.()
	})

	it("pauses the resume watchdog while a resumed worker waits in an escalated prompt", async () => {
		const abortSpy = vi.fn()
		let releaseHold: (() => void) | undefined
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async () => {
				releaseHold = holdAgentWorkerInactivity()
				await vi.advanceTimersByTimeAsync(25_000)
			},
		})

		// The manager wraps resumes in runAsAgentWorker (see agent-manager)
		// before resumeAgent installs the hold — mirrored here.
		const result = await runAsAgentWorker(
			async () =>
				resumeAgent(session as unknown as AgentSession, "continue", { inactivityTimeout: 10, maxDuration: 0 }),
			{},
		)

		expect(session.steer).not.toHaveBeenCalled()
		expect(abortSpy).not.toHaveBeenCalled()
		expect(result.aborted).toBe(false)
		releaseHold?.()
	})

	it("pauses the fresh wall-clock cap and keeps bash's remaining time while waiting", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async () => {
				const releaseHold = holdAgentWorkerInactivity()
				const getRemaining = mockCreateSubagentBashClampExtension.mock.calls.at(-1)?.[3]
				if (!getRemaining) throw new Error("bash clamp did not receive the shared clock")
				expect(getRemaining()).toBe(20_000)
				await vi.advanceTimersByTimeAsync(35_000)
				expect(getRemaining()).toBe(20_000)
				releaseHold()
			},
		})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		const result = await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			maxDuration: 20,
		})

		expect(abortSpy).not.toHaveBeenCalled()
		expect(result.aborted).toBe(false)
	})

	it("uses the resume's paused clock instead of the disposed prior run clock", async () => {
		const abortSpy = vi.fn()
		const session = makeFakeSession({ abortSpy, emitUsage: false })
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})
		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "General-Purpose", "do something", {
			pi: pi as unknown as RunOptions["pi"],
			maxDuration: 20,
		})
		const getRemaining = mockCreateSubagentBashClampExtension.mock.calls.at(-1)?.[3]
		if (!getRemaining) throw new Error("bash clamp did not receive the shared clock")
		vi.mocked(session.prompt).mockImplementation(async () => {
			const releaseHold = holdAgentWorkerInactivity()
			expect(getRemaining()).toBe(20_000)
			await vi.advanceTimersByTimeAsync(35_000)
			expect(getRemaining()).toBe(20_000)
			releaseHold()
		})

		const result = await runAsAgentWorker(
			() => resumeAgent(session as unknown as AgentSession, "continue", { maxDuration: 20 }),
			{},
		)

		expect(abortSpy).not.toHaveBeenCalled()
		expect(result.aborted).toBe(false)
	})
})

describe("resumeAgent — inactivity steering", () => {
	it("completes after a report on the resume's final turn and token boundary", async () => {
		const { resumeAgent } = await import("./agent-runner.js")
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			abortSpy,
			events: [{ type: "tool_execution_end", toolName: "submit_agent_report" }, ...turnEvents(2_000)],
		})

		const result = await resumeAgent(session as unknown as AgentSession, "submit report", {
			maxTurns: 1,
			hardTurnLimit: true,
			tokenBudget: 1_024,
			shouldTerminateAfterTool: (toolName) => toolName === "submit_agent_report",
		})

		expect(abortSpy).toHaveBeenCalledOnce()
		expect(session.steer).not.toHaveBeenCalledWith(expect.stringContaining("output token limit"))
		expect(result).toMatchObject({ aborted: false, abortReason: undefined, turnsUsed: 1 })
	})

	it("stops a resumed worker after an accepted report", async () => {
		const { resumeAgent } = await import("./agent-runner.js")
		const abortSpy = vi.fn()
		const session = makeFakeSession({
			abortSpy,
			emitUsage: false,
			promptAction: async (emit) => {
				emit({ type: "tool_execution_end", toolName: "submit_agent_report" })
				await new Promise<void>((resolve) => queueMicrotask(() => resolve()))
			},
		})

		const result = await resumeAgent(session as unknown as AgentSession, "submit report", {
			shouldTerminateAfterTool: (toolName) => toolName === "submit_agent_report",
		})

		expect(abortSpy).toHaveBeenCalledOnce()
		expect(result.aborted).toBe(false)
	})

	it("subtracts prior session usage when reconciling a resumed turn", async () => {
		const priorUsage = { input: 700, output: 80, cacheRead: 60, cacheWrite: 6 }
		const resumedUsage = { input: 200, output: 30, cacheRead: 20, cacheWrite: 2 }
		const statsTokens = { ...priorUsage }
		const session = makeFakeSession({
			emitUsage: false,
			statsTokens,
			promptAction: async () => {
				statsTokens.input = priorUsage.input + resumedUsage.input
				statsTokens.output = priorUsage.output + resumedUsage.output
				statsTokens.cacheRead = priorUsage.cacheRead + resumedUsage.cacheRead
				statsTokens.cacheWrite = priorUsage.cacheWrite + resumedUsage.cacheWrite
			},
		})
		const onAssistantUsage = vi.fn()

		const result = await resumeAgent(session as unknown as AgentSession, "resume prompt", { onAssistantUsage })

		expect(onAssistantUsage).toHaveBeenCalledOnce()
		expect(onAssistantUsage).toHaveBeenCalledWith(resumedUsage)
		expect(result.modelUsage).toEqual([])
	})

	it("charges resume usage from final session stats when message usage is missing", async () => {
		const { resumeAgent } = await import("./agent-runner.js")
		const onAssistantUsage = vi.fn()
		const statsTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
		const session = makeFakeSession({
			emitUsage: false,
			statsTokens,
			promptAction: async () => {
				statsTokens.input = 200
				statsTokens.output = 1_500
			},
		})

		const result = await resumeAgent(session as unknown as AgentSession, "resume prompt", {
			tokenBudget: 1_024,
			onAssistantUsage,
		})

		expect(onAssistantUsage).toHaveBeenCalledWith(
			expect.objectContaining({ input: 200, output: 1_500, cacheRead: 0, cacheWrite: 0 }),
		)
		expect(result.aborted).toBe(true)
		expect(result.abortReason).toBe("token_budget")
	})

	it("adds orchestrator prefix to automated inactivity steer", async () => {
		const { resumeAgent } = await import("./agent-runner.js")
		vi.useFakeTimers()

		const subscribers: Subscriber[] = []
		const session = {
			subscribe: vi.fn((cb: Subscriber) => {
				subscribers.push(cb)
				return () => {
					const idx = subscribers.indexOf(cb)
					if (idx !== -1) subscribers.splice(idx, 1)
				}
			}),
			abort: vi.fn(),
			steer: vi.fn(),
			messages: [],
			prompt: vi.fn().mockImplementation(async () => {
				// Advance time past inactivity timeout during prompt
				await vi.advanceTimersByTimeAsync(130_000)
			}),
			extensionRunner: { emit: vi.fn().mockResolvedValue(true) },
		}

		const promise = resumeAgent(session as unknown as AgentSession, "resume prompt", {
			inactivityTimeout: 120_000,
		})

		await promise

		expect(session.steer).toHaveBeenCalledWith(expect.stringMatching(/<system-reminder>/))
		expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("You appear to be stalled"))

		vi.useRealTimers()
	})
})

describe("formatRunResultText", () => {
	it("appends the auto-loaded skills note to the response", () => {
		expect(
			formatRunResultText({ responseText: "done", autoLoadedSkills: [{ name: "pdf", matched: "ext:.pdf" }] }),
		).toBe("done\n\nSkills auto-loaded from task brief: pdf (ext:.pdf)")
	})

	it("keeps the plan pointer first and joins multiple skills", () => {
		expect(
			formatRunResultText({
				responseText: "done",
				planPath: "/plans/x.md",
				autoLoadedSkills: [
					{ name: "pdf", matched: "ext:.pdf" },
					{ name: "docx", matched: "kw:word doc" },
				],
			}),
		).toBe(
			"done\n\nPlan saved to: /plans/x.md\n\nSkills auto-loaded from task brief: pdf (ext:.pdf), docx (kw:word doc)",
		)
	})

	it("leaves plain responses untouched when nothing was auto-loaded", () => {
		expect(formatRunResultText({ responseText: "plain" })).toBe("plain")
		expect(formatRunResultText({ responseText: "plain", planPath: "/plans/x.md", autoLoadedSkills: [] })).toBe(
			"plain\n\nPlan saved to: /plans/x.md",
		)
	})
})

describe("buildInlineExtensionFactories", () => {
	const WORKER_PERMISSIONS_EXTENSION: ExtensionFactory = () => {}
	const DEBUG_TOOL_NAMES = ["read", "grep", "debug_state_at", "debug_launch", "step_in"]
	const CONCRETE_MODEL: Model<Api> = { ...AUTO_MODEL, provider: "kimchi-dev", id: "gemini-3-pro" }
	let agentDir: string

	function makeDeps(overrides: Partial<InlineExtensionFactoryDeps> = {}): InlineExtensionFactoryDeps {
		return {
			effectiveMaxDuration: 900,
			timeBudget: { budget: createInteractiveTimeBudget(900, Date.now()) },
			type: "General-Purpose",
			workerPermissionsExtension: WORKER_PERMISSIONS_EXTENSION,
			parentSessionId: "parent-session",
			model: undefined,
			toolNames: ["read", "bash"],
			workerReport: undefined,
			costPerPrEnabled: false,
			mcpAppsEnabled: true,
			inheritedWorkId: undefined,
			inheritedSegment: undefined,
			effectiveExtensions: true,
			effectiveCwd: "/repo",
			buildSystemPrompt: vi.fn(() => "System prompt text"),
			onSystemPrompt: undefined,
			...overrides,
		}
	}

	beforeEach(() => {
		// Deterministic resource gates: a fresh empty agent dir has no
		// settings.json, so the definitions' defaults apply (dap enabled).
		resetOrgPolicyForTests()
		agentDir = mkdtempSync(join(tmpdir(), "inline-ext-deps-"))
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
	})

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true })
		vi.clearAllMocks()
	})

	it("composes every factory in the canonical order when all gates are on", () => {
		const telemetryFactory: InlineExtension = () => {}
		const attributionFactory: InlineExtension = () => {}
		const autoRoutingFactory: InlineExtension = () => {}
		const clampFactory: InlineExtension = () => {}
		const workerReportFactory: InlineExtension = () => {}
		mockTelemetryExtension.mockReturnValueOnce(telemetryFactory)
		mockCreateWorkAttributionExtension.mockReturnValueOnce(attributionFactory)
		mockCreateAutoModelRoutingExtension.mockReturnValueOnce(autoRoutingFactory)
		mockCreateSubagentBashClampExtension.mockReturnValueOnce(clampFactory)
		mockCreateWorkerReportExtension.mockReturnValueOnce(workerReportFactory)
		const segment: WorkSegment = { id: "parent-input", attribution: "unknown", reason: "model-uncertain" }
		const workerReport = { submit: vi.fn(), isAccepted: vi.fn(() => false) }

		const factories = buildInlineExtensionFactories(
			makeDeps({
				costPerPrEnabled: true,
				inheritedWorkId: "work-1",
				inheritedSegment: segment,
				model: AUTO_MODEL,
				toolNames: DEBUG_TOOL_NAMES,
				workerReport,
			}),
		)

		expect(factories).toEqual([
			telemetryFactory,
			attributionFactory,
			requestTimingExtension,
			autoRoutingFactory,
			expect.any(Function), // auto-model prompt rebuild
			mockCreateResponseRecoveryExtension.mock.results[0].value,
			clampFactory,
			infrastructureBreakerExtension,
			codexCorrelationExtension,
			dapExtension,
			workerReportFactory,
			mockCreateKimchiMcpAdapterExtension.mock.results[0].value,
			{ name: "kimchi-worker-permissions", factory: WORKER_PERMISSIONS_EXTENSION }, // last gate before perf
			perfExtension, // always last
		])
		expect(mockReadTelemetryConfig).toHaveBeenCalledTimes(1)
		expect(mockTelemetryExtension).toHaveBeenCalledWith(mockReadTelemetryConfig.mock.results[0].value)
		expect(mockCreateWorkAttributionExtension).toHaveBeenCalledWith("work-1", segment)
		expect(mockCreateResponseRecoveryExtension).toHaveBeenCalledWith({ headlessNotices: "suppress" })
		expect(mockCreateSubagentBashClampExtension).toHaveBeenCalledWith(
			900,
			expect.any(Number),
			"General-Purpose",
			expect.any(Function),
		)
		expect(mockCreateWorkerReportExtension).toHaveBeenCalledWith(workerReport)
	})

	it("registers work attribution exactly when the cost-per-PR resource is enabled", () => {
		const enabled = buildInlineExtensionFactories(makeDeps({ costPerPrEnabled: true }))
		expect(mockCreateWorkAttributionExtension).toHaveBeenCalledTimes(1)
		expect(mockCreateWorkAttributionExtension).toHaveBeenCalledWith(null, undefined)
		const attributionFactory = mockCreateWorkAttributionExtension.mock.results[0].value
		expect(enabled).toHaveLength(10)
		expect(enabled).toContain(attributionFactory)

		const disabled = buildInlineExtensionFactories(makeDeps({ costPerPrEnabled: false }))
		expect(disabled).toHaveLength(9)
		expect(disabled).not.toContain(attributionFactory)
	})

	it("uses the bash clamp when effectiveMaxDuration is positive and the default timeout when it is 0", () => {
		const clamped = buildInlineExtensionFactories(makeDeps({ effectiveMaxDuration: 60 }))
		expect(mockCreateSubagentBashClampExtension).toHaveBeenCalledWith(
			60,
			expect.any(Number),
			"General-Purpose",
			expect.any(Function),
		)
		expect(clamped).not.toContain(subagentBashDefaultTimeoutExtension)

		mockCreateSubagentBashClampExtension.mockClear()
		const unlimited = buildInlineExtensionFactories(makeDeps({ effectiveMaxDuration: 0 }))
		expect(mockCreateSubagentBashClampExtension).not.toHaveBeenCalled()
		expect(unlimited).toContain(subagentBashDefaultTimeoutExtension)
	})

	it("registers the auto-model factories only for routed models", () => {
		const autoRoutingFactory: InlineExtension = () => {}
		mockCreateAutoModelRoutingExtension.mockReturnValueOnce(autoRoutingFactory)

		const routed = buildInlineExtensionFactories(makeDeps({ model: AUTO_MODEL }))
		expect(mockCreateAutoModelRoutingExtension).toHaveBeenCalledWith()
		expect(routed).toContain(autoRoutingFactory)
		expect(routed).toHaveLength(11)

		mockCreateAutoModelRoutingExtension.mockClear()
		const concrete = buildInlineExtensionFactories(makeDeps({ model: CONCRETE_MODEL }))
		expect(mockCreateAutoModelRoutingExtension).not.toHaveBeenCalled()
		expect(concrete).not.toContain(autoRoutingFactory)
		expect(concrete).toHaveLength(9)
	})

	it("registers the dap extension exactly when shouldRegisterDapForTools admits the tool names", () => {
		expect(shouldRegisterDapForTools(DEBUG_TOOL_NAMES)).toBe(true)
		expect(buildInlineExtensionFactories(makeDeps({ toolNames: DEBUG_TOOL_NAMES }))).toContain(dapExtension)
		expect(shouldRegisterDapForTools(["read", "bash"])).toBe(false)
		expect(buildInlineExtensionFactories(makeDeps({ toolNames: ["read", "bash"] }))).not.toContain(dapExtension)
	})

	it.each([
		true,
		false,
	])("includes the named worker gate before the trailing perf extension (extensions=%s)", (effectiveExtensions) => {
		const factories = buildInlineExtensionFactories(makeDeps({ effectiveExtensions }))
		expect(factories.at(-1)).toBe(perfExtension)
		expect(factories.at(-2)).toEqual({
			name: "kimchi-worker-permissions",
			factory: WORKER_PERMISSIONS_EXTENSION,
		})
	})

	it("registers the worker-report extension only when a capability is provided", () => {
		const workerReportFactory: InlineExtension = () => {}
		mockCreateWorkerReportExtension.mockReturnValueOnce(workerReportFactory)
		const workerReport = { submit: vi.fn(), isAccepted: vi.fn(() => false) }

		expect(buildInlineExtensionFactories(makeDeps({ workerReport }))).toContain(workerReportFactory)
		expect(mockCreateWorkerReportExtension).toHaveBeenCalledWith(workerReport)

		mockCreateWorkerReportExtension.mockClear()
		expect(buildInlineExtensionFactories(makeDeps())).not.toContain(workerReportFactory)
		expect(mockCreateWorkerReportExtension).not.toHaveBeenCalled()
	})

	it("appends the MCP adapter factory only when the persona asks for MCP", () => {
		// true — the default for a persona with no extensions restriction.
		const enabled = buildInlineExtensionFactories(makeDeps({ effectiveExtensions: true }))
		expect(mockCreateKimchiMcpAdapterExtension).toHaveBeenCalledTimes(1)
		expect(enabled).toContain(mockCreateKimchiMcpAdapterExtension.mock.results[0].value)

		// Explicit persona extension list that includes MCP.
		mockCreateKimchiMcpAdapterExtension.mockClear()
		const explicitList = buildInlineExtensionFactories(makeDeps({ effectiveExtensions: ["mcp"] }))
		expect(mockCreateKimchiMcpAdapterExtension).toHaveBeenCalledTimes(1)
		expect(explicitList).toContain(mockCreateKimchiMcpAdapterExtension.mock.results[0].value)

		// An entry in the MCP namespace (a server/tool name, not the plain proxy)
		// still installs the adapter — the tool filter later narrows the surface.
		mockCreateKimchiMcpAdapterExtension.mockClear()
		const namespaced = buildInlineExtensionFactories(makeDeps({ effectiveExtensions: ["mcp__github_lookup"] }))
		expect(mockCreateKimchiMcpAdapterExtension).toHaveBeenCalledTimes(1)
		expect(namespaced).toContain(mockCreateKimchiMcpAdapterExtension.mock.results[0].value)
	})

	it("omits the MCP adapter factory when the mcp-apps resource toggle is off", () => {
		// The parent gates the same factory through plugins.mcp-apps in cli.ts;
		// off must mean off for subagent sessions too, matching the DAP toggle.
		const factories = buildInlineExtensionFactories(makeDeps({ mcpAppsEnabled: false }))

		expect(mockCreateKimchiMcpAdapterExtension).not.toHaveBeenCalled()
		expect(factories).toHaveLength(8)
	})

	it("omits the MCP adapter factory for allowlists that exclude MCP", () => {
		// An allowlist without "mcp" must not start the adapter (or spawn
		// servers) only to filter its tool out afterwards.
		const unrelated = buildInlineExtensionFactories(makeDeps({ effectiveExtensions: ["unrelated"] }))
		expect(mockCreateKimchiMcpAdapterExtension).not.toHaveBeenCalled()
		expect(unrelated).toHaveLength(8) // core factories + lazy worker permission gate + perf

		// The worker-report edge: workerReport + extensions:false resolves to
		// [], which no longer registers the adapter either.
		mockCreateKimchiMcpAdapterExtension.mockClear()
		const emptyArray = buildInlineExtensionFactories(makeDeps({ effectiveExtensions: [] }))
		expect(mockCreateKimchiMcpAdapterExtension).not.toHaveBeenCalled()
		expect(emptyArray).toHaveLength(8)
	})

	it("loads memory for extendable workers with the parent's override key", async () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources: { "extensions.memory": true } }))
		const createExtension = vi.mocked(createMemoryExtension)
		createExtension.mockClear()
		const memoryOverrideSessionManager = {} as InlineExtensionFactoryDeps["memoryOverrideSessionManager"]

		const factories = buildInlineExtensionFactories(makeDeps({ memoryOverrideSessionManager }))

		expect(factories).toHaveLength(10) // Core/MCP factories plus memory.
		const childApi = createExtensionApi()
		for (const factory of factories) await runInlineExtension(factory, childApi.api)

		expect(createExtension).toHaveBeenCalledOnce()
		expect(createExtension).toHaveBeenCalledWith({ overrideSessionKey: memoryOverrideSessionManager })
	})

	it("does not load memory into hermetic or opted-out worker processes", () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources: { "extensions.memory": true } }))
		const createExtension = vi.mocked(createMemoryExtension)
		createExtension.mockClear()
		const memoryOverrideSessionManager = {} as InlineExtensionFactoryDeps["memoryOverrideSessionManager"]
		buildInlineExtensionFactories(makeDeps({ effectiveExtensions: false, memoryOverrideSessionManager }))
		buildInlineExtensionFactories(makeDeps({ effectiveExtensions: [], memoryOverrideSessionManager }))
		vi.stubEnv("KIMCHI_MEMORY", "off")
		buildInlineExtensionFactories(makeDeps({ memoryOverrideSessionManager }))
		expect(createExtension).not.toHaveBeenCalled()
	})

	it("omits the MCP adapter factory for isolated children (effectiveExtensions false)", () => {
		const factories = buildInlineExtensionFactories(makeDeps({ effectiveExtensions: false }))

		expect(mockCreateKimchiMcpAdapterExtension).not.toHaveBeenCalled()
		expect(factories).toHaveLength(8) // core factories + lazy worker permission gate + perf
	})

	it("passes the effective cwd to the MCP adapter factory", () => {
		buildInlineExtensionFactories(makeDeps({ effectiveExtensions: true, effectiveCwd: "/repo-under-test" }))

		expect(mockCreateKimchiMcpAdapterExtension).toHaveBeenCalledWith({
			cwd: "/repo-under-test",
			suppressWarnings: true,
			lazyGatewayConnect: true,
			parentSessionId: "parent-session",
		})
	})

	it("rebuilds the system prompt from the routed model before the child's first turn", async () => {
		const buildSystemPrompt = vi.fn(() => "Rebuilt prompt")
		const onSystemPrompt = vi.fn()
		const routed = buildInlineExtensionFactories(makeDeps({ model: AUTO_MODEL, buildSystemPrompt, onSystemPrompt }))

		const childApi = createExtensionApi()
		childApi.setActiveTools(["tool_a"])
		for (const factory of routed) {
			await runInlineExtension(factory, childApi.api)
		}
		const beforeAgentStart = childApi.getHandler("before_agent_start") as (
			event: unknown,
			ctx: unknown,
		) => { systemPrompt: string } | undefined

		const result = await beforeAgentStart(
			{},
			{ model: CONCRETE_MODEL, sessionManager: { getSessionId: () => "child-1" } },
		)

		expect(buildSystemPrompt).toHaveBeenCalledWith(["tool_a"], CONCRETE_MODEL.id)
		expect(onSystemPrompt).toHaveBeenCalledWith("Rebuilt prompt")
		expect(result).toEqual({ systemPrompt: "Rebuilt prompt" })
	})
})

describe("runAgent — worker permission role", () => {
	let ctx: ReturnType<typeof makeFakeCtx>
	let pi: ReturnType<typeof makeFakePi>

	beforeEach(() => {
		ctx = makeFakeCtx()
		pi = makeFakePi()
		mockCreateAgentSession.mockReset()
		mockGetConfig.mockReturnValue(makeTypeConfig({ extensions: false, skills: false }))
		mockGetAgentConfig.mockReturnValue(makeAgentConfig({ name: "Explore" }))
		mockGetToolNamesForType.mockReturnValue([])
	})

	afterEach(() => {
		vi.clearAllMocks()
		Reflect.deleteProperty(process.env, "KIMCHI_AGENT_PERSONA")
	})

	it("passes parent, persona, agent ID, and description to the worker role", async () => {
		const session = makeFakeSession({})
		mockCreateAgentSession.mockResolvedValue({
			session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
			extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
				ReturnType<typeof createAgentSession>
			>["extensionsResult"],
		})

		await runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Explore", "look around", {
			pi: pi as unknown as RunOptions["pi"],
			agentId: "agent-7",
			description: "inspect the settings",
		})

		expect(mockCreateWorkerPermissionsExtension).toHaveBeenCalledWith({
			parentSessionId: "session-1",
			persona: "Explore",
			agentId: "agent-7",
			description: "inspect the settings",
		})
	})

	it("does not leave the persona env var set when the child session cannot be created", async () => {
		mockCreateAgentSession.mockRejectedValue(new Error("session creation failed"))

		await expect(
			runAgent(ctx as unknown as Parameters<typeof runAgent>[0], "Explore", "look around", {
				pi: pi as unknown as RunOptions["pi"],
			}),
		).rejects.toThrow("session creation failed")

		expect(process.env.KIMCHI_AGENT_PERSONA).toBeUndefined()
	})

	it("does not leave a finished sibling's persona in the environment when runs overlap", async () => {
		mockGetAgentConfig.mockImplementation((type: string) => makeAgentConfig({ name: type }))
		// Start a run and wait until its turn is in flight; `finish` ends the turn.
		const startRun = async (type: string) => {
			let finish = () => {}
			let started = () => {}
			const turnStarted = new Promise<void>((resolve) => {
				started = resolve
			})
			const session = makeFakeSession({
				promptAction: () => {
					started()
					return new Promise<void>((resolve) => {
						finish = resolve
					})
				},
			})
			mockCreateAgentSession.mockResolvedValueOnce({
				session: session as unknown as Awaited<ReturnType<typeof createAgentSession>>["session"],
				extensionsResult: { extensions: [], tools: [] } as unknown as Awaited<
					ReturnType<typeof createAgentSession>
				>["extensionsResult"],
			})
			const done = runAgent(ctx as unknown as Parameters<typeof runAgent>[0], type, "look around", {
				pi: pi as unknown as RunOptions["pi"],
			}).catch(() => undefined)
			await turnStarted
			return { done, finish: () => finish() }
		}

		const older = await startRun("Explore")
		const newer = await startRun("Builder")
		expect(process.env.KIMCHI_AGENT_PERSONA).toBe("Builder")

		// The older run ends first: the variable stays with the run still active.
		older.finish()
		await older.done
		expect(process.env.KIMCHI_AGENT_PERSONA).toBe("Builder")

		// The later run found "Explore" when it started. Putting that back would
		// leave a finished run's persona in the environment for good.
		newer.finish()
		await newer.done
		expect(process.env.KIMCHI_AGENT_PERSONA).toBeUndefined()
	})
})
