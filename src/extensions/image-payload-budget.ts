/**
 * Bounds the final provider request by replacing the oldest embedded images
 * when cumulative base64 history would exceed the gateway's body-size limit.
 * Runs on the provider payload so it covers compaction side calls and both
 * interactive and ACP sessions without changing saved history.
 */
import { createHash } from "node:crypto"
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent"
import { isStaleCtxError } from "./stale-ctx.js"
import { base64OfImageBlock } from "./undecodable-image-sanitizer.js"

/** One MiB below the direct Kimchi gateway's 25 MiB nginx request limit. */
export const DEFAULT_MAX_PROVIDER_PAYLOAD_BYTES = 24 * 1024 * 1024
export const DEFAULT_TARGET_PROVIDER_PAYLOAD_BYTES = 16 * 1024 * 1024
export const IMAGE_PAYLOAD_REMOVED_NOTE = "[image omitted: retained image history exceeded the request size limit]"

export type ImagePayloadBudgetState = {
	evictedImageKeys: Set<string>
	historyImageKeys?: readonly string[]
	lastEvictedImageKeys?: Set<string>
}

const imagePayloadBudgetStates = new WeakMap<object, ImagePayloadBudgetState>()

function hasPrefix(values: readonly string[], prefix: readonly string[]): boolean {
	return prefix.every((value, index) => values[index] === value)
}

type ImageReplacementKind = "input_text" | "google-text" | "text"

type ImageLocation = {
	parent: Record<string, unknown> | unknown[]
	key: string | number
	block: Record<string, unknown>
	replacementKind: ImageReplacementKind
	base64: string
	functionResponse?: Record<string, unknown>
}

function inspectImageBlock(block: Record<string, unknown>): Pick<ImageLocation, "replacementKind" | "base64"> | null {
	if (block.type === "input_image" && typeof block.image_url === "string" && block.image_url.startsWith("data:")) {
		return { replacementKind: "input_text", base64: block.image_url.slice(block.image_url.indexOf(",") + 1) }
	}
	if (block.inlineData && typeof block.inlineData === "object") {
		const data = (block.inlineData as Record<string, unknown>).data
		if (typeof data === "string") return { replacementKind: "google-text", base64: data }
	}
	if (block.type === "image_url" && typeof block.imageUrl === "string" && block.imageUrl.startsWith("data:")) {
		return { replacementKind: "text", base64: block.imageUrl.slice(block.imageUrl.indexOf(",") + 1) }
	}
	const base64 = base64OfImageBlock(block)
	return base64 === null ? null : { replacementKind: "text", base64 }
}

function collectImageLocations(
	value: unknown,
	parent: Record<string, unknown> | unknown[],
	key: string | number,
	out: ImageLocation[],
	functionResponse?: Record<string, unknown>,
): void {
	if (!value || typeof value !== "object") return
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			collectImageLocations(value[index], value, index, out, functionResponse)
		}
		return
	}
	const block = value as Record<string, unknown>
	const containingFunctionResponse =
		block.functionResponse && typeof block.functionResponse === "object"
			? (block.functionResponse as Record<string, unknown>)
			: functionResponse
	const image = inspectImageBlock(block)
	if (image) {
		out.push({ parent, key, block, ...image, functionResponse: containingFunctionResponse })
		return
	}
	for (const [childKey, child] of Object.entries(block)) {
		collectImageLocations(child, block, childKey, out, containingFunctionResponse)
	}
}

function removedNoteFor(image: ImageLocation): string {
	const sourcePath =
		typeof image.block.sourcePath === "string"
			? image.block.sourcePath
			: typeof image.block.source_path === "string"
				? image.block.source_path
				: undefined
	const normalized = sourcePath?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}[\]]/gu, " ").trim()
	if (!normalized) return IMAGE_PAYLOAD_REMOVED_NOTE
	const displayPath = normalized.length > 512 ? `${normalized.slice(0, 509)}...` : normalized
	return `${IMAGE_PAYLOAD_REMOVED_NOTE.slice(0, -1)}; re-read source: ${displayPath}]`
}

function replacementFor(image: ImageLocation): Record<string, string> {
	const note = removedNoteFor(image)
	if (image.replacementKind === "google-text") return { text: note }
	return { type: image.replacementKind, text: note }
}

function replace(location: ImageLocation, replacement: Record<string, string>): void {
	if (Array.isArray(location.parent)) location.parent[Number(location.key)] = replacement
	else location.parent[String(location.key)] = replacement
}

