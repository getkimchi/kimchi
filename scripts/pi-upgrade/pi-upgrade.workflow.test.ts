/**
 * Workflow-level tests for scripts/pi-upgrade/pi-upgrade.workflow.ts: the flow, the approval
 * boundary, and the failure paths — driven through the package's testing support with scripted
 * agent replies and step overrides. No network, no real commands: every step that spawns a
 * command (settle, gates, regate, regate-2, bump, rework-check, regen, install, typecheck, verify,
 * live, lock, evidence) is stubbed; the new logic (draft batching, draft validation, decisions.json,
 * approval by file, applying to policy files) runs for real against temp directories.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type AgentScripts, createTestRun, raw, reply, type StepOverrides } from "@kimchi-dev/kimchi-workflows/testing"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import workflow from "./pi-upgrade.workflow.ts"
import { type DecisionsFile, decisionsPath } from "./workflow-helpers.ts"

const TARGET = "1.7.0"
const FROM = "1.6.0"

/** A scratch repo: policy files a person edits, an out dir for gate output and decisions.json. */
function tempRepo(): { repoRoot: string; outDir: string; policyDir: string } {
	const base = mkdtempSync(join(tmpdir(), "pi-upgrade-workflow-"))
	const repoRoot = join(base, "repo")
	mkdirSync(join(repoRoot, "src"), { recursive: true })
	writeFileSync(join(repoRoot, "src", "foo.test.ts"), "export {} // proves the patched member\n")
	const policyDir = join(base, "policy")
	mkdirSync(policyDir, { recursive: true })
	for (const name of ["surface-policy.json", "changelog-policy.json", "hooks-policy.json"])
		writeFileSync(join(policyDir, name), "{}\n")
	const outDir = join(base, "out")
	mkdirSync(outDir, { recursive: true })
	return { repoRoot, outDir, policyDir }
}

/** The three gate results, in the shape the `gates` step's output schema demands. */
function gateResults(opts: { decided?: boolean }) {
	const decided = opts.decided === true
	const surfaceChange = {
		category: "slashCommand" as const,
		id: "/new",
		kind: "added" as const,
		...(decided ? {} : { problem: "no decision in surface-policy.json" }),
	}
	const changelogEntry = {
		id: "1.7.0:abcd1234",
		version: "1.7.0",
		section: "Changed",
		text: "dialogs are now a stack",
		...(decided ? {} : { problem: "no decision in changelog-policy.json" }),
	}
	const patchedMember = {
		pkg: "@earendil-works/pi-tui",
		className: "Container",
		member: "render",
		files: ["src/x.ts"],
		status: "changed" as const,
		...(decided ? {} : { problem: "no decision in hooks-policy.json" }),
	}
	return {
		pass: decided,
		undecided: decided
			? []
			: [
					{ gate: "surface" as const, key: "slashCommand:/new", summary: "added slashCommand:/new" },
					{ gate: "changelog" as const, key: "1.7.0:abcd1234", summary: "[1.7.0/Changed] dialogs are now a stack" },
					{ gate: "hooks" as const, key: "Container.render", summary: "changed Container.render (src/x.ts)" },
				],
		scanProblems: [] as string[],
		surface: { from: FROM, to: TARGET, changes: [surfaceChange], pass: decided },
		changelog: { from: FROM, to: TARGET, entries: [changelogEntry], pass: decided },
		hooks: { from: FROM, to: TARGET, hooks: [patchedMember], problems: [] as string[], pass: decided },
	}
}

/** One valid draft per undecided item, in batch order. */
const validDrafts = () => ({
	drafts: [
		{
			gate: "surface" as const,
			key: "slashCommand:/new",
			decision: "ignore",
			reason: "surface.json: the command is registered only by the disabled built-in (grep src/ — no reference).",
			since: TARGET,
		},
		{
			gate: "changelog" as const,
			key: "1.7.0:abcd1234",
			decision: "no-impact",
			reason: "changelog 1.7.0/Changed: kimchi renders dialogs through its own modal chrome, not stacked.",
			since: TARGET,
		},
		{
			gate: "hooks" as const,
			key: "Container.render",
			decision: "affects",
			reason: "hooks.json: Container.render changed; kimchi patches it in src/x.ts.",
			since: TARGET,
			provenBy: "src/foo.test.ts",
		},
	],
})

