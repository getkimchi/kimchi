/**
 * The workspace list of the browser: it shows at once, and the sessions fill in behind it.
 * Kept in module memory, so the next open (also after `/new` and `/resume`) shows the last
 * list at once and refreshes it. Surface-free: the panel reads it through its feed.
 */

import type { PanelFeed, PanelMessage, PanelUpdate } from "./browser/panel.js"
import { isRunning, type RemoteWorkspaceNode, type RemoteWorkspaceService, type WorkspaceChats } from "./service.js"
import { cleanRemoteText } from "./sessions/remote-text.js"

/** Probes and chat preloads together: each spawns ssh, and a preload also starts a remote kimchi. */
export const BACKGROUND_LIMIT = 3

/** Who the kept state belongs to: another account must never see it. */
let keptOwner: string | undefined
let keptList: RemoteWorkspaceNode[] | undefined
const keptChatsById = new Map<string, WorkspaceChats>()
/** By workspace ID, then tmux session name. */
const keptTitlesById = new Map<string, Map<string, string>>()

/** Forget the kept owner, list and sessions. */
export function resetListingCache(): void {
	keptOwner = undefined
	keptList = undefined
	keptChatsById.clear()
	keptTitlesById.clear()
}

/** Call before reading the kept state. A new owner, such as after `/login` as another account, starts with nothing kept. */
export function setKeptOwner(owner: string): void {
	if (owner !== keptOwner) resetListingCache()
	keptOwner = owner
}

/** The last list, with every probe that settled; undefined before the first list. */
export function keptNodes(): RemoteWorkspaceNode[] | undefined {
	return keptList
}

export function keptChats(workspaceId: string): WorkspaceChats | undefined {
	return keptChatsById.get(workspaceId)
}

/** The last chat title kimchi saw for each tmux session, so a failed chat list can still show it. */
export function keptTitles(workspaceId: string): ReadonlyMap<string, string> | undefined {
	return keptTitlesById.get(workspaceId)
}

/** After a delete: the next open must not show the workspace until a fresh list says so. */
export function forgetWorkspace(workspaceId: string): void {
	keptList = keptList?.filter((node) => node.row.id !== workspaceId)
	keptChatsById.delete(workspaceId)
	keptTitlesById.delete(workspaceId)
}

/** After a rename: the next open and the next action must not use the old name while the list refreshes. */
export function renameKeptWorkspace(workspaceId: string, name: string): void {
	const shown = cleanRemoteText(name)
	const rename = <T extends { workspaceName: string }>(item: T): T => ({ ...item, workspaceName: shown })
	keptList = keptList?.map((node) =>
		node.row.id === workspaceId
			? { ...node, row: { ...node.row, name: shown, rawName: name }, sessions: node.sessions.map(rename) }
			: node,
	)
	const chats = keptChatsById.get(workspaceId)
	if (chats) keptChatsById.set(workspaceId, { sessions: chats.sessions.map(rename), saved: chats.saved.map(rename) })
}

/** A result kimchi learned outside the listing, such as a wake, so the next open shows it. */
export function keepNode(node: RemoteWorkspaceNode): void {
	if (!keptList?.some((kept) => kept.row.id === node.row.id)) return
	keptList = keptList.map((kept) => (kept.row.id === node.row.id ? node : kept))
	keptChatsById.delete(node.row.id)
}

/** After the sessions of a workspace changed. */
export function forgetChats(workspaceId: string): void {
	// The titles stay: a stop or a new session does not change the titles of the other sessions.
	keptChatsById.delete(workspaceId)
}

/** After a stop: the next open must not count or list the stopped session. */
export function forgetKeptSession(workspaceId: string, sessionName: string): void {
	keptList = keptList?.map((node) => {
		if (node.row.id !== workspaceId) return node
		const sessions = node.sessions.filter((s) => s.sessionName !== sessionName)
		if (sessions.length === node.sessions.length) return node
		const count = node.row.sessionCount
		const sessionCount = typeof count === "number" ? Math.max(0, count - 1) : count
		return { ...node, row: { ...node.row, sessionCount }, sessions }
	})
}

function titlesOf(chats: WorkspaceChats): Map<string, string> {
	const titles = new Map<string, string>()
	for (const session of chats.sessions) if (session.title) titles.set(session.sessionName, session.title)
	return titles
}

export interface Listing {
	feed: PanelFeed
	/** The fresh list. The caller handles its failure. */
	fresh: Promise<RemoteWorkspaceNode[]>
	/** One request per workspace at a time: a running preload is reused. */
	loadChats(node: RemoteWorkspaceNode, signal: AbortSignal): Promise<WorkspaceChats>
	/** Show a message in the panel. */
	post(message: PanelMessage): void
}

/** Only then can kimchi list the chats without waking the workspace. */
function canPreload(node: RemoteWorkspaceNode): boolean {
	return isRunning(node) && !node.pending
}

