import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent"
import { initTheme } from "@earendil-works/pi-coding-agent"
import type { TUI } from "@earendil-works/pi-tui"
import { visibleWidth } from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { GateState } from "../../reporting/gate.js"
import { formatUserReport, type SendResult, type UserReport } from "../../reporting/user-report.js"
import { createContext } from "../__mocks__/context.js"
import { ReportScreenComponent, type ReportScreenDeps, type ReportScreenOptions } from "./screen.js"

const ENTER = "\r"
const ESCAPE = "\x1b"
const ARROW_DOWN = "\x1b[B"
const ARROW_UP = "\x1b[A"
const PAGE_DOWN = "\x1b[6~"
const PAGE_UP = "\x1b[5~"
const CTRL_S = "\x13"

beforeAll(() => {
	initTheme("default")
})

function plainTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		getFgAnsi: () => "",
	} as unknown as Theme
}

function keybindings(): KeybindingsManager {
	return { matches: () => false } as unknown as KeybindingsManager
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal renders contain ANSI escapes
const ANSI_RE = /\x1b\[[0-9;]*m/g
function textOf(component: ReportScreenComponent, width = 100): string {
	return component
		.render(width)
		.map((line) => line.replace(ANSI_RE, ""))
		.join("\n")
}

async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0))
}

function make(
	overrides: {
		gate?: GateState
		note?: string
		rows?: number
		diagnostics?: ReportScreenDeps["collect"]
		prepareNote?: ReportScreenDeps["prepareNote"]
		send?: () => Promise<SendResult>
		now?: () => number
		startAt?: ReportScreenOptions["startAt"]
		source?: ReportScreenOptions["source"]
		trigger?: ReportScreenOptions["trigger"]
	} = {},
) {
	const tui = {
		requestRender: vi.fn(),
		terminal: { rows: overrides.rows ?? 60, cols: 100 },
	} as unknown as TUI
	const ctx = createContext({ sessionManager: { getSessionId: () => "00000000-0000-4000-8000-000000000001" } })
	const done = vi.fn()
	let automaticTime = 0
	const deps: ReportScreenDeps = {
		prepareNote: vi.fn(overrides.prepareNote ?? (async (text: string) => text.trim())),
		collect:
			overrides.diagnostics ??
			vi.fn(() => [
				{ key: "version", label: "Kimchi version", value: "1.2.3" },
				{ key: "reason", label: "Model request", value: "bad_request" },
			]),
		send: overrides.send ? vi.fn(overrides.send) : vi.fn(async (): Promise<SendResult> => "sent"),
		save: vi.fn(() => "/tmp/kimchi-report.txt"),
		gateState: vi.fn(() => overrides.gate ?? "allowed"),
		now: overrides.now ?? (() => (automaticTime += 301)),
	}
	const component = new ReportScreenComponent(
		ctx,
		tui,
		plainTheme(),
		keybindings(),
		{
			initialNote: overrides.note ?? "The request failed",
			source: overrides.source ?? "command",
			trigger: overrides.trigger,
			startAt: overrides.startAt,
			deps,
		},
		done,
	)
	return { component, ctx, done, deps, tui }
}

async function review(component: ReportScreenComponent): Promise<void> {
	component.handleInput(ENTER)
	await flush()
}

