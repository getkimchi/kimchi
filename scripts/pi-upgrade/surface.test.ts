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

function classifyIgnore(repoRoot: string, enforcedBy?: string) {
	return classify(
		[{ category: "envVar", id: "PI_CODEMODE_MAX_WORKERS", kind: "added" }],
		{
			"envVar:PI_CODEMODE_MAX_WORKERS": {
				decision: "ignore",
				reason: "only used by Pi's built-in codemode",
				enforcedBy,
				since: "2.0.0",
			},
		},
		repoRoot,
		{ from: "1.0.0", to: "2.0.0" },
	)[0]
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
				"slashCommand:share": { decision: "disable", reason: "r", enforcedBy: "guard.test.ts", since: "2.0.0" },
				"cliSubcommand:auth login": {
					decision: "disable",
					reason: "r",
					enforcedBy: "missing.test.ts",
					since: "2.0.0",
				},
			},
			repo,
			{ from: "1.0.0", to: "2.0.0" },
		)
		expect(out.map((c) => c.problem ?? "ok")).toEqual([
			"ok",
			"enforcedBy missing.test.ts does not exist",
			"no decision in surface-policy.json",
		])
	})

	it("rejects an unknown decision from a JSON policy", () => {
		const repo = mkdtempSync(join(tmpdir(), "pi-repo-"))
		const policy = JSON.parse(
			JSON.stringify({ "slashCommand:share": { decision: "sometimes", reason: "r", since: "2.0.0" } }),
		) as Parameters<typeof classify>[1]
		const [change] = classify([{ category: "slashCommand", id: "share", kind: "added" }], policy, repo, {
			from: "1.0.0",
			to: "2.0.0",
		})
		expect(change.problem).toMatch(/unknown decision.*sometimes/)
	})

	it("rejects an empty decision reason", () => {
		const repo = mkdtempSync(join(tmpdir(), "pi-repo-"))
		const [change] = classify(
			[{ category: "slashCommand", id: "share", kind: "added" }],
			{ "slashCommand:share": { decision: "adopt", reason: "  ", since: "2.0.0" } },
			repo,
			{ from: "1.0.0", to: "2.0.0" },
		)
		expect(change.problem).toBe("decision without a reason")
	})

	it("flags an ignore decision without enforcedBy", () => {
		const repo = mkdtempSync(join(tmpdir(), "pi-repo-"))
		expect(classifyIgnore(repo).problem).toBe("ignored without enforcedBy test")
	})

	it("flags an ignore decision when the enforcement test is missing", () => {
		const repo = mkdtempSync(join(tmpdir(), "pi-repo-"))
		expect(classifyIgnore(repo, "missing.test.ts").problem).toBe("enforcedBy missing.test.ts does not exist")
	})

	it("accepts an ignore decision with an existing enforcement test", () => {
		const repo = mkdtempSync(join(tmpdir(), "pi-repo-"))
		writeFileSync(join(repo, "guard.test.ts"), "")
		expect(classifyIgnore(repo, "guard.test.ts::ignores codemode workers").problem).toBeUndefined()
	})

	it("does not accept a decision made for an earlier change of the same item", () => {
		const problem = (since: string | undefined, range: { from: string; to: string }) =>
			classify(
				diffSurface(before, after).filter((c) => c.id === "cacheWarming"),
				{ "setting:cacheWarming": { decision: "adopt", reason: "r", since } },
				tmpdir(),
				range,
			)[0].problem
		expect(problem("1.10.0", { from: "1.9.0", to: "1.10.0" })).toBeUndefined()
		// Decided before the reviewed version, or for another target: the change is a new one.
		expect(problem("1.3.0", { from: "1.9.0", to: "1.10.0" })).toMatch(/decided for 1\.3\.0/)
		expect(problem("1.9.1", { from: "1.9.0", to: "1.10.0" })).toMatch(/decided for 1\.9\.1/)
		expect(problem(undefined, { from: "1.9.0", to: "1.10.0" })).toMatch(/no `since`/)
	})

	it("keeps an added item's decision while the target moves past it", () => {
		const problem = (since: string) =>
			classify(
				diffSurface(before, after).filter((c) => c.id === "share"),
				{ "slashCommand:share": { decision: "adopt", reason: "r", since } },
				tmpdir(),
				{ from: "1.9.0", to: "1.10.1" },
			)[0].problem
		expect(problem("1.10.0")).toBeUndefined()
		expect(problem("1.9.0")).toMatch(/decided for 1\.9\.0/)
	})

	it("treats removals as informational", () => {
		const out = classify(diffSurface(after, before), {}, tmpdir(), { from: "1.0.0", to: "2.0.0" })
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
