import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { arch, platform } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { getCliModeArg, hasPrintFlag } from "../cli-modes.js"
import { getDetectedVersion } from "../utils.js"
import { deliveryDeps, GITHUB_ISSUES_BASE } from "./bug-report.js"
import { redactObjectStringsStrict } from "./pii-redaction/redactor.js"

const DRAFT_LIMIT = 10
const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000
const FAILURE_THRESHOLD = 3
const SETTLED_NOTICE_LIMIT = 3
const TITLE_LIMIT = 120
const AREA_LIMIT = 40
const DETAILS_LIMIT = 6000
const ISSUE_URL_LIMIT = 8000
const LOCK_STALE_MS = 30_000
const DRAFT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

interface DraftEnvironment {
	version: string
	os: string
	model?: string
}

export interface FeedbackDraft {
	id: string
	createdAt: string
	title: string
	area: string
	details: string
	evidence?: string
	secondThoughts?: string
	source: "agent" | "failures"
	trigger?: { kind: "agent" } | { kind: "consecutive_tool_failures"; toolNames: string[]; failureCount: number }
	environment: DraftEnvironment
}

type DraftInput = Pick<
	FeedbackDraft,
	"title" | "area" | "details" | "evidence" | "secondThoughts" | "source" | "trigger"
>

function bounded(value: string, limit: number): string {
	return value.trim().slice(0, limit)
}

function isDraft(value: unknown): value is FeedbackDraft {
	if (!value || typeof value !== "object") return false
	const draft = value as Partial<FeedbackDraft>
	return (
		typeof draft.id === "string" &&
		DRAFT_ID_PATTERN.test(draft.id) &&
		typeof draft.createdAt === "string" &&
		typeof draft.title === "string" &&
		typeof draft.area === "string" &&
		typeof draft.details === "string" &&
		(draft.source === "agent" || draft.source === "failures") &&
		typeof draft.environment?.version === "string" &&
		typeof draft.environment.os === "string" &&
		(draft.evidence === undefined || typeof draft.evidence === "string") &&
		(draft.secondThoughts === undefined || typeof draft.secondThoughts === "string") &&
		(draft.trigger === undefined ||
			draft.trigger.kind === "agent" ||
			(draft.trigger.kind === "consecutive_tool_failures" &&
				Array.isArray(draft.trigger.toolNames) &&
				draft.trigger.toolNames.every((name) => typeof name === "string") &&
				Number.isInteger(draft.trigger.failureCount) &&
				draft.trigger.failureCount >= 0))
	)
}

async function sanitize(input: DraftInput) {
	return redactObjectStringsStrict({
		title: bounded(input.title, TITLE_LIMIT),
		area: bounded(input.area, AREA_LIMIT),
		details: bounded(input.details, DETAILS_LIMIT),
		evidence: input.evidence === undefined ? undefined : bounded(input.evidence, DETAILS_LIMIT),
		secondThoughts: input.secondThoughts === undefined ? undefined : bounded(input.secondThoughts, DETAILS_LIMIT),
	})
}

