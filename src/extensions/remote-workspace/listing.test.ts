import { beforeEach, describe, expect, it } from "vitest"
import { createFakeRemoteWorkspaceService } from "../__mocks__/remote-workspace-service.js"
import type { PanelUpdate } from "./browser/panel.js"
import {
	BACKGROUND_LIMIT,
	forgetChats,
	forgetKeptSession,
	forgetWorkspace,
	keepNode,
	keptChats,
	keptNodes,
	keptTitles,
	renameKeptWorkspace,
	resetListingCache,
	setKeptOwner,
	startListing,
} from "./listing.js"
import type { RemoteSessionNode, RemoteWorkspaceNode, WorkspaceChats } from "./service.js"

function node(
	id: string,
	over: { status?: RemoteWorkspaceNode["row"]["status"]; pending?: boolean; count?: number | "?" | "-" } = {},
): RemoteWorkspaceNode {
	const pending = over.pending ?? (over.status ?? "active") === "active"
	return {
		row: { id, name: id, status: over.status ?? "active", sessionCount: over.count ?? "?" },
		sessions: [],
		unreachable: false,
		...(pending ? { pending: true } : {}),
	}
}

function settled(n: RemoteWorkspaceNode, count: number): RemoteWorkspaceNode {
	const { pending: _pending, ...rest } = n
	return { ...rest, row: { ...n.row, sessionCount: count }, keeper: "tmux" }
}

const CHATS: WorkspaceChats = { sessions: [], saved: [] }

interface Deferred<T> {
	promise: Promise<T>
	resolve(value: T): void
	reject(err: unknown): void
}

function deferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => {}
	let reject: (err: unknown) => void = () => {}
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

/** Lets the promise callbacks run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve()
}

/** A service whose probes and chat loads the test settles itself. */
function controlled(trees: RemoteWorkspaceNode[][]) {
	const service = createFakeRemoteWorkspaceService({ trees })
	const probes = new Map<string, Deferred<RemoteWorkspaceNode>>()
	const chats = new Map<string, Deferred<WorkspaceChats>>()
	const probeSignals: (AbortSignal | undefined)[] = []
	const chatSignals: (AbortSignal | undefined)[] = []
	let active = 0
	let maxActive = 0
	const track = <T>(promise: Promise<T>): Promise<T> => {
		active++
		maxActive = Math.max(maxActive, active)
		return promise.finally(() => {
			active--
		})
	}
	service.probeWorkspace = (n, signal) => {
		service.calls.push({ method: "probeWorkspace", args: [n, signal] })
		probeSignals.push(signal)
		const d = deferred<RemoteWorkspaceNode>()
		probes.set(n.row.id, d)
		return track(d.promise)
	}
	service.listChats = (n, signal) => {
		service.calls.push({ method: "listChats", args: [n, signal] })
		chatSignals.push(signal)
		const d = deferred<WorkspaceChats>()
		chats.set(n.row.id, d)
		return track(d.promise)
	}
	return {
		service,
		probes,
		chats,
		probeSignals,
		chatSignals,
		maxActive: () => maxActive,
		probed: () => service.callsTo("probeWorkspace").map(([n]) => (n as RemoteWorkspaceNode).row.id),
		loaded: () => service.callsTo("listChats").map(([n]) => (n as RemoteWorkspaceNode).row.id),
	}
}

function collect(feed: { subscribe(listener: (update: PanelUpdate) => void): () => void }) {
	const updates: PanelUpdate[] = []
	const unsubscribe = feed.subscribe((update) => updates.push(update))
	return { updates, unsubscribe }
}

beforeEach(() => {
	resetListingCache()
})