describe("ReportScreenComponent — note step", () => {
	it("renders the prompt and keeps an empty note on step one", async () => {
		const { component } = make({ note: "" })
		expect(textOf(component)).toContain("What went wrong?")
		expect(textOf(component)).toContain("Next you see exactly what will be sent.")
		await review(component)
		expect(textOf(component)).toContain("Write a few words first.")
		expect(textOf(component)).not.toContain("This is everything that will be sent")
	})

	it("supports a newline and preserves the typed note across Back", async () => {
		const { component, done } = make({ note: "first line" })
		component.handleInput("\x1b\r")
		await review(component)
		expect(textOf(component)).toContain("This is everything that will be sent")
		component.handleInput(ARROW_DOWN)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(textOf(component)).toContain("What went wrong?")
		component.handleInput(ESCAPE)
		expect(done).toHaveBeenCalledWith("cancelled")
	})

	it("shows the redaction failure and saves the unchecked text with the warning flag", async () => {
		const { component, deps, done } = make()
		vi.mocked(deps.prepareNote).mockRejectedValue(new Error("redactor unavailable"))
		await review(component)
		expect(textOf(component)).toContain("could not check the note for secrets")
		expect(textOf(component)).toContain("[Ctrl+S] Save to a file as typed")
		expect(deps.send).not.toHaveBeenCalled()
		component.handleInput(CTRL_S)
		expect(deps.save).toHaveBeenCalledWith(expect.objectContaining({ message: "The request failed" }), true)
		expect(done).toHaveBeenCalledWith("saved")
	})

	it("cancels from step one", () => {
		const { component, done } = make()
		component.handleInput(ESCAPE)
		expect(done).toHaveBeenCalledWith("cancelled")
	})

	it("prepares immediately at the check step and stays on step one if preparation fails", async () => {
		const pending = make({ startAt: "check" })
		expect(pending.deps.prepareNote).toHaveBeenCalledExactlyOnceWith("The request failed")
		expect(textOf(pending.component)).toContain("Checking the note for secrets…")
		const failed = make({
			startAt: "check",
			prepareNote: async () => {
				throw new Error("redactor unavailable")
			},
		})
		await flush()
		expect(textOf(failed.component)).toContain("What went wrong?")
		expect(textOf(failed.component)).toContain("could not check the note for secrets")
		expect(textOf(failed.component)).not.toContain("This is everything that will be sent")
	})
})

describe("ReportScreenComponent — review and choices", () => {
	it("shows the complete card report before Send as written and ignores Enter for 300 ms", async () => {
		let now = 0
		const { component, deps, done } = make({
			startAt: "check",
			source: "card",
			trigger: "model_failure",
			rows: 200,
			now: () => now,
		})
		await flush()
		const shown = textOf(component, 140)
		expect(shown).toContain("This is everything that will be sent")
		expect(shown).toContain("→ Send")
		component.handleInput(ENTER)
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).not.toHaveBeenCalled()
		now = 299
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		now = 598
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		now = 898
		component.handleInput(ENTER)
		await flush()
		expect(done).toHaveBeenCalledWith("sent")
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0] as UserReport
		expect(sent.source).toBe("card")
		for (const line of formatUserReport(sent)) expect(shown).toContain(line)
	})

	it("restarts the Enter wait on every repeat and sends only after 300 ms of quiet", async () => {
		let now = 0
		const { component, deps, done } = make({ startAt: "check", now: () => now })
		await flush()
		for (; now <= 2000; now += 30) {
			component.handleInput(ENTER)
			expect(deps.send).not.toHaveBeenCalled()
		}
		now += 300
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
		expect(done).toHaveBeenCalledOnce()
		expect(done).toHaveBeenCalledWith("sent")
	})

	it("does not restart the Enter wait for other keys", async () => {
		let now = 0
		const { component, deps } = make({ startAt: "check", now: () => now })
		await flush()
		now = 100
		component.handleInput(PAGE_DOWN)
		now = 299
		component.handleInput(PAGE_UP)
		now = 300
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
	})

	it("ignores Enter for 300 ms after every return to the review", async () => {
		let now = 0
		const { component, deps } = make({ now: () => now, send: async () => "failed" })
		await review(component)
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		now = 300
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
		component.handleInput(ENTER)
		expect(deps.save).not.toHaveBeenCalled()
		now = 600
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledOnce()
	})
	it("sends the reviewed object and notifies with its session reference", async () => {
		const { component, deps, done, ctx } = make()
		await review(component)
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledTimes(1)
		expect(done).toHaveBeenCalledWith("sent")
		expect(ctx.ui.notify).toHaveBeenCalledWith("Report sent. Reference: 00000000-0000-4000-8000-000000000001", "info")
	})

	it("saves the same reviewed object", async () => {
		const { component, deps, done } = make()
		await review(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledWith(expect.objectContaining({ message: "The request failed" }), false)
		expect(done).toHaveBeenCalledWith("saved")
	})

	it("goes Back with the typed note and closes on the second Esc", async () => {
		const { component, done } = make()
		await review(component)
		component.handleInput(ESCAPE)
		expect(textOf(component)).toContain("The request failed")
		expect(done).not.toHaveBeenCalled()
		component.handleInput(ESCAPE)
		expect(done).toHaveBeenCalledWith("cancelled")
	})

	it("does not allow the disabled conversation line to be selected", async () => {
		const { component, deps, done } = make()
		await review(component)
		for (let index = 0; index < 10; index++) component.handleInput(ARROW_DOWN)
		expect(textOf(component)).toContain("Include the conversation (not available yet)")
		expect(textOf(component)).toContain("→ Back")
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		expect(deps.save).not.toHaveBeenCalled()
		expect(done).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("What went wrong?")
	})

	it("keeps the failed report on step two with Save selected", async () => {
		const { component, deps, done } = make({ send: async () => "failed" })
		await review(component)
		component.handleInput(ENTER)
		await flush()
		expect(done).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("The report could not be sent. You can save it to a file.")
		expect(textOf(component)).toContain("→ Save to a file")
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledTimes(1)
	})

	it("closes during a send and delivers a later failure by notification", async () => {
		let finish: ((result: SendResult) => void) | undefined
		const { component, done, ctx } = make({
			send: () =>
				new Promise<SendResult>((resolve) => {
					finish = resolve
				}),
		})
		await review(component)
		component.handleInput(ENTER)
		expect(textOf(component)).toContain("Sending…")
		component.handleInput(ESCAPE)
		expect(done).toHaveBeenCalledWith("cancelled")
		finish?.("failed")
		await flush()
		expect(ctx.ui.notify).toHaveBeenCalledWith("The report could not be sent. You can save it to a file.", "warning")
	})
})

