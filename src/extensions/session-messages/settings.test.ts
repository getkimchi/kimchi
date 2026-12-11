import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { lock } from "proper-lockfile"
import { expect, it, vi } from "vitest"
import { choosePreference, readRequestSettings, updateSettings, waitMs } from "./settings.js"

it("coordinates a first-use question across processes and respects an explicit choice during the dialog", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-preference-"))
	const path = join(dir, "session-messages.json")
	const module = new URL("./settings.ts", import.meta.url).href
	const child = promisify(execFile)(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			`
		import { existsSync, writeFileSync } from "node:fs"
		import { setTimeout } from "node:timers/promises"
		import { choosePreference } from ${JSON.stringify(module)}
		const path = process.argv[1]
		const result = await choosePreference(path, async () => {
			writeFileSync(path + ".asked", "ready")
			while (!existsSync(path + ".answer")) await setTimeout(10)
			return false
		})
		console.log(JSON.stringify(result))
	`,
			path,
		],
		{ timeout: 10_000 },
	)
	try {
		await vi.waitFor(() => expect(readFileSync(`${path}.asked`, "utf8")).toBe("ready"))
		const confirm = vi.fn(async () => false)
		const second = choosePreference(path, confirm)
		await Promise.all([updateSettings(path, { limit: 3 }), updateSettings(path, { enabled: true })])
		expect(await second).toEqual({ enabled: true, asked: false })
		expect(confirm).not.toHaveBeenCalled()
		writeFileSync(`${path}.answer`, "done")
		expect(JSON.parse((await child).stdout)).toEqual({ enabled: true, asked: true })
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ enabled: true, limit: 3 })
	} finally {
		writeFileSync(`${path}.answer`, "done")
		try {
			await child
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}
})

it("reads who answers a request's questions and approvals and how long they wait, falling back for anything unknown", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-preference-"))
	const path = join(dir, "session-messages.json")
	try {
		// Nothing saved yet: the agent decides questions, approvals stay here, and the wait is 2 minutes.
		expect(readRequestSettings(path)).toEqual({ questions: "agent", approvals: "me", wait: "2" })
		await updateSettings(path, { enabled: true, questions: "requester", approvals: "agent", wait: "never" })
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			enabled: true,
			questions: "requester",
			approvals: "agent",
			wait: "never",
		})
		expect(readRequestSettings(path)).toEqual({ questions: "requester", approvals: "agent", wait: "never" })
		writeFileSync(path, JSON.stringify({ questions: "everyone", approvals: 3, wait: "10", limit: 4 }))
		expect(readRequestSettings(path)).toEqual({ questions: "agent", approvals: "me", wait: "2" })
		expect([waitMs("1"), waitMs("2"), waitMs("5"), waitMs("never")]).toEqual([60_000, 120_000, 300_000, undefined])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

it("aborts waiting or open first-use questions without saving a preference or wedging the question lock", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-preference-abort-"))
	const path = join(dir, "session-messages.json")
	try {
		// Abort while waiting on the .question lock held by another caller.
		const release = await lock(`${path}.question`, { realpath: false, retries: 0 })
		const waitingAbort = new AbortController()
		const confirmWhileLocked = vi.fn(async () => true)
		const waiting = choosePreference(path, confirmWhileLocked, waitingAbort.signal)
		setTimeout(() => waitingAbort.abort(), 20)
		expect(await waiting).toEqual({ enabled: false, asked: false, aborted: true })
		expect(confirmWhileLocked).not.toHaveBeenCalled()
		expect(existsSync(path)).toBe(false)
		await release()

		// Abort while confirm() is open (even if confirm resolves false or true on abort): must not write settings.
		for (const lateAnswer of [false, true]) {
			const dialogAbort = new AbortController()
			const result = await choosePreference(
				path,
				async () => {
					dialogAbort.abort()
					return lateAnswer
				},
				dialogAbort.signal,
			)
			expect(result).toEqual({ enabled: false, asked: false, aborted: true })
			expect(existsSync(path)).toBe(false)
		}

		// Question lock was released cleanly, so the next uncancelled choice saves normally.
		expect(await choosePreference(path, async () => true)).toEqual({ enabled: true, asked: true })
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ enabled: true })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
