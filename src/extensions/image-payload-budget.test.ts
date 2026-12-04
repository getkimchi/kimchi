import type { Message, Model } from "@earendil-works/pi-ai"
import { convertMessages } from "@earendil-works/pi-ai/api/google-shared"
import { stream } from "@earendil-works/pi-ai/api/openai-responses"
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript"
import { describe, expect, it, vi } from "vitest"
import { createContext, createLiveContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import imagePayloadBudgetExtension, {
	DEFAULT_MAX_PROVIDER_PAYLOAD_BYTES,
	IMAGE_PAYLOAD_REMOVED_NOTE,
	type ImagePayloadBudgetState,
	trimImagePayloadToBudget,
} from "./image-payload-budget.js"

const cryptoCalls = vi.hoisted(() => ({ hashes: 0 }))
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>()
	return {
		...actual,
		createHash: (...args: Parameters<typeof actual.createHash>) => {
			cryptoCalls.hashes++
			return actual.createHash(...args)
		},
	}
})

function bodyBytes(payload: unknown): number {
	return Buffer.byteLength(JSON.stringify(payload))
}

function dataUrl(decodedBytes: number): string {
	return `data:image/png;base64,${Buffer.alloc(decodedBytes, 1).toString("base64")}`
}

function responsesPayload(decodedImageBytes: number[]) {
	return {
		model: "kimi-k2.7",
		stream: true,
		input: decodedImageBytes.map((bytes, index) => ({
			role: "user",
			content: [
				{ type: "input_text", text: `slide ${index}` },
				{ type: "input_image", detail: "auto", image_url: dataUrl(bytes) },
			],
		})),
	}
}

function evictionState(): ImagePayloadBudgetState {
	return { evictedImageKeys: new Set() }
}

