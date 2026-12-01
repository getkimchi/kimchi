import { createHash } from "node:crypto"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
	ask,
	type Pending,
	REMOTE_TIMEOUT_MS,
	REQUEST_TIMEOUT_MS,
	type Reply,
	type Request,
	SESSION_PROTOCOL,
	type SessionInfo,
} from "./transport.js"

/** How a request reaches a peer. */
export type PeerLink =
	/** A session's socket on this machine, or one forwarded from another machine into remote-sessions. */
	| { kind: "socket"; path: string; remote: boolean }
	/** An A2A agent the settings file names; its token comes from the named environment variable. */
	| { kind: "a2a"; url: string; tokenEnv?: string }
	/** An A2A client whose task this session works on, with the first line of its request. */
	| { kind: "requester"; taskId: string; summary: string }

/** A peer as lists, tags and replies see it, with the way to reach it. */
export type Peer = SessionInfo & { link: PeerLink }

export type MessageRequest = Extract<Request, { type: "message" }>

/** What carries a message over A2A: to a configured agent, or back to a client whose task this session holds. */
export interface A2aMedium {
	toAgent(peer: Peer, request: MessageRequest): Promise<Reply>
	toRequester(peer: Peer, request: MessageRequest): Reply
}

export const address = (session: Pick<SessionInfo, "name" | "ref">) => `${session.name} [${session.ref}]`

export const shortHome = (path: string) => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path)

/** Sockets forwarded from other machines sit beside this machine's own, in a folder no session listens in. */
export const remoteSessionsDir = (liveDir: string) => join(dirname(liveDir), "remote-sessions")

const timeoutOf = (remote: boolean) => (remote ? REMOTE_TIMEOUT_MS : REQUEST_TIMEOUT_MS)

/** Six hex digits for a peer without a session id, shaped like a session's ref so tags and replies take it. */
export const hashRef = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 6)

/** An A2A agent's identity: its configured name and address together, so a name moved elsewhere is a new peer. */
export const a2aKey = (name: string, url: string) => JSON.stringify([name, url])

/** An A2A agent or client in the shape of a session; it has no folder, branch or approvals. */
export function a2aPeer(name: string, link: Exclude<PeerLink, { kind: "socket" }>, startedAt = 0): Peer {
	const ref = hashRef(link.kind === "a2a" ? a2aKey(name, link.url) : link.taskId)
	return { protocol: SESSION_PROTOCOL, name, ref, cwd: "", repository: "", state: "idle", startedAt, link }
}

async function socketPeer(path: string, remote: boolean, timeoutMs = timeoutOf(remote)): Promise<Peer | undefined> {
	try {
		const reply = await ask(path, { type: "info" }, undefined, timeoutMs)
		if (!reply.ok || !reply.info || basename(path) !== `${reply.info.ref}.sock`) return undefined
		return { ...reply.info, link: { kind: "socket", path, remote } }
	} catch (err) {
		// A timeout still belongs to a live owner; only refusal proves the socket was left by a session that crashed.
		if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") rmSync(path, { force: true })
		return undefined
	}
}

/**
 * The sessions that answer in either folder, newest first, then `others`. `quick` gives bridged sockets the wait a
 * local one gets, so a slow or silent bridge never holds up typing; a bridge it misses is still reached in full.
 */
export async function listPeers(
	liveDir: string,
	selfRef: string | undefined,
	others: Peer[] = [],
	quick = false,
): Promise<Peer[]> {
	const found = await Promise.all(
		[false, true].flatMap((remote) => {
			const dir = remote ? remoteSessionsDir(liveDir) : liveDir
			let files: string[]
			try {
				files = readdirSync(dir)
			} catch {
				return []
			}
			return files
				.filter((file) => file.endsWith(".sock") && file !== `${selfRef}.sock`)
				.map((file) => socketPeer(join(dir, file), remote, quick ? REQUEST_TIMEOUT_MS : timeoutOf(remote)))
		}),
	)
	return [...found.filter((peer) => peer !== undefined).sort((a, b) => b.startedAt - a.startedAt), ...others]
}

/** The one peer a ref names; undefined when it is gone, or when two answer to it. */
export async function findPeer(liveDir: string, ref: string, others: Peer[]): Promise<Peer | undefined> {
	const candidates = others.filter((peer) => peer.ref === ref)
	for (const remote of [false, true]) {
		const path = join(remote ? remoteSessionsDir(liveDir) : liveDir, `${ref}.sock`)
		const peer = existsSync(path) ? await socketPeer(path, remote) : undefined
		if (peer) candidates.push(peer)
	}
	return candidates.length === 1 ? candidates[0] : undefined
}

/** The one way a request reaches a peer, whatever carries it. */
export function requestPeer(peer: Peer, request: Request, a2a: A2aMedium, pending?: Pending): Promise<Reply> {
	const { link } = peer
	if (link.kind === "socket") return ask(link.path, request, pending, timeoutOf(link.remote))
	if (request.type !== "message")
		return Promise.resolve({
			ok: false,
			error: "it is reached over A2A, which offers no watch; its answers arrive here by themselves",
		})
	return link.kind === "a2a" ? a2a.toAgent(peer, request) : Promise.resolve(a2a.toRequester(peer, request))
}
