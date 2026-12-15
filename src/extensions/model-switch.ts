import { resolve } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { getAgentConfigDir } from "../config.js"
import { refreshModelConfigForLookup } from "../models.js"
import { availableModelRefs, findModelByRef, refFromModel, splitModelRef } from "../shared/model-ref.js"
import { resolveEffectiveModel } from "./auto-model/state.js"
import { startNewInteractiveSessionWithModel } from "./interactive-model-session.js"
import { sessionInstallOAuth } from "./login/flow.js"
import {
	contextFitsModel,
	getSafeContextWindow,
	refreshLatestMessagesFromSession,
	resolveContextTokens,
	sessionHasImages,
} from "./model-guard.js"
import { MODEL_CAPABILITIES } from "./orchestration/model-registry/builtin-models.js"
import type { ModelTier } from "./orchestration/model-registry/types.js"
import { shouldSuppressInteractiveTools } from "./print-mode.js"
import { formatStrippedImagesOutcome, notifyStripSessionImagesResult, stripSessionImages } from "./strip-images.js"

/** Prevents model_select handler from re-checking what set_model tool already validated. */
let suppressModelSelectGuard = false

/** Suppress the model_select guard temporarily while a caller sets an already-validated model. */
export async function withSuppressedModelSelectGuard<T>(fn: () => Promise<T>): Promise<T> {
	suppressModelSelectGuard = true
	return fn().finally(() => {
		suppressModelSelectGuard = false
	})
}

/** Per-session switch generation. A newer model_select in the same session
 *  supersedes older async recovery; refreshes from other producers (context
 *  events, compaction, other sessions) do not. */
const switchGenerations = new Map<string, number>()

/** Internal model mutations in flight, so an external switch waits for the
 *  model change it must supersede before activating its own target. */
const pendingMutations = new Map<string, Promise<void>>()

/** Model refs of internal setModel calls whose model_select event is still
 *  expected. Matching events are our own and must not start a new switch. */
const expectedInternalSwitches = new Map<string, string[]>()

function modelRef(model: Model<Api> | undefined): string | undefined {
	return model ? `${model.provider}/${model.id}` : undefined
}

function beginSwitch(sessionId: string): number {
	const generation = (switchGenerations.get(sessionId) ?? 0) + 1
	switchGenerations.set(sessionId, generation)
	return generation
}

/** Run an internal setModel, registering it so the model_select event it
 *  emits is ignored and any concurrent external switch waits for it. */
async function runInternalModelMutation<T>(sessionId: string, model: Model<Api>, fn: () => Promise<T>): Promise<T> {
	const ref = modelRef(model)
	const queue = expectedInternalSwitches.get(sessionId) ?? []
	if (ref) queue.push(ref)
	expectedInternalSwitches.set(sessionId, queue)
	let release!: () => void
	const mutation = new Promise<void>((resolve) => {
		release = resolve
	})
	const prior = pendingMutations.get(sessionId) ?? Promise.resolve()
	const chained = prior.then(
		() => mutation,
		() => mutation,
	)
	pendingMutations.set(sessionId, chained)
	try {
		return await fn()
	} finally {
		release()
		if (pendingMutations.get(sessionId) === chained) pendingMutations.delete(sessionId)
		const expected = expectedInternalSwitches.get(sessionId)
		const index = ref ? (expected?.indexOf(ref) ?? -1) : -1
		if (index !== -1) expected?.splice(index, 1)
		if (expected?.length === 0) expectedInternalSwitches.delete(sessionId)
	}
}

/** Resets module state between tests. */
export function __resetModelSwitchStateForTest(): void {
	suppressModelSelectGuard = false
	switchGenerations.clear()
	pendingMutations.clear()
	expectedInternalSwitches.clear()
}

/**
 * Extract tier from a model descriptor via MODEL_CAPABILITIES.
 * In tests, pass the capabilities map explicitly to avoid module-isolation issues.
 */
