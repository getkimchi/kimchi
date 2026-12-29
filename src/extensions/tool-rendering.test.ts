import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
	AssistantMessageComponent,
	initTheme,
	type Theme,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent"

import {
	Container,
	getCapabilities,
	Image,
	ProcessTerminal,
	ScrollView,
	setCapabilities,
	setImageTranscoder,
	type TerminalCapabilities,
	Text,
	TuiAltScreen,
	TuiMainScreen,
	visibleWidth,
} from "@earendil-works/pi-tui"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
	loadThemeFromPath,
	setRegisteredThemes,
} from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"
import { liveTheme } from "../components/live-theme.js"
import { registerMcpCallLabelLookup } from "../shared/mcp-call-lookup.js"
import { collectImageMarkerRegions } from "../utils/image-marker.js"
import { __resetImageRegistryForTest, addImage } from "../utils/image-registry.js"
import { createContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { createSideChatHost } from "./__mocks__/side-chat-host.js"
import { createToolRenderContext } from "./__mocks__/tool-render-context.js"
import clipboardImageExtension, { __resetClipboardImageForTest } from "./clipboard-image.js"
import { FERMENT_V2_TOOL_NAMES } from "./ferment-v2/constants.js"
import { parseLocalPolicy } from "./pii-redaction/policy.js"
import { installVaultLifecycle, resetTokenVaults, tokenFor, vaultForSession } from "./pii-redaction/vault.js"
import { installSideChatHarnessPatch } from "./side-chat/harness.js"
import { __resetCheckinGate, recordGateBlockedToolCall } from "./todos/checkin-gate.js"
import {
	createToolOutputStore,
	makeMarker,
	resetToolOutputStoreForTests,
	setToolOutputStoreForTests,
	type ToolOutputStore,
} from "./tool-output-store.js"
import toolRenderingExtension, {
	claimRenderSession,
	createErrorTruncatingResultRenderer,
	explainRedactedEditFailure,
	formatToolTimer,
	frameToolBlockLines,
	GREP_NO_MATCHES_SENTINEL,
	getRenderSession,
	getToolElapsedMs,
	isHiddenToolBlockName,
	isMcpToolName,
	mcpCallLabelAndSummary,
	patchAssistantMessageRender,
	patchToolRenderCacheInvalidation,
	patchUserMessageRender,
	releaseRenderSession,
	removeImageChildren,
	splitLeadingOsc133Markers,
	summarizeMcpToolInvocationArgs,
	summarizeOpenAiToolCall,
	type ToolRenderContext,
	ToolText,
	toolHeader,
	withCheckinGateCollapse,
	withMarkerResolution,
	wrapMarkedLine,
} from "./tool-rendering.js"
import { __resetUserImagePreviewSettingsForTest, writeUserImagePreviewMode } from "./user-image-preview-settings.js"

const {
	mockOpenImageInDefaultViewer,
	mockCommandModifierPressed,
	mockPreviewTuiMode,
	mockPreviewAltScreenActive,
	previewAgentDir,
	getSideChatHostMock,
} = vi.hoisted(() => {
	const previewAgentDir = `${process.env.TMPDIR ?? process.env.TEMP ?? "."}/kimchi-tool-rendering-preview-${process.pid}`
	process.env.KIMCHI_CODING_AGENT_DIR = previewAgentDir
	process.env.PI_CODING_AGENT_DIR = previewAgentDir
	return {
		mockOpenImageInDefaultViewer: vi.fn(async () => {}),
		mockCommandModifierPressed: vi.fn(() => false),
		mockPreviewTuiMode: { value: "fullscreen" },
		mockPreviewAltScreenActive: { value: true },
		previewAgentDir,
		getSideChatHostMock: vi.fn(),
	}
})

vi.mock("open", () => ({ default: mockOpenImageInDefaultViewer }))
vi.mock("@earendil-works/pi-tui/dist/native-modifiers.js", () => ({
	isNativeModifierPressed: mockCommandModifierPressed,
}))
vi.mock("./side-chat/harness.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./side-chat/harness.js")>()
	return {
		...actual,
		getSideChatHost: getSideChatHostMock,
	}
})

const OSC133_A = "\x1b]133;A\x07"
const OSC133_B = "\x1b]133;B\x07"
const OSC133_C = "\x1b]133;C\x07"
const SGR_RE = new RegExp(`${"\x1b"}\\[[0-9;]*m`, "g")

const stripSgr = (line: string): string => line.replace(SGR_RE, "")

describe("paint substitution (pii-redaction token mode)", () => {
	beforeEach(() => {
		resetTokenVaults()
	})
	afterEach(() => {
		resetTokenVaults()
	})

	// Install the production vault lifecycle and fire its session_start for
	// one session id — exactly what sets the TUI paint vault (vaultForPaint)
	// that ToolText/toolHeader consult, without the whole extension.
	async function paintTokenFor(original: string): Promise<string> {
		const { api, emit } = createExtensionApi()
		installVaultLifecycle(api, () => true)
		await emit("session_start", {}, createContext({ sessionManager: { getSessionId: () => "paint" } }))
		const vault = vaultForSession("paint")
		if (!vault) throw new Error("paint vault missing")
		return tokenFor(vault, "EMAIL_ADDRESS", original)
	}

	it("ToolText substitutes vault-known tokens at construction and setText", async () => {
		const original = "[EMAIL_ADDRESS_14]"
		const token = await paintTokenFor(original)
		const view = new ToolText(`out: ${token}`)
		expect(view.render(60).join("\n")).toContain(`out: ${original}`)
		view.setText(`more ${token}`)
		expect(view.render(60).join("\n")).toContain(`more ${original}`)
	})

	it("toolHeader keeps the arg summary tokenized for byte-faithful tools (bash ran the literal token)", async () => {
		const original = "[EMAIL_ADDRESS_15]"
		const token = await paintTokenFor(original)
		const header = toolHeader("bash", `mail ${token}`, plainTheme, "● ")
		expect(header).toContain(`mail ${token}`)
		expect(header).not.toContain(original)
	})

	it("toolHeader mirrors execution for edit/write (EXEC_DEREF_TOOLS): originals are what lands", async () => {
		const original = "[EMAIL_ADDRESS_16]"
		const token = await paintTokenFor(original)
		const header = toolHeader("edit", `c.txt ${token}`, plainTheme, "● ", undefined, true)
		expect(header).toContain(`c.txt ${original}`)
		expect(header).not.toContain(token)
	})

	it("renders tokens verbatim with no vault (markers mode / post-restart)", () => {
		const view = new ToolText("out: [EMAIL_ADDRESS_99]")
		expect(view.render(60).join("\n")).toContain("out: [EMAIL_ADDRESS_99]")
	})

	it("explainRedactedEditFailure appends the redaction story to Could-not-find errors over token-shaped args", () => {
		// Fresh objects per case: the helper appends INTO the result, mirroring
		// the surrounding execute, which reassigns result.details in place.
		const base = () => ({
			isError: true as const,
			content: [
				{ type: "text" as const, text: "Could not find the exact text in c.txt. The old text must match exactly." },
			],
		})
		const out = explainRedactedEditFailure(base(), { oldText: "buyer [EMAIL_ADDRESS_9]" }, false)
		expect(out.content).toHaveLength(2)
		const note = out.content[1].text
		expect(note).toContain("redacted span")
		// The current policy key (#1830), with an example the settings parser accepts.
		expect(note).toContain('redaction.entities (e.g. {"EMAIL_ADDRESS": "off"})')
		const example = /\(e\.g\. (\{.*?\})\)/.exec(note)?.[1] ?? ""
		expect(parseLocalPolicy({ entities: JSON.parse(example) })).toEqual({ entities: { EMAIL_ADDRESS: "off" } })
		// A legacy excludedEntities list throws next to the policy keys, so it takes the type itself.
		expect(note).toContain("deprecated redaction.excludedEntities list, add the entity type to that list instead")
		// Markers-shaped args get the same guidance.
		const outMarker = explainRedactedEditFailure(base(), { oldText: "buyer [REDACTED-EMAIL_ADDRESS]" }, false)
		expect(outMarker.content).toHaveLength(2)
		// No shape, no guidance; and a SUCCESSFUL deref (file changed) stays quiet.
		expect(explainRedactedEditFailure(base(), { oldText: "plain" }, false).content).toHaveLength(1)
		expect(explainRedactedEditFailure(base(), { oldText: "buyer [EMAIL_ADDRESS_9]" }, true).content).toHaveLength(1)
		// Non-error results pass through untouched.
		const ok = { content: [] }
		expect(explainRedactedEditFailure(ok, { oldText: "x [EMAIL_ADDRESS_9]" }, false)).toBe(ok)
	})
})
const plainTheme = {
	fg: (_name: string, value: string) => value,
	bold: (value: string) => value,
} as unknown as Theme

describe("user message render patch", () => {
	beforeAll(() => {
		initTheme("default")
		patchUserMessageRender()
	})

	it("splits all leading OSC 133 markers from one-line user messages", () => {
		const line = `${OSC133_B}${OSC133_C}${OSC133_A}hello`

		expect(splitLeadingOsc133Markers(line)).toEqual({
			markers: `${OSC133_B}${OSC133_C}${OSC133_A}`,
			rest: "hello",
		})
	})

	it("keeps OSC 133 markers before the visible prompt prefix", () => {
		const lines = new UserMessageComponent("do we have unpushed commits?").render(80)

		expect(lines).toHaveLength(1)
		const { markers, rest } = splitLeadingOsc133Markers(lines[0])
		expect(markers).toBe(`${OSC133_B}${OSC133_C}${OSC133_A}`)
		expect(stripSgr(rest).startsWith(" ❯ do we have unpushed commits?")).toBe(true)
		expect(visibleWidth(lines[0])).toBe(80)
	})

	it("summarizes questionnaire calls from prompt fields", () => {
		const summary = summarizeOpenAiToolCall(
			"questionnaire",
			{ questions: [{ prompt: "Which improvement areas should this ferment include?" }] },
			plainTheme,
			(path) => path,
		)

		expect(summary).toBe("Which improvement areas should this ferment include?")
	})

	it("renders Skill tool with skill name when skill arg is provided", () => {
		const summary = summarizeOpenAiToolCall("Skill", { skill: "writing-plans" }, plainTheme, (path) => path)
		expect(summary).toBe("writing-plans")
	})

	it("renders Skill tool with name arg as primary", () => {
		const summary = summarizeOpenAiToolCall("Skill", { name: "test-skill" }, plainTheme, (path) => path)
		expect(summary).toBe("test-skill")
	})

	it("renders Skill tool with fallback when no name or skill arg", () => {
		const summary = summarizeOpenAiToolCall("Skill", {}, plainTheme, (path) => path)
		expect(summary).toBe("run skill")
	})
})

