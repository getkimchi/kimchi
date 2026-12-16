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
				prompt: [{ type: "text", text: "/skill:loose run-companion-check" }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => {
				throw new Error("loose skill prompt timed out")
			}),
		])) as { stopReason: string }
		expect(result.stopReason).toBe("end_turn")

		const requests = fixture.fake.requests.filter(
			(r) =>
				r.method === "POST" &&
				r.url?.includes("/chat/completions") &&
				!JSON.stringify(r.body).includes("Generate a concise, descriptive title for this conversation:"),
		)
		expect(requests).toHaveLength(1)
		const messages = requests[0]?.body as { messages?: Array<{ role: string; content?: unknown }> }
		const firstRequest = JSON.stringify(messages)
		expect(firstRequest).toContain("Invoking skill: loose")
		expect(firstRequest).toContain(`Skill directory: ${skillsDir}`)
		expect(firstRequest).toContain(`References are relative to ${skillsDir}.`)
		expect(firstRequest).toContain("Read ./notes.md next to this file.")
		expect(firstRequest).toContain("run-companion-check")
		expect(firstRequest).toContain(
			"use them directly instead of loading the same skill again; still load any other skills it explicitly composes",
		)
		const toolCalls = messages.messages
			?.filter((message) => message.role === "assistant" && Array.isArray(message.content))
			.flatMap((message) => message.content as Array<{ type: string; name?: string }>)
			.filter((part) => part.type === "toolCall" && part.name === "skill_view")
		expect(toolCalls).toEqual([])
	})
})
