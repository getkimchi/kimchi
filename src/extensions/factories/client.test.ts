import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { type Detail, factoryClient, notEnabledMessage, signInMessage } from "./client.js"
import { shortTime } from "./results.js"

const BASE = "https://api.example.test"
const ORG = "00000000-0000-4000-8000-000000000001"
const RUN_ID = "00000000-0000-4000-8000-000000000010"
const ANSWER_TIME = "2030-01-02T03:04:05Z"

const rawRun = {
	id: RUN_ID,
	factoryAlias: "testOrg",
	pipeline: "ship",
	currentStage: "Team_PR-watch",
	status: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
	revision: "rev-1",
	updateTime: "2030-01-02T02:03:04Z",
	issue: { key: "TEST-7", summary: "Tighten checklist" },
	stageProgress: [{ stage: "Team_PR-watch", state: "FACTORY_STAGE_STATE_AWAITING_INPUT" }],
	stageAttempts: [
		{
			stage: "verify",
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
		stage: "Team_PR-watch",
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
			stage: "Team_PR-watch",
			attempt: 1,
			occurTime: "2030-01-02T02:03:00Z",
		},
	],
}

const selected: Detail = {
	id: RUN_ID,
	task: "TEST-7",
	title: "Tighten checklist",
	factory: "testOrg",
	flow: "ship",
	stage: "Team_PR-watch",
	status: "paused-for-audit",
	status_enum: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
	update_time: "2030-01-02T02:03:04Z",
	need: "",
	allowed_actions: [{ action: "approve" }, { action: "decline", next_stage: "Plan_it" }],
	pending_approval: { id: "visit-2", stage: "Team_PR-watch" },
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

afterEach(() => {
	vi.restoreAllMocks()
	delete process.env.KIMCHI_FACTORY_API_URL
	delete process.env.KIMCHI_FACTORY_ORG_ID
})

describe("factory client (direct REST API)", () => {
	it("resolves org via verifyApiKey once and caches it across list, get, pipeline and step", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(jsonResponse({ organizationId: ORG }))
			.mockResolvedValueOnce(jsonResponse({ items: [rawRun], nextPageCursor: "cursor-2" }))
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
					],
				}),
			)

		const client = factoryClient(createCommandContext(), {
			fetch: fetchMock,
			baseUrl: BASE,
			getToken: async () => "tok-1",
		})

		const page = await client.list()
		expect(page.next_cursor).toBe("cursor-2")
		expect(page.runs).toEqual([
			{
				id: RUN_ID,
				task: "TEST-7",
				title: "Tighten checklist",
				factory: "testOrg",
				flow: "ship",
				stage: "Team_PR-watch",
				status: "paused-for-audit",
				status_enum: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
				update_time: "2030-01-02T02:03:04Z",
			},
		])

		const detail = await client.get(RUN_ID)
		expect(detail.work_stages).toEqual(["One", "Two"])
		expect(detail.allowed_actions).toEqual([{ action: "approve" }, { action: "decline", next_stage: "Plan_it" }])
		// Failed checks are sorted before passing checks.
		expect(detail.pending_approval?.checks?.items.map((c) => c.name)).toEqual(["tests", "lint"])
		expect(detail.history?.[0]?.sentence).toBe("Approval requested.")
		expect(detail.attempts?.[0]).toMatchObject({
			stage: "verify",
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
			id: "art-1",
			can_open: true,
			decision: { decision: "approve", answered_by: "reviewer" },
		})
		expect(step.items[0]).not.toHaveProperty("preview")
		expect(step.items[1]).not.toHaveProperty("id")

		const urls = fetchMock.mock.calls.map(([u]) => String(u))
		expect(urls).toEqual([
			`${BASE}/ai-optimizer/v1beta/api-keys:verify`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs?page.limit=25&sort.field=status`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs/${RUN_ID}`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factories/testOrg/pipelines/ship?revision=rev-1`,
			`${BASE}/application-automation/v1alpha/organizations/${ORG}/factory-runs/${RUN_ID}/stages/verify/attempts/1/result?view=FACTORY_STAGE_RESULT_VIEW_SUMMARY`,
		])
		// Bearer token sent on every call.
		for (const [, init] of fetchMock.mock.calls) {
			const auth = new Headers(init?.headers).get("Authorization")
			expect(auth).toBe("Bearer tok-1")
		}
	})

	it("still loads run detail when best-effort pipeline fetch fails and handles missing optional fields", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(
				jsonResponse({
					id: RUN_ID,
					factoryAlias: "testOrg",
					pipeline: "ship",
					revision: "rev-2",
					status: "FACTORY_RUN_STATUS_FAILED",
					stop: {
						stage: "verify",
						attempt: 2,
						result: "FACTORY_STOP_RESULT_STAGE_FAILED",
						explanation: "exit code 1: lint failed",
					},
				}),
			)
			.mockResolvedValueOnce(jsonResponse({ message: "not found" }, 404))

		const client = factoryClient(createCommandContext(), {
			fetch: fetchMock,
			baseUrl: BASE,
			organizationId: ORG,
			getToken: async () => "tok-1",
		})
		const detail = await client.get(RUN_ID)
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
		const client = factoryClient(createCommandContext(), {
			fetch: fetchMock,
			baseUrl: BASE,
			organizationId: ORG,
			getToken: async () => "tok-1",
		})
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

		const client = factoryClient(createCommandContext(), {
			fetch: fetchMock,
			baseUrl: BASE,
			organizationId: ORG,
			getToken: async () => "tok-1",
		})

		expect(await client.answer("restart", selected)).toBe("Already restarted as next-run.")
		await expect(client.answer("restart", selected)).rejects.toThrow("verify its successor")
		await expect(client.answer("decline", selected)).rejects.toThrow("verify its recorded answer")
		await expect(client.answer("approve", selected)).rejects.toThrow("verify its recorded answer")
		await expect(client.answer("approve", { ...selected, pending_approval: undefined })).rejects.toThrow(
			"Read the current approval",
		)
	})

	it("surfaces clean actionable messages for sign-in, 401/403 non-enabled org, conflicts, 5xx and network failures", async () => {
		const unauthClient = factoryClient(createCommandContext(), {
			fetch: vi.fn(),
			baseUrl: BASE,
			organizationId: ORG,
			getToken: async () => undefined,
		})
		await expect(unauthClient.list()).rejects.toThrow(signInMessage)

		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(jsonResponse({ message: "unauthenticated" }, 401))
			.mockResolvedValueOnce(jsonResponse({ message: "organization is not allowed to read factory runs" }, 403))
			.mockResolvedValueOnce(jsonResponse({ message: "factory synchronization is disabled" }, 400))
			.mockResolvedValueOnce(
				jsonResponse({ message: "This approval was already answered. Refresh to see who answered." }, 409),
			)
			.mockResolvedValueOnce(jsonResponse({ message: "internal error" }, 500))
			.mockRejectedValueOnce(new TypeError("fetch failed"))

		const client = factoryClient(createCommandContext(), {
			fetch: fetchMock,
			baseUrl: BASE,
			organizationId: ORG,
			getToken: async () => "tok-1",
		})

		await expect(client.list()).rejects.toThrow(signInMessage)
		await expect(client.list()).rejects.toThrow(notEnabledMessage)
		await expect(client.list()).rejects.toThrow(notEnabledMessage)
		await expect(client.answer("approve", selected)).rejects.toThrow("already answered")
		await expect(client.answer("restart", selected)).rejects.toThrow("did not confirm")
		await expect(client.list()).rejects.toThrow("Could not reach the factory server")
	})

	it("uses modelRegistry.getApiKeyForProvider for OAuth refresh and rejects non-loopback http endpoints", async () => {
		const ctx = createCommandContext()
		vi.mocked(ctx.modelRegistry.getApiKeyForProvider).mockResolvedValue("refreshed-oauth-token")
		const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(jsonResponse({ items: [] }))

		const client = factoryClient(ctx, {
			fetch: fetchMock,
			baseUrl: "http://127.0.0.1:41234",
			organizationId: ORG,
		})
		expect(await client.list()).toEqual({ runs: [] })
		expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer refreshed-oauth-token")

		const insecure = factoryClient(ctx, {
			fetch: fetchMock,
			baseUrl: "http://example.test",
			organizationId: ORG,
			getToken: async () => "tok-1",
		})
		await expect(insecure.list()).rejects.toThrow("endpoint is not configured")
	})
})