const validHooksDraft = () => ({
	drafts: [
		{
			gate: "hooks" as const,
			key: "Container.render",
			decision: "affects",
			reason: "hooks.json: Container.render changed; kimchi patches it in src/x.ts.",
			since: TARGET,
			provenBy: "src/foo.test.ts",
		},
	],
})

/** Stubs for every step that spawns a real command; `regate` defaults to all-decided. */
function commandStubs(
	repo: { repoRoot: string; outDir: string; policyDir: string },
	gates: () => ReturnType<typeof gateResults>,
	regate: () => ReturnType<typeof gateResults> = () => gateResults({ decided: true }),
): StepOverrides {
	return {
		settle: () => ({
			target: TARGET,
			from: FROM,
			outDir: repo.outDir,
			repoRoot: repo.repoRoot,
			policyDir: repo.policyDir,
		}),
		gates: () => gates(),
		regate: () => regate(),
		bump: () => ({ clean: true, conflicts: 0 }),
		"rework-check": () => ({ clean: true, rejected: [], typecheckOk: true }),
		regen: () => ({ done: true }),
		install: () => ({ done: true }),
		typecheck: () => ({ done: true }),
		verify: () => ({ done: true }),
		live: () => ({ done: true }),
		lock: () => ({ done: true }),
		evidence: () => ({ done: true }),
	}
}

/** How many times a step started, matching its bare name at any node-path depth. */
function stepRuns(events: readonly { type: string; path?: string }[], name: string): number {
	return events.filter((e) => e.type === "step-started" && (e.path === name || (e.path ?? "").endsWith(`/${name}`)))
		.length
}

/** The person approves every valid draft in decisions.json. */
function approveAll(repo: { outDir: string }): void {
	const path = decisionsPath(repo.outDir)
	const file = JSON.parse(readFileSync(path, "utf8")) as DecisionsFile
	for (const d of file.drafts) if (d.valid) d.approved = true
	writeFileSync(path, `${JSON.stringify(file, null, "\t")}\n`)
}

let repo: ReturnType<typeof tempRepo>
beforeEach(() => {
	repo = tempRepo()
})
afterEach(() => {
	rmSync(dirname(repo.repoRoot), { recursive: true, force: true })
})
const dirname = (p: string): string => p.slice(0, p.lastIndexOf("/"))

