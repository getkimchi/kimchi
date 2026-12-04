import { emitKeypressEvents } from "node:readline"
import { type ExtensionUIContext, type KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent"
import type { Component, TUI } from "@earendil-works/pi-tui"
import { askRemoteSetup } from "../extensions/remote-start-questionnaire.js"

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

/** A real Theme, not global theme state. Supplies every token QuestionForm uses, no deep imports. */
export function createPromptTheme(): Theme {
	// The constructor types a whole application palette; this host intentionally hosts only QuestionForm's known tokens.
	const foreground = {
		text: "",
		thinkingXhigh: "",
		accent: "#d97706",
		muted: "#888888",
		dim: "#888888",
		success: "#55aa77",
		warning: "#d97706",
		error: "#dd6666",
	} as unknown as ConstructorParameters<typeof Theme>[0]
	const background = { selectedBg: "#303030" } as unknown as ConstructorParameters<typeof Theme>[1]
	return new Theme(foreground, background, "256color")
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
	let selected!: T
	let finished = false
	let component: (Component & { dispose?(): void }) | undefined
	let complete: (result: T) => void = () => {}
	const completion = new Promise<T>((resolve) => {
		complete = (result: T) => {
			if (finished) return
			finished = true
			selected = result
			resolve(result)
		}
	})
	const tui = {
		terminal: { rows: output.rows || 40 },
		requestRender: () => draw(),
	} as unknown as TUI
	// A real Theme (not a mock): the same tokens, tabs, neutral option text, and accent as the in-session form.
	const theme = createPromptTheme()

	function draw(): void {
		if (!component) return
		output.write("\x1b[2J\x1b[H")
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

/** The identical new-session questions, available to the pre-session prototype/flow paths. */
export function askRemoteSetupBeforeSession(
	cwd: string,
	fixedWorkspace?: Parameters<typeof askRemoteSetup>[1],
): ReturnType<typeof askRemoteSetup> {
	return askRemoteSetup({ cwd, ui: { custom: promptQuestionnaireBeforeSession } }, fixedWorkspace)
}
