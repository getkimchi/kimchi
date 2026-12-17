import { describe, expect, it, vi } from "vitest"
import { claimTodoCrowding } from "../../todos/widget.js"
import type { AgentManager } from "../manager/agent-manager.js"
import type { LifetimeUsage } from "../manager/usage.js"
import { type AgentActivity, AgentWidget, describeActivity, type Theme, type UICtx } from "./agent-widget.js"

// The widget remounts the tips widget when it registers — the tips module
// pulls in config/billing/ferment chains a unit test doesn't need.
vi.mock("../../tips/index.js", () => ({ remountTipWidget: vi.fn() }))
vi.mock("../../todos/widget.js", () => ({ remountTodosWidget: vi.fn(), claimTodoCrowding: vi.fn(() => vi.fn()) }))

const theme: Theme = { fg: (_color, text) => text, bold: (text) => text }

const ZERO_USAGE: LifetimeUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

function makeActivity(lifetimeUsage: LifetimeUsage): AgentActivity {
	return {
		activeTools: new Map(),
		toolUses: 0,
		responseText: "",
		turnCount: 2,
		lifetimeUsage,
	}
}

function renderOnce(manager: AgentManager, activity: Map<string, AgentActivity>, markFinishedId?: string): string {
	const widget = new AgentWidget(manager, activity)
	let lines: string[] = []
	const uiCtx: UICtx = {
		setStatus: () => {},
		setWidget: (_key, content) => {
			if (content) lines = content(undefined, theme).render(120)
		},
	}
	widget.setUICtx(uiCtx)
	if (markFinishedId) widget.markFinished(markFinishedId)
	widget.update()
	return lines.join("\n")
}

describe("describeActivity", () => {
	it("provides an initial activity fallback", () => {
		expect(describeActivity(new Map(), "")).toBe("thinking…")
	})

	it("bounds response summaries to a single short line", () => {
		const summary = describeActivity(new Map(), `\n${"a".repeat(60)} additional text\nignored`)

		expect(summary).toBe(`${"a".repeat(60)}…`)
	})
})

describe("AgentWidget token display", () => {
	it("finished agent lines show the record's lifetime tokens", () => {
		const record = {
			id: "fin-1",
			type: "general-purpose",
			description: "did things",
			status: "completed",
			visibility: "user",
			toolUses: 3,
			startedAt: 1_000,
			completedAt: 2_000,
			lifetimeUsage: { input: 1500, output: 500, cacheRead: 0, cacheWrite: 0 },
		}
		const manager = { listAgents: () => [record] } as unknown as AgentManager

		const rendered = renderOnce(manager, new Map(), "fin-1")

		expect(rendered).toContain("3 tool uses")
		// 1500 input + 500 output = 2000 → "2.0k token", same order as the
		// running line (turns · tool uses · tokens · duration).
		expect(rendered).toContain("2.0k token")
		expect(rendered).toContain("1.0s")
	})

	it("finished agent lines omit token text when nothing was consumed", () => {
		const record = {
			id: "fin-2",
			type: "general-purpose",
			description: "did nothing",
			status: "completed",
			visibility: "user",
			toolUses: 0,
			startedAt: 1_000,
			completedAt: 2_000,
			lifetimeUsage: ZERO_USAGE,
		}
		const manager = { listAgents: () => [record] } as unknown as AgentManager

		const rendered = renderOnce(manager, new Map(), "fin-2")

		expect(rendered).not.toContain("token")
	})

	it("running agent lines show live activity tokens", () => {
		const record = {
			id: "run-1",
			type: "general-purpose",
			description: "working",
			status: "running",
			visibility: "user",
			toolUses: 0,
			startedAt: Date.now() - 5_000,
			lifetimeUsage: ZERO_USAGE,
		}
		const manager = { listAgents: () => [record] } as unknown as AgentManager
		const activity = new Map<string, AgentActivity>([
			["run-1", makeActivity({ input: 2500, output: 500, cacheRead: 0, cacheWrite: 0 })],
		])

		const rendered = renderOnce(manager, activity)

		expect(rendered).toContain("3.0k token")
		expect(rendered).toContain("⟳2")
	})

	it("running agent lines show the context percent alone when usage totals are absent (old server)", () => {
		const record = {
			id: "run-2",
			type: "general-purpose",
			description: "working on old server",
			status: "running",
			visibility: "user",
			toolUses: 0,
			startedAt: Date.now() - 5_000,
			lifetimeUsage: ZERO_USAGE,
		}
		const manager = { listAgents: () => [record] } as unknown as AgentManager
		const session = {
			getSessionStats: () => ({
				tokens: ZERO_USAGE,
				contextUsage: { percent: 42 },
			}),
		}
		const activity = new Map<string, AgentActivity>([["run-2", { ...makeActivity(ZERO_USAGE), session }]])

		const rendered = renderOnce(manager, activity)

		// Percent renders standalone — no "0 token" placeholder.
		expect(rendered).toContain("42%")
		expect(rendered).not.toContain("token")
	})
})

describe("AgentWidget terminal controls", () => {
	const ATTACK = "\x1b]0;widget-title\x07\x1b]52;c;d2lkZ2V0\x1b\\\x1b[31m"

	it.each(["running", "completed"])("removes them from the description of a %s agent", (status) => {
		const record = {
			id: "ctl-1",
			type: "general-purpose",
			description: `find${ATTACK} files`,
			status,
			visibility: "user",
			toolUses: 0,
			startedAt: 1_000,
			completedAt: status === "completed" ? 2_000 : undefined,
			lifetimeUsage: ZERO_USAGE,
		}
		const manager = { listAgents: () => [record] } as unknown as AgentManager

		const rendered = renderOnce(manager, new Map(), status === "completed" ? "ctl-1" : undefined)

		expect(rendered).toContain("find files")
		expect(rendered).not.toContain("\x1b]")
		expect(rendered).not.toContain("\x1b[31m")
		expect(record.description).toBe(`find${ATTACK} files`)
	})

	it("removes them from the activity line, before the length limit", () => {
		expect(describeActivity(new Map(), `${ATTACK}${"a".repeat(60)}`)).toBe("a".repeat(60))
	})

	it("skips a line with only controls and shows the next readable line", () => {
		expect(describeActivity(new Map(), `${ATTACK}\nreadable`)).toBe("readable")
	})
})

describe("AgentWidget todo crowding", () => {
	it("holds one crowding claim while shown and releases it exactly once", () => {
		const release = vi.fn()
		vi.mocked(claimTodoCrowding).mockClear().mockReturnValue(release)
		const agents = [
			{ id: "run-1", type: "general-purpose", description: "busy", status: "running", toolUses: 0, startedAt: 1_000 },
		]
		const manager = { listAgents: () => agents } as unknown as AgentManager
		let invalidate: (() => void) | undefined
		const uiCtx: UICtx = {
			setStatus: () => {},
			setWidget: (_key, content) => {
				invalidate = content?.(undefined, theme).invalidate
			},
		}
		const widget = new AgentWidget(manager, new Map())
		widget.setUICtx(uiCtx)

		widget.update()
		widget.update()
		expect(claimTodoCrowding).toHaveBeenCalledTimes(1)
		expect(claimTodoCrowding).toHaveBeenCalledWith("agents")

		// invalidate and dispose both release; only the first may count.
		invalidate?.()
		widget.dispose()
		expect(release).toHaveBeenCalledTimes(1)
	})
})
