import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import type { QuotaUsage } from "../../../sandbox/cloud/types.js"
import { createContext } from "../../__mocks__/context.js"
import { testTheme } from "../../__mocks__/theme.js"
import { isRawInputCaptureActive } from "../../shared-input.js"
import { SSH_HOST_PREFIX } from "../../teleport/ssh-config/render.js"
import type { TeleportContext } from "../../teleport/types.js"
import type { QuotaInput } from "../../teleport/ui/quota-footer.js"
import type { RemoteSessionNode, RemoteWorkspaceNode, SavedChatNode, WorkspaceChats } from "../service.js"
import {
	ARROW_MESSAGE,
	CREATE_ROW,
	chatsFailedNote,
	createRemoteWorkspacePanel,
	LOADING_SESSIONS_NOTE,
	NEW_SESSION_ROW,
	NO_SESSIONS_NOTE,
	type PanelStart,
	type PanelUpdate,
	PENDING_COUNT,
	pickRemoteWorkspace,
	RESUME_ROW,
	RemoteWorkspacePanel,
	SEARCH_SESSIONS,
	SEARCH_WORKSPACES,
	UNREACHABLE_HINT,
	WORKSPACE_GONE,
} from "./panel.js"
import {
	HIBERNATED_NOTE,
	STARTING_NOTE,
	WAIT_ROW,
	WAITING_NOTE,
	WAKE_ROW,
	WAKING_NOTE,
	WOKEN_UNREACHABLE,
	wakeFailedNote,
} from "./wake.js"

const NOW = new Date("2026-05-17T12:00:00Z")

const ESC = "\x1b"
const ENTER = "\r"
const UP = "\x1b[A"
const DOWN = "\x1b[B"
const RIGHT = "\x1b[C"
const LEFT = "\x1b[D"
const BACKSPACE = "\x7f"

const WORKSPACE_HINT_1 = "enter: open shell  →: sessions  n: new session  c: create"
const WORKSPACE_HINT_2 = "/: search  i: details  d: delete  r: rename  esc: close"
const SESSION_HINT_1 = "←: workspaces  enter: open  n: new session  /: search"
const SESSION_HINT_2 = "i: details  d: stop  esc: back"
const SEARCH_HINT = "type to filter  ↑/↓: move  enter: open  →: open  esc: clear search"
const SESSION_SEARCH_HINT = "type to filter  ↑/↓: move  enter: open  ←: back  esc: clear search"
const RESUME_HINT_1 = "←: workspaces  enter: open  n: new session  /: search"
const CREATE_HINT = "enter: create  /: search  esc: close"
const NEW_SESSION_HINT_1 = "←: workspaces  enter: start  /: search"
const BLOCKED_HINT_1 = "c: create  /: search  i: details"
const BLOCKED_HINT_2 = "d: delete  r: rename  esc: close"
const CTRL_U = "\x15"
const CTRL_C = "\x03"

function session(over: Partial<RemoteSessionNode> = {}): RemoteSessionNode {
	return {
		workspaceId: "ws-aaaaaaaa-1",
		workspaceName: "alpha",
		sessionName: "pty-abc12",
		clientConnected: true,
		lastActivityAt: new Date(NOW.getTime() - 60_000),
		...over,
	}
}

function node(over: Partial<RemoteWorkspaceNode> = {}): RemoteWorkspaceNode {
	const row: RemoteWorkspaceNode["row"] = {
		id: "ws-aaaaaaaa-1",
		name: "alpha",
		status: "active",
		createdAt: new Date(NOW.getTime() - 3_600_000),
		lastActivityAt: new Date(NOW.getTime() - 60_000),
		host: "host.example",
		sessionCount: 2,
		cpuMillicores: 1500,
		ramBytes: 6442450944,
		pvcSizeBytes: 21474836480,
		...over.row,
	}
	return {
		row,
		sessions: over.sessions ?? [],
		unreachable: over.unreachable ?? false,
		keeper: over.keeper,
	}
}

const treeNodes: RemoteWorkspaceNode[] = [
	node({
		row: { id: "ws-aaaaaaaa-1", name: "alpha", status: "active", sessionCount: 2 },
		sessions: [
			session({ sessionName: "pty-abc12", clientConnected: true }),
			session({ sessionName: "pty-def34", clientConnected: false }),
		],
	}),
	node({
		row: { id: "ws-bbbbbbbb-2", name: "beta", status: "idle", sessionCount: 0 },
		sessions: [],
	}),
]

function makePanel(
	nodes: RemoteWorkspaceNode[] = treeNodes,
	opts?: { termRows?: number; termCols?: number; quota?: QuotaInput; start?: PanelStart },
) {
	const tui = {
		requestRender: vi.fn(),
		terminal: { rows: opts?.termRows ?? 40, cols: opts?.termCols ?? 120 },
	}
	const done = vi.fn()
	const panel = createRemoteWorkspacePanel(nodes, tui, testTheme, done, opts?.quota, opts?.start)
	return { panel, tui, done }
}

