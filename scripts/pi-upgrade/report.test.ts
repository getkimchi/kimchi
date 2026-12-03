import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { parse } from "marked"
import { describe, expect, it, onTestFinished } from "vitest"
import { type BumpResult, patchFileName } from "./bump.ts"
import type { ChangelogGateResult, HooksGateResult, SurfaceGateResult } from "./gates.ts"
import { dryRunBump, type ReportDependencies, runReport } from "./report.ts"
import { renderIssueBody } from "./state.ts"

function write(path: string, text: string) {
	mkdirSync(join(path, ".."), { recursive: true })
	writeFileSync(path, text)
}

function snapshot(root: string, dir = root): Record<string, string> {
	return Object.fromEntries(
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const path = join(dir, entry.name)
			if (entry.isDirectory()) return Object.entries(snapshot(root, path))
			return [[relative(root, path), readFileSync(path).toString("base64")]]
		}),
	)
}

const surface: SurfaceGateResult = {
	from: "1.0.0",
	to: "1.1.0",
	pass: false,
	changes: [{ category: "setting", id: "feature", kind: "added", problem: "no decision in surface-policy.json" }],
}
const changelog: ChangelogGateResult = {
	from: "1.0.0",
	to: "1.1.0",
	pass: false,
	entries: [
		{
			id: "1.1.0:deadbeef",
			version: "1.1.0",
			section: "Breaking Changes",
			text: "Extension API changed; ask @maintainer in #123. -->",
			problem: "no decision in changelog-policy.json",
		},
	],
}
const hooks: HooksGateResult = {
	from: "1.0.0",
	to: "1.1.0",
	pass: false,
	problems: [],
	hooks: [
		{
			pkg: "@earendil-works/pi-tui",
			className: "Container",
			member: "render",
			files: ["src/render.ts"],
			status: "changed",
			problem: "no decision in hooks-policy.json",
		},
	],
}
const bump: BumpResult = {
	baseline: "1.0.0",
	target: "1.1.0",
	packageJson: {},
	clean: false,
	patches: [
		{
			pkg: "@earendil-works/pi-tui",
			from: "1.0.0",
			to: "1.1.0",
			written: null,
			workDir: "temporary",
			conflicts: 1,
			files: [{ file: "dist/a.js", hunks: 1, result: "conflict", rejectedHunks: 1 }],
		},
	],
}

function dependencies(overrides: Partial<ReportDependencies> = {}): ReportDependencies {
	return {
		settle: (_repoRoot, explicitTarget) => ({
			baseline: "1.0.0",
			target: explicitTarget ?? "1.1.0",
			chain: explicitTarget === "1.0.0" ? [] : ["1.1.0"],
			behind: { versions: 1, days: 3, lines: 1, latest: "1.1.0" },
		}),
		surface: () => surface,
		changelog: () => changelog,
		hooks: () => hooks,
		dryRun: () => bump,
		...overrides,
	}
}

function reportDir() {
	const dir = mkdtempSync(join(tmpdir(), "pi-upgrade-report-run-"))
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
	return dir
}

async function renderedChangelogHtml(text: string): Promise<string> {
	const report = runReport(
		{ repoRoot: "/repo", outDir: reportDir(), cacheDir: "/cache" },
		dependencies({
			changelog: () => ({
				...changelog,
				entries: [
					{
						id: "1.1.0:deadbeef",
						version: "1.1.0",
						section: "Breaking Changes",
						text,
						problem: "no decision in changelog-policy.json",
					},
				],
			}),
		}),
	)
	const issueBody = renderIssueBody(report.markdown, {
		target: report.target,
		contentHash: "fixture",
		closedByJob: false,
	})
	return await parse(issueBody)
}

async function renderedChangelogRow(text: string): Promise<string> {
	const html = await renderedChangelogHtml(text)
	const row = html.match(/<tr>[\s\S]*?<\/tr>/g)?.find((row) => row.includes("<td>1.1.0</td>"))
	expect(row).toBeDefined()
	return row ?? ""
}

