import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { __resetTodoStore, applyWriteTodos, registerActiveTodoScopeProvider } from "./store.js"
import type { TodoScope } from "./types.js"
import {
	__resetTodoCrowding,
	__test_buildTodoLines,
	__test_summarizeTodos,
	buildTodoChristmasTree,
	buildTodoHeaderLine,
	claimTodoCrowding,
	clearTodoCrowding,
	expandTodoWidget,
	isTodoCrowdingActive,
	openTodoWidget,
	remountTodosWidget,
	resetTodoWidgetState,
	SPINNER_INTERVAL_MS,
	setTodoAgentActive,
	syncTodoWidget,
	toggleTodoWidget,
} from "./widget.js"

describe("todo widget — narrow terminals", () => {
	// Regression: Math.max(20, width - 4) clamped truncation to 20 cols
	// regardless of terminal width, crashing pi-tui at widths < 24.
	beforeEach(() => {
		__resetTodoStore()
		__resetTodoCrowding()
		resetTodoWidgetState(createContext({ sessionManager: { getSessionId: () => TEST_SESSION_ID } }))
	})

	for (const width of [1, 2, 3, 4, 5, 8, 10, 16, 20, 24, 40]) {
		it(`rendered widget lines never exceed width ${width}`, () => {
			const setWidget = vi.fn()
			const ctx = createUiContext(TEST_SESSION_ID, setWidget)
			applyWriteTodos(
				{
					todos: [
						{ content: "Chunk 1: Setup", status: "completed" },
						{ content: "Chunk 2: Implementation", status: "in_progress" },
						{ content: "Chunk 3: Review and fix", status: "pending" },
					],
				},
				TEST_SESSION_ID,
			)
			syncTodoWidget(ctx)

			// Render through the actual component so the suite fails if the
			// production clamp in widget.ts regresses.
			const component = setWidget.mock.calls[0][1]
			const instance = component({ requestRender: vi.fn() }, theme)
			let lines: string[] = []
			expect(() => {
				lines = instance.render(width)
			}).not.toThrow()
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(Math.max(1, width - 4))
			}
		})
	}
})

type TestUiContext = ExtensionContext & {
	ui: ExtensionContext["ui"] & {
		setWidget: ReturnType<typeof vi.fn>
		setStatus: ReturnType<typeof vi.fn>
		notify: ReturnType<typeof vi.fn>
	}
}

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme

const TEST_SESSION_ID = "test-session"