describe("user image previews", () => {
	const sessionId = "user-image-preview-test"
	function sizedPng(widthPx: number, heightPx: number): string {
		const data = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		)
		data.writeUInt32BE(widthPx, 16)
		data.writeUInt32BE(heightPx, 20)
		return data.toString("base64")
	}
	const png = sizedPng(800, 500)
	const secondPng = sizedPng(800, 500)
	let cacheDir: string
	let capabilities: TerminalCapabilities
	let harness: ReturnType<typeof createExtensionApi>
	let context: ReturnType<typeof createContext>

	beforeEach(async () => {
		__resetClipboardImageForTest()
		initTheme("default")
		patchUserMessageRender()
		capabilities = { ...getCapabilities() }
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
		cacheDir = mkdtempSync(join(tmpdir(), "kimchi-user-image-preview-"))
		rmSync(previewAgentDir, { recursive: true, force: true })
		mkdirSync(previewAgentDir, { recursive: true })
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", previewAgentDir)
		vi.stubEnv("PI_CODING_AGENT_DIR", previewAgentDir)
		__resetUserImagePreviewSettingsForTest()
		writeUserImagePreviewMode("on-click")
		mockPreviewTuiMode.value = "fullscreen"
		mockPreviewAltScreenActive.value = true
		const { host } = createSideChatHost()
		vi.mocked(host.isFullscreen).mockImplementation(() => mockPreviewTuiMode.value === "fullscreen")
		vi.mocked(host.isUserImagePreviewFullscreen).mockImplementation(
			() => mockPreviewTuiMode.value === "fullscreen" && mockPreviewAltScreenActive.value,
		)
		getSideChatHostMock.mockReturnValue(host)
		mockCommandModifierPressed.mockReset().mockReturnValue(false)
		mockOpenImageInDefaultViewer.mockReset().mockResolvedValue(undefined)
		harness = createExtensionApi()
		clipboardImageExtension(harness.api)
		toolRenderingExtension(harness.api)
		context = createContext({
			sessionManager: { getSessionId: () => sessionId, getSessionDir: () => cacheDir },
		})
		await harness.emit("session_start", { reason: "start" }, context)
	})

	afterEach(async () => {
		setRegisteredThemes([])
		await harness.emit("session_shutdown", {}, context)
		setCapabilities(capabilities)
		rmSync(cacheDir, { recursive: true, force: true })
		rmSync(previewAgentDir, { recursive: true, force: true })
		__resetImageRegistryForTest()
		__resetClipboardImageForTest()
		setImageTranscoder(undefined)
		__resetUserImagePreviewSettingsForTest()
		vi.unstubAllEnvs()
	})

	function clickAt(component: UserMessageComponent, x: number, y: number, width = 80, ctrl = false) {
		const height = component.render(width).length
		return component.handleMouse({
			type: "click",
			button: "left",
			x,
			y,
			screenX: x,
			screenY: y,
			width,
			height,
			shift: false,
			alt: false,
			ctrl,
		})
	}

	function clickMarker(component: UserMessageComponent, marker = "[Image #1]", width = 80, ctrl = false) {
		const lines = component.render(width)
		const y = lines.findIndex((line) => line.includes(marker))
		const plain = stripSgr(lines[y] ?? "")
			.replaceAll(OSC133_A, "")
			.replaceAll(OSC133_B, "")
			.replaceAll(OSC133_C, "")
		return clickAt(component, plain.indexOf(marker), y, width, ctrl)
	}

	it("suppresses sent previews in normal-screen output and restores them on resume", () => {
		writeUserImagePreviewMode("always")
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(true)

		mockPreviewAltScreenActive.value = false
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
		mockPreviewAltScreenActive.value = true
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(true)
	})

	it("shows sent previews only in fullscreen across live mode switches", () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		expect(clickMarker(component)).toMatchObject({ handled: true })
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(true)

		mockPreviewTuiMode.value = "regular"
		const regularLines = component.render(80)
		expect(regularLines.some((line) => line.includes("\x1b_G"))).toBe(false)
		expect(regularLines.some((line) => line.includes("╭"))).toBe(false)
		expect(stripSgr(regularLines.join("\n"))).toContain("[Image #1] inspect this")
		expect(regularLines).toHaveLength(1)
		clickMarker(component)
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)

		mockPreviewTuiMode.value = "fullscreen"
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(true)
		mockPreviewTuiMode.value = "regular"
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
	})

	it("keeps a mounted tool image in the first frame through fullscreen stop and start", () => {
		vi.stubEnv("TERM_PROGRAM", "iTerm.app")
		vi.stubEnv("TERM_PROGRAM_VERSION", "3.7.7")
		vi.stubEnv("TERM", "xterm-256color")
		vi.stubEnv("PI_IMAGE_PROTOCOL", undefined)
		vi.stubEnv("TMUX", undefined)
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: false })
		const altScreen = new TuiAltScreen(
			{ columns: 80, rows: 40, write: () => {}, hideCursor: () => {}, showCursor: () => {} } as never,
			false,
		)
		Reflect.get(altScreen, "beforeTerminalStart").call(altScreen)
		const component = new ToolExecutionComponent("bash", "tool-image", {}, {}, undefined, altScreen, "/tmp")
		component.updateResult({ content: [{ type: "image", data: png, mimeType: "image/png" }], isError: false })
		const content = new Container()
		content.addChild(component)
		content.addChild(new Text("BELOW"))
		altScreen.setLayoutRoot(content)
		altScreen.renderNow()
		const mountedImage = Reflect.get(component, "imageComponents")[0] as object | undefined
		const belowRow = altScreen.getScreenLines().findIndex((line) => line.includes("BELOW"))
		expect(mountedImage).toBeDefined()
		expect(belowRow).toBeGreaterThanOrEqual(0)

		Reflect.get(altScreen, "beforeTerminalStop").call(altScreen, { preserveScreen: true })
		Reflect.get(altScreen, "afterTerminalStop").call(altScreen, { preserveScreen: true })
		expect(getCapabilities().images).toBe("iterm2")
		Reflect.get(altScreen, "beforeTerminalStart").call(altScreen)
		altScreen.renderNow()
		const firstFrame = altScreen.getScreenLines()

		expect(Reflect.get(component, "imageComponents")[0]).toBe(mountedImage)
		expect(firstFrame.some((line) => line.includes("\x1b_G"))).toBe(true)
		expect(firstFrame.findIndex((line) => line.includes("BELOW"))).toBe(belowRow)
		Reflect.get(altScreen, "beforeTerminalStop").call(altScreen, { preserveScreen: true })
		Reflect.get(altScreen, "afterTerminalStop").call(altScreen, { preserveScreen: true })
	})

	it.each([
		{ prefix: "日本語日本語日本語 ", startX: 22 },
		{ prefix: "👍 ", startX: 6 },
	])("hits only sent marker terminal cells after $prefix", ({ prefix, startX }) => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent(`${prefix}[Image #1]`)
		const y = component.render(80).findIndex((line) => line.includes("[Image #1]"))

		clickAt(component, startX - 1, y)
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
		clickAt(component, startX + 10, y)
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
		expect(clickAt(component, startX, y)).toMatchObject({ handled: true })
		expect(clickAt(component, startX + 9, y)).toMatchObject({ handled: true })
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(true)
	})

	it("supports clicks on both halves of a space-wrapped marker in a real user message", () => {
		addImage(sessionId, 12, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #12] following text")
		const width = 12
		const lines = component.render(width)
		const firstRow = lines.findIndex((line) => line.includes("[Image"))
		const secondRow = lines.findIndex((line) => line.includes("#12]"))
		expect(firstRow).toBeGreaterThanOrEqual(0)
		expect(secondRow).toBeGreaterThan(firstRow)

		const plain = (line: string) =>
			stripSgr(line).replaceAll(OSC133_A, "").replaceAll(OSC133_B, "").replaceAll(OSC133_C, "")
		expect(clickAt(component, plain(lines[firstRow] ?? "").indexOf("[Image"), firstRow, width)).toMatchObject({
			handled: true,
		})
		const firstPreview = component.render(width).find((line) => line.includes("\x1b_G"))
		expect(firstPreview).toBeDefined()

		expect(clickAt(component, plain(lines[secondRow] ?? "").indexOf("#12]"), secondRow, width)).toMatchObject({
			handled: true,
		})
		expect(component.render(width).find((line) => line.includes("\x1b_G"))).toContain("c=")
	})

	it("cycles a marker from collapsed to small to expanded and back on clicks", () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
		expect(stripSgr(component.render(80).join("\n"))).toContain("[Image #1] inspect this")

		expect(clickMarker(component)).toMatchObject({ handled: true })
		const smallImage = component.render(80).find((line) => line.includes("\x1b_G"))
		expect(smallImage).toContain("c=26")
		expect(component.render(80).indexOf(smallImage ?? "")).toBeGreaterThan(0)

		expect(clickAt(component, 1, component.render(80).indexOf(smallImage ?? ""))).toMatchObject({ handled: true })
		expect(component.render(80).find((line) => line.includes("\x1b_G"))).toContain("c=74")

		expect(clickMarker(component)).toMatchObject({ handled: true })
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)

		writeUserImagePreviewMode("always")
		expect(component.render(80).find((line) => line.includes("\x1b_G"))).toContain("c=26")
	})

	it("enlarges only the clicked gallery image and transfers or clears the expansion", () => {
		writeUserImagePreviewMode("always")
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		addImage(sessionId, 2, { type: "image", data: secondPng, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] [Image #2]")
		const cells = () => {
			const lines = component.render(80)
			const row = lines.findIndex((line) => line.includes("╭"))
			const topBorder = stripSgr(lines[row] ?? "")
			return {
				row,
				cells: [...topBorder.matchAll(/╭(─*)╮/g)].map((match) => ({
					start: match.index,
					width: (match[1]?.length ?? 0) + 2,
				})),
			}
		}
		const clickCell = (index: number) => {
			const rendered = cells()
			const cell = rendered.cells[index]
			if (!cell) throw new Error(`missing preview cell ${index}`)
			expect(clickAt(component, cell.start + 1, rendered.row)).toMatchObject({ handled: true })
			return cells().cells.map(({ width }) => width)
		}

		expect(cells().cells.map(({ width }) => width)).toEqual([28, 28])
		expect(clickCell(0)).toEqual([49, 28])
		expect(clickCell(1)).toEqual([28, 49])
		expect(clickCell(1)).toEqual([28, 28])
	})

	it("transfers expansion between visible on-click previews before collapsing the second", () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		addImage(sessionId, 2, { type: "image", data: secondPng, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] [Image #2]")
		clickMarker(component, "[Image #1]")
		clickMarker(component, "[Image #2]")
		const cells = () => {
			const lines = component.render(80)
			const row = lines.findIndex((line) => line.includes("╭"))
			return {
				row,
				cells: [...stripSgr(lines[row] ?? "").matchAll(/╭(─*)╮/g)].map((match) => ({
					start: match.index,
					width: (match[1]?.length ?? 0) + 2,
				})),
			}
		}
		const clickCell = (index: number) => {
			const rendered = cells()
			const cell = rendered.cells[index]
			if (!cell) throw new Error(`missing on-click preview cell ${index}`)
			expect(clickAt(component, cell.start + 1, rendered.row)).toMatchObject({ handled: true })
			return cells().cells.map(({ width }) => width)
		}

		expect(cells().cells.map(({ width }) => width)).toEqual([28, 28])
		expect(clickCell(0)).toEqual([49, 28])
		expect(clickCell(1)).toEqual([28, 49])
		expect(clickCell(1)).toEqual([28])
	})

	it("reuses sent on-click images when reveal cycles return to small and expanded previews", () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 40, write: () => {} } as never, false)
		const draw = () => {
			const output = Reflect.get(altScreen, "prepareKittyScreen")
				.call(altScreen, component.render(80))
				.lines.join("\n") as string
			return {
				tx: output.match(/a=T/g)?.length ?? 0,
				placements: output.match(/a=p/g)?.length ?? 0,
			}
		}
		const counts = [draw()]
		clickMarker(component)
		counts.push(draw())
		clickMarker(component)
		counts.push(draw())
		clickMarker(component)
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
		counts.push(draw())
		clickMarker(component)
		counts.push(draw())
		clickMarker(component)
		counts.push(draw())

		expect(counts.map(({ tx }) => tx)).toEqual([0, 1, 1, 0, 0, 0])
		expect(counts.map(({ placements }) => placements)).toEqual([0, 0, 0, 0, 1, 1])
	})

	it("reuses sent image uploads across repeated expansion clicks", () => {
		writeUserImagePreviewMode("always")
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		addImage(sessionId, 2, { type: "image", data: secondPng, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] [Image #2]")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 40, write: () => {} } as never, false)
		const draw = () => {
			const lines = Reflect.get(altScreen, "prepareKittyScreen").call(altScreen, component.render(80)).lines as string[]
			const output = lines.join("\n")
			return {
				transmissions: output.match(/a=T/g)?.length ?? 0,
				placements: output.match(/a=p/g)?.length ?? 0,
			}
		}
		const clickFirst = () => {
			const lines = component.render(80)
			clickAt(
				component,
				1,
				lines.findIndex((line) => line.includes("╭")),
			)
		}

		const counts = [draw()]
		clickFirst()
		counts.push(draw())
		clickFirst()
		counts.push(draw())
		clickFirst()
		counts.push(draw())

		expect(counts.map(({ transmissions }) => transmissions)).toEqual([2, 1, 0, 0])
		expect(counts.map(({ placements }) => placements)).toEqual([0, 1, 2, 2])
	})

	it("recolours sent previews after a theme switch without resending image data", () => {
		writeUserImagePreviewMode("always")
		const themesDir = fileURLToPath(new URL("../../themes/", import.meta.url))
		setRegisteredThemes(["dark", "light"].map((name) => loadThemeFromPath(`${themesDir}${name}.json`, "truecolor")))
		initTheme("dark")
		const darkTheme = liveTheme()
		if (!darkTheme) throw new Error("dark preview theme missing")
		vi.spyOn(darkTheme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 40, write: () => {} } as never, false)
		const draw = () => {
			const lines = component.render(80)
			const prepared = Reflect.get(altScreen, "prepareKittyScreen").call(altScreen, lines).lines as string[]
			return {
				lines,
				transmissions: prepared.join("\n").match(/a=T/g)?.length ?? 0,
				placements: prepared.join("\n").match(/a=p/g)?.length ?? 0,
			}
		}

		const dark = draw()
		expect(dark.lines.join("\n")).toContain("<dim>╭")
		expect(dark).toMatchObject({ transmissions: 1, placements: 0 })

		initTheme("light")
		const lightTheme = liveTheme()
		if (!lightTheme) throw new Error("light preview theme missing")
		vi.spyOn(lightTheme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		const light = draw()
		expect(light.lines.join("\n")).toContain("<borderMuted>╭")
		expect(light.lines.join("\n")).not.toContain("<dim>╭")
		expect(light).toMatchObject({ transmissions: 0, placements: 1 })
	})

	it("emits pointer and theme only on hover changes and clears on leave, scroll, and fullscreen stop", async () => {
		writeUserImagePreviewMode("always")
		expect(installSideChatHarnessPatch()).toBe(true)
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		addImage(sessionId, 2, { type: "image", data: secondPng, mimeType: "image/png" })
		const first = new UserMessageComponent("[Image #1] first")
		const second = new UserMessageComponent("[Image #2] second")
		const write = vi.fn()
		const altScreen = new TuiAltScreen(
			{
				columns: 130,
				rows: 42,
				write,
				hideCursor: () => {},
				showCursor: () => {},
				start: () => {},
				stop: () => {},
			} as never,
			false,
		)
		Reflect.set(altScreen, "altScreenActive", true)
		const host = getSideChatHostMock()
		Object.assign(host, { ui: altScreen })
		const theme = liveTheme()
		if (!theme) throw new Error("preview theme missing")
		vi.spyOn(theme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		const firstLines = first.render(80)
		const secondLines = second.render(80)
		const bright = "<accent>╭"
		expect(firstLines.join("\n")).not.toContain(bright)
		expect(secondLines.join("\n")).not.toContain(bright)
		const imageRow = firstLines.findIndex((line) => line.includes("╭"))
		const spacerRows = Array.from({ length: Math.max(0, 30 - firstLines.length) }, () => "")
		const content = new Container()
		content.addChild(first)
		content.addChild(new Text(spacerRows.map(() => "spacer").join("\n")))
		content.addChild(second)
		const transcript = new ScrollView(content, { follow: "none", primary: true })
		altScreen.setLayoutRoot(transcript)
		altScreen.renderNow()
		const mouse = (x: number, y: number, button = 32, release = false) => {
			const sgrButton = button === 32 ? 35 : button
			Reflect.get(altScreen, "handleViewportInput").call(
				altScreen,
				`\x1b[<${sgrButton};${x + 1};${y + 1}${release ? "m" : "M"}`,
			)
		}
		const pointerWrites = () => write.mock.calls.map(([value]) => value).filter((value) => value.includes("]22;"))
		const marker = collectImageMarkerRegions(firstLines)[0]
		if (!marker) throw new Error("sent marker region missing")
		mouse(marker.startX, marker.startY)
		expect(first.render(80).join("\n")).not.toContain(bright)
		expect(pointerWrites()).toEqual(["\x1b]22;pointer\x07"])
		expect(Reflect.get(altScreen, "handleViewportInput").call(altScreen, "\x1b[5~")).toEqual({ consume: true })
		expect(pointerWrites()).toEqual(["\x1b]22;pointer\x07", "\x1b]22;default\x07"])
		mouse(marker.startX, marker.startY)
		expect(pointerWrites()).toEqual(["\x1b]22;pointer\x07", "\x1b]22;default\x07", "\x1b]22;pointer\x07"])
		write.mockClear()
		mouse(
			1,
			firstLines.findIndex((line) => line.includes("╭")),
			32,
		)
		expect(first.render(80).join("\n")).toContain(bright)
		expect(second.render(80).join("\n")).not.toContain(bright)
		expect(pointerWrites()).toEqual(["\x1b]22;pointer\x07"])

		mouse(1, imageRow, 0)
		expect(first.render(80).join("\n")).toContain(bright)
		mouse(1, imageRow, 0, true)
		expect(first.render(80).join("\n")).toContain(bright)
		expect(first.render(80).find((line) => line.includes("\x1b_G"))).toContain("c=74")
		mouse(1, imageRow, 0)
		expect(first.render(80).join("\n")).toContain(bright)
		mouse(1, imageRow, 0, true)
		expect(first.render(80).join("\n")).toContain(bright)
		expect(pointerWrites()).toEqual(["\x1b]22;pointer\x07"])

		mouse(
			2,
			firstLines.findIndex((line) => line.includes("╭")),
			32,
		)
		expect(pointerWrites()).toHaveLength(1)

		mouse(1, 32 + secondLines.findIndex((line) => line.includes("╭")), 32)
		expect(first.render(80).join("\n")).not.toContain(bright)
		expect(second.render(80).join("\n")).toContain(bright)
		expect(pointerWrites()).toEqual(["\x1b]22;pointer\x07", "\x1b]22;pointer\x07"])
		mouse(79, 29, 32)
		expect(second.render(80).join("\n")).not.toContain(bright)
		expect(pointerWrites().at(-1)).toBe("\x1b]22;default\x07")

		mouse(1, 32 + secondLines.findIndex((line) => line.includes("╭")), 32)
		Reflect.get(altScreen, "routeWheel").call(altScreen, { x: 1, y: 30 }, 1)
		expect(pointerWrites().at(-1)).toBe("\x1b]22;default\x07")

		const keyboardScrollClearsHover = (data: string) => {
			mouse(1, 32 + secondLines.findIndex((line) => line.includes("╭")), 32)
			const defaultsBefore = pointerWrites().filter((value) => value === "\x1b]22;default\x07").length
			expect(Reflect.get(altScreen, "handleViewportInput").call(altScreen, data)).toEqual({ consume: true })
			expect(second.render(80).join("\n")).not.toContain(bright)
			expect(pointerWrites().filter((value) => value === "\x1b]22;default\x07")).toHaveLength(defaultsBefore + 1)
		}
		keyboardScrollClearsHover("\x1b[5~")
		keyboardScrollClearsHover("\x1b[1;5A")
		keyboardScrollClearsHover("\x1b[1;5B")

		mouse(1, 32 + secondLines.findIndex((line) => line.includes("╭")), 32)
		vi.mocked(host.modalDialog).mockReturnValueOnce({ render: () => [], invalidate: () => {} })
		mouse(1, 32 + secondLines.findIndex((line) => line.includes("╭")), 32)
		expect(second.render(80).join("\n")).not.toContain(bright)
		expect(pointerWrites().at(-1)).toBe("\x1b]22;default\x07")

		mouse(1, 32 + secondLines.findIndex((line) => line.includes("╭")), 32)
		Reflect.get(altScreen, "afterTerminalStop").call(altScreen, { preserveScreen: true })
		expect(pointerWrites().at(-1)).toBe("\x1b]22;default\x07")

		mouse(1, 32 + secondLines.findIndex((line) => line.includes("╭")), 32)
		await harness.emit("session_shutdown", {}, context)
		expect(pointerWrites().at(-1)).toBe("\x1b]22;default\x07")
	})

	it("falls back to the unclickable message after a preview drawing failure and recovers later", () => {
		writeUserImagePreviewMode("always")
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		mockPreviewAltScreenActive.value = false
		const expected = new UserMessageComponent("[Image #1] inspect this").render(80)
		mockPreviewAltScreenActive.value = true
		const component = new UserMessageComponent("[Image #1] inspect this")
		const report = vi.spyOn(console, "warn").mockImplementation(() => {})
		const failure = vi.spyOn(Image.prototype, "render").mockImplementation(() => {
			throw new Error("preview drawing failed")
		})
		try {
			expect(component.render(80)).toEqual(expected)
			expect(component.render(80)).toEqual(expected)
			expect(stripSgr(component.render(80).join("\n"))).toContain("[Image #1] inspect this")
			expect(clickAt(component, 4, 0)).not.toMatchObject({ handled: true })
			expect(report).toHaveBeenCalledTimes(1)

			failure.mockRestore()
			expect(component.render(81).some((line) => line.includes("\x1b_G"))).toBe(true)
		} finally {
			failure.mockRestore()
			report.mockRestore()
		}
	})

	it("rebuilds cached sent images for width and protocol changes and invalidation", () => {
		writeUserImagePreviewMode("always")
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		const kittyIds = (lines: readonly string[]) =>
			[...lines.join("\n").matchAll(new RegExp(`${"\x1b"}_G[^;]*?i=(\\d+)(?:,|;)`, "g"))].map((match) => match[1])
		const initialIds = kittyIds(component.render(80))
		const resizedIds = kittyIds(component.render(100))
		expect(initialIds).toHaveLength(1)
		expect(resizedIds).toHaveLength(1)
		expect(resizedIds).not.toEqual(initialIds)

		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: false })
		expect(component.render(100).join("\n")).toContain("\x1b]1337;File=")
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
		const protocolIds = kittyIds(component.render(100))
		expect(protocolIds).toHaveLength(1)
		expect(protocolIds).not.toEqual(resizedIds)

		component.invalidate()
		const invalidatedIds = kittyIds(component.render(100))
		expect(invalidatedIds).toHaveLength(1)
		expect(invalidatedIds).not.toEqual(protocolIds)
	})

	it("rebuilds expanded sent previews on a height-only terminal resize", () => {
		writeUserImagePreviewMode("always")
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		const row = component.render(80).findIndex((line) => line.includes("╭"))
		expect(clickAt(component, 1, row)).toMatchObject({ handled: true })
		const initialHeight = component.render(80).length

		Object.assign(getSideChatHostMock().ui.terminal, { rows: 30 })

		expect(component.render(80).length).toBeLessThan(initialHeight)
	})

	it("does not resolve collapsed on-click images until a marker reveals one", async () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const registry = await import("../utils/image-registry.js")
		const resolver = vi.spyOn(registry, "resolveImageContentById")
		try {
			const component = new UserMessageComponent("[Image #1] inspect this")
			expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
			expect(resolver).not.toHaveBeenCalled()

			expect(clickMarker(component)).toMatchObject({ handled: true })
			expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(true)
			expect(resolver).toHaveBeenCalledOnce()
			expect(resolver).toHaveBeenCalledWith(sessionId, 1)
		} finally {
			resolver.mockRestore()
		}
	})

	it("resolves only the three drawn always-mode images, not the +2 overflow", async () => {
		writeUserImagePreviewMode("always")
		for (const id of [1, 2, 3, 4, 5]) {
			addImage(sessionId, id, { type: "image", data: png, mimeType: "image/png" })
		}
		const registry = await import("../utils/image-registry.js")
		const resolver = vi.spyOn(registry, "resolveImageContentById")
		try {
			const component = new UserMessageComponent("[Image #1] [Image #2] [Image #3] [Image #4] [Image #5]")
			const lines = component.render(80)
			const imageLine = lines.find((line) => line.includes("\x1b_G"))

			expect(imageLine?.split("\x1b_G")).toHaveLength(4)
			expect(lines.join("\n")).toContain("+2 images")
			expect(resolver.mock.calls.map(([, id]) => id)).toEqual([3, 4, 5])
		} finally {
			resolver.mockRestore()
		}
	})

	it.each([
		{ name: "native Command", nativeCommand: true, ctrl: false },
		{ name: "Ctrl", nativeCommand: false, ctrl: true },
	])("opens a sent image with the default viewer on $name click", async ({ nativeCommand, ctrl }) => {
		const entry = addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		mockCommandModifierPressed.mockReturnValue(nativeCommand)

		expect(clickMarker(component, "[Image #1]", 80, ctrl)).toMatchObject({ handled: true })
		await vi.waitFor(() => expect(mockOpenImageInDefaultViewer).toHaveBeenCalledWith(entry.path))
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)

		mockCommandModifierPressed.mockReturnValue(false)
		clickMarker(component)
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(true)
	})

	it("warns when command-click cannot open a sent image in the default viewer", async () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		mockCommandModifierPressed.mockReturnValue(true)
		mockOpenImageInDefaultViewer.mockRejectedValue(new Error("No image viewer available"))

		expect(clickMarker(component)).toMatchObject({ handled: true })
		await vi.waitFor(() =>
			expect(context.ui.notify).toHaveBeenCalledWith(
				"Could not open [Image #1] in the default viewer: No image viewer available",
				"warning",
			),
		)
	})

	it("warns when a rendered sent-image marker is no longer registered", () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		component.render(80)
		__resetImageRegistryForTest()
		mockCommandModifierPressed.mockReturnValue(true)

		expect(clickMarker(component)).toMatchObject({ handled: true })
		expect(context.ui.notify).toHaveBeenCalledWith("[Image #1] is not available to open", "warning")
	})

	it("keeps the active TUI notifier through unrelated TUI and ACP shutdowns", async () => {
		const previousContext = context
		const otherSessionId = "other-image-open-warning-session"
		const otherCacheDir = mkdtempSync(join(tmpdir(), "kimchi-image-open-warning-"))
		try {
			const otherContext = createContext({
				sessionManager: { getSessionId: () => otherSessionId, getSessionDir: () => otherCacheDir },
			})
			await harness.emit("session_start", { reason: "start" }, otherContext)
			context = otherContext
			await harness.emit("session_shutdown", {}, previousContext)
			const acpContext = createContext({
				mode: "rpc",
				sessionManager: { getSessionId: () => "acp-image-open-warning", getSessionDir: () => otherCacheDir },
			})
			await harness.emit("session_start", { reason: "start" }, acpContext)
			await harness.emit("session_shutdown", {}, acpContext)
			addImage(otherSessionId, 1, { type: "image", data: png, mimeType: "image/png" })
			const component = new UserMessageComponent("[Image #1] inspect this")
			mockCommandModifierPressed.mockReturnValue(true)
			mockOpenImageInDefaultViewer.mockRejectedValue(new Error("viewer failed"))

			expect(clickMarker(component)).toMatchObject({ handled: true })
			await vi.waitFor(() =>
				expect(otherContext.ui.notify).toHaveBeenCalledWith(
					"Could not open [Image #1] in the default viewer: viewer failed",
					"warning",
				),
			)
			expect(previousContext.ui.notify).not.toHaveBeenCalled()
			expect(acpContext.ui.notify).not.toHaveBeenCalled()
		} finally {
			rmSync(otherCacheDir, { recursive: true, force: true })
		}
	})

	it("refreshes non-PNG always previews when invalidate reports transcoder readiness", () => {
		writeUserImagePreviewMode("always")
		setImageTranscoder(undefined)
		addImage(sessionId, 1, { type: "image", data: "/9j/4AAQSkZJRg==", mimeType: "image/jpeg" })
		const component = new UserMessageComponent("[Image #1] inspect this")
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)

		setImageTranscoder(() => png)
		component.invalidate()

		expect(component.render(80).some((line) => line.includes(`;${png}\x1b\\`))).toBe(true)
	})

	it("uses the registered PNG transcoder for non-PNG attachments on Kitty terminals", () => {
		const jpeg = "/9j/4AAQSkZJRg=="
		const transcoded = { data: "", mimeType: "" }
		setImageTranscoder((data, mimeType) => {
			transcoded.data = data
			transcoded.mimeType = mimeType
			return png
		})
		addImage(sessionId, 1, { type: "image", data: jpeg, mimeType: "image/jpeg" })

		const component = new UserMessageComponent("[Image #1] inspect this")
		clickMarker(component)
		const imageLine = component.render(80).find((line) => line.includes("\x1b_G"))

		expect(transcoded).toEqual({ data: jpeg, mimeType: "image/jpeg" })
		expect(imageLine).toContain(`;${png}\x1b\\`)
	})

	it("coalesces terminal reads per render pass and honors Show images changes promptly", async () => {
		writeUserImagePreviewMode("always")
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const terminal = { showImages: true }
		const getSettings = vi.fn(() => ({ terminal }))
		harness.api.getSettings = getSettings
		const component = new UserMessageComponent("[Image #1] inspect this")

		expect(component.render(80).find((line) => line.includes("\x1b_G"))).toBeDefined()
		await Promise.resolve()
		getSettings.mockClear()
		component.render(80)
		new UserMessageComponent("another message").render(80)
		expect(getSettings).toHaveBeenCalledOnce()

		await Promise.resolve()
		terminal.showImages = false
		const lines = component.render(80)
		expect(lines.some((line) => line.includes("\x1b_G"))).toBe(false)
		expect(stripSgr(lines.join("\n"))).toContain("[Image #1] inspect this")
		expect(lines).toHaveLength(1)
	})

	it("transmits only new sizes when an older marker enters and leaves the expanded state", () => {
		writeUserImagePreviewMode("always")
		for (const id of [1, 2, 3, 4, 5]) {
			addImage(sessionId, id, { type: "image", data: png, mimeType: "image/png" })
		}
		const component = new UserMessageComponent("[Image #1] [Image #2] [Image #3] [Image #4] [Image #5]")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 40, write: () => {} } as never, false)
		const draw = () => {
			const lines = Reflect.get(altScreen, "prepareKittyScreen").call(altScreen, component.render(80)).lines as string[]
			const output = lines.join("\n")
			return {
				transmissions: output.match(/a=T/g)?.length ?? 0,
				placements: output.match(/a=p/g)?.length ?? 0,
			}
		}
		const counts = [draw()]
		clickMarker(component, "[Image #1]")
		counts.push(draw())
		expect(component.render(80).find((line) => line.includes("\x1b_G"))).toContain("c=26")
		clickMarker(component, "[Image #1]")
		counts.push(draw())
		clickMarker(component, "[Image #1]")
		counts.push(draw())

		expect(counts.map(({ transmissions }) => transmissions)).toEqual([3, 1, 1, 0])
		expect(counts.map(({ placements }) => placements)).toEqual([0, 2, 2, 3])
		clickMarker(component, "[Image #1]")
		const selected = component.render(80).find((line) => line.includes("\x1b_G")) ?? ""
		const ids = [...selected.matchAll(/,i=(\d+)(?:,|;)/g)].map((match) => match[1])
		expect(new Set(ids).size).toBe(3)
	})

	it("selects markers independently and brings an older selected image into the three-image row", () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		for (const id of [2, 3, 4, 5]) {
			addImage(sessionId, id, { type: "image", data: secondPng, mimeType: "image/png" })
		}
		const component = new UserMessageComponent(
			"[Image #2] then [Image #1] and repeat [Image #2] [Image #3] [Image #4] [Image #5]",
		)

		clickMarker(component, "[Image #2]")
		expect(component.render(80).filter((line) => line.includes("\x1b_G"))).toHaveLength(1)
		expect(component.render(80).join("\n")).toContain(secondPng)
		writeUserImagePreviewMode("always")
		clickMarker(component, "[Image #1]")
		const imageLines = component.render(80).filter((line) => line.includes("\x1b_G"))

		expect(imageLines).toHaveLength(1)
		expect(imageLines[0]).toContain(`;${png}\x1b\\`)
		expect(imageLines[0].split("\x1b_G")).toHaveLength(4)
		const kittyIds = [...imageLines[0].matchAll(/,i=(\d+)(?:,|;)/g)].map((match) => match[1])
		expect(new Set(kittyIds).size).toBe(3)
	})

	it.each([
		[
			"marker id is unknown",
			() => {
				addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
				return ["literal [Image #99] marker", "[Image #99]"]
			},
		],
		[
			"cached file is missing",
			() => {
				rmSync(addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" }).path)
				return ["[Image #1] missing", "[Image #1]"]
			},
		],
		[
			"cached file is unreadable",
			() => {
				const path = addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" }).path
				rmSync(path)
				mkdirSync(path)
				return ["[Image #1] unreadable", "[Image #1]"]
			},
		],
		[
			"image conversion fails",
			() => {
				setImageTranscoder(undefined)
				addImage(sessionId, 1, { type: "image", data: "/9j/4AAQSkZJRg==", mimeType: "image/jpeg" })
				return ["[Image #1] inspect this", "[Image #1]"]
			},
		],
		[
			"terminal graphics are unsupported",
			() => {
				addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
				setCapabilities({ images: null, trueColor: true, hyperlinks: false })
				return ["[Image #1] plain terminal", "[Image #1]"]
			},
		],
	])("retains plain text without a preview when %s", (_scenario, setup) => {
		const [text, marker] = setup()
		const component = new UserMessageComponent(text)

		clickMarker(component, marker)
		const lines = component.render(80)

		expect(stripSgr(lines.join("\n"))).toContain(text)
		expect(lines.some((line) => line.includes("\x1b_G"))).toBe(false)
		expect(lines).toHaveLength(1)
	})

	it("deliberately opens a reused marker without rendering unreferenced history", () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const reused = new UserMessageComponent("reuse [Image #1] deliberately")
		const unrelated = new UserMessageComponent("later prose with no marker")

		clickMarker(reused)

		expect(reused.render(80).filter((line) => line.includes("\x1b_G"))).toHaveLength(1)
		expect(unrelated.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
	})

	it("keeps thumbnail lookup scoped to the active TUI session", async () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		const otherSessionId = "other-user-image-preview-test"
		const otherCacheDir = mkdtempSync(join(tmpdir(), "kimchi-other-user-image-preview-"))
		try {
			const otherContext = createContext({
				sessionManager: { getSessionId: () => otherSessionId, getSessionDir: () => otherCacheDir },
			})
			await harness.emit("session_start", { reason: "start" }, otherContext)
			context = otherContext
			addImage(otherSessionId, 1, { type: "image", data: secondPng, mimeType: "image/png" })

			const otherComponent = new UserMessageComponent("[Image #1] scoped")
			clickMarker(otherComponent)
			expect(otherComponent.render(80).some((line) => line.includes(`;${secondPng}\x1b\\`))).toBe(true)

			context = createContext({
				sessionManager: { getSessionId: () => sessionId, getSessionDir: () => cacheDir },
			})
			await harness.emit("session_start", { reason: "resume" }, context)
			const resumedComponent = new UserMessageComponent("[Image #1] scoped")
			clickMarker(resumedComponent)
			expect(resumedComponent.render(80).some((line) => line.includes(`;${png}\x1b\\`))).toBe(true)
		} finally {
			rmSync(otherCacheDir, { recursive: true, force: true })
		}
	})

	it("restores the registered thumbnail from its manifest on resume", async () => {
		addImage(sessionId, 1, { type: "image", data: png, mimeType: "image/png" })
		await harness.emit("session_shutdown", {}, context)

		__resetClipboardImageForTest()
		harness = createExtensionApi()
		clipboardImageExtension(harness.api)
		toolRenderingExtension(harness.api)
		context = createContext({
			sessionManager: { getSessionId: () => sessionId, getSessionDir: () => cacheDir },
		})
		await harness.emit("session_start", { reason: "resume" }, context)

		const component = new UserMessageComponent("[Image #1] resumed")
		expect(component.render(80).some((line) => line.includes("\x1b_G"))).toBe(false)
		clickMarker(component)
		const lines = component.render(80)
		expect(stripSgr(lines.join("\n"))).toContain("[Image #1] resumed")
		expect(lines.some((line) => line.includes(`;${png}\x1b\\`))).toBe(true)
	})
})

