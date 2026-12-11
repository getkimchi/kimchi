import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { listSavedChats, locateChat, parseSessionList } from "./chats.js"
import type { LineIo, RemoteSsh, RemoteTarget } from "./remote-ssh.js"

const ID = "01a263ff-b912-72d9-a558-a5bdb1047e9a"
const TARGET: RemoteTarget = {
	workspaceId: "ws-1",
	workspaceName: "QA Fix 1",
	host: "ws-1.example",
	credentials: { token: "test-key" },
}

const entry = (over: Record<string, unknown> = {}) => ({
	sessionId: ID,
	cwd: "/home/sandbox/repo",
	title: "Fix the tests",
	updatedAt: "2026-12-11T08:26:46.437Z",
	...over,
})

describe("parseSessionList", () => {
	it("reads a chat", () => {
		expect(parseSessionList({ sessions: [entry()] })).toEqual([
			{
				id: ID,
				cwd: "/home/sandbox/repo",
				title: "Fix the tests",
				updatedAt: new Date("2026-12-11T08:26:46.437Z"),
			},
		])
	})

	it("reads an empty list", () => {
		expect(parseSessionList({ sessions: [] })).toEqual([])
	})

	it.each([
		["an id that is not a UUID", { sessionId: "x; rm -rf /" }],
		["a missing id", { sessionId: undefined }],
		["a relative folder", { cwd: "repo" }],
		["a missing folder", { cwd: undefined }],
		["a folder with a control character", { cwd: "/home/\x1b[2Jx" }],
	])("drops a chat with %s", (_name, over) => {
		expect(parseSessionList({ sessions: [entry(over), entry({ title: "Good" })] })).toMatchObject([{ title: "Good" }])
	})

	it("drops an entry that is not an object", () => {
		expect(parseSessionList({ sessions: [null, 3, entry()] })).toHaveLength(1)
	})

	it("cleans the title", () => {
		expect(parseSessionList({ sessions: [entry({ title: "a\x1b[31mb\nc" })] })[0]?.title).toBe("ab c")
	})

	it.each([null, undefined, "", "\x1b[0m\n"])("has no title for %j", (title) => {
		expect(parseSessionList({ sessions: [entry({ title })] })[0]).not.toHaveProperty("title")
	})

	it.each(["soon", null, 5])("has no date for %j", (updatedAt) => {
		expect(parseSessionList({ sessions: [entry({ updatedAt })] })[0]).not.toHaveProperty("updatedAt")
	})

	it.each([undefined, null, {}, { sessions: "no" }])("rejects %j", (result) => {
		expect(() => parseSessionList(result)).toThrow("kimchi sent no session list")
	})
})

describe("listSavedChats", () => {
	const ok = (id: number, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result })

	/** Answers each request with the scripted lines. */
	function fakeSsh(script: { start?: string[]; onInit?: string[]; onList?: string[] }) {
		const sent: { id: number; method: string; params: unknown }[] = []
		const queue = [...(script.start ?? [])]
		const io: LineIo = {
			send(line) {
				const message = JSON.parse(line)
				sent.push(message)
				queue.push(...((message.method === "initialize" ? script.onInit : script.onList) ?? []))
			},
			next: async () => queue.shift(),
		}
		const converse = vi.fn((_t: unknown, _c: unknown, _o: unknown, talk: (io: LineIo) => Promise<unknown>) => talk(io))
		return { ssh: { converse } as unknown as RemoteSsh, converse, sent }
	}

	it("asks for the list after kimchi answered initialize", async () => {
		const { ssh, sent, converse } = fakeSsh({ onInit: [ok(1, {})], onList: [ok(2, { sessions: [entry()] })] })
		await expect(listSavedChats(ssh, TARGET)).resolves.toMatchObject([{ id: ID }])
		expect(sent).toEqual([
			{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
			{ jsonrpc: "2.0", id: 2, method: "session/list", params: {} },
		])
		expect(converse.mock.calls[0]?.[1]).toBe("bash -lc 'exec kimchi --mode acp'")
		expect(converse.mock.calls[0]?.[2]).toMatchObject({ timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024 })
	})

	it("does not ask for the list before the answer", async () => {
		const { ssh, sent } = fakeSsh({})
		await expect(listSavedChats(ssh, TARGET)).rejects.toThrow("kimchi did not answer")
		expect(sent).toHaveLength(1)
	})

	it("ignores shell output and messages it did not ask for", async () => {
		const noise = ["Welcome!", "{oops", '{"a":1}', "null", JSON.stringify({ jsonrpc: "2.0", method: "note" })]
		const { ssh } = fakeSsh({
			start: noise,
			onInit: [ok(1, {})],
			onList: [...noise, ok(1, {}), ok(2, { sessions: [] })],
		})
		await expect(listSavedChats(ssh, TARGET)).resolves.toEqual([])
	})

	it("finds a reply after shell output without a line end", async () => {
		const { ssh } = fakeSsh({
			onInit: [`\x1b]0;title\x07{oops ${ok(1, {})}`],
			onList: [`prompt> ${ok(2, { sessions: [] })}`],
		})
		await expect(listSavedChats(ssh, TARGET)).resolves.toEqual([])
	})

	it("rejects with the cleaned error of an old kimchi", async () => {
		const error = JSON.stringify({
			jsonrpc: "2.0",
			id: 2,
			error: { code: -32601, message: "Method\x1b[31m not found" },
		})
		const { ssh } = fakeSsh({ onInit: [ok(1, {})], onList: [error] })
		await expect(listSavedChats(ssh, TARGET)).rejects.toThrow("Method not found")
	})

	it("rejects when the output ends early", async () => {
		const { ssh } = fakeSsh({ onInit: [ok(1, {})] })
		await expect(listSavedChats(ssh, TARGET)).rejects.toThrow("kimchi did not answer")
	})

	it("passes the abort signal on", async () => {
		const { ssh, converse } = fakeSsh({ onInit: [ok(1, {})], onList: [ok(2, { sessions: [] })] })
		const { signal } = new AbortController()
		await listSavedChats(ssh, TARGET, signal)
		expect(converse.mock.calls[0]?.[2]).toMatchObject({ signal })
	})
})