describe("todo widget helpers", () => {
	beforeEach(() => {
		__resetTodoStore()
		__resetTodoCrowding()
		resetTodoWidgetState(createContext({ sessionManager: { getSessionId: () => TEST_SESSION_ID } }))
	})

	it("renders empty state", () => {
		expect(__test_buildTodoLines(theme, TEST_SESSION_ID)).toContain("No todos yet. Add one with `/todos add <text>`.")
	})

	it("summarizes and renders mixed statuses", () => {
		applyWriteTodos(
			{
				todos: [
					{ content: "active", status: "in_progress" },
					{ content: "blocked", status: "blocked" },
					{ content: "pending", status: "pending" },
					{ content: "done", status: "completed" },
				],
			},
			TEST_SESSION_ID,
		)

		expect(__test_summarizeTodos(TEST_SESSION_ID)).toBe("1/4 done · 1 blocked")
		expect(__test_buildTodoLines(theme, TEST_SESSION_ID)).toEqual([
			"Todos · Global",
			"",
			"1/4 done · 1 blocked",
			"",
			"  1.  ⠋ active",
			"  2.  ! blocked",
			"  3.  ○ pending",
			"  4.  ✓ done",
		])
	})

	it("renders command positions instead of stored todo ids", () => {
		applyWriteTodos(
			{
				todos: [
					{ id: 6, content: "trace-visible id", status: "in_progress" },
					{ id: 10, content: "later id", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		const lines = __test_buildTodoLines(theme, TEST_SESSION_ID)
		expect(lines).toContain("  1.  ⠋ trace-visible id")
		expect(lines).toContain("  2.  ○ later id")
		expect(lines).not.toContain("  6.  ⠋ trace-visible id")
	})

	it("auto-opens while active todos exist", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "pending", status: "pending" }] }, TEST_SESSION_ID)

		syncTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		expect(instance.render(80)).toContain("▼ Todos · Global · 0/1 (F7 to collapse)")
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("todos", "0/1 done -> F7")
	})

	it("auto-hides when all todos are completed", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		const tui = { requestRender: vi.fn() }
		applyWriteTodos({ todos: [{ content: "finish", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component(tui, theme)

		applyWriteTodos({ todos: [{ id: 1, content: "finish", status: "completed" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)

		expect(instance.render(80)).toEqual([])
		expect(tui.requestRender).toHaveBeenCalled()
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("todos", undefined)
	})

	it("manual open still renders completed todos", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "done", status: "completed" }] }, TEST_SESSION_ID)

		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		expect(instance.render(80)).toContain("▼ Todos · Global · 1/1 ✓ (F7 to collapse)")
		expect(instance.render(80)).toContain("  ✓ done")
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("todos", undefined)
	})

	it("auto-scrolls the capped viewport to the active todo", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 16 }, (_, index) => ({
					content: `task ${index + 1}`,
					status: index < 9 ? "completed" : index === 9 ? "in_progress" : "pending",
				})),
			},
			TEST_SESSION_ID,
		)

		setTodoAgentActive(ctx, true)
		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(120)
		expect(lines[0]).toBe("▼ Todos · Global · 9/16 · ⠋ 1 running (F7 to collapse)")
		expect(lines).toContain("↑ 7 more")
		expect(lines).toContain("  ✓ task 8")
		expect(lines).toContain("  ✓ task 9")
		expect(lines).toContain("  ⠋ task 10")
		// 3-row budget: nothing past the active row's window is visible.
		expect(lines).toContain("↓ 6 more")
		expect(lines.some((line: string) => line.includes("task 15"))).toBe(false)
		// No dangling scroll hint below the window; the ↓ marker is last.
		expect(lines.some((line: string) => line.trimEnd() === "scroll")).toBe(false)
		expect(lines[lines.length - 1]).toBe("↓ 6 more")
		expect(lines.some((line: string) => line.includes("✓ task 1 "))).toBe(false)
	})

	it("shows the last todo when the active row is at the end", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 16 }, (_, index) => ({
					content: `task ${index + 1}`,
					status: index === 15 ? "in_progress" : "completed",
				})),
			},
			TEST_SESSION_ID,
		)

		setTodoAgentActive(ctx, true)
		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(120)
		expect(lines).toContain("↑ 13 more")
		expect(lines).toContain("  ✓ task 14")
		expect(lines).toContain("  ✓ task 15")
		expect(lines).toContain("  ⠋ task 16")
		// Bottom-pinned window: no trailing ↓ marker, last row is last line.
		expect(lines.some((line: string) => line.includes("↓"))).toBe(false)
		expect(lines[lines.length - 1]).toBe("  ⠋ task 16")
	})

	it("grows the viewport to five rows on tall terminals", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 19 }, (_, index) => ({
					content: `task ${index + 1}`,
					status: "pending",
				})),
			},
			TEST_SESSION_ID,
		)

		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn(), terminal: { rows: 80 } }, theme)
		const lines = instance.render(120)
		expect(lines).toContain("  ○ task 5")
		expect(lines).toContain("↓ 14 more")
		expect(lines.some((line: string) => line.includes("  ○ task 6"))).toBe(false)
	})

	it("auto-collapses ambiently on extra-small terminals, regardless of item count", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: [
					{ content: "task 1", status: "pending" },
					{ content: "task 2", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		syncTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const xs = component({ requestRender: vi.fn(), terminal: { rows: 20 } }, theme)
		// 2 - 3 items normally render expanded; xs terminals stay a one-liner.
		expect(xs.render(80)).toEqual(["● Todos · Global · 0/2 (F7 to expand)"])
	})

	it("shows one row at a time on extra-small terminals when explicitly expanded", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: [
					{ content: "task 1", status: "completed" },
					{ content: "task 2", status: "in_progress" },
					{ content: "task 3", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		setTodoAgentActive(ctx, true)
		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const xs = component({ requestRender: vi.fn(), terminal: { rows: 20 } }, theme)
		const lines = xs.render(80)
		// 1-row viewport pins exactly on the active row — no context rows above.
		expect(lines).toContain("↑ 1 more")
		expect(lines).toContain("  ⠋ task 2")
		expect(lines).toContain("↓ 1 more")
		expect(lines.some((line: string) => line.includes("task 1") || line.includes("task 3"))).toBe(false)
	})

	it("does not treat todo content containing ' more' as a scroll marker", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: [
					{ content: "write more tests", status: "pending" },
					{ content: "ship more docs", status: "pending" },
					{ content: "review more PRs", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(120)
		expect(lines.some((line: string) => line.includes("write more tests"))).toBe(true)
		expect(lines.some((line: string) => line.trimEnd() === "scroll")).toBe(false)
		expect(lines.some((line: string) => line.includes("↑ ") || line.includes("↓ "))).toBe(false)
	})

	it("can expand the widget to show all todo rows", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 11 }, (_, index) => ({
					content: `task ${index + 1}`,
					status: index < 9 ? "completed" : index === 9 ? "in_progress" : "pending",
				})),
			},
			TEST_SESSION_ID,
		)

		setTodoAgentActive(ctx, true)
		expandTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(120)
		expect(lines).toContain("  ✓ task 1")
		expect(lines).toContain("  ⠋ task 10")
		expect(lines).toContain("  ○ task 11")
		expect(lines).not.toContain("↑ 9 more")
	})

	it("indicates scrollable overflow above and below the viewport", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 19 }, (_, index) => ({
					content: `task ${index + 1}`,
					status: index < 9 ? "completed" : "pending",
				})),
			},
			TEST_SESSION_ID,
		)

		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(120)
		expect(lines).toContain("↑ 7 more")
		expect(lines).toContain("  ✓ task 8")
		expect(lines).toContain("  ✓ task 9")
		expect(lines).toContain("  ○ task 10")
		expect(lines).toContain("↓ 9 more")
		expect(lines.indexOf("↑ 7 more")).toBeLessThan(lines.indexOf("  ✓ task 8"))
	})

	it("keeps pending overflow within the capped widget height", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 19 }, (_, index) => ({
					content: `task ${index + 1}`,
					status: "pending",
				})),
			},
			TEST_SESSION_ID,
		)

		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(120)
		// header + up/marker + 3-row viewport budget
		expect(lines.length).toBeLessThanOrEqual(6)
		expect(lines).toContain("↓ 16 more")
		expect(lines.some((line: string) => line.includes("  ○ task 4"))).toBe(false)
	})

	it("anchors completed overflow at the end", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 19 }, (_, index) => ({
					content: `task ${index + 1}`,
					status: "completed",
				})),
			},
			TEST_SESSION_ID,
		)

		openTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(120)
		expect(lines).toContain("▼ Todos · Global · 19/19 ✓ (F7 to collapse)")
		expect(lines).toContain("↑ 16 more")
		expect(lines).toContain("  ✓ task 17")
		expect(lines).toContain("  ✓ task 19")
		expect(lines).not.toContain("↓ ")
		expect(lines.some((line: string) => line.includes("✓ task 9 "))).toBe(false)
	})

	it("scrolls the viewport on mouse wheel", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 16 }, (_, index) => ({
					content: `task ${index + 1}`,
					status: "pending",
				})),
			},
			TEST_SESSION_ID,
		)
		openTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		expect(instance.render(120)).toContain("  ○ task 1")
		expect(instance.render(120)).toContain("↓ 13 more")

		const result = instance.handleMouse({
			type: "wheel",
			button: "none",
			x: 2,
			y: 2,
			screenX: 2,
			screenY: 5,
			width: 80,
			height: 12,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta: 3,
		})

		expect(result).toEqual({ handled: true })
		const lines = instance.render(120)
		expect(lines).toContain("↑ 3 more")
		expect(lines.some((line: string) => line.includes("○ task 1 "))).toBe(false)
		expect(lines).toContain("  ○ task 4")
	})

	it("lets wheel fall through when expand-all already shows every row", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{ todos: Array.from({ length: 16 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })) },
			TEST_SESSION_ID,
		)
		expandTodoWidget(ctx)
		const instance = setWidget.mock.calls[0][1]({ requestRender: vi.fn() }, theme)

		const result = instance.handleMouse({
			type: "wheel",
			button: "none",
			x: 2,
			y: 2,
			screenX: 2,
			screenY: 5,
			width: 80,
			height: 12,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta: 3,
		})

		expect(result).toBeUndefined()
		expect(instance.render(120)).toContain("  ○ task 1")
	})

	it("re-registers the widget for a new context and ignores stale invalidations", () => {
		const firstSetWidget = vi.fn()
		const secondSetWidget = vi.fn()
		const firstCtx = createUiContext(TEST_SESSION_ID, firstSetWidget)
		const secondCtx = createUiContext(TEST_SESSION_ID, secondSetWidget)

		openTodoWidget(firstCtx)
		const firstComponent = firstSetWidget.mock.calls[0][1]
		const firstInstance = firstComponent({ requestRender: vi.fn() }, theme)

		openTodoWidget(secondCtx)
		const secondTui = { requestRender: vi.fn() }
		const secondComponent = secondSetWidget.mock.calls[0][1]
		secondComponent(secondTui, theme)

		firstInstance.invalidate()
		openTodoWidget(secondCtx)

		expect(secondSetWidget).toHaveBeenCalledTimes(1)
		expect(secondTui.requestRender).toHaveBeenCalled()
	})

	it("re-registers after the TUI disposes extension widgets", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)

		openTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)

		instance.dispose()
		openTodoWidget(ctx)

		expect(setWidget).toHaveBeenCalledTimes(2)
	})

	it("visually distinguishes ferment todos from global todos", () => {
		// Global scope todos - default behavior
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [
					{ content: "global task", status: "pending" },
					{ content: "global done", status: "completed" },
				],
			},
			TEST_SESSION_ID,
		)

		const globalLines = __test_buildTodoLines(theme, TEST_SESSION_ID)
		expect(globalLines[0]).toBe("Todos · Global")
		expect(globalLines).toContain("  1.  ○ global task")
		expect(globalLines).toContain("  2.  ✓ global done")
	})

	it("renders ferment-scoped todos with phase header and step prefixes", () => {
		const fermentScope: TodoScope = { kind: "ferment", phaseId: "phase-1" }

		// Register a scope provider that returns the ferment scope
		const unregister = registerActiveTodoScopeProvider(TEST_SESSION_ID, () => fermentScope)

		try {
			applyWriteTodos(
				{
					scope: fermentScope,
					todos: [
						{ content: "[Phase 1] Setup", status: "in_progress", activeForm: "Setup" },
						{ content: "↳ Install dependencies", status: "completed" },
						{ content: "↳ Configure build", status: "in_progress" },
						{ content: "↳ Run tests", status: "blocked" },
						{ content: "↳ Deploy", status: "pending" },
					],
				},
				TEST_SESSION_ID,
			)

			const lines = __test_buildTodoLines(theme, TEST_SESSION_ID)

			// Scope header shows ferment
			expect(lines[0]).toBe("Todos · Ferment (phase-1)")

			// Phase header is bold and uses activeForm
			expect(lines).toContain("  1.  ⠋ Setup")

			// Steps have the ↳ prefix (which is dimmed in actual rendering)
			expect(lines.some((line) => line.includes("↳ Install dependencies"))).toBe(true)
			expect(lines.some((line) => line.includes("↳ Configure build"))).toBe(true)
			expect(lines.some((line) => line.includes("↳ Run tests"))).toBe(true)
			expect(lines.some((line) => line.includes("↳ Deploy"))).toBe(true)
		} finally {
			unregister()
		}
	})

	it("renders global-scope items with standard styling regardless of content prefix", () => {
		// Edge case: ferment-formatted todos accidentally written to global scope.
		// These should get standard global styling, NOT ferment-specific styling
		// (the old content-prefix heuristic is removed; styling is scope-based).
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [
					{ content: "[Phase 1] Test", status: "in_progress", activeForm: "Test" },
					{ content: "↳ Step 1", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		const lines = __test_buildTodoLines(theme, TEST_SESSION_ID)

		expect(lines[0]).toBe("Todos · Global")
		// Content appears but with standard global styling (not ferment accent/bold)
		expect(lines.some((line) => line.includes("Test"))).toBe(true)
		expect(lines.some((line) => line.includes("↳ Step 1"))).toBe(true)
	})

	it("shows all scopes together: ferment phase, step sub-tasks, and global", () => {
		// Populate all three scopes simultaneously
		applyWriteTodos(
			{
				scope: { kind: "ferment", phaseId: "phase-1" },
				todos: [
					{ content: "[Phase 1] Build", status: "in_progress", activeForm: "Build" },
					{ content: "↳ Write code", status: "completed" },
					{ content: "↳ Run tests", status: "in_progress" },
				],
			},
			TEST_SESSION_ID,
		)
		applyWriteTodos(
			{
				scope: { kind: "ferment-step", phaseId: "phase-1", stepId: "step-2" },
				todos: [
					{ content: "check output", status: "pending" },
					{ content: "fix lint", status: "in_progress" },
				],
			},
			TEST_SESSION_ID,
		)
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [{ content: "review PR", status: "pending" }],
			},
			TEST_SESSION_ID,
		)

		const lines = __test_buildTodoLines(theme, TEST_SESSION_ID)

		// All three scope headers should appear
		expect(lines).toContain("Todos · Ferment (phase-1)")
		expect(lines).toContain("Todos · Step (phase-1/step-2)")
		expect(lines).toContain("Todos · Global")

		// Ferment phase todos
		expect(lines.some((l) => l.includes("Build"))).toBe(true)
		expect(lines.some((l) => l.includes("↳ Write code"))).toBe(true)
		expect(lines.some((l) => l.includes("↳ Run tests"))).toBe(true)

		// Step sub-tasks
		expect(lines.some((l) => l.includes("check output"))).toBe(true)
		expect(lines.some((l) => l.includes("fix lint"))).toBe(true)

		// Global todo
		expect(lines.some((l) => l.includes("review PR"))).toBe(true)
	})

	it("status bar counts todos across all scopes", () => {
		applyWriteTodos(
			{
				scope: { kind: "ferment", phaseId: "phase-1" },
				todos: [
					{ content: "[Phase 1] Build", status: "in_progress" },
					{ content: "↳ Step 1", status: "completed" },
				],
			},
			TEST_SESSION_ID,
		)
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [{ content: "global task", status: "pending" }],
			},
			TEST_SESSION_ID,
		)

		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		syncTodoWidget(ctx)

		// 3 total: 1 completed, 2 active (1 in_progress + 1 pending)
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("todos", "1/3 done -> F7")
	})
})

