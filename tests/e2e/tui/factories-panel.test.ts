import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, Key, test } from "@microsoft/tui-test"
import { viewText, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { EXPIRING_ACCESS_TOKEN, seedExpiringOAuthCredential } from "./support/oauth-refresh.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

interface RecordedFactoryRequest {
	method: string
	path: string
	body?: unknown
}

/**
 * `mine` lists the runs the caller owns. When it is set, the list honours `mine=true` and
 * reports `totalCount`, as the scoped API does; without it, every request sees every run.
 */
async function startFakeFactoriesApi(options: { mine?: string[] } = {}) {
	const orgId = "00000000-0000-4000-8000-000000000001"
	const waitingRun = {
		id: "test-run",
		factoryAlias: "testOrg",
		pipeline: "ship",
		currentStage: "sign-off",
		status: "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL",
		updateTime: "2030-01-01T00:00:00Z",
		revision: "rev-1",
		issue: { key: "TASK-7", summary: "Tighten the release checklist" },
	}
	const otherRun = {
		id: "index-run",
		factoryAlias: "testOrg",
		pipeline: "index",
		currentStage: "scan",
		status: "FACTORY_RUN_STATUS_RUNNING",
		updateTime: "2030-01-02T00:00:00Z",
		revision: "rev-2",
		issue: { key: "TASK-3", summary: "Build the navigation index" },
	}

	const finished = Array.from({ length: 100 }, (_, i) => ({
		id: `finished-${i}`,
		status: "FACTORY_RUN_STATUS_SUCCEEDED",
		updateTime: new Date(Date.UTC(2030, 4, 1 - i)).toISOString(),
		issue: { key: `TASK-${100 + i}` },
	}))
	const recent = [...finished, otherRun, waitingRun]
	const calls: RecordedFactoryRequest[] = []
	const server = createServer((req, res) => {
		const chunks: Buffer[] = []
		req.on("data", (chunk: Buffer) => chunks.push(chunk))
		req.on("end", () => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1")
			const rawBody = Buffer.concat(chunks).toString("utf-8")
			const body = rawBody ? JSON.parse(rawBody) : undefined
			calls.push({ method: req.method ?? "GET", path: `${url.pathname}${url.search}`, body })

			const reply = (status: number, payload: unknown) => {
				res.writeHead(status, { "Content-Type": "application/json" })
				res.end(JSON.stringify(payload))
			}

			if (req.headers.authorization !== `Bearer ${EXPIRING_ACCESS_TOKEN}`) {
				return reply(401, { message: "unauthenticated" })
			}

			if (req.method === "POST" && url.pathname === "/ai-optimizer/v1beta/api-keys:verify") {
				return reply(200, { organizationId: orgId })
			}

			const prefix = `/application-automation/v1alpha/organizations/${orgId}`
			if (req.method === "GET" && url.pathname === `${prefix}/factory-runs`) {
				const sorted = url.searchParams.get("sort.field") === "status" ? [waitingRun, otherRun, ...finished] : recent
				const { mine } = options
				const runs =
					mine && url.searchParams.get("mine") === "true" ? sorted.filter((run) => mine.includes(run.id)) : sorted
				const start = Number(url.searchParams.get("page.cursor") ?? 0)
				const end = start + Number(url.searchParams.get("page.limit"))
				return reply(200, {
					items: runs.slice(start, end),
					nextPageCursor: end < runs.length ? String(end) : "",
					...(mine ? { totalCount: runs.length } : {}),
				})
			}
			if (req.method === "GET" && url.pathname === `${prefix}/factory-runs/${waitingRun.id}`) {
				return reply(200, {
					...waitingRun,
					stageProgress: [
						{ stage: "outline", state: "FACTORY_STAGE_STATE_DONE" },
						{ stage: waitingRun.currentStage, state: "FACTORY_STAGE_STATE_WAITING_FOR_APPROVAL" },
						{ stage: "publish", state: "FACTORY_STAGE_STATE_NOT_REACHED" },
						{ stage: "handoff", state: "FACTORY_STAGE_STATE_NOT_REACHED" },
					],
					history: [{ kind: "KIND_APPROVAL_REQUESTED", stage: waitingRun.currentStage }],
					stageAttempts: [
						{ stage: "outline", attempt: 1, state: "FACTORY_STAGE_STATE_DONE" },
						{
							stage: waitingRun.currentStage,
							attempt: 1,
							state: "FACTORY_STAGE_STATE_WAITING_FOR_APPROVAL",
							summary: "checks reported on head commit",
						},
					],
					allowedActions: [
						{ action: "FACTORY_RUN_ACTION_APPROVE" },
						{ action: "FACTORY_RUN_ACTION_DECLINE", nextStage: "revise" },
					],
					pendingApproval: {
						id: "test-visit",
						stage: waitingRun.currentStage,
						headSha: "a1b2c3d4",
						checks: { complete: true, items: [{ name: "unit tests", state: "passed" }] },
					},
				})
			}
			if (req.method === "GET" && url.pathname === `${prefix}/factory-runs/${otherRun.id}`) {
				return reply(200, {
					...otherRun,
					parentRunId: waitingRun.id,
					parentFactoryAlias: "testOrg",
					targetRepository: "api",
					coordinatorRole: "FACTORY_COORDINATOR_ROLE_FLOW_RUN",
					retriesRemaining: 2,
					supervisor: { mode: "FACTORY_SUPERVISOR_MODE_WATCHING", status: "Active check" },
					issue: { ...otherRun.issue, uri: "https://linear.app/testorg/issue/TASK-3" },
					attention: { action: "FACTORY_ATTENTION_ACTION_ANSWER", reason: "Decline or approve repo request." },
					requests: [
						{
							id: "00000000-0000-4000-8000-000000000055",
							requestingRunId: otherRun.id,
							repository: "web-app",
							operation: "FACTORY_REQUEST_OPERATION_ADD",
							reason: "Needs client package.",
							allowedResponses: ["FACTORY_REQUEST_RESPONSE_DECLINE"],
						},
					],
					coordinationEvents: [
						{
							sequence: "1",
							occurTime: "2030-01-02T00:00:00Z",
							actor: "api",
							eventKind: "FACTORY_COORDINATION_EVENT_KIND_REQUEST_REPO",
							summary: "Requested web-app.",
						},
					],
					stageProgress: [{ stage: "scan", state: "FACTORY_STAGE_STATE_RUNNING" }],
				})
			}
			if (req.method === "GET" && url.pathname === `${prefix}/factories/testOrg/pipelines/ship`) {
				return reply(200, {
					pipeline: "ship",
					revision: "rev-1",
					stages: [
						{ name: "outline", kind: "agent" },
						{ name: waitingRun.currentStage, kind: "approval" },
						{ name: "publish", kind: "pullRequest" },
						{ name: "handoff", kind: "terminal" },
					],
				})
			}
			if (req.method === "GET" && url.pathname === `${prefix}/factories/testOrg/pipelines/index`) {
				return reply(200, {
					pipeline: "index",
					revision: "rev-2",
					stages: [
						{ name: "scan", kind: "agent" },
						{ name: "upload", kind: "command" },
					],
				})
			}
			if (
				req.method === "GET" &&
				url.pathname === `${prefix}/factory-runs/${waitingRun.id}/stages/${waitingRun.currentStage}/attempts/1/result`
			) {
				return reply(200, {
					tries: 1,
					items: [
						{
							name: "Checks",
							kind: "FACTORY_ARTIFACT_KIND_CHECKS",
							checks: { passed: 0 },
						},
					],
				})
			}
			if (req.method === "POST" && url.pathname === `${prefix}/factory-runs/${waitingRun.id}:answerApproval`) {
				return reply(200, {
					decision: "FACTORY_APPROVAL_DECISION_DECLINE",
					answeredBy: "reviewer",
					answerTime: "2030-01-02T03:04:05Z",
					note: "fix tests",
				})
			}
			if (req.method === "GET" && url.pathname === `${prefix}/factory-snapshot`) {
				return reply(200, {
					revision: "rev-snap-1",
					stale: false,
					factories: [
						{
							alias: "testOrg",
							definition: {
								name: "Test Org Factory",
								providers: { lin: { type: "linear" } },
								repositories: { api: {}, "web-app": {} },
								pipelines: { ship: {} },
								automations: {
									route: { enabled: true, triggers: [{ provider: "lin", filter: { projects: ["ENG"] } }] },
								},
							},
						},
					],
				})
			}
			if (req.method === "GET" && url.pathname === `${prefix}/factory-activity`) {
				return reply(200, {
					factories: [
						{
							factoryAlias: "testOrg",
							latestActivityTime: "2030-01-02T00:00:00Z",
							counts: { needsAttention: 1, running: 1, waiting: 0, done: 10 },
						},
					],
				})
			}
			if (req.method === "GET" && url.pathname === `${prefix}/factory-runtime-config`) {
				return reply(200, {
					revision: "2",
					trackerCredentialsConfigured: true,
					ticketWritesPermitted: true,
					settings: {
						repositoryScope: "FACTORY_COORDINATOR_SCOPE_ORGANIZATION",
						coordinatorModel: "coord-default",
						watchdogModel: "watch-default",
						writeToTickets: true,
						documentationSources: [],
					},
				})
			}
			if (req.method === "POST" && url.pathname === `${prefix}/factory-runs/${otherRun.id}:answerCoordination`) {
				return reply(200, {
					response: "FACTORY_REQUEST_RESPONSE_DECLINE",
					answerTime: "2030-01-02T04:05:06Z",
				})
			}

			reply(404, { message: `unexpected route ${req.method} ${url.pathname}` })
		})
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", resolve)
	})
	const { port } = server.address() as AddressInfo
	return {
		baseUrl: `http://127.0.0.1:${port}`,
		calls,
		stop: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
	}
}