export function getModelTier(
	model: Model<Api> | undefined,
	capsMap: ReadonlyMap<string, unknown> = MODEL_CAPABILITIES,
): ModelTier | undefined {
	if (!model) return undefined
	const caps = capsMap.get(model.id)
	if (!caps || caps === "ignored") return undefined
	return (caps as { tier: ModelTier }).tier
}

type StartNewSessionWithModel = (
	sessionManager: ExtensionContext["sessionManager"],
	model: Model<Api>,
) => Promise<boolean>

export default function modelSwitchExtension(
	pi: ExtensionAPI,
	startNewSessionWithModel: StartNewSessionWithModel = startNewInteractiveSessionWithModel,
) {
	// Model switching is an interactive action: in --print runs the model is
	// pinned by the CLI and set_model is dead schema weight.
	if (!shouldSuppressInteractiveTools()) {
		pi.registerTool({
			name: "set_model",
			label: "Switch Model",
			description:
				'Change the active AI model to a different one. Provide the model in provider/id format, e.g. "kimchi-dev/kimi-k2.6". Uses pi.setModel() internally. Use list_models to get the available models.',
			parameters: Type.Object({
				model: Type.String({
					description:
						'Target model identifier in "provider/modelId" format (e.g. "kimchi-dev/kimi-k2.6", "anthropic/claude-sonnet-4-20250514").',
				}),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const sessionId = ctx.sessionManager.getSessionId()
				const { model } = params

				if (!splitModelRef(model)) {
					return {
						content: [
							{
								type: "text" as const,
								text: `Invalid model format: "${model}". Expected "provider/modelId".\n\nAvailable models:\n${availableModelRefs(ctx.modelRegistry).join("\n")}`,
							},
						],
						details: null,
					}
				}

				// The registry may be stale (the provider list changed since
				// session start) — retry once against fresh data. OAuth logins carry
				// no API key, so the refresh needs their credential wiring.
				let target = findModelByRef(ctx.modelRegistry, model)
				if (
					!target &&
					(await refreshModelConfigForLookup(
						resolve(getAgentConfigDir(), "models.json"),
						ctx.modelRegistry,
						sessionInstallOAuth(getAgentConfigDir()),
					))
				) {
					target = findModelByRef(ctx.modelRegistry, model)
				}
				if (!target) {
					return {
						content: [
							{
								type: "text" as const,
								text: `Model not found: ${model}\n\nAvailable models:\n${availableModelRefs(ctx.modelRegistry).join("\n")}`,
							},
						],
						details: null,
					}
				}

				// When switching TO Auto, resolve the effective (routed) concrete model so
				// the guards validate against the real window/modalities, not Auto's
				// conservative catalog floor. Keep pi.setModel(target) so Auto stays selected.
				const effectiveTarget = resolveEffectiveModel(target, sessionId) ?? target

				const usage = ctx.getContextUsage()
				const refreshed = await refreshLatestMessagesFromSession(ctx)
				if (refreshed.status !== "ok") {
					return {
						content: [
							{
								type: "text" as const,
								text: "Could not load the latest session context. Retry the model switch after the current session update finishes.",
							},
						],
						details: null,
					}
				}
				const tokens = resolveContextTokens(usage, refreshed.messages)
				if (tokens != null && !contextFitsModel(tokens, effectiveTarget.contextWindow)) {
					return {
						content: [
							{
								type: "text" as const,
								text: `Current context (${tokens} tokens) exceeds the target model "${model}" safe context limit (${getSafeContextWindow(effectiveTarget.contextWindow)} of ${effectiveTarget.contextWindow} tokens). Switch rejected to prevent data loss. Use /compact to reduce context size, then retry.`,
							},
						],
						details: null,
					}
				}

				// Vision compatibility guard
				if (!effectiveTarget.input.includes("image") && ctx.model?.input.includes("image")) {
					if (sessionHasImages()) {
						return {
							content: [
								{
									type: "text" as const,
									text: `Current conversation contains images but target model "${model}" does not support vision input. Run /strip-images to replace images with text descriptions, then retry.`,
								},
							],
							details: null,
						}
					}
				}

				const ok = await runInternalModelMutation(ctx.sessionManager.getSessionId(), target, () =>
					pi.setModel(target, { persist: true }),
				)
				if (!ok) {
					return {
						content: [
							{
								type: "text" as const,
								text: `Failed to switch to ${refFromModel(target)} — no API key available for this model's provider.`,
							},
						],
						details: null,
					}
				}

				return {
					content: [
						{
							type: "text" as const,
							text: `Switched to model ${refFromModel(target)} (${target.name})`,
						},
					],
					details: null,
				}
			},
		})
	}

	pi.on("model_select", async (event, ctx) => {
		if (suppressModelSelectGuard) return
		// Session recovery must restore the persisted model without prompting.
		if (event.source === "restore") return
		// Nothing to revert to.
		if (!event.previousModel) return

		const sessionId = ctx.sessionManager.getSessionId()
		const expectedInternal = expectedInternalSwitches.get(sessionId)
		if (expectedInternal?.length && expectedInternal[0] === modelRef(event.model)) {
			expectedInternal.shift()
			return
		}

		// An external switch supersedes any in-flight internal mutation. Wait
		// for it to land so this switch's model is the last one applied.
		const generation = beginSwitch(sessionId)
		const pendingMutation = pendingMutations.get(sessionId)
		if (pendingMutation) {
			await pendingMutation
			if (switchGenerations.get(sessionId) !== generation) return
			// Upstream activated this switch's model before emitting the event,
			// but the in-flight internal mutation we waited for may have
			// overwritten it. Re-assert our target before validating.
			if (!(await runInternalModelMutation(sessionId, event.model, () => pi.setModel(event.model)))) return
			if (switchGenerations.get(sessionId) !== generation) return
		}
		const stale = () => switchGenerations.get(sessionId) !== generation
		const previousModel = event.previousModel
		const effectiveTarget = resolveEffectiveModel(event.model, sessionId) ?? event.model
		let refreshed = await refreshLatestMessagesFromSession(ctx)
		let reverted = false

		const revertToPrevious = async (): Promise<boolean> => {
			if (reverted) return true
			if (stale()) return false
			reverted = await runInternalModelMutation(sessionId, previousModel, () => pi.setModel(previousModel))
			if (stale()) return false
			if (!reverted) {
				ctx.ui.notify(
					`Could not restore ${refFromModel(previousModel)}. ${refFromModel(event.model)} remains active; check the model configuration and retry.`,
					"error",
				)
			}
			return reverted
		}

		if (refreshed.status === "superseded" && !stale()) {
			// A non-switch refresh (context event, compaction, another session)
			// won the race. Re-read the newest context and validate against it.
			refreshed = await refreshLatestMessagesFromSession(ctx)
		}
		if (refreshed.status === "superseded") {
			// A newer switch in this session owns the outcome. If a non-switch
			// refresh is still racing, fall back to the conservative revert.
			if (stale()) return
			if (await revertToPrevious()) {
				ctx.ui.notify("Could not load the latest session context; the previous model remains active.", "error")
			}
			return
		}
		if (refreshed.status !== "ok") {
			if (await revertToPrevious()) {
				ctx.ui.notify("Could not load the latest session context; the previous model remains active.", "error")
			}
			return
		}

		const needsImageStrip = () =>
			sessionHasImages() && !effectiveTarget.input.includes("image") && previousModel.input.includes("image")

		const switchToValidatedTarget = async (): Promise<boolean> => {
			if (stale()) return false
			const ok = await runInternalModelMutation(sessionId, event.model, () => pi.setModel(event.model))
			if (stale()) return false
			if (!ok) ctx.ui.notify("Could not activate the requested model; the previous model remains active.", "error")
			return ok
		}

		const offerStripAndSwitch = async (): Promise<void> => {
			if (!(await revertToPrevious())) return
			if (!ctx.hasUI) {
				ctx.ui.notify(
					`Session contains images but ${event.model.id} does not support vision. Run /strip-images to unlock non-vision models, or use a vision-capable model.`,
					"error",
				)
				return
			}

			const stripAndSwitch = "Strip images and switch"
			const choice = await ctx.ui.select(`Session contains images but ${event.model.id} does not support vision`, [
				stripAndSwitch,
			])
			if (stale()) return
			if (choice !== stripAndSwitch) {
				ctx.ui.notify("Model switch cancelled; the previous model remains active.", "info")
				return
			}

			const result = await stripSessionImages(ctx)
			if (stale()) return
			if (result.status !== "stripped") {
				notifyStripSessionImagesResult(ctx, result)
				ctx.ui.notify("Model switch cancelled; the previous model remains active.", "info")
				return
			}
			if (!(await switchToValidatedTarget())) return
			ctx.ui.notify(
				`${formatStrippedImagesOutcome(result)} and switched to ${refFromModel(event.model)}.`,
				result.processedCount === 0 ? "warning" : "info",
			)
		}

		const usage = ctx.getContextUsage?.()
		const tokens = resolveContextTokens(usage, refreshed.messages)
		if (tokens != null && !contextFitsModel(tokens, effectiveTarget.contextWindow)) {
			if (!(await revertToPrevious())) return
			const limit = getSafeContextWindow(effectiveTarget.contextWindow)
			const excess = tokens - limit
			if (!ctx.hasUI) {
				ctx.ui.notify(
					`Current context (${tokens.toLocaleString()} tokens) exceeds the ${event.model.id} safe context limit (${limit.toLocaleString()} of ${effectiveTarget.contextWindow.toLocaleString()} tokens) by ${excess.toLocaleString()} tokens. Start a new session or compact before switching.`,
					"error",
				)
				return
			}

			const compactAndSwitch = needsImageStrip()
				? "Compact conversation and continue"
				: "Compact conversation and switch"
			const startNewSession = "Start a new session"
			const choice = await ctx.ui.select(
				`Context is ${excess.toLocaleString()} tokens over ${event.model.id}'s safe limit (${tokens.toLocaleString()} current vs ${limit.toLocaleString()} safe)`,
				ctx.mode === "tui" ? [compactAndSwitch, startNewSession] : [compactAndSwitch],
			)
			if (stale()) return

			if (choice === compactAndSwitch) {
				try {
					await new Promise<void>((resolve, reject) => {
						ctx.compact({ force: true, onComplete: () => resolve(), onError: reject })
					})
					if (stale()) return
				} catch (error) {
					console.error("[model-switch] compaction before model switch failed:", error)
					ctx.ui.notify("Compaction failed; the previous model remains active.", "error")
					return
				}

				const postCompaction = await refreshLatestMessagesFromSession(ctx, { preserveStripped: true })
				if (stale()) return
				if (postCompaction.status !== "ok") {
					ctx.ui.notify("Could not load the compacted context; the previous model remains active.", "error")
					return
				}
				const compactedTokens = resolveContextTokens(ctx.getContextUsage?.(), postCompaction.messages)
				if (compactedTokens != null && !contextFitsModel(compactedTokens, effectiveTarget.contextWindow)) {
					ctx.ui.notify(
						"Compaction did not reduce context enough for this model; the previous model remains active.",
						"error",
					)
					return
				}
				if (needsImageStrip()) {
					await offerStripAndSwitch()
				} else if (await switchToValidatedTarget()) {
					ctx.ui.notify(`Compacted context and switched to ${refFromModel(event.model)}.`, "info")
				}
				return
			}

			if (choice === startNewSession) {
				if (stale()) return
				if (!(await startNewSessionWithModel(ctx.sessionManager, event.model))) {
					ctx.ui.notify("Could not start a new session; the previous model remains active.", "error")
				}
				return
			}

			ctx.ui.notify("Model switch cancelled.", "info")
			return
		}

		if (needsImageStrip()) {
			await offerStripAndSwitch()
		}
	})
}
