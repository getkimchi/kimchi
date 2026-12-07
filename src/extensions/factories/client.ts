import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { verifyApiKey } from "../../api/organizations.js"
import { gatewayAuthHeaders, resolveGatewayCredentials } from "../../auth/gateway-credentials.js"
import { safePanelText } from "../../components/input-panel.js"
import { loadConfig, resolveEndpoints } from "../../config.js"
import { KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import { boundedResponse } from "../../utils/http.js"
import {
	type Attempt,
	cleanLine,
	type RecordedAnswer,
	shortId,
	shortTime,
	type VisitItem,
	type VisitResult,
} from "./results.js"

export const signInMessage = "Sign in with `kimchi login` to inspect factory runs."
export const notEnabledMessage = "Factory runs are not enabled for this organization."

const REQUEST_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const LIST_PAGE_LIMIT = 25

export type Action = "approve" | "decline" | "restart"

export interface Run {
	id: string
	task: string
	title?: string
	factory?: string
	flow: string
	stage: string
	status: string
	status_enum: string
	update_time?: string
	successor_run_id?: string
}

export interface Stop {
	stage: string
	attempt?: number
	result_enum?: string
	reason: string
	explanation?: string
}

export interface HistoryEntry {
	kind: string
	sentence: string
	stage?: string
	attempt?: number
	occur_time?: string
	head_sha?: string
	pull_request?: { uri?: string }
	answer?: RecordedAnswer
	stop?: Stop
}

export interface Detail extends Run {
	need: string
	visit_count?: number
	history_count?: number
	request_uri?: string
	head_sha?: string
	work_stages?: string[]
	stage_progress?: Array<{ stage: string; state: string; state_enum?: string }>
	allowed_actions: Array<{ action: Action; next_stage?: string }>
	pending_approval?: {
		id: string
		stage: string
		merge_request_uri?: string
		head_sha?: string
		checks?: { complete: boolean; items: Array<{ name: string; state: string; uri?: string }> }
	}
	stop?: Stop
	history?: HistoryEntry[]
	attempts?: Attempt[]
	has_files?: boolean
	restart_of_run_id?: string
}

export interface FactoryClientOptions {
	fetch?: typeof globalThis.fetch
	baseUrl?: string
	organizationId?: string
	getToken?: () => Promise<string | undefined>
}

interface RawAnswer {
	decision?: unknown
	answeredBy?: unknown
	answerTime?: unknown
	note?: unknown
}

interface RawStop {
	stage?: unknown
	attempt?: unknown
	result?: unknown
	explanation?: unknown
}

interface RawCheck {
	name?: unknown
	state?: unknown
	uri?: unknown
}

interface RawHistory {
	kind?: unknown
	stage?: unknown
	attempt?: unknown
	occurTime?: unknown
	provider?: unknown
	summary?: unknown
	answer?: RawAnswer
	pullRequest?: { uri?: unknown; number?: unknown; repository?: unknown }
	toStage?: unknown
	repository?: unknown
	branch?: unknown
	headSha?: unknown
	trackerStatus?: unknown
	stop?: RawStop
}

interface RawAttempt {
	stage?: unknown
	attempt?: unknown
	state?: unknown
	startTime?: unknown
	endTime?: unknown
	summary?: unknown
	answer?: RawAnswer
}

interface RawRun {
	id?: unknown
	factoryAlias?: unknown
	pipeline?: unknown
	status?: unknown
	currentStage?: unknown
	revision?: unknown
	issue?: { key?: unknown; summary?: unknown; uri?: unknown }
	pullRequest?: { uri?: unknown }
	updateTime?: unknown
	successorRunId?: unknown
	restartOfRunId?: unknown
	hasFiles?: unknown
	stageProgress?: Array<{ stage?: unknown; state?: unknown }>
	stageAttempts?: RawAttempt[]
	history?: RawHistory[]
	allowedActions?: Array<{ action?: unknown; nextStage?: unknown }>
	pendingApproval?: {
		id?: unknown
		stage?: unknown
		mergeRequestUri?: unknown
		headSha?: unknown
		checks?: { complete?: unknown; items?: RawCheck[] }
	}
	stop?: RawStop
}

interface RawArtifact {
	id?: unknown
	name?: unknown
	kind?: unknown
	uri?: unknown
	producedTime?: unknown
	canOpen?: unknown
	document?: { steps?: unknown }
	commit?: { startSha?: unknown; headSha?: unknown; changedFiles?: unknown; pathsTruncated?: unknown }
	checks?: {
		headSha?: unknown
		exitCode?: unknown
		complete?: unknown
		total?: unknown
		passed?: unknown
		failed?: unknown
	}
	review?: { verdict?: unknown; findings?: unknown }
	decision?: { decision?: unknown; answeredBy?: unknown; answerTime?: unknown; headSha?: unknown }
	link?: { headSha?: unknown; requestNumber?: unknown; mergeStatus?: unknown }
	stageState?: unknown
}

interface RawStageResult {
	tries?: unknown
	items?: RawArtifact[]
}

interface RawPipeline {
	pipeline?: unknown
	revision?: unknown
	stages?: Array<{ name?: unknown; kind?: unknown }>
}

const ENUM_PREFIXES = [
	"FACTORY_RUN_STATUS_",
	"FACTORY_STAGE_STATE_",
	"FACTORY_RUN_ACTION_",
	"FACTORY_APPROVAL_DECISION_",
	"FACTORY_ARTIFACT_KIND_",
	"FACTORY_STOP_RESULT_",
	"KIND_",
]

function parseAction(name: string): Action | undefined {
	if (name === "approve" || name === "decline" || name === "restart") return name
	return undefined
}

function optionalLine(value: unknown): string | undefined {
	const text = cleanLine(value)
	return text || undefined
}

function optionalInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) ? value : undefined
}

