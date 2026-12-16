import { beforeEach, describe, expect, it, vi } from "vitest"

const { pickMock, startNewSessionMock, openShellMock, openCreateWizardMock, attachSessionMock, openSavedChatMock } =
	vi.hoisted(() => ({
		pickMock: vi.fn(),
		startNewSessionMock: vi.fn(),
		openShellMock: vi.fn(),
		openCreateWizardMock: vi.fn(),
		attachSessionMock: vi.fn(),
		openSavedChatMock: vi.fn(),
	}))

vi.mock("./browser/panel.js", async (importOriginal) => ({
	...(await importOriginal<typeof PanelModule>()),
	pickRemoteWorkspace: pickMock,
}))
vi.mock("./new-session.js", async (importOriginal) => ({
	...(await importOriginal<typeof NewSessionModule>()),
	startNewSession: startNewSessionMock,
	attachSession: attachSessionMock,
	openSavedChat: openSavedChatMock,
}))
vi.mock("./shell.js", () => ({ openShell: openShellMock }))
vi.mock("./wizard/open.js", () => ({ openCreateWizard: openCreateWizardMock }))

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { type QuotaUsage, RemoteAuthError, RemoteQuotaError, type WorkspaceStatus } from "../../sandbox/cloud/types.js"
import { createContext } from "../__mocks__/context.js"
import { createFakeRemoteWorkspaceService } from "../__mocks__/remote-workspace-service.js"
import { TeleportRefusal } from "../teleport/commands/errors.js"
import type { TeleportContext } from "../teleport/types.js"
import type * as PanelModule from "./browser/panel.js"
import type { RemoteWorkspaceResult } from "./browser/panel.js"
import { LOADING_TEXT, LOADING_WIDGET, resetLastWorkspace, runRemoteWorkspace } from "./flow.js"
import { keptChats, keptNodes, keptTitles, resetListingCache } from "./listing.js"
import type * as NewSessionModule from "./new-session.js"
import type { RemoteSessionNode, RemoteWorkspaceNode, SavedChatNode } from "./service.js"
import { KeeperError } from "./sessions/keeper.js"

function makeCtx(): { ctx: TeleportContext; ui: ExtensionUIContext } {
	const { ui } = createContext({ cwd: "/work/proj" })
	return { ctx: { credentials: { token: "tok" }, endpoint: "http://api", cwd: "/work/proj", mode: "tui", ui }, ui }
}

function session(over: Partial<RemoteSessionNode> = {}): RemoteSessionNode {
	return {
		workspaceId: "w-1",
		workspaceName: "alpha",
		sessionName: "s-1",
		clientConnected: true,
		...over,
	}
}

function workspace(
	over: {
		id?: string
		name?: string
		displayName?: string
		status?: WorkspaceStatus
		sessionCount?: number | "?" | "-"
	} = {},
) {
	const node: RemoteWorkspaceNode = {
		row: {
			id: over.id ?? "w-1",
			name: over.name ?? "alpha",
			displayName: over.displayName,
			status: over.status ?? "active",
			sessionCount: over.sessionCount ?? 0,
		},
		sessions: [],
		unreachable: false,
	}
	return node
}

const ALPHA = workspace()

/** Picks the delete or stop option, which must be the second one: Cancel comes first. */
function chooseDelete(ui: ExtensionUIContext): void {
	vi.mocked(ui.select).mockImplementation(async (_title, options) => options[1])
}

beforeEach(() => {
	resetLastWorkspace()
	resetListingCache()
	pickMock.mockReset().mockResolvedValue(undefined)
	startNewSessionMock.mockReset().mockResolvedValue(undefined)
	openShellMock.mockReset().mockResolvedValue(undefined)
	openCreateWizardMock.mockReset().mockResolvedValue({ kind: "handed-off" })
	attachSessionMock.mockReset().mockResolvedValue("attached")
	openSavedChatMock.mockReset().mockResolvedValue("opened")
})

describe("runRemoteWorkspace: loading", () => {
	it("refuses when the credentials cannot be verified, and lists nothing", async () => {
		const service = createFakeRemoteWorkspaceService({ failures: { identity: new Error("401 bad key") } })
		const { ctx, ui } = makeCtx()
		await expect(runRemoteWorkspace(ctx, service)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith("Could not verify your credentials: 401 bad key", "error")
		expect(ui.setWidget).toHaveBeenNthCalledWith(1, LOADING_WIDGET, [LOADING_TEXT])
		expect(ui.setWidget).toHaveBeenLastCalledWith(LOADING_WIDGET, undefined)
		expect(service.callsTo("listWorkspaces")).toEqual([])
		expect(pickMock).not.toHaveBeenCalled()
	})

	it("refuses when the list fails and does not open the browser", async () => {
		const service = createFakeRemoteWorkspaceService({ failures: { listWorkspaces: new Error("500 down") } })
		const { ctx, ui } = makeCtx()
		await expect(runRemoteWorkspace(ctx, service)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith("Could not list workspaces: 500 down", "error")
		expect(pickMock).not.toHaveBeenCalled()
		expect(ui.setWidget).toHaveBeenLastCalledWith(LOADING_WIDGET, undefined)
	})

	it("shows the loading line before the first backend call and clears it before the browser opens", async () => {
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		const events: string[] = []
		vi.mocked(ui.setWidget).mockImplementation((key, content) => {
			events.push(`${key}:${content === undefined ? "clear" : String(content)}`)
		})
		const identity = service.identity
		service.identity = () => {
			events.push("identity")
			return identity()
		}
		pickMock.mockImplementation(async () => {
			events.push("panel")
			return undefined
		})
		await runRemoteWorkspace(ctx, service)
		expect(events[0]).toBe(`${LOADING_WIDGET}:${LOADING_TEXT}`)
		expect(events[1]).toBe("identity")
		expect(events.at(-2)).toBe(`${LOADING_WIDGET}:clear`)
		expect(events.at(-1)).toBe("panel")
		expect(ui.setStatus).not.toHaveBeenCalled()
	})

	it("clears the loading line before the first-workspace wizard opens", async () => {
		const service = createFakeRemoteWorkspaceService({ trees: [[]] })
		const { ctx, ui } = makeCtx()
		openCreateWizardMock.mockImplementation(async () => {
			expect(ui.setWidget).toHaveBeenLastCalledWith(LOADING_WIDGET, undefined)
			return { kind: "handed-off" }
		})
		await runRemoteWorkspace(ctx, service)
		expect(openCreateWizardMock).toHaveBeenCalledTimes(1)
	})

	it("does not show the loading line again on the refresh after a rename: the kept list shows at once", async () => {
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue("renamed")
		await runRemoteWorkspace(ctx, service)
		const calls = vi.mocked(ui.setWidget).mock.calls.filter(([key]) => key === LOADING_WIDGET)
		// The credential check and the first list; the refresh shows the kept list.
		expect(calls.filter(([, content]) => content !== undefined)).toHaveLength(2)
		expect(calls.at(-1)).toEqual([LOADING_WIDGET, undefined])
		expect(pickMock).toHaveBeenCalledTimes(2)
		expect(service.callsTo("listWorkspaces")).toHaveLength(2)
	})

	it("opens the create seam for a first workspace when the list is empty, with no browser", async () => {
		const service = createFakeRemoteWorkspaceService({ trees: [[]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openCreateWizardMock).toHaveBeenCalledWith(ctx, service, {
			firstWorkspace: true,
			publish: expect.any(Function),
		})
		expect(pickMock).not.toHaveBeenCalled()
	})

	it("passes the tree and the quota to the browser", async () => {
		const quota: QuotaUsage = { userUsage: { currentSandboxes: 1, maxSandboxes: 3 } }
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]], quota })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(pickMock).toHaveBeenCalledWith(ctx, [ALPHA], expect.any(Promise), {
			loadChats: expect.any(Function),
			cachedChats: expect.any(Function),
			knownTitles: keptTitles,
			feed: expect.objectContaining({ subscribe: expect.any(Function) }),
			wake: expect.any(Function),
		})
		await expect(pickMock.mock.calls[0]?.[2]).resolves.toBe(quota)
	})

	it("still opens the browser when the quota call fails", async () => {
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]], failures: { quota: new Error("quota down") } })
		const { ctx } = makeCtx()
		await expect(runRemoteWorkspace(ctx, service)).resolves.toBeUndefined()
		await expect(pickMock.mock.calls[0]?.[2]).resolves.toBeUndefined()
	})

	it("returns when the browser is closed", async () => {
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(pickMock).toHaveBeenCalledTimes(1)
		expect(openShellMock).not.toHaveBeenCalled()
	})
})