function omitFunctionResponseImage(image: ImageLocation): boolean {
	const functionResponse = image.functionResponse
	if (!functionResponse || !Array.isArray(image.parent)) return false
	const index = image.parent.indexOf(image.block)
	if (index === -1) return false
	// Gemini FunctionResponsePart has no text variant. Preserve the omission in
	// the surrounding tool result and remove the now-unrepresentable media part.
	const response =
		functionResponse.response && typeof functionResponse.response === "object"
			? (functionResponse.response as Record<string, unknown>)
			: {}
	const key = typeof response.error === "string" ? "error" : "output"
	const previousText = typeof response[key] === "string" ? response[key] : ""
	const note = removedNoteFor(image)
	response[key] = previousText ? `${previousText}\n${note}` : note
	functionResponse.response = response
	image.parent.splice(index, 1)
	return true
}

/** Returns the number of image blocks omitted from this provider payload. */
export function trimImagePayloadToBudget(
	payload: unknown,
	maxBytes = DEFAULT_MAX_PROVIDER_PAYLOAD_BYTES,
	targetBytes = Math.min(DEFAULT_TARGET_PROVIDER_PAYLOAD_BYTES, maxBytes),
	state: ImagePayloadBudgetState = { evictedImageKeys: new Set() },
): number {
	const newEvictions = new Set<string>()
	state.lastEvictedImageKeys = newEvictions
	if (!payload || typeof payload !== "object") return 0
	const locations: ImageLocation[] = []
	collectImageLocations(payload, [], 0, locations)
	if (locations.length === 0) return 0

	let bytes = Buffer.byteLength(JSON.stringify(payload))
	if (bytes <= maxBytes) return 0

	const occurrences = new Map<string, number>()
	const images = locations.map((image) => {
		const digest = createHash("sha256").update(image.base64).digest("hex")
		const occurrence = occurrences.get(digest) ?? 0
		occurrences.set(digest, occurrence + 1)
		return { image, evictionKey: `${digest}:${occurrence}` }
	})
	const currentHistoryKeys = images.map((image) => image.evictionKey)
	const previousHistoryKeys = state.historyImageKeys
	const appendOnly = previousHistoryKeys === undefined || hasPrefix(currentHistoryKeys, previousHistoryKeys)
	if (!appendOnly) state.evictedImageKeys.clear()

	let removed = 0
	const omit = (entry: (typeof images)[number]) => {
		const { image, evictionKey } = entry
		if (image.functionResponse && omitFunctionResponseImage(image)) {
			// Deleting a part also removes its separator and changes response text.
			bytes = Buffer.byteLength(JSON.stringify(payload))
		} else {
			const replacement = replacementFor(image)
			bytes -= Buffer.byteLength(JSON.stringify(image.block)) - Buffer.byteLength(JSON.stringify(replacement))
			replace(image, replacement)
		}
		if (!state.evictedImageKeys.has(evictionKey)) newEvictions.add(evictionKey)
		state.evictedImageKeys.add(evictionKey)
		removed++
	}

	const newest = images.at(-1)
	if (appendOnly) {
		for (const image of images) {
			if (image !== newest && state.evictedImageKeys.has(image.evictionKey)) omit(image)
		}
	}
	if (bytes <= maxBytes) {
		state.historyImageKeys = currentHistoryKeys
		return removed
	}

	for (const image of images) {
		if (image === newest || state.evictedImageKeys.has(image.evictionKey)) continue
		omit(image)
		if (bytes <= targetBytes) break
	}
	if (newest && bytes > maxBytes) omit(newest)
	state.historyImageKeys = currentHistoryKeys
	return removed
}

const imagePayloadBudgetExtension: ExtensionFactory = (pi: ExtensionAPI) => {
	pi.on("before_provider_request", (event: unknown, ctx: ExtensionContext) => {
		const payload = (event as Record<string, unknown> | null)?.payload
		let state: ImagePayloadBudgetState | undefined
		try {
			state = imagePayloadBudgetStates.get(ctx.sessionManager)
			if (!state) {
				state = { evictedImageKeys: new Set() }
				imagePayloadBudgetStates.set(ctx.sessionManager, state)
			}
		} catch (error) {
			if (!isStaleCtxError(error)) throw error
			console.debug("[image-payload-budget] session context is stale; trimming without replay state")
		}
		const removed = trimImagePayloadToBudget(payload, DEFAULT_MAX_PROVIDER_PAYLOAD_BYTES, undefined, state)
		if (removed === 0) return
		const evicted = state?.lastEvictedImageKeys?.size ?? removed
		console.debug(
			`[image-payload-budget] reapplied ${removed - evicted} previous omission(s), evicted ${evicted} image block(s)`,
		)
		return payload
	})
}

export default imagePayloadBudgetExtension
