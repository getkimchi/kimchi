import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import type {
	ExtensionFactory,
	MessageEndEvent,
	MessageUpdateEvent,
	SessionEntry,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../../cli-args.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createModelRegistry } from "../__mocks__/model-registry.js"

// The retired-marker cleanup reads settings.json under the real agent config
// dir; point it at a per-test temp dir so tests never touch the developer's
// own settings.json. settingsPath additionally backs the file-backed
// read/writeConfigSetting stubs below.
const configStubs = vi.hoisted(() => ({ agentConfigDir: "", settingsPath: "" }))
vi.mock(import("../../config.js"), async (importOriginal) => ({
	...(await importOriginal()),
	getAgentConfigDir: () => configStubs.agentConfigDir,
}))

// The fresh-session default gate reads the persisted default model through the
// shared settings-watcher; stub it per test.
const settingsStubs = vi.hoisted(() => ({
	getDefaultModel: vi.fn<() => string | undefined>(() => undefined),
	getDefaultProvider: vi.fn<() => string | undefined>(() => undefined),
}))
vi.mock("../../settings-watcher.js", () => ({
	getSettingsManager: () => settingsStubs,
	isDefaultToolEnabled: () => true,
}))

// The gated-org overwrite writes the developer's real settings.json in
// production — HARNESS_SETTINGS_PATH is baked from homedir() at module load,
// so the path itself cannot be redirected in-process. Back the stubs with the
// per-test temp settings.json instead: reads and writes hit real JSON on disk
// through the production helpers (readJson/writeJson/getConfigSetting), so
// tests observe the actual file transition instead of recorded mock calls.
// Only the redundant-write skip (config[key] === value) is re-implemented.
const settingsFileStubs = vi.hoisted(() => ({
	readConfigSetting: vi.fn(),
	writeConfigSetting: vi.fn(),
}))
vi.mock(import("../../config/settings.js"), async (importOriginal) => {
	const actual = await importOriginal()
	const { readJson, writeJson } = await import("../../config/json.js")
	settingsFileStubs.readConfigSetting.mockImplementation(
		<T>(key: string, satisfies: (value: unknown) => value is T, fallback?: T): T | undefined => {
			try {
				return actual.getConfigSetting(readJson(configStubs.settingsPath), key, satisfies, fallback)
			} catch {
				// Malformed temp file: same fallback as production.
				return fallback ?? undefined
			}
		},
	)
	settingsFileStubs.writeConfigSetting.mockImplementation((key: string, value: unknown) => {
		const config = readJson(configStubs.settingsPath)
		// Mirror the production skip: never rewrite an unchanged value.
		if (config[key] === value) return
		config[key] = value
		writeJson(configStubs.settingsPath, config)
	})
	return {
		...actual,
		readConfigSetting: settingsFileStubs.readConfigSetting,
		writeConfigSetting: settingsFileStubs.writeConfigSetting,
	}
})

import { entryRenderOptions } from "../__mocks__/keybinding-hints.js"
import { START_MODEL_ENV_KEY } from "./constants.js"
import autoModelExtension, {
	_resetAutoModelNoticeCache,
	createAutoModelRoutingExtension,
	isRoutedResolutionEntry,
	ROUTED_MODEL_RESOLUTION_ENTRY,
	sessionSelectsRoutedAuto,
} from "./index.js"
import { isApplyingStartModel } from "./start-model.js"
import { clearAutoRoutingState, getAutoRoutingState } from "./state.js"

const SESSION_ID = "session-1"

function model(id: string, overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "kimchi-dev",
		baseUrl: "https://example.test",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 16_384,
		...overrides,
	}
}

function messageEnd(message: Partial<Record<string, unknown>>): MessageEndEvent {
	return {
		type: "message_end",
		message: { role: "assistant", content: [], provider: "kimchi-dev", ...message },
	} as unknown as MessageEndEvent
}

function messageUpdate(message: Partial<Record<string, unknown>>): MessageUpdateEvent {
	return {
		type: "message_update",
		message: { role: "assistant", content: [], provider: "kimchi-dev", ...message },
	} as unknown as MessageUpdateEvent
}

function routedEntry(requestedId: string, modelId: string, routedProvider?: string): SessionEntry {
	return {
		type: "custom",
		id: crypto.randomUUID(),
		parentId: null,
		timestamp: new Date().toISOString(),
		customType: ROUTED_MODEL_RESOLUTION_ENTRY,
		data: {
			version: 1,
			requestedId,
			provider: "kimchi-dev",
			modelId,
			...(routedProvider ? { routedProvider } : {}),
		},
	}
}

describe("isRoutedResolutionEntry", () => {
	it("narrows a valid routed-resolution entry to its data", () => {
		const entry = routedEntry("auto", "kimi-k3")
		expect(isRoutedResolutionEntry(entry)).toBe(true)
		if (isRoutedResolutionEntry(entry)) {
			expect(entry.data).toEqual({ version: 1, requestedId: "auto", provider: "kimchi-dev", modelId: "kimi-k3" })
		}
	})

	it("accepts an optional routed provider and rejects a malformed one", () => {
		const entry = routedEntry("auto", "claude-haiku-5-5", "kimchi-dev/anthropic")
		expect(isRoutedResolutionEntry(entry)).toBe(true)

		const data = (entry as Extract<SessionEntry, { type: "custom" }>).data as Record<string, unknown>
		const malformed = { ...(entry as object), data: { ...data, routedProvider: 42 } }
		expect(isRoutedResolutionEntry(malformed as SessionEntry)).toBe(false)
	})

	it("rejects other custom types, malformed data, and non-custom entries", () => {
		const valid = routedEntry("auto", "kimi-k3")
		expect(isRoutedResolutionEntry({ ...valid, customType: "other_entry" } as SessionEntry)).toBe(false)
		expect(isRoutedResolutionEntry({ ...valid, data: { version: 1, requestedId: 7 } } as SessionEntry)).toBe(false)
		expect(
			isRoutedResolutionEntry({ type: "model_change", provider: "kimchi-dev", modelId: "auto" } as SessionEntry),
		).toBe(false)
	})
})

describe("sessionSelectsRoutedAuto", () => {
	it("counts a routed-resolution entry by presence, even with a malformed payload", () => {
		const malformed = { ...routedEntry("auto", "kimi-k3"), data: { junk: true } } as SessionEntry
		expect(sessionSelectsRoutedAuto([malformed])).toBe(true)
	})

	it("a later concrete model_change overrides an earlier routed selection", () => {
		const concrete = { type: "model_change", provider: "kimchi-dev", modelId: "some-concrete-model" } as SessionEntry
		expect(sessionSelectsRoutedAuto([routedEntry("auto", "kimi-k3"), concrete])).toBe(false)
	})
})

function setup() {
	const { api, getHandler, getAppendedEntries, setModel, getEntryRenderer } = createExtensionApi()
	autoModelExtension(api)
	return { api, getHandler, getAppendedEntries, setModel, getEntryRenderer }
}

function ctx(overrides: Parameters<typeof createContext>[0] = {}) {
	return createContext({
		model: model("auto-beta"),
		modelRegistry: { find: () => model("kimi-k3") },
		sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		...overrides,
	})
}

let tempDir: string

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "kimchi-auto-model-test-"))
	configStubs.agentConfigDir = tempDir
	configStubs.settingsPath = join(tempDir, "settings.json")
})

afterEach(() => {
	rmSync(tempDir, { recursive: true, force: true })
	clearAutoRoutingState(SESSION_ID)
	_resetAutoModelNoticeCache()
})

