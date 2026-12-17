import type { CustomEntry } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type AllowedPermissionModes, fetchOrgPolicy } from "../../api/org-settings.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { seedOrgPolicy } from "../__mocks__/org-policy.js"
import { PARENT_SESSION_ID_ENV_KEY } from "../agents/manager/constants.js"
import type { LoadedConfig } from "./config.js"
import { PERMISSION_MODE_SESSION_ENTRY_TYPE } from "./mode.js"
import {
	bindPermissionModeToFile,
	clearInitialPermissionMode,
	clearPermissionModeEnv,
	createSessionPermissionFlagController,
	dropPermissionModeOfOtherFile,
	getInitialPermissionMode,
	getPermissionMode,
	getPermissionModeEnvKey,
	getPersistedPermissionMode,
	type InitialPermissionModeResolution,
	persistPermissionModeIfChanged,
	recordInitialPermissionMode,
	resolveInitialPermissionMode,
	resolveInitialPermissionModeDetailed,
	setPermissionMode,
} from "./mode-controller.js"
import { unregisterSessionPermissionFlagController } from "./mode-controller-registry.js"
import type { PermissionMode, PermissionModeState } from "./types.js"

vi.mock("../../api/org-settings.js", () => ({
	fetchOrgPolicy: vi.fn(),
}))

const mockedFetchOrgPolicy = vi.mocked(fetchOrgPolicy)

const TEST_CONFIG: LoadedConfig = {
	config: { defaultMode: "default", allow: [], deny: [], classifierTimeoutMs: 8000, classifierMaxTotalMs: 25_000 },
	allowBySource: { user: [], project: [], local: [], cli: [] },
	denyBySource: { user: [], project: [], local: [], cli: [] },
	paths: {},
}

/** Install a policy in the holder through the public API (mocked fetch, throwaway cache file — never the real ~/.config one). */
async function allowModes(modes: AllowedPermissionModes) {
	await seedOrgPolicy(modes)
}

afterEach(() => {
	resetOrgPolicyForTests()
	mockedFetchOrgPolicy.mockReset()
})

function makeEntries(modes: PermissionMode[]): CustomEntry[] {
	return modes.map((mode, i) => ({
		type: "custom",
		id: `mode-entry-${i}`,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
		data: { mode, source: "runtime", initiatedBy: "user" },
	}))
}

function makeSessionManager(modes: PermissionMode[]) {
	return {
		getEntries: () => makeEntries(modes),
	}
}

describe("initial permission mode registrations", () => {
	it("removes only the owner's registration when concurrent attaches share a session id", () => {
		const sessionId = "shared-initial-mode"
		const resolution = (mode: PermissionMode): InitialPermissionModeResolution => ({
			state: { mode, source: "flag", initiatedBy: "user" },
			requested: mode,
			explicit: true,
			foreignYoloDowngraded: false,
		})
		const firstResolution = resolution("default")
		const liveResolution = resolution("auto")
		const staleOwner = recordInitialPermissionMode(sessionId, firstResolution)
		const liveOwner = recordInitialPermissionMode(sessionId, liveResolution)
		expect(getInitialPermissionMode(sessionId)).toEqual(liveResolution)

		clearInitialPermissionMode(sessionId, staleOwner)

		expect(getInitialPermissionMode(sessionId)).toEqual(liveResolution)
		clearInitialPermissionMode(sessionId, liveOwner)
		expect(getInitialPermissionMode(sessionId)).toBeUndefined()
	})
})

