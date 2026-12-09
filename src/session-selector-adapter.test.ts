import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	initTheme,
	type KeybindingsManager,
	type SessionInfo,
	SessionSelectorComponent,
} from "@earendil-works/pi-coding-agent"
import { setKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import "./session-selector-adapter.js"
import { stubAccount } from "./extensions/__mocks__/account.js"
import { prepareAgentSessionFile } from "./extensions/agents/manager/session-file.js"
import { registerResumeRemoteHost } from "./extensions/resume-remote-start.js"

function session(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		id,
		path: `/tmp/${id}.jsonl`,
		cwd: "/projects/kimchi",
		name: `Session ${id}`,
		created: new Date("2026-01-01T08:00:00Z"),
		modified: new Date("2026-09-20T12:30:00Z"),
		messageCount: 12,
		firstMessage: "Investigate request latency",
		allMessagesText: "Investigate request latency. Fixed connection pooling.",
		...overrides,
	}
}

async function picker(
	sessions: SessionInfo[],
	options: {
		all?: () => Promise<SessionInfo[]>
		currentPath?: string
		rename?: (path: string, name: string | undefined) => Promise<void>
	} = {},
) {
	const select = vi.fn()
	const cancel = vi.fn()
	const component = new SessionSelectorComponent(
		async () => sessions,
		options.all ?? (async () => sessions),
		select,
		cancel,
		vi.fn(),
		vi.fn(),
		{ renameSession: options.rename },
		options.currentPath,
	)
	setKeybindings((component as unknown as { keybindings: KeybindingsManager }).keybindings)
	await vi.waitFor(() => expect(text(component)).not.toContain("Loading"))
	return { component, select, cancel }
}

function text(component: SessionSelectorComponent, width = 120): string {
	return stripTerminalSequences(component.render(width).join("\n"))
}

beforeAll(() => {
	initTheme("dark")
})