function optionalBool(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined
}

function webLink(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const clean = cleanLine(value)
	if (!clean || clean !== value) return undefined
	try {
		const parsed = new URL(clean)
		if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) return undefined
		if (parsed.username || parsed.password) return undefined
		return clean
	} catch {
		return undefined
	}
}

function isAllowedApiUrl(value: string): boolean {
	try {
		const parsed = new URL(value)
		if (parsed.protocol === "https:") return Boolean(parsed.hostname)
		if (parsed.protocol === "http:") {
			const host = parsed.hostname.toLowerCase()
			return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
		}
		return false
	} catch {
		return false
	}
}

function isSafePathSegment(value: string): boolean {
	return value.length > 0 && value !== "." && value !== ".." && !value.includes("/") && !value.includes("\\")
}

function enumText(name: unknown): string {
	if (typeof name !== "string" || !name) return "unspecified"
	let trimmed = name
	for (const prefix of ENUM_PREFIXES) {
		if (trimmed.startsWith(prefix)) {
			trimmed = trimmed.slice(prefix.length)
			break
		}
	}
	return cleanLine(trimmed).toLowerCase().replaceAll("_", "-") || "unspecified"
}

function mapAnswer(raw: RawAnswer | undefined, includeNote = true): RecordedAnswer | undefined {
	if (!raw || typeof raw !== "object") return undefined
	const decision = enumText(raw.decision)
	const answered_by = optionalLine(raw.answeredBy)
	const answer_time = optionalLine(raw.answerTime)
	const note = includeNote ? optionalLine(raw.note) : undefined
	return {
		decision,
		...(answered_by ? { answered_by } : {}),
		...(answer_time ? { answer_time } : {}),
		...(note ? { note } : {}),
	}
}

function mapStop(raw: RawStop | undefined): Stop | undefined {
	if (!raw || typeof raw !== "object") return undefined
	const resultEnum = typeof raw.result === "string" && raw.result ? raw.result : "FACTORY_STOP_RESULT_UNSPECIFIED"
	const code = enumText(resultEnum)
	let reason = "No stop cause was recorded."
	if (code !== "unspecified") {
		const words = code.replaceAll("-", " ")
		reason =
			resultEnum.startsWith("FACTORY_STOP_RESULT_") && words
				? `${words[0].toUpperCase()}${words.slice(1)}.`
				: `Stop cause ${code}.`
	}
	const explanation =
		typeof raw.explanation === "string" && raw.explanation ? safePanelText(raw.explanation) : undefined
	const attempt = optionalInt(raw.attempt)
	return {
		stage: cleanLine(raw.stage),
		...(attempt && attempt > 0 ? { attempt } : {}),
		result_enum: resultEnum,
		reason,
		...(explanation ? { explanation } : {}),
	}
}

