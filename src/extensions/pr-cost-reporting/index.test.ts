import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent"
import {
	readReportingConsentSnapshot as barrelReadReportingConsentSnapshot,
	readReportingState as barrelReadReportingState,
	setReportingConsent as barrelSetReportingConsent,
	COST_PER_PR_RESOURCE_ID,
	queueSnapshots,
	type ReportingConsentSnapshot,
	type ReportingState,
	readReportingState,
	runReconciliationPass,
	setReportingEnabled,
} from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	__resetPrReportingConflictFallbacksForTest,
	readPrReportingConsent,
	readPrReportingPreferences,
	writePrReportingConsent,
} from "../../config.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { INFRA_BREAKER_THRESHOLD_ENV } from "../../upstream-retry-patch.js"
import { createCommandContext, createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { installKimchiHostPorts, kimchiHostPorts } from "../work-attribution/host-ports.js"
import * as supervisor from "../work-attribution/reconcile-supervisor.js"
import { WORK_CHANGED_EVENT, WORK_STATE_REQUEST_EVENT, type WorkStateRequest } from "../work-attribution.js"
import { CI_VARIABLES } from "./automation.js"
import reportingExtension, { __resetPrReportingActivationWarningsForTest } from "./index.js"

// The extension reads reporting state through the bridge barrel; its queue reads host
// config through HostPorts, so bind Kimchi's in-process host outside a supervisor pass.
installKimchiHostPorts()
// Wrap the state read so the blocked-read test can gate it without touching the queue.
vi.mock("@getkimchi/kimchi-bridge/reconcile", async (original) => {
	const actual = await original<typeof import("@getkimchi/kimchi-bridge/reconcile")>()
	return {
		...actual,
		readReportingConsentSnapshot: vi.fn(actual.readReportingConsentSnapshot),
		readReportingState: vi.fn(actual.readReportingState),
		setReportingConsent: vi.fn(actual.setReportingConsent),
	}
})

const consentMigrationProbe = vi.hoisted(() => ({
	reads: 0,
	duringSecondRead: undefined as (() => void) | undefined,
}))
vi.mock("../../config.js", async (original) => {
	const actual = await original<typeof import("../../config.js")>()
	return {
		...actual,
		readPrReportingPreferences: (configPath?: string) => {
			const value = actual.readPrReportingPreferences(configPath)
			if (consentMigrationProbe.reads === 0) consentMigrationProbe.duringSecondRead?.()
			consentMigrationProbe.reads += 1
			return value
		},
	}
})

vi.mock("../work-attribution/reconcile-supervisor.js", () => ({
	reconciliationStartedAt: vi.fn(() => undefined),
	subscribeReportingReconciliation: vi.fn(),
	requestWorkReconciliation: vi.fn(),
}))
const mode = vi.hoisted(() => ({ acp: false }))
vi.mock("../../modes/acp/state.js", () => ({
	get IS_ACP_MODE() {
		return mode.acp
	},
}))
let directory: string
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "kimchi-reporting-extension-"))
	vi.stubEnv("PI_CODING_AGENT_DIR", directory)
	// The isolated home is shared by the whole file; start each test unmigrated.
	const configPath = join(homedir(), ".config", "kimchi", "config.json")
	mkdirSync(join(homedir(), ".config", "kimchi"), { recursive: true })
	writeFileSync(configPath, "{}")
	__resetPrReportingConflictFallbacksForTest()
	__resetPrReportingActivationWarningsForTest()
	vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
	// CI runners set these; each test opts into automation explicitly.
	for (const name of [...CI_VARIABLES, "KIMCHI_PR_COST_REPORTING", INFRA_BREAKER_THRESHOLD_ENV]) vi.stubEnv(name, "")
	vi.mocked(supervisor.subscribeReportingReconciliation).mockReturnValue(async () => {})
})
afterEach(() => {
	consentMigrationProbe.reads = 0
	consentMigrationProbe.duringSecondRead = undefined
	vi.clearAllMocks()
	vi.unstubAllEnvs()
	__resetPrReportingConflictFallbacksForTest()
	rmSync(directory, { recursive: true, force: true })
})
/** An extension API whose work tracking reports `current()` as the tracked main session. */
function trackedApi(current: () => ExtensionContext) {
	const api = createExtensionApi()
	api.api.events.on(WORK_STATE_REQUEST_EVENT, (value) => {
		Object.assign(value as WorkStateRequest, { tracking: true, current: { workId: "test-work", ctx: current() } })
	})
	return api
}