describe("auto-model extension", () => {
	it("learns the pick from message_update (early, near stream-start)", () => {
		// The backend stamps chunk.model on the first streamed chunk, so the pick
		// is recognisable during `message_update` — before the turn ends.
		const { getHandler, getAppendedEntries, setModel } = setup()
		const target = model("kimi-k3", { contextWindow: 128_000 })
		const c = ctx({ modelRegistry: { find: () => target } })

		getHandler<MessageUpdateEvent>("message_update")(
			messageUpdate({ model: "auto-beta", responseModel: "kimi-k3" }),
			c as never,
		)

		expect(getAutoRoutingState(SESSION_ID)).toEqual({
			status: "resolved",
			model: target,
			requestedId: "auto-beta",
		})
		expect(setModel).toHaveBeenCalledTimes(1)
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toEqual([
			{ version: 1, requestedId: "auto-beta", provider: "kimchi-dev", modelId: "kimi-k3" },
		])
	})

	it("does not announce twice when message_update repeats the same pick", () => {
		// Guard against per-token `message_update` firing: the notice + sync must
		// run once per pick, not once per streamed token.
		const { getHandler, getAppendedEntries, setModel } = setup()
		const c = ctx({ modelRegistry: { find: () => model("kimi-k3", { contextWindow: 128_000 }) } })
		const onMessageUpdate = getHandler<MessageUpdateEvent>("message_update")

		onMessageUpdate(messageUpdate({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)
		onMessageUpdate(messageUpdate({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)

		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(1)
		expect(setModel).toHaveBeenCalledTimes(1)
	})

	it("resolves a sibling pick once, not once per streamed update", () => {
		// The sibling fallback scans the whole catalog, so the dedup guard must
		// run before resolution: message_update fires per token.
		const { getHandler, getAppendedEntries } = setup()
		const target = model("claude-haiku-5-5", { provider: "kimchi-dev/anthropic" })
		const find = vi.fn(() => undefined)
		const getAll = vi.fn(() => [target])
		const c = ctx({ modelRegistry: { find, getAll } })
		const onMessageUpdate = getHandler<MessageUpdateEvent>("message_update")

		onMessageUpdate(messageUpdate({ model: "auto-beta", responseModel: "claude-haiku-5-5" }), c as never)
		onMessageUpdate(messageUpdate({ model: "auto-beta", responseModel: "claude-haiku-5-5" }), c as never)
		onMessageUpdate(messageUpdate({ model: "auto-beta", responseModel: "claude-haiku-5-5" }), c as never)

		expect(getAll).toHaveBeenCalledTimes(1)
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(1)
	})

	it("does not re-cap a model selected while the routed request was in flight", () => {
		// The user switched from auto to a concrete model while the request was
		// streaming. The routed response still names kimi-k3; syncing it onto
		// ctx.model would paint the new selection with the routed model's window
		// (observed: glm kept kimi-k3's 262,144 and compaction fired at ~23% of
		// its true 1M window). Same-id setModel emits no model_select, so nothing
		// would correct it afterwards. The pick notice and routing state are
		// still recorded — only the capability sync is skipped.
		const { getHandler, getAppendedEntries, setModel } = setup()
		const c = ctx({
			model: model("glm-5.3-flash", { contextWindow: 1_048_576 }),
			modelRegistry: { find: () => model("kimi-k3", { contextWindow: 262_144 }) },
		})

		getHandler<MessageEndEvent>("message_end")(messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)

		expect(setModel).not.toHaveBeenCalled()
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toEqual([
			{ version: 1, requestedId: "auto-beta", provider: "kimchi-dev", modelId: "kimi-k3" },
		])
		expect(getAutoRoutingState(SESSION_ID)).toEqual({
			status: "resolved",
			model: model("kimi-k3", { contextWindow: 262_144 }),
			requestedId: "auto-beta",
		})
	})

	it("records the routed model, syncs capabilities, and appends a pick notice", () => {
		const { getHandler, getAppendedEntries, setModel } = setup()
		const target = model("kimi-k3", { contextWindow: 128_000 })
		const c = ctx({ modelRegistry: { find: () => target } })

		getHandler<MessageEndEvent>("message_end")(messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)

		expect(getAutoRoutingState(SESSION_ID)).toEqual({
			status: "resolved",
			model: target,
			requestedId: "auto-beta",
		})
		expect(setModel).toHaveBeenCalledTimes(1)
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toEqual([
			{ version: 1, requestedId: "auto-beta", provider: "kimchi-dev", modelId: "kimi-k3" },
		])
	})

	it("syncs a pick served by a sibling gateway block", () => {
		// Regression: claude-* models are registered under `kimchi-dev/anthropic`,
		// not the request's `kimchi-dev` block. The exact lookup missed them, so
		// the pick resolved as unknown and the session kept Auto's 16k max output
		// for its whole life (observed via mitmproxy on every turn).
		const { getHandler, getAppendedEntries, setModel } = setup()
		const target = model("claude-haiku-5-5", {
			provider: "kimchi-dev/anthropic",
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		})
		const c = ctx({ modelRegistry: { find: () => undefined, getAll: () => [target] } })

		getHandler<MessageEndEvent>("message_end")(
			messageEnd({ model: "auto-beta", responseModel: "claude-haiku-5-5" }),
			c as never,
		)

		expect(getAutoRoutingState(SESSION_ID)).toEqual({
			status: "resolved",
			model: target,
			requestedId: "auto-beta",
		})
		expect(setModel).toHaveBeenCalledWith(
			expect.objectContaining({ id: "auto-beta", contextWindow: 1_000_000, maxTokens: 128_000 }),
		)
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toEqual([
			{
				version: 1,
				requestedId: "auto-beta",
				provider: "kimchi-dev",
				modelId: "claude-haiku-5-5",
				routedProvider: "kimchi-dev/anthropic",
			},
		])
	})

	it("does not append a second notice when the routed model is unchanged", () => {
		const { getHandler, getAppendedEntries } = setup()
		const c = ctx({ modelRegistry: { find: () => model("kimi-k3") } })
		const onMessageEnd = getHandler<MessageEndEvent>("message_end")

		onMessageEnd(messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)
		onMessageEnd(messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)

		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(1)
	})

	it("re-routes: appends a new pick and re-syncs when the backend switches targets", () => {
		const { getHandler, getAppendedEntries, setModel } = setup()
		const byId = (id: string) => ({
			find: (_p: string, mid: string) => (mid === id ? model(id, { contextWindow: 128_000 }) : undefined),
		})
		const onMessageEnd = getHandler<MessageEndEvent>("message_end")

		onMessageEnd(
			messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }),
			ctx({ modelRegistry: byId("kimi-k3") }) as never,
		)
		onMessageEnd(
			messageEnd({ model: "auto-beta", responseModel: "glm-5.3-flash" }),
			ctx({ modelRegistry: byId("glm-5.3-flash") }) as never,
		)

		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(2)
		expect(getAutoRoutingState(SESSION_ID)).toMatchObject({ requestedId: "auto-beta", model: { id: "glm-5.3-flash" } })
		expect(setModel).toHaveBeenCalledTimes(2)
	})

	it("unknown routed id: displays the raw id and does not sync capabilities", () => {
		const { getHandler, getAppendedEntries, setModel } = setup()
		const c = ctx({ modelRegistry: { find: () => undefined } })

		getHandler<MessageEndEvent>("message_end")(
			messageEnd({ model: "auto-beta", responseModel: "brand-new" }),
			c as never,
		)

		expect(getAutoRoutingState(SESSION_ID)).toEqual({ status: "unresolved" })
		expect(setModel).not.toHaveBeenCalled()
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toEqual([
			{ version: 1, requestedId: "auto-beta", provider: "kimchi-dev", modelId: "brand-new" },
		])
	})

	it("unknown routed id clears a previously-resolved pick (no stale label/telemetry)", () => {
		const { getHandler, getAppendedEntries, setModel } = setup()
		const byId = (id: string) => ({
			find: (_p: string, mid: string) => (mid === id ? model(id, { contextWindow: 128_000 }) : undefined),
		})
		const onMessageEnd = getHandler<MessageEndEvent>("message_end")

		// First resolve to a known model, then the backend re-routes to an
		// unknown id — the stale resolved pick must be dropped.
		onMessageEnd(
			messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }),
			ctx({ modelRegistry: byId("kimi-k3") }) as never,
		)
		expect(getAutoRoutingState(SESSION_ID)).toMatchObject({ status: "resolved", model: { id: "kimi-k3" } })

		onMessageEnd(
			messageEnd({ model: "auto-beta", responseModel: "brand-new" }),
			ctx({ modelRegistry: byId("undefined") }) as never,
		)

		expect(getAutoRoutingState(SESSION_ID)).toEqual({ status: "unresolved" })
		expect(setModel).toHaveBeenCalledTimes(1)
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(2)
	})

	it("a rejected capability sync clears the routing state (no stale descriptor)", async () => {
		const { getHandler, setModel } = setup()
		const target = model("kimi-k3", { contextWindow: 128_000 })
		const c = ctx({ modelRegistry: { find: () => target } })
		setModel.mockRejectedValueOnce(new Error("boom"))

		getHandler<MessageEndEvent>("message_end")(messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)
		await new Promise((resolve) => setTimeout(resolve, 0))

		// The fire-and-forget sync rejected; state degrades to unresolved rather
		// than crashing or leaving a stale resolved pick.
		expect(getAutoRoutingState(SESSION_ID)).toEqual({ status: "unresolved" })
	})

	it("model_select to a different model resets the dedup but keeps the resolved pick", () => {
		const { getHandler, getAppendedEntries, setModel } = setup()
		const c = ctx({ modelRegistry: { find: () => model("kimi-k3", { contextWindow: 128_000 }) } })
		const onMessageEnd = getHandler<MessageEndEvent>("message_end")
		const onModelSelect = getHandler<"model_select">("model_select")

		onMessageEnd(messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)
		expect(getAutoRoutingState(SESSION_ID)).toMatchObject({ status: "resolved", model: { id: "kimi-k3" } })
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(1)

		// User switches away from auto-beta. The resolved pick is KEPT so
		// feedback's model_select handler can detect (via isRoutedModel) that a
		// routed virtual model was abandoned, but the dedup is reset so a later
		// re-selection re-runs the capability sync.
		onModelSelect(
			{ type: "model_select", model: model("glm-5.3"), previousModel: model("auto-beta") } as never,
			c as never,
		)
		expect(getAutoRoutingState(SESSION_ID)).toMatchObject({ status: "resolved", model: { id: "kimi-k3" } })

		// Re-selecting auto-beta resets the per-session dedup, so the same pick
		// re-syncs capabilities and re-appends the notice.
		onMessageEnd(messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)
		expect(getAutoRoutingState(SESSION_ID)).toMatchObject({ status: "resolved", model: { id: "kimi-k3" } })
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(2)
		expect(setModel).toHaveBeenCalledTimes(2) // re-synced after the switch
	})

	it("ignores non-routed responses (no responseModel or same-as-requested)", () => {
		const { getHandler, getAppendedEntries, setModel } = setup()
		const c = ctx({})

		getHandler<MessageEndEvent>("message_end")(messageEnd({ model: "auto-beta" }), c as never)
		getHandler<MessageEndEvent>("message_end")(messageEnd({ model: "kimi-k3", responseModel: "kimi-k3" }), c as never)

		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(0)
		expect(setModel).not.toHaveBeenCalled()
	})

	it("hydrates session_start from a persisted pick and re-applies the synced descriptor", async () => {
		const { getHandler, setModel } = setup()
		const target = model("kimi-k3", { contextWindow: 128_000 })
		const onSessionStart = getHandler<"session_start">("session_start")
		const c = ctx({
			modelRegistry: { find: () => target },
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [routedEntry("auto-beta", "kimi-k3")] },
		})

		await onSessionStart({ type: "session_start" } as never, c as never)

		expect(getAutoRoutingState(SESSION_ID)).toMatchObject({
			status: "resolved",
			model: target,
			requestedId: "auto-beta",
		})
		expect(setModel).toHaveBeenCalledTimes(1)
	})

	it("hydrates a persisted pick served by a sibling gateway block", async () => {
		const { getHandler, setModel } = setup()
		const target = model("claude-haiku-5-5", {
			provider: "kimchi-dev/anthropic",
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		})
		const onSessionStart = getHandler<"session_start">("session_start")
		const c = ctx({
			modelRegistry: { find: () => undefined, getAll: () => [target] },
			sessionManager: {
				getSessionId: () => SESSION_ID,
				getEntries: () => [routedEntry("auto-beta", "claude-haiku-5-5")],
			},
		})

		await onSessionStart({ type: "session_start" } as never, c as never)

		expect(getAutoRoutingState(SESSION_ID)).toMatchObject({
			status: "resolved",
			model: target,
			requestedId: "auto-beta",
		})
		expect(setModel).toHaveBeenCalledTimes(1)
	})

	it("hydrates using the persisted routed provider", async () => {
		const { getHandler, setModel } = setup()
		const target = model("claude-haiku-5-5", {
			provider: "kimchi-dev/anthropic",
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		})
		const onSessionStart = getHandler<"session_start">("session_start")
		const c = ctx({
			// No fallback candidates: hydration must use the recorded provider.
			modelRegistry: {
				find: (provider: string, modelId: string) =>
					provider === "kimchi-dev/anthropic" && modelId === "claude-haiku-5-5" ? target : undefined,
				getAll: () => [],
			},
			sessionManager: {
				getSessionId: () => SESSION_ID,
				getEntries: () => [routedEntry("auto-beta", "claude-haiku-5-5", "kimchi-dev/anthropic")],
			},
		})

		await onSessionStart({ type: "session_start" } as never, c as never)

		expect(getAutoRoutingState(SESSION_ID)).toMatchObject({ status: "resolved", model: target })
		expect(setModel).toHaveBeenCalledTimes(1)
	})

	it("resumed session: the hydrated pick re-seeds dedup so the same response appends nothing", async () => {
		const { getHandler, getAppendedEntries } = setup()
		const onSessionStart = getHandler<"session_start">("session_start")
		const c = ctx({
			modelRegistry: { find: () => model("kimi-k3") },
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [routedEntry("auto-beta", "kimi-k3")] },
		})

		await onSessionStart({ type: "session_start" } as never, c as never)
		getHandler<MessageEndEvent>("message_end")(messageEnd({ model: "auto-beta", responseModel: "kimi-k3" }), c as never)

		// The reload silence comes from the re-seeded dedup state, not from any
		// mirror-side dedup — this pins exactly that.
		expect(getAppendedEntries(ROUTED_MODEL_RESOLUTION_ENTRY)).toHaveLength(0)
	})

	it("renders the pick notice as a dim '<requested> picked <routed>.'", () => {
		const { getEntryRenderer } = setup()
		const renderer = getEntryRenderer(ROUTED_MODEL_RESOLUTION_ENTRY)
		const theme = { fg: (_name: string, value: string) => value } as never
		const rendered = renderer(
			routedEntry("auto-beta", "kimi-k3") as Parameters<typeof renderer>[0],
			entryRenderOptions(false),
			theme,
		)
		expect(rendered?.render(120).join("\n").trimEnd()).toBe("auto-beta picked kimi-k3.")
	})

	it("leaves concrete responses passthrough (no routing state)", () => {
		// A concrete kimchi-dev response (no responseModel) leaves routing state
		// unresolved.
		const { getHandler } = setup()
		const c = ctx({ modelRegistry: { find: () => model("kimi-k3") } })
		getHandler<MessageEndEvent>("message_end")(messageEnd({ model: "kimi-k3" }), c as never)
		expect(getAutoRoutingState(SESSION_ID)).toEqual({ status: "unresolved" })
	})
})