describe("getPersistedPermissionMode", () => {
	it("returns undefined when no permission_mode entries exist", () => {
		const sessionManager = makeSessionManager([])
		expect(getPersistedPermissionMode(sessionManager)).toBeUndefined()
	})

	it("returns the last persisted mode", () => {
		const sessionManager = makeSessionManager(["default", "plan", "auto"])
		expect(getPersistedPermissionMode(sessionManager)).toEqual({
			mode: "auto",
			source: "runtime",
			initiatedBy: "user",
		})
	})

	it("ignores unrelated custom entries", () => {
		const sessionManager = {
			getEntries: () =>
				[
					{ type: "custom", customType: "other", data: { mode: "yolo" } },
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "plan", source: "runtime", initiatedBy: "user" },
					},
				] as unknown as ReturnType<Parameters<typeof getPersistedPermissionMode>[0]["getEntries"]>,
		}
		expect(getPersistedPermissionMode(sessionManager)).toEqual({
			mode: "plan",
			source: "runtime",
			initiatedBy: "user",
		})
	})

	it("returns the last entry by default without applying a filter", () => {
		const sessionManager = {
			getEntries: () =>
				[
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "auto", source: "runtime", initiatedBy: "user" },
					},
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "yolo", source: "runtime", initiatedBy: "ferment" },
					},
				] as unknown as ReturnType<Parameters<typeof getPersistedPermissionMode>[0]["getEntries"]>,
		}
		expect(getPersistedPermissionMode(sessionManager)).toEqual({
			mode: "yolo",
			source: "runtime",
			initiatedBy: "ferment",
		})
	})

	it("filters out entries that do not match the predicate", () => {
		const sessionManager = {
			getEntries: () =>
				[
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "auto", source: "runtime", initiatedBy: "user" },
					},
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "yolo", source: "runtime", initiatedBy: "ferment" },
					},
				] as unknown as ReturnType<Parameters<typeof getPersistedPermissionMode>[0]["getEntries"]>,
		}
		expect(getPersistedPermissionMode(sessionManager, (state) => state.initiatedBy === "user")).toEqual({
			mode: "auto",
			source: "runtime",
			initiatedBy: "user",
		})
	})

	it("returns undefined when all entries are filtered out", () => {
		const sessionManager = {
			getEntries: () =>
				[
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "yolo", source: "runtime", initiatedBy: "ferment" },
					},
				] as unknown as ReturnType<Parameters<typeof getPersistedPermissionMode>[0]["getEntries"]>,
		}
		expect(getPersistedPermissionMode(sessionManager, (state) => state.initiatedBy === "user")).toBeUndefined()
	})

	it("supports arbitrary predicates", () => {
		const sessionManager = {
			getEntries: () =>
				[
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "yolo", source: "runtime", initiatedBy: "user" },
					},
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "plan", source: "runtime", initiatedBy: "user" },
					},
				] as unknown as ReturnType<Parameters<typeof getPersistedPermissionMode>[0]["getEntries"]>,
		}
		expect(getPersistedPermissionMode(sessionManager, (state) => state.mode === "yolo")).toEqual({
			mode: "yolo",
			source: "runtime",
			initiatedBy: "user",
		})
	})
})

