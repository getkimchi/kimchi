import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import {
	createKimchiFixture,
	createKimchiSessionController,
	stopKimchi,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("Auto is the initial mode and Ctrl+S saves the default for a new session", async ({ terminal }) => {
	const fixture = await createKimchiFixture({ responses: [] })
	const sessionOptions = (filename: string) => ({
		extraArgs: ["--session", join(fixture.workDir, filename)],
		extraEnv: { ...fixture.seedEnv, KIMCHI_PERMISSIONS: "" },
	})
	const first = createKimchiSessionController(terminal, fixture, sessionOptions("default-mode-first.jsonl"))
	let active = first
	try {
		await first.start()
		await waitForText(terminal, "auto →", { full: false })

		terminal.submit("/permissions mode")
		await waitForText(terminal, "Ctrl+S apply now + save user default", { full: false })
		// Auto starts selected. Move up to Plan, then save and apply it.
		terminal.write("\x1b[A")
		terminal.write("\x13")
		await waitForText(terminal, "permissions: applied plan and saved user default", { full: false })
		expect(JSON.parse(readFileSync(join(fixture.agentDir, "permissions.json"), "utf-8"))).toMatchObject({
			defaultMode: "plan",
		})
		await first.quit()

		const second = createKimchiSessionController(terminal, fixture, sessionOptions("default-mode-second.jsonl"))
		active = second
		await second.start()
		await waitForText(terminal, "plan →", { full: false })
		await second.quit()
	} finally {
		await active.quit().catch(() => {})
		await stopKimchi(terminal).catch(() => {})
		await fixture.stop()
	}
})