describe("createAutoModelRoutingExtension", () => {
	it("is idempotent and the default export is wired", () => {
		expect(() => createAutoModelRoutingExtension()).not.toThrow()
		expect(autoModelExtension).toBeDefined()
	})
})

describe("catalog-driven Auto default (main session)", () => {
	beforeEach(() => {
		settingsStubs.getDefaultModel.mockReturnValue(undefined)
		settingsStubs.getDefaultProvider.mockReturnValue(undefined)
	})

	function auto(): Model<Api> {
		return model("auto", { name: "Auto" })
	}

	function runSessionStart(extension: ExtensionFactory, ctxOverride: Parameters<typeof createContext>[0] = {}) {
		const { api, getHandler, setModel } = createExtensionApi()
		extension(api)
		const c = createContext({
			model: model("kimi-k2.6"),
			modelRegistry: { find: () => auto() },
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
			...ctxOverride,
		})
		return {
			setModel,
			start: () => getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c),
		}
	}

	it("installs Auto as the default when the catalog advertises it", async () => {
		settingsStubs.getDefaultModel.mockReturnValue("kimi-k2.6")
		const { setModel, start } = runSessionStart(autoModelExtension)

		await start()

		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
	})

	it("treats a startup session file without messages as fresh, as upstream does", async () => {
		// Upstream restores no model for a session without messages, so a file a
		// launch wrapper pre-created (or one resumed before any message) is fresh.
		populateCliArgs([])
		const sessionFile = join(tempDir, "precreated-session.jsonl")
		writeFileSync(sessionFile, '{"type":"session"}\n')
		const { setModel, start } = runSessionStart(autoModelExtension, {
			sessionManager: {
				getSessionFile: () => sessionFile,
				getSessionId: () => SESSION_ID,
				getEntries: () => [],
			},
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
	})

	it("keeps the model of a resumed startup session that has messages", async () => {
		populateCliArgs([])
		const sessionFile = join(tempDir, "resumed-session.jsonl")
		writeFileSync(sessionFile, '{"type":"session"}\n')
		const { setModel, start } = runSessionStart(autoModelExtension, {
			sessionManager: {
				getSessionFile: () => sessionFile,
				getSessionId: () => SESSION_ID,
				getEntries: (): SessionEntry[] => [
					{
						type: "message",
						id: "user-1",
						parentId: null,
						timestamp: new Date().toISOString(),
						message: { role: "user", content: "hi", timestamp: Date.now() },
					},
				],
			},
		})

		await start()

		expect(setModel).not.toHaveBeenCalled()
	})

	it("does not notify when the fresh session already comes up on Auto", async () => {
		// Auto is always the default now, so a fresh session starting on Auto
		// must be silent — the notice is only for switching away from another
		// model at startup.
		settingsStubs.getDefaultModel.mockReturnValue("auto")
		settingsStubs.getDefaultProvider.mockReturnValue("kimchi-dev")
		const extension = createExtensionApi()
		autoModelExtension(extension.api)
		const c = createContext({
			model: auto(),
			modelRegistry: { find: () => auto() },
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		})

		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c)

		expect(extension.setModel).not.toHaveBeenCalled()
		expect(c.ui.notify).not.toHaveBeenCalledWith(
			"New sessions start on Auto (the default). To pick a different model for this session, use your client's model selector (/model in the terminal).",
			"info",
		)
	})

	it("notifies on the install", async () => {
		settingsStubs.getDefaultModel.mockReturnValue("kimi-k2.6")
		const extension = createExtensionApi()
		autoModelExtension(extension.api)
		const c = createContext({
			model: model("kimi-k2.6"),
			modelRegistry: { find: () => auto() },
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		})

		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c)

		expect(c.ui.notify).toHaveBeenCalledWith(
			"New sessions start on Auto (the default). To pick a different model for this session, use your client's model selector (/model in the terminal).",
			"info",
		)
	})

	it("rolls a switched-away model back to Auto on the next fresh session", async () => {
		// Auto was installed, the user deliberately switched to a concrete model,
		// and that switch persisted as the saved default. The next fresh session
		// still comes up on Auto — for entitled accounts Auto is the default,
		// not a one-time install.
		settingsStubs.getDefaultModel.mockReturnValue("kimi-k2.6")
		const { setModel, start } = runSessionStart(autoModelExtension)

		await start()

		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
	})

	it("restores Auto when the current model drifted from the saved Auto default", async () => {
		settingsStubs.getDefaultModel.mockReturnValue("auto")
		const { setModel, start } = runSessionStart(autoModelExtension)

		await start()

		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
	})

	it("drops the retired autoDefaultApplied marker from settings.json", async () => {
		writeFileSync(join(tempDir, "settings.json"), JSON.stringify({ theme: "x", autoDefaultApplied: true }))
		const { start } = runSessionStart(autoModelExtension)

		await start()

		expect(JSON.parse(readFileSync(join(tempDir, "settings.json"), "utf-8"))).toEqual({ theme: "x" })
	})

	it("leaves settings.json untouched when the retired marker is absent", async () => {
		writeFileSync(join(tempDir, "settings.json"), JSON.stringify({ theme: "x" }))
		const { start } = runSessionStart(autoModelExtension)

		await start()

		expect(JSON.parse(readFileSync(join(tempDir, "settings.json"), "utf-8"))).toEqual({ theme: "x" })
	})

	it("rolls a session on another provider's model (e.g. Claude) back to Auto", async () => {
		// The rollback is provider-agnostic: a manual switch to a model on a
		// different provider still ends at Auto on the next fresh session.
		settingsStubs.getDefaultModel.mockReturnValue("claude-sonnet-4-5")
		settingsStubs.getDefaultProvider.mockReturnValue("anthropic")
		const extension = createExtensionApi()
		autoModelExtension(extension.api)
		const c = createContext({
			model: model("claude-sonnet-4-5", { provider: "anthropic" }),
			modelRegistry: { find: () => auto() },
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		})

		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c)

		expect(extension.setModel).toHaveBeenCalledWith(auto(), { persist: true })
		expect(c.ui.notify).toHaveBeenCalledWith(
			"New sessions start on Auto (the default). To pick a different model for this session, use your client's model selector (/model in the terminal).",
			"info",
		)
	})

	it("does not install when the catalog does not advertise auto", async () => {
		const { setModel, start } = runSessionStart(autoModelExtension, {
			modelRegistry: { find: () => undefined },
		})

		await start()

		expect(setModel).not.toHaveBeenCalled()
	})

	it("leaves the model alone when the launch choice is explicit", async () => {
		populateCliArgs(["--model", "concrete"])
		const { setModel, start } = runSessionStart(autoModelExtension)

		await start()

		expect(setModel).not.toHaveBeenCalled()
	})
})