describe("locateChat", () => {
	const CHAT = { id: ID, cwd: "/home/sandbox/it's" }
	const PATH = `/home/sandbox/.config/kimchi/harness/sessions/--home-sandbox--/2026_${ID}.jsonl`

	function fakeExec(stdout: string, over: { stderr?: string; code?: number } = {}) {
		const exec = vi.fn(async (_t: unknown, _c: string, _o: { stdin?: string; signal?: AbortSignal }) => ({
			stdout,
			stderr: "",
			code: 0,
			...over,
		}))
		return { ssh: { exec } as unknown as RemoteSsh, exec }
	}

	it("finds the file and the folder", async () => {
		const { ssh, exec } = fakeExec(`path=${PATH}\ncwd=/home/sandbox/it's\n`)
		const { signal } = new AbortController()
		await expect(locateChat(ssh, TARGET, CHAT, signal)).resolves.toEqual({ path: PATH, cwd: "/home/sandbox/it's" })
		expect(exec.mock.calls[0]?.[1]).toBe("bash -s")
		expect(exec.mock.calls[0]?.[2].stdin).toContain(`/.config/kimchi/harness/sessions/*/*_${ID}.jsonl`)
		expect(exec.mock.calls[0]?.[2].stdin).toContain(`cwd='/home/sandbox/it'\\''s'`)
		expect(exec.mock.calls[0]?.[2].signal).toBe(signal)
	})

	it("is undefined when the chat is gone", async () => {
		await expect(locateChat(fakeExec("cwd=/home/sandbox\n").ssh, TARGET, CHAT)).resolves.toBeUndefined()
	})

	it.each([
		["a relative path", "path=x.jsonl\ncwd=/home\n"],
		["another file type", "path=/etc/passwd\ncwd=/home\n"],
		["a control character", "path=/a\x1b[2J.jsonl\ncwd=/home\n"],
		["no folder", `path=${PATH}\n`],
	])("rejects %s", async (_name, stdout) => {
		await expect(locateChat(fakeExec(stdout).ssh, TARGET, CHAT)).rejects.toThrow("Could not find the chat")
	})

	it("rejects with ssh's error", async () => {
		const { ssh } = fakeExec("", { code: 255, stderr: "closed\n" })
		await expect(locateChat(ssh, TARGET, CHAT)).rejects.toThrow("Could not find the chat: closed")
	})

	it("rejects an id that is not a UUID before ssh runs", async () => {
		const { ssh, exec } = fakeExec("")
		await expect(locateChat(ssh, TARGET, { ...CHAT, id: "$(x)" })).rejects.toThrow("Invalid chat id")
		expect(exec).not.toHaveBeenCalled()
	})

	describe.skipIf(process.platform === "win32")("the real script", () => {
		let home: string
		beforeEach(() => {
			home = mkdtempSync(join(tmpdir(), "locate chat-"))
		})
		afterEach(() => rmSync(home, { recursive: true, force: true }))

		const bash = (): RemoteSsh =>
			({
				exec: async (_t: unknown, _c: string, o: { stdin?: string }) => {
					const r = spawnSync("bash", ["-s"], {
						input: o.stdin,
						env: { ...process.env, HOME: home },
						encoding: "utf-8",
					})
					return { stdout: r.stdout, stderr: r.stderr, code: r.status ?? -1 }
				},
			}) as unknown as RemoteSsh

		it("finds a file, and keeps a folder that exists", async () => {
			const dir = join(home, ".config/kimchi/harness/sessions/--x--")
			const cwd = join(home, "it's; $HOME")
			mkdirSync(dir, { recursive: true })
			mkdirSync(cwd)
			const path = join(dir, `2026_${ID}.jsonl`)
			writeFileSync(path, "")
			await expect(locateChat(bash(), TARGET, { id: ID, cwd })).resolves.toEqual({ path, cwd })
			await expect(locateChat(bash(), TARGET, { id: ID, cwd: "/no/such/dir" })).resolves.toEqual({ path, cwd: home })
		})

		it("finds nothing in an empty home", async () => {
			await expect(locateChat(bash(), TARGET, { id: ID, cwd: home })).resolves.toBeUndefined()
		})
	})
})