describe("pi-upgrade workflow", () => {
	it("runs the happy path to evidence: draft, approve by file, apply, gates again, all commands", async () => {
		const run1 = await createTestRun(workflow, {
			steps: commandStubs(repo, () => gateResults({ decided: false })),
			agents: { "draft-1": [reply(validDrafts())] } satisfies AgentScripts,
		})

		// The run blocks at approve until the person accepts the drafts.
		expect(run1.status).toBe("crashed")
		expect(run1.path ?? "").toMatch(/approve$/)
		const file = readDecisionsFile(repo)
		expect(file.drafts).toHaveLength(3)
		expect(file.drafts.every((d) => !d.approved && d.valid)).toBe(true)

		approveAll(repo)
		const run2 = await run1.resume()

		expect(run2.status).toBe("completed")
		expect(run2.output).toEqual({ message: expect.stringContaining("Pi upgrade to 1.7.0 complete") })
		// Only approved drafts reach the policy files, in each file's own shape.
		expect(JSON.parse(read(join(repo.policyDir, "surface-policy.json")))).toEqual({
			"slashCommand:/new": {
				decision: "ignore",
				reason: expect.stringContaining("surface.json"),
				since: TARGET,
			},
		})
		expect(JSON.parse(read(join(repo.policyDir, "changelog-policy.json")))).toEqual({
			"1.7.0:abcd1234": { decision: "no-impact", reason: expect.any(String) },
		})
		expect(JSON.parse(read(join(repo.policyDir, "hooks-policy.json")))).toEqual({
			"Container.render": {
				decision: "affects",
				reason: expect.any(String),
				provenBy: "src/foo.test.ts",
				since: TARGET,
			},
		})
		// The drafting agent ran once, on the pinned self-hosted model; rework never ran.
		expect(run2.agent("draft-1").messages).toHaveLength(1)
		expect(run2.agent("draft-1").models[0]).toBe("kimchi-dev/glm-5.3")
		expect(run2.agent("rework").messages).toHaveLength(0)
	})

	it("ends with nothing to do when settle finds no target", async () => {
		const run = await createTestRun(workflow, {
			steps: {
				settle: () => ({ target: null, from: FROM, outDir: "", repoRoot: repo.repoRoot, policyDir: repo.policyDir }),
			},
		})
		expect(run.status).toBe("completed")
		expect(run.output).toEqual({ message: expect.stringContaining("nothing to do") })
		// Nothing downstream actually ran: the gates skipped themselves (no target) and every later
		// command step returned its skip shape — nothing was drafted, bumped, or verified.
		expect(run.stepOutput("gates")).toMatchObject({ pass: true, undecided: [] })
		expect(run.stepOutput("evidence")).toEqual({ done: true })
		expect(run.agent("draft-1").messages).toHaveLength(0)
	})

	it("uses PI_UPGRADE_TARGET as the target without settling", async () => {
		const previous = process.env.PI_UPGRADE_TARGET
		process.env.PI_UPGRADE_TARGET = "9.9.9"
		try {
			let settleInput: unknown
			const run = await createTestRun(workflow, {
				steps: {
					...commandStubs(repo, () => gateResults({ decided: true })),
					settle: ({ input }) => {
						settleInput = input
						return {
							target: (input as { target: string }).target,
							from: FROM,
							outDir: repo.outDir,
							repoRoot: repo.repoRoot,
							policyDir: repo.policyDir,
						}
					},
				},
			})
			expect(settleInput).toEqual({ source: "env", target: "9.9.9" })
			expect(run.stepOutput("settle")).toMatchObject({ target: "9.9.9" })
			expect(run.status).toBe("completed")
		} finally {
			if (previous === undefined) delete process.env.PI_UPGRADE_TARGET
			else process.env.PI_UPGRADE_TARGET = previous
		}
	})

	it("keeps a draft that fails the code check undecided, and redrafts it in a second round", async () => {
		// The hooks draft names a provenBy test that does not exist — the check must catch it.
		const badHooks = { ...validDrafts().drafts[2], provenBy: "src/missing.test.ts" }
		const withBad = { drafts: [validDrafts().drafts[0], validDrafts().drafts[1], badHooks] }
		let regateCalls = 0
		const run1 = await createTestRun(workflow, {
			steps: commandStubs(
				repo,
				() => gateResults({ decided: false }),
				// After applying the two approved drafts, the hooks item is still undecided.
				() => (++regateCalls === 1 ? gateResults({ decided: false }) : gateResults({ decided: true })),
			),
			agents: {
				"draft-1": [reply(withBad)],
				"draft-2": [reply(validHooksDraft())],
			} satisfies AgentScripts,
		})

		expect(run1.status).toBe("crashed")
		expect(readDecisionsFile(repo).drafts[2]).toMatchObject({
			key: "Container.render",
			valid: false,
			problem: expect.stringContaining("missing.test.ts"),
		})

		// The person approves the two valid drafts; the invalid one stays undecided.
		const file = readDecisionsFile(repo)
		file.drafts[0].approved = true
		file.drafts[1].approved = true
		writeFileSync(decisionsPath(repo.outDir), `${JSON.stringify(file, null, "\t")}\n`)
		const run2 = await run1.resume()

		// Round 2: regate still sees the hooks item undecided → redraft → approve-2 blocks again.
		expect(run2.status).toBe("crashed")
		expect(run2.path ?? "").toMatch(/approve-2$/)
		const round2 = readDecisionsFile(repo)
		expect(round2.drafts).toHaveLength(1)
		expect(round2.drafts[0]).toMatchObject({ gate: "hooks", key: "Container.render", valid: true })

		approveAll(repo)
		const run3 = await run2.resume()
		// close-decisions restarted wholesale: apply-drafts wrote the round-2 approval, regate passed.
		expect(run3.status).toBe("completed")
		expect(read(join(repo.policyDir, "hooks-policy.json"))).toContain("Container.render")
	})

	it("writes nothing to a policy file before approval", async () => {
		const run = await createTestRun(workflow, {
			steps: commandStubs(repo, () => gateResults({ decided: false })),
			agents: { "draft-1": [reply(validDrafts())] } satisfies AgentScripts,
		})

		// The run blocked at approve; drafts exist but no policy file has been touched.
		expect(run.status).toBe("crashed")
		expect(run.path ?? "").toMatch(/approve$/)
		expect(read(join(repo.policyDir, "surface-policy.json"))).toBe("{}\n")
		expect(read(join(repo.policyDir, "changelog-policy.json"))).toBe("{}\n")
		expect(read(join(repo.policyDir, "hooks-policy.json"))).toBe("{}\n")
		expect(existsSync(decisionsPath(repo.outDir))).toBe(true)
	})

	it("resumes a blocked run without repeating the gates or the drafting", async () => {
		const run1 = await createTestRun(workflow, {
			steps: commandStubs(repo, () => gateResults({ decided: false })),
			agents: { "draft-1": [reply(validDrafts())] } satisfies AgentScripts,
		})
		expect(run1.status).toBe("crashed")
		approveAll(repo)
		const run2 = await run1.resume()

		expect(run2.status).toBe("completed")
		// The resume continues at approve — not at settle, gates, or the drafting foreach.
		const resumedAt = run2.events.findIndex((e) => e.type === "run-resumed")
		const next = run2.events.slice(resumedAt + 1).find((e) => e.type === "step-started")
		expect(next && "path" in next ? next.path : "").toMatch(/approve$/)
		// The gates ran exactly once (the re-check is `regate`, a different step), and so did the drafting.
		expect(stepRuns(run2.events, "gates")).toBe(1)
		expect(stepRuns(run2.events, "settle")).toBe(1)
		expect(stepRuns(run2.events, "regate")).toBe(1)
		expect(run2.agent("draft-1").messages).toHaveLength(1)
	})

	it("recovers from bump conflicts through the rework loop", async () => {
		let checkCalls = 0
		const run = await createTestRun(workflow, {
			steps: {
				...commandStubs(repo, () => gateResults({ decided: true })),
				bump: () => ({ clean: false, conflicts: 2 }),
				"rework-check": () =>
					++checkCalls === 1
						? { clean: false, rejected: ["pi-tui/render.ts.rej"], typecheckOk: false }
						: { clean: true, rejected: [], typecheckOk: true },
			},
			agents: { rework: [raw("round 1: still conflicts"), raw("round 2: all hunks ported")] } satisfies AgentScripts,
		})
		expect(run.status).toBe("completed")
		expect(stepRuns(run.events, "rework")).toBe(2)
		expect(stepRuns(run.events, "evidence")).toBe(1)
	})

	it("fails the run when the rework loop runs out of iterations", async () => {
		const run = await createTestRun(workflow, {
			steps: {
				...commandStubs(repo, () => gateResults({ decided: true })),
				bump: () => ({ clean: false, conflicts: 3 }),
				"rework-check": () => ({ clean: false, rejected: ["pi-tui/render.ts.rej"], typecheckOk: false }),
			},
			agents: { rework: [raw("1"), raw("2"), raw("3")] } satisfies AgentScripts,
		})
		expect(run.status).toBe("crashed")
		expect(run.error ?? "").toMatch(/rework-loop.*exceeded its max of 3/i)
		// It never continues past a failing typecheck: nothing after the loop ran.
		expect(stepRuns(run.events, "regen")).toBe(0)
		expect(stepRuns(run.events, "evidence")).toBe(0)
	})

	it("fails the run when the evidence gate fails", async () => {
		const run = await createTestRun(workflow, {
			steps: {
				...commandStubs(repo, () => gateResults({ decided: true })),
				evidence: () => {
					throw new Error("evidence gate failed with exit 1")
				},
			},
		})
		expect(run.status).toBe("crashed")
		expect(run.path ?? "").toMatch(/evidence$/)
		expect(run.error ?? "").toContain("evidence gate failed")
	})
})

function read(path: string): string {
	return readFileSync(path, "utf8")
}

function readDecisionsFile(r: { outDir: string }): DecisionsFile {
	return JSON.parse(read(decisionsPath(r.outDir))) as DecisionsFile
}