function historySentence(
	kind: string,
	fields: {
		provider?: string
		summary?: string
		toStage?: string
		branch?: string
		repository?: string
		pullRequest?: { uri?: string; number?: number; repository?: string }
		answer?: RecordedAnswer
		trackerStatus?: string
		stop?: Stop
	},
): string {
	let parts: string[]
	switch (kind) {
		case "admitted":
			parts = fields.provider ? ["Run admitted", "via", fields.provider] : ["Run admitted"]
			break
		case "stage-started":
		case "stage-finished":
		case "stage-failed":
		case "checks-reported":
		case "command-ran": {
			const label = kind.replaceAll("-", " ")
			parts = fields.summary ? [`${label}.`, fields.summary] : [label]
			break
		}
		case "repair":
			parts = fields.toStage ? ["Repair routed to", fields.toStage] : ["Repair recorded"]
			break
		case "branch-pushed":
			parts = ["Pushed branch", fields.branch ?? "", ...(fields.repository ? ["in", fields.repository] : [])]
			break
		case "merge-request-opened":
		case "merge-request-updated":
		case "merged": {
			let ref = fields.pullRequest?.repository ?? ""
			if (fields.pullRequest?.number && fields.pullRequest.number > 0) ref += `#${fields.pullRequest.number}`
			if (!ref) ref = fields.pullRequest?.uri ?? ""
			parts = [kind.replaceAll("-", " "), ref]
			break
		}
		case "approval-requested":
			parts = ["Approval requested"]
			break
		case "approval-answered":
			parts = fields.answer ? ["Decision recorded as", fields.answer.decision] : ["Approval answered"]
			break
		case "tracker-comment-added":
			parts = ["Tracker comment added"]
			break
		case "tracker-issue-moved":
			parts = fields.trackerStatus ? ["Tracker issue moved", "to", fields.trackerStatus] : ["Tracker issue moved"]
			break
		case "run-finished":
			parts = fields.stop ? ["Run finished.", fields.stop.reason] : ["Run finished"]
			break
		default:
			parts = ["History entry", kind.replaceAll("-", " ")]
	}
	const sentence = parts.filter(Boolean).join(" ")
	if (!sentence) return "History entry."
	return `${sentence[0].toUpperCase()}${sentence.slice(1).replace(/\.+$/, "")}.`
}

function mapHistory(raw: RawHistory, runStop: RawStop | undefined): HistoryEntry {
	const kind = enumText(raw.kind)
	const stage = optionalLine(raw.stage)
	const attempt = optionalInt(raw.attempt)
	const occur_time = optionalLine(raw.occurTime)
	const head_sha = optionalLine(raw.headSha)
	const prUri = webLink(raw.pullRequest?.uri)
	const prNumber = optionalInt(raw.pullRequest?.number)
	const prRepo = optionalLine(raw.pullRequest?.repository)
	const stop = mapStop(raw.stop)
	const stopQuotesNote =
		runStop &&
		typeof runStop.explanation === "string" &&
		typeof raw.answer?.note === "string" &&
		safePanelText(runStop.explanation).replaceAll("\n", " ") === cleanLine(raw.answer.note) &&
		stage === cleanLine(runStop.stage) &&
		attempt === optionalInt(runStop.attempt)
	const answer = mapAnswer(raw.answer, !stopQuotesNote)
	const sentence = historySentence(kind, {
		provider: optionalLine(raw.provider),
		summary: optionalLine(raw.summary),
		toStage: optionalLine(raw.toStage),
		branch: optionalLine(raw.branch),
		repository: optionalLine(raw.repository),
		pullRequest: raw.pullRequest ? { uri: prUri, number: prNumber, repository: prRepo } : undefined,
		answer,
		trackerStatus: optionalLine(raw.trackerStatus),
		stop,
	})
	return {
		kind,
		sentence,
		...(stage ? { stage } : {}),
		...(attempt ? { attempt } : {}),
		...(occur_time ? { occur_time } : {}),
		...(head_sha ? { head_sha } : {}),
		...(prUri ? { pull_request: { uri: prUri } } : {}),
		...(answer ? { answer } : {}),
		...(stop ? { stop } : {}),
	}
}

