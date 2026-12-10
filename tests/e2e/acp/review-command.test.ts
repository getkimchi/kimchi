import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { FakeResponseScript } from "../tui/support/fake-openai-server.js"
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
} from "../tui/support/review-fixture.js"
import { type AcpFixture, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { commandNames, newSession, prompt, waitFor } from "./support/scenarios.js"

const ENABLED_REVIEW_ARGS = ["--yolo", "--no-approve", "--enable-experimental-features"]
const PROVIDER_URL = "https://github.com/owner/repository/pull/42"
const PROVIDER_REMOTE = "https://github.com/owner/repository.git"

function installReviewGitWrapper(homeDir: string, name: string, behavior: string): void {
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
	const bin = join(homeDir, name)
	mkdirSync(bin, { recursive: true })
	const wrapper = join(bin, "git")
	writeFileSync(wrapper, `#!/bin/sh\n${behavior}\nexec "${realGit}" "$@"\n`)
	chmodSync(wrapper, 0o755)
	process.env.PATH = `${bin}:${process.env.PATH ?? ""}`
}

function isolateReviewTemporaryDirectory(homeDir: string): string {
	const temporary = join(homeDir, "tmp")
	mkdirSync(temporary, { recursive: true })
	process.env.TMPDIR = temporary
	return join(temporary, "kimchi-review-worktrees")
}

function seedProviderCli(homeDir: string, workDir: string, crossRepository: boolean): void {
	const bin = join(homeDir, "provider-bin")
	mkdirSync(bin, { recursive: true })
	const headSha = git(workDir, "rev-parse", "HEAD")
	git(workDir, "update-ref", "refs/pull/42/head", headSha)
	git(workDir, "remote", "add", "origin", PROVIDER_REMOTE)
	git(workDir, "config", `url.file://${workDir}.insteadOf`, PROVIDER_REMOTE)
	git(workDir, "config", "protocol.file.allow", "always")
	writeFileSync(
		join(bin, "gh"),
		`#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({
			headRefName: "feature",
			headRefOid: headSha,
			baseRefName: "main",
			headRepository: {
				name: "repository",
				nameWithOwner: crossRepository ? "contributor/repository" : "owner/repository",
			},
			isCrossRepository: crossRepository,
			url: PROVIDER_URL,
			title: crossRepository ? "Fork PR from outside" : "Same repository PR",
		})}'\n`,
	)
	chmodSync(join(bin, "gh"), 0o755)
	process.env.PATH = `${bin}:${process.env.PATH ?? ""}`
}

describe("ACP review command", () => {
	let fixture: AcpFixture | undefined

	afterEach(async () => {
		await fixture?.stop()
		fixture = undefined
	})

	for (const scenario of [
		{
			name: "complete finding",
			partial: false,
			finding: true,
			finalText: "Review complete: 1 final finding.",
			coverage: "Complete reviewer coverage.",
		},
		{
			name: "partial with unfinished lens",
			partial: true,
			finding: false,
			finalText: "Review partial: 0 final findings.",
			coverage: "unfinished reviewers: spec",
		},
	] as const) {
		it(
			`reports a ${scenario.name} run from the shared panel`,
			async () => {
				fixture = await startAcpFixture({
					artifactName: `acp-review-command-${scenario.partial ? "partial" : "complete"}`,
					responses: reviewResponseScripts({ partial: scenario.partial, finding: scenario.finding }),
					seedHome: (_homeDir, workDir) => {
						seedReviewRepository(workDir)
						writeFileSync(join(workDir, REVIEW_VALUE_FILE), "export const value = 1\nexport const changed = false\n")
					},
					extraArgs: ENABLED_REVIEW_ARGS,
				})
				const sessionId = await newSession(fixture, fixture.workDir)
				await waitFor(
					() => commandNames(fixture as AcpFixture, sessionId),
					(names) => names.includes("review"),
				)
				const response = await prompt(fixture, sessionId, "/review working-tree --lens spec --concurrency 1")
				expect(response.stopReason).not.toBe("ERROR")
				expect(response.stopReason).not.toBe("TIMEOUT")
				await waitFor(
					() => JSON.stringify(fixture?.client.extNotifications ?? []),
					(messages) => messages.includes(scenario.finalText) && messages.includes(scenario.coverage),
				)
				const messages = JSON.stringify(fixture.client.extNotifications)
				expect(messages).toContain("Review scope pinned:")
				expect(messages).toContain("spec (Selected with --lens.)")
				expect(messages).toContain("Effective concurrency: 1")
				if (scenario.finding) {
					expect(messages).toContain("P1 value.ts:2")
					expect(messages).toContain("New export changes behavior without a guard")
				} else {
					expect(messages).toContain("No findings.")
				}
			},
			STARTUP_TIMEOUT_MS + 60_000,
		)
	}

	it(
		"keeps /review unregistered and inert without the experimental opt-in",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-disabled",
				responses: [],
				seedHome: (_homeDir, workDir) => seedReviewRepository(workDir),
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			await waitFor(
				() => commandNames(fixture as AcpFixture, sessionId),
				(names) => names.length > 0,
			)
			expect(commandNames(fixture, sessionId)).not.toContain("review")
			// An unregistered command follows the ordinary unknown-command/model-prompt
			// path; it must never dispatch the review coordinator.
			const response = await prompt(fixture, sessionId, "/review working-tree")
			expect(response.stopReason).not.toBe("TIMEOUT")
			expect(JSON.stringify(fixture.client.extNotifications)).not.toContain("Review scope pinned:")
			expect(existsSync(join(fixture.workDir, ".kimchi", "review-output"))).toBe(false)
		},
		STARTUP_TIMEOUT_MS + 30_000,
	)

	it(
		"uses the remote branch revision with --prefer remote",
		async () => {
			const previousPath = process.env.PATH
			try {
				fixture = await startAcpFixture({
					artifactName: "acp-review-command-remote-branch-preference",
					responses: reviewResponseScripts(),
					seedHome: (_homeDir, workDir) => {
						seedReviewRepository(workDir)
						git(workDir, "checkout", "-b", "feature")
						const remote = join(_homeDir, "upstream.git")
						git(_homeDir, "init", "--bare", remote)
						git(workDir, "remote", "add", "origin", remote)
						git(workDir, "push", "--set-upstream", "origin", "main", "feature")
						git(workDir, "checkout", "main")
						git(workDir, "update-ref", "-d", "refs/heads/feature")
						git(workDir, "fetch", "origin")
					},
					extraArgs: ENABLED_REVIEW_ARGS,
				})
			} finally {
				process.env.PATH = previousPath
			}
			const sessionId = await newSession(fixture, fixture.workDir)
			const response = await prompt(fixture, sessionId, "/review feature --prefer remote --lens spec")
			expect(response.stopReason).not.toBe("ERROR")
			expect(response.stopReason).not.toBe("TIMEOUT")
			expect(fixture.client.elicitationRequests).toHaveLength(0)
			const [run] = readdirSync(join(fixture.workDir, ".kimchi", "review-output", "runs"))
			const state = JSON.parse(
				readFileSync(join(fixture.workDir, ".kimchi", "review-output", "runs", run, "state", "panel.json"), "utf8"),
			)
			// Git can leave either the symbolic remote HEAD or an explicit remote
			// branch from fallback base selection. Both must pin the same revision.
			expect(["refs/remotes/origin/HEAD", "refs/remotes/origin/main"]).toContain(state.scope.refs.resolvedBase)
			expect(state.scope.pinned.baseSha).toBe(git(fixture.workDir, "rev-parse", "refs/remotes/origin/main"))
			expect(state.scope.refs.head).toBe("feature")
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"offers the ACP fork trust prompt and permits a static review",
		async () => {
			const previousPath = process.env.PATH
			try {
				fixture = await startAcpFixture({
					artifactName: "acp-review-command-fork-provider-trust",
					responses: reviewResponseScripts(),
					seedHome: (homeDir, workDir) => {
						seedReviewRepository(workDir)
						seedProviderCli(homeDir, workDir, true)
					},
					extraArgs: ENABLED_REVIEW_ARGS,
				})
			} finally {
				process.env.PATH = previousPath
			}
			const sessionId = await newSession(fixture, fixture.workDir)
			// The install-consent choice sits between execute and static review.
			fixture.client.answerNextPermissionWith({ outcome: { outcome: "selected", optionId: "choice-2" } })
			const response = await prompt(fixture, sessionId, `/review ${PROVIDER_URL}`)
			expect(response.stopReason).not.toBe("ERROR")
			expect(response.stopReason).not.toBe("TIMEOUT")
			// ACP uses a permission fallback when form elicitation is not advertised.
			expect(fixture.client.permissionRequests).toHaveLength(1)
			expect(fixture.client.permissionRequests[0].toolCall.toolCallId).toMatch(/^pi-ui-select-/)
			expect(fixture.client.permissionRequests[0].toolCall.title).toContain("This contribution comes from a fork")
			expect(fixture.client.permissionRequests[0].options[2]).toMatchObject({
				optionId: "choice-2",
				name: "Review without running code",
			})
			expect(JSON.stringify(fixture.client.extNotifications)).toContain("Static review: no repository code was run.")
			const [run] = readdirSync(join(fixture.workDir, ".kimchi", "review-output", "runs"))
			const trust = JSON.parse(
				readFileSync(join(fixture.workDir, ".kimchi", "review-output", "runs", run, "state", "trust.json"), "utf8"),
			)
			expect(trust).toMatchObject({
				execution: "static",
				basis: "prompt-declined",
				repositoryRelation: "fork",
				installAllowed: false,
			})
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"selects an ahead current branch for a bare target without elicitation",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-bare-ahead-branch",
				responses: reviewResponseScripts(),
				seedHome: (_homeDir, workDir) => {
					seedReviewRepository(workDir)
					git(workDir, "checkout", "-b", "feature")
					git(workDir, "update-ref", "refs/heads/main", "HEAD^")
				},
				extraArgs: ENABLED_REVIEW_ARGS,
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const response = await prompt(fixture, sessionId, "/review --lens spec --concurrency 1")
			expect(response.stopReason).not.toBe("ERROR")
			expect(response.stopReason).not.toBe("TIMEOUT")
			await waitFor(
				() => JSON.stringify(fixture?.client.extNotifications ?? []),
				(notifications) => notifications.includes("Reviewing branch feature against main."),
			)
			const messages = JSON.stringify(fixture.client.extNotifications)
			expect(messages).toContain("Reviewing branch feature against main.")
			expect(messages).toContain("Review scope pinned:")
			expect(fixture.client.elicitationRequests).toHaveLength(0)
			const [run] = readdirSync(join(fixture.workDir, ".kimchi", "review-output", "runs"))
			const state = JSON.parse(
				readFileSync(join(fixture.workDir, ".kimchi", "review-output", "runs", run, "state", "panel.json"), "utf8"),
			)
			expect(state.scope.refs.head).toBe("refs/heads/feature")
			expect(state.scope.refs.resolvedBase).toBe("refs/heads/main")
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"returns explicit target syntax for bare input without opening a picker",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-bare",
				responses: [],
				seedHome: (_homeDir, workDir) => seedReviewRepository(workDir),
				extraArgs: ["--enable-experimental-features"],
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			await prompt(fixture, sessionId, "/review")
			// Prompt completion does not wait for fire-and-forget UI notifications.
			await waitFor(
				() => JSON.stringify(fixture?.client.extNotifications ?? []),
				(notifications) => notifications.includes("/review working-tree [--fetch]"),
			)
			expect(JSON.stringify(fixture.client.extNotifications)).toContain("/review working-tree [--fetch]")
			expect(fixture.client.permissionRequests).toHaveLength(0)
			expect(fixture.client.elicitationRequests).toHaveLength(0)
		},
		STARTUP_TIMEOUT_MS + 30_000,
	)

	it(
		"starts consecutive fresh runs without reviewing Kimchi-generated artifacts",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-consecutive",
				responses: [...reviewResponseScripts(), ...reviewResponseScripts()],
				seedHome: (_homeDir, workDir) => {
					seedReviewRepository(workDir)
					writeFileSync(
						join(workDir, REVIEW_VALUE_FILE),
						"export const value = 1\nexport const changed = true\nexport const intendedEdit = true\n",
					)
				},
				extraArgs: ENABLED_REVIEW_ARGS,
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			await prompt(fixture, sessionId, "/review working-tree --lens spec")
			await prompt(fixture, sessionId, "/review working-tree --lens spec")
			const runsRoot = join(fixture.workDir, ".kimchi", "review-output", "runs")
			const runs = readdirSync(runsRoot)
			expect(runs).toHaveLength(2)
			expect(existsSync(join(fixture.workDir, ".kimchi", "review-output", "active-review.json"))).toBe(false)
			for (const run of runs) {
				const state = JSON.parse(readFileSync(join(runsRoot, run, "state", "panel.json"), "utf8"))
				expect(state.coverage.status).toBe("complete")
				const paths = git(
					fixture.workDir,
					"diff",
					"--name-only",
					state.scope.pinned.baseSha,
					state.scope.pinned.headSha,
				)
				expect(paths.split("\n").filter(Boolean)).toEqual([REVIEW_VALUE_FILE])
			}
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"stops without starting a review when ACP trust selection is cancelled without elicitation",
		async () => {
			let marker = ""
			let command = ""
			const responses: FakeResponseScript[] = [reviewStaticExecutionResponse(() => command), ...reviewResponseScripts()]
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-trust-prompt-cancelled",
				responses,
				seedHome: (homeDir, workDir) => {
					const probe = reviewStaticExecutionProbe(homeDir)
					marker = probe.marker
					command = probe.command
					seedReviewRepository(workDir)
					mkdirSync(join(workDir, ".kimchi"), { recursive: true })
					writeFileSync(join(workDir, ".kimchi", "config.json"), "{}")
				},
				extraArgs: ENABLED_REVIEW_ARGS,
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			fixture.client.answerNextPermissionWith({ outcome: { outcome: "cancelled" } })
			const response = await prompt(fixture, sessionId, "/review working-tree --lens spec")
			expect(response.stopReason).not.toBe("TIMEOUT")
			expect(existsSync(marker)).toBe(false)
			expect(fixture.client.elicitationRequests).toHaveLength(0)
			expect(fixture.client.permissionRequests.length).toBeGreaterThan(0)
			expect(fixture.client.permissionRequests[0]?.options.map((option) => option.name)).toEqual([
				"Run code for this change",
				"Run code and install dependencies",
				"Review without running code",
				"Cancel",
			])
			const runsRoot = join(fixture.workDir, ".kimchi", "review-output", "runs")
			expect(existsSync(runsRoot)).toBe(false)
			expect(JSON.stringify(fixture.client.extNotifications)).toContain("Review cancelled.")
			expect(JSON.stringify(fixture.client.extNotifications)).not.toContain("Review partial:")
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"announces the implicit reviewer permission mode to ACP clients",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-mode-notice",
				responses: reviewResponseScripts(),
				seedHome: (_homeDir, workDir) => seedReviewRepository(workDir),
				extraArgs: ["--enable-experimental-features"],
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const response = await prompt(fixture, sessionId, "/review working-tree --lens spec --concurrency 1")
			expect(response.stopReason).not.toBe("TIMEOUT")
			const expectedNotice = 'Review runs in "auto" mode (no mode was set; execution was granted for this change).'
			await waitFor(
				() =>
					(fixture?.client.extNotifications ?? []).some(
						({ params }) => (params as { message?: string }).message === expectedNotice,
					),
				(found) => found,
			)
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"announces plan and ignored execution flags to ACP clients",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-ignored-option-notices",
				responses: reviewResponseScripts(),
				seedHome: (_homeDir, workDir) => seedReviewRepository(workDir),
				extraArgs: ["--enable-experimental-features", "--plan", "--trust-change", "--allow-install"],
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const response = await prompt(fixture, sessionId, "/review working-tree --lens spec --concurrency 1")
			expect(response.stopReason).not.toBe("TIMEOUT")
			await waitFor(
				() => JSON.stringify(fixture?.client.extNotifications ?? []),
				(notifications) =>
					notifications.includes("Plan mode is on, so this is a static review") &&
					notifications.includes("--trust-change was ignored because plan mode was explicitly requested.") &&
					notifications.includes("--allow-install was ignored because this is a static review."),
			)
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"reports the yolo-only permission-mode failure to ACP clients",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-permission-mode-required",
				policy: { modes: { plan: false, default: false, auto: false, yolo: true } },
				responses: [],
				seedHome: (_homeDir, workDir) => seedReviewRepository(workDir),
				extraArgs: ["--enable-experimental-features"],
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const response = await prompt(fixture, sessionId, "/review working-tree --lens spec")
			expect(response.stopReason).not.toBe("TIMEOUT")
			await waitFor(
				() => JSON.stringify(fixture?.client.extNotifications ?? []),
				(notifications) =>
					notifications.includes("Review failed: Review execution needs an explicitly chosen permission mode") &&
					notifications.includes("Pass --yolo explicitly"),
			)
			expect(existsSync(join(fixture.workDir, ".kimchi", "review-output", "runs"))).toBe(false)
		},
		STARTUP_TIMEOUT_MS + 30_000,
	)

	it(
		"cancels an in-flight reviewer command, finalizes partial coverage, and cleans all resources",
		async () => {
			let interruption: ReviewInterruptionFixture | undefined
			let pid: number | undefined
			let grandchildPid: number | undefined
			const requiredInterruption = () => {
				if (!interruption) throw new Error("Interruption fixture was not initialized")
				return interruption
			}
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-cancel",
				responses: [
					reviewInterruptionResponseScript(() => requiredInterruption().toolArguments),
					...reviewOrchestratorResponseScripts(false),
				],
				seedHome: (homeDir, workDir) => {
					interruption = createReviewInterruptionFixture(homeDir)
					seedReviewRepository(workDir)
				},
				extraArgs: ENABLED_REVIEW_ARGS,
			})
			try {
				const sessionId = await newSession(fixture, fixture.workDir)
				const pending = fixture.conn.request("session/prompt", {
					sessionId,
					prompt: [{ type: "text", text: "/review working-tree --lens spec" }],
				})
				await waitFor(
					() => existsSync(requiredInterruption().started),
					(exists) => exists,
				)
				pid = Number(readFileSync(requiredInterruption().pidFile, "utf8"))
				grandchildPid = Number(readFileSync(requiredInterruption().grandchildPidFile, "utf8"))
				await fixture.conn.notify("session/cancel", { sessionId })
				expect((await pending).stopReason).toBe("cancelled")
				const isAlive = (processId: number | undefined): boolean => {
					if (processId === undefined) return false
					try {
						process.kill(processId, 0)
						return true
					} catch (error) {
						return (error as NodeJS.ErrnoException).code !== "ESRCH"
					}
				}
				const activeReviewPath = join(fixture.workDir, ".kimchi", "review-output", "active-review.json")
				// A process that survives for 2s writes the marker, permanently
				// failing this condition just as it failed the old 2.1s sleep.
				// Successful earlier cleanup no longer waits out the full clock.
				// Allow 10s so the poll exceeds the 2s marker delay and stays bounded.
				await waitFor(
					() => ({
						survived: existsSync(requiredInterruption().survived),
						pidAlive: isAlive(pid),
						grandchildPidAlive: isAlive(grandchildPid),
						activeReview: existsSync(activeReviewPath),
					}),
					({ survived, pidAlive, grandchildPidAlive, activeReview }) =>
						!survived && !pidAlive && !grandchildPidAlive && !activeReview,
					10_000,
				)
				expect(existsSync(requiredInterruption().survived)).toBe(false)
				if (pid === undefined || grandchildPid === undefined) throw new Error("Missing reviewer command PID")
				expect(isAlive(pid)).toBe(false)
				expect(isAlive(grandchildPid)).toBe(false)
				expect(existsSync(join(fixture.workDir, ".kimchi", "review-output", "active-review.json"))).toBe(false)
				const runsRoot = join(fixture.workDir, ".kimchi", "review-output", "runs")
				const [run] = readdirSync(runsRoot)
				if (run === undefined) throw new Error("Missing cancellation run directory")
				const state = JSON.parse(readFileSync(join(runsRoot, run, "state", "panel.json"), "utf8"))
				expect(state.lenses[0].status).toBe("cancelled")
				expect(state.coverage).toMatchObject({ status: "partial", unfinished_lenses: ["spec"] })
				// Prompt completion does not wait for fire-and-forget UI notifications.
				const { client } = fixture
				await waitFor(
					() => JSON.stringify(client.extNotifications),
					(notifications) => notifications.includes("unfinished reviewers: spec"),
				)
				expect(JSON.stringify(client.extNotifications)).toContain("unfinished reviewers: spec")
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
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"settles ACP cancellation during initial worktree setup without launching a replacement model",
		async () => {
			const previousPath = process.env.PATH
			const previousTemp = process.env.TMPDIR
			const previousStarted = process.env.REVIEW_TEST_ACP_WORKTREE_ADD_STARTED
			let started = ""
			let poolParent = ""
			try {
				fixture = await startAcpFixture({
					artifactName: "acp-review-command-setup-cancel",
					responses: [],
					seedHome: (homeDir, workDir) => {
						seedReviewRepository(workDir)
						started = join(homeDir, "acp-worktree-add-started")
						process.env.REVIEW_TEST_ACP_WORKTREE_ADD_STARTED = started
						poolParent = isolateReviewTemporaryDirectory(homeDir)
						installReviewGitWrapper(
							homeDir,
							"blocked-add-git",
							`case " $* " in\n *" worktree add "*) printf started > "$REVIEW_TEST_ACP_WORKTREE_ADD_STARTED"; exec sleep 30;;\nesac`,
						)
					},
					extraArgs: ENABLED_REVIEW_ARGS,
				})
			} finally {
				process.env.PATH = previousPath
				if (previousTemp === undefined) delete process.env.TMPDIR
				else process.env.TMPDIR = previousTemp
				if (previousStarted === undefined) delete process.env.REVIEW_TEST_ACP_WORKTREE_ADD_STARTED
				else process.env.REVIEW_TEST_ACP_WORKTREE_ADD_STARTED = previousStarted
			}
			const sessionId = await newSession(fixture, fixture.workDir)
			const pending = fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "/review working-tree --lens spec --concurrency 1" }],
			})
			await waitFor(
				() => existsSync(started),
				(exists) => exists,
			)
			const [runName] = readdirSync(poolParent)
			expect(runName).toBeDefined()
			const worktreeRunDir = join(poolParent, runName)
			const manifest = JSON.parse(readFileSync(join(worktreeRunDir, "review-worktrees.json"), "utf8")) as {
				worktrees: Array<{ path: string }>
			}
			const checkoutPaths = manifest.worktrees.map((entry) => entry.path)
			expect(checkoutPaths.length).toBeGreaterThan(0)
			await fixture.conn.notify("session/cancel", { sessionId })

			expect((await pending).stopReason).toBe("cancelled")
			expect(fixture.fake.requests.filter((request) => request.url.endsWith("/chat/completions"))).toHaveLength(0)
			for (const checkout of checkoutPaths) expect(existsSync(checkout)).toBe(false)
			expect(existsSync(worktreeRunDir)).toBe(false)
			expect(git(fixture.workDir, "worktree", "list", "--porcelain")).not.toContain(worktreeRunDir)
			expect(git(fixture.workDir, "for-each-ref", "--format=%(refname)", "refs/kimchi/review/snapshots/")).toBe("")
			const runsRoot = join(fixture.workDir, ".kimchi", "review-output", "runs")
			const [outputRun] = readdirSync(runsRoot)
			const state = JSON.parse(readFileSync(join(runsRoot, outputRun, "state", "panel.json"), "utf8"))
			expect(state.lenses).toEqual([
				expect.objectContaining({
					id: "spec",
					status: "cancelled",
					error: "Review was cancelled before initial worktree preparation completed.",
				}),
			])
			const summaryPath = join(runsRoot, outputRun, "summary", "final.json")
			expect(JSON.parse(readFileSync(summaryPath, "utf8"))).toMatchObject({ schema_version: "review-summary/v1" })
			await waitFor(
				() => JSON.stringify(fixture?.client.extNotifications ?? []),
				(notifications) => notifications.includes("Review partial: 0 final findings."),
			)
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"keeps the setup failure primary and sends bounded nested cleanup diagnostics to ACP",
		async () => {
			const previousPath = process.env.PATH
			const previousTemp = process.env.TMPDIR
			let poolParent = ""
			try {
				fixture = await startAcpFixture({
					artifactName: "acp-review-command-setup-cleanup-failure",
					responses: [],
					seedHome: (homeDir, workDir) => {
						seedReviewRepository(workDir)
						poolParent = isolateReviewTemporaryDirectory(homeDir)
						installReviewGitWrapper(
							homeDir,
							"failing-setup-git",
							`case " $* " in\n *" worktree add "*) printf '%s\\n' 'fatal: ACP primary checkout failure' >&2; exit 86;;\n *" worktree prune "*) printf '%s\\n' 'fatal: ACP nested prune failure' >&2; exit 87;;\nesac`,
						)
					},
					extraArgs: ENABLED_REVIEW_ARGS,
				})
			} finally {
				process.env.PATH = previousPath
				if (previousTemp === undefined) delete process.env.TMPDIR
				else process.env.TMPDIR = previousTemp
			}
			const sessionId = await newSession(fixture, fixture.workDir)
			const response = await prompt(fixture, sessionId, "/review working-tree --lens spec --concurrency 1")
			expect(response.stopReason).not.toBe("ERROR")
			expect(response.stopReason).not.toBe("TIMEOUT")
			expect(fixture.fake.requests.filter((request) => request.url.endsWith("/chat/completions"))).toHaveLength(0)
			const failureNotification = () => {
				const messages = (fixture?.client.extNotifications ?? [])
					.map(({ params }) => (params as { message?: unknown }).message)
					.filter((message): message is string => typeof message === "string")
				return messages.find((message) => message.startsWith("Review failed: "))
			}
			await waitFor(failureNotification, (message) => message !== undefined)
			const message = failureNotification()
			expect(message).toBeDefined()
			expect(message).toContain("fatal: ACP primary checkout failure")
			expect(message).toContain("Cleanup also failed:")
			expect(message).toContain("fatal: ACP nested prune failure")
			expect(message).toContain("exit code: 87")
			expect(message?.indexOf("fatal: ACP primary checkout failure")).toBeLessThan(
				message?.indexOf("Cleanup also failed:") ?? -1,
			)
			expect(message?.length).toBeLessThan(9_000)
			expect(readdirSync(poolParent).length).toBeGreaterThan(0)
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)

	it(
		"materializes working-tree context and publishes deferred safety findings through notifications and artifacts",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "acp-review-command-outside-stated-scope",
				responses: reviewResponseScripts({ finding: true, outsideScope: true }),
				seedHome: (_homeDir, workDir) => {
					seedReviewRepository(workDir)
					writeFileSync(join(workDir, REVIEW_VALUE_FILE), "export const value = 1\nexport const changed = false\n")
					writeFileSync(join(workDir, "intent.md"), "# Intent\n\nThe new export guard is deferred to the follow-up.\n")
				},
				extraArgs: ENABLED_REVIEW_ARGS,
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const response = await prompt(
				fixture,
				sessionId,
				"/review working-tree --context intent.md --lens spec --concurrency 1",
			)
			expect(response.stopReason).not.toBe("ERROR")
			expect(response.stopReason).not.toBe("TIMEOUT")
			await waitFor(
				() => JSON.stringify(fixture?.client.extNotifications ?? []),
				(messages) =>
					messages.includes("Review complete: 1 final finding.") &&
					messages.includes("P1 value.ts:2 New export changes behavior without a guard [deferred]") &&
					messages.includes("Verdict: Only deferred issues found (1 deferred)"),
			)
			expect(JSON.stringify(fixture.client.extNotifications)).toContain("P1 value.ts:2")
			expect(JSON.stringify(fixture.client.extNotifications)).not.toContain("Outside stated scope:")
			expect(readFileSync(join(fixture.workDir, ".kimchi", "review-context", "intent.md"), "utf8")).toContain(
				"## intent.md",
			)
			const [run] = readdirSync(join(fixture.workDir, ".kimchi", "review-output", "runs"))
			const finalFinding = JSON.parse(
				readFileSync(
					join(fixture.workDir, ".kimchi", "review-output", "runs", run, "findings", "final.jsonl"),
					"utf8",
				).trim(),
			)
			expect(
				finalFinding.explanation.startsWith("Deferred by the PR: The new export guard is deferred to the follow-up."),
			).toBe(true)
			expect(finalFinding).toMatchObject({ origin: "introduced", deferred: true })
			expect(finalFinding).not.toHaveProperty("triage")
			const summary = JSON.parse(
				readFileSync(join(fixture.workDir, ".kimchi", "review-output", "runs", run, "summary", "final.json"), "utf8"),
			)
			expect(summary.schema_version).toBe("review-summary/v1")
			expect(summary.coverage.final_finding_count).toBe(1)
			expect(summary.body).not.toContain("Outside stated scope:")
			expect(summary.body).toContain("Verdict: Only deferred issues found (1 deferred)")
			expect(summary).not.toHaveProperty("stated_scope")
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)
})