test("switch factory workflows in place, review an approval and confirm a decline with a note", async ({
	terminal,
}) => {
	const api = await startFakeFactoriesApi()
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "factories-panel",
				providerId: "kimchi-dev/openai",
				responses: [],
				env: { KIMCHI_ENABLE_RESOURCES: "extensions.factories" },
				seedHome: (homeDir) => {
					seedExpiringOAuthCredential(homeDir, `${api.baseUrl}/token`)
					return { env: { KIMCHI_REMOTE_ENDPOINT: api.baseUrl, KIMCHI_API_KEY: "" } }
				},
			},
			async (fixture, trace) => {
				terminal.submit("/factories")
				await waitForText(terminal, "[a] Approve", { full: false })
				expect(viewText(terminal)).toContain("1 needs approval")
				expect(viewText(terminal)).toContain("[m] Load older runs")
				terminal.keyPress("m")
				await waitForText(terminal, "102 runs", { full: false })
				terminal.keyRight()
				await waitForText(terminal, "Current · needs approval", { full: false })
				expect(viewText(terminal)).toContain("1 of 3 completed")
				expect(viewText(terminal)).toContain("◇ handoff")
				terminal.keyPress("j")
				await waitForText(terminal, "Current · running", { full: false })
				expect(viewText(terminal)).toContain("index · api  /  TASK-3")
				expect(viewText(terminal)).toContain("upload")
				expect(viewText(terminal)).not.toContain("sign-off")
				terminal.keyPress("k")
				await waitForText(terminal, "Current · needs approval", { full: false })
				terminal.keyLeft()
				await waitForText(terminal, "[h] History", { full: false })
				trace.step("full flow stays open across two run switches and returns to the selected run")
				terminal.keyPress("\t")
				await waitForText(terminal, "Current · needs approval", { full: false })
				terminal.keyPress("\t")
				await waitForText(terminal, "Linear ENG", { full: false })
				expect(viewText(terminal)).toContain("scope: organization")
				terminal.keyPress("\t")
				await waitForText(terminal, "[h] History", { full: false })
				terminal.keyPress("j")
				await waitForText(terminal, "[d] Decline repo", { full: false })
				expect(viewText(terminal)).not.toContain("[a] Approve repo")
				terminal.keyPress("d")
				await waitForText(terminal, "Decline repo web-app?")
				terminal.keyPress("y")
				await waitForText(terminal, "Recorded decline", { full: false })
				terminal.keyPress("k")
				await waitForText(terminal, "[h] History", { full: false })
				terminal.keyPress("h")
				await waitForText(terminal, "Approval requested.", { full: false })
				terminal.keyEscape()
				await waitForText(terminal, "[c] Checks", { full: false })
				terminal.keyPress("c")
				await waitForText(terminal, "unit tests · passed", { full: false })
				terminal.keyEscape()
				await waitForText(terminal, "[v] Visits", { full: false })
				terminal.keyPress("v")
				await waitForText(terminal, "Summary  checks reported on head commit", { full: false })
				await waitForText(terminal, "Passed  0", { full: false })
				terminal.keyEscape()
				await waitForText(terminal, "[a] Approve", { full: false })
				terminal.keyPress("a")
				await waitForText(terminal, "Approve TASK-7?")
				await waitForText(terminal, "Commit  a1b2c3d4")
				terminal.keyEscape()
				await waitForText(terminal, "↑ ↓  Select", { full: false })
				terminal.keyPress("y")
				await waitForText(terminal, "[a] Approve", { full: false })
				expect(api.calls.filter((c) => c.method === "POST" && c.path.includes(":answerApproval"))).toHaveLength(0)
				terminal.keyPress("d")
				await waitForText(terminal, "Decline TASK-7?")
				await waitForText(terminal, "unit tests · passed")
				await waitForText(terminal, "Next stage  revise")
				terminal.keyPress("e")
				await waitForText(terminal, "Keep note", { full: false })
				terminal.write("fix tests")
				terminal.keyPress(Key.Enter)
				await waitForText(terminal, "Note  fix tests", { full: false })
				terminal.keyPress("y")
				await waitForText(terminal, "Recorded decline by reviewer", { full: false })
				await waitForText(terminal, "Note: fix tests", { full: false })
				trace.step("the receipt identifies the recorded decision, reviewer, time and note")
				terminal.keyPress("q")
				await waitForText(terminal, PROMPT_READY, { full: false })
				const answerCalls = api.calls.filter((c) => c.method === "POST" && c.path.includes(":answerApproval"))
				expect(answerCalls).toHaveLength(1)
				expect(answerCalls[0]?.body).toEqual({
					approvalId: "test-visit",
					decision: "FACTORY_APPROVAL_DECISION_DECLINE",
					note: "fix tests",
				})
				const coordCalls = api.calls.filter((c) => c.method === "POST" && c.path.includes(":answerCoordination"))
				expect(coordCalls).toHaveLength(1)
				expect(coordCalls[0]?.body).toEqual({
					requestId: "00000000-0000-4000-8000-000000000055",
					response: "FACTORY_REQUEST_RESPONSE_DECLINE",
				})
				expect(chatRequests(fixture)).toHaveLength(0)
			},
		)
	} finally {
		await api.stop()
	}
})