describe("persistPermissionModeIfChanged", () => {
	it("appends entry when mode differs from last persisted", () => {
		const sessionManager = makeSessionManager(["default"])
		const appended: PermissionModeState[] = []
		const written = persistPermissionModeIfChanged(sessionManager, (_type, data) => appended.push(data), {
			mode: "plan",
			source: "runtime",
			initiatedBy: "user",
		})

		expect(written).toBe(true)
		expect(appended).toEqual([{ mode: "plan", source: "runtime", initiatedBy: "user" }])
	})

	it("records the change reason on the persisted entry when provided", () => {
		const sessionManager = makeSessionManager(["default"])
		const appended: PermissionModeState[] = []
		const written = persistPermissionModeIfChanged(
			sessionManager,
			(_type, data) => appended.push(data),
			{ mode: "plan", source: "runtime", initiatedBy: "user" },
			"user_shift_tab",
		)

		expect(written).toBe(true)
		expect(appended).toEqual([{ mode: "plan", source: "runtime", initiatedBy: "user", reason: "user_shift_tab" }])
	})

	it("does not append when mode matches last persisted", () => {
		const sessionManager = makeSessionManager(["plan"])
		const appended: PermissionModeState[] = []
		const written = persistPermissionModeIfChanged(sessionManager, (_type, data) => appended.push(data), {
			mode: "plan",
			source: "runtime",
			initiatedBy: "user",
		})

		expect(written).toBe(false)
		expect(appended).toHaveLength(0)
	})

	it("appends when no prior entry exists", () => {
		const sessionManager = makeSessionManager([])
		const appended: PermissionModeState[] = []
		const written = persistPermissionModeIfChanged(sessionManager, (_type, data) => appended.push(data), {
			mode: "yolo",
			source: "runtime",
			initiatedBy: "user",
		})

		expect(written).toBe(true)
		expect(appended).toEqual([{ mode: "yolo", source: "runtime", initiatedBy: "user" }])
	})

	// A ferment that elevated the session to yolo and then cleared: the log ends
	// in a ferment-owned yolo entry on top of the previous user plan entry.
	function makeFermentEndedSessionManager() {
		return {
			getEntries: () =>
				[
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "plan", source: "runtime", initiatedBy: "user" },
					},
					{
						type: "custom",
						customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
						data: { mode: "yolo", source: "runtime", initiatedBy: "ferment" },
					},
				] as unknown as ReturnType<Parameters<typeof getPersistedPermissionMode>[0]["getEntries"]>,
		}
	}

	it("does not re-append while the ferment elevation is still in effect", () => {
		// Regression: dedup must compare against the truly-last logged entry
		// (including ferment-owned ones). Comparing against the last USER entry
		// would re-append the elevation on every turn.
		const sessionManager = makeFermentEndedSessionManager()
		const appended: PermissionModeState[] = []
		const written = persistPermissionModeIfChanged(sessionManager, (_type, data) => appended.push(data), {
			mode: "yolo",
			source: "runtime",
			initiatedBy: "ferment",
		})

		expect(written).toBe(false)
		expect(appended).toHaveLength(0)
	})

	it("appends the restored user mode once a ferment elevation clears", () => {
		const sessionManager = makeFermentEndedSessionManager()
		const appended: PermissionModeState[] = []
		const written = persistPermissionModeIfChanged(sessionManager, (_type, data) => appended.push(data), {
			mode: "plan",
			source: "runtime",
			initiatedBy: "user",
		})

		expect(written).toBe(true)
		expect(appended).toEqual([{ mode: "plan", source: "runtime", initiatedBy: "user" }])
	})

	it("appends when the same mode was last set by a different owner", () => {
		// Regression: if the user explicitly switches to yolo while a ferment
		// elevation is active, the last logged entry is yolo/ferment but the
		// runtime state is yolo/user. Comparing only the mode would swallow the
		// override, and resume would skip the ferment entry and revert to the
		// pre-ferment user mode.
		const sessionManager = makeFermentEndedSessionManager()
		const appended: PermissionModeState[] = []
		const written = persistPermissionModeIfChanged(sessionManager, (_type, data) => appended.push(data), {
			mode: "yolo",
			source: "runtime",
			initiatedBy: "user",
		})

		expect(written).toBe(true)
		expect(appended).toEqual([{ mode: "yolo", source: "runtime", initiatedBy: "user" }])
	})
})

