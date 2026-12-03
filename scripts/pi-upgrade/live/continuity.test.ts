import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import type { LiveReport } from "./cli.ts"
import { diffSnapshots, snapshot } from "./continuity.ts"
import { renderLive } from "./render.ts"

const MCP_CONFIG = ".config/kimchi/harness/mcp.json"
const SETTINGS = ".config/kimchi/harness/settings.json"

function writeJson(home: string, rel: string, value: unknown): void {
	const path = join(home, rel)
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, JSON.stringify(value))
}

describe("continuity config fingerprints", () => {
	it("reports hashes and changed key paths without retaining config values", () => {
		const home = mkdtempSync(join(tmpdir(), "continuity-home-"))
		writeJson(home, MCP_CONFIG, {
			mcpServers: { test: { env: { API_KEY: "old-super-secret" }, enabled: true } },
		})
		writeJson(home, SETTINGS, { model: "old-model", nested: { keep: 1 } })
		const before = snapshot(home)

		writeJson(home, MCP_CONFIG, {
			mcpServers: { test: { env: { API_KEY: "new-super-secret", ADDED_FLAG: "added-secret" }, enabled: true } },
		})
		writeJson(home, SETTINGS, { model: "new-model", nested: { keep: 1 } })
		const after = snapshot(home)

		const diff = diffSnapshots(before, after)
		const mcp = diff.find((entry) => entry.file === MCP_CONFIG)
		expect(mcp?.beforeSha).toMatch(/^[0-9a-f]{16}$/)
		expect(mcp?.afterSha).toMatch(/^[0-9a-f]{16}$/)
		expect(mcp?.changedKeys).toContain("mcpServers.test.env.API_KEY")
		expect(mcp?.addedKeys).toContain("mcpServers.test.env.ADDED_FLAG")
		expect(diff.find((entry) => entry.file === SETTINGS)?.changedKeys).toContain("model")
		const serialized = JSON.stringify(diff)
		expect(serialized).not.toContain("old-super-secret")
		expect(serialized).not.toContain("new-super-secret")
		expect(serialized).not.toContain("added-secret")
		expect(serialized).not.toContain("old-model")
		expect(serialized).not.toContain("new-model")
	})

	it("renders only fingerprints and key changes in live evidence", () => {
		const home = mkdtempSync(join(tmpdir(), "continuity-home-"))
		writeJson(home, SETTINGS, { token: "never-render-this" })
		const before = snapshot(home)
		writeJson(home, SETTINGS, { token: "or-this", extra: "also-secret" })
		const after = snapshot(home)
		const report: LiveReport = {
			startedAt: "2026-01-01T00:00:00.000Z",
			model: "kimchi-dev/test-model",
			release: { binary: "/release", version: "1.0.0" },
			candidate: { binary: "/candidate", version: "2.0.0" },
			continuity: {
				pass: true,
				checks: [],
				sessionFile: null,
				builds: [],
				configDiff: diffSnapshots(before, after),
				steps: [],
			},
		}

		const markdown = renderLive(report)

		expect(markdown).toContain("Changed keys: `token`")
		expect(markdown).toContain("Added keys: `extra`")
		expect(markdown).not.toContain("never-render-this")
		expect(markdown).not.toContain("or-this")
		expect(markdown).not.toContain("also-secret")
	})
})