describe("catalog-driven gated default — orgs without auto", () => {
	const DEEPSEEK = "deepseek-v4-flash"

	beforeEach(() => {
		populateCliArgs([])
		settingsStubs.getDefaultModel.mockReturnValue(undefined)
		settingsStubs.getDefaultProvider.mockReturnValue(undefined)
		settingsFileStubs.writeConfigSetting.mockClear()
		settingsFileStubs.readConfigSetting.mockClear()
		// No default saved yet, so the gated default is owed. Greenfield
		// scenarios remove the file per test.
		seedSettings({})
	})

	function seedSettings(settings: Record<string, unknown>) {
		writeFileSync(configStubs.settingsPath, JSON.stringify(settings))
	}

	/** Registry serving exactly the given kimchi-dev ids (no `auto` unless listed). */
	function registryServing(ids: string[]) {
		const served = ids.map((id) => model(id, { name: `Model ${id}` }))
		return {
			find: (_p: string, mid: string) => served.find((m) => m.id === mid),
			getAll: () => served,
			getAvailable: () => served,
		}
	}

	function runSessionStart(ctxOverride: Parameters<typeof createContext>[0] = {}) {
		const extension = createExtensionApi()
		autoModelExtension(extension.api)
		const c = createContext({
			model: model("kimi-k3"),
			modelRegistry: registryServing([DEEPSEEK]),
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
			...ctxOverride,
		})
		return {
			...extension,
			ctx: c,
			start: () =>
				extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c),
		}
	}

	it("installs the served flash model as the persisted default", async () => {
		const { setModel, ctx, start } = runSessionStart()

		await start()

		expect(setModel).toHaveBeenCalledWith(model(DEEPSEEK, { name: `Model ${DEEPSEEK}` }), { persist: true })
		// Legacy multi-model settings are inert: start() never writes settings.json.
		expect(settingsFileStubs.writeConfigSetting).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			`New sessions start on Model ${DEEPSEEK} (the default). To pick a different model for this session, use your client's model selector (/model in the terminal).`,
			"info",
		)
	})

	it("installs the gated default on a first run with no current model", async () => {
		// Greenfield gated org: no persisted default and NO settings.json at
		// all — something must be installed or the user ends up on nothing.
		rmSync(configStubs.settingsPath, { force: true })
		expect(existsSync(configStubs.settingsPath)).toBe(false)
		const { setModel, start } = runSessionStart({ model: undefined })

		await start()

		expect(setModel).toHaveBeenCalledWith(model(DEEPSEEK, { name: `Model ${DEEPSEEK}` }), { persist: true })
	})

	it("falls back to deepseek-v4.1-flash-1214 when the canonical slug is unserved", async () => {
		const { setModel, start } = runSessionStart({
			modelRegistry: registryServing(["deepseek-v4.1-flash-1214"]),
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(
			model("deepseek-v4.1-flash-1214", { name: "Model deepseek-v4.1-flash-1214" }),
			{
				persist: true,
			},
		)
	})

	it("is a silent no-op when the fresh session already comes up on the gated default", async () => {
		const { setModel, ctx, start } = runSessionStart({
			model: model(DEEPSEEK),
		})

		await start()

		expect(setModel).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(settingsFileStubs.writeConfigSetting).not.toHaveBeenCalled()
	})

	it("does not gate organizations that the catalog serves auto to", async () => {
		const { setModel, start } = runSessionStart({
			modelRegistry: registryServing(["auto", DEEPSEEK]),
		})

		await start()

		expect(settingsFileStubs.writeConfigSetting).not.toHaveBeenCalled()
		// Pre-existing behaviour: fresh sessions roll back to Auto.
		expect(setModel).toHaveBeenCalledWith(model("auto", { name: "Model auto" }), { persist: true })
	})

	it("installs nothing when neither auto nor a flash candidate is served", async () => {
		const { setModel, start } = runSessionStart({
			modelRegistry: registryServing(["kimi-k3"]),
		})

		await start()

		expect(setModel).not.toHaveBeenCalled()
		expect(settingsFileStubs.writeConfigSetting).not.toHaveBeenCalled()
	})

	it("respects a saved default — no rollback, no notice", async () => {
		// The gated default is installed only while no default is saved; it is
		// not an ever-re-forced default — only Auto rolls back on fresh sessions.
		settingsStubs.getDefaultProvider.mockReturnValue("kimchi-dev")
		settingsStubs.getDefaultModel.mockReturnValue("kimi-k3")
		// The registry serves the deliberate default too — otherwise the heal
		// would (correctly) re-derive it as a dead pointer.
		const { setModel, ctx, start } = runSessionStart({
			modelRegistry: registryServing([DEEPSEEK, "kimi-k3"]),
		})

		await start()

		expect(setModel).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(settingsFileStubs.writeConfigSetting).not.toHaveBeenCalled()
	})
})

