import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runFirstWorkspaceSetupInSessionDefault } from "../../../commands/first-workspace-setup.js"
import { existingWorkspaces } from "../../../commands/start-remote-workspace.js"
import { authenticateWorkspaceProbe } from "../../../sandbox/cloud/auth.js"
import { verifyApiKey } from "../../../sandbox/cloud/keys.js"
import { getQuotaUsage } from "../../../sandbox/cloud/quota.js"
import type { Workspace } from "../../../sandbox/cloud/types.js"
import { listWorkspaces } from "../../../sandbox/cloud/workspaces.js"
import { WorkerClient } from "../../../sandbox/worker/client.js"
import { listSessions } from "../../../sandbox/worker/sessions.js"
import type { Session } from "../../../sandbox/worker/types.js"
import { setRemoteWorkspacePresentation } from "../../remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "../../remote-workspace-prototype-preferences.js"
import { isRemoteWorkspacePrototype } from "../../remote-workspace-prototype-quiet.js"
import {
	MOCK_REMOTE_SESSIONS,
	type MockRemoteSession,
	remoteSessionsFor,
} from "../../remote-workspace-prototype-sessions.js"
import { getSideChatHost, missingHarnessMembers } from "../../side-chat/harness.js"
import { isVisibleSession } from "../session-filter.js"
import { ensureIncludeDirective, syncSshConfig } from "../ssh-config/sync.js"
import type { TeleportContext } from "../types.js"
import type { RemoteSessionNode, RemoteWorkspaceNode } from "../ui/remote-sessions-panel.js"
import { pickRemoteSessions } from "../ui/remote-sessions-panel.js"
import type { CombinedStatus, SessionRow } from "../ui/sessions-table.js"
import { runChildWithTTYHandoff } from "../ui/tty-handoff.js"
import { assignWorkspaceSlugs } from "../workspace-slugs.js"
import { runAttachSession } from "./attach.js"
import { info, refuse, status, warn } from "./errors.js"
import { runTerminal } from "./terminal.js"

const PROTOTYPE_SSH_INTERACTIVE_ONLY = "Opening a workspace terminal needs the interactive terminal."

function mockSessionStatus(status: MockRemoteSession["status"]): CombinedStatus {
	switch (status) {
		case "running":
			return "active"
		case "waiting":
			return "disconnected"
		case "disconnected":
			return "disconnected"
		case "completed":
			return "completed"
	}
}

/** Attach this session’s presentation so the header/status show REMOTE. */
function openPrototypeRemoteSession(session: RemoteSessionNode): void {
	const mock =
		MOCK_REMOTE_SESSIONS.find(
			(item) => item.workspaceName === session.workspaceName && item.name === session.sessionName,
		) ?? MOCK_REMOTE_SESSIONS.find((item) => item.workspaceName === session.workspaceName)
	const presentation = {
		workspaceName: session.workspaceName,
		templateName: mock?.templateName ?? "kimchi-default",
		...(mock?.branch ? { branch: mock.branch, repoFolder: session.workspaceName } : {}),
	}
	setRemoteWorkspacePresentation(presentation, false)
	saveStartLocation("remote")
	rememberLastWorkspace({
		workspaceName: presentation.workspaceName,
		templateName: presentation.templateName,
	})
}

/** Start a new Remote session in the selected workspace (in place). */
function startPrototypeNewSession(workspace: RemoteWorkspaceNode): void {
	const workspaceName = workspace.row.name
	const known = existingWorkspaces().find((entry) => entry.workspaceName === workspaceName)
	const mock = MOCK_REMOTE_SESSIONS.find((item) => item.workspaceName === workspaceName)
	setRemoteWorkspacePresentation(
		{
			workspaceName,
			templateName: known?.templateName ?? mock?.templateName ?? "kimchi-default",
			...(mock?.branch ? { branch: mock.branch, repoFolder: workspaceName } : {}),
		},
		false,
	)
	saveStartLocation("remote")
	rememberLastWorkspace({
		workspaceName,
		templateName: known?.templateName ?? mock?.templateName ?? "kimchi-default",
	})
}