describe("optional PR reporting", () => {
	it("does not break session startup or turn completion when reporting state is damaged", async () => {
		await setReportingEnabled(directory, true)
		writeFileSync(join(directory, "pr-cost-reporting", "state.json"), "{broken")
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await expect(
			api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx),
		).resolves.toBeUndefined()
		await expect(Promise.resolve(api.getHandler("agent_end")({}, ctx))).resolves.toBeUndefined()
		expect(supervisor.requestWorkReconciliation).not.toHaveBeenCalled()
		await api.getHandler("session_shutdown")({}, ctx)
	})
	it("shows the default-on notice once across launches and says how to turn it off", async () => {
		const ctx = createContext()
		const notices: unknown[] = []
		for (let launch = 0; launch < 2; launch++) {
			const api = trackedApi(() => ctx)
			reportingExtension(api.api)
			await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
			await api.getHandler("agent_end")({}, ctx)
			await api.getHandler("session_shutdown")({}, ctx)
			notices.push(...api.getAppendedEntries("pr-cost-reporting-notice"))
		}
		expect(notices).toEqual([expect.stringContaining("/pr-reporting off")])
		// Consecutive info notifications replace one another in the TUI.
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
	it("shows the default-on notice in Studio after the first turn, once the client knows the session", async () => {
		mode.acp = true
		try {
			const ctx = createContext()
			const api = trackedApi(() => ctx)
			reportingExtension(api.api)
			await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
			// Studio drops notifications for a session it has not registered yet.
			expect(ctx.ui.notify).not.toHaveBeenCalled()
			expect((await readReportingState(directory)).defaultNoticeShown).toBeUndefined()
			await api.getHandler("agent_end")({}, ctx)
			await api.getHandler("session_shutdown")({}, ctx)
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("/pr-reporting off"), "info")
			expect(api.getAppendedEntries("pr-cost-reporting-notice")).toEqual([])
		} finally {
			mode.acp = false
		}
	})
	it("lets the turn finish while reporting state is still being read", async () => {
		await setReportingEnabled(directory, true)
		const state = await readReportingState(directory)
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		let release!: (value: ReportingState) => void
		const blocked = new Promise<ReportingState>((resolve) => {
			release = resolve
		})
		const read = vi.mocked(barrelReadReportingState).mockReturnValueOnce(blocked)
		let finished = false
		const dispatched = Promise.resolve(api.getHandler("agent_end")({}, ctx)).then(() => {
			finished = true
		})
		try {
			// The read stays blocked until `finally`, so a longer limit cannot pass a
			// handler that waits for it. A stall past a short limit failed it falsely.
			await vi.waitFor(() => expect(finished).toBe(true), { timeout: 3_000 })
			expect(supervisor.requestWorkReconciliation).not.toHaveBeenCalled()
		} finally {
			release(state)
			await dispatched
			await api.getHandler("session_shutdown")({}, ctx)
			read.mockRestore()
		}
	})
	it.each(["telemetry-off", "explicit-on", "explicit-off"])("skips the default notice for %s", async (choice) => {
		if (choice === "telemetry-off") vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "false")
		else await setReportingEnabled(directory, choice === "explicit-on")
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		await api.getHandler("agent_end")({}, ctx)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(api.getAppendedEntries("pr-cost-reporting-notice")).toEqual([])
		if (choice !== "explicit-on") expect(supervisor.requestWorkReconciliation).not.toHaveBeenCalled()
		await api.getHandler("session_shutdown")({}, ctx)
	})
	it("logs a forced activation failure once per process without notifying", async () => {
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		const configPath = join(homedir(), ".config/kimchi/config.json")
		writeFileSync(configPath, JSON.stringify({ prReportingPolicy: { protocol: 1, enforcement: "on" } }))
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(warning).toHaveBeenCalledWith(
			"kimchi: PR reporting is holding pending events; local enforcement state is not valid (error)",
		)
		await api.getHandler("agent_end")({}, ctx)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		await api.getHandler("session_shutdown")({}, ctx)
		expect(warning).toHaveBeenCalledTimes(1)

		Object.assign(ctx, { hasUI: false })
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		await api.getHandler("agent_end")({}, ctx)
		await api.getHandler("session_shutdown")({}, ctx)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(warning).toHaveBeenCalledTimes(1)
		warning.mockRestore()
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
	})
	it("shows one conflict warning per session, including a new session in the same process", async () => {
		await setReportingEnabled(directory, false)
		writePrReportingConsent("on")
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		for (let startup = 0; startup < 2; startup++) {
			await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
			await api.getHandler("agent_end")({}, ctx)
			await api.getHandler("session_shutdown")({}, ctx)
			const conflicts = vi
				.mocked(ctx.ui.notify)
				.mock.calls.filter(([message]) => String(message).includes("consent choices conflict"))
			expect(conflicts).toHaveLength(startup + 1)
		}
	})
	it("repeats the ACP conflict notice at the first agent end after session registration", async () => {
		mode.acp = true
		try {
			await setReportingEnabled(directory, false)
			writePrReportingConsent("on")
			const ctx = createContext()
			const api = trackedApi(() => ctx)
			reportingExtension(api.api)
			await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
			// Studio drops this early notice while registering the session.
			vi.mocked(ctx.ui.notify).mockClear()

			await api.getHandler("agent_end")({}, ctx)

			await vi.waitFor(() =>
				expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
					expect.stringContaining("consent choices conflict"),
					"warning",
				),
			)
			await api.getHandler("session_shutdown")({}, ctx)
		} finally {
			mode.acp = false
		}
	})
	it("retries a failed consent migration with an explicit session-start result", async () => {
		const reader = vi.mocked(barrelReadReportingConsentSnapshot).mockRejectedValueOnce(new Error("queue locked"))
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(readPrReportingPreferences().sync).toBeUndefined()
		await api.getHandler("session_shutdown")({}, ctx)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(reader).toHaveBeenCalledTimes(2)
		expect(readPrReportingPreferences().sync?.state).toBe("synchronized")
		await api.getHandler("session_shutdown")({}, ctx)
	})
	it("shows the recovery instruction when a command encounters a conflict", async () => {
		await setReportingEnabled(directory, false)
		const snapshot = await barrelReadReportingConsentSnapshot(directory)
		const reader = vi.mocked(barrelReadReportingConsentSnapshot)
		reader.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, choice: "off" })
		try {
			const api = createExtensionApi()
			reportingExtension(api.api)
			const ctx = createCommandContext()
			await api.getRegisteredCommand("pr-reporting").handler("on", ctx)
			expect(readPrReportingPreferences().sync?.state).toBe("conflict")
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("consent choices conflict"), "warning")
		} finally {
			reader.mockRestore()
		}
	})
	it("explains an in-memory conflict in the status command", async () => {
		await setReportingEnabled(directory, false)
		const configDirectory = join(homedir(), ".config", "kimchi")
		writeFileSync(join(configDirectory, "config.json"), '{"prReporting":"on"}')
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		chmodSync(configDirectory, 0o500)
		try {
			await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
			const commandCtx = createCommandContext()
			vi.mocked(commandCtx.ui.notify).mockClear()
			await api.getRegisteredCommand("pr-reporting").handler("status", commandCtx)
			expect(readPrReportingConsent()).toBe("off")
			expect(commandCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("consent choices conflict"), "warning")
		} finally {
			chmodSync(configDirectory, 0o700)
		}
		await api.getHandler("session_shutdown")({}, ctx)
	})
	it("does not schedule delivery while a config-off conflict retains a legacy opt-in", async () => {
		await setReportingEnabled(directory, true)
		const configPath = join(homedir(), ".config", "kimchi", "config.json")
		writeFileSync(configPath, '{"prReporting":"off"}')
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		await api.getHandler("agent_end")({}, ctx)
		expect(readPrReportingConsent()).toBe("off")
		expect(supervisor.requestWorkReconciliation).not.toHaveBeenCalled()
		await api.getHandler("session_shutdown")({}, ctx)
	})
	it("cancels the old account context before switching to another project session", async () => {
		let ctx = createContext({ cwd: "/first" })
		const api = trackedApi(() => ctx)
		const stop = vi.fn(async () => {})
		vi.mocked(supervisor.subscribeReportingReconciliation).mockReturnValue(stop)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		ctx = createContext({ cwd: "/other" })
		api.api.events.emit(WORK_CHANGED_EVENT, {})
		expect(stop).toHaveBeenCalledOnce()
		expect(supervisor.subscribeReportingReconciliation).toHaveBeenCalledTimes(2)
		await api.getHandler("session_shutdown")({}, ctx)
	})
	it("stays inactive when work tracking is absent or this is a child", async () => {
		const api = createExtensionApi()
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, createContext())
		expect(supervisor.subscribeReportingReconciliation).not.toHaveBeenCalled()
		expect(existsSync(join(directory, "pr-cost-reporting"))).toBe(false)
		await api.getHandler("agent_end")({}, createContext())
		expect(supervisor.requestWorkReconciliation).not.toHaveBeenCalled()
	})
	it("starts main reporting by default and refreshes immediately when enabled or a turn ends", async () => {
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		const stop = vi.fn(async () => {})
		vi.mocked(supervisor.subscribeReportingReconciliation).mockReturnValue(stop)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(supervisor.subscribeReportingReconciliation).toHaveBeenCalledOnce()
		expect((await readReportingState(directory)).enabled).toBe(true)
		const command = api.getRegisteredCommand("pr-reporting")
		const commandCtx = createCommandContext()
		await command.handler("on", commandCtx)
		expect(supervisor.requestWorkReconciliation).toHaveBeenCalledOnce()
		expect((await readReportingState(directory)).enabled).toBe(true)
		expect(commandCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("request and billing IDs"), "info")
		await api.getHandler("agent_end")({}, ctx)
		await vi.waitFor(() => expect(supervisor.requestWorkReconciliation).toHaveBeenCalledTimes(2))
		await command.handler("off", commandCtx)
		expect((await readReportingState(directory)).enabled).toBe(false)
		await api.getHandler("session_shutdown")({}, ctx)
		expect(stop).toHaveBeenCalledOnce()
		await api.getHandler("agent_end")({}, ctx)
		expect(supervisor.requestWorkReconciliation).toHaveBeenCalledTimes(2)
	})
	it.each([
		["tui", true],
		["rpc", true],
		["print", false],
		["json", false],
	] as const)("keeps attributing in a %s session and reports only when interactive", async (mode, deliver) => {
		const ctx = createContext({ mode })
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		// A session that never uploads reads no history; the next interactive session builds the same reports.
		const subscriptions = vi.mocked(supervisor.subscribeReportingReconciliation).mock.calls
		expect(subscriptions).toHaveLength(deliver ? 1 : 0)
		if (deliver) {
			// The extension registers its session cwd with the supervisor; the
			// bridge pass runs reconcileReporting with that cwd (asserted by the
			// supervisor and bridge pass suites).
			expect(subscriptions[0][0]()).toBe(ctx.cwd)
		}
		const commandCtx = { ...createCommandContext(), mode }
		await api.getRegisteredCommand("pr-reporting").handler("status", commandCtx)
		const [[text]] = vi.mocked(commandCtx.ui.notify).mock.calls
		if (deliver) expect(text).not.toContain("This session")
		else
			expect(text).toContain(
				[
					"This session   No uploads; local attribution continues",
					`               Reason: non-interactive ${mode === "json" ? "JSON" : "print"} mode`,
				].join("\n"),
			)
		await api.getHandler("session_shutdown")({}, ctx)
	})
	it("shows that a CI session does not upload while reporting stays on", async () => {
		vi.stubEnv("GITHUB_ACTIONS", "true")
		const api = createExtensionApi()
		reportingExtension(api.api)
		const commandCtx = createCommandContext()
		await api.getRegisteredCommand("pr-reporting").handler("status", commandCtx)
		expect(commandCtx.ui.notify).toHaveBeenCalledWith(
			[
				"PR reporting   Enabled (SaaS default)",
				"This session   No uploads; local attribution continues",
				"               Reason: CI environment (GITHUB_ACTIONS)",
				"Repositories   0 queued · 0 acknowledged",
			].join("\n"),
			"info",
		)
	})
	it("suggests on, off and status after /pr-reporting and narrows them as the user types", async () => {
		const api = createExtensionApi()
		reportingExtension(api.api)
		const { getArgumentCompletions } = api.getRegisteredCommand("pr-reporting")
		const values = async (prefix: string) =>
			(await getArgumentCompletions?.(prefix))?.map((item) => [item.value, item.label]) ?? []
		expect(await getArgumentCompletions?.("")).toEqual(
			["on", "off", "status"].map((value) => ({ value, label: value, description: expect.any(String) })),
		)
		expect(await values("o")).toEqual([
			["on", "on"],
			["off", "off"],
		])
		expect(await values("OF")).toEqual([["off", "off"]])
		expect(await values(" st")).toEqual([["status", "status"]])
		expect(await values("x")).toEqual([])
	})
	it.each([false, true])("informs once that a repository is partially reported (Studio=%s)", async (acp) => {
		mode.acp = acp
		try {
			await setReportingEnabled(directory, true)
			const repositoryNames = ["owner/repo", "owner/other"] as const
			await queueSnapshots(
				directory,
				repositoryNames.map((name, index) => ({
					account: {
						apiUrl: "https://api.example",
						organizationId: "11111111-1111-4111-8111-111111111111",
						userId: "22222222-2222-4222-8222-222222222222",
					},
					content: {
						repository: { provider: "github", host: "github.com", id: String(42 + index), name },
						pullRequests: [],
						requests: [
							{
								requestId:
									index === 0 ? "33333333-3333-4333-8333-333333333333" : "44444444-4444-4444-8444-444444444444",
								billingRecordIds: [],
								startedAt: "2026-10-04T12:00:00Z",
								allocation: { kind: "unlinked", pullRequestIds: [], method: "native" },
							},
						],
						coverage: { observedRequests: 1, unpricedRequests: 1, historyComplete: false, trimmedRequests: 3 },
					},
				})),
			)
			const text = repositoryNames
				.map((name) => `PR costs for ${name} are partially reported: limit reached. See /pr-reporting status.`)
				.join("\n")
			const ctx = createContext()
			for (let launch = 0; launch < 2; launch++) {
				const api = trackedApi(() => ctx)
				reportingExtension(api.api)
				await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
				// Studio drops notifications for a session it has not registered yet.
				if (acp && launch === 0) expect(ctx.ui.notify).not.toHaveBeenCalled()
				await api.getHandler("agent_end")({}, ctx)
				await api.getHandler("session_shutdown")({}, ctx)
			}
			expect(vi.mocked(ctx.ui.notify).mock.calls.filter(([, level]) => level === "info")).toEqual([[text, "info"]])
			expect(text).toContain("\n")
		} finally {
			mode.acp = false
		}
	})
})