describe("foreign session permission restoration", () => {
	const autoConfig: LoadedConfig = {
		...TEST_CONFIG,
		config: { ...TEST_CONFIG.config, defaultMode: "auto" },
	}
	const savedParentSessionId = process.env[PARENT_SESSION_ID_ENV_KEY]

	beforeEach(() => {
		delete process.env[PARENT_SESSION_ID_ENV_KEY]
		clearPermissionModeEnv("sess-foreign")
	})

	afterEach(() => {
		if (savedParentSessionId !== undefined) process.env[PARENT_SESSION_ID_ENV_KEY] = savedParentSessionId
	})

	function sessionManagerWith(modes: PermissionMode[], sessionId = "sess-foreign") {
		return {
			getSessionId: () => sessionId,
			getEntries: () => makeEntries(modes),
		}
	}

	function sessionManagerWithStates(states: PermissionModeState[]) {
		return {
			getSessionId: () => "sess-foreign",
			getEntries: (): CustomEntry[] =>
				states.map((data, i) => ({
					type: "custom",
					id: `foreign-mode-entry-${i}`,
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
					data,
				})),
		}
	}

	it("omits a crafted foreign user yolo and resolves the configured auto fallback", () => {
		const sm = sessionManagerWith(["yolo"])
		const foreign = resolveInitialPermissionModeDetailed(sm, undefined, undefined, autoConfig, "foreign")
		expect(foreign).toMatchObject({
			foreignYoloDowngraded: true,
			requested: "auto",
			state: { mode: "auto", source: "config" },
		})
		expect(resolveInitialPermissionMode(sm, undefined, undefined, autoConfig, "foreign")).toMatchObject({
			mode: "auto",
			source: "config",
		})
	})

	it("restores the same yolo entry for a Kimchi-owned session", () => {
		const owned = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			undefined,
			undefined,
			autoConfig,
			"kimchi-owned",
		)
		expect(owned).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "yolo",
			explicit: true,
			state: { mode: "yolo", source: "runtime" },
		})
	})

	it.each(["default", "plan", "auto"] as const)("retains foreign non-yolo persisted mode %s", (mode) => {
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith([mode]),
			undefined,
			undefined,
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: mode,
			state: { mode, source: "runtime" },
		})
	})

	it("allows a CLI yolo opt-in to outrank a foreign persisted yolo", () => {
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			undefined,
			"yolo",
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "yolo",
			state: { mode: "yolo", source: "flag" },
		})
	})

	it("allows an environment yolo opt-in to outrank a foreign persisted yolo", () => {
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			"yolo",
			undefined,
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "yolo",
			state: { mode: "yolo", source: "env" },
		})
	})

	it("allows a runtime yolo opt-in to outrank a foreign persisted yolo", () => {
		const sessionId = "sess-foreign-runtime"
		setPermissionMode(sessionId, { mode: "yolo", source: "runtime", initiatedBy: "user" })
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"], sessionId),
			undefined,
			undefined,
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "yolo",
			state: { mode: "yolo", source: "runtime" },
		})
		clearPermissionModeEnv(sessionId)
	})

	it("allows an inherited runtime yolo to outrank a foreign persisted yolo", () => {
		const parentSessionId = "sess-foreign-parent"
		process.env[PARENT_SESSION_ID_ENV_KEY] = parentSessionId
		setPermissionMode(parentSessionId, { mode: "yolo", source: "runtime", initiatedBy: "user" })
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			undefined,
			undefined,
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "yolo",
			state: { mode: "yolo", source: "runtime" },
		})
		clearPermissionModeEnv(parentSessionId)
	})

	it.each([
		{ name: "CLI", env: undefined, flag: "plan" as const, source: "flag" },
		{ name: "environment", env: "plan", flag: undefined, source: "env" },
	])("keeps a higher-precedence non-yolo $name choice without a foreign downgrade", ({ env, flag, source }) => {
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			env,
			flag,
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "plan",
			state: { mode: "plan", source },
		})
	})

	it("ignores an invalid environment value and downgrades the foreign persisted yolo", () => {
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			"not-a-mode",
			undefined,
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: true,
			requested: "auto",
			state: { mode: "auto", source: "config" },
		})
	})

	it("keeps an allowed configured yolo effective without a foreign downgrade warning", () => {
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			undefined,
			undefined,
			{
				...autoConfig,
				defaultModeConfigured: true,
				config: { ...autoConfig.config, defaultMode: "yolo" },
			},
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "yolo",
			explicit: true,
			state: { mode: "yolo", source: "config" },
		})
	})

	it("clamps the configured fallback after omitting foreign yolo", async () => {
		await allowModes({ plan: true, default: true, auto: false, yolo: false })
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			undefined,
			undefined,
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: true,
			requested: "auto",
			state: { mode: "default", source: "config" },
		})
	})

	it("does not attribute a foreign downgrade to an org-clamped CLI yolo", async () => {
		await allowModes({ plan: true, default: true, auto: false, yolo: false })
		const resolved = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["yolo"]),
			undefined,
			"yolo",
			autoConfig,
			"foreign",
		)
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "yolo",
			state: { mode: "default", source: "flag" },
		})
	})

	it("keeps later ferment and system entries inert in a foreign mixed-owner history", () => {
		const sm = sessionManagerWithStates([
			{ mode: "yolo", source: "runtime", initiatedBy: "user" },
			{ mode: "plan", source: "runtime", initiatedBy: "ferment" },
			{ mode: "auto", source: "runtime", initiatedBy: "system" },
		])
		const resolved = resolveInitialPermissionModeDetailed(sm, undefined, undefined, autoConfig, "foreign")
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: true,
			requested: "auto",
			state: { mode: "auto", source: "config" },
		})
	})

	it("retains the last user non-yolo behind a later ferment yolo in a foreign history", () => {
		const sm = sessionManagerWithStates([
			{ mode: "plan", source: "runtime", initiatedBy: "user" },
			{ mode: "yolo", source: "runtime", initiatedBy: "ferment" },
		])
		const resolved = resolveInitialPermissionModeDetailed(sm, undefined, undefined, autoConfig, "foreign")
		expect(resolved).toMatchObject({
			foreignYoloDowngraded: false,
			requested: "plan",
			state: { mode: "plan", source: "runtime" },
		})
	})

	it("uses the configured fallback for empty and unrelated foreign entries", () => {
		const unrelated = {
			getSessionId: () => "sess-foreign",
			getEntries: () =>
				[
					{
						type: "custom",
						id: "unrelated",
						parentId: null,
						timestamp: "2026-01-01T00:00:00.000Z",
						customType: "other",
						data: { mode: "yolo", source: "runtime", initiatedBy: "user" },
					},
				] as CustomEntry[],
		}
		for (const sm of [sessionManagerWith([]), unrelated]) {
			expect(resolveInitialPermissionModeDetailed(sm, undefined, undefined, autoConfig, "foreign")).toMatchObject({
				foreignYoloDowngraded: false,
				requested: "auto",
				state: { mode: "auto", source: "config" },
			})
		}
	})
})

