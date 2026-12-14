import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText, waitForTurnToSettle } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("invoking a loose skill includes its base directory before the first inference", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "skill-invocation-loose",
			trustWorkDir: true,
			seedHome: (_homeDir, workDir) => {
				const skillsDir = join(workDir, ".kimchi", "skills")
				mkdirSync(skillsDir, { recursive: true })
				writeFileSync(
					join(skillsDir, "loose.md"),
					"---\nname: loose\ndescription: Loose skill\n---\nRead ./notes.md next to this file.",
				)
			},
			responses: [{ stream: ["Acknowledged."], responseModel: "kimi-k3" }],
		},
		async (fixture, trace) => {
			const skillsDir = join(realpathSync(fixture.workDir), ".kimchi", "skills")
			const skillFile = join(skillsDir, "loose.md")

			terminal.submit("/skill:loose go")
			await waitForText(terminal, "Acknowledged.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("first turn settled")

			const chat = chatRequests(fixture)
			expect(chat.length).toBe(1)
			const messages = JSON.stringify((chat[0].body as { messages?: unknown[] }).messages ?? [])
			expect(messages).toContain('<skill name=\\"loose\\"')
			expect(messages).toContain(skillFile)
			expect(messages).toContain(`References are relative to ${skillsDir}.`)
			expect(messages).toContain("Read ./notes.md next to this file.")
			expect(messages).toContain("go")
			expect(messages).toContain(
				"use them directly instead of loading the same skill again; still load any other skills it explicitly composes",
			)
			expect(messages).not.toContain('"name":"skill_view"')
		},
	)
})
