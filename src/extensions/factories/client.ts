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

const signInMessage = "Sign in with `kimchi login` to inspect factory runs."
const unconfirmedWrite = "The factory server did not confirm the request. Refresh the run to verify the current state."

const REQUEST_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
// A refusal is a short JSON status; a longer error body is not read to classify it.
const MAX_REFUSAL_BYTES = 16 * 1024
// A hundred summaries fill several screens in one small response. The API allows up to 1,000.
const LIST_PAGE_LIMIT = 100
export const apiKeyNotice = "API keys are read-only. Sign in with SSO to act on runs."

export type Action = "approve" | "decline" | "restart" | "continue"
export type CoordinationDecision = "approve" | "decline"

export interface AttentionInfo {
	action: string
	reason?: string
	since_time?: string
	next_attempt_time?: string
	run_id?: string
}

export interface CoordinationRequest {
	id?: string
	requesting_run_id?: string
	repository: string
	operation?: string
	reason?: string
	request_time?: string
	respond_by_time?: string
	allowed_responses: CoordinationDecision[]
}

export interface CoordinationEvent {
	sequence?: string
	occur_time?: string
	actor?: string
	kind: string
	mentions?: string[]
	summary?: string
	run_id?: string
	hint?: string
}

export interface PullRequestSummary {
	uri?: string
	number?: number
	repository?: string
	state?: string
	checks?: { state: string; passed?: number; total?: number }
}

export interface SupervisorInfo {
	mode: string
	status?: string
	next_check_time?: string
	checks_remaining?: number
}

export interface FactoryCatalogItem {
	alias: string
	name: string
	description?: string
	sources: string[]
	repositories: string[]
	pipelines: string[]
	counts?: { needs_attention: number; running: number; waiting: number; done: number }
	latest_activity_time?: string
	attention?: AttentionInfo
}

export interface FactoryCatalog {
	available: boolean
	revision?: string
	stale?: boolean
	last_error?: string
	attention?: AttentionInfo
	factories: FactoryCatalogItem[]
}

export interface RuntimeConfig {
	available: boolean
	revision?: string
	update_time?: string
	repository_scope?: string
	coordinator_model?: string
	watchdog_model?: string
	write_to_tickets?: boolean
	ticket_writes_permitted?: boolean
	tracker_credentials_configured?: boolean
	documentation_sources: Array<{ id: string; name?: string }>
}

export interface Run {
	id: string
	task: string
	title?: string
	flow: string
	stage: string
	status: string
	status_enum: string
	update_time?: string
	successor_run_id?: string
	parent_run_id?: string
	parent_factory_alias?: string
	coordinator_role?: string
	repository?: string
	tracker?: string
	ticket_url?: string
	bucket?: string
	attention?: AttentionInfo
	ticket_attention?: AttentionInfo
	pull_request?: PullRequestSummary
	requests?: CoordinationRequest[]
}

/** Which runs the list shows: only the caller's own, or the whole organization. */
export type Scope = "mine" | "everyone"

/** The scope that is not shown. */
export function otherScope(scope: Scope): Scope {
	return scope === "mine" ? "everyone" : "mine"
}

/** One read of the run list: the runs, the cursor of older runs, and the scope's run count when the server sent it. */
export interface RunPage {
	runs: Run[]
	nextCursor: string
	total?: number
}

/** The server refuses a personal scope for a caller that is not a person. */
export class NotAPersonError extends Error {
	constructor() {
		super("Sign in as a person to list your own work.")
		this.name = "NotAPersonError"
	}
}

interface Stop {
	stage: string
	attempt?: number
	result_enum?: string
	reason: string
	explanation?: string
}

interface HistoryEntry {
	sentence: string
	stage?: string
	occur_time?: string
	head_sha?: string
	answer?: RecordedAnswer
	stop?: Stop
}

