import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent"
import { type Component, visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTeleportProgress } from "./progress.js"

interface CustomCall {
	factory: (
		tui: { requestRender: ReturnType<typeof vi.fn>; terminal: { rows: number; cols: number } },
		theme: Theme,
		kb: unknown,
		done: ReturnType<typeof vi.fn>,
	) => Component & { dispose?(): void }
	options: { overlay?: boolean; overlayOptions?: unknown }
	done: ReturnType<typeof vi.fn>
	tui: { requestRender: ReturnType<typeof vi.fn>; terminal: { rows: number; cols: number } }
	theme: Theme
	component?: Component & { dispose?(): void }
}

type DeferredMount = "immediate" | "manual"

function makeTheme(): Theme {
	return {
		fg: (_color: unknown, text: string) => text,
		bg: (_color: unknown, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
		strikethrough: (text: string) => text,
	} as unknown as Theme
}

function makeUi(mount: DeferredMount = "immediate"): {
	ui: ExtensionUIContext
	customCalls: CustomCall[]
	mountPending(): void
} {
	const customCalls: CustomCall[] = []
	const pendingMounts: Array<() => void> = []
	const custom = vi.fn((factory: CustomCall["factory"], options: CustomCall["options"]) => {
		const tui = { requestRender: vi.fn(), terminal: { rows: 30, cols: 80 } }
		const theme = makeTheme()
		const done = vi.fn()
		const call: CustomCall = { factory, options, done, tui, theme }
		customCalls.push(call)
		const mountFn = () => {
			call.component = factory(tui, theme, {}, done)
		}
		if (mount === "immediate") mountFn()
		else pendingMounts.push(mountFn)
		return Promise.resolve(undefined as unknown)
	})
	const ui = { custom } as unknown as ExtensionUIContext
	return {
		ui,
		customCalls,
		mountPending() {
			for (const fn of pendingMounts.splice(0)) fn()
		},
	}
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

describe("createTeleportProgress", () => {
	it("opens a centered 80% overlay via ui.custom on construction", () => {
		const h = makeUi()
		createTeleportProgress(h.ui)
		expect(h.customCalls).toHaveLength(1)
		expect(h.customCalls[0].options).toEqual({
			overlay: true,
			overlayOptions: { anchor: "center", width: "80%", maxHeight: "80%" },
		})
	})

	it("renders custom title and activity wording without changing the default overlay", () => {
		const h = makeUi()
		createTeleportProgress(h.ui, {
			title: "Remote Session",
			activityLabel: "Resuming remote workspace",
		})
		const joined = (h.customCalls[0].component?.render(80) ?? []).join("\n")
		expect(joined).toContain("Remote Session")
		expect(joined).toContain("Resuming remote workspace — input disabled")
		expect(joined).not.toContain("Teleporting in progress")
	})

	it("step + complete updates the panel and the rendered body contains the completed label", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		progress.step("Authenticating")
		progress.complete("Authenticated")
		const lines = h.customCalls[0].component?.render(80) ?? []
		const joined = lines.join("\n")
		expect(joined).toContain("Authenticated")
		expect(joined).toContain("✓")
	})

	it("finish calls done exactly once", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		progress.finish({ id: "ws1", url: "wss://x", description: "test" })
		expect(h.customCalls[0].done).toHaveBeenCalledTimes(1)
		expect(h.customCalls[0].done).toHaveBeenCalledWith(undefined)
	})

	it("stop after finish is a no-op (done called only once)", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		progress.finish({ id: "ws1", url: "wss://x", description: "test" })
		progress.stop()
		expect(h.customCalls[0].done).toHaveBeenCalledTimes(1)
	})

	it("stop closes the overlay", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		progress.stop()
		expect(h.customCalls[0].done).toHaveBeenCalledTimes(1)
	})

	it("promptGitToken switches the panel to git-token mode and renders the host", async () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		const promise = progress.promptGitToken("github.com")
		// Render after entering git-token mode.
		const joined = (h.customCalls[0].component?.render(80) ?? []).join("\n")
		expect(joined).toContain("github.com")
		// Don't leak the unresolved promise.
		progress.stop()
		const result = await promise
		expect(result).toEqual({ outcome: "skipped" })
	})

	it("promptGitToken resolves with submitted token after typing + Enter", async () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		const promise = progress.promptGitToken("github.com")
		const component = h.customCalls[0].component
		expect(component).toBeDefined()
		component?.handleInput?.("a")
		component?.handleInput?.("b")
		component?.handleInput?.("c")
		component?.handleInput?.("\r")
		const result = await promise
		expect(result).toEqual({ outcome: "submitted", token: "abc", save: true })
	})

	it("stop while a git-token prompt is mid-flight resolves it as skipped and closes once", async () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		const promise = progress.promptGitToken("github.com")
		progress.stop()
		const result = await promise
		expect(result).toEqual({ outcome: "skipped" })
		expect(h.customCalls[0].done).toHaveBeenCalledTimes(1)
	})

	it("promptGitToken after finish resolves immediately to skipped", async () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		progress.finish({ id: "ws1", url: "wss://x", description: "test" })
		const result = await progress.promptGitToken("github.com")
		expect(result).toEqual({ outcome: "skipped" })
	})

	it("setStepDetail renders a dim suffix on the active step", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		progress.step("Syncing workspace")
		progress.setStepDetail("12.3 MB / 30.0 MB (41%)")
		const joined = (h.customCalls[0].component?.render(80) ?? []).join("\n")
		expect(joined).toContain("Syncing workspace")
		expect(joined).toContain("12.3 MB / 30.0 MB (41%)")
	})

	it("fires onCancel on Esc while in progress mode", () => {
		const h = makeUi()
		const onCancel = vi.fn()
		createTeleportProgress(h.ui, { onCancel })
		h.customCalls[0].component?.handleInput?.("\x1b") // Esc
		expect(onCancel).toHaveBeenCalledTimes(1)
	})

	it("fires onCancel on Ctrl+C while in progress mode", () => {
		const h = makeUi()
		const onCancel = vi.fn()
		createTeleportProgress(h.ui, { onCancel })
		h.customCalls[0].component?.handleInput?.("\x03") // Ctrl+C
		expect(onCancel).toHaveBeenCalledTimes(1)
	})

	it("does not fire onCancel for Esc while in git-token mode (prompt handles it as skip)", async () => {
		const h = makeUi()
		const onCancel = vi.fn()
		const progress = createTeleportProgress(h.ui, { onCancel })
		const promise = progress.promptGitToken("github.com")
		h.customCalls[0].component?.handleInput?.("\x1b") // Esc — prompt should consume as skip
		const result = await promise
		expect(result).toEqual({ outcome: "skipped" })
		expect(onCancel).not.toHaveBeenCalled()
	})

	it("setCancelling renders a 'Cancelling…' header in place of the fun-phase spinner", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		progress.step("Syncing workspace")
		progress.setCancelling()
		const joined = (h.customCalls[0].component?.render(80) ?? []).join("\n")
		expect(joined).toContain("Cancelling…")
		expect(joined).toContain("Syncing workspace")
	})

	it("complete clears the step detail so it does not leak to the next step", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui)
		progress.step("Syncing workspace")
		progress.setStepDetail("12.3 MB / 30.0 MB (41%)")
		progress.complete("Workspace synced")
		progress.step("Opening session")
		const joined = (h.customCalls[0].component?.render(80) ?? []).join("\n")
		expect(joined).toContain("Workspace synced")
		expect(joined).toContain("Opening session")
		expect(joined).not.toContain("12.3 MB / 30.0 MB (41%)")
	})

	it("buffers early step calls until the factory mounts the panel", () => {
		const h = makeUi("manual")
		const progress = createTeleportProgress(h.ui)
		// Factory hasn't run yet; mutations should buffer without throwing.
		progress.step("Authenticating")
		progress.complete("Authenticated")
		progress.step("Preparing sandbox")
		// Mount the panel — buffered ops should flush.
		h.mountPending()
		const lines = h.customCalls[0].component?.render(80) ?? []
		const joined = lines.join("\n")
		expect(joined).toContain("Authenticated")
		expect(joined).toContain("Preparing sandbox")
	})
})