describe("config-owned PR reporting consent", () => {
	it("writes the config choice before the legacy state write", async () => {
		await setReportingEnabled(directory, true)
		vi.mocked(barrelSetReportingConsent).mockRejectedValueOnce(new Error("queue locked"))
		const api = createExtensionApi()
		reportingExtension(api.api)
		const commandCtx = createCommandContext()
		await api.getRegisteredCommand("pr-reporting").handler("off", commandCtx)
		expect(commandCtx.ui.notify).toHaveBeenCalledWith(
			"PR reporting state could not be saved or read. Existing reports were retained.",
			"warning",
		)
		// The failed mirror retains its earlier raw opt-in; live effective consent is still off.
		expect(readPrReportingConsent()).toBe("off")
		expect((await readReportingState(directory)).enabled).toBe(false)
		expect(JSON.parse(readFileSync(join(directory, "pr-cost-reporting", "state.json"), "utf8")).enabled).toBe(true)
	})

	it("shows the legacy state before any choice and the config value after one", async () => {
		const api = createExtensionApi()
		reportingExtension(api.api)
		const command = api.getRegisteredCommand("pr-reporting")
		// No session_start ran: the config key is absent, so the legacy state is the source.
		const legacyCtx = createCommandContext()
		await command.handler("status", legacyCtx)
		expect(legacyCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Enabled (SaaS default)"), "info")
		await command.handler("off", createCommandContext())
		const configCtx = createCommandContext()
		await command.handler("status", configCtx)
		expect(configCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Disabled (from config)"), "info")
	})

	it("seeds a telemetry-following queue from the legacy state on session start", async () => {
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(readPrReportingConsent()).toBe("follow-telemetry")
	})

	it("keeps a telemetry-following queue following when telemetry is currently off", async () => {
		// A default queue reads {enabled:false, followsTelemetry:true} while telemetry is
		// off; the inherited policy must not become an explicit opt-out.
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "false")
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(readPrReportingConsent()).toBe("follow-telemetry")
		// Turning telemetry back on restores the inherited reporting behavior.
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
		expect((await readReportingState(directory)).enabled).toBe(true)
		await api.getHandler("session_shutdown")({}, ctx)
	})

	it("seeds an explicit legacy opt-out as off", async () => {
		await setReportingEnabled(directory, false)
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(readPrReportingConsent()).toBe("off")
	})

	it("seeds an explicit legacy opt-in as on", async () => {
		await setReportingEnabled(directory, true)
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(readPrReportingConsent()).toBe("on")
	})

	it("preserves an explicit choice made during migration's last consent check", async () => {
		await setReportingEnabled(directory, true)
		const snapshot = await barrelReadReportingConsentSnapshot(directory)
		vi.mocked(barrelReadReportingConsentSnapshot).mockClear()
		let release!: (value: ReportingConsentSnapshot) => void
		const blocked = new Promise<ReportingConsentSnapshot>((resolve) => {
			release = resolve
		})
		const read = vi.mocked(barrelReadReportingConsentSnapshot).mockReturnValueOnce(blocked)
		consentMigrationProbe.reads = 0
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		const starting = api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
		// Let the raw snapshot resolve, then let another actor's config write land
		// before the following preference read establishes the inferred value.
		consentMigrationProbe.duringSecondRead = () => writePrReportingConsent("off")
		release(snapshot)
		await starting
		expect(readPrReportingConsent()).toBe("off")
		await api.getHandler("session_shutdown")({}, ctx)
		read.mockRestore()
	})

	it("does not reseed when the config already owns the choice", async () => {
		writePrReportingConsent("on")
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		expect(readPrReportingConsent()).toBe("on")
	})

	it("does not throw on an unreadable legacy state and leaves the key absent", async () => {
		await setReportingEnabled(directory, true)
		writeFileSync(join(directory, "pr-cost-reporting", "state.json"), "{broken")
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await expect(
			api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx),
		).resolves.toBeUndefined()
		expect(readPrReportingConsent()).toBeUndefined()
		expect(error).toHaveBeenCalled()
		error.mockRestore()
	})

	it("does not reject session start when the consent write fails and leaves the key absent", async () => {
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		const configDir = join(homedir(), ".config", "kimchi")
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		// A read-only config directory makes the seed write fail like a real EACCES.
		chmodSync(configDir, 0o500)
		try {
			await expect(
				api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx),
			).resolves.toBeUndefined()
			expect(readPrReportingConsent()).toBeUndefined()
			expect(error).toHaveBeenCalled()
		} finally {
			chmodSync(configDir, 0o755)
			error.mockRestore()
			await api.getHandler("session_shutdown")({}, ctx)
		}
	})
})

