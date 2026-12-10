import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"

const {
	authMock,
	probeAuthMock,
	verifyApiKeyMock,
	listWorkspacesMock,
	deleteWorkspaceMock,
	getQuotaUsageMock,
	createOrUpdateWorkspaceMock,
	listSessionsMock,
	deleteSessionMock,
	pickRemoteSessionsMock,
	runAttachSessionMock,
	runTerminalMock,
	ensureIncludeDirectiveMock,
	syncSshConfigMock,
	runSyncArgsMock,
} = vi.hoisted(() => ({
	authMock: vi.fn(),
	probeAuthMock: vi.fn(),
	verifyApiKeyMock: vi.fn(),
	listWorkspacesMock: vi.fn(),
	deleteWorkspaceMock: vi.fn(),
	getQuotaUsageMock: vi.fn(),
	createOrUpdateWorkspaceMock: vi.fn(),
	listSessionsMock: vi.fn(),
	deleteSessionMock: vi.fn(),
	pickRemoteSessionsMock: vi.fn(),
	runAttachSessionMock: vi.fn(),
	runTerminalMock: vi.fn(),
	ensureIncludeDirectiveMock: vi.fn(),
	syncSshConfigMock: vi.fn(),
	runSyncArgsMock: vi.fn(),
}))

vi.mock("../../../sandbox/cloud/auth.js", () => ({
	authenticateWorkspace: authMock,
	authenticateWorkspaceProbe: probeAuthMock,
	createOrUpdateWorkspace: createOrUpdateWorkspaceMock,
}))
vi.mock("../../../sandbox/cloud/keys.js", () => ({ verifyApiKey: verifyApiKeyMock }))
vi.mock("../../../sandbox/cloud/quota.js", () => ({ getQuotaUsage: getQuotaUsageMock }))
vi.mock("../../../sandbox/cloud/workspaces.js", () => ({
	listWorkspaces: listWorkspacesMock,
	deleteWorkspace: deleteWorkspaceMock,
}))
vi.mock("../../../sandbox/worker/client.js", () => ({
	WorkerClient: class {
		creds: { connectToken: string }
		constructor(creds: { connectToken: string }) {
			this.creds = creds
		}
	},
}))
vi.mock("../../../sandbox/worker/sessions.js", () => ({
	listSessions: listSessionsMock,
	deleteSession: deleteSessionMock,
}))
vi.mock("../ui/remote-sessions-panel.js", () => ({ pickRemoteSessions: pickRemoteSessionsMock }))
vi.mock("./attach.js", () => ({ runAttachSession: runAttachSessionMock }))
vi.mock("./sync.js", () => ({ runSyncArgs: runSyncArgsMock }))
vi.mock("./terminal.js", () => ({ runTerminal: runTerminalMock }))
vi.mock("../ssh-config/sync.js", () => ({
	ensureIncludeDirective: ensureIncludeDirectiveMock,
	syncSshConfig: syncSshConfigMock,
}))

import type { QuotaUsage, Workspace } from "../../../sandbox/cloud/types.js"
import type { Session } from "../../../sandbox/worker/types.js"
import type { TeleportContext } from "../types.js"
import type { RemoteWorkspaceNode } from "../ui/remote-sessions-panel.js"
import { TeleportRefusal } from "./errors.js"
import { buildTree, deriveStatus, runRemoteSessions, toRow } from "./remote-sessions.js"

const CREDS = {
	connectToken: "tok",
	expiresAt: "2030-01-01T00:00:00Z",
	wsUrl: "wss://host.example",
	host: "host.example",
}

