import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AcpFixture } from "./support/acp-fixture.js"
import { startAcpFixture } from "./support/acp-fixture.js"
import { prompt } from "./support/scenarios.js"

describe("ACP permission default mode", () => {
	let fixture: AcpFixture | undefined

	beforeEach(() => {
		vi.stubEnv("KIMCHI_PERMISSIONS", "")
	})

	afterEach(async () => {
		await fixture?.stop()
		fixture = undefined
		vi.unstubAllEnvs()
	})

	it("starts an unconfigured session in auto mode", async () => {
		fixture = await startAcpFixture({ artifactName: "acp-permission-default-auto", responses: [] })

		const session = await fixture.conn.request("session/new", { cwd: fixture.workDir, mcpServers: [] })
		const permissionMode = session.configOptions?.find((option) => option.id === "permissions-mode")

		expect(permissionMode?.currentValue).toBe("auto")
	})

	// TUI parity: the TUI picker persists a user default via Ctrl+S; the ACP
	// surface goes through /permissions mode and the select fallback's
	// explicit apply-and-save choice. The saved default must reach NEW
	// sessions, not just the session that made it.
	it("saves a user default through the select picker and applies it to new sessions (ACP)", async () => {
		fixture = await startAcpFixture({ artifactName: "acp-permission-default-save", responses: [] })

		const first = await fixture.conn.request("session/new", { cwd: fixture.workDir, mcpServers: [] })
		expect(first.configOptions?.find((option) => option.id === "permissions-mode")?.currentValue).toBe("auto")

		const turn = prompt(fixture, first.sessionId, "/permissions mode")
		// The fixture client does not advertise elicitation support, so both
		// selects surface as session/request_permission fallbacks; option ids
		// are positional (choice-0, choice-1, …). Pick "plan", then "Apply and
		// save as user default".
		fixture.client.answerNextPermissionWith([
			{ outcome: { outcome: "selected", optionId: "choice-1" } },
			{ outcome: { outcome: "selected", optionId: "choice-1" } },
		])
		const result = await turn
		expect(result.stopReason, "command turn stop reason").not.toBe("TIMEOUT")

		const second = await fixture.conn.request("session/new", { cwd: fixture.workDir, mcpServers: [] })
		expect(second.configOptions?.find((option) => option.id === "permissions-mode")?.currentValue).toBe("plan")
	})
})
