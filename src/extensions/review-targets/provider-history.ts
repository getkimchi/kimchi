import { utf8Prefix } from "../../shared/utf8-prefix.js"
import { api, credential, githubGraphQL, pages, requestJSON } from "../pull-request-status/provider-api.js"
import type { Repository } from "../pull-request-status/provider-records.js"
import {
	emptyChangeContext,
	noteChangeContext,
	sanitizeReviewContextText,
	truncateReviewContext,
} from "./change-context.js"
import { writeReviewContextFile } from "./context-files.js"
import { sanitizeReviewDisplayText } from "./provider-url.js"
import type { ProviderReviewRequest, ResolvedReviewScope } from "./types.js"

export const REVIEW_HISTORY_THREADS = 100
export const REVIEW_HISTORY_COMMENTS = 50
export const REVIEW_HISTORY_COMMENT_BYTES = 16 * 1024
export const REVIEW_HISTORY_DOCUMENT_BYTES = 1024 * 1024
const REVIEW_HISTORY_TIMEOUT_MS = 30_000
const GITHUB_HISTORY_PAGES = 10

export type ProviderHistoryRequest = Pick<ProviderReviewRequest, "provider" | "host" | "project" | "number">
type ReviewRole = "reviewer" | "author" | "bot" | "participant"

interface HistoryComment {
	author: string
	role: ReviewRole
	body: string
}

interface HistoryThread {
	thread_id: string
	path: string | null
	line: number | null
	original_line: number | null
	resolved: boolean
	outdated: boolean
	comments: HistoryComment[]
	is_ours: false
	mentions_bot: false
	top_level?: true
}

interface DatedThread {
	thread: HistoryThread
	createdAt: number
	order: number
}

