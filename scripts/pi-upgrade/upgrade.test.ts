import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type Hook, type HooksExtra, scanHooks } from "./hooks.ts"
import { HOOKS_EXTRA_PATH, LOCK_PATH, main } from "./upgrade.ts"

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }))

const npm = vi.mocked(execFileSync)
const originalExitCode = process.exitCode
const repoRoot = join(import.meta.dirname, "../..")

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix))
}

function pinnedRepo(version: string): string {
	const repo = tempDir("pi-upgrade-settle-")
	writeFileSync(
		join(repo, "package.json"),
		JSON.stringify({ dependencies: { "@earendil-works/pi-coding-agent": version } }),
	)
	return repo
}

function seedPackages(cacheDir: string, versions: string[], includeClasses: boolean): Hook[] {
	const extra = JSON.parse(readFileSync(HOOKS_EXTRA_PATH, "utf8")) as HooksExtra
	const { hooks, problems } = scanHooks(repoRoot, extra)
	expect(problems).toEqual([])
	const byPackage = new Map<string, Map<string, string[]>>()
	for (const hook of hooks) {
		const classes = byPackage.get(hook.pkg) ?? new Map<string, string[]>()
		classes.set(hook.className, [...new Set([...(classes.get(hook.className) ?? []), hook.member])])
		byPackage.set(hook.pkg, classes)
	}
	for (const version of versions) {
		for (const [pkg, classes] of byPackage) {
			const dir = join(cacheDir, `${pkg.replace("/", "__")}@${version}`, "package")
			mkdirSync(join(dir, "dist"), { recursive: true })
			writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkg, version }))
			if (!includeClasses) continue
			const source = [...classes]
				.map(
					([className, members]) =>
						`export class ${className} { ${members.map((member) => `${member}() {}`).join("\n")} }`,
				)
				.join("\n")
			writeFileSync(join(dir, "dist/classes.js"), source)
		}
	}
	return hooks
}

beforeEach(() => {
	vi.spyOn(console, "log").mockImplementation(() => {})
})

afterEach(() => {
	process.exitCode = originalExitCode
	npm.mockReset()
	vi.restoreAllMocks()
})

describe("settle command", () => {
	it("prints the selected target and bounds the npm query", async () => {
		npm.mockReturnValue(
			JSON.stringify({
				"1.0.0": "2026-01-01T00:00:00Z",
				"1.1.0": "2026-01-02T00:00:00Z",
			}),
		)
		await main(["settle", "--repo", pinnedRepo("1.0.0")])

		expect(npm).toHaveBeenCalledWith("npm", ["view", "@earendil-works/pi-coding-agent", "time", "--json"], {
			encoding: "utf8",
			timeout: 30_000,
		})
		const output = vi.mocked(console.log).mock.calls[0][0]
		expect(JSON.parse(output)).toMatchObject({ from: "1.0.0", target: "1.1.0", chain: ["1.1.0"] })
	})

	it("reports an npm invocation failure with the settle context", async () => {
		npm.mockImplementation(() => {
			throw new Error("registry offline")
		})
		await expect(main(["settle", "--repo", pinnedRepo("1.0.0")])).rejects.toThrow(
			"settle: query npm time for @earendil-works/pi-coding-agent: registry offline",
		)
	})

	it("reports a non-JSON npm response with the settle context", async () => {
		npm.mockReturnValue("registry unavailable")
		await expect(main(["settle", "--repo", pinnedRepo("1.0.0")])).rejects.toThrow(
			"settle: query npm time for @earendil-works/pi-coding-agent",
		)
	})
})

describe("hooks command", () => {
	const from = (JSON.parse(readFileSync(LOCK_PATH, "utf8")) as { version: string }).version
	const target = "1.4.0"

	it("writes a passing report and exit code for identical packages", async () => {
		const out = tempDir("pi-upgrade-hooks-out-")
		const cache = tempDir("pi-upgrade-hooks-cache-")
		const expectedHooks = seedPackages(cache, [from, target], true)

		await main(["hooks", "--repo", repoRoot, "--target", target, "--out", out, "--cache", cache])

		expect(process.exitCode).toBe(0)
		const report = JSON.parse(readFileSync(join(out, "hooks.json"), "utf8")) as {
			from: string
			to: string
			hooks: { status: string }[]
			problems: string[]
			pass: boolean
		}
		expect(report).toMatchObject({ from, to: target, problems: [], pass: true })
		expect(report.hooks).toHaveLength(expectedHooks.length)
		expect(report.hooks.every((hook) => hook.status === "identical")).toBe(true)
	})

	it("writes comparison problems and exits 1 instead of throwing", async () => {
		const out = tempDir("pi-upgrade-hooks-out-")
		const cache = tempDir("pi-upgrade-hooks-cache-")
		const expectedHooks = seedPackages(cache, [from, target], false)

		await main(["hooks", "--repo", repoRoot, "--target", target, "--out", out, "--cache", cache])

		expect(process.exitCode).toBe(1)
		const report = JSON.parse(readFileSync(join(out, "hooks.json"), "utf8")) as {
			hooks: { status: string; problem?: string }[]
			pass: boolean
		}
		expect(report.pass).toBe(false)
		expect(report.hooks).toHaveLength(expectedHooks.length)
		expect(report.hooks.every((hook) => hook.status === "unknown")).toBe(true)
		expect(report.hooks.every((hook) => hook.problem?.includes("not a class in the pinned Pi packages"))).toBe(true)
	})
})
