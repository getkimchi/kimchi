import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import { runChangelogGate, runSurfaceGate } from "./gates.ts"
import { SURFACE_CATEGORIES, type Surface } from "./surface.ts"

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-upgrade-gates-"))
	onTestFinished(() => rmSync(root, { recursive: true, force: true }))
	const scripts = join(root, "scripts")
	const cache = join(root, "cache")
	const out = join(root, "out")
	const lock: Surface = {
		version: "1.0.0",
		...Object.fromEntries(SURFACE_CATEGORIES.map((category) => [category, {}])),
	} as Surface
	write(join(scripts, "surface.lock.json"), `${JSON.stringify(lock)}\n`)
	write(join(scripts, "surface-policy.json"), "{}\n")
	write(join(scripts, "changelog-policy.json"), "{}\n")
	return { root, scripts, cache, out }
}

function write(path: string, text: string) {
	mkdirSync(join(path, ".."), { recursive: true })
	writeFileSync(path, text)
}

function cachedPackage(cache: string, name: string, version: string, files: Record<string, string>) {
	const pkg = join(cache, `${name.replace("/", "__")}@${version}`, "package")
	write(join(pkg, "package.json"), JSON.stringify({ name, version }))
	for (const [file, text] of Object.entries(files)) write(join(pkg, file), text)
}

describe("gate runners", () => {
	it("persists the surface gate JSON and returns undecided changes as content", () => {
		const { root, scripts, cache, out } = fixture()
		for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui"])
			cachedPackage(cache, name, "1.1.0", {
				"schemas/settings.schema.json": JSON.stringify({ properties: { newSetting: { type: "boolean" } } }),
				"schemas/keybindings.schema.json": "{}",
			})

		const result = runSurfaceGate({
			repoRoot: root,
			target: "1.1.0",
			outDir: out,
			cacheDir: cache,
			scriptsDir: scripts,
		})

		expect(result.pass).toBe(false)
		expect(result.changes).toHaveLength(1)
		expect(result.changes[0]).toMatchObject({ category: "setting", id: "newSetting", kind: "added" })
		expect(result.changes[0]?.problem).toContain("no decision")
		expect(JSON.parse(readFileSync(join(out, "surface.json"), "utf8"))).toEqual(result)
	})

	it("persists relevant changelog entries without treating an undecided entry as a crash", () => {
		const { root, scripts, cache, out } = fixture()
		cachedPackage(cache, "@earendil-works/pi-coding-agent", "1.1.0", {
			"CHANGELOG.md": "## [1.1.0]\n\n### Breaking Changes\n\n- Extension API changed.\n",
		})

		const result = runChangelogGate({
			repoRoot: root,
			target: "1.1.0",
			outDir: out,
			cacheDir: cache,
			scriptsDir: scripts,
		})

		expect(result.pass).toBe(false)
		expect(result.entries).toHaveLength(1)
		expect(result.entries[0]).toMatchObject({ version: "1.1.0", text: "Extension API changed." })
		expect(existsSync(join(out, "changelog.json"))).toBe(true)
		expect(JSON.parse(readFileSync(join(out, "changelog.json"), "utf8"))).toEqual(result)
	})
})
