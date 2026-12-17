import type { AgentSession } from "@earendil-works/pi-coding-agent"
import type { TUI } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import type { AgentRecord } from "../personas/types.js"
import type { Theme } from "./agent-widget.js"
import { ConversationViewer } from "./conversation-viewer.js"

vi.mock("../../tips/index.js", () => ({ remountTipWidget: vi.fn() }))
vi.mock("../../todos/widget.js", () => ({ remountTodosWidget: vi.fn(), claimTodoCrowding: vi.fn(() => vi.fn()) }))

describe("ConversationViewer header", () => {
	it("removes terminal controls from the agent description and keeps its own styling", () => {
		const theme: Theme = { fg: (_color, text) => `\x1b[35m${text}\x1b[39m`, bold: (text) => text }
		const session = { messages: [], subscribe: () => () => {} } as unknown as AgentSession
		const description = "find\x1b]0;viewer-title\x07\x1b]52;c;dmlld2Vy\x1b\\\x1b[31m files"
		const record = {
			type: "general-purpose",
			description,
			status: "completed",
			toolUses: 0,
			startedAt: 1_000,
			completedAt: 2_000,
		} as unknown as AgentRecord
		const tui = { terminal: { rows: 30 }, requestRender: () => {} } as unknown as TUI

		const viewer = new ConversationViewer(tui, session, record, undefined, theme, () => {})
		const rendered = viewer.render(100).join("\n")
		viewer.dispose()

		expect(rendered).toContain("\x1b[35mfind files\x1b[39m")
		expect(rendered).not.toContain("\x1b]")
		expect(rendered).not.toContain("\x1b[31m")
		expect(record.description).toBe(description)
	})
})