export interface Detail extends Run {
	readOnly?: boolean
	factory_alias?: string
	need: string
	request_uri?: string
	head_sha?: string
	work_stages?: string[]
	stage_progress?: Array<{ stage: string; state: string }>
	allowed_actions: Array<{ action: Action; next_stage?: string; stages?: string[] }>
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
	restart_of_run_id?: string
	superseded_by_run_id?: string
	wait_kind?: string
	waiting_on?: Array<{ repository: string; contract_name?: string; satisfied: boolean }>
	observation?: { text: string; observe_time?: string; stage?: string }
	work_left?: { percent?: number; estimate_time?: string; increase_reason?: string }
	retries_remaining?: number
	supervisor?: SupervisorInfo
	child_runs?: Run[]
	coordination_events?: CoordinationEvent[]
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

interface RawAttention {
	action?: unknown
	reason?: unknown
	sinceTime?: unknown
	nextAttemptTime?: unknown
	runId?: unknown
}

interface RawCoordinationRequest {
	id?: unknown
	requestingRunId?: unknown
	repository?: unknown
	operation?: unknown
	reason?: unknown
	requestTime?: unknown
	respondByTime?: unknown
	allowedResponses?: unknown
}

interface RawCoordinationEvent {
	sequence?: unknown
	occurTime?: unknown
	actor?: unknown
	eventKind?: unknown
	mentions?: unknown
	summary?: unknown
	runId?: unknown
	hint?: unknown
}

interface RawSupervisor {
	mode?: unknown
	status?: unknown
	nextCheckTime?: unknown
	checksRemaining?: unknown
}

interface RawPullRequest {
	uri?: unknown
	number?: unknown
	repository?: unknown
	state?: unknown
	checks?: { state?: unknown; passed?: unknown; total?: unknown }
}

interface RawRun {
	id?: unknown
	factoryAlias?: unknown
	pipeline?: unknown
	status?: unknown
	currentStage?: unknown
	revision?: unknown
	issue?: { key?: unknown; summary?: unknown; uri?: unknown }
	pullRequest?: RawPullRequest
	updateTime?: unknown
	successorRunId?: unknown
	restartOfRunId?: unknown
	supersededByRunId?: unknown
	parentRunId?: unknown
	parentFactoryAlias?: unknown
	coordinatorRole?: unknown
	targetRepository?: unknown
	bucket?: unknown
	waitKind?: unknown
	waitingOn?: Array<{ repository?: unknown; contractName?: unknown; satisfied?: unknown }>
	observation?: { text?: unknown; observeTime?: unknown; stage?: unknown }
	workLeft?: { percent?: unknown; estimateTime?: unknown; increaseReason?: unknown }
	retriesRemaining?: unknown
	supervisor?: RawSupervisor
	attention?: RawAttention
	ticketAttention?: RawAttention
	requests?: RawCoordinationRequest[]
	childRuns?: RawRun[]
	coordinationEvents?: RawCoordinationEvent[]
	stageProgress?: Array<{ stage?: unknown; state?: unknown }>
	stageAttempts?: RawAttempt[]
	history?: RawHistory[]
	allowedActions?: Array<{ action?: unknown; nextStage?: unknown; stages?: unknown }>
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
	name?: unknown
	kind?: unknown
	uri?: unknown
	producedTime?: unknown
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
	"FACTORY_COORDINATOR_ROLE_",
	"FACTORY_ATTENTION_ACTION_",
	"FACTORY_REQUEST_OPERATION_",
	"FACTORY_REQUEST_RESPONSE_",
	"FACTORY_COORDINATION_EVENT_KIND_",
	"FACTORY_SUPERVISOR_MODE_",
	"FACTORY_WAIT_KIND_",
	"FACTORY_RUN_BUCKET_",
	"FACTORY_COORDINATOR_SCOPE_",
	"STATE_",
	"KIND_",
]

function parseAction(name: string): Action | undefined {
	if (name === "approve" || name === "decline" || name === "restart" || name === "continue") return name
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

type HistoryPhrase = (context: { event: RawHistory; label: string; answer?: RecordedAnswer; stop?: Stop }) => string

function suffix(prefix: string, value: unknown): string {
	const text = cleanLine(value)
	return text ? prefix + text : ""
}

const describeSummary: HistoryPhrase = ({ event, label }) => label + suffix(". ", event.summary)
const describeRequest: HistoryPhrase = ({ event, label }) => {
	const pr = event.pullRequest
	const number = optionalInt(pr?.number)
	const ref = cleanLine(pr?.repository) + (number && number > 0 ? `#${number}` : "")
	return label + suffix(" ", ref || webLink(pr?.uri))
}

const historyPhrases = new Map<string, HistoryPhrase>([
	["admitted", ({ event }) => `Run admitted${suffix(" via ", event.provider)}`],
	["stage-started", describeSummary],
	["stage-finished", describeSummary],
	["stage-failed", describeSummary],
	["checks-reported", describeSummary],
	["command-ran", describeSummary],
	[
		"repair",
		({ event }) => {
			const stage = optionalLine(event.toStage)
			return stage ? `Repair routed to ${stage}` : "Repair recorded"
		},
	],
	["branch-pushed", ({ event }) => `Pushed branch${suffix(" ", event.branch)}${suffix(" in ", event.repository)}`],
	["merge-request-opened", describeRequest],
	["merge-request-updated", describeRequest],
	["merged", describeRequest],
	["approval-requested", () => "Approval requested"],
	["approval-answered", ({ answer }) => (answer ? `Decision recorded as ${answer.decision}` : "Approval answered")],
	["tracker-comment-added", () => "Tracker comment added"],
	["tracker-issue-moved", ({ event }) => `Tracker issue moved${suffix(" to ", event.trackerStatus)}`],
	["run-finished", ({ stop }) => (stop ? `Run finished. ${stop.reason}` : "Run finished")],
])

function mapHistory(raw: RawHistory, runStop: RawStop | undefined): HistoryEntry {
	const kind = enumText(raw.kind)
	const stage = optionalLine(raw.stage)
	const attempt = optionalInt(raw.attempt)
	const occur_time = optionalLine(raw.occurTime)
	const head_sha = optionalLine(raw.headSha)
	const stop = mapStop(raw.stop)
	const stopQuotesNote =
		runStop &&
		typeof runStop.explanation === "string" &&
		typeof raw.answer?.note === "string" &&
		safePanelText(runStop.explanation).replaceAll("\n", " ") === cleanLine(raw.answer.note) &&
		stage === cleanLine(runStop.stage) &&
		attempt === optionalInt(runStop.attempt)
	const answer = mapAnswer(raw.answer, !stopQuotesNote)
	const label = kind.replaceAll("-", " ")
	const phrase = historyPhrases.get(kind)?.({ event: raw, label, answer, stop }) ?? `History entry ${label}`
	const sentence = `${phrase[0].toUpperCase()}${phrase.slice(1).replace(/\.+$/, "")}.`
	return {
		sentence,
		...(stage ? { stage } : {}),
		...(occur_time ? { occur_time } : {}),
		...(head_sha ? { head_sha } : {}),
		...(answer ? { answer } : {}),
		...(stop ? { stop } : {}),
	}
}

function mapAttention(raw: RawAttention | undefined): AttentionInfo | undefined {
	if (!raw || typeof raw !== "object") return undefined
	const action = enumText(raw.action)
	const reason = optionalLine(raw.reason)
	if (action === "unspecified" && !reason) return undefined
	return {
		action,
		...definedFields({
			reason,
			since_time: optionalLine(raw.sinceTime),
			next_attempt_time: optionalLine(raw.nextAttemptTime),
			run_id: optionalLine(raw.runId),
		}),
	}
}

function mapPullRequest(raw: RawPullRequest | undefined): PullRequestSummary | undefined {
	if (!raw || typeof raw !== "object") return undefined
	const uri = webLink(raw.uri)
	const number = optionalInt(raw.number)
	const repository = optionalLine(raw.repository)
	const state = typeof raw.state === "string" && raw.state ? enumText(raw.state) : undefined
	const cleanState = state && state !== "unspecified" ? state : undefined
	let checks: PullRequestSummary["checks"]
	if (raw.checks && typeof raw.checks === "object") {
		const checkState = enumText(raw.checks.state)
		if (checkState !== "unspecified" || optionalInt(raw.checks.total) !== undefined) {
			checks = {
				state: checkState,
				...definedFields({ passed: optionalInt(raw.checks.passed), total: optionalInt(raw.checks.total) }),
			}
		}
	}
	if (!uri && !number && !repository && !cleanState && !checks) return undefined
	return {
		...definedFields({
			uri,
			number: number && number > 0 ? number : undefined,
			repository,
			state: cleanState,
			checks,
		}),
	}
}

function mapCoordinationRequests(raw: unknown): CoordinationRequest[] | undefined {
	if (!Array.isArray(raw)) return undefined
	const out: CoordinationRequest[] = []
	for (const item of raw) {
		if (!item || typeof item !== "object") continue
		const req = item as RawCoordinationRequest
		const repository = cleanLine(req.repository)
		if (!repository) continue
		const allowed_responses: CoordinationDecision[] = []
		for (const resp of Array.isArray(req.allowedResponses) ? req.allowedResponses : []) {
			const val = enumText(resp)
			if (val === "approve" || val === "decline") allowed_responses.push(val)
		}
		const op = typeof req.operation === "string" && req.operation ? enumText(req.operation) : undefined
		out.push({
			...definedFields({
				id: optionalLine(req.id),
				requesting_run_id: optionalLine(req.requestingRunId),
				operation: op && op !== "unspecified" ? op : undefined,
				reason: optionalLine(req.reason),
				request_time: optionalLine(req.requestTime),
				respond_by_time: optionalLine(req.respondByTime),
			}),
			repository,
			allowed_responses,
		})
	}
	return out.length ? out : undefined
}

function inferTracker(ticketUrl: string | undefined, rawHistory: unknown): string | undefined {
	if (ticketUrl) {
		try {
			const parsed = new URL(ticketUrl)
			const host = parsed.hostname.toLowerCase()
			if (host === "linear.app") return "linear"
			if (host === "github.com") return "github"
			if (parsed.pathname.includes("/browse/")) return "jira"
		} catch {
			// Ignore malformed URLs already skipped by webLink.
		}
	}
	if (Array.isArray(rawHistory)) {
		for (const item of rawHistory) {
			if (!item || typeof item !== "object") continue
			const provider = optionalLine((item as RawHistory).provider)?.toLowerCase()
			if (provider) return provider
		}
	}
	return undefined
}

function mapRun(raw: RawRun): Run {
	if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) {
		throw new Error("The factory server returned an unreadable result.")
	}
	const status_enum = typeof raw.status === "string" && raw.status ? raw.status : "FACTORY_RUN_STATUS_UNSPECIFIED"
	const task = optionalLine(raw.issue?.key) ?? cleanLine(raw.id)
	const title = optionalLine(raw.issue?.summary)
	const update_time = optionalLine(raw.updateTime)
	const successor_run_id = optionalLine(raw.successorRunId)
	const parent_run_id = optionalLine(raw.parentRunId)
	const parent_factory_alias = optionalLine(raw.parentFactoryAlias)
	const rawRole =
		typeof raw.coordinatorRole === "string" && raw.coordinatorRole ? enumText(raw.coordinatorRole) : undefined
	const coordinator_role = rawRole && rawRole !== "unspecified" ? rawRole : undefined
	const repository = optionalLine(raw.targetRepository)
	const ticket_url = webLink(raw.issue?.uri)
	const tracker = inferTracker(ticket_url, raw.history)
	const rawBucket = typeof raw.bucket === "string" && raw.bucket ? enumText(raw.bucket) : undefined
	const bucket = rawBucket && rawBucket !== "unspecified" ? rawBucket : undefined
	const attention = mapAttention(raw.attention)
	const ticket_attention = mapAttention(raw.ticketAttention)
	const pull_request = mapPullRequest(raw.pullRequest)
	const requests = mapCoordinationRequests(raw.requests)
	return {
		id: raw.id,
		task,
		...(title ? { title } : {}),
		flow: cleanLine(raw.pipeline),
		stage: cleanLine(raw.currentStage),
		status: enumText(status_enum),
		status_enum,
		...(update_time ? { update_time } : {}),
		...(successor_run_id ? { successor_run_id } : {}),
		...definedFields({
			parent_run_id,
			parent_factory_alias,
			coordinator_role,
			repository,
			tracker,
			ticket_url,
			bucket,
			attention,
			ticket_attention,
			pull_request,
			requests,
		}),
	}
}

function synthesizeNeed(
	d: Pick<Detail, "status_enum" | "pending_approval" | "successor_run_id" | "stop" | "requests" | "attention">,
): string {
	switch (d.status_enum) {
		case "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL":
			return d.pending_approval
				? `Review the request at stage ${d.pending_approval.stage}.`
				: "The factory has not returned an approval subject."
		case "FACTORY_RUN_STATUS_WAITING":
			if (d.requests?.some((r) => r.id && r.allowed_responses.length > 0)) {
				return d.attention?.reason || "Answer the pending repository request."
			}
			return d.attention?.reason || ""
		case "FACTORY_RUN_STATUS_FAILED":
		case "FACTORY_RUN_STATUS_NEEDS_HUMAN":
			if (d.successor_run_id) return `Continue with successor run ${shortId(d.successor_run_id)}.`
			if (!d.stop || (d.stop.result_enum === "FACTORY_STOP_RESULT_UNSPECIFIED" && !d.stop.explanation)) {
				return d.attention?.reason || "No reason was recorded."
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
		// Continue names the stopped stage first, then earlier stages it may resume from; older servers name only the first.
		const named = Array.isArray(offer.stages)
			? offer.stages.map(optionalLine).filter((s): s is string => Boolean(s))
			: []
		const stages = action === "continue" && next_stage ? (named.length ? named : [next_stage]) : []
		allowed_actions.push({ action, ...(next_stage ? { next_stage } : {}), ...(stages.length ? { stages } : {}) })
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
	for (const a of rawAttempts) {
		if (!a || typeof a !== "object") continue
		const stage = cleanLine(a.stage)
		const start_time = optionalLine(a.startTime)
		const end_time = optionalLine(a.endTime)
		const summary = optionalLine(a.summary)
		const answer = mapAnswer(a.answer, false)
		const attemptNum = optionalInt(a.attempt)
		attempts.push({
			stage,
			attempt: attemptNum && attemptNum > 0 ? attemptNum : 1,
			visit_count: counts.get(stage) ?? 1,
			state: enumText(a.state),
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
				.map((s) => ({ stage: cleanLine(s.stage), state: enumText(s.state) }))
		: undefined

	const coordination_events: CoordinationEvent[] = []
	for (const item of Array.isArray(raw.coordinationEvents) ? raw.coordinationEvents : []) {
		if (!item || typeof item !== "object") continue
		const mentions = Array.isArray(item.mentions) ? item.mentions.map(cleanLine).filter(Boolean) : []
		coordination_events.push({
			kind: enumText(item.eventKind),
			...definedFields({
				sequence: optionalLine(item.sequence),
				occur_time: optionalLine(item.occurTime),
				actor: optionalLine(item.actor),
				mentions: mentions.length ? mentions : undefined,
				summary: optionalLine(item.summary),
				run_id: optionalLine(item.runId),
				hint: optionalLine(item.hint),
			}),
		})
	}

	const child_runs = Array.isArray(raw.childRuns)
		? raw.childRuns.filter((c): c is RawRun => Boolean(c && typeof c === "object" && c.id)).map(mapRun)
		: undefined

	const waiting_on = Array.isArray(raw.waitingOn)
		? raw.waitingOn
				.filter((w): w is { repository?: unknown; contractName?: unknown; satisfied?: unknown } =>
					Boolean(w && typeof w === "object" && optionalLine(w.repository)),
				)
				.map((w) => ({
					repository: cleanLine(w.repository),
					...definedFields({ contract_name: optionalLine(w.contractName) }),
					satisfied: Boolean(w.satisfied),
				}))
		: undefined

	const supervisor =
		raw.supervisor && typeof raw.supervisor === "object" && enumText(raw.supervisor.mode) !== "unspecified"
			? {
					mode: enumText(raw.supervisor.mode),
					...definedFields({
						status: optionalLine(raw.supervisor.status),
						next_check_time: optionalLine(raw.supervisor.nextCheckTime),
						checks_remaining: optionalInt(raw.supervisor.checksRemaining),
					}),
				}
			: undefined

	const observation =
		raw.observation && typeof raw.observation === "object" && optionalLine(raw.observation.text)
			? {
					text: cleanLine(raw.observation.text),
					...definedFields({
						observe_time: optionalLine(raw.observation.observeTime),
						stage: optionalLine(raw.observation.stage),
					}),
				}
			: undefined

	const work_left =
		raw.workLeft && typeof raw.workLeft === "object"
			? definedFields({
					percent: optionalInt(raw.workLeft.percent),
					estimate_time: optionalLine(raw.workLeft.estimateTime),
					increase_reason: optionalLine(raw.workLeft.increaseReason),
				})
			: undefined

	const request_uri = webLink(raw.pullRequest?.uri)
	const head_sha = rawHistory.map((h) => optionalLine(h?.headSha)).find(Boolean)
	const stop = mapStop(raw.stop)
	const restart_of_run_id = optionalLine(raw.restartOfRunId)
	const superseded_by_run_id = optionalLine(raw.supersededByRunId)
	const rawWaitKind = typeof raw.waitKind === "string" && raw.waitKind ? enumText(raw.waitKind) : undefined
	const wait_kind = rawWaitKind && rawWaitKind !== "unspecified" ? rawWaitKind : undefined
	const retries_remaining = optionalInt(raw.retriesRemaining)
	const factory_alias = optionalLine(raw.factoryAlias)

	const detail: Detail = {
		...base,
		need: "",
		...(factory_alias ? { factory_alias } : {}),
		...(request_uri ? { request_uri } : {}),
		...(head_sha ? { head_sha } : {}),
		...(workStages?.length ? { work_stages: workStages } : {}),
		...(stage_progress?.length ? { stage_progress } : {}),
		allowed_actions,
		...(pending_approval ? { pending_approval } : {}),
		...(stop ? { stop } : {}),
		...(history.length ? { history } : {}),
		...(attempts.length ? { attempts } : {}),
		...(restart_of_run_id ? { restart_of_run_id } : {}),
		...(superseded_by_run_id ? { superseded_by_run_id } : {}),
		...(wait_kind ? { wait_kind } : {}),
		...(waiting_on?.length ? { waiting_on } : {}),
		...(observation ? { observation } : {}),
		...(work_left && Object.keys(work_left).length ? { work_left } : {}),
		...(retries_remaining !== undefined ? { retries_remaining } : {}),
		...(supervisor ? { supervisor } : {}),
		...(child_runs?.length ? { child_runs } : {}),
		...(coordination_events.length ? { coordination_events } : {}),
	}
	detail.need = synthesizeNeed(detail)
	return detail
}

function definedFields<T extends object>(fields: T): Partial<T> {
	for (const key in fields) {
		if (fields[key] === undefined) delete fields[key]
	}
	return fields
}

function mapArtifact(raw: RawArtifact): VisitItem {
	const { document, commit, checks, review, decision, link } = raw
	const item: VisitItem = {
		name: cleanLine(raw.name),
		kind: enumText(raw.kind),
		...definedFields({ produced_time: optionalLine(raw.producedTime), uri: webLink(raw.uri) }),
	}
	if (document && typeof document === "object") item.document = definedFields({ steps: optionalInt(document.steps) })
	if (commit && typeof commit === "object") {
		item.commit = definedFields({
			start_sha: optionalLine(commit.startSha),
			head_sha: optionalLine(commit.headSha),
			changed_files: optionalInt(commit.changedFiles),
			paths_truncated: optionalBool(commit.pathsTruncated),
		})
	}
	if (checks && typeof checks === "object") {
		item.checks = definedFields({
			head_sha: optionalLine(checks.headSha),
			exit_code: optionalInt(checks.exitCode),
			complete: optionalBool(checks.complete),
			total: optionalInt(checks.total),
			passed: optionalInt(checks.passed),
			failed: optionalInt(checks.failed),
		})
	}
	if (review && typeof review === "object") {
		item.review = definedFields({ verdict: optionalLine(review.verdict), findings: optionalInt(review.findings) })
	}
	const answer = mapAnswer(decision, false)
	if (answer && answer.decision !== "unspecified") {
		item.decision = { ...answer, ...definedFields({ head_sha: optionalLine(decision?.headSha) }) }
	}
	if (link && typeof link === "object") {
		item.link = definedFields({
			head_sha: optionalLine(link.headSha),
			request_number: optionalInt(link.requestNumber),
			merge_status: optionalLine(link.mergeStatus),
		})
	}
	if (typeof raw.stageState === "string" && raw.stageState) item.stage_state = enumText(raw.stageState)
	return item
}

class FactoryHttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message)
	}
}

function httpErrorMessage(status: number, isWrite: boolean): string {
	if (status === 401) return signInMessage
	if (status === 403) return "You do not have permission to access these factory runs."
	if (status === 408 || status === 504)
		return isWrite ? unconfirmedWrite : "The factory request timed out. Refresh and try again."
	if (status === 404) return "The requested run or stage could not be found."
	if (status === 409) return "The run changed. Refresh it before trying again."
	if (status >= 400 && status < 500) return "The factory server rejected the request. Refresh the run and try again."
	return isWrite ? unconfirmedWrite : "The factory server could not complete the request."
}

export function needsAnswer(run: Pick<Run, "attention" | "ticket_attention">) {
	return run.attention?.action === "answer" || run.ticket_attention?.action === "answer"
}

function listPriority(run: Run) {
	if (run.status_enum === "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL" || needsAnswer(run)) return 0
	if (run.status_enum === "FACTORY_RUN_STATUS_RUNNING" || run.status_enum === "FACTORY_RUN_STATUS_QUEUED") return 1
	return 2
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function providerLabel(raw: string): string {
	const key = raw.toLowerCase()
	if (key === "github") return "GitHub"
	if (key === "linear") return "Linear"
	if (key === "jira") return "Jira"
	return key ? `${key[0].toUpperCase()}${key.slice(1)}` : "Tracker"
}

function extractFactorySources(definition: Record<string, unknown> | undefined): string[] {
	const providers = asRecord(definition?.providers) ?? {}
	const automations = asRecord(definition?.automations) ?? {}
	const sources = new Set<string>()
	const entries = Object.values(automations).map(asRecord).filter(Boolean) as Record<string, unknown>[]
	const active = entries.some((a) => a.enabled === true)
		? entries.filter((a) => a.enabled === true)
		: entries.filter((a) => a.enabled !== false)
	for (const automation of active) {
		const triggers = Array.isArray(automation.triggers) ? automation.triggers : []
		for (const rawTrigger of triggers) {
			const trigger = asRecord(rawTrigger)
			if (!trigger) continue
			const key = cleanLine(trigger.provider)
			const providerType = cleanLine(asRecord(providers[key])?.type) || key
			const filter = asRecord(trigger.filter)
			const projects = Array.isArray(filter?.projects) ? filter.projects.map(cleanLine).filter(Boolean) : []
			const name = providerLabel(providerType)
			sources.add(projects.length ? `${name} ${projects.join(", ")}` : name)
		}
	}
	return [...sources]
}

// The server answers a refused request with the gRPC code in the body.
const invalidArgumentCode = 3

/**
 * Whether the server refused a personal (`mine=true`) request because the caller is not a person.
 * The body is read here and nowhere else, so the caller cannot see the wording.
 */
async function refusedAsNotAPerson(response: Response, signal: AbortSignal): Promise<boolean> {
	if (response.status !== 400) return false
	let parsed: unknown
	try {
		const bounded = await boundedResponse(response, MAX_REFUSAL_BYTES, signal, "The refusal was too large to read.")
		const raw = await bounded.text()
		parsed = raw ? JSON.parse(raw) : undefined
	} catch {
		// A body that cannot be read is not a refusal; the caller sees the status.
		void response.body?.cancel().catch(() => {})
		return false
	}
	if (!parsed || typeof parsed !== "object") return false
	return (parsed as { code?: unknown }).code === invalidArgumentCode
}

export function factoryClient(ctx: ExtensionContext) {
	const orgCache = new Map<string, Promise<string>>()
	const pipelineCache = new Map<string, string[]>()
	const runsWithoutPipeline = new Set<string>()

	async function resolveAuth(signal: AbortSignal, isWrite: boolean) {
		const config = loadConfig({ cwd: ctx.cwd })
		const { platformApiUrl } = resolveEndpoints({ cwd: ctx.cwd, config })
		const baseUrl = platformApiUrl.trim().replace(/\/+$/, "")
		if (!isAllowedApiUrl(baseUrl)) throw new Error("Factory API endpoint is not configured.")

		const stored = resolveGatewayCredentials(config)
		const apiKey = stored.source === "api-key"
		if (apiKey && isWrite) throw new Error(apiKeyNotice)
		const fresh = apiKey
			? undefined
			: await ctx.modelRegistry.getApiKeyForProvider(KIMCHI_PROVIDER_ID).catch(() => undefined)
		const token = fresh || stored.token
		if (!token) throw new Error(signInMessage)

		let orgId = stored.organizationId
		if (!orgId) {
			const cacheKey = `${baseUrl}\0${token}`
			let pending = orgCache.get(cacheKey)
			if (!pending) {
				pending = verifyApiKey(token, { endpoint: baseUrl, signal, retry: { maxRetries: 0 } }).then(
					(verified) => verified.organizationId,
					() => {
						orgCache.delete(cacheKey)
						throw new Error(
							"Could not verify your organization. Check your connection and sign in with `kimchi login`.",
						)
					},
				)
				orgCache.set(cacheKey, pending)
			}
			orgId = await pending
		}

		return { baseUrl, orgId, apiKey, headers: gatewayAuthHeaders({ token, organizationId: stored.organizationId }) }
	}

	/**
	 * `personal` marks a first read of the caller's own runs: only such a request is refused
	 * because the caller is not a person. `readRuns` is the one caller that sets it.
	 */
	async function requestJson<T>(
		path: string,
		body?: Record<string, unknown>,
		personal = false,
	): Promise<{ data: T; readOnly: boolean }> {
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		const signal = ctx.signal ? AbortSignal.any([timeout, ctx.signal]) : timeout
		const auth = await resolveAuth(signal, Boolean(body)).catch((error: unknown) => {
			if (body && signal.aborted) throw new Error(unconfirmedWrite)
			throw error
		})
		const url = `${auth.baseUrl}/application-automation/v1alpha/organizations/${encodeURIComponent(auth.orgId)}${path}`
		let response: Response
		try {
			signal.throwIfAborted()
			response = await fetch(url, {
				method: body ? "POST" : "GET",
				headers: {
					...auth.headers,
					Accept: "application/json",
					...(body ? { "Content-Type": "application/json" } : {}),
				},
				body: body && JSON.stringify(body),
				redirect: "error",
				signal,
			})
		} catch {
			throw new Error(
				body ? unconfirmedWrite : "Could not reach the factory server. Check your connection and try again.",
			)
		}
		if (!response.ok) {
			if (personal && (await refusedAsNotAPerson(response, signal))) throw new NotAPersonError()
			// The body was not read, so it is released here.
			void response.body?.cancel().catch(() => {})
			throw new FactoryHttpError(response.status, httpErrorMessage(response.status, Boolean(body)))
		}
		try {
			const bounded = await boundedResponse(
				response,
				MAX_RESPONSE_BYTES,
				signal,
				"The factory response was too large to display.",
			)
			return { data: await bounded.json(), readOnly: auth.apiKey }
		} catch {
			throw new Error(body ? unconfirmedWrite : "Could not read the factory response. Refresh and try again.")
		}
	}

	async function fetchWorkStages(id: string, run: RawRun): Promise<string[] | undefined> {
		if (run?.id !== id) return undefined
		const factory = typeof run.factoryAlias === "string" ? run.factoryAlias : ""
		const pipeline = typeof run.pipeline === "string" ? run.pipeline : ""
		const revision = typeof run.revision === "string" ? run.revision : ""
		if (!isSafePathSegment(factory) || !isSafePathSegment(pipeline) || !revision) return undefined

		const cacheKey = `${factory}\0${pipeline}\0${revision}`
		const cached = pipelineCache.get(cacheKey)
		if (cached) return cached
		if (runsWithoutPipeline.has(id)) return undefined

		try {
			const params = new URLSearchParams({ revision })
			const { data: flow } = await requestJson<RawPipeline>(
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
		} catch (error) {
			if (error instanceof FactoryHttpError && (error.status === 400 || error.status === 404))
				runsWithoutPipeline.add(id)
			return undefined
		}
	}

	/**
	 * Read the run list of a scope. An invalid-argument refusal of a Mine read without a cursor
	 * says the caller is not a person; with a cursor it is the cursor that was refused.
	 */
	function readRuns<T>(params: URLSearchParams, scope: Scope) {
		if (scope === "mine") params.set("mine", "true")
		const personal = scope === "mine" && !params.has("page.cursor")
		return requestJson<T>(`/factory-runs?${params}`, undefined, personal)
	}

	async function listPage(sort: "status" | "update_time", cursor: string | undefined, scope: Scope): Promise<RunPage> {
		const params = new URLSearchParams({
			"page.limit": String(LIST_PAGE_LIMIT),
			"sort.field": sort,
			"sort.order": sort === "status" ? "ASC" : "DESC",
		})
		if (cursor) params.set("page.cursor", cursor)
		const { data } = await readRuns<{ items?: RawRun[]; nextPageCursor?: unknown; totalCount?: unknown }>(params, scope)
		if (!data || typeof data !== "object") throw new Error("The factory server returned an unreadable result.")
		const nextCursor = typeof data.nextPageCursor === "string" ? data.nextPageCursor : ""
		if (nextCursor && nextCursor === cursor)
			throw new Error("Could not read the next page of factory runs. Refresh and try again.")
		const items = Array.isArray(data.items) ? data.items : []
		const rows =
			sort === "status"
				? items.filter(
						(run) =>
							run?.status === "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL" ||
							run?.attention?.action === "FACTORY_ATTENTION_ACTION_ANSWER" ||
							run?.ticketAttention?.action === "FACTORY_ATTENTION_ACTION_ANSWER",
					)
				: items
		const total = optionalInt(data.totalCount)
		return { runs: rows.map(mapRun), nextCursor, total }
	}

	async function optionalGet<T>(path: string): Promise<T | undefined> {
		try {
			const { data } = await requestJson<T>(path)
			return data
		} catch (error) {
			if (error instanceof FactoryHttpError && (error.status === 404 || error.status === 501)) return undefined
			throw error
		}
	}

	return {
		list: async (previous: RunPage | undefined, scope: Scope): Promise<RunPage> => {
			const [retained, recent] = await Promise.all([
				previous ?? listPage("status", undefined, scope),
				listPage("update_time", previous?.nextCursor, scope),
			])
			const runs = new Map([...retained.runs, ...recent.runs].map((run) => [run.id, run]))
			// Removing the UTC suffix keeps variable-length fractional seconds in chronological order.
			const updated = (run: Run) => run.update_time?.replace("Z", "") ?? ""
			const sorted = [...runs.values()].sort(
				(a, b) => listPriority(a) - listPriority(b) || updated(b).localeCompare(updated(a)) || b.id.localeCompare(a.id),
			)
			// The recent page counts every run of the scope; the waiting page counts only its own.
			const total = recent.total ?? retained.total
			return { runs: sorted, nextCursor: recent.nextCursor, total }
		},

		/** The number of runs in a scope. One row is enough to learn the total. */
		count: async (scope: Scope): Promise<number | undefined> => {
			const { data } = await readRuns<{ totalCount?: unknown } | null>(
				new URLSearchParams({ "page.limit": "1" }),
				scope,
			)
			// A JSON null body carries no count.
			return data ? optionalInt(data.totalCount) : undefined
		},

		get: async (id: string): Promise<Detail> => {
			if (!isSafePathSegment(id)) throw new Error("Refresh the run and try again.")
			const { data: raw, readOnly } = await requestJson<RawRun>(`/factory-runs/${encodeURIComponent(id)}`)
			const workStages = await fetchWorkStages(id, raw)
			return { ...mapDetail(raw, workStages), readOnly }
		},

		step: async (id: string, visit: Attempt): Promise<VisitResult> => {
			if (!isSafePathSegment(id) || !isSafePathSegment(visit.stage) || visit.attempt < 1) {
				throw new Error("Choose a stage and visit from the selected run.")
			}
			const params = new URLSearchParams({ view: "FACTORY_STAGE_RESULT_VIEW_SUMMARY" })
			const { data: raw } = await requestJson<RawStageResult>(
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

		answer: async (choice: Action, selected: Detail, note = "", stage = ""): Promise<string> => {
			if (!isSafePathSegment(selected.id)) throw new Error("Refresh the run and try again.")
			if (choice === "restart" || choice === "continue") {
				const body: Record<string, unknown> = note ? { note } : {}
				if (choice === "continue") {
					if (!stage) throw new Error("Choose a stage to continue from.")
					body.continueAt = stage
				}
				const { data: receipt } = await requestJson<{ successorRunId?: unknown; alreadyRestarted?: unknown }>(
					`/factory-runs/${encodeURIComponent(selected.id)}:restart`,
					body,
				)
				const successor = optionalLine(receipt?.successorRunId)
				if (!successor || successor.toLowerCase() === selected.id.toLowerCase()) {
					throw new Error("Read the run to verify its successor.")
				}
				if (receipt.alreadyRestarted === true) return `Already restarted as ${shortId(successor)}.`
				return choice === "continue"
					? `Restarted as ${shortId(successor)} at ${stage}.`
					: `Restarted as ${shortId(successor)}.`
			}

			if (!selected.pending_approval) throw new Error("Read the current approval before answering.")
			const decision = choice === "approve" ? "FACTORY_APPROVAL_DECISION_APPROVE" : "FACTORY_APPROVAL_DECISION_DECLINE"
			const body: Record<string, unknown> = {
				approvalId: selected.pending_approval.id,
				decision,
				...(note ? { note } : {}),
			}
			const { data: receipt } = await requestJson<RawAnswer>(
				`/factory-runs/${encodeURIComponent(selected.id)}:answerApproval`,
				body,
			)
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

		answerCoordination: async (
			runId: string,
			requestId: string,
			response: CoordinationDecision,
			note = "",
		): Promise<string> => {
			if (!isSafePathSegment(runId) || !requestId) {
				throw new Error("Read the current repository request before answering.")
			}
			const body: Record<string, unknown> = {
				requestId,
				response: response === "approve" ? "FACTORY_REQUEST_RESPONSE_APPROVE" : "FACTORY_REQUEST_RESPONSE_DECLINE",
				...(note ? { note } : {}),
			}
			const { data: receipt } = await requestJson<{ response?: unknown; answerTime?: unknown }>(
				`/factory-runs/${encodeURIComponent(runId)}:answerCoordination`,
				body,
			)
			const recordedResponse = enumText(receipt?.response)
			const answerTime = optionalLine(receipt?.answerTime)
			if (recordedResponse !== response || !answerTime) {
				throw new Error("Read the run to verify its recorded coordination answer.")
			}
			const text = `Recorded ${recordedResponse} · ${shortTime(answerTime)}.`
			return note ? `${text} Note: ${note}` : text
		},

		listFactories: async (): Promise<FactoryCatalog> => {
			let activityFailed = false
			const [snapshot, activity] = await Promise.all([
				optionalGet<{
					revision?: unknown
					stale?: unknown
					lastError?: unknown
					attention?: RawAttention
					factories?: Array<{
						alias?: unknown
						definition?: unknown
						attention?: RawAttention
					}>
				}>("/factory-snapshot"),
				optionalGet<{
					factories?: Array<{
						factoryAlias?: unknown
						latestActivityTime?: unknown
						counts?: {
							needsAttention?: unknown
							running?: unknown
							waiting?: unknown
							done?: unknown
						}
					}>
				}>("/factory-activity").catch(() => {
					activityFailed = true
					return undefined
				}),
			])
			if (!snapshot || typeof snapshot !== "object") return { available: false, factories: [] }
			const activityByAlias = new Map<
				string,
				{
					counts: { needs_attention: number; running: number; waiting: number; done: number }
					latest_activity_time?: string
				}
			>()
			for (const entry of Array.isArray(activity?.factories) ? activity.factories : []) {
				if (!entry || typeof entry !== "object") continue
				const alias = cleanLine(entry.factoryAlias)
				if (!alias) continue
				activityByAlias.set(alias, {
					counts: {
						needs_attention: optionalInt(entry.counts?.needsAttention) ?? 0,
						running: optionalInt(entry.counts?.running) ?? 0,
						waiting: optionalInt(entry.counts?.waiting) ?? 0,
						done: optionalInt(entry.counts?.done) ?? 0,
					},
					...definedFields({ latest_activity_time: optionalLine(entry.latestActivityTime) }),
				})
			}
			const factories: FactoryCatalogItem[] = []
			for (const entry of Array.isArray(snapshot.factories) ? snapshot.factories : []) {
				if (!entry || typeof entry !== "object") continue
				const alias = cleanLine(entry.alias)
				if (!alias) continue
				const def = asRecord(entry.definition)
				const act = activityByAlias.get(alias)
				const attention = mapAttention(entry.attention)
				factories.push({
					alias,
					name: optionalLine(def?.name) ?? alias,
					...definedFields({
						description: optionalLine(def?.description),
						counts: act?.counts,
						latest_activity_time: act?.latest_activity_time,
						attention,
					}),
					sources: extractFactorySources(def),
					repositories: Object.keys(asRecord(def?.repositories) ?? {}),
					pipelines: Object.keys(asRecord(def?.pipelines) ?? {}),
				})
			}
			const attention = mapAttention(snapshot.attention)
			return {
				available: true,
				...definedFields({
					revision: optionalLine(snapshot.revision),
					stale: activityFailed ? true : optionalBool(snapshot.stale),
					last_error: optionalLine(snapshot.lastError) ?? (activityFailed ? "Run counts are unavailable." : undefined),
					attention,
				}),
				factories,
			}
		},

		getRuntimeConfig: async (): Promise<RuntimeConfig> => {
			const raw = await optionalGet<{
				revision?: unknown
				updateTime?: unknown
				trackerCredentialsConfigured?: unknown
				ticketWritesPermitted?: unknown
				availableDocIntegrations?: Array<{ id?: unknown; name?: unknown }>
				settings?: {
					repositoryScope?: unknown
					coordinatorModel?: unknown
					watchdogModel?: unknown
					writeToTickets?: unknown
					documentationSources?: Array<{ integrationId?: unknown }>
				}
			}>("/factory-runtime-config")
			if (!raw || typeof raw !== "object") return { available: false, documentation_sources: [] }
			const names = new Map<string, string>()
			for (const doc of Array.isArray(raw.availableDocIntegrations) ? raw.availableDocIntegrations : []) {
				if (!doc || typeof doc !== "object") continue
				const id = optionalLine(doc.id)
				const name = optionalLine(doc.name)
				if (id && name) names.set(id, name)
			}
			const documentation_sources: RuntimeConfig["documentation_sources"] = []
			for (const src of Array.isArray(raw.settings?.documentationSources) ? raw.settings.documentationSources : []) {
				if (!src || typeof src !== "object") continue
				const id = optionalLine(src.integrationId)
				if (!id) continue
				const name = names.get(id)
				documentation_sources.push({ id, ...(name ? { name } : {}) })
			}
			const scope =
				typeof raw.settings?.repositoryScope === "string" && raw.settings.repositoryScope
					? enumText(raw.settings.repositoryScope)
					: undefined
			return {
				available: true,
				...definedFields({
					revision: optionalLine(raw.revision),
					update_time: optionalLine(raw.updateTime),
					repository_scope: scope && scope !== "unspecified" ? scope : undefined,
					coordinator_model: optionalLine(raw.settings?.coordinatorModel),
					watchdog_model: optionalLine(raw.settings?.watchdogModel),
					write_to_tickets: optionalBool(raw.settings?.writeToTickets),
					ticket_writes_permitted: optionalBool(raw.ticketWritesPermitted),
					tracker_credentials_configured: optionalBool(raw.trackerCredentialsConfigured),
				}),
				documentation_sources,
			}
		},
	}
}

export type FactoryClient = ReturnType<typeof factoryClient>
