import type { AssistantMessage, Model } from "@earendil-works/pi-ai"
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext, sendTerminalInput } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { clearAutoRoutingState, setAutoRoutingState } from "../auto-model/state.js"
import { STALE_CTX_MESSAGE_PREFIX } from "../stale-ctx.js"
import feedbackExtension from "./index.js"
import { clearModelSwitchInvitation, getModelSwitchInvitation, setModelSwitchInvitation } from "./invitation-state.js"
import { clearRatingWindow, getRatingWindow } from "./rating-window.js"

/** Ctrl+R is delivered through raw terminal input and starts async dialog work. */
async function pressCtrlR(ctx: ExtensionContext): Promise<void> {
	sendTerminalInput(ctx, "\x12")
	await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Flush the deferred model-switch invitation entry timer. */
async function flushInvitationEntry(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0))
}

function makeApi(entries: SessionEntry[] = settledEntries()) {
	const harness = createExtensionApi()
	const ctx = createContext({
		hasUI: true,
		mode: "tui",
		sessionManager: { getEntries: () => entries, getSessionId: () => "test-session" },
	})
	return { ...harness, ctx }
}

/** A minimal persisted log ending in a clean end_turn reply. */
function settledEntries(): SessionEntry[] {
	return [
		{
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "t",
			message: { role: "user", content: "fix it", timestamp: 0 },
		},
		{
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: "t",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "done" }],
				api: "openai-completions",
				provider: "kimchi-dev",
				model: "kimi-k3",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 0,
			},
		},
	]
}

function tailAssistant(entries: SessionEntry[]): AssistantMessage {
	const entry = entries.at(-1)
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("fixture")
	return entry.message
}

const trackModelSwitchFeedbackMock = vi.hoisted(() => vi.fn())
const modelSwitchDialogMock = vi.hoisted(() => ({ show: vi.fn() }))

vi.mock("../telemetry/index.js", () => ({
	trackFeedback: vi.fn(),
	trackModelSwitchFeedback: trackModelSwitchFeedbackMock,
	trySessionId: (ctx: { sessionManager?: { getSessionId(): string | undefined } }) => {
		try {
			return ctx.sessionManager?.getSessionId()
		} catch {
			return undefined
		}
	},
}))

vi.mock("./model-switch-dialog.js", () => ({
	showModelSwitchDialog: modelSwitchDialogMock.show,
}))

const visionGateMock = vi.hoisted(() => ({ dialogOpen: false }))
vi.mock("../vision-gate.js", () => ({
	isVisionGateDialogOpen: () => visionGateMock.dialogOpen,
}))

beforeEach(() => {
	trackModelSwitchFeedbackMock.mockReset()
	modelSwitchDialogMock.show.mockReset()
	clearModelSwitchInvitation()
	clearRatingWindow("test-session")
	clearAutoRoutingState("test-session")
	visionGateMock.dialogOpen = false
})

afterEach(() => {
	Reflect.deleteProperty(process.env, "KIMCHI_SUBAGENT")
	clearModelSwitchInvitation()
	clearRatingWindow("test-session")
	clearAutoRoutingState("test-session")
})