/** Lets the promise callbacks run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve()
}

/** The next browser records what its feed sends while it is open, then closes. */
function recordFeed(result?: RemoteWorkspaceResult): PanelModule.PanelUpdate[] {
	const updates: PanelModule.PanelUpdate[] = []
	pickMock.mockImplementationOnce(async (_ctx, _nodes, _quota, start: PanelModule.PanelStart) => {
		start.feed?.subscribe((update) => updates.push(update))
		await flush()
		return result
	})
	return updates
}

describe("runRemoteWorkspace: the kept list", () => {
	const PENDING: RemoteWorkspaceNode = { ...ALPHA, row: { ...ALPHA.row, sessionCount: "?" }, pending: true }

	it("opens the browser at once with the kept list on the next command, without the loading line", async () => {
		await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		const beta = workspace({ id: "w-2", name: "beta" })
		const { ctx, ui } = makeCtx()
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA, beta]] })
		const updates = recordFeed()
		await runRemoteWorkspace(ctx, service)
		expect(pickMock.mock.calls[1]?.[1]).toEqual([ALPHA])
		expect(updates).toContainEqual({ kind: "nodes", nodes: [ALPHA, beta] })
		const shown = vi.mocked(ui.setWidget).mock.calls.filter(([key, content]) => key === LOADING_WIDGET && content)
		// Only the credential check.
		expect(shown).toHaveLength(1)
		expect(ui.setWidget).toHaveBeenLastCalledWith(LOADING_WIDGET, undefined)
	})

	it("probes the running workspaces after the browser opened and sends their counts", async () => {
		const updates = recordFeed()
		const service = createFakeRemoteWorkspaceService({ trees: [[PENDING]] })
		await runRemoteWorkspace(makeCtx().ctx, service)
		expect(pickMock.mock.calls[0]?.[1]).toEqual([PENDING])
		expect(service.callsTo("probeWorkspace")).toHaveLength(1)
		const { pending: _pending, ...settled } = PENDING
		expect(updates).toContainEqual({ kind: "node", node: settled })
	})

	it("says in the browser when the refresh of a kept list fails", async () => {
		await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		const updates = recordFeed()
		const { ctx, ui } = makeCtx()
		const service = createFakeRemoteWorkspaceService({ failures: { listWorkspaces: new Error("500 down.") } })
		await expect(runRemoteWorkspace(ctx, service)).resolves.toBeUndefined()
		expect(pickMock.mock.calls[1]?.[1]).toEqual([ALPHA])
		expect(updates).toEqual([
			{
				kind: "message",
				message: { text: "Could not refresh the list: 500 down. It may be out of date.", severity: "warning" },
			},
		])
		expect(ui.notify).not.toHaveBeenCalled()
		expect(keptNodes()).toEqual([ALPHA])
	})

	it("shows the empty browser, not the wizard, when a kept list was shown and the fresh one is empty", async () => {
		await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		const updates = recordFeed()
		await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[]] }))
		expect(openCreateWizardMock).not.toHaveBeenCalled()
		expect(updates).toEqual([{ kind: "nodes", nodes: [] }])
	})

	it("treats an empty kept list as nothing kept on the first round, so the wizard still opens", async () => {
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: ALPHA })
		const first = makeCtx()
		chooseDelete(first.ui)
		await runRemoteWorkspace(first.ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA], []] }))
		expect(keptNodes()).toEqual([])
		const { ctx, ui } = makeCtx()
		await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[]] }))
		expect(openCreateWizardMock).toHaveBeenCalledWith(ctx, expect.anything(), {
			firstWorkspace: true,
			publish: expect.any(Function),
		})
		expect(ui.setWidget).toHaveBeenCalledWith(LOADING_WIDGET, [LOADING_TEXT])
	})

	it("forgets a deleted workspace, so the next browser does not show it", async () => {
		const beta = workspace({ id: "w-2", name: "beta" })
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: ALPHA })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA, beta]] }))
		expect(pickMock.mock.calls[1]?.[1]).toEqual([beta])
	})

	it("keeps a workspace whose delete failed", async () => {
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: ALPHA })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: { deleteWorkspace: new Error("boom") },
		})
		await runRemoteWorkspace(ctx, service)
		expect(pickMock.mock.calls[1]?.[1]).toEqual([ALPHA])
	})

	/** The first browser loads the chats of alpha into memory, then picks `result`. */
	function loadThenPick(result: RemoteWorkspaceResult): void {
		pickMock.mockImplementationOnce(async (_ctx, _nodes, _quota, start: PanelModule.PanelStart) => {
			await start.loadChats?.(ALPHA, new AbortController().signal)
			expect(start.cachedChats?.("w-1")).toBeDefined()
			return result
		})
	}

	it("forgets the chats of a workspace after one of its sessions stopped", async () => {
		loadThenPick({ action: "stop-session", node: session() })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		expect(keptChats("w-1")).toBeUndefined()
		expect(keptNodes()).toEqual([ALPHA])
	})

	it("keeps the chat titles after a stop, so a failed chat list can still show them", async () => {
		const titled = session({ sessionName: "s-2", title: "Fix the build" })
		pickMock.mockImplementationOnce(async (_ctx, _nodes, _quota, start: PanelModule.PanelStart) => {
			await start.loadChats?.(ALPHA, new AbortController().signal)
			return { action: "stop-session", node: session() }
		})
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		const chats = { sessions: [session(), titled], saved: [] }
		await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]], chats }))
		expect(keptChats("w-1")).toBeUndefined()
		expect(panelStart(1).knownTitles?.("w-1")?.get("s-2")).toBe("Fix the build")
	})

	it("keeps the chats when the stop was cancelled", async () => {
		loadThenPick({ action: "stop-session", node: session() })
		await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		expect(keptChats("w-1")).toBeDefined()
	})

	it.each<RemoteWorkspaceResult>([
		{ action: "open-session", node: session() },
		{ action: "open-chat", node: { workspaceId: "w-1", workspaceName: "alpha", chatId: "c-1", cwd: "/home/sandbox" } },
		{ action: "new-session", node: ALPHA },
		{ action: "resume-chat", node: ALPHA },
	])("forgets the chats of the workspace after $action", async (result) => {
		loadThenPick(result)
		await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		expect(keptChats("w-1")).toBeUndefined()
	})

	it.each<RemoteWorkspaceResult>([
		{ action: "open-terminal", node: ALPHA },
		{ action: "rename-workspace", node: ALPHA },
	])("keeps the chats after $action", async (result) => {
		loadThenPick(result)
		await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		expect(keptChats("w-1")).toBeDefined()
	})

	describe("after a sign-in as another account", () => {
		const BETA = workspace({ id: "w-2", name: "beta" })

		it.each([
			{ change: "org", seed: { orgId: "org-other" } },
			{ change: "user", seed: { userId: "user-other" } },
		])("does not show the kept list of another $change, and waits for the fresh list", async ({ seed }) => {
			await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
			const { ctx, ui } = makeCtx()
			await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ ...seed, trees: [[BETA]] }))
			expect(pickMock.mock.calls[1]?.[1]).toEqual([BETA])
			expect(ui.setWidget).toHaveBeenCalledWith(LOADING_WIDGET, [LOADING_TEXT])
		})

		it("does not show the kept list of another endpoint", async () => {
			await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
			const { ctx } = makeCtx()
			await runRemoteWorkspace(
				{ ...ctx, endpoint: "http://other" },
				createFakeRemoteWorkspaceService({ trees: [[BETA]] }),
			)
			expect(pickMock.mock.calls[1]?.[1]).toEqual([BETA])
		})

		it("refuses, and shows nothing of the old account, when the fresh list fails", async () => {
			await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
			const { ctx, ui } = makeCtx()
			const service = createFakeRemoteWorkspaceService({
				orgId: "org-other",
				failures: { listWorkspaces: new Error("500 down") },
			})
			await expect(runRemoteWorkspace(ctx, service)).rejects.toBeInstanceOf(TeleportRefusal)
			expect(ui.notify).toHaveBeenCalledWith("Could not list workspaces: 500 down", "error")
			expect(pickMock).toHaveBeenCalledTimes(1)
			expect(keptNodes()).toBeUndefined()
		})

		it("drops the kept chats and titles of the old account", async () => {
			loadThenPick({ action: "open-terminal", node: ALPHA })
			await runRemoteWorkspace(makeCtx().ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
			expect(keptChats("w-1")).toBeDefined()
			expect(keptTitles("w-1")).toBeDefined()
			await runRemoteWorkspace(
				makeCtx().ctx,
				createFakeRemoteWorkspaceService({ orgId: "org-other", trees: [[ALPHA]] }),
			)
			expect(keptChats("w-1")).toBeUndefined()
			expect(keptTitles("w-1")).toBeUndefined()
		})
	})
})

