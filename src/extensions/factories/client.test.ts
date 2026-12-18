import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as credentials from "../../auth/gateway-credentials.js"
import { createCommandContext } from "../__mocks__/context.js"
import { type Detail, factoryClient, NotAPersonError } from "./client.js"
import { shortTime } from "./results.js"

const BASE = "https://api.example.test"
const ORG = "00000000-0000-4000-8000-000000000001"
const RUN_ID = "00000000-0000-4000-8000-000000000010"
const ANSWER_TIME = "2030-01-02T03:04:05Z"

const rawRun = {
	id: RUN_ID,
	factoryAlias: "testOrg",
	pipeline: "ship",
	currentStage: "sign-off",
	status: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
	revision: "rev-1",
	updateTime: "2030-01-02T02:03:04Z",
	issue: { key: "TEST-7", summary: "Tighten checklist" },
	stageProgress: [{ stage: "sign-off", state: "FACTORY_STAGE_STATE_AWAITING_INPUT" }],
	stageAttempts: [
		{
			stage: "Lint_sample",
			attempt: 1,
			state: "FACTORY_STAGE_STATE_FAILED",
			startTime: "2030-01-02T02:00:00Z",
			endTime: "2030-01-02T02:01:00Z",
			summary: "exit code 2: test suite failed",
		},
	],
	allowedActions: [
		{ action: "FACTORY_RUN_ACTION_APPROVE" },
		{ action: "FACTORY_RUN_ACTION_DECLINE", nextStage: "Plan_it" },
		{ action: "FACTORY_RUN_ACTION_PAUSE" },
	],
	pendingApproval: {
		id: "visit-2",
		stage: "sign-off",
		checks: {
			complete: true,
			items: [
				{ name: "lint", state: "passed" },
				{ name: "tests", state: "failed", uri: "https://example.test/checks/1" },
			],
		},
	},
	history: [
		{
			kind: "KIND_APPROVAL_REQUESTED",
			stage: "sign-off",
			attempt: 1,
			occurTime: "2030-01-02T02:03:00Z",
		},
	],
}