describe("startListing", () => {
	it("emits the nodes, then one node update per probe", async () => {
		const a = node("a")
		const b = node("b")
		const t = controlled([[a, b]])
		const listing = startListing(t.service, new AbortController().signal)
		const { updates } = collect(listing.feed)
		await expect(listing.fresh).resolves.toEqual([a, b])
		expect(updates).toEqual([{ kind: "nodes", nodes: [a, b] }])

		t.probes.get("b")?.resolve(settled(b, 2))
		await flush()
		t.probes.get("a")?.resolve(settled(a, 1))
		await flush()
		expect(updates.slice(1)).toEqual([
			{ kind: "node", node: settled(b, 2) },
			{ kind: "node", node: settled(a, 1) },
		])
		expect(keptNodes()).toEqual([settled(a, 1), settled(b, 2)])
	})

	it("probes only pending nodes", async () => {
		const t = controlled([[node("a"), node("h", { status: "hibernated" }), node("f", { status: "failed" })]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		await flush()
		expect(t.probed()).toEqual(["a"])
	})

	it("never runs more than three probes and preloads at once", async () => {
		const nodes = ["a", "b", "c", "d", "e"].map((id) => node(id))
		const t = controlled([nodes])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		await flush()
		expect(BACKGROUND_LIMIT).toBe(3)
		expect(t.probed()).toEqual(["a", "b", "c"])

		// Each settled probe frees a slot; its preload waits behind the other probes.
		for (const n of nodes) {
			t.probes.get(n.row.id)?.resolve(settled(n, 0))
			await flush()
		}
		expect(t.probed()).toEqual(["a", "b", "c", "d", "e"])
		for (const id of ["a", "b", "c", "d", "e"]) {
			t.chats.get(id)?.resolve(CHATS)
			await flush()
		}
		expect(t.loaded()).toEqual(["a", "b", "c", "d", "e"])
		expect(t.maxActive()).toBe(3)
	})

	it("preloads the chats of a running, reachable workspace into memory", async () => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		t.probes.get("a")?.resolve(settled(a, 1))
		await flush()
		expect(t.loaded()).toEqual(["a"])
		expect(keptChats("a")).toBeUndefined()
		t.chats.get("a")?.resolve(CHATS)
		await flush()
		expect(keptChats("a")).toBe(CHATS)
	})

	it.each([
		["unreachable", { unreachable: true }],
		["idle but unreachable", { unreachable: true, status: "idle" as const }],
		["starting", { status: "starting" as const }],
	])("does not preload a workspace that settles %s", async (_label, change) => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		const { status, ...rest } = change as { unreachable?: boolean; status?: RemoteWorkspaceNode["row"]["status"] }
		t.probes.get("a")?.resolve({ ...settled(a, 0), ...rest, row: { ...a.row, status: status ?? "active" } })
		await flush()
		expect(t.loaded()).toEqual([])
	})

	it("preloads an idle workspace", async () => {
		const a = node("a", { status: "idle", pending: true })
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		t.probes.get("a")?.resolve(settled(a, 0))
		await flush()
		expect(t.loaded()).toEqual(["a"])
	})

	it("drops a failed preload silently and keeps nothing", async () => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		const { updates } = collect(listing.feed)
		await listing.fresh
		t.probes.get("a")?.resolve(settled(a, 0))
		await flush()
		t.chats.get("a")?.reject(new Error("no such store"))
		await flush()
		expect(keptChats("a")).toBeUndefined()
		expect(updates.map((u) => u.kind)).toEqual(["nodes", "node"])
	})

	it("loadChats reuses a running preload: one request per workspace", async () => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		t.probes.get("a")?.resolve(settled(a, 0))
		await flush()
		const load = listing.loadChats(a, new AbortController().signal)
		t.chats.get("a")?.resolve(CHATS)
		await expect(load).resolves.toBe(CHATS)
		expect(t.loaded()).toEqual(["a"])
	})

	it("loadChats hands a preload's failure to the panel", async () => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		t.probes.get("a")?.resolve(settled(a, 0))
		await flush()
		const load = listing.loadChats(a, new AbortController().signal)
		t.chats.get("a")?.reject(new Error("no such store"))
		await expect(load).rejects.toThrow("no such store")
	})

	it("loadChats asks itself when no preload runs, keeps the result, and skips the later preload", async () => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		const load = listing.loadChats(a, new AbortController().signal)
		expect(t.loaded()).toEqual(["a"])
		t.chats.get("a")?.resolve(CHATS)
		await expect(load).resolves.toBe(CHATS)
		expect(keptChats("a")).toBe(CHATS)

		t.probes.get("a")?.resolve(settled(a, 0))
		await flush()
		expect(t.loaded()).toEqual(["a"])
	})

	it("loadChats starts a new request after the panel aborted the last one", async () => {
		const a = node("a", { pending: false })
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		const first = new AbortController()
		const aborted = listing.loadChats(a, first.signal)
		aborted.catch(() => undefined)
		first.abort()
		expect(t.chatSignals[0]?.aborted).toBe(true)
		listing.loadChats(a, new AbortController().signal)
		expect(t.loaded()).toEqual(["a", "a"])
	})

	it("delivers updates sent before the panel subscribed", async () => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		t.probes.get("a")?.resolve(settled(a, 3))
		await flush()
		listing.post({ text: "hi", severity: "info" })
		const { updates } = collect(listing.feed)
		expect(updates).toEqual([
			{ kind: "nodes", nodes: [a] },
			{ kind: "node", node: settled(a, 3) },
			{ kind: "message", message: { text: "hi", severity: "info" } },
		])
	})

	it("sends nothing after the panel unsubscribed", async () => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		const { updates, unsubscribe } = collect(listing.feed)
		await listing.fresh
		unsubscribe()
		t.probes.get("a")?.resolve(settled(a, 3))
		await flush()
		listing.post({ text: "late", severity: "warning" })
		expect(updates.map((u) => u.kind)).toEqual(["nodes"])
	})

	it("emits nothing when the list fails, and keeps the last list", async () => {
		const a = settled(node("a"), 1)
		const service = createFakeRemoteWorkspaceService({ trees: [[a]] })
		await startListing(service, new AbortController().signal).fresh
		const failing = createFakeRemoteWorkspaceService({ failures: { listWorkspaces: new Error("500 down") } })
		const listing = startListing(failing, new AbortController().signal)
		const { updates } = collect(listing.feed)
		await expect(listing.fresh).rejects.toThrow("500 down")
		expect(updates).toEqual([])
		expect(keptNodes()).toEqual([a])
	})

	it("abort stops queued probes and preloads, and keeps nothing late", async () => {
		const nodes = ["a", "b", "c", "d", "e"].map((id) => node(id))
		const t = controlled([nodes])
		const controller = new AbortController()
		const listing = startListing(t.service, controller.signal)
		const { updates } = collect(listing.feed)
		await listing.fresh
		await flush()
		const [a] = nodes
		if (!a) throw new Error("no node")
		// d takes the free slot; e and the preload of a wait in the queue.
		t.probes.get("a")?.resolve(settled(a, 0))
		await flush()
		expect(t.probed()).toEqual(["a", "b", "c", "d"])
		controller.abort()
		expect(t.probeSignals.every((s) => s?.aborted)).toBe(true)
		t.probes.get("b")?.resolve(settled(node("b"), 5))
		for (const id of ["c", "d"]) t.probes.get(id)?.resolve(settled(node(id), 0))
		await flush()
		expect(t.probed()).toEqual(["a", "b", "c", "d"])
		expect(t.loaded()).toEqual([])
		expect(updates.map((u) => u.kind)).toEqual(["nodes", "node"])
		expect(keptNodes()?.find((n) => n.row.id === "b")?.pending).toBe(true)
		expect(keptChats("a")).toBeUndefined()
	})

	it("does not keep the result of a panel load that ends after the panel closed", async () => {
		const a = node("a", { pending: false })
		const t = controlled([[a]])
		const controller = new AbortController()
		const listing = startListing(t.service, controller.signal)
		await listing.fresh
		const load = listing.loadChats(a, new AbortController().signal)
		controller.abort()
		expect(t.chatSignals[0]?.aborted).toBe(true)
		t.chats.get("a")?.resolve(CHATS)
		await load
		expect(keptChats("a")).toBeUndefined()
	})
})