describe("settled-message render cache", () => {
	// The cache exists because the TUI re-renders every component each
	// frame; settled messages must not re-parse markdown per frame. These
	// tests spy on Container.prototype.render — the underlying render path
	// for both message types — to observe whether work was redone.
	beforeAll(() => {
		initTheme("default")
		patchUserMessageRender()
		patchAssistantMessageRender()
	})

	const containerRenderCalls = () => {
		const spy = vi.spyOn(Container.prototype, "render")
		return {
			count: () => spy.mock.calls.length,
			done: () => spy.mockRestore(),
		}
	}

	const assistantMessage = (opts?: { streaming?: boolean }) =>
		({
			role: "assistant",
			content: [{ type: "text", text: "**Done.** All checks passed for the settled-message cache." }],
			...(opts?.streaming ? {} : { stopReason: "stop" }),
		}) as never

	const settledAssistantMessage = () => assistantMessage()

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("repeated renders of a settled assistant message skip the underlying render", () => {
		const message = settledAssistantMessage()
		const component = new AssistantMessageComponent(message)
		component.updateContent(message, false)
		const { count, done } = containerRenderCalls()
		try {
			const first = component.render(80)
			expect(count()).toBeGreaterThan(0)
			const callsAfterFirst = count()
			const second = component.render(80)
			expect(count()).toBe(callsAfterFirst) // no new container renders
			expect(second).toEqual(first)
		} finally {
			done()
		}
	})

	it("a different width re-renders, and the worked-duration attach re-renders", () => {
		const message = settledAssistantMessage()
		const component = new AssistantMessageComponent(message)
		component.updateContent(message, false)
		component.render(80)
		const { count, done } = containerRenderCalls()
		try {
			component.render(60)
			expect(count()).toBeGreaterThan(0)
		} finally {
			done()
		}
		// Attaching the worked duration after caching invalidates and adds
		// the widget line.
		const { count: count2, done: done2 } = containerRenderCalls()
		try {
			;(message as unknown as Record<string, unknown>)._piClaudeStyleWorkedDurationMs = 65_000
			const lines = component.render(80)
			expect(count2()).toBeGreaterThan(0)
			expect(lines.some((l) => l.includes("Worked for 1m 5s"))).toBe(true)
		} finally {
			done2()
		}
	})

	it("a streaming assistant message (no stopReason) is never cached", () => {
		const message = assistantMessage({ streaming: true })
		const component = new AssistantMessageComponent(message)
		component.updateContent(message, true)
		component.render(80)
		const { count, done } = containerRenderCalls()
		try {
			component.render(80)
			expect(count()).toBeGreaterThan(0) // still doing full renders
		} finally {
			done()
		}
	})

	it("updateContent invalidates (the thinking-click toggle path)", () => {
		const message = settledAssistantMessage()
		const component = new AssistantMessageComponent(message)
		component.updateContent(message, false)
		component.render(80)
		const { count, done } = containerRenderCalls()
		try {
			component.updateContent(message, false)
			component.render(80)
			expect(count()).toBeGreaterThan(0)
		} finally {
			done()
		}
	})

	// pi-tui ≥1.6: Container.render() returns its cached array. Kimchi's render hooks
	// used to decorate that array in place, so any later kimchi-cache miss (resume,
	// theme change) decorated it again: "❯  ❯ …" past the width (a TUI crash) and a
	// duplicated "Worked for" line.
	const dropKimchiRenderCache = (component: object) => {
		for (const key of Object.getOwnPropertySymbols(component)) Reflect.deleteProperty(component, key)
	}

	it("never decorates a user message twice when kimchi's render cache misses", () => {
		const component = new UserMessageComponent("resume me")
		component.render(80)
		dropKimchiRenderCache(component)
		const lines = component.render(80)
		expect(lines.join("\n").match(/❯/g)).toHaveLength(1)
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80)
	})

	it("never appends the worked-duration line twice when kimchi's render cache misses", () => {
		const message = settledAssistantMessage()
		;(message as unknown as Record<string, unknown>)._piClaudeStyleWorkedDurationMs = 65_000
		const component = new AssistantMessageComponent(message)
		component.render(80)
		dropKimchiRenderCache(component)
		const lines = component.render(80)
		expect(lines.filter((l) => l.includes("Worked for 1m 5s"))).toHaveLength(1)
	})

	it("repeated renders of a user message skip the underlying render; width changes re-render", () => {
		const component = new UserMessageComponent("check the render cache")
		component.render(80)
		const { count, done } = containerRenderCalls()
		try {
			component.render(80)
			expect(count()).toBe(0)
			component.render(100)
			expect(count()).toBeGreaterThan(0)
		} finally {
			done()
		}
	})
})

