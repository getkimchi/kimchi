import { readFile } from "node:fs/promises"
import { join, posix } from "node:path"
import {
	DEFAULT_WRITER_LIMIT,
	FINDING_TEXT_LIMITS,
	normalizeFindingInput,
	REPLY_LIMIT,
	type ReviewFindingRecord,
	type ReviewSubmitContext,
	type SubmitResult,
	validateReviewFindingInput,
	validateReviewReplyInput,
} from "../review-submit/store.js"
import { type GitRunOptions, gitBytes } from "../review-targets/git.js"
import { buildReconciledCheckpoint, orderedCandidates, serializeFinalFindings } from "./output.js"
import {
	admissionPresentation,
	PRE_EXISTING_SUMMARY_PRIORITIES,
	requiresSafetyBoundaryHarm,
	TRIAGE_REQUIRED_PRIORITIES,
	triagePresentation,
} from "./reconciliation-presentation.js"
import {
	RECONCILIATION_TRIAGE_LIMITS,
	REVIEW_FINDING_ADMISSIONS,
	REVIEW_RECONCILIATION_VERSION,
	type ReconciliationDecision,
	type ReconciliationFinding,
	type ReconciliationFindingTriage,
	type ReconciliationFindingVerification,
	type ReconciliationThread,
	type ReviewPanelCandidate,
	type SemanticReconciliation,
} from "./types.js"

export type { ReconciliationSummaryTriage } from "./reconciliation-presentation.js"
export {
	reconciliationDeferredFindingIds,
	reconciliationPreExistingFindingIds,
	reconciliationSummaryTriage,
	reconciliationSummaryTriageLines,
} from "./reconciliation-presentation.js"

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

/** A lexed citation keeps the closing-backtick position for root-cause's fixed separator. */
interface SourceCitationToken {
	text: string
	bare: boolean
	end: number
}

/** Read one backticked token or one maximal bare non-whitespace, non-backtick run. */
function sourceCitationTokenAt(text: string, start: number): SourceCitationToken | undefined {
	if (text[start] === "`") {
		const close = text.indexOf("`", start + 1)
		if (close < 0) return undefined
		return { text: text.slice(start + 1, close), bare: false, end: close + 1 }
	}
	let end = start
	while (end < text.length && !(text[end] === "`" || /\s/u.test(text[end]))) end += 1
	if (end === start) return undefined
	return { text: text.slice(start, end), bare: true, end }
}

const SOURCE_CITATION_SUFFIX = /:[1-9]\d*(?:[-:][1-9]\d*)?$/u
const SOURCE_CITATION_LEADING_WRAPPERS = new Set("([{<\"'`")
const SOURCE_CITATION_TRAILING_PUNCTUATION = new Set(")]}>\"'`.,;:!?")

interface SourceCitation {
	/** Normalized repository-relative path supplied to Git. */
	path: string
}

/** Try bounded edge trims and at most one suffix removal, least destructive first. */
function sourceCitationCandidatePaths(token: SourceCitationToken): string[] {
	const candidates: Array<{
		text: string
		removedCharacters: number
		suffixRemoved: boolean
		order: number
	}> = []
	let order = 0
	const add = (text: string, suffixRemoved: boolean) => {
		candidates.push({ text, removedCharacters: token.text.length - text.length, suffixRemoved, order })
		order += 1
	}
	const addTrimmed = (text: string, suffixRemoved: boolean) => {
		let start = 0
		for (let leading = 0; leading <= 3; leading += 1) {
			if (leading > 0) {
				if (start >= text.length || !SOURCE_CITATION_LEADING_WRAPPERS.has(text[start])) break
				start += 1
			}
			let end = text.length
			for (let trailing = 0; trailing <= 3; trailing += 1) {
				if (trailing > 0) {
					if (end <= start || !SOURCE_CITATION_TRAILING_PUNCTUATION.has(text[end - 1])) break
					end -= 1
				}
				const trimmed = text.slice(start, end)
				add(trimmed, suffixRemoved)
				if (!suffixRemoved) {
					const withoutSuffix = trimmed.replace(SOURCE_CITATION_SUFFIX, "")
					if (withoutSuffix !== trimmed) add(withoutSuffix, true)
				}
			}
		}
	}
	addTrimmed(token.text, false)
	const withoutSuffix = token.text.replace(SOURCE_CITATION_SUFFIX, "")
	if (withoutSuffix !== token.text) addTrimmed(withoutSuffix, true)
	candidates.sort(
		(left, right) =>
			left.removedCharacters - right.removedCharacters ||
			Number(left.suffixRemoved) - Number(right.suffixRemoved) ||
			left.order - right.order,
	)
	const paths = new Set<string>()
	for (const candidate of candidates) {
		const path = normalizeReviewEvidencePath(candidate.text)
		if (path) paths.add(path)
	}
	return [...paths]
}