describe("todo widget — single-line header and auto-collapse", () => {
	beforeEach(() => {
		__resetTodoStore()
		__resetTodoCrowding()
		resetTodoWidgetState(createContext({ sessionManager: { getSessionId: () => TEST_SESSION_ID } }))
	})

	function renderWidget(setWidget: ReturnType<typeof vi.fn>, width = 80): string[] {
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		return instance.render(width)
	}

	it("renders the header with scope, counts, active, and F7", () => {
		const counts = { total: 3, completed: 1, pending: 2, blocked: 0, inProgress: 0 }
		expect(buildTodoHeaderLine(theme, counts, false, { scopeLabel: "Global" })).toBe(
			"▼ Todos · Global · 1/3 (F7 to collapse)",
		)
		expect(buildTodoHeaderLine(theme, counts, true, { scopeLabel: "Global" })).toBe(
			"● Todos · Global · 1/3 (F7 to expand)",
		)
		expect(buildTodoHeaderLine(theme, counts, false)).toBe("▼ Todos · 1/3 (F7 to collapse)")
		expect(buildTodoHeaderLine(theme, counts, false, { scopeLabel: "Ferment (phase-1)" })).toBe(
			"▼ Todos · Ferment (phase-1) · 1/3 (F7 to collapse)",
		)
	})

	it("shows a live spinner count when work is in progress", () => {
		const counts = { total: 4, completed: 1, pending: 2, blocked: 0, inProgress: 1 }
		expect(buildTodoHeaderLine(theme, counts, true, { scopeLabel: "Global", agentActive: true })).toBe(
			"● Todos · Global · 1/4 · ⠋ 1 running (F7 to expand)",
		)
		expect(buildTodoHeaderLine(theme, counts, false, { scopeLabel: "Global", agentActive: true })).toBe(
			"▼ Todos · Global · 1/4 · ⠋ 1 running (F7 to collapse)",
		)
	})

	it("shows a static in-progress segment while the agent is idle", () => {
		const counts = { total: 4, completed: 1, pending: 2, blocked: 0, inProgress: 1 }
		expect(buildTodoHeaderLine(theme, counts, true, { scopeLabel: "Global" })).toBe(
			"● Todos · Global · 1/4 · ▶ 1 in progress (F7 to expand)",
		)
		expect(buildTodoHeaderLine(theme, counts, false, { scopeLabel: "Global" })).toBe(
			"▼ Todos · Global · 1/4 · ▶ 1 in progress (F7 to collapse)",
		)
	})

	it("ticks the running spinner and stops the timer on dispose", () => {
		vi.useFakeTimers()
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const requestRender = vi.fn()
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		setTodoAgentActive(ctx, true)
		applyWriteTodos({ todos: [{ content: "work", status: "in_progress" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender }, theme)
		expect(instance.render(80)[0]).toContain("⠋ 1 running")

		requestRender.mockClear()
		vi.advanceTimersByTime(SPINNER_INTERVAL_MS)
		expect(requestRender).toHaveBeenCalledWith(true)
		expect(instance.render(80)[0]).toContain("⠙ 1 running")

		instance.dispose()
		requestRender.mockClear()
		vi.advanceTimersByTime(SPINNER_INTERVAL_MS * 2)
		expect(requestRender).not.toHaveBeenCalled()
	})

	it("keeps a static running glyph without ticking under the e2e harness", () => {
		vi.useFakeTimers()
		vi.stubEnv("KIMCHI_E2E_STATIC_TODO_SPINNER", "1")
		onTestFinished(() => {
			vi.useRealTimers()
			vi.unstubAllEnvs()
		})
		const requestRender = vi.fn()
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		setTodoAgentActive(ctx, true)
		applyWriteTodos({ todos: [{ content: "work", status: "in_progress" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)

		const instance = setWidget.mock.calls[0][1]({ requestRender }, theme)
		requestRender.mockClear()
		vi.advanceTimersByTime(SPINNER_INTERVAL_MS * 2)

		expect(requestRender).not.toHaveBeenCalled()
		expect(instance.render(80)[0]).toContain("⠋ 1 running")
	})

	it("appends the blocked count to the header when present", () => {
		const counts = { total: 4, completed: 1, pending: 1, blocked: 1, inProgress: 1 }
		expect(buildTodoHeaderLine(theme, counts, false, { scopeLabel: "Global", agentActive: true })).toBe(
			"▼ Todos · Global · 1/4 · ⠋ 1 running · 1 blocked (F7 to collapse)",
		)
		expect(buildTodoHeaderLine(theme, counts, true, { scopeLabel: "Global", agentActive: true })).toBe(
			"● Todos · Global · 1/4 · ⠋ 1 running · 1 blocked (F7 to expand)",
		)
	})

	it("renders the full list when it fits the row budget", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 3 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })),
			},
			TEST_SESSION_ID,
		)

		syncTodoWidget(ctx)

		const lines = renderWidget(setWidget)
		expect(lines).toContain("▼ Todos · Global · 0/3 (F7 to collapse)")
		expect(lines).toContain("  ○ task 1")
		expect(lines).toContain("  ○ task 3")
	})

	it("caps the ambient list at three rows with a ↓ marker past the budget", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 5 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })),
			},
			TEST_SESSION_ID,
		)

		syncTodoWidget(ctx)

		const lines = renderWidget(setWidget)
		expect(lines).toContain("▼ Todos · Global · 0/5 (F7 to collapse)")
		expect(lines).toContain("  ○ task 1")
		expect(lines).toContain("  ○ task 3")
		expect(lines).toContain("↓ 2 more")
		expect(lines.some((line: string) => line.includes("task 4"))).toBe(false)
	})

	it("keeps long lists expanded in the viewport instead of collapsing by item count", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 20 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })),
			},
			TEST_SESSION_ID,
		)

		syncTodoWidget(ctx)

		const lines = renderWidget(setWidget)
		expect(lines).toEqual([
			"▼ Todos · Global · 0/20 (F7 to collapse)",
			"  ○ task 1",
			"  ○ task 2",
			"  ○ task 3",
			"↓ 17 more",
		])
	})

	it("keeps the list expanded after an explicit expand, across store syncs", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 6 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })),
			},
			TEST_SESSION_ID,
		)
		syncTodoWidget(ctx)
		// xs terminal: the ambient strip is the collapsed one-liner.
		const xs = setWidget.mock.calls[0][1]({ requestRender: vi.fn(), terminal: { rows: 20 } }, theme)
		expect(xs.render(80)).toEqual(["● Todos · Global · 0/6 (F7 to expand)"])

		openTodoWidget(ctx)
		// A subsequent store write re-syncs the widget; the explicit expansion
		// must survive (sync is not allowed to re-collapse it).
		applyWriteTodos(
			{
				todos: [
					...Array.from({ length: 5 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" as const })),
					{ content: "task 6", status: "in_progress" as const },
				],
			},
			TEST_SESSION_ID,
		)
		setTodoAgentActive(ctx, true)
		syncTodoWidget(ctx)

		const lines = xs.render(80)
		expect(lines).toContain("▼ Todos · Global · 0/6 · ⠋ 1 running (F7 to collapse)")
		expect(lines).toContain("  ⠋ task 6")
	})

	it("uses the rotating spinner glyph for in_progress rows instead of ▶ while the agent is running", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		setTodoAgentActive(ctx, true)
		applyWriteTodos(
			{
				todos: [
					{ content: "finished", status: "completed" },
					{ content: "still running", status: "in_progress" },
					{ content: "queued", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		openTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(80)
		expect(lines.some((line: string) => line.includes("⠋ still running"))).toBe(true)
		expect(lines.some((line: string) => line.includes("▶ still running"))).toBe(false)
	})

	it("renders open in_progress rows statically while the agent is idle", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: [
					{ content: "finished", status: "completed" },
					{ content: "waiting on user", status: "in_progress" },
					{ content: "queued", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		openTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const tui = { requestRender: vi.fn() }
		const instance = component(tui, theme)
		const idle = instance.render(80)
		// No spinner frames anywhere; open work is marked statically, and the
		// header no longer claims something is "running".
		expect(idle[0]).toBe("▼ Todos · Global · 1/3 · ▶ 1 in progress (F7 to collapse)")
		expect(idle).toContain("  ▶ waiting on user")
		for (const frame of ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]) {
			expect(idle.some((line: string) => line.includes(frame))).toBe(false)
		}

		// Flipping to agent-active swaps back to live rendering and paints.
		setTodoAgentActive(ctx, true)
		tui.requestRender.mockClear()
		const live = instance.render(80)
		expect(live[0]).toBe("▼ Todos · Global · 1/3 · ⠋ 1 running (F7 to collapse)")
		expect(live).toContain("  ⠋ waiting on user")

		// Back to idle: static again.
		setTodoAgentActive(ctx, false)
		expect(instance.render(80)[0]).toBe("▼ Todos · Global · 1/3 · ▶ 1 in progress (F7 to collapse)")
		instance.dispose()
	})

	it("toggle cycles hidden → expanded → collapsed one-liner → expanded", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 6 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })),
			},
			TEST_SESSION_ID,
		)

		// hidden → visible (ambient: expanded list body capped at the 3-row budget)
		toggleTodoWidget(ctx)
		const expanded = renderWidget(setWidget)
		expect(expanded).toContain("▼ Todos · Global · 0/6 (F7 to collapse)")
		expect(expanded).toContain("  ○ task 3")
		expect(expanded).toContain("↓ 3 more")

		// expanded → collapsed one-liner (never hides; Esc does that)
		toggleTodoWidget(ctx)
		expect(renderWidget(setWidget)).toEqual(["● Todos · Global · 0/6 (F7 to expand)"])

		// one-liner → expanded again
		toggleTodoWidget(ctx)
		expect(renderWidget(setWidget)).toContain("↓ 3 more")
	})

	it("hides the strip entirely once everything is done, even when explicitly expanded", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		const tui = { requestRender: vi.fn() }
		applyWriteTodos(
			{
				todos: Array.from({ length: 6 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })),
			},
			TEST_SESSION_ID,
		)
		openTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component(tui, theme)
		expect(instance.render(80)).toContain("↓ 3 more")

		applyWriteTodos(
			{
				todos: Array.from({ length: 6 }, (_, index) => ({
					id: index + 1,
					content: `task ${index + 1}`,
					status: "completed",
				})),
			},
			TEST_SESSION_ID,
		)
		syncTodoWidget(ctx)

		expect(instance.render(80)).toEqual([])
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("todos", undefined)
	})

	it("puts Global in the single-scope header (not as a body group label)", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "global task", status: "pending" }] }, TEST_SESSION_ID)

		openTodoWidget(ctx)

		const lines = renderWidget(setWidget)
		expect(lines).toContain("▼ Todos · Global · 0/1 (F7 to collapse)")
		expect(lines.filter((line) => line === "Todos · Global")).toEqual([])
	})

	it("labels each scope group when multiple scopes have todos", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				scope: { kind: "ferment-step", phaseId: "phase-1", stepId: "step-1" },
				todos: [{ content: "step task", status: "in_progress" }],
			},
			TEST_SESSION_ID,
		)
		applyWriteTodos({ todos: [{ content: "global task", status: "pending" }] }, TEST_SESSION_ID)

		openTodoWidget(ctx)

		// On a 3-row-budget terminal the global row rolls out of view; a tall
		// terminal (5-row budget) still shows both scope groups in full.
		const component = setWidget.mock.calls[0][1]
		setTodoAgentActive(ctx, true)
		const tall = component({ requestRender: vi.fn(), terminal: { rows: 80 } }, theme).render(80)
		// Aggregate header counts both scopes (no single scope name)
		expect(tall).toContain("▼ Todos · 0/2 · ⠋ 1 running (F7 to collapse)")
		expect(tall).toContain("Todos · Step (phase-1/step-1)")
		expect(tall).toContain("Todos · Global")
		expect(tall).toContain("  ⠋ step task")
		expect(tall).toContain("  ○ global task")
	})

	it("renders a one-line empty state", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)

		openTodoWidget(ctx)

		expect(renderWidget(setWidget)).toEqual(["No todos yet. Add one with `/todos add <text>`."])
	})
})

