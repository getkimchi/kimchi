// Canonical ACP `session/set_title`: a client that only knows the standard
// protocol can rename a session, and the new title shows up in `session/list`.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { encodeCwdDir } from "../../../src/extensions/past-sessions/index.js"
import { startAcpFixture } from "./support/acp-fixture.js"

const SEEDED_ID = "01950000-0000-7000-8000-000000abcdef"

const shortHome = () => mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "kacp-title-"))

/** A closed session on disk, as a client would find it through session/list. */
function seedClosedSession(homeDir: string, workDir: string): string {
	const dir = join(homeDir, ".config", "kimchi", "harness", "sessions", encodeCwdDir(workDir))
	mkdirSync(dir, { recursive: true })
	const ts = "2026-12-01T10:00:00.000Z"
	const path = join(dir, `2026-12-01T10-00-00-000Z_${SEEDED_ID}.jsonl`)
	const entries = [
		{ type: "session", version: 3, id: SEEDED_ID, timestamp: ts, cwd: workDir },
		{ type: "session_info", id: "e0", parentId: null, timestamp: ts, name: "Checkout rounding" },
		{
			type: "message",
			id: "e1",
			parentId: "e0",
			timestamp: ts,
			message: { role: "user", content: "Why were totals off by a cent?", timestamp: 1_764_583_200_000 },
		},
	]
	writeFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8")
	return path
}

it("a plain ACP client renames a closed session through the canonical method", async () => {
	const homeDir = shortHome()
	let seededPath = ""
	let beforeContent = ""

	const fixture = await startAcpFixture({
		artifactName: "session-set-title",
		// Plain ACP client: no kimchi.dev opt-ins at all.
		clientMeta: { "kimchi.dev": { backgroundRuns: false } },
		homeDirOverride: homeDir,
		seedHome: (home, work) => {
			seededPath = seedClosedSession(home, work)
			beforeContent = readFileSync(seededPath, "utf8")
		},
		responses: [],
	})

	try {
		// The agent advertises the capability, so a client may call the method.
		expect(fixture.initializeResponse.agentCapabilities?.sessionCapabilities?.title).toEqual({})

		const result = await fixture.conn.request("session/set_title", {
			sessionId: SEEDED_ID,
			title: "Cart totals rounding",
		})
		expect(result).toEqual({ title: "Cart totals rounding" })

		// The rename is durable: the session log carries the new title.
		const entries = readFileSync(seededPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
		const names = entries.filter((e) => e.type === "session_info").map((e) => e.name)
		expect(names).toContain("Cart totals rounding")
		// The transcript is untouched — only the title entry was added.
		expect(entries.filter((e) => e.type === "message")).toHaveLength(1)
		expect(beforeContent).not.toContain("Cart totals rounding")

		// And the new title is what session/list reports.
		const list = await fixture.conn.request("session/list", { cwd: fixture.workDir })
		const listed = list.sessions.find((s) => s.sessionId === SEEDED_ID)
		expect(listed?.title).toBe("Cart totals rounding")
	} finally {
		await fixture.stop()
		rmSync(homeDir, { recursive: true, force: true })
	}
})

it("renaming a session that does not exist fails with -32002", async () => {
	const homeDir = shortHome()

	const fixture = await startAcpFixture({
		artifactName: "session-set-title-missing",
		clientMeta: { "kimchi.dev": { backgroundRuns: false } },
		homeDirOverride: homeDir,
		responses: [],
	})

	try {
		await expect(
			fixture.conn.request("session/set_title", { sessionId: "does-not-exist", title: "Nope" }),
		).rejects.toMatchObject({ code: -32002 })
	} finally {
		await fixture.stop()
		rmSync(homeDir, { recursive: true, force: true })
	}
})
