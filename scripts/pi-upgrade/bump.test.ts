import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { bumpManifests, rebasePatch, splitPatch } from "./bump.ts"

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

describe("bumpManifests", () => {
	it("moves only exact baseline pins and the patchedDependencies entries", () => {
		const repo = mkdtempSync(join(tmpdir(), "repo-"))
		writeFileSync(
			join(repo, "package.json"),
			JSON.stringify({
				dependencies: { "@earendil-works/pi-coding-agent": "1.3.0", "@earendil-works/pi-tui": "1.3.0", other: "1.3.0" },
			}),
		)
		writeFileSync(
			join(repo, "pnpm-workspace.yaml"),
			'patchedDependencies:\n  "@earendil-works/pi-tui@1.3.0": patches/@earendil-works__pi-tui@1.3.0.patch\n  other@1.3.0: patches/other@1.3.0.patch\n',
		)
		const changes = bumpManifests(repo, "1.3.0", "1.6.0")
		expect(Object.keys(changes)).toEqual(["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"])
		const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"))
		expect(pkg.dependencies.other).toBe("1.3.0")
		expect(readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8")).toContain(
			'"@earendil-works/pi-tui@1.6.0": patches/@earendil-works__pi-tui@1.6.0.patch',
		)
		expect(readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8")).toContain("other@1.3.0")
	})
})
