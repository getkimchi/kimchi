import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parse as parseYaml } from "yaml"

const { apiShape, classify, getAllPages, runReport } = await import(new URL("./flaky-report.js", import.meta.url).href)

interface TestRecord {
	testKey: string
	fullName: string
	status: "passed" | "failed" | "skipped" | "pending"
	flaky: boolean
	event: string
	commit: string | null
	suite: string | null
	shard: string | null
	runId: string | null
	runAttempt: string | null
	launchId: number
	resultId: number
	message: string | null
	createdAt: number
}

function record(overrides: Partial<TestRecord> = {}): TestRecord {
	return {
		testKey: "test-1",
		fullName: "tests/e2e/tui/example.test.ts",
		status: "passed",
		flaky: false,
		event: "experiment",
		commit: "abc123",
		suite: "unit",
		shard: "1",
		runId: "123",
		runAttempt: "1",
		launchId: 10,
		resultId: 20,
		message: null,
		createdAt: 1_700_000_000_000,
		...overrides,
	}
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("TestOps collection workflows", () => {
	const ci = parseYaml(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"))
	const triage = parseYaml(readFileSync(new URL("../.github/workflows/flaky-triage.yml", import.meta.url), "utf8"))
	const githubExpression = (expression: string) => `\${{ ${expression} }}`

	it.each(["unit", "acp-e2e", "tui-e2e"])("collects %s results from every PR and merge queue run", (job) => {
		expect(ci.on.push).toBeUndefined()
		expect(ci.jobs[job].with).toMatchObject({
			"allure-upload": githubExpression("github.event_name == 'pull_request' || github.event_name == 'merge_group'"),
			"allure-kind": githubExpression("github.event_name == 'pull_request' && 'pr' || 'merge_queue'"),
			"allure-signals-only": githubExpression("github.event_name == 'pull_request'"),
		})
	})

	it("runs TUI E2E in the merge queue", () => {
		expect(ci.jobs["tui-e2e"].if).toBe(githubExpression("needs.changes.outputs.tui == 'true'"))
	})

	it("retains run and attempt tags for same-commit pairing", () => {
		const suite = parseYaml(readFileSync(new URL("../.github/workflows/_test-suite.yml", import.meta.url), "utf8"))
		const upload = suite.jobs.run.steps.find(
			(step: { name?: string }) => step.name === "Upload results to Allure TestOps",
		)
		expect(upload.run).toContain("run_id=$GITHUB_RUN_ID")
		expect(upload.run).toContain("run_attempt=$GITHUB_RUN_ATTEMPT")
	})

	it("includes PR and protected-branch launches in triage defaults", () => {
		expect(triage.on.workflow_dispatch.inputs.events.default).toBe(
			"pr,pr_changed,master,merge_queue,nightly,experiment",
		)
		expect(triage.jobs.triage.env.FLAKY_EVENTS).toBe(
			githubExpression(
				"github.event_name == 'pull_request' && 'pr,pr_changed,master,merge_queue,nightly,experiment' || github.event_name == 'workflow_dispatch' && inputs.events || 'pr,pr_changed,master,merge_queue,nightly'",
			),
		)
	})
})

describe("changed-test rerun workflow", () => {
	const ci = parseYaml(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"))
	const githubExpression = (expression: string) => `\${{ ${expression} }}`

	it("detects changed tests only for pull requests", () => {
		expect(ci.jobs["changed-tests"].if).toBe(githubExpression("github.event_name == 'pull_request'"))
		expect(ci.jobs["changed-tests"].run).toBeUndefined()
		expect(ci.jobs["changed-tests"].steps.at(-1).run).toContain("node scripts/changed-tests.js")
	})

	it.each([
		{ job: "changed-unit", suite: "unit", needs: ["changed-tests"] },
		{ job: "changed-acp", suite: "acp", needs: ["changed-tests", "build"] },
		{ job: "changed-tui", suite: "tui", needs: ["changed-tests", "build"] },
	])("runs $job for ten no-retry passes with complete pr_changed uploads", ({ job, suite, needs }) => {
		const definition = ci.jobs[job]
		expect(definition.needs).toEqual(needs)
		expect(definition.if).toBe(
			githubExpression(`github.event_name == 'pull_request' && needs.changed-tests.outputs.has_${suite} == 'true'`),
		)
		expect(definition.with).toMatchObject({
			repeats: 10,
			"no-retries": true,
			"allure-upload": true,
			"allure-kind": "pr_changed",
		})
		expect(definition.with["timeout-minutes"]).toBe(
			githubExpression(`fromJSON(needs.changed-tests.outputs.${suite}_timeout)`),
		)
		expect(definition.with["allure-signals-only"]).toBeUndefined()
		expect(definition.with.command).toContain(`needs.changed-tests.outputs.${suite}`)
	})

	it("keeps changed-test reruns advisory", () => {
		const gate: string[] = ci.jobs["master-checks"].needs
		expect(gate).toContain("unit")
		expect(gate.filter((job) => job.startsWith("changed-") && job !== "changes")).toEqual([])
	})
})

describe("classify detected outcomes", () => {
	const cases = [
		{
			name: "explicit flaky flag on a retry-recovered planted result",
			records: [record({ fullName: "zz-planted-flaky", flaky: true })],
			flakyNames: ["zz-planted-flaky"],
			failingNames: [],
			assert(stats: { flakyFlagCount: number; mixedCommitCount: number }) {
				expect(stats.flakyFlagCount).toBe(1)
				expect(stats.mixedCommitCount).toBe(0)
			},
		},
		{
			name: "passed and failed results on one commit",
			records: [
				record({ resultId: 20, status: "failed", message: "assertion failed" }),
				record({ resultId: 21, status: "passed" }),
			],
			flakyNames: ["tests/e2e/tui/example.test.ts"],
			failingNames: [],
			assert(stats: { mixedCommitCount: number; failures: number }) {
				expect(stats.mixedCommitCount).toBe(1)
				expect(stats.failures).toBe(1)
			},
		},
		{
			name: "persistent failure with no pass on its commit",
			records: [
				record({ fullName: "bash-commands.test.ts", resultId: 20, status: "failed", message: "card timeout" }),
				record({ fullName: "bash-commands.test.ts", resultId: 21, status: "failed", message: "card timeout" }),
			],
			flakyNames: [],
			failingNames: ["bash-commands.test.ts"],
			assert(stats: { totalRuns: number; failures: number; failureRate: number; failureMessages: string[] }) {
				expect(stats).toMatchObject({
					totalRuns: 2,
					failures: 2,
					failureRate: 1,
					failureMessages: ["card timeout"],
					lastFailedCommit: "abc123",
					lastSeen: 1_700_000_000_000,
				})
			},
		},
		{
			name: "a persistent failure that passes on the most recent commit drops out",
			records: [
				record({ resultId: 20, status: "failed", commit: "broken-older", createdAt: 1_600_000_000_000 }),
				record({ resultId: 21, status: "failed", commit: "broken-older", createdAt: 1_650_000_000_000 }),
				record({ resultId: 22, status: "passed", commit: "fixed-latest", createdAt: 1_700_000_000_000 }),
			],
			flakyNames: [],
			failingNames: [],
			assert: undefined,
		},
		{
			name: "stable passing result",
			records: [record()],
			flakyNames: [],
			failingNames: [],
			assert: undefined,
		},
		{
			name: "multiple commits where one is mixed",
			records: [
				record({ resultId: 20, status: "failed", commit: "mixed" }),
				record({ resultId: 21, status: "passed", commit: "mixed" }),
				record({ resultId: 22, status: "failed", commit: "other" }),
			],
			flakyNames: ["tests/e2e/tui/example.test.ts"],
			failingNames: [],
			assert(stats: { mixedCommitCount: number; failureCommitCount: number; totalRuns: number }) {
				expect(stats).toMatchObject({ mixedCommitCount: 1, failureCommitCount: 1, totalRuns: 3 })
			},
		},
	]

	it.each(cases)("$name", ({ records, flakyNames, failingNames, assert }) => {
		const report = classify(records)
		expect(report.flaky.map((test: TestRecord) => test.fullName)).toEqual(flakyNames)
		expect(report.failing.map((test: TestRecord) => test.fullName)).toEqual(failingNames)
		if (assert) assert(report.flaky[0] ?? report.failing[0])
	})
})

describe("classify event trust", () => {
	it.each([
		"master",
		"merge_queue",
		"nightly",
		"experiment",
		"pr_changed",
	])("keeps retry-recovered %s results as flake evidence", (event) => {
		const report = classify([record({ event, flaky: true })])
		expect(report.flaky).toHaveLength(1)
		expect(report.flaky[0]).toMatchObject({ signals: ["Retry-recovered"], failureRate: 0 })
		expect(report.failing).toEqual([])
	})

	it.each([
		"master",
		"merge_queue",
		"nightly",
		"experiment",
		"pr_changed",
	])("keeps persistent %s failures in the failing report", (event) => {
		const report = classify([record({ event, status: "failed" })])
		expect(report.flaky).toEqual([])
		expect(report.failing).toHaveLength(1)
		expect(report.failing[0].failureRate).toBe(1)
	})

	it("flags mixed pr_changed results on one commit without requiring separate attempts", () => {
		const report = classify([
			record({ event: "pr_changed", status: "failed", resultId: 20 }),
			record({ event: "pr_changed", status: "passed", resultId: 21 }),
		])
		expect(report.flaky).toHaveLength(1)
		expect(report.flaky[0]).toMatchObject({
			signals: ["Same-commit mixed"],
			mixedCommitCount: 1,
			failureRate: 0.5,
		})
		expect(report.failing).toEqual([])
	})

	it("flags a retry-recovered PR result without treating it as persistently failing", () => {
		const report = classify([record({ event: "pr", flaky: true })])
		expect(report.flaky).toHaveLength(1)
		expect(report.flaky[0]).toMatchObject({ signals: ["Retry-recovered"], failureRate: null })
		expect(report.failing).toEqual([])
	})

	it("pairs a PR failure and pass on the same commit across attempts", () => {
		const report = classify([
			record({ event: "pr", status: "failed", runAttempt: "1", launchId: 10, resultId: 20 }),
			record({ event: "pr", status: "passed", runAttempt: "2", launchId: 11, resultId: 21 }),
		])
		expect(report.flaky).toHaveLength(1)
		expect(report.flaky[0]).toMatchObject({
			signals: ["Same-commit mixed"],
			mixedCommitCount: 1,
			failureRate: null,
		})
		expect(report.failing).toEqual([])
	})

	it("pairs PR results across different workflow runs", () => {
		const report = classify([
			record({ event: "pr", status: "failed", runId: "123", launchId: 10, resultId: 20 }),
			record({ event: "pr", status: "passed", runId: "456", launchId: 11, resultId: 21 }),
		])
		expect(report.flaky).toHaveLength(1)
		expect(report.flaky[0].signals).toEqual(["Same-commit mixed"])
	})
})

describe("classify PR evidence error cases", () => {
	it("ignores a plain PR-only failure and its absent rerun result", () => {
		const report = classify([record({ event: "pr", status: "failed", runAttempt: "1" })])
		expect(report.flaky).toEqual([])
		expect(report.failing).toEqual([])
	})

	it("does not turn repeated PR failures without a pass into persistent failures", () => {
		const report = classify([
			record({ event: "pr", status: "failed", runAttempt: "1", resultId: 20 }),
			record({ event: "pr", status: "failed", runAttempt: "2", resultId: 21 }),
		])
		expect(report.flaky).toEqual([])
		expect(report.failing).toEqual([])
	})

	it("does not pair a PR pass and failure from the same attempt", () => {
		const report = classify([
			record({ event: "pr", status: "failed", resultId: 20 }),
			record({ event: "pr", status: "passed", resultId: 21 }),
		])
		expect(report.flaky).toEqual([])
		expect(report.failing).toEqual([])
	})

	it("does not pair PR results from different commits", () => {
		const report = classify([
			record({ event: "pr", status: "failed", commit: "old", runAttempt: "1", resultId: 20 }),
			record({ event: "pr", status: "passed", commit: "new", runAttempt: "2", resultId: 21 }),
		])
		expect(report.flaky).toEqual([])
		expect(report.failing).toEqual([])
	})

	it("does not pair PR results from different suites", () => {
		const report = classify([
			record({ event: "pr", status: "failed", suite: "unit", runAttempt: "1", resultId: 20 }),
			record({ event: "pr", status: "passed", suite: "tui-e2e", runAttempt: "2", resultId: 21 }),
		])
		expect(report.flaky).toEqual([])
		expect(report.failing).toEqual([])
	})

	it("does not pair PR results from different shards", () => {
		const report = classify([
			record({ event: "pr", status: "failed", shard: "1", runAttempt: "1", resultId: 20 }),
			record({ event: "pr", status: "passed", shard: "2", runAttempt: "2", resultId: 21 }),
		])
		expect(report.flaky).toEqual([])
		expect(report.failing).toEqual([])
	})
})

describe("classify edge cases and malformed records", () => {
	it("returns empty tables and counters for empty input", () => {
		expect(classify([])).toEqual({ flaky: [], failing: [], skippedTests: 0, malformed: 0, malformedReasons: {} })
	})

	it("counts skipped and pending tests separately from malformed records", () => {
		expect(
			classify([record({ status: "skipped" }), record({ status: "pending", commit: null }), record({ commit: null })]),
		).toEqual({
			flaky: [],
			failing: [],
			skippedTests: 2,
			malformed: 1,
			malformedReasons: { "Malformed record: commit is required": 1 },
		})
	})

	it("counts and explains records with missing commit tags", () => {
		expect(classify([record({ commit: null, status: "failed" })])).toEqual({
			flaky: [],
			failing: [],
			skippedTests: 0,
			malformed: 1,
			malformedReasons: { "Malformed record: commit is required": 1 },
		})
	})

	it.each([
		null,
		record({ testKey: "" }),
		record({ createdAt: Number.NaN }),
	])("counts malformed record %# without aborting classification", (malformed) => {
		expect(classify([malformed])).toMatchObject({ flaky: [], failing: [], skippedTests: 0, malformed: 1 })
	})
})

describe("pagination safeguards", () => {
	it("stops on an empty page even when last is false", async () => {
		const client = { get: vi.fn(async () => ({ content: [], last: false, totalPages: 500 })) }
		expect(await getAllPages(client, "/api/rs/launch/__search", {})).toEqual([])
		expect(client.get).toHaveBeenCalledTimes(1)
	})

	it("rejects clearly at the 200-page cap", async () => {
		const client = {
			get: vi.fn(async (_path: string, params: { page: number }) => ({
				content: [{ id: params.page }],
				last: false,
				totalPages: 500,
			})),
		}
		await expect(getAllPages(client, "/api/rs/launch/__search", {})).rejects.toThrow(
			"Pagination limit of 200 pages exceeded for /api/rs/launch/__search",
		)
		expect(client.get).toHaveBeenCalledTimes(200)
	})
})

describe("public artifact redaction", () => {
	it("preserves probe shapes and allowlisted metadata without exposing raw values", () => {
		const shaped = apiShape(
			{
				content: [
					{
						name: "TUI E2E experiment shard 1/4 iteration 1",
						createdDate: 123456,
						createdBy: { name: "Sensitive User", email: "person@example.com" },
						tags: [{ id: 7, name: "event=experiment" }],
						status: "failed",
						statusDetails: { flaky: true, message: "sensitive failure detail" },
					},
				],
				totalPages: 12,
				totalElements: 24,
				number: 0,
				size: 1,
				numberOfElements: 1,
			},
			"launch",
		)
		const launch = shaped.content.items[0]
		expect(shaped.content).toMatchObject({ $type: "array", length: 1 })
		expect(shaped).toMatchObject({ totalPages: 12, totalElements: 24, number: 0, size: 1, numberOfElements: 1 })
		expect(launch.name).toBe("TUI E2E experiment shard 1/4 iteration 1")
		expect(launch.createdDate).toBe(123456)
		expect(launch.status).toBe("failed")
		expect(launch.statusDetails).toEqual({ flaky: true, message: "<string len=24>" })
		expect(launch.createdBy.name).toBe("<string len=14>")
		expect(launch.createdBy.email).toMatch(/^<string len=\d+>$/)
		expect(launch.tags.items[0]).toEqual({ id: "<number>", name: "event=experiment" })
		expect(JSON.stringify(shaped)).not.toContain("Sensitive User")
		expect(JSON.stringify(shaped)).not.toContain("person@example.com")
		expect(JSON.stringify(shaped)).not.toContain("sensitive failure detail")
	})

	it("does not reflect the OAuth error response body", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {})
		const operation = runReport({
			env: {
				ALLURE_ENDPOINT: "https://testops.example",
				ALLURE_TOKEN: "[REDACTED-GENERIC_SECRET]",
				ALLURE_PROJECT_ID: "42",
				FLAKY_OUT_DIR: join(tmpdir(), "unused-flaky-report"),
			},
			fetchImpl: async () => new Response("secret-reflected-token in response", { status: 401 }),
		})
		await expect(operation).rejects.toThrow("OAuth token exchange failed: HTTP 401")
		await expect(operation).rejects.not.toThrow("secret-reflected-token in response")
	})
})

describe("report mode", () => {
	it("normalizes pages and writes reports without fetching passed non-flaky result details", async () => {
		const root = mkdtempSync(join(tmpdir(), "kimchi-flaky-report-"))
		const summaryPath = join(root, "github-summary.md")
		const logs = vi.spyOn(console, "log").mockImplementation(() => {})
		const progress = vi.spyOn(console, "error").mockImplementation(() => {})
		const env = {
			ALLURE_ENDPOINT: "https://testops.example",
			ALLURE_TOKEN: "[REDACTED-GENERIC_SECRET]",
			ALLURE_PROJECT_ID: "42",
			FLAKY_EVENTS: "experiment",
			FLAKY_OUT_DIR: join(root, "out"),
			GITHUB_STEP_SUMMARY: summaryPath,
			GITHUB_SERVER_URL: "https://github.example",
			GITHUB_REPOSITORY: "getkimchi/kimchi",
		}
		const launch = {
			id: 101,
			createdDate: Date.parse("2026-11-26T07:00:00Z"),
			tags: [
				{ id: 1, name: "commit=abc123" },
				{ id: 2, name: "event=experiment" },
				{ id: 3, name: "run_id=45702964790" },
				{ id: 4, name: "run_attempt=1" },
			],
		}
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : String(input))
			if (url.pathname === "/api/uaa/oauth/token") return jsonResponse({ access_token: "secret-bearer" })
			if (url.pathname === "/api/rs/launch/__search") {
				expect(url.searchParams.get("projectId")).toBe("42")
				expect(url.searchParams.get("rql")).toMatch(/^createdDate >= \d+$/)
				return jsonResponse(page([launch]))
			}
			if (url.pathname === "/api/rs/launch") return jsonResponse(page([launch]))
			if (url.pathname === "/api/rs/testresult") {
				expect(url.searchParams.get("launchId")).toBe("101")
				return jsonResponse(
					page([
						{
							id: 501,
							fullName: "tests/e2e/tui/zz-planted-flaky.test.ts",
							status: "passed",
							flaky: true,
							createdDate: launch.createdDate,
						},
						{
							id: 503,
							fullName: "tests/e2e/tui/stable.test.ts",
							testCaseId: 503,
							status: "passed",
							flaky: false,
							createdDate: launch.createdDate,
						},
						{
							id: 502,
							fullName: "tests/e2e/tui/bash-commands.test.ts",
							status: "failed",
							createdDate: launch.createdDate,
						},
						{
							id: 504,
							fullName: "tests/setup/skipped.test.ts > skipped on CI",
							status: "skipped",
							createdDate: launch.createdDate,
						},
					]),
				)
			}
			if (url.pathname === "/api/rs/testresult/501") {
				return jsonResponse({
					id: 501,
					fullName: "tests/e2e/tui/zz-planted-flaky.test.ts",
					status: { name: "passed" },
					execution: { flaky: true, statusDetails: { message: "passed after 1 failed attempt" } },
					createdDate: launch.createdDate,
				})
			}
			if (url.pathname === "/api/rs/testresult/502") {
				return jsonResponse({
					id: 502,
					fullName: "tests/e2e/tui/bash-commands.test.ts",
					status: "failed",
					statusDetails: { flaky: false, message: "Expected bash card to render" },
					createdDate: launch.createdDate,
				})
			}
			if (url.pathname === "/api/rs/testresult/504") {
				return jsonResponse({
					id: 504,
					fullName: "tests/setup/skipped.test.ts > skipped on CI",
					testCaseId: "skipped-504",
					status: "skipped",
					createdDate: launch.createdDate,
				})
			}
			return new Response("not found", { status: 404 })
		})

		try {
			const report = await runReport({
				env,
				fetchImpl: fetchImpl as typeof fetch,
				now: () => Date.parse("2026-11-26T08:00:00Z"),
			})
			expect(report.flaky.map((test: TestRecord) => test.fullName)).toEqual(["tests/e2e/tui/zz-planted-flaky.test.ts"])
			expect(report.failing.map((test: TestRecord) => test.fullName)).toEqual(["tests/e2e/tui/bash-commands.test.ts"])
			expect(report.flaky[0].flakyFlagCount).toBe(1)
			expect(report.failing[0].failureMessages).toEqual(["Expected bash card to render"])
			expect(report.flaky[0].links.map((link: { url: string }) => link.url)).toEqual([
				"https://testops.example/project/42/test-results/501",
				"https://github.example/getkimchi/kimchi/actions/runs/45702964790/attempts/1",
			])
			const detailPaths = fetchImpl.mock.calls
				.map(([input]) => new URL(input instanceof Request ? input.url : String(input)).pathname)
				.filter((path) => /^\/api\/rs\/testresult\/\d+$/.test(path))
			expect(detailPaths.sort()).toEqual(["/api/rs/testresult/501", "/api/rs/testresult/502", "/api/rs/testresult/504"])
			expect(progress.mock.calls.flat().join("\n")).toContain("launch 1/1 id=101 results=4 detailRequests=3 elapsed=")

			const json = JSON.parse(readFileSync(join(root, "out", "flaky-report.json"), "utf8"))
			expect(json.flaky).toHaveLength(1)
			expect(json.failing).toHaveLength(1)
			expect(json.generatedAt).toBeUndefined()
			expect(json).toMatchObject({
				windowHours: 48,
				events: ["experiment"],
				launchCount: 1,
				resultCount: 4,
				skippedTests: 1,
				malformed: 0,
				malformedReasons: {},
			})
			expect(json.flaky[0].firstSeen).toBeUndefined()
			expect(json.flaky[0].signals).toEqual(["Retry-recovered"])
			expect(json.skipped).toBeUndefined()
			const markdown = readFileSync(join(root, "out", "flaky-report.md"), "utf8")
			expect(markdown).toContain("Window: 48h")
			expect(markdown).toContain("Launches scanned: 1")
			expect(markdown).toContain("Results scanned: 4")
			expect(markdown).toContain("Skipped tests: 1 · Malformed: 0")
			expect(markdown).not.toContain("First seen")
			expect(markdown).toContain("## Flaky")
			expect(markdown).toContain("zz-planted-flaky.test.ts")
			expect(markdown).toContain("Signals")
			expect(markdown).toContain("Retry-recovered")
			expect(markdown).toContain("## Persistently failing")
			expect(markdown).toContain("bash-commands.test.ts")
			expect(readFileSync(summaryPath, "utf8")).toBe(markdown)
			const logged = logs.mock.calls.flat().join("\n")
			expect(logged).not.toContain("secret-api-token")
			expect(logged).not.toContain("secret-bearer")
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("follows totalPages when launch pages are smaller than the requested size", async () => {
		const root = mkdtempSync(join(tmpdir(), "kimchi-flaky-pagination-"))
		const launches = [
			{ id: 201, resultId: 601, fullName: "tests/e2e/tui/zz-planted-flaky.test.ts", status: "passed", flaky: true },
			{ id: 202, resultId: 602, fullName: "tests/e2e/tui/bash-commands.test.ts", status: "failed", flaky: false },
		].map((item) => ({
			...item,
			createdDate: Date.parse("2026-11-26T07:00:00Z"),
			tags: [{ name: "event=experiment" }, { name: "commit=abc123" }],
		}))
		const launchPages: number[] = []
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : String(input))
			if (url.pathname === "/api/uaa/oauth/token") return jsonResponse({ access_token: "test-bearer" })
			if (url.pathname === "/api/rs/launch/__search") {
				const pageNumber = Number(url.searchParams.get("page"))
				launchPages.push(pageNumber)
				return jsonResponse({
					content: [launches[pageNumber]],
					number: pageNumber,
					size: 1,
					totalPages: 2,
					last: pageNumber === 1,
				})
			}
			if (url.pathname === "/api/rs/launch") return jsonResponse(page(launches))
			const launch = launches.find((item) => url.searchParams.get("launchId") === String(item.id))
			if (url.pathname === "/api/rs/testresult" && launch) {
				return jsonResponse(
					page([
						{
							id: launch.resultId,
							fullName: launch.fullName,
							status: launch.status,
							flaky: launch.flaky,
							createdDate: launch.createdDate,
						},
					]),
				)
			}
			const detailLaunch = launches.find((item) => url.pathname === `/api/rs/testresult/${item.resultId}`)
			if (detailLaunch) {
				return jsonResponse({
					id: detailLaunch.resultId,
					fullName: detailLaunch.fullName,
					status: detailLaunch.status,
					statusDetails: { flaky: false },
					...(detailLaunch.status === "passed" ? { message: "passed after 1 failed attempt" } : {}),
					createdDate: detailLaunch.createdDate,
				})
			}
			return new Response("not found", { status: 404 })
		})

		try {
			const report = await runReport({
				env: {
					ALLURE_ENDPOINT: "https://testops.example",
					ALLURE_TOKEN: "[REDACTED-GENERIC_SECRET]",
					ALLURE_PROJECT_ID: "42",
					FLAKY_EVENTS: "experiment",
					FLAKY_OUT_DIR: join(root, "out"),
				},
				fetchImpl: fetchImpl as typeof fetch,
				now: () => Date.parse("2026-11-26T08:00:00Z"),
			})
			expect(launchPages).toEqual([0, 1])
			expect(report.flaky.map((test: TestRecord) => test.fullName)).toEqual([launches[0].fullName])
			expect(report.failing.map((test: TestRecord) => test.fullName)).toEqual([launches[1].fullName])
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})

function page(content: unknown[]) {
	return { content, number: 0, size: 100, totalElements: content.length, totalPages: 1, last: true }
}

function jsonResponse(value: unknown) {
	return new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } })
}