describe("kept between opens", () => {
	it("keeps the nodes and chats for the next startListing", async () => {
		const a = node("a")
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		t.probes.get("a")?.resolve(settled(a, 2))
		await flush()
		t.chats.get("a")?.resolve(CHATS)
		await flush()

		startListing(createFakeRemoteWorkspaceService({ trees: [[a]] }), new AbortController().signal)
		expect(keptNodes()).toEqual([settled(a, 2)])
		expect(keptChats("a")).toBe(CHATS)
	})

	it("shows a probed workspace's last count until its new probe settles", async () => {
		const a = node("a")
		const first = createFakeRemoteWorkspaceService({ trees: [[a]], probes: { a: settled(a, 2) } })
		const listing = startListing(first, new AbortController().signal)
		await listing.fresh
		await flush()
		expect(keptNodes()).toEqual([settled(a, 2)])

		const renamed = { ...a, row: { ...a.row, name: "renamed" } }
		const t = controlled([[renamed]])
		const next = startListing(t.service, new AbortController().signal)
		const nodes = await next.fresh
		expect(nodes).toEqual([{ ...settled(a, 2), row: { ...a.row, name: "renamed", sessionCount: 2 } }])
		expect(t.probed()).toEqual(["a"])
		t.probes.get("a")?.resolve(settled(renamed, 5))
		await flush()
		expect(keptNodes()?.[0]?.row.sessionCount).toBe(5)
	})

	it("shows a workspace pending when the last list did not probe it", async () => {
		const sleeping = node("a", { status: "hibernated" })
		await startListing(createFakeRemoteWorkspaceService({ trees: [[sleeping]] }), new AbortController().signal).fresh
		const awake = node("a")
		const t = controlled([[awake]])
		await expect(startListing(t.service, new AbortController().signal).fresh).resolves.toEqual([awake])
	})

	it.each([
		["keeps", ["s-1"], true],
		["drops", ["s-1", "s-2"], false],
		["drops", [], false],
	] as const)("%s the kept chats when the new probe finds the sessions %j", async (_label, names, kept) => {
		const s1: RemoteSessionNode = {
			workspaceId: "a",
			workspaceName: "a",
			sessionName: "s-1",
			clientConnected: false,
		}
		const chats: WorkspaceChats = { sessions: [s1], saved: [] }
		const a = settled(node("a"), 1)
		const first = controlled([[a]])
		const listing = startListing(first.service, new AbortController().signal)
		await listing.fresh
		listing.loadChats(a, new AbortController().signal)
		first.chats.get("a")?.resolve(chats)
		await flush()

		const t = controlled([[node("a")]])
		await startListing(t.service, new AbortController().signal).fresh
		await flush()
		const sessions = names.map((sessionName) => ({ ...s1, sessionName }))
		t.probes.get("a")?.resolve({ ...settled(node("a"), names.length), sessions })
		await flush()
		expect(keptChats("a")).toBe(kept ? chats : undefined)
	})

	it("forgetWorkspace drops the workspace and its chats", async () => {
		const a = settled(node("a"), 1)
		const b = settled(node("b"), 0)
		const t = controlled([[a, b]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		listing.loadChats(a, new AbortController().signal)
		listing.loadChats(b, new AbortController().signal)
		t.chats.get("a")?.resolve(CHATS)
		t.chats.get("b")?.resolve(CHATS)
		await flush()
		forgetWorkspace("a")
		expect(keptNodes()).toEqual([b])
		expect(keptChats("a")).toBeUndefined()
		expect(keptChats("b")).toBe(CHATS)
	})

	it("forgetChats drops only the chats", async () => {
		const a = settled(node("a"), 1)
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		listing.loadChats(a, new AbortController().signal)
		t.chats.get("a")?.resolve(CHATS)
		await flush()
		forgetChats("a")
		expect(keptChats("a")).toBeUndefined()
		expect(keptNodes()).toEqual([a])
	})

	it("keepNode replaces the workspace by ID, keeps the order, and forgets only its chats", async () => {
		const a = settled(node("a", { status: "hibernated" }), 0)
		const b = settled(node("b"), 1)
		const c = settled(node("c"), 2)
		const t = controlled([[a, b, c]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		listing.loadChats(a, new AbortController().signal)
		listing.loadChats(b, new AbortController().signal)
		t.chats.get("a")?.resolve(CHATS)
		t.chats.get("b")?.resolve(CHATS)
		await flush()
		const woken = settled(node("a"), 3)
		keepNode(woken)
		expect(keptNodes()).toEqual([woken, b, c])
		expect(keptChats("a")).toBeUndefined()
		expect(keptChats("b")).toBe(CHATS)
	})

	it("keepNode ignores a workspace the kept list does not hold", async () => {
		const a = settled(node("a"), 1)
		const t = controlled([[a]])
		await startListing(t.service, new AbortController().signal).fresh
		keepNode(settled(node("z"), 2))
		expect(keptNodes()).toEqual([a])
	})

	it("has nothing kept before the first list", () => {
		expect(keptNodes()).toBeUndefined()
		expect(keptChats("a")).toBeUndefined()
		forgetWorkspace("a")
		forgetChats("a")
		keepNode(settled(node("a"), 1))
		expect(keptNodes()).toBeUndefined()
		expect(keptChats("a")).toBeUndefined()
	})
})

describe("renameKeptWorkspace", () => {
	it("renames the workspace, its sessions and its chats, and leaves the others alone", async () => {
		const tmux: RemoteSessionNode = { workspaceId: "a", workspaceName: "a", sessionName: "s-1", clientConnected: false }
		const saved = { workspaceId: "a", workspaceName: "a", chatId: "c-1", cwd: "/x" }
		const a = { ...settled(node("a"), 1), sessions: [tmux] }
		const b = settled(node("b"), 0)
		const t = controlled([[a, b]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		const load = listing.loadChats(a, new AbortController().signal)
		t.chats.get("a")?.resolve({ sessions: [tmux], saved: [saved] })
		await load
		renameKeptWorkspace("a", "new  name")
		const shown = { workspaceName: "new name" }
		expect(keptNodes()).toMatchObject([{ row: { name: "new name", rawName: "new  name" }, sessions: [shown] }, b])
		expect(keptChats("a")).toMatchObject({ sessions: [shown], saved: [shown] })
	})

	it("does nothing without a kept list", () => {
		renameKeptWorkspace("a", "x")
		expect(keptNodes()).toBeUndefined()
	})
})

describe("forgetKeptSession", () => {
	function runningSession(sessionName: string): RemoteSessionNode {
		return { workspaceId: "a", workspaceName: "a", sessionName, clientConnected: false }
	}

	function withSessions(id: string, count: number | "?" | "-", names: string[]): RemoteWorkspaceNode {
		const { pending: _pending, ...rest } = node(id)
		return {
			...rest,
			row: { ...rest.row, sessionCount: count },
			sessions: names.map((n) => ({ ...runningSession(n), workspaceId: id })),
			keeper: "tmux",
		}
	}

	async function keep(nodes: RemoteWorkspaceNode[]): Promise<void> {
		await startListing(createFakeRemoteWorkspaceService({ trees: [nodes] }), new AbortController().signal).fresh
	}

	it("removes the session and lowers the count", async () => {
		const b = withSessions("b", 1, ["s-1"])
		await keep([withSessions("a", 2, ["s-1", "s-2"]), b])
		forgetKeptSession("a", "s-1")
		expect(keptNodes()).toEqual([withSessions("a", 1, ["s-2"]), b])
	})

	it("never lowers the count below 0", async () => {
		await keep([withSessions("a", 0, ["s-1"])])
		forgetKeptSession("a", "s-1")
		expect(keptNodes()).toEqual([withSessions("a", 0, [])])
	})

	it.each(["?", "-"] as const)("keeps a %s count", async (count) => {
		await keep([withSessions("a", count, ["s-1"])])
		forgetKeptSession("a", "s-1")
		expect(keptNodes()).toEqual([withSessions("a", count, [])])
	})

	it("does nothing for an unknown workspace", async () => {
		const a = withSessions("a", 1, ["s-1"])
		await keep([a])
		forgetKeptSession("z", "s-1")
		expect(keptNodes()).toEqual([a])
	})

	it("does nothing without a kept list", () => {
		forgetKeptSession("a", "s-1")
		expect(keptNodes()).toBeUndefined()
		expect(keptTitles("a")).toBeUndefined()
	})

	it("does nothing for an unknown session", async () => {
		const a = withSessions("a", 1, ["s-1"])
		await keep([a])
		forgetKeptSession("a", "s-9")
		expect(keptNodes()).toEqual([a])
	})
})

describe("keptTitles", () => {
	function titled(sessionName: string, title?: string): RemoteSessionNode {
		return { workspaceId: "a", workspaceName: "a", sessionName, clientConnected: false, title }
	}

	async function loadChats(chats: WorkspaceChats, id = "a"): Promise<void> {
		const a = settled(node(id), chats.sessions.length)
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		const load = listing.loadChats(a, new AbortController().signal)
		t.chats.get(id)?.resolve(chats)
		await load
	}

	it("holds the titles of a loaded list, by tmux session name", async () => {
		await loadChats({ sessions: [titled("s-1", "Fix the build"), titled("s-2")], saved: [] })
		expect(keptTitles("a")).toEqual(new Map([["s-1", "Fix the build"]]))
	})

	it("is undefined for a workspace never loaded", async () => {
		await loadChats({ sessions: [titled("s-1", "Fix the build")], saved: [] })
		expect(keptTitles("b")).toBeUndefined()
	})

	it("survives forgetChats", async () => {
		await loadChats({ sessions: [titled("s-1", "Fix the build")], saved: [] })
		forgetChats("a")
		expect(keptChats("a")).toBeUndefined()
		expect(keptTitles("a")?.get("s-1")).toBe("Fix the build")
	})

	it("is cleared by forgetWorkspace", async () => {
		await loadChats({ sessions: [titled("s-1", "Fix the build")], saved: [] })
		forgetWorkspace("a")
		expect(keptTitles("a")).toBeUndefined()
	})

	it("is cleared by resetListingCache", async () => {
		await loadChats({ sessions: [titled("s-1", "Fix the build")], saved: [] })
		resetListingCache()
		expect(keptTitles("a")).toBeUndefined()
	})

	it("is replaced by a later load", async () => {
		await loadChats({ sessions: [titled("s-1", "Fix the build"), titled("s-2", "Old")], saved: [] })
		await loadChats({ sessions: [titled("s-2", "New")], saved: [] })
		expect(keptTitles("a")).toEqual(new Map([["s-2", "New"]]))
	})

	it("stays, with the chats, when a later load fails", async () => {
		const { signal } = new AbortController()
		const c = controlled([[node("a")]])
		const first = startListing(c.service, signal).loadChats(node("a"), signal)
		const good: WorkspaceChats = { sessions: [titled("s-1", "Fix login")], saved: [] }
		c.chats.get("a")?.resolve(good)
		await first
		const second = startListing(c.service, signal).loadChats(node("a"), signal)
		c.chats.get("a")?.reject(new Error("tmux did not answer"))
		await expect(second).rejects.toThrow("tmux did not answer")
		expect(keptChats("a")).toBe(good)
		expect(keptTitles("a")).toEqual(new Map([["s-1", "Fix login"]]))
	})

	it("keeps nothing from a load that ends after the panel closed", async () => {
		const a = settled(node("a"), 1)
		const t = controlled([[a]])
		const controller = new AbortController()
		const listing = startListing(t.service, controller.signal)
		await listing.fresh
		const load = listing.loadChats(a, new AbortController().signal)
		controller.abort()
		t.chats.get("a")?.resolve({ sessions: [titled("s-1", "Fix the build")], saved: [] })
		await load
		expect(keptTitles("a")).toBeUndefined()
	})
})

describe("setKeptOwner", () => {
	async function keepFor(owner: string): Promise<void> {
		setKeptOwner(owner)
		const a = settled(node("a"), 1)
		const t = controlled([[a]])
		const listing = startListing(t.service, new AbortController().signal)
		await listing.fresh
		const load = listing.loadChats(a, new AbortController().signal)
		t.chats.get("a")?.resolve({
			sessions: [
				{
					workspaceId: "a",
					workspaceName: "a",
					sessionName: "s-1",
					clientConnected: false,
					title: "Fix",
				},
			],
			saved: [],
		})
		await load
	}

	it("keeps the list, chats and titles for the same owner", async () => {
		await keepFor("owner-a")
		setKeptOwner("owner-a")
		expect(keptNodes()).toEqual([settled(node("a"), 1)])
		expect(keptChats("a")).toBeDefined()
		expect(keptTitles("a")).toEqual(new Map([["s-1", "Fix"]]))
	})

	it("drops the list, chats and titles when the owner changes", async () => {
		await keepFor("owner-a")
		setKeptOwner("owner-b")
		expect(keptNodes()).toBeUndefined()
		expect(keptChats("a")).toBeUndefined()
		expect(keptTitles("a")).toBeUndefined()
	})

	it("does not give the old owner's state back after a switch back", async () => {
		await keepFor("owner-a")
		setKeptOwner("owner-b")
		setKeptOwner("owner-a")
		expect(keptNodes()).toBeUndefined()
	})
})
