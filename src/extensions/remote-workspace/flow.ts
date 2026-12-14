import { basename } from "node:path"
import { info, refuse, warn } from "../teleport/commands/errors.js"
import type { TeleportContext } from "../teleport/types.js"
import {
	DELETE_CANCEL,
	DELETE_WORKSPACE_NOTE,
	type PanelMessage,
	pickRemoteWorkspace,
	type RemoteWorkspaceResult,
	workspaceLabel,
} from "./browser/panel.js"
import {
	forgetChats,
	forgetKeptSession,
	forgetWorkspace,
	keepNode,
	keptChats,
	keptNodes,
	keptTitles,
	setKeptOwner,
	startListing,
} from "./listing.js"
import { attachSession, chatGoneNotice, goneNotice, openSavedChat, startNewSession } from "./new-session.js"
import type {
	RemoteSessionNode,
	RemoteWorkspaceNode,
	RemoteWorkspaceService,
	SavedChatNode,
	WorkspaceTarget,
} from "./service.js"
import { KeeperError } from "./sessions/keeper.js"
import { openShell } from "./shell.js"
import { type CreateWizardOutcome, openCreateWizard } from "./wizard/open.js"

/** A widget, not the status bar: kimchi's status line does not draw extension status keys. */
export const LOADING_WIDGET = "remote-workspace-loading"
export const LOADING_TEXT = "Loading remote workspaces…"

const UNKNOWN_CHAT_QUESTION = "A running session may already use this chat. Opening it twice can split it. Open anyway?"

// Module state, so `/new` and `/resume` keep it.
let lastWorkspaceId: string | undefined

/** For tests: forget the workspace the next browser selects. */
export function resetLastWorkspace(): void {
	lastWorkspaceId = undefined
}

function showLoading(ctx: TeleportContext): void {
	ctx.ui.setWidget(LOADING_WIDGET, [LOADING_TEXT])
}