export interface ProviderHistoryDocument {
	contents: string
	droppedThreads: number
	droppedComments: number
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function rows(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.filter(object) : []
}

function text(value: unknown): string {
	return typeof value === "string" ? value : ""
}

function line(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null
}

function timestamp(value: unknown): number {
	const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN
	return Number.isFinite(parsed) ? parsed : 0
}

function body(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined
	try {
		return truncateReviewContext(sanitizeReviewContextText(value), REVIEW_HISTORY_COMMENT_BYTES).text
	} catch {
		return undefined
	}
}

function author(value: unknown): string {
	const login = object(value) ? text(value.login || value.username) : ""
	return login ? utf8Prefix(sanitizeReviewDisplayText(login), 255) || "unknown" : "unknown"
}

function githubComment(value: unknown, pullAuthor: string, association?: unknown): HistoryComment | undefined {
	if (!object(value)) return undefined
	const commentBody = body(value.body)
	if (!commentBody) return undefined
	const actor = object(value.author) ? value.author : object(value.user) ? value.user : undefined
	const login = author(actor)
	const bot = text(actor?.__typename) === "Bot" || text(actor?.type) === "Bot" || /\[bot\]$/i.test(login)
	const relation = text(association ?? value.authorAssociation)
	return {
		author: login,
		role: bot
			? "bot"
			: login !== "unknown" && login === pullAuthor
				? "author"
				: ["OWNER", "MEMBER", "COLLABORATOR"].includes(relation)
					? "reviewer"
					: "participant",
		body: commentBody,
	}
}

function capComments<T>(values: readonly T[], key: (value: T) => string): { values: T[]; dropped: number } {
	const initial = values[0]
	const latest = values.slice(-(REVIEW_HISTORY_COMMENTS - 1))
	const seen = new Set<string>()
	const retained = [...(initial ? [initial] : []), ...latest].filter((value) => {
		const identity = key(value)
		if (seen.has(identity)) return false
		seen.add(identity)
		return true
	})
	return { values: retained.slice(0, REVIEW_HISTORY_COMMENTS), dropped: Math.max(0, values.length - retained.length) }
}

function thread(
	threadId: string,
	path: unknown,
	currentLine: unknown,
	originalLine: unknown,
	resolved: boolean,
	outdated: boolean,
	comments: HistoryComment[],
	topLevel = false,
): HistoryThread | undefined {
	if (!threadId || comments.length === 0) return undefined
	return {
		thread_id: utf8Prefix(threadId, 256),
		path: typeof path === "string" && path ? path : null,
		line: line(currentLine),
		original_line: line(originalLine),
		resolved,
		outdated,
		comments,
		is_ours: false,
		mentions_bot: false,
		...(topLevel ? { top_level: true as const } : {}),
	}
}

function serializeHistory(values: DatedThread[], droppedComments: number): ProviderHistoryDocument {
	values.sort((left, right) => right.createdAt - left.createdAt || left.order - right.order)
	let droppedThreads = Math.max(0, values.length - REVIEW_HISTORY_THREADS)
	let retained = values.slice(0, REVIEW_HISTORY_THREADS)
	let contents = `${JSON.stringify({ schema_version: "review-comments/v1", threads: retained.map((entry) => entry.thread) }, null, 2)}\n`
	while (Buffer.byteLength(contents) > REVIEW_HISTORY_DOCUMENT_BYTES && retained.length > 0) {
		retained = retained.slice(0, -1)
		droppedThreads += 1
		contents = `${JSON.stringify({ schema_version: "review-comments/v1", threads: retained.map((entry) => entry.thread) }, null, 2)}\n`
	}
	if (Buffer.byteLength(contents) > REVIEW_HISTORY_DOCUMENT_BYTES)
		throw new Error("Provider review history exceeds its document bound.")
	return { contents, droppedThreads, droppedComments }
}

const GITHUB_HISTORY_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
	repository(owner:$owner,name:$name){pullRequest(number:$number){author{login} reviewThreads(first:100,after:$after){
		nodes{id isResolved isOutdated path line originalLine
			firstComments:comments(first:1){nodes{...ReviewComment}}
			lastComments:comments(last:49){totalCount nodes{...ReviewComment}}}
		pageInfo{hasNextPage endCursor}
	}}}
}
fragment ReviewComment on PullRequestReviewComment {id body createdAt author{login __typename} authorAssociation}`

async function githubHistory(
	repository: Repository,
	request: ProviderHistoryRequest,
	signal: AbortSignal,
	deadline: number,
): Promise<ProviderHistoryDocument> {
	const [owner, name] = request.project.split("/")
	const values: DatedThread[] = []
	let after: string | null = null
	let pullAuthor = ""
	let droppedComments = 0
	for (let page = 0; page < GITHUB_HISTORY_PAGES; page += 1) {
		const result = await requestJSON(repository, githubGraphQL(repository.host), signal, deadline, {
			query: GITHUB_HISTORY_QUERY,
			variables: { owner, name, number: request.number, after },
		})
		const pull =
			object(result.value) && object(result.value.data) && object(result.value.data.repository)
				? result.value.data.repository.pullRequest
				: undefined
		if (!object(pull) || !object(pull.reviewThreads)) throw new Error("GitHub review history has an unexpected shape.")
		pullAuthor ||= author(pull.author)
		for (const value of rows(pull.reviewThreads.nodes)) {
			const firstConnection: Record<string, unknown> = object(value.firstComments) ? value.firstComments : {}
			const lastConnection: Record<string, unknown> = object(value.lastComments) ? value.lastComments : {}
			const first = rows(firstConnection.nodes)
			const last = rows(lastConnection.nodes)
			const raw = [...first, ...last]
			const normalized = raw.flatMap((comment) => {
				const parsed = githubComment(comment, pullAuthor)
				return parsed
					? [
							{
								key: text(comment.id) || `${text(comment.createdAt)}:${JSON.stringify(parsed)}`,
								comment: parsed,
								createdAt: timestamp(comment.createdAt),
							},
						]
					: []
			})
			const capped = capComments(normalized, (comment) => comment.key)
			const total = typeof lastConnection.totalCount === "number" ? lastConnection.totalCount : normalized.length
			droppedComments += Math.max(capped.dropped, total - capped.values.length)
			const normalizedThread = thread(
				text(value.id),
				value.path,
				value.line,
				value.originalLine,
				value.isResolved === true,
				value.isOutdated === true,
				capped.values.map((comment) => comment.comment),
			)
			if (normalizedThread)
				values.push({ thread: normalizedThread, createdAt: capped.values[0]?.createdAt ?? 0, order: values.length })
		}
		const pageInfo = pull.reviewThreads.pageInfo
		if (!object(pageInfo)) throw new Error("GitHub review history pagination is invalid.")
		if (pageInfo.hasNextPage === false) {
			const reviews = await pages(
				repository,
				api(repository, `pulls/${request.number}/reviews?per_page=100`),
				signal,
				deadline,
			)
			for (const review of rows(reviews)) {
				const user = object(review.user) ? review.user : undefined
				const comment = githubComment(
					{ body: review.body, author: user ? { login: user.login, __typename: user.type } : undefined },
					pullAuthor,
					review.author_association,
				)
				const id = typeof review.id === "number" || typeof review.id === "string" ? String(review.id) : ""
				const normalizedThread = id
					? thread(`provider-review:${id}`, null, null, null, false, false, comment ? [comment] : [], true)
					: undefined
				if (normalizedThread)
					values.push({ thread: normalizedThread, createdAt: timestamp(review.submitted_at), order: values.length })
			}
			return serializeHistory(values, droppedComments)
		}
		const next = text(pageInfo.endCursor)
		if (pageInfo.hasNextPage !== true || !next || next === after)
			throw new Error("GitHub review history pagination is invalid.")
		after = next
	}
	throw new Error("GitHub review history exceeded its page bound.")
}

function gitlabComment(value: unknown, pullAuthor: string): HistoryComment | undefined {
	if (!object(value) || value.system === true) return undefined
	const commentBody = body(value.body)
	if (!commentBody) return undefined
	const actor = object(value.author) ? value.author : undefined
	const login = author(actor)
	return {
		author: login,
		role:
			actor?.bot === true
				? "bot"
				: login !== "unknown" && login === pullAuthor
					? "author"
					: login === "unknown"
						? "participant"
						: "reviewer",
		body: commentBody,
	}
}

async function gitlabHistory(
	repository: Repository,
	request: ProviderHistoryRequest,
	signal: AbortSignal,
	deadline: number,
): Promise<ProviderHistoryDocument> {
	const [mergeRequest, discussions] = await Promise.all([
		requestJSON(repository, api(repository, `merge_requests/${request.number}`), signal, deadline),
		pages(repository, api(repository, `merge_requests/${request.number}/discussions?per_page=100`), signal, deadline),
	])
	const pullAuthor = object(mergeRequest.value) ? author(mergeRequest.value.author) : "unknown"
	const values: DatedThread[] = []
	let droppedComments = 0
	for (const discussion of rows(discussions)) {
		const notes = rows(discussion.notes).filter((note) => note.system !== true)
		const normalized = notes.flatMap((note) => {
			const comment = gitlabComment(note, pullAuthor)
			return comment
				? [{ key: String(note.id ?? JSON.stringify(comment)), comment, createdAt: timestamp(note.created_at) }]
				: []
		})
		const capped = capComments(normalized, (comment) => comment.key)
		droppedComments += capped.dropped
		const first = notes.find((note) => note.system !== true) ?? {}
		const position = object(first.position) ? first.position : {}
		const normalizedThread = thread(
			text(discussion.id),
			position.new_path ?? position.old_path,
			position.new_line,
			position.old_line,
			first.resolved === true,
			first.outdated === true,
			capped.values.map((comment) => comment.comment),
		)
		if (normalizedThread)
			values.push({ thread: normalizedThread, createdAt: capped.values[0]?.createdAt ?? 0, order: values.length })
	}
	return serializeHistory(values, droppedComments)
}

export async function collectProviderHistory(
	request: ProviderHistoryRequest,
	signal = new AbortController().signal,
): Promise<ProviderHistoryDocument> {
	const deadline = Date.now() + REVIEW_HISTORY_TIMEOUT_MS
	const repository: Repository = { provider: request.provider, host: request.host, name: request.project }
	repository.token = await credential(repository, signal, deadline, new Map())
	return request.provider === "github"
		? githubHistory(repository, request, signal, deadline)
		: gitlabHistory(repository, request, signal, deadline)
}

/** History is optional local evidence. Any provider failure is nonfatal and never becomes an environment gap. */
export async function writeLocalProviderHistory(
	scope: ResolvedReviewScope,
	request: ProviderHistoryRequest,
	signal?: AbortSignal,
): Promise<void> {
	try {
		const history = await collectProviderHistory(request, signal)
		await writeReviewContextFile(scope.contextDir, "comments.json", history.contents)
		const context = scope.changeContext ?? emptyChangeContext("local")
		context.sources = context.sources.filter((source) => source !== "none")
		if (!context.sources.includes("history")) context.sources.push("history")
		context.files.comments = "written"
		scope.changeContext = context
		const dropped = history.droppedThreads + history.droppedComments
		if (dropped > 0) {
			noteChangeContext(
				scope,
				`Provider review history was bounded (${history.droppedThreads} threads and ${history.droppedComments} comments dropped).`,
			)
		}
	} catch (error) {
		if (signal?.aborted) throw error
		const context = scope.changeContext ?? emptyChangeContext("local")
		scope.changeContext = context
		noteChangeContext(scope, "Provider review history was unavailable; no history file was used.")
	}
}
