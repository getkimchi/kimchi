import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import type { TUI } from "@earendil-works/pi-tui"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { testTheme } from "../__mocks__/theme.js"
import { mountReviewProgressComponent, stopReviewProgressAnimation } from "../review-command/progress-widget.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import tipsExtension, { setTipWidgetLocation, TIPS_WIDGET_KEY } from "./index.js"
import { TipRegistry } from "./registry.js"

const mockHideTips = vi.fn().mockReturnValue(false)
const mockWriteHideTips = vi.fn()

vi.mock("../../config.js", () => ({
	readHideTips: (...args: unknown[]) => mockHideTips(...args),
	writeHideTips: (...args: unknown[]) => mockWriteHideTips(...args),
}))

type Handler = (event: unknown, ctx: unknown) => unknown
const harnesses: Array<{ shutdown: () => unknown }> = []
const restoreLocations: Array<() => void> = []
const reviewContexts = new Set<ExtensionContext>()

function theme(): Theme {
	return {
		fg: vi.fn((_color: string, text: string) => text),
		bg: vi.fn((_color: string, text: string) => text),
		bold: vi.fn((text: string) => text),
		getFgAnsi: vi.fn(),
		getBgAnsi: vi.fn(),
		fgColors: {},
		bgColors: {},
		mode: "dark",
		preproc: vi.fn(),
		extensions: {},
	} as unknown as Theme
}

function createHarness(options: { hasUI: boolean }) {
	const handlers = new Map<string, Handler>()
	let component: { render(width: number): string[] } | undefined
	const requestRender = vi.fn()
	const tui = { requestRender } as unknown as TUI
	const notifications: Array<{ message: string; level: string }> = []
	const ui = {
		setWidget: vi.fn((_key: string, content: unknown) => {
			if (typeof content === "function") {
				component = content(tui, theme()) as { render(width: number): string[] }
			}
		}),
		notify: vi.fn((message: string, level: string) => {
			notifications.push({ message, level })
		}),
		custom: vi.fn(),
	}
	const ctx = { hasUI: options.hasUI, ui, cwd: "/test", sessionManager: { getSessionId: () => "test-session" } }
	const commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<unknown> }>()
	const api = {
		on: vi.fn((event: string, handler: Handler) => {
			handlers.set(event, handler)
		}),
		registerCommand: vi.fn((name: string, command: unknown) => {
			commands.set(name, command as { description: string; handler: (args: string, ctx: unknown) => Promise<unknown> })
		}),
	} as unknown as ExtensionAPI

	const registry = new TipRegistry()
	const emptyBillingProvider = { source: "kimchi.billing", getTips: () => [] }
	tipsExtension({ registry, billingProvider: emptyBillingProvider })(api)

	const harness = {
		component: () => component,
		commands,
		ctx,
		getNotifications: () => notifications,
		registry,
		start: () => handlers.get("session_start")?.({ reason: "startup" }, ctx),
		shutdown: () => handlers.get("session_shutdown")?.({ reason: "quit" }, ctx),
		turnEnd: () => handlers.get("turn_end")?.({ message: { role: "assistant" } }, ctx),
		requestRender,
		tui,
		ui,
	}
	harnesses.push(harness)
	return harness
}

beforeEach(() => {
	mockHideTips.mockReturnValue(false)
	mockWriteHideTips.mockClear()
})

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.shutdown()
	for (const ctx of reviewContexts) stopReviewProgressAnimation(ctx)
	reviewContexts.clear()
	for (const restore of restoreLocations.splice(0).reverse()) restore()
})