describe("feedbackExtension rating window registry", () => {
	it("arms the window when the response settles", () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)
		expect(getRatingWindow("test-session")).toBeUndefined()

		getHandler("agent_settled")({}, ctx)
		expect(getRatingWindow("test-session")).toEqual({ autoModelUsed: false, routedModelId: undefined })
	})

	it("does not arm when the settled turn was cancelled", () => {
		const entries = settledEntries()
		tailAssistant(entries).stopReason = "aborted"
		const { api, ctx, getHandler } = makeApi(entries)
		feedbackExtension(api)

		getHandler("agent_settled")({}, ctx)
		expect(getRatingWindow("test-session")).toBeUndefined()
	})

	it("captures the resolved routed pick when the settle ran on a routed virtual model", () => {
		const entries = settledEntries()
		tailAssistant(entries).model = "auto-beta"
		tailAssistant(entries).responseModel = "glm-5.3"
		const { api, ctx, getHandler } = makeApi(entries)
		feedbackExtension(api)
		getHandler("agent_settled")({}, ctx)

		expect(getRatingWindow("test-session")).toEqual({ autoModelUsed: true, routedModelId: "glm-5.3" })
	})

	it("turn_start clears the window", () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)
		getHandler("agent_settled")({}, ctx)

		getHandler("turn_start")({ turnIndex: 1 }, ctx)
		expect(getRatingWindow("test-session")).toBeUndefined()
	})

	it("session replacement clears the window", async () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)
		getHandler("agent_settled")({}, ctx)

		await getHandler("session_shutdown")({ reason: "user_exit" }, ctx)
		expect(getRatingWindow("test-session")).toBeUndefined()
	})

	describe("rating window armed from a loaded transcript", () => {
		it("arms the window from a loaded log whose last reply settled end_turn", async () => {
			const { api, ctx, getHandler } = makeApi(settledEntries())
			feedbackExtension(api)
			expect(getRatingWindow("test-session")).toBeUndefined()

			await getHandler("session_start")({ reason: "reload" }, ctx)
			expect(getRatingWindow("test-session")).toEqual({ autoModelUsed: false, routedModelId: undefined })
		})

		it("reports the transcript's routed pick for an Auto reply", async () => {
			const entries = settledEntries()
			tailAssistant(entries).model = "auto"
			tailAssistant(entries).responseModel = "glm-5.3"
			const { api, ctx, getHandler } = makeApi(entries)
			feedbackExtension(api)

			await getHandler("session_start")({ reason: "reload" }, ctx)
			expect(getRatingWindow("test-session")).toEqual({ autoModelUsed: true, routedModelId: "glm-5.3" })
		})

		it("does not arm from a log whose tail aborted", async () => {
			const entries = settledEntries()
			tailAssistant(entries).stopReason = "aborted"
			const { api, ctx, getHandler } = makeApi(entries)
			feedbackExtension(api)

			await getHandler("session_start")({ reason: "reload" }, ctx)
			expect(getRatingWindow("test-session")).toBeUndefined()
		})

		it("does not arm from an already-rated log", async () => {
			const entries: SessionEntry[] = [
				...settledEntries(),
				{
					type: "custom",
					id: "e3",
					parentId: "e2",
					timestamp: "t",
					customType: "feedback-summary",
					data: { sentiment: "positive", reason: "ok" },
				},
			]
			const { api, ctx, getHandler } = makeApi(entries)
			feedbackExtension(api)

			await getHandler("session_start")({ reason: "reload" }, ctx)
			expect(getRatingWindow("test-session")).toBeUndefined()
		})

		it("does not arm for a fresh session with no entries", async () => {
			const { api, ctx, getHandler } = makeApi([])
			feedbackExtension(api)

			await getHandler("session_start")({ reason: "startup" }, ctx)
			expect(getRatingWindow("test-session")).toBeUndefined()
		})

		it("replaces a settle-armed window with the replacement session's derived window", async () => {
			const { api, ctx, getHandler } = makeApi()
			feedbackExtension(api)
			getHandler("agent_settled")({}, ctx)
			expect(getRatingWindow("test-session")).toEqual({ autoModelUsed: false, routedModelId: undefined })

			const entries = settledEntries()
			tailAssistant(entries).model = "auto"
			tailAssistant(entries).responseModel = "glm-5.3"
			const resumeCtx = createContext({
				sessionManager: { getEntries: () => entries, getSessionId: () => "test-session" },
			})
			await getHandler("session_shutdown")({ reason: "user_exit" }, ctx)
			await getHandler("session_start")({ reason: "resume" }, resumeCtx)
			expect(getRatingWindow("test-session")).toEqual({ autoModelUsed: true, routedModelId: "glm-5.3" })
		})

		it("arms a forked session from the copied log", async () => {
			const { api, ctx, getHandler } = makeApi(settledEntries())
			feedbackExtension(api)

			await getHandler("session_shutdown")({ reason: "user_exit" }, ctx)
			expect(getRatingWindow("test-session")).toBeUndefined()

			await getHandler("session_start")({ reason: "resume" }, ctx)
			expect(getRatingWindow("test-session")).toEqual({ autoModelUsed: false, routedModelId: undefined })
		})
	})
})

