import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type AcpFixture, PROMPT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession } from "./support/scenarios.js"

describe("ACP integration — explicit loose skill invocation", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-skill-invocation-loose",
			pretrustWorkDir: true,
			responses: [{ stream: ["Acknowledged."] }],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("expands a loose skill with its base directory and remaining user text", async () => {
		const skillsDir = join(fixture.workDir, ".kimchi", "skills")
		const skillFile = join(skillsDir, "loose.md")
		mkdirSync(skillsDir, { recursive: true })
		writeFileSync(skillFile, "---\nname: loose\ndescription: Loose skill\n---\nRead ./notes.md next to this file.")

		const sessionId = await newSession(fixture, fixture.workDir)
		const result = (await Promise.race([
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "/skill:loose go" }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => {
				throw new Error("loose skill prompt timed out")
			}),
		])) as { stopReason: string }
		expect(result.stopReason).toBe("end_turn")

		const chatBodies = fixture.fake.requests
			.filter((r) => r.method === "POST" && r.url?.includes("/chat/completions"))
			.map((r) => JSON.stringify(r.body))
		expect(chatBodies.length).toBeGreaterThan(0)
		expect(chatBodies[0]).toContain("Invoking skill: loose")
		expect(chatBodies[0]).toContain(`Skill directory: ${skillsDir}`)
		expect(chatBodies[0]).toContain(`References are relative to ${skillsDir}.`)
		expect(chatBodies[0]).toContain("Read ./notes.md next to this file.")
		expect(chatBodies[0]).toContain("go")
		expect(chatBodies[0]).not.toContain('"name": "skill_view"')
	})
})