/** Prototype: Enter on a workspace opens a local bash that looks like an SSH shell. */
async function openPrototypeWorkspaceTerminal(ctx: TeleportContext, workspace: RemoteWorkspaceNode): Promise<void> {
	if (ctx.mode !== "tui") {
		refuse(ctx, PROTOTYPE_SSH_INTERACTIVE_ONLY)
	}
	const tui = getSideChatHost()?.ui
	if (!tui) {
		const missing = missingHarnessMembers()
		if (missing.length > 0) {
			refuse(
				ctx,
				`Cannot reach the Kimchi screen in this build (missing ${missing.join(", ")}). Update kimchi.`,
			)
		}
		refuse(ctx, PROTOTYPE_SSH_INTERACTIVE_ONLY)
	}

	const name = workspace.row.name
	info(ctx, `Connecting to ${name}…`)
	const dir = mkdtempSync(join(tmpdir(), "kimchi-proto-ssh-"))
	const rcfile = join(dir, "bashrc")
	writeFileSync(
		rcfile,
		[
			`PS1='\\[\\e[32m\\]user@${name}\\[\\e[0m\\]:\\[\\e[34m\\]~\\[\\e[0m\\]\\$ '`,
			`printf '\\033[2mConnected to ${name} (prototype SSH). Type exit or Ctrl-D to leave.\\033[0m\\n'`,
			"",
		].join("\n"),
		{ mode: 0o600 },
	)
	const code = await runChildWithTTYHandoff({
		cmd: "bash",
		args: ["--noprofile", "--rcfile", rcfile, "-i"],
		env: { ...process.env },
		signal: ctx.signal,
		tui,
	})
	if (code !== 0 && code !== 130 && code !== 143) {
		warn(ctx, `Terminal exited with code ${code}.`)
	}
}

/** After create → Start Remote: switch this session in place (no /remote-workspaces picker). */
async function createPrototypeWorkspaceAndMaybeStartRemote(ctx: TeleportContext): Promise<boolean> {
	const ready = await runFirstWorkspaceSetupInSessionDefault({ cwd: ctx.cwd, ui: ctx.ui })
	if (ready?.entry !== "kimchi") return false
	setRemoteWorkspacePresentation(
		{
			workspaceName: ready.workspaceName,
			templateName: ready.templateName,
			...(ready.branch ? { branch: ready.branch } : {}),
		},
		false,
	)
	saveStartLocation("remote")
	rememberLastWorkspace({
		workspaceName: ready.workspaceName,
		templateName: ready.templateName,
	})
	return true
}

/** Prototype: workspaces + dummy sessions from the mock account (no cloud API). */
export function buildPrototypeRemoteTree(now = new Date()): RemoteWorkspaceNode[] {
	const workspaces = existingWorkspaces()
	const sessions = remoteSessionsFor(workspaces.map((workspace) => workspace.workspaceName))
	return workspaces.map((workspace, workspaceIndex) => {
		const workspaceId = `proto-${workspace.workspaceName}`
		const workspaceSessions = sessions
			.filter((session) => session.workspaceName === workspace.workspaceName)
			.map((session, sessionIndex): RemoteSessionNode => {
				const minutesAgo = (workspaceIndex + 1) * 15 + sessionIndex * 7
				return {
					workspaceId,
					workspaceName: workspace.workspaceName,
					sessionName: session.name,
					status: mockSessionStatus(session.status),
					clientConnected: session.status === "running",
					lastActivityAt: new Date(now.getTime() - minutesAgo * 60_000),
				}
			})
		const lastActivityAt =
			workspaceSessions
				.map((session) => session.lastActivityAt?.getTime() ?? 0)
				.reduce((max, value) => Math.max(max, value), 0) || undefined
		return {
			row: {
				id: workspaceId,
				name: workspace.workspaceName,
				displayName: workspace.workspaceName,
				status: workspace.status === "active" ? "active" : "idle",
				sessionCount: workspaceSessions.length,
				lastActivityAt: lastActivityAt ? new Date(lastActivityAt) : undefined,
				host: "prototype.local",
				// Dummy provisioned sizes for the details view (`i`).
				cpuMillicores: workspaceIndex === 0 ? 1500 : 2000,
				ramBytes: workspaceIndex === 0 ? 6 * 1024 ** 3 : 8 * 1024 ** 3,
				pvcSizeBytes: workspaceIndex === 0 ? 20 * 1024 ** 3 : 40 * 1024 ** 3,
			},
			sessions: workspaceSessions,
			unreachable: false,
		}
	})
}