function openFactoriesPanel(terminal: Parameters<typeof runKimchiSession>[0], artifactName: string) {
	return async (body: Parameters<typeof runKimchiSession>[2]) => {
		const api = await startFakeFactoriesApi({ mine: ["test-run", "index-run"] })
		try {
			await runKimchiSession(
				terminal,
				{
					artifactName,
					providerId: "kimchi-dev/openai",
					responses: [],
					env: { KIMCHI_ENABLE_RESOURCES: "extensions.factories" },
					seedHome: (homeDir) => {
						seedExpiringOAuthCredential(homeDir, `${api.baseUrl}/token`)
						return { env: { KIMCHI_REMOTE_ENDPOINT: api.baseUrl, KIMCHI_API_KEY: "" } }
					},
				},
				body,
			)
		} finally {
			await api.stop()
		}
	}
}

test("switch between one's own factory runs and everyone's", async ({ terminal }) => {
	await openFactoriesPanel(
		terminal,
		"factories-scope",
	)(async (fixture, trace) => {
		terminal.submit("/factories")
		await waitForText(terminal, "Mine · 2 runs", { full: false })
		await waitForText(terminal, "[s] Show everyone (102)", { full: false })
		expect(viewText(terminal)).toContain("TASK-3")
		expect(viewText(terminal)).not.toContain("TASK-100")
		trace.step("the panel opens on the caller's own runs and counts everyone's")

		terminal.keyPress("s")
		await waitForText(terminal, "[s] Show mine (2)", { full: false })
		await waitForText(terminal, "TASK-100", { full: false })
		expect(viewText(terminal)).toContain("Everyone ·")
		trace.step("s switches to everyone's runs and offers the way back with the count of one's own")
		expect(chatRequests(fixture)).toHaveLength(0)
	})
})

test("search the factory runs by their hidden title and clear the search", async ({ terminal }) => {
	await openFactoriesPanel(
		terminal,
		"factories-search",
	)(async (fixture, trace) => {
		terminal.submit("/factories")
		await waitForText(terminal, "Mine · 2 runs", { full: false })
		terminal.keyPress("/")
		await waitForText(terminal, "task, title, flow, stage or status", { full: false })
		terminal.write("release checklist")
		// The leading space keeps "2 of 2 runs" from matching before the query lands.
		await waitForText(terminal, " 1 of 2 runs", { full: false })
		expect(viewText(terminal)).toContain("TASK-7")
		expect(viewText(terminal)).not.toContain("TASK-3")
		terminal.keyPress(Key.Enter)
		await waitForText(terminal, 'matches "release checklist"', { full: false })
		trace.step("every word matches the hidden title, and Enter keeps the filter")

		terminal.keyEscape()
		await waitForText(terminal, "TASK-3", { full: false })
		expect(viewText(terminal)).not.toContain('"release checklist"')
		terminal.keyEscape()
		await waitForText(terminal, PROMPT_READY, { full: false })
		trace.step("the first Esc clears the filter and the second closes the panel")
		expect(chatRequests(fixture)).toHaveLength(0)
	})
})
