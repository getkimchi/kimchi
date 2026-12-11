import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { arch, platform } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent"
import { type Static, Type } from "typebox"
import { Value } from "typebox/value"
import { isTerminalUiMode } from "../cli-args.js"
import { acquireUpdaterLock } from "../update/lock.js"
import { getDetectedVersion } from "../utils.js"
import { deliveryDeps, GITHUB_ISSUES_BASE } from "./bug-report.js"
import { type FeedbackReviewAction, showFeedbackDraftCard, showFeedbackReview } from "./feedback-review-panel.js"
import { redactObjectStringsStrict } from "./pii-redaction/redactor.js"
import { classifyToolError } from "./telemetry/handlers/tool-error-classification.js"

const DRAFT_LIMIT = 10
const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000
const FAILURE_THRESHOLD = 3
const SETTLED_NOTICE_LIMIT = 3
const TITLE_LIMIT = 120
const AREA_LIMIT = 40
const DETAILS_LIMIT = 6000
const ISSUE_URL_LIMIT = 8000
const DRAFT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const DraftEnvironmentSchema = Type.Object({
	version: Type.String(),
	os: Type.String(),
	model: Type.Optional(Type.String()),
})

export const FeedbackDraftSchema = Type.Object({
	id: Type.String({ pattern: DRAFT_ID_PATTERN.source }),
	createdAt: Type.String(),
	title: Type.String({ minLength: 1, maxLength: TITLE_LIMIT }),
	area: Type.String({ maxLength: AREA_LIMIT }),
	details: Type.String({ maxLength: DETAILS_LIMIT }),
	evidence: Type.Optional(Type.String({ maxLength: DETAILS_LIMIT })),
	secondThoughts: Type.Optional(Type.String({ maxLength: DETAILS_LIMIT })),
	source: Type.Union([Type.Literal("agent"), Type.Literal("failures")]),
	trigger: Type.Optional(
		Type.Union([
			Type.Object({ kind: Type.Literal("agent") }),
			Type.Object({
				kind: Type.Literal("consecutive_tool_failures"),
				toolNames: Type.Array(Type.String()),
				failureCount: Type.Integer({ minimum: 0 }),
			}),
		]),
	),
	environment: DraftEnvironmentSchema,
})

type DraftEnvironment = Static<typeof DraftEnvironmentSchema>
export type FeedbackDraft = Static<typeof FeedbackDraftSchema>

type DraftInput = Pick<
	FeedbackDraft,
	"title" | "area" | "details" | "evidence" | "secondThoughts" | "source" | "trigger"
>

function bounded(value: string, limit: number): string {
	return value.trim().slice(0, limit)
}

function isDraft(value: unknown): value is FeedbackDraft {
	return Value.Check(FeedbackDraftSchema, value)
}

const absolutePathStart = String.raw`(?:\/|~(?:[^\\/\s]+)?[\\/]|\\\\|[A-Za-z]:[\\/])`
const quotedPath = new RegExp(`"${absolutePathStart}[^"\r\n]*"|'${absolutePathStart}[^'\r\n]*'`, "g")
const unquotedPath = new RegExp(
	String.raw`(^|[^A-Za-z0-9])(${absolutePathStart}(?:\\ |[^\s"'\`]| +[^\s"'\`]+[\\/])*)`,
	"g",
)

