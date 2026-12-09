import type { AssistantMessage, ThinkingContent } from "@earendil-works/pi-ai"
import { AssistantMessageComponent as _AssistantMessageComponent } from "@earendil-works/pi-coding-agent"
import type { Component, MarkdownTheme } from "@earendil-works/pi-tui"
import { Markdown, Spacer, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { formatThinkingTime } from "../format.js"
import { isRefusalNotice } from "../refused-turns.js"
import { type MessagePartKind, tagMessagePart, tagThinkingPart } from "../work-collapse/message-parts.js"
import { isQuietWorkActive } from "../work-collapse/quiet-work.js"
import { deriveThinkingStepsForMessage } from "./parse.js"
import { ThinkingStepsComponent, tailRawLinesFromBlocks } from "./render.js"
import {
	decrementPatchRefCount,
	getActiveThinkingState,
	getLastThinkingDuration,
	getPatchCleanup,
	getThinkingDuration,
	getThinkingSpan,
	getThinkingStepsMode,
	incrementPatchRefCount,
	resolveThinkingMessageScope,
	setPatchCleanup,
} from "./state.js"
import type { ThinkingSourceBlock, ThinkingThemeLike } from "./types.js"

export const PI_CODING_AGENT_INTERNAL_MODULES = {
	assistantMessageComponent: "dist/modes/interactive/components/assistant-message.js",
	theme: "dist/modes/interactive/theme/theme.js",
} as const

interface AssistantMessageComponentPrototype {
	updateContent(message: AssistantMessage, isStreaming?: boolean): void
	setHideThinkingBlock(hide: boolean): void
	setHiddenThinkingLabel(label: string): void
	contentContainer: {
		clear(): void
		addChild(component: unknown): void
	}
	lastMessage?: AssistantMessage
	hideThinkingBlock: boolean
	markdownTheme: unknown
	hiddenThinkingLabel: string
	// Constructor-bound upstream class fields the patched renderer must
	// honor too — otherwise the patched paint path drops every extension
	// markdown transformer (upstream mode/interactive/components/markdown-
	// transform.js semantics) for assistant text blocks.
	markdownTransformers?: Array<
		(
			markdown: string,
			context: { messageType: string; isStreaming: boolean; availableWidth: number },
		) => string | undefined
	>
	isStreaming?: boolean
}

export function assertPatchableAssistantMessageComponent(value: unknown): {
	prototype: AssistantMessageComponentPrototype
} {
	if (!value || (typeof value !== "function" && typeof value !== "object")) {
		throw new Error("Thinking Steps patch failed: AssistantMessageComponent export is missing or invalid.")
	}

	const prototype = (value as { prototype?: unknown }).prototype
	if (!prototype || typeof prototype !== "object") {
		throw new Error("Thinking Steps patch failed: AssistantMessageComponent.prototype is missing.")
	}

	const candidate = prototype as Record<string, unknown>
	const missingMethods = ["updateContent", "setHideThinkingBlock", "setHiddenThinkingLabel"].filter(
		(name) => typeof candidate[name] !== "function",
	)
	if (missingMethods.length > 0) {
		throw new Error(
			`Thinking Steps patch failed: AssistantMessageComponent prototype is incompatible (missing ${missingMethods.join(", ")}).`,
		)
	}

	return value as { prototype: AssistantMessageComponentPrototype }
}

function hasPatchableContentContainer(value: AssistantMessageComponentPrototype): boolean {
	return Boolean(
		value.contentContainer &&
			typeof value.contentContainer.clear === "function" &&
			typeof value.contentContainer.addChild === "function",
	)
}

const LIVE_PREVIEW_LINES = 5

function formatThoughtFor(durationMs: number): string {
	return durationMs < 1000 ? "Thought for <1s" : `Thought for ${Math.round(durationMs / 1000)}s`
}

/** Without quiet work only the newest thinking message shows its duration. */
function classicThinkingLabel(messageTimestamp: number, hiddenLabel: string): string {
	const last = getLastThinkingDuration()
	return last !== undefined && last.messageTimestamp === messageTimestamp
		? formatThoughtFor(last.durationMs)
		: hiddenLabel
}

/**
 * Quiet work: the label is often the only sign a tool-less turn thought, so it
 * must never read like live work ("Thinking...") after an abort or a resume.
 */
function quietThinkingLabel(durationMs: number | undefined): string {
	return durationMs === undefined ? "Thought" : `Thought for ${formatThinkingTime(durationMs)}`
}

class LiveThinkingPreview implements Component {
	// The working animation requests a render every 40-200ms while a request is
	// in flight, so
	// the preview body must never process the full accumulated thinking text
	// per frame — that freezes the terminal on large messages. The body only
	// depends on (blocks, width, theme styling); blocks are an immutable
	// snapshot per component instance, so cache the body and recompute the
	// pulse header only. The style key catches a theme switch mid-stall, when
	// no new chunk arrives to replace this instance.
	private cachedBodyWidth?: number
	private cachedBodyStyleKey?: string
	private cachedBody?: string[]

	constructor(
		private readonly theme: ThinkingThemeLike,
		private readonly blocks: ThinkingSourceBlock[],
		private readonly messageTimestamp: number,
		private readonly scopeKey: string,
	) {}

	render(width: number): string[] {
		const innerWidth = Math.max(1, width - 1)
		const nowMs = Date.now()
		// Re-check the active state on every paint. If the run died without a
		// final message_update (a loop-level exception mid-thinking orphans the
		// streaming message; handleRunFailure emits events for a NEW failure
		// message and agent_end only clears the state), no updateContent ever
		// swaps this preview for the settled view — without this check it would
		// keep animating "Thinking •" forever and look like a hung turn.
		const active = getActiveThinkingState(this.messageTimestamp, this.scopeKey).active
		const pulseFrames = [
			this.theme.fg("dim", "·"),
			this.theme.fg("muted", "•"),
			this.theme.fg("accent", "•"),
			this.theme.fg("muted", "•"),
		]
		const pulse = active ? (pulseFrames[Math.floor(nowMs / 180) % pulseFrames.length] ?? pulseFrames[0]) : ""
		const header = ` ${truncateToWidth(
			`${this.theme.fg("muted", "▍")} ${this.theme.fg("dim", "Thinking")}${pulse ? ` ${pulse}` : ""}`,
			innerWidth,
			"",
		)}`

		const styleKey = `${this.theme.fg("dim", "x")}\u0000${this.theme.fg("muted", "x")}`
		if (this.cachedBodyWidth !== width || this.cachedBodyStyleKey !== styleKey || !this.cachedBody) {
			this.cachedBody = this.renderBody(innerWidth)
			this.cachedBodyWidth = width
			this.cachedBodyStyleKey = styleKey
		}
		return [header, ...this.cachedBody]
	}

	private renderBody(innerWidth: number): string[] {
		const prefix = `${this.theme.fg("muted", "▍")} `
		const bodyInnerWidth = Math.max(1, innerWidth - 2)
		const separator = ` ${truncateToWidth(prefix, innerWidth, "")}`
		const textTail = tailRawLinesFromBlocks(this.blocks, LIVE_PREVIEW_LINES)
		if (!textTail) return [separator]
		const allLines: string[] = []
		for (const rawLine of textTail.replace(/\t/g, "    ").split("\n")) {
			if (rawLine.trim().length === 0) {
				allLines.push(` ${truncateToWidth(prefix, innerWidth, "")}`)
				continue
			}
			for (const wrapped of wrapTextWithAnsi(this.theme.fg("dim", rawLine), bodyInnerWidth)) {
				allLines.push(` ${truncateToWidth(`${prefix}${wrapped}`, innerWidth, "")}`)
			}
		}
		return [separator, ...allLines.slice(-LIVE_PREVIEW_LINES)]
	}

	invalidate(): void {
		this.cachedBodyWidth = undefined
		this.cachedBodyStyleKey = undefined
		this.cachedBody = undefined
	}
}

function hasVisibleThinking(content: ThinkingContent): boolean {
	return content.redacted === true || content.thinking.trim().length > 0
}

function collectThinkingBlocks(message: AssistantMessage): ThinkingSourceBlock[] {
	const blocks: ThinkingSourceBlock[] = []
	message.content.forEach((content, index) => {
		if (content.type !== "thinking") return
		if (!hasVisibleThinking(content)) return
		blocks.push({
			contentIndex: index,
			text: content.thinking,
			redacted: content.redacted,
		})
	})
	return blocks
}

function hasVisibleTextContent(message: AssistantMessage): boolean {
	return message.content.some((content) => content.type === "text" && content.text.trim().length > 0)
}

function installPatch(theme: ThinkingThemeLike): () => void {
	const AssistantMessageComponent = assertPatchableAssistantMessageComponent(_AssistantMessageComponent)
	const prototype = AssistantMessageComponent.prototype
	const originalUpdateContent = prototype.updateContent
	const originalSetHideThinkingBlock = prototype.setHideThinkingBlock
	const originalSetHiddenThinkingLabel = prototype.setHiddenThinkingLabel

	const normalizeHiddenThinkingLabel = (label: string): string => label.replace(/\u2060+$/gu, "")

	const restoreOriginalMethods = (): void => {
		if (prototype.updateContent !== originalUpdateContent) {
			prototype.updateContent = originalUpdateContent
		}
		if (prototype.setHideThinkingBlock !== originalSetHideThinkingBlock) {
			prototype.setHideThinkingBlock = originalSetHideThinkingBlock
		}
		if (prototype.setHiddenThinkingLabel !== originalSetHiddenThinkingLabel) {
			prototype.setHiddenThinkingLabel = originalSetHiddenThinkingLabel
		}
	}

	const withOriginalInstanceMethods = <T>(instance: AssistantMessageComponentPrototype, callback: () => T): T => {
		const ownUpdateContent = Object.hasOwn(instance, "updateContent")
		const ownSetHideThinkingBlock = Object.hasOwn(instance, "setHideThinkingBlock")
		const ownSetHiddenThinkingLabel = Object.hasOwn(instance, "setHiddenThinkingLabel")
		const previousUpdateContent = instance.updateContent
		const previousSetHideThinkingBlock = instance.setHideThinkingBlock
		const previousSetHiddenThinkingLabel = instance.setHiddenThinkingLabel

		instance.updateContent = originalUpdateContent
		instance.setHideThinkingBlock = originalSetHideThinkingBlock
		instance.setHiddenThinkingLabel = originalSetHiddenThinkingLabel

		try {
			return callback()
		} finally {
			if (ownUpdateContent) {
				instance.updateContent = previousUpdateContent
			} else {
				Reflect.deleteProperty(instance as unknown as Record<string, unknown>, "updateContent")
			}

			if (ownSetHideThinkingBlock) {
				instance.setHideThinkingBlock = previousSetHideThinkingBlock
			} else {
				Reflect.deleteProperty(instance as unknown as Record<string, unknown>, "setHideThinkingBlock")
			}

			if (ownSetHiddenThinkingLabel) {
				instance.setHiddenThinkingLabel = previousSetHiddenThinkingLabel
			} else {
				Reflect.deleteProperty(instance as unknown as Record<string, unknown>, "setHiddenThinkingLabel")
			}
		}
	}

	const reportFallback = (stage: string, error: unknown): void => {
		console.warn(`Thinking Steps patch warning: falling back to Pi renderer during ${stage}.`, error)
	}

	const fallbackErrorMessage =
		"Thinking Steps patch failed: Pi internals are incompatible and fallback rendering also failed."

	const fallbackToOriginalUpdateContent = (
		instance: AssistantMessageComponentPrototype,
		message: AssistantMessage,
		stage: string,
		originalError?: unknown,
	): void => {
		try {
			withOriginalInstanceMethods(instance, () => {
				originalUpdateContent.call(instance, message)
			})
		} catch (fallbackError) {
			throw new Error(fallbackErrorMessage, {
				cause: originalError ? { patchError: originalError, fallbackError } : fallbackError,
			})
		}

		if (originalError) {
			reportFallback(stage, originalError)
		}
	}

	const fallbackToOriginalSetHideThinkingBlock = (
		instance: AssistantMessageComponentPrototype,
		hide: boolean,
		originalError?: unknown,
	): void => {
		try {
			withOriginalInstanceMethods(instance, () => {
				originalSetHideThinkingBlock.call(instance, hide)
			})
		} catch (fallbackError) {
			throw new Error(fallbackErrorMessage, {
				cause: originalError ? { patchError: originalError, fallbackError } : fallbackError,
			})
		}

		if (originalError) {
			reportFallback("setHideThinkingBlock", originalError)
		}
	}

	const fallbackToOriginalSetHiddenThinkingLabel = (
		instance: AssistantMessageComponentPrototype,
		label: string,
		originalError?: unknown,
	): void => {
		const normalizedLabel = normalizeHiddenThinkingLabel(label)
		try {
			withOriginalInstanceMethods(instance, () => {
				originalSetHiddenThinkingLabel.call(instance, normalizedLabel)
			})
		} catch (fallbackError) {
			throw new Error(fallbackErrorMessage, {
				cause: originalError ? { patchError: originalError, fallbackError } : fallbackError,
			})
		}

		if (originalError) {
			reportFallback("setHiddenThinkingLabel", originalError)
		}
	}

	const patchedUpdateContent = function patchedUpdateContent(
		this: AssistantMessageComponentPrototype,
		message: AssistantMessage,
		isStreaming?: boolean,
	): void {
		this.lastMessage = message
		// Mirror upstream's `updateContent(message, isStreaming =
		// this.isStreaming)`: an explicit second argument updates the field
		// (markdown transformers receive it as context.isStreaming).
		if (isStreaming !== undefined) this.isStreaming = isStreaming
		// A refused turn has its own renderer, the refused-turns carve-out in the
		// method this patch wrapped (installed from cli.ts before any session
		// starts); rendering its notice as markdown here would hide that.
		if (!hasPatchableContentContainer(this) || isRefusalNotice(message)) {
			fallbackToOriginalUpdateContent(this, message, "updateContent")
			return
		}

		try {
			this.contentContainer.clear()

			const thinkingBlocks = collectThinkingBlocks(message)
			const thinkingScopeKey = resolveThinkingMessageScope(message)
			// "none" view mode: render nothing for thinking — no live preview while
			// active, no collapsed marker once settled. Display-only: the session
			// transcript and exports keep the thinking blocks.
			const thinkingSuppressed = getThinkingStepsMode(thinkingScopeKey) === "none"
			const thinkingActive =
				thinkingBlocks.length > 0 && getActiveThinkingState(message.timestamp, thinkingScopeKey).active
			// Quiet work draws nothing while thinking streams; the status line says
			// "Thinking" instead. Users who show thinking keep the live preview.
			const thinkingQuietNow = thinkingActive && this.hideThinkingBlock && isQuietWorkActive()
			const thinkingDrawn = thinkingBlocks.length > 0 && !thinkingSuppressed && !thinkingQuietNow
			const hasVisibleContent = hasVisibleTextContent(message) || thinkingDrawn
			// Tagged so work folding can hide thinking without hiding the text.
			const addPart = (child: Component, kind: MessagePartKind) =>
				this.contentContainer.addChild(tagMessagePart(child, kind))
			if (hasVisibleContent) {
				addPart(new Spacer(1), "spacer")
			}

			let renderedThinking = false
			const hasVisibleTextAfterThinking = (() => {
				const firstThinkingIndex = thinkingBlocks[0]?.contentIndex
				if (firstThinkingIndex === undefined) return false
				return message.content
					.slice(firstThinkingIndex + 1)
					.some((content) => content.type === "text" && content.text.trim().length > 0)
			})()

			// Forward extension markdown transformers to assistant text blocks,
			// mirroring upstream's createMarkdownTransform ("assistant"):
			// sequential application, string result wins, a throwing or
			// non-string-returning transformer leaves the current markdown.
			const applyMarkdownTransformers = (markdown: string, availableWidth: number): string => {
				let transformed = markdown
				for (const transformer of this.markdownTransformers ?? []) {
					try {
						const result = transformer(transformed, {
							messageType: "assistant",
							isStreaming: this.isStreaming ?? false,
							availableWidth,
						})
						if (typeof result === "string") transformed = result
					} catch {
						// Keep the current Markdown and continue with the next transformer.
					}
				}
				return transformed
			}

			for (const content of message.content) {
				if (content.type === "text" && content.text.trim()) {
					addPart(
						new Markdown(
							content.text.trim(),
							1,
							0,
							this.markdownTheme as MarkdownTheme,
							undefined,
							// Only opt into the transform path when a transformer is
							// actually registered — with an empty chain the option
							// adds per-paint overhead on every assistant block for
							// nothing (upstream keeps its own transform, but the
							// patched renderer must not pay for absent extensions).
							this.markdownTransformers && this.markdownTransformers.length > 0
								? { transform: applyMarkdownTransformers }
								: undefined,
						),
						"text",
					)
					continue
				}

				if (content.type === "thinking" && thinkingBlocks.length > 0 && !renderedThinking) {
					renderedThinking = true
					if (thinkingDrawn) {
						const collapsed = !thinkingActive && this.hideThinkingBlock
						if (thinkingActive) {
							// While thinking streams, every message_update rebuilds the
							// message content. Constructing ThinkingStepsComponent here
							// re-derives every step from the full accumulated text on
							// every update, which saturates the main thread on large
							// thinking blocks (measured: multi-second input freezes).
							// Render the cached tail-only preview until the message
							// settles, then build the full view once.
							this.contentContainer.addChild(
								tagThinkingPart(new LiveThinkingPreview(theme, thinkingBlocks, message.timestamp, thinkingScopeKey), {
									collapsed: false,
									label: false,
								}),
							)
						} else if (this.hideThinkingBlock) {
							const span = getThinkingSpan(message.timestamp)
							const rawLabel = isQuietWorkActive()
								? quietThinkingLabel(getThinkingDuration(message.timestamp))
								: classicThinkingLabel(message.timestamp, this.hiddenThinkingLabel)
							const styledLabel = theme.bold ? theme.bold(rawLabel) : rawLabel
							this.contentContainer.addChild(
								tagThinkingPart(new Text(` ${theme.fg("muted", "▍")} ${theme.fg("dim", styledLabel)}`, 0, 0), {
									collapsed: true,
									label: true,
									startedAt: span?.startedAt,
									endedAt: span?.endedAt,
								}),
							)
						} else {
							this.contentContainer.addChild(
								tagThinkingPart(
									new ThinkingStepsComponent(
										theme,
										message.timestamp,
										thinkingBlocks,
										thinkingScopeKey,
										this,
										deriveThinkingStepsForMessage(message, thinkingBlocks),
									),
									{ collapsed: false, label: false },
								),
							)
						}
						// The gap belongs to the thinking, so it hides with it.
						if (hasVisibleTextAfterThinking) {
							this.contentContainer.addChild(tagThinkingPart(new Spacer(1), { collapsed, label: false }))
						}
					}
				}
			}

			const hasToolCalls = message.content.some((content) => content.type === "toolCall")
			if (!hasToolCalls) {
				if (message.stopReason === "aborted") {
					const abortMessage =
						message.errorMessage && message.errorMessage !== "Request was aborted"
							? message.errorMessage
							: "Operation aborted"
					addPart(new Spacer(1), "status")
					addPart(new Text(theme.fg("error", abortMessage), 1, 0), "status")
				} else if (message.stopReason === "error") {
					const errorMessage = message.errorMessage || "Unknown error"
					addPart(new Spacer(1), "status")
					addPart(new Text(theme.fg("error", `Error: ${errorMessage}`), 1, 0), "status")
				}
			}
		} catch (error) {
			fallbackToOriginalUpdateContent(this, message, "updateContent", error)
		}
	}

	const patchedSetHideThinkingBlock = function patchedSetHideThinkingBlock(
		this: AssistantMessageComponentPrototype,
		hide: boolean,
	): void {
		if (!hasPatchableContentContainer(this)) {
			fallbackToOriginalSetHideThinkingBlock(this, hide)
			return
		}

		this.hideThinkingBlock = hide
		if (!this.lastMessage) return
		try {
			this.updateContent(this.lastMessage)
		} catch (error) {
			fallbackToOriginalSetHideThinkingBlock(this, hide, error)
		}
	}

	const patchedSetHiddenThinkingLabel = function patchedSetHiddenThinkingLabel(
		this: AssistantMessageComponentPrototype,
		label: string,
	): void {
		const normalizedLabel = normalizeHiddenThinkingLabel(label)
		if (!hasPatchableContentContainer(this)) {
			fallbackToOriginalSetHiddenThinkingLabel(this, normalizedLabel)
			return
		}

		this.hiddenThinkingLabel = normalizedLabel
		if (!this.lastMessage) return
		try {
			this.updateContent(this.lastMessage)
		} catch (error) {
			fallbackToOriginalSetHiddenThinkingLabel(this, normalizedLabel, error)
		}
	}

	try {
		prototype.updateContent = patchedUpdateContent
		prototype.setHideThinkingBlock = patchedSetHideThinkingBlock
		prototype.setHiddenThinkingLabel = patchedSetHiddenThinkingLabel
	} catch (error) {
		try {
			restoreOriginalMethods()
		} catch (rollbackError) {
			throw new Error(
				"Thinking Steps patch failed: AssistantMessageComponent prototype patching failed and rollback was incomplete.",
				{
					cause: { installError: error, rollbackError },
				},
			)
		}

		throw new Error(
			"Thinking Steps patch failed: AssistantMessageComponent prototype is incompatible with thinking-steps patching.",
			{ cause: error },
		)
	}

	return () => {
		restoreOriginalMethods()
	}
}

export async function retainThinkingStepsPatch(theme: ThinkingThemeLike): Promise<() => Promise<void>> {
	incrementPatchRefCount()
	let cleanup = getPatchCleanup()
	if (!cleanup) {
		try {
			cleanup = installPatch(theme)
			setPatchCleanup(cleanup)
		} catch (error) {
			decrementPatchRefCount()
			throw error
		}
	}

	let released = false
	return async () => {
		if (released) return

		const refCount = decrementPatchRefCount()
		if (refCount > 0) {
			released = true
			return
		}

		const currentCleanup = getPatchCleanup()
		if (!currentCleanup) {
			released = true
			return
		}

		if (getPatchCleanup() === currentCleanup) {
			setPatchCleanup(undefined)
		}

		try {
			await currentCleanup()
			released = true
		} catch (error) {
			incrementPatchRefCount()
			if (!getPatchCleanup()) {
				setPatchCleanup(currentCleanup)
			}
			throw error
		}
	}
}