function mapRun(raw: RawRun): Run {
	if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) {
		throw new Error("The factory server returned an unreadable result.")
	}
	const status_enum = typeof raw.status === "string" && raw.status ? raw.status : "FACTORY_RUN_STATUS_UNSPECIFIED"
	const task = optionalLine(raw.issue?.key) ?? cleanLine(raw.id)
	const title = optionalLine(raw.issue?.summary)
	const factory = optionalLine(raw.factoryAlias)
	const update_time = optionalLine(raw.updateTime)
	const successor_run_id = optionalLine(raw.successorRunId)
	return {
		id: raw.id,
		task,
		...(title ? { title } : {}),
		...(factory ? { factory } : {}),
		flow: cleanLine(raw.pipeline),
		stage: cleanLine(raw.currentStage),
		status: enumText(status_enum),
		status_enum,
		...(update_time ? { update_time } : {}),
		...(successor_run_id ? { successor_run_id } : {}),
	}
}

function synthesizeNeed(d: Pick<Detail, "status_enum" | "pending_approval" | "successor_run_id" | "stop">): string {
	switch (d.status_enum) {
		case "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL":
			return d.pending_approval
				? `Review the request at stage ${d.pending_approval.stage}.`
				: "The factory has not returned an approval subject."
		case "FACTORY_RUN_STATUS_FAILED":
		case "FACTORY_RUN_STATUS_NEEDS_HUMAN":
			if (d.successor_run_id) return `Continue with successor run ${shortId(d.successor_run_id)}.`
			if (!d.stop || (d.stop.result_enum === "FACTORY_STOP_RESULT_UNSPECIFIED" && !d.stop.explanation)) {
				return "No reason was recorded."
			}
			return "Review the recorded stop."
		default:
			return ""
	}
}

function mapDetail(raw: RawRun, workStages?: string[]): Detail {
	const base = mapRun(raw)
	const allowed_actions: Detail["allowed_actions"] = []
	for (const offer of Array.isArray(raw.allowedActions) ? raw.allowedActions : []) {
		if (!offer || typeof offer !== "object") continue
		const action = parseAction(enumText(offer.action))
		if (!action) continue
		const next_stage = optionalLine(offer.nextStage)
		allowed_actions.push({ action, ...(next_stage ? { next_stage } : {}) })
	}

	let pending_approval: Detail["pending_approval"]
	if (
		raw.pendingApproval &&
		typeof raw.pendingApproval === "object" &&
		typeof raw.pendingApproval.id === "string" &&
		raw.pendingApproval.id
	) {
		const rawChecks = raw.pendingApproval.checks
		let checks: NonNullable<Detail["pending_approval"]>["checks"]
		if (rawChecks && typeof rawChecks === "object") {
			const items = (Array.isArray(rawChecks.items) ? rawChecks.items : [])
				.filter((c): c is RawCheck => Boolean(c && typeof c === "object"))
				.map((c) => {
					const uri = webLink(c.uri)
					return { name: cleanLine(c.name), state: cleanLine(c.state), ...(uri ? { uri } : {}) }
				})
				.sort((a, b) => Number(b.state === "failed") - Number(a.state === "failed"))
			checks = { complete: Boolean(rawChecks.complete), items }
		}
		const merge_request_uri = webLink(raw.pendingApproval.mergeRequestUri)
		const head_sha = optionalLine(raw.pendingApproval.headSha)
		pending_approval = {
			id: raw.pendingApproval.id,
			stage: cleanLine(raw.pendingApproval.stage),
			...(merge_request_uri ? { merge_request_uri } : {}),
			...(head_sha ? { head_sha } : {}),
			...(checks ? { checks } : {}),
		}
	}

	const rawAttempts = Array.isArray(raw.stageAttempts) ? raw.stageAttempts : []
	const counts = new Map<string, number>()
	for (const a of rawAttempts) {
		if (!a || typeof a !== "object") continue
		const stage = cleanLine(a.stage)
		counts.set(stage, (counts.get(stage) ?? 0) + 1)
	}
	const attempts: Attempt[] = []
	for (let i = 0; i < rawAttempts.length; i++) {
		const a = rawAttempts[i]
		if (!a || typeof a !== "object") continue
		const stage = cleanLine(a.stage)
		const state_enum = typeof a.state === "string" && a.state ? a.state : "FACTORY_STAGE_STATE_UNSPECIFIED"
		const start_time = optionalLine(a.startTime)
		const end_time = optionalLine(a.endTime)
		const summary = optionalLine(a.summary)
		const answer = mapAnswer(a.answer, false)
		const attemptNum = optionalInt(a.attempt)
		attempts.push({
			stage,
			attempt: attemptNum && attemptNum > 0 ? attemptNum : 1,
			visit_index: i + 1,
			visit_count: counts.get(stage) ?? 1,
			state: enumText(state_enum),
			state_enum,
			...(start_time ? { start_time } : {}),
			...(end_time ? { end_time } : {}),
			...(summary ? { summary } : {}),
			...(answer ? { answer } : {}),
		})
	}

	const rawHistory = Array.isArray(raw.history) ? raw.history : []
	const history = rawHistory
		.filter((h): h is RawHistory => Boolean(h && typeof h === "object"))
		.map((h) => mapHistory(h, raw.stop))

	const stage_progress = Array.isArray(raw.stageProgress)
		? raw.stageProgress
				.filter((s): s is { stage?: unknown; state?: unknown } => Boolean(s && typeof s === "object"))
				.map((s) => {
					const state_enum = typeof s.state === "string" && s.state ? s.state : "FACTORY_STAGE_STATE_UNSPECIFIED"
					return { stage: cleanLine(s.stage), state: enumText(state_enum), state_enum }
				})
		: undefined

	const request_uri = webLink(raw.pullRequest?.uri)
	const head_sha = rawHistory.map((h) => optionalLine(h?.headSha)).find(Boolean)
	const stop = mapStop(raw.stop)
	const restart_of_run_id = optionalLine(raw.restartOfRunId)

	const detail: Detail = {
		...base,
		need: "",
		visit_count: attempts.length,
		history_count: history.length,
		...(request_uri ? { request_uri } : {}),
		...(head_sha ? { head_sha } : {}),
		...(workStages?.length ? { work_stages: workStages } : {}),
		...(stage_progress?.length ? { stage_progress } : {}),
		allowed_actions,
		...(pending_approval ? { pending_approval } : {}),
		...(stop ? { stop } : {}),
		...(history.length ? { history } : {}),
		...(attempts.length ? { attempts } : {}),
		...(raw.hasFiles === true ? { has_files: true } : {}),
		...(restart_of_run_id ? { restart_of_run_id } : {}),
	}
	detail.need = synthesizeNeed(detail)
	return detail
}