describe("rendered upstream table cells", () => {
	it.each([
		["unescaped", "cell | injected | extra |"],
		["one backslash", String.raw`one \| injected | extra |`],
		["two backslashes", String.raw`two \\| injected | extra |`],
		["three backslashes", String.raw`three \\\| injected | extra |`],
	])("keeps pipes with %s inside the changelog cell", async (_name, text) => {
		const row = await renderedChangelogRow(text)

		expect(row.match(/<td>/g)).toHaveLength(3)
		expect(row).toContain("| injected | extra |")
		expect(row).not.toContain("&amp;#")
		expect(row).toContain("no decision in changelog-policy.json")
	})

	it.each([
		["relative issue", "[issue](/owner/repo/issues/123)", "[issue]"],
		["relative PR", "[PR](/owner/repo/pull/456)", "[PR]"],
		["protocol-relative issue", "[issue](//github.com/owner/repo/issues/123)", "[issue]"],
		["protocol-relative PR", "[PR](//github.com/owner/repo/pull/456)", "[PR]"],
		["absolute issue", "[issue](https://github.com/owner/repo/issues/123)", "[issue]"],
		["absolute PR", "[PR](https://github.com/owner/repo/pull/456)", "[PR]"],
		["bare absolute issue", "https://github.com/owner/repo/issues/123", "https://github.com/owner/repo/issues"],
		["www issue", "www.github.com/owner/repo/issues/123", "www.github.com/owner/repo/issues"],
		["www PR", "www.github.com/owner/repo/pull/456", "www.github.com/owner/repo/pull"],
		["HTML issue anchor", '<a href="/owner/repo/issues/123">issue</a>', "&lt;a href="],
		["HTML PR anchor", '<a href="//github.com/owner/repo/pull/456">PR</a>', "&lt;a href="],
	])("renders a %s as text rather than a link", async (_name, text, visible) => {
		const row = await renderedChangelogRow(text)

		expect(row).not.toMatch(/<a[\s>]/)
		expect(row).toContain(visible)
		expect(row).not.toContain("&amp;#")
		expect(row).toContain("no decision in changelog-policy.json")
	})

	it.each([
		"&#x40;maintainer",
		"&#x40;org/team-name",
		"&#X40;org/team-name",
		"&#x23;123",
		"https&#x3a;//github.com/owner/repo/issues/123",
		"https&#X3A;//github.com/owner/repo/pull/456",
	])("does not decode upstream character references into GitHub syntax: %s", async (text) => {
		const row = await renderedChangelogRow(text)

		expect(row).toContain(text.replaceAll("&", "&amp;"))
		expect(row).not.toMatch(/<a[\s>]/)
	})

	it("keeps bare CR, CRLF, and LF inside one table row in the published body", async () => {
		const html = await renderedChangelogHtml("alpha\r| injected | extra |\r\nomega\nlast")
		const rows = html
			.match(/<tr>[\s\S]*?<\/tr>/g)
			?.filter((row) => row.includes("alpha") || row.includes("omega") || row.includes("no decision in changelog"))

		expect(rows).toHaveLength(1)
		expect(rows?.[0]).toContain("alpha | injected | extra | omega last")
		expect(rows?.[0]?.match(/<td>/g)).toHaveLength(3)
	})
})

describe("runReport", () => {
	it("writes deterministic gate and patch results as a readiness report", () => {
		const outDir = reportDir()
		const report = runReport(
			{ repoRoot: "/repo", outDir, cacheDir: "/cache", now: new Date("2026-12-02T00:00:00Z") },
			dependencies(),
		)

		expect(report).toMatchObject({ baseline: "1.0.0", target: "1.1.0", publishable: true, bump })
		expect(report.markdown).toContain("1.0.0 → 1.1.0")
		expect(report.markdown).toContain("### Surface gate")
		expect(report.markdown).toContain("setting:feature")
		expect(report.markdown).toContain("Extension API changed")
		expect(report.markdown).toContain("Container.render")
		expect(report.markdown).toContain("dist/a.js")
		expect(report.markdown).toContain("conflict")
		expect(report.markdown).toContain(
			'PI_UPGRADE_TARGET=1.1.0 kimchi -p "/workflow run scripts/pi-upgrade/pi-upgrade.workflow.ts"',
		)
		expect(readFileSync(join(outDir, "report.md"), "utf8")).toBe(`${report.markdown}\n`)
		expect(JSON.parse(readFileSync(join(outDir, "report.json"), "utf8"))).toMatchObject({
			baseline: "1.0.0",
			target: "1.1.0",
			gates: { surface, changelog, hooks },
			bump,
		})
	})

	it("reports the pinned target without running an already-pinned bump and disables publishing", () => {
		let dryRuns = 0
		const report = runReport(
			{ repoRoot: "/repo", outDir: reportDir(), cacheDir: "/cache", target: "1.0.0" },
			dependencies({
				dryRun: () => {
					dryRuns++
					return bump
				},
			}),
		)

		expect(dryRuns).toBe(0)
		expect(report.bump).toBeUndefined()
		expect(report.publishable).toBe(false)
		expect(report.markdown).toContain("Already pinned; no patch dry-run is needed")
	})

	it("does not run gates while no release has settled", () => {
		let gateRuns = 0
		const report = runReport(
			{ repoRoot: "/repo", outDir: reportDir(), cacheDir: "/cache" },
			dependencies({
				settle: () => ({
					baseline: "1.0.0",
					target: null,
					chain: [],
					behind: { versions: 1, days: 3, lines: 1, latest: "1.1.0" },
				}),
				surface: () => {
					gateRuns++
					return surface
				},
			}),
		)

		expect(gateRuns).toBe(0)
		expect(report.gates).toBeUndefined()
		expect(report.markdown).toContain("No settled Pi release is ready")
	})
})