describe("todo widget — crowding from agents/questionnaire", () => {
	beforeEach(() => {
		__resetTodoStore()
		__resetTodoCrowding()
		resetTodoWidgetState(createContext({ sessionManager: { getSessionId: () => TEST_SESSION_ID } }))
	})

	function renderWidget(setWidget: ReturnType<typeof vi.fn>, width = 80): string[] {
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		return instance.render(width)
	}

	it("auto-collapses an expanded short list when competing UI appears", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		const tui = { requestRender: vi.fn() }
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		openTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component(tui, theme)
		expect(instance.render(80)).toContain("  ○ task 1")

		claimTodoCrowding("agents")

		expect(instance.render(80)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])
		expect(tui.requestRender).toHaveBeenCalled()
	})

	it("restores the short list after crowding clears", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		const releaseQuestionnaire = claimTodoCrowding("questionnaire")
		expect(renderWidget(setWidget)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])

		releaseQuestionnaire()

		const lines = renderWidget(setWidget)
		expect(lines).toContain("▼ Todos · Global · 0/1 (F7 to collapse)")
		expect(lines).toContain("  ○ task 1")
	})

	it("still allows an explicit F7 expand while crowded", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		claimTodoCrowding("agents")
		expect(renderWidget(setWidget)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])

		toggleTodoWidget(ctx)

		const lines = renderWidget(setWidget)
		expect(lines).toContain("▼ Todos · Global · 0/1 (F7 to collapse)")
		expect(lines).toContain("  ○ task 1")
	})

	it("keeps crowding active until every reason is released", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		const releaseAgents = claimTodoCrowding("agents")
		const releaseQuestionnaire = claimTodoCrowding("questionnaire")
		releaseAgents()
		expect(renderWidget(setWidget)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])

		releaseQuestionnaire()
		expect(renderWidget(setWidget)).toContain("  ○ task 1")
	})

	it("keeps crowding while another claim with the same reason is held", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		const releaseFirst = claimTodoCrowding("agents")
		const releaseSecond = claimTodoCrowding("agents")

		releaseFirst()
		releaseFirst()
		expect(isTodoCrowdingActive()).toBe(true)
		expect(renderWidget(setWidget)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])

		releaseSecond()
		expect(isTodoCrowdingActive()).toBe(false)
		expect(renderWidget(setWidget)).toContain("  ○ task 1")
	})

	it("restores the strip when all claims are cleared and ignores late releases", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		const releaseQuestionnaire = claimTodoCrowding("questionnaire")

		clearTodoCrowding()
		expect(isTodoCrowdingActive()).toBe(false)
		expect(renderWidget(setWidget)).toContain("  ○ task 1")

		const releaseAgents = claimTodoCrowding("agents")
		releaseQuestionnaire()
		expect(isTodoCrowdingActive()).toBe(true)
		releaseAgents()
	})

	it("restores an explicit expand-all after crowding clears", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 6 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })),
			},
			TEST_SESSION_ID,
		)
		expandTodoWidget(ctx)
		expect(renderWidget(setWidget)).toContain("  ○ task 6")

		const releaseQuestionnaire = claimTodoCrowding("questionnaire")
		expect(renderWidget(setWidget)).toEqual(["● Todos · Global · 0/6 (F7 to expand)"])

		releaseQuestionnaire()
		const lines = renderWidget(setWidget)
		expect(lines).toContain("  ○ task 6")
		expect(lines.some((line: string) => line.includes("more"))).toBe(false)
	})

	it("restores an explicit expand on an xs terminal after crowding clears", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		openTodoWidget(ctx)
		const xs = setWidget.mock.calls[0][1]({ requestRender: vi.fn(), terminal: { rows: 20 } }, theme)
		expect(xs.render(80)).toContain("  ○ task 1")

		const releaseAgents = claimTodoCrowding("agents")
		expect(xs.render(80)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])

		releaseAgents()
		expect(xs.render(80)).toContain("  ○ task 1")
	})

	it("keeps the user's collapse made during crowding instead of restoring the old expand", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		expandTodoWidget(ctx)
		const releaseQuestionnaire = claimTodoCrowding("questionnaire")

		// F7 while crowded expands, the next F7 collapses — the user's latest choice.
		toggleTodoWidget(ctx)
		toggleTodoWidget(ctx)
		releaseQuestionnaire()

		expect(renderWidget(setWidget)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])
	})
})

