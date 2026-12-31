import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getCapabilities, setCapabilities, TuiAltScreen } from "@earendil-works/pi-tui"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// All mock functions must be vi.hoisted — vi.mock is hoisted and its factory
// runs before any imports, so it cannot reference module-level consts below it.
// vi.hoisted runs first so the mocks exist when the factory executes.
const {
	mockSetPendingImageIndicator,
	mockSetPasteImageHandler,
	mockSetImageDropHandler,
	mockSetImageMarkersEditedHandler,
	mockInsertTextAtPromptCursor,
	mockGetNativeClipboard,
	mockAddImage,
	mockClearSessionImages,
	mockSetImageCacheDir,
	mockExecFile,
	mockReadClipboardImage,
	mockResolveImageContentById,
	mockGetImagesByIds,
	mockRemoveSessionScope,
	mockRestoreSessionImages,
	mockGetSideChatHost,
	mockPreviewTuiMode,
	mockPreviewAltScreenActive,
} = vi.hoisted(() => ({
	mockSetPendingImageIndicator: vi.fn(),
	mockSetPasteImageHandler: vi.fn(),
	mockSetImageDropHandler: vi.fn(),
	mockSetImageMarkersEditedHandler: vi.fn(),
	mockInsertTextAtPromptCursor: vi.fn(),
	mockGetNativeClipboard: vi.fn(),
	mockAddImage: vi.fn(),
	mockClearSessionImages: vi.fn(),
	mockSetImageCacheDir: vi.fn(),
	mockExecFile: vi.fn(),
	mockReadClipboardImage: vi.fn(),
	mockResolveImageContentById: vi.fn(),
	mockGetImagesByIds: vi.fn(() => []),
	mockRemoveSessionScope: vi.fn(),
	mockRestoreSessionImages: vi.fn(() => 0),
	mockGetSideChatHost: vi.fn(),
	mockPreviewTuiMode: { value: "fullscreen" },
	mockPreviewAltScreenActive: { value: true },
}))

vi.mock("node:child_process", () => ({
	execFile: mockExecFile,
}))

vi.mock("./ui.js", () => ({
	setPasteImageHandler: mockSetPasteImageHandler,
	setImageDropHandler: mockSetImageDropHandler,
	setImageMarkersEditedHandler: mockSetImageMarkersEditedHandler,
	insertTextAtPromptCursor: mockInsertTextAtPromptCursor,
	setPendingImageIndicator: mockSetPendingImageIndicator,
}))

vi.mock("./side-chat/harness.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./side-chat/harness.js")>()
	return {
		...actual,
		getSideChatHost: mockGetSideChatHost,
	}
})

vi.mock("../utils/clipboard-native-harness.js", () => ({
	getNativeClipboard: mockGetNativeClipboard,
}))

vi.mock("../utils/clipboard-read.js", () => ({
	readClipboardImage: mockReadClipboardImage,
}))

vi.mock("./user-image-preview-settings.js", () => ({
	readUserImagePreviewDisplaySettings: (pi: ExtensionAPI | undefined) => {
		const terminal = pi?.getSettings().terminal
		return { showImages: terminal?.showImages ?? true }
	},
}))

vi.mock("../utils/image-registry.js", () => ({
	// The real registry is session-scoped (sessionId first); the mocks adapt
	// so existing assertions stay about ids, not session plumbing. Session
	// scoping itself is covered by the registry's own unit tests.
	addImage: (_sessionId: string, id: number, image: ImageContent) => mockAddImage(id, image),
	clearSessionImages: mockClearSessionImages,
	getImagesByIds: mockGetImagesByIds,
	setImageCacheDir: (_sessionId: string, dir: string | null) => mockSetImageCacheDir(dir),
	resolveImageContentById: mockResolveImageContentById,
	removeSessionScope: mockRemoveSessionScope,
	restoreSessionImages: (_sessionId: string) => mockRestoreSessionImages(),
}))

// Backing store for the mocked image registry (addImage writes, resolves read).
const registryStore = new Map<number, ImageContent>()