describe("runRemoteWorkspace: actions", () => {
	it("Enter on a workspace opens a shell and ends the command", async () => {
		pickMock.mockResolvedValueOnce({ action: "open-terminal", node: workspace({ status: "hibernated" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openShellMock).toHaveBeenCalledWith(
			ctx,
			{ id: "w-1", name: "alpha", status: "hibernated" },
			expect.any(Function),
		)
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("uses the folder name for an unnamed workspace, so the wake PUT keeps a readable name", async () => {
		pickMock.mockResolvedValueOnce({ action: "open-terminal", node: workspace({ name: "" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openShellMock).toHaveBeenCalledWith(ctx, expect.objectContaining({ name: "proj" }), expect.any(Function))
	})

	it.each([
		"active",
		"hibernated",
		"starting",
	] as const)("Enter on a session in a %s workspace attaches with the parent's status, then ends the command", async (status) => {
		const parent = workspace({ status })
		const node = session({ cwd: "/home/sandbox/proj" })
		pickMock.mockResolvedValueOnce({ action: "open-session", node })
		const service = createFakeRemoteWorkspaceService({ trees: [[parent]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(attachSessionMock).toHaveBeenCalledWith(ctx, { id: "w-1", name: "alpha", status }, node, {
			onConnecting: expect.any(Function),
		})
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("attaches with the local folder name when the session's workspace has no name", async () => {
		const node = session({ workspaceName: "" })
		pickMock.mockResolvedValueOnce({ action: "open-session", node })
		const service = createFakeRemoteWorkspaceService({ trees: [[workspace({ name: "" })]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(attachSessionMock).toHaveBeenCalledWith(ctx, { id: "w-1", name: "proj", status: "active" }, node, {
			onConnecting: expect.any(Function),
		})
	})

	it("shows the refreshed browser when the session ended before the attach", async () => {
		attachSessionMock.mockResolvedValueOnce("gone")
		pickMock.mockResolvedValueOnce({ action: "open-session", node: session() })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("listWorkspaces")).toHaveLength(2)
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("resumes a saved chat in the workspace and ends the command", async () => {
		pickMock.mockResolvedValueOnce({ action: "resume-chat", node: workspace({ status: "hibernated" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(startNewSessionMock).toHaveBeenCalledWith(
			ctx,
			{ id: "w-1", name: "alpha", status: "hibernated" },
			{ resume: true, onConnecting: expect.any(Function) },
		)
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("'n' starts a new session in the workspace and ends the command", async () => {
		pickMock.mockResolvedValueOnce({ action: "new-session", node: workspace({ status: "hibernated" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(startNewSessionMock).toHaveBeenCalledWith(
			ctx,
			{ id: "w-1", name: "alpha", status: "hibernated" },
			{ onConnecting: expect.any(Function) },
		)
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("'c' opens the create seam for another workspace", async () => {
		pickMock.mockResolvedValueOnce({ action: "create-workspace" })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openCreateWizardMock).toHaveBeenCalledWith(ctx, service, {
			firstWorkspace: false,
			publish: expect.any(Function),
		})
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("renames a workspace, then shows the browser again", async () => {
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue("  renamed  ")
		await runRemoteWorkspace(ctx, service)
		expect(ui.input).toHaveBeenCalledWith("Rename alpha", "alpha")
		expect(service.callsTo("renameWorkspace")).toEqual([["w-1", "renamed"]])
		expect(ui.notify).toHaveBeenCalledWith("Renamed to renamed", "info")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	describe("after a rename, while the refresh is still running", () => {
		const running = session({ workspaceName: "alpha" })
		const saved: SavedChatNode = { workspaceId: "w-1", workspaceName: "alpha", chatId: "c-1", cwd: "/x" }

		/** Renames ALPHA to "renamed", then picks `next` from the list shown while the refresh hangs. */
		async function renameThen(next: (node: RemoteWorkspaceNode) => RemoteWorkspaceResult) {
			const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
			const list = service.listWorkspaces
			let lists = 0
			service.listWorkspaces = (signal) => (++lists === 1 ? list(signal) : new Promise(() => {}))
			const { ctx, ui } = makeCtx()
			vi.mocked(ui.input).mockResolvedValue("renamed")
			chooseDelete(ui)
			pickMock.mockResolvedValueOnce({ action: "rename-workspace", node: ALPHA })
			pickMock.mockImplementationOnce(async (_ctx, nodes: RemoteWorkspaceNode[]) => next(nodes[0] ?? ALPHA))
			await runRemoteWorkspace(ctx, service)
			return service
		}

		it("shows the new name and sends it for a new session", async () => {
			await renameThen((node) => ({ action: "new-session", node }))
			expect(pickMock.mock.calls[1]?.[1]).toMatchObject([{ row: { id: "w-1", name: "renamed" } }])
			expect(startNewSessionMock.mock.calls[0]?.[1]).toMatchObject({ id: "w-1", name: "renamed", rawName: "renamed" })
		})

		it("sends the new name for a running session and a saved chat that still hold the old one", async () => {
			await renameThen(() => ({ action: "open-session", node: running }))
			expect(attachSessionMock.mock.calls[0]?.[1]).toMatchObject({ name: "renamed", rawName: "renamed" })
			resetListingCache()
			pickMock.mockReset().mockResolvedValue(undefined)
			await renameThen(() => ({ action: "open-chat", node: saved }))
			expect(openSavedChatMock.mock.calls[0]?.[1]).toMatchObject({ name: "renamed", rawName: "renamed" })
		})

		it("sends the new name when it stops a session", async () => {
			const service = await renameThen(() => ({ action: "stop-session", node: running }))
			expect(service.callsTo("stopSession")[0]?.[0]).toMatchObject({ name: "renamed", rawName: "renamed" })
		})
	})

	it("keeps the old name when the rename fails", async () => {
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: { renameWorkspace: new Error("409 taken") },
		})
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue("renamed")
		await runRemoteWorkspace(ctx, service)
		expect(pickMock.mock.calls[1]?.[1]).toMatchObject([{ row: { name: "alpha" } }])
	})

	it("can remove a double space, which the shown name hides", async () => {
		const node = workspace({ name: "a b" })
		node.row.rawName = "a  b"
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node })
		const service = createFakeRemoteWorkspaceService({ trees: [[node]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue("a b")
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("renameWorkspace")).toEqual([["w-1", "a b"]])
	})

	it("names a workspace with spaces as typed in the rename title", async () => {
		const node = workspace({ name: "QA Test_1", displayName: "qa-test-1" })
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node })
		const service = createFakeRemoteWorkspaceService({ trees: [[node]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue(undefined)
		await runRemoteWorkspace(ctx, service)
		expect(ui.input).toHaveBeenCalledWith("Rename QA Test_1", "QA Test_1")
	})

	it("uses the SSH alias in the rename title when the workspace has no name", async () => {
		const node = workspace({ name: "", displayName: "qa-test-1" })
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node })
		const service = createFakeRemoteWorkspaceService({ trees: [[node]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue(undefined)
		await runRemoteWorkspace(ctx, service)
		expect(ui.input).toHaveBeenCalledWith("Rename qa-test-1", "")
	})

	it.each([
		["cancelled", undefined],
		["empty", "   "],
		["unchanged", "alpha"],
	])("does not rename when the input is %s", async (_label, value) => {
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue(value)
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("renameWorkspace")).toEqual([])
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("warns when the rename fails and keeps the browser", async () => {
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: { renameWorkspace: new Error("409 taken") },
		})
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue("beta")
		await runRemoteWorkspace(ctx, service)
		expect(ui.notify).toHaveBeenCalledWith("Could not rename workspace: 409 taken", "warning")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it.each([
		[0, "Delete workspace alpha?"],
		[1, "Delete workspace alpha and its 1 running session?"],
		[3, "Delete workspace alpha and its 3 running sessions?"],
		["?", "Delete workspace alpha (running session count unknown; existing sessions will be destroyed too)?"],
		["-", "Delete workspace alpha?"],
	] as const)("asks before deleting a workspace with %s sessions, Cancel first", async (count, question) => {
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: workspace({ sessionCount: count }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(ui.select).toHaveBeenCalledWith(
			`Delete workspace\n${question} Its sessions stop. You can restore it in the Kimchi console for 30 days.`,
			["Cancel", "Delete alpha"],
		)
		expect(ui.confirm).not.toHaveBeenCalled()
		expect(service.callsTo("deleteWorkspace")).toEqual([["w-1"]])
		expect(ui.notify).toHaveBeenCalledWith("Deleted alpha", "info")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("names an unnamed workspace by its alias in the delete messages", async () => {
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: workspace({ name: "", displayName: "w-1abc" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(ui.notify).toHaveBeenCalledWith("Deleted w-1abc", "info")
	})

	it.each([
		["Cancel", "Cancel"],
		["Esc", undefined],
	])("does not delete a workspace on %s, and shows the browser again", async (_label, choice) => {
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.select).mockResolvedValue(choice)
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("deleteWorkspace")).toEqual([])
		expect(ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Deleted"), "info")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("deletes the workspace once and says so", async () => {
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("deleteWorkspace")).toEqual([["w-1"]])
		expect(ui.notify).toHaveBeenCalledWith("Deleted alpha", "info")
	})

	it("warns when the workspace delete fails", async () => {
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: { deleteWorkspace: new Error("boom") },
		})
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(ui.notify).toHaveBeenCalledWith("Could not delete workspace: boom", "warning")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("shows the refreshed list without the deleted workspace", async () => {
		const beta = workspace({ id: "w-2", name: "beta" })
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA, beta], [beta]] })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("deleteWorkspace")).toEqual([["w-1"]])
		expect(service.callsTo("listWorkspaces")).toHaveLength(2)
		expect(pickMock.mock.calls[1]?.[1]).toEqual([beta])
	})

	it("keeps the empty browser after the last workspace is deleted, instead of the first-workspace hand-off", async () => {
		pickMock.mockResolvedValueOnce({ action: "delete-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA], []] })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(pickMock).toHaveBeenCalledTimes(2)
		expect(pickMock.mock.calls[1]?.[1]).toEqual([])
		expect(openCreateWizardMock).not.toHaveBeenCalled()
	})

	it("stops a session through its workspace after confirmation, then shows the browser again", async () => {
		pickMock.mockResolvedValueOnce({ action: "stop-session", node: session() })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(ui.select).toHaveBeenCalledWith(
			"Stop session\nStop session s-1 in alpha? kimchi exits. Saved chats stay in the workspace.",
			["Cancel", "Stop s-1"],
		)
		expect(service.callsTo("stopSession")).toEqual([[{ id: "w-1", name: "alpha", status: "active" }, "s-1", undefined]])
		expect(ui.notify).toHaveBeenCalledWith("Stopped s-1", "info")
		expect(service.callsTo("listWorkspaces")).toHaveLength(2)
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it.each([
		["Cancel", "Cancel"],
		["Esc", undefined],
	])("does not stop a session on %s, and shows the browser again", async (_label, choice) => {
		pickMock.mockResolvedValueOnce({ action: "stop-session", node: session() })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.select).mockResolvedValue(choice)
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("stopSession")).toEqual([])
		expect(ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Stopped"), "info")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	describe("the next browser after a stop", () => {
		const RUNNING = { ...workspace({ sessionCount: 2 }), sessions: [session(), session({ sessionName: "s-2" })] }
		const AFTER_STOP = { ...workspace({ sessionCount: 1 }), sessions: [session({ sessionName: "s-2" })] }

		/** Without a `choice` key the stop is confirmed. */
		async function stop(over: { choice?: string | undefined; failure?: Error } = {}) {
			pickMock.mockResolvedValueOnce({ action: "stop-session", node: session() })
			const { ctx, ui } = makeCtx()
			if (!("choice" in over)) chooseDelete(ui)
			else vi.mocked(ui.select).mockResolvedValue(over.choice)
			const service = createFakeRemoteWorkspaceService({
				trees: [[RUNNING]],
				failures: over.failure ? { stopSession: over.failure } : {},
			})
			await runRemoteWorkspace(ctx, service)
		}

		it("opens on the sessions of the workspace, without the stopped session, and says so", async () => {
			await stop()
			expect(panelStart(1).openSessionsOf).toBe("w-1")
			expect(panelStart(1).message).toEqual({ text: "Stopped s-1", severity: "info" })
			expect(pickMock.mock.calls[1]?.[1]).toEqual([AFTER_STOP])
		})

		it("opens on the sessions of the workspace after a failed stop, and keeps the session", async () => {
			await stop({ failure: new Error("500 down") })
			expect(panelStart(1).openSessionsOf).toBe("w-1")
			expect(panelStart(1).message).toEqual({ text: "Could not stop session: 500 down", severity: "warning" })
			expect(pickMock.mock.calls[1]?.[1]).toEqual([RUNNING])
		})

		it.each([
			["Cancel", "Cancel"],
			["Esc", undefined],
		])("opens on the sessions of the workspace after %s, with no message, and keeps the session", async (_l, choice) => {
			await stop({ choice })
			expect(panelStart(1).openSessionsOf).toBe("w-1")
			expect(panelStart(1).message).toBeUndefined()
			expect(pickMock.mock.calls[1]?.[1]).toEqual([RUNNING])
		})

		it("opens on the workspace list again after the next action", async () => {
			pickMock
				.mockResolvedValueOnce({ action: "stop-session", node: session() })
				.mockResolvedValueOnce({ action: "rename-workspace", node: RUNNING })
			const { ctx, ui } = makeCtx()
			chooseDelete(ui)
			vi.mocked(ui.input).mockResolvedValue("new-name")
			await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[RUNNING]] }))
			expect(panelStart(1).openSessionsOf).toBe("w-1")
			expect(panelStart(2).openSessionsOf).toBeUndefined()
		})

		it.each<[string, RemoteWorkspaceResult]>([
			["rename", { action: "rename-workspace", node: RUNNING }],
			["delete", { action: "delete-workspace", node: RUNNING }],
			["a session that ended", { action: "open-session", node: session() }],
			[
				"a chat that is gone",
				{ action: "open-chat", node: { workspaceId: "w-1", workspaceName: "alpha", chatId: "c-1", cwd: "/" } },
			],
		])("opens on the workspace list after %s", async (_label, result) => {
			attachSessionMock.mockResolvedValueOnce("gone")
			openSavedChatMock.mockResolvedValueOnce("gone")
			pickMock.mockResolvedValueOnce(result)
			const { ctx, ui } = makeCtx()
			chooseDelete(ui)
			vi.mocked(ui.input).mockResolvedValue("new-name")
			await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[RUNNING]] }))
			expect(pickMock).toHaveBeenCalledTimes(2)
			expect(panelStart(1).openSessionsOf).toBeUndefined()
		})
	})

	it("names the chat in the stop question, as the row does", async () => {
		pickMock.mockResolvedValueOnce({ action: "stop-session", node: session({ title: "Fix flaky checkout test" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(ui.select).toHaveBeenCalledWith(
			"Stop session\nStop session Fix flaky checkout test (s-1) in alpha? kimchi exits. Saved chats stay in the workspace.",
			["Cancel", "Stop s-1"],
		)
		expect(service.callsTo("stopSession")).toEqual([])
	})

	it("warns when the session stop fails before tmux runs", async () => {
		pickMock.mockResolvedValueOnce({ action: "stop-session", node: session() })
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: { stopSession: new Error("401 bad key") },
		})
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(ui.notify).toHaveBeenCalledWith("Could not stop session: 401 bad key", "warning")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("shows tmux's own stop failure once, without a second prefix", async () => {
		pickMock.mockResolvedValueOnce({ action: "stop-session", node: session() })
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: { stopSession: new KeeperError("Could not stop session s-1: permission denied") },
		})
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(ui.notify).toHaveBeenCalledWith("Could not stop session s-1: permission denied", "warning")
	})

	it("throws on an unknown action instead of falling through to a delete", async () => {
		pickMock.mockResolvedValueOnce({ action: "sync-session", node: session() })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await expect(runRemoteWorkspace(ctx, service)).rejects.toThrow(/Unhandled remote workspace action/)
		expect(service.callsTo("stopSession")).toEqual([])
	})
})

/** What the n-th browser (from 0) was told to select and say. */
function panelStart(n: number): PanelModule.PanelStart {
	return pickMock.mock.calls[n]?.[3]
}

describe("runRemoteWorkspace: the next browser selects the last workspace", () => {
	const BETA = workspace({ id: "w-2", name: "beta" })
	const IN_BETA = session({ workspaceId: "w-2", workspaceName: "beta" })
	const actions: RemoteWorkspaceResult[] = [
		{ action: "open-terminal", node: BETA },
		{ action: "new-session", node: BETA },
		{ action: "resume-chat", node: BETA },
		{ action: "open-session", node: IN_BETA },
		{ action: "rename-workspace", node: BETA },
		{ action: "delete-workspace", node: BETA },
		{ action: "stop-session", node: IN_BETA },
	]

	async function run(...results: (RemoteWorkspaceResult | undefined)[]): Promise<void> {
		for (const result of results) pickMock.mockResolvedValueOnce(result)
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA, BETA]] }))
	}

	it("selects nothing special the first time", async () => {
		await run()
		expect(panelStart(0).selectedId).toBeUndefined()
	})

	// The select and input mocks resolve undefined, so rename, delete and stop are cancelled here.
	it.each(actions)("after $action, also in a later command", async (result) => {
		await run(result)
		const before = pickMock.mock.calls.length
		await run()
		expect(panelStart(before).selectedId).toBe("w-2")
	})

	it.each(actions.slice(4))("after a cancelled $action, in the same command", async (result) => {
		await run(result)
		expect(panelStart(1).selectedId).toBe("w-2")
	})

	it("after a session that could not start", async () => {
		startNewSessionMock.mockRejectedValueOnce(new TeleportRefusal("no"))
		await expect(run({ action: "new-session", node: BETA })).rejects.toBeInstanceOf(TeleportRefusal)
		await run()
		expect(panelStart(1).selectedId).toBe("w-2")
	})

	it.each(["session", "shell", "done"])("after the wizard created a workspace (next: %s)", async (next) => {
		openCreateWizardMock.mockResolvedValue({
			kind: "created",
			workspace: { id: "w-9", name: "fresh", status: "active" },
			next,
		})
		await run({ action: "create-workspace" })
		await run()
		expect(panelStart(1).selectedId).toBe("w-9")
	})

	it("keeps the earlier workspace after a cancelled wizard", async () => {
		await run({ action: "open-terminal", node: BETA })
		openCreateWizardMock.mockResolvedValue({ kind: "cancelled" })
		await run({ action: "create-workspace" })
		await run()
		expect(panelStart(2).selectedId).toBe("w-2")
	})

	it("keeps the workspace of the last action, not of the first", async () => {
		await run({ action: "open-terminal", node: BETA })
		await run({ action: "open-terminal", node: ALPHA })
		await run()
		expect(panelStart(2).selectedId).toBe("w-1")
	})
})

describe("runRemoteWorkspace: the next browser shows the result", () => {
	const RENAME: RemoteWorkspaceResult = { action: "rename-workspace", node: ALPHA }
	const DELETE: RemoteWorkspaceResult = { action: "delete-workspace", node: ALPHA }
	const STOP: RemoteWorkspaceResult = { action: "stop-session", node: session() }

	it.each([
		{ result: RENAME, fails: undefined, text: "Renamed to new-name", severity: "info" },
		{ result: DELETE, fails: undefined, text: "Deleted alpha", severity: "info" },
		{ result: STOP, fails: undefined, text: "Stopped s-1", severity: "info" },
		{
			result: RENAME,
			fails: "renameWorkspace" as const,
			text: "Could not rename workspace: 500 down",
			severity: "warning",
		},
		{
			result: DELETE,
			fails: "deleteWorkspace" as const,
			text: "Could not delete workspace: 500 down",
			severity: "warning",
		},
		{ result: STOP, fails: "stopSession" as const, text: "Could not stop session: 500 down", severity: "warning" },
	])("$text", async ({ result, fails, text, severity }) => {
		pickMock.mockResolvedValueOnce(result)
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: fails ? { [fails]: new Error("500 down") } : {},
		})
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		vi.mocked(ui.input).mockResolvedValue("new-name")
		await runRemoteWorkspace(ctx, service)
		expect(panelStart(1).message).toEqual({ text, severity })
		// It also stays in the chat, for after the browser closes.
		expect(ui.notify).toHaveBeenCalledWith(text, severity)
	})

	it("shows tmux's own stop failure without a second prefix", async () => {
		pickMock.mockResolvedValueOnce(STOP)
		const text = "Could not stop session s-1: permission denied"
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: { stopSession: new KeeperError(text) },
		})
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(panelStart(1).message).toEqual({ text, severity: "warning" })
	})

	it("says that a session is no longer running", async () => {
		attachSessionMock.mockResolvedValueOnce("gone")
		pickMock.mockResolvedValueOnce({ action: "open-session", node: session() })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		expect(panelStart(1).message).toEqual({ text: "Session s-1 is no longer running.", severity: "warning" })
	})

	it.each([RENAME, DELETE, STOP])("says nothing after a cancelled $action", async (result) => {
		pickMock.mockResolvedValueOnce(result)
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		expect(pickMock).toHaveBeenCalledTimes(2)
		expect(panelStart(1).message).toBeUndefined()
	})

	it("does not repeat the result in the browser after the next one", async () => {
		pickMock.mockResolvedValueOnce(RENAME).mockResolvedValueOnce(STOP)
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue("new-name")
		await runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }))
		expect(panelStart(1).message).toBeDefined()
		expect(panelStart(2).message).toBeUndefined()
	})
})

describe("runRemoteWorkspace: saved chats", () => {
	const CHAT: SavedChatNode = { workspaceId: "w-1", workspaceName: "alpha", chatId: "c-1", cwd: "/home/sandbox" }
	const TARGET = { id: "w-1", name: "alpha", status: "active" }
	const QUESTION = "Open chat\nA running session may already use this chat. Opening it twice can split it. Open anyway?"

	function setup() {
		pickMock.mockResolvedValueOnce({ action: "open-chat", node: CHAT })
		return { service: createFakeRemoteWorkspaceService({ trees: [[ALPHA]] }), ...makeCtx() }
	}

	it("lets the browser load the chats of a workspace", async () => {
		const chats = { sessions: [], saved: [CHAT] }
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]], chats })
		await runRemoteWorkspace(makeCtx().ctx, service)
		const panel = new AbortController()
		await expect(pickMock.mock.calls[0]?.[3].loadChats(ALPHA, panel.signal)).resolves.toBe(chats)
		expect(service.callsTo("listChats")).toEqual([[ALPHA, expect.any(AbortSignal)]])
		// The browser closed, so its background work was stopped with it.
		expect((service.callsTo("listChats")[0]?.[1] as AbortSignal).aborted).toBe(true)
	})

	it("opens a saved chat and ends the command", async () => {
		const { service, ctx, ui } = setup()
		await runRemoteWorkspace(ctx, service)
		expect(openSavedChatMock.mock.calls).toEqual([
			[ctx, TARGET, CHAT, { allowUnknown: false, onConnecting: expect.any(Function) }],
		])
		expect(ui.select).not.toHaveBeenCalled()
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("shows the browser again, on the same workspace, when the chat is gone", async () => {
		const { service, ctx } = setup()
		openSavedChatMock.mockResolvedValueOnce("gone")
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("listWorkspaces")).toHaveLength(2)
		expect(pickMock.mock.calls[1]?.[3]).toMatchObject({
			selectedId: "w-1",
			message: { text: "This chat no longer exists in alpha.", severity: "warning" },
		})
	})

	it.each([
		["Cancel"],
		[undefined],
	])("asks when a running session may have the chat, and %s opens nothing", async (choice) => {
		const { service, ctx, ui } = setup()
		openSavedChatMock.mockResolvedValueOnce("unknown")
		vi.mocked(ui.select).mockResolvedValueOnce(choice)
		await runRemoteWorkspace(ctx, service)
		expect(ui.select).toHaveBeenCalledWith(QUESTION, ["Cancel", "Open anyway"])
		expect(openSavedChatMock).toHaveBeenCalledTimes(1)
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("opens it when the user says so", async () => {
		const { service, ctx, ui } = setup()
		openSavedChatMock.mockResolvedValueOnce("unknown")
		vi.mocked(ui.select).mockResolvedValueOnce("Open anyway")
		await runRemoteWorkspace(ctx, service)
		expect(openSavedChatMock).toHaveBeenLastCalledWith(ctx, TARGET, CHAT, {
			allowUnknown: true,
			onConnecting: expect.any(Function),
		})
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("says that the chat is gone when it goes away during the question", async () => {
		const { service, ctx, ui } = setup()
		openSavedChatMock.mockResolvedValueOnce("unknown").mockResolvedValueOnce("gone")
		vi.mocked(ui.select).mockResolvedValueOnce("Open anyway")
		await runRemoteWorkspace(ctx, service)
		expect(pickMock.mock.calls[1]?.[3].message.text).toBe("This chat no longer exists in alpha.")
	})
})

describe("runRemoteWorkspace: create outcomes", () => {
	const created = { id: "w-9", name: "fresh", status: "active" as const }

	it("starts a session in the new workspace when the wizard asks for one", async () => {
		openCreateWizardMock.mockResolvedValue({ kind: "created", workspace: created, next: "session" })
		const service = createFakeRemoteWorkspaceService({ trees: [[]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(startNewSessionMock).toHaveBeenCalledWith(ctx, created, { onConnecting: expect.any(Function) })
		expect(openShellMock).not.toHaveBeenCalled()
	})

	it("opens a shell in the new workspace when the wizard asks for one", async () => {
		openCreateWizardMock.mockResolvedValue({ kind: "created", workspace: created, next: "shell" })
		const service = createFakeRemoteWorkspaceService({ trees: [[]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openShellMock).toHaveBeenCalledWith(ctx, created, expect.any(Function))
		expect(startNewSessionMock).not.toHaveBeenCalled()
	})

	it.each([
		{ kind: "created", workspace: created, next: "done" },
		{ kind: "cancelled" },
		{ kind: "handed-off" },
	])("stops after the wizard outcome $kind without another action", async (outcome) => {
		openCreateWizardMock.mockResolvedValue(outcome)
		pickMock.mockResolvedValueOnce({ action: "create-workspace" })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(startNewSessionMock).not.toHaveBeenCalled()
		expect(openShellMock).not.toHaveBeenCalled()
		expect(pickMock).toHaveBeenCalledTimes(1)
	})
})

describe("runRemoteWorkspace: the wake row", () => {
	const SLEEPY = workspace({ id: "w-9", name: "sleepy", status: "hibernated", sessionCount: "?" })

	async function wakeOf(service: ReturnType<typeof createFakeRemoteWorkspaceService>, ctx: TeleportContext) {
		await runRemoteWorkspace(ctx, service)
		const wake = pickMock.mock.calls[0]?.[3].wake
		expect(wake).toBeTypeOf("function")
		return wake as (node: RemoteWorkspaceNode, signal: AbortSignal) => Promise<RemoteWorkspaceNode>
	}

	it("wakes the workspace, then probes it as active", async () => {
		const woken = { ...SLEEPY, row: { ...SLEEPY.row, status: "active" as const, sessionCount: 1 } }
		const service = createFakeRemoteWorkspaceService({ trees: [[SLEEPY]], probes: { "w-9": woken } })
		const { ctx } = makeCtx()
		const wake = await wakeOf(service, ctx)
		const signal = new AbortController().signal
		await expect(wake(SLEEPY, signal)).resolves.toBe(woken)
		expect(service.callsTo("wakeWorkspace")).toEqual([[{ id: "w-9", name: "sleepy", status: "hibernated" }, signal]])
		const probes = service.callsTo("probeWorkspace")
		expect(probes.at(-1)).toEqual([{ ...SLEEPY, row: { ...SLEEPY.row, status: "active" } }, signal])
		const wakeOrder = service.calls.findIndex((c) => c.method === "wakeWorkspace")
		const probeOrder = service.calls.findLastIndex((c) => c.method === "probeWorkspace")
		expect(wakeOrder).toBeLessThan(probeOrder)
	})

	it("hands the server's own name to the wake next to the cleaned one", async () => {
		const spaced = workspace({ id: "w-9", name: "a b", status: "hibernated" })
		spaced.row.rawName = "a  b"
		const service = createFakeRemoteWorkspaceService({ trees: [[spaced]] })
		const wake = await wakeOf(service, makeCtx().ctx)
		await wake(spaced, new AbortController().signal)
		expect(service.callsTo("wakeWorkspace")[0]?.[0]).toMatchObject({ name: "a b", rawName: "a  b" })
	})

	it("wakes an unnamed workspace with the folder name, so the PUT keeps a readable name", async () => {
		const unnamed = workspace({ id: "w-9", name: "", status: "hibernated" })
		const service = createFakeRemoteWorkspaceService({ trees: [[unnamed]] })
		const { ctx } = makeCtx()
		const wake = await wakeOf(service, ctx)
		await wake(unnamed, new AbortController().signal)
		expect(service.callsTo("wakeWorkspace")[0]?.[0]).toEqual({ id: "w-9", name: "proj", status: "hibernated" })
	})

	it("rejects with the wake failure and does not probe", async () => {
		const failure = new Error("Authentication failed: 403")
		const service = createFakeRemoteWorkspaceService({ trees: [[SLEEPY]], failures: { wakeWorkspace: failure } })
		const { ctx } = makeCtx()
		const wake = await wakeOf(service, ctx)
		const probesBefore = service.callsTo("probeWorkspace").length
		await expect(wake(SLEEPY, new AbortController().signal)).rejects.toBe(failure)
		expect(service.callsTo("probeWorkspace")).toHaveLength(probesBefore)
	})

	it("keeps the woken workspace, so the next action and the next open see it active", async () => {
		const tmux = session({ workspaceId: "w-9", workspaceName: "sleepy", sessionName: "tmux-9" })
		const woken: RemoteWorkspaceNode = {
			...SLEEPY,
			row: { ...SLEEPY.row, status: "active", sessionCount: 1 },
			sessions: [tmux],
		}
		const service = createFakeRemoteWorkspaceService({ trees: [[SLEEPY]], probes: { "w-9": woken } })
		attachSessionMock.mockResolvedValueOnce("gone")
		pickMock.mockImplementationOnce(async (_ctx, _nodes, _quota, start) => {
			await expect(start.wake(SLEEPY, new AbortController().signal)).resolves.toBe(woken)
			expect(keptNodes()).toEqual([woken])
			return { action: "open-session", node: tmux }
		})
		await runRemoteWorkspace(makeCtx().ctx, service)
		expect(attachSessionMock.mock.calls[0]?.[1]).toEqual({ id: "w-9", name: "sleepy", status: "active" })
		expect(service.callsTo("wakeWorkspace")).toHaveLength(1)
		expect(pickMock.mock.calls[1]?.[1]).toEqual([woken])
	})

	it("keeps a woken workspace that kimchi could not reach, since it did wake", async () => {
		const unreachable: RemoteWorkspaceNode = { ...SLEEPY, row: { ...SLEEPY.row, status: "active" }, unreachable: true }
		const service = createFakeRemoteWorkspaceService({ trees: [[SLEEPY]], probes: { "w-9": unreachable } })
		const wake = await wakeOf(service, makeCtx().ctx)
		await wake(SLEEPY, new AbortController().signal)
		expect(keptNodes()).toEqual([unreachable])
	})

	it("leaves the kept list alone when the wake fails", async () => {
		const service = createFakeRemoteWorkspaceService({
			trees: [[SLEEPY]],
			failures: { wakeWorkspace: new Error("Authentication failed: 403") },
		})
		const wake = await wakeOf(service, makeCtx().ctx)
		const before = keptNodes()
		await expect(wake(SLEEPY, new AbortController().signal)).rejects.toThrow("403")
		expect(keptNodes()).toBe(before)
		expect(keptNodes()).toEqual([SLEEPY])
	})

	it("wakes nothing on its own", async () => {
		const service = createFakeRemoteWorkspaceService({ trees: [[SLEEPY]] })
		await runRemoteWorkspace(makeCtx().ctx, service)
		expect(service.callsTo("wakeWorkspace")).toEqual([])
	})
})

describe("runRemoteWorkspace: usage facts", () => {
	const OPENED = "remote-workspace:opened"
	const CONNECT = "remote-workspace:connect"
	const CHAT: SavedChatNode = { workspaceId: "w-1", workspaceName: "alpha", chatId: "c-1", title: "Fix", cwd: "/r" }

	function factsOf(publish: ReturnType<typeof vi.fn>, channel: string): unknown[] {
		return publish.mock.calls.filter(([c]) => c === channel).map(([, payload]) => payload)
	}

	async function runWith(pick?: RemoteWorkspaceResult, trees: RemoteWorkspaceNode[][] = [[ALPHA]]) {
		if (pick) pickMock.mockResolvedValueOnce(pick)
		const publish = vi.fn()
		const { ctx, ui } = makeCtx()
		const run = () => runRemoteWorkspace(ctx, createFakeRemoteWorkspaceService({ trees }), publish)
		return { publish, ui, run }
	}

	it("reports the number of workspaces when the list loaded", async () => {
		const { publish, run } = await runWith(undefined, [[ALPHA, workspace({ id: "w-2" })]])
		await run()
		expect(publish.mock.calls).toEqual([[OPENED, { success: true, workspaceCount: 2 }]])
	})

	it("reports zero workspaces when it goes to the first-workspace wizard", async () => {
		const { publish, run } = await runWith(undefined, [[]])
		await run()
		expect(factsOf(publish, OPENED)).toEqual([{ success: true, workspaceCount: 0 }])
	})

	it("reports the kept list once per run", async () => {
		const first = await runWith()
		await first.run()
		const second = await runWith()
		await second.run()
		expect(factsOf(second.publish, OPENED)).toEqual([{ success: true, workspaceCount: 1 }])
	})

	it("does not count again when the browser shows again after a rename", async () => {
		const { publish, ui, run } = await runWith({ action: "rename-workspace", node: ALPHA })
		vi.mocked(ui.input).mockResolvedValue("renamed")
		await run()
		expect(pickMock).toHaveBeenCalledTimes(2)
		expect(factsOf(publish, OPENED)).toHaveLength(1)
	})

	it.each(["identity", "listWorkspaces"] as const)("reports one failure when %s fails", async (method) => {
		const publish = vi.fn()
		const service = createFakeRemoteWorkspaceService({
			failures: { [method]: new RemoteAuthError("HTTP 401 for /home/secret", 401) },
		})
		await expect(runRemoteWorkspace(makeCtx().ctx, service, publish)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(publish.mock.calls).toEqual([[OPENED, { success: false, reason: "auth" }]])
	})

	const picks: Array<[string, RemoteWorkspaceResult, ReturnType<typeof vi.fn>, unknown]> = [
		["new", { action: "new-session", node: ALPHA }, startNewSessionMock, undefined],
		["resume", { action: "resume-chat", node: ALPHA }, startNewSessionMock, undefined],
		["reattach", { action: "open-session", node: session() }, attachSessionMock, "attached"],
		["saved_chat", { action: "open-chat", node: CHAT }, openSavedChatMock, "opened"],
		["shell", { action: "open-terminal", node: ALPHA }, openShellMock, undefined],
	]

	/** The callback is the last argument, alone or in the options. */
	function connecting(args: unknown[]): void {
		const last = args.at(-1) as (() => void) | { onConnecting: () => void }
		if (typeof last === "function") last()
		else last.onConnecting()
	}

	it.each(picks)("reports a %s connect before ssh ends", async (kind, pick, mock, outcome) => {
		const { publish, run } = await runWith(pick)
		let duringSsh: unknown[] = []
		mock.mockImplementationOnce(async (...args: unknown[]) => {
			connecting(args)
			duringSsh = factsOf(publish, CONNECT)
			return outcome
		})
		await run()
		expect(duringSsh).toEqual([{ kind, afterCreate: false, success: true, workspaceId: "w-1" }])
		expect(factsOf(publish, CONNECT)).toHaveLength(1)
	})

	it.each(picks)("reports a failed %s connect with the cause of the refusal", async (kind, pick, mock) => {
		const { publish, run } = await runWith(pick)
		const refusal = new TeleportRefusal("shown", { cause: new RemoteQuotaError("CPU limit", 429) })
		mock.mockRejectedValueOnce(refusal)
		await expect(run()).rejects.toBe(refusal)
		expect(factsOf(publish, CONNECT)).toEqual([
			{ kind, afterCreate: false, success: false, reason: "quota", workspaceId: "w-1" },
		])
	})

	it("reports one success when ssh fails after it took the terminal", async () => {
		const { publish, run } = await runWith({ action: "new-session", node: ALPHA })
		startNewSessionMock.mockImplementationOnce(async (...args: unknown[]) => {
			connecting(args)
			throw new TeleportRefusal("Failed to launch ssh")
		})
		await expect(run()).rejects.toBeInstanceOf(TeleportRefusal)
		expect(factsOf(publish, CONNECT)).toEqual([expect.objectContaining({ success: true })])
	})

	it.each([
		["reattach", { action: "open-session", node: session() } as const, attachSessionMock],
		["saved_chat", { action: "open-chat", node: CHAT } as const, openSavedChatMock],
	])("reports a %s that is gone", async (kind, pick, mock) => {
		const { publish, run } = await runWith(pick)
		mock.mockResolvedValueOnce("gone")
		await run()
		expect(factsOf(publish, CONNECT)).toEqual([
			{ kind, afterCreate: false, success: false, reason: "gone", workspaceId: "w-1" },
		])
	})

	it("reports nothing when the user declines to open an unknown chat", async () => {
		const { publish, ui, run } = await runWith({ action: "open-chat", node: CHAT })
		openSavedChatMock.mockResolvedValueOnce("unknown")
		vi.mocked(ui.select).mockResolvedValueOnce("Cancel")
		await run()
		expect(factsOf(publish, CONNECT)).toEqual([])
	})

	it("reports one connect when the user opens an unknown chat anyway", async () => {
		const { publish, ui, run } = await runWith({ action: "open-chat", node: CHAT })
		openSavedChatMock.mockResolvedValueOnce("unknown").mockImplementationOnce(async (...args: unknown[]) => {
			connecting(args)
			return "opened"
		})
		vi.mocked(ui.select).mockResolvedValueOnce("Open anyway")
		await run()
		expect(factsOf(publish, CONNECT)).toEqual([
			{ kind: "saved_chat", afterCreate: false, success: true, workspaceId: "w-1" },
		])
	})

	it.each([
		["session", "new", startNewSessionMock],
		["shell", "shell", openShellMock],
	])("marks a %s opened right after creating the workspace", async (next, kind, mock) => {
		openCreateWizardMock.mockResolvedValue({
			kind: "created",
			workspace: { id: "w-9", name: "fresh", status: "active" },
			next,
		})
		mock.mockImplementationOnce(async (...args: unknown[]) => connecting(args))
		const { publish, run } = await runWith(undefined, [[]])
		await run()
		expect(factsOf(publish, CONNECT)).toEqual([{ kind, afterCreate: true, success: true, workspaceId: "w-9" }])
	})

	it("passes the publisher to the wizard", async () => {
		const { publish, run } = await runWith({ action: "create-workspace" })
		await run()
		expect(openCreateWizardMock.mock.calls[0]?.[2]).toEqual({ firstWorkspace: false, publish })
	})
})