describe("trimImagePayloadToBudget", () => {
	it("evicts an oldest-first batch to the target while preserving the newest image", () => {
		const payload = responsesPayload([2048, 2048, 2048, 2048])
		const originalBytes = bodyBytes(payload)
		const maxBytes = originalBytes - 2000
		const targetBytes = maxBytes - 3000

		const removed = trimImagePayloadToBudget(payload, maxBytes, targetBytes)

		expect(originalBytes).toBeGreaterThan(maxBytes)
		expect(removed).toBe(2)
		expect(bodyBytes(payload)).toBeLessThanOrEqual(targetBytes)
		for (const message of payload.input.slice(0, 2)) {
			expect(message.content[1]).toEqual({ type: "input_text", text: IMAGE_PAYLOAD_REMOVED_NOTE })
		}
		for (const message of payload.input.slice(2)) {
			expect(message.content[0]).toEqual({ type: "input_text", text: expect.stringMatching(/^slide /) })
			expect(message.content[1].type).toBe("input_image")
		}
		expect(payload.input.at(-1)?.content[1].type).toBe("input_image")
	})

	it("does not mutate a payload between the target and hard cap", () => {
		const payload = responsesPayload([1024])
		const original = structuredClone(payload)
		const maxBytes = bodyBytes(payload)

		expect(trimImagePayloadToBudget(payload, maxBytes, maxBytes - 1000)).toBe(0)
		expect(payload).toEqual(original)
	})

	it("skips hashing for an under-cap request with no eviction state", () => {
		cryptoCalls.hashes = 0
		expect(trimImagePayloadToBudget(responsesPayload([1024]))).toBe(0)
		expect(cryptoCalls.hashes).toBe(0)

		expect(trimImagePayloadToBudget(responsesPayload([4096]), 1000)).toBe(1)
		expect(cryptoCalls.hashes).toBeGreaterThan(0)
	})

	it("preserves a single newest image between the target and hard cap", () => {
		const payload = responsesPayload([2048])
		const maxBytes = bodyBytes(payload)

		expect(trimImagePayloadToBudget(payload, maxBytes, maxBytes - 2000)).toBe(0)
		expect(payload.input[0].content[1].type).toBe("input_image")
	})

	it("removes even the newest image when one image alone exceeds the budget, preserving its text", () => {
		const payload = responsesPayload([4096])

		expect(trimImagePayloadToBudget(payload, 1000)).toBe(1)
		expect(bodyBytes(payload)).toBeLessThanOrEqual(1000)
		expect(payload.input[0].content).toEqual([
			{ type: "input_text", text: "slide 0" },
			{ type: "input_text", text: IMAGE_PAYLOAD_REMOVED_NOTE },
		])
	})

	it("reapplies the same evictions to fresh payloads without changing the existing prefix", () => {
		const history = responsesPayload([2048, 2048, 2048, 2048])
		const originalBytes = bodyBytes(history)
		const maxBytes = originalBytes - 2000
		const targetBytes = maxBytes - 6000
		const state = evictionState()
		const first = structuredClone(history)

		trimImagePayloadToBudget(first, maxBytes, targetBytes, state)

		expect(bodyBytes(first)).toBeLessThanOrEqual(targetBytes)
		const initialKeys = new Set(state.evictedImageKeys)
		expect(initialKeys.size).toBeGreaterThan(0)
		const padding = Math.max(0, targetBytes - bodyBytes(first) + 200)
		history.input.push({
			role: "user",
			content: [
				{ type: "input_text", text: `slide 4${"x".repeat(padding)}` },
				{ type: "input_image", detail: "auto", image_url: dataUrl(128) },
			],
		})
		const second = structuredClone(history)

		trimImagePayloadToBudget(second, maxBytes, targetBytes, state)

		expect(bodyBytes(second)).toBeGreaterThan(targetBytes)
		expect(bodyBytes(second)).toBeLessThanOrEqual(maxBytes)
		expect(state.evictedImageKeys).toEqual(initialKeys)
		expect(second.input.slice(0, first.input.length)).toEqual(first.input)
		expect(second.input.at(-1)?.content[1].type).toBe("input_image")
	})

	it("leaves fitting rebuilt history unchanged without clearing remembered evictions", () => {
		const state = evictionState()
		const history = responsesPayload([2048, 2048, 2048, 2048])
		const maxBytes = bodyBytes(history) - 2000
		const targetBytes = maxBytes - 3000
		trimImagePayloadToBudget(structuredClone(history), maxBytes, targetBytes, state)
		const initialKeys = new Set(state.evictedImageKeys)
		expect(initialKeys.size).toBeGreaterThan(0)
		const shrunken = responsesPayload([2048])

		cryptoCalls.hashes = 0
		expect(trimImagePayloadToBudget(shrunken, maxBytes, targetBytes, state)).toBe(0)
		expect(shrunken.input[0].content[1].type).toBe("input_image")
		expect(state.evictedImageKeys).toEqual(initialKeys)
		expect(cryptoCalls.hashes).toBe(0)
	})

	it("does not clear main-history omissions for text-only auxiliary requests", () => {
		const history = responsesPayload([2048, 2048, 2048, 2048])
		const maxBytes = bodyBytes(history) - 2000
		const targetBytes = maxBytes - 6000
		const state = evictionState()
		const first = structuredClone(history)
		trimImagePayloadToBudget(first, maxBytes, targetBytes, state)
		const initialKeys = new Set(state.evictedImageKeys)

		const auxiliary = { messages: [{ role: "user", content: [{ type: "text", text: "summarize" }] }] }
		expect(trimImagePayloadToBudget(auxiliary, maxBytes, targetBytes, state)).toBe(0)
		expect(state.evictedImageKeys).toEqual(initialKeys)

		const padding = Math.max(0, targetBytes - bodyBytes(first) + 200)
		history.input.push({
			role: "user",
			content: [
				{ type: "input_text", text: `slide 4${"x".repeat(padding)}` },
				{ type: "input_image", detail: "auto", image_url: dataUrl(128) },
			],
		})
		const second = structuredClone(history)
		trimImagePayloadToBudget(second, maxBytes, targetBytes, state)

		expect(bodyBytes(second)).toBeGreaterThan(targetBytes)
		expect(bodyBytes(second)).toBeLessThanOrEqual(maxBytes)
		expect(state.evictedImageKeys).toEqual(initialKeys)
		expect(second.input.slice(0, first.input.length)).toEqual(first.input)
		expect(second.input.at(-1)?.content[1].type).toBe("input_image")
	})

	it("reconciles duplicate ordinals after an over-cap non-append-only rebuild", () => {
		const history = responsesPayload([2048, 1024, 2048, 1024])
		const original = structuredClone(history)
		const state = evictionState()
		const maxBytes = bodyBytes(history) - 4000

		trimImagePayloadToBudget(history, maxBytes, maxBytes, state)
		expect(history.input[0].content[1]).toEqual({ type: "input_text", text: IMAGE_PAYLOAD_REMOVED_NOTE })
		expect(history.input[1].content[1]).toEqual({ type: "input_text", text: IMAGE_PAYLOAD_REMOVED_NOTE })
		expect(history.input[2].content[1].type).toBe("input_image")

		const rebuilt = { ...original, input: original.input.slice(1) }
		expect(bodyBytes(rebuilt)).toBeGreaterThan(maxBytes)
		const expected = structuredClone(rebuilt)
		trimImagePayloadToBudget(expected, maxBytes, maxBytes, evictionState())

		trimImagePayloadToBudget(rebuilt, maxBytes, maxBytes, state)

		expect(bodyBytes(rebuilt)).toBeLessThanOrEqual(maxBytes)
		expect(rebuilt).toEqual(expected)
	})

	it("reapplies last-resort eviction to a repeated single oversized image", () => {
		const history = responsesPayload([4096])
		const state = evictionState()
		const first = structuredClone(history)
		const second = structuredClone(history)

		expect(trimImagePayloadToBudget(first, 1000, undefined, state)).toBe(1)
		expect(trimImagePayloadToBudget(second, 1000, undefined, state)).toBe(1)
		expect(first).toEqual(second)
		expect(bodyBytes(second)).toBeLessThanOrEqual(1000)
	})

	it("is deterministic and idempotent for duplicate image bytes", () => {
		const history = responsesPayload([2048, 2048, 2048, 2048])
		const maxBytes = bodyBytes(history) - 2000
		const targetBytes = maxBytes - 3000
		const firstState = evictionState()
		const secondState = evictionState()
		const first = structuredClone(history)
		const second = structuredClone(history)

		trimImagePayloadToBudget(first, maxBytes, targetBytes, firstState)
		trimImagePayloadToBudget(second, maxBytes, targetBytes, secondState)
		const repeated = structuredClone(history)
		trimImagePayloadToBudget(repeated, maxBytes, targetBytes, firstState)

		expect(first).toEqual(second)
		expect(repeated).toEqual(first)
		expect(firstState.evictedImageKeys).toEqual(secondState.evictedImageKeys)
		expect(first.input.at(-1)?.content[1].type).toBe("input_image")
	})

	it("keeps synchronous calls with shared session state deterministic", () => {
		const history = responsesPayload([2048, 2048, 2048, 2048])
		const maxBytes = bodyBytes(history) - 2000
		const targetBytes = maxBytes - 3000
		const state = evictionState()
		const first = structuredClone(history)
		const second = structuredClone(history)

		trimImagePayloadToBudget(first, maxBytes, targetBytes, state)
		trimImagePayloadToBudget(second, maxBytes, targetBytes, state)

		expect(first).toEqual(second)
		expect(first.input.at(-1)?.content[1].type).toBe("input_image")
	})

	it("uses a deterministic source-path placeholder when metadata is available", () => {
		const payload = responsesPayload([4096])
		Object.assign(payload.input[0].content[1], { sourcePath: "/tmp/latest ui.png" })

		expect(trimImagePayloadToBudget(payload, 1000)).toBe(1)
		expect(payload.input[0].content[1]).toEqual({
			type: "input_text",
			text: "[image omitted: retained image history exceeded the request size limit; re-read source: /tmp/latest ui.png]",
		})
	})

	it("normalizes and bounds snake_case source paths", () => {
		const payload = responsesPayload([4096])
		Object.assign(payload.input[0].content[1], {
			source_path: `/tmp/${"x".repeat(600)}]\n\u2028not-a-new-line`,
		})

		trimImagePayloadToBudget(payload, 1000)
		const replacement = payload.input[0].content[1]
		if (replacement.type !== "input_text" || typeof replacement.text !== "string") {
			throw new Error("Expected an input_text replacement")
		}
		const text = replacement.text
		expect(text).toContain("/tmp/")
		expect(text).toContain("...]")
		expect(text).not.toContain("\n")
		expect(text).not.toContain("\u2028")
		expect(text.slice(0, -1)).not.toContain("]")
		expect(text.length).toBeLessThanOrEqual(IMAGE_PAYLOAD_REMOVED_NOTE.length + 550)
	})

	it("does not serialize payloads without embedded images", () => {
		const payload = {
			messages: [{ role: "user", content: [{ type: "text", text: "text-only request" }] }],
			toJSON() {
				throw new Error("text-only payload should not be serialized")
			},
		}

		const state = evictionState()
		state.evictedImageKeys.add("stale")
		expect(trimImagePayloadToBudget(payload, 1, undefined, state)).toBe(0)
		expect(state.evictedImageKeys.has("stale")).toBe(true)
	})

	it.each([
		{
			name: "OpenAI chat-completions",
			image: { type: "image_url", image_url: { url: dataUrl(4096) } },
			replacement: { type: "text", text: IMAGE_PAYLOAD_REMOVED_NOTE },
		},
		{
			name: "Anthropic",
			image: { type: "image", source: { type: "base64", data: Buffer.alloc(4096, 1).toString("base64") } },
			replacement: { type: "text", text: IMAGE_PAYLOAD_REMOVED_NOTE },
		},
		{
			name: "Google inlineData",
			image: { inlineData: { mimeType: "image/png", data: Buffer.alloc(4096, 1).toString("base64") } },
			replacement: { text: IMAGE_PAYLOAD_REMOVED_NOTE },
		},
		{
			name: "Mistral imageUrl",
			image: { type: "image_url", imageUrl: dataUrl(4096) },
			replacement: { type: "text", text: IMAGE_PAYLOAD_REMOVED_NOTE },
		},
	])("trims $name blocks with the provider-correct text replacement", ({ image, replacement }) => {
		const payload = { content: [image] }

		expect(bodyBytes(payload)).toBeGreaterThan(1000)
		expect(trimImagePayloadToBudget(payload, 1000)).toBe(1)
		expect(payload.content).toEqual([replacement])
		expect(bodyBytes(payload)).toBeLessThanOrEqual(1000)
	})
})

