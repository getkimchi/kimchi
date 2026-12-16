/**
 * E2E ACP test: auto is the built-in default permission mode; a new session
 * starts in the mode saved from the TUI; and a mode set through the ACP
 * `permissions-mode` config option applies to that session only — an ACP
 * client keeps its own default, so it is never saved to permissions.json.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AcpFixture } from "./support/acp-fixture.js"
import { startAcpFixture } from "./support/acp-fixture.js"
import { prompt } from "./support/scenarios.js"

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

	it("starts in auto, and a client-set mode applies to its session only", async () => {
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

		// The client sets the mode through the config option: the session uses it.
		const response = await fixture.conn.request("session/set_config_option", {
			sessionId: session.sessionId,
			configId: "permissions-mode",
			value: "plan",
		})
		const modeOption = (response as { configOptions: { id: string; currentValue?: string }[] }).configOptions.find(
			(opt) => opt.id === "permissions-mode",
		)
		expect(modeOption?.currentValue).toBe("plan")

		await fixture.stop()
		fixture = undefined

		// An ACP client keeps its own default and sends it with each new session
		// (Kimchi Studio does), so the pick is not saved: saving it would overwrite
		// the mode the user picked in the TUI. Stopping waits for pending saves.
		const harnessDir = join(home, ".config", "kimchi", "harness")
		expect(existsSync(join(harnessDir, "permissions.json"))).toBe(false)
		// The migration marker lives in the harness settings.json.
		expect(JSON.parse(readFileSync(join(harnessDir, "settings.json"), "utf-8")).permissionModeMigration).toBe(1)

		// A restarted harness process with a new session starts in auto again.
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
		expect(advertisedCurrentModes(fixture)).toContain("auto")
		expect(advertisedCurrentModes(fixture)).not.toContain("plan")
	})

	it("a new session starts in the mode saved from the TUI", async () => {
		home = mkdtempSync(join(tmpdir(), "kimchi-acp-saved-home-"))
		// What a mode change in the TUI saves.
		const agentDir = join(home, ".config", "kimchi", "harness")
		mkdirSync(agentDir, { recursive: true })
		writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ defaultMode: "plan" }))

		fixture = await startAcpFixture({
			artifactName: "acp-permission-default-saved",
			homeDirOverride: home,
			responses: [{ stream: ["Saved-mode session."] }],
		})
		const session = await fixture.conn.request("session/new", {
			cwd: fixture.workDir,
			mcpServers: [],
		})
		const result = await prompt(fixture, session.sessionId, "hello")
		expect(result.stopReason).toBe("end_turn")

		expect(advertisedCurrentModes(fixture)).toContain("plan")
		expect(advertisedCurrentModes(fixture)).not.toContain("auto")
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
			// An install upgrading from the old built-in default: no migration marker.
			settings: { permissionModeMigration: undefined },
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