function mapArtifact(raw: RawArtifact): VisitItem {
	const can_open = raw.canOpen === true
	const id = can_open ? optionalLine(raw.id) : undefined
	const produced_time = optionalLine(raw.producedTime)
	const uri = webLink(raw.uri)
	const item: VisitItem = {
		...(id ? { id, can_open: true } : {}),
		name: cleanLine(raw.name),
		kind: enumText(raw.kind),
		...(produced_time ? { produced_time } : {}),
		...(uri ? { uri } : {}),
	}
	if (raw.document && typeof raw.document === "object") {
		const steps = optionalInt(raw.document.steps)
		item.document = steps !== undefined ? { steps } : {}
	}
	if (raw.commit && typeof raw.commit === "object") {
		const start_sha = optionalLine(raw.commit.startSha)
		const head_sha = optionalLine(raw.commit.headSha)
		const changed_files = optionalInt(raw.commit.changedFiles)
		const paths_truncated = optionalBool(raw.commit.pathsTruncated)
		item.commit = {
			...(start_sha ? { start_sha } : {}),
			...(head_sha ? { head_sha } : {}),
			...(changed_files !== undefined ? { changed_files } : {}),
			...(paths_truncated !== undefined ? { paths_truncated } : {}),
		}
	}
	if (raw.checks && typeof raw.checks === "object") {
		const head_sha = optionalLine(raw.checks.headSha)
		const exit_code = optionalInt(raw.checks.exitCode)
		const complete = optionalBool(raw.checks.complete)
		const total = optionalInt(raw.checks.total)
		const passed = optionalInt(raw.checks.passed)
		const failed = optionalInt(raw.checks.failed)
		item.checks = {
			...(head_sha ? { head_sha } : {}),
			...(exit_code !== undefined ? { exit_code } : {}),
			...(complete !== undefined ? { complete } : {}),
			...(total !== undefined ? { total } : {}),
			...(passed !== undefined ? { passed } : {}),
			...(failed !== undefined ? { failed } : {}),
		}
	}
	if (raw.review && typeof raw.review === "object") {
		const verdict = optionalLine(raw.review.verdict)
		const findings = optionalInt(raw.review.findings)
		item.review = {
			...(verdict ? { verdict } : {}),
			...(findings !== undefined ? { findings } : {}),
		}
	}
	if (raw.decision && typeof raw.decision === "object") {
		const decision = enumText(raw.decision.decision)
		if (decision !== "unspecified") {
			const answered_by = optionalLine(raw.decision.answeredBy)
			const answer_time = optionalLine(raw.decision.answerTime)
			const head_sha = optionalLine(raw.decision.headSha)
			item.decision = {
				decision,
				...(answered_by ? { answered_by } : {}),
				...(answer_time ? { answer_time } : {}),
				...(head_sha ? { head_sha } : {}),
			}
		}
	}
	if (raw.link && typeof raw.link === "object") {
		const head_sha = optionalLine(raw.link.headSha)
		const request_number = optionalInt(raw.link.requestNumber)
		const merge_status = optionalLine(raw.link.mergeStatus)
		item.link = {
			...(head_sha ? { head_sha } : {}),
			...(request_number !== undefined ? { request_number } : {}),
			...(merge_status ? { merge_status } : {}),
		}
	}
	if (typeof raw.stageState === "string" && raw.stageState) {
		item.stage_state = enumText(raw.stageState)
	}
	return item
}