describe("feedbackExtension model-switch invitation", () => {
	it("registers no response-rating shortcuts", () => {
		const { api, getRegisteredShortcutKeys } = makeApi()
		feedbackExtension(api)

		expect(api.registerShortcut).not.toHaveBeenCalled()
		expect(getRegisteredShortcutKeys()).toEqual([])
	})

	it("does not listen for ctrl+r until a model-switch invitation is active", async () => {
		const { api, ctx } = makeApi()
		feedbackExtension(api)

		expect(ctx.ui.onTerminalInput).not.toHaveBeenCalled()
		await pressCtrlR(ctx)
		expect(modelSwitchDialogMock.show).not.toHaveBeenCalled()
	})

	it("stops listening for ctrl+r once the invitation is consumed", async () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)
		expect(ctx.ui.onTerminalInput).toHaveBeenCalledTimes(1)

		modelSwitchDialogMock.show.mockResolvedValueOnce({ reason: "faster" })
		await pressCtrlR(ctx)
		expect(modelSwitchDialogMock.show).toHaveBeenCalledTimes(1)

		await pressCtrlR(ctx)
		expect(modelSwitchDialogMock.show).toHaveBeenCalledTimes(1)
	})

	it("yields Ctrl+R to an open vision-gate dialog while a model-switch invitation is active", async () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)

		visionGateMock.dialogOpen = true
		await pressCtrlR(ctx)
		expect(modelSwitchDialogMock.show).not.toHaveBeenCalled()

		visionGateMock.dialogOpen = false
		modelSwitchDialogMock.show.mockResolvedValueOnce({ reason: "faster" })
		await pressCtrlR(ctx)
		expect(modelSwitchDialogMock.show).toHaveBeenCalledTimes(1)
	})

	it("registers entry renderers so feedback never enters LLM context", () => {
		const { api, getEntryRenderer } = makeApi()
		feedbackExtension(api)

		expect(getEntryRenderer("feedback-summary")).toBeDefined()
		expect(getEntryRenderer("model-switch-feedback")).toBeDefined()
		expect(api.registerMessageRenderer).not.toHaveBeenCalled()
	})

	it("model_select from auto sets the invitation instead of opening the dialog immediately", async () => {
		const { api, ctx, getHandler, getAppendedEntries } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)

		await flushInvitationEntry()
		const entries = getAppendedEntries<{ model: string; reason: string }>("model-switch-feedback")
		expect(entries).toHaveLength(1)
		expect(entries[0]).toMatchObject({ model: "Concrete", reason: "" })
		expect(modelSwitchDialogMock.show).not.toHaveBeenCalled()
		expect(getModelSwitchInvitation()).toMatchObject({ modelName: "Concrete", modelId: "concrete-model" })

		modelSwitchDialogMock.show.mockResolvedValueOnce({ reason: "Too slow" })
		await pressCtrlR(ctx)
		expect(modelSwitchDialogMock.show).toHaveBeenCalledTimes(1)
		expect(modelSwitchDialogMock.show).toHaveBeenCalledWith(ctx, { modelName: "Concrete" })
		expect(getModelSwitchInvitation()).toBeNull()
	})

	it("model_select for a remote workspace start model asks nothing", async () => {
		const { api, ctx, getHandler, getAppendedEntries } = makeApi()
		feedbackExtension(api)
		const { whileApplyingStartModel } = await import("../auto-model/start-model.js")

		await whileApplyingStartModel(async () =>
			getHandler("model_select")(
				{
					previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
					model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
				},
				ctx,
			),
		)

		await flushInvitationEntry()
		expect(getAppendedEntries("model-switch-feedback")).toHaveLength(0)
		expect(getModelSwitchInvitation()).toBeNull()
	})

	it("model_select from a resolved routed virtual model sets the invitation", async () => {
		const { api, ctx, getHandler } = makeApi()
		;(ctx as unknown as { model: unknown }).model = { provider: "kimchi-dev", id: "auto-beta", name: "Auto Beta" }
		setAutoRoutingState("test-session", {
			status: "resolved",
			model: { provider: "kimchi-dev", id: "glm-5.3" } as Model<string>,
			requestedId: "auto-beta",
		})
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto-beta", name: "Auto Beta" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)

		expect(getModelSwitchInvitation()).toMatchObject({ modelName: "Concrete", modelId: "concrete-model" })
	})

	it("defers the invitation entry so the upstream Default model status prints first", async () => {
		const { api, ctx, getHandler, getAppendedEntries } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)
		expect(getAppendedEntries("model-switch-feedback")).toHaveLength(0)

		await flushInvitationEntry()
		expect(getAppendedEntries("model-switch-feedback")).toHaveLength(1)
	})

	it("drops the deferred invitation entry when a lifecycle reset cancels the invitation first", async () => {
		const { api, ctx, getHandler, getAppendedEntries } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)
		await getHandler("session_shutdown")({ reason: "user_exit" }, ctx)

		await flushInvitationEntry()
		expect(getAppendedEntries("model-switch-feedback")).toHaveLength(0)
	})

	it("Ctrl+R does nothing when no model-switch invitation is active", async () => {
		const { api, ctx } = makeApi()
		feedbackExtension(api)

		await pressCtrlR(ctx)
		expect(modelSwitchDialogMock.show).not.toHaveBeenCalled()
	})

	it("Ctrl+R submit with a reason records the details and tracks feedback", async () => {
		const { api, ctx, getHandler, getAppendedEntries } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)
		await flushInvitationEntry()
		expect(getAppendedEntries("model-switch-feedback")).toHaveLength(1)

		modelSwitchDialogMock.show.mockResolvedValueOnce({ reason: "Better at code" })
		await pressCtrlR(ctx)

		expect(modelSwitchDialogMock.show).toHaveBeenCalledTimes(1)
		const entries = getAppendedEntries<{ model: string; reason: string }>("model-switch-feedback")
		expect(entries).toHaveLength(2)
		expect(entries[1]).toMatchObject({ model: "Concrete", reason: "Better at code" })
		expect(trackModelSwitchFeedbackMock).toHaveBeenCalledWith({
			reason: "Better at code",
			modelName: "Concrete",
			modelId: "concrete-model",
			sessionId: "test-session",
		})
	})

	it("Ctrl+R empty submit consumes the invitation without a follow-up entry", async () => {
		const { api, ctx, getHandler, getAppendedEntries } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)
		await flushInvitationEntry()

		modelSwitchDialogMock.show.mockResolvedValueOnce({ reason: "" })
		await pressCtrlR(ctx)

		expect(getAppendedEntries("model-switch-feedback")).toHaveLength(1)
		expect(trackModelSwitchFeedbackMock).not.toHaveBeenCalled()
		expect(getModelSwitchInvitation()).toBeNull()
	})

	it("Ctrl+R Esc keeps the invitation usable so the rendered hint stays live", async () => {
		const { api, ctx, getHandler, getAppendedEntries } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)

		modelSwitchDialogMock.show.mockResolvedValueOnce(undefined)
		await pressCtrlR(ctx)

		expect(getAppendedEntries("model-switch-feedback")).toHaveLength(1)
		expect(trackModelSwitchFeedbackMock).not.toHaveBeenCalled()
		expect(getModelSwitchInvitation()).toMatchObject({ modelName: "Concrete", modelId: "concrete-model" })

		modelSwitchDialogMock.show.mockResolvedValueOnce({ reason: "second try" })
		await pressCtrlR(ctx)

		expect(trackModelSwitchFeedbackMock).toHaveBeenCalledWith({
			reason: "second try",
			modelName: "Concrete",
			modelId: "concrete-model",
			sessionId: "test-session",
		})
	})

	it("model_select from a non-auto model does not set the invitation", async () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)
		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "concrete-a", name: "A" },
				model: { provider: "kimchi-dev", id: "concrete-b", name: "B" },
			},
			ctx,
		)
		expect(getModelSwitchInvitation()).toBeNull()
		expect(modelSwitchDialogMock.show).not.toHaveBeenCalled()
	})

	it("turn_start clears the model-switch invitation", async () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)
		setModelSwitchInvitation({ modelName: "Concrete", modelId: "concrete-model" })

		await getHandler("turn_start")({ turnIndex: 1 }, ctx)
		expect(getModelSwitchInvitation()).toBeNull()
	})

	it("session_shutdown clears the model-switch invitation", async () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)
		setModelSwitchInvitation({ modelName: "Concrete", modelId: "concrete-model" })

		await getHandler("session_shutdown")({ reason: "user_exit" }, ctx)
		expect(getModelSwitchInvitation()).toBeNull()
	})

	it("subagent mode: extension is a no-op", () => {
		process.env.KIMCHI_SUBAGENT = "1"
		const { api, getHandlers } = makeApi()
		feedbackExtension(api)
		expect(getHandlers("session_start")).toHaveLength(0)
		expect(api.registerMessageRenderer).not.toHaveBeenCalled()
		expect(api.registerShortcut).not.toHaveBeenCalled()
	})
})