describe("self-heal — persisted default no longer served", () => {
	const DEAD = "deepseek-v4-flash"

	function seedSettings(settings: Record<string, unknown>) {
		writeFileSync(configStubs.settingsPath, JSON.stringify(settings))
	}

	function readSettings(): Record<string, unknown> {
		return JSON.parse(readFileSync(configStubs.settingsPath, "utf-8"))
	}

	function registryServing(ids: string[]) {
		const served = ids.map((id) => model(id, { name: `Model ${id}` }))
		return {
			find: (_p: string, mid: string) => served.find((m) => m.id === mid),
			getAll: () => served,
			getAvailable: () => served,
		}
	}

	/** Seed the deprecation sidecar read by the metadata-successor tier. */
	function seedDeprecations(entries: Record<string, unknown>) {
		writeFileSync(join(configStubs.agentConfigDir, "model-deprecations.json"), JSON.stringify(entries))
	}

	function runSessionStart(ctxOverride: Parameters<typeof createContext>[0] = {}) {
		const extension = createExtensionApi()
		autoModelExtension(extension.api)
		const c = createContext({
			// Upstream's findInitialModel already landed the session on some
			// fallback model; ctx.model is never the dead default here.
			model: model("kimi-k3"),
			modelRegistry: registryServing(["deepseek-v4.1-flash-1214"]),
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
			...ctxOverride,
		})
		return {
			...extension,
			ctx: c,
			start: () =>
				extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c),
		}
	}

	beforeEach(() => {
		populateCliArgs([])
		// A saved default that the catalog no longer serves. gatedDefaultOwed
		// evaluates false here, so without the heal the gated branch would
		// early-return and the dead default would survive.
		settingsStubs.getDefaultProvider.mockReturnValue("kimchi-dev")
		settingsStubs.getDefaultModel.mockReturnValue(DEAD)
		seedSettings({ defaultProvider: "kimchi-dev", defaultModel: DEAD })
		// No metadata successor unless a test seeds the sidecar.
		rmSync(join(configStubs.agentConfigDir, "model-deprecations.json"), { force: true })
	})

	it("repairs a dead default to the served flash heir when auto is absent", async () => {
		const { setModel, ctx, start } = runSessionStart()

		await start()

		expect(setModel).toHaveBeenCalledWith(
			model("deepseek-v4.1-flash-1214", { name: "Model deepseek-v4.1-flash-1214" }),
			{
				persist: true,
			},
		)
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			`Default model "${DEAD}" is no longer served and has been replaced. New sessions start on Model deepseek-v4.1-flash-1214 (the new default). To pick a different model for this session, use your client's model selector (/model in the terminal).`,
			"info",
		)
	})

	it("repairs a dead default to Auto when auto is served", async () => {
		const { setModel, ctx, start } = runSessionStart({
			modelRegistry: registryServing(["auto"]),
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(model("auto", { name: "Model auto" }), { persist: true })
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			`Default model "${DEAD}" is no longer served and has been replaced. New sessions start on Auto (the new default). To pick a different model for this session, use your client's model selector (/model in the terminal).`,
			"info",
		)
	})

	it("heals to the metadata-declared successor over the policy heirs", async () => {
		seedDeprecations({
			[DEAD]: {
				replacement_model: "kimi-k3",
				deprecation_note: "https://kimchi.dev/deprecations/deepseek-v4-flash",
			},
		})
		const { setModel, ctx, start } = runSessionStart({
			modelRegistry: registryServing(["kimi-k3", "deepseek-v4.1-flash-1214"]),
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(model("kimi-k3", { name: "Model kimi-k3" }), { persist: true })
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			`Default model "${DEAD}" is no longer served and has been replaced. New sessions start on Model kimi-k3 (the new default). Details: https://kimchi.dev/deprecations/deepseek-v4-flash To pick a different model for this session, use your client's model selector (/model in the terminal).`,
			"info",
		)
	})

	it("heals to a metadata-declared successor served by a sibling gateway block", async () => {
		seedDeprecations({ [DEAD]: { replacement_model: "claude-haiku-5-5" } })
		const successor = model("claude-haiku-5-5", {
			provider: "kimchi-dev/anthropic",
			name: "Model claude-haiku-5-5",
		})
		const { setModel, start } = runSessionStart({
			modelRegistry: { find: () => undefined, getAll: () => [successor] },
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(successor, { persist: true })
	})

	it("skips a metadata successor this machine cannot authenticate", async () => {
		// setModel gates on configured auth: a Codex-block successor without a
		// ChatGPT login fails silently and would block the policy heirs.
		seedDeprecations({ [DEAD]: { replacement_model: "codex-model" } })
		const codex = model("codex-model", { provider: "kimchi-dev/openai-codex", name: "Model codex-model" })
		const flash = model("deepseek-v4.1-flash-1214", { name: "Model deepseek-v4.1-flash-1214" })
		const { setModel, ctx, start } = runSessionStart({
			modelRegistry: {
				find: () => undefined,
				getAll: () => [codex],
				getAvailable: () => [flash],
				hasConfiguredAuth: (candidate) => candidate.provider !== "kimchi-dev/openai-codex",
			},
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(flash, { persist: true })
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Model deepseek-v4.1-flash-1214"), "info")
	})

	it("walks the declared alternatives until one is served", async () => {
		seedDeprecations({
			[DEAD]: {
				replacement_model: "gone-slug",
				alternatives: [{ slug: "also-gone" }, { slug: "kimi-k3" }],
			},
		})
		const { setModel, start } = runSessionStart({
			modelRegistry: registryServing(["kimi-k3", "deepseek-v4.1-flash-1214"]),
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(model("kimi-k3", { name: "Model kimi-k3" }), { persist: true })
	})

	it("falls to the policy heir when every declared successor is unserved", async () => {
		seedDeprecations({ [DEAD]: { replacement_model: "gone-slug" } })
		const { setModel, start } = runSessionStart()

		await start()

		expect(setModel).toHaveBeenCalledWith(
			model("deepseek-v4.1-flash-1214", { name: "Model deepseek-v4.1-flash-1214" }),
			{
				persist: true,
			},
		)
	})

	it("heals to the first served catalog model when no preferred heir exists", async () => {
		const { setModel, start } = runSessionStart({
			modelRegistry: registryServing(["glm-5.3", "kimi-k3"]),
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(model("glm-5.3", { name: "Model glm-5.3" }), { persist: true })
	})

	it("clears the dead default when no catalog model is served", async () => {
		const { setModel, ctx, start } = runSessionStart({
			modelRegistry: registryServing([]),
		})

		await start()

		expect(setModel).not.toHaveBeenCalled()
		// The dead pointer is dropped from the file.
		expect(readSettings()).toEqual({})
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			`Default model "${DEAD}" is no longer served and has been cleared. To pick a model for this session, use your client's model selector (/model in the terminal).`,
			"info",
		)
	})

	it("heals a legacy multi-model default like any other dead default", async () => {
		settingsStubs.getDefaultModel.mockReturnValue("multi-model")
		seedSettings({ multiModel: true, defaultProvider: "kimchi-dev", defaultModel: "multi-model" })
		const { setModel, ctx, start } = runSessionStart()

		await start()

		expect(setModel).toHaveBeenCalledWith(
			model("deepseek-v4.1-flash-1214", { name: "Model deepseek-v4.1-flash-1214" }),
			{
				persist: true,
			},
		)
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('Default model "multi-model" is no longer served'),
			"info",
		)
	})

	it("leaves a dead non-kimchi default to upstream's fallback", async () => {
		// Heal remedies are kimchi-dev models; a dead default from another
		// provider is not healed onto them.
		settingsStubs.getDefaultProvider.mockReturnValue("anthropic")
		settingsStubs.getDefaultModel.mockReturnValue("claude-opus-4-8")
		seedSettings({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-8" })
		const { setModel, ctx, start } = runSessionStart()

		await start()

		expect(setModel).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		// The dead pointer stays on disk; upstream's per-launch fallback serves.
		expect(readSettings()).toMatchObject({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-8" })
	})

	it("does not treat a still-served default as dead", async () => {
		// The default is deliberately rotated to a sibling; the heal must leave
		// deliberate choices alone (the gated policy's no-op guard handles it).
		settingsStubs.getDefaultModel.mockReturnValue("deepseek-v4.1-flash-1214")
		const { setModel, start } = runSessionStart({
			modelRegistry: registryServing(["deepseek-v4.1-flash-1214"]),
		})

		await start()

		expect(setModel).not.toHaveBeenCalled()
	})

	it("leaves a resumed session on its restored model without healing", async () => {
		// reason "reload" is not a fresh launch: the session's model was
		// already restored (possibly via upstream's fallback) and the persisted
		// default stays untouched for the next fresh launch to handle.
		const extension = createExtensionApi()
		autoModelExtension(extension.api)
		const c = createContext({
			model: model("kimi-k3"),
			modelRegistry: registryServing(["deepseek-v4.1-flash-1214"]),
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		})

		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "reload" }, c)

		expect(extension.setModel).not.toHaveBeenCalled()
		expect(readSettings()).toMatchObject({ defaultModel: DEAD })
	})
})

describe("main-session CLI model selection", () => {
	beforeEach(() => {
		settingsStubs.getDefaultModel.mockReturnValue(undefined)
		settingsStubs.getDefaultProvider.mockReturnValue(undefined)
	})

	/** Fires a main-session session_start on kimi-k2.5 with Auto in the catalog. */
	async function startSession(reason: "startup" | "new") {
		const extension = createExtensionApi()
		autoModelExtension(extension.api)
		const autoModel = model("auto", { name: "Auto" })
		const c = createContext({
			model: model("kimi-k2.5"),
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
			modelRegistry: { find: () => autoModel },
		})
		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason }, c)
		return { setModel: extension.setModel, autoModel }
	}

	// --model is the only launch option that keeps a fresh session off Auto, and
	// it holds for the launch session and every /new or /clear (reason "new").
	for (const reason of ["startup", "new"] as const) {
		it(`keeps an explicit --model on a fresh ${reason} session`, async () => {
			populateCliArgs(["--model", "kimi-k2.5"])

			const { setModel } = await startSession(reason)

			expect(setModel).not.toHaveBeenCalled()
		})

		for (const args of [["--models", "kimchi-dev/auto,kimchi-dev/kimi-k2.5"], []]) {
			it(`installs Auto on a fresh ${reason} session launched with [${args.join(" ")}]`, async () => {
				populateCliArgs(args)

				const { setModel, autoModel } = await startSession(reason)

				expect(setModel).toHaveBeenCalledWith(autoModel, { persist: true })
			})
		}
	}

	it("records an explicit Auto CLI selection once through Pi's normal model path", async () => {
		populateCliArgs(["--model", "kimchi-dev/auto"])
		const extension = createExtensionApi()
		const setModel = vi.fn(async () => true)
		Object.assign(extension.api, { setModel })
		autoModelExtension(extension.api)
		const autoModel = model("auto", { name: "Auto" })
		const c = createContext({
			model: autoModel,
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
			modelRegistry: { find: () => autoModel },
		})
		const start = extension.getHandler<SessionStartEvent>("session_start")

		await start({ type: "session_start", reason: "startup" }, c)
		await start({ type: "session_start", reason: "reload" }, c)

		expect(setModel).toHaveBeenCalledOnce()
		expect(setModel).toHaveBeenCalledWith(autoModel, { persist: true })
	})

	it("does not persist an ordinary concrete CLI selection", async () => {
		populateCliArgs(["--model", "kimi-k2.5"])
		const extension = createExtensionApi()
		const setModel = vi.fn(async () => true)
		Object.assign(extension.api, { setModel })
		autoModelExtension(extension.api)
		const c = createContext({
			model: model("kimi-k2.5"),
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
			modelRegistry: { find: () => undefined },
		})

		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c)

		expect(setModel).not.toHaveBeenCalled()
	})

	it("records an explicit concrete CLI override of a saved Auto session", async () => {
		populateCliArgs(["--model", "kimi-k2.5"])
		const target = model("kimi-k2.5")
		const extension = createExtensionApi()
		const setModel = vi.fn(async () => true)
		Object.assign(extension.api, { setModel })
		autoModelExtension(extension.api)
		const entries: SessionEntry[] = [
			{
				type: "model_change",
				id: crypto.randomUUID(),
				parentId: null,
				timestamp: new Date().toISOString(),
				provider: "kimchi-dev",
				modelId: "auto",
			},
		]
		const c = createContext({
			model: target,
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => entries },
		})

		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c)

		expect(setModel).toHaveBeenCalledOnce()
		expect(setModel).toHaveBeenCalledWith(target, { persist: true })
		expect(getAutoRoutingState(SESSION_ID)).toEqual({ status: "unresolved" })
	})

	it("records an explicit concrete CLI override of a saved Auto default on fresh startup", async () => {
		// Fresh startup: no session entries yet and ctx.model is already the CLI
		// choice, so the saved default itself is what makes this an override of
		// Auto — and it must persist.
		populateCliArgs(["--model", "kimi-k2.5"])
		settingsStubs.getDefaultModel.mockReturnValue("auto")
		settingsStubs.getDefaultProvider.mockReturnValue("kimchi-dev")
		const target = model("kimi-k2.5")
		const extension = createExtensionApi()
		const setModel = vi.fn(async () => true)
		Object.assign(extension.api, { setModel })
		autoModelExtension(extension.api)
		const c = createContext({
			model: target,
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		})

		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c)

		expect(setModel).toHaveBeenCalledOnce()
		expect(setModel).toHaveBeenCalledWith(target, { persist: true })
		expect(getAutoRoutingState(SESSION_ID)).toEqual({ status: "unresolved" })
	})

	it("leaves child model selection to the agent runner", async () => {
		const extension = createExtensionApi()
		createAutoModelRoutingExtension()(extension.api)
		const setModel = vi.fn(async () => true)
		Object.assign(extension.api, { setModel })
		const c = createContext({
			model: model("kimi-k2.5"),
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
			modelRegistry: { find: () => undefined },
		})

		await extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "startup" }, c)

		expect(setModel).not.toHaveBeenCalled()
	})
})