import type { Api, ImageContent, Model } from "@earendil-works/pi-ai"
import type {
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent"
import { makeBackspaceKeybindings, makeEditor } from "../components/__mocks__/editor.js"
import { PNG_SIGNATURE, RIFF_SIGNATURE, WEBP_SIGNATURE } from "../utils/image-utils.js"
import { createContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { createSideChatHost, frameBox, frameOf } from "./__mocks__/side-chat-host.js"
import clipboardImageExtension, { __resetClipboardImageForTest } from "./clipboard-image.js"
import { __resetVisionGateForTest } from "./vision-gate.js"

type InputEventShape = Omit<InputEvent, "type">

const VISION_MODEL: Model<Api> = {
	provider: "kimchi-dev",
	id: "glm-4",
	name: "GLM 4",
	api: "openai-completions",
	baseUrl: "https://example.test",
	reasoning: false,
	contextWindow: 200_000,
	maxTokens: 16_384,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

const TEXT_MODEL: Model<Api> = {
	...VISION_MODEL,
	id: "text-only",
	name: "Text Only",
	input: ["text"],
}

const SWITCH_TARGET: Model<Api> = {
	...VISION_MODEL,
	id: "vision-target",
	name: "Vision Target",
}

function makeMockCtx(overrides: Parameters<typeof createContext>[0] = {}): ExtensionContext {
	return createContext({
		mode: "tui",
		model: VISION_MODEL,
		modelRegistry: { getAvailable: () => [VISION_MODEL, SWITCH_TARGET] },
		getContextUsage: vi.fn(() => undefined),
		isIdle: vi.fn(() => true),
		...overrides,
	})
}

const apiHarnesses = new WeakMap<ExtensionAPI, ReturnType<typeof createExtensionApi>>()

function makeMockPi(): ExtensionAPI {
	const harness = createExtensionApi()
	apiHarnesses.set(harness.api, harness)
	return harness.api
}

function getHandler<E, R = undefined>(pi: ExtensionAPI, event: string) {
	const harness = apiHarnesses.get(pi)
	if (!harness) throw new Error("Missing extension API harness")
	return harness.getHandler<E, R>(event)
}

function startSession(pi: ExtensionAPI, ctx: ExtensionContext, reason: SessionStartEvent["reason"] = "startup"): void {
	getHandler<SessionStartEvent, void>(pi, "session_start")({ type: "session_start", reason }, ctx)
}

function callInput(pi: ExtensionAPI, ctx: ExtensionContext, event: InputEventShape): Promise<unknown> {
	return Promise.resolve(getHandler<InputEventShape, unknown>(pi, "input")(event, ctx))
}

interface GateHarness {
	pi: ExtensionAPI
	ctx: ExtensionContext
	/** The ctx.ui.custom mock the gate's dialogs flow through. */
	custom: ReturnType<typeof vi.fn>
	/** Resolves the n-th opened dialog (0-based). */
	resolveDialog: (index: number, result: unknown) => void
}

/** Starts a session whose ctx.ui.custom captures gate dialogs for manual resolution. */
function startGateSession(options: { model?: Model<Api>; mode?: string } = {}): GateHarness {
	const pi = makeMockPi()
	const dialogResolvers: Array<(result: unknown) => void> = []
	const custom = vi.fn(
		() =>
			new Promise((resolve) => {
				dialogResolvers.push(resolve)
			}),
	)
	clipboardImageExtension(pi)
	const ctx = makeMockCtx({
		model: options.model ?? TEXT_MODEL,
		mode: (options.mode ?? "tui") as ExtensionContext["mode"],
		ui: { custom: custom as ExtensionContext["ui"]["custom"] },
	})
	startSession(pi, ctx)
	return {
		pi,
		ctx,
		custom,
		resolveDialog: (index, result) => dialogResolvers[index]?.(result),
	}
}

function fireAgentEnd(harness: GateHarness): void {
	getHandler<unknown, void>(harness.pi, "agent_end")(void 0, harness.ctx)
}

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve()
}

function img(data: string): ImageContent {
	return { type: "image", data, mimeType: "image/png" }
}

describe("clipboard-image extension", () => {
	const realPlatform = process.platform

	// The extension registers its paste handler at module scope — before any
	// beforeEach can clear the mock — so capture the reference once in
	// beforeAll and assert it in a dedicated test so failures are attributed.
	let pasteHandler: (() => void) | undefined
	let dropHandler: ((text: string, cwd: string) => boolean) | undefined
	let markersEditedHandler: ((present: Set<number>) => void) | undefined
	function markersEdited(present: Set<number>): void {
		if (!markersEditedHandler) throw new Error("markers-edited handler not registered")
		markersEditedHandler(present)
	}

	async function pasteDraftPreview() {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
		const { editor } = makeEditor(makeBackspaceKeybindings())
		const altScreen = new TuiAltScreen(
			{ columns: 80, rows: 24, write: () => {}, hideCursor: () => {}, showCursor: () => {} } as never,
			false,
		)
		const host = mockGetSideChatHost()
		if (!host) throw new Error("side-chat host missing")
		const frame = frameOf(80, 24, [frameBox(editor, { x: 0, y: 18, width: 80, height: 6 })])
		Object.assign(host, {
			mainEditor: () => editor,
			mainEditorContainer: () => editor,
			ui: altScreen,
			frame: () => frame,
		})
		mockInsertTextAtPromptCursor.mockImplementation((text) => editor.handleInput(`\x1b[200~${text}\x1b[201~`))
		mockReadClipboardImage.mockResolvedValue({ bytes: Buffer.from([1, 2, 3, 4]), mimeType: "image/png" })
		pasteHandler?.()
		await settle()
		const base = Array.from({ length: 24 }, (_, row) => `chat row ${row}`)
		return {
			editor,
			altScreen,
			draw: () => Reflect.get(altScreen, "compositeOverlays").call(altScreen, base, 80, 24) as string[],
		}
	}
	beforeAll(() => {
		pasteHandler = mockSetPasteImageHandler.mock.calls[0]?.[0] as (() => void) | undefined
		dropHandler = mockSetImageDropHandler.mock.calls[0]?.[0] as ((text: string, cwd: string) => boolean) | undefined
		markersEditedHandler = mockSetImageMarkersEditedHandler.mock.calls[0]?.[0] as
			| ((present: Set<number>) => void)
			| undefined
	})

	it("registers its paste handler at module scope", () => {
		expect(pasteHandler).toBeTypeOf("function")
	})

	beforeEach(() => {
		mockPreviewTuiMode.value = "fullscreen"
		mockPreviewAltScreenActive.value = true
		const { host } = createSideChatHost()
		vi.mocked(host.isFullscreen).mockImplementation(() => mockPreviewTuiMode.value === "fullscreen")
		vi.mocked(host.isUserImagePreviewFullscreen).mockImplementation(
			() => mockPreviewTuiMode.value === "fullscreen" && mockPreviewAltScreenActive.value,
		)
		mockGetSideChatHost.mockReturnValue(host)
		// session_start clears clipboardHasImage before the indicator paint. A Darwin
		// start/shutdown drops a stale proactive hint without reading the clipboard.
		Object.defineProperty(process, "platform", { value: "darwin" })
		mockGetNativeClipboard.mockReturnValue({
			clipboard: { hasImage: () => false, availableFormats: () => [] },
			error: null,
		})
		const resetPi = makeMockPi()
		clipboardImageExtension(resetPi)
		getHandler<SessionStartEvent, void>(resetPi, "session_start")(
			{ type: "session_start", reason: "startup" },
			makeMockCtx(),
		)
		getHandler<unknown, void>(resetPi, "session_shutdown")(void 0, makeMockCtx())
		__resetVisionGateForTest()
		vi.clearAllMocks()
		// clearAllMocks keeps mockReturnValue implementations — re-pin defaults
		// so a mockReturnValue from one test cannot leak into the next.
		mockRestoreSessionImages.mockReturnValue(0)
		// The mocked registry stays stateful across clearAllMocks: addImage records
		// entries so later marker references resolve via resolveImageContentById.
		registryStore.clear()
		mockAddImage.mockImplementation((id: number, image: ImageContent) => {
			registryStore.set(id, image)
		})
		mockResolveImageContentById.mockImplementation((_sessionId: string, id: number) => {
			const image = registryStore.get(id)
			return image ? { kind: "ok", image } : { kind: "unknown" }
		})
		vi.useFakeTimers()
	})

	afterEach(() => {
		Object.defineProperty(process, "platform", { value: realPlatform })
		vi.useRealTimers()
	})

	describe("input transform", () => {
		it("returns transform with [Image #N] prefix when images are attached", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc123" }]
			const result = await callInput(pi, ctx, { text: "hello", images, source: "interactive" })

			expect(result).toMatchObject({
				action: "transform",
				text: expect.stringContaining("[Image #1]"),
				images: expect.arrayContaining(images),
			})
		})

		it("does not call addImage when no images are present", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			await callInput(pi, ctx, { text: "hello", images: [], source: "interactive" })

			// Early return when no images — addImage must not be called.
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("returns undefined (no transform) when no text and no images", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			const result = await callInput(pi, ctx, { text: "", images: [], source: "interactive" })
			expect(result).toBeUndefined()
		})

		it("counter accumulates across submissions within a session", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			await callInput(pi, ctx, {
				text: "first",
				images: [{ type: "image", mimeType: "image/png", data: "aaa" }],
				source: "interactive",
			})

			const result = (await callInput(pi, ctx, {
				text: "second",
				images: [{ type: "image", mimeType: "image/png", data: "bbb" }],
				source: "interactive",
			})) as { text: string }
			expect(result.text).toContain("[Image #2]")
		})

		it("multiple images in the same turn get sequential markers", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			await callInput(pi, ctx, {
				text: "setup",
				images: [
					{ type: "image", mimeType: "image/png", data: "aaa" },
					{ type: "image", mimeType: "image/jpeg", data: "bbb" },
				],
				source: "interactive",
			})

			const result = (await callInput(pi, ctx, {
				text: "check both",
				images: [
					{ type: "image", mimeType: "image/png", data: "ccc" },
					{ type: "image", mimeType: "image/jpeg", data: "ddd" },
				],
				source: "interactive",
			})) as { text: string }
			expect(result.text).toContain("[Image #3]")
			expect(result.text).toContain("[Image #4]")
		})

		it("indicator shows clipboard hint (not 📎) immediately after images are submitted", async () => {
			// Proactive hint is Windows-only. Darwin no longer polls, so this
			// assertion cannot run on the default platform.
			Object.defineProperty(process, "platform", { value: "win32" })
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage: () => true, availableFormats: () => [] },
				error: null,
			})

			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc123" }]
			await callInput(pi, ctx, { text: "look at this", images, source: "interactive" })

			const calls = mockSetPendingImageIndicator.mock.calls
			const lastCall = calls[calls.length - 1][0]
			expect(lastCall).toBe("Image in clipboard · ctrl+v to paste")
			getHandler<unknown, void>(pi, "session_shutdown")(void 0, ctx)
		})

		it("leaves no clipboard hint after a Darwin submission when the pasteboard has an image", async () => {
			Object.defineProperty(process, "platform", { value: "darwin" })
			const hasImage = vi.fn(() => true)
			const availableFormats = vi.fn(() => ["public.png", "public.file-url"])
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage, availableFormats },
				error: null,
			})

			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc123" }]
			await callInput(pi, ctx, { text: "look at this", images, source: "interactive" })

			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toBeNull()
			expect(hasImage).not.toHaveBeenCalled()
			expect(availableFormats).not.toHaveBeenCalled()
			expect(mockExecFile).not.toHaveBeenCalled()
		})

		it("indicator clears to null after images are submitted when clipboard is empty", async () => {
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage: () => false, availableFormats: () => [] },
				error: null,
			})
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc123" }]
			await callInput(pi, ctx, { text: "message", images, source: "interactive" })

			const calls = mockSetPendingImageIndicator.mock.calls
			expect(calls[calls.length - 1][0]).toBeNull()
		})
	})

	describe("image file paths in the prompt", () => {
		const PNG_BYTES = Buffer.from(PNG_SIGNATURE)
		let tmpDir: string
		let imgPath: string

		beforeEach(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "typed-img-ext-"))
			imgPath = join(tmpDir, "a.png")
			writeFileSync(imgPath, PNG_BYTES)
		})

		afterEach(() => {
			rmSync(tmpDir, { recursive: true, force: true })
		})

		function startVisionSession() {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)
			return { pi, ctx }
		}

		it("attaches a typed image path with [Image #1] and keeps the text", async () => {
			const { pi, ctx } = startVisionSession()
			const result = await callInput(pi, ctx, { text: `${imgPath} what's this?`, images: [], source: "interactive" })

			expect(result).toMatchObject({ action: "transform" })
			const { text, images } = result as { text: string; images: ImageContent[] }
			expect(text).toBe(`[Image #1] ${imgPath} what's this?`)
			expect(images).toHaveLength(1)
			expect(images[0].mimeType).toBe("image/png")
			expect(Buffer.from(images[0].data, "base64")).toEqual(PNG_BYTES)
			expect(mockAddImage).toHaveBeenCalledWith(1, images[0])
		})

		it("appends path images after existing attachments and numbers them sequentially", async () => {
			const { pi, ctx } = startVisionSession()
			const attached: ImageContent = { type: "image", mimeType: "image/jpeg", data: "ZmFrZQ==" }
			const result = await callInput(pi, ctx, { text: `look ${imgPath}`, images: [attached], source: "interactive" })

			const { text, images } = result as { text: string; images: ImageContent[] }
			expect(text).toBe(`[Image #1] [Image #2] look ${imgPath}`)
			expect(images[0]).toEqual(attached)
			expect(Buffer.from(images[1].data, "base64")).toEqual(PNG_BYTES)
			expect(mockAddImage).toHaveBeenNthCalledWith(1, 1, attached)
			expect(mockAddImage).toHaveBeenNthCalledWith(2, 2, expect.objectContaining({ mimeType: "image/png" }))
		})

		it("keeps the marker counter advancing across path-attach and paste turns", async () => {
			const { pi, ctx } = startVisionSession()
			await callInput(pi, ctx, { text: String(imgPath), images: [], source: "interactive" })
			const result = (await callInput(pi, ctx, {
				text: "and this",
				images: [{ type: "image", mimeType: "image/png", data: "aaa" }],
				source: "interactive",
			})) as { text: string }
			expect(result.text).toContain("[Image #2]")
		})

		it("attaches a path-only message with the marker as prefix", async () => {
			const { pi, ctx } = startVisionSession()
			const result = await callInput(pi, ctx, { text: String(imgPath), images: [], source: "interactive" })
			expect((result as { text: string }).text).toBe(`[Image #1] ${imgPath}`)
		})

		it("attaches a duplicated path only once", async () => {
			const { pi, ctx } = startVisionSession()
			const result = await callInput(pi, ctx, { text: `${imgPath} and ${imgPath}`, images: [], source: "interactive" })
			expect((result as { images: ImageContent[] }).images).toHaveLength(1)
		})

		it("leaves a typed path untouched (no extraction, no gate) for non-interactive sources on a text-only model", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx({ model: TEXT_MODEL })
			startSession(pi, ctx)

			const result = await callInput(pi, ctx, { text: `look at ${imgPath}`, images: [], source: "rpc" })
			expect(result).toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()
			expect(ctx.ui.custom).not.toHaveBeenCalled()
		})

		it("extracts typed paths on a text-only model in the interactive TUI so they reach the gate", async () => {
			const { pi, ctx, custom, resolveDialog } = startGateSession({ model: TEXT_MODEL })

			const resultP = callInput(pi, ctx, { text: `look at ${imgPath}`, images: [], source: "interactive" })
			expect(custom).toHaveBeenCalledTimes(1)
			resolveDialog(0, { kind: "cancel" })
			await expect(resultP).resolves.toEqual({ action: "handled" })
			expect(mockAddImage).not.toHaveBeenCalled()

			// The path attachment survived cancellation: resubmitting reopens the gate.
			const resultP2 = callInput(pi, ctx, { text: `look at ${imgPath}`, images: [], source: "interactive" })
			expect(custom).toHaveBeenCalledTimes(2)
			resolveDialog(1, { kind: "cancel" })
			await expect(resultP2).resolves.toEqual({ action: "handled" })
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("leaves text untouched when the path does not resolve to an image", async () => {
			const { pi, ctx } = startVisionSession()
			const missing = join(tmpDir, "missing.png")
			const result = await callInput(pi, ctx, { text: `open ${missing}`, images: [], source: "interactive" })
			expect(result).toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()
		})
	})

	describe("image file drops (inline [Image #N] markers)", () => {
		// Content sniffing requires the full magic — a truncated signature is rejected.
		const PNG_BYTES = Buffer.from(PNG_SIGNATURE)
		const WEBP_BYTES = Buffer.from([...RIFF_SIGNATURE, 0, 0, 0, 0, ...WEBP_SIGNATURE])
		let tmpDir: string

		beforeEach(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "drop-img-ext-"))
		})

		afterEach(() => {
			rmSync(tmpDir, { recursive: true, force: true })
		})

		function drop(text: string): boolean {
			if (!dropHandler) throw new Error("drop handler not registered")
			// The ui layer passes the session cwd through to the handler; the mock
			// ctx holds "/tmp".
			return dropHandler(text, "/tmp")
		}

		function startVisionSession(): { pi: ExtensionAPI; ctx: ExtensionContext } {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)
			return { pi, ctx }
		}

		function dropTwoImages(): [string, string] {
			const p1 = join(tmpDir, "a.png")
			const p2 = join(tmpDir, "b.png")
			writeFileSync(p1, PNG_BYTES)
			writeFileSync(p2, PNG_BYTES)
			expect(drop(`${p1} ${p2}`)).toBe(true)
			return [p1, p2]
		}

		it("registers its drop handler at module scope", () => {
			expect(dropHandler).toBeTypeOf("function")
		})

		it("consumes a local-image drop and inserts [Image #1] at the cursor", () => {
			startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)

			expect(drop(p)).toBe(true)
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #1]")
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toMatch(/^📎 1 image /)
		})

		it("consumes a multi-image drop and inserts one ordered marker per image", () => {
			startVisionSession()
			const p1 = join(tmpDir, "a.png")
			const p2 = join(tmpDir, "my cat.png")
			writeFileSync(p1, PNG_BYTES)
			writeFileSync(p2, PNG_BYTES)

			expect(drop(`${p1} ${p2.replace(" ", "\\ ")} `)).toBe(true)
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledOnce()
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #1] [Image #2]")
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toMatch(/^📎 2 images /)
		})

		it("detaches only the removed marker from a multi-image drop and undo re-arms it", async () => {
			const { pi, ctx } = startVisionSession()
			const [p1, p2] = dropTwoImages()

			markersEdited(new Set([2]))
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toMatch(/^📎 1 image /)
			markersEdited(new Set([1, 2]))
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toMatch(/^📎 2 images /)

			const result = (await callInput(pi, ctx, {
				text: "[Image #1] [Image #2]",
				images: [],
				source: "interactive",
			})) as { action?: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(2)
			expect(Buffer.from(result.images[0].data, "base64")).toEqual(readFileSync(p1))
			expect(Buffer.from(result.images[1].data, "base64")).toEqual(readFileSync(p2))
		})

		it("submits only the surviving marker after one image is removed from a multi-image drop", async () => {
			const { pi, ctx } = startVisionSession()
			const [, p2] = dropTwoImages()
			markersEdited(new Set([2]))

			const result = (await callInput(pi, ctx, {
				text: "[Image #2]",
				images: [],
				source: "interactive",
			})) as { action?: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
			expect(Buffer.from(result.images[0].data, "base64")).toEqual(readFileSync(p2))
			expect(mockAddImage).toHaveBeenCalledTimes(1)
			expect(mockAddImage).toHaveBeenCalledWith(2, expect.anything())
		})

		it("rejects drops containing a non-image or missing file without touching the editor", () => {
			startVisionSession()
			const p = join(tmpDir, "notes.txt")
			writeFileSync(p, "hello")
			expect(drop(p)).toBe(false)
			expect(drop(`${join(tmpDir, "missing-a.png")} ${join(tmpDir, "missing-b.png")}`)).toBe(false)
			expect(drop(`${p} ${join(tmpDir, "missing.png")}`)).toBe(false)
			expect(mockInsertTextAtPromptCursor).not.toHaveBeenCalled()
		})

		it("continues the session sequence after prior attachments", async () => {
			const { pi, ctx } = startVisionSession()
			await callInput(pi, ctx, { text: "setup", images: [img("aaa")], source: "interactive" })
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)

			expect(drop(p)).toBe(true)
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #2]")
		})

		it("submit keeps the inline marker in place with no duplicate prefix", async () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)

			const result = (await callInput(pi, ctx, {
				text: "look [Image #1] please",
				images: [],
				source: "interactive",
			})) as { action: string; text: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.text).toBe("look [Image #1] please")
			expect(result.images).toHaveLength(1)
			expect(mockAddImage).toHaveBeenCalledWith(1, expect.objectContaining({ mimeType: "image/png" }))
		})

		it("a drop made before the first session_start survives session setup", async () => {
			__resetClipboardImageForTest()
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			expect(drop(p)).toBe(true)

			// The prompt renders before the session finishes starting: a late
			// first session_start must not wipe the pending drop.
			startSession(pi, ctx)

			const result = (await callInput(pi, ctx, {
				text: "[Image #1] what's this?",
				images: [],
				source: "interactive",
			})) as { action: string; text: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.text).toBe("[Image #1] what's this?")
			expect(result.images).toHaveLength(1)
		})

		it("submit images follow draft marker order, not attach order (delete+undo re-arm reorders pending)", async () => {
			const { pi, ctx } = startVisionSession()
			const p1 = join(tmpDir, "a.png")
			const p2 = join(tmpDir, "b.png")
			writeFileSync(p1, PNG_BYTES)
			writeFileSync(p2, PNG_BYTES)
			drop(p1) // [Image #1] — crab in the transcript scenario
			drop(p2) // [Image #2] — gopher
			markersEdited(new Set([2])) // delete [Image #1] (detaches)
			markersEdited(new Set([1, 2])) // undo: #1 re-arms at the END of pending

			const result = (await callInput(pi, ctx, {
				text: "[Image #1] what is this? [Image #2] and this?",
				images: [],
				source: "interactive",
			})) as { action?: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			// The wire format pairs image blocks positionally with marker mentions:
			// #1's bytes must come first even though its entry was re-armed last.
			expect(Buffer.from(result.images[0].data, "base64")).toEqual(readFileSync(p1))
			expect(Buffer.from(result.images[1].data, "base64")).toEqual(readFileSync(p2))
		})

		it("submit images follow marker mention order when the draft mentions them out of attach order", async () => {
			const { pi, ctx } = startVisionSession()
			const p1 = join(tmpDir, "a.png")
			const p2 = join(tmpDir, "b.png")
			writeFileSync(p1, PNG_BYTES)
			writeFileSync(p2, PNG_BYTES)
			drop(p1) // [Image #1]
			drop(p2) // [Image #2]

			const result = (await callInput(pi, ctx, {
				text: "[Image #2] first mention, [Image #1] second",
				images: [],
				source: "interactive",
			})) as { action?: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(Buffer.from(result.images[0].data, "base64")).toEqual(readFileSync(p2))
			expect(Buffer.from(result.images[1].data, "base64")).toEqual(readFileSync(p1))
		})

		it("numbers a fresh drop monotonically — a deleted marker's id is never reused", async () => {
			const { pi, ctx } = startVisionSession()
			const p1 = join(tmpDir, "a.png")
			const p2 = join(tmpDir, "b.png")
			const p3 = join(tmpDir, "c.png")
			writeFileSync(p1, PNG_BYTES)
			writeFileSync(p2, PNG_BYTES)
			writeFileSync(p3, PNG_BYTES)
			drop(p1) // [Image #1]
			drop(p2) // [Image #2]
			markersEdited(new Set([2])) // the user deletes [Image #1] — it detaches
			drop(p3) // must NOT land on #2 (live): numbering continues at #3
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #3]")

			const result = (await callInput(pi, ctx, {
				text: "[Image #2] and [Image #3]",
				images: [],
				source: "interactive",
			})) as { action?: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(2)
			// Both id 2 and id 3 registered exactly once — no overwrite of #2's file.
			expect(mockAddImage.mock.calls.filter(([id]) => id === 2)).toHaveLength(1)
			expect(mockAddImage.mock.calls.filter(([id]) => id === 3)).toHaveLength(1)
		})

		it("a replacement session still clears pending drops", async () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)

			// A second session_start replaces the session: pending state resets.
			startSession(pi, makeMockCtx(), "new")

			const result = await callInput(pi, ctx, { text: "[Image #1]", images: [], source: "interactive" })
			expect(result).toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("a session_start with reason 'reload' keeps pending drops, numbering and the cache", () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p) // [Image #1]
			mockClearSessionImages.mockClear()

			// An extension reload re-fires session_start for the SAME session —
			// resetting would delete the live cache and orphan transcript markers.
			startSession(pi, ctx, "reload")

			expect(mockClearSessionImages).not.toHaveBeenCalled()
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toMatch(/^📎 1 image /)
			drop(p) // numbering continues, not restarted at #1
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #2]")
		})

		it("disposes and recreates the draft preview overlay after extension reload", () => {
			const firstHandle = { hide: vi.fn() }
			const secondHandle = { hide: vi.fn() }
			const showOverlay = vi.fn().mockReturnValueOnce(firstHandle).mockReturnValueOnce(secondHandle)
			const host = mockGetSideChatHost()
			if (!host) throw new Error("side-chat host missing")
			Object.assign(host, {
				ui: { ...host.ui, showOverlay },
				mainEditor: () => ({ getCursor: () => ({ line: 0, col: 0 }), getLines: () => [] }),
			})
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)

			startSession(pi, ctx, "reload")

			expect(firstHandle.hide).toHaveBeenCalledOnce()
			expect(showOverlay).toHaveBeenCalledTimes(2)
		})

		it("marker removal detaches the pending drop and clears the indicator", async () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)

			markersEdited(new Set())
			// Pending attachment gone — the indicator reverts (no clipboard here).
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toBeNull()

			const result = await callInput(pi, ctx, { text: "plain text", images: [], source: "interactive" })
			expect(result).toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("a draft whose marker was deleted attaches nothing — no silent re-numbering", async () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p) // inlineId 1; user then deletes the marker text by other means

			const result = await callInput(pi, ctx, {
				text: "just text",
				images: [],
				source: "interactive",
			})
			expect(result).toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("a detached drop does not re-arm after an accepted submission (drop → delete → submit → retype)", async () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p) // [Image #1]
			markersEdited(new Set()) // user deletes the marker — the drop detaches

			// A submission without the marker accepts: the detached drop is pruned
			// for good instead of pinning its bytes for the rest of the session.
			const first = await callInput(pi, ctx, { text: "plain text", images: [], source: "interactive" })
			expect(first).toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()

			// Retyping the marker as prose in the next draft must NOT resurrect
			// the detached drop.
			const second = await callInput(pi, ctx, {
				text: "prose mentioning [Image #1]",
				images: [],
				source: "interactive",
			})
			expect(second).toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("re-dropping after a removal attaches once under a fresh number", async () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)
			markersEdited(new Set()) // detached under #1
			drop(p) // fresh drop gets a fresh number; old #1 stays parked
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #2]")

			const result = (await callInput(pi, ctx, {
				text: "see [Image #2]",
				images: [],
				source: "interactive",
			})) as { action?: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
			expect(mockAddImage.mock.calls.filter(([id]) => id === 2)).toHaveLength(1)
			expect(mockAddImage.mock.calls.filter(([id]) => id === 1)).toHaveLength(0)
		})

		it("a marker fully restored after removal (undo) re-arms the same image", async () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)
			markersEdited(new Set())

			const result = (await callInput(pi, ctx, {
				text: "look [Image #1] again",
				images: [],
				source: "interactive",
			})) as { action?: string; text: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.text).toBe("look [Image #1] again")
			expect(result.images).toHaveLength(1)
			expect(mockAddImage).toHaveBeenCalledWith(1, expect.objectContaining({ mimeType: "image/png" }))
		})

		it("a restored marker re-arms immediately — the indicator returns before submit", async () => {
			const { pi, ctx } = startVisionSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)
			markersEdited(new Set())
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toBeNull()

			// Undo fully restores the marker — the drop is pending again at once.
			markersEdited(new Set([1]))
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toMatch(/^📎 1 image \(/)

			const result = (await callInput(pi, ctx, {
				text: "look [Image #1] again",
				images: [],
				source: "interactive",
			})) as { action?: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
		})

		it("gate-cancel keeps a drop whose marker only the submit side could re-arm", async () => {
			const { pi, ctx, resolveDialog } = startGateSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)
			markersEdited(new Set()) // deleted marker detaches the drop

			// The marker returns via a setEditorText restore (e.g. the gate's own
			// draft restore), which bypasses the editor's markers-edited channel —
			// only submit-side reconciliation can re-arm the drop.
			const attempt = callInput(pi, ctx, { text: "[Image #1] hi again", images: [], source: "interactive" })
			resolveDialog(0, { kind: "cancel" })
			await expect(attempt).resolves.toEqual({ action: "handled" })

			// Cancel retained everything; the re-armed drop is pending again.
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toMatch(/^📎 1 image /)

			const retry = callInput(pi, ctx, { text: "[Image #1] hi again", images: [], source: "interactive" })
			resolveDialog(1, { kind: "switch", model: SWITCH_TARGET })
			const result = (await retry) as { action?: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
			expect(mockAddImage).toHaveBeenCalledWith(1, expect.objectContaining({ mimeType: "image/png" }))
		})

		it("gate-cancel after a submit-side detach leaves the indicator empty (no double booking)", async () => {
			const { pi, ctx, resolveDialog } = startGateSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p) // [Image #1] pending; the marker vanishes without an edit event

			// An incoming image keeps the gate open (the detached drop alone would
			// short-circuit before it). Cancel must leave the drop detached ONLY —
			// not double-booked in pendingImages + removedDrops.
			const attempt = callInput(pi, ctx, {
				text: "no marker in this draft",
				images: [img("other")],
				source: "interactive",
			})
			resolveDialog(0, { kind: "cancel" })
			await expect(attempt).resolves.toEqual({ action: "handled" })
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toBeNull()
		})

		describe("registry references (typed/pasted markers from an earlier turn)", () => {
			it("a marker matching a previous turn's image re-attaches it", async () => {
				const { pi, ctx } = startVisionSession()
				await callInput(pi, ctx, { text: "what is this?", images: [img("first-turn")], source: "interactive" })

				const second = (await callInput(pi, ctx, {
					text: "[Image #1] describe it again",
					images: [],
					source: "interactive",
				})) as { action?: string; text: string; images: ImageContent[] }
				expect(second.action).toBe("transform")
				// Marker stays inline (not duplicated as a prefix).
				expect(second.text).toBe("[Image #1] describe it again")
				expect(second.images).toEqual([img("first-turn")])
			})

			it("an unknown marker id stays plain text with no attachment", async () => {
				const { pi, ctx } = startVisionSession()
				const result = await callInput(pi, ctx, {
					text: "[Image #42] hmm",
					images: [],
					source: "interactive",
				})
				expect(result).toBeUndefined()
				expect(mockAddImage).not.toHaveBeenCalled()
			})

			it("a marker whose cached file is gone warns the user instead of sending silent text", async () => {
				const { pi, ctx } = startVisionSession()
				// The id is registered but its cache file is missing — a genuinely
				// lost attachment, unlike a typo'd marker.
				mockResolveImageContentById.mockReturnValue({ kind: "missing-file", path: "/cache/1.png" })

				const result = await callInput(pi, ctx, {
					text: "[Image #1] compare",
					images: [],
					source: "interactive",
				})

				expect(result).toBeUndefined()
				expect(mockAddImage).not.toHaveBeenCalled()
				expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("[Image #1]"), "warning")
			})

			it("a typed marker claims its number for prefix numbering", async () => {
				const { pi, ctx } = startVisionSession()
				await callInput(pi, ctx, { text: "what is this?", images: [img("first-turn")], source: "interactive" })
				// Second turn: a fresh clipboard image plus a typed reference to #1.
				const second = (await callInput(pi, ctx, {
					text: "[Image #1] versus this one",
					images: [img("second-turn")],
					source: "interactive",
				})) as { action?: string; text: string; images: ImageContent[] }
				expect(second.action).toBe("transform")
				// The fresh image must not reuse the visible marker's number.
				expect(second.text).toBe("[Image #2] [Image #1] versus this one")
				// Incoming attachments precede pasted/referenced ones (fixed order).
				expect(second.images).toEqual([img("second-turn"), img("first-turn")])
			})
		})

		it("clipboard paste + drop keep their inline numbers at submit", async () => {
			mockReadClipboardImage.mockResolvedValue({ bytes: PNG_BYTES, mimeType: "image/png" })
			const { pi, ctx } = startVisionSession()
			pasteHandler?.()
			await settle()
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #1]")
			const p = join(tmpDir, "shot.webp")
			writeFileSync(p, WEBP_BYTES)
			drop(p)
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #2]")

			const result = (await callInput(pi, ctx, {
				text: "[Image #1] check [Image #2]",
				images: [],
				source: "interactive",
			})) as { text: string; images: ImageContent[] }
			expect(result.text).toBe("[Image #1] check [Image #2]")
			expect(result.images).toHaveLength(2)
			// #1 is the clipboard paste, #2 the dropped webp — both keep the
			// inline numbers they attached under.
			expect(mockAddImage).toHaveBeenCalledWith(1, expect.objectContaining({ mimeType: "image/png" }))
			expect(mockAddImage).toHaveBeenCalledWith(2, expect.objectContaining({ mimeType: "image/webp" }))
		})

		it("vision-gate remove strips inline markers referencing the dropped image", async () => {
			const { pi, ctx, resolveDialog } = startGateSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)

			const resultP = callInput(pi, ctx, { text: "fix [Image #1] please", images: [], source: "interactive" })
			resolveDialog(0, { kind: "remove" })

			await expect(resultP).resolves.toEqual({ action: "transform", text: "fix please", images: [] })
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("vision-gate remove strips pending markers but keeps registry-referenced ones", async () => {
			const { pi, ctx, resolveDialog } = startGateSession()

			// Earlier turn: attach an image under #1 via the gate's switch path.
			const first = callInput(pi, ctx, { text: "earlier", images: [img("earlier-turn")], source: "interactive" })
			resolveDialog(0, { kind: "switch", model: SWITCH_TARGET })
			await first
			expect(registryStore.get(1)).toEqual(img("earlier-turn"))

			// Second turn: a typed reference to #1 plus a new pending drop #2.
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #2]")

			// Removing the images must strip #2's marker (its attachment is gone)
			// but leave the typed [Image #1] reference to the still-valid #1 alone.
			const second = callInput(pi, ctx, {
				text: "fix [Image #2] like [Image #1]",
				images: [],
				source: "interactive",
			})
			resolveDialog(1, { kind: "remove" })

			await expect(second).resolves.toEqual({ action: "transform", text: "fix like [Image #1]", images: [] })
		})

		it("vision-gate cancel retains the drop so a resubmit attaches it once", async () => {
			const { pi, ctx, custom, resolveDialog } = startGateSession()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			drop(p)

			const first = callInput(pi, ctx, { text: "fix [Image #1] please", images: [], source: "interactive" })
			resolveDialog(0, { kind: "cancel" })
			await expect(first).resolves.toEqual({ action: "handled" })
			expect(ctx.ui.setEditorText).toHaveBeenCalledWith("fix [Image #1] please")

			const retry = callInput(pi, ctx, { text: "fix [Image #1] please", images: [], source: "interactive" })
			expect(custom).toHaveBeenCalledTimes(2)
			resolveDialog(1, { kind: "switch", model: SWITCH_TARGET })
			const result = (await retry) as { action: string; text: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.text).toBe("fix [Image #1] please")
			expect(result.images).toHaveLength(1)
			expect(mockAddImage).toHaveBeenCalledTimes(1)
		})
	})

	describe("paste", () => {
		it("follows paste, alternate-screen and cursor changes, then disposes on submit", async () => {
			const capabilities = { ...getCapabilities() }
			try {
				setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
				const { editor } = makeEditor(makeBackspaceKeybindings())
				const altScreen = new TuiAltScreen(
					{ columns: 80, rows: 24, write: () => {}, hideCursor: () => {} } as never,
					false,
				)
				const host = mockGetSideChatHost()
				if (!host) throw new Error("side-chat host missing")
				const frame = frameOf(80, 24, [frameBox(editor, { x: 0, y: 18, width: 80, height: 6 })])
				Object.assign(host, {
					mainEditor: () => editor,
					mainEditorContainer: () => editor,
					ui: altScreen,
					frame: () => frame,
				})
				mockInsertTextAtPromptCursor.mockImplementation((text) => editor.handleInput(`\x1b[200~${text}\x1b[201~`))
				const pi = makeMockPi()
				clipboardImageExtension(pi)
				const ctx = makeMockCtx()
				startSession(pi, ctx)
				mockReadClipboardImage.mockResolvedValue({ bytes: Buffer.from([1, 2, 3, 4]), mimeType: "image/png" })
				pasteHandler?.()
				await settle()
				const base = Array.from({ length: 24 }, (_, row) => `chat row ${row}`)
				const draw = () => Reflect.get(altScreen, "compositeOverlays").call(altScreen, base, 80, 24) as string[]

				expect(draw().join("\n")).toContain("╭")
				mockPreviewAltScreenActive.value = false
				expect(draw()).toEqual(base)
				mockPreviewAltScreenActive.value = true
				expect(draw().join("\n")).toContain("╭")
				editor.handleInput(" ")
				expect(draw()).toEqual(base)
				editor.handleInput("\x7f")
				expect(draw().join("\n")).toContain("╭")

				await callInput(pi, ctx, { text: "[Image #1]", images: [img("first-turn")], source: "interactive" })
				expect(Reflect.get(altScreen, "overlayStack")).toHaveLength(0)
				expect(draw()).toEqual(base)
			} finally {
				setCapabilities(capabilities)
			}
		})

		it("inserts an inline [Image #N] marker at the cursor, continuing the session sequence", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)
			await callInput(pi, ctx, { text: "setup", images: [img("first-turn")], source: "interactive" })

			mockReadClipboardImage.mockResolvedValue({ bytes: Buffer.from([1, 2, 3, 4]), mimeType: "image/png" })
			pasteHandler?.()
			await settle()

			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #2]")
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(expect.stringContaining("📎 1 image"))
		})

		it("a paste whose marker was deleted attaches nothing — the draft rules", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue({ bytes: Buffer.from([1, 2, 3, 4]), mimeType: "image/png" })
			pasteHandler?.()
			await settle()
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #1]")

			// The draft the user submits has no marker (deleted by hand) — same
			// detach rules as dropped images: no silent re-attach.
			const result = await callInput(pi, ctx, { text: "just text", images: [], source: "interactive" })
			expect(result).toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("discards a clipboard paste whose read completes after the draft was submitted", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			// The clipboard read stays in flight while the user submits.
			let resolveRead: (value: { bytes: Uint8Array; mimeType: string } | null) => void = () => {}
			mockReadClipboardImage.mockReturnValue(
				new Promise((resolve) => {
					resolveRead = resolve
				}),
			)
			pasteHandler?.()
			await settle()
			await callInput(pi, ctx, { text: "ship it", images: [], source: "interactive" })

			resolveRead({ bytes: Buffer.from([1, 2, 3, 4]), mimeType: "image/png" })
			await settle()

			// Completing now would insert `[Image #N]` into the cleared editor and
			// silently attach the image to the NEXT message — discard + notice.
			expect(mockInsertTextAtPromptCursor).not.toHaveBeenCalled()
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("too late"), "info")
			// And nothing is pending for the next turn.
			const result = await callInput(pi, ctx, { text: "next", images: [], source: "interactive" })
			expect(result).toBeUndefined()
		})

		it("accepts the paste on a text-only model and shows the hint as an indicator segment, not a chat warning", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx({ model: TEXT_MODEL })
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue({
				bytes: Buffer.from([1, 2, 3, 4]),
				mimeType: "image/png",
			})

			pasteHandler?.()
			await settle()

			// Image accepted into pending; the text-only hint rides the 📎 indicator
			// (a chat warning cannot be retracted once the model switches).
			expect(mockSetPendingImageIndicator).toHaveBeenCalledWith(expect.stringContaining("📎 1 image"))
			expect(mockSetPendingImageIndicator).toHaveBeenCalledWith(expect.stringContaining("· ⚠ text-only"))
			expect(ctx.ui.notify).not.toHaveBeenCalled()
		})

		it("accepts the paste without the text-only segment on a vision model", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx({ model: VISION_MODEL })
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue({
				bytes: Buffer.from([1, 2, 3, 4]),
				mimeType: "image/png",
			})

			pasteHandler?.()
			await settle()
			const calls = mockSetPendingImageIndicator.mock.calls.map((call) => call[0])
			expect(calls).toContainEqual(expect.stringContaining("📎 1 image"))
			const last = calls.at(-1)
			expect(last).toContain("📎 1 image")
			expect(last).not.toContain("text-only")
			expect(ctx.ui.notify).not.toHaveBeenCalled()
		})

		it("warns when the paste used the degraded pasteboard fallback", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx({ model: VISION_MODEL })
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue({
				bytes: Buffer.from([1, 2, 3, 4]),
				mimeType: "image/png",
				degraded: true,
			})

			pasteHandler?.()
			await settle()

			expect(ctx.ui.notify).toHaveBeenCalledWith(
				"Pasted a lower-quality preview — the original file could not be read",
				"info",
			)
			expect(mockSetPendingImageIndicator).toHaveBeenCalledWith(expect.stringContaining("📎 1 image"))
		})

		it("model_select clears the text-only segment when the model gains vision", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			let liveModel: Model<Api> = TEXT_MODEL
			const ctx = makeMockCtx({
				model: undefined, // live getter below
			})
			Object.defineProperty(ctx, "model", { get: () => liveModel, configurable: true })
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue({
				bytes: Buffer.from([1, 2, 3, 4]),
				mimeType: "image/png",
			})
			pasteHandler?.()
			await settle()
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(expect.stringContaining("· ⚠ text-only"))

			// The vision gate's switch (or /model) fires model_select.
			liveModel = VISION_MODEL
			getHandler<unknown, void>(pi, "model_select")(void 0, ctx)

			const last = mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]
			expect(last).toContain("📎 1 image")
			expect(last).not.toContain("text-only")
		})

		it("pastes and submits one Darwin image without advertising a clipboard hint", async () => {
			Object.defineProperty(process, "platform", { value: "darwin" })
			const hasImage = vi.fn(() => true)
			const availableFormats = vi.fn(() => ["public.png", "public.file-url"])
			const getImageBinary = vi.fn(async () => [1, 2, 3, 4])
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage, availableFormats, getImageBinary },
				error: null,
			})
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue({
				bytes: Buffer.from([1, 2, 3, 4]),
				mimeType: "image/png",
			})
			pasteHandler?.()
			await settle()

			expect(mockReadClipboardImage).toHaveBeenCalledTimes(1)
			expect(mockSetPendingImageIndicator).toHaveBeenCalledWith(expect.stringContaining("📎 1 image"))
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #1]")

			const result = (await callInput(pi, ctx, { text: "[Image #1] look", images: [], source: "interactive" })) as {
				text: string
				images: ImageContent[]
			}
			expect(result.text).toBe("[Image #1] look")
			expect(result.images).toEqual([
				{ type: "image", data: Buffer.from([1, 2, 3, 4]).toString("base64"), mimeType: "image/png" },
			])
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(null)
			expect(hasImage).not.toHaveBeenCalled()
			expect(availableFormats).not.toHaveBeenCalled()
			expect(getImageBinary).not.toHaveBeenCalled()
			expect(mockExecFile).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(5_000)
			expect(mockReadClipboardImage).toHaveBeenCalledTimes(1)
			expect(hasImage).not.toHaveBeenCalled()
		})

		it("notifies when Darwin paste finds no image and does not start polling", async () => {
			const hasImage = vi.fn(() => false)
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage, availableFormats: () => ["public.file-url"] },
				error: null,
			})
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue(null)
			pasteHandler?.()
			await settle()

			expect(ctx.ui.notify).toHaveBeenCalledWith("No image found on clipboard", "info")
			expect(mockSetPendingImageIndicator).not.toHaveBeenCalledWith(expect.stringContaining("📎"))
			await vi.advanceTimersByTimeAsync(5_000)
			expect(mockReadClipboardImage).toHaveBeenCalledTimes(1)
			expect(mockGetNativeClipboard).toHaveBeenCalledTimes(1)
			expect(hasImage).not.toHaveBeenCalled()
			expect(mockExecFile).not.toHaveBeenCalled()
		})

		it("notifies when clipboard image support is unavailable and does not poll", async () => {
			mockGetNativeClipboard.mockReturnValue({ clipboard: null, error: "no addon" })
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			pasteHandler?.()
			await settle()

			expect(ctx.ui.notify).toHaveBeenCalledWith("Clipboard image support is not available: no addon", "warning")
			expect(mockReadClipboardImage).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(5_000)
			expect(mockGetNativeClipboard).toHaveBeenCalledTimes(1)
			expect(mockReadClipboardImage).not.toHaveBeenCalled()
			expect(mockExecFile).not.toHaveBeenCalled()
		})

		it("notifies when the clipboard read fails and does not retry", async () => {
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage: () => true, availableFormats: () => ["public.png", "public.file-url"] },
				error: null,
			})
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)

			mockReadClipboardImage.mockRejectedValue(new Error("pasteboard unavailable"))
			pasteHandler?.()
			await settle()

			expect(ctx.ui.notify).toHaveBeenCalledWith(
				"Clipboard image could not be read — corrupt or unsupported image data",
				"warning",
			)
			expect(mockSetPendingImageIndicator).not.toHaveBeenCalledWith(expect.stringContaining("📎"))
			await vi.advanceTimersByTimeAsync(5_000)
			expect(mockReadClipboardImage).toHaveBeenCalledTimes(1)
			expect(mockGetNativeClipboard).toHaveBeenCalledTimes(1)
			expect(mockExecFile).not.toHaveBeenCalled()
		})

		it("keeps the draft preview after a gate cancellation", async () => {
			const capabilities = { ...getCapabilities() }
			try {
				const { pi, ctx, resolveDialog } = startGateSession()
				const { draw } = await pasteDraftPreview()
				expect(draw().join("\n")).toContain("╭")

				const attempt = callInput(pi, ctx, { text: "[Image #1] hello", images: [], source: "interactive" })
				resolveDialog(0, { kind: "cancel" })
				await expect(attempt).resolves.toEqual({ action: "handled" })

				expect(draw().join("\n")).toContain("╭")
			} finally {
				setCapabilities(capabilities)
			}
		})

		it("pasted images flow through the gate and survive cancel exactly once", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)

			const dialogResolvers: Array<(result: unknown) => void> = []
			const custom = vi.fn(
				() =>
					new Promise((resolve) => {
						dialogResolvers.push(resolve)
					}),
			)
			const ctx = makeMockCtx({ model: TEXT_MODEL, ui: { custom: custom as ExtensionContext["ui"]["custom"] } })
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue({
				bytes: Buffer.from([9, 9, 9]),
				mimeType: "image/png",
			})
			pasteHandler?.()
			await settle()
			expect(mockInsertTextAtPromptCursor).toHaveBeenCalledWith("[Image #1]")

			// Submit: the gate opens.
			const resultP = callInput(pi, ctx, { text: "[Image #1] hello", images: [], source: "interactive" })
			expect(custom).toHaveBeenCalledTimes(1)
			dialogResolvers[0]?.({ kind: "cancel" })
			await expect(resultP).resolves.toEqual({ action: "handled" })

			// Resubmit the same draft: still one pasted image, gate reopens.
			const resultP2 = callInput(pi, ctx, { text: "[Image #1] hello", images: [], source: "interactive" })
			expect(custom).toHaveBeenCalledTimes(2)
			dialogResolvers[1]?.({ kind: "switch", model: SWITCH_TARGET })
			const result = (await resultP2) as { action: string; text: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
			expect(result.text).toBe("[Image #1] hello")
			expect(mockAddImage).toHaveBeenCalledTimes(1)
		})

		it("gate remove strips the pasted marker from the text", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const dialogResolvers: Array<(result: unknown) => void> = []
			const custom = vi.fn(
				() =>
					new Promise((resolve) => {
						dialogResolvers.push(resolve)
					}),
			)
			const ctx = makeMockCtx({ model: TEXT_MODEL, ui: { custom: custom as ExtensionContext["ui"]["custom"] } })
			startSession(pi, ctx)

			mockReadClipboardImage.mockResolvedValue({ bytes: Buffer.from([9, 9, 9]), mimeType: "image/png" })
			pasteHandler?.()
			await settle()

			const resultP = callInput(pi, ctx, { text: "[Image #1] hello", images: [], source: "interactive" })
			dialogResolvers[0]?.({ kind: "remove" })

			// The image is dropped and its inline marker is stripped — the marker
			// references an attachment that is gone.
			await expect(resultP).resolves.toEqual({ action: "transform", text: "hello", images: [] })
			expect(mockAddImage).not.toHaveBeenCalled()
		})
	})

	describe("acp submissions (rpc source)", () => {
		// ACP prompts arrive as input events with ctx.mode "rpc" (the ACP server
		// binds extensions with mode "rpc") + source "rpc" from
		// session.prompt(text, { source: "rpc", images }). The vision gate is
		// TUI-only (ctx.ui.custom is a no-op under ACP, so engaging it would
		// silently swallow the submission); ACP instead gets the server-level
		// drop + agent_message_chunk warning. These tests pin that the extension
		// never opens the gate for rpc submissions.
		it("passes rpc images through on a text-only model without engaging the vision gate", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx({ model: TEXT_MODEL, mode: "rpc" })
			startSession(pi, ctx)

			const images: ImageContent[] = [img("abc")]
			const result = (await callInput(pi, ctx, { text: "hi", images, source: "rpc" })) as {
				action: string
				text: string
				images: ImageContent[]
			}
			// Not "handled": the submission flows on with images preserved, so the
			// ACP server can apply its drop + warning for text-only models.
			expect(result.action).toBe("transform")
			expect(result.images).toEqual(images)
			expect(result.text).toBe("[Image #1] hi")
			expect(ctx.ui.custom).not.toHaveBeenCalled()
			expect(mockAddImage).toHaveBeenCalledWith(1, images[0])
		})

		it("passes rpc images through with markers on a vision model", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx({ model: VISION_MODEL, mode: "rpc" })
			startSession(pi, ctx)

			const images: ImageContent[] = [img("abc")]
			const result = (await callInput(pi, ctx, { text: "hi", images, source: "rpc" })) as {
				action: string
				text: string
				images: ImageContent[]
			}
			expect(result.action).toBe("transform")
			expect(result.text).toBe("[Image #1] hi")
			expect(result.images).toEqual(images)
			expect(ctx.ui.custom).not.toHaveBeenCalled()
		})

		it("does not re-attach registry images for typed [Image #N] text — markers are TUI-only", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)

			// TUI session registers image #1 through a normal submission.
			const tuiCtx = makeMockCtx()
			startSession(pi, tuiCtx)
			await callInput(pi, tuiCtx, { text: "look", images: [img("registered")], source: "interactive" })
			expect(registryStore.get(1)).toEqual(img("registered"))

			// On rpc, the same marker text must stay plain text: the inline
			// marker machinery (drop/paste/registry re-attach) is TUI-only.
			const rpcCtx = makeMockCtx({ mode: "rpc" })
			startSession(pi, rpcCtx, "new")
			const result = await callInput(pi, rpcCtx, { text: "[Image #1] describe it", images: [], source: "rpc" })
			expect(result).toBeUndefined()
			expect(mockAddImage).toHaveBeenCalledTimes(1)
			expect(mockResolveImageContentById).not.toHaveBeenCalled()
		})
	})

	describe("vision gate (interactive TUI, text-only model)", () => {
		it("opens the gate dialog on submit with images; cancel restores the exact draft", async () => {
			const { pi, ctx, custom, resolveDialog } = startGateSession()

			const images: ImageContent[] = [img("abc")]
			const resultP = callInput(pi, ctx, { text: "hello", images, source: "interactive" })
			expect(custom).toHaveBeenCalledTimes(1)
			resolveDialog(0, { kind: "cancel" })

			await expect(resultP).resolves.toEqual({ action: "handled" })
			expect(ctx.ui.setEditorText).toHaveBeenCalledWith("hello")
			// No markers, no registry, no counter mutation.
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("switch submits the images with markers on the new model", async () => {
			const { pi, ctx, resolveDialog } = startGateSession()

			const images: ImageContent[] = [img("abc")]
			const resultP = callInput(pi, ctx, { text: "hello", images, source: "interactive" })
			resolveDialog(0, { kind: "switch", model: SWITCH_TARGET })

			const result = (await resultP) as { action: string; text: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.text).toBe("[Image #1] hello")
			expect(result.images).toEqual(images)
			expect(mockAddImage).toHaveBeenCalledWith(1, images[0])
		})

		it("remove sends the original trimmed text without images or markers", async () => {
			const { pi, ctx, resolveDialog } = startGateSession()

			const resultP = callInput(pi, ctx, { text: "  hello  ", images: [img("abc")], source: "interactive" })
			resolveDialog(0, { kind: "remove" })

			await expect(resultP).resolves.toEqual({ action: "transform", text: "hello", images: [] })
			expect(mockAddImage).not.toHaveBeenCalled()
			// Pending attachments cleared and the indicator updated.
			expect(mockSetPendingImageIndicator.mock.calls.at(-1)?.[0]).toBeNull()
		})

		it("remove consumes the submission when the text is empty", async () => {
			const { pi, ctx, resolveDialog } = startGateSession()

			const resultP = callInput(pi, ctx, { text: "  ", images: [img("abc")], source: "interactive" })
			resolveDialog(0, { kind: "remove" })

			await expect(resultP).resolves.toEqual({ action: "handled" })
			expect(mockAddImage).not.toHaveBeenCalled()
		})

		it("incoming images survive cancel and submit exactly once on switch", async () => {
			const { pi, ctx, custom, resolveDialog } = startGateSession()

			const incoming: ImageContent[] = [img("drop")]
			const resultP = callInput(pi, ctx, { text: "hello", images: incoming, source: "interactive" })
			resolveDialog(0, { kind: "cancel" })
			await resultP

			// Resubmit the same draft with no new images: the retained incoming
			// image is still attached (the gate reopens with it).
			const resultP2 = callInput(pi, ctx, { text: "hello", images: [], source: "interactive" })
			expect(custom).toHaveBeenCalledTimes(2)
			resolveDialog(1, { kind: "switch", model: SWITCH_TARGET })
			const result = (await resultP2) as { action: string; text: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toEqual(incoming)
			expect(result.text).toBe("[Image #1] hello")
			expect(mockAddImage).toHaveBeenCalledTimes(1)
		})

		it("an edited draft refreshes path attachments while retaining incoming ones", async () => {
			const tmp = mkdtempSync(join(tmpdir(), "gate-edit-"))
			try {
				const pngA = join(tmp, "a.png")
				const pngB = join(tmp, "b.png")
				const pngBytes = Buffer.from(PNG_SIGNATURE)
				writeFileSync(pngA, pngBytes)
				writeFileSync(pngB, pngBytes)

				const { pi, ctx, custom, resolveDialog } = startGateSession()
				const incoming: ImageContent[] = [img("drop")]
				const resultP = callInput(pi, ctx, {
					text: `see ${pngA}`,
					images: incoming,
					source: "interactive",
				})
				resolveDialog(0, { kind: "cancel" })
				await resultP

				// The user edits the draft to reference b.png instead.
				const resultP2 = callInput(pi, ctx, { text: `see ${pngB}`, images: [], source: "interactive" })
				expect(custom).toHaveBeenCalledTimes(2)
				resolveDialog(1, { kind: "switch", model: SWITCH_TARGET })
				const result = (await resultP2) as { images: ImageContent[]; text: string }
				// incoming retained; path refreshed to b.png only
				expect(result.images).toHaveLength(2)
				expect(result.images[0]).toEqual(img("drop"))
				expect(result.text).toBe(`[Image #1] [Image #2] see ${pngB}`)
			} finally {
				rmSync(tmp, { recursive: true, force: true })
			}
		})

		it("sending an image-free edited draft discards cancelled path attachments", async () => {
			const tmp = mkdtempSync(join(tmpdir(), "gate-discard-"))
			try {
				const imagePath = join(tmp, "photo.png")
				writeFileSync(imagePath, Buffer.from(PNG_SIGNATURE))
				const { pi, ctx, custom, resolveDialog } = startGateSession()
				const originalText = `see ${imagePath}`
				const cancelled = callInput(pi, ctx, { text: originalText, source: "interactive" })
				resolveDialog(0, { kind: "cancel" })
				await expect(cancelled).resolves.toEqual({ action: "handled" })

				await expect(callInput(pi, ctx, { text: "plain message", source: "interactive" })).resolves.toBeUndefined()
				rmSync(imagePath)
				const retried = callInput(pi, ctx, { text: originalText, source: "interactive" })
				// Resolve an unexpected dialog too, so a regression cannot hang the test.
				if (custom.mock.calls.length > 1) resolveDialog(1, { kind: "cancel" })
				await expect(retried).resolves.toBeUndefined()
				expect(custom).toHaveBeenCalledTimes(1)
				expect(mockAddImage).not.toHaveBeenCalled()
			} finally {
				rmSync(tmp, { recursive: true, force: true })
			}
		})

		it("never opens the gate outside the interactive TUI boundary", async () => {
			const { pi, ctx, custom, resolveDialog } = startGateSession({ model: TEXT_MODEL, mode: "print" })

			// Non-TUI mode: existing behavior — attach with markers, no gate.
			const result = (await callInput(pi, ctx, {
				text: "hi",
				images: [img("abc")],
				source: "interactive",
			})) as { action: string; text: string }
			expect(result.action).toBe("transform")
			expect(result.text).toBe("[Image #1] hi")
			expect(custom).not.toHaveBeenCalled()
			void resolveDialog
		})

		it("a session change during the dialog discards the stale result without mutating state", async () => {
			const { pi, ctx, resolveDialog } = startGateSession()

			const resultP = callInput(pi, ctx, { text: "hello", images: [img("abc")], source: "interactive" })
			// The session is replaced while the dialog is open.
			const newCtx = makeMockCtx()
			startSession(pi, newCtx)

			resolveDialog(0, { kind: "switch", model: SWITCH_TARGET })

			// Stale: consumed without submitting to either session.
			await expect(resultP).resolves.toEqual({ action: "handled" })
			expect(mockAddImage).not.toHaveBeenCalled()
			expect(ctx.ui.setEditorText).not.toHaveBeenCalled()
		})

		it("prevents a second gate while a dialog is already open", async () => {
			const { pi, ctx, custom, resolveDialog } = startGateSession()

			const firstP = callInput(pi, ctx, { text: "one", images: [img("a")], source: "interactive" })
			expect(custom).toHaveBeenCalledTimes(1)

			const second = await callInput(pi, ctx, { text: "two", images: [img("b")], source: "interactive" })
			expect(second).toEqual({ action: "handled" })
			expect(ctx.ui.setEditorText).toHaveBeenCalledWith("two")
			expect(custom).toHaveBeenCalledTimes(1)

			resolveDialog(0, { kind: "cancel" })
			await expect(firstP).resolves.toEqual({ action: "handled" })
		})
	})

	describe("vision gate — streaming submissions", () => {
		it("keeps the draft preview when a submission is deferred during streaming", async () => {
			const capabilities = { ...getCapabilities() }
			try {
				const { pi, ctx } = startGateSession()
				const { draw } = await pasteDraftPreview()
				expect(draw().join("\n")).toContain("╭")

				await expect(
					callInput(pi, ctx, {
						text: "[Image #1] during stream",
						images: [],
						source: "interactive",
						streamingBehavior: "steer",
					}),
				).resolves.toEqual({ action: "handled" })

				expect(ctx.ui.setEditorText).toHaveBeenCalledWith("[Image #1] during stream")
				expect(draw().join("\n")).toContain("╭")
			} finally {
				setCapabilities(capabilities)
			}
		})

		it("restores the draft, notifies, and defers the dialog until the run finishes", async () => {
			const harness = startGateSession()
			const { pi, ctx, custom, resolveDialog } = harness

			const result = await callInput(pi, ctx, {
				text: "during stream",
				images: [img("abc")],
				source: "interactive",
				streamingBehavior: "steer",
			})
			expect(result).toEqual({ action: "handled" })
			expect(ctx.ui.setEditorText).toHaveBeenCalledWith("during stream")
			expect(ctx.ui.notify).toHaveBeenCalledWith(
				"text-only is text-only — switch available when generation finishes",
				"warning",
			)
			expect(custom).not.toHaveBeenCalled() // no dialog mid-stream

			// The run finishes: the deferred dialog opens.
			vi.mocked(ctx.ui.getEditorText).mockReturnValue("during stream")
			fireAgentEnd(harness)
			await vi.advanceTimersByTimeAsync(1)
			expect(custom).toHaveBeenCalledTimes(1)

			resolveDialog(0, { kind: "cancel" })
			await settle()
			// Cancel retained everything; a second agent_end must not reopen.
			fireAgentEnd(harness)
			await vi.advanceTimersByTimeAsync(1)
			expect(custom).toHaveBeenCalledTimes(1)
		})

		it("deferred switch keeps the draft; Enter then submits the images once", async () => {
			const harness = startGateSession()
			const { pi, ctx, resolveDialog } = harness
			void harness.custom

			await callInput(pi, ctx, {
				text: "during stream",
				images: [img("abc")],
				source: "interactive",
				streamingBehavior: "followUp",
			})
			vi.mocked(ctx.ui.getEditorText).mockReturnValue("during stream")
			fireAgentEnd(harness)
			await vi.advanceTimersByTimeAsync(1)

			resolveDialog(0, { kind: "switch", model: SWITCH_TARGET })
			await settle()

			// The user pressed Enter: the model is now vision-capable, so the normal
			// path merges the retained sources and submits exactly once.
			const liveCtx = makeMockCtx({ model: SWITCH_TARGET })
			const submitted = (await callInput(pi, liveCtx, {
				text: "during stream",
				images: [],
				source: "interactive",
			})) as { action: string; text: string; images: ImageContent[] }
			expect(submitted.action).toBe("transform")
			expect(submitted.text).toBe("[Image #1] during stream")
			expect(submitted.images).toEqual([img("abc")])
			expect(mockAddImage).toHaveBeenCalledTimes(1)
		})

		it("deferred remove suppresses path reattachment for one submission of the unchanged draft", async () => {
			const tmp = mkdtempSync(join(tmpdir(), "gate-defer-"))
			try {
				const pngPath = join(tmp, "a.png")
				writeFileSync(pngPath, Buffer.from(PNG_SIGNATURE))

				const harness = startGateSession()
				const { pi, ctx, custom, resolveDialog } = harness
				await callInput(pi, ctx, {
					text: `see ${pngPath}`,
					images: [],
					source: "interactive",
					streamingBehavior: "steer",
				})
				vi.mocked(ctx.ui.getEditorText).mockReturnValue(`see ${pngPath}`)
				fireAgentEnd(harness)
				await vi.advanceTimersByTimeAsync(1)

				resolveDialog(0, { kind: "remove" })
				await settle()

				// Next submission of the unchanged draft: text only, no reattachment,
				// no gate, no dialog.
				const next = await callInput(pi, ctx, { text: `see ${pngPath}`, images: [], source: "interactive" })
				expect(next).toBeUndefined()
				expect(mockAddImage).not.toHaveBeenCalled()
				expect(custom).toHaveBeenCalledTimes(1)

				// The suppression was consumed once: a further submission reattaches
				// (and the gate reopens).
				const after = callInput(pi, ctx, { text: `see ${pngPath}`, images: [], source: "interactive" })
				expect(custom).toHaveBeenCalledTimes(2)
				resolveDialog(1, { kind: "cancel" })
				await expect(after).resolves.toEqual({ action: "handled" })
			} finally {
				rmSync(tmp, { recursive: true, force: true })
			}
		})

		it("keeps deferred path suppression when a new attachment gate is cancelled", async () => {
			const tmp = mkdtempSync(join(tmpdir(), "gate-defer-cancel-"))
			try {
				const pngPath = join(tmp, "a.png")
				writeFileSync(pngPath, Buffer.from(PNG_SIGNATURE))
				const draft = `see ${pngPath}`
				const harness = startGateSession()
				const { pi, ctx, custom, resolveDialog } = harness

				await callInput(pi, ctx, {
					text: draft,
					images: [],
					source: "interactive",
					streamingBehavior: "steer",
				})
				vi.mocked(ctx.ui.getEditorText).mockReturnValue(draft)
				fireAgentEnd(harness)
				await vi.advanceTimersByTimeAsync(1)
				resolveDialog(0, { kind: "remove" })
				await settle()

				const incoming = img("new-incoming")
				const cancelled = callInput(pi, ctx, { text: draft, images: [incoming], source: "interactive" })
				expect(custom).toHaveBeenCalledTimes(2)
				resolveDialog(1, { kind: "cancel" })
				await expect(cancelled).resolves.toEqual({ action: "handled" })

				const accepted = callInput(pi, ctx, { text: draft, images: [], source: "interactive" })
				expect(custom).toHaveBeenCalledTimes(3)
				resolveDialog(2, { kind: "switch", model: SWITCH_TARGET })
				await expect(accepted).resolves.toMatchObject({
					action: "transform",
					images: [incoming],
				})
				expect(mockAddImage).toHaveBeenCalledTimes(1)
			} finally {
				rmSync(tmp, { recursive: true, force: true })
			}
		})

		it("a paste alone never arms the deferred dialog", async () => {
			const harness = startGateSession()
			fireAgentEnd(harness)
			await vi.advanceTimersByTimeAsync(1)
			expect(harness.custom).not.toHaveBeenCalled()
		})
	})

	describe("clipboard polling", () => {
		const POLL_MS = 1_000

		function screenshotClipboard() {
			const hasImage = vi.fn(() => true)
			const availableFormats = vi.fn(() => ["public.png", "public.file-url"])
			const getImageBinary = vi.fn(async () => [1, 2, 3])
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage, availableFormats, getImageBinary },
				error: null,
			})
			return { hasImage, availableFormats, getImageBinary }
		}

		function expectNoProbe(spies: ReturnType<typeof screenshotClipboard>): void {
			expect(spies.hasImage).not.toHaveBeenCalled()
			expect(spies.availableFormats).not.toHaveBeenCalled()
			expect(spies.getImageBinary).not.toHaveBeenCalled()
			expect(mockGetNativeClipboard).not.toHaveBeenCalled()
			expect(mockReadClipboardImage).not.toHaveBeenCalled()
			expect(mockExecFile).not.toHaveBeenCalled()
		}

		it("does not probe, read, or spawn while a Darwin TUI session idles", async () => {
			Object.defineProperty(process, "platform", { value: "darwin" })
			const spies = screenshotClipboard()
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx({ mode: "tui" })
			startSession(pi, ctx)

			await vi.advanceTimersByTimeAsync(POLL_MS * 5)
			await settle()

			expectNoProbe(spies)
			expect(mockSetPendingImageIndicator).not.toHaveBeenCalledWith("Image in clipboard · ctrl+v to paste")
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(null)
		})

		it("does not probe across idle or repeated Darwin ACP sessions", async () => {
			// ACP binds this extension with ctx.mode "rpc" (see bindAcpExtensions).
			Object.defineProperty(process, "platform", { value: "darwin" })
			const spies = screenshotClipboard()
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx({ mode: "rpc" })
			startSession(pi, ctx)
			await vi.advanceTimersByTimeAsync(POLL_MS * 5)
			expectNoProbe(spies)

			for (let i = 0; i < 3; i++) {
				startSession(pi, ctx)
				getHandler<unknown, void>(pi, "session_shutdown")(void 0, ctx)
			}
			startSession(pi, ctx)
			await vi.advanceTimersByTimeAsync(POLL_MS * 5)
			await settle()
			expectNoProbe(spies)
			getHandler<unknown, void>(pi, "session_shutdown")(void 0, ctx)
		})

		it("polls on Windows until shutdown and does not stack intervals", async () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			let present = false
			const hasImage = vi.fn(() => present)
			const availableFormats = vi.fn(() => [] as string[])
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage, availableFormats },
				error: null,
			})
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			try {
				startSession(pi, ctx)
				expect(hasImage).toHaveBeenCalledTimes(1)
				expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(null)

				present = true
				await vi.advanceTimersByTimeAsync(POLL_MS)
				expect(hasImage).toHaveBeenCalledTimes(2)
				expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith("Image in clipboard · ctrl+v to paste")

				hasImage.mockClear()
				startSession(pi, ctx)
				expect(hasImage).toHaveBeenCalledTimes(1)
				await vi.advanceTimersByTimeAsync(POLL_MS * 2)
				// One replacement interval: the initial probe plus two ticks, not two intervals' worth.
				expect(hasImage).toHaveBeenCalledTimes(3)

				const callsAtShutdown = hasImage.mock.calls.length
				getHandler<unknown, void>(pi, "session_shutdown")(void 0, ctx)
				await vi.advanceTimersByTimeAsync(POLL_MS * 5)
				expect(hasImage).toHaveBeenCalledTimes(callsAtShutdown)
				expect(mockExecFile).not.toHaveBeenCalled()
			} finally {
				getHandler<unknown, void>(pi, "session_shutdown")(void 0, ctx)
			}
		})

		it("shows the Windows hint for image formats hasImage() misses", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			const hasImage = vi.fn(() => false)
			const availableFormats = vi.fn(() => ["image/jpeg"])
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage, availableFormats },
				error: null,
			})
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)
			expect(hasImage).toHaveBeenCalledTimes(1)
			expect(availableFormats).toHaveBeenCalledTimes(1)
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith("Image in clipboard · ctrl+v to paste")
			expect(mockExecFile).not.toHaveBeenCalled()
			getHandler<unknown, void>(pi, "session_shutdown")(void 0, ctx)
		})

		it("stays on-demand on Linux", async () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			const spies = screenshotClipboard()
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			startSession(pi, makeMockCtx())
			await vi.advanceTimersByTimeAsync(POLL_MS * 5)
			expectNoProbe(spies)
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(null)
		})

		it("clears a stale proactive hint and pending image when the next session starts", async () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			mockGetNativeClipboard.mockReturnValue({
				clipboard: { hasImage: () => true, availableFormats: () => ["image/png"] },
				error: null,
			})
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const first = makeMockCtx()
			startSession(pi, first)
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith("Image in clipboard · ctrl+v to paste")

			mockReadClipboardImage.mockResolvedValue({
				bytes: Buffer.from([1, 2, 3]),
				mimeType: "image/png",
			})
			pasteHandler?.()
			await settle()
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(expect.stringContaining("📎 1 image"))

			Object.defineProperty(process, "platform", { value: "darwin" })
			mockGetNativeClipboard.mockClear()
			mockReadClipboardImage.mockClear()
			mockExecFile.mockClear()
			const spies = screenshotClipboard()
			const second = makeMockCtx()
			startSession(pi, second)
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(null)
			expectNoProbe(spies)

			await expect(callInput(pi, second, { text: "hello", images: [], source: "interactive" })).resolves.toBeUndefined()
			const submitted = await callInput(pi, second, {
				text: "next",
				images: [{ type: "image", mimeType: "image/png", data: "zzz" }],
				source: "interactive",
			})
			expect(submitted).toMatchObject({ action: "transform", text: "[Image #1] next" })
			expect(mockSetPendingImageIndicator).toHaveBeenLastCalledWith(null)
			expect(spies.hasImage).not.toHaveBeenCalled()
		})
	})

	describe("shared-process isolation (ACP) and resume", () => {
		const PNG_BYTES = Buffer.from(PNG_SIGNATURE)
		let tmpDir: string

		beforeEach(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "drop-img-acp-"))
		})

		afterEach(() => {
			rmSync(tmpDir, { recursive: true, force: true })
		})

		function drop(text: string): boolean {
			if (!dropHandler) throw new Error("drop handler not registered")
			return dropHandler(text, "/tmp")
		}

		function makeRpcCtx(): ExtensionContext {
			return makeMockCtx({
				mode: "rpc",
				sessionManager: { getSessionId: () => "rpc-session", getSessionDir: () => "" },
			})
		}

		it("a non-TUI session_start does not reset the TUI session's pending drops or numbering", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const tuiCtx = makeMockCtx()
			startSession(pi, tuiCtx)
			const p1 = join(tmpDir, "a.png")
			writeFileSync(p1, PNG_BYTES)
			expect(drop(p1)).toBe(true) // [Image #1]

			// The ACP server shares this process via shared extension factories:
			// an unrelated rpc session starting must not wipe the TUI session's
			// pending drops or restart its marker numbering.
			startSession(pi, makeRpcCtx(), "new")

			const p2 = join(tmpDir, "b.png")
			writeFileSync(p2, PNG_BYTES)
			expect(drop(p2)).toBe(true)
			expect(mockInsertTextAtPromptCursor).toHaveBeenLastCalledWith("[Image #2]")

			const result = (await callInput(pi, tuiCtx, {
				text: "[Image #1] and [Image #2]",
				images: [],
				source: "interactive",
			})) as { action: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(2)
		})

		it("an rpc submission does not see, park, or clear the TUI session's pending drops", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const tuiCtx = makeMockCtx()
			startSession(pi, tuiCtx)
			const p1 = join(tmpDir, "a.png")
			writeFileSync(p1, PNG_BYTES)
			expect(drop(p1)).toBe(true) // [Image #1], pending

			const rpcCtx = makeRpcCtx()
			startSession(pi, rpcCtx, "new")
			await callInput(pi, rpcCtx, { text: "hi", images: [img("acp-img")], source: "rpc" })

			// The TUI drop survived the rpc submit and still attaches by marker.
			const result = (await callInput(pi, tuiCtx, {
				text: "[Image #1]",
				images: [],
				source: "interactive",
			})) as { action: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)

			// TUI numbering was not renumbered by the rpc session's own #1.
			const p2 = join(tmpDir, "b.png")
			writeFileSync(p2, PNG_BYTES)
			expect(drop(p2)).toBe(true)
			expect(mockInsertTextAtPromptCursor).toHaveBeenLastCalledWith("[Image #2]")
		})

		it("resume keeps the registry and continues numbering instead of wiping (regression)", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)
			await callInput(pi, ctx, { text: "look", images: [img("registered")], source: "interactive" })
			expect(registryStore.get(1)).toEqual(img("registered"))
			mockClearSessionImages.mockClear()

			startSession(pi, ctx, "resume")
			expect(mockClearSessionImages).not.toHaveBeenCalled()

			// Numbering continues: a fresh drop takes #2, not a recycled #1 that
			// would silently overwrite the transcript's [Image #1] registry entry.
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			expect(drop(p)).toBe(true)
			expect(mockInsertTextAtPromptCursor).toHaveBeenLastCalledWith("[Image #2]")

			// The earlier turn's marker still re-attaches.
			const result = (await callInput(pi, ctx, {
				text: "[Image #1] again",
				images: [],
				source: "interactive",
			})) as { action: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
		})

		it("resume after a process restart continues numbering from the manifest restore", () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			// A relaunched process has no in-memory scope; the registry rebuilds
			// ids 1..3 from the on-disk manifest on session_start.
			mockRestoreSessionImages.mockReturnValue(3)
			startSession(pi, ctx, "resume")

			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			expect(drop(p)).toBe(true)
			expect(mockInsertTextAtPromptCursor).toHaveBeenLastCalledWith("[Image #4]")
		})

		it("session_shutdown frees the closing session's registry scope (memory only)", () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)
			getHandler<SessionShutdownEvent, void>(pi, "session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx)
			expect(mockRemoveSessionScope).toHaveBeenCalledWith("test-session")
		})

		it("a real editor backspace detaches without restoring the dropped path", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			expect(drop(p)).toBe(true) // [Image #1]

			const { editor } = makeEditor(makeBackspaceKeybindings())
			editor.onImageMarkersEdited = markersEdited
			editor.setText("fix [Image #1]")
			mockInsertTextAtPromptCursor.mockClear()
			mockInsertTextAtPromptCursor.mockImplementation((text: string) => editor.insertTextAtCursor(text))

			try {
				editor.handleInput("\x7f")
				expect(editor.getText()).toBe("fix ")
				expect(mockInsertTextAtPromptCursor).not.toHaveBeenCalled()
			} finally {
				mockInsertTextAtPromptCursor.mockReset()
			}

			await expect(
				callInput(pi, ctx, { text: "no image now", images: [], source: "interactive" }),
			).resolves.toBeUndefined()
			expect(mockAddImage).not.toHaveBeenCalled()

			// A path typed in a later draft is an explicit new attachment request.
			const second = (await callInput(pi, ctx, {
				text: `show ${p}`,
				images: [],
				source: "interactive",
			})) as { action: string; images: ImageContent[] }
			expect(second.action).toBe("transform")
			expect(second.images).toHaveLength(1)
		})

		it("bulk marker detaches share the no-insertion reconcile path", () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			startSession(pi, makeMockCtx())
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			expect(drop(p)).toBe(true)
			mockInsertTextAtPromptCursor.mockClear()

			// This guards against an unconditional restore. The real-editor
			// backspace test above is the regression test for the removed
			// atomic-only path insertion.
			markersEdited(new Set())
			expect(mockInsertTextAtPromptCursor).not.toHaveBeenCalled()
		})

		it("a first-start resume keeps drops made before session_start (no wipe)", async () => {
			__resetClipboardImageForTest()
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			// `--resume` relaunch: the prompt renders before session_start and
			// accepts the drop — the resume branch must not wipe it (36e7eb5e).
			expect(drop(p)).toBe(true) // [Image #1]
			startSession(pi, ctx, "resume")

			const result = (await callInput(pi, ctx, {
				text: "[Image #1] what's this?",
				images: [],
				source: "interactive",
			})) as { action: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
			expect(Buffer.from(result.images[0].data, "base64")).toEqual(readFileSync(p))
		})

		it("a first-start resume renumbers a pending drop that collides with a restored registry id", async () => {
			__resetClipboardImageForTest()
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			// The resumed session's manifest claims [Image #1] from an earlier turn.
			registryStore.set(1, img("oldturn"))
			mockRestoreSessionImages.mockReturnValue(1)
			// But the user already dropped a fresh image before session_start fired.
			const p = join(tmpDir, "cat.png")
			writeFileSync(p, PNG_BYTES)
			expect(drop(p)).toBe(true) // draft shows [Image #1] (mock insert)
			vi.mocked(ctx.ui.getEditorText).mockReturnValue("[Image #1]")

			startSession(pi, ctx, "resume")

			// The pending drop is renumbered above the restored range and its
			// draft marker rewritten — submitting the unchanged draft must not
			// silently attach the EARLIER turn's image.
			expect(ctx.ui.setEditorText).toHaveBeenCalledWith("[Image #2]")
			const result = (await callInput(pi, ctx, {
				text: "[Image #2]",
				images: [],
				source: "interactive",
			})) as { action: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
			expect(Buffer.from(result.images[0].data, "base64")).toEqual(readFileSync(p))
			expect(registryStore.get(1)).toEqual(img("oldturn"))
		})

		it("an rpc resume continues numbering from the restored manifest (no metadata/bytes desync)", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			// A relaunched ACP server: the manifest claims ids 1..2 but the
			// in-memory counter is gone. Attaching must continue at #3 — writing
			// #1 would skip the existing file and bind new metadata to old bytes.
			mockRestoreSessionImages.mockReturnValue(2)
			startSession(pi, makeRpcCtx(), "resume")
			const result = (await callInput(pi, makeRpcCtx(), {
				text: "hi",
				images: [img("new")],
				source: "rpc",
			})) as { action: string; text: string }
			expect(result.text).toBe("[Image #3] hi")
		})

		it("a cancelled vision gate retries only the surviving marker", async () => {
			const harness = startGateSession() // text-only model
			const p1 = join(tmpDir, "a.png")
			const p2 = join(tmpDir, "b.png")
			writeFileSync(p1, PNG_BYTES)
			writeFileSync(p2, PNG_BYTES)
			drop(p1) // [Image #1]
			markersEdited(new Set()) // detach without restoring its path
			drop(p2) // [Image #2], still pending

			const text = "[Image #2]"
			const first = callInput(harness.pi, harness.ctx, { text, images: [], source: "interactive" })
			harness.resolveDialog(0, { kind: "cancel" })
			await expect(first).resolves.toEqual({ action: "handled" })

			// The detached drop stays parked across cancellation; only the live
			// marker's image attaches when the unchanged draft is retried.
			const retry = callInput(harness.pi, harness.ctx, { text, images: [], source: "interactive" })
			harness.resolveDialog(1, { kind: "switch", model: SWITCH_TARGET })
			const result = (await retry) as { action: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			expect(result.images).toHaveLength(1)
			expect(Buffer.from(result.images[0].data, "base64")).toEqual(readFileSync(p2))
		})

		it("parks at most 5 detached drops, pruning the oldest", async () => {
			const pi = makeMockPi()
			clipboardImageExtension(pi)
			const ctx = makeMockCtx()
			startSession(pi, ctx)
			for (let i = 1; i <= 6; i++) {
				const p = join(tmpDir, `img${i}.png`)
				writeFileSync(p, PNG_BYTES)
				expect(drop(p)).toBe(true) // [Image #1]..[Image #6]
			}
			markersEdited(new Set()) // detach all six → #1 pruned (cap)
			markersEdited(new Set([1, 2, 3, 4, 5, 6])) // re-arm: only #2..#6 survive

			const result = (await callInput(pi, ctx, {
				text: "[Image #1] [Image #2] [Image #3] [Image #4] [Image #5] [Image #6]",
				images: [],
				source: "interactive",
			})) as { action: string; images: ImageContent[] }
			expect(result.action).toBe("transform")
			// #1 was pruned from removedDrops and never registered — prose.
			expect(result.images).toHaveLength(5)
		})
	})
})
