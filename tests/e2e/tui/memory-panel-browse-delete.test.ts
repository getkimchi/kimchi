/** Targeted memory search stays usable after bulk listing is removed. */
import { spawnSync } from "node:child_process"
import { expect, test } from "@microsoft/tui-test"
import { viewText, waitForText } from "./support/assertions.js"
import { BINARY_PATH, PACKAGE_DIR, PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { seedMemoryHome } from "./support/memory-e2e.js"

test.use(TUI_TEST_CONFIG)

const FACTS = [
	{ id: "e2e-fred", text: "the user's dog is named Fred" },
	{ id: "e2e-lisbon", text: "the user lives in Lisbon" },
	{ id: "e2e-helix", text: "the user's favorite editor is helix" },
]

test("memory list is unavailable, but a targeted search can inspect and delete a match", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "memory-panel-browse-delete",
			responses: [],
			env: { KIMCHI_ENABLE_RESOURCES: "extensions.memory", KIMCHI_MEMORY_CAPTURE: "off" },
			enableMemoryEmbeddings: true,
			seedHome: (homeDir) => {
				seedMemoryHome(homeDir, FACTS)
			},
		},
		async (fixture, trace) => {
			const cli = spawnSync(BINARY_PATH, ["memory", "list", "--scope", "all", "--limit", "all", "--json"], {
				cwd: fixture.workDir,
				env: { ...process.env, HOME: fixture.homeDir, PI_PACKAGE_DIR: PACKAGE_DIR, KIMCHI_CODING_AGENT_DIR: "" },
				encoding: "utf-8",
			})
			expect(cli.status).toBe(1)
			expect(cli.stdout).toContain('unknown subcommand "list"')
			for (const fact of FACTS) expect(cli.stdout).not.toContain(fact.text)
			trace.step("CLI bulk listing is rejected without displaying stored facts")

			terminal.submit("/memory list")
			await waitForText(terminal, 'unknown subcommand "list"', { full: false })
			const rejected = viewText(terminal)
			for (const fact of FACTS) expect(rejected).not.toContain(fact.text)
			trace.step("bulk listing is rejected without displaying stored facts")

			terminal.submit("/memory search dog")
			await waitForText(terminal, "Memory — “dog”", { full: false })
			await waitForText(terminal, "dog is named Fred", { full: false })
			terminal.write("i")
			await waitForText(terminal, "Memory evidence — e2e-fred", { full: false })
			terminal.write("i")
			terminal.keyPress("d")
			await waitForText(terminal, "Deleted from personal: the user's dog is named Fred", { full: false })
			trace.step("search match inspected and deleted")

			terminal.keyEscape()
			await waitForText(terminal, PROMPT_READY, { full: false })
			terminal.submit("/memory explain e2e-fred")
			await waitForText(terminal, "memory id not found or ambiguous: e2e-fred")
			trace.step("the deletion persisted")
		},
	)
})
