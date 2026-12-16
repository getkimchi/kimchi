import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
import { poll } from "@microsoft/tui-test/lib/utils/poll.js"
import { viewText, waitForText } from "./support/assertions.js"
import type { FakeResponseScript } from "./support/fake-openai-server.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import {
	createReviewInterruptionFixture,
	git,
	REVIEW_VALUE_FILE,
	type ReviewInterruptionFixture,
	reviewInterruptionResponseScript,
	reviewOrchestratorResponseScripts,
	reviewResponseScripts,
	reviewStaticExecutionProbe,
	reviewStaticExecutionResponse,
	seedReviewRepository,
} from "./support/review-fixture.js"

test.use(TUI_TEST_CONFIG)

for (const scenario of [
	{
		name: "complete zero-finding",
		partial: false,
		finalText: "No issues found",
		coverage: undefined,
	},
	{
		name: "partial with unfinished lens",
		partial: true,
		finalText: "✖ Review could not be completed · no findings",
		coverage: "1 of 1 reviewers failed",
	},
] as const) {
	test(`review command reports a ${scenario.name} run`, async ({ terminal }) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: `review-command-${scenario.partial ? "partial" : "complete"}`,
				gitInit: true,
				extraArgs: ["--yolo", "--no-approve", "--plan=false", "--enable-experimental-features"],
				seedHome: (_homeDir, workDir) => seedReviewRepository(workDir),
				responses: reviewResponseScripts({ partial: scenario.partial }),
			},
			async () => {
				terminal.submit("/review working-tree --lens spec --concurrency 1")
				await waitForText(terminal, "This project is not trusted. Run repository code in this exact change?", {
					full: true,
				})
				terminal.keyPress(Key.Enter)
				await waitForText(terminal, scenario.finalText, { full: true })
				if (scenario.coverage) {
					await waitForText(terminal, scenario.coverage, { full: true })
					await waitForText(terminal, "some areas may not have been checked.", { full: true })
				}
				expect(viewText(terminal)).not.toContain("Review complete:")
				expect(viewText(terminal)).not.toContain("Effective concurrency:")
			},
		)
	})
}

for (const dirty of [false, true] as const) {
	test(`bare review automatically selects an ahead ${dirty ? "dirty" : "clean"} branch without a picker`, async ({
		terminal,
	}) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: `review-command-bare-ahead-${dirty ? "dirty" : "clean"}`,
				gitInit: false,
				extraArgs: ["--yolo", "--no-approve", "--plan=false", "--enable-experimental-features"],
				seedHome: (_homeDir, workDir) => {
					seedReviewRepository(workDir)
					git(workDir, "checkout", "-b", "feature")
					git(workDir, "update-ref", "refs/heads/main", "HEAD^")
					if (dirty) {
						writeFileSync(
							join(workDir, REVIEW_VALUE_FILE),
							"export const value = 1\nexport const changed = true\nexport const uncommitted = true\n",
						)
					}
				},
				responses: reviewResponseScripts(),
			},
			async (fixture, trace) => {
				terminal.submit("/review --lens spec --concurrency 1")
				await waitForText(
					terminal,
					`Reviewing branch feature against main${dirty ? " (including uncommitted changes)" : ""}.`,
					{ full: true },
				)
				expect(viewText(terminal)).not.toContain("Review target")
				trace.step("automatic branch notice shown without a target picker")
				await waitForText(terminal, "This project is not trusted. Run repository code in this exact change?", {
					full: true,
				})
				terminal.keyPress(Key.Enter)
				await waitForText(terminal, "No issues found", { full: true })
				const [run] = readdirSync(join(fixture.workDir, ".kimchi", "review-output", "runs"))
				const state = JSON.parse(
					readFileSync(join(fixture.workDir, ".kimchi", "review-output", "runs", run, "state", "panel.json"), "utf8"),
				)
				expect(state.scope.refs.head).toBe("refs/heads/feature")
				expect(state.scope.refs.resolvedBase).toBe("refs/heads/main")
				expect(state.scope.dirty).toBe(dirty)
				expect(state.scope.includeWorkingTree).toBe(dirty)
				trace.step("pinned branch and base persisted")
			},
		)
	})
}

test("bare review keeps the picker when only generated review output exists", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "review-command-bare-generated-output-picker",
			gitInit: false,
			trustWorkDir: true,
			extraArgs: ["--enable-experimental-features"],
			seedHome: (_homeDir, workDir) => {
				seedReviewRepository(workDir)
				const output = join(workDir, ".kimchi", "review-output", "runs", "old", "state")
				mkdirSync(output, { recursive: true })
				writeFileSync(join(output, "panel.json"), "{}\n")
			},
			responses: [],
		},
		async (_fixture, trace) => {
			terminal.submit("/review")
			await waitForText(terminal, "Review target", { full: true })
			expect(viewText(terminal)).toContain("Branch (default)")
			expect(viewText(terminal)).toContain("Working tree")
			trace.step("generated output alone leaves the target picker open")
		},
	)
})