function makeUi(): ExtensionUIContext & {
	notify: ReturnType<typeof vi.fn>
	confirm: ReturnType<typeof vi.fn>
	input: ReturnType<typeof vi.fn>
	select: ReturnType<typeof vi.fn>
	setStatus: ReturnType<typeof vi.fn>
} {
	return {
		notify: vi.fn(),
		setStatus: vi.fn(),
		setHeader: vi.fn(),
		setWidget: vi.fn(),
		setTitle: vi.fn(),
		setEditorText: vi.fn(),
		setWorkingMessage: vi.fn(),
		setWorkingVisible: vi.fn(),
		setWorkingIndicator: vi.fn(),
		setHiddenThinkingLabel: vi.fn(),
		setFooter: vi.fn(),
		setEditorComponent: vi.fn(),
		getEditorComponent: vi.fn(),
		getEditorText: vi.fn(),
		pasteToEditor: vi.fn(),
		select: vi.fn(),
		confirm: vi.fn(),
		input: vi.fn(),
		editor: vi.fn(),
		onTerminalInput: vi.fn(() => vi.fn()),
		addAutocompleteProvider: vi.fn(),
		custom: vi.fn(),
		theme: {} as never,
		getAllThemes: vi.fn(() => []),
		getTheme: vi.fn(),
		setTheme: vi.fn(() => ({ success: true })),
		getToolsExpanded: vi.fn(() => false),
		setToolsExpanded: vi.fn(),
	} as unknown as ExtensionUIContext & {
		notify: ReturnType<typeof vi.fn>
		confirm: ReturnType<typeof vi.fn>
		input: ReturnType<typeof vi.fn>
		select: ReturnType<typeof vi.fn>
		setStatus: ReturnType<typeof vi.fn>
	}
}

function makeCtx(over: Partial<TeleportContext> = {}): { ctx: TeleportContext; ui: ReturnType<typeof makeUi> } {
	const ui = makeUi()
	const ctx: TeleportContext = {
		credentials: { token: "test-key" },
		endpoint: "https://api.example.com",
		cwd: "/work/proj",
		ui,
		signal: undefined,
		mode: "tui",
		...over,
	}
	return { ctx, ui }
}

function ws(id: string, name: string): Workspace {
	return {
		id,
		name,
		createdAt: new Date("2026-01-01T00:00:00Z"),
		lastActivityAt: new Date("2026-01-01T00:00:00Z"),
		status: "active",
	}
}

function session(over: Partial<Session> = {}): Session {
	return {
		name: "s1",
		agentMode: "PTY",
		alive: true,
		agentRunning: false,
		clientConnected: false,
		connectedThroughBridge: false,
		startedAt: null,
		finishedAt: null,
		lastActivityAt: "2026-05-01T00:00:00Z",
		...over,
	}
}

function workspaceNode(over: Partial<RemoteWorkspaceNode> = {}): RemoteWorkspaceNode {
	return {
		row: {
			id: "w-1",
			name: "alpha",
			status: "active",
			sessionCount: 1,
			...over.row,
		},
		sessions: over.sessions ?? [],
		unreachable: over.unreachable ?? false,
	}
}

beforeEach(() => {
	authMock.mockReset().mockResolvedValue(CREDS)
	probeAuthMock.mockReset().mockResolvedValue(CREDS)
	verifyApiKeyMock.mockReset().mockResolvedValue({ organizationId: "org-1", userId: "user-1" })
	listWorkspacesMock.mockReset().mockResolvedValue([])
	deleteWorkspaceMock.mockReset().mockResolvedValue(undefined)
	getQuotaUsageMock.mockReset().mockResolvedValue(undefined)
	createOrUpdateWorkspaceMock.mockReset().mockResolvedValue({ uri: "u", description: "d" })
	listSessionsMock.mockReset().mockResolvedValue([])
	deleteSessionMock.mockReset().mockResolvedValue(undefined)
	pickRemoteSessionsMock.mockReset().mockResolvedValue(undefined)
	runAttachSessionMock.mockReset().mockResolvedValue(undefined)
	runTerminalMock.mockReset().mockResolvedValue(undefined)
	ensureIncludeDirectiveMock.mockReset().mockResolvedValue(undefined)
	syncSshConfigMock.mockReset().mockResolvedValue(undefined)
	runSyncArgsMock.mockReset().mockResolvedValue(undefined)
})