describe("a reporting pass between the steps of a consent change", () => {
	const configPath = () => join(homedir(), ".config", "kimchi", "config.json")
	const rawLegacy = () => JSON.parse(readFileSync(join(directory, "pr-cost-reporting", "state.json"), "utf8"))

	/** A real pass with only the reporting channel, holding its lease throughout. */
	async function reportingPass(cwd: string | undefined): Promise<void> {
		await runReconciliationPass({ reporting: cwd === undefined ? undefined : { cwd } }, kimchiHostPorts(), {
			signal: new AbortController().signal,
			assertLease: () => {},
		})
	}

	/** One pass the way the supervisor builds it: reporting runs only when the session's getter yields a cwd. */
	async function supervisedPass(): Promise<void> {
		await reportingPass(vi.mocked(supervisor.subscribeReportingReconciliation).mock.calls.at(-1)?.[0]())
	}

	async function launch() {
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		return {
			ctx,
			command: async (argument: string) => {
				const commandCtx = createCommandContext()
				await api.getRegisteredCommand("pr-reporting").handler(argument, commandCtx)
				return commandCtx
			},
			/** The turn's background work is awaited by shutdown, not by the handler. */
			turn: () => api.getHandler("agent_end")({}, ctx),
			quit: () => api.getHandler("session_shutdown")({}, ctx),
		}
	}

	it("keeps an on choice whose mirror write failed, through the passes that follow", async () => {
		const session = await launch()
		vi.mocked(barrelSetReportingConsent).mockRejectedValueOnce(new Error("queue locked"))
		await session.command("on")
		expect(readPrReportingPreferences().sync).toMatchObject({ state: "pending", config: "on" })
		await supervisedPass()
		await session.turn()
		await session.quit()
		await supervisedPass()

		const next = await launch()
		expect(readPrReportingPreferences()).toMatchObject({
			consent: "on",
			sync: { state: "synchronized", config: "on", legacy: "on" },
		})
		expect(readPrReportingConsent(undefined, directory)).toBe("on")
		expect(next.ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("conflict"), "warning")
		await next.quit()
	})

	it("adopts an opt-in another build made during the session instead of overwriting it", async () => {
		await setReportingEnabled(directory, false)
		const session = await launch()
		expect(readPrReportingPreferences()).toMatchObject({ consent: "off", sync: { state: "synchronized" } })
		// An older build writes only state.json.
		await setReportingEnabled(directory, true)
		await supervisedPass()
		expect(rawLegacy().enabled).toBe(true)
		await session.turn()
		await session.quit()

		const next = await launch()
		expect(readPrReportingPreferences()).toMatchObject({
			consent: "on",
			sync: { state: "synchronized", config: "on", legacy: "on" },
		})
		await next.quit()
	})

	it("keeps the stored choice when config.json is unreadable while a pass runs", async () => {
		const session = await launch()
		await session.command("on")
		const stored = readFileSync(configPath(), "utf8")
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		writeFileSync(configPath(), '{"prReporting":')
		await supervisedPass()
		await session.turn()
		await session.quit()
		writeFileSync(configPath(), stored)
		error.mockRestore()

		const next = await launch()
		expect(readFileSync(configPath(), "utf8")).toBe(stored)
		expect(readPrReportingConsent(undefined, directory)).toBe("on")
		expect(rawLegacy().enabled).toBe(true)
		expect(next.ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("conflict"), "warning")
		await next.quit()
	})

	it("reports a choice whose mirror write is pending as paused, not as enabled", async () => {
		const session = await launch()
		vi.mocked(barrelSetReportingConsent).mockRejectedValueOnce(new Error("queue locked"))
		await session.command("on")
		expect(readPrReportingConsent(undefined, directory)).toBe("off")
		const status = await session.command("status")
		expect(status.ui.notify).toHaveBeenCalledWith(expect.stringContaining("PR reporting   Paused"), "info")
		expect(status.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Enabled"), expect.anything())
		await session.quit()
	})

	it("retries an opt-out whose mirror write failed at the end of the next turn", async () => {
		await setReportingEnabled(directory, true)
		const session = await launch()
		vi.mocked(barrelSetReportingConsent).mockRejectedValueOnce(new Error("queue locked"))
		await session.command("off")
		// Until the retry, everything that reads only state.json still sees the opt-in.
		expect(rawLegacy().enabled).toBe(true)
		await session.turn()
		await session.quit()
		expect(rawLegacy().enabled).toBe(false)
		expect(readPrReportingPreferences()).toMatchObject({
			consent: "off",
			sync: { state: "synchronized", config: "off", legacy: "off" },
		})
	})

	it("pauses with the conflict warning when a pass already in flight stored the fail-closed off", async () => {
		const session = await launch()
		vi.mocked(barrelSetReportingConsent).mockRejectedValueOnce(new Error("queue locked"))
		await session.command("on")
		// A pass that built its input before the command no longer consults the session.
		await reportingPass(session.ctx.cwd)
		expect(rawLegacy()).toMatchObject({ enabled: false })
		await session.quit()

		const next = await launch()
		expect(readPrReportingPreferences()).toMatchObject({ consent: "on", sync: { state: "conflict", config: "on" } })
		expect(readPrReportingConsent(undefined, directory)).toBe("off")
		expect(next.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("consent choices conflict"), "warning")
		await next.quit()
	})
})

describe("a session given another agent directory", () => {
	const configPath = () => join(homedir(), ".config", "kimchi", "config.json")
	const defaultDir = () => join(homedir(), ".config", "kimchi", "harness")
	const storedChoice = async (agentDir: string) => (await barrelReadReportingConsentSnapshot(agentDir)).choice

	/** The way entry.ts leaves the environment: a derived directory carries its marker, a chosen one does not. */
	function useAgentDir(agentDir: string, derived: boolean): void {
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir)
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR_DERIVED", derived ? agentDir : "")
	}

	async function launch() {
		const ctx = createContext()
		const api = trackedApi(() => ctx)
		reportingExtension(api.api)
		await api.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
		return {
			ctx,
			command: async (argument: string) => {
				const commandCtx = createCommandContext()
				await api.getRegisteredCommand("pr-reporting").handler(argument, commandCtx)
				return commandCtx
			},
			turn: () => api.getHandler("agent_end")({}, ctx),
			quit: () => api.getHandler("session_shutdown")({}, ctx),
		}
	}

	async function chooseInDefaultDirectory(choice: "on" | "off"): Promise<string> {
		useAgentDir(defaultDir(), true)
		const session = await launch()
		await session.command(choice)
		await session.quit()
		expect(readPrReportingPreferences().sync).toMatchObject({ state: "synchronized", config: choice })
		return readFileSync(configPath(), "utf8")
	}

	// The isolated home is shared by the whole file: each test starts with the directory a
	// default session would have, and leaves none behind.
	beforeEach(() => mkdirSync(defaultDir(), { recursive: true }))
	afterEach(() => rmSync(defaultDir(), { recursive: true, force: true }))

	it("does not judge the consent record by that directory's state", async () => {
		const record = await chooseInDefaultDirectory("on")

		useAgentDir(directory, false)
		const other = await launch()
		await other.turn()
		await runReconciliationPass({ reporting: { cwd: directory } }, kimchiHostPorts(), {
			signal: new AbortController().signal,
			assertLease: () => {},
		})
		await other.quit()
		expect(readFileSync(configPath(), "utf8")).toBe(record)
		expect(kimchiHostPorts().reportingConsent?.()).toBe("on")
		expect(other.ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("conflict"), "warning")

		useAgentDir(defaultDir(), true)
		const home = await launch()
		expect(readPrReportingConsent(undefined, defaultDir())).toBe("on")
		expect(home.ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("conflict"), "warning")
		await home.quit()
	})

	it("applies a choice made there to the default directory's state", async () => {
		await chooseInDefaultDirectory("on")

		useAgentDir(directory, false)
		const other = await launch()
		await other.command("off")
		await other.quit()
		expect(readPrReportingPreferences()).toMatchObject({
			consent: "off",
			sync: { state: "synchronized", config: "off", legacy: "off" },
		})
		expect(await storedChoice(defaultDir())).toBe("off")
		expect(kimchiHostPorts().reportingConsent?.()).toBe("off")
	})

	it("creates the default directory when only the other one has ever been used", async () => {
		rmSync(defaultDir(), { recursive: true, force: true })
		useAgentDir(directory, false)
		const other = await launch()
		await other.command("on")
		await other.quit()
		expect(readPrReportingPreferences()).toMatchObject({
			consent: "on",
			sync: { state: "synchronized", config: "on", legacy: "on" },
		})
		expect(await storedChoice(defaultDir())).toBe("on")
		expect(kimchiHostPorts().reportingConsent?.()).toBe("on")
	})

	it("keeps using the session's own directory when it is the default one, however it was named", async () => {
		await chooseInDefaultDirectory("on")
		// Named explicitly, but the same directory.
		useAgentDir(defaultDir(), false)
		const session = await launch()
		expect(kimchiHostPorts().reportingConsent?.()).toBe("on")
		expect(session.ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("conflict"), "warning")
		await session.quit()
	})
})