describe("Google request integration", () => {
	it("uses text replacement for a nonstandard function-response image outside an array", () => {
		const image = {
			inlineData: { mimeType: "image/png", data: Buffer.alloc(4096, 1).toString("base64") },
			functionResponse: { response: { output: "(see attached image)" } },
		}
		const payload = { content: { media: image } }
		const state = evictionState()

		expect(trimImagePayloadToBudget(payload, 1000, undefined, state)).toBe(1)
		expect(payload.content.media).toEqual({ text: IMAGE_PAYLOAD_REMOVED_NOTE })
		expect(bodyBytes(payload)).toBeLessThanOrEqual(1000)
		expect(state.evictedImageKeys.size).toBe(1)
	})

	it("removes Gemini 3 function-response media without creating invalid text parts", () => {
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "render_diagram",
				isError: false,
				content: [{ type: "image", data: Buffer.alloc(4096, 1).toString("base64"), mimeType: "image/png" }],
				timestamp: 1,
			},
		]
		const model = {
			id: "gemini-3-pro-preview",
			name: "Gemini 3 Pro",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com",
			maxTokens: 65536,
			input: ["text", "image"],
			output: ["text"],
			reasoning: true,
		} as unknown as Model<"google-generative-ai">
		const contents = convertMessages(model, normalizeContext({ messages }))
		const functionResponse = contents[0]?.parts?.[0]?.functionResponse
		const payload = { contents }

		expect(functionResponse?.parts).toHaveLength(1)
		expect(bodyBytes(payload)).toBeGreaterThan(1000)
		expect(trimImagePayloadToBudget(payload, 1000)).toBe(1)
		expect(bodyBytes(payload)).toBeLessThanOrEqual(1000)
		expect(functionResponse?.parts).toEqual([])
		expect(functionResponse?.response).toEqual({ output: `(see attached image)\n${IMAGE_PAYLOAD_REMOVED_NOTE}` })
	})
})