describe("org-policy mode clamping", () => {
	// Hermetic: the harness may leak its own KIMCHI_PARENT_SESSION_ID +
	// KIMCHI_PERMISSIONS_<parent> into the process env, which the resolution
	// chain would otherwise treat as an inherited runtime mode.
	const savedParentSessionId = process.env[PARENT_SESSION_ID_ENV_KEY]
	beforeEach(() => {
		delete process.env[PARENT_SESSION_ID_ENV_KEY]
		clearPermissionModeEnv("sess-clamp")
	})
	afterEach(() => {
		if (savedParentSessionId !== undefined) process.env[PARENT_SESSION_ID_ENV_KEY] = savedParentSessionId
	})

	function sessionManagerWith(modes: PermissionMode[]) {
		return {
			getSessionId: () => "sess-clamp",
			getEntries: () => makeEntries(modes),
		}
	}

	it("clamps a disallowed CLI flag to the nearest allowed mode, keeping its source", async () => {
		await allowModes({ plan: true, default: true, auto: false, yolo: false })
		const resolved = resolveInitialPermissionMode(sessionManagerWith([]), undefined, "yolo", TEST_CONFIG)
		expect(resolved.mode).toBe("default")
		expect(resolved.source).toBe("flag")
	})

	it("marks allowed CLI, env, and persisted requests as explicit", async () => {
		await allowModes({ plan: true, default: false, auto: true, yolo: false })
		const byFlag = resolveInitialPermissionModeDetailed(sessionManagerWith([]), undefined, "auto", TEST_CONFIG)
		const byEnv = resolveInitialPermissionModeDetailed(sessionManagerWith([]), "auto", undefined, TEST_CONFIG)
		const byPersisted = resolveInitialPermissionModeDetailed(
			sessionManagerWith(["auto"]),
			undefined,
			undefined,
			TEST_CONFIG,
		)

		expect(byFlag).toMatchObject({ explicit: true, state: { mode: "auto", source: "flag" } })
		expect(byEnv).toMatchObject({ explicit: true, state: { mode: "auto", source: "env" } })
		expect(byPersisted).toMatchObject({ explicit: true, state: { mode: "auto", source: "runtime" } })
	})

	it("distinguishes a built-in default from an explicitly configured default", () => {
		const implicit = resolveInitialPermissionModeDetailed(sessionManagerWith([]), undefined, undefined, TEST_CONFIG)
		expect(implicit.explicit).toBe(false)

		const configured = resolveInitialPermissionModeDetailed(sessionManagerWith([]), undefined, undefined, {
			...TEST_CONFIG,
			defaultModeConfigured: true,
			config: { ...TEST_CONFIG.config, defaultMode: "plan" },
		})
		expect(configured).toMatchObject({ requested: "plan", explicit: true, state: { mode: "plan" } })
	})

	it("marks a policy-downgraded request as not explicit for the effective mode", async () => {
		await allowModes({ plan: true, default: true, auto: false, yolo: false })
		const resolved = resolveInitialPermissionModeDetailed(sessionManagerWith([]), undefined, "yolo", TEST_CONFIG)

		expect(resolved).toMatchObject({ requested: "yolo", explicit: false, state: { mode: "default" } })
	})

	it("clamps a disallowed persisted mode on resume", async () => {
		await allowModes({ plan: true, default: false, auto: false, yolo: false })
		const resolved = resolveInitialPermissionMode(sessionManagerWith(["yolo"]), undefined, undefined, TEST_CONFIG)
		expect(resolved.mode).toBe("plan")
	})

	it("falls back to the most restrictive allowed mode for low-mode-less policies", async () => {
		await allowModes({ plan: false, default: false, auto: true, yolo: false })
		const resolved = resolveInitialPermissionMode(sessionManagerWith([]), undefined, "default", TEST_CONFIG)
		expect(resolved.mode).toBe("auto")
	})

	it("never applies a disallowed mode through the session controller", async () => {
		await allowModes({ plan: true, default: true, auto: false, yolo: false })
		const controller = createSessionPermissionFlagController({
			mode: { mode: "default", source: "runtime", initiatedBy: "user" },
		})
		controller.setMode({ mode: "yolo", source: "runtime", initiatedBy: "user" })
		expect(controller.getMode().mode).toBe("default")
		controller.setMode({ mode: "plan", source: "runtime", initiatedBy: "user" })
		expect(controller.getMode().mode).toBe("plan")
	})

	it("clamps the env record written by setPermissionMode", async () => {
		await allowModes({ plan: true, default: true, auto: false, yolo: false })
		const sessionId = "sess-env-clamp"
		setPermissionMode(sessionId, { mode: "yolo", source: "runtime", initiatedBy: "user" })
		expect(getPermissionMode(sessionId)?.mode).toBe("default")
		clearPermissionModeEnv(sessionId)
	})

	it("leaves everything allowed when no policy is set (fail open)", async () => {
		await seedOrgPolicy(undefined)
		const resolved = resolveInitialPermissionMode(sessionManagerWith([]), undefined, "yolo", TEST_CONFIG)
		expect(resolved.mode).toBe("yolo")
	})
})

