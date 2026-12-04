/**
 * Command-wiring integration tests: the real gate/verify/live step bodies run, and only their
 * process-spawning boundary is faked. No Pi upgrade or network access runs; local Git setup still executes.
 */
import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTestRun, reply, type StepOverrides } from "@kimchi-dev/kimchi-workflows/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import workflow from "./pi-upgrade.workflow.ts"

const TARGET = "1.7.0"
const FROM = "1.6.0"
const UPGRADE = "scripts/pi-upgrade/upgrade.ts"
const LIVE = "scripts/pi-upgrade/live/cli.ts"

type FakeResult = { status: number; stdout?: string; stderr?: string }
type CommandCall = { args: readonly string[]; cwd: SpawnSyncOptionsWithStringEncoding["cwd"] }
type CommandHandler = (
	cmd: string,
	args: readonly string[],
	options: SpawnSyncOptionsWithStringEncoding,
) => FakeResult | undefined

const commandMock = vi.hoisted(() => ({ handler: undefined as CommandHandler | undefined }))

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>()
	return {
		...actual,
		spawnSync: vi.fn((cmd: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => {
			const fake = commandMock.handler?.(cmd, args, options)
			if (!fake) return actual.spawnSync(cmd, args, options)
			const stdout = fake.stdout ?? ""
			const stderr = fake.stderr ?? ""
			return { pid: 123, output: [stdout, stderr], stdout, stderr, status: fake.status, signal: null }
		}),
	}
})

function tempRepo() {
	const base = mkdtempSync(join(tmpdir(), "pi-upgrade-command-wiring-"))
	const repoRoot = join(base, "repo")
	const outDir = join(base, "out")
	const policyDir = join(base, "policy")
	for (const dir of [repoRoot, outDir, policyDir, join(outDir, "live")]) mkdirSync(dir, { recursive: true })
	mkdirSync(join(repoRoot, "src"))
	writeFileSync(join(repoRoot, "src", "foo.test.ts"), "export {}\n")
	execFileSync("git", ["init", "-q"], { cwd: repoRoot })
	execFileSync("git", ["add", "src/foo.test.ts"], { cwd: repoRoot })
	execFileSync(
		"git",
		["-c", "user.name=workflow-test", "-c", "user.email=workflow-test@localhost", "commit", "-qm", "fixture"],
		{ cwd: repoRoot },
	)
	for (const name of ["surface-policy.json", "changelog-policy.json", "hooks-policy.json"])
		writeFileSync(join(policyDir, name), "{}\n")
	return { base, repoRoot, outDir, policyDir }
}

type Repo = ReturnType<typeof tempRepo>
type RealCommandStep = "gates" | "verify" | "live"

/** Representative gate files in the shape upgrade.ts writes, plus their parsed workflow shape. */
function gateResults(opts: { undecided?: boolean } = {}) {
	const pass = !opts.undecided
	return {
		pass,
		undecided: pass
			? []
			: [
					{
						gate: "surface",
						key: "slashCommand:/new",
						summary: "added slashCommand:/new (now: register /new)",
					},
					{
						gate: "changelog",
						key: "1.7.0:abcd1234",
						summary: "[1.7.0/Changed] dialogs are now a stack",
					},
					{ gate: "hooks", key: "Container.render", summary: "changed Container.render (src/x.ts)" },
				],
		scanProblems: [] as string[],
		surface: {
			from: FROM,
			to: TARGET,
			changes: [
				{
					category: "slashCommand" as const,
					id: "/new",
					kind: "added" as const,
					after: "register /new",
					...(pass ? {} : { problem: "no decision in surface-policy.json" }),
				},
			],
			pass,
		},
		changelog: {
			from: FROM,
			to: TARGET,
			entries: [
				{
					id: "1.7.0:abcd1234",
					version: TARGET,
					section: "Changed",
					text: "dialogs are now a stack",
					...(pass ? {} : { problem: "no decision in changelog-policy.json" }),
				},
			],
			pass,
		},
		hooks: {
			from: FROM,
			to: TARGET,
			hooks: [
				{
					pkg: "@earendil-works/pi-tui",
					className: "Container",
					member: "render",
					files: ["src/x.ts"],
					status: pass ? ("identical" as const) : ("changed" as const),
					...(pass ? {} : { problem: "no decision in hooks-policy.json" }),
				},
			],
			problems: [] as string[],
			pass,
		},
	}
}

