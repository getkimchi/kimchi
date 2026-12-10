import { emitKeypressEvents } from "node:readline"
import { type ExtensionUIContext, type KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent"
import type { Component, TUI } from "@earendil-works/pi-tui"
import { buildLogoLines } from "../components/logo-art.js"
import { askRemoteSetup, askStartLocation } from "../extensions/remote-start-questionnaire.js"

type CustomFactory<T> = (
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: T) => void,
) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>

/** Keyboard names emitted by readline, before they become pi-tui input. */
export interface TerminalKeyEvent {
	name?: string
	sequence?: string
	ctrl?: boolean
	shift?: boolean
}

export function toTerminalInput(key: TerminalKeyEvent): string {
	if (key.ctrl && key.name === "c") return "\x1b" // Cancel, like Escape. No raw process exit.
	if (key.name === "return") return "\r"
	if (key.name === "tab" && key.shift) return "\x1b[Z"
	if (key.name === "tab") return "\t"
	if (key.name === "escape") return "\x1b"
	if (key.name === "left") return "\x1b[D"
	if (key.name === "right") return "\x1b[C"
	if (key.name === "up") return "\x1b[A"
	if (key.name === "down") return "\x1b[B"
	return key.sequence ?? key.name ?? ""
}

/** Kimchi brand orange — same as the logo SVG / OAuth pages (`#FF521D`). */
export const KIMCHI_BRAND_ORANGE = "#FF521D"

/** A real Theme, not global theme state. Supplies every token QuestionForm uses, no deep imports. */
export function createPromptTheme(): Theme {
	// The constructor types a whole application palette; this host intentionally hosts only QuestionForm's known tokens.
	// truecolor + brand orange so the pre-session wordmark matches a real Kimchi session, not a dull 256-color amber.
	const foreground = {
		text: "",
		thinkingXhigh: "",
		accent: KIMCHI_BRAND_ORANGE,
		bashMode: "#55aa77",
		muted: "#888888",
		dim: "#888888",
		success: "#55aa77",
		warning: KIMCHI_BRAND_ORANGE,
		error: "#dd6666",
	} as unknown as ConstructorParameters<typeof Theme>[0]
	const background = { selectedBg: "#303030" } as unknown as ConstructorParameters<typeof Theme>[1]
	return new Theme(foreground, background, "truecolor")
}

/**
 * Host the actual questionnaire form before main()/AgentSession has a TUI.
 * The editor/form only touch terminal.rows and requestRender, so this thin adapter does not create a second TUI.
 */
export async function promptQuestionnaireBeforeSession<T>(
	factory: CustomFactory<T>,
	_options?: Parameters<ExtensionUIContext["custom"]>[1],
	io: { stdin: typeof process.stdin; stdout: typeof process.stdout } = process,
): Promise<T> {
	const input = io.stdin
	const output = io.stdout
	const wasRaw = input.isRaw
	let _selected!: T
	let finished = false
	let component: (Component & { dispose?(): void }) | undefined
	let complete: (result: T) => void = () => {}
	const completion = new Promise<T>((resolve) => {
		complete = (result: T) => {
			if (finished) return
			finished = true
			_selected = result
			resolve(result)
		}
	})
	const tui = {
		terminal: { rows: output.rows || 40 },
		requestRender: () => draw(),
	} as unknown as TUI
	// A real Theme (not a mock): orange accent for the frame and the focused option.
	const theme = createPromptTheme()

	function draw(): void {
		if (!component) return
		output.write("\x1b[2J\x1b[H")
		// Kimchi wordmark first so the pre-session prompt is clearly a Kimchi start, not another agent CLI.
		for (const line of buildLogoLines(theme)) output.write(`${line}\n`)
		output.write("\n")
		for (const line of component.render(Math.max(1, output.columns || 100))) output.write(`${line}\n`)
	}
	function onKeypress(_text: string, key: TerminalKeyEvent): void {
		const data = toTerminalInput(key)
		if (data) component?.handleInput?.(data)
	}

	component = await factory(tui, theme, {} as unknown as KeybindingsManager, complete)
	emitKeypressEvents(input)
	try {
		if (input.setRawMode) input.setRawMode(true)
		input.resume()
		input.on("keypress", onKeypress)
		output.on("resize", draw)
		draw()
		return await completion
	} finally {
		input.removeListener("keypress", onKeypress)
		output.removeListener("resize", draw)
		if (input.setRawMode) input.setRawMode(wasRaw ?? false)
		if (!wasRaw) input.pause()
		component.dispose?.()
		output.write("\x1b[2J\x1b[H")
	}
}

/** Pre-session Remote setup — no current-folder vs scratch (that is only for in-session /remote-start). */
export function askRemoteSetupBeforeSession(
	cwd: string,
	fixedWorkspace?: Parameters<typeof askRemoteSetup>[1],
): ReturnType<typeof askRemoteSetup> {
	return askRemoteSetup({ cwd, ui: { custom: promptQuestionnaireBeforeSession } }, fixedWorkspace, {
		offerStartMode: false,
	})
}

/** Local / Remote, asked in the terminal before any Kimchi session exists. */
export function askStartLocationBeforeSession(cwd = process.cwd()): ReturnType<typeof askStartLocation> {
	return askStartLocation({ cwd, ui: { custom: promptQuestionnaireBeforeSession } })
}