describe("deriveStatus", () => {
	it("returns 'completed' when finishedAt is set", () => {
		expect(deriveStatus(session({ finishedAt: "2026-05-01T00:00:00Z" }))).toBe("completed")
	})
	it("returns 'idle' when not alive", () => {
		expect(deriveStatus(session({ alive: false }))).toBe("idle")
	})
	it("returns 'active' when alive and client connected", () => {
		expect(deriveStatus(session({ alive: true, clientConnected: true }))).toBe("active")
	})
	it("returns 'disconnected' when alive and no client", () => {
		expect(deriveStatus(session({ alive: true, clientConnected: false }))).toBe("disconnected")
	})
})

describe("toRow", () => {
	it("maps a session cwd onto the row", () => {
		const row = toRow(ws("w-1", "alpha"), session({ name: "s-1", cwd: "/remote/proj" }))
		expect(row.cwd).toBe("/remote/proj")
	})

	it("omits cwd when the session does not report one", () => {
		const row = toRow(ws("w-1", "alpha"), session({ name: "s-1", cwd: undefined }))
		expect(row.cwd).toBeUndefined()
	})
	it("maps a session onto a SessionRow with workspace foreign keys", () => {
		const row = toRow(ws("w-1", "alpha"), session({ name: "s-1", clientConnected: true }))
		expect(row).toMatchObject({
			workspaceId: "w-1",
			workspaceName: "alpha",
			sessionName: "s-1",
			status: "active",
			clientConnected: true,
		})
	})
})

describe("buildTree", () => {
	it("counts visible sessions and nests them under their workspace", async () => {
		listSessionsMock.mockResolvedValue([
			session({ name: "v-1", agentMode: "PTY" }),
			session({ name: "rpc", agentMode: "RPC" }), // filtered out
		])
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha")], ctx)
		expect(nodes).toHaveLength(1)
		expect(nodes[0]?.unreachable).toBe(false)
		expect(nodes[0]?.row.sessionCount).toBe(1)
		expect(nodes[0]?.sessions.map((s) => s.sessionName)).toEqual(["v-1"])
	})

	it("uses read-only authentication and skips hibernated and archived workspaces", async () => {
		const hibernated = { ...ws("w-2", "beta"), status: "hibernated" as const }
		const archived = { ...ws("w-3", "gamma"), status: "archived" as const }
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha"), hibernated, archived], ctx)

		expect(probeAuthMock).toHaveBeenCalledTimes(1)
		expect(probeAuthMock).toHaveBeenCalledWith("w-1", ctx.credentials, { endpoint: ctx.endpoint })
		expect(authMock).not.toHaveBeenCalled()
		expect(listSessionsMock).toHaveBeenCalledTimes(1)

		for (const [id, status] of [
			["w-2", "hibernated"],
			["w-3", "archived"],
		]) {
			const inactive = nodes.find((n) => n.row.id === id)
			expect(inactive?.row.status).toBe(status)
			expect(inactive?.row.sessionCount).toBe("?")
			expect(inactive?.sessions).toEqual([])
			expect(inactive?.unreachable).toBe(false)
		}
	})

	it("marks a workspace unreachable when listing sessions fails", async () => {
		probeAuthMock.mockImplementation(async (id: string) => {
			if (id === "w-2") throw new Error("nope")
			return CREDS
		})
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha"), ws("w-2", "beta")], ctx)
		const beta = nodes.find((n) => n.row.id === "w-2")
		expect(beta?.unreachable).toBe(true)
		expect(beta?.row.sessionCount).toBe("?")
		expect(beta?.sessions).toEqual([])
	})

	it("disambiguates workspace display names with an id-based suffix on name collisions", async () => {
		const { ctx } = makeCtx()
		const nodes = await buildTree(
			[
				ws("23d3a753-d949-47fb-9ecf-b237256f9f54", "gemini-check"),
				ws("ac0ca279-247b-4107-b553-7662e1725f5e", "gemini-check"),
			],
			ctx,
		)
		expect(nodes[0]?.row.displayName).toBe("gemini-check-23d3a753")
		expect(nodes[1]?.row.displayName).toBe("gemini-check-ac0ca279")
	})

	it("keeps the raw name when workspace names are unique", async () => {
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha"), ws("w-2", "beta")], ctx)
		expect(nodes[0]?.row.displayName).toBe("alpha")
		expect(nodes[1]?.row.displayName).toBe("beta")
	})

	it("attaches resource request fields to workspace rows", async () => {
		const { ctx } = makeCtx()
		const nodes = await buildTree(
			[{ ...ws("w-1", "alpha"), cpuMillicores: 1500, ramBytes: 6442450944, pvcSizeBytes: 21474836480 }],
			ctx,
		)
		expect(nodes[0]?.row).toMatchObject({
			cpuMillicores: 1500,
			ramBytes: 6442450944,
			pvcSizeBytes: 21474836480,
		})
	})

	it("leaves resource fields undefined on workspace rows when the server omits them", async () => {
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha")], ctx)
		expect(nodes[0]?.row.cpuMillicores).toBeUndefined()
		expect(nodes[0]?.row.ramBytes).toBeUndefined()
		expect(nodes[0]?.row.pvcSizeBytes).toBeUndefined()
	})
})

