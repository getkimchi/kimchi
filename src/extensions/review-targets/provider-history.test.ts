import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { credential, githubGraphQL, pages, requestJSON } from "../pull-request-status/provider-api.js"
import { emptyChangeContext } from "./change-context.js"
import {
	collectProviderHistory,
	REVIEW_HISTORY_COMMENT_BYTES,
	REVIEW_HISTORY_DOCUMENT_BYTES,
	writeLocalProviderHistory,
} from "./provider-history.js"
import type { ProviderReviewRequest, ResolvedReviewScope } from "./types.js"

vi.mock("../pull-request-status/provider-api.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../pull-request-status/provider-api.js")>()),
	credential: vi.fn(),
	pages: vi.fn(),
	requestJSON: vi.fn(),
}))

const github: ProviderReviewRequest = {
	kind: "pull-request",
	provider: "github",
	host: "github.com",
	project: "owner/repository",
	number: 42,
	url: "https://github.com/owner/repository/pull/42",
	fetch: false,
}
const gitlab: ProviderReviewRequest = {
	kind: "pull-request",
	provider: "gitlab",
	host: "gitlab.example.test",
	project: "group/repository",
	number: 7,
	url: "https://gitlab.example.test/group/repository/-/merge_requests/7",
	fetch: false,
}

function graphqlResponse(value: unknown) {
	return { value, headers: new Headers(), url: githubGraphQL("github.com"), bytes: 0 }
}

function thread(id: string, createdAt: string, bodies: string[]) {
	const comments = bodies.map((body, index) => ({
		id: `${id}-comment-${index}`,
		body,
		createdAt: index === 0 ? createdAt : "2026-01-02T00:00:00.000Z",
		author: { login: index === 0 ? "reviewer" : "author", __typename: "User" },
		authorAssociation: index === 0 ? "MEMBER" : "NONE",
	}))
	return {
		id,
		isResolved: true,
		isOutdated: false,
		path: "src/file.ts",
		line: 12,
		originalLine: 10,
		firstComments: { nodes: comments.slice(0, 1) },
		lastComments: { totalCount: comments.length, nodes: comments.slice(1) },
	}
}

function githubValue(nodes: unknown[], hasNextPage = false, endCursor: string | null = null) {
	return {
		data: {
			repository: {
				pullRequest: {
					author: { login: "author" },
					reviewThreads: { nodes, pageInfo: { hasNextPage, endCursor } },
				},
			},
		},
	}
}