describe("tips extension", () => {
	it("mounts a general tip widget in interactive sessions", () => {
		const harness = createHarness({ hasUI: true })

		harness.start()

		expect(harness.ui.setWidget).toHaveBeenCalledWith(TIPS_WIDGET_KEY, expect.any(Function), {
			placement: "aboveEditor",
		})
		const lines = harness.component()?.render(32)
		expect(lines).toHaveLength(1)
		expect(visibleWidth(lines?.[0] ?? "")).toBeLessThanOrEqual(32)
	})

	it("hides the startup tip while review progress is mounted", () => {
		const harness = createHarness({ hasUI: true })
		harness.start()
		harness.ui.setWidget.mockClear()
		// The real extension runner creates a different context object for each handler.
		const reviewCtx = createCommandContext()
		reviewContexts.add(reviewCtx)
		const model = () => ({ target: {} as ResolvedReviewTarget })

		mountReviewProgressComponent(reviewCtx, harness.tui, testTheme, model)
		expect(harness.ui.setWidget).toHaveBeenCalledWith(TIPS_WIDGET_KEY, undefined, {
			placement: "aboveEditor",
		})

		stopReviewProgressAnimation(reviewCtx)
		expect(harness.ui.setWidget).toHaveBeenLastCalledWith(TIPS_WIDGET_KEY, expect.any(Function), {
			placement: "aboveEditor",
		})
	})

	it("keeps the mounted widget visible and rerenders after turns while tips remain eligible", () => {
		const harness = createHarness({ hasUI: true })
		harness.start()
		harness.ui.setWidget.mockClear()
		harness.requestRender.mockClear()

		harness.turnEnd()

		expect(harness.ui.setWidget).not.toHaveBeenCalledWith(TIPS_WIDGET_KEY, undefined, {
			placement: "aboveEditor",
		})
		expect(harness.requestRender).toHaveBeenCalledTimes(1)
	})

	it("does not render tips when UI is unavailable", () => {
		const harness = createHarness({ hasUI: false })

		harness.start()

		expect(harness.ui.setWidget).not.toHaveBeenCalled()
	})

	it("hides and restores the mounted tip widget while hidden", () => {
		const harness = createHarness({ hasUI: true })
		harness.start()
		harness.ui.setWidget.mockClear()

		const restoreLocation = setTipWidgetLocation("hidden")
		restoreLocations.push(restoreLocation)

		expect(harness.ui.setWidget).toHaveBeenCalledWith(TIPS_WIDGET_KEY, undefined, {
			placement: "aboveEditor",
		})
		harness.ui.setWidget.mockClear()

		restoreLocation()

		expect(harness.ui.setWidget).toHaveBeenCalledWith(TIPS_WIDGET_KEY, expect.any(Function), {
			placement: "aboveEditor",
		})
	})

	it("clears the widget and unregisters its general provider on shutdown", () => {
		const harness = createHarness({ hasUI: true })
		harness.start()

		harness.shutdown()

		expect(harness.ui.setWidget).toHaveBeenLastCalledWith(TIPS_WIDGET_KEY, undefined, {
			placement: "aboveEditor",
		})
		expect(harness.registry.getFirstTip("general")).toBeUndefined()
	})

	it("does not mount widget when hideTips is true", () => {
		mockHideTips.mockReturnValue(true)
		const harness = createHarness({ hasUI: true })

		harness.start()

		expect(harness.ui.setWidget).not.toHaveBeenCalledWith(TIPS_WIDGET_KEY, expect.any(Function), {
			placement: "aboveEditor",
		})
	})

	it("still shows billing warnings when tips are disabled", () => {
		mockHideTips.mockReturnValue(true)
		const handlers = new Map<string, Handler>()
		let component: { render(width: number): string[] } | undefined
		const ui = {
			setWidget: vi.fn((_key: string, content: unknown) => {
				if (typeof content === "function") {
					component = content({ requestRender: vi.fn() } as unknown as TUI, theme()) as {
						render(width: number): string[]
					}
				}
			}),
			notify: vi.fn(),
			custom: vi.fn(),
		}
		const ctx = { hasUI: true, ui, cwd: "/test", sessionManager: { getSessionId: () => "test-session" } }
		const api = {
			on: vi.fn((event: string, handler: Handler) => {
				handlers.set(event, handler)
			}),
			registerCommand: vi.fn(),
		} as unknown as ExtensionAPI
		const registry = new TipRegistry()
		registry.registerProvider({
			source: "kimchi.ferment",
			getTips: () => [
				{
					id: "ferment-active",
					scope: "contextual",
					message: "Ferment is active.",
					priority: 20_000,
				},
			],
		})
		tipsExtension({
			registry,
			billingProvider: {
				source: "kimchi.billing",
				getTips: () => [
					{
						id: "billing-low",
						scope: "contextual",
						message: "Heads up: your credits are running low ($5 remaining).",
						priority: 10_000,
						tone: "warning",
						showPrefix: false,
					},
					{
						id: "billing-exhausted",
						scope: "contextual",
						message:
							"You ran out of credits. Keep using Kimchi in restricted mode or top up at https://app.kimchi.dev/billing",
						priority: 11_000,
						tone: "error",
						showPrefix: false,
					},
				],
			},
		})(api)

		handlers.get("session_start")?.({ reason: "startup" }, ctx)
		harnesses.push({ shutdown: () => handlers.get("session_shutdown")?.({ reason: "quit" }, ctx) })

		expect(ui.setWidget).toHaveBeenCalledWith(TIPS_WIDGET_KEY, expect.any(Function), {
			placement: "aboveEditor",
		})
		expect(component?.render(120).join("\n")).toContain("You ran out of credits.")

		ui.setWidget.mockClear()
		handlers.get("turn_end")?.({ message: { role: "assistant" } }, ctx)

		expect(ui.setWidget).not.toHaveBeenCalledWith(TIPS_WIDGET_KEY, undefined, {
			placement: "aboveEditor",
		})
		expect(component?.render(120).join("\n")).toContain("You ran out of credits.")
	})

	it("handles /tips disable command", async () => {
		const harness = createHarness({ hasUI: true })
		harness.start()

		const tipsCmd = harness.commands.get("tips")
		expect(tipsCmd).toBeDefined()
		await tipsCmd?.handler("disable", harness.ctx)

		expect(mockWriteHideTips).toHaveBeenCalledWith(true)
	})

	it("handles /tips enable command", async () => {
		mockHideTips.mockReturnValue(true)
		const harness = createHarness({ hasUI: true })
		harness.start()
		harness.ui.setWidget.mockClear()

		const tipsCmd = harness.commands.get("tips")
		expect(tipsCmd).toBeDefined()
		await tipsCmd?.handler("enable", harness.ctx)

		expect(mockWriteHideTips).toHaveBeenCalledWith(false)
		expect(harness.ui.setWidget).toHaveBeenCalledWith(TIPS_WIDGET_KEY, expect.any(Function), {
			placement: "aboveEditor",
		})
	})
})