describe("execution timestamp tracking", () => {
	beforeAll(() => {
		patchToolRenderCacheInvalidation()
	})

	function createMockComponent(): ToolExecutionComponent {
		return new ToolExecutionComponent(
			"bash",
			"tc-1",
			{ command: "sleep 1" },
			{},
			undefined,
			// biome-ignore lint/suspicious/noExplicitAny: mock property access
			{ requestRender: () => {} } as any,
			"/tmp",
		)
	}

	it("records _executionStartedAt when markExecutionStarted is called", () => {
		const component = createMockComponent()
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		expect((component as any).rendererState._executionStartedAt).toBeUndefined()
		component.markExecutionStarted()
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		expect(typeof (component as any).rendererState._executionStartedAt).toBe("number")
	})

	it("records _executionEndedAt when updateResult is called with isPartial=false", () => {
		const component = createMockComponent()
		component.markExecutionStarted()
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		expect((component as any).rendererState._executionEndedAt).toBeUndefined()
		component.updateResult({ content: [], isError: false }, false)
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		expect(typeof (component as any).rendererState._executionEndedAt).toBe("number")
	})

	it("does not overwrite _executionStartedAt on duplicate calls", () => {
		const component = createMockComponent()
		component.markExecutionStarted()
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		const first = (component as any).rendererState._executionStartedAt
		component.markExecutionStarted()
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		expect((component as any).rendererState._executionStartedAt).toBe(first)
	})

	it("records _executionEndedAt when updateResult is called with one argument (default isPartial=false)", () => {
		const component = createMockComponent()
		component.markExecutionStarted()
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		expect((component as any).rendererState._executionEndedAt).toBeUndefined()
		component.updateResult({ content: [], isError: false })
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		expect(typeof (component as any).rendererState._executionEndedAt).toBe("number")
	})

	it("does not record _executionEndedAt when isPartial is true", () => {
		const component = createMockComponent()
		component.markExecutionStarted()
		component.updateResult({ content: [], isError: false }, true)
		// biome-ignore lint/suspicious/noExplicitAny: mock property access
		expect((component as any).rendererState._executionEndedAt).toBeUndefined()
	})
})

describe("hidden tool block rendering", () => {
	beforeAll(() => {
		toolRenderingExtension(createExtensionApi().api)
	})

	it("hides legacy write_todos tool results", () => {
		const component = new ToolExecutionComponent(
			"write_todos",
			"tc-legacy",
			{ todos: [{ content: "legacy", status: "pending" }] },
			{},
			undefined,
			// biome-ignore lint/suspicious/noExplicitAny: minimal ExtensionAPI test double
			{ requestRender: () => {} } as any,
			"/tmp",
		)

		expect(component.render(80)).toEqual([])
	})

	it.each(FERMENT_V2_TOOL_NAMES)("hides %s tool calls and results", (toolName) => {
		const component = new ToolExecutionComponent(
			toolName,
			`tc-${toolName}`,
			{},
			{},
			undefined,
			// biome-ignore lint/suspicious/noExplicitAny: minimal ExtensionAPI test double
			{ requestRender: () => {} } as any,
			"/tmp",
		)

		expect(component.render(80)).toEqual([])
	})

	it("uses Agent's custom call renderer for streamed arguments", () => {
		const component = new ToolExecutionComponent(
			"Agent",
			"tc-agent",
			{ subagent_type: "Explore" },
			{},
			{
				renderCall: (args: { subagent_type?: string }) => new Text(`custom Agent ${args.subagent_type}`, 0, 0),
			} as never,
			// biome-ignore lint/suspicious/noExplicitAny: minimal ExtensionAPI test double
			{ requestRender: () => {} } as any,
			"/tmp",
		)

		expect(component.render(80).map(stripSgr).join("\n")).toContain("custom Agent Explore")
	})

	it("keeps generic call rendering for non-Agent tools with custom renderers", () => {
		const component = new ToolExecutionComponent(
			"CustomTool",
			"tc-custom",
			{ value: "streamed" },
			{},
			{
				renderCall: () => new Text("custom non-Agent renderer", 0, 0),
			} as never,
			// biome-ignore lint/suspicious/noExplicitAny: minimal ExtensionAPI test double
			{ requestRender: () => {} } as any,
			"/tmp",
		)

		const rendered = component.render(80).map(stripSgr).join("\n")
		expect(rendered).toContain("Custom Tool")
		expect(rendered).not.toContain("custom non-Agent renderer")
	})

	it.each(["bash_control", "pr_watch"])("uses %s custom call and result renderers", (toolName) => {
		initTheme("default")
		const tui = new TuiMainScreen(new ProcessTerminal())
		vi.spyOn(tui, "requestRender").mockImplementation(() => {})
		const component = new ToolExecutionComponent(
			toolName,
			"tc-control",
			{ handle: "c1", action: "continue" },
			{},
			{
				renderCall: () => new Text(`${toolName} custom call`, 0, 0),
				renderResult: () => new Text("pnpm run typecheck\nlatest output", 0, 0),
			} as never,
			tui,
			"/tmp",
		)
		component.updateResult({ content: [{ type: "text", text: "output" }], isError: false }, true)
		const rendered = component.render(80).map(stripSgr).join("\n")
		expect(rendered).toContain(`${toolName} custom call`)
		expect(rendered).toContain("latest output")
	})

	it("keeps complete submitted plans in the transcript before results and after replay or collapse", () => {
		const plan = `# Cache migration\n\n${Array.from({ length: 80 }, (_, index) => `- Requirement ${index + 1}`).join("\n")}`
		const args = { plan }
		const tui = new TuiMainScreen(new ProcessTerminal())
		vi.spyOn(tui, "requestRender").mockImplementation(() => {})
		const create = (input: typeof args) =>
			new ToolExecutionComponent("submit_plan", "tc-plan", input, {}, undefined, tui, "/tmp")
		const component = create({ plan: "# Draft" })
		component.updateArgs(args)
		component.setArgsComplete()
		for (const current of [component, create(JSON.parse(JSON.stringify(args)))]) {
			for (const expanded of [false, true, false]) {
				current.setExpanded(expanded)
				const rendered = current.render(80).map(stripSgr).join("\n")
				expect(rendered).toContain("Cache migration")
				for (let index = 1; index <= 80; index++) expect(rendered).toContain(`Requirement ${index}`)
			}
			current.updateResult(
				{ content: [{ type: "text", text: "Plan submitted for review. Waiting for user decision." }], isError: false },
				false,
			)
			expect(current.render(80).map(stripSgr).join("\n")).toContain("Requirement 80")
		}
	})
})

describe("grep result rendering", () => {
	let mockApi: ReturnType<typeof createExtensionApi>
	beforeAll(() => {
		mockApi = createExtensionApi()
		toolRenderingExtension(mockApi.api)
	})

	function grepRenderResult(result: unknown, options: { expanded?: boolean } = {}) {
		// biome-ignore lint/suspicious/noExplicitAny: registerTool is a vi mock in the shared double
		const grepDef = ((mockApi.api as any).registerTool as any).mock.calls
			.map((call: unknown[]) => call[0])
			.find((def: { name?: string }) => def?.name === "grep")
		expect(grepDef, "grep tool definition registered").toBeDefined()
		const invoke = (expanded: boolean) =>
			grepDef.renderResult(result, { expanded, isPartial: false }, plainTheme, createToolRenderContext())
		// renderResult returns a Text component; render it and strip SGR + branch glyphs for a plain string.
		const rendered = invoke(options.expanded ?? false).render(120)
		return rendered.map((line: string) => stripSgr(line)).join("\n")
	}

	it("reports no matches when ripgrep returns the empty sentinel", () => {
		const text = grepRenderResult({ content: [{ type: "text", text: GREP_NO_MATCHES_SENTINEL }], details: undefined })
		expect(text).toContain("no matches")
		expect(text).not.toContain("1 matches")
	})

	it("still counts real match lines", () => {
		const text = grepRenderResult({
			content: [{ type: "text", text: "src/a.ts:12: const x = 1\nsrc/b.ts:3: const y = 2" }],
			details: undefined,
		})
		expect(text).toContain("2 matches")
	})

	it("counts a real match whose text equals the sentinel string", () => {
		// A genuine match line always carries a `path:line:` prefix, so even if its text is
		// "No matches found" it must be counted — not treated as the zero-match sentinel.
		const text = grepRenderResult({
			content: [{ type: "text", text: `src/a.ts:7: ${GREP_NO_MATCHES_SENTINEL}` }],
			details: undefined,
		})
		expect(text).toContain("1 matches")
		expect(text).not.toContain("no matches")
	})
})

