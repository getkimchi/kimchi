import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// Regression witness for long-session HTML exports. Long sessions form
// ~14k-deep parentId chains; pi ≤1.3's export template walked the session tree
// recursively (sortChildren / mapNodes / markActive) and overflowed the
// browser call stack, leaving the export blank. kimchi used to rewrite those
// walkers at build time (scripts/export-template-fixes.js). Pi 1.6 ships
// iterative walkers itself, so the rewrite was dropped (patches/CHANGELOG.md,
// 1.6.0). If a future pi reintroduces a recursive walker, this fails and the
// fix has to come back.
const template = readFileSync(
	fileURLToPath(
		new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/template.js", import.meta.url),
	),
	"utf8",
)

/** Names of functions that call themselves directly: `function f(…) { … f(` / `.forEach(f)`. */
function selfRecursiveFunctions(source: string): string[] {
	const out: string[] = []
	for (const m of source.matchAll(/function (\w+)\s*\(/g)) {
		const name = m[1]
		const body = source.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 4000)
		const end = body.search(/\n {6,10}\}\n/)
		const scope = end >= 0 ? body.slice(0, end) : body
		if (new RegExp(`[^\\w.]${name}\\(|forEach\\(${name}\\)`).test(scope)) out.push(name)
	}
	return out
}

describe("export template tree walkers (pi ≥1.6)", () => {
	it("has no recursive session-tree walker", () => {
		for (const walker of ["sortChildren", "mapNodes", "markActive"]) {
			expect(template).not.toMatch(new RegExp(`function ${walker}\\(`))
		}
		expect(selfRecursiveFunctions(template).filter((f) => /tree|node|child|active|sort/i.test(f))).toEqual([])
	})

	it("detects a recursive walker (self-check of the witness)", () => {
		const recursive = `
      function markActive(node) {
        for (const child of node.children) markActive(child);
      }
`
		expect(selfRecursiveFunctions(recursive)).toEqual(["markActive"])
	})
})