describe("runRemoteSessions", () => {
	it("refuses without an API key", async () => {
		const { ctx } = makeCtx({ credentials: { token: "" } })
		await expect(runRemoteSessions("", ctx)).rejects.toBeInstanceOf(TeleportRefusal)
	})

	it("refuses when API key verification fails", async () => {
		verifyApiKeyMock.mockRejectedValue(new Error("bad key"))
		const { ctx } = makeCtx()
		await expect(runRemoteSessions("", ctx)).rejects.toBeInstanceOf(TeleportRefusal)
	})

	it("syncs ssh config and returns when the picker is dismissed", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(ensureIncludeDirectiveMock).toHaveBeenCalled()
		expect(syncSshConfigMock).toHaveBeenCalled()
	})

	it("opens the SSH terminal on action='open-terminal' and returns", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock.mockResolvedValue({ action: "open-terminal", node: workspaceNode() })
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(runTerminalMock).toHaveBeenCalledWith("w-1", ctx)
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(1)
	})

	it("attaches the kimchi PTY on action='open-session' and returns", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock.mockResolvedValue({
			action: "open-session",
			node: { workspaceId: "w-1", workspaceName: "alpha", sessionName: "s-1", status: "active", clientConnected: true },
		})
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(runAttachSessionMock).toHaveBeenCalledWith(
			{ workspaceId: "w-1", sessionName: "s-1", workspaceName: "alpha" },
			ctx,
		)
	})

	it("renames a workspace then re-shows the picker", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({ action: "rename-workspace", node: workspaceNode() })
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.input.mockResolvedValue("renamed")
		await runRemoteSessions("", ctx)
		expect(createOrUpdateWorkspaceMock).toHaveBeenCalledWith("org-1", "w-1", ctx.credentials, "renamed", {
			endpoint: "https://api.example.com",
		})
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(2)
	})

	it("deletes a workspace after confirmation then re-shows the picker", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "delete-workspace",
				node: workspaceNode({ row: { id: "w-1", name: "alpha", status: "active", sessionCount: 0 } }),
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.confirm.mockResolvedValue(true)
		await runRemoteSessions("", ctx)
		expect(deleteWorkspaceMock).toHaveBeenCalledWith("org-1", "w-1", ctx.credentials, {
			endpoint: "https://api.example.com",
		})
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(2)
	})

	it("does not delete a workspace when confirmation is declined", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "delete-workspace",
				node: workspaceNode({ row: { id: "w-1", name: "alpha", status: "active", sessionCount: 0 } }),
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.confirm.mockResolvedValue(false)
		await runRemoteSessions("", ctx)
		expect(deleteWorkspaceMock).not.toHaveBeenCalled()
	})

	it("warns that only sessions can be synced on action='sync-workspace'", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({ action: "sync-workspace", node: workspaceNode() })
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(ui.notify).toHaveBeenCalledWith(
			"Only sessions can be synced. Select a session under workspace alpha and press s.",
			"warning",
		)
		expect(runSyncArgsMock).not.toHaveBeenCalled()
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(2)
	})

	it("runs a sync-up from the questionnaire on action='sync-session'", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "sync-session",
				node: {
					workspaceId: "w-1",
					workspaceName: "alpha",
					sessionName: "s-1",
					cwd: "/remote/proj",
					status: "active",
					clientConnected: true,
				},
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.select.mockResolvedValue("Sync Up  (local → remote)")
		ui.input.mockResolvedValue("")
		await runRemoteSessions("", ctx)
		expect(ui.select).toHaveBeenCalledWith("Sync s-1 (alpha)", [
			"Sync Up  (local → remote)",
			"Sync Down  (remote → local)",
		])
		// Empty submits fall back to the defaults shown in the prompt titles.
		expect(ui.input).toHaveBeenNthCalledWith(1, "Source path (local, default: /work/proj)")
		expect(ui.input).toHaveBeenNthCalledWith(2, "Destination path (remote, on the workspace, default: /remote/proj)")
		expect(runSyncArgsMock).toHaveBeenCalledWith(
			{
				direction: "up",
				workspace: "w-1",
				source: "/work/proj",
				target: "/remote/proj",
				exclude: [],
				includeIgnored: false,
				delete: false,
				dryRun: false,
			},
			ctx,
		)
	})

	it("runs a sync-down from the questionnaire and honours edited paths", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "sync-session",
				node: {
					workspaceId: "w-1",
					workspaceName: "alpha",
					sessionName: "s-1",
					cwd: "/remote/proj",
					status: "active",
					clientConnected: true,
				},
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.select.mockResolvedValue("Sync Down  (remote → local)")
		ui.input.mockResolvedValueOnce("/remote/src").mockResolvedValueOnce("/local/dst")
		await runRemoteSessions("", ctx)
		expect(ui.input).toHaveBeenNthCalledWith(1, "Source path (remote, on the workspace, default: /remote/proj)")
		expect(ui.input).toHaveBeenNthCalledWith(2, "Destination path (local, default: /work/proj)")
		expect(runSyncArgsMock).toHaveBeenCalledWith(
			{
				direction: "down",
				workspace: "w-1",
				source: "/remote/src",
				target: "/local/dst",
				exclude: [],
				includeIgnored: false,
				delete: false,
				dryRun: false,
			},
			ctx,
		)
	})

	it("resolves relative paths against the corresponding defaults", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "sync-session",
				node: {
					workspaceId: "w-1",
					workspaceName: "alpha",
					sessionName: "s-1",
					cwd: "/remote/proj",
					status: "active",
					clientConnected: true,
				},
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.select.mockResolvedValue("Sync Up  (local → remote)")
		ui.input.mockResolvedValueOnce("sub/dir").mockResolvedValueOnce("out")
		await runRemoteSessions("", ctx)
		expect(runSyncArgsMock).toHaveBeenCalledWith(
			{
				direction: "up",
				workspace: "w-1",
				source: "/work/proj/sub/dir",
				target: "/remote/proj/out",
				exclude: [],
				includeIgnored: false,
				delete: false,
				dryRun: false,
			},
			ctx,
		)
	})

	it("warns and re-shows the picker when the sync fails", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "sync-session",
				node: {
					workspaceId: "w-1",
					workspaceName: "alpha",
					sessionName: "s-1",
					cwd: "/remote/proj",
					status: "active",
					clientConnected: true,
				},
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.select.mockResolvedValue("Sync Up  (local → remote)")
		ui.input.mockResolvedValue("")
		runSyncArgsMock.mockRejectedValue(new Error("rsync failed"))
		await expect(runRemoteSessions("", ctx)).resolves.toBeUndefined()
		expect(ui.notify).toHaveBeenCalledWith("Could not sync session: rsync failed", "warning")
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(2)
	})

	it("falls back to ~ without a trailing slash when the session has no cwd", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "sync-session",
				node: {
					workspaceId: "w-1",
					workspaceName: "alpha",
					sessionName: "s-1",
					status: "active",
					clientConnected: true,
				},
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.select.mockResolvedValue("Sync Down  (remote → local)")
		ui.input.mockResolvedValue("")
		await runRemoteSessions("", ctx)
		expect(ui.input).toHaveBeenNthCalledWith(1, "Source path (remote, on the workspace, default: ~)")
		expect(runSyncArgsMock).toHaveBeenCalledWith(
			expect.objectContaining({ direction: "down", source: "~", target: "/work/proj" }),
			ctx,
		)
	})

	it("skips the sync when the direction picker is dismissed", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "sync-session",
				node: {
					workspaceId: "w-1",
					workspaceName: "alpha",
					sessionName: "s-1",
					status: "active",
					clientConnected: true,
				},
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.select.mockResolvedValue(undefined)
		await runRemoteSessions("", ctx)
		expect(ui.input).not.toHaveBeenCalled()
		expect(runSyncArgsMock).not.toHaveBeenCalled()
	})

	it("deletes a session after confirmation then re-shows the picker", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock
			.mockResolvedValueOnce({
				action: "delete-session",
				node: {
					workspaceId: "w-1",
					workspaceName: "alpha",
					sessionName: "s-1",
					status: "active",
					clientConnected: true,
				},
			})
			.mockResolvedValueOnce(undefined)
		const { ctx, ui } = makeCtx()
		ui.confirm.mockResolvedValue(true)
		await runRemoteSessions("", ctx)
		expect(deleteSessionMock).toHaveBeenCalledWith(expect.anything(), "s-1", undefined)
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(2)
	})

	it("passes quota usage into the picker alongside the workspace tree", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		const quota: QuotaUsage = {
			userUsage: {
				currentSandboxes: 1,
				maxSandboxes: 5,
				currentCpuMillicores: 1500,
				maxCpuMillicores: 16000,
				currentRamBytes: 6442450944,
				maxRamBytes: 17179869184,
			},
		}
		getQuotaUsageMock.mockResolvedValue(quota)
		pickRemoteSessionsMock.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		const quotaArg = pickRemoteSessionsMock.mock.calls[0][2]
		await expect(quotaArg).resolves.toBe(quota)
		expect(getQuotaUsageMock).toHaveBeenCalledWith(
			ctx.credentials,
			expect.objectContaining({ endpoint: ctx.endpoint, orgId: "org-1" }),
		)
		// The cached ids are also shared with the refresh loop's list call so
		// listWorkspaces skips its own duplicate verifyKey round-trip.
		expect(listWorkspacesMock).toHaveBeenCalledWith(
			ctx.credentials,
			expect.objectContaining({ orgId: "org-1", userId: "user-1" }),
		)
	})

	it("still opens the picker when the quota fetch fails (summary omitted)", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		getQuotaUsageMock.mockRejectedValue(new Error("quota down"))
		pickRemoteSessionsMock.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await expect(runRemoteSessions("", ctx)).resolves.toBeUndefined()
		const quotaArg = pickRemoteSessionsMock.mock.calls[0][2]
		await expect(quotaArg).resolves.toBeUndefined()
	})

	it("opens the picker without waiting for a slow quota fetch", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		getQuotaUsageMock.mockReturnValue(new Promise(() => {})) // never settles
		pickRemoteSessionsMock.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(1)
	})
})