describe("registered workspace tools resolve against the session cwd", () => {
	// The re-registered wrappers must forward the per-call ctx so relative paths
	// resolve against the session cwd, not the harness process cwd.
	let mockApi: ReturnType<typeof createExtensionApi>
	let sessionCwd: string
	beforeAll(() => {
		mockApi = createExtensionApi()
		toolRenderingExtension(mockApi.api)
		sessionCwd = mkdtempSync(join(tmpdir(), "kimchi-tool-cwd-"))
		writeFileSync(join(sessionCwd, "probe.txt"), "needle-in-session-cwd")
	})
	afterAll(() => {
		rmSync(sessionCwd, { recursive: true, force: true })
	})

	function registeredDef(name: string) {
		// biome-ignore lint/suspicious/noExplicitAny: registerTool is a vi mock in the shared double
		const def = ((mockApi.api as any).registerTool as any).mock.calls
			.map((call: unknown[]) => call[0])
			.find((tool: { name?: string }) => tool?.name === name)
		expect(def, `${name} tool definition registered`).toBeDefined()
		// biome-ignore lint/suspicious/noExplicitAny: minimal definition shape under test
		return def as { execute: (...args: any[]) => Promise<any> }
	}

	const execute = (name: string, params: unknown) =>
		registeredDef(name).execute(`tc-${name}`, params, undefined, undefined, {
			cwd: sessionCwd,
			sessionManager: { getSessionId: () => "test-session", getSessionFile: () => null },
			model: undefined,
			thinkingLevel: undefined,
		})
	const resultText = (result: { content: Array<{ type: string; text?: string }> }) =>
		result.content.find((block) => block.type === "text")?.text ?? ""

	it("read uses the ExtensionContext cwd over the process cwd", async () => {
		const result = await execute("read", { path: "probe.txt" })
		expect(resultText(result)).toContain("needle-in-session-cwd")
		expect(result.isError ?? false).toBe(false)
	})

	it("grep uses the ExtensionContext cwd over the process cwd", { timeout: 15_000 }, async () => {
		// CI flake 2026-11: these two tests spawn the real grep/find binaries
		// and the default 5s budget intermittently timed out on slower runners
		// (PR #1595 ×3, ci/perf-gate ×1) while passing locally in ~500ms.
		const result = await execute("grep", { pattern: "needle-in-session-cwd" })
		expect(resultText(result)).toContain("probe.txt")
		expect(resultText(result)).not.toContain(GREP_NO_MATCHES_SENTINEL)
	})

	it("find uses the ExtensionContext cwd over the process cwd", { timeout: 15_000 }, async () => {
		const result = await execute("find", { pattern: "probe.txt" })
		expect(resultText(result)).toContain("probe.txt")
	})

	it("ls uses the ExtensionContext cwd over the process cwd", async () => {
		const result = await execute("ls", {})
		expect(resultText(result)).toContain("probe.txt")
	})

	it("bash runs in the ExtensionContext cwd", async () => {
		const result = await execute("bash", { command: "pwd" })
		// macOS temp dirs live under /private/...; compare realpaths.
		expect(realpathSync(resultText(result).trim())).toBe(realpathSync(sessionCwd))
	})

	it("edit modifies the file under the ExtensionContext cwd", async () => {
		const result = await execute("edit", {
			path: "probe.txt",
			edits: [{ oldText: "needle-in-session-cwd", newText: "edited-in-session-cwd" }],
		})
		expect(result.isError ?? false).toBe(false)
		expect(readFileSync(join(sessionCwd, "probe.txt"), "utf8")).toBe("edited-in-session-cwd")
	})

	it("write creates the file under the ExtensionContext cwd and reports pre-existing files", async () => {
		const overwrite = await execute("write", { path: "probe.txt", content: "rewritten" })
		expect(readFileSync(join(sessionCwd, "probe.txt"), "utf8")).toBe("rewritten")
		// The file existed before, so the result carries the edit-style diff, not "new file".
		expect((overwrite.details as { _type?: string } | undefined)?._type).toBe("diff")

		const created = await execute("write", { path: "created-by-write.txt", content: "hello" })
		expect(readFileSync(join(sessionCwd, "created-by-write.txt"), "utf8")).toBe("hello")
		expect((created.details as { _type?: string } | undefined)?._type).toBe("new")
	})
})

describe("elapsed time helpers", () => {
	it("returns 0 when no timestamps exist", () => {
		expect(getToolElapsedMs({ state: {} } as ToolRenderContext)).toBe(0)
		expect(getToolElapsedMs({} as ToolRenderContext)).toBe(0)
		// @ts-expect-error
		expect(getToolElapsedMs(null)).toBe(0)
	})

	it("returns elapsed time for a running tool (no end timestamp)", () => {
		const startedAt = Date.now() - 5000
		const elapsed = getToolElapsedMs({ state: { _executionStartedAt: startedAt } } as ToolRenderContext)
		expect(elapsed).toBeGreaterThanOrEqual(5000)
		expect(elapsed).toBeLessThan(6000)
	})

	it("returns exact elapsed time for a completed tool", () => {
		const startedAt = 1000
		const endedAt = 3500
		const elapsed = getToolElapsedMs({
			state: { _executionStartedAt: startedAt, _executionEndedAt: endedAt },
		} as ToolRenderContext)
		expect(elapsed).toBe(2500)
	})

	it("formatToolTimer returns undefined at zero or negative elapsed", () => {
		expect(formatToolTimer(0)).toBeUndefined()
		expect(formatToolTimer(-1)).toBeUndefined()
	})

	it("formatToolTimer returns formatted duration for any positive elapsed", () => {
		expect(formatToolTimer(500)).toBe("500ms")
		expect(formatToolTimer(1000)).toBe("1.0s")
		expect(formatToolTimer(12345)).toBe("12.3s")
		expect(formatToolTimer(120000)).toBe("120.0s")
	})
})

describe("toolHeader", () => {
	it("renders header with tool name and summary", () => {
		const header = toolHeader("Read", "src/foo.ts", plainTheme, "○ ")
		expect(header).toContain("Read")
		expect(header).toContain("src/foo.ts")
	})

	it("appends timer when timer is provided", () => {
		const header = toolHeader("Read", "src/foo.ts", plainTheme, "○ ", "1.5s")
		expect(header).toContain("Read")
		expect(header).toContain("src/foo.ts")
		expect(header).toContain("1.5s")
	})

	it("omits timer when timer is undefined", () => {
		const headerWith = toolHeader("Read", "src/foo.ts", plainTheme, "○ ", "1.5s")
		const headerWithout = toolHeader("Read", "src/foo.ts", plainTheme, "○ ")
		expect(headerWithout).not.toContain("1.5s")
		expect(headerWith).toContain("1.5s")
	})
})

describe("wrapMarkedLine", () => {
	// Regression (pi-crash.log, terminal width 2): the collapsed header of an
	// Edit tool call (` ● Edit <mark>/Users/...`) has a marked prefix wider
	// than the terminal. wrapMarkedLine emitted `${prefix}${body-chunk}` lines
	// of width prefixWidth + 1 = 9 regardless of the requested width, and
	// pi-tui's doRender hard-crashed: "Rendered line N exceeds terminal
	// width (9 > 2)".
	const crashHeader = toolHeader("Edit", "/Users/vytautas/reps/some-project/file.ts", plainTheme, " ● ")

	it("never emits a line wider than the requested width at narrow sizes", () => {
		for (let width = 1; width <= 12; width++) {
			for (const line of wrapMarkedLine(crashHeader, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width)
			}
		}
	})

	it("falls back to plain wrapping when the prefix fills the width", () => {
		const lines = wrapMarkedLine(crashHeader, 2)
		expect(lines.length).toBeGreaterThan(1)
		// The full header text still shows, one fragment at a time.
		expect(stripSgr(lines.join("")).replace(/\s/g, "")).toContain("/Users/vytautas")
	})

	it("keeps marked-prefix wrapping when the width fits", () => {
		const lines = wrapMarkedLine(crashHeader, 40)
		expect(stripSgr(lines[0]).startsWith(" ● Edit /")).toBe(true)
	})
})

describe("isMcpToolName", () => {
	it('returns true for bare "mcp"', () => {
		expect(isMcpToolName("mcp")).toBe(true)
	})

	it("returns true for mcp_ prefixed names", () => {
		expect(isMcpToolName("mcp_pal_chat")).toBe(true)
	})

	it("returns true for mcp- prefixed names", () => {
		expect(isMcpToolName("mcp-search")).toBe(true)
	})

	it("returns true for mcp: prefixed names", () => {
		expect(isMcpToolName("mcp:tool")).toBe(true)
	})

	it("returns true for names containing _mcp_", () => {
		expect(isMcpToolName("foo_mcp_bar")).toBe(true)
	})

	it("returns false for non-mcp tool names", () => {
		expect(isMcpToolName("read")).toBe(false)
		expect(isMcpToolName("bash")).toBe(false)
		expect(isMcpToolName("write")).toBe(false)
	})

	it("returns false for empty string", () => {
		expect(isMcpToolName("")).toBe(false)
	})

	it("returns false for mcp as substring without separator (mcptool)", () => {
		expect(isMcpToolName("mcptool")).toBe(false)
	})

	it("returns true for MCP_ prefix (case-insensitive)", () => {
		expect(isMcpToolName("MCP_tool")).toBe(true)
	})
})

describe("summarizeMcpToolInvocationArgs", () => {
	it("returns empty string when args field is missing", () => {
		expect(summarizeMcpToolInvocationArgs({})).toBe("")
	})

	it("returns empty string when args field is not valid JSON", () => {
		expect(summarizeMcpToolInvocationArgs({ args: "not json" })).toBe("")
	})

	it("returns empty string when parsed args is an array", () => {
		expect(summarizeMcpToolInvocationArgs({ args: '["a","b"]' })).toBe("")
	})

	it("formats simple key=value pairs", () => {
		expect(summarizeMcpToolInvocationArgs({ args: '{"model":"gpt-4","temperature":0.7}' })).toBe(
			"(model=gpt-4, temperature=0.7)",
		)
	})

	it("truncates long values in collapsed mode", () => {
		const longVal = "a".repeat(100)
		const result = summarizeMcpToolInvocationArgs({ args: JSON.stringify({ prompt: longVal }) })
		expect(result.length).toBeLessThan(longVal.length + 20)
		expect(result.startsWith("(prompt=")).toBe(true)
	})

	it("shows full values in expanded mode", () => {
		const longVal = "a".repeat(100)
		const result = summarizeMcpToolInvocationArgs({ args: JSON.stringify({ prompt: longVal }) }, true)
		expect(result).toBe(`(prompt=${longVal})`)
	})

	it("skips null and undefined values", () => {
		expect(summarizeMcpToolInvocationArgs({ args: '{"a":null,"b":"hello"}' })).toBe("(b=hello)")
	})

	it("skips empty arrays", () => {
		expect(summarizeMcpToolInvocationArgs({ args: '{"tags":[],"name":"foo"}' })).toBe("(name=foo)")
	})

	it("skips nested objects", () => {
		expect(summarizeMcpToolInvocationArgs({ args: '{"a":{"nested":1},"b":"hi"}' })).toBe("(b=hi)")
	})

	it("formats arrays as first-elem +N in collapsed mode", () => {
		expect(summarizeMcpToolInvocationArgs({ args: '{"tags":["foo","bar","baz"]}' })).toBe("(tags=foo +2)")
	})

	it("formats arrays as comma-joined in expanded mode", () => {
		expect(summarizeMcpToolInvocationArgs({ args: '{"tags":["foo","bar","baz"]}' }, true)).toBe("(tags=foo, bar, baz)")
	})

	// JSON.parse turns \u001b escapes into real ESC bytes, so these must be removed after parsing.
	describe("terminal controls in parsed arguments", () => {
		const ATTACK = "\x1b]0;mcp-title\x07\x1b]52;c;bWNw\x1b\\\x1b[31m\x9b32m"
		const summarize = (value: Record<string, unknown>, expanded: boolean) =>
			summarizeMcpToolInvocationArgs({ args: JSON.stringify(value) }, expanded)

		it.each([false, true])("removes them from argument names (expanded: %s)", (expanded) => {
			expect(summarize({ [`na${ATTACK}me`]: "v" }, expanded)).toBe("(name=v)")
		})

		it.each([false, true])("removes them from single values (expanded: %s)", (expanded) => {
			expect(summarize({ q: `be${ATTACK}fore` }, expanded)).toBe("(q=before)")
		})

		it("removes them from array items", () => {
			const value = { tags: [`fo${ATTACK}o`, `ba${ATTACK}r`] }
			expect(summarize(value, false)).toBe("(tags=foo +1)")
			expect(summarize(value, true)).toBe("(tags=foo, bar)")
		})

		it("keeps line breaks in expanded values", () => {
			expect(summarize({ q: `one${ATTACK}\ntwo`, tags: ["a\nb"] }, true)).toBe("(q=one\ntwo, tags=a\nb)")
		})

		it("does not count removed bytes of a name toward the collapsed cap", () => {
			expect(summarize({ [`\x1b]52;c;${"A".repeat(500)}\x07name`]: "v" }, false)).toBe("(name=v)")
		})

		it.each([false, true])("keeps later arguments after an unterminated C1 sequence (expanded: %s)", (expanded) => {
			expect(summarize({ q: "be\x9dfore", limit: 5 }, expanded)).toBe("(q=be, limit=5)")
		})

		it("keeps the theme color of the header summary", () => {
			const theme = {
				...plainTheme,
				fg: (_color: string, text: string) => `\x1b[35m${text}\x1b[39m`,
			} as typeof plainTheme
			const args = { tool: "srv_x", args: JSON.stringify({ [`k${ATTACK}`]: "v" }) }
			expect(mcpCallLabelAndSummary(args, theme).summary).toBe("\x1b[35m(k=v)\x1b[39m")
		})
	})

	it("caps total suffix at 120 chars in collapsed mode", () => {
		const manyKeys: Record<string, string> = {}
		for (let i = 0; i < 20; i++) manyKeys[`key${i}`] = "val".repeat(5)
		const result = summarizeMcpToolInvocationArgs({ args: JSON.stringify(manyKeys) })
		const inner = result.slice(1, -1)
		expect(inner.length).toBeLessThanOrEqual(120)
	})
})

describe("connector rendering of direct gateway tools", () => {
	beforeAll(() => {
		toolRenderingExtension(createExtensionApi().api)
	})
	afterEach(() => {
		const owner = getRenderSession()
		if (owner) releaseRenderSession(owner)
	})

	it.each([
		["server", "my_gateway_Google_Calendar_list_events"],
		["short", "my_gateway_Google_Calendar_list_events"],
		["none", "Google_Calendar_list_events"],
		["mcp", "mcp__my_gateway_Google_Calendar_list_events"],
	])("titles a direct %s-prefixed tool as a connector and summarizes its own arguments", (_mode, toolName) => {
		const { api } = createExtensionApi()
		registerMcpCallLabelLookup(api, (name) =>
			name === toolName ? { text: "[Connector] Google Calendar list events", direct: true } : undefined,
		)
		claimRenderSession(api, true)
		const component = new ToolExecutionComponent(
			toolName,
			`tc-${toolName}`,
			{ tool: "calendar", days: 7 },
			{},
			undefined,
			// biome-ignore lint/suspicious/noExplicitAny: minimal TUI test double
			{ requestRender: () => {} } as any,
			"/tmp",
		)
		const text = stripSgr(component.render(120).join("\n"))
		expect(text).toContain("[Connector] Google Calendar list events")
		expect(text).toContain("tool=calendar")
		expect(text).toContain("days=7")
	})
})

