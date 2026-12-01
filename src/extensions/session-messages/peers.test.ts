import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import {
	type A2aMedium,
	a2aKey,
	a2aPeer,
	findPeer,
	hashRef,
	listPeers,
	type Peer,
	remoteSessionsDir,
	requestPeer,
} from "./peers.js"
import { isRef, type Request } from "./transport.js"

const cleanup: Array<() => void> = []
afterEach(() => {
	for (const done of cleanup.splice(0)) done()
})

/** live-sessions and remote-sessions beside each other, as in ~/.config/kimchi. */
function folders() {
	const root = mkdtempSync(join(tmpdir(), "ksp-"))
	cleanup.push(() => rmSync(root, { recursive: true, force: true }))
	const live = join(root, "live-sessions")
	mkdirSync(live)
	mkdirSync(remoteSessionsDir(live))
	return { live, remote: remoteSessionsDir(live) }
}

/** A session at `path` that answers who it is after `delayMs`. */
async function session(path: string, ref: string, delayMs = 0) {
	const server = net.createServer((socket) =>
		socket.once("data", () => {
			const info = {
				protocol: 2,
				name: ref,
				ref,
				cwd: `/work/${ref}`,
				repository: "/work",
				state: "idle",
				startedAt: 1,
			}
			setTimeout(() => socket.end(`${JSON.stringify({ ok: true, info })}\n`), delayMs)
		}),
	)
	server.listen(path)
	await once(server, "listening")
	cleanup.push(() => server.close())
}

const message: Request = { type: "message", from: "a1 [000001]", ref: "000001", mode: "default", text: "hi", hops: 1 }

it("lists sessions in both folders, each with its folder's wait, then A2A peers, each ref once", async () => {
	const { live, remote } = folders()
	await session(join(live, "00000a.sock"), "00000a")
	await session(join(remote, "00000b.sock"), "00000b")
	const agent = a2aPeer("ci", { kind: "a2a", url: "http://127.0.0.1:9/" })
	const peers = await listPeers(live, undefined, [agent, { ...agent, name: "twin" }])
	expect(peers.map((peer) => [peer.ref, peer.link])).toEqual([
		["00000a", { kind: "socket", path: join(live, "00000a.sock"), remote: false }],
		["00000b", { kind: "socket", path: join(remote, "00000b.sock"), remote: true }],
		[agent.ref, agent.link],
		[agent.ref, agent.link],
	])
	expect(await findPeer(live, "00000b", [])).toEqual(expect.objectContaining({ ref: "00000b" }))
	expect(await findPeer(live, agent.ref, [agent])).toBe(agent)
	expect(await findPeer(live, "00000c", [])).toBeUndefined()
	// Two answering to one ref name neither, so nothing goes to the wrong one.
	expect(await findPeer(live, agent.ref, [agent, { ...agent, name: "twin" }])).toBeUndefined()
})

it("gives A2A peers a six-hex ref from their configured name and address, or task, and the shape of a session", () => {
	const agent = a2aPeer("ci", { kind: "a2a", url: "http://127.0.0.1:9/" })
	expect(isRef(agent.ref)).toBe(true)
	expect(agent.ref).toBe(hashRef(a2aKey("ci", "http://127.0.0.1:9/")))
	expect(a2aPeer("ci", { kind: "a2a", url: "http://127.0.0.1:10/" }).ref).not.toBe(agent.ref)
	expect(a2aPeer("A2A client", { kind: "requester", taskId: "t1", summary: "" }).ref).toBe(hashRef("t1"))
	expect(agent).toEqual(expect.objectContaining({ protocol: 2, cwd: "", state: "idle" }))
	expect(agent.approvals).toBeUndefined()
})

it("sends each request the way its link says: a local or bridged socket with its wait, or over A2A", async () => {
	const { remote } = folders()
	await session(join(remote, "00000b.sock"), "00000b", 1_000)
	const bridged: Peer = {
		...a2aPeer("b", { kind: "a2a", url: "http://x/" }),
		link: { kind: "socket", path: join(remote, "00000b.sock"), remote: true },
	}
	const medium: A2aMedium = {
		toAgent: vi.fn(async () => ({ ok: true }) as const),
		toRequester: vi.fn(() => ({ ok: true }) as const),
	}
	// One second is too slow for a socket on this machine, and in time for a bridged one.
	const local = { ...bridged, link: { kind: "socket", path: join(remote, "00000b.sock"), remote: false } } as Peer
	await expect(requestPeer(local, { type: "info" }, medium)).rejects.toThrow("no answer")
	expect(await requestPeer(bridged, { type: "info" }, medium)).toEqual(expect.objectContaining({ ok: true }))

	const agent = a2aPeer("ci", { kind: "a2a", url: "http://127.0.0.1:9/" })
	const client = a2aPeer("A2A client", { kind: "requester", taskId: "t1", summary: "Run the tests." })
	await requestPeer(agent, message, medium)
	await requestPeer(client, message, medium)
	expect(medium.toAgent).toHaveBeenCalledWith(agent, message)
	expect(medium.toRequester).toHaveBeenCalledWith(client, message)
	expect(await requestPeer(client, { type: "watch" }, medium)).toEqual({
		ok: false,
		error: "it is reached over A2A, which offers no watch; its answers arrive here by themselves",
	})
})

it("lists a bridge too slow for a local socket only when asked to wait for it", async () => {
	const { live, remote } = folders()
	await session(join(remote, "00000b.sock"), "00000b", 1_000)
	expect(await listPeers(live, undefined, [], true)).toEqual([])
	expect((await listPeers(live, undefined)).map((peer) => peer.ref)).toEqual(["00000b"])
})
