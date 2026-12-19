import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { bumpManifests, rebasePatch, runBump, splitPatch } from "./bump.ts"

const PATCH = `# Changes: test patch
# Tracking: none
# Removal: never
diff --git a/dist/a.js b/dist/a.js
index 1111111..2222222 100644
--- a/dist/a.js
+++ b/dist/a.js
@@ -1,3 +1,3 @@
 line1
-line2
+line2-patched
 line3
diff --git a/dist/b.js b/dist/b.js
index 1111111..2222222 100644
--- a/dist/b.js
+++ b/dist/b.js
@@ -1,3 +1,3 @@
 keep
-old
+new
 keep2
`

function pristine(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "pristine-"))
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(join(dir, rel, ".."), { recursive: true })
		writeFileSync(join(dir, rel), text)
	}
	return dir
}

describe("splitPatch", () => {
	it("keeps the maintenance header and splits per file", () => {
		const { header, sections } = splitPatch(PATCH)
		expect(header).toContain("# Tracking: none")
		expect(sections.map((s) => s.file)).toEqual(["dist/a.js", "dist/b.js"])
	})
})

describe("rebasePatch", () => {
	it("absorbs drift automatically, and leaves true conflicts as rejects", () => {
		const dir = pristine({
			// a.js drifted: an extra line above the hunk → fuzz/offset
			"dist/a.js": "header\nline1\nline2\nline3\n",
			// b.js changed the patched line upstream → conflict
			"dist/b.js": "keep\nrewritten-upstream\nkeep2\n",
		})
		const work = join(mkdtempSync(join(tmpdir(), "work-")), "w")
		const { rebase, newPatch } = rebasePatch({
			patchText: PATCH,
			pkg: "x",
			from: "1",
			to: "2",
			pristineDir: dir,
			workDir: work,
		})
		expect(rebase.files.map((f) => `${f.file}:${f.result}`)).toEqual(["dist/a.js:fuzz", "dist/b.js:conflict"])
		expect(rebase.conflicts).toBe(1)
		expect(newPatch.startsWith("# Changes: test patch")).toBe(true)
		expect(newPatch).toContain("+line2-patched")
		expect(newPatch).not.toContain("+new")
		expect(readFileSync(join(work, "dist/b.js.rej"), "utf8")).toContain("+new")
	})

	it("reports a file that no longer exists upstream", () => {
		const dir = pristine({ "dist/a.js": "line1\nline2\nline3\n" })
		const work = join(mkdtempSync(join(tmpdir(), "work-")), "w")
		const { rebase } = rebasePatch({ patchText: PATCH, pkg: "x", from: "1", to: "2", pristineDir: dir, workDir: work })
		expect(rebase.files.find((f) => f.file === "dist/b.js")?.result).toBe("missing-file")
	})
})

describe("rebasePatch process handling", () => {
	it("retains regenerated diffs larger than the default process buffer", () => {
		const oldLine = `old-${"x".repeat(1024 * 1024)}`
		const newLine = `new-${"y".repeat(1024 * 1024)}-end-marker`
		const patchText = `diff --git a/dist/big.js b/dist/big.js\n--- a/dist/big.js\n+++ b/dist/big.js\n@@ -1 +1 @@\n-${oldLine}\n+${newLine}\n`
		const dir = pristine({ "dist/big.js": `${oldLine}\n` })
		const work = join(mkdtempSync(join(tmpdir(), "work-")), "w")

		const { newPatch } = rebasePatch({
			patchText,
			pkg: "x",
			from: "1",
			to: "2",
			pristineDir: dir,
			workDir: work,
		})

		expect(newPatch.length).toBeGreaterThan(2 * 1024 * 1024)
		expect(newPatch).toContain(`+${newLine}`)
	})

	it("fails immediately with the missing executable name", () => {
		const dir = pristine({ "dist/a.js": "line1\nline2\nline3\n" })
		const work = join(mkdtempSync(join(tmpdir(), "work-")), "w")
		const originalPath = process.env.PATH
		process.env.PATH = ""
		try {
			expect(() =>
				rebasePatch({ patchText: PATCH, pkg: "x", from: "1", to: "2", pristineDir: dir, workDir: work }),
			).toThrow(/git.*ENOENT/)
		} finally {
			if (originalPath === undefined) delete process.env.PATH
			else process.env.PATH = originalPath
		}
	})
})

function manifestRepo(
	opts: { packageVersion?: string; workspaceVersion?: string; targetPatch?: boolean; singleQuotes?: boolean } = {},
): string {
	const packageVersion = opts.packageVersion ?? "1.3.0"
	const workspaceVersion = opts.workspaceVersion ?? "1.3.0"
	const repo = mkdtempSync(join(tmpdir(), "repo-"))
	writeFileSync(
		join(repo, "package.json"),
		JSON.stringify({
			dependencies: {
				"@earendil-works/pi-coding-agent": packageVersion,
				"@earendil-works/pi-tui": packageVersion,
				other: "1.3.0",
			},
		}),
	)
	const key = `"@earendil-works/pi-tui@${workspaceVersion}"`
	const value = `patches/@earendil-works__pi-tui@${workspaceVersion}.patch`
	writeFileSync(
		join(repo, "pnpm-workspace.yaml"),
		opts.singleQuotes
			? `patchedDependencies:\n  '@earendil-works/pi-tui@${workspaceVersion}': '${value}'\n`
			: `patchedDependencies:\n  ${key}: ${value}\n  other@1.3.0: patches/other@1.3.0.patch\n`,
	)
	if (opts.targetPatch !== false) {
		mkdirSync(join(repo, "patches"), { recursive: true })
		writeFileSync(join(repo, "patches", "@earendil-works__pi-tui@1.6.0.patch"), "target patch\n")
	}
	return repo
}

