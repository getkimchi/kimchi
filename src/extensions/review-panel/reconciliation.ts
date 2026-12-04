import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
	capReviewFindingPriority,
	DEFAULT_WRITER_LIMIT,
	FINDING_TEXT_LIMITS,
	normalizeFindingInput,
	REPLY_LIMIT,
	type ReviewFindingPriority,
	type ReviewFindingRecord,
	type ReviewSubmitContext,
	validateReviewFindingInput,
	validateReviewReplyInput,
} from "../review-submit/store.js"
import { gitBytes } from "../review-targets/git.js"
import { buildReconciledCheckpoint, orderedCandidates, serializeFinalFindings } from "./output.js"
import {
	RECONCILIATION_TRIAGE_LIMITS,
	REVIEW_RECONCILIATION_VERSION,
	type ReconciliationDecision,
	type ReconciliationFinding,
	type ReconciliationFindingTriage,
	type ReconciliationPreExisting,
	type ReconciliationThread,
	type ReviewPanelCandidate,
	type SemanticReconciliation,
} from "./types.js"

export class ReconciliationInvocationError extends Error {
	override readonly name = "ReconciliationInvocationError"
}

const BODY_FIELDS = ["description", "explanation", "suggestion"] as const
const PRESERVED_FIELDS = ["path", "line", ...BODY_FIELDS, "type"] as const
const CORRECTION_REASON_LIMIT = 2048
type ResolvedReconciliationFinding = ReconciliationFinding &
	Required<Pick<ReconciliationFinding, (typeof PRESERVED_FIELDS)[number]>>

function reconciliationExcerpt(value: string | number): string {
	const text = JSON.stringify(value) ?? String(value)
	return text.length <= 120 ? text : `${text.slice(0, 117)}...`
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
	if (!object(value)) throw new Error(`${label} must be an object.`)
	return value
}

function requireArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array.`)
	return value
}

function requireString(value: unknown, label: string, allowEmpty = false): string {
	if (typeof value !== "string" || (!allowEmpty && !value) || value.includes("\0")) {
		throw new Error(`${label} must be a${allowEmpty ? "" : " non-empty"} string without NUL.`)
	}
	return value
}

function requireKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
	for (const key of Object.keys(value)) {
		if (!keys.includes(key)) throw new Error(`${label} contains unsupported field ${key}.`)
	}
}

function boundedLine(value: unknown, label: string, maxCharacters: number): string {
	const text = requireString(value, label).trim()
	if (!text || /[\r\n]/.test(text)) throw new Error(`${label} must be one non-empty line without NUL.`)
	if ([...text].length > maxCharacters) throw new Error(`${label} exceeds ${maxCharacters} characters.`)
	return text
}

function summaryLine(value: unknown, label: string): number {
	if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 2_147_483_647) {
		throw new Error(`${label} must be a positive signed 32-bit integer.`)
	}
	return value as number
}

function optionalBoundedLine(value: unknown, label: string, maxCharacters: number): string {
	const text = requireString(value, label, true).trim()
	if (/[\r\n]/.test(text)) throw new Error(`${label} must be one line without NUL.`)
	if ([...text].length > maxCharacters) throw new Error(`${label} exceeds ${maxCharacters} characters.`)
	return text
}

function parseTriage(value: unknown, label: string, allowLegacy: boolean): ReconciliationFindingTriage {
	const raw = requireObject(value, label)
	requireKeys(
		raw,
		[
			"origin",
			"origin_evidence",
			"trigger",
			"trigger_note",
			"deliberate",
			"deliberate_evidence",
			"safety_boundary",
			"safety_boundary_harm",
			"stated_scope",
			"stated_scope_evidence",
			"deferred",
		],
		label,
	)
	if (raw.origin !== "introduced" && raw.origin !== "pre_existing" && raw.origin !== "unknown") {
		throw new Error(`${label}.origin is unsupported.`)
	}
	const trigger = allowLegacy && raw.trigger === "normal_use" ? "occasional" : raw.trigger
	if (
		trigger !== "common" &&
		trigger !== "occasional" &&
		trigger !== "rare" &&
		trigger !== "contrived" &&
		trigger !== "attacker_controlled"
	) {
		throw new Error(`${label}.trigger is unsupported.`)
	}
	if (
		!allowLegacy &&
		(raw.deliberate === undefined ||
			raw.deliberate_evidence === undefined ||
			raw.safety_boundary === undefined ||
			raw.safety_boundary_harm === undefined)
	) {
		throw new Error(`${label} requires deliberate, deliberate_evidence, safety_boundary, and safety_boundary_harm.`)
	}
	if (raw.deliberate !== undefined && typeof raw.deliberate !== "boolean") {
		throw new Error(`${label}.deliberate must be boolean.`)
	}
	if (raw.safety_boundary !== undefined && typeof raw.safety_boundary !== "boolean") {
		throw new Error(`${label}.safety_boundary must be boolean.`)
	}
	if (raw.deferred !== undefined && typeof raw.deferred !== "boolean") {
		throw new Error(`${label}.deferred must be boolean.`)
	}
	const deliberateEvidence =
		raw.deliberate_evidence === undefined
			? ""
			: optionalBoundedLine(
					raw.deliberate_evidence,
					`${label}.deliberate_evidence`,
					RECONCILIATION_TRIAGE_LIMITS.deliberateEvidenceCharacters,
				)
	if (raw.deliberate === true && !deliberateEvidence && !allowLegacy) {
		throw new Error(`${label}.deliberate_evidence is required for deliberate behavior.`)
	}
	const safetyBoundaryHarm =
		raw.safety_boundary_harm === undefined
			? ""
			: optionalBoundedLine(
					raw.safety_boundary_harm,
					`${label}.safety_boundary_harm`,
					RECONCILIATION_TRIAGE_LIMITS.safetyBoundaryHarmCharacters,
				)
	if (raw.deliberate === true && raw.safety_boundary === true && !safetyBoundaryHarm) {
		throw new Error(
			`${label}.safety_boundary_harm must name the concrete boundary and harm beyond the intended behavior; correct the submission and retry.`,
		)
	}
	if (
		raw.stated_scope !== undefined &&
		raw.stated_scope !== "within" &&
		raw.stated_scope !== "non_goal" &&
		raw.stated_scope !== "known_limit" &&
		raw.stated_scope !== "done_when"
	) {
		throw new Error(`${label}.stated_scope is unsupported.`)
	}
	const statedScopeEvidence =
		raw.stated_scope_evidence === undefined
			? ""
			: optionalBoundedLine(
					raw.stated_scope_evidence,
					`${label}.stated_scope_evidence`,
					RECONCILIATION_TRIAGE_LIMITS.statedScopeEvidenceCharacters,
				)
	if (raw.stated_scope_evidence !== undefined && raw.stated_scope === undefined) {
		throw new Error(`${label}.stated_scope is required with stated_scope_evidence.`)
	}
	if (raw.stated_scope !== undefined && raw.stated_scope !== "within" && !statedScopeEvidence) {
		throw new Error(`${label}.stated_scope_evidence is required for ${raw.stated_scope}.`)
	}
	if (
		(raw.stated_scope === "non_goal" || raw.stated_scope === "known_limit") &&
		!/^(?:pr\.md|intent\.md):\s*\S/.test(statedScopeEvidence)
	) {
		throw new Error(
			`${label}.stated_scope_evidence must cite an actual pr.md Description or intent.md section, not inferred brief text.`,
		)
	}
	return {
		origin: raw.origin,
		origin_evidence: boundedLine(
			raw.origin_evidence,
			`${label}.origin_evidence`,
			RECONCILIATION_TRIAGE_LIMITS.originEvidenceCharacters,
		),
		trigger,
		trigger_note: boundedLine(
			raw.trigger_note,
			`${label}.trigger_note`,
			RECONCILIATION_TRIAGE_LIMITS.triggerNoteCharacters,
		),
		// A cached intent claim without evidence cannot lower severity during recovery.
		deliberate: raw.deliberate === true && deliberateEvidence.length > 0,
		deliberate_evidence: deliberateEvidence,
		safety_boundary: raw.safety_boundary === true,
		safety_boundary_harm: safetyBoundaryHarm,
		...(raw.stated_scope === undefined
			? {}
			: { stated_scope: raw.stated_scope, stated_scope_evidence: statedScopeEvidence }),
		...(raw.deferred === true ? { deferred: true } : {}),
	}
}

const TRIAGE_REQUIRED_PRIORITIES = new Set<ReviewFindingPriority>(["P0", "P1", "P2"])
const PRE_EXISTING_SUMMARY_PRIORITIES = new Set<ReviewFindingPriority>(["P2", "P3", "P4"])

function isHighPrioritySecurity(finding: Pick<ResolvedReconciliationFinding, "priority" | "type">): boolean {
	return (finding.priority === "P0" || finding.priority === "P1") && finding.type === "security"
}

function requiresSafetyBoundaryHarm(
	finding: Pick<ResolvedReconciliationFinding, "priority" | "type" | "triage">,
): boolean {
	const triage = finding.triage
	const deliberateSafetyBoundary = triage?.deliberate === true && triage.safety_boundary
	return deliberateSafetyBoundary || isHighPrioritySecurity(finding)
}

function triagePresentation(finding: Pick<ResolvedReconciliationFinding, "priority" | "type" | "triage">) {
	const triage = finding.triage
	// Deferred findings are already excluded from the verdict; retain their real triage for follow-up.
	if (triage?.deferred === true && finding.type !== undefined) {
		return { priority: finding.priority, type: finding.type }
	}
	const cappedForTrigger =
		(triage?.trigger === "rare" || triage?.trigger === "contrived") && TRIAGE_REQUIRED_PRIORITIES.has(finding.priority)
	const deliberateDesign = triage?.deliberate === true && !triage.safety_boundary && !isHighPrioritySecurity(finding)
	const priority =
		cappedForTrigger || (deliberateDesign && TRIAGE_REQUIRED_PRIORITIES.has(finding.priority))
			? ("P3" as const)
			: finding.priority
	const type = deliberateDesign ? ("design" as const) : finding.type
	return { priority: capReviewFindingPriority(priority, type), type }
}

async function validateOutsideScopeEvidence(contextDir: string, evidence: string): Promise<string> {
	const match = /^(pr\.md|intent\.md):\s*[^—\r\n]+?\s+—\s+(.+)$/.exec(evidence)
	if (!match) throw new Error("stated_scope_evidence must quote pr.md or intent.md.")
	const [, filename, quote] = match
	let source: string
	try {
		source = await readFile(join(contextDir, filename), "utf8")
	} catch {
		throw new Error(`${filename} scope evidence is unavailable; outside-scope demotion requires the actual source.`)
	}
	const normalizeWhitespace = (value: string) => value.replace(/\s+/g, " ").trim()
	if (!normalizeWhitespace(source).includes(normalizeWhitespace(quote))) {
		throw new Error(`stated_scope_evidence quote was not found in ${filename}.`)
	}
	return normalizeWhitespace(quote)
}

function isDeferredScopeCandidate(finding: Pick<ResolvedReconciliationFinding, "type" | "triage">): boolean {
	const triage = finding.triage
	return (
		triage?.origin !== "pre_existing" &&
		(triage?.stated_scope === "non_goal" || triage?.stated_scope === "known_limit") &&
		(finding.type === "security" || triage?.safety_boundary === true)
	)
}

function triageExplanation(finding: ResolvedReconciliationFinding): string {
	const triage = finding.triage
	if (!triage) return finding.explanation
	const scopeQuote = triage.deferred
		? /^(?:pr\.md|intent\.md):\s*[^—\r\n]+?\s+—\s+(.+)$/
				.exec(triage.stated_scope_evidence ?? "")?.[1]
				?.replace(/\s+/g, " ")
		: undefined
	const deferredPrefix = scopeQuote ? `Deferred by the PR: ${scopeQuote}\n` : ""
	const origin = triage.origin === "pre_existing" ? "pre-existing" : triage.origin
	const trigger = triage.trigger === "attacker_controlled" ? "attacker-controlled" : triage.trigger.replaceAll("_", " ")
	const deliberate = triage.deliberate
		? `\nDeliberate: ${triage.safety_boundary ? "safety boundary — " : ""}${triage.deliberate_evidence}`
		: ""
	const safetyHarm = requiresSafetyBoundaryHarm(finding) ? `\nSafety harm: ${triage.safety_boundary_harm}` : ""
	const body = `${finding.explanation}\nOrigin: ${origin} — ${triage.origin_evidence}\nTrigger: ${trigger} — ${triage.trigger_note}${deliberate}${safetyHarm}`
	if (scopeQuote && !finding.explanation.startsWith(deferredPrefix)) {
		const lead = "Deferred by the PR: "
		const quote = [...scopeQuote]
		const fixedLength = [...`${lead}\n${body}`].length
		const quoteBudget = FINDING_TEXT_LIMITS.explanation - fixedLength
		if (quote.length > quoteBudget && quoteBudget < 2) {
			throw new Error(
				`Finding ${finding.id} deferral needs ${2 - quoteBudget} more explanation code points for a bounded scope quote; shorten explanation or triage text and retry.`,
			)
		}
		const boundedQuote =
			quote.length <= quoteBudget
				? scopeQuote
				: `${quote
						.slice(0, quoteBudget - 1)
						.join("")
						.trimEnd()}…`
		return `${lead}${boundedQuote}\n${body}`
	}
	const prefix =
		triage.origin === "pre_existing" && !finding.explanation.startsWith("Pre-existing: ") ? "Pre-existing: " : ""
	return `${prefix}${body}`
}

function compactSummaryNote(value: string): string {
	const singleLine = value.replace(/\s*\r?\n\s*/g, " ").trim()
	const characters = [...singleLine]
	return characters.length <= RECONCILIATION_TRIAGE_LIMITS.summaryTextCharacters
		? singleLine
		: `${characters.slice(0, RECONCILIATION_TRIAGE_LIMITS.summaryTextCharacters - 1).join("")}…`
}

export interface ReconciliationSummaryTriage {
	preExisting: ReconciliationPreExisting[]
	outsideScope: ReconciliationPreExisting[]
	edgeCases: string[]
}

/** Derive public body sections and their separately filtered structured representation. */
export function reconciliationSummaryTriage(semantic: SemanticReconciliation | undefined): ReconciliationSummaryTriage {
	const preExisting = new Map<string, ReconciliationPreExisting>()
	const outsideScope = new Map<string, ReconciliationPreExisting>()
	const add = (item: ReconciliationPreExisting) => {
		const key = JSON.stringify([item.title, item.path, item.line])
		if (!preExisting.has(key)) preExisting.set(key, item)
	}
	for (const item of semantic?.pre_existing ?? []) add(item)
	for (const finding of semantic?.findings ?? []) {
		const scope = finding.triage?.stated_scope
		const preExisting = finding.triage?.origin === "pre_existing"
		if ((scope === "non_goal" || scope === "known_limit") && !preExisting) {
			if (!finding.triage?.deferred) {
				const key = JSON.stringify([finding.title, finding.path, finding.line])
				if (!outsideScope.has(key)) {
					outsideScope.set(key, {
						title: finding.title,
						path: finding.path ?? "",
						...(finding.line === undefined ? {} : { line: finding.line }),
						note: compactSummaryNote(
							`${finding.priority} ${finding.type}, deferred by the PR: ${scope === "known_limit" ? "Known limit" : "Non-goal"}: ${finding.description ?? ""} Evidence: ${finding.triage?.stated_scope_evidence ?? ""}`,
						),
					})
				}
			}
			continue
		}
		if (finding.triage?.origin !== "pre_existing" || finding.type === undefined) continue
		const { priority } = triagePresentation({
			priority: finding.priority,
			type: finding.type,
			triage: finding.triage,
		})
		if (!PRE_EXISTING_SUMMARY_PRIORITIES.has(priority)) continue
		add({
			title: finding.title,
			path: finding.path ?? "",
			...(finding.line === undefined ? {} : { line: finding.line }),
			note: compactSummaryNote(`${finding.description ?? ""} Base check: ${finding.triage.origin_evidence}`),
		})
	}
	return {
		// The optional input arrays are bounded; automatic entries retain every moved finding.
		preExisting: [...preExisting.values()],
		outsideScope: [...outsideScope.values()],
		edgeCases: [...new Set(semantic?.edge_cases_considered ?? [])].slice(0, RECONCILIATION_TRIAGE_LIMITS.summaryItems),
	}
}

/** Format the coordinator-owned body block from structured triage only. */
export function reconciliationSummaryTriageLines(
	triage: ReconciliationSummaryTriage,
	publishedPreExisting: number,
): string[] {
	const parts: string[] = []
	if (publishedPreExisting + triage.preExisting.length > 0) {
		const published = `${publishedPreExisting} published finding${publishedPreExisting === 1 ? "" : "s"}`
		const summaryOnly = `${triage.preExisting.length} summary-only issue${triage.preExisting.length === 1 ? "" : "s"}`
		parts.push(`Pre-existing excluded from verdict: ${published}; ${summaryOnly}.`)
	}
	const displayPath = (item: ReconciliationPreExisting) =>
		item.line === undefined ? item.path : `${item.path}:${item.line}`
	if (triage.preExisting.length > 0) {
		parts.push("Pre-existing issues:")
		for (const item of triage.preExisting) parts.push(`- ${item.title} — ${displayPath(item)} — ${item.note}`)
	}
	for (const item of triage.outsideScope) {
		parts.push(`Outside stated scope: ${item.title} — ${displayPath(item)} — ${item.note}`)
	}
	if (triage.edgeCases.length > 0) parts.push(`Edge cases considered: ${triage.edgeCases.join("; ")}`)
	return parts
}

function reconciliationFindingIds(
	findings: SemanticReconciliation["findings"],
	provenance: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
	const sourceIds = new Set(findings.flatMap((finding) => finding.candidate_ids))
	if (sourceIds.size === 0) return []
	return Object.entries(provenance ?? {})
		.filter(([, candidates]) => candidates.some((id) => sourceIds.has(id)))
		.map(([id]) => id)
		.sort()
}

/** Resolve pre-existing semantic candidates to their final ranked record IDs. */
export function reconciliationPreExistingFindingIds(
	semantic: SemanticReconciliation | undefined,
	provenance: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
	return reconciliationFindingIds(
		(semantic?.findings ?? []).filter((finding) => finding.triage?.origin === "pre_existing"),
		provenance,
	)
}

/** Resolve deferred semantic candidates to their final ranked record IDs. */
export function reconciliationDeferredFindingIds(
	semantic: SemanticReconciliation | undefined,
	provenance: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
	return reconciliationFindingIds(
		(semantic?.findings ?? []).filter(
			(finding) => finding.triage?.deferred === true && finding.triage.origin !== "pre_existing",
		),
		provenance,
	)
}

export function parseSemanticReconciliation(responseText: string): unknown {
	// One complete Markdown fence is transport formatting. Explanatory prose,
	// additional fences, or a second JSON value still select the deterministic fallback.
	const trimmed = responseText.trim()
	const fenced = /^```(?:json)?[\t ]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
	return JSON.parse(fenced?.[1] ?? trimmed)
}