const FUN_PHRASES = [
	"Packing the jar",
	"Sealing the jar for transit",
	"Loading the cart",
	"Spinning up the kitchen",
	"Riding the conveyor",
	"Unpacking at the remote kitchen",
]
const PHASE_FRAMES = ["|", "/", "-", "\\", "○", "◔", "◑", "◕", "●", "·", "+", "×", "◐", "◓", "◒", "~"]
const STEP_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

function headerLine(lines: readonly string[]): string {
	// Row 0 is the top border, row 1 is empty, row 2 holds the header.
	return lines[2] ?? ""
}

describe("createTeleportProgress — static header and hint", () => {
	const HEADER = "Starting a session in QA Fix 1"
	const HINT = "Keys are paused until this finishes."

	it("shows the header in place of the fun phrases, with no phase frame", () => {
		const h = makeUi()
		createTeleportProgress(h.ui, { title: "Remote workspace", header: HEADER })
		const lines = h.customCalls[0].component?.render(80) ?? []
		expect(headerLine(lines)).toMatch(new RegExp(`^│ ${HEADER}\\s+│$`))
		const joined = lines.join("\n")
		for (const phrase of FUN_PHRASES) expect(joined).not.toContain(phrase)
	})

	it("never shows a fun phrase or a phase frame, even after several phase cycles", () => {
		const h = makeUi()
		createTeleportProgress(h.ui, { header: HEADER })
		const component = h.customCalls[0].component
		for (let t = 0; t < 20_000; t += 70) {
			vi.advanceTimersByTime(70)
			const lines = component?.render(80) ?? []
			expect(headerLine(lines)).toMatch(new RegExp(`^│ ${HEADER}\\s+│$`))
			const joined = lines.join("\n")
			expect(joined).not.toContain("×")
			for (const phrase of FUN_PHRASES) expect(joined).not.toContain(phrase)
		}
	})

	it("schedules only the step spinner interval with a header", () => {
		const spy = vi.spyOn(globalThis, "setInterval")
		try {
			const h = makeUi()
			createTeleportProgress(h.ui, { header: HEADER })
			expect(spy).toHaveBeenCalledTimes(1)
			expect(spy.mock.calls[0]?.[1]).toBe(80)
		} finally {
			spy.mockRestore()
		}
	})

	it("schedules the phase intervals without a header", () => {
		const spy = vi.spyOn(globalThis, "setInterval")
		try {
			const h = makeUi()
			createTeleportProgress(h.ui)
			expect(spy.mock.calls.map((call) => call[1])).toEqual([140, 80, 4_000])
		} finally {
			spy.mockRestore()
		}
	})

	it("keeps the step spinner moving with a header", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui, { header: HEADER })
		progress.step("Preparing the workspace")
		const component = h.customCalls[0].component
		const frameOf = () => {
			const row = (component?.render(80) ?? []).find((line) => line.includes("Preparing the workspace")) ?? ""
			return STEP_FRAMES.find((frame) => row.includes(frame))
		}
		const first = frameOf()
		expect(first).toBe("⠋")
		vi.advanceTimersByTime(80)
		expect(frameOf()).toBe("⠙")
		expect(h.customCalls[0].tui.requestRender).toHaveBeenCalled()
	})

	it("shows the hint exactly in place of the input disabled line", () => {
		const h = makeUi()
		createTeleportProgress(h.ui, { header: HEADER, hint: HINT, activityLabel: "Starting session" })
		const joined = (h.customCalls[0].component?.render(80) ?? []).join("\n")
		expect(joined).toMatch(new RegExp(`│ ${HINT.replace(".", "\\.")}\\s+│`))
		expect(joined).not.toContain("input disabled")
		expect(joined).not.toContain("Starting session")
	})

	it("uses the hint without a header and keeps the fun phrases", () => {
		const h = makeUi()
		createTeleportProgress(h.ui, { hint: HINT })
		const lines = h.customCalls[0].component?.render(80) ?? []
		expect(lines.join("\n")).toContain(HINT)
		expect(headerLine(lines)).toContain("Packing the jar")
	})

	it("uses the header without a hint and keeps the default activity line", () => {
		const h = makeUi()
		createTeleportProgress(h.ui, { header: HEADER })
		expect((h.customCalls[0].component?.render(80) ?? []).join("\n")).toContain(
			"Teleporting in progress — input disabled",
		)
	})

	it("lets Cancelling win over the header", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui, { header: HEADER, hint: HINT })
		progress.setCancelling()
		const lines = h.customCalls[0].component?.render(80) ?? []
		expect(headerLine(lines)).toContain("Cancelling…")
		expect(lines.join("\n")).not.toContain(HEADER)
	})

	it("lets the finished state win over the header and drops the hint", () => {
		const h = makeUi()
		const progress = createTeleportProgress(h.ui, { header: HEADER, hint: HINT })
		progress.finish({ id: "ws1", url: "wss://x", description: "test" })
		const joined = (h.customCalls[0].component?.render(80) ?? []).join("\n")
		expect(joined).toContain("Teleported")
		expect(joined).not.toContain(HEADER)
		expect(joined).not.toContain(HINT)
	})

	it("renders exactly as before when neither option is set", () => {
		const h = makeUi()
		createTeleportProgress(h.ui)
		const lines = h.customCalls[0].component?.render(80) ?? []
		expect(headerLine(lines)).toMatch(/^│ \| Packing the jar\s+│$/)
		expect(lines.join("\n")).toContain("Teleporting in progress — input disabled")
		vi.advanceTimersByTime(4_000)
		const after = h.customCalls[0].component?.render(80) ?? []
		expect(headerLine(after)).toContain("Sealing the jar for transit")
		expect(PHASE_FRAMES.some((frame) => headerLine(after).includes(`${frame} Sealing`))).toBe(true)
	})
})