describe("feedbackExtension failure handling", () => {
	it("re-arms the model-switch invitation when recording the reason fails", async () => {
		const { api, ctx, getHandler, appendEntry } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)
		await flushInvitationEntry()

		modelSwitchDialogMock.show.mockResolvedValueOnce({ reason: "faster" })
		appendEntry.mockImplementationOnce(() => {
			throw new Error("append failed")
		})
		await pressCtrlR(ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("append failed"), "error")
		expect(getModelSwitchInvitation()).toMatchObject({ modelId: "concrete-model" })
	})

	it("surfaces a rejected Ctrl+R handler rather than leaving it unhandled", async () => {
		const { api, ctx, getHandler } = makeApi()
		feedbackExtension(api)

		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)

		modelSwitchDialogMock.show.mockRejectedValueOnce(new Error("overlay crashed"))
		await pressCtrlR(ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("overlay crashed"), "error")
	})
})

describe("feedbackExtension stale ctx handling", () => {
	function staleCtx(): ExtensionContext {
		const ctx = createContext()
		Object.defineProperty(ctx, "sessionManager", {
			get: () => {
				throw new Error(STALE_CTX_MESSAGE_PREFIX)
			},
		})
		return ctx
	}

	it("swallows a stale-ctx error from agent_settled instead of surfacing it", () => {
		const { api, getHandler } = makeApi()
		feedbackExtension(api)
		expect(() => getHandler("agent_settled")({}, staleCtx())).not.toThrow()
	})

	it("rethrows non-stale errors from agent_settled", () => {
		const { api, getHandler } = makeApi()
		feedbackExtension(api)
		const ctx = createContext({
			sessionManager: {
				getEntries: () => {
					throw new Error("boom")
				},
			},
		})
		expect(() => getHandler("agent_settled")({}, ctx)).toThrow("boom")
	})

	it("swallows a stale pi in the deferred model-switch invitation entry", async () => {
		const { api, ctx, getHandler, appendEntry, getAppendedEntries } = makeApi()
		feedbackExtension(api)
		await getHandler("model_select")(
			{
				previousModel: { provider: "kimchi-dev", id: "auto", name: "Auto" },
				model: { provider: "kimchi-dev", id: "concrete-model", name: "Concrete" },
			},
			ctx,
		)

		appendEntry.mockImplementationOnce(() => {
			throw new Error(STALE_CTX_MESSAGE_PREFIX)
		})
		await flushInvitationEntry()
		expect(getAppendedEntries("model-switch-feedback")).toHaveLength(0)
	})
})