const selected: Detail = {
	id: RUN_ID,
	task: "TEST-7",
	title: "Tighten checklist",
	flow: "ship",
	stage: "sign-off",
	status: "paused-for-audit",
	status_enum: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
	update_time: "2030-01-02T02:03:04Z",
	need: "",
	allowed_actions: [{ action: "approve" }, { action: "decline", next_stage: "Plan_it" }],
	pending_approval: { id: "visit-2", stage: "sign-off" },
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function session() {
	const ctx = createCommandContext()
	vi.mocked(ctx.modelRegistry.getApiKeyForProvider).mockResolvedValue(undefined)
	return ctx
}

beforeEach(() => {
	vi.stubEnv("KIMCHI_REMOTE_ENDPOINT", BASE)
	vi.spyOn(credentials, "resolveGatewayCredentials").mockReturnValue({
		token: "fake",
		source: "oauth",
		organizationId: ORG,
	})
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

describe("factory client (direct REST API)", () => {
	it("resolves org via verifyApiKey once and caches it across list, get, pipeline and step", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(jsonResponse({ organizationId: ORG }))
			.mockResolvedValueOnce(jsonResponse({ items: [rawRun] }))
			.mockResolvedValueOnce(jsonResponse({ items: [rawRun] }))
			.mockResolvedValueOnce(jsonResponse(rawRun))
			.mockResolvedValueOnce(
				jsonResponse({
					pipeline: "ship",
					revision: "rev-1",
					stages: [
						{ name: "One", kind: "agent" },
						{ name: "Two", kind: "approval" },
						{ name: "done", kind: "terminal" },
					],
				}),
			)
			.mockResolvedValueOnce(
				jsonResponse({
					tries: 2,
					items: [
						{
							id: "art-1",
							canOpen: true,
							name: "Approval",
							kind: "FACTORY_ARTIFACT_KIND_DECISION",
							preview: "private opening",
							decision: { decision: "FACTORY_APPROVAL_DECISION_APPROVE", answeredBy: "reviewer" },
						},
						{
							id: "closed-id",
							canOpen: false,
							name: "Patch",
							kind: "FACTORY_ARTIFACT_KIND_COMMIT",
							commit: { startSha: "aaa", headSha: "bbb", changedFiles: 0, pathsTruncated: true },
						},
						{ name: "Checks", checks: { exitCode: 0, complete: false, total: "unknown" }, uri: "file:local" },
					],
				}),
			)

		vi.mocked(credentials.resolveGatewayCredentials).mockReturnValue({ token: "fake", source: "api-key" })
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())

		const page = await client.list()
		expect(page.nextCursor).toBe("")
		expect(page.runs).toEqual([
			{
				id: RUN_ID,
				task: "TEST-7",
				title: "Tighten checklist",
				flow: "ship",
				stage: "sign-off",
				status: "paused-for-audit",
				status_enum: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
				update_time: "2030-01-02T02:03:04Z",
			},
		])

		const detail = await client.get(RUN_ID)
		expect(detail.readOnly).toBe(true)
		expect(detail.work_stages).toEqual(["One", "Two"])
		expect(detail.allowed_actions).toEqual([{ action: "approve" }, { action: "decline", next_stage: "Plan_it" }])
		expect(detail.pending_approval?.checks?.items.map((c) => c.name)).toEqual(["tests", "lint"])
		expect(detail.history?.[0]?.sentence).toBe("Approval requested.")
		expect(detail.attempts?.[0]).toMatchObject({
			stage: "Lint_sample",
			attempt: 1,
			state: "failed",
			summary: "exit code 2: test suite failed",
		})

		const firstAttempt = detail.attempts?.[0]
		if (!firstAttempt) throw new Error("expected attempt")
		const step = await client.step(RUN_ID, firstAttempt)
		expect(step.tries).toBe(2)
		expect(step.summary).toBe("exit code 2: test suite failed")
		expect(step.start_time).toBe("2030-01-02T02:00:00Z")
		expect(step.items[0]).toMatchObject({
			decision: { decision: "approve", answered_by: "reviewer" },
		})
		expect(step.items[0]).not.toHaveProperty("preview")
		expect(step.items[1].commit).toMatchObject({ changed_files: 0, paths_truncated: true })
		expect(step.items[2]).toStrictEqual({
			name: "Checks",
			kind: "unspecified",
			checks: { exit_code: 0, complete: false },
		})

		const urls = fetchMock.mock.calls.map(([u]) => String(u))
		expect(urls).toEqual([
			`${BASE}/ai-optimizer/v1beta/api-keys:verify`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs?page.limit=100&sort.field=status&sort.order=ASC`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs?page.limit=100&sort.field=update_time&sort.order=DESC`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs/${RUN_ID}`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factories/testOrg/pipelines/ship?revision=rev-1`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs/${RUN_ID}/stages/Lint_sample/attempts/1/result?view=FACTORY_STAGE_RESULT_VIEW_SUMMARY`,
		])
		for (const [, init] of fetchMock.mock.calls) {
			const auth = new Headers(init?.headers).get("Authorization")
			expect(auth).toBe("Bearer fake")
		}
	})

	it("formats history with the recorded summary, request, decision or stop reason", async () => {
		const history = [
			{ kind: "KIND_STAGE_FAILED", summary: "Check failed..." },
			{ kind: "KIND_MERGE_REQUEST_OPENED", pullRequest: { repository: "testOrg/sample", number: 7 } },
			{ kind: "KIND_APPROVAL_ANSWERED", answer: { decision: "FACTORY_APPROVAL_DECISION_DECLINE" } },
			{ kind: "KIND_RUN_FINISHED", stop: { result: "FACTORY_STOP_RESULT_STAGE_FAILED" } },
			{ kind: "KIND_FUTURE_EVENT" },
		]
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ id: RUN_ID, history })),
		)
		const detail = await factoryClient(session()).get(RUN_ID)
		expect(detail.history?.map((entry) => entry.sentence)).toEqual([
			"Stage failed. Check failed.",
			"Merge request opened testOrg/sample#7.",
			"Decision recorded as decline.",
			"Run finished. Stage failed.",
			"History entry future event.",
		])
	})

	it.each([
		400, 404,
	])("uses recorded progress on later reads when the pipeline is unavailable (HTTP %i)", async (status) => {
		const oldRun = {
			...rawRun,
			revision: "rev-old",
			status: "FACTORY_RUN_STATUS_FAILED",
			allowedActions: [],
			stop: {
				stage: "verify",
				attempt: 2,
				result: "FACTORY_STOP_RESULT_STAGE_FAILED",
				explanation: "exit code 1: lint failed",
			},
		}
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(jsonResponse(oldRun))
			.mockResolvedValueOnce(jsonResponse({}, status))
			.mockResolvedValueOnce(jsonResponse(oldRun))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		await client.get(RUN_ID)
		const detail = await client.get(RUN_ID)
		expect(fetchMock).toHaveBeenCalledTimes(3)
		expect(detail.stage_progress?.map((stage) => stage.stage)).toEqual(["sign-off"])
		expect(detail.work_stages).toBeUndefined()
		expect(detail.allowed_actions).toEqual([])
		expect(detail.stop).toEqual({
			stage: "verify",
			attempt: 2,
			result_enum: "FACTORY_STOP_RESULT_STAGE_FAILED",
			reason: "Stage failed.",
			explanation: "exit code 1: lint failed",
		})
		expect(detail.need).toBe("Review the recorded stop.")
		const other = { ...oldRun, id: "another-run" }
		fetchMock.mockResolvedValueOnce(jsonResponse(other)).mockResolvedValueOnce(
			jsonResponse({
				revision: other.revision,
				pipeline: other.pipeline,
				stages: [{ name: "checks", kind: "command" }],
			}),
		)
		expect((await client.get(other.id)).work_stages).toEqual(["checks"])
	})

	it.each([
		"approve",
		"decline",
		"restart",
	] as const)("sends %s once to the factory action endpoint and formats the receipt", async (choice) => {
		const response =
			choice === "restart"
				? { successorRunId: "new-id-1234", alreadyRestarted: false }
				: {
						decision: choice === "approve" ? "FACTORY_APPROVAL_DECISION_APPROVE" : "FACTORY_APPROVAL_DECISION_DECLINE",
						answeredBy: "reviewer",
						answerTime: ANSWER_TIME,
						note: "recorded note",
					}
		const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(jsonResponse(response))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		const result = await client.answer(choice, selected, "entered note")
		expect(result).toBe(
			choice === "restart"
				? "Restarted as new-id-1."
				: `Recorded ${choice} by reviewer · ${shortTime(ANSWER_TIME)}. Note: recorded note`,
		)
		const [url, init] = fetchMock.mock.calls[0]
		expect(String(url)).toBe(
			choice === "restart"
				? `${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs/${RUN_ID}:restart`
				: `${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs/${RUN_ID}:answerApproval`,
		)
		expect(init?.method).toBe("POST")
		expect(JSON.parse(String(init?.body))).toEqual(
			choice === "restart"
				? { note: "entered note" }
				: {
						approvalId: "visit-2",
						decision: choice === "approve" ? "FACTORY_APPROVAL_DECISION_APPROVE" : "FACTORY_APPROVAL_DECISION_DECLINE",
						note: "entered note",
					},
		)
	})

	it("marks already-restarted and replayed answers and rejects invalid receipts", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(jsonResponse({ successorRunId: "next-run-9", alreadyRestarted: true }))
			.mockResolvedValueOnce(jsonResponse({ successorRunId: RUN_ID }))
			.mockResolvedValueOnce(
				jsonResponse({
					decision: "FACTORY_APPROVAL_DECISION_APPROVE",
					answeredBy: "reviewer",
					answerTime: ANSWER_TIME,
				}),
			)
			.mockResolvedValueOnce(jsonResponse({ message: "Submitted" }))

		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())

		expect(await client.answer("restart", selected)).toBe("Already restarted as next-run.")
		await expect(client.answer("restart", selected)).rejects.toThrow("verify its successor")
		await expect(client.answer("decline", selected)).rejects.toThrow("verify its recorded answer")
		await expect(client.answer("approve", selected)).rejects.toThrow("verify its recorded answer")
		await expect(client.answer("approve", { ...selected, pending_approval: undefined })).rejects.toThrow(
			"Read the current approval",
		)
	})

	it("reports HTTP refusals without exposing server wording or treating every bad request as a disabled organization", async () => {
		// The list reads two pages in parallel, so every call answers with the same refusal.
		let status = 500
		const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ message: "opaque test data" }, status))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		for (const [code, message] of [
			[401, "Sign in with `kimchi login` to inspect factory runs."],
			[403, "You do not have permission to access these factory runs."],
			[400, "The factory server rejected the request. Refresh the run and try again."],
		] as const) {
			status = code
			await expect(client.list()).rejects.toMatchObject({ message })
		}
		status = 409
		await expect(client.answer("approve", selected)).rejects.toThrow("Refresh")
		status = 500
		await expect(client.answer("restart", selected)).rejects.toThrow("Refresh the run to verify")
		status = 408
		await expect(client.answer("decline", selected)).rejects.toThrow("Refresh the run to verify")
		fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
		await expect(client.list()).rejects.toThrow("Could not reach")
	})

	it("requires SSO before sending a write with an API key", async () => {
		vi.mocked(credentials.resolveGatewayCredentials).mockReturnValue({ token: "fake", source: "api-key" })
		const fetchMock = vi.fn<typeof fetch>()
		vi.stubGlobal("fetch", fetchMock)
		await expect(factoryClient(session()).answer("restart", selected)).rejects.toThrow("Sign in with SSO")
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it("keeps the verification hint when a write times out during organization lookup", async () => {
		vi.mocked(credentials.resolveGatewayCredentials).mockReturnValue({ token: "fake", source: "oauth" })
		const deadline = new AbortController()
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
		const fetchMock = vi.fn<typeof fetch>(async () => {
			deadline.abort(new DOMException("request detail", "TimeoutError"))
			throw deadline.signal.reason
		})
		vi.stubGlobal("fetch", fetchMock)
		await expect(factoryClient(session()).answer("approve", selected)).rejects.toThrow("Refresh the run to verify")
		expect(fetchMock).toHaveBeenCalledOnce()
		expect(String(fetchMock.mock.calls[0][0])).toContain("api-keys:verify")
	})

	it("refreshes the SSO credential and uses its selected organization", async () => {
		const ctx = createCommandContext()
		vi.mocked(ctx.modelRegistry.getApiKeyForProvider).mockResolvedValue("refreshed")
		vi.stubEnv("KIMCHI_REMOTE_ENDPOINT", "http://127.0.0.1:41234")
		const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ items: [] }))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(ctx)
		expect((await client.list()).runs).toEqual([])
		expect(fetchMock).toHaveBeenCalledTimes(2)
		const [url, init] = fetchMock.mock.calls[0]
		expect(String(url)).toContain(
			`http://127.0.0.1:41234/application-automation/v1alpha/organizations/${ORG}/factory-runs`,
		)
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer refreshed")
		expect(new Headers(init?.headers).get("X-CastAi-Organization-Id")).toBe(ORG)
		vi.stubEnv("KIMCHI_REMOTE_ENDPOINT", "http://example.test")
		await expect(client.list()).rejects.toThrow("endpoint is not configured")
	})

	it("keeps a running run visible with 30 older failures", async () => {
		const failures = Array.from({ length: 30 }, (_, i) => ({
			id: `failed-${i}`,
			status: "FACTORY_RUN_STATUS_FAILED",
			updateTime: new Date(Date.UTC(2030, 0, 31 - i)).toISOString(),
		}))
		const running = { id: "running", status: "FACTORY_RUN_STATUS_RUNNING", updateTime: "2030-02-01T00:00:00Z" }
		const waiting = {
			id: "waiting",
			status: "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL",
			updateTime: "2030-01-01T00:00:00Z",
		}
		const queued = { id: "queued", status: "FACTORY_RUN_STATUS_QUEUED", updateTime: "2029-12-31T00:00:00Z" }
		const fetchMock = vi.fn<typeof fetch>(async (url) => {
			const query = new URL(String(url)).searchParams
			const rows = [waiting, ...failures, running, queued]
			if (query.get("sort.field") === "update_time" && query.get("sort.order") === "DESC") {
				rows.sort((a, b) => Date.parse(b.updateTime) - Date.parse(a.updateTime))
			}
			return jsonResponse({ items: rows.slice(0, Number(query.get("page.limit"))) })
		})
		vi.stubGlobal("fetch", fetchMock)
		const page = await factoryClient(session()).list()
		expect(page.runs.map((r) => r.id)).toEqual(["waiting", "running", "queued", ...failures.map((r) => r.id)])
		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(page.nextCursor).toBe("")
	})

	it.each([1, 100])("shows %i old approvals ahead of 100 recent finished runs", async (count) => {
		const finished = Array.from({ length: 100 }, (_, i) => ({
			id: `finished-${i}`,
			status: i >= 1 && i <= 23 ? "FACTORY_RUN_STATUS_FAILED" : "FACTORY_RUN_STATUS_SUCCEEDED",
			updateTime: new Date(Date.UTC(2030, 3, 10 - i)).toISOString(),
		}))
		finished[0].updateTime = "2030-06-01T00:00:00.000001Z"
		finished[1].updateTime = "2030-06-01T00:00:00Z"
		const waiting = Array.from({ length: count }, (_, i) => ({
			id: `waiting-${i}`,
			status: "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL",
			updateTime: new Date(Date.UTC(2028, 0, 25 - i)).toISOString(),
		}))
		const failed = { id: "failed-old", status: "FACTORY_RUN_STATUS_FAILED", updateTime: "2029-12-31T00:00:00Z" }
		const running = { id: "old-running", status: "FACTORY_RUN_STATUS_RUNNING", updateTime: "2029-01-01T00:00:00Z" }
		const newest = [...finished, failed, running, ...waiting]
		const statusRows = [...waiting, ...finished.slice(1, 24), failed, running, finished[0], ...finished.slice(24)]
		const fetchMock = vi.fn<typeof fetch>(async (url) => {
			const query = new URL(String(url)).searchParams
			if (query.get("sort.field") === "status" && query.get("sort.order") === "ASC") {
				return jsonResponse({
					items: statusRows.slice(0, Number(query.get("page.limit"))),
					nextPageCursor: "more-by-status",
				})
			}
			const offset = query.get("page.cursor") === "next+/=" ? 100 : 0
			const end = offset + Number(query.get("page.limit"))
			return jsonResponse({
				items: newest.slice(offset, end),
				nextPageCursor: end < newest.length ? (end === 100 ? "next+/=" : String(end)) : "",
			})
		})
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		const first = await client.list()
		const waitingIds = waiting.map((r) => r.id)
		const finishedIds = finished.map((r) => r.id)
		expect(first.runs.map((r) => r.id)).toEqual([...waitingIds, ...finishedIds])
		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(first.nextCursor).toBe("next+/=")
		fetchMock.mockClear()
		const rest = await client.list(first)
		const more = fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams)
		expect(more).toHaveLength(1)
		expect(more[0].get("page.cursor")).toBe("next+/=")
		expect(more[0].get("sort.field")).toBe("update_time")
		expect(more[0].get("page.limit")).toBe("100")
		expect(rest.runs.map((r) => r.id)).toEqual([...waitingIds, running.id, ...finishedIds, failed.id])
		expect(rest.nextCursor).toBe(count === 100 ? "200" : "")
	})

	it("retries the pipeline after a temporary failure", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(jsonResponse(rawRun))
			.mockResolvedValueOnce(jsonResponse({}, 503))
			.mockResolvedValueOnce(jsonResponse(rawRun))
			.mockResolvedValueOnce(
				jsonResponse({
					revision: rawRun.revision,
					pipeline: rawRun.pipeline,
					stages: [{ name: "verify", kind: "command" }],
				}),
			)
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		expect((await client.get(RUN_ID)).work_stages).toBeUndefined()
		expect((await client.get(RUN_ID)).work_stages).toEqual(["verify"])
	})

	it.each([
		"list",
		"approve",
		"decline",
		"restart",
	] as const)("handles an interrupted %s response body", async (operation) => {
		const deadline = new AbortController()
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
		const fetchMock = vi.fn<typeof fetch>(
			async () =>
				new Response(
					new ReadableStream({
						pull() {
							deadline.abort(new DOMException("body reader detail", "TimeoutError"))
						},
					}),
				),
		)
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		const result = operation === "list" ? client.list() : client.answer(operation, selected)
		await expect(result).rejects.toMatchObject({
			message:
				operation === "list"
					? "Could not read the factory response. Refresh and try again."
					: "The factory server did not confirm the request. Refresh the run to verify the current state.",
		})
		expect(fetchMock).toHaveBeenCalledTimes(operation === "list" ? 2 : 1)
	})

	it("asks the server for the caller's own runs when the scope is mine", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(jsonResponse({ items: [] }))
			.mockResolvedValueOnce(jsonResponse({ items: [] }))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		await client.list(undefined, "mine")
		const queries = fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams)
		expect(queries).toHaveLength(2)
		for (const query of queries) expect(query.get("mine")).toBe("true")
	})

	it("does not send the personal scope for everyone", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(jsonResponse({ items: [] }))
			.mockResolvedValueOnce(jsonResponse({ items: [] }))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		await client.list()
		for (const [url] of fetchMock.mock.calls) {
			expect(new URL(String(url)).searchParams.get("mine")).toBeNull()
		}
	})

	it("keeps the personal scope when older runs are loaded", async () => {
		const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => jsonResponse({ items: [] }))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		const first = await client.list(undefined, "mine")
		await client.list(first, "mine")
		expect(fetchMock).toHaveBeenCalled()
		for (const [url] of fetchMock.mock.calls) {
			expect(new URL(String(url)).searchParams.get("mine")).toBe("true")
		}
	})

	it("reports a caller that is not a person", async () => {
		// The list issues two pages in parallel, so every call needs its own response.
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async () =>
				jsonResponse({ code: 3, message: "Sign in as a person to list your own work." }, 400),
			)
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		await expect(client.list(undefined, "mine")).rejects.toBeInstanceOf(NotAPersonError)
	})

	it("reports an ordinary refusal as a rejected request", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async () =>
				jsonResponse({ code: 9, message: "Choose either retrospective executions or grouped tickets." }, 400),
			)
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		await expect(client.list(undefined, "mine")).rejects.toThrow("The factory server rejected the request")
	})

	it("reports an invalid-argument refusal of an Everyone or detail request as a rejected request", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async () => jsonResponse({ code: 3, message: "A different argument is invalid." }, 400))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		for (const request of [client.list(), client.count("everyone"), client.get("run-1")]) {
			const error = await request.catch((e: unknown) => e)
			expect(error).not.toBeInstanceOf(NotAPersonError)
			expect(error).toMatchObject({ message: expect.stringContaining("The factory server rejected the request") })
		}
	})

	it("does not read an oversized refusal to classify it", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async () => jsonResponse({ code: 3, message: "x".repeat(64 * 1024) }, 400))
		vi.stubGlobal("fetch", fetchMock)
		const client = factoryClient(session())
		const error = await client.list(undefined, "mine").catch((e: unknown) => e)
		expect(error).not.toBeInstanceOf(NotAPersonError)
		expect(error).toMatchObject({ message: expect.stringContaining("The factory server rejected the request") })
	})

	it("reports a caller that is not a person when counting their own runs", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof globalThis.fetch>().mockImplementation(async () => jsonResponse({ code: 3 }, 400)),
		)
		await expect(factoryClient(session()).count("mine")).rejects.toBeInstanceOf(NotAPersonError)
	})

	it("counts nothing when the server answers with null", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof globalThis.fetch>().mockImplementation(async () => jsonResponse(null)),
		)
		await expect(factoryClient(session()).count("everyone")).resolves.toBeUndefined()
	})
})
