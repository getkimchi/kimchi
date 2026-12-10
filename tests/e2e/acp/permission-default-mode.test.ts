import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AcpFixture } from "./support/acp-fixture.js"
import { startAcpFixture } from "./support/acp-fixture.js"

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
})
