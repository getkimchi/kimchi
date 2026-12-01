import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, it, vi } from "vitest"
import { choosePreference, readA2aPeers, readRequestSettings, updateSettings, waitMs } from "./settings.js"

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

it("reads the A2A peers the user listed, leaving out any without a name or an http address, and repeated names", () => {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-preference-"))
	const path = join(dir, "session-messages.json")
	try {
		expect(readA2aPeers(path)).toEqual([])
		writeFileSync(
			path,
			JSON.stringify({
				a2aPeers: [
					{ name: " ci ", url: "http://127.0.0.1:4100/", tokenEnv: "CI_A2A_TOKEN" },
					{ name: "docs", url: "https://agents.example.com/docs" },
					{ name: "", url: "http://127.0.0.1:1/" },
					{ name: "files", url: "file:///etc/passwd" },
					{ name: "bad", url: "not a url" },
					{ name: "token", url: "http://127.0.0.1:2/", tokenEnv: 7 },
					// Same name, another token: it would share the first one's task.
					{ name: "ci", url: "http://127.0.0.1:4100/", tokenEnv: "OTHER_TOKEN" },
					"ci",
				],
			}),
		)
		expect(readA2aPeers(path)).toEqual([
			{ name: "ci", url: "http://127.0.0.1:4100/", tokenEnv: "CI_A2A_TOKEN" },
			{ name: "docs", url: "https://agents.example.com/docs" },
		])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