export function createFeedbackDraftStore(directory = join(getAgentDir(), "feedback", "drafts"), now = Date.now) {
	function list(): FeedbackDraft[] {
		mkdirSync(directory, { recursive: true, mode: 0o700 })
		const drafts: FeedbackDraft[] = []
		for (const file of readdirSync(directory)) {
			if (!file.endsWith(".json")) continue
			const path = join(directory, file)
			try {
				const draft: unknown = JSON.parse(readFileSync(path, "utf8"))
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

	function write(draft: FeedbackDraft): void {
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

	function discardUnlocked(id: string): void {
		if (!DRAFT_ID_PATTERN.test(id)) return
		rmSync(join(directory, `${id}.json`), { force: true })
	}

	function isProcessAlive(pid: number): boolean {
		try {
			process.kill(pid, 0)
			return true
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "EPERM"
		}
	}

	// Atomic creation plus PID liveness prevents stealing a slow live writer's lock.
	async function acquireLock(): Promise<() => void> {
		mkdirSync(directory, { recursive: true, mode: 0o700 })
		const lockPath = join(directory, ".write-lock")
		const owner = randomUUID()
		for (let attempt = 0; attempt < 200; attempt++) {
			try {
				writeFileSync(lockPath, JSON.stringify({ pid: process.pid, owner }), {
					encoding: "utf8",
					flag: "wx",
					mode: 0o600,
				})
				return () => {
					try {
						const current = JSON.parse(readFileSync(lockPath, "utf8")) as { owner?: unknown }
						if (current.owner === owner) rmSync(lockPath, { force: true })
					} catch {
						// Never remove a replacement lock we cannot prove we own.
					}
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
				try {
					const current = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown }
					if (typeof current.pid === "number" && Number.isInteger(current.pid) && current.pid > 0) {
						if (!isProcessAlive(current.pid)) rmSync(lockPath, { force: true })
					} else if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
						rmSync(lockPath, { force: true })
					}
				} catch {
					// A releasing process can remove the lock between reads.
				}
				await delay(10)
			}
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
				for (const oldest of existing.slice(DRAFT_LIMIT - 1).reverse()) discardUnlocked(oldest.id)
				write(draft)
				return draft
			} finally {
				release()
			}
		},
		async update(draft: FeedbackDraft): Promise<FeedbackDraft> {
			const sanitized = await sanitize(draft)
			if (!sanitized.title || !sanitized.area || !sanitized.details) throw new Error("Feedback fields cannot be empty")
			const updated = { ...draft, ...sanitized }
			const release = await acquireLock()
			try {
				if (!existsSync(join(directory, `${draft.id}.json`))) throw new Error("Feedback draft no longer exists.")
				write(updated)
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
	pendingTitles: string[]
	settledNotices: number
}

function environment(ctx: ExtensionContext): DraftEnvironment {
	return {
		version: getDetectedVersion(),
		os: `${platform()} ${arch()}`,
		model: ctx.model?.id,
	}
}

function errorExcerpt(content: Array<{ type: string }>): string {
	return content
		.flatMap((part) => ("text" in part && typeof part.text === "string" ? [part.text] : []))
		.join("\n")
		.trim()
		.slice(0, 1500)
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

function reviewPrompt(draft: FeedbackDraft): string {
	const details = reportDetails(draft)
	const preview = details.length > 1200 ? `${details.slice(0, 1200)}\n…` : details
	const model = draft.environment.model ? ` · ${draft.environment.model}` : ""
	return `${draft.title}\nArea: ${draft.area} · Source: ${draft.source}\n\n${preview}\n\nKimchi ${draft.environment.version} · ${draft.environment.os}${model}\n\nReview or edit locally. GitHub opens only on your explicit request; no transcript is attached.`
}

export default function feedbackDraftsExtension(
	pi: ExtensionAPI,
	options: { argv?: string[]; directory?: string; now?: () => number } = {},
): void {
	const argv = options.argv ?? process.argv
	if (getCliModeArg(argv) !== undefined || hasPrintFlag(argv)) return

	const store: FeedbackDraftStore = createFeedbackDraftStore(options.directory, options.now)
	const sessions = new Map<string, SessionState>()
	const stateFor = (ctx: ExtensionContext): SessionState => {
		const id = ctx.sessionManager.getSessionId()
		let state = sessions.get(id)
		if (!state) {
			state = { failures: [], pendingTitles: [], settledNotices: 0 }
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
		parameters: Type.Object({
			title: Type.String({ description: "Short, specific bug title", maxLength: TITLE_LIMIT }),
			area: Type.String({
				description: "Subsystem, for example bash, MCP, UI, model, or sessions",
				maxLength: AREA_LIMIT,
			}),
			details: Type.String({
				description: "Diagnosis: what happened and expected versus actual behavior",
				maxLength: DETAILS_LIMIT,
			}),
			evidence: Type.Optional(
				Type.String({
					description:
						"Redacted tool excerpts or proportional environment details; no raw transcript or filesystem paths",
					maxLength: DETAILS_LIMIT,
				}),
			),
			secondThoughts: Type.Optional(
				Type.String({
					description: "Optional corrected diagnosis or caveat discovered after the first analysis",
					maxLength: DETAILS_LIMIT,
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const draft = await store.create({ ...params, source: "agent", trigger: { kind: "agent" } }, environment(ctx))
			stateFor(ctx).pendingTitles.push(draft.title)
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
		sessions.set(ctx.sessionManager.getSessionId(), { failures: [], pendingTitles: [], settledNotices: 0 })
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
		state.failures.push({ toolName: event.toolName, excerpt: errorExcerpt(event.content) })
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
			state.pendingTitles.push(draft.title)
		} catch {
			// Feedback capture must never break the agent loop.
		}
	})

	pi.on("agent_settled", async (_event, ctx) => {
		const state = stateFor(ctx)
		if (state.pendingTitles.length === 0 || state.settledNotices >= SETTLED_NOTICE_LIMIT) return
		const count = state.pendingTitles.length
		const latest = state.pendingTitles.splice(0).at(-1)
		state.settledNotices++
		ctx.ui.notify(
			`${count} feedback draft${count === 1 ? "" : "s"} queued (${latest}). Review with /feedback; nothing has been sent.`,
			"info",
		)
	})

	pi.registerCommand("feedback", {
		description: "Review local Kimchi feedback drafts",
		handler: async (_args, ctx) => {
			const drafts = store.list()
			if (drafts.length === 0) {
				ctx.ui.notify("No feedback drafts queued.", "info")
				return
			}
			const labels = drafts.map((draft) => `[${draft.area}] ${draft.title} · ${draft.id}`)
			const selected = await ctx.ui.select("Feedback drafts (local only)", labels)
			let draft = drafts[labels.indexOf(selected ?? "")]
			if (!draft) return

			for (;;) {
				const action = await ctx.ui.select(reviewPrompt(draft), [
					"Review / edit",
					"Open GitHub issue",
					"Discard",
					"Keep",
				])
				if (action === "Review / edit") {
					const title = await ctx.ui.editor("Feedback title", draft.title)
					const area = await ctx.ui.editor("Feedback area", draft.area)
					const details = await ctx.ui.editor("Feedback details", draft.details)
					try {
						draft = await store.update({
							...draft,
							title: title?.trim() || draft.title,
							area: area?.trim() || draft.area,
							details: details?.trim() || draft.details,
						})
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : "Could not save feedback draft.", "error")
					}
					continue
				}
				if (action === "Open GitHub issue") {
					try {
						await deliveryDeps.openUrl(issueUrl(draft))
						ctx.ui.notify("GitHub issue draft opened. Review and submit it there; the local draft is kept.", "info")
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : "Could not open GitHub.", "error")
					}
					return
				}
				if (action === "Discard") {
					if (await ctx.ui.confirm("Discard feedback draft?", draft.title)) {
						await store.discard(draft.id)
						ctx.ui.notify("Feedback draft discarded.", "info")
					}
					return
				}
				return
			}
		},
	})
}