function sanitizeFeedbackText(value: string): string {
	return value
		.replace(quotedPath, "[REDACTED_PATH]")
		.replace(unquotedPath, "$1[REDACTED_PATH]")
		.replace(
			/\b(?:x[-_])?req(?:uest)?[-_ ]?id\s*[:=]\s*["'`]?[A-Za-z0-9][A-Za-z0-9._:/-]*/gi,
			"requestId=[REDACTED_REQUEST_ID]",
		)
}

async function sanitize(input: DraftInput) {
	const redacted = await redactObjectStringsStrict({
		title: bounded(input.title, TITLE_LIMIT),
		area: bounded(input.area, AREA_LIMIT),
		details: bounded(input.details, DETAILS_LIMIT),
		evidence: input.evidence === undefined ? undefined : bounded(input.evidence, DETAILS_LIMIT),
		secondThoughts: input.secondThoughts === undefined ? undefined : bounded(input.secondThoughts, DETAILS_LIMIT),
	})
	return {
		title: sanitizeFeedbackText(redacted.title),
		area: sanitizeFeedbackText(redacted.area),
		details: sanitizeFeedbackText(redacted.details),
		evidence: redacted.evidence === undefined ? undefined : sanitizeFeedbackText(redacted.evidence),
		secondThoughts: redacted.secondThoughts === undefined ? undefined : sanitizeFeedbackText(redacted.secondThoughts),
	}
}

function writeDraftInDirectory(directory: string, draft: FeedbackDraft): void {
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	const path = join(directory, `${draft.id}.json`)
	const temporary = `${path}.${randomUUID()}.tmp`
	try {
		writeFileSync(temporary, `${JSON.stringify(draft, null, 2)}\n`, { mode: 0o600 })
		renameSync(temporary, path)
	} finally {
		rmSync(temporary, { force: true })
	}
}

export function createFeedbackDraftStore(
	directory = join(getAgentDir(), "feedback", "drafts"),
	now = Date.now,
	writeDraft = writeDraftInDirectory,
	readDraftFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
) {
	function list(): FeedbackDraft[] {
		mkdirSync(directory, { recursive: true, mode: 0o700 })
		const drafts: FeedbackDraft[] = []
		for (const file of readdirSync(directory)) {
			if (!file.endsWith(".json")) continue
			const path = join(directory, file)
			const contents = readDraftFile(path)
			try {
				const draft: unknown = JSON.parse(contents)
				if (!isDraft(draft) || !Number.isFinite(Date.parse(draft.createdAt))) {
					rmSync(path, { force: true })
					continue
				}
				if (now() - Date.parse(draft.createdAt) > DRAFT_TTL_MS) {
					rmSync(path, { force: true })
					continue
				}
				drafts.push(draft)
			} catch {
				rmSync(path, { force: true })
			}
		}
		const ordered = drafts.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		for (const oldest of ordered.slice(DRAFT_LIMIT).reverse()) discardUnlocked(oldest.id)
		return ordered.slice(0, DRAFT_LIMIT)
	}

	function discardUnlocked(id: string): void {
		if (!DRAFT_ID_PATTERN.test(id)) return
		rmSync(join(directory, `${id}.json`), { force: true })
	}

	// Reuse the updater's atomic publication, timestamped recovery and nonce ownership.
	async function acquireLock(): Promise<() => void> {
		mkdirSync(directory, { recursive: true, mode: 0o700 })
		const lockPath = join(directory, ".write-lock")
		for (let attempt = 0; attempt < 200; attempt++) {
			const lock = acquireUpdaterLock({ lockPath })
			if (lock) return () => lock.release()
			await delay(10)
		}
		throw new Error("Feedback draft queue is busy; try again.")
	}

	return {
		list,
		async create(input: DraftInput, environment: DraftEnvironment): Promise<FeedbackDraft> {
			const sanitized = await sanitize(input)
			if (!sanitized.title || !sanitized.area || !sanitized.details) throw new Error("Feedback fields cannot be empty")
			const draft: FeedbackDraft = {
				id: randomUUID(),
				createdAt: new Date(now()).toISOString(),
				...sanitized,
				source: input.source,
				trigger: input.trigger ?? { kind: "agent" },
				environment,
			}
			const release = await acquireLock()
			try {
				const existing = list()
				// A failed write must not evict a previously committed draft.
				writeDraft(directory, draft)
				for (const oldest of existing.slice(DRAFT_LIMIT - 1).reverse()) discardUnlocked(oldest.id)
				return draft
			} finally {
				release()
			}
		},
		async update(draft: FeedbackDraft): Promise<FeedbackDraft> {
			const sanitized = await sanitize(draft)
			if (!sanitized.title || !sanitized.area || !sanitized.details) throw new Error("Feedback fields cannot be empty")
			const updated: FeedbackDraft = {
				id: draft.id,
				createdAt: draft.createdAt,
				...sanitized,
				source: draft.source,
				trigger: draft.trigger,
				environment: draft.environment,
			}
			const release = await acquireLock()
			try {
				if (!existsSync(join(directory, `${draft.id}.json`))) throw new Error("Feedback draft no longer exists.")
				writeDraft(directory, updated)
				return updated
			} finally {
				release()
			}
		},
		async discard(id: string): Promise<void> {
			if (!DRAFT_ID_PATTERN.test(id)) return
			const release = await acquireLock()
			try {
				discardUnlocked(id)
			} finally {
				release()
			}
		},
	}
}

type FeedbackDraftStore = ReturnType<typeof createFeedbackDraftStore>

interface FailureEvidence {
	toolName: string
	excerpt: string
}

interface SessionState {
	failures: FailureEvidence[]
	pendingIds: string[]
	settledNotices: number
	showingCard: boolean
}

function environment(ctx: ExtensionContext): DraftEnvironment {
	return {
		version: getDetectedVersion(),
		os: `${platform()} ${arch()}`,
		model: ctx.model?.id,
	}
}

function toolResultText(content: Array<{ type: string }>): string {
	return content
		.flatMap((part) => ("text" in part && typeof part.text === "string" ? [part.text] : []))
		.join("\n")
		.trim()
}

function reportDetails(draft: FeedbackDraft): string {
	return [
		draft.details,
		draft.evidence ? `**Evidence:**\n${draft.evidence}` : undefined,
		draft.secondThoughts ? `**Second thoughts:**\n${draft.secondThoughts}` : undefined,
	]
		.filter((section) => section !== undefined)
		.join("\n\n")
}

function githubHandoffPrompt(draft: FeedbackDraft): string {
	return `Title: ${draft.title}\nArea: ${draft.area} · Source: ${draft.source}\n\n${reportDetails(draft)}\n\nKimchi ${draft.environment.version} · ${draft.environment.os}${draft.environment.model ? ` · ${draft.environment.model}` : ""}\n\nNo transcript or local paths are included.`
}

function reviewPrompt(draft: FeedbackDraft): string {
	return githubHandoffPrompt(draft)
}

function issueUrl(draft: FeedbackDraft): string {
	const params = new URLSearchParams({
		template: "bug_report.yml",
		labels: "bug",
		title: draft.title,
		description: `**Area:** ${draft.area}${draft.environment.model ? `\n**Model:** ${draft.environment.model}` : ""}\n\n${reportDetails(draft)}`,
		version: draft.environment.version,
		os: draft.environment.os,
	})
	const url = `${GITHUB_ISSUES_BASE}?${params.toString()}`
	if (url.length > ISSUE_URL_LIMIT)
		throw new Error("Report is too long for a GitHub URL; shorten it with Review / edit.")
	return url
}

export default function feedbackDraftsExtension(
	pi: ExtensionAPI,
	options: {
		argv?: string[]
		io?: { stdinIsTTY: boolean; stdoutIsTTY: boolean }
		directory?: string
		now?: () => number
	} = {},
): void {
	const argv = options.argv ?? process.argv
	const io = options.io ?? {
		stdinIsTTY: process.stdin.isTTY === true,
		stdoutIsTTY: process.stdout.isTTY === true,
	}
	// TUI-only beta: ACP work remains in PR #2044. Its fallback editor returns
	// undefined without pi_editor, so review controls must not register there.
	if (!isTerminalUiMode(argv, io)) return

	const store: FeedbackDraftStore = createFeedbackDraftStore(options.directory, options.now)
	const sessions = new Map<string, SessionState>()
	const stateFor = (ctx: ExtensionContext): SessionState => {
		const id = ctx.sessionManager.getSessionId()
		let state = sessions.get(id)
		if (!state) {
			state = { failures: [], pendingIds: [], settledNotices: 0, showingCard: false }
			sessions.set(id, state)
		}
		return state
	}

	pi.registerTool({
		name: "draft_feedback",
		label: "Draft Kimchi feedback",
		description:
			"Draft a local Kimchi bug report for user review. Call only for repeated harness/tool failures, " +
			"a self-caught harness mistake, a capability gap, or an explicit user report about Kimchi. " +
			"Do not use for ordinary code or test failures you can fix. Nothing is sent automatically.",
		parameters: Type.Pick(FeedbackDraftSchema, ["title", "area", "details", "evidence", "secondThoughts"], {
			additionalProperties: false,
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const draft = await store.create({ ...params, source: "agent", trigger: { kind: "agent" } }, environment(ctx))
			stateFor(ctx).pendingIds.push(draft.id)
			return {
				content: [
					{
						type: "text",
						text: `Draft saved locally. Review, edit, or open it in GitHub with /feedback. Draft ID: ${draft.id}`,
					},
				],
				details: { draftId: draft.id },
			}
		},
	})

	pi.on("session_start", async (_event, ctx) => {
		sessions.set(ctx.sessionManager.getSessionId(), {
			failures: [],
			pendingIds: [],
			settledNotices: 0,
			showingCard: false,
		})
	})

	pi.on("session_shutdown", async (_event, ctx) => {
		sessions.delete(ctx.sessionManager.getSessionId())
	})

	pi.on("tool_result", async (event, ctx) => {
		if (event.parentToolCallId) return
		const state = stateFor(ctx)
		if (event.toolName === "draft_feedback") {
			state.failures = []
			return
		}
		if (!event.isError) {
			state.failures = []
			return
		}
		const text = toolResultText(event.content)
		if (classifyToolError(event.toolName, text).kind !== "failure") {
			state.failures = []
			return
		}
		state.failures.push({ toolName: event.toolName, excerpt: text.slice(0, 1500) })
		if (state.failures.length < FAILURE_THRESHOLD) return
		const failures = state.failures.splice(0)
		const names = [...new Set(failures.map((failure) => failure.toolName))]
		const title = names.length === 1 ? `Repeated ${names[0]} tool failures` : "Repeated tool failures"
		const details = failures
			.map((failure, index) => `${index + 1}. ${failure.toolName}: ${failure.excerpt || "No error text returned."}`)
			.join("\n\n")
		try {
			const draft = await store.create(
				{
					title,
					area: names.join(", "),
					details: `${failures.length} consecutive failed tool results. Redacted error excerpts are preserved below.`,
					evidence: details,
					source: "failures",
					trigger: { kind: "consecutive_tool_failures", toolNames: names, failureCount: failures.length },
				},
				environment(ctx),
			)
			state.pendingIds.push(draft.id)
		} catch {
			// Feedback capture must never break the agent loop.
		}
	})

	async function reviewDraft(
		ctx: ExtensionContext,
		draft: FeedbackDraft,
		initialAction?: FeedbackReviewAction | "Review / edit" | "Open GitHub issue" | "Discard" | "Keep",
		handoffApproved = false,
	): Promise<void> {
		for (;;) {
			const action =
				initialAction ??
				(ctx.mode === "tui"
					? await showFeedbackReview(ctx, draft)
					: await ctx.ui.select(reviewPrompt(draft), ["Review / edit", "Open GitHub issue", "Discard", "Keep"]))
			initialAction = undefined
			if (action === "edit" || action === "Review / edit") {
				const title = await ctx.ui.editor("Feedback title", draft.title)
				if (title === undefined) continue
				const area = await ctx.ui.editor("Feedback area", draft.area)
				if (area === undefined) continue
				const details = await ctx.ui.editor("Feedback details", draft.details)
				if (details === undefined) continue
				const evidence = await ctx.ui.editor("Feedback evidence (empty to omit)", draft.evidence ?? "")
				if (evidence === undefined) continue
				const secondThoughts = await ctx.ui.editor("Second thoughts (empty to omit)", draft.secondThoughts ?? "")
				if (secondThoughts === undefined) continue
				try {
					draft = await store.update({
						...draft,
						title: title.trim() || draft.title,
						area: area.trim() || draft.area,
						details: details.trim() || draft.details,
						evidence: evidence.trim() || undefined,
						secondThoughts: secondThoughts.trim() || undefined,
					})
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : "Could not save feedback draft.", "error")
				}
				continue
			}
			if (action === "github" || action === "Open GitHub issue") {
				try {
					const url = issueUrl(draft)
					if (
						!handoffApproved &&
						!(await ctx.ui.confirm("Open GitHub with the complete report below?", githubHandoffPrompt(draft)))
					) {
						return
					}
					await deliveryDeps.openUrl(url)
					ctx.ui.notify("GitHub issue draft opened. Review and submit it there; the local draft is kept.", "info")
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : "Could not open GitHub.", "error")
				}
				return
			}
			if (action === "discard" || action === "Discard") {
				if (await ctx.ui.confirm("Discard feedback draft?", draft.title)) {
					await store.discard(draft.id)
					ctx.ui.notify("Feedback draft discarded.", "info")
				}
				return
			}
			return
		}
	}

	const handleSettled = async (ctx: ExtensionContext) => {
		const state = stateFor(ctx)
		if (state.pendingIds.length === 0 || state.showingCard) return
		if (state.settledNotices >= SETTLED_NOTICE_LIMIT) {
			ctx.ui.setStatus("feedback-drafts", `⚑ ${state.pendingIds.length} feedback draft(s) · /feedback`)
			return
		}
		const count = state.pendingIds.length
		const latest = state.pendingIds.splice(0).at(-1)
		state.settledNotices++
		if (ctx.mode !== "tui") {
			ctx.ui.notify(
				`${count} feedback draft${count === 1 ? "" : "s"} queued. Review with /feedback; nothing has been sent.`,
				"info",
			)
			return
		}
		const draft = store.list().find(({ id }) => id === latest)
		if (!draft) return
		state.showingCard = true
		try {
			const action = await showFeedbackDraftCard(ctx, draft)
			if (action !== undefined) await reviewDraft(ctx, draft, action, action === "github")
		} finally {
			state.showingCard = false
		}
		if (state.pendingIds.length > 0) await handleSettled(ctx)
	}

	pi.on("agent_settled", async (_event, ctx) => {
		await handleSettled(ctx)
	})

	pi.registerCommand("feedback", {
		description: "Review local Kimchi feedback drafts",
		handler: async (_args, ctx) => {
			// Sanitize restored legacy drafts before any preview or browser handoff.
			const drafts = await Promise.all(store.list().map((draft) => store.update(draft)))
			if (drafts.length === 0) {
				ctx.ui.notify("No feedback drafts queued.", "info")
				return
			}
			const labels = drafts.map((draft) => `[${draft.area}] ${draft.title} · ${draft.id}`)
			const selected = await ctx.ui.select("Feedback drafts (local only)", labels)
			const draft = drafts[labels.indexOf(selected ?? "")]
			if (draft) await reviewDraft(ctx, draft)
		},
	})
}