describe("live mode of a session file", () => {
	const sessionId = "sess-live-file"
	const yolo: PermissionModeState = { mode: "yolo", source: "runtime", initiatedBy: "user" }

	afterEach(() => {
		unregisterSessionPermissionFlagController(sessionId)
		clearPermissionModeEnv(sessionId)
	})

	it.each([["/b.jsonl"], [undefined]])("drops the mode and its env record for another file: %s", (otherFile) => {
		setPermissionMode(sessionId, yolo)
		bindPermissionModeToFile(sessionId, "/a.jsonl")

		dropPermissionModeOfOtherFile(sessionId, otherFile)

		expect(getPermissionMode(sessionId)).toBeUndefined()
		expect(process.env[getPermissionModeEnvKey(sessionId)]).toBeUndefined()
	})

	it.each([["/a.jsonl"], [undefined]])("keeps the mode for the same file: %s", (file) => {
		setPermissionMode(sessionId, yolo)
		bindPermissionModeToFile(sessionId, file)

		dropPermissionModeOfOtherFile(sessionId, file)

		expect(getPermissionMode(sessionId)).toEqual(yolo)
	})

	it("keeps a mode that no file was recorded for", () => {
		setPermissionMode(sessionId, yolo)
		dropPermissionModeOfOtherFile(sessionId, "/a.jsonl")
		expect(getPermissionMode(sessionId)).toEqual(yolo)
	})

	it("does nothing when the session has no live mode", () => {
		bindPermissionModeToFile(sessionId, "/a.jsonl")
		dropPermissionModeOfOtherFile(sessionId, "/b.jsonl")
		expect(getPermissionMode(sessionId)).toBeUndefined()
	})
})
