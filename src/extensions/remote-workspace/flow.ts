import { basename } from "node:path"
import { info, refuse, warn } from "../teleport/commands/errors.js"
import type { TeleportContext } from "../teleport/types.js"
import {
	DELETE_CANCEL,
	DELETE_WORKSPACE_NOTE,
	pickRemoteWorkspace,
	type RemoteWorkspaceResult,
	workspaceLabel,
} from "./browser/panel.js"
import { attachSession, startNewSession } from "./new-session.js"
import type { RemoteSessionNode, RemoteWorkspaceNode, RemoteWorkspaceService, WorkspaceTarget } from "./service.js"
import { KeeperError } from "./sessions/keeper.js"
import { openShell } from "./shell.js"
import { type CreateWizardOutcome, openCreateWizard } from "./wizard/open.js"

/** A widget, not the status bar: kimchi's status line does not draw extension status keys. */
export const LOADING_WIDGET = "remote-workspace-loading"
export const LOADING_TEXT = "Loading remote workspaces…"

function showLoading(ctx: TeleportContext): void {
	ctx.ui.setWidget(LOADING_WIDGET, [LOADING_TEXT])
}

function hideLoading(ctx: TeleportContext): void {
	ctx.ui.setWidget(LOADING_WIDGET, undefined)
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

/** The PUT on wake sends the name back, so an unnamed workspace keeps a readable one. */
function fallbackName(ctx: TeleportContext): string {
	return basename(ctx.cwd) || "kimchi"
}

function targetOf(ctx: TeleportContext, node: RemoteWorkspaceNode): WorkspaceTarget {
	return { id: node.row.id, name: node.row.name || fallbackName(ctx), status: node.row.status }
}

/** Esc and Cancel both keep the item; only the confirm option acts. */
async function confirmChoice(
	ctx: TeleportContext,
	title: string,
	question: string,
	confirmLabel: string,
): Promise<boolean> {
	const choice = await ctx.ui.select(`${title}\n${question}`, [DELETE_CANCEL, confirmLabel])
	return choice === confirmLabel
}

function parentOf(nodes: RemoteWorkspaceNode[], session: RemoteSessionNode): RemoteWorkspaceNode | undefined {
	return nodes.find((n) => n.row.id === session.workspaceId)
}

function sessionTarget(
	ctx: TeleportContext,
	nodes: RemoteWorkspaceNode[],
	session: RemoteSessionNode,
): WorkspaceTarget {
	return {
		id: session.workspaceId,
		name: session.workspaceName || fallbackName(ctx),
		status: parentOf(nodes, session)?.row.status ?? "active",
	}
}

async function actOnWizard(ctx: TeleportContext, outcome: CreateWizardOutcome): Promise<void> {
	if (outcome.kind !== "created") return
	if (outcome.next === "session") await startNewSession(ctx, outcome.workspace)
	else if (outcome.next === "shell") await openShell(ctx, outcome.workspace)
}

/**
 * `/remote-workspace`: list the user's workspaces without waking any, show the
 * browser, run the picked action, and show the browser again for actions that
 * stay in it (rename, delete).
 */
export async function runRemoteWorkspace(ctx: TeleportContext, service: RemoteWorkspaceService): Promise<void> {
	// The first backend call can be slow; show that something is happening.
	showLoading(ctx)
	try {
		await service.identity()
	} catch (err) {
		hideLoading(ctx)
		refuse(ctx, `Could not verify your credentials: ${errorText(err)}`)
	}

	let firstRound = true
	while (true) {
		showLoading(ctx)
		// The quota footer fills in when this settles; a slow or failed quota
		// call must never delay or break the browser.
		const quotaPromise = service.quota(ctx.signal).catch(() => undefined)
		let nodes: RemoteWorkspaceNode[]
		try {
			nodes = await service.listWorkspaceTree(ctx.signal)
		} catch (err) {
			refuse(ctx, `Could not list workspaces: ${errorText(err)}`)
		} finally {
			hideLoading(ctx)
		}

		// Only the first round sends a user without workspaces to create one.
		// After deleting the last workspace, the empty browser stays, and `c` still works.
		if (nodes.length === 0 && firstRound) {
			await actOnWizard(ctx, await openCreateWizard(ctx, service, { firstWorkspace: true }))
			return
		}
		firstRound = false

		const result = await pickRemoteWorkspace(ctx, nodes, quotaPromise)
		if (!result) return
		if (await handleAction(ctx, service, nodes, result)) return
	}
}

/** Returns true when the command is done, false to show the browser again. */
async function handleAction(
	ctx: TeleportContext,
	service: RemoteWorkspaceService,
	nodes: RemoteWorkspaceNode[],
	result: RemoteWorkspaceResult,
): Promise<boolean> {
	if (result.action === "open-terminal") {
		await openShell(ctx, targetOf(ctx, result.node))
		return true
	}

	if (result.action === "open-session") {
		const session = result.node
		// A session that ended after the list was read: show the fresh list.
		return (await attachSession(ctx, sessionTarget(ctx, nodes, session), session)) === "attached"
	}

	if (result.action === "new-session") {
		await startNewSession(ctx, targetOf(ctx, result.node))
		return true
	}

	if (result.action === "resume-chat") {
		await startNewSession(ctx, targetOf(ctx, result.node), { resume: true })
		return true
	}

	if (result.action === "create-workspace") {
		await actOnWizard(ctx, await openCreateWizard(ctx, service, { firstWorkspace: false }))
		return true
	}

	if (result.action === "rename-workspace") {
		const row = result.node.row
		const next = (await ctx.ui.input(`Rename ${workspaceLabel(row)}`, row.name))?.trim()
		if (!next || next === row.name) return false
		try {
			await service.renameWorkspace(row.id, next)
			info(ctx, `Renamed to ${next}`)
		} catch (err) {
			warn(ctx, `Could not rename workspace: ${errorText(err)}`)
		}
		return false
	}

	if (result.action === "delete-workspace") {
		const row = result.node.row
		const label = workspaceLabel(row)
		const countSuffix =
			row.sessionCount === "?"
				? " (session count unknown; existing sessions will be destroyed too)"
				: typeof row.sessionCount === "number" && row.sessionCount > 0
					? ` and its ${row.sessionCount} session${row.sessionCount === 1 ? "" : "s"}`
					: ""
		const question = `Delete workspace ${label}${countSuffix}? ${DELETE_WORKSPACE_NOTE}`
		if (!(await confirmChoice(ctx, "Delete workspace", question, `Delete ${label}`))) return false
		try {
			await service.deleteWorkspace(row.id)
			info(ctx, `Deleted ${label}`)
		} catch (err) {
			warn(ctx, `Could not delete workspace: ${errorText(err)}`)
		}
		return false
	}

	if (result.action === "stop-session") {
		const session = result.node
		const target = sessionTarget(ctx, nodes, session)
		const name = session.sessionName
		const question = `Stop session ${name} in ${target.name}? kimchi exits. Saved chats stay in the workspace.`
		if (!(await confirmChoice(ctx, "Stop session", question, `Stop ${name}`))) return false
		try {
			await service.stopSession(target, name, ctx.signal)
			info(ctx, `Stopped ${name}`)
		} catch (err) {
			// tmux's own failure already says "Could not stop session <name>: …".
			warn(ctx, err instanceof KeeperError ? err.message : `Could not stop session: ${errorText(err)}`)
		}
		return false
	}

	const unhandled: never = result
	throw new Error(`Unhandled remote workspace action: ${JSON.stringify(unhandled)}`)
}