describe("render session binding", () => {
	it("keeps the UI-owning session when a headless session initializes later", () => {
		const ui = createExtensionApi().api
		const headless = createExtensionApi().api
		claimRenderSession(ui, true)
		claimRenderSession(headless, false)
		expect(getRenderSession()).toBe(ui)
		releaseRenderSession(headless)
		expect(getRenderSession()).toBe(ui)
		releaseRenderSession(ui)
		expect(getRenderSession()).toBeUndefined()
	})
})

describe("mcpCallLabelAndSummary", () => {
	it("returns humanized tool label for tool invocations", () => {
		const result = mcpCallLabelAndSummary({ tool: "pal_chat" }, plainTheme)
		expect(result.label).toBe("pal chat")
	})

	it("does not label an unresolved call as a connector from the server name alone", () => {
		const result = mcpCallLabelAndSummary(
			{ tool: "kimchi_mcp_gateway_Google_Calendar_list_events", server: "kimchi-mcp-gateway" },
			plainTheme,
		)
		expect(result.label).toBe("kimchi-mcp-gateway - kimchi mcp gateway Google Calendar list events")
	})

	it("strips terminal control sequences from a resolved connector label", () => {
		const result = mcpCallLabelAndSummary(
			{ tool: "x" },
			plainTheme,
			false,
			"[Connector] bad\u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007 \u001b[31mred",
		)
		expect(
			[...result.label].some((ch) => ch.charCodeAt(0) < 0x20 || (ch.charCodeAt(0) >= 0x7f && ch.charCodeAt(0) <= 0x9f)),
		).toBe(false)
		expect(result.label.startsWith("[Connector] bad")).toBe(true)
	})

	it("labels a direct gateway tool and summarizes its own arguments", () => {
		const result = mcpCallLabelAndSummary(
			{ days: 7 },
			plainTheme,
			false,
			"[Connector] Google Calendar list events",
			true,
		)
		expect(result.label).toBe("[Connector] Google Calendar list events")
		expect(result.summary).toContain("days=7")
	})

	it("keeps direct arguments named tool or args as the tool's own arguments", () => {
		const tool = mcpCallLabelAndSummary({ tool: "calendar", days: 7 }, plainTheme, false, "[Connector] Choose", true)
		expect(tool.summary).toContain("tool=calendar")
		expect(tool.summary).toContain("days=7")
		const args = mcpCallLabelAndSummary({ args: "calendar", days: 7 }, plainTheme, false, "[Connector] Choose", true)
		expect(args.summary).toContain("args=calendar")
		expect(args.summary).toContain("days=7")
	})

	it("strips terminal control sequences from direct connector argument summaries", () => {
		for (const expanded of [false, true]) {
			const result = mcpCallLabelAndSummary(
				{ query: "\u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007\u001b[31m" },
				plainTheme,
				expanded,
				"[Connector] safe",
				true,
			)
			expect(
				[...result.summary].some(
					(ch) => ch.charCodeAt(0) < 0x20 || (ch.charCodeAt(0) >= 0x7f && ch.charCodeAt(0) <= 0x9f),
				),
			).toBe(false)
			expect(result.summary).toContain("query=")
		}
	})

	it("uses a resolved connector label regardless of MCP-prefix mode", () => {
		const result = mcpCallLabelAndSummary(
			{ tool: "mcp__my_gateway_kimchi_mcp_gateway_Google_Calendar_list_events", server: "my-gateway" },
			plainTheme,
			false,
			"[Connector] Google Calendar list events",
		)
		expect(result.label).toBe("[Connector] Google Calendar list events")
	})

	it("does not infer gateway ownership from a tool-name prefix", () => {
		const result = mcpCallLabelAndSummary(
			{ tool: "kimchi_mcp_gateway_Google_Calendar_list_events", server: "ordinary" },
			plainTheme,
		)
		expect(result.label).toBe("ordinary - kimchi mcp gateway Google Calendar list events")
	})

	it("prefixes label with server name when server is present", () => {
		const result = mcpCallLabelAndSummary({ tool: "pal_chat", server: "pal" }, plainTheme)
		expect(result.label).toBe("pal - pal chat")
	})

	it("keeps ordinary tool-name spacing unchanged", () => {
		const result = mcpCallLabelAndSummary({ tool: "foo__bar", server: "pal" }, plainTheme)
		expect(result.label).toBe("pal - foo  bar")
	})

	it("includes args summary in summary for tool invocations", () => {
		const result = mcpCallLabelAndSummary({ tool: "pal_chat", args: '{"model":"gpt-4"}' }, plainTheme)
		expect(result.summary).toBe("(model=gpt-4)")
	})

	it('returns "Tool search" label for search calls', () => {
		const result = mcpCallLabelAndSummary({ search: "pal chat" }, plainTheme)
		expect(result.label).toBe("Tool search")
		expect(result.summary).toBe("(query=pal chat)")
	})

	it('returns "Tool search" label for server calls', () => {
		const result = mcpCallLabelAndSummary({ server: "pal" }, plainTheme)
		expect(result.label).toBe("Tool search")
		expect(result.summary).toBe("(server=pal)")
	})

	it('returns "Tool describe" label for describe calls', () => {
		const result = mcpCallLabelAndSummary({ describe: "pal_chat" }, plainTheme)
		expect(result.label).toBe("Tool describe")
		expect(result.summary).toBe("(tool=pal_chat)")
	})

	it('returns "Tool connect" label for connect calls', () => {
		const result = mcpCallLabelAndSummary({ connect: "my-server" }, plainTheme)
		expect(result.label).toBe("Tool connect")
		expect(result.summary).toBe("(server=my-server)")
	})

	it('returns "Tool action" label for action calls', () => {
		const result = mcpCallLabelAndSummary({ action: "restart" }, plainTheme)
		expect(result.label).toBe("Tool action")
		expect(result.summary).toBe("(action=restart)")
	})

	it('falls back to "MCP" label for empty args', () => {
		const result = mcpCallLabelAndSummary({}, plainTheme)
		expect(result.label).toBe("MCP")
		expect(result.summary).toBe("(status)")
	})

	it("shows full arg values in expanded mode", () => {
		const longVal = "x".repeat(100)
		const result = mcpCallLabelAndSummary(
			{ tool: "pal_chat", args: JSON.stringify({ prompt: longVal }) },
			plainTheme,
			true,
		)
		expect(result.summary).toContain(longVal)
	})
})

describe("validation error display truncation", () => {
	const validationErrorFor = (toolName: string, schemaError = "arguments: must match the tool schema") =>
		[
			`Validation failed for tool "${toolName}":`,
			`  - ${schemaError}`,
			"",
			"Received arguments:",
			JSON.stringify({ path: "a.py", edits: [{ oldText: "x".repeat(200), newText: "y" }] }, null, 2),
		].join("\n")

	const validationError = validationErrorFor("edit", "edits.0: must not have additional properties")

	const truncationCases = [
		{ toolName: "edit", schemaError: "edits.0: must not have additional properties" },
		{ toolName: "write", schemaError: "content: must be a string" },
		{ toolName: "read", schemaError: "path: must be a string" },
	]

	const errorResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined })
	const makeErrorCtx = () => createToolRenderContext({ isError: true })
	const upstreamTextRenderer = () => new Text(validationError, 0, 0)

	const renderToString = (component: ReturnType<ReturnType<typeof createErrorTruncatingResultRenderer>>) =>
		stripSgr(component.render(120).join("\n"))

	it.each(truncationCases)("keeps $toolName schema errors but drops the args dump when collapsed", ({
		toolName,
		schemaError,
	}) => {
		const toolValidationError = validationErrorFor(toolName, schemaError)
		const errorCtx = makeErrorCtx()
		const renderer = createErrorTruncatingResultRenderer(toolName, () => new Text(toolValidationError, 0, 0))
		const component = renderer(
			errorResult(toolValidationError),
			{ expanded: false, isPartial: false },
			plainTheme,
			errorCtx,
		)
		const rendered = renderToString(component)

		expect(rendered).toContain(`Validation failed for tool "${toolName}":`)
		expect(rendered).toContain(schemaError)
		expect(rendered).not.toContain("Received arguments")
		expect(rendered).toContain("ctrl+o to expand")
	})

	it("drops the args dump for conversion-failure errors (the second pi-ai throw site)", () => {
		const conversionError = [
			`Validation failed for tool "edit": argument conversion failed: edits: expected array`,
			"",
			"Received arguments:",
			JSON.stringify({ path: "a.py", edits: "oops" }, null, 2),
		].join("\n")
		const errorCtx = makeErrorCtx()
		const renderer = createErrorTruncatingResultRenderer("edit", () => new Text(conversionError, 0, 0))
		const component = renderer(
			errorResult(conversionError),
			{ expanded: false, isPartial: false },
			plainTheme,
			errorCtx,
		)
		const rendered = renderToString(component)

		expect(rendered).toContain(`Validation failed for tool "edit": argument conversion failed`)
		expect(rendered).not.toContain("Received arguments")
		expect(rendered).toContain("ctrl+o to expand")
	})

	it("defers to the upstream renderer when expanded, showing the full error", () => {
		let called = 0
		const errorCtx = makeErrorCtx()
		const renderer = createErrorTruncatingResultRenderer("edit", () => {
			called++
			return new Text(validationError, 0, 0)
		})
		const component = renderer(errorResult(validationError), { expanded: true, isPartial: false }, plainTheme, errorCtx)

		expect(called).toBe(1)
		const rendered = renderToString(component)
		expect(rendered).toContain("Received arguments")
		expect(rendered).not.toContain("ctrl+o to expand")
	})

	it("passes through non-error results to the upstream renderer", () => {
		let called = 0
		const renderer = createErrorTruncatingResultRenderer("edit", () => {
			called++
			return new Text("upstream ok", 0, 0)
		})
		const component = renderer(
			errorResult("ok"),
			{ expanded: false, isPartial: false },
			plainTheme,
			createToolRenderContext(),
		)

		expect(called).toBe(1)
		expect(renderToString(component).trim()).toBe("upstream ok")
	})

	it("runs the upstream renderer for its side effects on errors but tolerates its failures", () => {
		let called = 0
		const errorCtx = makeErrorCtx()
		const renderer = createErrorTruncatingResultRenderer("edit", () => {
			called++
			throw new Error("stale lastComponent")
		})
		const component = renderer(
			errorResult(validationError),
			{ expanded: false, isPartial: false },
			plainTheme,
			errorCtx,
		)

		expect(called).toBe(1)
		const rendered = renderToString(component)
		expect(rendered).toContain('Validation failed for tool "edit":')
		expect(rendered).not.toContain("Received arguments")
	})

	it("defers short non-validation errors to the upstream renderer", () => {
		let called = 0
		const errorCtx = makeErrorCtx()
		const upstreamText = "Could not edit file: foo.py. Error code: ENOENT."
		const renderer = createErrorTruncatingResultRenderer("edit", () => {
			called++
			return new Text(upstreamText, 0, 0)
		})
		const component = renderer(errorResult(upstreamText), { expanded: false, isPartial: false }, plainTheme, errorCtx)

		expect(called).toBe(1)
		const rendered = renderToString(component)
		expect(rendered).toContain("Could not edit file: foo.py.")
		expect(rendered).not.toContain("ctrl+o to expand")
	})

	it("defers non-validation errors containing the received-arguments marker to upstream", () => {
		const errorCtx = makeErrorCtx()
		const operationalError = [
			"Edit failed while processing diagnostics.",
			"",
			"Received arguments:",
			'{ "diagnostic": "must remain visible" }',
		].join("\n")
		const renderer = createErrorTruncatingResultRenderer("edit", () => new Text(operationalError, 0, 0))
		const component = renderer(
			errorResult(operationalError),
			{ expanded: false, isPartial: false },
			plainTheme,
			errorCtx,
		)
		const rendered = renderToString(component)

		expect(rendered).toContain("must remain visible")
		expect(rendered).not.toContain("ctrl+o to expand")
	})

	it("does not truncate a validation error for a different tool", () => {
		const errorCtx = makeErrorCtx()
		const renderer = createErrorTruncatingResultRenderer("read", () => new Text(validationError, 0, 0))
		const component = renderer(
			errorResult(validationError),
			{ expanded: false, isPartial: false },
			plainTheme,
			errorCtx,
		)

		expect(renderToString(component)).toContain("Received arguments")
	})

	it("never hands our component to upstream across fresh wrapper instances (production render cycle)", () => {
		const seenLastComponents: unknown[] = []
		const errorCtx = makeErrorCtx()
		// Upstream calls getResultRenderer() on every render, so each render gets
		// a fresh wrapper — ownership must survive across wrapper instances.
		const makeWrapper = () =>
			createErrorTruncatingResultRenderer("edit", (_result, _options, _theme, ctx) => {
				seenLastComponents.push(ctx.lastComponent)
				return new Text("upstream full", 0, 0)
			})

		// Render 1 (collapsed): we take over; the host stores our component and
		// hands it back as ctx.lastComponent on the next render.
		const collapsed = makeWrapper()(
			errorResult(validationError),
			{ expanded: false, isPartial: false },
			plainTheme,
			errorCtx,
		)
		expect(collapsed).toBeDefined()
		errorCtx.lastComponent = collapsed

		// Render 2 (expanded, e.g. after ctrl+o): upstream takes over and must
		// not receive our component as lastComponent.
		makeWrapper()(errorResult(validationError), { expanded: true, isPartial: false }, plainTheme, errorCtx)

		expect(seenLastComponents).toHaveLength(2)
		expect(seenLastComponents[0]).toBeUndefined()
		expect(seenLastComponents[1]).toBeUndefined()
		expect(errorCtx.lastComponent).toBeUndefined()
	})

	describe("patch installation on ToolExecutionComponent", () => {
		beforeAll(() => {
			toolRenderingExtension(createExtensionApi().api)
		})

		// biome-ignore lint/suspicious/noExplicitAny: invoking patched prototype method with a minimal `this`
		const resolveResultRenderer = (self: any) =>
			// biome-ignore lint/suspicious/noExplicitAny: invoking patched prototype method with a minimal `this`
			(ToolExecutionComponent.prototype as any).getResultRenderer.call(self)

		it("falls back to upstream's no-renderer path when none resolved for a truncating tool", () => {
			// e.g. an extension-registered 'edit' override without renderResult
			const renderer = resolveResultRenderer({
				toolName: "edit",
				builtInToolDefinition: undefined,
				toolDefinition: { name: "edit", renderResult: undefined },
			})

			expect(renderer).toBeUndefined()
		})

		it.each(["edit", "write", "read"])("wraps the resolved renderer for %s", (toolName) => {
			const upstream = () => new Text("upstream", 0, 0)
			const renderer = resolveResultRenderer({
				toolName,
				builtInToolDefinition: undefined,
				toolDefinition: { name: toolName, renderResult: upstream },
			})

			expect(typeof renderer).toBe("function")
			expect(renderer).not.toBe(upstream)
		})

		describe("web_fetch results", () => {
			// Tags each color so a test can tell red error text from muted text.
			const taggingTheme = {
				fg: (name: string, value: string) => `<${name}>${value}</${name}>`,
				bold: (value: string) => value,
			} as unknown as Theme
			const BLOCKED_TEXT =
				"Error: Blocked: 127.0.0.1 (loopback).\nweb_fetch only reaches public internet addresses. Ask the user."
			const renderWebFetch = (
				text: string,
				options: { expanded?: boolean; isPartial?: boolean; isError?: boolean; width?: number; theme?: Theme } = {},
				toolName = "web_fetch",
			): string[] => {
				const renderer = resolveResultRenderer({
					toolName,
					builtInToolDefinition: undefined,
					toolDefinition: { name: toolName },
				})
				const component = renderer(
					{ content: [{ type: "text", text }], details: { durationMs: 1234, words: 2, warning: undefined } },
					{ expanded: options.expanded ?? false, isPartial: options.isPartial ?? false },
					options.theme ?? taggingTheme,
					createToolRenderContext({ isError: options.isError ?? false }),
				)
				return component.render(options.width ?? 120).map(stripSgr)
			}

			it("a failed fetch shows its first line as an error, with the ctrl+o hint", () => {
				const rendered = renderWebFetch(BLOCKED_TEXT).join("\n")

				expect(rendered).toContain("<error>Blocked: 127.0.0.1 (loopback).</error>")
				expect(rendered).toContain("ctrl+o to expand")
				expect(rendered).not.toContain("Ask the user")
				expect(rendered).not.toContain("lines returned")
			})

			it("an expanded failed fetch shows every line as an error", () => {
				const rendered = renderWebFetch(BLOCKED_TEXT, { expanded: true }).join("\n")

				expect(rendered).toContain("<error>Blocked: 127.0.0.1 (loopback).</error>")
				expect(rendered).toContain("<error>web_fetch only reaches public internet addresses. Ask the user.</error>")
			})

			it("a one-line failed fetch shows no ctrl+o hint, because there is nothing more to show", () => {
				const rendered = renderWebFetch('Error: Timeout: request to "https://example.com/" timed out').join("\n")

				expect(rendered).toContain('<error>Timeout: request to "https://example.com/" timed out</error>')
				expect(rendered).not.toContain("ctrl+o")
			})

			it("a successful fetch keeps the line count and the ctrl+o preview, even when the page mentions an error", () => {
				const text = "URL: https://example.com/\n\nError: this is page body text"
				const collapsed = renderWebFetch(text).join("\n")
				const expanded = renderWebFetch(text, { expanded: true }).join("\n")

				expect(collapsed).toContain("3 lines returned")
				expect(collapsed).toContain("ctrl+o to expand")
				expect(collapsed).not.toContain("<error>")
				expect(expanded).toContain("Error: this is page body text")
				expect(expanded).not.toContain("<error>")
			})

			it("a partial result shows no error line", () => {
				const rendered = renderWebFetch(BLOCKED_TEXT, { isPartial: true }).join("\n")

				expect(rendered).not.toContain("<error>")
				expect(rendered).not.toContain("Blocked")
			})

			it("an upstream tool error still shows its raw first line", () => {
				const rendered = renderWebFetch("Tool call was not approved by the user.\nPermission details", {
					isError: true,
				}).join("\n")

				expect(rendered).toContain("<error>Tool call was not approved by the user.</error>")
			})

			it("only web_fetch treats a leading 'Error: ' as a failure", () => {
				const rendered = renderWebFetch("Error: just text\nmore", {}, "web_search").join("\n")

				expect(rendered).toContain("2 lines returned")
				expect(rendered).not.toContain("<error>")
			})

			const UNCHECKED_TEXT = [
				"URL: http://corp.test/",
				"Cache: miss",
				"Warning: The address of corp.test was not checked. Local DNS could not resolve it, so the upstream proxy resolved it.",
				"",
				"page body",
			].join("\n")

			it("a successful fetch shows the unchecked address warning under the line count", () => {
				const rendered = renderWebFetch(UNCHECKED_TEXT, { width: 200 })

				expect(rendered.join("\n")).toContain("5 lines returned")
				expect(rendered.join("\n")).toContain(
					"<warning>Warning: The address of corp.test was not checked. Local DNS could not resolve it, so the upstream proxy resolved it.</warning>",
				)
				expect(rendered.findIndex((line) => line.includes("<warning>"))).toBeGreaterThan(
					rendered.findIndex((line) => line.includes("lines returned")),
				)
			})

			it("ignores an address warning in the page body, which the page controls", () => {
				const text = "URL: http://example.com/\n\nWarning: The address of example.com was not checked."
				const rendered = renderWebFetch(text).join("\n")

				expect(rendered).not.toContain("<warning>")
			})

			it("does not show other header warnings in the collapsed view", () => {
				const text = "URL: http://example.com/\nWarning: Playwright is not installed.\n\npage body"
				const rendered = renderWebFetch(text).join("\n")

				expect(rendered).not.toContain("<warning>")
				expect(rendered).not.toContain("Playwright")
			})

			it("only web_fetch shows the address warning", () => {
				const rendered = renderWebFetch(UNCHECKED_TEXT, {}, "web_search").join("\n")

				expect(rendered).not.toContain("<warning>")
			})

			it("a long address warning wraps within a narrow terminal", () => {
				const lines = renderWebFetch(UNCHECKED_TEXT, { width: 20, theme: plainTheme })

				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(20)
			})

			it("a long error line wraps within a narrow terminal", () => {
				const longText = `Error: Blocked: "${"a".repeat(80)}.example" (local hostname).\nhint`
				const lines = renderWebFetch(longText, { width: 20, theme: plainTheme })

				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(20)
			})
		})

		it("wraps renderers for tools outside the truncating set with the marker resolver only", () => {
			const upstream = vi.fn((..._args: unknown[]) => new Text("upstream", 0, 0))
			const renderer = resolveResultRenderer({
				toolName: "bash",
				builtInToolDefinition: undefined,
				toolDefinition: { name: "bash", renderResult: upstream },
			})

			// Every renderer now goes through the marker-resolution wrapper (so
			// externalized results never render raw markers) — but NOT the error
			// truncator. Marker-free content delegates to upstream untouched, by
			// reference.
			expect(renderer).not.toBe(upstream)
			const result = { content: [{ type: "text", text: "plain output" }] }
			renderer(result, { expanded: false, isPartial: false }, plainTheme, makeErrorCtx())
			expect(upstream).toHaveBeenCalledTimes(1)
			expect(upstream.mock.calls[0]?.[0]).toBe(result)
		})
	})

	it("reuses our own component between collapsed renders", () => {
		const errorCtx = makeErrorCtx()
		const renderer = createErrorTruncatingResultRenderer("edit", upstreamTextRenderer)
		const first = renderer(errorResult(validationError), { expanded: false, isPartial: false }, plainTheme, errorCtx)
		errorCtx.lastComponent = first
		const second = renderer(errorResult(validationError), { expanded: false, isPartial: false }, plainTheme, errorCtx)

		expect(second).toBe(first)
	})
})