/** Stub orchestration around the real command steps named in `real`. */
function stepStubs(repo: Repo, real: readonly RealCommandStep[] = []): StepOverrides {
	return {
		settle: () => ({
			target: TARGET,
			from: FROM,
			outDir: repo.outDir,
			repoRoot: repo.repoRoot,
			policyDir: repo.policyDir,
			baselineRepo: join(repo.base, "baseline"),
		}),
		...(real.includes("gates") ? {} : { gates: () => gateResults() }),
		regate: () => gateResults(),
		"regate-2": () => gateResults(),
		bump: () => ({ clean: true, conflicts: 0 }),
		"rework-recheck": () => ({ clean: true, unresolved: [], typecheckOk: true, typecheckTail: "" }),
		...(real.includes("verify") ? {} : { verify: () => ({ done: true }) }),
		...(real.includes("live") ? {} : { live: () => ({ done: true }) }),
		lock: () => ({ done: true }),
		evidence: () => ({ done: true }),
	}
}

let repo: Repo
beforeEach(() => {
	repo = tempRepo()
	commandMock.handler = undefined
})
afterEach(() => {
	commandMock.handler = undefined
	rmSync(repo.base, { recursive: true, force: true })
})

describe("pi-upgrade workflow command wiring", () => {
	it("runs the real gate steps and parses their JSON results", async () => {
		const results = gateResults()
		const commands: CommandCall[] = []
		commandMock.handler = (cmd, args, options) => {
			if (cmd === "git") return undefined
			commands.push({ args, cwd: options.cwd })
			const gate = args[1]
			if (cmd !== process.execPath || args[0] !== UPGRADE || !["surface", "changelog", "hooks"].includes(gate ?? ""))
				throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`)
			writeFileSync(
				join(repo.outDir, `${gate}.json`),
				JSON.stringify(results[gate as "surface" | "changelog" | "hooks"]),
			)
			return { status: 0, stdout: `✓ ${gate}: no undecided changes\n` }
		}

		const run = await createTestRun(workflow, { steps: stepStubs(repo, ["gates"]) })

		expect(run.status).toBe("completed")
		expect(run.stepOutput("gates")).toEqual(results)
		expect(commands).toEqual([
			{ args: [UPGRADE, "surface", "--target", TARGET], cwd: repo.repoRoot },
			{ args: [UPGRADE, "changelog", "--target", TARGET], cwd: repo.repoRoot },
			{ args: [UPGRADE, "hooks", "--target", TARGET], cwd: repo.repoRoot },
		])
	})

	it("accepts gate exit 1 and normalizes undecided JSON before approval", async () => {
		const results = gateResults({ undecided: true })
		commandMock.handler = (cmd, args) => {
			if (cmd === "git") return undefined
			const gate = args[1] as "surface" | "changelog" | "hooks"
			writeFileSync(join(repo.outDir, `${gate}.json`), JSON.stringify(results[gate]))
			return { status: 1, stdout: `✗ ${gate}: undecided changes\n` }
		}

		const run = await createTestRun(workflow, {
			steps: stepStubs(repo, ["gates"]),
			agents: { "draft-1": [reply({ drafts: [] })] },
		})

		expect(run.status).toBe("crashed")
		expect(run.path ?? "").toMatch(/approve$/)
		expect(run.stepOutput("gates")).toEqual(results)
	})

	it("rejects an unknown hook comparison before drafting or approval", async () => {
		const results = gateResults()
		const problem = "Container is not a class in the pinned Pi packages"
		commandMock.handler = (cmd, args) => {
			if (cmd === "git") return undefined
			const gate = args[1] as "surface" | "changelog" | "hooks"
			const result =
				gate === "hooks"
					? {
							...results.hooks,
							pass: false,
							hooks: [{ ...results.hooks.hooks[0], status: "unknown", problem }],
						}
					: results[gate]
			writeFileSync(join(repo.outDir, `${gate}.json`), JSON.stringify(result))
			return { status: gate === "hooks" ? 1 : 0 }
		}

		const run = await createTestRun(workflow, {
			steps: stepStubs(repo, ["gates"]),
			agents: { "draft-1": [reply({ drafts: [] })] },
		})

		expect(run.status).toBe("crashed")
		expect(run.path ?? "").toMatch(/gates$/)
		expect(run.error ?? "").toContain("hooks scan problems")
		expect(run.error ?? "").toContain(`unknown Container.render: ${problem}`)
		expect(run.agent("draft-1").messages).toHaveLength(0)
		expect(existsSync(join(repo.outDir, "decisions.json"))).toBe(false)
	})

	it.each([
		0, 1,
	])("runs real verify and live steps with exact arguments and accepts fresh exit-%i reports", async (status) => {
		const verifyPath = join(repo.outDir, "verify-candidate.json")
		const livePath = join(repo.outDir, "live", "live.json")
		writeFileSync(verifyPath, "stale verify\n")
		writeFileSync(livePath, "stale live\n")
		const commands: CommandCall[] = []
		commandMock.handler = (cmd, args, options) => {
			if (cmd === "git") return undefined
			commands.push({ args, cwd: options.cwd })
			if (cmd !== process.execPath) throw new Error(`unexpected command: ${cmd}`)
			if (args[1] === "verify") {
				expect(existsSync(verifyPath)).toBe(false)
				writeFileSync(
					verifyPath,
					JSON.stringify({ label: "candidate", results: [{ suite: "unit", pass: status === 0 }] }),
				)
				return { status, stdout: "verify finished; report written\n" }
			}
			if (args[0] === LIVE) {
				expect(existsSync(livePath)).toBe(false)
				writeFileSync(livePath, JSON.stringify({ pass: status === 0, checks: [{ name: "ab", pass: status === 0 }] }))
				return { status, stdout: "live gate finished; report written\n" }
			}
			throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`)
		}

		const run = await createTestRun(workflow, { steps: stepStubs(repo, ["verify", "live"]) })

		expect(run.status).toBe("completed")
		expect(run.stepOutput("verify")).toEqual({ done: true })
		expect(run.stepOutput("live")).toEqual({ done: true })
		expect(commands).toEqual([
			{
				args: [
					UPGRADE,
					"verify",
					"--suites",
					"full",
					"--label",
					"candidate",
					"--target",
					TARGET,
					"--baseline-repo",
					join(repo.base, "baseline"),
				],
				cwd: repo.repoRoot,
			},
			{
				args: [LIVE, "all", "--release", "latest", "--candidate", "dist/bin/kimchi", "--out", `${repo.outDir}/live`],
				cwd: repo.repoRoot,
			},
		])
		expect(JSON.parse(readFileSync(verifyPath, "utf8"))).toMatchObject({
			label: "candidate",
			results: [{ suite: "unit", pass: status === 0 }],
		})
		expect(JSON.parse(readFileSync(livePath, "utf8"))).toMatchObject({ pass: status === 0 })
	})

	it("rejects an exception exit 2 from the real verify step", async () => {
		await expectExceptionExit("verify")
	})

	it("rejects an exception exit 2 from the real live step", async () => {
		await expectExceptionExit("live")
	})
})

async function expectExceptionExit(step: "verify" | "live"): Promise<void> {
	const resultPath =
		step === "verify" ? join(repo.outDir, "verify-candidate.json") : join(repo.outDir, "live", "live.json")
	writeFileSync(resultPath, "stale\n")
	commandMock.handler = (cmd) => {
		if (cmd === "git") return undefined
		return { status: 2, stdout: "command started\n", stderr: "uncaught exception: fixture\n" }
	}

	const run = await createTestRun(workflow, { steps: stepStubs(repo, [step]) })

	expect(run.status).toBe("crashed")
	expect(run.path ?? "").toMatch(new RegExp(`${step}$`))
	expect(run.error ?? "").toContain(`${step} failed with exit 2`)
	expect(run.error ?? "").toContain("uncaught exception: fixture")
	expect(existsSync(resultPath)).toBe(false)
}