test("review command publishes final findings to the transcript", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "review-command-finding-transcript",
			gitInit: true,
			extraArgs: ["--yolo", "--no-approve", "--plan=false", "--enable-experimental-features"],
			seedHome: (_homeDir, workDir) => {
				seedReviewRepository(workDir)
				writeFileSync(join(workDir, REVIEW_VALUE_FILE), "export const value = 1\nexport const changed = false\n")
			},
			responses: reviewResponseScripts({ finding: true, critical: true }),
		},
		async (fixture) => {
			terminal.submit("/review working-tree --lens spec --concurrency 1")
			await waitForText(terminal, "This project is not trusted. Run repository code in this exact change?", {
				full: true,
			})
			terminal.keyPress(Key.Enter)
			await waitForText(terminal, "✔ Review done · 2 findings", { full: true })
			await waitForText(terminal, "P0 · Critical · 1", { full: true })
			await waitForText(terminal, "P1 · Blocking · 1", { full: true })
			await waitForText(terminal, "Additional exported flag bypasses authorization", { full: true })
			await waitForText(terminal, "New export changes behavior without a guard", { full: true })
			await waitForText(terminal, "security · value.ts:2", { full: true })
			await waitForText(terminal, "value.ts:2", { full: true })
			await waitForText(terminal, "critical authorization bypass because every caller now enables", { full: true })
			await waitForText(terminal, "Consumers of the changed export can observe unintended behavior on the main path.", {
				full: true,
			})
			const resultText = viewText(terminal)
			const headlineIndex = resultText.indexOf("✔ Review done")
			expect(headlineIndex).toBeGreaterThan(0)
			expect(resultText[headlineIndex - 1]).toBe(" ")
			expect(resultText).not.toContain("accepted candidate")
			expect(resultText).not.toContain("Priority counts:")
			expect(resultText).not.toContain("(widget truncated)")
			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "Fixture orchestration complete.", { full: true })
			const runsRoot = join(fixture.workDir, ".kimchi", "review-output", "runs")
			const [run] = readdirSync(runsRoot)
			const summary = JSON.parse(readFileSync(join(runsRoot, run ?? "", "summary", "final.json"), "utf8"))
			if (!summary.body.includes("Coverage: complete. All 1 selected reviewers submitted")) {
				throw new Error(`Missing complete reviewer coverage in the persisted summary body: ${summary.body}`)
			}
		},
	)
})

test("review context publishes a stated safety non-goal as a deferred finding", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "review-command-outside-stated-scope",
			gitInit: true,
			extraArgs: ["--yolo", "--no-approve", "--plan=false", "--enable-experimental-features"],
			seedHome: (_homeDir, workDir) => {
				seedReviewRepository(workDir)
				writeFileSync(join(workDir, REVIEW_VALUE_FILE), "export const value = 1\nexport const changed = false\n")
				writeFileSync(join(workDir, "intent.md"), "# Intent\n\nThe new export guard is deferred to the follow-up.\n")
			},
			responses: reviewResponseScripts({ finding: true, outsideScope: true }),
		},
		async (fixture) => {
			terminal.submit("/review working-tree --context intent.md --lens spec --concurrency 1")
			await waitForText(terminal, "This project is not trusted. Run repository code in this exact change?", {
				full: true,
			})
			terminal.keyPress(Key.Enter)
			await waitForText(terminal, "✔ Review done · 1 finding", { full: true })
			await waitForText(terminal, "Only deferred issues found (1 deferred)", { full: true })
			await waitForText(terminal, "P1 · Blocking · 1", { full: true })
			await waitForText(terminal, "New export changes behavior without a guard", { full: true })
			expect(viewText(terminal)).not.toContain("Outside stated scope")
			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "Deferred by the PR:", { full: true })
			expect(viewText(terminal)).not.toContain("Outside stated scope")
			const [run] = readdirSync(join(fixture.workDir, ".kimchi", "review-output", "runs"))
			const summary = JSON.parse(
				readFileSync(join(fixture.workDir, ".kimchi", "review-output", "runs", run, "summary", "final.json"), "utf8"),
			)
			expect(summary.coverage.final_finding_count).toBe(1)
			expect(summary.body).not.toContain("Outside stated scope:")
			expect(summary.body).toContain("Verdict: Only deferred issues found (1 deferred)")
		},
	)
})