/** A promise the test settles itself. `Promise.withResolvers` is not in the TS lib here. */
function deferred<T>() {
	let resolve: (value: T) => void = () => {}
	let reject: (err: unknown) => void = () => {}
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

function press(panel: RemoteWorkspacePanel, ...keys: string[]): void {
	for (const key of keys) panel.handleInput(key)
}

function textOf(panel: RemoteWorkspacePanel, width = 120): string {
	return panel.render(width).map(stripTerminalSequences).join("\n")
}

function lineWith(panel: RemoteWorkspacePanel, needle: string, width = 120): string {
	return panel.render(width).find((l) => stripTerminalSequences(l).includes(needle)) ?? ""
}

function selectedLine(panel: RemoteWorkspacePanel, width = 120): string | undefined {
	return panel
		.render(width)
		.map(stripTerminalSequences)
		.find((l) => l.includes("> "))
}

describe("RemoteWorkspacePanel", () => {
	describe("workspace level", () => {
		it("renders the title, search line, headers, rows and the two hint lines", () => {
			const { panel } = makePanel()
			const text = textOf(panel)
			expect(text).toContain("Remote workspaces")
			expect(text).toContain(SEARCH_WORKSPACES)
			expect(text).toMatch(/WORKSPACE\s+RUNNING SESSIONS\s+STATUS\s+CREATED/)
			expect(text).not.toContain("LAST ACTIVE")
			expect(text).toContain("alpha")
			expect(text).toContain("beta")
			expect(text).toContain(WORKSPACE_HINT_1)
			expect(text).toContain(WORKSPACE_HINT_2)
			expect(text).not.toContain("s: sync")
		})

		it("does not list sessions under their workspace", () => {
			const { panel } = makePanel()
			const text = textOf(panel)
			expect(text).not.toContain("pty-abc12")
			expect(text).not.toContain("pty-def34")
		})

		it("lists the create row first and starts the selection on the first workspace", () => {
			const { panel } = makePanel()
			const lines = panel.render(120).map(stripTerminalSequences)
			const createAt = lines.findIndex((l) => l.includes(CREATE_ROW))
			const alphaAt = lines.findIndex((l) => l.includes("alpha"))
			expect(createAt).toBeGreaterThan(-1)
			expect(createAt).toBeLessThan(alphaAt)
			expect(selectedLine(panel)).toContain("alpha")
		})

		it("starts on the create row when there are no workspaces, and says so", () => {
			const { panel } = makePanel([])
			expect(selectedLine(panel)).toContain(CREATE_ROW)
			expect(textOf(panel)).toContain("(no workspaces)")
		})

		it("marks every workspace that → opens with '›', and no other", () => {
			const { panel } = makePanel([
				...treeNodes,
				node({ row: { id: "ws-n", name: "none", status: "active", sessionCount: 0 } }),
				node({ row: { id: "ws-p", name: "plain", status: "active", sessionCount: "-" }, keeper: "plain" }),
				node({ row: { id: "ws-u", name: "lost", status: "active", sessionCount: "?" }, unreachable: true }),
				...(["hibernated", "starting", "failed", "deleting", "terminated"] as const).map((status) =>
					node({ row: { id: `ws-${status}`, name: `is-${status}`, status, sessionCount: "?" } }),
				),
			])
			const plain = (needle: string) => stripTerminalSequences(lineWith(panel, needle))
			expect(plain("alpha")).toMatch(/alpha ›\s+2\s+Active/)
			expect(plain("beta")).toMatch(/beta ›\s+0\s+Idle/)
			expect(plain("none")).toMatch(/none ›\s+0\s+Active/)
			expect(plain("plain")).toMatch(/plain ›\s+-\s+Active/)
			// → opens these on the row that resumes them.
			expect(plain("is-hibernated")).toMatch(/is-hibernated ›\s+Hibernated/)
			expect(plain("is-starting")).toMatch(/is-starting ›\s+Starting/)
			for (const name of ["lost", "is-failed", "is-deleting", "is-terminated"]) {
				expect(plain(name)).not.toContain("›")
			}
		})

		it("keeps the console status of a workspace whose probe failed and shows a red '?' for sessions", () => {
			const { panel } = makePanel([
				node(),
				node({ row: { id: "ws-x", name: "gamma", status: "active", sessionCount: "?" }, unreachable: true }),
			])
			const row = lineWith(panel, "gamma")
			expect(stripTerminalSequences(row)).toMatch(/gamma\s+\?\s+Active\s/)
			expect(row).toContain(testTheme.fg("accent", "Active"))
			expect(row).toContain(testTheme.fg("error", "?"))
			const text = textOf(panel)
			expect(text).not.toMatch(/unreachable/i)
			expect(text).not.toContain(UNREACHABLE_HINT)
		})

		it("explains a failed probe in the details view", () => {
			const { panel } = makePanel([
				node({ row: { id: "ws-x", name: "gamma", status: "active", sessionCount: "?" }, unreachable: true }),
			])
			press(panel, "i")
			const text = textOf(panel)
			expect(text).toMatch(/Status\s+Active/)
			expect(text).toMatch(/Running sessions\s+\?\s+Could not reach this workspace\./)
		})

		it("shows a plain session count for reachable workspaces", () => {
			const { panel } = makePanel([node()])
			const row = lineWith(panel, "alpha")
			expect(stripTerminalSequences(row)).toMatch(/alpha ›\s+2\s+Active\s/)
			expect(row).not.toContain(testTheme.fg("error", "2"))
		})

		it.each([
			["hibernated", "Hibernated"],
			["starting", "Starting"],
			["idle", "Idle"],
			["completed", "Completed"],
			["deleting", "Deleting"],
			["failed", "Failed"],
			["terminated", "Terminated"],
		] as const)("renders %s workspaces with the console word %s, dimmed and with no probe hint", (status, label) => {
			// → opens every workspace that is not blocked, so only the blocked ones lack the marker.
			const marker = ["deleting", "failed", "terminated"].includes(status) ? "" : " ›"
			const { panel } = makePanel([node(), node({ row: { id: "ws-x", name: "gamma", status, sessionCount: "?" } })])
			const row = lineWith(panel, "gamma")
			// kimchi did not ask this workspace, so the count cell stays empty.
			expect(stripTerminalSequences(row)).toMatch(new RegExp(`gamma${marker}\\s+${label}`))
			expect(stripTerminalSequences(row)).not.toContain("?")
			expect(row).toContain(testTheme.fg("dim", label))
			expect(row).not.toContain(testTheme.fg("error", "?"))
			press(panel, "j", "i")
			const details = textOf(panel)
			expect(details).toMatch(new RegExp(`Status\\s+${label}`))
			expect(details).toMatch(/Running sessions\s+-\s+│/)
			expect(details).not.toContain(UNREACHABLE_HINT)
		})

		it("renders active workspaces in the accent colour", () => {
			const { panel } = makePanel([
				node(),
				node({ row: { id: "ws-x", name: "gamma", status: "active", sessionCount: 0 } }),
			])
			expect(lineWith(panel, "gamma")).toContain(testTheme.fg("accent", "Active"))
		})

		it("shows no session count for a starting workspace in details", () => {
			const { panel } = makePanel([node({ row: { id: "ws-s", name: "delta", status: "starting", sessionCount: "?" } })])
			press(panel, "i")
			const text = textOf(panel)
			expect(text).toMatch(/Status\s+Starting/)
			expect(text).toMatch(/Running sessions\s+-\s+│/)
			expect(text).not.toContain("?")
		})

		it("shows the probed session count in details", () => {
			const { panel } = makePanel([node()])
			press(panel, "i")
			expect(textOf(panel)).toMatch(/Running sessions\s+2\s+│/)
		})

		it.each([
			"hibernated",
			"starting",
			"failed",
			"deleting",
			"terminated",
		] as const)("leaves the count cell of a %s workspace empty", (status) => {
			const { panel } = makePanel([node({ row: { id: "ws-x", name: "gamma", status, sessionCount: "?" } })])
			const header = stripTerminalSequences(lineWith(panel, "WORKSPACE"))
			const row = stripTerminalSequences(lineWith(panel, "gamma"))
			const at = header.indexOf("RUNNING SESSIONS")
			expect(row.slice(at, at + "RUNNING SESSIONS".length).trim()).toBe("")
		})

		it("shows resource values in the details view only, not in the table", () => {
			const { panel } = makePanel()
			const table = textOf(panel)
			expect(table).not.toContain("1.5 vCPU")
			expect(table).not.toMatch(/\bCPU\b|\bRAM\b|\bPVC\b/)
		})
	})

	describe("navigation", () => {
		it("moves across the create row and the workspaces with j/k and the arrows", () => {
			const { panel } = makePanel()
			expect(selectedLine(panel)).toContain("alpha")
			press(panel, "j")
			expect(selectedLine(panel)).toContain("beta")
			press(panel, "k")
			expect(selectedLine(panel)).toContain("alpha")
			press(panel, UP)
			expect(selectedLine(panel)).toContain(CREATE_ROW)
			press(panel, DOWN)
			expect(selectedLine(panel)).toContain("alpha")
		})

		it("clamps at top and bottom", () => {
			const { panel } = makePanel()
			for (let i = 0; i < 5; i++) press(panel, "k")
			expect(selectedLine(panel)).toContain(CREATE_ROW)
			for (let i = 0; i < 10; i++) press(panel, "j")
			expect(selectedLine(panel)).toContain("beta")
		})

		it("asks for a render after every key", () => {
			const { panel, tui } = makePanel()
			press(panel, "j")
			expect(tui.requestRender).toHaveBeenCalled()
		})
	})

	describe("workspace actions", () => {
		it("Enter on a workspace resolves action='open-terminal'", () => {
			const { panel, done } = makePanel()
			press(panel, ENTER)
			expect(done).toHaveBeenCalledWith({ action: "open-terminal", node: treeNodes[0] })
		})

		it("Enter on the create row resolves action='create-workspace'", () => {
			const { panel, done } = makePanel()
			press(panel, "k", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "create-workspace" })
		})

		it("Enter creates a workspace when the list is empty", () => {
			const { panel, done } = makePanel([])
			press(panel, ENTER)
			expect(done).toHaveBeenCalledWith({ action: "create-workspace" })
		})

		it("'d' on a workspace resolves action='delete-workspace'", () => {
			const { panel, done } = makePanel()
			press(panel, "d")
			expect(done).toHaveBeenCalledWith({ action: "delete-workspace", node: treeNodes[0] })
		})

		it("'r' on a workspace resolves action='rename-workspace'", () => {
			const { panel, done } = makePanel()
			press(panel, "r")
			expect(done).toHaveBeenCalledWith({ action: "rename-workspace", node: treeNodes[0] })
		})

		it("'n' on a workspace resolves action='new-session' for that workspace", () => {
			const { panel, done } = makePanel()
			press(panel, "j", "n")
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: treeNodes[1] })
		})

		it("'n', 'd', 'r' and 'i' are no-ops on the create row", () => {
			const { panel, done } = makePanel()
			press(panel, "k", "n", "d", "r", "i")
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain("WORKSPACE")
		})

		it("'n', 'd' and 'i' are no-ops when the list is empty", () => {
			const { panel, done } = makePanel([])
			press(panel, "n", "d", "i")
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain("(no workspaces)")
		})

		it("'c' resolves action='create-workspace' from any row", () => {
			const { panel, done } = makePanel()
			press(panel, "j", "c")
			expect(done).toHaveBeenCalledWith({ action: "create-workspace" })
		})

		it("'c' works when the list is empty", () => {
			const { panel, done } = makePanel([])
			press(panel, "c")
			expect(done).toHaveBeenCalledWith({ action: "create-workspace" })
		})

		it("'s' does nothing", () => {
			const { panel, done } = makePanel()
			press(panel, "s", "j", "s")
			expect(done).not.toHaveBeenCalled()
		})

		it("Esc / q / x resolve done with undefined", () => {
			for (const key of [ESC, "q", "x"]) {
				const { panel, done } = makePanel()
				press(panel, key)
				expect(done).toHaveBeenCalledWith(undefined)
			}
		})

		it("does not ask for a render after the panel is done", () => {
			const { panel, tui } = makePanel()
			press(panel, ENTER)
			expect(tui.requestRender).not.toHaveBeenCalled()
		})
	})

	describe("pickRemoteWorkspace", () => {
		function teleportCtx(): TeleportContext {
			return { credentials: { token: "t" }, cwd: "/w", mode: "tui", ui: createContext().ui }
		}

		// Global Ctrl+C, Shift+Tab and Ctrl+P listeners run before the overlay; the
		// claim makes them leave the keys to the panel.
		it("claims raw input while the panel is open and releases it after", async () => {
			const ctx = teleportCtx()
			let activeWhileOpen = false
			vi.mocked(ctx.ui.custom).mockImplementation(async () => {
				activeWhileOpen = isRawInputCaptureActive()
				return undefined
			})
			await pickRemoteWorkspace(ctx, treeNodes)
			expect(activeWhileOpen).toBe(true)
			expect(isRawInputCaptureActive()).toBe(false)
		})

		it("releases raw input when the panel fails", async () => {
			const ctx = teleportCtx()
			vi.mocked(ctx.ui.custom).mockRejectedValue(new Error("boom"))
			await expect(pickRemoteWorkspace(ctx, treeNodes)).rejects.toThrow("boom")
			expect(isRawInputCaptureActive()).toBe(false)
		})
	})

	describe("Ctrl+C acts like Esc", () => {
		it("closes the panel on the workspace level", () => {
			const { panel, done } = makePanel()
			press(panel, CTRL_C)
			expect(done).toHaveBeenCalledWith(undefined)
		})

		it("closes the details first", () => {
			const { panel, done } = makePanel()
			press(panel, "i", CTRL_C)
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toMatch(/WORKSPACE\s+RUNNING/)
		})

		it("goes back from the session level", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, CTRL_C)
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain("Remote workspaces")
		})

		it("clears the search and leaves it", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "b", "e", CTRL_C)
			expect(done).not.toHaveBeenCalled()
			const text = textOf(panel)
			expect(text).toContain(SEARCH_WORKSPACES)
			expect(text).toContain("alpha")
		})

		it("clears a kept query before it closes the panel", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "a", "l", RIGHT, LEFT, CTRL_C)
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain("beta")
			press(panel, CTRL_C)
			expect(done).toHaveBeenCalledWith(undefined)
		})
	})

	describe("→ into a workspace's sessions", () => {
		it("shows the session level with its title, columns, rows and hint", () => {
			const { panel } = makePanel()
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(text).toContain("Remote workspace: alpha")
			expect(text).not.toContain("Remote workspaces")
			expect(text).toMatch(/SESSION\s+FOLDER\s+STATUS\s+LAST ACTIVE/)
			expect(text).toMatch(/pty-abc12\s+-\s+Running\s+\S/)
			expect(text).toMatch(/pty-def34\s+-\s+Running\s+\S/)
			expect(text).toContain(SESSION_HINT_1)
			expect(text).toContain(SESSION_HINT_2)
			expect(text).not.toContain(CREATE_ROW)
			expect(selectedLine(panel)).toContain("pty-abc12")
		})

		it("pins the resume row first, above the sessions", () => {
			const { panel } = makePanel()
			press(panel, RIGHT)
			const lines = textOf(panel).split("\n")
			const resume = lines.findIndex((l) => l.includes(RESUME_ROW))
			const first = lines.findIndex((l) => l.includes("pty-abc12"))
			expect(resume).toBeGreaterThan(0)
			expect(resume).toBeLessThan(first)
		})

		it("pins the Start new session row above the resume row and the sessions", () => {
			const { panel } = makePanel()
			press(panel, RIGHT)
			const lines = textOf(panel).split("\n")
			const start = lines.findIndex((l) => l.includes(NEW_SESSION_ROW))
			const resume = lines.findIndex((l) => l.includes(RESUME_ROW))
			const first = lines.findIndex((l) => l.includes("pty-abc12"))
			expect(start).toBeGreaterThan(0)
			expect(start).toBe(resume - 1)
			expect(resume).toBeLessThan(first)
			// No other cells, like the create row.
			expect(lines[start]).toMatch(/^│\s+\+ Start new session\s+│$/)
			expect(lineWith(panel, NEW_SESSION_ROW)).toContain(testTheme.fg("accent", NEW_SESSION_ROW))
		})

		it("selects the Start new session row when the workspace has no sessions", () => {
			const { panel } = makePanel()
			press(panel, "j", RIGHT)
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
		})

		it("shows Running in the text colour for attached and detached sessions", () => {
			const { panel } = makePanel()
			press(panel, RIGHT)
			for (const name of ["pty-abc12", "pty-def34"]) {
				const line = lineWith(panel, name)
				expect(line).toContain(testTheme.fg("text", "Running"))
				expect(line).not.toContain(testTheme.fg("warning", "Running"))
				expect(stripTerminalSequences(line)).not.toMatch(/Active|Disconnected|attached/i)
			}
		})

		it.each([
			["with a client", true],
			["without a client", false],
		] as const)("shows Running for a session %s, not its attach state", (_label, clientConnected) => {
			const { panel } = makePanel([node({ sessions: [session({ sessionName: "s-1", clientConnected })] })])
			press(panel, RIGHT)
			expect(lineWith(panel, "s-1")).toContain(testTheme.fg("text", "Running"))
			expect(stripTerminalSequences(lineWith(panel, "s-1"))).not.toMatch(/connected/i)
		})

		it.each([ESC, LEFT, "q", "x"])("goes back to the workspace list with %j, keeping the workspace selected", (key) => {
			const { panel, done } = makePanel()
			press(panel, "j", RIGHT)
			expect(textOf(panel)).toContain("Remote workspace: beta")
			press(panel, key)
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain("Remote workspaces")
			expect(selectedLine(panel)).toContain("beta")
		})

		it("shows an empty text for a workspace without sessions", () => {
			const { panel } = makePanel()
			press(panel, "j", RIGHT)
			expect(textOf(panel)).toContain(NO_SESSIONS_NOTE)
			expect(textOf(panel)).toContain(RESUME_ROW)
		})

		it("opens a workspace without tmux like any other, with no note about tmux", () => {
			const { panel } = makePanel([
				node({ row: { id: "ws-p", name: "plain", status: "active", sessionCount: "-" }, keeper: "plain" }),
			])
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(text).toContain("Remote workspace: plain")
			expect(text).toContain(RESUME_ROW)
			expect(text).toContain(NO_SESSIONS_NOTE)
			expect(text).not.toContain("tmux")
		})

		it("opens a hibernated workspace with only the pinned rows and says why", () => {
			const { panel, done } = makePanel([
				node({ row: { id: "ws-h", name: "gamma", status: "hibernated", sessionCount: "?" } }),
			])
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(text).toContain("Remote workspace: gamma")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			expect(text.indexOf(NEW_SESSION_ROW)).toBeLessThan(text.indexOf(RESUME_ROW))
			expect(lineWith(panel, HIBERNATED_NOTE)).toContain(testTheme.fg("dim", `  ${HIBERNATED_NOTE}`))
			expect(done).not.toHaveBeenCalled()
		})

		it("opens a starting workspace with only the pinned rows and says why", () => {
			const { panel, done } = makePanel([
				node({ row: { id: "ws-s", name: "gamma", status: "starting", sessionCount: "?" } }),
			])
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(text).toContain("Remote workspace: gamma")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			expect(text.indexOf(NEW_SESSION_ROW)).toBeLessThan(text.indexOf(RESUME_ROW))
			expect(lineWith(panel, STARTING_NOTE)).toContain(testTheme.fg("dim", `  ${STARTING_NOTE}`))
			expect(text).not.toContain(NO_SESSIONS_NOTE)
			expect(done).not.toHaveBeenCalled()
		})

		it("Enter on a starting workspace's resume row resolves resume-chat", () => {
			const starting = node({ row: { id: "ws-s", name: "gamma", status: "starting", sessionCount: "?" } })
			const { panel, done } = makePanel([starting])
			press(panel, RIGHT, "j", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "resume-chat", node: starting })
		})

		it("does nothing on the create row", () => {
			const { panel } = makePanel()
			press(panel, "k", RIGHT)
			expect(textOf(panel)).toContain("Remote workspaces")
			expect(selectedLine(panel)).toContain(CREATE_ROW)
		})

		it("opens an idle workspace's sessions", () => {
			const { panel } = makePanel()
			press(panel, "j", RIGHT)
			expect(textOf(panel)).toContain("Remote workspace: beta")
		})

		it.each([
			["failed", ARROW_MESSAGE.failed],
			["terminated", ARROW_MESSAGE.failed],
			["deleting", ARROW_MESSAGE.deleting],
		] as const)("explains how to open a %s workspace and stays on the list", (status, message) => {
			const { panel, done } = makePanel([node({ row: { id: "ws-x", name: "gamma", status, sessionCount: "?" } })])
			press(panel, RIGHT)
			const text = textOf(panel).replace(/\s*│\s*│?\s*/g, " ")
			expect(text).toContain(message)
			expect(textOf(panel)).toContain("Remote workspaces")
			expect(done).not.toHaveBeenCalled()
		})

		it("explains an unreachable workspace", () => {
			const { panel } = makePanel([
				node({ row: { id: "ws-x", name: "gamma", status: "active", sessionCount: "?" }, unreachable: true }),
			])
			press(panel, RIGHT)
			expect(textOf(panel)).toContain(ARROW_MESSAGE.unreachable)
			expect(textOf(panel)).toContain("Remote workspaces")
		})

		it("uses the exact copy for each message", () => {
			expect(ARROW_MESSAGE).toEqual({
				failed: "This workspace failed. Delete it, or open the console for details.",
				deleting: "This workspace is being deleted.",
				unreachable: "Could not reach this workspace. Press Enter to wake it and open a shell.",
			})
		})

		it("clears the message on the next key", () => {
			const { panel } = makePanel([
				node(),
				node({ row: { id: "ws-x", name: "gamma", status: "deleting", sessionCount: "?" } }),
			])
			press(panel, "j", RIGHT)
			expect(textOf(panel)).toContain(ARROW_MESSAGE.deleting)
			press(panel, "k")
			expect(textOf(panel)).not.toContain(ARROW_MESSAGE.deleting)
		})

		it("runs Enter and n on a starting workspace from the list", () => {
			const starting = node({ row: { id: "ws-x", name: "gamma", status: "starting", sessionCount: "?" } })
			const first = makePanel([starting])
			press(first.panel, ENTER)
			expect(first.done).toHaveBeenCalledWith({ action: "open-terminal", node: starting })
			const second = makePanel([starting])
			press(second.panel, "n")
			expect(second.done).toHaveBeenCalledWith({ action: "new-session", node: starting })
		})

		it("runs Enter and n on a hibernated workspace from the list", () => {
			const hibernated = node({ row: { id: "ws-x", name: "gamma", status: "hibernated", sessionCount: "?" } })
			const first = makePanel([hibernated])
			press(first.panel, ENTER)
			expect(first.done).toHaveBeenCalledWith({ action: "open-terminal", node: hibernated })
			const second = makePanel([hibernated])
			press(second.panel, "n")
			expect(second.done).toHaveBeenCalledWith({ action: "new-session", node: hibernated })
		})

		it.each([
			["failed", ARROW_MESSAGE.failed],
			["terminated", ARROW_MESSAGE.failed],
			["deleting", ARROW_MESSAGE.deleting],
		] as const)("Enter and n on a %s workspace explain why and wake nothing", (status, message) => {
			for (const key of [ENTER, "n"]) {
				const { panel, done } = makePanel([node({ row: { id: "ws-x", name: "gamma", status, sessionCount: "?" } })])
				press(panel, key)
				expect(textOf(panel).replace(/\s*│\s*│?\s*/g, " ")).toContain(message)
				expect(done).not.toHaveBeenCalled()
			}
		})

		it("still deletes a failed workspace with d", () => {
			const failed = node({ row: { id: "ws-x", name: "gamma", status: "failed", sessionCount: "?" } })
			const { panel, done } = makePanel([failed])
			press(panel, "d")
			expect(done).toHaveBeenCalledWith({ action: "delete-workspace", node: failed })
		})

		it("never shows the word archived or offers a restore", () => {
			const { panel } = makePanel([node({ row: { id: "ws-x", name: "gamma", status: "failed", sessionCount: "?" } })])
			press(panel, RIGHT)
			const text = textOf(panel).toLowerCase()
			expect(text).not.toContain("archived")
			expect(text).not.toContain("restore")
			expect(Object.keys(ARROW_MESSAGE)).not.toContain("archived")
		})

		it("wraps a long message at a narrow width and keeps the height", () => {
			const { panel } = makePanel([node({ row: { id: "ws-x", name: "gamma", status: "failed", sessionCount: "?" } })], {
				termRows: 30,
			})
			const before = panel.render(40)
			press(panel, RIGHT)
			const after = panel.render(40)
			expect(after.length).toBe(before.length)
			expect(after.map(stripTerminalSequences).join(" ")).toContain("This workspace failed.")
			for (const line of after) expect(visibleWidth(line)).toBeLessThanOrEqual(40)
		})
	})

	describe("session level actions", () => {
		it("Enter resolves action='open-session' for the selected session", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "j", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "open-session", node: treeNodes[0]?.sessions[1] })
		})

		it("'n' resolves action='new-session' for the workspace", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "j", "n")
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: treeNodes[0] })
		})

		it("'n' works in a workspace without sessions", () => {
			const { panel, done } = makePanel()
			press(panel, "j", RIGHT, "n")
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: treeNodes[1] })
		})

		it("'d' resolves action='stop-session'", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "d")
			expect(done).toHaveBeenCalledWith({ action: "stop-session", node: treeNodes[0]?.sessions[0] })
		})

		it("Enter on the resume row resolves action='resume-chat' for the workspace", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "k", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "resume-chat", node: treeNodes[0] })
		})

		it("'d' and 'i' do nothing on the resume row", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "k", "d", "i")
			expect(done).not.toHaveBeenCalled()
			expect(selectedLine(panel)).toContain(RESUME_ROW)
			expect(textOf(panel)).not.toContain("Type")
		})

		it("'r' and 'c' do nothing on the session level", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "r", "c")
			expect(done).not.toHaveBeenCalled()
		})

		it("'d' and 'i' are no-ops without sessions, and Enter resumes a saved chat", () => {
			const { panel, done } = makePanel()
			press(panel, "j", RIGHT, "d", "i")
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain(NO_SESSIONS_NOTE)
			press(panel, "j", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "resume-chat", node: treeNodes[1] })
		})

		it("Enter on the Start new session row resolves action='new-session' for the workspace", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "k", "k", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: treeNodes[0] })
		})

		it("Enter starts a session in a workspace without sessions", () => {
			const { panel, done } = makePanel()
			press(panel, "j", RIGHT, ENTER)
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: treeNodes[1] })
		})

		it("'d' and 'i' do nothing on the Start new session row", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "k", "k", "d", "i")
			expect(done).not.toHaveBeenCalled()
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			expect(textOf(panel)).not.toContain("Type")
		})

		it("Enter and 'd' are no-ops on a session without a name", () => {
			const { panel, done } = makePanel([node({ sessions: [session({ sessionName: "" })] })])
			press(panel, RIGHT, ENTER, "d")
			expect(done).not.toHaveBeenCalled()
		})

		it("moves and clamps between the pinned rows and the sessions", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "k")
			expect(selectedLine(panel)).toContain(RESUME_ROW)
			press(panel, "k")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			press(panel, "k")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			press(panel, "j")
			expect(selectedLine(panel)).toContain(RESUME_ROW)
			press(panel, "j")
			expect(selectedLine(panel)).toContain("pty-abc12")
			press(panel, "j", "j", "j")
			expect(selectedLine(panel)).toContain("pty-def34")
		})
	})

	describe("workspace name", () => {
		const named = (name: string, displayName?: string) =>
			node({
				row: { id: "8c2f9a1e-77aa-4bbb-9ccc-000000000001", name, displayName, status: "active", sessionCount: 2 },
			})

		it("lists the name as the user typed it, not the SSH alias", () => {
			const { panel } = makePanel([named("QA Test_1", "qa-test-1")])
			expect(selectedLine(panel)).toContain("QA Test_1 ›")
			expect(textOf(panel)).not.toContain("qa-test-1")
		})

		it("falls back to the alias when the name is empty", () => {
			const { panel } = makePanel([named("  ", "qa-test-1")])
			expect(selectedLine(panel)).toContain("qa-test-1")
		})

		it("shows the full SSH alias of an unnamed workspace, and search finds it", () => {
			const row = { id: "ws-1", name: "", displayName: "qa-fix-1", sshAlias: "kimchi-qa-fix-1", sessionCount: 0 }
			const { panel } = makePanel([node({ row: { ...row, status: "active" } })])
			expect(selectedLine(panel)).toContain("kimchi-qa-fix-1 ›")
			press(panel, "/", ..."kimchi-qa")
			expect(textOf(panel)).toContain("kimchi-qa-fix-1 ›")
		})

		it("does not match the kimchi- prefix of a named workspace", () => {
			const row = { id: "ws-1", name: "docs", displayName: "docs", sshAlias: "kimchi-docs", sessionCount: 0 }
			const { panel } = makePanel([node({ row: { ...row, status: "active" } })])
			press(panel, "/", ..."kimchi")
			expect(textOf(panel)).toContain("No workspaces match.")
		})

		describe("search by the SSH alias of a named workspace", () => {
			const alias = `${SSH_HOST_PREFIX}payments-api`
			const payments = () =>
				node({
					row: {
						id: "ws-1",
						name: "Payments",
						displayName: "payments-api",
						sshAlias: alias,
						status: "active",
						sessionCount: 0,
					},
				})

			it("finds it by the full alias", () => {
				const { panel } = makePanel([payments()])
				press(panel, "/", ...alias)
				expect(textOf(panel)).toContain("Payments ›")
			})

			it("finds it by a partial alias past the prefix", () => {
				const { panel } = makePanel([payments()])
				press(panel, "/", ...`${SSH_HOST_PREFIX}pay`)
				expect(textOf(panel)).toContain("Payments ›")
			})

			it("does not match the prefix alone", () => {
				const { panel } = makePanel([payments()])
				press(panel, "/", ...SSH_HOST_PREFIX)
				expect(textOf(panel)).toContain("No workspaces match.")
			})
		})

		it("falls back to the ID prefix when the name and the alias are empty", () => {
			const { panel } = makePanel([named("")])
			expect(selectedLine(panel)).toContain("8c2f9a1e")
		})

		it("uses the name in the session-level title and the details heading", () => {
			const { panel } = makePanel([named("QA Test_1", "qa-test-1")])
			press(panel, RIGHT)
			expect(textOf(panel)).toContain("Remote workspace: QA Test_1")
			press(panel, LEFT, "i")
			expect(textOf(panel)).toContain("workspace: QA Test_1")
		})

		for (const width of [40, 24]) {
			it(`cuts a long name with spaces at width ${width}, keeps '›' and the frame`, () => {
				const { panel } = makePanel([named("My very long workspace name with spaces", "my-very-long")])
				const lines = panel.render(width)
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				const row = selectedLine(panel, width) ?? ""
				expect(row).toContain("My")
				expect(row).toContain("…")
				expect(row).toContain("›")
				expect(row.trimEnd().endsWith("│")).toBe(true)
			})
		}
	})

	describe("details view", () => {
		it("shows the SSH alias that /ssh-config writes, right after Host", () => {
			const { panel } = makePanel([
				node({
					row: { id: "ws-1", name: "QA Test_1", sshAlias: "kimchi-qa-test-1", status: "active", sessionCount: 0 },
				}),
			])
			press(panel, "i")
			const lines = textOf(panel).split("\n")
			const host = lines.findIndex((l) => /Host\s+host\.example/.test(l))
			expect(host).toBeGreaterThan(-1)
			expect(lines[host + 1]).toMatch(/SSH alias\s+kimchi-qa-test-1/)
		})

		it("shows '-' as the SSH alias when the workspace has no host", () => {
			const { panel } = makePanel([
				node({ row: { id: "ws-1", name: "alpha", host: undefined, status: "starting", sessionCount: "?" } }),
			])
			press(panel, "i")
			expect(textOf(panel)).toMatch(/SSH alias\s+-/)
		})

		it("'i' shows workspace details including host, id and status", () => {
			const { panel } = makePanel()
			press(panel, "i")
			const text = textOf(panel)
			expect(text).toContain("workspace: alpha")
			expect(text).toContain("Host")
			expect(text).toContain("host.example")
			expect(text).toContain("ws-aaaaaaaa-1")
			expect(text).toMatch(/Status\s+Active/)
			expect(text).not.toContain("WORKSPACE  ")
		})

		it("'i' shows the workspace's resource requests", () => {
			const { panel } = makePanel()
			press(panel, "i")
			const text = textOf(panel)
			expect(text).toMatch(/CPU\s+1\.5 vCPU/)
			expect(text).toMatch(/RAM\s+6Gi/)
			expect(text).toMatch(/PVC\s+20Gi/)
		})

		it("'i' shows '-' for resource fields the server omitted", () => {
			const { panel } = makePanel([
				node({
					row: {
						id: "ws-x",
						name: "gamma",
						status: "active",
						sessionCount: 0,
						cpuMillicores: undefined,
						ramBytes: undefined,
						pvcSizeBytes: undefined,
					},
				}),
			])
			press(panel, "i")
			const text = textOf(panel)
			expect(text).toMatch(/CPU\s+-/)
			expect(text).toMatch(/RAM\s+-/)
			expect(text).toMatch(/PVC\s+-/)
		})

		it("'i' on a session shows session details including the workspace host", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "i")
			const text = textOf(panel)
			expect(text).toContain("session: pty-abc12")
			expect(text).toContain("Workspace Host")
			expect(text).toContain("host.example")
			expect(text).toMatch(/Client connected\s+yes/)
		})

		it("'i' on a session shows its folder, or '-' without one", () => {
			const withCwd = makePanel([node({ sessions: [session({ cwd: "/home/sandbox/shop" })] })])
			press(withCwd.panel, RIGHT, "i")
			expect(textOf(withCwd.panel)).toMatch(/Folder\s+\/home\/sandbox\/shop/)
			const without = makePanel([node({ sessions: [session()] })])
			press(without.panel, RIGHT, "i")
			expect(textOf(without.panel)).toMatch(/Folder\s+-/)
		})

		it("'i' toggles back to the table", () => {
			const { panel } = makePanel()
			press(panel, "i", "i")
			const text = textOf(panel)
			expect(text).toMatch(/WORKSPACE\s+RUNNING/)
			expect(text).not.toContain("Host")
		})

		it("Esc, q and x close details instead of the panel or the level", () => {
			for (const key of [ESC, "q", "x"]) {
				const { panel, done } = makePanel()
				press(panel, RIGHT, "i", key)
				expect(done).not.toHaveBeenCalled()
				const text = textOf(panel)
				expect(text).toContain("Remote workspace: alpha")
				expect(text).toMatch(/SESSION\s+FOLDER\s+STATUS/)
			}
		})

		it("navigation, action and search keys are inert while details are open", () => {
			const { panel, done } = makePanel()
			press(panel, "i", "j", ENTER, "d", "r", "n", "c", RIGHT, "/")
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain("workspace: alpha")
			press(panel, ESC)
			expect(textOf(panel)).toContain(SEARCH_WORKSPACES)
			expect(selectedLine(panel)).toContain("alpha")
		})

		it("hides the search line in workspace details and keeps the height", () => {
			const { panel } = makePanel()
			const baseline = panel.render(120).length
			press(panel, "i")
			expect(textOf(panel)).not.toContain(SEARCH_WORKSPACES)
			expect(panel.render(120).length).toBe(baseline)
		})

		it("hides the search line in session details", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "i")
			expect(textOf(panel)).toContain("session: pty-abc12")
			expect(textOf(panel)).not.toContain(SEARCH_SESSIONS)
		})

		it("hides a kept query in details and shows it again after", () => {
			const { panel } = makePanel()
			press(panel, "/", "a", "l", RIGHT, LEFT, "i")
			expect(textOf(panel)).not.toContain("/ al")
			press(panel, "i")
			expect(textOf(panel)).toContain("/ al")
		})

		it("emits the same line count with details open as with the table", () => {
			const { panel } = makePanel(treeNodes, { termRows: 20 })
			const baseline = panel.render(120).length
			press(panel, "i")
			expect(panel.render(120).length).toBe(baseline)
		})

		describe("session details at a small height", () => {
			const titled = [node({ sessions: [session({ title: "Fix the build", cwd: "/home/sandbox/shop" })] })]
			/** The lines between the header divider and the line under the body. */
			const body = (panel: RemoteWorkspacePanel, width: number) => {
				const lines = panel.render(width).map(stripTerminalSequences)
				const dividers = lines.flatMap((l, i) => (l.startsWith("├") ? [i] : []))
				return lines.slice((dividers[1] ?? 0) + 1)
			}

			it("shows every field, Last activity too, in an 80x24 terminal", () => {
				const { panel } = makePanel(titled, { termRows: 24, termCols: 80 })
				press(panel, RIGHT, "j", "i")
				const text = textOf(panel, 64)
				expect(text).toContain("session: pty-abc12")
				expect(text).toMatch(/Title\s+Fix the build/)
				expect(text).toMatch(/Last activity\s+\S+ ago \(2026-05-17 11:59:00 UTC\)/)
				expect(text).not.toMatch(/│\s+…\s+│/)
			})

			it("ends with a dim … when the fields still do not fit", () => {
				const { panel } = makePanel(titled, { termRows: 14, termCols: 80 })
				press(panel, RIGHT, "j", "i")
				const text = textOf(panel, 64)
				expect(text).toContain("Type")
				expect(text).not.toContain("Last activity")
				const cut = panel.render(64).find((l) => /│\s+…\s+│/.test(stripTerminalSequences(l)))
				expect(cut).toContain(testTheme.fg("dim", "  …"))
				// The … is the last line of the body: the message line comes next.
				const lines = body(panel, 64)
				const at = lines.findIndex((l) => /│\s+…\s+│/.test(l))
				expect(lines[at - 1]).toMatch(/\S+\s+\S+/)
				expect(lines[at - 1]).not.toMatch(/│\s+│/)
			})

			for (const termRows of [14, 24]) {
				it(`keeps the height of the list in a ${termRows}-row terminal`, () => {
					const { panel } = makePanel(titled, { termRows, termCols: 80 })
					press(panel, RIGHT, "j")
					const baseline = panel.render(64).length
					press(panel, "i")
					expect(panel.render(64).length).toBe(baseline)
				})
			}
		})
	})

	describe("search line", () => {
		const searchLine = (panel: RemoteWorkspacePanel) => panel.render(120)[1] ?? ""

		it("reads '/ Search workspaces…' in the text colour on the workspace level", () => {
			const { panel } = makePanel()
			expect(SEARCH_WORKSPACES).toBe("/ Search workspaces…")
			expect(searchLine(panel)).toContain(testTheme.fg("text", SEARCH_WORKSPACES))
		})

		it("reads '/ Search sessions…' in the text colour on the session level", () => {
			const { panel } = makePanel()
			press(panel, RIGHT)
			expect(SEARCH_SESSIONS).toBe("/ Search sessions…")
			expect(searchLine(panel)).toContain(testTheme.fg("text", SEARCH_SESSIONS))
			expect(textOf(panel)).not.toContain(SEARCH_WORKSPACES)
		})

		it("shows a kept query in the text colour", () => {
			const { panel } = makePanel()
			press(panel, "/", "a", "l", RIGHT, LEFT)
			expect(searchLine(panel)).toContain(testTheme.fg("text", "/ al"))
		})

		it("shows the cursor while focused", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "p")
			expect(stripTerminalSequences(searchLine(panel))).toContain("/ p█")
			expect(textOf(panel)).not.toContain(SEARCH_SESSIONS)
		})

		it.each([
			["empty", []],
			["focused", ["/", "a"]],
			["kept", ["/", "a", "l", RIGHT, LEFT]],
			["in details", ["i"]],
			["on the session level", [RIGHT]],
		])("puts a divider right under the search line when %s", (_label, keys) => {
			const { panel } = makePanel()
			press(panel, ...keys)
			const lines = panel.render(60).map(stripTerminalSequences)
			expect(lines[2]).toBe(`├${"─".repeat(58)}┤`)
			expect(lines[3]).toMatch(/WORKSPACE|SESSION|workspace:/)
		})
	})

	describe("search", () => {
		it("'/' focuses the search line", () => {
			const { panel } = makePanel()
			press(panel, "/")
			const text = textOf(panel)
			expect(text).toContain("/ █")
			expect(text).toContain(SEARCH_HINT)
			expect(text).not.toContain(SEARCH_WORKSPACES)
		})

		it("filters workspaces by name, case-insensitive, and keeps the create row", () => {
			const { panel } = makePanel()
			press(panel, "/", "A", "L", "P")
			const text = textOf(panel)
			expect(text).toContain("/ ALP█")
			expect(text).toContain("alpha")
			expect(text).not.toContain("beta")
			expect(text).toContain(CREATE_ROW)
			expect(selectedLine(panel)).toContain("alpha")
		})

		it("matches the disambiguated display name too", () => {
			const { panel } = makePanel([
				node({ row: { id: "ws-1", name: "dup", displayName: "dup-ws1", status: "active", sessionCount: 0 } }),
				node({ row: { id: "ws-2", name: "dup", displayName: "dup-ws2", status: "active", sessionCount: 0 } }),
			])
			press(panel, "/", "w", "s", "2")
			const rows = textOf(panel)
				.split("\n")
				.filter((l) => l.includes("dup"))
			expect(rows).toHaveLength(1)
		})

		it("finds a workspace by its SSH alias and shows its name", () => {
			const { panel, done } = makePanel([
				node({ row: { id: "ws-1", name: "dup", displayName: "dup-ws1", status: "active", sessionCount: 0 } }),
				node({ row: { id: "ws-2", name: "dup", displayName: "dup-ws2", status: "active", sessionCount: 0 } }),
			])
			press(panel, "/", "w", "s", "2", ENTER)
			expect(done).toHaveBeenCalledWith({
				action: "open-terminal",
				node: expect.objectContaining({ row: expect.objectContaining({ id: "ws-2" }) }),
			})
		})

		it("says when nothing matches and selects the create row", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "z", "z", "z")
			const text = textOf(panel)
			expect(text).toContain("No workspaces match.")
			expect(text).toContain(CREATE_ROW)
			press(panel, ENTER)
			expect(done).toHaveBeenCalledWith({ action: "create-workspace" })
		})

		it("treats letters as text while focused", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "c", "n", "d", "r", "q", "x", "i", "j", "k", "s", "/")
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain("/ cndrqxijks/█")
		})

		it("moves inside the results with the arrow keys", () => {
			const { panel } = makePanel([
				node({ row: { id: "ws-1", name: "api-one", status: "active", sessionCount: 0 } }),
				node({ row: { id: "ws-2", name: "web", status: "active", sessionCount: 0 } }),
				node({ row: { id: "ws-3", name: "api-two", status: "active", sessionCount: 0 } }),
			])
			press(panel, "/", "a", "p", "i", DOWN)
			expect(selectedLine(panel)).toContain("api-two")
			press(panel, DOWN)
			expect(selectedLine(panel)).toContain("api-two")
			press(panel, UP, UP)
			expect(selectedLine(panel)).toContain(CREATE_ROW)
		})

		it("Enter acts on the selected match and leaves search", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "b", "e", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "open-terminal", node: treeNodes[1] })
		})

		it("Esc clears the query and leaves search; the next Esc closes", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "b", "e", ESC)
			const text = textOf(panel)
			expect(text).toContain(SEARCH_WORKSPACES)
			expect(text).toContain("alpha")
			expect(text).toContain("beta")
			expect(selectedLine(panel)).toContain("beta")
			expect(done).not.toHaveBeenCalled()
			press(panel, ESC)
			expect(done).toHaveBeenCalledWith(undefined)
		})

		it("Backspace edits the query", () => {
			const { panel } = makePanel()
			press(panel, "/", "z", "a", BACKSPACE, BACKSPACE)
			const text = textOf(panel)
			expect(text).toContain("/ █")
			expect(text).toContain("alpha")
			expect(text).toContain("beta")
			press(panel, BACKSPACE)
			expect(textOf(panel)).toContain("/ █")
		})

		it("accepts pasted text", () => {
			const { panel } = makePanel()
			press(panel, "/", "\x1b[200~bet\x1b[201~")
			expect(textOf(panel)).toContain("/ bet█")
			expect(textOf(panel)).not.toContain("alpha")
		})

		it("ignores other control keys while focused", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "\t", "\x01")
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).toContain("/ █")
		})

		it("→ opens the selected match's sessions and keeps the query for the way back", () => {
			const { panel } = makePanel()
			press(panel, "/", "a", "l", RIGHT)
			expect(textOf(panel)).toContain("Remote workspace: alpha")
			expect(textOf(panel)).toContain(SEARCH_SESSIONS)
			press(panel, LEFT)
			const text = textOf(panel)
			expect(text).toContain("/ al")
			expect(text).not.toContain("/ al█")
			expect(text).not.toContain("beta")
			expect(selectedLine(panel)).toContain("alpha")
			expect(text).toContain(WORKSPACE_HINT_1)
		})

		it("Esc clears a kept query before it closes the panel", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "a", "l", RIGHT, LEFT, ESC)
			expect(done).not.toHaveBeenCalled()
			const text = textOf(panel)
			expect(text).toContain(SEARCH_WORKSPACES)
			expect(text).toContain("beta")
			expect(selectedLine(panel)).toContain("alpha")
			press(panel, ESC)
			expect(done).toHaveBeenCalledWith(undefined)
		})

		it("q and x still close the panel while a query is kept", () => {
			for (const key of ["q", "x"]) {
				const { panel, done } = makePanel()
				press(panel, "/", "a", "l", RIGHT, LEFT, key)
				expect(done).toHaveBeenCalledWith(undefined)
			}
		})

		it("→ on a deleting match shows the message and leaves search", () => {
			const { panel } = makePanel([node({ row: { id: "ws-x", name: "gamma", status: "deleting", sessionCount: "?" } })])
			press(panel, "/", "g", RIGHT)
			expect(textOf(panel)).toContain(ARROW_MESSAGE.deleting)
			expect(textOf(panel)).toContain(BLOCKED_HINT_1)
			expect(textOf(panel)).not.toContain(SEARCH_HINT)
		})

		it("filters sessions by name on the session level", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "D", "E", "F")
			const text = textOf(panel)
			expect(text).toContain("pty-def34")
			expect(text).not.toContain("pty-abc12")
			expect(selectedLine(panel)).toContain("pty-def34")
		})

		it("says when no session matches, keeps the pinned rows and selects the first", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "z")
			const text = textOf(panel)
			expect(text).toContain("No sessions match.")
			expect(text).toContain(NEW_SESSION_ROW)
			expect(text).toContain(RESUME_ROW)
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
		})

		it("never filters out the pinned rows", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "d", "e", "f")
			const text = textOf(panel)
			expect(text).toContain(NEW_SESSION_ROW)
			expect(text).toContain(RESUME_ROW)
			expect(text).not.toContain("pty-abc12")
		})

		it("Esc after no session match selects the first session", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "z", ESC)
			expect(selectedLine(panel)).toContain("pty-abc12")
		})

		it("Enter on the Start new session row in search starts a session", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "/", "z", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: treeNodes[0] })
		})

		it("Esc keeps the Start new session row when the user moved onto it", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "d", UP, UP, ESC)
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			expect(textOf(panel)).toContain("pty-abc12")
		})

		it("Enter on the resume row in search resumes a saved chat", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "/", "d", UP, ENTER)
			expect(done).toHaveBeenCalledWith({ action: "resume-chat", node: treeNodes[0] })
		})

		it("Esc keeps the resume row when the user moved onto it", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "d", UP, ESC)
			expect(selectedLine(panel)).toContain(RESUME_ROW)
			expect(textOf(panel)).toContain("pty-abc12")
		})

		it("Enter on a session match opens it", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "/", "d", "e", "f", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "open-session", node: treeNodes[0]?.sessions[1] })
		})

		it("Esc on the session level clears the session search, then goes back", () => {
			const { panel, done } = makePanel()
			press(panel, RIGHT, "/", "d", "e", "f", ESC)
			expect(textOf(panel)).toContain("pty-abc12")
			expect(textOf(panel)).toContain("Remote workspace: alpha")
			press(panel, ESC)
			expect(textOf(panel)).toContain("Remote workspaces")
			expect(done).not.toHaveBeenCalled()
		})

		it("← in session search goes back to the workspaces", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "d", LEFT)
			expect(textOf(panel)).toContain("Remote workspaces")
			expect(selectedLine(panel)).toContain("alpha")
		})

		it("the workspace search hint shows → and not ←", () => {
			const { panel } = makePanel()
			press(panel, "/")
			const text = textOf(panel)
			expect(text).toContain(SEARCH_HINT)
			expect(text).not.toContain("←: back")
		})

		it("the session search hint shows ← and not →", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/")
			const text = textOf(panel)
			expect(text).toContain(SESSION_SEARCH_HINT)
			expect(text).not.toContain("→: open")
		})

		it("Ctrl+U clears the query and keeps search focused", () => {
			const { panel, done } = makePanel()
			press(panel, "/", "b", "e", CTRL_U)
			const text = textOf(panel)
			expect(text).toContain("/ █")
			expect(text).toContain("alpha")
			expect(text).toContain("beta")
			expect(text).toContain(SEARCH_HINT)
			expect(done).not.toHaveBeenCalled()
		})

		it("Ctrl+U keeps the selected workspace", () => {
			const { panel } = makePanel()
			press(panel, "/", "b", "e", CTRL_U)
			expect(selectedLine(panel)).toContain("beta")
		})

		it("Ctrl+U on an empty query changes nothing", () => {
			const { panel, done } = makePanel()
			press(panel, "/", DOWN, CTRL_U)
			expect(textOf(panel)).toContain("/ █")
			expect(selectedLine(panel)).toContain("beta")
			expect(done).not.toHaveBeenCalled()
		})

		it("Ctrl+U clears the session query and keeps the selected session", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "d", "e", "f", CTRL_U)
			const text = textOf(panel)
			expect(text).toContain("/ █")
			expect(text).toContain("pty-abc12")
			expect(selectedLine(panel)).toContain("pty-def34")
		})

		it("Esc after no match selects the first workspace", () => {
			const { panel } = makePanel()
			press(panel, "/", "z", "z", ESC)
			expect(selectedLine(panel)).toContain("alpha")
		})

		it("Esc keeps the create row when the user moved onto it", () => {
			const { panel } = makePanel()
			press(panel, "/", "b", "e", UP, ESC)
			expect(selectedLine(panel)).toContain(CREATE_ROW)
		})

		it("Esc keeps a selected workspace that is not the first row", () => {
			const { panel } = makePanel([
				node({ row: { id: "ws-1", name: "api-one", status: "active", sessionCount: 0 } }),
				node({ row: { id: "ws-2", name: "web", status: "active", sessionCount: 0 } }),
				node({ row: { id: "ws-3", name: "api-two", status: "active", sessionCount: 0 } }),
			])
			press(panel, "/", "a", "p", "i", DOWN, ESC)
			expect(textOf(panel)).toContain("web")
			expect(selectedLine(panel)).toContain("api-two")
		})

		it("Esc on a kept query keeps the selected workspace", () => {
			const { panel } = makePanel([
				node({ row: { id: "ws-1", name: "api-one", status: "active", sessionCount: 0 } }),
				node({
					row: { id: "ws-2", name: "web", status: "active", sessionCount: 1 },
					sessions: [session({ workspaceId: "ws-2", sessionName: "s1" })],
				}),
			])
			press(panel, "/", "w", RIGHT, LEFT, ESC)
			expect(textOf(panel)).toContain("api-one")
			expect(selectedLine(panel)).toContain("web")
		})

		it("Esc on the session level keeps the selected session", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "d", "e", "f", ESC)
			expect(textOf(panel)).toContain("pty-abc12")
			expect(selectedLine(panel)).toContain("pty-def34")
		})

		it("starts each session level with an empty search", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "/", "d", "e", "f", LEFT, RIGHT)
			const text = textOf(panel)
			expect(text).toContain(SEARCH_SESSIONS)
			expect(text).toContain("pty-abc12")
		})
	})

	describe("quota in the workspace details", () => {
		const quota: QuotaUsage = {
			userUsage: {
				currentSandboxes: 3,
				maxSandboxes: 10,
				currentCpuMillicores: 4500,
				maxCpuMillicores: 16000,
				currentRamBytes: 6442450944,
				maxRamBytes: 17179869184,
				currentPvcSizeBytes: 21474836480,
				maxPvcSizeBytes: 128849018880,
			},
			orgUsage: {
				currentSandboxes: 7,
				maxSandboxes: 10,
				currentCpuMillicores: 9000,
				maxCpuMillicores: 16000,
				currentRamBytes: 6442450944,
				maxRamBytes: 17179869184,
				currentPvcSizeBytes: 32212254720,
				maxPvcSizeBytes: 429496729600,
			},
		}

		const summaryLine = (panel: RemoteWorkspacePanel): string | undefined =>
			panel
				.render(120)
				.map(stripTerminalSequences)
				.find((l) => l.includes("you:"))

		const orgLine = (panel: RemoteWorkspacePanel): string | undefined =>
			panel
				.render(120)
				.map(stripTerminalSequences)
				.find((l) => l.includes("org:"))

		// The selection starts on the first workspace, so `i` opens its details.
		const details = (panel: RemoteWorkspacePanel): RemoteWorkspacePanel => {
			press(panel, "i")
			return panel
		}

		it("does not show the quota in the workspace list", () => {
			const { panel } = makePanel(treeNodes, { quota })
			expect(summaryLine(panel)).toBeUndefined()
			expect(orgLine(panel)).toBeUndefined()
		})

		it("renders the usage-vs-quota summary as two lines: user first, org below", () => {
			const { panel } = makePanel(treeNodes, { quota })
			details(panel)
			const line = summaryLine(panel)
			expect(line).toContain("you: 4500m/16000m CPU · 6Gi/16Gi RAM · 20Gi/120Gi PVC · 3/10 workspaces")
			expect(line).not.toContain("org:")
			expect(orgLine(panel)).toContain("org: 9000m/16000m CPU · 6Gi/16Gi RAM · 30Gi/400Gi PVC · 7/10 workspaces")
		})

		it("shows the quota below the workspace fields, and hides it again when the details close", () => {
			const { panel } = makePanel(treeNodes, { quota })
			details(panel)
			const lines = panel.render(120).map(stripTerminalSequences)
			const created = lines.findIndex((l) => l.includes("Created "))
			const you = lines.findIndex((l) => l.includes("you:"))
			expect(created).toBeGreaterThan(-1)
			expect(you).toBeGreaterThan(created)
			press(panel, ESC)
			expect(summaryLine(panel)).toBeUndefined()
		})

		it("does not show the quota on the session level or in session details", () => {
			const { panel } = makePanel(treeNodes, { quota })
			press(panel, RIGHT)
			expect(summaryLine(panel)).toBeUndefined()
			press(panel, "i")
			expect(textOf(panel)).toContain("Type")
			expect(summaryLine(panel)).toBeUndefined()
			expect(orgLine(panel)).toBeUndefined()
		})

		it("keeps the details height the same with and without quota", () => {
			const withQuota = details(makePanel(treeNodes, { quota, termRows: 20 }).panel)
			const without = details(makePanel(treeNodes, { termRows: 20 }).panel)
			expect(withQuota.render(120).length).toBe(without.render(120).length)
		})

		it.each([1, 10, 30])("never exceeds width %i with the quota in the details", (width) => {
			const { panel } = makePanel(treeNodes, { quota })
			details(panel)
			for (const line of panel.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		})

		it("cuts the quota lines first when the terminal is short", () => {
			const { panel } = makePanel(treeNodes, { quota, termRows: 12 })
			details(panel)
			const short = panel.render(120)
			expect(summaryLine(panel)).toBeUndefined()
			expect(short.length).toBe(makePanel(treeNodes, { termRows: 12 }).panel.render(120).length)
		})

		it("renders current and max RAM in one shared unit, decimals on the current side when needed", () => {
			const { panel } = makePanel(treeNodes, {
				quota: {
					userUsage: {
						currentSandboxes: 2,
						maxSandboxes: 10,
						currentCpuMillicores: 1700,
						maxCpuMillicores: 3000,
						currentRamBytes: 1610612736, // 1.5 Gi
						maxRamBytes: 128849018880, // 120 Gi
					},
				},
			})
			details(panel)
			const line = summaryLine(panel)
			expect(line).toContain("you: 1700m/3000m CPU · 1.5Gi/120Gi RAM · 2/10 workspaces")
		})

		it("renders only the user scope when org usage is missing", () => {
			const { panel } = makePanel(treeNodes, { quota: { userUsage: quota.userUsage } })
			details(panel)
			const line = summaryLine(panel)
			expect(line).toContain("you: 4500m/16000m CPU")
			expect(line).not.toContain("org:")
			expect(orgLine(panel)).toBeUndefined()
		})

		it("drops segments whose fields are missing", () => {
			const { panel } = makePanel(treeNodes, {
				quota: { userUsage: { currentSandboxes: 1, maxSandboxes: 5 } },
			})
			details(panel)
			const line = summaryLine(panel)
			expect(line).toContain("you: 1/5 workspaces")
			expect(line).not.toContain("CPU")
			expect(line).not.toContain("RAM")
			expect(line).not.toContain("PVC")
		})

		it("renders a PVC segment when only PVC fields are present", () => {
			const { panel } = makePanel(treeNodes, {
				quota: { userUsage: { currentPvcSizeBytes: 5368709120, maxPvcSizeBytes: 107374182400 } },
			})
			details(panel)
			const line = summaryLine(panel)
			expect(line).toContain("you: 5Gi/100Gi PVC")
			expect(line).not.toContain("CPU")
			expect(line).not.toContain("RAM")
			expect(line).not.toContain("workspaces")
		})

		it("omits the summary line entirely when no quota was fetched, keeping the line count constant", () => {
			const withQuota = makePanel(treeNodes, { quota, termRows: 20 })
			const without = makePanel(treeNodes, { termRows: 20 })
			details(withQuota.panel)
			details(without.panel)
			expect(without.panel.render(120).length).toBe(withQuota.panel.render(120).length)
			expect(summaryLine(without.panel)).toBeUndefined()
		})

		it("omits the summary when the quota carries no usable fields", () => {
			const { panel } = makePanel(treeNodes, { quota: {} })
			details(panel)
			expect(summaryLine(panel)).toBeUndefined()
		})

		it("fills the summary in when an in-flight quota fetch settles, keeping the height", async () => {
			const quotaPromise = Promise.resolve(quota)
			const { panel, tui } = makePanel(treeNodes, { quota: quotaPromise })
			details(panel)
			expect(summaryLine(panel)).toBeUndefined()
			const before = panel.render(120).length
			await quotaPromise
			expect(tui.requestRender).toHaveBeenCalled()
			expect(summaryLine(panel)).toContain("you: 4500m/16000m CPU")
			expect(panel.render(120).length).toBe(before)
		})

		it("keeps the summary empty when the quota promise rejects", async () => {
			const failing = Promise.reject(new Error("boom"))
			const { panel } = makePanel(treeNodes, { quota: failing })
			details(panel)
			await failing.catch(() => undefined)
			expect(summaryLine(panel)).toBeUndefined()
		})

		it("ignores a quota fetch that settles after the panel was disposed", async () => {
			const quotaPromise = Promise.resolve(quota)
			const { panel, tui } = makePanel(treeNodes, { quota: quotaPromise })
			details(panel)
			vi.mocked(tui.requestRender).mockClear()
			panel.dispose()
			await quotaPromise
			expect(tui.requestRender).not.toHaveBeenCalled()
			expect(summaryLine(panel)).toBeUndefined()
		})
	})

	describe("stable height", () => {
		const manyNodes: RemoteWorkspaceNode[] = Array.from({ length: 12 }, (_, i) =>
			node({
				row: { id: `ws-${i}`, name: `n-${i}`, status: "active", sessionCount: 1 },
				sessions: [session({ workspaceId: `ws-${i}`, sessionName: `s-${i}` })],
			}),
		)

		it("emits the same line count across navigation when rows exceed the viewport", () => {
			const { panel } = makePanel(manyNodes, { termRows: 18 })
			const baseline = panel.render(120).length
			for (let i = 0; i < 14; i++) {
				press(panel, "j")
				expect(panel.render(120).length).toBe(baseline)
			}
		})

		it("shows scroll indicators when rows exceed the viewport", () => {
			const { panel } = makePanel(manyNodes, { termRows: 20 })
			expect(textOf(panel)).toMatch(/↓ \d+ more/)
			for (let i = 0; i < 12; i++) press(panel, "j")
			expect(textOf(panel)).toMatch(/↑ \d+ more/)
			expect(selectedLine(panel)).toContain("n-11")
		})

		it("emits the same line count for empty and populated lists", () => {
			const { panel: empty } = makePanel([], { termRows: 20 })
			const { panel: full } = makePanel(treeNodes, { termRows: 20 })
			expect(empty.render(120).length).toBe(full.render(120).length)
		})

		for (const width of [20, 40, 60, 80, 120]) {
			it(`emits the same line count in every state at width ${width}`, () => {
				const { panel } = makePanel(
					[...treeNodes, node({ row: { id: "ws-x", name: "gamma", status: "failed", sessionCount: "?" } })],
					{ termRows: 30 },
				)
				const baseline = panel.render(width).length
				const states: string[][] = [["/", "a"], [ESC], ["i"], ["i"], [RIGHT], ["/"], [ESC], ["i"], [ESC], [LEFT]]
				for (const keys of states) {
					press(panel, ...keys)
					expect(panel.render(width).length).toBe(baseline)
				}
				press(panel, "j", "j", RIGHT)
				expect(textOf(panel, width).replace(/[│\s]+/g, " ")).toContain("This workspace")
				expect(panel.render(width).length).toBe(baseline)
			})
		}
	})

	describe("start selection", () => {
		const start = (selectedId?: string): { start: PanelStart } => ({ start: { selectedId } })

		it("selects the given workspace when it is not the first", () => {
			const { panel, done } = makePanel(treeNodes, start("ws-bbbbbbbb-2"))
			expect(selectedLine(panel)).toContain("beta")
			press(panel, ENTER)
			expect(done).toHaveBeenCalledWith({ action: "open-terminal", node: treeNodes[1] })
		})

		it("selects the given workspace when it is the first", () => {
			expect(selectedLine(makePanel(treeNodes, start("ws-aaaaaaaa-1")).panel)).toContain("alpha")
		})

		it("scrolls to the given workspace", () => {
			const nodes = Array.from({ length: 20 }, (_, i) =>
				node({ row: { id: `ws-${i}`, name: `n-${i}`, status: "active", sessionCount: 0 } }),
			)
			const { panel } = makePanel(nodes, { termRows: 18, ...start("ws-19") })
			expect(selectedLine(panel)).toContain("n-19")
		})

		it.each([["ws-gone"], [undefined]])("selects the first workspace for %s", (id) => {
			expect(selectedLine(makePanel(treeNodes, start(id)).panel)).toContain("alpha")
		})

		it("selects the create row in an empty list", () => {
			expect(selectedLine(makePanel([], start("ws-gone")).panel)).toContain(CREATE_ROW)
		})
	})

	describe("start on the sessions level", () => {
		const FAILED = node({ row: { id: "ws-f", name: "broken", status: "failed", sessionCount: "-" } })
		const UNREACHABLE = node({
			row: { id: "ws-u", name: "far", status: "active", sessionCount: "?" },
			unreachable: true,
		})
		const MESSAGE = { text: "Stopped pty-xyz", severity: "info" } as const

		function opened(id: string, nodes: RemoteWorkspaceNode[] = treeNodes, termRows?: number) {
			const loadChats = vi.fn((_n: RemoteWorkspaceNode, _s: AbortSignal) => new Promise<WorkspaceChats>(() => {}))
			const made = makePanel(nodes, { termRows, start: { openSessionsOf: id, message: MESSAGE, loadChats } })
			return { ...made, loadChats }
		}

		it("opens on the sessions of that workspace, loads its chats and selects the first real row", () => {
			const { panel, loadChats } = opened("ws-aaaaaaaa-1")
			expect(textOf(panel)).toContain("Remote workspace: alpha")
			expect(loadChats).toHaveBeenCalledTimes(1)
			expect(loadChats.mock.calls[0]?.[0]).toBe(treeNodes[0])
			expect(selectedLine(panel)).toContain("pty-abc12")
		})

		it("shows the start message there", () => {
			const { panel } = opened("ws-aaaaaaaa-1")
			expect(lineWith(panel, MESSAGE.text)).toContain(testTheme.fg("text", MESSAGE.text))
		})

		it("opens on a workspace that is not the first", () => {
			const { panel } = opened("ws-bbbbbbbb-2")
			expect(textOf(panel)).toContain("Remote workspace: beta")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
		})

		it("keeps the height of the workspace level", () => {
			for (const width of [20, 80, 120]) {
				const plain = makePanel(treeNodes, { termRows: 24 }).panel.render(width)
				const lines = opened("ws-aaaaaaaa-1", treeNodes, 24).panel.render(width)
				expect(lines.length).toBe(plain.length)
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
			}
		})

		it("goes back to the workspace list with that workspace selected on ←", () => {
			const { panel } = opened("ws-bbbbbbbb-2")
			press(panel, LEFT)
			expect(textOf(panel)).toContain("Remote workspaces")
			expect(selectedLine(panel)).toContain("beta")
		})

		it.each([
			["an unknown workspace", "ws-gone", "alpha"],
			["a failed workspace", "ws-f", "broken"],
			["an unreachable workspace", "ws-u", "far"],
		])("stays on the workspace list for %s, without a warning", (_label, id, selected) => {
			const nodes = [...treeNodes, FAILED, UNREACHABLE]
			const loadChats = vi.fn()
			const { panel } = makePanel(nodes, {
				start: { openSessionsOf: id, selectedId: id, message: MESSAGE, loadChats },
			})
			const text = textOf(panel)
			expect(text).toContain("Remote workspaces")
			expect(text).toContain(MESSAGE.text)
			for (const blocked of Object.values(ARROW_MESSAGE)) expect(text).not.toContain(blocked)
			expect(selectedLine(panel)).toContain(selected)
			expect(loadChats).not.toHaveBeenCalled()
		})

		it("stays on the workspace list in an empty list", () => {
			const { panel } = opened("ws-gone", [])
			expect(selectedLine(panel)).toContain(CREATE_ROW)
		})
	})

	describe("start message", () => {
		const start = (text: string, severity: "info" | "warning" = "info"): { start: PanelStart } => ({
			start: { message: { text, severity } },
		})

		it.each([
			["info", "text"],
			["warning", "warning"],
		] as const)("shows an %s message in the %s color", (severity, color) => {
			const { panel } = makePanel(treeNodes, start("Stopped s-1", severity))
			expect(lineWith(panel, "Stopped s-1")).toContain(testTheme.fg(color, "Stopped s-1"))
		})

		it("goes away on the next key, which still acts", () => {
			const { panel } = makePanel(treeNodes, start("Stopped s-1"))
			press(panel, "j")
			expect(textOf(panel)).not.toContain("Stopped s-1")
			expect(selectedLine(panel)).toContain("beta")
		})

		it("closes the panel with one Esc", () => {
			const { panel, done } = makePanel(treeNodes, start("Stopped s-1"))
			press(panel, ESC)
			expect(done).toHaveBeenCalledWith(undefined)
		})

		it.each([
			["short", "Stopped s-1"],
			["long", `Could not stop session: ${"reason ".repeat(30)}`],
			["multi-line", "Could not rename workspace: one\ntwo\nthree"],
		])("keeps the height and the width with a %s message", (_label, text) => {
			for (const width of [1, 4, 20, 40, 80, 140]) {
				const plain = makePanel(treeNodes, { termRows: 24 }).panel.render(width)
				const lines = makePanel(treeNodes, { termRows: 24, ...start(text, "warning") }).panel.render(width)
				expect(lines.length).toBe(plain.length)
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
			}
		})

		it("shows every line of a multi-line message", () => {
			const text = textOf(makePanel(treeNodes, start("one\ntwo")).panel)
			expect(text).toMatch(/│\s+one\s+│/)
			expect(text).toMatch(/│\s+two\s+│/)
		})
	})

	describe("hints name only the keys that work", () => {
		const DEAD_ON_PINNED = ["i: details", "d: stop", "d: delete", "r: rename"]

		it("hides details and stop on the resume row", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "k")
			expect(selectedLine(panel)).toContain(RESUME_ROW)
			const text = textOf(panel)
			expect(text).toContain(RESUME_HINT_1)
			expect(text).toContain("esc: back")
			for (const hint of DEAD_ON_PINNED) expect(text).not.toContain(hint)
		})

		it("hides them in a workspace without sessions", () => {
			const { panel } = makePanel()
			press(panel, "j", RIGHT)
			expect(textOf(panel)).not.toContain("d: stop")
		})

		it("shows only working keys on the Start new session row", () => {
			const { panel } = makePanel()
			press(panel, RIGHT, "k", "k")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			const text = textOf(panel)
			expect(text).toContain(NEW_SESSION_HINT_1)
			expect(text).toContain("esc: back")
			for (const hint of [...DEAD_ON_PINNED, "n: new session", "enter: open"]) expect(text).not.toContain(hint)
		})

		it("keeps the hint at two rows or fewer at width 80", () => {
			const { panel } = makePanel(treeNodes, { termRows: 30 })
			const before = panel.render(80).length
			press(panel, RIGHT, "k", "k")
			expect(panel.render(80).length).toBe(before)
			const hintLines = textOf(panel, 80)
				.split("\n")
				.filter((l) => l.includes("enter: start") || l.includes("esc: back"))
			expect(hintLines).toHaveLength(2)
		})

		it("shows only working keys on the create row", () => {
			const { panel } = makePanel()
			press(panel, "k")
			const text = textOf(panel)
			expect(text).toContain(CREATE_HINT)
			for (const hint of [...DEAD_ON_PINNED, "n: new session", "→: sessions"]) expect(text).not.toContain(hint)
		})

		it("shows the create hint in an empty list", () => {
			expect(textOf(makePanel([]).panel)).toContain(CREATE_HINT)
		})

		it("brings the full hint back when the selection moves to a real row", () => {
			const { panel } = makePanel()
			press(panel, "k", "j")
			expect(textOf(panel)).toContain(WORKSPACE_HINT_2)
			press(panel, RIGHT, "k", "j")
			expect(textOf(panel)).toContain(SESSION_HINT_2)
		})

		it.each([
			"failed",
			"deleting",
			"terminated",
		] as const)("shows only the keys that work on a %s workspace", (status) => {
			const { panel } = makePanel([node({ row: { id: "ws-x", name: "gamma", status, sessionCount: "?" } })])
			expect(selectedLine(panel)).toContain("gamma")
			const text = textOf(panel)
			expect(text).toContain(BLOCKED_HINT_1)
			expect(text).toContain(BLOCKED_HINT_2)
			for (const hint of ["enter: open shell", "→: sessions", "n: new session"]) expect(text).not.toContain(hint)
		})

		it.each([
			["active", false],
			["hibernated", false],
			["unreachable", true],
		] as const)("keeps the full hint on a %s workspace", (label, unreachable) => {
			const status = label === "hibernated" ? "hibernated" : "active"
			const { panel } = makePanel([
				node({ row: { id: "ws-x", name: "gamma", status, sessionCount: "?" }, unreachable }),
			])
			const text = textOf(panel)
			expect(text).toContain(WORKSPACE_HINT_1)
			expect(text).toContain(WORKSPACE_HINT_2)
			expect(text).not.toContain(BLOCKED_HINT_1)
		})

		it("keeps the search hint while searching on a blocked row", () => {
			const { panel } = makePanel([node({ row: { id: "ws-x", name: "gamma", status: "failed", sessionCount: "?" } })])
			press(panel, "/")
			expect(textOf(panel)).toContain(SEARCH_HINT)
			expect(textOf(panel)).not.toContain(BLOCKED_HINT_1)
		})

		for (const width of [1, 20, 40, 80, 120]) {
			it(`keeps the height when the selection moves onto a blocked row at width ${width}`, () => {
				const { panel } = makePanel([
					node(),
					node({ row: { id: "ws-x", name: "gamma", status: "deleting", sessionCount: "?" } }),
				])
				const baseline = panel.render(width).length
				press(panel, "j")
				expect(textOf(panel)).toContain(BLOCKED_HINT_1)
				expect(panel.render(width).length).toBe(baseline)
			})
		}

		it("keeps the search hint while searching on a pinned row", () => {
			const { panel } = makePanel()
			press(panel, "k", "/")
			expect(textOf(panel)).toContain(SEARCH_HINT)
		})

		for (const width of [1, 10, 20, 40, 60, 80, 120]) {
			it(`keeps the height and the width at ${width}`, () => {
				const { panel } = makePanel()
				const baseline = panel.render(width).length
				for (const keys of [["k"], ["j", RIGHT], ["k"]]) {
					press(panel, ...keys)
					const lines = panel.render(width)
					expect(lines.length).toBe(baseline)
					for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				}
			})
		}
	})

	it("shows the whole hibernated note in an 80-column terminal", () => {
		const { panel } = makePanel([node({ row: { id: "ws-3", name: "c", status: "hibernated", sessionCount: "?" } })])
		press(panel, RIGHT)
		// The overlay takes 80% of the terminal.
		expect(textOf(panel, 64).replace(/[│\s]+/g, " ")).toContain(HIBERNATED_NOTE)
	})

	describe("workspace creation date", () => {
		// The API reports no workspace activity, so the list must not claim one.
		const now = Date.now()
		const used = node({
			row: {
				id: "ws-1",
				name: "used",
				status: "active",
				sessionCount: 0,
				createdAt: new Date(now - 3 * 86_400_000),
				lastActivityAt: new Date(now - 60_000),
			},
		})

		it("shows the creation date in the list, not the activity", () => {
			const line = stripTerminalSequences(lineWith(makePanel([used]).panel, "used"))
			expect(line).toContain("3d ago")
			expect(line).not.toContain("1m ago")
		})

		it("shows the creation date in the details, with no activity", () => {
			const { panel } = makePanel([used])
			press(panel, "i")
			expect(textOf(panel)).toMatch(/Created\s+3d ago \(\d{4}-\d\d-\d\d /)
			expect(textOf(panel)).not.toContain("Last activity")
		})

		it("shows a dash without a date", () => {
			const { panel } = makePanel([node({ row: { ...used.row, createdAt: undefined } })])
			expect(stripTerminalSequences(lineWith(panel, "used"))).toMatch(/Active\s+-\s/)
		})

		it("keeps the activity of a session, which tmux reports", () => {
			const { panel } = makePanel()
			press(panel, RIGHT)
			expect(textOf(panel)).toContain("LAST ACTIVE")
			press(panel, "i")
			expect(textOf(panel)).toContain("Last activity")
		})
	})

	describe("sessions level at common widths", () => {
		for (const width of [120, 80, 40]) {
			it(`shows the resume row and each note without overflow at width ${width}`, () => {
				const cases: [RemoteWorkspaceNode, string][] = [
					[
						node({ row: { id: "ws-1", name: "a", status: "active", sessionCount: 0 }, keeper: "tmux" }),
						NO_SESSIONS_NOTE,
					],
					[
						node({ row: { id: "ws-2", name: "b", status: "active", sessionCount: "-" }, keeper: "plain" }),
						NO_SESSIONS_NOTE,
					],
					[node({ row: { id: "ws-3", name: "c", status: "hibernated", sessionCount: "?" } }), HIBERNATED_NOTE],
					[node({ row: { id: "ws-4", name: "d", status: "starting", sessionCount: "?" } }), STARTING_NOTE],
				]
				for (const [n, note] of cases) {
					const { panel } = makePanel([n])
					const before = panel.render(width).length
					press(panel, RIGHT)
					const lines = panel.render(width)
					expect(lines.length).toBe(before)
					for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
					const text = lines.map(stripTerminalSequences).join("\n")
					expect(text).toContain(RESUME_ROW)
					// The long notes wrap; the short ones are cut at 40 columns, and their start stays readable.
					const flat = text.replace(/[│\s]+/g, " ")
					expect(flat).toContain(note.slice(0, Math.min(note.length, width - 10)))
				}
			})
		}
	})

	describe("the chats of a workspace", () => {
		const HOME = "/home/sandbox"
		const running = session({ sessionName: "tmux-1", cwd: `${HOME}/storefront` })
		const ALPHA = node({
			row: { id: "ws-aaaaaaaa-1", name: "alpha", status: "active", sessionCount: 1, host: "host.example" },
			sessions: [running],
		})
		const BETA = node({ row: { id: "ws-2", name: "beta", status: "active", sessionCount: 0 } })

		function saved(over: Partial<SavedChatNode> = {}): SavedChatNode {
			return {
				workspaceId: "ws-1",
				workspaceName: "alpha",
				chatId: "01a263ff-b912-72d9-a558-a5bdb1047e9a",
				title: "Why is the bundle so big?",
				cwd: `${HOME}/shop/storefront`,
				lastActivityAt: new Date(Date.now() - 2 * 86_400_000),
				...over,
			}
		}
		const CHATS: WorkspaceChats = {
			sessions: [{ ...running, title: "Fix flaky checkout test" }],
			saved: [saved(), saved({ chatId: "01a263ff-b912-72d9-a558-a5bdb1047e9b", title: undefined, cwd: HOME })],
		}

		/** A panel whose loads the test settles itself, one entry per call. */
		function loadable(nodes: RemoteWorkspaceNode[] = [ALPHA, BETA], termRows?: number, start: PanelStart = {}) {
			const loads: {
				node: RemoteWorkspaceNode
				signal: AbortSignal
				resolve: (chats: WorkspaceChats) => Promise<void>
				reject: (err: unknown) => Promise<void>
			}[] = []
			const loadChats = vi.fn((n: RemoteWorkspaceNode, signal: AbortSignal) => {
				let resolve: (chats: WorkspaceChats) => void = () => {}
				let reject: (err: unknown) => void = () => {}
				const promise = new Promise<WorkspaceChats>((res, rej) => {
					resolve = res
					reject = rej
				})
				const settled = async (settle: () => void) => {
					settle()
					await new Promise((r) => setTimeout(r, 0))
				}
				loads.push({
					node: n,
					signal,
					resolve: (chats) => settled(() => resolve(chats)),
					reject: (err) => settled(() => reject(err)),
				})
				return promise
			})
			return { ...makePanel(nodes, { start: { ...start, loadChats }, termRows }), loads, loadChats }
		}

		async function loaded(chats: WorkspaceChats = CHATS, nodes?: RemoteWorkspaceNode[], termRows?: number) {
			const made = loadable(nodes, termRows)
			press(made.panel, RIGHT)
			await made.loads[0]?.resolve(chats)
			return made
		}

		it("shows the running rows at once and says that it loads", () => {
			const { panel, loads } = loadable()
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(text).toContain("tmux-1")
			expect(LOADING_SESSIONS_NOTE).toBe("Loading sessions…")
			expect(text).toContain(LOADING_SESSIONS_NOTE)
			expect(text).not.toContain(RESUME_ROW)
			expect(selectedLine(panel)).toContain("tmux-1")
			expect(loads).toHaveLength(1)
			expect(loads[0]?.node).toBe(ALPHA)
		})

		it("shows the running chats, then the saved ones", async () => {
			const { panel, tui } = await loaded()
			expect(tui.requestRender).toHaveBeenCalledTimes(2)
			const text = textOf(panel)
			expect(text).toMatch(/Fix flaky checkout test\s+storefront\s+Running/)
			expect(text).toMatch(/Why is the bundle so big\?\s+storefront\s+Saved\s+2d ago/)
			expect(text).toMatch(/\(untitled\)\s+~\s+Saved\s+2d ago/)
			expect(lineWith(panel, "Why is the bundle")).toContain(testTheme.fg("dim", "Saved"))
			expect(lineWith(panel, "Fix flaky")).toContain(testTheme.fg("text", "Running"))
			expect(text.indexOf("Fix flaky")).toBeLessThan(text.indexOf("Why is"))
			for (const gone of ["tmux-1", LOADING_SESSIONS_NOTE, RESUME_ROW]) expect(text).not.toContain(gone)
		})

		it("shows the tmux name of a running session without a known chat", async () => {
			const { panel } = await loaded({ sessions: [running], saved: [saved()] })
			expect(textOf(panel)).toMatch(/tmux-1\s+storefront\s+Running/)
		})

		describe("titles kimchi saw before", () => {
			const KNOWN = new Map([["tmux-1", "Fix flaky checkout test"]])
			const knownTitles = (id: string) => (id === ALPHA.row.id ? KNOWN : undefined)
			const fresh = session({ sessionName: "tmux-2", cwd: `${HOME}/api` })
			const BOTH = { ...ALPHA, row: { ...ALPHA.row, sessionCount: 2 }, sessions: [running, fresh] }

			it("shows the known title when the chat list fails", async () => {
				const { panel, loads } = loadable([BOTH], undefined, { knownTitles })
				press(panel, RIGHT)
				await loads[0]?.reject(new Error("ssh timed out."))
				const text = textOf(panel)
				expect(text).toMatch(/Fix flaky checkout test\s+storefront\s+Running/)
				expect(text).toContain(chatsFailedNote("ssh timed out."))
			})

			it("shows the tmux name of a session it never saw with a title", async () => {
				const { panel, loads } = loadable([BOTH], undefined, { knownTitles })
				press(panel, RIGHT)
				await loads[0]?.reject(new Error("x"))
				expect(textOf(panel)).toMatch(/tmux-2\s+api\s+Running/)
			})

			it("shows the known title while the chat list loads", () => {
				const { panel } = loadable([BOTH], undefined, { knownTitles })
				press(panel, RIGHT)
				expect(textOf(panel)).toContain(LOADING_SESSIONS_NOTE)
				expect(textOf(panel)).toContain("Fix flaky checkout test")
			})

			it("hands the session with its title to the stop", async () => {
				const { panel, loads, done } = loadable([BOTH], undefined, { knownTitles })
				press(panel, RIGHT)
				await loads[0]?.reject(new Error("x"))
				press(panel, "d")
				expect(done).toHaveBeenCalledWith({
					action: "stop-session",
					node: { ...running, title: "Fix flaky checkout test" },
				})
			})

			it("shows the loaded titles once the list loads, not the known ones", async () => {
				const { panel, loads } = loadable([BOTH], undefined, { knownTitles })
				press(panel, RIGHT)
				await loads[0]?.resolve({ sessions: [{ ...running, title: "Newer title" }, fresh], saved: [] })
				const text = textOf(panel)
				expect(text).toContain("Newer title")
				expect(text).not.toContain("Fix flaky checkout test")
			})

			it("finds the search on a known title", async () => {
				const { panel, loads } = loadable([BOTH], undefined, { knownTitles })
				press(panel, RIGHT)
				await loads[0]?.reject(new Error("x"))
				press(panel, "/", ..."flaky")
				const text = textOf(panel)
				expect(text).toContain("Fix flaky checkout test")
				expect(text).not.toContain("tmux-2")
			})

			it("shows the tmux names without knownTitles, as before", async () => {
				const { panel, loads } = loadable([BOTH])
				press(panel, RIGHT)
				await loads[0]?.reject(new Error("x"))
				const text = textOf(panel)
				expect(text).toMatch(/tmux-1\s+storefront\s+Running/)
				expect(text).not.toContain("Fix flaky checkout test")
			})
		})

		it("shows a folder without invisible characters", async () => {
			const { panel } = await loaded({ sessions: [], saved: [saved({ cwd: "/x/a\u202eb" })] }, [BETA])
			expect(textOf(panel)).toMatch(/\?\s+ab\s/)
			press(panel, "i")
			expect(textOf(panel)).toMatch(/Folder\s+\/x\/ab\s/)
		})

		it("says when there are no chats, without a resume row", async () => {
			const { panel, done } = await loaded({ sessions: [], saved: [] }, [BETA])
			expect(textOf(panel)).toContain(NO_SESSIONS_NOTE)
			expect(textOf(panel)).not.toContain(RESUME_ROW)
			expect(textOf(panel)).not.toContain("enter: open")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			press(panel, "d", "i", "j", "k")
			expect(done).not.toHaveBeenCalled()
			press(panel, ENTER)
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: BETA })
		})

		it("keeps the running rows and offers the resume row when the load fails", async () => {
			const { panel, loads, done } = loadable()
			press(panel, RIGHT)
			await loads[0]?.reject(new Error("ssh timed out."))
			const text = textOf(panel)
			expect(text).toContain("tmux-1")
			expect(text).toContain(RESUME_ROW)
			expect(chatsFailedNote("ssh timed out.")).toBe(
				"Could not list saved chats: ssh timed out. Press ← then → to try again.",
			)
			expect(text).toContain(chatsFailedNote("ssh timed out."))
			expect(selectedLine(panel)).toContain("tmux-1")
			const lines = textOf(panel).split("\n")
			const start = lines.findIndex((l) => l.includes(NEW_SESSION_ROW))
			expect(lines[start + 1]).toContain(RESUME_ROW)
			expect(lines.findIndex((l) => l.includes("tmux-1"))).toBe(start + 2)
			press(panel, "k", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "resume-chat", node: ALPHA })
		})

		it("shows the whole failure on a narrow panel, without control characters", async () => {
			const { panel, loads } = loadable()
			press(panel, RIGHT)
			await loads[0]?.reject(new Error("bad\x1b[2J thing"))
			const text = textOf(panel, 40).replace(/[│\s]+/g, " ")
			expect(text).toContain("Could not list saved chats: bad thing. Press ← then → to try again.")
		})

		it("loads a failed list again, and a loaded one never", async () => {
			const { panel, loads } = loadable()
			press(panel, RIGHT)
			await loads[0]?.reject(new Error("x"))
			press(panel, LEFT, RIGHT)
			expect(loads).toHaveLength(2)
			expect(textOf(panel)).toContain(LOADING_SESSIONS_NOTE)
			await loads[1]?.resolve(CHATS)
			press(panel, LEFT, RIGHT)
			expect(loads).toHaveLength(2)
			expect(textOf(panel)).toContain("Why is the bundle so big?")
			expect(selectedLine(panel)).toContain("Fix flaky")
		})

		it.each(["hibernated", "starting"] as const)("never loads the chats of a %s workspace", (status) => {
			const { panel, loadChats } = loadable([node({ row: { id: "ws-h", name: "h", status, sessionCount: "?" } })])
			press(panel, RIGHT)
			expect(textOf(panel)).toContain(RESUME_ROW)
			expect(loadChats).not.toHaveBeenCalled()
		})

		it("loads the chats of an idle workspace", () => {
			const { panel, loadChats } = loadable([node({ row: { id: "ws-i", name: "i", status: "idle", sessionCount: 0 } })])
			press(panel, RIGHT)
			expect(loadChats).toHaveBeenCalledTimes(1)
		})

		it.each([LEFT, ESC, "q"])("%j during a load aborts it, and the late result changes nothing", async (key) => {
			const { panel, loads, done } = loadable()
			press(panel, RIGHT, key)
			expect(loads[0]?.signal.aborted).toBe(true)
			expect(done).not.toHaveBeenCalled()
			press(panel, "j", RIGHT)
			await loads[0]?.resolve(CHATS)
			expect(textOf(panel)).toContain("Remote workspace: beta")
			expect(textOf(panel)).toContain(LOADING_SESSIONS_NOTE)
			expect(textOf(panel)).not.toContain("Why is the bundle")
			await loads[1]?.resolve({ sessions: [], saved: [saved({ title: "Beta chat" })] })
			expect(textOf(panel)).toContain("Beta chat")
			press(panel, LEFT, "k", RIGHT)
			expect(loads).toHaveLength(3)
		})

		it("ignores the late failure of an aborted load", async () => {
			const { panel, loads } = loadable()
			press(panel, RIGHT, LEFT, RIGHT)
			await loads[0]?.reject(new Error("aborted"))
			expect(textOf(panel)).toContain(LOADING_SESSIONS_NOTE)
		})

		it("'n' during a load starts a session and aborts the load", () => {
			const { panel, loads, done } = loadable()
			press(panel, RIGHT, "n")
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: ALPHA })
			expect(loads[0]?.signal.aborted).toBe(true)
		})

		it("aborts the load and renders nothing more after dispose", async () => {
			const { panel, loads, tui } = loadable()
			press(panel, RIGHT)
			tui.requestRender.mockClear()
			panel.dispose()
			expect(loads[0]?.signal.aborted).toBe(true)
			await loads[0]?.resolve(CHATS)
			expect(tui.requestRender).not.toHaveBeenCalled()
		})

		it("opens, describes and stops a running row", async () => {
			const { panel, done } = await loaded()
			press(panel, "i")
			expect(textOf(panel)).toMatch(/Title\s+Fix flaky checkout test/)
			expect(textOf(panel)).toMatch(/Session\s+tmux-1/)
			expect(textOf(panel)).toContain("host.example")
			press(panel, "i")
			expect(textOf(panel)).toContain("d: stop")
			press(panel, "d")
			expect(done).toHaveBeenLastCalledWith({ action: "stop-session", node: CHATS.sessions[0] })
			press(panel, ENTER)
			expect(done).toHaveBeenLastCalledWith({ action: "open-session", node: CHATS.sessions[0] })
		})

		it("opens and describes a saved row, and cannot stop it", async () => {
			const { panel, done } = await loaded()
			press(panel, "j", "d")
			expect(done).not.toHaveBeenCalled()
			expect(textOf(panel)).not.toContain("d: stop")
			expect(textOf(panel)).toContain("i: details")
			press(panel, "i")
			const details = textOf(panel)
			expect(details).toContain("chat: Why is the bundle so big?")
			expect(details).toMatch(/Folder\s+\/home\/sandbox\/shop\/storefront/)
			expect(details).toMatch(/Workspace\s+alpha/)
			expect(details).toContain(saved().chatId)
			press(panel, "i", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "open-chat", node: CHATS.saved[0] })
		})

		it("keeps the selected row when the chats arrive", async () => {
			const second = session({ sessionName: "tmux-2" })
			const { panel, loads } = loadable([
				node({ row: { id: "ws-1", name: "alpha", status: "active", sessionCount: 2 }, sessions: [running, second] }),
			])
			press(panel, RIGHT, "j")
			await loads[0]?.resolve({ sessions: [{ ...second, title: "Two" }, running], saved: [saved()] })
			expect(selectedLine(panel)).toContain("Two")
		})

		it("selects the first row when there were none", async () => {
			const { panel } = await loaded({ sessions: [], saved: [saved()] }, [BETA])
			expect(selectedLine(panel)).toContain("Why is the bundle")
		})

		it("keeps the Start new session row selected when the chats arrive", async () => {
			const { panel, loads } = loadable()
			press(panel, RIGHT, "k")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			await loads[0]?.resolve(CHATS)
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
		})

		it("keeps the Start new session row first after the chats arrive", async () => {
			const { panel } = await loaded()
			const lines = textOf(panel).split("\n")
			const start = lines.findIndex((l) => l.includes(NEW_SESSION_ROW))
			expect(start).toBeGreaterThan(0)
			expect(start).toBeLessThan(lines.findIndex((l) => l.includes("Fix flaky")))
		})

		it("closes the details of a session that ended during the load", async () => {
			const { panel, loads, done } = loadable()
			press(panel, RIGHT, "i")
			await loads[0]?.resolve({ sessions: [], saved: [saved()] })
			expect(textOf(panel)).not.toContain("Workspace Host")
			press(panel, ENTER)
			expect(done).toHaveBeenCalledWith({ action: "open-chat", node: saved({ lastActivityAt: expect.any(Date) }) })
		})

		it("keeps the details of a session open when the chats arrive", async () => {
			const { panel, loads } = loadable()
			press(panel, RIGHT, "i")
			await loads[0]?.resolve(CHATS)
			expect(textOf(panel)).toMatch(/Title\s+Fix flaky/)
		})

		it.each([
			["title", "BUNDLE", "Why is the bundle"],
			["full folder", "shop/store", "Why is the bundle"],
			["tmux name", "tmux-1", "Fix flaky"],
		])("searches by %s", async (_label, query, hit) => {
			const { panel } = await loaded()
			press(panel, "/", ...query)
			expect(selectedLine(panel)).toContain(hit)
			expect(textOf(panel)).not.toContain("(untitled)")
			press(panel, ESC)
			expect(selectedLine(panel)).toContain(hit)
			expect(textOf(panel)).toContain("(untitled)")
		})

		it("says when no chat matches", async () => {
			const { panel } = await loaded()
			press(panel, "/", "z", "z")
			expect(textOf(panel)).toContain("No sessions match.")
			expect(textOf(panel)).toContain(NEW_SESSION_ROW)
			press(panel, ESC)
			expect(selectedLine(panel)).toContain("Fix flaky")
		})

		it("says that it loads when no running row matches yet", () => {
			const { panel } = loadable()
			press(panel, RIGHT, "/", "z")
			expect(textOf(panel)).toContain(LOADING_SESSIONS_NOTE)
			expect(textOf(panel)).not.toContain("No sessions match.")
		})

		it("scrolls through 500 chats", async () => {
			const many = Array.from({ length: 500 }, (_, i) =>
				saved({ chatId: `01a263ff-b912-72d9-a558-${String(i).padStart(12, "0")}`, title: `chat ${i}` }),
			)
			const { panel } = await loaded({ sessions: [], saved: many }, [BETA], 24)
			expect(textOf(panel)).toMatch(/↓ 4\d\d more/)
			for (let i = 0; i < 520; i++) press(panel, "j")
			expect(selectedLine(panel)).toContain("chat 499")
			expect(textOf(panel)).toMatch(/↑ 4\d\d more/)
		})

		it("cuts a long folder at 18 columns and keeps 20 for the title", async () => {
			const chats = { sessions: [], saved: [saved({ title: "t".repeat(80), cwd: `/x/${"f".repeat(40)}` })] }
			const { panel } = await loaded(chats, [BETA])
			expect(textOf(panel)).toContain(`${"f".repeat(17)}…`)
			expect(textOf(panel)).not.toContain("f".repeat(18))
			expect(textOf(panel, 64)).toContain("t".repeat(19))
		})

		it.each([
			[96, ["FOLDER", "STATUS", "LAST ACTIVE"], []],
			[64, ["FOLDER", "STATUS"], ["LAST ACTIVE"]],
			[36, ["STATUS"], ["FOLDER", "LAST ACTIVE"]],
		])("fits the columns at width %i", async (width, shown, hidden) => {
			const { panel } = await loaded({
				...CHATS,
				saved: [saved({ title: "t".repeat(60), cwd: `/x/${"f".repeat(40)}` })],
			})
			const header = stripTerminalSequences(lineWith(panel, "SESSION", width))
			for (const c of shown) expect(header).toContain(c)
			for (const c of hidden) expect(header).not.toContain(c)
			for (const line of panel.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		})

		for (const width of [1, 10, 36, 64, 96]) {
			for (const termRows of [5, 14, 30]) {
				it(`keeps the height in every state at ${width}x${termRows}`, async () => {
					for (const settle of ["resolve", "empty", "reject"] as const) {
						const { panel, loads } = loadable([ALPHA], termRows)
						const height = panel.render(width).length
						const check = () => {
							const lines = panel.render(width)
							expect(lines.length).toBe(height)
							for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
						}
						press(panel, RIGHT)
						check()
						if (settle === "resolve") await loads[0]?.resolve(CHATS)
						else if (settle === "empty") await loads[0]?.resolve({ sessions: [], saved: [] })
						else await loads[0]?.reject(new Error("a long reason ".repeat(20)))
						check()
						press(panel, "j")
						check()
						press(panel, "i")
						check()
						press(panel, "i", "k", "k", "k")
						check()
					}
					const hibernated = node({ row: { id: "ws-h", name: "h", status: "hibernated", sessionCount: "?" } })
					const { panel } = loadable([hibernated], termRows)
					const height = panel.render(width).length
					press(panel, RIGHT)
					expect(panel.render(width).length).toBe(height)
					press(panel, "j")
					expect(panel.render(width).length).toBe(height)
				})
			}
		}
	})

	describe("updates while open", () => {
		const PENDING_ALPHA: RemoteWorkspaceNode = {
			...node({ row: { id: "ws-a", name: "alpha", status: "active", sessionCount: "?" } }),
			pending: true,
		}
		const SETTLED_ALPHA = node({
			row: { id: "ws-a", name: "alpha", status: "active", sessionCount: 1 },
			sessions: [session({ workspaceId: "ws-a", sessionName: "tmux-a" })],
			keeper: "tmux",
		})
		const BETA = node({ row: { id: "ws-b", name: "beta", status: "active", sessionCount: 0 } })
		const GAMMA = node({ row: { id: "ws-c", name: "gamma", status: "idle", sessionCount: 2 } })
		const CHATS: WorkspaceChats = {
			sessions: [session({ workspaceId: "ws-a", sessionName: "tmux-a", title: "Fix the build" })],
			saved: [],
		}
		const FRESH: WorkspaceChats = {
			sessions: [session({ workspaceId: "ws-a", sessionName: "tmux-a", title: "Fix the build" })],
			saved: [
				{ workspaceId: "ws-a", workspaceName: "alpha", chatId: "c-1", title: "Plan the release", cwd: "/home/sandbox" },
			],
		}

		/** A panel with a feed the test drives, and chat loads the test settles. */
		function fed(nodes: RemoteWorkspaceNode[], start: Omit<PanelStart, "feed"> = {}) {
			let listener: ((update: PanelUpdate) => void) | undefined
			const unsubscribe = vi.fn(() => {
				listener = undefined
			})
			const feed = {
				subscribe: vi.fn((next: (update: PanelUpdate) => void) => {
					listener = next
					return unsubscribe
				}),
			}
			const loads: { signal: AbortSignal; resolve(chats: WorkspaceChats): void; reject(err: unknown): void }[] = []
			const loadChats = vi.fn(
				(_n: RemoteWorkspaceNode, signal: AbortSignal) =>
					new Promise<WorkspaceChats>((resolve, reject) => {
						loads.push({ signal, resolve, reject })
					}),
			)
			const made = makePanel(nodes, { start: { loadChats, ...start, feed } })
			const send = (update: PanelUpdate) => listener?.(update)
			return { ...made, feed, unsubscribe, send, loads, loadChats }
		}

		const tick = () => new Promise((r) => setTimeout(r, 0))

		it("shows a dim … while a running workspace is asked, with the › marker", () => {
			const { panel } = fed([PENDING_ALPHA, BETA])
			expect(PENDING_COUNT).toBe("…")
			expect(textOf(panel)).toMatch(/alpha ›\s+…\s+Active/)
			expect(lineWith(panel, "alpha")).toContain(testTheme.fg("dim", "…"))
			press(panel, "i")
			expect(textOf(panel)).toMatch(/Running sessions\s+…/)
		})

		it("lets → open a pending workspace, and loads its chats", () => {
			const { panel, loadChats } = fed([PENDING_ALPHA])
			press(panel, RIGHT)
			expect(textOf(panel)).toContain("Remote workspace: alpha")
			expect(textOf(panel)).toContain(LOADING_SESSIONS_NOTE)
			expect(loadChats).toHaveBeenCalledTimes(1)
		})

		it("fills in the count when the probe settles and keeps the selection", () => {
			const { panel, send, tui } = fed([BETA, PENDING_ALPHA])
			press(panel, "j")
			expect(selectedLine(panel)).toContain("alpha")
			send({ kind: "node", node: SETTLED_ALPHA })
			expect(textOf(panel)).toMatch(/alpha ›\s+1\s+Active/)
			expect(textOf(panel)).not.toMatch(/alpha ›\s+…/)
			expect(selectedLine(panel)).toContain("alpha")
			expect(tui.requestRender).toHaveBeenCalled()
		})

		it("shows a red ? when the probe settles unreachable", () => {
			const { panel, send } = fed([PENDING_ALPHA])
			send({ kind: "node", node: { ...PENDING_ALPHA, pending: undefined, unreachable: true } })
			expect(lineWith(panel, "alpha")).toContain(testTheme.fg("error", "?"))
			expect(textOf(panel)).not.toContain("alpha ›")
		})

		it("ignores an update for a workspace it does not list", () => {
			const { panel, send } = fed([BETA])
			send({ kind: "node", node: SETTLED_ALPHA })
			expect(textOf(panel)).not.toContain("alpha")
		})

		it("keeps the selected workspace by ID when a fresh list arrives", () => {
			const { panel, send } = fed([BETA, GAMMA])
			press(panel, "j")
			expect(selectedLine(panel)).toContain("gamma")
			send({ kind: "nodes", nodes: [SETTLED_ALPHA, BETA, { ...GAMMA, row: { ...GAMMA.row, name: "gamma-2" } }] })
			expect(selectedLine(panel)).toContain("gamma-2")
		})

		it("selects the first workspace when the selected one is gone, and warns", () => {
			const { panel, send } = fed([BETA, GAMMA])
			press(panel, "j")
			send({ kind: "nodes", nodes: [SETTLED_ALPHA, BETA] })
			expect(selectedLine(panel)).toContain("alpha")
			expect(textOf(panel)).toContain(WORKSPACE_GONE)
		})

		describe("the selected workspace leaves the list", () => {
			it("says so", () => {
				const { panel, send } = fed([BETA, GAMMA])
				press(panel, "j")
				send({ kind: "nodes", nodes: [SETTLED_ALPHA, BETA] })
				expect(lineWith(panel, WORKSPACE_GONE)).toContain(testTheme.fg("warning", WORKSPACE_GONE))
			})

			it("says so while a search is shown", () => {
				const { panel, send } = fed([BETA, GAMMA])
				press(panel, "/", ..."gam")
				send({ kind: "nodes", nodes: [BETA] })
				expect(textOf(panel)).toContain(WORKSPACE_GONE)
			})

			it("says nothing when the search hides the renamed workspace", () => {
				const { panel, send } = fed([BETA, GAMMA])
				press(panel, "/", ..."gam")
				send({ kind: "nodes", nodes: [BETA, { ...GAMMA, row: { ...GAMMA.row, name: "renamed" } }] })
				expect(textOf(panel)).not.toContain(WORKSPACE_GONE)
			})

			it("says nothing when an unselected workspace leaves", () => {
				const { panel, send } = fed([BETA, GAMMA])
				send({ kind: "nodes", nodes: [BETA] })
				expect(textOf(panel)).not.toContain(WORKSPACE_GONE)
				expect(selectedLine(panel)).toContain("beta")
			})

			it.each(["deleting", "terminated"] as const)("says nothing when the workspace was %s", (status) => {
				const going = { ...GAMMA, row: { ...GAMMA.row, status } }
				const { panel, send } = fed([BETA, going])
				press(panel, "j")
				send({ kind: "nodes", nodes: [BETA] })
				expect(textOf(panel)).not.toContain(WORKSPACE_GONE)
			})

			it("keeps a message already shown", () => {
				const { panel, send } = fed([BETA, GAMMA], {
					selectedId: GAMMA.row.id,
					message: { text: "Renamed to gamma", severity: "info" },
				})
				send({ kind: "nodes", nodes: [BETA] })
				expect(textOf(panel)).toContain("Renamed to gamma")
				expect(textOf(panel)).not.toContain(WORKSPACE_GONE)
			})

			it("says nothing on the create row", () => {
				const { panel, send } = fed([BETA, GAMMA])
				press(panel, "k")
				send({ kind: "nodes", nodes: [GAMMA] })
				expect(textOf(panel)).not.toContain(WORKSPACE_GONE)
			})

			it("says nothing in an empty list", () => {
				const { panel, send } = fed([])
				send({ kind: "nodes", nodes: [BETA] })
				expect(textOf(panel)).not.toContain(WORKSPACE_GONE)
			})

			it("goes away on the next key", () => {
				const { panel, send } = fed([BETA, GAMMA])
				press(panel, "j")
				send({ kind: "nodes", nodes: [BETA] })
				press(panel, "j")
				expect(textOf(panel)).not.toContain(WORKSPACE_GONE)
			})

			it("keeps the height", () => {
				const { panel, send } = fed([BETA, GAMMA])
				const before = panel.render(80).length
				press(panel, "j")
				send({ kind: "nodes", nodes: [BETA] })
				expect(panel.render(80).length).toBe(before)
			})
		})

		it("keeps the details open while the selected workspace stays listed", () => {
			const { panel, send } = fed([BETA, GAMMA])
			press(panel, "i")
			send({ kind: "nodes", nodes: [SETTLED_ALPHA, { ...BETA, row: { ...BETA.row, host: "new.example" } }] })
			expect(textOf(panel)).toMatch(/Host\s+new\.example/)
		})

		it("closes the details when the selected workspace is gone", () => {
			const { panel, send } = fed([BETA, GAMMA])
			press(panel, "i")
			expect(textOf(panel)).toContain("workspace: beta")
			send({ kind: "nodes", nodes: [GAMMA] })
			expect(textOf(panel)).not.toContain("workspace: gamma")
			expect(selectedLine(panel)).toContain("gamma")
		})

		it("closes the session details when the shown workspace is gone", async () => {
			const { panel, send, loads } = fed([SETTLED_ALPHA, BETA])
			press(panel, RIGHT)
			loads[0]?.resolve(CHATS)
			await tick()
			press(panel, "i")
			expect(textOf(panel)).toContain("session: tmux-a")
			send({ kind: "nodes", nodes: [BETA] })
			expect(textOf(panel)).not.toContain("session: tmux-a")
			expect(textOf(panel)).toContain(WORKSPACE_GONE)
		})

		it("keeps the create row selected", () => {
			const { panel, send } = fed([BETA])
			press(panel, "k")
			expect(selectedLine(panel)).toContain(CREATE_ROW)
			send({ kind: "nodes", nodes: [SETTLED_ALPHA, BETA] })
			expect(selectedLine(panel)).toContain(CREATE_ROW)
			expect(textOf(panel)).not.toContain(WORKSPACE_GONE)
		})

		it("shows (no workspaces) when the fresh list is empty, and c still creates", () => {
			const { panel, send, done } = fed([BETA])
			send({ kind: "nodes", nodes: [] })
			expect(textOf(panel)).toContain("(no workspaces)")
			expect(selectedLine(panel)).toContain(CREATE_ROW)
			press(panel, "c")
			expect(done).toHaveBeenCalledWith({ action: "create-workspace" })
		})

		it("goes back to the workspaces with a message when the shown workspace is gone", () => {
			const { panel, send, loads } = fed([SETTLED_ALPHA, BETA])
			press(panel, RIGHT)
			expect(textOf(panel)).toContain("Remote workspace: alpha")
			send({ kind: "nodes", nodes: [BETA] })
			const text = textOf(panel)
			expect(text).toContain("Remote workspaces")
			expect(WORKSPACE_GONE).toBe("This workspace no longer exists.")
			expect(text).toContain(WORKSPACE_GONE)
			expect(lineWith(panel, WORKSPACE_GONE)).toContain(testTheme.fg("warning", WORKSPACE_GONE))
			expect(selectedLine(panel)).toContain("beta")
			expect(loads[0]?.signal.aborted).toBe(true)
		})

		it("stays on the sessions of a workspace that is still listed, and shows its new name", () => {
			const { panel, send } = fed([SETTLED_ALPHA, BETA])
			press(panel, RIGHT)
			send({ kind: "nodes", nodes: [{ ...SETTLED_ALPHA, row: { ...SETTLED_ALPHA.row, name: "alpha-2" } }, BETA] })
			expect(textOf(panel)).toContain("Remote workspace: alpha-2")
			press(panel, LEFT)
			expect(selectedLine(panel)).toContain("alpha-2")
		})

		it("forgets the chats of a workspace that left the list", async () => {
			const { panel, send, loads, loadChats } = fed([SETTLED_ALPHA, BETA])
			press(panel, RIGHT)
			loads[0]?.resolve(CHATS)
			await tick()
			press(panel, LEFT)
			send({ kind: "nodes", nodes: [BETA] })
			send({ kind: "nodes", nodes: [SETTLED_ALPHA, BETA] })
			press(panel, "k", RIGHT)
			expect(loadChats).toHaveBeenCalledTimes(2)
		})

		it("shows the probed sessions when the probe of the shown workspace settles, and keeps the load", () => {
			const { panel, send, loadChats } = fed([PENDING_ALPHA])
			press(panel, RIGHT)
			expect(textOf(panel)).not.toContain("tmux-a")
			send({ kind: "node", node: SETTLED_ALPHA })
			expect(textOf(panel)).toContain("tmux-a")
			expect(selectedLine(panel)).toContain("tmux-a")
			expect(loadChats).toHaveBeenCalledTimes(1)
		})

		it("starts the chat load when the shown workspace turns out to be running", () => {
			const failedFirst = { ...PENDING_ALPHA, pending: undefined, unreachable: true }
			const { panel, send, loadChats } = fed([PENDING_ALPHA])
			press(panel, RIGHT)
			// The load was cancelled: as if it had not started.
			press(panel, LEFT)
			send({ kind: "node", node: failedFirst })
			press(panel, RIGHT)
			expect(loadChats).toHaveBeenCalledTimes(1)
			expect(textOf(panel)).toContain("Remote workspaces")
			send({ kind: "node", node: SETTLED_ALPHA })
			press(panel, RIGHT)
			expect(loadChats).toHaveBeenCalledTimes(2)
		})

		it("shows a message sent through the feed until the next key", () => {
			const { panel, send } = fed([BETA])
			send({
				kind: "message",
				message: { text: "Could not refresh the list: down. It may be out of date.", severity: "warning" },
			})
			expect(textOf(panel)).toContain("Could not refresh the list: down. It may be out of date.")
			press(panel, "j")
			expect(textOf(panel)).not.toContain("Could not refresh the list")
		})

		it("unsubscribes when it closes", () => {
			const { panel, send, unsubscribe, done } = fed([BETA])
			press(panel, ESC)
			expect(done).toHaveBeenCalledWith(undefined)
			expect(unsubscribe).toHaveBeenCalledTimes(1)
			send({ kind: "message", message: { text: "late", severity: "info" } })
			expect(textOf(panel)).not.toContain("late")
		})

		it("unsubscribes when it is disposed", () => {
			const { panel, unsubscribe } = fed([BETA])
			panel.dispose()
			panel.dispose()
			expect(unsubscribe).toHaveBeenCalledTimes(1)
		})

		it("subscribes after it is ready, so updates handed over at once apply", () => {
			const feed = {
				subscribe: (next: (update: PanelUpdate) => void) => {
					next({ kind: "node", node: SETTLED_ALPHA })
					return () => {}
				},
			}
			const { panel } = makePanel([PENDING_ALPHA], { start: { feed } })
			expect(textOf(panel)).toMatch(/alpha ›\s+1\s+Active/)
		})

		it("keeps the height while pending and after the updates", () => {
			for (const width of [20, 60, 120]) {
				const { panel, send } = fed([PENDING_ALPHA, BETA])
				const height = panel.render(width).length
				send({ kind: "node", node: SETTLED_ALPHA })
				expect(panel.render(width).length).toBe(height)
				send({
					kind: "message",
					message: { text: "Could not refresh the list: down. It may be out of date.", severity: "warning" },
				})
				expect(panel.render(width).length).toBe(height)
				send({ kind: "nodes", nodes: [] })
				expect(panel.render(width).length).toBe(height)
			}
		})

		describe("chats kimchi already has", () => {
			it("shows them at once with no note while they refresh, then shows the fresh rows", async () => {
				const cachedChats = vi.fn((id: string) => (id === "ws-a" ? CHATS : undefined))
				const { panel, loads } = fed([SETTLED_ALPHA], { cachedChats })
				press(panel, RIGHT)
				expect(cachedChats).toHaveBeenCalledWith("ws-a")
				let text = textOf(panel)
				expect(text).toContain("Fix the build")
				expect(text).not.toContain("tmux-a")
				expect(text).not.toContain(LOADING_SESSIONS_NOTE)
				expect(selectedLine(panel)).toContain("Fix the build")
				expect(loads).toHaveLength(1)

				loads[0]?.resolve(FRESH)
				await tick()
				text = textOf(panel)
				expect(text).toContain("Plan the release")
				expect(text).not.toContain(LOADING_SESSIONS_NOTE)
				expect(selectedLine(panel)).toContain("Fix the build")
			})

			it("keeps the rows and shows why when the refresh fails, and → tries again", async () => {
				const { panel, loads, loadChats } = fed([SETTLED_ALPHA], { cachedChats: () => CHATS })
				press(panel, RIGHT)
				loads[0]?.reject(new Error("no such store."))
				await tick()
				const text = textOf(panel)
				expect(text).toContain("Fix the build")
				expect(text).toContain(chatsFailedNote("no such store."))
				expect(text).not.toContain(RESUME_ROW)
				press(panel, LEFT, RIGHT)
				expect(loadChats).toHaveBeenCalledTimes(2)
				expect(textOf(panel)).toContain("Fix the build")
				expect(textOf(panel)).not.toContain(LOADING_SESSIONS_NOTE)
				expect(textOf(panel)).not.toContain(chatsFailedNote("no such store."))
			})

			it("keeps the rows when ← stops the refresh, and refreshes again on the next →", () => {
				const { panel, loads, loadChats } = fed([SETTLED_ALPHA], { cachedChats: () => CHATS })
				press(panel, RIGHT, LEFT)
				expect(loads[0]?.signal.aborted).toBe(true)
				press(panel, RIGHT)
				expect(textOf(panel)).toContain("Fix the build")
				expect(textOf(panel)).not.toContain(LOADING_SESSIONS_NOTE)
				expect(loadChats).toHaveBeenCalledTimes(2)
			})

			it("says that it loads while it refreshes a kept list with no rows", () => {
				const empty = node({ row: { id: "ws-a", name: "alpha", status: "active", sessionCount: 0 } })
				const { panel, loads } = fed([empty], { cachedChats: () => ({ sessions: [], saved: [] }) })
				press(panel, RIGHT)
				expect(loads).toHaveLength(1)
				expect(textOf(panel)).toContain(LOADING_SESSIONS_NOTE)
				expect(textOf(panel)).not.toContain(NO_SESSIONS_NOTE)
			})

			it("says that nothing matches while shown rows refresh", () => {
				const { panel } = fed([SETTLED_ALPHA], { cachedChats: () => CHATS })
				press(panel, RIGHT, "/", "z", "z", "z")
				const text = textOf(panel)
				expect(text).toContain("No sessions match.")
				expect(text).not.toContain(LOADING_SESSIONS_NOTE)
			})

			it("does not ask for the chats again once they loaded in this panel", async () => {
				const cachedChats = vi.fn(() => CHATS)
				const { panel, loads, loadChats } = fed([SETTLED_ALPHA], { cachedChats })
				press(panel, RIGHT)
				loads[0]?.resolve(FRESH)
				await tick()
				press(panel, LEFT, RIGHT)
				expect(loadChats).toHaveBeenCalledTimes(1)
				expect(cachedChats).toHaveBeenCalledTimes(1)
				expect(textOf(panel)).toContain("Plan the release")
			})

			it("loads as before when kimchi has none", () => {
				const { panel } = fed([SETTLED_ALPHA], { cachedChats: () => undefined })
				press(panel, RIGHT)
				expect(textOf(panel)).toContain("tmux-a")
				expect(textOf(panel)).toContain(LOADING_SESSIONS_NOTE)
			})

			it("keeps the height while it refreshes and after a failed refresh", async () => {
				const { panel, loads } = fed([SETTLED_ALPHA], { cachedChats: () => CHATS })
				const height = panel.render(60).length
				press(panel, RIGHT)
				expect(panel.render(60).length).toBe(height)
				loads[0]?.reject(new Error("a long reason that wraps over more than one line of the narrow panel"))
				await tick()
				expect(panel.render(60).length).toBe(height)
			})
		})
	})

	describe("the wake row", () => {
		const SLEEPY = node({ row: { id: "ws-z", name: "sleepy", status: "hibernated", sessionCount: "?" } })
		const STARTING = node({ row: { id: "ws-z", name: "sleepy", status: "starting", sessionCount: "?" } })
		const WOKEN = node({
			row: { id: "ws-z", name: "sleepy", status: "active", sessionCount: 1 },
			sessions: [session({ workspaceId: "ws-z", sessionName: "tmux-z" })],
			keeper: "tmux",
		})
		const WOKEN_CHATS: WorkspaceChats = {
			sessions: [session({ workspaceId: "ws-z", sessionName: "tmux-z", title: "Fix the build" })],
			saved: [
				{
					workspaceId: "ws-z",
					workspaceName: "sleepy",
					chatId: "c-z",
					title: "Plan the release",
					cwd: "/home/sandbox",
				},
			],
		}
		const tick = () => new Promise((r) => setTimeout(r, 0))

		/** A panel whose wakes and chat loads the test settles itself. */
		function wakeable(nodes: RemoteWorkspaceNode[] = [SLEEPY], opts: { termRows?: number } = {}) {
			const wakes: {
				node: RemoteWorkspaceNode
				signal: AbortSignal
				resolve(node: RemoteWorkspaceNode): Promise<void>
				reject(err: unknown): Promise<void>
			}[] = []
			const wake = vi.fn((n: RemoteWorkspaceNode, signal: AbortSignal) => {
				const { promise, resolve, reject } = deferred<RemoteWorkspaceNode>()
				wakes.push({
					node: n,
					signal,
					resolve: async (woken) => {
						resolve(woken)
						await tick()
					},
					reject: async (err) => {
						reject(err)
						await tick()
					},
				})
				return promise
			})
			const loads: { node: RemoteWorkspaceNode; resolve(chats: WorkspaceChats): Promise<void> }[] = []
			const loadChats = vi.fn((n: RemoteWorkspaceNode) => {
				const { promise, resolve } = deferred<WorkspaceChats>()
				loads.push({
					node: n,
					resolve: async (chats) => {
						resolve(chats)
						await tick()
					},
				})
				return promise
			})
			// A fresh list or a probe can reach the panel while a wake runs.
			let listener: ((update: PanelUpdate) => void) | undefined
			const feed = {
				subscribe: (next: (update: PanelUpdate) => void) => {
					listener = next
					return () => {
						listener = undefined
					}
				},
			}
			const send = (update: PanelUpdate) => listener?.(update)
			const made = makePanel(nodes, { start: { wake, loadChats, feed }, termRows: opts.termRows })
			return { ...made, wake, wakes, loads, send }
		}

		it("shows the hibernated note, the wake row and the new row, with the wake row selected", () => {
			const { panel, wake } = wakeable()
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(selectedLine(panel)).toContain(`> ${WAKE_ROW}`)
			expect(text).not.toContain(`+ ${WAKE_ROW}`)
			expect(text.indexOf(WAKE_ROW)).toBeLessThan(text.indexOf(NEW_SESSION_ROW))
			expect(text).not.toContain(RESUME_ROW)
			expect(lineWith(panel, HIBERNATED_NOTE)).toContain(testTheme.fg("dim", `  ${HIBERNATED_NOTE}`))
			expect(lineWith(panel, WAKE_ROW)).toContain(testTheme.fg("accent", WAKE_ROW))
			// `→` alone never wakes the workspace.
			expect(wake).not.toHaveBeenCalled()
		})

		it("shows the starting words for a starting workspace", () => {
			const { panel } = wakeable([STARTING])
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(selectedLine(panel)).toContain(`> ${WAIT_ROW}`)
			expect(text).toContain(STARTING_NOTE)
			expect(text).not.toContain(WAKE_ROW)
			expect(text).not.toContain(RESUME_ROW)
		})

		it("names the keys of the wake row in its hint", () => {
			const { panel } = wakeable()
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(text).toContain("←: workspaces  enter: resume  n: new session  /: search")
			expect(text).toContain("esc: back")
			press(panel, "j")
			expect(textOf(panel)).toContain(NEW_SESSION_HINT_1)
		})

		it("leaves out enter: resume while the wake runs, and shows it again after a failure", async () => {
			const { panel, wakes } = wakeable()
			press(panel, RIGHT, ENTER)
			let text = textOf(panel)
			expect(text).toContain("←: workspaces  n: new session  /: search")
			expect(text).toContain("esc: back")
			expect(text).not.toContain("enter: resume")
			await wakes[0]?.reject(new Error("boom"))
			text = textOf(panel)
			expect(text).toContain("←: workspaces  enter: resume  n: new session  /: search")
		})

		it("keeps the wake row and the waking note when a fresh list calls the workspace active", async () => {
			const { panel, wakes, loads, send } = wakeable()
			press(panel, RIGHT, ENTER)
			const activeRow = { ...SLEEPY, row: { ...SLEEPY.row, status: "active" as const, sessionCount: 0 } }
			send({ kind: "nodes", nodes: [activeRow] })
			let text = textOf(panel)
			expect(selectedLine(panel)).toContain(WAKE_ROW)
			expect(text).toContain(WAKING_NOTE)
			expect(text).not.toContain(NO_SESSIONS_NOTE)
			expect(text).not.toContain("enter: resume")
			// A probe answer must not start a second chat load beside the wake's own.
			send({ kind: "node", node: { ...WOKEN, sessions: [] } })
			expect(textOf(panel)).toContain(WAKING_NOTE)
			expect(loads).toHaveLength(0)
			await wakes[0]?.resolve(WOKEN)
			expect(loads).toHaveLength(1)
			expect(loads[0]?.node).toBe(WOKEN)
			await loads[0]?.resolve(WOKEN_CHATS)
			text = textOf(panel)
			expect(text).not.toContain(WAKE_ROW)
			expect(text).toContain("Fix the build")
		})

		it("drops the wake row when a fresh list calls the workspace active after a failed wake", async () => {
			const { panel, wakes, send } = wakeable()
			press(panel, RIGHT, ENTER)
			await wakes[0]?.reject(new Error("boom"))
			send({ kind: "nodes", nodes: [{ ...SLEEPY, row: { ...SLEEPY.row, status: "active" as const } }] })
			const text = textOf(panel)
			expect(text).not.toContain(WAKE_ROW)
			expect(text).not.toContain("boom")
		})

		it("keeps the wake row while searching", () => {
			const { panel } = wakeable()
			press(panel, RIGHT, "/", "x", "y", "z")
			expect(textOf(panel)).toContain(WAKE_ROW)
			press(panel, ENTER)
			expect(textOf(panel)).toContain(WAKING_NOTE)
		})

		it("wakes once on Enter and shows the waking note, without closing the panel", () => {
			const { panel, wake, wakes, done } = wakeable()
			press(panel, RIGHT, ENTER)
			expect(wake).toHaveBeenCalledTimes(1)
			expect(wakes[0]?.node).toBe(SLEEPY)
			expect(wakes[0]?.signal.aborted).toBe(false)
			const text = textOf(panel)
			expect(text).toContain(WAKING_NOTE)
			expect(text).not.toContain(HIBERNATED_NOTE)
			expect(selectedLine(panel)).toContain(WAKE_ROW)
			press(panel, ENTER)
			expect(wake).toHaveBeenCalledTimes(1)
			expect(done).not.toHaveBeenCalled()
		})

		it("shows the waiting note for a starting workspace", () => {
			const { panel } = wakeable([STARTING])
			press(panel, RIGHT, ENTER)
			expect(textOf(panel)).toContain(WAITING_NOTE)
			expect(textOf(panel)).not.toContain(STARTING_NOTE)
		})

		it("keeps the other keys working while it wakes", () => {
			const { panel, done } = wakeable()
			press(panel, RIGHT, ENTER, "j")
			expect(selectedLine(panel)).toContain(NEW_SESSION_ROW)
			expect(textOf(panel)).toContain(WAKING_NOTE)
			press(panel, "n")
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: SLEEPY })
		})

		it("'n' on the wake row starts a new session, as before", () => {
			const { panel, done, wake } = wakeable()
			press(panel, RIGHT, "n")
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: SLEEPY })
			expect(wake).not.toHaveBeenCalled()
		})

		it("fills in the sessions and saved chats after the wake, and the workspace reads Active", async () => {
			const { panel, wakes, loads, tui, done } = wakeable()
			press(panel, RIGHT, ENTER)
			tui.requestRender.mockClear()
			await wakes[0]?.resolve(WOKEN)
			expect(tui.requestRender).toHaveBeenCalled()
			expect(loads).toHaveLength(1)
			expect(loads[0]?.node).toBe(WOKEN)
			let text = textOf(panel)
			expect(text).not.toContain(WAKE_ROW)
			expect(text).not.toContain(WAKING_NOTE)
			expect(text).toContain(LOADING_SESSIONS_NOTE)
			expect(text).toContain("tmux-z")
			await loads[0]?.resolve(WOKEN_CHATS)
			text = textOf(panel)
			expect(text).toContain("Fix the build")
			expect(text).toContain("Plan the release")
			expect(selectedLine(panel)).toContain("Fix the build")
			press(panel, LEFT)
			const row = stripTerminalSequences(lineWith(panel, "sleepy"))
			expect(row).toContain("Active")
			expect(row).toMatch(/sleepy ›\s+1\s/)
			expect(done).not.toHaveBeenCalled()
		})

		it("shows why the wake failed, keeps the row, and tries again on Enter", async () => {
			const { panel, wake, wakes } = wakeable()
			press(panel, RIGHT, ENTER)
			await wakes[0]?.reject(new Error("Authentication failed: 403."))
			const note = wakeFailedNote("Authentication failed: 403")
			expect(note).toBe("Could not resume the workspace: Authentication failed: 403. Press Enter to try again.")
			expect(textOf(panel)).toContain(note)
			expect(selectedLine(panel)).toContain(WAKE_ROW)
			expect(stripTerminalSequences(lineWith(panel, WAKE_ROW))).not.toContain("+")
			press(panel, ENTER)
			expect(wake).toHaveBeenCalledTimes(2)
			expect(textOf(panel)).toContain(WAKING_NOTE)
			expect(textOf(panel)).not.toContain(note)
			await wakes[1]?.resolve(WOKEN)
			expect(textOf(panel)).toContain("tmux-z")
		})

		it("cleans escape codes out of the failure reason", async () => {
			const { panel, wakes } = wakeable()
			press(panel, RIGHT, ENTER)
			await wakes[0]?.reject(new Error("bad \x1b[31mred\x1b[0m answer"))
			expect(textOf(panel)).toContain(wakeFailedNote("bad red answer"))
		})

		it("reports a woken workspace that kimchi cannot reach as a failed wake", async () => {
			const { panel, wakes, loads } = wakeable()
			press(panel, RIGHT, ENTER)
			await wakes[0]?.resolve({ ...WOKEN, sessions: [], unreachable: true })
			expect(textOf(panel)).toContain(wakeFailedNote(WOKEN_UNREACHABLE))
			expect(selectedLine(panel)).toContain(WAKE_ROW)
			expect(loads).toHaveLength(0)
		})

		it.each([
			["←", LEFT],
			["Esc", ESC],
			["Ctrl+C", CTRL_C],
		])("%s during the wake stops waiting, and a late result is ignored", async (_name, key) => {
			const { panel, wakes, loads, done } = wakeable()
			press(panel, RIGHT, ENTER, key)
			expect(wakes[0]?.signal.aborted).toBe(true)
			expect(textOf(panel)).toContain("Remote workspaces")
			await wakes[0]?.resolve(WOKEN)
			expect(loads).toHaveLength(0)
			expect(stripTerminalSequences(lineWith(panel, "sleepy"))).toContain("Hibernated")
			press(panel, RIGHT)
			expect(textOf(panel)).toContain(HIBERNATED_NOTE)
			expect(textOf(panel)).not.toContain(WAKING_NOTE)
			expect(selectedLine(panel)).toContain(WAKE_ROW)
			expect(done).not.toHaveBeenCalled()
		})

		it("ignores a late failure after going back", async () => {
			const { panel, wakes } = wakeable()
			press(panel, RIGHT, ENTER, LEFT)
			await wakes[0]?.reject(new Error("boom"))
			press(panel, RIGHT)
			expect(textOf(panel)).toContain(HIBERNATED_NOTE)
			expect(textOf(panel)).not.toContain("boom")
		})

		it("forgets a failure after going back, so the next visit starts fresh", async () => {
			const { panel, wakes } = wakeable()
			press(panel, RIGHT, ENTER)
			await wakes[0]?.reject(new Error("boom"))
			press(panel, LEFT, RIGHT)
			expect(textOf(panel)).toContain(HIBERNATED_NOTE)
			expect(textOf(panel)).not.toContain("boom")
		})

		it("stops waiting when the panel closes", async () => {
			const { panel, wakes, tui } = wakeable()
			press(panel, RIGHT, ENTER)
			panel.dispose()
			expect(wakes[0]?.signal.aborted).toBe(true)
			tui.requestRender.mockClear()
			await wakes[0]?.resolve(WOKEN)
			expect(tui.requestRender).not.toHaveBeenCalled()
		})

		it("stops waiting when an action closes the panel", () => {
			const { panel, wakes, done } = wakeable()
			press(panel, RIGHT, ENTER, "n")
			expect(done).toHaveBeenCalledWith({ action: "new-session", node: SLEEPY })
			expect(wakes[0]?.signal.aborted).toBe(true)
		})

		it("shows the resume row and no wake row without a wake function", () => {
			const { panel, done } = makePanel([SLEEPY])
			press(panel, RIGHT)
			const text = textOf(panel)
			expect(text).toContain(RESUME_ROW)
			expect(text).not.toContain(WAKE_ROW)
			press(panel, "j", ENTER)
			expect(done).toHaveBeenCalledWith({ action: "resume-chat", node: SLEEPY })
		})

		it("offers no wake row for a running workspace", () => {
			const { panel } = wakeable([WOKEN])
			press(panel, RIGHT)
			expect(textOf(panel)).not.toContain(WAKE_ROW)
		})

		it("wraps the long notes in an 80-column terminal", async () => {
			const { panel, wakes } = wakeable()
			press(panel, RIGHT)
			const flat = () => textOf(panel, 64).replace(/[│\s]+/g, " ")
			expect(flat()).toContain(HIBERNATED_NOTE)
			press(panel, ENTER)
			expect(flat()).toContain(WAKING_NOTE)
			await wakes[0]?.reject(new Error("The workspace did not start in time. Try again from /remote-workspaces."))
			expect(flat()).toContain(
				wakeFailedNote("The workspace did not start in time. Try again from /remote-workspaces."),
			)
		})

		for (const width of [1, 10, 40, 64, 96]) {
			for (const termRows of [5, 14, 30]) {
				it(`keeps the height in every wake state at ${width}x${termRows}`, async () => {
					const { panel, wakes, loads } = wakeable([SLEEPY], { termRows })
					const height = panel.render(width).length
					const check = () => {
						const lines = panel.render(width)
						expect(lines.length).toBe(height)
						for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
					}
					press(panel, RIGHT)
					check()
					press(panel, ENTER)
					// The wake row's running hint has fewer keys; the height must not move.
					expect(panel.render(120).map(stripTerminalSequences).join("\n")).not.toContain("enter: resume")
					check()
					await wakes[0]?.reject(new Error("a long reason ".repeat(20)))
					check()
					press(panel, "j")
					check()
					press(panel, "k", ENTER)
					check()
					await wakes[1]?.resolve(WOKEN)
					check()
					await loads[0]?.resolve(WOKEN_CHATS)
					check()
					press(panel, LEFT)
					check()
				})
			}
		}
	})

	describe("direct instantiation", () => {
		it("can be constructed without the helper", () => {
			const tui = { requestRender: vi.fn(), terminal: { rows: 24, cols: 80 } }
			const done = vi.fn()
			const panel = new RemoteWorkspacePanel(treeNodes, tui, testTheme, done)
			expect(panel.render(80).length).toBeGreaterThan(0)
		})
	})

	describe("narrow terminals", () => {
		const longNodes = [node({ row: { id: "ws-long-1", name: "abcdefghijklmnop", status: "active", sessionCount: 3 } })]
		const header = (panel: RemoteWorkspacePanel, width: number) =>
			panel
				.render(width)
				.map(stripTerminalSequences)
				.find((l) => l.includes("WORKSPACE") || l.includes("WORKSP")) ?? ""

		it("shows every column when there is room", () => {
			const { panel } = makePanel(longNodes)
			expect(header(panel, 60)).toMatch(/WORKSPACE\s+RUNNING SESSIONS\s+STATUS\s+CREATED/)
		})

		it("drops CREATED first", () => {
			const { panel } = makePanel(longNodes)
			const h = header(panel, 48)
			expect(h).toContain("STATUS")
			expect(h).toContain("RUNNING SESSIONS")
			expect(h).not.toContain("CREATED")
		})

		it("drops STATUS next", () => {
			const { panel } = makePanel(longNodes)
			const h = header(panel, 40)
			expect(h).toContain("RUNNING SESSIONS")
			expect(h).not.toContain("STATUS")
		})

		it("drops RUNNING SESSIONS last, then truncates the name and keeps the '›' marker", () => {
			const { panel } = makePanel(longNodes)
			const h = header(panel, 18)
			expect(h).not.toContain("RUNNING")
			const row = selectedLine(panel, 18) ?? ""
			expect(row).toContain("…")
			expect(row).toContain("›")
		})

		it("drops session-level columns in the same order", () => {
			const { panel } = makePanel([node({ sessions: [session({ sessionName: "a-long-session-name" })] })])
			press(panel, RIGHT)
			const at = (width: number) =>
				panel
					.render(width)
					.map(stripTerminalSequences)
					.find((l) => l.includes("SESSION")) ?? ""
			expect(at(80)).toMatch(/SESSION\s+FOLDER\s+STATUS\s+LAST ACTIVE/)
			expect(at(50)).toMatch(/SESSION\s+FOLDER\s+STATUS/)
			expect(at(50)).not.toContain("LAST")
			expect(at(40)).not.toContain("FOLDER")
			expect(at(40)).toContain("STATUS")
			expect(at(40)).not.toContain("LAST")
			expect(at(24)).not.toContain("STATUS")
		})

		it("wraps the hint onto more lines instead of cutting it", () => {
			const { panel } = makePanel()
			const text = textOf(panel, 40)
			for (const segment of [
				"enter: open shell",
				"→: sessions",
				"n: new session",
				"c: create",
				"/: search",
				"i: details",
				"d: delete",
				"r: rename",
				"esc: close",
			]) {
				expect(text).toContain(segment)
			}
		})

		// Regression: border title math produced a negative "─".repeat count
		// below the title width, crashing with RangeError.
		for (const width of [1, 2, 3, 4, 5, 8, 10, 16, 20, 24, 40, 60, 80, 120]) {
			it(`renders every state without crashing or overflowing at width ${width}`, () => {
				const { panel } = makePanel([
					...treeNodes,
					node({ row: { id: "ws-x", name: "gamma", status: "hibernated", sessionCount: "?" } }),
				])
				const check = () => {
					let lines: string[] = []
					expect(() => {
						lines = panel.render(width)
					}).not.toThrow()
					for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				}
				check()
				press(panel, "/", "a")
				check()
				press(panel, ESC, "i")
				check()
				press(panel, "i", RIGHT)
				check()
				press(panel, "i")
				check()
				press(panel, ESC, LEFT, "j", "j", RIGHT)
				check()
			})
		}
	})
})