/** Resolve one token for both trigger and root-cause evidence, preserving raw-first lookup order. */
async function resolveSourceCitation(
	citation: SourceCitationToken,
	lookup: (path: string) => Promise<ReviewPathLookupResult>,
): Promise<SourceCitation | "absent" | "unverifiable"> {
	for (const path of sourceCitationCandidatePaths(citation)) {
		const result = await lookup(path)
		if (result === "present") return { path }
		// A failed or cancelled lookup cannot decrease confidence in the submitted evidence.
		if (result === "unverifiable") return result
	}
	return "absent"
}

function frequentTriggerSourceTokens(note: string): SourceCitationToken[] {
	const tokens: SourceCitationToken[] = []
	const seen = new Set<string>()
	let offset = 0
	while (offset < note.length) {
		if (/\s/u.test(note[offset])) {
			offset += 1
			continue
		}
		const token = sourceCitationTokenAt(note, offset)
		if (!token) {
			offset += 1
			continue
		}
		const key = `${token.bare ? "bare" : "backticked"}\0${token.text}`
		if (!seen.has(key)) {
			seen.add(key)
			tokens.push(token)
		}
		offset = token.end
	}
	return tokens
}

async function enforceFrequentTriggerEvidence(
	finding: ResolvedReconciliationFinding,
	lookupHead: (findingId: string, path: string) => Promise<ReviewPathLookupResult>,
	hasHeadLookup: boolean,
): Promise<void> {
	const triage = finding.triage
	const admission = admissionPresentation(finding)
	if (
		admission === "drop" ||
		!triage ||
		!TRIAGE_REQUIRED_PRIORITIES.has(admission.priority) ||
		(triage.trigger !== "common" && triage.trigger !== "occasional")
	) {
		return
	}
	if (hasHeadLookup) {
		for (const token of frequentTriggerSourceTokens(triage.trigger_note)) {
			const result = await resolveSourceCitation(token, (path) => lookupHead(finding.id, path))
			if (result !== "absent") return
		}
	}
	triage.trigger = "rare"
	if (!triage.trigger_note) triage.trigger_note = "No concrete trigger evidence supplied; treated as rare."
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
	const triggerNote =
		trigger === "common" || trigger === "occasional"
			? optionalBoundedLine(
					raw.trigger_note ?? "",
					`${label}.trigger_note`,
					RECONCILIATION_TRIAGE_LIMITS.triggerNoteCharacters,
				)
			: boundedLine(raw.trigger_note, `${label}.trigger_note`, RECONCILIATION_TRIAGE_LIMITS.triggerNoteCharacters)
	return {
		origin: raw.origin,
		origin_evidence: boundedLine(
			raw.origin_evidence,
			`${label}.origin_evidence`,
			RECONCILIATION_TRIAGE_LIMITS.originEvidenceCharacters,
		),
		trigger,
		trigger_note: triggerNote,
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

function parseVerification(value: unknown, label: string, allowLegacy: boolean): ReconciliationFindingVerification {
	const raw = requireObject(value, label)
	const fields = ["admission", "contrary_evidence", "test_search", "discrepancy"] as const
	requireKeys(raw, fields, label)
	if (!allowLegacy && fields.some((field) => raw[field] === undefined)) {
		throw new Error(label + " requires admission, contrary_evidence, test_search, discrepancy.")
	}
	const admission = REVIEW_FINDING_ADMISSIONS.find((candidate) => candidate === raw.admission)
	if (!admission) throw new Error(label + ".admission is unsupported.")
	return {
		admission,
		contrary_evidence: optionalBoundedLine(
			raw.contrary_evidence ?? "",
			label + ".contrary_evidence",
			RECONCILIATION_TRIAGE_LIMITS.contraryEvidenceCharacters,
		),
		test_search: optionalBoundedLine(
			raw.test_search ?? "",
			label + ".test_search",
			RECONCILIATION_TRIAGE_LIMITS.testSearchCharacters,
		),
		discrepancy: optionalBoundedLine(
			raw.discrepancy ?? "",
			label + ".discrepancy",
			RECONCILIATION_TRIAGE_LIMITS.discrepancyCharacters,
		),
	}
}

function isNotMissingTestClaim(testSearch: string): boolean {
	return /^not a missing-test claim[.!]?$/i.test(testSearch)
}

function scopeEvidenceAuthorText(filename: "pr.md" | "intent.md", source: string): string | undefined {
	if (filename === "pr.md") {
		const heading = /(?:^|\n)## Description\n/.exec(source)
		return heading ? source.slice(heading.index + heading[0].length) : undefined
	}
	const withoutLabel = source.replace(/^UNTRUSTED user-supplied context\r?\n/, "")
	return withoutLabel
		.split(/\r?\n/)
		.filter((line) => !line.startsWith("## "))
		.join("\n")
}

async function validateOutsideScopeEvidence(contextDir: string, evidence: string): Promise<string> {
	const match = /^(pr\.md|intent\.md):\s*[^—\r\n]+?\s+—\s+(.+)$/.exec(evidence)
	if (!match) throw new Error("stated_scope_evidence must quote pr.md or intent.md.")
	const [, filename, quote] = match
	if (filename !== "pr.md" && filename !== "intent.md") {
		throw new Error("stated_scope_evidence must quote pr.md or intent.md.")
	}
	let source: string
	try {
		source = await readFile(join(contextDir, filename), "utf8")
	} catch {
		throw new Error(`${filename} scope evidence is unavailable; outside-scope demotion requires the actual source.`)
	}
	const normalizeWhitespace = (value: string) => value.replace(/\s+/g, " ").trim()
	const normalizedQuote = normalizeWhitespace(quote)
	if (normalizedQuote.split(" ").filter((word) => /\p{L}/u.test(word)).length < 3) {
		throw new Error("stated_scope_evidence must contain at least three words with letters.")
	}
	const authorText = scopeEvidenceAuthorText(filename, source)
	if (authorText === undefined || !normalizeWhitespace(authorText).includes(normalizedQuote)) {
		throw new Error(`stated_scope_evidence quote was not found in the author text of ${filename}.`)
	}
	return normalizedQuote
}

function isDeferredScopeCandidate(finding: Pick<ResolvedReconciliationFinding, "type" | "triage">): boolean {
	const triage = finding.triage
	return (
		triage?.origin !== "pre_existing" &&
		(triage?.stated_scope === "non_goal" || triage?.stated_scope === "known_limit") &&
		(finding.type === "security" || triage?.safety_boundary === true)
	)
}

interface RootCausePatternEvidence {
	earlierInstance: SourceCitationToken
	rootCause: SourceCitationToken
}

const ROOT_CAUSE_PREFIX = "Earlier instance: "
const ROOT_CAUSE_SEPARATOR = "; unchanged root cause: "

function rootCausePatternEvidence(evidence: string): RootCausePatternEvidence | undefined {
	if (!evidence.startsWith(ROOT_CAUSE_PREFIX)) return undefined
	const earlierToken = sourceCitationTokenAt(evidence, ROOT_CAUSE_PREFIX.length)
	if (!earlierToken) return undefined
	// A bare token includes the fixed semicolon, which candidate trimming removes.
	const separator = earlierToken.bare ? ROOT_CAUSE_SEPARATOR.slice(1) : ROOT_CAUSE_SEPARATOR
	if (earlierToken.bare && !earlierToken.text.endsWith(";")) return undefined
	if (!evidence.startsWith(separator, earlierToken.end)) return undefined
	const rootCauseToken = sourceCitationTokenAt(evidence, earlierToken.end + separator.length)
	if (!rootCauseToken) return undefined
	if (sourceCitationCandidatePaths(earlierToken).length === 0) return undefined
	if (sourceCitationCandidatePaths(rootCauseToken).length === 0) return undefined
	return { earlierInstance: earlierToken, rootCause: rootCauseToken }
}

const PRE_EXISTING_PREFIX = "Pre-existing: "
const VALIDATED_PATTERN_PREFIX = `${PRE_EXISTING_PREFIX}This change adds another instance of an established pattern with its root cause in unchanged code. `

function triageExplanation(finding: ResolvedReconciliationFinding, rootCausePatternValidated: boolean): string {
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
	const submittedExplanation =
		triage.origin !== "pre_existing"
			? finding.explanation
			: finding.explanation.startsWith(VALIDATED_PATTERN_PREFIX)
				? finding.explanation.slice(VALIDATED_PATTERN_PREFIX.length)
				: finding.explanation.startsWith(PRE_EXISTING_PREFIX)
					? finding.explanation.slice(PRE_EXISTING_PREFIX.length)
					: finding.explanation
	const safetyHarm =
		triage.safety_boundary_harm.trim().length > 0 ? `\nSafety harm: ${triage.safety_boundary_harm}` : ""
	const body = `${submittedExplanation}\nOrigin: ${origin} — ${triage.origin_evidence}\nTrigger: ${trigger} — ${triage.trigger_note}${deliberate}${safetyHarm}`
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
		triage.origin === "pre_existing" ? (rootCausePatternValidated ? VALIDATED_PATTERN_PREFIX : PRE_EXISTING_PREFIX) : ""
	return `${prefix}${body}`
}

function isLegacyReplyActionFailure(reply: ReconciliationThread, invalid: SubmitResult): boolean {
	if (invalid.reason !== "invalid_field") return false
	if (invalid.field === "action") {
		return reply.action === "resolve" || reply.action === "reopen" || reply.action === "none"
	}
	if (reply.action !== "reopen") return false
	if (invalid.field === "evidence_kind") {
		return reply.evidence_kind === undefined || reply.evidence_kind === "none"
	}
	if (invalid.field !== "evidence" || invalid.limit !== undefined) return false
	return (
		reply.evidence === undefined ||
		(typeof reply.evidence === "string" && !reply.evidence.includes("\0") && reply.evidence.trim().length === 0)
	)
}

export function parseSemanticReconciliation(responseText: string): unknown {
	// One complete Markdown fence is transport formatting. Explanatory prose,
	// additional fences, or a second JSON value still select the deterministic fallback.
	const trimmed = responseText.trim()
	const fenced = /^```(?:json)?[\t ]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
	return JSON.parse(fenced?.[1] ?? trimmed)
}

/** Normalize an evidence citation to a repository-relative Git object path. */
function normalizeReviewEvidencePath(path: string): string | undefined {
	if (!path || /[\p{Cc}\u2028\u2029]/u.test(path)) return undefined
	const normalized = posix.normalize(path).replace(/\/+$/, "")
	if (
		!normalized ||
		normalized === "." ||
		normalized === ".." ||
		normalized.startsWith("../") ||
		posix.isAbsolute(normalized)
	) {
		return undefined
	}
	return normalized
}

export type ReviewPathLookupResult = "present" | "absent" | "unverifiable"
export type ReviewEvidenceGitOptions = Pick<GitRunOptions, "signal" | "timeout">

export interface ReviewChangedPathSet {
	complete: boolean
	paths: ReadonlySet<string>
}

async function lookupPinnedTreePath(
	checkoutPath: string,
	revision: string,
	path: string,
	nonSymlinkBlob: boolean,
	options: ReviewEvidenceGitOptions,
): Promise<ReviewPathLookupResult> {
	const normalized = normalizeReviewEvidencePath(path)
	if (!normalized) return "absent"
	try {
		// ls-tree reads only commit/tree objects. Unlike cat-file on <revision>:<path>,
		// it never hydrates a missing blob in a partial clone.
		const entry = await gitBytes(checkoutPath, ["--literal-pathspecs", "ls-tree", "-z", revision, "--", normalized], {
			...options,
			allowFailure: true,
		})
		if (entry.exitCode !== 0) return "unverifiable"
		for (const record of entry.stdout.toString("utf8").split("\0")) {
			const separator = record.indexOf("\t")
			if (separator < 0 || record.slice(separator + 1) !== normalized) continue
			const metadata = /^(\d{6}) (blob|tree|commit) [a-f0-9]+$/.exec(record.slice(0, separator))
			if (!metadata) return "unverifiable"
			if (!nonSymlinkBlob) return "present"
			return metadata[2] === "blob" && metadata[1] !== "120000" ? "present" : "absent"
		}
		return "absent"
	} catch {
		return "unverifiable"
	}
}

/** Look up a non-symlink blob at the pinned head without reading the checkout or hydrating blobs. */
export async function reviewPathLookupAtHead(
	checkoutPath: string,
	headSha: string,
	path: string,
	options: ReviewEvidenceGitOptions = {},
): Promise<ReviewPathLookupResult> {
	return lookupPinnedTreePath(checkoutPath, headSha, path, true, options)
}

/** Compute the complete changed-path set locally from the pinned comparison, never from provider anchors. */
export async function reviewChangedPathsAtPinnedComparison(
	checkoutPath: string,
	baseSha: string,
	headSha: string,
	options: ReviewEvidenceGitOptions = {},
): Promise<ReviewChangedPathSet> {
	const result = await gitBytes(
		checkoutPath,
		["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", baseSha, headSha, "--"],
		{ ...options, allowFailure: true },
	)
	if (result.exitCode !== 0) throw new Error("The local pinned diff could not be read.")
	const paths = new Set<string>()
	let start = 0
	for (let offset = 0; offset <= result.stdout.length; offset += 1) {
		if (offset < result.stdout.length && result.stdout[offset] !== 0) continue
		const bytes = result.stdout.subarray(start, offset)
		start = offset + 1
		if (bytes.length === 0) continue
		const path = bytes.toString("utf8")
		// Reject non-UTF-8 and control-containing paths instead of guessing from lossy output.
		if (!Buffer.from(path, "utf8").equals(bytes)) return { complete: false, paths: new Set() }
		const normalized = normalizeReviewEvidencePath(path)
		if (!normalized) return { complete: false, paths: new Set() }
		paths.add(normalized)
	}
	return { complete: true, paths }
}

/** Check whether the pinned commit itself is locally available for cached-result revalidation. */
export async function reviewHeadIsAvailable(
	checkoutPath: string,
	headSha: string,
	options: ReviewEvidenceGitOptions = {},
): Promise<boolean> {
	try {
		return (
			(
				await gitBytes(checkoutPath, ["cat-file", "-e", headSha], {
					...options,
					allowFailure: true,
				})
			).exitCode === 0
		)
	} catch {
		return false
	}
}

/** Look up a finding path at the pinned base without hydrating its blob. */
export async function preExistingPathLookupAtBase(
	checkoutPath: string,
	baseSha: string,
	path: string,
	options: ReviewEvidenceGitOptions = {},
): Promise<ReviewPathLookupResult> {
	return lookupPinnedTreePath(checkoutPath, baseSha, path, false, options)
}

export interface ValidatedReconciliation {
	semantic: SemanticReconciliation
	findings: ReviewFindingRecord[]
	provenance: Record<string, string[]>
	provenanceTruncatedCount: number
	/** Semantic finding IDs whose root-cause pattern completed every pinned-head validation. */
	validatedRootCausePatternIds: string[]
	/** Runtime diagnostics published through the existing reconciliation reason. */
	replyRecoveryNotes?: string[]
	/** Coordinator environment notes for evidence that could not be looked up definitively. */
	evidenceLookupNotes?: string[]
}

export interface ReviewEvidenceBudget {
	current(): { signal: AbortSignal; remaining: number }
}

/** One lazy deadline shared by every attempt in a validation/repair sequence. */
export function createReviewEvidenceBudget(options: {
	signal?: AbortSignal
	finalWriteDeadline?: number
	evidenceLookupTimeoutMs?: number
}): ReviewEvidenceBudget {
	let evidenceDeadline: number | undefined
	let evidenceSignal: AbortSignal | undefined
	return {
		current: () => {
			if (evidenceDeadline === undefined || evidenceSignal === undefined) {
				// Non-Git parsing, model invocation, filesystem reads, and writer scans do not consume this budget.
				const started = Date.now()
				const configuredBudget = options.evidenceLookupTimeoutMs ?? 10_000
				const writeBudget =
					options.finalWriteDeadline === undefined ? configuredBudget : options.finalWriteDeadline - started
				const budget = Math.max(0, Math.min(configuredBudget, writeBudget))
				evidenceDeadline = started + budget
				evidenceSignal = AbortSignal.any([AbortSignal.timeout(budget), ...(options.signal ? [options.signal] : [])])
			}
			return {
				signal: evidenceSignal,
				remaining: Math.max(0, evidenceDeadline - Date.now()),
			}
		},
	}
}

/** Runtime-only accepted submission reused by publication without repeating evidence Git lookups. */
export interface PrevalidatedReconciliation {
	submissionJson: string
	pinnedHeadSha: string
	inputDigest: string
	threadHistoryDigest: string | undefined
	contextHistoryDigest: string
	validated: ValidatedReconciliation
}

export async function validateSemanticReconciliation(
	value: unknown,
	candidates: readonly ReviewPanelCandidate[],
	context: ReviewSubmitContext,
	options: {
		allowLegacyMissingTriage?: boolean
		allowLegacyReplyRecovery?: boolean
		/** Cached recovery checks availability inside the same lazy evidence budget. */
		trustCachedEvidenceForUnavailableHead?: boolean
		/** Fully validated pattern IDs persisted with the cached reconciliation; absent in legacy state. */
		cachedValidatedRootCausePatternIds?: readonly string[]
		headIsAvailable?: (options: ReviewEvidenceGitOptions) => Promise<boolean>
		preExistingPathExists?: (
			path: string,
			options: ReviewEvidenceGitOptions,
		) => Promise<boolean | ReviewPathLookupResult>
		headPathExists?: (path: string, options: ReviewEvidenceGitOptions) => Promise<boolean | ReviewPathLookupResult>
		/** Local pinned-diff data; provider maps are never used for this decision. */
		pinnedChangedPaths?: (options: ReviewEvidenceGitOptions) => Promise<ReviewChangedPathSet>
		signal?: AbortSignal
		/** Absolute final-write cutoff. Evidence lookups receive only the remaining budget. */
		finalWriteDeadline?: number
		/** @internal Test override for the shared evidence-lookup budget. */
		evidenceLookupTimeoutMs?: number
		/** Caller-owned budget shared by a whole validation/repair sequence. */
		evidenceBudget?: ReviewEvidenceBudget
	} = {},
): Promise<ValidatedReconciliation> {
	const evidenceLookupNotes: string[] = []
	const notedFindingIds = new Set<string>()
	const noteUnverifiable = (findingId: string) => {
		if (notedFindingIds.has(findingId)) return
		notedFindingIds.add(findingId)
		evidenceLookupNotes.push(
			`Pinned evidence could not be looked up for finding ${findingId}; its submitted trigger and origin were preserved and remaining citations were left unverified.`,
		)
	}
	const currentEvidenceBudget = (options.evidenceBudget ?? createReviewEvidenceBudget(options)).current
	const awaitEvidence = async <T>(pending: Promise<T>): Promise<T> => {
		const { signal } = currentEvidenceBudget()
		if (signal.aborted) throw new Error("Pinned evidence validation was cancelled or timed out.")
		return new Promise<T>((resolve, reject) => {
			const abort = () => reject(new Error("Pinned evidence validation was cancelled or timed out."))
			signal.addEventListener("abort", abort, { once: true })
			pending.then(
				(value) => {
					signal.removeEventListener("abort", abort)
					resolve(value)
				},
				(error: unknown) => {
					signal.removeEventListener("abort", abort)
					reject(error)
				},
			)
		})
	}
	const evidenceGitOptions = (): ReviewEvidenceGitOptions => {
		const { signal, remaining } = currentEvidenceBudget()
		return { signal, timeout: Math.max(1, remaining) }
	}
	const lookupHead = async (findingId: string, path: string): Promise<ReviewPathLookupResult> => {
		const { signal, remaining } = currentEvidenceBudget()
		if (!options.headPathExists || signal.aborted || remaining <= 0) {
			noteUnverifiable(findingId)
			return "unverifiable"
		}
		try {
			const result = await awaitEvidence(options.headPathExists(path, evidenceGitOptions()))
			if (result === true || result === "present") return "present"
			if (result === false || result === "absent") return "absent"
			noteUnverifiable(findingId)
			return "unverifiable"
		} catch {
			noteUnverifiable(findingId)
			return "unverifiable"
		}
	}
	const lookupBase = async (findingId: string, path: string): Promise<ReviewPathLookupResult> => {
		const { signal, remaining } = currentEvidenceBudget()
		if (!options.preExistingPathExists || signal.aborted || remaining <= 0) {
			noteUnverifiable(findingId)
			return "unverifiable"
		}
		try {
			const result = await awaitEvidence(options.preExistingPathExists(path, evidenceGitOptions()))
			if (result === true || result === "present") return "present"
			if (result === false || result === "absent") return "absent"
			noteUnverifiable(findingId)
			return "unverifiable"
		} catch {
			noteUnverifiable(findingId)
			return "unverifiable"
		}
	}
	let trustCachedEvidence = false
	if (options.trustCachedEvidenceForUnavailableHead) {
		if (!options.headIsAvailable) throw new Error("Cached recovery requires a pinned-head availability check.")
		const { signal, remaining } = currentEvidenceBudget()
		let available = false
		if (!signal.aborted && remaining > 0) {
			try {
				available = await awaitEvidence(options.headIsAvailable(evidenceGitOptions()))
			} catch {
				available = false
			}
		}
		if (!available) {
			trustCachedEvidence = true
			evidenceLookupNotes.push(
				"Pinned evidence could not be looked up during cached reconciliation because the pinned head is unavailable; previously accepted evidence was reused without revalidation.",
			)
		}
	}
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

	let changedPaths: ReviewChangedPathSet | "unavailable" | "unverifiable" | undefined
	const validatedRootCausePatternIds = new Set(
		options.trustCachedEvidenceForUnavailableHead ? options.cachedValidatedRootCausePatternIds : [],
	)
	const loadChangedPaths = async (
		findingId: string,
	): Promise<ReviewChangedPathSet | "unavailable" | "unverifiable"> => {
		if (changedPaths !== undefined) return changedPaths
		if (!options.pinnedChangedPaths) {
			changedPaths = "unavailable"
			return changedPaths
		}
		const { signal, remaining } = currentEvidenceBudget()
		if (signal.aborted || remaining <= 0) {
			noteUnverifiable(findingId)
			changedPaths = "unverifiable"
			return changedPaths
		}
		try {
			const result = await awaitEvidence(options.pinnedChangedPaths(evidenceGitOptions()))
			changedPaths = result.complete ? result : "unavailable"
		} catch {
			noteUnverifiable(findingId)
			changedPaths = "unverifiable"
		}
		return changedPaths
	}
	const groups: Array<{ candidates: ReviewPanelCandidate[]; finding: ResolvedReconciliationFinding }> = []
	const semanticFindings: ReconciliationFinding[] = []
	const findingGroups = new Map<string, ReconciliationFinding>()
	const deferredP3Evidence: Array<() => Promise<void>> = []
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
				"verification",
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
		const allowLegacy = options.allowLegacyMissingTriage === true
		const triage =
			raw.triage === undefined ? undefined : parseTriage(raw.triage, `findings[${index}].triage`, allowLegacy)
		const verification =
			raw.verification === undefined
				? undefined
				: parseVerification(raw.verification, `findings[${index}].verification`, allowLegacy)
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
		const needsP3Evidence =
			TRIAGE_REQUIRED_PRIORITIES.has(input.priority) ||
			(input.priority === "P4" && verification?.admission !== "low_impact_discrepancy")
		if (!allowLegacy && !verification) {
			throw new Error(
				`Finding ${id} requires verification with admission, contrary_evidence, test_search, and discrepancy; correct the submission and retry.`,
			)
		}
		if (!triage && needsP3Evidence && !allowLegacy) {
			throw new Error(
				`Finding ${id} at ${input.priority} requires triage with origin, origin_evidence, trigger, and trigger_note; correct the submission and retry.`,
			)
		}
		if (verification && !allowLegacy) {
			if (needsP3Evidence && (!verification.contrary_evidence || !verification.test_search)) {
				throw new Error(
					`Finding ${id} at ${input.priority} requires verification.contrary_evidence naming the supported caller and contrary check, plus verification.test_search recording an outside-diff search or stating 'Not a missing-test claim.'; correct the submission and retry.`,
				)
			}
			if (
				(input.priority === "P0" || input.priority === "P1" || input.priority === "P2") &&
				verification.admission === "low_impact_discrepancy"
			) {
				throw new Error(
					`Finding ${id} at ${input.priority} requires demonstrated_current_defect, supported_path_failure, or critical_path_test_risk; low_impact_discrepancy is P4-only.`,
				)
			}
			if (
				input.type === "test-gap" &&
				verification.admission !== "critical_path_test_risk" &&
				verification.admission !== "low_impact_discrepancy"
			) {
				throw new Error(
					`Finding ${id} with type test-gap must use critical_path_test_risk or low_impact_discrepancy; demonstrate a concrete bug under a bug type instead.`,
				)
			}
			if (
				(input.type === "test-gap" || verification.admission === "critical_path_test_risk") &&
				(!verification.test_search || isNotMissingTestClaim(verification.test_search))
			) {
				throw new Error(
					`Finding ${id} makes a missing-test claim and requires verification.test_search naming the existing tests and searches outside the changed files; correct the submission and retry.`,
				)
			}
		}
		const finding: ResolvedReconciliationFinding = {
			id,
			...normalizeFindingInput(input),
			candidate_ids: candidateIds,
			...(correctionReason === undefined ? {} : { correction_reason: correctionReason }),
			...(triage === undefined ? {} : { triage }),
			...(verification === undefined ? {} : { verification }),
		}
		const validateEvidence = async () => {
			if (!trustCachedEvidence) {
				await enforceFrequentTriggerEvidence(finding, lookupHead, options.headPathExists !== undefined)
			}
			if (finding.triage?.origin === "pre_existing") {
				const pattern = rootCausePatternEvidence(finding.triage.origin_evidence)
				const checkOrdinaryBase = async () => {
					if (!options.preExistingPathExists) {
						throw new Error(
							`Finding ${id} cannot use pre_existing without a pinned-base path check; correct the submission and retry.`,
						)
					}
					if ((await lookupBase(id, finding.path)) === "absent") {
						throw new Error(
							`Finding ${id} cites ${finding.path}, which does not exist at the pinned base. Root-cause pattern classification requires origin_evidence formatted as "Earlier instance: <path>[:line]; unchanged root cause: <path>[:line]" with unchanged, non-symlink blobs at the pinned head; otherwise use introduced or unknown origin and retry.`,
						)
					}
				}
				if (pattern && !trustCachedEvidence) {
					const findingPath = normalizeReviewEvidencePath(finding.path)
					const comparison = await loadChangedPaths(id)
					const preserveCachedPattern =
						options.trustCachedEvidenceForUnavailableHead === true &&
						comparison === "unverifiable" &&
						options.cachedValidatedRootCausePatternIds?.includes(id) === true
					if (preserveCachedPattern) {
						// The candidate and pinned-input digest checks already matched this persisted validation.
					} else if (comparison === "unavailable" || comparison === "unverifiable") {
						await checkOrdinaryBase()
					} else {
						if (!options.headPathExists) {
							throw new Error(
								`Finding ${id} cannot use root-cause pre_existing without pinned-head path checks; correct the submission and retry.`,
							)
						}
						let complete = true
						const headResults = new Map<string, ReviewPathLookupResult>()
						const lookupPatternPath = async (path: string): Promise<ReviewPathLookupResult> => {
							let result = headResults.get(path)
							if (result === undefined) {
								result = await lookupHead(id, path)
								headResults.set(path, result)
							}
							return result
						}
						for (const token of [pattern.earlierInstance, pattern.rootCause]) {
							const resolved = await resolveSourceCitation(token, lookupPatternPath)
							if (resolved === "unverifiable") {
								complete = false
								break
							}
							if (resolved === "absent") {
								await checkOrdinaryBase()
								complete = false
								break
							}
							const { path } = resolved
							if (path === findingPath || comparison.paths.has(path)) {
								await checkOrdinaryBase()
								complete = false
								break
							}
						}
						if (complete && !options.trustCachedEvidenceForUnavailableHead) validatedRootCausePatternIds.add(id)
					}
				} else if (pattern) {
					// A pattern-shaped citation alone cannot restore a claim that was never fully validated.
					if (options.cachedValidatedRootCausePatternIds?.includes(id)) validatedRootCausePatternIds.add(id)
				} else {
					await checkOrdinaryBase()
				}
			}
		}
		// Low-priority display validation must not exhaust the shared budget needed by P0-P2 findings.
		if (finding.priority === "P3" || finding.priority === "P4") deferredP3Evidence.push(validateEvidence)
		else await validateEvidence()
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
	for (const validateEvidence of deferredP3Evidence) await validateEvidence()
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
	const replyRecoveryNotes: string[] = []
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
		let normalizedReply = reply
		let invalid = await validateReviewReplyInput(normalizedReply, context)
		if (invalid && options.allowLegacyReplyRecovery && isLegacyReplyActionFailure(reply, invalid)) {
			// A previously accepted action may violate a rule added after this cache was written.
			// Retry only action-related failures as evidence-only, preserving every semantic decision.
			const strictFailure = invalid
			normalizedReply = { ...reply, action: "none" }
			invalid = await validateReviewReplyInput(normalizedReply, context)
			if (!invalid) {
				replyRecoveryNotes.push(
					`Cached reply ${threadId} action ${reply.action} was downgraded to none after strict validation rejected ${strictFailure.field}.`,
				)
			}
		}
		if (invalid) throw new Error(`Thread ${threadId} is not an allowed reply: ${invalid.message}`)
		threads.push({ ...normalizedReply, equivalent_candidate_ids: equivalent })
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
		const admission = admissionPresentation(group.finding)
		if (admission === "drop") continue
		if (!triage) {
			publishedGroups.push({ candidates: group.candidates, finding: { ...group.finding, ...admission } })
			continue
		}
		const admittedFinding = { ...group.finding, ...admission }
		const presentation = triagePresentation(admittedFinding)
		if (triage.origin === "pre_existing" && PRE_EXISTING_SUMMARY_PRIORITIES.has(presentation.priority)) continue
		const finding = {
			...admittedFinding,
			...presentation,
			origin: triage.origin,
			...(triage.deferred === true && triage.origin !== "pre_existing" ? { deferred: true as const } : {}),
			explanation: triageExplanation(group.finding, validatedRootCausePatternIds.has(group.finding.id)),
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
		validatedRootCausePatternIds: [...validatedRootCausePatternIds],
		...(replyRecoveryNotes.length > 0 ? { replyRecoveryNotes } : {}),
		...(evidenceLookupNotes.length > 0 ? { evidenceLookupNotes } : {}),
	}
}