describe("bumpManifests", () => {
	it("moves only exact baseline pins and the patchedDependencies entries", () => {
		const repo = manifestRepo()
		const changes = bumpManifests(repo, "1.3.0", "1.6.0")
		expect(Object.keys(changes)).toEqual(["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"])
		const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"))
		expect(pkg.dependencies.other).toBe("1.3.0")
		expect(readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8")).toContain(
			'"@earendil-works/pi-tui@1.6.0": patches/@earendil-works__pi-tui@1.6.0.patch',
		)
		expect(readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8")).toContain("other@1.3.0")
	})

	it("rejects package pins that drifted from the baseline without writing manifests", () => {
		const repo = manifestRepo({ packageVersion: "1.4.0" })
		const before = readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8")
		expect(() => bumpManifests(repo, "1.3.0", "1.6.0")).toThrow(/package.json.*baseline 1\.3\.0/)
		expect(readFileSync(join(repo, "package.json"), "utf8")).toContain('"@earendil-works/pi-coding-agent":"1.4.0"')
		expect(readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8")).toBe(before)
	})

	it("rejects a patchedDependencies entry the textual rewrite did not match", () => {
		const repo = manifestRepo({ singleQuotes: true })
		expect(() => bumpManifests(repo, "1.3.0", "1.6.0")).toThrow(/patchedDependencies.*pi-tui@1\.3\.0/)
	})

	it("rejects rewritten entries whose target patch does not exist", () => {
		const repo = manifestRepo({ targetPatch: false })
		expect(() => bumpManifests(repo, "1.3.0", "1.6.0")).toThrow(/pi-tui@1\.6\.0\.patch.*does not exist/)
	})
})

function bumpRepo(patchText: string, drift = false) {
	const repo = mkdtempSync(join(tmpdir(), "repo-"))
	const packageJson = JSON.stringify({
		dependencies: Object.fromEntries(
			[
				"@earendil-works/pi-coding-agent",
				"@earendil-works/pi-tui",
				"@earendil-works/pi-ai",
				"@earendil-works/pi-codemode",
			].map((name) => [name, drift && name === "@earendil-works/pi-tui" ? "1.4.0" : "1.3.0"]),
		),
	})
	writeFileSync(join(repo, "package.json"), packageJson)
	const workspace =
		'patchedDependencies:\n  "@earendil-works/pi-coding-agent@1.3.0": patches/@earendil-works__pi-coding-agent@1.3.0.patch\n'
	writeFileSync(join(repo, "pnpm-workspace.yaml"), workspace)
	const oldPatch = join(repo, "patches", "@earendil-works__pi-coding-agent@1.3.0.patch")
	mkdirSync(dirname(oldPatch), { recursive: true })
	writeFileSync(oldPatch, patchText)
	const cacheDir = join(repo, "cache")
	const pristinePackage = join(cacheDir, "@earendil-works__pi-coding-agent@1.6.0", "package")
	mkdirSync(join(pristinePackage, "dist"), { recursive: true })
	writeFileSync(join(pristinePackage, "package.json"), '{"name":"test"}')
	writeFileSync(join(pristinePackage, "dist/a.js"), "line1\nline2\nline3\n")
	writeFileSync(join(pristinePackage, "dist/b.js"), "keep\nold\nkeep2\n")
	const outDir = join(repo, "out")
	const targetPatch = join(repo, "patches", "@earendil-works__pi-coding-agent@1.6.0.patch")
	return { repo, packageJson, workspace, oldPatch, cacheDir, outDir, targetPatch }
}

describe("runBump failure handling", () => {
	it("keeps patches and manifests unchanged when regeneration produces no patch", () => {
		const f = bumpRepo("# Changes: upstream obsolete\n# Tracking: none\n# Removal: now\n")

		expect(() => runBump({ repoRoot: f.repo, target: "1.6.0", outDir: f.outDir, cacheDir: f.cacheDir })).toThrow(
			/no patch content.*pi-coding-agent/,
		)
		expect(readFileSync(f.oldPatch, "utf8")).toContain("upstream obsolete")
		expect(existsSync(f.targetPatch)).toBe(false)
		expect(readFileSync(join(f.repo, "package.json"), "utf8")).toBe(f.packageJson)
		expect(readFileSync(join(f.repo, "pnpm-workspace.yaml"), "utf8")).toBe(f.workspace)
		const result = JSON.parse(readFileSync(join(f.outDir, "bump.json"), "utf8"))
		expect(result.clean).toBe(false)
		expect(result.patches[0].written).toBeNull()
	})

	it("rejects any manifest drift before moving the first patch", () => {
		const f = bumpRepo(PATCH, true)

		expect(() => runBump({ repoRoot: f.repo, target: "1.6.0", outDir: f.outDir, cacheDir: f.cacheDir })).toThrow(
			/package.json.*pi-tui@1\.4\.0/,
		)
		expect(readFileSync(f.oldPatch, "utf8")).toBe(PATCH)
		expect(existsSync(f.targetPatch)).toBe(false)
		expect(readFileSync(join(f.repo, "package.json"), "utf8")).toBe(f.packageJson)
		expect(readFileSync(join(f.repo, "pnpm-workspace.yaml"), "utf8")).toBe(f.workspace)
	})
})
