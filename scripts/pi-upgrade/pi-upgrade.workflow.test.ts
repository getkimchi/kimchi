/**
 * Workflow-level tests for scripts/pi-upgrade/pi-upgrade.workflow.ts: the flow, the approval
 * boundary, and the failure paths — driven through the package's testing support with scripted
 * agent replies and step overrides. No network, no real commands: every step that spawns a
 * command (settle, gates, regate, regate-2, bump, rework-recheck, verify, live, lock, evidence) is
 * stubbed; the new logic (draft batching, draft validation, decisions.json merging, approval by
 * file, applying to policy files, leftover counting, the rework-round routing) runs for real against
 * temp directories. Focused helper tests sit beside them.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	type AgentScripts,
	createTestRun,
	raw,
	reply,
	type StepOverrides,
	withSideEffect,
} from "@kimchi-dev/kimchi-workflows/testing"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import workflow from "./pi-upgrade.workflow.ts"
import {
	baselineWarning,
	type DecisionsFile,
	decisionsPath,
	type GatesSnapshot,
	itemsNeedingDraft,
	recordDrafts,
	type Undecided,
} from "./workflow-helpers.ts"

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

const SURFACE_ITEM: Undecided = { gate: "surface", key: "slashCommand:/new", summary: "added slashCommand:/new" }
const CHANGELOG_ITEM: Undecided = {
	gate: "changelog",
	key: "1.7.0:abcd1234",
	summary: "[1.7.0/Changed] dialogs are now a stack",
}
const HOOKS_ITEM: Undecided = { gate: "hooks", key: "Container.render", summary: "changed Container.render (src/x.ts)" }

/** The three gate results, per gate decided or not, in the shape the `gates` step's schema demands. */
function gateResults(opts: { decided?: boolean; surface?: boolean; changelog?: boolean; hooks?: boolean }) {
	const decided = (flag?: boolean) => flag ?? opts.decided === true
	const surface = decided(opts.surface)
	const changelog = decided(opts.changelog)
	const hooks = decided(opts.hooks)
	const undecided = [
		...(surface ? [] : [SURFACE_ITEM]),
		...(changelog ? [] : [CHANGELOG_ITEM]),
		...(hooks ? [] : [HOOKS_ITEM]),
	]
	return {
		pass: undecided.length === 0,
		undecided,
		scanProblems: [] as string[],
		surface: {
			from: FROM,
			to: TARGET,
			changes: [
				{
					category: "slashCommand" as const,
					id: "/new",
					kind: "added" as const,
					...(surface ? {} : { problem: "no decision in surface-policy.json" }),
				},
			],
			pass: surface,
		},
		changelog: {
			from: FROM,
			to: TARGET,
			entries: [
				{
					id: "1.7.0:abcd1234",
					version: "1.7.0",
					section: "Changed",
					text: "dialogs are now a stack",
					...(changelog ? {} : { problem: "no decision in changelog-policy.json" }),
				},
			],
			pass: changelog,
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
					status: "changed" as const,
					...(hooks ? {} : { problem: "no decision in hooks-policy.json" }),
				},
			],
			problems: [] as string[],
			pass: hooks,
		},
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
			reason: "hooks.json: Container.render changed; kimchi patches it in src/x.ts (redrafted with an existing test).",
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
		"rework-recheck": () => ({ clean: true, unresolved: [], typecheckOk: true, typecheckTail: "" }),
		"regate-2": () => gateResults({ decided: true }),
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
		// The drafting agent ran once, on the pinned self-hosted model; a clean bump needs no rework.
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
				// After applying the two approved drafts, only the hooks item is still undecided.
				() => (++regateCalls === 1 ? gateResults({ surface: true, changelog: true }) : gateResults({ decided: true })),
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

		// Round 2: regate still sees the hooks item undecided → only it is redrafted → approve-2 blocks.
		expect(run2.status).toBe("crashed")
		expect(run2.path ?? "").toMatch(/approve-2$/)
		// Only the hooks item went to the agent: the valid surface/changelog drafts were not remade.
		expect(run2.agent("draft-2").messages).toHaveLength(1)
		const round2 = readDecisionsFile(repo)
		expect(round2.drafts).toHaveLength(1)
		expect(round2.drafts[0]).toMatchObject({ gate: "hooks", key: "Container.render", valid: true })

		approveAll(repo)
		const run3 = await run2.resume()
		// close-decisions restarted wholesale: apply-drafts wrote the round-2 approval, regate passed.
		expect(run3.status).toBe("completed")
		expect(read(join(repo.policyDir, "hooks-policy.json"))).toContain("Container.render")
	})

	it("keeps valid unapproved drafts for later passes instead of redrafting them", async () => {
		let regateCalls = 0
		const run1 = await createTestRun(workflow, {
			steps: commandStubs(
				repo,
				() => gateResults({ decided: false }),
				// The person approved only the surface draft: changelog and hooks are still undecided;
				// after they are approved in the next pass, everything is decided.
				() => (++regateCalls === 1 ? gateResults({ surface: true }) : gateResults({ decided: true })),
			),
			agents: { "draft-1": [reply(validDrafts())] } satisfies AgentScripts,
		})
		expect(run1.status).toBe("crashed")

		// Approve only the surface draft; changelog and hooks stay valid-but-unapproved.
		const file = readDecisionsFile(repo)
		file.drafts[0].approved = true
		writeFileSync(decisionsPath(repo.outDir), `${JSON.stringify(file, null, "\t")}\n`)
		const run2 = await run1.resume()

		// Round 2 blocks again — and nothing was redrafted: both leftover drafts are still valid,
		// so the agent was not even called, and the person reads the same drafts as before.
		expect(run2.status).toBe("crashed")
		expect(run2.path ?? "").toMatch(/approve-2$/)
		expect(run2.agent("draft-2").messages).toHaveLength(0)
		const kept = readDecisionsFile(repo).drafts
		expect(kept).toHaveLength(2)
		expect(kept.map((d) => d.key)).toEqual(["1.7.0:abcd1234", "Container.render"])
		expect(kept.every((d) => !d.approved && d.valid)).toBe(true)
		expect(kept[0]).toMatchObject({ reason: validDrafts().drafts[1].reason })
		expect(kept[1]).toMatchObject({ reason: validDrafts().drafts[2].reason })

		approveAll(repo)
		const run3 = await run2.resume()
		expect(run3.status).toBe("completed")
		for (const name of ["surface-policy.json", "changelog-policy.json", "hooks-policy.json"])
			expect(read(join(repo.policyDir, name))).not.toBe("{}\n")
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
		const rejPath = addLeftover(repo, "pi-tui/render.ts.rej")
		let checkCalls = 0
		const run = await createTestRun(workflow, {
			steps: {
				...commandStubs(repo, () => gateResults({ decided: true })),
				bump: () => ({ clean: false, conflicts: 2 }),
				"rework-recheck": () =>
					++checkCalls === 1
						? { clean: false, unresolved: ["pi-tui/render.ts.rej"], typecheckOk: true, typecheckTail: "" }
						: { clean: true, unresolved: [], typecheckOk: true, typecheckTail: "" },
			},
			// The side effect is the agent's product: the leftover is resolved.
			agents: { rework: [withSideEffect(raw("ported the hunks"), () => rmSync(rejPath))] } satisfies AgentScripts,
		})
		expect(run.status).toBe("completed")
		expect(run.agent("rework").messages).toHaveLength(1)
		expect(stepRuns(run.events, "evidence")).toBe(1)
	})

	it("recovers from a failing typecheck after a clean bump, tail in the next round's prompt", async () => {
		const tail = "src/foo.ts(42,1): error TS2345: cannot find name 'Widget'"
		let checkCalls = 0
		const run = await createTestRun(workflow, {
			steps: {
				...commandStubs(repo, () => gateResults({ decided: true })),
				"rework-recheck": () =>
					++checkCalls === 1
						? { clean: false, unresolved: [], typecheckOk: false, typecheckTail: tail }
						: { clean: true, unresolved: [], typecheckOk: true, typecheckTail: "" },
			},
			agents: { rework: [raw("fixed the kimchi code")] } satisfies AgentScripts,
		})
		expect(run.status).toBe("completed")
		// Round 1 skipped the agent (clean bump, no .rej, no tail); round 2 ran it with the tail.
		expect(run.agent("rework").messages).toHaveLength(1)
		expect(run.agent("rework").messages[0]).toContain("error TS2345")
		expect(stepRuns(run.events, "evidence")).toBe(1)
	})

	it("skips a bump that already ran for this target (bump.json), instead of re-running it", async () => {
		writeFileSync(
			join(repo.outDir, "bump.json"),
			`${JSON.stringify({ target: TARGET, patches: [{ conflicts: 2 }] }, null, 2)}\n`,
		)
		const { bump: _stubbedBump, ...stubs } = commandStubs(repo, () => gateResults({ decided: true }))
		const run = await createTestRun(workflow, {
			// No `bump` stub: the real step must see the marker and skip the command (spawning it
			// against the temp repo would fail the run, so this test is red by construction without the skip).
			steps: stubs,
		})
		expect(run.status).toBe("completed")
		expect(run.stepOutput("bump")).toEqual({ clean: false, conflicts: 2 })
	})

	it("routes .missing.patch leftovers to the rework agent, not just .rej", async () => {
		addLeftover(repo, "pi-tui/render.ts.missing.patch")
		const run = await createTestRun(workflow, {
			steps: {
				...commandStubs(repo, () => gateResults({ decided: true })),
				bump: () => ({ clean: false, conflicts: 1 }),
				"rework-recheck": () => ({ clean: true, unresolved: [], typecheckOk: true, typecheckTail: "" }),
			},
			agents: { rework: [raw("moved the change to its new place")] } satisfies AgentScripts,
		})
		expect(run.status).toBe("completed")
		expect(run.agent("rework").messages).toHaveLength(1)
		expect(run.agent("rework").messages[0]).toContain("render.ts.missing.patch")
	})

	it("fails the run when the rework loop runs out of iterations", async () => {
		addLeftover(repo, "pi-tui/render.ts.rej")
		const run = await createTestRun(workflow, {
			steps: {
				...commandStubs(repo, () => gateResults({ decided: true })),
				bump: () => ({ clean: false, conflicts: 3 }),
				"rework-recheck": () => ({
					clean: false,
					unresolved: ["pi-tui/render.ts.rej"],
					typecheckOk: true,
					typecheckTail: "",
				}),
			},
			agents: { rework: [raw("1"), raw("2"), raw("3")] } satisfies AgentScripts,
		})
		expect(run.status).toBe("crashed")
		expect(run.error ?? "").toMatch(/rework-loop.*exceeded its max of 3/i)
		// It never continues past a failing check: nothing after the loop ran.
		expect(stepRuns(run.events, "verify")).toBe(0)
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

/** An unresolved leftover (.rej or .missing.patch) where the workflow counts them. */
function addLeftover(repo: { outDir: string }, rel: string): string {
	const path = join(repo.outDir, "rebase", rel)
	mkdirSync(join(path, ".."), { recursive: true })
	writeFileSync(path, "--- a/render.ts\n+++ b/render.ts\n")
	return path
}

function read(path: string): string {
	return readFileSync(path, "utf8")
}

function readDecisionsFile(r: { outDir: string }): DecisionsFile {
	return JSON.parse(read(decisionsPath(r.outDir))) as DecisionsFile
}

describe("workflow helpers", () => {
	const gates = () => gateResults({ decided: false }) as unknown as GatesSnapshot

	it("keeps a valid existing draft verbatim and remakes only invalid or missing ones", () => {
		const existing: DecisionsFile = {
			target: TARGET,
			generatedAt: "2026-01-01T00:00:00.000Z",
			drafts: [
				{
					gate: "surface",
					key: "slashCommand:/new",
					decision: "ignore",
					reason: "original surface reason",
					since: TARGET,
					summary: SURFACE_ITEM.summary,
					valid: true,
					approved: false,
				},
				{
					gate: "hooks",
					key: "Container.render",
					decision: "affects",
					reason: "original invalid hooks reason",
					since: TARGET,
					summary: HOOKS_ITEM.summary,
					valid: false,
					problem: "provenBy src/missing.test.ts does not exist",
					approved: false,
				},
			],
		}
		const merged = recordDrafts(
			existing,
			[validHooksDraft().drafts[0]],
			[SURFACE_ITEM, CHANGELOG_ITEM, HOOKS_ITEM],
			gates(),
			TARGET,
			repo.repoRoot,
		)
		// The valid surface draft is untouched — the person was reading it.
		expect(merged.drafts.find((d) => d.key === "slashCommand:/new")).toEqual(existing.drafts[0])
		// The invalid hooks draft is replaced; the missing changelog item has no draft yet.
		expect(merged.drafts.find((d) => d.key === "Container.render")).toMatchObject({
			valid: true,
			approved: false,
		})
		expect(merged.drafts.some((d) => d.key === "1.7.0:abcd1234")).toBe(false)
	})

	it("needs a draft only for items without a valid one", () => {
		const existing: DecisionsFile = {
			target: TARGET,
			generatedAt: "2026-01-01T00:00:00.000Z",
			drafts: [
				{
					gate: "surface",
					key: "slashCommand:/new",
					decision: "ignore",
					reason: "r",
					since: TARGET,
					summary: "",
					valid: true,
					approved: false,
				},
			],
		}
		expect(itemsNeedingDraft([SURFACE_ITEM, CHANGELOG_ITEM], existing, TARGET)).toEqual([CHANGELOG_ITEM])
		expect(itemsNeedingDraft([SURFACE_ITEM, CHANGELOG_ITEM], undefined, TARGET)).toEqual([SURFACE_ITEM, CHANGELOG_ITEM])
	})

	it("warns when the run dir has no baseline results, and stays quiet when it does", () => {
		expect(baselineWarning(repo.outDir)).toMatch(/verify-baseline.*\.json/)
		writeFileSync(join(repo.outDir, "verify-baseline.json"), "{}\n")
		expect(baselineWarning(repo.outDir)).toBeUndefined()
	})
})