describe("start model from a remote-workspace launch", () => {
	const TARGET = "kimi-k2.6"
	const SIGN_IN_TAIL = "To use it here, sign in with /login."

	beforeEach(() => {
		populateCliArgs([])
		settingsStubs.getDefaultModel.mockReturnValue(undefined)
		settingsStubs.getDefaultProvider.mockReturnValue(undefined)
	})

	afterEach(() => {
		delete process.env[START_MODEL_ENV_KEY]
	})

	function auto(): Model<Api> {
		return model("auto", { name: "Auto" })
	}

	/** kimchi-dev models by id; `provider/id` pairs must match exactly, as in the real registry. */
	function registry(served: Model<Api>[], hasConfiguredAuth: (m: Model<Api>) => boolean = () => true) {
		const registry = createModelRegistry(served)
		registry.hasConfiguredAuth.mockImplementation(hasConfiguredAuth)
		return registry
	}

	function launch(
		startModel: string | undefined,
		ctxOverride: Parameters<typeof createContext>[0] = {},
		factory: ExtensionFactory = autoModelExtension,
	) {
		if (startModel !== undefined) process.env[START_MODEL_ENV_KEY] = startModel
		const extension = createExtensionApi()
		factory(extension.api)
		const c = createContext({
			model: model("kimi-k2.5"),
			modelRegistry: registry([auto(), model(TARGET, { name: "Kimi K2.6" })]),
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
			...ctxOverride,
		})
		const start = (reason: "startup" | "new" = "startup") =>
			extension.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason }, c)
		return { ...extension, ctx: c, start }
	}

	it("marks the switch as a start model while setModel runs", async () => {
		const { setModel, start } = launch(`kimchi-dev/${TARGET}`)
		const marked: boolean[] = []
		setModel.mockImplementation(async () => {
			marked.push(isApplyingStartModel())
			return true
		})

		await start()

		expect(marked).toEqual([true])
		expect(isApplyingStartModel()).toBe(false)
	})

	it("starts on the start model without saving it or showing a notice", async () => {
		const { setModel, ctx: c, start } = launch(`kimchi-dev/${TARGET}`)

		await start()

		expect(setModel).toHaveBeenCalledOnce()
		expect(setModel).toHaveBeenCalledWith(expect.objectContaining({ id: TARGET }))
		expect(c.ui.notify).not.toHaveBeenCalled()
	})

	it("starts on the start model in a gated org and does not install the gated default", async () => {
		const gated = model("deepseek-v4-flash")
		const target = model(TARGET)
		const { setModel, start } = launch(`kimchi-dev/${TARGET}`, { modelRegistry: registry([gated, target]) })

		await start()

		expect(setModel).toHaveBeenCalledOnce()
		expect(setModel).toHaveBeenCalledWith(target)
	})

	it("finds a start model whose id contains a slash", async () => {
		const target = model("zai-org/GLM-5.1-FP8")
		const { setModel, start } = launch("kimchi-dev/zai-org/GLM-5.1-FP8", {
			modelRegistry: registry([auto(), target]),
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(target)
	})

	it("finds a start model whose provider contains a slash", async () => {
		const claude = model("claude-sonnet-5-5", { provider: "kimchi-dev/anthropic" })
		const {
			setModel,
			ctx: c,
			start,
		} = launch("kimchi-dev/anthropic/claude-sonnet-5-5", {
			modelRegistry: registry([auto(), claude]),
		})

		await start()

		expect(setModel).toHaveBeenCalledWith(claude)
		expect(c.ui.notify).not.toHaveBeenCalled()
	})

	it("falls back to Auto and says so when the start model is not served", async () => {
		const { setModel, ctx: c, start } = launch("kimchi-dev/gone-model")

		await start()

		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
		expect(c.ui.notify).toHaveBeenCalledOnce()
		expect(c.ui.notify).toHaveBeenCalledWith(
			"Your local model kimchi-dev/gone-model is not available in this workspace. This session uses Auto.",
			"info",
		)
	})

	it("treats a malformed value as not available", async () => {
		const { ctx: c, start } = launch("no-slash")

		await start()

		expect(c.ui.notify).toHaveBeenCalledWith(
			"Your local model no-slash is not available in this workspace. This session uses Auto.",
			"info",
		)
	})

	it("falls back and asks for a sign-in when the provider has no credentials here", async () => {
		const personal = model("gpt-5", { provider: "openai-codex" })
		const {
			setModel,
			ctx: c,
			start,
		} = launch("openai-codex/gpt-5", {
			modelRegistry: registry([auto(), personal], (m) => m.provider !== "openai-codex"),
		})

		await start()

		expect(setModel).not.toHaveBeenCalledWith(personal)
		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
		expect(c.ui.notify).toHaveBeenCalledOnce()
		expect(c.ui.notify).toHaveBeenCalledWith(
			`Your local model openai-codex/gpt-5 needs a sign-in for openai-codex, and this workspace does not have one. This session uses Auto. ${SIGN_IN_TAIL}`,
			"info",
		)
	})

	it("falls back and asks for a sign-in when setModel refuses the start model", async () => {
		const { setModel, ctx: c, start } = launch(`kimchi-dev/${TARGET}`)
		setModel.mockImplementation(async (m) => m.id !== TARGET)

		await start()

		expect(setModel).toHaveBeenLastCalledWith(auto(), { persist: true })
		expect(c.ui.notify).toHaveBeenCalledWith(
			`Your local model kimchi-dev/${TARGET} needs a sign-in for kimchi-dev, and this workspace does not have one. This session uses Auto. ${SIGN_IN_TAIL}`,
			"info",
		)
	})

	it("falls back and asks for a sign-in when setModel throws for the start model", async () => {
		// Upstream throws "No API key" when a stored credential cannot be used.
		const { setModel, ctx: c, start } = launch(`kimchi-dev/${TARGET}`)
		setModel.mockImplementation(async (m) => {
			if (m.id === TARGET) throw new Error(`No API key for kimchi-dev/${TARGET}`)
			return true
		})

		await start()

		expect(setModel).toHaveBeenLastCalledWith(auto(), { persist: true })
		expect(c.ui.notify).toHaveBeenCalledWith(
			`Your local model kimchi-dev/${TARGET} needs a sign-in for kimchi-dev, and this workspace does not have one. This session uses Auto. ${SIGN_IN_TAIL}`,
			"info",
		)
	})

	it("does not name Auto when the signed-out start model and fallback default both fail", async () => {
		const {
			setModel,
			ctx: c,
			start,
		} = launch(`kimchi-dev/${TARGET}`, {
			model: undefined,
			modelRegistry: registry([auto(), model(TARGET, { name: "Kimi K2.6" })], () => false),
		})
		setModel.mockResolvedValue(false)

		await start()

		expect(setModel).toHaveBeenCalledOnce()
		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
		expect(c.ui.notify).toHaveBeenCalledOnce()
		expect(c.ui.notify).toHaveBeenCalledWith(
			`Your local model kimchi-dev/${TARGET} needs a sign-in for kimchi-dev, and this workspace does not have one. ${SIGN_IN_TAIL}`,
			"info",
		)
	})

	it("names the current model when the session already runs on the default", async () => {
		const { setModel, ctx: c, start } = launch("kimchi-dev/gone-model", { model: auto() })

		await start()

		expect(setModel).not.toHaveBeenCalled()
		expect(c.ui.notify).toHaveBeenCalledWith(
			"Your local model kimchi-dev/gone-model is not available in this workspace. This session uses Auto.",
			"info",
		)
	})

	it("leaves out the model sentence when no model is selected after the fallback", async () => {
		const { ctx: c, start } = launch("kimchi-dev/gone-model", { model: undefined, modelRegistry: registry([]) })

		await start()

		expect(c.ui.notify).toHaveBeenCalledWith(
			"Your local model kimchi-dev/gone-model is not available in this workspace.",
			"info",
		)
	})

	it("ignores the start model when --model is given", async () => {
		populateCliArgs(["--model", "kimi-k2.5"])
		const { setModel, ctx: c, start } = launch(`kimchi-dev/${TARGET}`)

		await start()

		expect(setModel).not.toHaveBeenCalled()
		expect(c.ui.notify).not.toHaveBeenCalled()
	})

	it("ignores the start model on a resumed session", async () => {
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "user-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: "hi", timestamp: Date.now() },
			},
		]
		const {
			setModel,
			ctx: c,
			start,
		} = launch(`kimchi-dev/${TARGET}`, {
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => entries },
		})

		await start()

		expect(setModel).not.toHaveBeenCalled()
		expect(c.ui.notify).not.toHaveBeenCalled()
	})

	it("uses the start model only for the first session: /new goes back to the default", async () => {
		const { setModel, start } = launch(`kimchi-dev/${TARGET}`)

		await start("startup")
		setModel.mockClear()
		await start("new")

		expect(setModel).toHaveBeenCalledOnce()
		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
	})

	it("removes the env var when the extension loads", () => {
		launch(`kimchi-dev/${TARGET}`)

		expect(process.env[START_MODEL_ENV_KEY]).toBeUndefined()
	})

	it("is ignored by a subagent instance", async () => {
		const { setModel, start } = launch(`kimchi-dev/${TARGET}`, {}, createAutoModelRoutingExtension())

		await start()

		expect(setModel).not.toHaveBeenCalled()
	})

	describe("with a saved default the catalog no longer serves", () => {
		beforeEach(() => {
			settingsStubs.getDefaultProvider.mockReturnValue("kimchi-dev")
			settingsStubs.getDefaultModel.mockReturnValue("sunset-model")
		})

		it("uses the start model and leaves the heal to the next fresh session", async () => {
			const { setModel, ctx: c, start } = launch(`kimchi-dev/${TARGET}`)

			await start()

			expect(setModel).toHaveBeenCalledOnce()
			expect(setModel).toHaveBeenCalledWith(expect.objectContaining({ id: TARGET }))
			expect(c.ui.notify).not.toHaveBeenCalled()
		})

		it("heals the default, then explains the start model fallback", async () => {
			const { setModel, ctx: c, start } = launch("kimchi-dev/gone-model")

			await start()

			expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
			expect(vi.mocked(c.ui.notify).mock.calls.map(([text]) => text)).toEqual([
				expect.stringContaining('Default model "sunset-model" is no longer served and has been replaced.'),
				expect.stringContaining("Your local model kimchi-dev/gone-model is not available in this workspace."),
			])
		})
	})

	it("changes nothing without the env var", async () => {
		const { setModel, ctx: c, start } = launch(undefined)

		await start()

		expect(setModel).toHaveBeenCalledWith(auto(), { persist: true })
		expect(c.ui.notify).toHaveBeenCalledWith(
			"New sessions start on Auto (the default). To pick a different model for this session, use your client's model selector (/model in the terminal).",
			"info",
		)
	})
})
