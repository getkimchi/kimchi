import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { lock } from "proper-lockfile"
import { expect, it } from "vitest"
import { readRequestSettings, updateSettings, waitMs } from "./settings.js"

it("reads who answers a request's questions and approvals and how long they wait, falling back for anything unknown", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-preference-"))
	const path = join(dir, "session-messages.json")
	try {
		// Nothing saved yet: the agent decides questions, approvals stay here, and the wait is 2 minutes.
		expect(readRequestSettings(path)).toEqual({ questions: "agent", approvals: "me", wait: "2" })
		await updateSettings(path, { questions: "requester", approvals: "agent", wait: "never" })
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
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

it("waits for the settings lock before merging an update", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-preference-"))
	const path = join(dir, "session-messages.json")
	try {
		const seed = JSON.stringify({ limit: 3 })
		writeFileSync(path, seed)
		const release = await lock(path, { realpath: false })
		const update = updateSettings(path, { questions: "me" })
		try {
			await delay(150)
			expect(readFileSync(path, "utf8")).toBe(seed)
		} finally {
			await release()
			await update
		}
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ limit: 3, questions: "me" })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