describe("ReportScreenComponent — user gate", () => {
	it.each([
		["denied", "Your organization has turned reports off."],
		["unknown", "Kimchi could not check your organization's policy, so it can't send."],
	] as const)("removes Send and explains the %s gate", async (gate, sentence) => {
		const { component, deps } = make({ gate })
		await review(component)
		const text = textOf(component)
		expect(text).toContain(sentence)
		expect(text).toContain("→ Save to a file")
		expect(text).not.toContain("→ Send")
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledTimes(1)
		expect(deps.send).not.toHaveBeenCalled()
	})

	it("checks the gate again on Send and removes Send when it changes", async () => {
		let gate: GateState = "allowed"
		const { component, deps } = make()
		vi.mocked(deps.gateState).mockImplementation(() => gate)
		await review(component)
		gate = "denied"
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("Your organization has turned reports off.")
		expect(textOf(component)).toContain("→ Save to a file")
	})
})

describe("ReportScreenComponent — scrolling and complete review", () => {
	it("scrolls the report with PageUp and PageDown", async () => {
		const diagnostics = Array.from({ length: 35 }, (_, index) => ({
			key: `fact${index}`,
			label: `Fact ${index}`,
			value: index,
		}))
		const { component } = make({ rows: 20, diagnostics: () => diagnostics })
		await review(component)
		component.handleInput(PAGE_DOWN)
		expect(textOf(component)).toContain("↑ ")
		component.handleInput(PAGE_UP)
		expect(textOf(component)).not.toContain("↑ ")
	})

	it("shows every diagnostic and the whole message and sends that same content", async () => {
		const diagnostics = Array.from({ length: 20 }, (_, index) => ({
			key: `fact${index}`,
			label: `Distinct diagnostic ${index}`,
			value: `value-${index}`,
		}))
		const { component, deps } = make({
			note: "first full line\nsecond full line",
			rows: 200,
			diagnostics: () => diagnostics,
		})
		await review(component)
		const text = textOf(component, 140)
		expect(text).toContain("first full line")
		expect(text).toContain("second full line")
		for (const line of diagnostics) expect(text).toContain(`${line.label}: ${line.value}`)
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0] as UserReport
		expect(sent.message).toBe("first full line\nsecond full line")
		expect(sent.diagnostics).toEqual(diagnostics)
		for (const line of formatUserReport(sent)) expect(text).toContain(line)
	})

	for (const width of [1, 2, 3, 4, 5, 8, 10, 16, 24]) {
		it(`renders both steps within width ${width} in a five-row terminal`, async () => {
			const { component } = make({ rows: 5 })
			for (const line of component.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
			await review(component)
			for (const line of component.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		})
	}

	it.each([
		{ width: 80, rows: 24 },
		{ width: 100, rows: 30 },
		{ width: 60, rows: 16 },
		{ width: 40, rows: 20 },
	])("shows every report row while paging and resizing at $width×$rows", async ({ width, rows }) => {
		const words = [`LONG${"x".repeat(116)}`, "wide世界🚀"]
		let serial = 0
		while (words.join(" ").length < 2950) words.push(`unique${serial++}x`)
		let note = words.join(" ")
		note += ` tail${"z".repeat(3000 - note.length - 5)}`
		expect(note).toHaveLength(3000)
		const diagnostics = Array.from({ length: 22 }, (_, index) => ({
			key: `diagnostic${index}`,
			label: `Unique diagnostic ${index}`,
			value: `distinct-value-${index}`,
		}))
		const { component, deps, tui } = make({ note, rows, diagnostics: () => diagnostics })
		await review(component)

		let currentWidth = width
		const capture = () => {
			const rendered = component.render(currentWidth).map((line) => line.replace(ANSI_RE, ""))
			const viewport = Math.max(0, Math.floor(tui.terminal.rows * 0.85) - 12)
			const offset = Number(/^│\s*↑ (\d+) more/.exec(rendered[1] ?? "")?.[1] ?? 0)
			const start = offset > 0 ? 2 : 1
			const rows: string[] = []
			for (const line of rendered.slice(start, start + viewport)) {
				const frame = /^│(.*)│$/.exec(line)?.[1]?.trim()
				if (frame === undefined) continue
				if (
					["→ Send", "  Send", "Save to a file", "Back", "Include the conversation"].some((label) =>
						frame.startsWith(label),
					)
				)
					break
				rows.push(frame)
			}
			return { offset, rows }
		}
		const page = (key: string, into: ReturnType<typeof capture>[]) => {
			component.handleInput(key)
			into.push(capture())
		}
		const collectDown = (resize = false): ReturnType<typeof capture>[] => {
			const pages = [capture()]
			for (let pageCount = 0; pageCount < 1000 && textOf(component, currentWidth).includes("↓ "); pageCount++) {
				page(PAGE_DOWN, pages)
				if (resize && pageCount === 1) {
					currentWidth = currentWidth === 100 ? 60 : currentWidth + 20
					;(tui.terminal as { rows: number }).rows = currentWidth === 60 ? 16 : 30
					pages.push(capture())
				}
			}
			expect(textOf(component, currentWidth)).not.toContain("↓ ")
			return pages
		}
		const collectUp = (): ReturnType<typeof capture>[] => {
			const pages = [capture()]
			for (let pageCount = 0; pageCount < 1000 && textOf(component, currentWidth).includes("↑ "); pageCount++) {
				page(PAGE_UP, pages)
			}
			expect(textOf(component, currentWidth)).not.toContain("↑ ")
			return pages
		}

		const down = collectDown()
		const up = collectUp()
		const resized = collectDown(true)
		collectUp()
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0] as UserReport
		const expected = formatUserReport(sent).join("\n").replace(/\s/gu, "")
		for (const [phase, collected] of [
			["down", down],
			["up", up],
			["resized", resized],
		] as const) {
			const rows = [...collected].sort((a, b) => a.offset - b.offset).flatMap((page) => page.rows)
			const characters = rows.join("").replace(/\s/gu, "")
			let cursor = 0
			let expectedIndex = 0
			for (const character of expected) {
				const found = characters.indexOf(character, cursor)
				expect(
					found,
					`${phase} missing ${JSON.stringify(expected.slice(expectedIndex, expectedIndex + 80))}`,
				).toBeGreaterThanOrEqual(0)
				cursor = found + 1
				expectedIndex++
			}
			expect(rows.join("\n")).not.toContain("...")
		}
		expect(sent.message).toHaveLength(3000)
	})

	it("does not move the selection into the disabled line with ArrowUp", async () => {
		const { component, deps } = make()
		await review(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ARROW_UP)
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledTimes(1)
	})
})
