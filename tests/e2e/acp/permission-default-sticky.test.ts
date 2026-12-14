/**
 * E2E ACP test: auto is the built-in default permission mode, and a mode set
 * through the ACP `permissions-mode` config option is sticky — it is written
 * to the user's global permissions.json and a restarted harness (new process,
 * new session) resolves it as the default.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AcpFixture } from "./support/acp-fixture.js"
import { startAcpFixture } from "./support/acp-fixture.js"
import { prompt, waitFor } from "./support/scenarios.js"

describe("permission mode default and stickiness on ACP", () => {
	let fixture: AcpFixture | undefined
	let home: string | undefined

	afterEach(async () => {
		await fixture?.stop()
		fixture = undefined
		if (home && existsSync(home)) rmSync(home, { recursive: true, force: true })
		home = undefined
	})

	/** Current values of every advertised permissions-mode option update. */
	function advertisedCurrentModes(active: AcpFixture): string[] {
		const updates = active.client.sessionUpdates.filter(({ update }) => update.sessionUpdate === "config_option_update")
		return updates.flatMap(({ update }) => {
			const option = ((update as { configOptions: { id: string; currentValue?: string }[] }).configOptions ?? []).find(
				(opt) => opt.id === "permissions-mode",
			)
			return option?.currentValue ? [option.currentValue] : []
		})
	}

	it("starts in auto and a client-set mode survives a restart into a new session", async () => {
		home = mkdtempSync(join(tmpdir(), "kimchi-acp-sticky-home-"))

		fixture = await startAcpFixture({
			artifactName: "acp-permission-default-sticky",
			homeDirOverride: home,
			responses: [{ stream: ["Fresh session."] }],
		})

		const session = await fixture.conn.request("session/new", {
			cwd: fixture.workDir,
			mcpServers: [],
		})
		const result = await prompt(fixture, session.sessionId, "hello")
		expect(result.stopReason).toBe("end_turn")

		// Fresh configuration: the built-in default is auto.
		expect(advertisedCurrentModes(fixture)).toContain("auto")

		// The client (IDE) sets the mode through the config option.
		await fixture.conn.request("session/set_config_option", {
			sessionId: session.sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		// The user-level config carries only the sticky choice; the migration
		// marker lives in the harness settings.json, so an older build still
		// accepts permissions.json after a downgrade.
		// The mode is saved in the background after the request returns: wait for it.
		const harnessDir = join(home, ".config", "kimchi", "harness")
		const permissionsPath = join(harnessDir, "permissions.json")
		const saved = await waitFor(
			() => (existsSync(permissionsPath) ? JSON.parse(readFileSync(permissionsPath, "utf-8")) : undefined),
			(value) => value?.defaultMode === "plan",
		)
		expect(saved).toEqual({ defaultMode: "plan" })
		expect(JSON.parse(readFileSync(join(harnessDir, "settings.json"), "utf-8")).permissionModeMigration).toBe(1)

		await fixture.stop()
		fixture = undefined

		// A restarted harness process with a new session resolves the saved mode.
		fixture = await startAcpFixture({
			artifactName: "acp-permission-default-sticky-restart",
			homeDirOverride: home,
			responses: [{ stream: ["Restarted session."] }],
		})
		const restarted = await fixture.conn.request("session/new", {
			cwd: fixture.workDir,
			mcpServers: [],
		})
		const restartedResult = await prompt(fixture, restarted.sessionId, "hello again")
		expect(restartedResult.stopReason).toBe("end_turn")
		expect(advertisedCurrentModes(fixture)).toContain("plan")
	})

	it("migrates an old config's product-written default to auto on startup", async () => {
		home = mkdtempSync(join(tmpdir(), "kimchi-acp-migrate-home-"))
		// What an older Kimchi left behind: saving rules baked the then-built-in
		// "default" mode into the user config.
		const agentDir = join(home, ".config", "kimchi", "harness")
		mkdirSync(agentDir, { recursive: true })
		writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ defaultMode: "default", allow: ["read"] }))

		fixture = await startAcpFixture({
			artifactName: "acp-permission-default-migration",
			homeDirOverride: home,
			responses: [{ stream: ["Migrated session."] }],
		})

		const session = await fixture.conn.request("session/new", {
			cwd: fixture.workDir,
			mcpServers: [],
		})
		const result = await prompt(fixture, session.sessionId, "hello")
		expect(result.stopReason).toBe("end_turn")

		// The startup migration removed the product-written default once, kept
		// the rules, and marked settings.json so it never runs again.
		expect(JSON.parse(readFileSync(join(agentDir, "permissions.json"), "utf-8"))).toEqual({ allow: ["read"] })
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).permissionModeMigration).toBe(1)
		// And the session follows the new built-in default.
		expect(advertisedCurrentModes(fixture)).toContain("auto")
	})
})