/** Verify a finding's cited path without reading or trusting origin_evidence prose. */
export async function preExistingPathExistsAtBase(
	checkoutPath: string,
	baseSha: string,
	path: string,
): Promise<boolean> {
	const result = await gitBytes(checkoutPath, ["cat-file", "-e", `${baseSha}:${path}`], { allowFailure: true })
	return result.exitCode === 0
}

export interface ValidatedReconciliation {
	semantic: SemanticReconciliation
	findings: ReviewFindingRecord[]
	provenance: Record<string, string[]>
	provenanceTruncatedCount: number
}

export async function validateSemanticReconciliation(
	value: unknown,
	candidates: readonly ReviewPanelCandidate[],
	context: ReviewSubmitContext,
	options: {
		allowLegacyMissingTriage?: boolean
		preExistingPathExists?: (path: string) => Promise<boolean>
	} = {},
): Promise<ValidatedReconciliation> {
	const root = requireObject(value, "Reconciliation")
	requireKeys(
		root,
		["schema_version", "findings", "decisions", "threads", "pre_existing", "edge_cases_considered", "orchestration"],
		"Reconciliation",
	)
	if (root.schema_version !== REVIEW_RECONCILIATION_VERSION) {
		throw new Error(`Reconciliation must use ${REVIEW_RECONCILIATION_VERSION}.`)
	}
	const rawFindings = requireArray(root.findings, "Reconciliation findings")
	const rawDecisions = requireArray(root.decisions, "Reconciliation decisions")
	const rawThreads = requireArray(root.threads, "Reconciliation threads")
	const rawPreExisting = requireArray(root.pre_existing ?? [], "Reconciliation pre_existing")
	if (rawPreExisting.length > RECONCILIATION_TRIAGE_LIMITS.summaryItems) {
		throw new Error(`Reconciliation pre_existing exceeds ${RECONCILIATION_TRIAGE_LIMITS.summaryItems} items.`)
	}
	const preExisting = rawPreExisting.map((value, index) => {
		const raw = requireObject(value, `Reconciliation pre_existing[${index}]`)
		requireKeys(raw, ["title", "path", "line", "note"], `Reconciliation pre_existing[${index}]`)
		return {
			title: boundedLine(
				raw.title,
				`Reconciliation pre_existing[${index}].title`,
				RECONCILIATION_TRIAGE_LIMITS.summaryTitleCharacters,
			),
			path: boundedLine(
				raw.path,
				`Reconciliation pre_existing[${index}].path`,
				RECONCILIATION_TRIAGE_LIMITS.summaryPathCharacters,
			),
			...(raw.line === undefined ? {} : { line: summaryLine(raw.line, `Reconciliation pre_existing[${index}].line`) }),
			note: boundedLine(
				raw.note,
				`Reconciliation pre_existing[${index}].note`,
				RECONCILIATION_TRIAGE_LIMITS.summaryTextCharacters,
			),
		}
	})
	const rawEdgeCases = requireArray(root.edge_cases_considered ?? [], "Reconciliation edge_cases_considered")
	if (rawEdgeCases.length > RECONCILIATION_TRIAGE_LIMITS.summaryItems) {
		throw new Error(`Reconciliation edge_cases_considered exceeds ${RECONCILIATION_TRIAGE_LIMITS.summaryItems} items.`)
	}
	const edgeCases = rawEdgeCases.map((value, index) =>
		boundedLine(
			value,
			`Reconciliation edge_cases_considered[${index}]`,
			RECONCILIATION_TRIAGE_LIMITS.summaryTextCharacters,
		),
	)
	if (rawFindings.length > DEFAULT_WRITER_LIMIT) throw new Error("Reconciliation exceeds the 50-finding limit.")
	if (rawDecisions.length !== candidates.length) {
		throw new Error(`Reconciliation must account for all ${candidates.length} candidates exactly once.`)
	}
	if (rawThreads.length > REPLY_LIMIT) throw new Error("Reconciliation exceeds the 30-reply limit.")
	let orchestration: SemanticReconciliation["orchestration"]
	if (root.orchestration !== undefined) {
		const raw = requireObject(root.orchestration, "Reconciliation orchestration")
		requireKeys(
			raw,
			["summary", "reviewed", "suite_outcome", "unresolved_questions", "resolved_environment_gaps"],
			"Reconciliation orchestration",
		)
		const suite = requireObject(raw.suite_outcome, "Reconciliation suite_outcome")
		requireKeys(suite, ["status", "note", "relevant_failures", "failing_commands"], "Reconciliation suite_outcome")
		if (suite.status !== "full" && suite.status !== "partial" && suite.status !== "not_run") {
			throw new Error("Reconciliation suite_outcome has an unsupported status.")
		}
		if (suite.relevant_failures !== undefined && typeof suite.relevant_failures !== "boolean") {
			throw new Error("Reconciliation relevant_failures must be boolean.")
		}
		const rawFailingCommands = requireArray(suite.failing_commands ?? [], "Reconciliation failing_commands")
		if (rawFailingCommands.length > RECONCILIATION_TRIAGE_LIMITS.failingCommands) {
			throw new Error(`Reconciliation failing_commands exceeds ${RECONCILIATION_TRIAGE_LIMITS.failingCommands} items.`)
		}
		const failingCommands = rawFailingCommands.map((command, index) =>
			boundedLine(
				command,
				`Reconciliation failing_commands[${index}]`,
				RECONCILIATION_TRIAGE_LIMITS.failingCommandCharacters,
			),
		)
		let relevantFailures = suite.relevant_failures
		if (suite.relevant_failures === true && failingCommands.length === 0) {
			if (!options.allowLegacyMissingTriage) {
				throw new Error(
					"Reconciliation relevant_failures requires non-empty failing_commands naming committed tests or commands that failed because of this change; reviewer-authored probes do not qualify.",
				)
			}
			// Older cached flags have no command evidence and cannot make the verdict blocking.
			relevantFailures = false
		}
		if (suite.relevant_failures !== true && failingCommands.length > 0) {
			throw new Error("Reconciliation failing_commands requires relevant_failures: true.")
		}
		const questions = requireArray(raw.unresolved_questions, "Reconciliation unresolved_questions")
		if (questions.length > 50) throw new Error("Reconciliation has too many unresolved questions.")
		const resolvedGaps = requireArray(
			raw.resolved_environment_gaps ?? [],
			"Reconciliation resolved_environment_gaps",
		).map((gap, index) => {
			const id = requireString(gap, `Reconciliation resolved_environment_gaps[${index}]`)
			if (Buffer.byteLength(id, "utf8") > 160) throw new Error("Reconciliation environment gap ID is too long.")
			return id
		})
		if (resolvedGaps.length > 50) throw new Error("Reconciliation has too many resolved environment gaps.")
		if (new Set(resolvedGaps).size !== resolvedGaps.length) {
			throw new Error("Reconciliation repeats a resolved environment gap ID.")
		}
		let reviewed: string | undefined
		if (raw.reviewed !== undefined) {
			reviewed = requireString(raw.reviewed, "Reconciliation reviewed").trim()
			if (!reviewed || /[\r\n]/.test(reviewed) || Buffer.byteLength(reviewed, "utf8") > 350) {
				throw new Error("Reconciliation reviewed must be one non-empty paragraph of at most 350 UTF-8 bytes.")
			}
		}
		orchestration = {
			summary: requireString(raw.summary, "Reconciliation summary"),
			...(reviewed === undefined ? {} : { reviewed }),
			suite_outcome: {
				status: suite.status,
				note: requireString(suite.note, "Reconciliation suite note"),
				...(relevantFailures === undefined ? {} : { relevant_failures: relevantFailures }),
				...(suite.failing_commands === undefined ? {} : { failing_commands: failingCommands }),
			},
			unresolved_questions: questions.map((question, index) =>
				requireString(question, `Reconciliation unresolved_questions[${index}]`),
			),
			...(raw.resolved_environment_gaps === undefined ? {} : { resolved_environment_gaps: resolvedGaps }),
		}
	}

	const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]))
	const decisions = new Map<string, ReconciliationDecision>()
	for (const [index, value] of rawDecisions.entries()) {
		const raw = requireObject(value, `decisions[${index}]`)
		requireKeys(raw, ["candidate_id", "disposition", "finding", "reason"], `decisions[${index}]`)
		const candidateId = requireString(raw.candidate_id, `decisions[${index}].candidate_id`)
		if (!candidateById.has(candidateId)) throw new Error(`Unknown reconciliation candidate ${candidateId}.`)
		if (decisions.has(candidateId))
			throw new Error(`Candidate ${candidateId} has more than one reconciliation decision.`)
		if (raw.disposition !== "retained" && raw.disposition !== "merged" && raw.disposition !== "rejected") {
			throw new Error(`Candidate ${candidateId} has an unsupported disposition.`)
		}
		const reason = requireString(raw.reason, `decisions[${index}].reason`)
		if (Buffer.byteLength(reason, "utf8") > 2048) throw new Error(`Candidate ${candidateId} has an oversized reason.`)
		if (raw.disposition === "rejected" && raw.finding !== undefined) {
			throw new Error(`Rejected candidate ${candidateId} cannot reference a finding.`)
		}
		if (raw.disposition !== "rejected" && raw.finding === undefined) {
			throw new Error(`Retained or merged candidate ${candidateId} must reference a finding.`)
		}
		decisions.set(candidateId, {
			candidate_id: candidateId,
			disposition: raw.disposition,
			...(raw.finding === undefined ? {} : { finding: requireString(raw.finding, `decisions[${index}].finding`) }),
			reason,
		})
	}
	if (decisions.size !== candidates.length) throw new Error("Reconciliation omitted one or more candidates.")

	const groups: Array<{ candidates: ReviewPanelCandidate[]; finding: ResolvedReconciliationFinding }> = []
	const semanticFindings: ReconciliationFinding[] = []
	const findingGroups = new Map<string, ReconciliationFinding>()
	for (const [index, value] of rawFindings.entries()) {
		const raw = requireObject(value, `findings[${index}]`)
		requireKeys(
			raw,
			[
				"id",
				"path",
				"line",
				"title",
				"description",
				"explanation",
				"suggestion",
				"priority",
				"type",
				"candidate_ids",
				"correction_reason",
				"triage",
			],
			`findings[${index}]`,
		)
		const id = requireString(raw.id, `findings[${index}].id`)
		if (findingGroups.has(id)) throw new Error(`Duplicate reconciliation finding ID ${id}.`)
		const candidateIds = requireArray(raw.candidate_ids, `findings[${index}].candidate_ids`).map(
			(candidate, position) => requireString(candidate, `findings[${index}].candidate_ids[${position}]`),
		)
		if (candidateIds.length === 0 || new Set(candidateIds).size !== candidateIds.length) {
			throw new Error(`Finding ${id} must reference each source candidate once and cannot be empty.`)
		}
		const groupCandidates = candidateIds.map((candidateId) => {
			const candidate = candidateById.get(candidateId)
			if (!candidate) throw new Error(`Finding ${id} references unknown candidate ${candidateId}.`)
			const decision = decisions.get(candidateId)
			if (!decision || decision.finding !== id || decision.disposition === "rejected") {
				throw new Error(`Finding ${id} and the decision for ${candidateId} disagree.`)
			}
			if (candidateIds.length === 1 && decision.disposition !== "retained") {
				throw new Error(`Single-candidate finding ${id} must retain ${candidateId}.`)
			}
			if (candidateIds.length > 1 && decision.disposition !== "merged") {
				throw new Error(`Multi-candidate finding ${id} must mark ${candidateId} merged.`)
			}
			return candidate
		})
		const triage =
			raw.triage === undefined
				? undefined
				: parseTriage(raw.triage, `findings[${index}].triage`, options.allowLegacyMissingTriage === true)
		const correctionReason =
			raw.correction_reason === undefined
				? undefined
				: requireString(raw.correction_reason, `findings[${index}].correction_reason`)
		if (correctionReason !== undefined && Buffer.byteLength(correctionReason, "utf8") > CORRECTION_REASON_LIMIT) {
			throw new Error(`Finding ${id} has an oversized correction_reason.`)
		}
		const copySource = groupCandidates[0]
		const input = {
			path: raw.path === undefined ? copySource.finding.path : requireString(raw.path, `findings[${index}].path`),
			line: raw.line === undefined ? copySource.finding.line : (raw.line as number),
			title: requireString(raw.title, `findings[${index}].title`),
			description:
				raw.description === undefined
					? copySource.finding.description
					: requireString(raw.description, `findings[${index}].description`),
			explanation:
				raw.explanation === undefined
					? copySource.finding.explanation
					: requireString(raw.explanation, `findings[${index}].explanation`),
			suggestion:
				raw.suggestion === undefined
					? copySource.finding.suggestion
					: requireString(raw.suggestion, `findings[${index}].suggestion`),
			priority: raw.priority as ReconciliationFinding["priority"],
			type: raw.type === undefined ? copySource.finding.type : (raw.type as NonNullable<ReconciliationFinding["type"]>),
		}
		const invalid = await validateReviewFindingInput(input, context)
		if (invalid) throw new Error(`Finding ${id} failed field or anchor validation: ${invalid.message}`)
		if (triage?.stated_scope === "non_goal" || triage?.stated_scope === "known_limit") {
			await validateOutsideScopeEvidence(context.contextDir, triage.stated_scope_evidence ?? "")
		}
		if (triage) {
			if (isDeferredScopeCandidate({ type: input.type, triage })) triage.deferred = true
			else triage.deferred = undefined
		}
		if (!triage && TRIAGE_REQUIRED_PRIORITIES.has(input.priority) && !options.allowLegacyMissingTriage) {
			throw new Error(
				`Finding ${id} at ${input.priority} requires triage with origin, origin_evidence, trigger, and trigger_note; correct the submission and retry.`,
			)
		}
		const finding: ResolvedReconciliationFinding = {
			id,
			...normalizeFindingInput(input),
			candidate_ids: candidateIds,
			...(correctionReason === undefined ? {} : { correction_reason: correctionReason }),
			...(triage === undefined ? {} : { triage }),
		}
		if (finding.triage?.origin === "pre_existing") {
			if (!options.preExistingPathExists) {
				throw new Error(
					`Finding ${id} cannot use pre_existing without a pinned-base path check; correct the submission and retry.`,
				)
			}
			if (!(await options.preExistingPathExists(finding.path))) {
				throw new Error(
					`Finding ${id} cites ${finding.path}, which does not exist at the pinned base; use introduced or unknown origin instead and retry.`,
				)
			}
		}
		if (finding.triage && requiresSafetyBoundaryHarm(finding) && !finding.triage.safety_boundary_harm) {
			throw new Error(
				`Finding ${id} is a ${finding.priority} security finding and requires triage.safety_boundary_harm to name the concrete boundary and reachable harm in one non-empty line; correct the submission and retry.`,
			)
		}
		const correctedFields = BODY_FIELDS.filter((field) => finding[field] !== copySource.finding[field])
		if (candidateIds.length === 1 && correctedFields.length > 0 && correctionReason === undefined) {
			throw new Error(`Finding ${id} rewrites ${correctedFields.join(", ")} and requires a short correction_reason.`)
		}
		findingGroups.set(id, finding)
		const orderedSources = orderedCandidates(groupCandidates)
		let matchesSource = false
		const mismatches: string[] = []
		for (const candidate of orderedSources) {
			const field = PRESERVED_FIELDS.find((field) => {
				const synthesizedBodyField =
					raw[field] !== undefined &&
					BODY_FIELDS.some((bodyField) => bodyField === field) &&
					(candidateIds.length > 1 || correctionReason !== undefined)
				return !synthesizedBodyField && candidate.finding[field] !== finding[field]
			})
			if (field === undefined) {
				matchesSource = true
				break
			}
			mismatches.push(
				`candidate ${candidate.id} first mismatch ${field}: expected ${reconciliationExcerpt(
					candidate.finding[field],
				)}, actual ${reconciliationExcerpt(finding[field])}`,
			)
		}
		if (!matchesSource) {
			const rewriteRule =
				candidateIds.length > 1
					? "may rewrite title and priority and synthesize explicitly supplied description, explanation, and suggestion fields"
					: "may rewrite title and priority and correct explicitly supplied description, explanation, and suggestion fields with correction_reason"
			throw new Error(
				`Finding ${id} ${rewriteRule}; other fields, and all omitted fields after copy-from-first normalization, must match one best-supported source candidate. Candidate checks: ${mismatches.join("; ")}.`,
			)
		}
		semanticFindings.push(finding)
		groups.push({ candidates: orderedSources, finding })
	}
	for (const [candidateId, decision] of decisions) {
		if (decision.disposition === "rejected") continue
		const group = findingGroups.get(decision.finding ?? "")
		if (!group) throw new Error(`Candidate ${candidateId} references missing finding ${decision.finding}.`)
		if (!group.candidate_ids.includes(candidateId)) {
			throw new Error(
				`Candidate ${candidateId} references finding ${group.id} but is omitted from its candidate_ids; decisions and group membership must agree bidirectionally.`,
			)
		}
	}

	const threads: ReconciliationThread[] = []
	const threadIds = new Set<string>()
	for (const [index, value] of rawThreads.entries()) {
		const raw = requireObject(value, `threads[${index}]`)
		requireKeys(
			raw,
			["thread_id", "body", "action", "verdict", "evidence_kind", "evidence", "equivalent_candidate_ids"],
			`threads[${index}]`,
		)
		const threadId = requireString(raw.thread_id, `threads[${index}].thread_id`)
		if (threadIds.has(threadId)) throw new Error(`Reconciliation contains duplicate thread ${threadId}.`)
		threadIds.add(threadId)
		const equivalent = requireArray(
			raw.equivalent_candidate_ids ?? [],
			`threads[${index}].equivalent_candidate_ids`,
		).map((candidate, position) => requireString(candidate, `threads[${index}].equivalent_candidate_ids[${position}]`))
		if (new Set(equivalent).size !== equivalent.length)
			throw new Error(`Thread ${threadId} repeats an equivalent candidate.`)
		for (const candidateId of equivalent) {
			if (!candidateById.has(candidateId))
				throw new Error(`Thread ${threadId} references unknown candidate ${candidateId}.`)
			if (decisions.get(candidateId)?.disposition !== "rejected") {
				throw new Error(`Equivalent candidate ${candidateId} must be rejected to avoid reposting an earlier finding.`)
			}
		}
		const reply = {
			thread_id: threadId,
			body: raw.body,
			action: raw.action,
			...(raw.verdict === undefined ? {} : { verdict: raw.verdict }),
			...(raw.evidence_kind === undefined ? {} : { evidence_kind: raw.evidence_kind }),
			...(raw.evidence === undefined ? {} : { evidence: raw.evidence }),
		} as ReconciliationThread
		const invalid = await validateReviewReplyInput(reply, context)
		if (invalid) throw new Error(`Thread ${threadId} is not an allowed reply: ${invalid.message}`)
		threads.push({ ...reply, equivalent_candidate_ids: equivalent })
	}

	const semantic: SemanticReconciliation = {
		schema_version: REVIEW_RECONCILIATION_VERSION,
		findings: semanticFindings,
		decisions: [...decisions.values()],
		threads,
		...(root.pre_existing === undefined ? {} : { pre_existing: preExisting }),
		...(root.edge_cases_considered === undefined ? {} : { edge_cases_considered: edgeCases }),
		...(orchestration ? { orchestration } : {}),
	}
	const publishedGroups: typeof groups = []
	for (const group of groups) {
		const triage = group.finding.triage
		const outsideScope = triage?.stated_scope === "non_goal" || triage?.stated_scope === "known_limit"
		if (outsideScope && !triage?.deferred && triage?.origin !== "pre_existing") continue
		if (!triage) {
			publishedGroups.push(group)
			continue
		}
		const presentation = triagePresentation(group.finding)
		if (triage.origin === "pre_existing" && PRE_EXISTING_SUMMARY_PRIORITIES.has(presentation.priority)) continue
		const finding = {
			...group.finding,
			...presentation,
			origin: triage.origin,
			...(triage.deferred === true && triage.origin !== "pre_existing" ? { deferred: true as const } : {}),
			explanation: triageExplanation(group.finding),
		}
		const invalid = await validateReviewFindingInput(
			{
				path: finding.path,
				line: finding.line,
				title: finding.title,
				description: finding.description,
				explanation: finding.explanation,
				suggestion: finding.suggestion,
				priority: finding.priority,
				type: finding.type,
				origin: finding.origin,
				...(finding.deferred === true ? { deferred: true } : {}),
			},
			context,
		)
		if (invalid) throw new Error(`Finding ${finding.id} triage presentation failed validation: ${invalid.message}`)
		publishedGroups.push({ candidates: group.candidates, finding })
	}
	const packed = buildReconciledCheckpoint(publishedGroups)
	const findings = packed.records
	if (findings.length !== publishedGroups.length) {
		throw new Error("Reconciled findings exceed the shared 1 MiB output limit.")
	}
	// Serialize once here as a size/schema guard; the coordinator performs the
	// actual atomic write after finding and summary state have been computed.
	serializeFinalFindings(findings)
	return {
		semantic,
		findings,
		provenance: packed.provenance,
		provenanceTruncatedCount: packed.provenanceTruncatedCount,
	}
}