describe("runReport failures", () => {
	it("fails the report when the hook scanner reports a problem", () => {
		expect(() =>
			runReport(
				{ repoRoot: "/repo", outDir: reportDir(), cacheDir: "/cache" },
				dependencies({ hooks: () => ({ ...hooks, problems: ["cannot follow Container.prototype"] }) }),
			),
		).toThrow("cannot follow Container.prototype")
	})

	it("propagates a crashed gate instead of rendering it as undecided content", () => {
		expect(() =>
			runReport(
				{ repoRoot: "/repo", outDir: reportDir(), cacheDir: "/cache" },
				dependencies({
					surface: () => {
						throw new Error("bad settings schema")
					},
				}),
			),
		).toThrow("bad settings schema")
	})

	it("propagates an npm settlement failure", () => {
		expect(() =>
			runReport(
				{ repoRoot: "/repo", outDir: reportDir(), cacheDir: "/cache" },
				dependencies({
					settle: () => {
						throw new Error("npm registry unreachable")
					},
				}),
			),
		).toThrow("npm registry unreachable")
	})

	it("removes stale publish artifacts when report generation fails", () => {
		const outDir = reportDir()
		writeFileSync(join(outDir, "report.json"), "stale json")
		writeFileSync(join(outDir, "report.md"), "stale markdown")

		expect(() =>
			runReport(
				{ repoRoot: "/repo", outDir, cacheDir: "/cache" },
				dependencies({
					settle: () => {
						throw new Error("npm registry unreachable")
					},
				}),
			),
		).toThrow("npm registry unreachable")
		expect(existsSync(join(outDir, "report.json"))).toBe(false)
		expect(existsSync(join(outDir, "report.md"))).toBe(false)
	})
})

describe("dryRunBump", () => {
	it("runs the real patch rebase against a temporary copy and leaves the checkout byte-identical", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-upgrade-report-dry-run-"))
		onTestFinished(() => rmSync(root, { recursive: true, force: true }))
		const repo = join(root, "repo")
		const cache = join(root, "cache")
		const name = "@earendil-works/pi-coding-agent"
		write(join(repo, "package.json"), JSON.stringify({ dependencies: { [name]: "1.0.0" } }))
		write(
			join(repo, "pnpm-workspace.yaml"),
			`patchedDependencies:\n  "${name}@1.0.0": patches/${patchFileName(name, "1.0.0")}\n`,
		)
		write(
			join(repo, "patches", patchFileName(name, "1.0.0")),
			"diff --git a/dist/a.js b/dist/a.js\n--- a/dist/a.js\n+++ b/dist/a.js\n@@ -1 +1 @@\n-old\n+patched\n",
		)
		write(
			join(cache, `${name.replace("/", "__")}@1.1.0`, "package", "package.json"),
			JSON.stringify({ name, version: "1.1.0" }),
		)
		write(join(cache, `${name.replace("/", "__")}@1.1.0`, "package", "dist", "a.js"), "upstream\n")
		const before = snapshot(repo)

		const result = dryRunBump({ repoRoot: repo, target: "1.1.0", cacheDir: cache })

		expect(result.clean).toBe(false)
		expect(result.patches[0]?.files).toEqual([{ file: "dist/a.js", hunks: 1, result: "conflict", rejectedHunks: 1 }])
		expect(snapshot(repo)).toEqual(before)
		expect(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).dependencies[name]).toBe("1.0.0")
		expect(existsSync(join(repo, "patches", patchFileName(name, "1.1.0")))).toBe(false)
	})
})