export async function runRemoteSessions(_args: string, ctx: TeleportContext): Promise<void> {
	// Prototype host: browse mock workspaces/sessions without cloud credentials.
	if (isRemoteWorkspacePrototype()) {
		while (true) {
			status(ctx, undefined)
			const nodes = buildPrototypeRemoteTree()
			// No workspaces yet → skip the empty panel and start create immediately.
			if (nodes.length === 0) {
				await createPrototypeWorkspaceAndMaybeStartRemote(ctx)
				return
			}
			const result = await pickRemoteSessions(ctx, nodes)
			if (!result) return
			if (result.action === "create-workspace") {
				const started = await createPrototypeWorkspaceAndMaybeStartRemote(ctx)
				if (started) return
				continue
			}
			if (result.action === "open-session") {
				openPrototypeRemoteSession(result.node)
				info(ctx, `Opened “${result.node.sessionName}” in ${result.node.workspaceName}. This session is now Remote.`)
				return
			}
			if (result.action === "new-session") {
				startPrototypeNewSession(result.node)
				info(ctx, `Started a new Remote session in ${result.node.row.name}.`)
				return
			}
			if (result.action === "open-terminal") {
				await openPrototypeWorkspaceTerminal(ctx, result.node)
				return
			}
		}
	}

	if (!ctx.credentials.token) {
		refuse(ctx, "No credentials configured. Run `kimchi` and sign in (API key or SSO).")
	}

	// Verify once for orgId + userId; cache for the loop — also shared with
	// listWorkspaces/getQuotaUsage below so both skip their own duplicate verifyKey round-trip.
	let orgId: string
	let userId: string | undefined
	try {
		const verified = await verifyApiKey(ctx.credentials, { endpoint: ctx.endpoint })
		orgId = verified.organizationId
		userId = verified.userId
	} catch (err) {
		refuse(ctx, `Could not verify API key: ${err instanceof Error ? err.message : String(err)}`)
	}

	while (true) {
		status(ctx, "Loading…")
		// Quota footer fills in asynchronously: fire it alongside the workspace
		// list and hand the promise to the picker — its footer rows are reserved
		// either way and populate when the fetch settles. Failures degrade to
		// "no summary" (pre-caught so the picker never sees a rejection), and a
		// slow quota endpoint never delays the picker. Reuse the orgId verified
		// above to skip a duplicate verifyKey round-trip.
		const quotaPromise = getQuotaUsage(ctx.credentials, { endpoint: ctx.endpoint, signal: ctx.signal, orgId }).catch(
			() => undefined,
		)
		let workspaces: Workspace[]
		try {
			workspaces = await listWorkspaces(ctx.credentials, { endpoint: ctx.endpoint, signal: ctx.signal, orgId, userId })
		} catch (err) {
			status(ctx, undefined)
			refuse(ctx, `Could not list workspaces: ${err instanceof Error ? err.message : String(err)}`)
		}

		await ensureIncludeDirective(ctx)
		await syncSshConfig(workspaces, ctx)

		const nodes = await buildTree(workspaces, ctx)
		status(ctx, undefined)

		if (nodes.length === 0) {
			info(ctx, "Create a workspace in the Kimchi console, then reopen /remote-workspaces.")
			return
		}

		const result = await pickRemoteSessions(ctx, nodes, quotaPromise)
		if (!result) return

		if (result.action === "create-workspace") {
			info(ctx, "Create a workspace in the Kimchi console, then reopen /remote-workspaces.")
			continue
		}

		if (result.action === "open-terminal") {
			await runTerminal(result.node.row.id, ctx)
			return
		}

		if (result.action === "open-session") {
			await runAttachSession(
				{
					workspaceId: result.node.workspaceId,
					sessionName: result.node.sessionName,
					workspaceName: result.node.workspaceName,
				},
				ctx,
			)
			return
		}

		if (result.action === "new-session") {
			const { runTeleport } = await import("./teleport.js")
			await runTeleport(result.node.row.id, ctx)
			return
		}
	}
}

