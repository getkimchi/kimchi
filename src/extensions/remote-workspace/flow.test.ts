import { beforeEach, describe, expect, it, vi } from "vitest"

const { pickMock, startNewSessionMock, openShellMock, openCreateWizardMock, runAttachSessionMock } = vi.hoisted(() => ({
	pickMock: vi.fn(),
	startNewSessionMock: vi.fn(),
	openShellMock: vi.fn(),
	openCreateWizardMock: vi.fn(),
	runAttachSessionMock: vi.fn(),
}))

vi.mock("./browser/panel.js", async (importOriginal) => ({
	...(await importOriginal<typeof PanelModule>()),
	pickRemoteWorkspace: pickMock,
}))
vi.mock("./new-session.js", async (importOriginal) => ({
	...(await importOriginal<typeof NewSessionModule>()),
	startNewSession: startNewSessionMock,
}))
vi.mock("./shell.js", () => ({ openShell: openShellMock }))
vi.mock("./wizard/open.js", () => ({ openCreateWizard: openCreateWizardMock }))
vi.mock("../teleport/commands/attach.js", () => ({ runAttachSession: runAttachSessionMock }))

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import type { QuotaUsage, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import { createContext } from "../__mocks__/context.js"
import { createFakeRemoteWorkspaceService } from "../__mocks__/remote-workspace-service.js"
import { TeleportRefusal } from "../teleport/commands/errors.js"
import type { TeleportContext } from "../teleport/types.js"
import type * as PanelModule from "./browser/panel.js"
import { LOADING_TEXT, LOADING_WIDGET, runRemoteWorkspace } from "./flow.js"
import type * as NewSessionModule from "./new-session.js"
import type { RemoteSessionNode, RemoteWorkspaceNode } from "./service.js"

function makeCtx(): { ctx: TeleportContext; ui: ExtensionUIContext } {
	const { ui } = createContext({ cwd: "/work/proj" })
	return { ctx: { credentials: { token: "tok" }, endpoint: "http://api", cwd: "/work/proj", mode: "tui", ui }, ui }
}

function session(over: Partial<RemoteSessionNode> = {}): RemoteSessionNode {
	return {
		workspaceId: "w-1",
		workspaceName: "alpha",
		sessionName: "s-1",
		status: "active",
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
		sessionCount?: number | "?"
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

/** Picks the delete option, which must be the second one: Cancel comes first. */
function chooseDelete(ui: ExtensionUIContext): void {
	vi.mocked(ui.select).mockImplementation(async (_title, options) => options[1])
}

beforeEach(() => {
	pickMock.mockReset().mockResolvedValue(undefined)
	startNewSessionMock.mockReset().mockResolvedValue(undefined)
	openShellMock.mockReset().mockResolvedValue(undefined)
	openCreateWizardMock.mockReset().mockResolvedValue({ kind: "handed-off" })
	runAttachSessionMock.mockReset().mockResolvedValue(undefined)
})

describe("runRemoteWorkspace: loading", () => {
	it("refuses when the credentials cannot be verified, and lists nothing", async () => {
		const service = createFakeRemoteWorkspaceService({ failures: { identity: new Error("401 bad key") } })
		const { ctx, ui } = makeCtx()
		await expect(runRemoteWorkspace(ctx, service)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith("Could not verify your credentials: 401 bad key", "error")
		expect(ui.setWidget).toHaveBeenNthCalledWith(1, LOADING_WIDGET, [LOADING_TEXT])
		expect(ui.setWidget).toHaveBeenLastCalledWith(LOADING_WIDGET, undefined)
		expect(service.callsTo("listWorkspaceTree")).toEqual([])
		expect(pickMock).not.toHaveBeenCalled()
	})

	it("refuses when the list fails and does not open the browser", async () => {
		const service = createFakeRemoteWorkspaceService({ failures: { listWorkspaceTree: new Error("500 down") } })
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

	it("shows and clears the loading line again on the refresh after a rename", async () => {
		pickMock.mockResolvedValueOnce({ action: "rename-workspace", node: ALPHA })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.input).mockResolvedValue("renamed")
		await runRemoteWorkspace(ctx, service)
		const calls = vi.mocked(ui.setWidget).mock.calls.filter(([key]) => key === LOADING_WIDGET)
		expect(calls.filter(([, content]) => content !== undefined)).toHaveLength(3)
		expect(calls.at(-1)).toEqual([LOADING_WIDGET, undefined])
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("opens the create seam for a first workspace when the list is empty, with no browser", async () => {
		const service = createFakeRemoteWorkspaceService({ trees: [[]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openCreateWizardMock).toHaveBeenCalledWith(ctx, service, { firstWorkspace: true })
		expect(pickMock).not.toHaveBeenCalled()
	})

	it("passes the tree and the quota to the browser", async () => {
		const quota: QuotaUsage = { userUsage: { currentSandboxes: 1, maxSandboxes: 3 } }
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]], quota })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(pickMock).toHaveBeenCalledWith(ctx, [ALPHA], expect.any(Promise))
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

describe("runRemoteWorkspace: actions", () => {
	it("Enter on a workspace opens a shell and ends the command", async () => {
		pickMock.mockResolvedValueOnce({ action: "open-terminal", node: workspace({ status: "hibernated" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openShellMock).toHaveBeenCalledWith(ctx, { id: "w-1", name: "alpha", status: "hibernated" })
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("uses the folder name for an unnamed workspace, so the wake PUT keeps a readable name", async () => {
		pickMock.mockResolvedValueOnce({ action: "open-terminal", node: workspace({ name: "" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openShellMock).toHaveBeenCalledWith(ctx, expect.objectContaining({ name: "proj" }))
	})

	it.each([
		["active", "Starting session"],
		["hibernated", "Resuming remote workspace"],
		["starting", "Waiting for the workspace to start"],
	] as const)("Enter on a session in a %s workspace attaches with the remote workspace progress copy", async (status, label) => {
		const parent = workspace({ status })
		pickMock.mockResolvedValueOnce({ action: "open-session", node: session() })
		const service = createFakeRemoteWorkspaceService({ trees: [[parent]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(runAttachSessionMock).toHaveBeenCalledWith(
			{
				workspaceId: "w-1",
				sessionName: "s-1",
				workspaceName: "alpha",
				progress: { title: "Remote workspace", activityLabel: label },
			},
			ctx,
		)
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("'n' starts a new session in the workspace and ends the command", async () => {
		pickMock.mockResolvedValueOnce({ action: "new-session", node: workspace({ status: "hibernated" }) })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(startNewSessionMock).toHaveBeenCalledWith(ctx, { id: "w-1", name: "alpha", status: "hibernated" })
		expect(pickMock).toHaveBeenCalledTimes(1)
	})

	it("'c' opens the create seam for another workspace", async () => {
		pickMock.mockResolvedValueOnce({ action: "create-workspace" })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openCreateWizardMock).toHaveBeenCalledWith(ctx, service, { firstWorkspace: false })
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
		[1, "Delete workspace alpha and its 1 session?"],
		[3, "Delete workspace alpha and its 3 sessions?"],
		["?", "Delete workspace alpha (session count unknown; existing sessions will be destroyed too)?"],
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
		expect(service.callsTo("listWorkspaceTree")).toHaveLength(2)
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

	it("deletes a session through its workspace after confirmation, then shows the browser again", async () => {
		pickMock.mockResolvedValueOnce({ action: "delete-session", node: session() })
		const service = createFakeRemoteWorkspaceService({ trees: [[workspace({ status: "hibernated" })]] })
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(ui.select).toHaveBeenCalledWith("Delete session\nDelete session s-1 from workspace alpha?", [
			"Cancel",
			"Delete s-1",
		])
		expect(service.callsTo("deleteSession")).toEqual([
			[{ id: "w-1", name: "alpha", status: "hibernated" }, "s-1", undefined],
		])
		expect(ui.notify).toHaveBeenCalledWith("Deleted s-1", "info")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it.each([
		["Cancel", "Cancel"],
		["Esc", undefined],
	])("does not delete a session on %s, and shows the browser again", async (_label, choice) => {
		pickMock.mockResolvedValueOnce({ action: "delete-session", node: session() })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx, ui } = makeCtx()
		vi.mocked(ui.select).mockResolvedValue(choice)
		await runRemoteWorkspace(ctx, service)
		expect(service.callsTo("deleteSession")).toEqual([])
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("warns when the session delete fails", async () => {
		pickMock.mockResolvedValueOnce({ action: "delete-session", node: session() })
		const service = createFakeRemoteWorkspaceService({
			trees: [[ALPHA]],
			failures: { deleteSession: new Error("gone") },
		})
		const { ctx, ui } = makeCtx()
		chooseDelete(ui)
		await runRemoteWorkspace(ctx, service)
		expect(ui.notify).toHaveBeenCalledWith("Could not delete session: gone", "warning")
		expect(pickMock).toHaveBeenCalledTimes(2)
	})

	it("throws on an unknown action instead of falling through to a delete", async () => {
		pickMock.mockResolvedValueOnce({ action: "sync-session", node: session() })
		const service = createFakeRemoteWorkspaceService({ trees: [[ALPHA]] })
		const { ctx } = makeCtx()
		await expect(runRemoteWorkspace(ctx, service)).rejects.toThrow(/Unhandled remote workspace action/)
		expect(service.callsTo("deleteSession")).toEqual([])
	})
})

describe("runRemoteWorkspace: create outcomes", () => {
	const created = { id: "w-9", name: "fresh", status: "active" as const }

	it("starts a session in the new workspace when the wizard asks for one", async () => {
		openCreateWizardMock.mockResolvedValue({ kind: "created", workspace: created, next: "session" })
		const service = createFakeRemoteWorkspaceService({ trees: [[]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(startNewSessionMock).toHaveBeenCalledWith(ctx, created)
		expect(openShellMock).not.toHaveBeenCalled()
	})

	it("opens a shell in the new workspace when the wizard asks for one", async () => {
		openCreateWizardMock.mockResolvedValue({ kind: "created", workspace: created, next: "shell" })
		const service = createFakeRemoteWorkspaceService({ trees: [[]] })
		const { ctx } = makeCtx()
		await runRemoteWorkspace(ctx, service)
		expect(openShellMock).toHaveBeenCalledWith(ctx, created)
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