describe("todo widget — mouse clicks (fullscreen mode)", () => {
	beforeEach(() => {
		__resetTodoStore()
		__resetTodoCrowding()
		resetTodoWidgetState(createContext({ sessionManager: { getSessionId: () => TEST_SESSION_ID } }))
	})

	function leftClick(overrides: Record<string, unknown> = {}) {
		return {
			type: "click",
			button: "left",
			x: 2,
			y: 0,
			screenX: 2,
			screenY: 5,
			width: 80,
			height: 1,
			shift: false,
			alt: false,
			ctrl: false,
			...overrides,
		}
	}

	// xs terminal → ambient strip auto-collapses to the one-liner.
	function setupCollapsedStrip() {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: Array.from({ length: 6 }, (_, index) => ({ content: `task ${index + 1}`, status: "pending" })),
			},
			TEST_SESSION_ID,
		)
		syncTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn(), terminal: { rows: 20 } }, theme)
		return { instance }
	}

	it("expands the auto-collapsed one-liner on left click", () => {
		const { instance } = setupCollapsedStrip()
		expect(instance.render(80)).toEqual(["● Todos · Global · 0/6 (F7 to expand)"])

		const result = instance.handleMouse(leftClick())

		expect(result).toEqual({ handled: true })
		const lines = instance.render(80)
		expect(lines).toContain("▼ Todos · Global · 0/6 (F7 to collapse)")
		expect(lines).toContain("↓ 5 more")
	})

	it("collapses the expanded strip to the one-liner on left click, and expands on the next", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		openTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		expect(instance.render(80)).toContain("▼ Todos · Global · 0/1 (F7 to collapse)")
		expect(instance.render(80)).toContain("  ○ task 1")

		instance.handleMouse(leftClick())
		expect(instance.render(80)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])

		instance.handleMouse(leftClick())
		const expanded = instance.render(80)
		expect(expanded).toContain("▼ Todos · Global · 0/1 (F7 to collapse)")
		expect(expanded).toContain("  ○ task 1")
	})

	it("keeps a click-collapsed strip collapsed across store syncs", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task 1", status: "pending" }] }, TEST_SESSION_ID)
		openTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		instance.handleMouse(leftClick())
		expect(instance.render(80)).toEqual(["● Todos · Global · 0/1 (F7 to expand)"])

		applyWriteTodos({ todos: [{ id: 1, content: "task 1", status: "in_progress" }] }, TEST_SESSION_ID)
		setTodoAgentActive(ctx, true)
		syncTodoWidget(ctx)

		expect(instance.render(80)).toEqual(["● Todos · Global · 0/1 · ⠋ 1 running (F7 to expand)"])
	})

	it("lets wheel fall through on the collapsed one-liner, and ignores right-click", () => {
		const { instance } = setupCollapsedStrip()

		expect(instance.handleMouse(leftClick({ type: "wheel", wheelDelta: -3 }))).toBeUndefined()
		expect(instance.handleMouse(leftClick({ button: "right" }))).toBeUndefined()
		// State untouched: still the collapsed one-liner.
		expect(instance.render(80)).toEqual(["● Todos · Global · 0/6 (F7 to expand)"])
	})

	it("toggles only once on a double-click", () => {
		const { instance } = setupCollapsedStrip()

		instance.handleMouse(leftClick({ clickCount: 1 }))
		const result = instance.handleMouse(leftClick({ clickCount: 2 }))

		expect(result).toEqual({ handled: true })
		// Expanded by the first click; the trailing click must not collapse it again.
		expect(instance.render(80)).toContain("↓ 5 more")
	})
})