function hideLoading(ctx: TeleportContext): void {
	ctx.ui.setWidget(LOADING_WIDGET, undefined)
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

function refreshFailedText(err: unknown): string {
	return `Could not refresh the list: ${errorText(err).replace(/\.+$/, "")}. It may be out of date.`
}

/** The PUT on wake sends the name back, so an unnamed workspace keeps a readable one. */
function fallbackName(ctx: TeleportContext): string {
	return basename(ctx.cwd) || "kimchi"
}

function targetOf(ctx: TeleportContext, node: RemoteWorkspaceNode): WorkspaceTarget {
	return { id: node.row.id, name: node.row.name || fallbackName(ctx), status: node.row.status }
}

/**
 * The wake row of the browser: resume the workspace, then list its sessions.
 * The kept list takes the result at once, so the next open and the next action see it awake.
 * An unreachable probe is kept too: the workspace did wake.
 */
async function wakeAndProbe(
	ctx: TeleportContext,
	service: RemoteWorkspaceService,
	node: RemoteWorkspaceNode,
	signal: AbortSignal,
): Promise<RemoteWorkspaceNode> {
	await service.wakeWorkspace(targetOf(ctx, node), ctx.cwd, signal)
	const probed = await service.probeWorkspace({ ...node, row: { ...node.row, status: "active" } }, signal)
	keepNode(probed)
	return probed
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

/** The chat keeps the message; the returned one shows in the next browser, which covers the chat. */
function report(ctx: TeleportContext, severity: PanelMessage["severity"], text: string): PanelMessage {
	if (severity === "info") info(ctx, text)
	else warn(ctx, text)
	return { text, severity }
}

function parentOf(nodes: RemoteWorkspaceNode[], session: { workspaceId: string }): RemoteWorkspaceNode | undefined {
	return nodes.find((n) => n.row.id === session.workspaceId)
}

function sessionTarget(
	ctx: TeleportContext,
	nodes: RemoteWorkspaceNode[],
	session: RemoteSessionNode | SavedChatNode,
): WorkspaceTarget {
	return {
		id: session.workspaceId,
		name: session.workspaceName || fallbackName(ctx),
		status: parentOf(nodes, session)?.row.status ?? "active",
	}
}

async function actOnWizard(ctx: TeleportContext, outcome: CreateWizardOutcome): Promise<void> {
	if (outcome.kind !== "created") return
	lastWorkspaceId = outcome.workspace.id
	if (outcome.next === "session") await startNewSession(ctx, outcome.workspace)
	else if (outcome.next === "shell") await openShell(ctx, outcome.workspace)
}

/**
 * `/remote-workspaces`: list the user's workspaces without waking any, show the
 * browser, run the picked action, and show the browser again for actions that
 * stay in it (rename, delete, stop).
 */
export async function runRemoteWorkspace(ctx: TeleportContext, service: RemoteWorkspaceService): Promise<void> {
	// The first backend call can be slow; show that something is happening.
	showLoading(ctx)
	try {
		const { orgId, userId } = await service.identity()
		setKeptOwner(`${ctx.endpoint ?? ""}\n${orgId}\n${userId ?? ""}`)
	} catch (err) {
		refuse(ctx, `Could not verify your credentials: ${errorText(err)}`)
	} finally {
		// A kept list opens the panel at once, and a line left under it would look stale.
		hideLoading(ctx)
	}

	let firstRound = true
	let message: PanelMessage | undefined
	let openSessionsOf: string | undefined
	while (true) {
		// The quota footer fills in when this settles; a slow or failed quota
		// call must never delay or break the browser.
		const quotaPromise = service.quota(ctx.signal).catch(() => undefined)
		// The panel's background work stops when it closes: the picked action may need the network.
		const round = new AbortController()
		const signal = ctx.signal ? AbortSignal.any([ctx.signal, round.signal]) : round.signal
		const listing = startListing(service, signal)
		// An empty kept list shows nothing useful, and the first-workspace wizard must stay reachable.
		const kept = keptNodes()
		const showKept = kept !== undefined && (kept.length > 0 || !firstRound)

		let nodes: RemoteWorkspaceNode[]
		if (showKept) {
			nodes = kept
			listing.fresh.catch((err) => listing.post({ text: refreshFailedText(err), severity: "warning" }))
		} else {
			showLoading(ctx)
			try {
				nodes = await listing.fresh
			} catch (err) {
				round.abort()
				refuse(ctx, `Could not list workspaces: ${errorText(err)}`)
			} finally {
				hideLoading(ctx)
			}
			// Only a fresh list on the first round sends a user without workspaces to create one.
			// After deleting the last workspace, the empty browser stays, and `c` still works.
			if (nodes.length === 0 && firstRound) {
				round.abort()
				await actOnWizard(ctx, await openCreateWizard(ctx, service, { firstWorkspace: true }))
				return
			}
		}
		firstRound = false

		let result: RemoteWorkspaceResult | undefined
		try {
			result = await pickRemoteWorkspace(ctx, nodes, quotaPromise, {
				selectedId: lastWorkspaceId,
				message,
				loadChats: listing.loadChats,
				cachedChats: keptChats,
				knownTitles: keptTitles,
				openSessionsOf,
				feed: listing.feed,
				wake: (node, wakeSignal) => wakeAndProbe(ctx, service, node, wakeSignal),
			})
		} finally {
			round.abort()
		}
		if (!result) return
		// The panel may have shown a newer list than it opened with.
		const next = await handleAction(ctx, service, keptNodes() ?? nodes, result)
		if (next === "done") return
		message = next?.message
		openSessionsOf = next?.openSessionsOf
	}
}

/**
 * What follows an action: the command ends, or the browser shows again, with a message or without.
 * `openSessionsOf` opens it on the sessions of that workspace instead of the workspace list.
 */
type NextStep = "done" | { message?: PanelMessage; openSessionsOf?: string } | undefined

async function handleAction(
	ctx: TeleportContext,
	service: RemoteWorkspaceService,
	nodes: RemoteWorkspaceNode[],
	result: RemoteWorkspaceResult,
): Promise<NextStep> {
	// Before the action runs, so a failed one selects its workspace too.
	if (result.action !== "create-workspace") {
		lastWorkspaceId = "row" in result.node ? result.node.row.id : result.node.workspaceId
	}

	if (result.action === "open-terminal") {
		await openShell(ctx, targetOf(ctx, result.node))
		return "done"
	}

	// These change the sessions of the workspace, so the kept ones would be out of date.
	if (
		result.action === "open-session" ||
		result.action === "open-chat" ||
		result.action === "new-session" ||
		result.action === "resume-chat"
	) {
		forgetChats("row" in result.node ? result.node.row.id : result.node.workspaceId)
	}

	if (result.action === "open-session") {
		const session = result.node
		// A session that ended after the list was read: show the fresh list.
		const outcome = await attachSession(ctx, sessionTarget(ctx, nodes, session), session)
		if (outcome === "attached") return "done"
		return { message: { text: goneNotice(session.sessionName), severity: "warning" } }
	}

	if (result.action === "open-chat") {
		const chat = result.node
		const target = sessionTarget(ctx, nodes, chat)
		let outcome = await openSavedChat(ctx, target, chat)
		if (outcome === "unknown") {
			if (!(await confirmChoice(ctx, "Open chat", UNKNOWN_CHAT_QUESTION, "Open anyway"))) return undefined
			outcome = await openSavedChat(ctx, target, chat, { allowUnknown: true })
		}
		if (outcome === "opened") return "done"
		return { message: { text: chatGoneNotice(target.name), severity: "warning" } }
	}

	if (result.action === "new-session") {
		await startNewSession(ctx, targetOf(ctx, result.node))
		return "done"
	}

	if (result.action === "resume-chat") {
		await startNewSession(ctx, targetOf(ctx, result.node), { resume: true })
		return "done"
	}

	if (result.action === "create-workspace") {
		await actOnWizard(ctx, await openCreateWizard(ctx, service, { firstWorkspace: false }))
		return "done"
	}

	if (result.action === "rename-workspace") {
		const row = result.node.row
		const next = (await ctx.ui.input(`Rename ${workspaceLabel(row)}`, row.name))?.trim()
		if (!next || next === row.name) return undefined
		try {
			await service.renameWorkspace(row.id, next)
			return { message: report(ctx, "info", `Renamed to ${next}`) }
		} catch (err) {
			return { message: report(ctx, "warning", `Could not rename workspace: ${errorText(err)}`) }
		}
	}

	if (result.action === "delete-workspace") {
		const row = result.node.row
		const label = workspaceLabel(row)
		const countSuffix =
			row.sessionCount === "?"
				? " (running session count unknown; existing sessions will be destroyed too)"
				: typeof row.sessionCount === "number" && row.sessionCount > 0
					? ` and its ${row.sessionCount} running session${row.sessionCount === 1 ? "" : "s"}`
					: ""
		const question = `Delete workspace ${label}${countSuffix}? ${DELETE_WORKSPACE_NOTE}`
		if (!(await confirmChoice(ctx, "Delete workspace", question, `Delete ${label}`))) return undefined
		try {
			await service.deleteWorkspace(row.id)
			forgetWorkspace(row.id)
			return { message: report(ctx, "info", `Deleted ${label}`) }
		} catch (err) {
			return { message: report(ctx, "warning", `Could not delete workspace: ${errorText(err)}`) }
		}
	}

	if (result.action === "stop-session") {
		const session = result.node
		const target = sessionTarget(ctx, nodes, session)
		const name = session.sessionName
		// The row shows the title, so the question must too.
		const shown = session.title ? `${session.title} (${name})` : name
		const question = `Stop session ${shown} in ${target.name}? kimchi exits. Saved chats stay in the workspace.`
		// The user stays where they pressed `d`, whatever the outcome.
		const openSessionsOf = target.id
		if (!(await confirmChoice(ctx, "Stop session", question, `Stop ${name}`))) return { openSessionsOf }
		try {
			await service.stopSession(target, name, ctx.signal)
			forgetChats(target.id)
			forgetKeptSession(target.id, name)
			return { message: report(ctx, "info", `Stopped ${name}`), openSessionsOf }
		} catch (err) {
			// tmux's own failure already says "Could not stop session <name>: …".
			const text = err instanceof KeeperError ? err.message : `Could not stop session: ${errorText(err)}`
			return { message: report(ctx, "warning", text), openSessionsOf }
		}
	}

	const unhandled: never = result
	throw new Error(`Unhandled remote workspace action: ${JSON.stringify(unhandled)}`)
}