function parseErrorMessage(body: string): string | undefined {
	if (!body) return undefined
	try {
		const parsed = JSON.parse(body) as { message?: unknown; error?: unknown }
		if (typeof parsed?.message === "string" && parsed.message.trim()) return safePanelText(parsed.message)
		if (typeof parsed?.error === "string" && parsed.error.trim()) return safePanelText(parsed.error)
	} catch {
		// Plain-text error body; ignore raw HTML/dump and fall back to status copy.
	}
	return undefined
}

function mapHttpError(status: number, body: string, opts: { isWrite: boolean; authSource: string }): Error {
	const serverMessage = parseErrorMessage(body)
	const lower = serverMessage?.toLowerCase() ?? ""
	if (status === 401) return new Error(signInMessage)
	if (
		lower.includes("factory synchronization is disabled") ||
		lower.includes("factory organization is not configured") ||
		lower.includes("organization is not allowed")
	) {
		return new Error(notEnabledMessage)
	}
	if (status === 403) {
		if (opts.isWrite && opts.authSource === "api-key") {
			return new Error("Sign in with SSO (`kimchi login`) to approve, decline, or restart runs.")
		}
		return new Error(serverMessage || notEnabledMessage)
	}
	if (status === 404) return new Error(serverMessage || "This run could not be found.")
	if (status >= 400 && status < 500) {
		return new Error(serverMessage || "The factory server rejected the request.")
	}
	if (opts.isWrite) {
		return new Error("The factory server did not confirm the request. Refresh the run to verify the current state.")
	}
	return new Error("The factory server could not complete the request.")
}