describe("remountTodosWidget", () => {
	beforeEach(() => {
		__resetTodoStore()
		__resetTodoCrowding()
		resetTodoWidgetState(createContext({ sessionManager: { getSessionId: () => TEST_SESSION_ID } }))
	})

	it("re-disposes and re-registers the widget so it moves to the tail of the framework map", () => {
		// Regression: remountTodosWidget previously delegated to mountTodoWidget,
		// whose `registered && same ctx` guard made the remount a silent no-op —
		// the strip kept its original map position and flipped order relative to
		// agents/tips whenever any widget re-registered.
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "task", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		expect(setWidget).toHaveBeenCalledTimes(1)

		remountTodosWidget()

		// Disposal pass (undefined) followed by the re-registration (factory).
		expect(setWidget).toHaveBeenCalledTimes(3)
		expect(setWidget.mock.calls[1][0]).toBe("kimchi-todos")
		expect(setWidget.mock.calls[1][1]).toBeUndefined()
		expect(setWidget.mock.calls[2][0]).toBe("kimchi-todos")
		expect(typeof setWidget.mock.calls[2][1]).toBe("function")
		// The re-mounted component is fully functional.
		const instance = setWidget.mock.calls[2][1]({ requestRender: vi.fn() }, theme)
		expect(instance.render(80).join("\n")).toContain("Todos")
	})

	it("does nothing when no widget is registered", () => {
		// beforeEach deleted every widget state, so there is nothing to remount.
		expect(() => remountTodosWidget()).not.toThrow()
	})
})