describe("tool-rendering marker resolution", () => {
	let dir: string
	let store: ToolOutputStore

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "tool-rendering-marker-"))
		delete process.env.KIMCHI_TOOL_OUTPUT_STORE
		store = createToolOutputStore(dir)
		setToolOutputStoreForTests(store)
	})
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
		resetToolOutputStoreForTests()
		delete process.env.KIMCHI_TOOL_OUTPUT_STORE
	})

	interface CaptureBlock {
		type?: string
		text?: string
		[key: string]: unknown
	}

	/** Capture the result the wrapped renderer receives; render a stub component. */
	function captureRenderer() {
		const received: Array<{ content: CaptureBlock[]; details?: unknown }> = []
		const renderer = (result: { content: CaptureBlock[]; details?: unknown }) => {
			received.push(result)
			return {} as never
		}
		return { received, renderer: renderer as never }
	}

	it("resolves an externalized tool result's marker to the mirrored full text", () => {
		const text = "x".repeat(300_000)
		const marker = makeMarker(store.record(text))
		const { received, renderer } = captureRenderer()
		const wrapped = withMarkerResolution(renderer)
		const result = { content: [{ type: "text", text: marker }], details: undefined }
		wrapped(result as never, { expanded: false, isPartial: false } as never, {} as never, {} as never)
		expect(received[0].content).toEqual([{ type: "text", text }])
		// The caller's result object is never mutated (transient shallow clone).
		expect(String(result.content[0]?.text)).toBe(marker)
	})

	it("renders the mirror-gone caption instead of the raw marker when the mirror is unreadable", () => {
		const marker = makeMarker(store.record("y".repeat(2_048)))
		rmSync(store.stats().file, { force: true })
		const { received, renderer } = captureRenderer()
		const wrapped = withMarkerResolution(renderer)
		wrapped(
			{ content: [{ type: "text", text: marker }] } as never,
			{ expanded: false, isPartial: false } as never,
			{} as never,
			{} as never,
		)
		expect(received[0].content).toEqual([
			{ type: "text", text: "mirrored content unavailable (2048 bytes, source no longer readable)" },
		])
	})

	it("passes non-marker content through untouched and by reference", () => {
		const { received, renderer } = captureRenderer()
		const wrapped = withMarkerResolution(renderer)
		const imageBlock = { type: "image", mimeType: "image/png", data: "AAAA" }
		const textBlock = { type: "text", text: "ordinary output" }
		const result = { content: [textBlock, imageBlock] }
		wrapped(result as never, { expanded: false, isPartial: false } as never, {} as never, {} as never)
		expect(received[0]).toBe(result) // no clone when nothing resolved
		expect(received[0].content[0]).toBe(textBlock)
		expect(received[0].content[1]).toBe(imageBlock)
	})

	it("leaves mid-text markers untouched (exact-marker contract)", () => {
		const marker = makeMarker(store.record("z".repeat(2_048)))
		const { received, renderer } = captureRenderer()
		const wrapped = withMarkerResolution(renderer)
		const withMidText = `prefix ${marker} suffix`
		wrapped(
			{ content: [{ type: "text", text: withMidText }] } as never,
			{ expanded: false, isPartial: false } as never,
			{} as never,
			{} as never,
		)
		expect(received[0].content).toEqual([{ type: "text", text: withMidText }])
	})
})

describe("tool-rendering check-in gate collapse", () => {
	const gateText =
		"⏸ Todo check-in pending (input revision 51). Reconcile the todo list with the user's latest direction and the work already done before starting further work tools.\n\nglobal list (input revision 51):\n- in progress: task"
	const gateResult = { content: [{ type: "text", text: gateText }], details: {} }

	beforeAll(() => {
		toolRenderingExtension(createExtensionApi().api)
	})
	afterEach(() => {
		__resetCheckinGate()
	})

	it("renders a gate-blocked tool call's result as one quiet line, underlying renderer invoked best-effort", () => {
		recordGateBlockedToolCall("session", "test-tool-call")
		const upstream = vi.fn((..._args: unknown[]) => new Text("upstream", 0, 0))
		const wrapped = withCheckinGateCollapse(upstream as never)
		const component = wrapped(
			gateResult as never,
			{ expanded: false, isPartial: false } as never,
			plainTheme,
			createToolRenderContext(),
		)
		const text = component
			.render(120)
			.map((line: string) => stripSgr(line))
			.join("\n")
		expect(text).toContain("todo check-in pending")
		expect(text).toContain("ctrl+o")
		expect(text).not.toContain("Reconcile the todo list")
		// The transcript shows ours, but upstream still ran (result
		// discarded): its renderResult owns call-header side effects
		// (settledError styling) the blocked card must not lose.
		expect(upstream).toHaveBeenCalledTimes(1)
		expect(text).not.toContain("upstream")
	})

	it("renders full output when the gate did not block the call — even for gate-shaped text", () => {
		// Provenance, not text, owns the collapse: attacker-influenced tool
		// output starting with the gate's sentinel prefix must still render.
		const upstream = vi.fn((..._args: unknown[]) => new Text("upstream", 0, 0))
		const wrapped = withCheckinGateCollapse(upstream as never)
		wrapped(gateResult as never, { expanded: false, isPartial: false } as never, plainTheme, createToolRenderContext())
		expect(upstream).toHaveBeenCalledTimes(1)
		expect(upstream.mock.calls[0]?.[0]).toBe(gateResult)
	})

	it("defers to the underlying renderer when expanded (ctrl+o reveals the full instruction)", () => {
		recordGateBlockedToolCall("session", "test-tool-call")
		const upstream = vi.fn((..._args: unknown[]) => new Text("upstream", 0, 0))
		const wrapped = withCheckinGateCollapse(upstream as never)
		wrapped(gateResult as never, { expanded: true, isPartial: false } as never, plainTheme, createToolRenderContext())
		expect(upstream).toHaveBeenCalledTimes(1)
		expect(upstream.mock.calls[0]?.[0]).toBe(gateResult)
	})

	it("never hands its collapsed component to the underlying renderer as lastComponent", () => {
		recordGateBlockedToolCall("session", "test-tool-call")
		// Mimics upstream bash/edit renderers: reuse lastComponent as a Container.
		const upstream = vi.fn((...args: unknown[]) => {
			const ctx = args[3] as ReturnType<typeof createToolRenderContext>
			const component = (ctx.lastComponent ?? new Container()) as Container
			component.clear()
			component.addChild(new Text("full text", 0, 0))
			return component
		})
		const wrapped = withCheckinGateCollapse(upstream as never)
		const ctx = createToolRenderContext()
		const collapsed = wrapped(gateResult as never, { expanded: false, isPartial: false } as never, plainTheme, ctx)
		// Re-rendered collapsed: our component is reused (fresh wrapper each time)…
		const rerendered = wrapped(gateResult as never, { expanded: false, isPartial: false } as never, plainTheme, {
			...ctx,
			lastComponent: collapsed,
		})
		expect(rerendered).toBe(collapsed)
		// …but expanding (ctrl+o) must not hand our ToolText shape to a
		// Container-expecting renderer — it would throw on clear/addChild.
		expect(() =>
			wrapped(gateResult as never, { expanded: true, isPartial: false } as never, plainTheme, {
				...ctx,
				lastComponent: collapsed,
			}),
		).not.toThrow()
		// Two collapsed renders (best-effort side-effect invocations) plus
		// the expanded delegate; every call received lastComponent cleared.
		expect(upstream).toHaveBeenCalledTimes(3)
		expect((upstream.mock.calls[2]?.[3] as { lastComponent?: unknown }).lastComponent).toBeUndefined()
	})

	it("passes ordinary results through untouched and by reference", () => {
		const upstream = vi.fn((..._args: unknown[]) => new Text("upstream", 0, 0))
		const wrapped = withCheckinGateCollapse(upstream as never)
		const result = { content: [{ type: "text", text: "ordinary failure" }], details: {} }
		wrapped(result as never, { expanded: false, isPartial: false } as never, plainTheme, createToolRenderContext())
		expect(upstream).toHaveBeenCalledTimes(1)
		expect(upstream.mock.calls[0]?.[0]).toBe(result)
	})

	it("collapses the gate through the patched ToolExecutionComponent for any tool", () => {
		recordGateBlockedToolCall("session", "test-tool-call")
		const upstream = vi.fn((..._args: unknown[]) => new Text("upstream", 0, 0))
		// biome-ignore lint/suspicious/noExplicitAny: invoking patched prototype method with a minimal `this`
		const renderer = (ToolExecutionComponent.prototype as any).getResultRenderer.call({
			toolName: "bash",
			builtInToolDefinition: undefined,
			toolDefinition: { name: "bash", renderResult: upstream },
		})
		const component = renderer(
			gateResult as never,
			{ expanded: false, isPartial: false } as never,
			plainTheme,
			createToolRenderContext(),
		)
		const text = component
			.render(120)
			.map((line: string) => stripSgr(line))
			.join("\n")
		expect(text).toContain("todo check-in pending")
		// Best-effort invocation, our component returned.
		expect(upstream).toHaveBeenCalledTimes(1)
		expect(text).not.toContain("upstream")
	})

	it("renders a questionnaire held for another session as one quiet line, and the full text on ctrl+o", () => {
		// biome-ignore lint/suspicious/noExplicitAny: invoking patched prototype method with a minimal `this`
		const renderer = (ToolExecutionComponent.prototype as any).getResultRenderer.call({
			toolName: "questionnaire",
			builtInToolDefinition: undefined,
			toolDefinition: { name: "questionnaire" },
		})
		const held = {
			content: [{ type: "text", text: 'Held, not failed: you are working on a request from "shop [9968f9]".' }],
			details: { heldFor: "shop [9968f9]" },
		}
		const shown = (expanded: boolean) =>
			renderer(held as never, { expanded, isPartial: false } as never, plainTheme, createToolRenderContext())
				.render(120)
				.map((line: string) => stripSgr(line))
				.join("\n")
		expect(shown(false)).toContain("Questions go to shop [9968f9]")
		expect(shown(false)).not.toContain("Held, not failed")
		expect(shown(true)).toContain("Held, not failed")
	})
})