test("declining change trust stays static without executing Bash", async ({ terminal }) => {
	let marker = ""
	let command = ""
	const responses: FakeResponseScript[] = [reviewStaticExecutionResponse(() => command), ...reviewResponseScripts()]
	await runKimchiSession(
		terminal,
		{
			artifactName: "review-command-trust-declined-static",
			gitInit: true,
			extraArgs: ["--yolo", "--no-approve", "--plan=false", "--enable-experimental-features"],
			seedHome: (homeDir, workDir) => {
				const probe = reviewStaticExecutionProbe(homeDir)
				marker = probe.marker
				command = probe.command
				seedReviewRepository(workDir)
			},
			responses,
		},
		async (fixture) => {
			terminal.submit("/review working-tree --lens spec")
			await waitForText(terminal, "This project is not trusted. Run repository code in this exact change?", {
				full: true,
			})
			// Move past both executing choices to "Review without running code".
			terminal.keyDown()
			terminal.keyDown()
			terminal.keyPress(Key.Enter)
			await waitForText(terminal, "✖ Review could not be completed · no findings", { full: true })
			await waitForText(terminal, "1 of 1 reviewers failed; some areas may not have been checked.", { full: true })
			expect(existsSync(marker)).toBe(false)
			const runsRoot = join(fixture.workDir, ".kimchi", "review-output", "runs")
			const [run] = readdirSync(runsRoot)
			const trust = JSON.parse(readFileSync(join(runsRoot, run ?? "", "state", "trust.json"), "utf8"))
			expect(trust.execution).toBe("static")
			expect(trust.basis).toBe("prompt-declined")
		},
	)
})

for (const cancellationKey of ["Escape", "Ctrl+C"] as const) {
	test(`review command ${cancellationKey} interruption terminates commands, finalizes partial coverage, and cleans resources`, async ({
		terminal,
	}) => {
		let interruption: ReviewInterruptionFixture | undefined
		let pid: number | undefined
		let grandchildPid: number | undefined
		const requiredInterruption = () => {
			if (!interruption) throw new Error("Interruption fixture was not initialized")
			return interruption
		}
		await runKimchiSession(
			terminal,
			{
				artifactName: `review-command-interrupt-${cancellationKey === "Escape" ? "escape" : "ctrl-c"}`,
				gitInit: true,
				extraArgs: ["--yolo", "--no-approve", "--plan=false", "--enable-experimental-features"],
				seedHome: (homeDir, workDir) => {
					interruption = createReviewInterruptionFixture(homeDir)
					seedReviewRepository(workDir)
				},
				responses: [
					reviewInterruptionResponseScript(() => requiredInterruption().toolArguments),
					...reviewOrchestratorResponseScripts(false),
				],
			},
			async (fixture, trace) => {
				try {
					terminal.submit("/review working-tree --lens spec")
					await waitForText(terminal, "This project is not trusted. Run repository code in this exact change?", {
						full: true,
					})
					terminal.keyPress(Key.Enter)
					await poll(() => existsSync(requiredInterruption().started), 100, 15_000).then((seen) =>
						expect(seen).toBe(true),
					)
					pid = Number(readFileSync(requiredInterruption().pidFile, "utf8"))
					grandchildPid = Number(readFileSync(requiredInterruption().grandchildPidFile, "utf8"))
					const widgetText = viewText(terminal)
					const reviewingIndex = widgetText.indexOf("Reviewing  ")
					const tipIndex = widgetText.indexOf("Tip:")
					expect(reviewingIndex).toBeGreaterThanOrEqual(0)
					expect(tipIndex === -1 || tipIndex > reviewingIndex).toBe(true)
					const phaseRow = widgetText.split("\n").find((line) => line.includes("2 Review"))
					const lensRow = widgetText.split("\n").find((line) => line.trimStart().startsWith("spec "))
					expect(phaseRow).toBeDefined()
					expect(lensRow).toBeDefined()
					expect(lensRow?.indexOf("running")).toBe(phaseRow?.indexOf("running"))
					trace.step("review progress visible without a preceding tip")
					if (cancellationKey === "Escape") terminal.keyPress(Key.Escape)
					else terminal.keyCtrlC()
					await waitForText(terminal, "✖ Review could not be completed · no findings", { timeoutMs: 20_000 })
					await waitForText(terminal, "Relevant-test outcome unknown:")
					await waitForText(terminal, "0 of")
					await waitForText(terminal, "1 reviewers finished; some areas may not have been checked.")
					await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_100))
					expect(existsSync(requiredInterruption().survived)).toBe(false)
					if (pid === undefined || grandchildPid === undefined) throw new Error("Missing reviewer command PID")
					expect(() => process.kill(pid, 0)).toThrow()
					expect(() => process.kill(grandchildPid, 0)).toThrow()
					expect(existsSync(join(fixture.workDir, ".kimchi", "review-output", "active-review.json"))).toBe(false)
					const runsRoot = join(fixture.workDir, ".kimchi", "review-output", "runs")
					const [run] = readdirSync(runsRoot)
					if (run === undefined) throw new Error("Missing cancellation run directory")
					const state = JSON.parse(readFileSync(join(runsRoot, run, "state", "panel.json"), "utf8"))
					expect(state.lenses[0].status).toBe("cancelled")
					expect(git(fixture.workDir, "for-each-ref", "--format=%(refname)", "refs/kimchi/review/snapshots/")).toBe("")
					expect(git(fixture.workDir, "worktree", "list", "--porcelain")).not.toContain("kimchi-review-worktrees")
				} finally {
					for (const processId of [pid, grandchildPid]) {
						if (processId) {
							try {
								process.kill(processId, "SIGKILL")
							} catch {}
						}
					}
				}
			},
		)
	})
}
