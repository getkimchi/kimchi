import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { describe, expect, it } from "vitest"

const SRC = resolve(__dirname, "..")
const REPORTING = resolve(SRC, "reporting")

/** Static (hoisted) import/export-from specifiers; `import type` is erased and ignored. */
function staticImportSpecifiers(source: string): string[] {
	const noComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
	const specs: string[] = []
	const re = /^\s*(import|export)\s+([\s\S]*?)from\s+["']([^"']+)["']/gm
	for (const match of noComments.matchAll(re)) {
		if (/^type\s/.test(match[2].trim())) continue
		specs.push(match[3])
	}
	for (const match of noComments.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) specs.push(match[1])
	return specs
}

function resolveRelative(fromFile: string, spec: string): string | undefined {
	const base = resolve(dirname(fromFile), spec)
	for (const candidate of [base.replace(/\.js$/, ".ts"), base, resolve(base, "index.ts")]) {
		if (candidate.endsWith(".ts") && existsSync(candidate)) return candidate
	}
	return undefined
}

function findForbiddenChains(entryFile: string): string[] {
	const chains: string[] = []
	const visited = new Set<string>()
	const walk = (file: string, trail: string[]) => {
		if (visited.has(file)) return
		visited.add(file)
		for (const spec of staticImportSpecifiers(readFileSync(file, "utf-8"))) {
			const trailHere = [...trail, file.replace(`${SRC}/`, "")]
			if (spec.startsWith("@earendil-works/")) {
				chains.push(`${trailHere.join(" → ")} → ${spec}`)
				continue
			}
			if (!spec.startsWith(".")) continue
			const resolved = resolveRelative(file, spec)
			if (resolved === resolve(REPORTING, "gate.ts")) chains.push(`${trailHere.join(" → ")} → reporting/gate.ts`)
			else if (resolved) walk(resolved, trailHere)
		}
	}
	walk(entryFile, [])
	return chains
}

const entries = readdirSync(REPORTING)
	.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "gate.ts" && name !== "start.ts")
	.map((name) => resolve(REPORTING, name))

describe("reporting static import graph", () => {
	it.each(entries)("%s reaches neither pi-mono nor gate.ts", (entry) => {
		expect(findForbiddenChains(entry)).toEqual([])
	})

	it("keeps Sentry imports in sentry.ts only", () => {
		const forbidden = ["@sentry", "/"].join("")
		for (const entry of readdirSync(REPORTING).filter((name) => name.endsWith(".ts") && name !== "sentry.ts")) {
			expect(readFileSync(resolve(REPORTING, entry), "utf-8")).not.toContain(forbidden)
		}
	})
})