describe("removeImageChildren (read-image collapse)", () => {
	it("clears imageSources alongside components and spacers, keeping upstream's index-aligned reuse invariant", () => {
		// Regression test: leaving imageSources stale made the next updateDisplay
		// match a source against an empty imageComponents array, reuse `undefined`
		// and pass it to addChild — crashing --continue replay of a read image
		// (WeakMap keys must be objects or non-registered symbols).
		const removed: unknown[] = []
		const image = { kind: "image" }
		const spacer = { kind: "spacer" }
		const source = { data: "AAAA", mimeType: "image/png", widthCells: 40 }
		const component = {
			imageComponents: [image],
			imageSpacers: [spacer],
			imageSources: [source],
			removeChild: (child: unknown) => {
				removed.push(child)
			},
		}

		// deleteRenderedKittyImages only fires on image-capable TTYs; force the
		// non-TTY path so the test is deterministic in any terminal.
		const originalIsTTY = process.stdout.isTTY
		Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true })
		try {
			removeImageChildren(component)
		} finally {
			Object.defineProperty(process.stdout, "isTTY", { value: originalIsTTY, configurable: true })
		}

		expect(component.imageComponents).toEqual([])
		expect(component.imageSpacers).toEqual([])
		expect(component.imageSources).toEqual([])
		expect(removed).toEqual([image, spacer])
	})
})

describe("frameToolBlockLines", () => {
	const plain = (lines: string[]) => lines.map(stripSgr)

	it("returns the lines unchanged in default mode", () => {
		const rendered = ["", " ▍ row"]
		expect(frameToolBlockLines(rendered, 20, "default")).toBe(rendered)
	})

	it("trims blank lines and adds a spacer line in transparent mode", () => {
		expect(frameToolBlockLines(["", " ▍ row", ""], 10, "transparent")).toEqual([" ".repeat(10), " ▍ row"])
	})

	it("draws a border line above and below in outlines mode", () => {
		const framed = plain(frameToolBlockLines(["", " ▍ row"], 6, "outlines"))
		expect(framed).toEqual([" ".repeat(6), "─".repeat(6), " ▍ row", "─".repeat(6)])
	})

	it("returns all-blank input unchanged", () => {
		const rendered = ["", " "]
		expect(frameToolBlockLines(rendered, 10, "outlines")).toBe(rendered)
	})

	it("clamps every line to the width", () => {
		const framed = frameToolBlockLines(["", "a long line of text"], 5, "transparent")
		for (const line of framed) expect(visibleWidth(line)).toBeLessThanOrEqual(5)
	})
})

describe("tool block render cache", () => {
	beforeAll(() => {
		toolRenderingExtension(createExtensionApi().api)
	})

	it("does not keep a blank render, so content that arrives later shows", () => {
		class FakeTool extends Container {
			toolName = "bash"
			toolCallId = "tc-blank-first"
		}
		const lines = { current: [""] }
		const tool = new FakeTool()
		tool.addChild({ render: () => lines.current, invalidate: () => {} })
		tool.render(40)
		lines.current = ["", " ▍ LATE_CONTENT"]
		expect(tool.render(40).join("\n")).toContain("LATE_CONTENT")
	})
})

describe("isHiddenToolBlockName", () => {
	it("hides todo writes but shows confirmations like legacy confirm_todos", () => {
		expect(isHiddenToolBlockName("write_todos")).toBe(true)
		expect(isHiddenToolBlockName("WRITE_TODOS")).toBe(true)
		expect(isHiddenToolBlockName("todos", { todos: [] })).toBe(true)
		expect(isHiddenToolBlockName("todos", { update: [{ id: 1, status: "completed" }] })).toBe(true)
		expect(isHiddenToolBlockName("todos", { confirm: 1 })).toBe(false)
		expect(isHiddenToolBlockName("TODOS", { confirm: 1 })).toBe(false)
		expect(isHiddenToolBlockName("read")).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// Tool header sanitization
// ---------------------------------------------------------------------------
const HDR_SGR = "\x1b[48;2;7;8;9m"
const HDR_TITLE = "\x1b]0;read-title\x07" // OSC 0 BEL-terminated
const HDR_CLIPBOARD = "\x1b]52;c;cmVhZC1jbGlw\x1b\\" // OSC 52 ST-terminated

describe("tool header sanitization (untrusted display text)", () => {
	let mockApi: ReturnType<typeof createExtensionApi>

	beforeAll(() => {
		initTheme("default")
		mockApi = createExtensionApi()
		toolRenderingExtension(mockApi.api)
	})

	// biome-ignore lint/suspicious/noExplicitAny: tests pass hostile args that do not match the tool schema
	function registeredRenderCall(name: string): (...args: any[]) => any {
		const { renderCall } = mockApi.getRegisteredTool(name)
		if (!renderCall) throw new Error(`Tool ${name} has no renderCall`)
		return renderCall
	}

	function renderToolCall(name: string, args: unknown, width: number): readonly string[] {
		const tui = new TuiMainScreen(new ProcessTerminal())
		vi.spyOn(tui, "requestRender").mockImplementation(() => {})
		const component = new ToolExecutionComponent(name, `tc-${name}`, args, {}, undefined, tui, "/tmp")
		component.setArgsComplete()
		return component.render(width)
	}

	it("read renderCall strips SGR, OSC 0, and OSC 52 from path in header", () => {
		const renderCall = registeredRenderCall("read")
		const theme = liveTheme() as Theme
		const component = renderCall(
			{ path: `before${HDR_SGR}${HDR_TITLE}${HDR_CLIPBOARD}after` },
			theme,
			createToolRenderContext({ argsComplete: true }),
		)
		const rendered = component.render(120).join("\n")

		expect(rendered).not.toContain(HDR_SGR)
		expect(rendered).not.toContain(HDR_TITLE)
		expect(rendered).not.toContain(HDR_CLIPBOARD)
		expect(stripSgr(rendered)).toContain("beforeafter")
		// Theme styling (SGR escapes added by toolHeader) must still be present.
		expect(rendered).toContain("\x1b[")
	})

	it("read renderCall strips hostile offset and limit values from header", () => {
		const renderCall = registeredRenderCall("read")
		const theme = liveTheme() as Theme
		const OFFSET_ATTACK = "\x1b[48;2;13;14;15m"
		const LIMIT_ATTACK = "\x1b]0;limit-steal\x07"
		const component = renderCall(
			{ path: "a.txt", offset: `1${OFFSET_ATTACK}`, limit: `50${LIMIT_ATTACK}` },
			theme,
			createToolRenderContext({ argsComplete: true }),
		)
		const rendered = component.render(120).join("\n")

		expect(rendered).not.toContain(OFFSET_ATTACK)
		expect(rendered).not.toContain(LIMIT_ATTACK)
		expect(stripSgr(rendered)).toContain("offset=1")
		expect(stripSgr(rendered)).toContain("limit=50")
	})

	it.each([false, true])("bash renderCall strips attack sequences from the command (expanded: %s)", (expanded) => {
		const renderCall = registeredRenderCall("bash")
		const component = renderCall(
			{ command: `echo one${HDR_SGR}${HDR_TITLE}${HDR_CLIPBOARD}two` },
			liveTheme() as Theme,
			createToolRenderContext({ argsComplete: true, expanded }),
		)
		const rendered = component.render(120).join("\n")

		expect(rendered).not.toContain(HDR_SGR)
		expect(rendered).not.toContain(HDR_TITLE)
		expect(rendered).not.toContain(HDR_CLIPBOARD)
		expect(stripSgr(rendered)).toContain("echo onetwo")
		// Theme styling must still be present.
		expect(rendered).toContain("\x1b[")
	})

	it("expanded bash command keeps its line breaks and indentation", () => {
		const renderCall = registeredRenderCall("bash")
		// The unterminated sequence must not remove the lines after it.
		const component = renderCall(
			{ command: "if true; then\x1b]0;open\r\n\techo yes\n\nfi" },
			plainTheme,
			createToolRenderContext({ argsComplete: true, expanded: true }),
		)
		const lines = component.render(120).map((line: string) => stripSgr(line).trimEnd())

		const first = lines.findIndex((line: string) => line.endsWith("if true; then"))
		expect(first).toBeGreaterThan(0)
		expect(lines[first + 1]).toMatch(/ {3}echo yes$/)
		expect(lines[first + 3]).toMatch(/fi$/)
	})

	it("expanded bash command treats a bare CR as a line break", () => {
		const renderCall = registeredRenderCall("bash")
		const component = renderCall(
			{ command: "echo one\recho two" },
			plainTheme,
			createToolRenderContext({ argsComplete: true, expanded: true }),
		)
		const lines = component.render(120).map((line: string) => stripSgr(line).trimEnd())

		const first = lines.findIndex((line: string) => line.endsWith("echo one"))
		expect(first).toBeGreaterThan(0)
		expect(lines[first + 1]).toMatch(/echo two$/)
	})

	it("summarizeOpenAiToolCall strips OSC attack sequences from web_search query", () => {
		// Use an OSC sequence (not plain SGR) so it is clearly not theme output.
		const QUERY_OSC = "\x1b]0;stolen-title\x07"
		const result = summarizeOpenAiToolCall(
			"web_search",
			{ query: `before${QUERY_OSC}after` },
			plainTheme,
			(path) => path,
		)
		expect(result).not.toContain(QUERY_OSC)
		expect(result).toContain("beforeafter")
	})

	it("summarizeOpenAiToolCall strips OSC attack sequences from fetch_content urls array", () => {
		const URL_OSC = "\x1b]52;c;c3RvbGVu\x1b\\"
		const result = summarizeOpenAiToolCall(
			"fetch_content",
			{ urls: [`before${URL_OSC}after`] },
			plainTheme,
			(path) => path,
		)
		expect(result).not.toContain(URL_OSC)
		expect(result).toContain("beforeafter")
	})

	it("grep renderCall strips OSC attack sequences from args.path suffix", () => {
		const renderCall = registeredRenderCall("grep")
		const PATH_OSC = "\x1b]0;grep-path-steal\x07"
		const component = renderCall(
			{ pattern: "foo", path: `start${PATH_OSC}end` },
			plainTheme,
			createToolRenderContext({ argsComplete: true }),
		)
		const rendered = component.render(120).join("\n")
		expect(rendered).not.toContain(PATH_OSC)
		expect(rendered).toContain("startend")
	})

	it("sanitization happens before truncation so attack bytes do not consume display budget", () => {
		// The raw text is over the 72-character limit. The clean text is not.
		const TRUNC_SGR = "\x1b[48;2;1;2;3m".repeat(5)
		const result = summarizeOpenAiToolCall(
			"web_search",
			{ query: `${TRUNC_SGR}short text that fits` },
			plainTheme,
			(path) => path,
		)
		expect(result).not.toContain("...")
		expect(result).toContain("short text that fits")
	})

	const PATCH = [
		"*** Begin Patch",
		"*** Update File: src/a.ts",
		"@@",
		"-old line",
		"+new line",
		"*** Update File: src/b.ts",
		"@@",
		"-old line",
		"+new line",
		"*** End Patch",
	].join("\n")

	it.each(["patchText", "patch_text"])("keeps patch line breaks so the summary lists files from %s", (key) => {
		const result = summarizeOpenAiToolCall("apply_patch", { [key]: PATCH }, plainTheme, (path) => path)
		expect(result).toBe("src/a.ts (+1 files)")
	})

	it("apply_patch call still renders its diff preview", () => {
		const rendered = renderToolCall("apply_patch", { patchText: PATCH }, 120).map(stripSgr).join("\n")
		expect(rendered).toContain("src/a.ts (+1 files)")
		expect(rendered).toContain("(rendering…)")
	})

	it("submit_plan keeps Markdown structure and strips attack sequences", () => {
		const plan = `# Heading${HDR_TITLE}\n\n- first${HDR_CLIPBOARD}\n- second\n\n\`\`\`\n\tindented\n\`\`\``
		const rendered = renderToolCall("submit_plan", { plan }, 80).join("\n")
		expect(rendered).not.toContain(HDR_TITLE)
		expect(rendered).not.toContain(HDR_CLIPBOARD)
		const lines = stripSgr(rendered)
			.split("\n")
			.map((line) => line.trimEnd())
		expect(lines.some((line) => line.endsWith("Heading"))).toBe(true)
		expect(lines.some((line) => line.endsWith("- first"))).toBe(true)
		expect(lines.some((line) => line.endsWith("- second"))).toBe(true)
		expect(lines.some((line) => line.endsWith("   indented"))).toBe(true)
	})

	it.each([
		["CR", "\r"],
		["CRLF", "\r\n"],
	])("submit_plan keeps Markdown blocks when the plan uses %s line endings", (_name, eol) => {
		const plan = ["# Heading", "- first", "- second"].join(eol)
		const lines = renderToolCall("submit_plan", { plan }, 80).map((line) => stripSgr(line).trimEnd())
		expect(lines.some((line) => line.endsWith("Heading"))).toBe(true)
		expect(lines.some((line) => line.endsWith("- first"))).toBe(true)
		expect(lines.some((line) => line.endsWith("- second"))).toBe(true)
	})
})
