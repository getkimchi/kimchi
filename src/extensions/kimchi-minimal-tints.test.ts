import type { ExtensionContext, ExtensionUIContext, SessionStartEvent } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import kimchiMinimalTintsExtension from "./kimchi-minimal-tints.js"

vi.mock("../settings-watcher.js", () => ({
	getActiveThemeName: () => "kimchi-minimal",
	onThemeChange: () => () => {},
}))
vi.mock("../theme-file-watcher.js", () => ({ onThemeFileChange: () => () => {} }))

const UNTINTED = "untinted"
const DARK_TEXT = "\x1b[38;2;51;51;51m"

const loadTheme = (name: string) => ({
	name,
	fgAnsi: new Map([["text", UNTINTED]]),
	bgAnsi: new Map([["userMessageBg", UNTINTED]]),
})

async function startSession(mode: ExtensionContext["mode"]) {
	const pi = createExtensionApi()
	kimchiMinimalTintsExtension(pi.api)
	const live = { theme: loadTheme("kimchi-minimal") }
	// Like pi: one proxy for the whole process, in front of the loaded Theme.
	const theme = new Proxy({}, { get: (_target, prop) => Reflect.get(live.theme, prop) }) as ExtensionUIContext["theme"]
	let sensor: { invalidate(): void } | undefined
	const setWidget = vi.fn((_key: string, content: unknown) => {
		if (typeof content === "function") sensor = content()
	})
	const ctx = createContext({ mode, ui: { theme, setWidget: setWidget as unknown as ExtensionUIContext["setWidget"] } })
	await pi.getHandler<SessionStartEvent>("session_start")({ type: "session_start", reason: "new" }, ctx)
	return { live, setWidget, invalidate: () => sensor?.invalidate() }
}

describe("kimchiMinimalTintsExtension", () => {
	beforeEach(() => {
		vi.stubEnv("COLORFGBG", "0;15") // light terminal
		vi.stubEnv("COLORTERM", "truecolor")
	})
	afterEach(() => vi.unstubAllEnvs())

	it("tints the theme pi loads after session_start", async () => {
		const { live, invalidate } = await startSession("tui")
		expect(live.theme.fgAnsi.get("text")).toBe(DARK_TEXT)

		live.theme = loadTheme("kimchi-minimal")
		invalidate()

		expect(live.theme.fgAnsi.get("text")).toBe(DARK_TEXT)
		expect(live.theme.bgAnsi.get("userMessageBg")).not.toBe(UNTINTED)
	})

	it("leaves other themes alone and tints again on the way back", async () => {
		const { live, invalidate } = await startSession("tui")

		live.theme = loadTheme("dracula")
		invalidate()
		expect(live.theme.fgAnsi.get("text")).toBe(UNTINTED)

		live.theme = loadTheme("kimchi-minimal")
		invalidate()
		expect(live.theme.fgAnsi.get("text")).toBe(DARK_TEXT)
	})

	it("registers no widget outside the TUI", async () => {
		const { setWidget } = await startSession("rpc")
		expect(setWidget).not.toHaveBeenCalled()
	})
})
