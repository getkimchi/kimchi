import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { runSubmissionProcess } from "./process-test-utils.js"
import {
	REPLY_SCHEMA_VERSION,
	REVIEW_REPLY_ALLOWED_ACTIONS,
	type SummaryInput,
	submitFinding,
	submitReply,
	submitSummary,
} from "./store.js"

const NOW = () => new Date("2026-11-17T12:00:00Z")

const paths = (root: string) => ({
	contextDir: join(root, "review-context"),
	outputDir: join(root, "review-output"),
})

describe("review submit store", () => {
	let homeDir: string
	beforeEach(async () => {
		homeDir = mkdtempSync(join(tmpdir(), "kimchi-review-store-"))
		await mkdir(join(homeDir, "review-context"), { recursive: true })
	})
	afterEach(() => rmSync(homeDir, { recursive: true, force: true }))

	it("accepts optional coordination fields and validates their shapes", async () => {
		const input = {
			body: "Fixture body remains unchanged.",
			reviewed: "Examined the changed cancellation logic and ran focused checks.",
			checks: { status: "partial" as const, reason: "The focused check could not start." },
			relevant_tests_failed: false,
			pre_existing: [{ title: "Existing parser limit", path: "legacy.ts", line: 14, note: "The base has this limit." }],
			outside_scope: [{ title: "Adjacent cleanup", path: "docs/usage.md", line: 7, note: "Excluded by the request." }],
			edge_cases: ["Empty input and retry behavior were considered."],
			completion: { reviewers_total: 4, reviewers_finished: 2, reviewers_failed: 1, time_limit_reached: true },
		}
		const context = { ...paths(homeDir), writer: "final", now: NOW }
		expect(await submitSummary(input, context)).toMatchObject({ accepted: true })
		const written = JSON.parse(
			readFileSync(join(homeDir, "review-output", "summary", "final.json"), "utf8"),
		) as typeof input
		expect(written).toMatchObject(input)
	})

	it("accepts an unknown relevant-test outcome", async () => {
		const context = { ...paths(homeDir), writer: "final", now: NOW }
		const checks = {
			status: "unknown" as const,
			reason: "No relevant-test outcome was reported before the review finished.",
		}

		expect(await submitSummary({ body: "Fixture body.", checks }, context)).toMatchObject({ accepted: true })
		const written = JSON.parse(readFileSync(join(homeDir, "review-output", "summary", "final.json"), "utf8"))
		expect(written.checks).toEqual(checks)
	})

	it("omits each empty triage summary list", async () => {
		const context = { ...paths(homeDir), writer: "final", now: NOW }
		expect(
			await submitSummary({ body: "Fixture body.", pre_existing: [], outside_scope: [], edge_cases: [] }, context),
		).toMatchObject({ accepted: true })
		const written = JSON.parse(readFileSync(join(homeDir, "review-output", "summary", "final.json"), "utf8"))
		expect(written).not.toHaveProperty("pre_existing")
		expect(written).not.toHaveProperty("outside_scope")
		expect(written).not.toHaveProperty("edge_cases")
	})

	it("trims triage summary text and accepts exact Unicode and integer limits", async () => {
		const item = {
			title: `  ${"🙂".repeat(80)}  `,
			path: `  ${"p".repeat(512)}  `,
			line: 2_147_483_647,
			note: `  ${"🙂".repeat(500)}  `,
		}
		const context = { ...paths(homeDir), writer: "final", now: NOW }
		expect(
			await submitSummary(
				{ body: "Fixture body.", outside_scope: [item], edge_cases: [`  ${"🙂".repeat(500)}  `] },
				context,
			),
		).toMatchObject({ accepted: true })
		const written = JSON.parse(readFileSync(join(homeDir, "review-output", "summary", "final.json"), "utf8"))
		expect(written.outside_scope).toEqual([
			{
				title: "🙂".repeat(80),
				path: "p".repeat(512),
				line: 2_147_483_647,
				note: "🙂".repeat(500),
			},
		])
		expect(written.edge_cases).toEqual(["🙂".repeat(500)])
	})

	it("accepts exactly 20 items in each triage summary list", async () => {
		const item = { title: "Old issue", path: "old.ts", line: 1, note: "Known limit." }
		const context = { ...paths(homeDir), writer: "final", now: NOW }
		expect(
			await submitSummary(
				{
					body: "Fixture body.",
					pre_existing: Array.from({ length: 20 }, () => item),
					outside_scope: Array.from({ length: 20 }, () => item),
					edge_cases: Array.from({ length: 20 }, (_, index) => `Checked case ${index}.`),
				},
				context,
			),
		).toMatchObject({ accepted: true })
	})

	const validItem = { title: "Old issue", path: "old.ts", line: 1, note: "Known limit." }
	it.each([
		[{ pre_existing: Array.from({ length: 21 }, () => validItem) }, "pre_existing"],
		[{ outside_scope: Array.from({ length: 21 }, () => validItem) }, "outside_scope"],
		[{ edge_cases: Array.from({ length: 21 }, () => "Checked case.") }, "edge_cases"],
		[{ pre_existing: [{ ...validItem, unexpected: true }] }, "unexpected"],
		[{ pre_existing: [{ ...validItem, title: " " }] }, "pre_existing[0].title"],
		[{ pre_existing: [{ ...validItem, title: "🙂".repeat(81) }] }, "pre_existing[0].title"],
		[{ pre_existing: [{ ...validItem, path: "p".repeat(513) }] }, "pre_existing[0].path"],
		[{ pre_existing: [{ ...validItem, note: "🙂".repeat(501) }] }, "pre_existing[0].note"],
		[{ pre_existing: [{ ...validItem, note: "line\nbreak" }] }, "pre_existing[0].note"],
		[{ pre_existing: [{ ...validItem, path: "tab\tseparated" }] }, "pre_existing[0].path"],
		[{ outside_scope: [{ ...validItem, title: "separator\u2028line" }] }, "outside_scope[0].title"],
		[{ outside_scope: [{ ...validItem, note: "nul\0character" }] }, "outside_scope[0].note"],
		[{ pre_existing: [{ ...validItem, line: 0 }] }, "pre_existing[0].line"],
		[{ pre_existing: [{ ...validItem, line: 1.5 }] }, "pre_existing[0].line"],
		[{ pre_existing: [{ ...validItem, line: 2_147_483_648 }] }, "pre_existing[0].line"],
		[{ pre_existing: [{ title: "No line", path: "old.ts", note: "Known limit." }] }, "pre_existing[0].line"],
		[{ edge_cases: [" "] }, "edge_cases[0]"],
		[{ edge_cases: ["🙂".repeat(501)] }, "edge_cases[0]"],
		[{ edge_cases: ["separator\u2029line"] }, "edge_cases[0]"],
		[{ edge_cases: ["control\u0085character"] }, "edge_cases[0]"],
	])("rejects invalid triage summary data %j", async (bad, field) => {
		const result = await submitSummary({ body: "Fixture body.", ...bad } as SummaryInput, {
			...paths(homeDir),
			writer: "final",
			now: NOW,
		})
		expect(result).toMatchObject({ accepted: false, reason: "invalid_field", field })
	})

	it.each([
		[{ reviewed: "x".repeat(351) }, "reviewed"],
		[{ checks: { status: "complete" } }, "checks.status"],
		[{ relevant_tests_failed: "yes" }, "relevant_tests_failed"],
		[
			{ completion: { reviewers_total: 1, reviewers_finished: 1, reviewers_failed: 1, time_limit_reached: false } },
			"completion",
		],
		[
			{ completion: { reviewers_total: 1, reviewers_finished: 1, reviewers_failed: 0, time_limit_reached: "yes" } },
			"completion.time_limit_reached",
		],
	])("rejects an invalid optional coordination field %j", async (bad, field) => {
		const input = { body: "Fixture body.", ...bad } as SummaryInput
		const result = await submitSummary(input, { ...paths(homeDir), writer: "final", now: NOW })
		expect(result).toMatchObject({ accepted: false, reason: "invalid_field", field })
	})

	it("rejects every reply with a clear reason when thread context is absent", async () => {
		const result = await submitReply(
			{ thread_id: "thread-1", body: "Done.", action: "none" },
			{ ...paths(homeDir), writer: "final", now: NOW },
		)
		expect(result).toMatchObject({ accepted: false, reason: "thread_context_missing" })
		expect(result.message).toContain("review-context/comments.json is absent")
		expect(existsSync(join(homeDir, "review-output"))).toBe(false)
	})

	it("enforces reply scope and persists exactly, including the 30-reply cap after a process restart", async () => {
		writeFileSync(
			join(homeDir, "review-context", "comments.json"),
			JSON.stringify({
				schema_version: "review-comments/v1",
				threads: [
					{ thread_id: "ours", is_ours: true, mentions_bot: false },
					{ thread_id: "mention", is_ours: false, mentions_bot: true },
					{
						thread_id: "read-only",
						is_ours: false,
						mentions_bot: false,
						comments: [{ author: "human", role: "author", body: "@review-bot only in the body" }],
					},
				],
			}),
		)
		const context = { ...paths(homeDir), writer: "final", now: NOW }
		const own = await submitReply(
			{
				thread_id: "ours",
				body: "The guard now covers this path.",
				action: "resolve",
				verdict: "fixed",
				evidence_kind: "new_test",
				evidence: "The new regression test failed before and passes at head.",
			},
			context,
		)
		expect(own).toMatchObject({ accepted: true, id: "final-1", seq: 1 })
		const mention = await submitReply(
			{ thread_id: "mention", body: "This is explained by the guard.", action: "none" },
			context,
		)
		expect(mention).toMatchObject({ accepted: true, id: "final-2", seq: 2 })
		expect((await submitReply({ thread_id: "mention", body: "No.", action: "resolve" }, context)).reason).toBe(
			"thread_action_forbidden",
		)
		expect((await submitReply({ thread_id: "read-only", body: "No.", action: "none" }, context)).reason).toBe(
			"thread_out_of_scope",
		)
		expect((await submitReply({ thread_id: "missing", body: "No.", action: "none" }, context)).reason).toBe(
			"thread_not_found",
		)
		expect((await submitReply({ thread_id: "ours", body: "Incomplete.", action: "none" }, context)).field).toBe(
			"verdict",
		)
		expect(
			(await submitReply({ thread_id: "ours", body: "Incomplete.", action: "none", verdict: "unverified" }, context))
				.field,
		).toBe("evidence_kind")
		expect(
			(
				await submitReply(
					{ thread_id: "ours", body: "Incomplete.", action: "none", verdict: "unverified", evidence_kind: "none" },
					context,
				)
			).field,
		).toBe("evidence")
		expect((await submitReply({ thread_id: "mention", body: "Bad action.", action: "delete" }, context)).reason).toBe(
			"invalid_field",
		)

		const readRecords = () =>
			readFileSync(join(homeDir, "review-output", "replies", "final.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		const expectedInitial = [
			{
				schema_version: REPLY_SCHEMA_VERSION,
				id: "final-1",
				writer: "final",
				seq: 1,
				created_at: "2026-11-17T12:00:00Z",
				thread_id: "ours",
				body: "The guard now covers this path.",
				action: "resolve",
				verdict: "fixed",
				evidence_kind: "new_test",
				evidence: "The new regression test failed before and passes at head.",
			},
			{
				schema_version: REPLY_SCHEMA_VERSION,
				id: "final-2",
				writer: "final",
				seq: 2,
				created_at: "2026-11-17T12:00:00Z",
				thread_id: "mention",
				body: "This is explained by the guard.",
				action: "none",
			},
		]
		expect(readRecords()).toEqual(expectedInitial)

		for (let index = 0; index < 28; index += 1) {
			expect(
				(await submitReply({ thread_id: "mention", body: `Reply ${index}`, action: "none" }, context)).accepted,
			).toBe(true)
		}
		const capped = await runSubmissionProcess({
			tool: "submit_reply",
			homeDir,
			input: { thread_id: "mention", body: "One too many.", action: "none" },
		})
		expect(capped.result).toMatchObject({ accepted: false, reason: "cap", count: 30, limit: 30 })
		const expectedAll = [
			...expectedInitial,
			...Array.from({ length: 28 }, (_, index) => ({
				schema_version: REPLY_SCHEMA_VERSION,
				id: `final-${index + 3}`,
				writer: "final",
				seq: index + 3,
				created_at: "2026-11-17T12:00:00Z",
				thread_id: "mention",
				body: `Reply ${index}`,
				action: "none",
			})),
		]
		expect(readRecords()).toEqual(expectedAll)
	})

	function writeReplyThreads(threads: Array<Record<string, unknown>>): void {
		writeFileSync(
			join(homeDir, "review-context", "comments.json"),
			JSON.stringify({ schema_version: "review-comments/v1", threads }),
		)
	}

	function replyContext() {
		return { ...paths(homeDir), writer: "final", now: NOW }
	}

	it("keeps the schema verdict/action table in sync with reply validation", () => {
		const schema = readFileSync(fileURLToPath(new URL("./SCHEMA.md", import.meta.url)), "utf8")
		const table = /\| Verdict \| Allowed actions \|\n\| --- \| --- \|\n((?:\| .+ \|\n)+)/.exec(schema)
		if (!table) throw new Error("SCHEMA.md has no verdict/action table.")
		const documented = Object.fromEntries(
			table[1]
				.trim()
				.split("\n")
				.map((line) => {
					const row = /^\| `([^`]+)` \| ((?:`(?:resolve|reopen|none)`(?:, )?)+) \|$/.exec(line)
					if (!row) throw new Error(`Invalid verdict/action table row: ${line}`)
					return [row[1], row[2].split(", ").map((action) => action.slice(1, -1))]
				}),
		)

		expect(documented).toEqual(REVIEW_REPLY_ALLOWED_ACTIONS)
	})

	it("accepts withdrawn with disproving evidence and resolves an open thread", async () => {
		writeReplyThreads([{ thread_id: "spurious", is_ours: true, mentions_bot: false, resolved: false }])

		const result = await submitReply(
			{
				thread_id: "spurious",
				body: "The earlier finding is withdrawn. The cited guard already rejects the reported input.",
				action: "resolve",
				verdict: "withdrawn",
				evidence_kind: "new_test",
				evidence: "A focused probe at head confirms that the cited call is unreachable with that input.",
			},
			replyContext(),
		)

		expect(result).toMatchObject({ accepted: true, id: "final-1", seq: 1 })
		const record = JSON.parse(readFileSync(join(homeDir, "review-output", "replies", "final.jsonl"), "utf8").trim())
		expect(record).toMatchObject({ verdict: "withdrawn", action: "resolve", evidence_kind: "new_test" })
	})

	it.each([
		{
			name: "an already-resolved own thread",
			thread: { thread_id: "spurious", is_ours: true, mentions_bot: false, resolved: true },
		},
		{
			name: "a mention-only thread",
			thread: { thread_id: "spurious", is_ours: false, mentions_bot: true },
		},
	])("accepts withdrawn with action none on $name", async ({ thread }) => {
		writeReplyThreads([thread])

		const result = await submitReply(
			{
				thread_id: "spurious",
				body: "The earlier finding is withdrawn because the cited call is unreachable.",
				action: "none",
				verdict: "withdrawn",
				evidence_kind: "code_reference",
				evidence: "The guard precedes the cited call at head, so the reported input cannot reach it.",
			},
			replyContext(),
		)

		expect(result).toMatchObject({ accepted: true, id: "final-1", seq: 1 })
		const record = JSON.parse(readFileSync(join(homeDir, "review-output", "replies", "final.jsonl"), "utf8").trim())
		expect(record).toMatchObject({ verdict: "withdrawn", action: "none", evidence_kind: "code_reference" })
	})

	it.each([
		{
			name: "evidence_kind none",
			action: "resolve",
			evidence_kind: "none",
			evidence: "The current code path disproves the claim.",
			field: "evidence_kind",
		},
		{
			name: "empty evidence",
			action: "resolve",
			evidence_kind: "code_reference",
			evidence: "",
			field: "evidence",
		},
		{
			name: "an action other than resolve",
			action: "none",
			evidence_kind: "code_reference",
			evidence: "The current code path disproves the claim.",
			field: "action",
		},
	])("rejects withdrawn with $name", async ({ action, evidence_kind, evidence, field }) => {
		writeReplyThreads([{ thread_id: "spurious", is_ours: true, mentions_bot: false, resolved: false }])

		const result = await submitReply(
			{
				thread_id: "spurious",
				body: "The earlier finding is withdrawn because the cited call is unreachable.",
				action,
				verdict: "withdrawn",
				evidence_kind,
				evidence,
			},
			replyContext(),
		)

		expect(result).toMatchObject({ accepted: false, reason: "invalid_field", field })
		expect(result.message).toContain("withdrawn")
	})

	it("requires disproving evidence for withdrawn on mention-only replies", async () => {
		writeReplyThreads([{ thread_id: "mention", is_ours: false, mentions_bot: true }])

		const result = await submitReply(
			{
				thread_id: "mention",
				body: "The earlier finding is withdrawn because the cited call is unreachable.",
				action: "none",
				verdict: "withdrawn",
				evidence_kind: "none",
				evidence: "",
			},
			replyContext(),
		)

		expect(result).toMatchObject({ accepted: false, reason: "invalid_field", field: "evidence_kind" })
		expect(existsSync(join(homeDir, "review-output"))).toBe(false)
	})

	it.each([
		{ verdict: "not_fixed", action: "resolve", resolved: false },
		{ verdict: "partially_fixed", action: "resolve", resolved: false },
		{ verdict: "regressed", action: "resolve", resolved: false },
		{ verdict: "fixed", action: "reopen", resolved: true },
		{ verdict: "no_longer_applicable", action: "reopen", resolved: true },
		{ verdict: "withdrawn", action: "reopen", resolved: true },
		{ verdict: "unverified", action: "resolve", resolved: false },
		{ verdict: "unverified", action: "reopen", resolved: true },
	] as const)("rejects $verdict with action $action", async ({ verdict, action, resolved }) => {
		writeReplyThreads([{ thread_id: "mine", is_ours: true, mentions_bot: false, resolved }])

		const result = await submitReply(
			{
				thread_id: "mine",
				body: "The current head evidence determines this verdict.",
				action,
				verdict,
				evidence_kind: "new_test",
				evidence: "A focused probe at head supports this verdict.",
			},
			replyContext(),
		)

		expect(result).toMatchObject({ accepted: false, reason: "invalid_field", field: "action" })
		expect(existsSync(join(homeDir, "review-output"))).toBe(false)
	})

	it("accepts an unverified verdict without changing thread state", async () => {
		writeReplyThreads([{ thread_id: "mine", is_ours: true, mentions_bot: false, resolved: false }])

		const result = await submitReply(
			{
				thread_id: "mine",
				body: "The available evidence cannot decide whether the finding remains.",
				action: "none",
				verdict: "unverified",
				evidence_kind: "none",
				evidence: "",
			},
			replyContext(),
		)

		expect(result).toMatchObject({ accepted: true, id: "final-1", seq: 1 })
	})

	it("treats null resolved state as open and accepts resolve", async () => {
		writeReplyThreads([{ thread_id: "mine", is_ours: true, mentions_bot: false, resolved: null }])

		const result = await submitReply(
			{
				thread_id: "mine",
				body: "The finding is fixed at head.",
				action: "resolve",
				verdict: "fixed",
				evidence_kind: "new_test",
				evidence: "The regression test now passes.",
			},
			replyContext(),
		)

		expect(result).toMatchObject({ accepted: true, id: "final-1", seq: 1 })
	})

	it("rejects reopen on an open thread and resolve on a resolved thread", async () => {
		writeReplyThreads([
			{ thread_id: "open", is_ours: true, mentions_bot: false, resolved: false },
			{ thread_id: "resolved", is_ours: true, mentions_bot: false, resolved: true },
		])

		const reopen = await submitReply(
			{
				thread_id: "open",
				body: "The finding remains present at head.",
				action: "reopen",
				verdict: "not_fixed",
				evidence_kind: "code_reference",
				evidence: "The cited branch still lacks the guard.",
			},
			replyContext(),
		)
		expect(reopen).toMatchObject({ accepted: false, reason: "invalid_field", field: "action" })
		expect(reopen.message).toContain("reopen")
		expect(reopen.message).toContain("resolved")

		const resolve = await submitReply(
			{
				thread_id: "resolved",
				body: "The finding is fixed at head.",
				action: "resolve",
				verdict: "fixed",
				evidence_kind: "new_test",
				evidence: "The regression test now passes.",
			},
			replyContext(),
		)
		expect(resolve).toMatchObject({ accepted: false, reason: "invalid_field", field: "action" })
		expect(resolve.message).toContain("resolve")
		expect(resolve.message).toContain("open")
	})

	it("requires new evidence to reopen a resolved thread and accepts a supported reopen", async () => {
		writeReplyThreads([{ thread_id: "resolved", is_ours: true, mentions_bot: false, resolved: true }])
		const base = {
			thread_id: "resolved",
			body: "A new head probe shows that the problem is present again.",
			action: "reopen",
			verdict: "not_fixed",
		} as const

		const withoutEvidence = await submitReply({ ...base, evidence_kind: "none", evidence: "" }, replyContext())
		expect(withoutEvidence).toMatchObject({ accepted: false, reason: "invalid_field", field: "evidence_kind" })
		expect(withoutEvidence.message).toContain("Reopening")
		expect(withoutEvidence.message).toContain("new evidence")

		const emptyEvidence = await submitReply({ ...base, evidence_kind: "code_reference", evidence: " " }, replyContext())
		expect(emptyEvidence).toMatchObject({ accepted: false, reason: "invalid_field", field: "evidence" })
		expect(emptyEvidence.message).toContain("Reopening")

		const reopened = await submitReply(
			{
				...base,
				evidence_kind: "new_test",
				evidence: "A new probe fails at the current head on the changed line.",
			},
			replyContext(),
		)
		expect(reopened).toMatchObject({ accepted: true, id: "final-1", seq: 1 })
	})

	it.each([
		null,
		[],
		42,
		{},
		{ threads: [] },
		{ schema_version: "review-comments/v2", threads: [] },
		{ schema_version: "review-comments/v1" },
		{ schema_version: "review-comments/v1", threads: null },
		{ schema_version: "review-comments/v1", threads: [null] },
		{ schema_version: "review-comments/v1", threads: [[null]] },
		{
			schema_version: "review-comments/v1",
			threads: [{ id: "remote", ours: true, bot_mentioned: true }],
		},
		{
			schema_version: "review-comments/v1",
			threads: [{ thread_id: null, is_ours: true, mentions_bot: false }],
		},
		{
			schema_version: "review-comments/v1",
			threads: [{ thread_id: "mine", is_ours: true }],
		},
		{
			schema_version: "review-comments/v1",
			threads: [{ thread_id: "mine", is_ours: "true", mentions_bot: false }],
		},
		{
			schema_version: "review-comments/v1",
			threads: [{ thread_id: "mine", is_ours: true, mentions_bot: false, resolved: "yes" }],
		},
		{
			schema_version: "review-comments/v1",
			threads: [{ thread_id: "mention", is_ours: false, mentions_bot: "yes" }],
		},
	])("rejects malformed reply context %# without writing output", async (comments) => {
		writeFileSync(join(homeDir, "review-context", "comments.json"), JSON.stringify(comments))
		const result = await submitReply(
			{ thread_id: "mine", body: "Done.", action: "none" },
			{ ...paths(homeDir), writer: "final", now: NOW },
		)
		expect(result).toMatchObject({ accepted: false, reason: "invalid_context" })
		expect(readdirSync(homeDir)).not.toContain("review-output")
	})

	it("keeps final at 50 while honoring a lower limit for other writers", async () => {
		const finding = {
			path: "local.ts",
			line: 1,
			title: "A local finding",
			description: "A local finding.",
			explanation: "Static inspection supports this local fixture finding.",
			suggestion: "Fix it.",
			priority: "P2" as const,
			type: "bug" as const,
		}
		const finalContext = { ...paths(homeDir), writer: "final", writerLimit: 1, now: NOW }
		expect((await submitFinding(finding, finalContext)).accepted).toBe(true)
		expect((await submitFinding(finding, finalContext)).accepted).toBe(true)
		const otherContext = { ...paths(homeDir), writer: "correctness", writerLimit: 1, now: NOW }
		expect((await submitFinding(finding, otherContext)).accepted).toBe(true)
		expect(await submitFinding(finding, otherContext)).toMatchObject({
			accepted: false,
			reason: "cap",
			count: 1,
			limit: 1,
		})
	})

	it("rejects an unsupported anchor-map schema without writing output", async () => {
		writeFileSync(
			join(homeDir, "review-context", "commentable-lines.json"),
			JSON.stringify({ schema_version: "future/v9", files: {} }),
		)
		const result = await submitFinding(
			{
				path: "main.go",
				line: 1,
				title: "Unknown schema",
				description: "Unknown schema.",
				explanation: "Static inspection supports this schema fixture.",
				suggestion: "Stop.",
				priority: "P2",
				type: "bug",
			},
			{ ...paths(homeDir), writer: "final", now: NOW },
		)
		expect(result).toMatchObject({ accepted: false, reason: "invalid_context", field: "schema_version" })
		expect(existsSync(join(homeDir, "review-output"))).toBe(false)
	})

	it("rejects NUL in finding, summary, gap, and reply fields", async () => {
		writeFileSync(
			join(homeDir, "review-context", "comments.json"),
			JSON.stringify({
				schema_version: "review-comments/v1",
				threads: [{ thread_id: "mention", is_ours: false, mentions_bot: true }],
			}),
		)
		const finding = await submitFinding(
			{
				path: "main.go",
				line: 1,
				title: "NUL fixture",
				description: "bad\0description",
				explanation: "Static inspection supports this NUL fixture.",
				suggestion: "Stop.",
				priority: "P2",
				type: "bug",
			},
			{ ...paths(homeDir), writer: "final", now: NOW },
		)
		expect(finding).toMatchObject({ accepted: false, reason: "invalid_field", field: "description" })
		const summary = await submitSummary(
			{ body: "body", environment_gaps: [{ kind: "missing_tool", name: "bad\0tool", note: "missing" }] },
			{ ...paths(homeDir), writer: "final", now: NOW },
		)
		expect(summary).toMatchObject({ accepted: false, reason: "invalid_field", field: "environment_gaps[0].name" })
		const reply = await submitReply(
			{ thread_id: "mention", body: "bad\0body", action: "none" },
			{ ...paths(homeDir), writer: "final", now: NOW },
		)
		expect(reply).toMatchObject({ accepted: false, reason: "invalid_field", field: "body" })
	})
})