describe("imagePayloadBudgetExtension", () => {
	it("returns the trimmed payload from its registered hook and undefined for a no-op", async () => {
		const { api, getHandler } = createExtensionApi()
		imagePayloadBudgetExtension(api)
		const handler = getHandler("before_provider_request")
		const oversized = responsesPayload([18 * 1024 * 1024])
		const withinBudget = responsesPayload([16])
		const ctx = createContext()

		expect(await handler({ payload: oversized }, ctx)).toBe(oversized)
		expect(oversized.input[0].content[1]).toEqual({ type: "input_text", text: IMAGE_PAYLOAD_REMOVED_NOTE })
		expect(await handler({ payload: withinBudget }, ctx)).toBeUndefined()
	})

	it("still trims an oversized request when its session context is stale", async () => {
		const { api, getHandler } = createExtensionApi()
		imagePayloadBudgetExtension(api)
		const handler = getHandler("before_provider_request")
		const payload = responsesPayload([18 * 1024 * 1024])
		const { ctx, invalidate } = createLiveContext()
		invalidate()

		expect(await handler({ payload }, ctx)).toBe(payload)
		expect(bodyBytes(payload)).toBeLessThanOrEqual(DEFAULT_MAX_PROVIDER_PAYLOAD_BYTES)
		expect(payload.input[0].content[1]).toEqual({ type: "input_text", text: IMAGE_PAYLOAD_REMOVED_NOTE })
	})

	it("retains omissions when the extension factory is rebound", async () => {
		const ctx = createContext()
		const original = responsesPayload([1024 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024])
		const first = structuredClone(original)
		const firstApi = createExtensionApi()
		imagePayloadBudgetExtension(firstApi.api)
		await firstApi.getHandler("before_provider_request")({ payload: first }, ctx)

		const second = {
			...original,
			input: [...original.input, ...responsesPayload([64 * 1024]).input],
		}
		const secondApi = createExtensionApi()
		imagePayloadBudgetExtension(secondApi.api)
		await secondApi.getHandler("before_provider_request")({ payload: second }, ctx)

		expect(second.input.slice(0, first.input.length)).toEqual(first.input)
	})

	it("reports new evictions accurately after duplicate reconciliation", async () => {
		const ctx = createContext()
		const debug = vi.spyOn(console, "debug").mockImplementation(() => {})
		try {
			const { api, getHandler } = createExtensionApi()
			imagePayloadBudgetExtension(api)
			const handler = getHandler("before_provider_request")
			const original = responsesPayload([4 * 1024 * 1024, 2 * 1024 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024])

			await handler({ payload: structuredClone(original) }, ctx)
			debug.mockClear()
			const rebuilt = { ...original, input: original.input.slice(1) }
			expect(bodyBytes(rebuilt)).toBeGreaterThan(DEFAULT_MAX_PROVIDER_PAYLOAD_BYTES)
			await handler({ payload: rebuilt }, ctx)

			expect(debug).toHaveBeenCalledWith(
				expect.stringContaining("reapplied 0 previous omission(s), evicted 2 image block(s)"),
			)
			for (const call of debug.mock.calls) {
				expect(String(call[0])).not.toMatch(/-\d/)
			}
		} finally {
			debug.mockRestore()
		}
	})

	it("does not reuse remembered evictions across sessions", async () => {
		const { api, getHandler } = createExtensionApi()
		imagePayloadBudgetExtension(api)
		const handler = getHandler("before_provider_request")
		const imageBytes = 13 * 1024 * 1024
		const original = responsesPayload([imageBytes, imageBytes])
		const first = structuredClone(original)
		const otherSessionPayload = { ...original, input: [...original.input, ...responsesPayload([4096]).input] }

		expect(bodyBytes(first)).toBeGreaterThan(DEFAULT_MAX_PROVIDER_PAYLOAD_BYTES)
		expect(bodyBytes(otherSessionPayload)).toBeGreaterThan(DEFAULT_MAX_PROVIDER_PAYLOAD_BYTES)
		await handler({ payload: first }, createContext())
		const debug = vi.spyOn(console, "debug").mockImplementation(() => {})
		try {
			await handler({ payload: otherSessionPayload }, createContext())

			expect(debug).toHaveBeenCalledWith(
				expect.stringMatching(/reapplied 0 previous omission\(s\), evicted [1-9]\d* image block\(s\)/),
			)
			expect(otherSessionPayload.input.at(-1)?.content[1].type).toBe("input_image")
		} finally {
			debug.mockRestore()
		}
	})
})