describe("teleport progress — narrow terminals", () => {
	// Regression: at widths ≤ 3 innerW clamped to 1 and contentW went negative,
	// crashing on "─".repeat(contentW) in the git-token branch.
	const variants = [
		{ name: "", options: {} },
		{
			name: " with a header and a hint",
			options: { header: "Starting a session in QA Fix 1", hint: "Keys are paused." },
		},
	]
	for (const { name, options } of variants)
		for (const width of [1, 2, 3, 4, 5]) {
			it(`renders every mode without crashing or overflowing at width ${width}${name}`, async () => {
				const h = makeUi()
				const progress = createTeleportProgress(h.ui, options)
				progress.step("Authenticating")
				progress.complete("Authenticated")
				progress.step("Syncing workspace")
				const component = h.customCalls[0].component
				expect(component).toBeDefined()

				const expectFits = () => {
					let lines: readonly string[] = []
					expect(() => {
						lines = component?.render(width) ?? []
					}).not.toThrow()
					for (const line of lines) {
						expect(visibleWidth(line)).toBeLessThanOrEqual(width)
					}
				}

				expectFits() // in-progress mode

				const promptPromise = progress.promptGitToken("github.com")
				expectFits() // git-token mode (the branch that used to crash here)

				progress.stop() // settles the pending git-token promise as skipped
				await promptPromise

				progress.finish({ id: "ws1", url: "wss://x", description: "test session" })
				expectFits() // finished mode with session info
			})
		}
})