describe("resume explorer using the upstream selector", () => {
	it("labels subagents without hiding them with background checks", async () => {
		const directory = mkdtempSync(join(tmpdir(), "resume-agent-badge-"))
		try {
			const parent = session("parent")
			const file = prepareAgentSessionFile(directory, parent.path, parent.cwd, "\x1b[31mExplorer\x1b[0m")
			if (!file) throw new Error("Expected a persisted child")
			const child = session("child", {
				path: file.sessionFile,
				parentSessionPath: parent.path,
				name: "Find the retry boundary",
			})
			const evaluator = session("evaluator", {
				name: "Ferment V2 evaluator",
				parentSessionPath: parent.path,
				firstMessage: "Objective:\nFix it\n\nCurrent Todo state:\n[]\n\nDurable Ferment V2 lessons:\n(none)",
			})
			const { component } = await picker([parent, child, evaluator])
			expect(text(component)).toContain("├─ [Explorer] Find the retry boundary")
			expect(text(component)).toContain("[background check]")
			component.handleInput("\x1b[B")
			component.handleInput("\x05")
			expect(text(component)).toContain("[Explorer] Find the retry boundary")
			expect(text(component)).toContain("Session:       child")
			expect(text(component)).toContain("2/2 conversations · 1 background check hidden")
			expect(text(component)).not.toContain("[background check]")
			component.handleInput("retry")
			expect(text(component)).toContain("[Explorer] Find the retry boundary")
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})

	it.each([80, 120, 230])("keeps the table and details fixed when toggling file paths at width %i", async (width) => {
		const { component } = await picker(Array.from({ length: 14 }, (_, index) => session(String(index))))
		const before = text(component, width).split("\n")
		component.handleInput("\x06")
		const after = text(component, width).split("\n")
		expect(after.join("\n")).toContain("File:")
		expect(after).toHaveLength(before.length)
		for (const label of ["Title", "Session 0", "Created:", "First message:"]) {
			expect(after.findIndex((line) => line.includes(label))).toBe(before.findIndex((line) => line.includes(label)))
		}
		component.handleInput("\x06")
		expect(text(component, width)).toBe(before.join("\n"))
	})

	it.each([
		"threaded",
		"search",
		"recent search",
	])("keeps evaluator visibility independent of %s sorting and ignores F4", async (mode) => {
		const parent = session("parent", { modified: new Date("2026-09-01") })
		const evaluator = session("evaluator", {
			name: "Ferment V2 evaluator",
			parentSessionPath: parent.path,
			firstMessage: "Objective:\nFix it\n\nCurrent Todo state:\n[]\n\nDurable Ferment V2 lessons:\n(none)",
		})
		const { component } = await picker([evaluator, parent])
		if (mode.includes("search")) component.handleInput("pooling")
		if (mode === "recent search") component.handleInput("\x13")
		const heading = text(component).split("\n")[1]
		const beforeF4 = text(component)
		component.handleInput("\x1bOS")
		expect(text(component)).toBe(beforeF4)
		component.handleInput("\x1b[14~")
		expect(text(component)).toBe(beforeF4)
		component.handleInput("\x05")
		expect(text(component).split("\n")[1]).toBe(heading)
		expect(text(component)).not.toContain("[background check]")
		expect(text(component)).toContain("ctrl+e show background checks")
		component.handleInput("\x13")
		const hiddenHeading = text(component).split("\n")[1]
		if (mode === "threaded") expect(hiddenHeading).toBe(heading)
		else expect(hiddenHeading).not.toBe(heading)
		expect(text(component)).not.toContain("[background check]")
		component.handleInput("\x05")
		expect(text(component).split("\n")[1]).toBe(hiddenHeading)
		expect(text(component)).toContain("[background check]")
		expect(text(component)).toContain("ctrl+e hide background checks")
	})

	it("keeps parent grouping fixed and offers sorting only while searching", async () => {
		const parent = session("parent", { modified: new Date("2026-09-01") })
		const child = session("child", { parentSessionPath: parent.path })
		const { component } = await picker([child, parent])
		expect(text(component)).not.toContain("ctrl+s")
		expect(text(component)).toContain("ctrl+e hide background checks")
		const tree = text(component)
		expect(tree).not.toContain("ctrl+p path")
		expect(tree).not.toMatch(/Last active\s+Created\s+Session/)
		expect(tree).toContain("Created:")
		component.handleInput("\x13")
		expect(text(component)).toBe(tree)
		component.handleInput("pooling")
		expect(text(component)).toContain("ctrl+s sort: last active")
		component.handleInput("\x13")
		expect(text(component)).toContain("Current folder · Last active")
		expect(text(component)).toContain("ctrl+s sort: best match")
		component.handleInput("\x15")
		expect(text(component)).toContain("Current folder · Threads")
		expect(text(component)).not.toContain("ctrl+s")
		expect(text(component).indexOf("Session parent")).toBeLessThan(text(component).indexOf("└─ Session child"))
		component.handleInput("\x06")
		expect(text(component)).toContain("ctrl+f file (on)")
		expect(text(component)).toContain("File:")
		component.handleInput("\x06")
		expect(text(component)).not.toContain("File:")
	})

	it("finds an internal session with a missing parent and resolves its parent after switching scope", async () => {
		const internal = session("internal", {
			name: "Ferment V2 evaluator",
			parentSessionPath: "/tmp/parent.jsonl",
			firstMessage: "Objective:\nFix it\n\nCurrent Todo state:\n[]\n\nDurable Ferment V2 lessons:\n(none)",
		})
		const { component, select } = await picker([internal], {
			all: async () => [{ ...internal }, session("parent", { cwd: "/work/another-project" })],
		})
		expect(text(component)).toContain("[background check] Ferment V2 evaluator")
		component.handleInput("\x05")
		expect(text(component)).toContain("No visible conversations")
		component.handleInput("internal")
		expect(text(component)).toContain("No matching conversations")
		component.handleInput("\x05")
		expect(text(component)).toContain("Parent:        parent.jsonl")
		expect(text(component)).toContain("1/1 conversations")
		component.handleInput("\t")
		await vi.waitFor(() => expect(text(component)).toContain("Parent:        Session parent"))
		expect(text(component)).toContain("All folders · Best match")
		expect(text(component)).toContain("1/1 conversations · 2 in scope")
		component.handleInput("\x05")
		expect(text(component)).toContain("No matching conversations")
		component.handleInput("\r")
		expect(select).not.toHaveBeenCalled()
		component.handleInput("\x05")
		component.handleInput("\r")
		expect(select).toHaveBeenCalledWith(internal.path)
	})

	it("keeps internal visibility through sort, named-only filtering and cancelled dialogs", async () => {
		const internal = session("internal", {
			name: "Ferment V2 evaluator",
			parentSessionPath: "/tmp/parent.jsonl",
			firstMessage: "Objective:\nFix it\n\nCurrent Todo state:\n[]\n\nDurable Ferment V2 lessons:\n(none)",
		})
		const rename = vi.fn(async () => {})
		const { component } = await picker([internal, session("parent", { name: undefined })], { rename })
		component.handleInput("\x0e")
		expect(text(component)).toContain("1/1 conversations")
		expect(text(component)).toContain("[background check] Ferment V2 evaluator")
		component.handleInput("\x12")
		expect(text(component)).toContain("Rename Session")
		component.handleInput("\x1b")
		expect(rename).not.toHaveBeenCalled()
		expect(text(component)).toContain("Role:          Checks whether the parent task is complete")
		component.handleInput("\x04")
		expect(text(component)).toContain("enter confirm deletion")
		component.handleInput("\x05")
		expect(text(component)).toContain("enter confirm deletion")
		component.handleInput("\x1b")
		component.handleInput("\x13")
		expect(text(component)).toContain("Threads · Named only")
		expect(text(component)).toContain("[background check]")
		component.handleInput("\x05")
		expect(text(component)).toContain("No named conversations")
		component.handleInput("\x0e")
		expect(text(component)).toContain("1/1 conversations · 1 background check hidden")
	})

	it("shows internal children as a tree by default and restores the parent when hiding", async () => {
		const parent = session("parent", { modified: new Date("2026-09-01") })
		const internal = (id: string, modified: string) =>
			session(id, {
				name: "Ferment V2 evaluator",
				parentSessionPath: parent.path,
				modified: new Date(modified),
				firstMessage: "Objective:\nFix it\n\nCurrent Todo state:\n[]\n\nDurable Ferment V2 lessons:\n(none)",
			})
		const { component, select } = await picker([
			internal("child-a", "2026-09-23"),
			internal("child-b", "2026-09-22"),
			session("other"),
			parent,
		])
		const tree = text(component)
		expect(tree).toContain("Current folder · Threads")
		expect(tree).toContain("ctrl+e hide background checks")
		expect(tree).toContain("Session:       parent")
		const rows = tree.split("\n").filter((line) => /Session parent|[├└]─/.test(line))
		expect(rows).toHaveLength(3)
		expect(rows[0]).toContain("Session parent")
		expect(rows[1]).toContain("├─ [background check] Ferment V2 evaluator")
		expect(rows[2]).toContain("└─ [background check] Ferment V2 evaluator")
		component.handleInput("\x1b[B")
		component.handleInput("\x1b[B")
		expect(text(component)).toContain("Session:       child-b")
		expect(text(component)).toContain("Parent:        Session parent")
		expect(text(component)).toContain("Role:          Checks whether the parent task is complete")
		expect(text(component)).toContain("Initial model: Not recorded")
		expect(component.render(120)).toHaveLength(tree.split("\n").length)
		component.handleInput("\x05")
		expect(text(component)).toContain("Current folder · Threads")
		expect(text(component)).toContain("Session:       parent")
		expect(text(component)).not.toContain("[background check]")
		component.handleInput("\r")
		expect(select).toHaveBeenCalledWith(parent.path)
	})

	it("shows local · project in the Location column for every row", async () => {
		const { component } = await picker([session("a")], {
			all: async () => [session("a"), session("b", { cwd: "/work/other-project" })],
		})
		expect(text(component)).toContain("Location")
		expect(text(component)).toContain("local · kimchi")
		component.handleInput("\t")
		await vi.waitFor(() => expect(text(component)).toContain("1/2 conversations"))
		expect(text(component)).toContain("local · other-project")
	})

	it("shows relative ages in the When column", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date(2026, 8, 23, 15, 0))
		try {
			const { component } = await picker([
				session("today", { modified: new Date(2026, 8, 23, 14, 32) }),
				session("hours", { modified: new Date(2026, 8, 23, 12, 0) }),
				session("old", { modified: new Date(2025, 8, 18, 10, 0) }),
			])
			const rendered = text(component)
			expect(rendered).toContain("28m ago")
			expect(rendered).toContain("3h ago")
			expect(rendered).toMatch(/\d+d ago/)
		} finally {
			vi.useRealTimers()
		}
	})

	it("hides legacy evaluators, preserves ordinary branches, and clamps selection after hiding again", async () => {
		const internal = session("internal", {
			name: "Ferment V2 evaluator",
			parentSessionPath: "/tmp/parent.jsonl",
			firstMessage: "Objective:\nFix it\n\nCurrent Todo state:\n[]\n\nDurable Ferment V2 lessons:\n(none)",
		})
		const { component, select } = await picker([
			session("branch", { parentSessionPath: "/tmp/parent.jsonl" }),
			internal,
		])
		component.handleInput("\x05")
		expect(text(component)).toContain("1/1 conversations · 1 background check hidden")
		expect(text(component)).not.toContain("Ferment V2 evaluator")
		component.handleInput("\x05")
		expect(text(component)).toContain("1/2 conversations")
		expect(text(component)).toContain("Ferment V2 evaluator")
		component.handleInput("\x1b[B")
		component.handleInput("\x05")
		expect(text(component)).toContain("1/1 conversations")
		component.handleInput("\r")
		expect(select).toHaveBeenCalledWith("/tmp/branch.jsonl")
	})

	it("groups related sessions by default with labeled dates and details", async () => {
		const child = session("child", { parentSessionPath: "/tmp/parent.jsonl" })
		const parent = session("parent", { modified: new Date("2026-01-01T08:00:00Z") })
		const { component } = await picker([child, parent], { currentPath: child.path })
		const tree = text(component)
		expect(tree).toContain("Conversations · [ Local ]  Remote   ← → · Current folder · Threads")
		expect(tree).toContain("[CURRENT] Session child")
		expect(tree.indexOf("Session parent")).toBeLessThan(tree.indexOf("Session child"))
		component.handleInput("\x1b[B")
		const rendered = text(component)
		expect(rendered).toContain(`Last active:   ${child.modified.toLocaleString()}`)
		expect(rendered).toContain(`Created:       ${child.created.toLocaleString()} · 12 messages`)
		expect(rendered).toContain("Folder:        /projects/kimchi")
		expect(rendered).toContain("Session:       child")
		expect(rendered).toContain("First message: Investigate request latency")
	})

	it.each([
		"pooling",
		'"connection pooling"',
		"re:connection\\s+pooling",
		// Typo-tolerant (scattered) matching: pi ≥1.6 applies it to the session name and
		// folder only; message text and ids match exactly (a typo of "latency" no longer hits).
		"sesneedl",
		"/projects/kimchi",
		"needle-id",
	])("retains upstream search for %s and resumes the selected file", async (query) => {
		const target = session("needle-id")
		const { component, select } = await picker([target])
		component.handleInput(query)
		expect(text(component)).toContain("1/1 conversations")
		component.handleInput("\r")
		expect(select).toHaveBeenCalledWith(target.path)
	})

	it("shows content match context beyond the first message and resets selection when the query changes", async () => {
		const { component, select } = await picker([
			session("a", { allMessagesText: `${"unrelated text ".repeat(80)}unique-needle found here` }),
			session("b"),
		])
		component.handleInput("\x1b[B")
		component.handleInput("unique-needle")
		expect(text(component)).toContain("unique-needle found here")
		expect(text(component)).toContain("1/1 conversations · 2 in scope")
		component.handleInput("\x15")
		component.handleInput("\r")
		expect(select).toHaveBeenCalledWith("/tmp/a.jsonl")
	})

	it.each([
		60, 80, 120,
	])("keeps the menu height stable when navigating between short and long previews at %i columns", async (width) => {
		const { component } = await picker([
			session("short", { firstMessage: "Short prompt" }),
			session("long", { firstMessage: "A much longer conversation preview. ".repeat(20) }),
		])
		const height = component.render(width).length
		component.handleInput("\x1b[B")
		expect(text(component, width)).toContain("2/2 conversations")
		expect(component.render(width)).toHaveLength(height)
		component.handleInput("\x1b[A")
		expect(component.render(width)).toHaveLength(height)
	})

	it("explains invalid regex and distinguishes no matches from an empty folder", async () => {
		const { component, select } = await picker([session("a")])
		component.handleInput("re:[")
		expect(text(component)).toContain("Invalid regular expression")
		component.handleInput("\r")
		expect(select).not.toHaveBeenCalled()
		component.handleInput("\x15")
		component.handleInput("zzzzzzzzzzz")
		expect(text(component)).toContain("No matching conversations")
		const empty = await picker([])
		expect(text(empty.component)).toContain("No conversations in this folder")
	})

	it("shows the exact phrase context instead of an earlier individual word", async () => {
		const { component } = await picker([
			session("a", { allMessagesText: `connection failed. ${"unrelated text ".repeat(40)}connection pooling fixed` }),
		])
		component.handleInput('"connection pooling"')
		expect(text(component)).toContain("connection pooling fixed")
	})

	it.each([25, 29])("keeps emoji intact at a preview boundary with %i characters before the match", async (gap) => {
		const { component } = await picker([session("a", { allMessagesText: `prefix 😀${"x".repeat(gap)}needle found` })])
		component.handleInput("needle")
		expect(text(component)).not.toMatch(/[\uD800-\uDFFF]/u)
		expect(text(component)).toContain("needle found")
	})

	it("aligns detail values and bounds the panel on a wide terminal", async () => {
		const { component } = await picker([session("a")])
		const lines = text(component, 230).split("\n")
		expect(lines.every((line) => visibleWidth(line) <= 120)).toBe(true)
		const labels = ["Last active:", "Created:", "Folder:", "Session:"]
		const columns = labels.map((label) => {
			const line = lines.find((line) => line.includes(label)) ?? ""
			expect(line).toContain(label)
			return line.indexOf(label) + label.length + line.slice(line.indexOf(label) + label.length).search(/\S/)
		})
		expect(new Set(columns).size).toBe(1)
	})

	it("prefers literal titles and IDs over body and fuzzy matches without changing explicit recent sorting", async () => {
		const { component, select } = await picker([
			session("fuzzy", { name: "s a f f r o n", allMessagesText: "s a f f r o n" }),
			session("body", { name: "Retry bug", allMessagesText: "saffron retry" }),
			session("title", { name: "Saffron incident" }),
		])
		component.handleInput("saffron")
		expect(text(component)).toContain("ctrl+s sort: last active")
		expect(text(component).indexOf("Saffron incident")).toBeLessThan(text(component).indexOf("Retry bug"))
		component.handleInput("\r")
		expect(select).toHaveBeenLastCalledWith("/tmp/title.jsonl")
		component.handleInput("\x13")
		expect(text(component)).toContain("ctrl+s sort: best match")
		component.handleInput("\r")
		expect(select).toHaveBeenLastCalledWith("/tmp/fuzzy.jsonl")
		component.handleInput("\x13")
		component.handleInput("\r")
		expect(select).toHaveBeenLastCalledWith("/tmp/title.jsonl")
	})

	it("keeps the query across scope changes and prevents selecting hidden stale rows during loading", async () => {
		let resolveAll!: (sessions: SessionInfo[]) => void
		const all = new Promise<SessionInfo[]>((resolve) => {
			resolveAll = resolve
		})
		const { component, select } = await picker([session("here")], { all: () => all })
		component.handleInput("\t")
		expect(text(component)).toContain("Loading conversations")
		component.handleInput("\r")
		expect(select).not.toHaveBeenCalled()
		component.handleInput("\x04")
		expect(text(component)).not.toContain("Delete session?")
		component.handleInput("elsewhere")
		resolveAll([session("elsewhere", { cwd: "/another/project" })])
		await vi.waitFor(() => expect(text(component)).not.toContain("Loading"))
		expect(text(component)).toContain("All folders · Best match")
		expect(text(component)).toContain("Folder:        /another/project")
		component.handleInput("\r")
		expect(select).toHaveBeenCalledWith("/tmp/elsewhere.jsonl")
	})

	it("selects a result loaded after navigating an empty list", async () => {
		const { component, select } = await picker([], { all: async () => [session("other")] })
		component.handleInput("\x1b[B")
		component.handleInput("\t")
		await vi.waitFor(() => expect(text(component)).not.toContain("Loading"))
		expect(text(component)).toContain("1/1 conversations")
		component.handleInput("\r")
		expect(select).toHaveBeenCalledWith("/tmp/other.jsonl")
	})

	it("keeps search and selection visible in an 80 by 24 terminal with paging", async () => {
		const rows = process.stdout.rows
		process.stdout.rows = 24
		try {
			const { component } = await picker(
				Array.from({ length: 20 }, (_, index) =>
					session(String(index), {
						firstMessage: "Long conversation preview ".repeat(40),
					}),
				),
			)
			expect(component.render(80).length).toBeLessThanOrEqual(21)
			component.handleInput("\x1b[6~")
			const rendered = text(component, 80)
		expect(rendered).toContain("Type to search conversations")
		expect(rendered).toContain("[ Local ]")
		expect(rendered).toContain("Session:       3")
			expect(rendered).toContain("4/20 conversations")
		} finally {
			process.stdout.rows = rows
		}
	})

	it("preserves rename, cancellation, path toggling and delete confirmation without deleting files", async () => {
		const rename = vi.fn(async () => {})
		const { component, cancel } = await picker([session("a")], { rename })
		component.handleInput("\x10")
		expect(text(component)).toContain("File:          /tmp/a.jsonl")
		component.handleInput("\x12")
		expect(text(component)).toContain("Rename Session")
		component.handleInput("\x05")
		component.handleInput("\x15")
		component.handleInput("New name")
		component.handleInput("\r")
		await vi.waitFor(() => expect(rename).toHaveBeenCalledWith("/tmp/a.jsonl", "New name"))
		await vi.waitFor(() => expect(text(component)).toContain("Conversations"))
		component.handleInput("\x04")
		expect(text(component)).toContain("Delete session?")
		component.handleInput("\x05")
		expect(text(component)).toContain("Delete session?")
		expect(text(component)).toContain("enter confirm deletion")
		expect(text(component)).not.toContain("enter select")
		component.handleInput("\x1b")
		expect(cancel).not.toHaveBeenCalled()
		component.handleInput("\x1b")
		expect(cancel).toHaveBeenCalledOnce()
	})

	it("retains current-session deletion protection", async () => {
		vi.useFakeTimers()
		try {
			const { component } = await picker([session("a")], { currentPath: "/tmp/a.jsonl" })
			component.handleInput("\x04")
			expect(text(component)).toContain("Cannot delete the currently active session")
			component.handleInput("\x1b")
		} finally {
			vi.useRealTimers()
		}
	})

	it.each([28, 60, 100, 160])("fits %i columns and strips terminal controls from saved metadata", async (width) => {
		const { component } = await picker([
			session("a", {
				name: "\x1b[31mLong 日本語 title\x1b[0m".repeat(8),
				cwd: "/tmp/\nunsafe\x1b]0;injected-title\x07",
			}),
		])
		const lines = component.render(width)
		expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true)
		expect(lines.join("\n")).not.toContain("injected-title")
		expect(text(component, width)).toContain("Title")
	})

	it("keeps the distinguishing folder and file names visible in long paths", async () => {
		const { component } = await picker([
			session("a", {
				cwd: `${"/very/long/日本語".repeat(20)}/my-project`,
				path: `${"/very/long/path".repeat(20)}/my-session.jsonl`,
			}),
		])
		component.handleInput("\x10")
		expect(text(component, 60)).toContain("/my-project")
		expect(text(component, 60)).toContain("/my-session.jsonl")
		expect(component.render(60).every((line) => visibleWidth(line) <= 60)).toBe(true)
	})

	describe("Local and Remote tabs", () => {
		const LEFT = "\x1b[D"
		const RIGHT = "\x1b[C"
		const DOWN = "\x1b[B"
		let restore = () => {}
		beforeEach(() => {
			restore = stubAccount("one")
		})
		afterEach(() => restore())

		it("puts the tabs on the title row, immediately left of Current folder", async () => {
			const { component } = await picker([session("a")])
			const rows = text(component).split("\n")
			const title = rows.find((row) => row.includes("Conversations")) ?? ""
			expect(title).toContain("[ Local ]")
			expect(title).toContain("Remote")
			expect(title).not.toContain("[ Remote ]")
			expect(title.indexOf("[ Local ]")).toBeLessThan(title.indexOf("Current folder"))
			const searchAt = rows.findIndex((row) => row.startsWith(">"))
			expect(rows[searchAt + 1]).toContain("Type to search conversations")
		})

		it("keeps the tab bar on the same row in both tabs, so it does not jump when switching", async () => {
			const { component } = await picker([session("a")])
			const rowOfTabs = () =>
				text(component)
					.split("\n")
					.findIndex((row) => /\[ (Local|Remote) \]/.test(row))
			const local = rowOfTabs()
			component.handleInput(RIGHT)
			expect(rowOfTabs()).toBe(local)
			component.handleInput(LEFT)
			expect(rowOfTabs()).toBe(local)
		})

		it("right switches to Remote with remote · workspace in the Location column", async () => {
			const { component } = await picker([session("a")])
			component.handleInput(RIGHT)
			const out = text(component)
			expect(out).toContain("[ Remote ]")
			expect(out).toContain("remote · storefront-redesign")
			expect(out).toContain("Fix flaky checkout tests")
			expect(out).toContain("Running")
			expect(out).not.toContain("billing-webhooks")
			expect(out).not.toContain("Session a")
			expect(out).not.toContain("Search works in the Local tab")
		})

		it("aligns Title, Location, and Status columns on the Remote tab", async () => {
			const { component } = await picker([session("a")])
			component.handleInput(RIGHT)
			const rows = text(component, 100).split("\n")
			const header = rows.find((row) => row.includes("Title") && row.includes("Location")) ?? ""
			const running = rows.find((row) => row.includes("Fix flaky checkout tests")) ?? ""
			expect(header).toContain("Status")
			expect(running).toContain("remote · storefront-redesign")
			expect(running).toContain("Running")
			expect(header.indexOf("Location")).toBe(running.indexOf("remote ·"))
			expect(header.indexOf("Status")).toBe(running.indexOf("Running"))
		})

		it("left switches back to Local and its sessions", async () => {
			const { component } = await picker([session("a")])
			component.handleInput(RIGHT)
			component.handleInput(LEFT)
			const out = text(component)
			expect(out).toContain("[ Local ]")
			expect(out).toContain("Session a")
			expect(out).not.toContain("Fix flaky checkout tests")
		})

		it("keeps the arrows for the search box while a query is typed in the Local tab", async () => {
			const { component } = await picker([session("a"), session("b")])
			component.handleInput("a")
			component.handleInput(RIGHT)
			expect(text(component)).toContain("[ Local ]")
			expect(text(component)).not.toContain("[ Remote ]")
		})

		it("moves through the remote sessions with up and down, one row at a time", async () => {
			const { component } = await picker([session("a")])
			component.handleInput(RIGHT)
			expect(text(component)).toContain("1/3 remote conversations")
			component.handleInput(DOWN)
			expect(text(component)).toContain("2/3 remote conversations")
		})

		it("ignores typing in the Remote tab, so the hidden search is not edited", async () => {
			const { component } = await picker([session("a")])
			component.handleInput(RIGHT)
			component.handleInput("z")
			component.handleInput(LEFT)
			expect(text(component)).not.toContain("z")
			expect(text(component)).toContain("Session a")
		})

		it("escape still cancels from the Remote tab", async () => {
			const { component, cancel } = await picker([session("a")])
			component.handleInput(RIGHT)
			component.handleInput("\x1b")
			expect(cancel).toHaveBeenCalledOnce()
		})

		it("shows Enter resume on the Remote tab, matching Local", async () => {
			const { component } = await picker([session("a")])
			registerResumeRemoteHost(component, { done: vi.fn(), newSession: vi.fn(async () => {}) })
			component.handleInput(RIGHT)
			expect(text(component)).toContain("enter select")
			expect(text(component)).not.toContain("enter open")
		})

		it("enter on a remote session resumes that session on its workspace through the host", async () => {
			const { component } = await picker([session("a")])
			const done = vi.fn()
			const newSession = vi.fn(async () => {})
			registerResumeRemoteHost(component, { done, newSession })
			component.handleInput(RIGHT)
			component.handleInput("\r")
			await vi.waitFor(() => expect(newSession).toHaveBeenCalledOnce())
			expect(done).toHaveBeenCalledOnce()
		})

		it("enter does nothing when the selector has no host (opened by --resume, outside the TUI)", async () => {
			const { component, select } = await picker([session("a")])
			component.handleInput(RIGHT)
			expect(text(component)).toContain("Open /resume inside Kimchi to continue")
			component.handleInput("\r")
			expect(select).not.toHaveBeenCalled()
		})

		it("shows an empty state, not a list, when the account has no workspace", async () => {
			restore()
			restore = stubAccount("none")
			const { component } = await picker([session("a")])
			component.handleInput(RIGHT)
			expect(text(component)).toContain("No remote sessions yet")
			expect(text(component)).toContain("create one in the console")
			expect(() => component.handleInput(DOWN)).not.toThrow()
		})

		it("keeps the Remote tab inside the same row budget as the Local tab at 80 by 24", async () => {
			const rows = process.stdout.rows
			process.stdout.rows = 24
			try {
				const { component } = await picker([session("a")])
				component.handleInput(RIGHT)
				expect(component.render(80).length).toBeLessThanOrEqual(21)
			} finally {
				process.stdout.rows = rows
			}
		})

		it("scrolls the Remote list with the selection when the terminal is short, never losing the selected row", async () => {
			const rows = process.stdout.rows
			process.stdout.rows = 18
			try {
				const { component } = await picker([session("a")])
				component.handleInput(RIGHT)
				const seen = new Set<string>()
				for (let step = 0; step < 5; step++) {
					const out = text(component, 80)
					// the selected row (marked ›) is always on screen, and the footer is never cut off
					expect(out).toMatch(/›\s+.*(Running|Waiting|Completed|Disconnected)/)
					expect(out).toContain("remote conversations")
					expect(out).toContain("cancel")
					expect(component.render(80).length).toBeLessThanOrEqual(15)
					for (const name of [
						"Fix flaky checkout tests",
						"Investigate bundle size",
						"Read dependency audit",
					]) {
						if (out.includes(name)) seen.add(name)
					}
					component.handleInput(DOWN)
				}
				// walking the whole list reveals every session even though they cannot all fit at once
				expect(seen.size).toBe(3)
			} finally {
				process.stdout.rows = rows
			}
		})

		it("shows the whole Remote list on a tall terminal", async () => {
			const rows = process.stdout.rows
			process.stdout.rows = 60
			try {
				const { component } = await picker([session("a")])
				component.handleInput(RIGHT)
				const out = text(component, 100)
				for (const name of [
					"Fix flaky checkout tests",
					"Investigate bundle size",
					"Read dependency audit",
				]) {
					expect(out).toContain(name)
				}
			} finally {
				process.stdout.rows = rows
			}
		})

		it("fits an 80 by 24 terminal in the Remote tab too", async () => {
			const rows = process.stdout.rows
			process.stdout.rows = 24
			try {
				const { component } = await picker([session("a")])
				component.handleInput(RIGHT)
				for (const line of component.render(80)) expect(visibleWidth(line)).toBeLessThanOrEqual(80)
			} finally {
				process.stdout.rows = rows
			}
		})
	})
})