describe("OpenAI Responses request integration", () => {
	it("brings the original four-image repro below a 10 MiB mock gateway limit", async () => {
		const budget = 10 * 1024 * 1024
		const images = [2, 2, 2, 2].map((mib) => Buffer.alloc(mib * 1024 * 1024, 1).toString("base64"))
		const messages = images.map((data, index) => ({
			role: "user",
			content: [
				{ type: "text", text: `slide ${index}` },
				{ type: "image", data, mimeType: "image/png" },
			],
		})) as Message[]
		const model = {
			id: "kimi-k2.7",
			name: "kimi-k2.7",
			api: "openai-responses",
			provider: "kimchi-dev",
			baseUrl: "http://localhost:9",
			maxTokens: 131072,
			input: ["text", "image"],
			output: ["text"],
			reasoning: false,
		} as unknown as Model<"openai-responses">
		let originalBytes = 0
		let sentBody: string | undefined
		let streamError: unknown
		const captureFetch = async (_url: unknown, init: unknown) => {
			sentBody = String((init as { body?: unknown })?.body ?? "")
			return new Response(JSON.stringify({ error: { message: "captured" } }), {
				status: 500,
				headers: { "content-type": "application/json" },
			})
		}

		try {
			const events = stream(model, normalizeContext({ systemPrompt: "Summarize the slides.", messages }), {
				apiKey: "replay-key",
				fetch: captureFetch as unknown as typeof fetch,
				onPayload: (payload) => {
					originalBytes = bodyBytes(payload)
					trimImagePayloadToBudget(payload, budget)
					return payload
				},
			})
			for await (const event of events) {
				if (event?.type === "error") {
					streamError = event
					break
				}
			}
		} catch (error) {
			streamError = error
		}

		expect(sentBody, `stream failed before capture: ${JSON.stringify(streamError)}`).toBeDefined()
		expect(originalBytes).toBeGreaterThan(budget)
		expect(bodyBytes(sentBody)).toBeLessThanOrEqual(budget)
		const sent = JSON.parse(sentBody as string) as ReturnType<typeof responsesPayload>
		const userItems = sent.input.filter((item) => item.role === "user")
		expect(userItems.flatMap((item) => item.content).filter((item) => item.type === "input_image")).toHaveLength(3)
		expect(userItems.flatMap((item) => item.content).filter((item) => item.type === "input_text")).toHaveLength(5)
	})
})