function createUiContext(sessionId: string, setWidget: ReturnType<typeof vi.fn>): TestUiContext {
	return {
		hasUI: true,
		mode: "tui",
		sessionManager: { getSessionId: () => sessionId },
		ui: {
			theme,
			setWidget,
			setStatus: vi.fn(),
			notify: vi.fn(),
		},
	} as TestUiContext
}

describe("christmas todo celebration", () => {
	beforeEach(() => {
		process.env.KIMCHI_XMAS = "on"
		__resetTodoStore()
		__resetTodoCrowding()
		resetTodoWidgetState(createContext({ sessionManager: { getSessionId: () => TEST_SESSION_ID } }))
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("builds a small tree with one ornament per completed todo", () => {
		const lines = buildTodoChristmasTree(theme, 3)
		expect(lines).toHaveLength(5)
		expect(lines[0]).toContain("★")
		expect(lines[4]).toContain("┃")
		// 3 ornaments placed, remaining slots stay tree.
		const ornaments = lines.join("").match(/●/g)?.length ?? 0
		expect(ornaments).toBe(3)
	})

	it("scales to the large tree past five todos and notes the surplus past nine", () => {
		const large = buildTodoChristmasTree(theme, 7)
		expect((large.join("").match(/●/g) ?? []).length).toBe(7)

		const overflowing = buildTodoChristmasTree(theme, 12)
		expect(overflowing).toHaveLength(6)
		expect((overflowing.join("").match(/●/g) ?? []).length).toBe(9)
		expect(overflowing[5]).toContain("+3")
	})

	it("renders the tree as the strip body when every todo is completed", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos(
			{
				todos: [
					{ content: "wrap", status: "completed" },
					{ content: "deliver", status: "completed" },
				],
			},
			TEST_SESSION_ID,
		)
		syncTodoWidget(ctx)

		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		const lines = instance.render(80)
		expect(lines[0]).toContain("2/2 ✓")
		expect(lines.join("")).toContain("★")
		expect(lines.join("")).toContain("●")
	})

	it("keeps the strip visible on all-done instead of auto-hiding", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		const tui = { requestRender: vi.fn() }
		applyWriteTodos({ todos: [{ content: "finish", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component(tui, theme)

		applyWriteTodos({ todos: [{ id: 1, content: "finish", status: "completed" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)

		// Christmas mode: the celebration tree stays up (non-empty render)…
		expect(instance.render(80)).not.toEqual([])
		// …and the one-time notify fired.
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("All 1 todos wrapped"), "info")
	})

	it("notifies exactly once for the all-done transition", () => {
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		applyWriteTodos({ todos: [{ content: "only", status: "completed" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		syncTodoWidget(ctx)
		syncTodoWidget(ctx)
		expect(ctx.ui.notify).toHaveBeenCalledTimes(1)
	})

	it("auto-hides on all-done outside the season", () => {
		process.env.KIMCHI_XMAS = "off"
		const setWidget = vi.fn()
		const ctx = createUiContext(TEST_SESSION_ID, setWidget)
		// Mount while a todo is still active, then complete it.
		applyWriteTodos({ todos: [{ content: "finish", status: "pending" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)

		applyWriteTodos({ todos: [{ id: 1, content: "finish", status: "completed" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)

		expect(instance.render(80)).toEqual([])
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("does not celebrate in non-TUI modes (ACP wire stays silent)", () => {
		// ACP always binds a uiContext, so hasUI is true there — only the mode
		// gate keeps the seasonal celebration notify off the wire for clients
		// that opted into nothing (docs/acp-compat.md).
		const setWidget = vi.fn()
		const tuiCtx = createUiContext(TEST_SESSION_ID, setWidget)
		const ctx = { ...tuiCtx, mode: "rpc" } as typeof tuiCtx
		applyWriteTodos({ todos: [{ content: "only", status: "completed" }] }, TEST_SESSION_ID)
		syncTodoWidget(ctx)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})