function sessionNames(sessions: { sessionName: string }[]): string {
	return sessions
		.map((s) => s.sessionName)
		.sort()
		.join("\n")
}

/** A kept workspace that was probed keeps its count until its new probe settles, so it does not flicker. */
function withKeptCounts(fresh: RemoteWorkspaceNode[], kept: RemoteWorkspaceNode[] | undefined): RemoteWorkspaceNode[] {
	if (!kept) return fresh
	const byId = new Map(kept.map((node) => [node.row.id, node]))
	return fresh.map((node) => {
		const old = byId.get(node.row.id)
		const probed = old !== undefined && (old.keeper !== undefined || old.unreachable)
		if (!node.pending || !old || !probed) return node
		const { pending: _pending, ...rest } = node
		return {
			...rest,
			row: { ...node.row, sessionCount: old.row.sessionCount },
			sessions: old.sessions,
			unreachable: old.unreachable,
			keeper: old.keeper,
		}
	})
}

/**
 * List the workspaces, then probe each running one and preload its chats, at most
 * BACKGROUND_LIMIT jobs at once. Everything stops when `signal` aborts (the panel closed).
 */
export function startListing(service: RemoteWorkspaceService, signal: AbortSignal): Listing {
	// Updates wait here until the panel subscribes, so none is lost before it opens.
	const buffered: PanelUpdate[] = []
	let listener: ((update: PanelUpdate) => void) | undefined
	let closed = false
	const emit = (update: PanelUpdate): void => {
		if (signal.aborted || closed) return
		if (listener) listener(update)
		else buffered.push(update)
	}
	const feed: PanelFeed = {
		subscribe(next) {
			listener = next
			for (const update of buffered.splice(0)) next(update)
			return () => {
				listener = undefined
				closed = true
			}
		},
	}

	const queue: (() => Promise<void>)[] = []
	let running = 0
	const pump = (): void => {
		while (running < BACKGROUND_LIMIT && !signal.aborted) {
			const job = queue.shift()
			if (!job) return
			running++
			job()
				.catch(() => undefined)
				.finally(() => {
					running--
					pump()
				})
		}
	}
	const schedule = (job: () => Promise<void>): void => {
		queue.push(job)
		pump()
	}
	signal.addEventListener("abort", () => queue.splice(0), { once: true })

	const inFlight = new Map<string, Promise<WorkspaceChats>>()
	const loadedHere = new Set<string>()
	const requestChats = (node: RemoteWorkspaceNode, requestSignal: AbortSignal): Promise<WorkspaceChats> => {
		const id = node.row.id
		const request: Promise<WorkspaceChats> = service
			.listChats(node, requestSignal)
			.then((chats) => {
				// A closed panel's result could overwrite what a later action forgot.
				if (!signal.aborted) {
					keptChatsById.set(id, chats)
					keptTitlesById.set(id, titlesOf(chats))
					loadedHere.add(id)
				}
				return chats
			})
			.finally(() => {
				if (inFlight.get(id) === request) inFlight.delete(id)
			})
		inFlight.set(id, request)
		return request
	}

	const preload = (node: RemoteWorkspaceNode): void =>
		schedule(async () => {
			const id = node.row.id
			if (inFlight.has(id) || loadedHere.has(id)) return
			// A failed preload stays silent: the panel's own load on `→` reports it.
			await requestChats(node, signal).catch(() => undefined)
		})

	const probe = (node: RemoteWorkspaceNode): void =>
		schedule(async () => {
			const settled = await service.probeWorkspace(node, signal)
			if (signal.aborted) return
			const { id } = settled.row
			keptList = keptList?.map((kept) => (kept.row.id === id ? settled : kept))
			// Kept chats that list other tmux sessions than the probe found would contradict the count.
			const chats = keptChatsById.get(id)
			if (chats && sessionNames(chats.sessions) !== sessionNames(settled.sessions)) keptChatsById.delete(id)
			emit({ kind: "node", node: settled })
			if (canPreload(settled)) preload(settled)
		})

	const fresh = service.listWorkspaces(signal).then((listed) => {
		const nodes = withKeptCounts(listed, keptList)
		if (signal.aborted) return nodes
		keptList = nodes
		emit({ kind: "nodes", nodes })
		nodes.forEach((shown, index) => {
			if (listed[index].pending) probe(shown)
		})
		return nodes
	})
	// The caller handles the failure; this only keeps it from being reported as unhandled.
	fresh.catch(() => undefined)

	return {
		feed,
		fresh,
		loadChats(node, panelSignal) {
			const id = node.row.id
			const running = inFlight.get(id)
			if (running) return running
			const request = requestChats(node, AbortSignal.any([signal, panelSignal]))
			// Going back and in again must start a new request, not get the aborted one.
			panelSignal.addEventListener(
				"abort",
				() => {
					if (inFlight.get(id) === request) inFlight.delete(id)
				},
				{ once: true },
			)
			return request
		},
		post(message) {
			emit({ kind: "message", message })
		},
	}
}