describe("provider review history", () => {
	let sandbox: string

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "review-provider-history-"))
		vi.mocked(credential).mockResolvedValue("host-token")
		vi.mocked(pages).mockResolvedValue([])
	})

	afterEach(() => {
		vi.clearAllMocks()
		rmSync(sandbox, { recursive: true, force: true })
	})

	it("normalizes GitHub threads, roles, replies, and top-level review bodies", async () => {
		vi.mocked(requestJSON).mockResolvedValue(
			graphqlResponse(githubValue([thread("thread-1", "2026-01-01T00:00:00.000Z", ["Finding", "Answer"])])),
		)
		vi.mocked(pages).mockResolvedValue([
			{
				id: 99,
				body: "Overall review",
				submitted_at: "2026-01-03T00:00:00.000Z",
				author_association: "MEMBER",
				user: { login: "review-bot[bot]", type: "Bot" },
			},
		])
		const result = await collectProviderHistory(github)
		const document = JSON.parse(result.contents)
		expect(document.schema_version).toBe("review-comments/v1")
		expect(document.threads).toHaveLength(2)
		expect(document.threads[0]).toMatchObject({
			thread_id: "provider-review:99",
			top_level: true,
			path: null,
			line: null,
			original_line: null,
			is_ours: false,
			mentions_bot: false,
			comments: [{ author: "review-bot[bot]", role: "bot", body: "Overall review" }],
		})
		expect(document.threads[1]).toMatchObject({
			thread_id: "thread-1",
			path: "src/file.ts",
			line: 12,
			original_line: 10,
			resolved: true,
			outdated: false,
			comments: [
				{ author: "reviewer", role: "reviewer", body: "Finding" },
				{ author: "author", role: "author", body: "Answer" },
			],
		})
		expect(credential).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "github", host: "github.com", name: "owner/repository" }),
			expect.any(AbortSignal),
			expect.any(Number),
			expect.any(Map),
		)
	})

	it("paginates GitHub review threads with the supplied cursor", async () => {
		vi.mocked(requestJSON)
			.mockResolvedValueOnce(graphqlResponse(githubValue([], true, "cursor-1")))
			.mockResolvedValueOnce(graphqlResponse(githubValue([])))
		await collectProviderHistory(github)
		expect(requestJSON).toHaveBeenCalledTimes(2)
		expect(vi.mocked(requestJSON).mock.calls[1][4]?.variables).toMatchObject({ after: "cursor-1", number: 42 })
	})

	it("retains the initial GitLab finding and latest replies while filtering system notes", async () => {
		vi.mocked(pages).mockImplementation(async (_repository, url) => {
			expect(url.pathname).toBe("/api/v4/projects/group%2Frepository/merge_requests/7/discussions")
			return [
				{
					id: "diff-thread",
					notes: [
						{ id: 0, system: true, body: "system" },
						...Array.from({ length: 60 }, (_, index) => ({
							id: index + 1,
							type: "DiffNote",
							body: index === 0 ? "x".repeat(REVIEW_HISTORY_COMMENT_BYTES + 100) : `note-${index}`,
							created_at: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
							resolved: index === 0,
							author: { username: "reviewer", bot: false },
							position: { new_path: "src/a.ts", new_line: 8, old_line: 6 },
						})),
					],
				},
				{
					id: "general-thread",
					notes: [{ id: 100, body: "General review", created_at: "2026-01-02T00:00:00.000Z", author: null }],
				},
			]
		})
		const result = await collectProviderHistory(gitlab)
		const document = JSON.parse(result.contents)
		const diff = document.threads.find((entry: { thread_id: string }) => entry.thread_id === "diff-thread")
		expect(diff.comments).toHaveLength(50)
		expect(diff.comments[0].body).toContain("[truncated by review context]")
		expect(Buffer.byteLength(diff.comments[0].body)).toBe(REVIEW_HISTORY_COMMENT_BYTES)
		expect(diff.comments.at(-1).body).toBe("note-59")
		expect(diff.comments.some((comment: { body: string }) => comment.body === "note-10")).toBe(false)
		expect(diff).toMatchObject({ path: "src/a.ts", line: 8, original_line: 6, resolved: true, outdated: false })
		const general = document.threads.find((entry: { thread_id: string }) => entry.thread_id === "general-thread")
		expect(general).toMatchObject({
			path: null,
			line: null,
			original_line: null,
			comments: [{ author: "unknown", role: "participant", body: "General review" }],
		})
		expect(result.droppedComments).toBe(10)
		expect(
			document.threads.every(
				(entry: { is_ours: boolean; mentions_bot: boolean }) => !entry.is_ours && !entry.mentions_bot,
			),
		).toBe(true)
	})

	it("preserves GitLab author roles and provider resolved/outdated fields", async () => {
		vi.mocked(requestJSON).mockResolvedValue(graphqlResponse({ author: { username: "mr-author" } }))
		vi.mocked(pages).mockResolvedValue([
			{
				id: "current-deleted-line",
				notes: [
					{
						id: 1,
						type: "DiffNote",
						body: "Author explanation",
						created_at: "2026-01-01T00:00:00.000Z",
						resolved: false,
						outdated: false,
						author: { username: "mr-author", bot: false },
						position: { old_path: "src/a.ts", new_path: "src/a.ts", old_line: 6, new_line: null },
					},
				],
			},
			{
				id: "provider-outdated",
				notes: [
					{
						id: 2,
						type: "DiffNote",
						body: "Reviewer finding",
						created_at: "2026-01-02T00:00:00.000Z",
						resolved: true,
						outdated: true,
						author: { username: "reviewer", bot: false },
						position: { new_path: "src/a.ts", old_line: 8, new_line: 9 },
					},
				],
			},
		])
		const result = await collectProviderHistory(gitlab)
		const threads = JSON.parse(result.contents).threads
		expect(threads).toEqual([
			expect.objectContaining({
				thread_id: "provider-outdated",
				resolved: true,
				outdated: true,
				comments: [expect.objectContaining({ author: "reviewer", role: "reviewer" })],
			}),
			expect.objectContaining({
				thread_id: "current-deleted-line",
				resolved: false,
				outdated: false,
				comments: [expect.objectContaining({ author: "mr-author", role: "author" })],
			}),
		])
		expect(requestJSON).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "gitlab" }),
			expect.objectContaining({ pathname: "/api/v4/projects/group%2Frepository/merge_requests/7" }),
			expect.any(AbortSignal),
			expect.any(Number),
		)
	})

	it("drops oldest threads to enforce the 1 MiB document bound", async () => {
		const bodies = Array.from({ length: 50 }, () => "x".repeat(REVIEW_HISTORY_COMMENT_BYTES))
		vi.mocked(requestJSON).mockResolvedValue(
			graphqlResponse(
				githubValue([
					thread("older", "2025-01-01T00:00:00.000Z", bodies),
					thread("newer", "2026-01-01T00:00:00.000Z", bodies),
				]),
			),
		)
		const result = await collectProviderHistory(github)
		expect(Buffer.byteLength(result.contents)).toBeLessThanOrEqual(REVIEW_HISTORY_DOCUMENT_BYTES)
		expect(JSON.parse(result.contents).threads).toHaveLength(1)
		expect(JSON.parse(result.contents).threads[0].thread_id).toBe("newer")
		expect(result.droppedThreads).toBe(1)
	})

	it("omits the optional file and records a nonfatal internal note on provider failure", async () => {
		vi.mocked(requestJSON).mockRejectedValue(new Error("network unavailable"))
		const scope = { contextDir: sandbox, changeContext: emptyChangeContext("local") } as ResolvedReviewScope
		await expect(writeLocalProviderHistory(scope, github)).resolves.toBeUndefined()
		expect(existsSync(join(sandbox, "comments.json"))).toBe(false)
		expect(scope.changeContext?.note).toMatch(/history was unavailable/)
	})

	it("writes fetched history through the local context lifecycle", async () => {
		vi.mocked(requestJSON).mockResolvedValue(graphqlResponse(githubValue([])))
		const scope = { contextDir: sandbox, changeContext: emptyChangeContext("local") } as ResolvedReviewScope
		await writeLocalProviderHistory(scope, github)
		expect(JSON.parse(readFileSync(join(sandbox, "comments.json"), "utf8"))).toEqual({
			schema_version: "review-comments/v1",
			threads: [],
		})
		expect(scope.changeContext).toMatchObject({ sources: ["history"], files: { comments: "written" } })
	})
})
