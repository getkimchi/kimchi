import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))

let scratch: string
beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "pi-upgrade-cli-"))
})
afterEach(() => {
	rmSync(scratch, { recursive: true, force: true })
})

function run(script: string, args: string[]) {
	return spawnSync(process.execPath, [script, ...args], {
		cwd: REPO_ROOT,
		env: { ...process.env, KIMCHI_API_KEY: "not-used-before-the-exception" },
		encoding: "utf8",
	})
}

describe("Pi-upgrade command exception exits", () => {
	it("exits 2 when the upgrade command throws before producing a gate result", () => {
		const out = join(scratch, "not-a-directory")
		writeFileSync(out, "file blocks mkdir")
		const r = run(join(REPO_ROOT, "scripts/pi-upgrade/upgrade.ts"), ["surface", "--target", "9.9.9", "--out", out])
		expect(r.status).toBe(2)
		expect(r.stderr).toContain("EEXIST")
	})

	it("exits 2 when the live command throws before starting any live checks", () => {
		const out = join(scratch, "not-a-directory")
		writeFileSync(out, "file blocks mkdir")
		const r = run(join(REPO_ROOT, "scripts/pi-upgrade/live/cli.ts"), ["all", "--out", out])
		expect(r.status).toBe(2)
		expect(r.stderr).toContain("EEXIST")
	})
})