export function factoryClient(ctx: ExtensionContext, options?: FactoryClientOptions) {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const orgCache = new Map<string, Promise<string>>()
	const pipelineCache = new Map<string, string[]>()

	function requestSignal(): AbortSignal {
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		return ctx.signal ? AbortSignal.any([timeout, ctx.signal]) : timeout
	}

	async function resolveAuth(signal: AbortSignal): Promise<{
		baseUrl: string
		orgId: string
		headers: Record<string, string>
		authSource: "api-key" | "oauth" | "injected"
	}> {
		const rawBase =
			options?.baseUrl ?? process.env.KIMCHI_FACTORY_API_URL ?? resolveEndpoints({ cwd: ctx.cwd }).platformApiUrl
		const baseUrl = rawBase.trim().replace(/\/+$/, "")
		if (!baseUrl || !isAllowedApiUrl(baseUrl)) {
			throw new Error("Factory API endpoint is not configured.")
		}

		let token: string | undefined
		let headerOrgId: string | undefined
		let authSource: "api-key" | "oauth" | "injected" = "injected"

		if (options?.getToken) {
			token = await options.getToken()
		} else {
			const stored = resolveGatewayCredentials(loadConfig({ cwd: ctx.cwd }))
			if (stored.source === "api-key") {
				token = stored.token
				authSource = "api-key"
			} else {
				// Prefer pi's modelRegistry for OAuth so expired tokens refresh automatically.
				const fresh = await ctx.modelRegistry.getApiKeyForProvider(KIMCHI_PROVIDER_ID).catch(() => undefined)
				token = fresh || stored.token
				authSource = stored.source === "oauth" ? "oauth" : "injected"
				if (stored.source === "oauth") headerOrgId = stored.organizationId
			}
		}

		if (!token) throw new Error(signInMessage)

		const explicitOrg = (options?.organizationId ?? process.env.KIMCHI_FACTORY_ORG_ID)?.trim()
		let orgId = explicitOrg || headerOrgId
		if (!orgId) {
			const cacheKey = `${baseUrl}\0${token}`
			let pending = orgCache.get(cacheKey)
			if (!pending) {
				pending = verifyApiKey(token, {
					endpoint: baseUrl,
					organizationId: headerOrgId,
					fetch: fetchImpl,
					signal,
					retry: { maxRetries: 0 },
				}).then(
					(verified) => verified.organizationId,
					(error) => {
						orgCache.delete(cacheKey)
						const msg = error instanceof Error ? error.message : ""
						if (msg.includes("HTTP 401")) throw new Error(signInMessage)
						if (msg.includes("HTTP 403")) throw new Error(notEnabledMessage)
						throw new Error("Could not resolve your organization. Check your connection and sign in again.")
					},
				)
				orgCache.set(cacheKey, pending)
			}
			orgId = await pending
		}

		return {
			baseUrl,
			orgId,
			authSource,
			headers: {
				...gatewayAuthHeaders({ token, organizationId: headerOrgId }),
				Accept: "application/json",
			},
		}
	}

	async function requestJson<T>(
		path: string,
		opts: { method?: "GET" | "POST"; body?: Record<string, unknown>; isWrite?: boolean } = {},
	): Promise<T> {
		const signal = requestSignal()
		const { baseUrl, orgId, headers, authSource } = await resolveAuth(signal)
		const url = `${baseUrl}/application-automation/v1alpha/organizations/${encodeURIComponent(orgId)}${path}`
		const isWrite = opts.isWrite ?? false
		const init: RequestInit = {
			method: opts.method ?? "GET",
			headers: opts.body ? { ...headers, "Content-Type": "application/json" } : headers,
			body: opts.body ? JSON.stringify(opts.body) : undefined,
			redirect: "error",
			signal,
		}

		let rawResponse: Response
		try {
			rawResponse = await fetchImpl(url, init)
		} catch {
			throw new Error(
				isWrite
					? "The factory server could not be reached. Refresh the run to verify the current state."
					: "Could not reach the factory server. Check your connection and try again.",
			)
		}

		const response = await boundedResponse(
			rawResponse,
			MAX_RESPONSE_BYTES,
			signal,
			"The factory response was too large to display.",
		)

		const text = await response.text()
		if (!response.ok) throw mapHttpError(response.status, text, { isWrite, authSource })

		try {
			return JSON.parse(text) as T
		} catch {
			throw new Error(
				isWrite
					? "The factory server did not confirm the request. Refresh the run to verify the current state."
					: "The factory server returned an unreadable result.",
			)
		}
	}

	async function fetchWorkStages(run: RawRun): Promise<string[] | undefined> {
		const factory = typeof run.factoryAlias === "string" ? run.factoryAlias : ""
		const pipeline = typeof run.pipeline === "string" ? run.pipeline : ""
		const revision = typeof run.revision === "string" ? run.revision : ""
		if (!isSafePathSegment(factory) || !isSafePathSegment(pipeline) || !revision) return undefined

		const cacheKey = `${factory}\0${pipeline}\0${revision}`
		const cached = pipelineCache.get(cacheKey)
		if (cached) return cached

		try {
			const params = new URLSearchParams({ revision })
			const flow = await requestJson<RawPipeline>(
				`/factories/${encodeURIComponent(factory)}/pipelines/${encodeURIComponent(pipeline)}?${params.toString()}`,
			)
			if (flow.revision !== revision || flow.pipeline !== pipeline || !Array.isArray(flow.stages)) return undefined
			const names = flow.stages
				.filter(
					(s) => s && typeof s === "object" && typeof s.kind === "string" && s.kind !== "" && s.kind !== "terminal",
				)
				.map((s) => cleanLine(s.name))
				.filter(Boolean)
			if (names.length) pipelineCache.set(cacheKey, names)
			return names.length ? names : undefined
		} catch {
			return undefined
		}
	}

	return {
		list: async (): Promise<{ runs: Run[]; next_cursor?: string }> => {
			const params = new URLSearchParams({
				"page.limit": String(LIST_PAGE_LIMIT),
				"sort.field": "status",
			})
			const data = await requestJson<{ items?: RawRun[]; nextPageCursor?: unknown }>(
				`/factory-runs?${params.toString()}`,
			)
			if (!data || typeof data !== "object") throw new Error("The factory server returned an unreadable result.")
			const items = Array.isArray(data.items) ? data.items : []
			const next_cursor = optionalLine(data.nextPageCursor)
			return {
				runs: items.map(mapRun),
				...(next_cursor ? { next_cursor } : {}),
			}
		},

		get: async (id: string, _visitOffset?: number): Promise<Detail> => {
			if (!isSafePathSegment(id)) throw new Error("Refresh the run and try again.")
			const raw = await requestJson<RawRun>(`/factory-runs/${encodeURIComponent(id)}`)
			const workStages = await fetchWorkStages(raw)
			return mapDetail(raw, workStages)
		},

		step: async (id: string, visit: Attempt): Promise<VisitResult> => {
			if (!isSafePathSegment(id) || !isSafePathSegment(visit.stage) || visit.attempt < 1) {
				throw new Error("Choose a stage and visit from the selected run.")
			}
			const params = new URLSearchParams({ view: "FACTORY_STAGE_RESULT_VIEW_SUMMARY" })
			const raw = await requestJson<RawStageResult>(
				`/factory-runs/${encodeURIComponent(id)}/stages/${encodeURIComponent(visit.stage)}/attempts/${visit.attempt}/result?${params.toString()}`,
			)
			if (!raw || typeof raw !== "object") throw new Error("The factory server returned an unreadable result.")
			const items = Array.isArray(raw.items)
				? raw.items.filter((i): i is RawArtifact => Boolean(i && typeof i === "object")).map(mapArtifact)
				: []
			return {
				...visit,
				tries: optionalInt(raw.tries) ?? visit.visit_count ?? visit.attempt,
				items,
			}
		},

		answer: async (choice: Action, selected: Detail, note = ""): Promise<string> => {
			if (!isSafePathSegment(selected.id)) throw new Error("Refresh the run and try again.")
			if (choice === "restart") {
				const body: Record<string, unknown> = note ? { note } : {}
				const receipt = await requestJson<{ successorRunId?: unknown; alreadyRestarted?: unknown }>(
					`/factory-runs/${encodeURIComponent(selected.id)}:restart`,
					{ method: "POST", body, isWrite: true },
				)
				const successor = optionalLine(receipt?.successorRunId)
				if (!successor || successor.toLowerCase() === selected.id.toLowerCase()) {
					throw new Error("Read the run to verify its successor.")
				}
				return receipt.alreadyRestarted === true
					? `Already restarted as ${shortId(successor)}.`
					: `Restarted as ${shortId(successor)}.`
			}

			if (!selected.pending_approval) throw new Error("Read the current approval before answering.")
			const decision = choice === "approve" ? "FACTORY_APPROVAL_DECISION_APPROVE" : "FACTORY_APPROVAL_DECISION_DECLINE"
			const body: Record<string, unknown> = {
				approvalId: selected.pending_approval.id,
				decision,
				...(note ? { note } : {}),
			}
			const receipt = await requestJson<RawAnswer>(`/factory-runs/${encodeURIComponent(selected.id)}:answerApproval`, {
				method: "POST",
				body,
				isWrite: true,
			})
			const answer = mapAnswer(receipt)
			if (!answer || answer.decision !== choice || !answer.answered_by || !answer.answer_time) {
				throw new Error("Read the run to verify its recorded answer.")
			}
			const already = Boolean(
				selected.attempts?.some(
					(a) =>
						a.answer &&
						a.answer.decision === answer.decision &&
						a.answer.answered_by === answer.answered_by &&
						a.answer.answer_time === answer.answer_time,
				),
			)
			const recorded = `${already ? "Already recorded" : "Recorded"} ${answer.decision} by ${answer.answered_by} · ${shortTime(answer.answer_time)}.`
			return answer.note ? `${recorded} Note: ${answer.note}` : recorded
		},
	}
}

export type FactoryClient = ReturnType<typeof factoryClient>
