// /remote-workspaces is TUI only: an ACP client must not see it in the palette.

import { setTimeout as delay } from "node:timers/promises"
import { expect, it } from "vitest"
import { startAcpFixture } from "./support/acp-fixture.js"
import { commandNames, newSession } from "./support/scenarios.js"

const PALETTE_TIMEOUT_MS = 20_000

it("does not advertise /remote-workspaces to ACP clients", async () => {
	const fixture = await startAcpFixture({ artifactName: "remote-workspace-not-advertised", responses: [] })
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		// The first palette is sent just after session/new; "bug" is always in it.
		const deadline = Date.now() + PALETTE_TIMEOUT_MS
		while (!commandNames(fixture, sessionId).includes("bug")) {
			if (Date.now() > deadline) throw new Error("initial available_commands_update never arrived")
			await delay(100)
		}
		const names = commandNames(fixture, sessionId)
		expect(names).not.toContain("remote-workspaces")
		expect(names).not.toContain("remote-workspace")
		expect(names).not.toContain("remote-sessions")
		expect(names).not.toContain("remote-run")
	} finally {
		await fixture.stop()
	}
})
