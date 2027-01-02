import { expect, it } from "vitest"
import { startAcpFixture } from "./support/acp-fixture.js"
import { commandNames, newSession, waitFor } from "./support/scenarios.js"

it("keeps raw-shell commands and departure lines off the ACP surface", async () => {
	const fixture = await startAcpFixture({ artifactName: "remote-shell-tui-only-qa", responses: [] })
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		const names = await waitFor(
			() => commandNames(fixture, sessionId),
			(commands) => commands.includes("bug"),
		)
		expect(names).not.toContain("terminal")
		expect(names).not.toContain("remote-workspaces")
		expect(names).not.toContain("remote-workspace")

		const wire = JSON.stringify(fixture.client.sessionUpdates.filter((update) => update.sessionId === sessionId))
		expect(wire).not.toContain("Connecting to QA")
		expect(wire).not.toContain("Left QA")
	} finally {
		await fixture.stop()
	}
})