/**
 * Fetch every workspace's sessions in a single pass and assemble the tree:
 * one workspace node per workspace, with its visible sessions as children.
 *
 * Uses probe auth (GET + token exchange only) — never upsert or resume — so
 * opening `/remote-workspaces` does not wake hibernated workspaces. Connect /
 * attach paths still call authenticateWorkspace when the user explicitly
 * acts on a workspace.
 */
export async function buildTree(workspaces: Workspace[], ctx: TeleportContext): Promise<RemoteWorkspaceNode[]> {
	const results = await Promise.allSettled(
		workspaces.map(async (ws): Promise<SessionRow[]> => {
			const creds = await authenticateWorkspaceProbe(ws.id, ctx.credentials, {
				endpoint: ctx.endpoint,
			})
			const client = new WorkerClient(creds)
			const sessions = await listSessions(client, ctx.signal)
			return sessions.filter(isVisibleSession).map((s) => toRow(ws, s))
		}),
	)

	const slugMap = assignWorkspaceSlugs(workspaces)

	const nodes = workspaces.map((ws, idx): RemoteWorkspaceNode => {
		const res = results[idx]
		const listed = res?.status === "fulfilled"
		const sessions = listed ? res.value : []
		sessions.sort((a, b) => {
			const at = a.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
			const bt = b.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
			return bt - at
		})
		// Hibernated/suspended workspaces map to idle; their worker is down on
		// purpose, so a failed probe must not paint them "unreachable".
		// Only an active (or initializing) workspace that we cannot reach is.
		const expectedOffline = ws.status === "idle" || ws.status === "completed"
		const unreachable = !listed && !expectedOffline
		return {
			row: {
				id: ws.id,
				name: ws.name,
				displayName: slugMap.get(ws.id) ?? ws.name,
				status: ws.status,
				createdAt: ws.createdAt,
				lastActivityAt: ws.lastActivityAt,
				host: ws.host,
				sessionCount: listed ? sessions.length : expectedOffline ? 0 : "?",
				cpuMillicores: ws.cpuMillicores,
				ramBytes: ws.ramBytes,
				pvcSizeBytes: ws.pvcSizeBytes,
			},
			sessions,
			unreachable,
		}
	})

	nodes.sort((a, b) => {
		const at = a.row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
		const bt = b.row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
		return bt - at
	})
	return nodes
}

export function deriveStatus(s: Session): CombinedStatus {
	if (s.finishedAt) return "completed"
	if (!s.alive) return "idle"
	return s.clientConnected ? "active" : "disconnected"
}

export function toRow(ws: Workspace, s: Session): SessionRow {
	return {
		workspaceId: ws.id,
		workspaceName: ws.name,
		sessionName: s.name,
		cwd: s.cwd || undefined,
		status: deriveStatus(s),
		clientConnected: s.clientConnected,
		lastActivityAt: s.lastActivityAt ? new Date(s.lastActivityAt) : undefined,
	}
}
