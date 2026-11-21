import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { classify, diffSurface, flattenSchema, inventory, type Surface } from "./surface.ts"

function fakePi(version: string, opts: { commands: string[]; cacheWarming: string; subcommands: string[] }): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-surface-"))
	const w = (rel: string, text: string) => {
		mkdirSync(join(dir, rel, ".."), { recursive: true })
		writeFileSync(join(dir, rel), text)
	}
	w("package.json", JSON.stringify({ version }))
	w("dist/extensions/index.js", `export const B = [{ name: "mcp", factory: m, replaceable: true }]`)
	w(
		"dist/core/slash-commands.js",
		`export const BUILTIN_SLASH_COMMANDS = [${opts.commands.map((c) => `{ name: "${c}", description: "x" }`).join(",")}]`,
	)
	w(
		"dist/main.js",
		opts.subcommands
			.map((s) => `if (args[0] === "${s.split(" ")[0]}" && args[1] === "${s.split(" ")[1]}") {}`)
			.join("\n"),
	)
	w(
		"dist/cli/args.js",
		`if (a === "--print") {} const env = process.env.PI_FOO; flag("PI_BAR"); export const PI_ATTRIBUTION = {}`,
	)
	w(
		"schemas/settings.schema.json",
		JSON.stringify({
			properties: {
				cacheWarming: { type: "string", default: opts.cacheWarming },
				retry: { properties: { enabled: { type: "boolean", default: true } } },
			},
		}),
	)
	return dir
}

describe("surface inventory", () => {
	const before = inventory(fakePi("1.0.0", { commands: ["model"], cacheWarming: "streaming", subcommands: [] }))
	const after = inventory(
		fakePi("2.0.0", { commands: ["model", "share"], cacheWarming: "idle", subcommands: ["auth login"] }),
	)

	it("inventories commands, subcommands, flags, env vars and flattened settings", () => {
		expect(Object.keys(after.slashCommand)).toEqual(["model", "share"])
		expect(Object.keys(after.cliSubcommand)).toEqual(["auth login"])
		expect(Object.keys(after.cliFlag)).toEqual(["print"])
		expect(Object.keys(after.envVar)).toEqual(["PI_BAR", "PI_FOO"])
		expect(Object.keys(after.setting)).toEqual(["cacheWarming", "retry.enabled"])
		expect(Object.keys(after.builtinExtension)).toEqual(["mcp"])
	})

	it("diffs additions and default changes", () => {
		const diff = diffSurface(before, after)
		expect(diff.map((d) => `${d.kind} ${d.category}:${d.id}`)).toEqual([
			"added slashCommand:share",
			"added cliSubcommand:auth login",
			"changed setting:cacheWarming",
		])
	})

	it("flags undecided changes and disables without an existing enforcement test", () => {
		const diff = diffSurface(before, after)
		const repo = mkdtempSync(join(tmpdir(), "pi-repo-"))
		writeFileSync(join(repo, "guard.test.ts"), "")
		const out = classify(
			diff,
			{
				"slashCommand:share": { decision: "disable", reason: "r", enforcedBy: "guard.test.ts" },
				"cliSubcommand:auth login": { decision: "disable", reason: "r", enforcedBy: "missing.test.ts" },
			},
			repo,
		)
		expect(out.map((c) => c.problem ?? "ok")).toEqual([
			"ok",
			"enforcedBy missing.test.ts does not exist",
			"no decision in surface-policy.json",
		])
	})

	it("treats removals as informational", () => {
		const out = classify(diffSurface(after, before), {}, tmpdir())
		expect(out.every((c) => c.kind !== "removed" || !c.problem)).toBe(true)
	})

	it("records type, default and enum per setting leaf", () => {
		expect(flattenSchema({ properties: { a: { type: "string", default: "x", enum: ["x", "y"] } } })).toEqual({
			a: 'type="string";default="x";enum=["x","y"]',
		})
	})

	it("the committed lock matches its own schema", async () => {
		const lock = (await import("./surface.lock.json", { with: { type: "json" } })).default as unknown as Surface
		expect(lock.version).toMatch(/^\d+\.\d+\.\d+$/)
		expect(Object.keys(lock.builtinExtension)).toContain("mcp")
	})
})
