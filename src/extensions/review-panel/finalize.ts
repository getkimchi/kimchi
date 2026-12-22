import { createHash } from "node:crypto"
import { lstat, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { utf8Prefix } from "../../shared/utf8-prefix.js"
import { reviewWorktreeScratchDir } from "../review-runner/index.js"
import {
	type EnvironmentGap,
	MAX_OUTPUT_FILE_BYTES,
	MAX_SUMMARY_BODY_BYTES,
	REPLY_LIMIT,
	REPLY_SCHEMA_VERSION,
	type ReviewFindingRecord,
	type ReviewReplyRecord,
	type ReviewSummaryRecord,
	SUMMARY_SCHEMA_VERSION,
	SUMMARY_TRIAGE_LIMITS,
	type SummaryInput,
	submitSummary,
} from "../review-submit/store.js"
import { completionForCoverage, reviewChecksForOutcome } from "./checks.js"
import { boundedText } from "./excerpt.js"
import { reviewLensDisplayName } from "./lenses.js"
import {
	type ReviewEncounteredEnvironmentGap,
	readReviewOrchestrationState,
	readReviewSetupState,
	reviewSetupFailures,
	writeReviewCoverageArtifact,
} from "./orchestration-state.js"
import {
	atomicWriteReviewFile,
	buildFallbackCheckpoint,
	buildFinalFallback,
	candidateInputDigest,
	capFinalReviewFindings,
	orderedCandidates,
	readFinalFindings,
	reviewPanelPaths,
	writePresentedFinalFindings,
	writeReviewJson,
} from "./output.js"
import { replaceReviewPaths } from "./path-placeholders.js"
import { sameFilesystemPath } from "./paths.js"
import {
	createReviewEvidenceBudget,
	type PrevalidatedReconciliation,
	parseSemanticReconciliation,
	preExistingPathLookupAtBase,
	ReconciliationInvocationError,
	type ReconciliationSummaryTriage,
	type ReviewChangedPathSet,
	type ReviewEvidenceGitOptions,
	type ReviewPathLookupResult,
	reconciliationDeferredFindingIds,
	reconciliationPreExistingFindingIds,
	reconciliationSummaryTriage,
	reconciliationSummaryTriageLines,
	reviewChangedPathsAtPinnedComparison,
	reviewHeadIsAvailable,
	reviewPathLookupAtHead,
	type ValidatedReconciliation,
	validateSemanticReconciliation,
} from "./reconciliation.js"
import { coverageFor, type ReviewPanelStateStore } from "./state.js"
import {
	REVIEW_RECONCILIATION_REQUEST_VERSION,
	type ReconciliationThread,
	type ReviewPanelResult,
	type ReviewPresentationPaths,
} from "./types.js"
import { computeReviewVerdict, hasFailingCommittedTests } from "./verdict.js"

const AWAITING_RECONCILIATION = "Deterministic fallback checkpoint; semantic reconciliation is pending."

async function fileExists(path: string): Promise<boolean> {
	try {
		await stat(path)
		return true
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
		throw error
	}
}

async function readOptionalText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8")
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw error
	}
}

/** Read the exact reply and scope inputs whose digests guard cached and accepted reconciliation reuse. */
export async function readReconciliationHistory(outputDir: string, contextDir: string) {
	const [orchestrationContext, prText, intentText, commentsText] = await Promise.all([
		readReviewOrchestrationState(outputDir),
		readOptionalText(join(contextDir, "pr.md")),
		readOptionalText(join(contextDir, "intent.md")),
		readOptionalText(join(contextDir, "comments.json")),
	])
	return {
		orchestrationContext,
		commentsText,
		hasThreads: commentsText !== undefined,
		threadHistoryDigest:
			commentsText === undefined ? undefined : createHash("sha256").update(commentsText).digest("hex"),
		contextHistoryDigest: createHash("sha256")
			.update(JSON.stringify([prText ?? null, intentText ?? null, orchestrationContext?.changeBrief ?? null]))
			.digest("hex"),
	}
}

interface ReconciliationRequestContext {
	prPath: string
	intentPath: string
	changeBrief?: string
	contextHistoryDigest: string
}

export function reconciliationRequest(
	state: ReviewPanelStateStore["state"],
	contextDir: string,
	comments?: unknown,
	context?: ReconciliationRequestContext,
) {
	return {
		schema_version: REVIEW_RECONCILIATION_REQUEST_VERSION,
		scope: state.scope,
		candidates: orderedCandidates(
			state.candidates,
			state.lenses.map((lens) => lens.id),
		),
		lenses: state.lenses.map((lens) => ({
			id: lens.id,
			...(lens.name === undefined ? {} : { name: lens.name }),
			...(lens.source === undefined ? {} : { source: lens.source }),
			status: lens.status,
			worktree_path: lens.worktreePath,
		})),
		comments_path: join(contextDir, "comments.json"),
		...(context
			? {
					pr_path: context.prPath,
					intent_path: context.intentPath,
					...(context.changeBrief === undefined ? {} : { change_brief: context.changeBrief }),
					context_history_digest: context.contextHistoryDigest,
				}
			: {}),
		...(comments === undefined ? {} : { comments }),
	}
}

export async function checkpointReviewPanelFallback(
	store: ReviewPanelStateStore,
	findingsPath: string,
	presentationPaths?: ReviewPresentationPaths,
): Promise<ReviewFindingRecord[]> {
	const candidates = orderedCandidates(
		store.state.candidates,
		store.state.lenses.map((lens) => lens.id),
	)
	const digest = candidateInputDigest(candidates)
	const packed = buildFallbackCheckpoint(candidates)
	await writePresentedFinalFindings(findingsPath, packed.records, presentationPaths)
	await store.update((state) => {
		state.reconciliation = {
			status: "fallback",
			reason: AWAITING_RECONCILIATION,
			inputDigest: digest,
			provenance: packed.provenance,
			provenanceTruncatedCount: packed.provenanceTruncatedCount,
		}
		state.coverage = coverageFor(state, packed.records)
	})
	return packed.records
}

interface PreparedReplyBatch {
	records: ReviewReplyRecord[]
	contents: string
	changed: boolean
}

function replyInput(thread: ReconciliationThread) {
	return {
		thread_id: thread.thread_id,
		body: thread.body,
		action: thread.action,
		...(thread.verdict === undefined ? {} : { verdict: thread.verdict }),
		...(thread.evidence_kind === undefined ? {} : { evidence_kind: thread.evidence_kind }),
		...(thread.evidence === undefined ? {} : { evidence: thread.evidence }),
	}
}

function presentReply<T extends { body: string; evidence?: string }>(
	reply: T,
	presentationPaths: ReviewPresentationPaths,
): T {
	return {
		...reply,
		body: replaceReviewPaths(reply.body, presentationPaths),
		...(reply.evidence === undefined ? {} : { evidence: replaceReviewPaths(reply.evidence, presentationPaths) }),
	}
}

function sameReply(
	record: ReviewReplyRecord,
	input: ReturnType<typeof replyInput>,
	presentationPaths: ReviewPresentationPaths,
	ignoreAction = false,
): boolean {
	const presentedRecord = presentReply(record, presentationPaths)
	const presentedInput = presentReply(input, presentationPaths)
	return Object.entries(presentedInput).every(
		([field, value]) =>
			(ignoreAction && field === "action") || presentedRecord[field as keyof ReviewReplyRecord] === value,
	)
}

function serializeReplyBatch(records: readonly ReviewReplyRecord[]): string {
	const contents = records.map((record) => `${JSON.stringify(record)}\n`).join("")
	if (records.length > REPLY_LIMIT) throw new Error(`Final replies exceed the ${REPLY_LIMIT}-reply limit.`)
	if (Buffer.byteLength(contents, "utf8") > MAX_OUTPUT_FILE_BYTES) {
		throw new Error("Final replies exceed the shared 1 MiB output limit; semantic reconciliation was not published.")
	}
	return contents
}

async function prepareReplyBatch(
	outputDir: string,
	threads: readonly ReconciliationThread[],
	presentationPaths: ReviewPresentationPaths,
	replaceRecoveredActions = false,
): Promise<PreparedReplyBatch> {
	const path = reviewPanelPaths(outputDir).repliesPath
	const existing: ReviewReplyRecord[] = []
	let previousContents = ""
	if (await fileExists(path)) {
		const metadata = await lstat(path)
		if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("Final replies are not a regular file.")
		if (metadata.size > MAX_OUTPUT_FILE_BYTES) throw new Error("Existing final replies exceed the 1 MiB output limit.")
		previousContents = await readFile(path, "utf8")
		let expectedSeq = 1
		for (const line of previousContents.split("\n")) {
			if (!line.trim()) continue
			if (line.includes("\0")) throw new Error("Existing final replies contain NUL.")
			const record = JSON.parse(line) as ReviewReplyRecord
			if (
				record.schema_version !== REPLY_SCHEMA_VERSION ||
				record.writer !== "final" ||
				record.seq !== expectedSeq ||
				record.id !== `final-${expectedSeq}` ||
				typeof record.created_at !== "string"
			) {
				throw new Error("Existing final replies have an unsupported identity, schema, or sequence.")
			}
			existing.push(record)
			expectedSeq += 1
		}
	}
	const records = [...existing]
	for (const thread of threads) {
		const input = replyInput(thread)
		if (records.some((record) => sameReply(record, input, presentationPaths))) continue
		if (replaceRecoveredActions) {
			const previous = records.find(
				(record) => record.thread_id === input.thread_id && sameReply(record, input, presentationPaths, true),
			)
			if (previous) {
				previous.action = input.action
				continue
			}
		}
		const seq = records.length + 1
		records.push({
			schema_version: REPLY_SCHEMA_VERSION,
			id: `final-${seq}`,
			writer: "final",
			seq,
			created_at: new Date().toISOString().replace(/\.000Z$/, "Z"),
			...input,
		})
	}
	// This validation deliberately happens before findings, replies, or semantic
	// state are published, so count/byte overflow cannot leave a partial batch.
	const contents = serializeReplyBatch(records)
	return { records, contents, changed: contents !== previousContents }
}

export function environmentGapId(writer: string, index: number): string {
	return `${writer}:${index + 1}`
}

export function evidenceLookupEnvironmentGaps(notes: readonly string[] = []): EnvironmentGap[] {
	return notes.map((note) => ({ kind: "evidence_validation", name: "Pinned evidence lookup", note }))
}

interface CollectedEnvironmentGaps {
	coordinator: EnvironmentGap[]
	encountered: ReviewEncounteredEnvironmentGap[]
	unresolved: EnvironmentGap[]
}

function gapKey(gap: EnvironmentGap): string {
	return JSON.stringify([gap.kind, gap.name, gap.note])
}

function withoutNul(value: string): string {
	return value.replaceAll("\0", "�")
}

function rawEnvironmentGap(gap: EnvironmentGap): EnvironmentGap {
	return {
		kind: boundedText(withoutNul(gap.kind), 64) || "unknown",
		name: boundedText(withoutNul(gap.name), 512) || "unknown",
		note: boundedText(withoutNul(gap.note), 2048),
	}
}

export async function collectEnvironmentGaps(
	store: ReviewPanelStateStore,
	outputDir: string,
	coordinatorGaps: readonly EnvironmentGap[] = [],
	resolvedGapIds?: readonly string[],
): Promise<CollectedEnvironmentGaps> {
	const coordinator = new Map<string, EnvironmentGap>()
	for (const gap of coordinatorGaps) {
		const normalized = rawEnvironmentGap(gap)
		coordinator.set(gapKey(normalized), normalized)
	}
	const orchestration = await readReviewOrchestrationState(outputDir)
	const resolved = new Set(resolvedGapIds ?? orchestration?.resolvedEnvironmentGaps ?? [])
	const knownIds = new Set<string>()
	const gaps = new Map<string, ReviewEncounteredEnvironmentGap>()
	const addGap = (writer: string, id: string, input: EnvironmentGap) => {
		knownIds.add(id)
		const normalized = rawEnvironmentGap(input)
		const key = gapKey(normalized)
		const existing = gaps.get(key)
		if (existing) {
			existing.sources.push({ id, writer })
			existing.resolved ||= resolved.has(id)
		} else {
			gaps.set(key, {
				...normalized,
				sources: [{ id, writer }],
				resolved: resolved.has(id),
			})
		}
	}
	const writers = [
		...store.state.lenses,
		...(orchestration?.followUps ?? []).map((followUp) => ({
			id: followUp.id,
			writer: followUp.id,
			status: followUp.status,
		})),
	]
	for (const lens of writers) {
		if (lens.status !== "submitted") continue
		try {
			const path = join(outputDir, "summary", `${lens.writer}.json`)
			const metadata = await lstat(path)
			if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_OUTPUT_FILE_BYTES) {
				throw new Error("The reviewer summary is not a regular file within the 1 MiB output limit.")
			}
			const summary = JSON.parse(await readFile(path, "utf8")) as {
				environment_gaps?: EnvironmentGap[]
			}
			for (const [index, gap] of (summary.environment_gaps ?? []).entries()) {
				if (gap && typeof gap.kind === "string" && typeof gap.name === "string" && typeof gap.note === "string") {
					addGap(lens.writer, environmentGapId(lens.writer, index), gap)
				}
			}
		} catch {
			addGap(lens.writer, `${lens.writer}:summary`, {
				kind: "review_output",
				name: lens.id,
				note: "The reviewer summary or its environment gaps could not be read.",
			})
		}
	}
	const unknownResolvedIds = [...resolved].filter((id) => !knownIds.has(id))
	if (unknownResolvedIds.length) {
		throw new Error(`Unknown resolved environment gap IDs: ${unknownResolvedIds.join(", ")}.`)
	}
	const sortGaps = <T extends EnvironmentGap>(left: T, right: T) => gapKey(left).localeCompare(gapKey(right))
	const encountered = [...gaps.values()]
		.map((gap) => ({
			...gap,
			sources: gap.sources.sort((left, right) => left.id.localeCompare(right.id)),
		}))
		.sort(sortGaps)
		.slice(0, 50)
	const sortedCoordinator = [...coordinator.values()].sort(sortGaps)
	const unresolved = [...sortedCoordinator, ...encountered.filter((gap) => !gap.resolved).map(rawEnvironmentGap)]
		.sort(sortGaps)
		.slice(0, 50)
	return { coordinator: sortedCoordinator, encountered, unresolved }
}

function formatEncounteredGapReference(
	gap: ReviewEncounteredEnvironmentGap,
	lensNames: ReadonlyMap<string, string>,
): string {
	const sources = gap.sources
		.map((source) => {
			const name = lensNames
				.get(source.writer)
				?.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
				.trim()
			return name ? `${name}${source.id.slice(source.writer.length)}` : source.id
		})
		.join(", ")
	return `${sources} ${gap.kind}/${gap.name}`
}

function formatEncounteredGap(gap: ReviewEncounteredEnvironmentGap, lensNames: ReadonlyMap<string, string>): string {
	return `${formatEncounteredGapReference(gap, lensNames)}: ${gap.note}`
}

const SUMMARY_TRUNCATION_NOTICE =
	"\n[Summary truncated; complete environment gaps are preserved in structured artifacts.]"
const COMPACT_GAP_NOTE_BYTES = 256

function boundSummaryBody(prefix: string, footer?: string): string {
	const cleanPrefix = withoutNul(prefix)
	const cleanFooter = footer === undefined ? undefined : withoutNul(footer)
	const suffix = cleanFooter === undefined ? "" : `\n${cleanFooter}`
	const body = `${cleanPrefix}${suffix}`
	if (Buffer.byteLength(body, "utf8") <= MAX_SUMMARY_BODY_BYTES) return body
	const budget = MAX_SUMMARY_BODY_BYTES - Buffer.byteLength(suffix + SUMMARY_TRUNCATION_NOTICE, "utf8")
	if (budget >= 0) return `${utf8Prefix(cleanPrefix, budget)}${SUMMARY_TRUNCATION_NOTICE}${suffix}`
	// The accountability footer wins even if its own fields exceed the cap.
	const retained = cleanFooter ?? cleanPrefix
	const footerBudget = MAX_SUMMARY_BODY_BYTES - Buffer.byteLength(SUMMARY_TRUNCATION_NOTICE, "utf8")
	return `${utf8Prefix(retained, footerBudget)}${SUMMARY_TRUNCATION_NOTICE}`
}

function presentSummaryTriageText(
	value: string,
	maximum: number,
	presentationPaths: ReviewPresentationPaths,
): string | undefined {
	const text = replaceReviewPaths(value, presentationPaths).trim()
	if (!text || [...text].length > maximum || /[\p{Cc}\u2028\u2029]/u.test(text)) return undefined
	return text
}

function presentSummaryTriageItems(
	items: ReconciliationSummaryTriage["preExisting"],
	presentationPaths: ReviewPresentationPaths,
) {
	const presented = []
	for (const item of items) {
		if (item.line === undefined) continue
		const title = presentSummaryTriageText(item.title, SUMMARY_TRIAGE_LIMITS.titleCodePoints, presentationPaths)
		const path = presentSummaryTriageText(item.path, SUMMARY_TRIAGE_LIMITS.pathCodePoints, presentationPaths)
		const note = presentSummaryTriageText(item.note, SUMMARY_TRIAGE_LIMITS.textCodePoints, presentationPaths)
		if (title === undefined || path === undefined || note === undefined) continue
		presented.push({ title, path, line: item.line, note })
		if (presented.length === SUMMARY_TRIAGE_LIMITS.items) break
	}
	return presented
}

function publishedSummaryTriage(
	store: ReviewPanelStateStore,
	presentationPaths: ReviewPresentationPaths,
): Pick<SummaryInput, "pre_existing" | "outside_scope" | "edge_cases"> {
	const reconciliation = store.state.reconciliation
	const triage = reconciliationSummaryTriage(
		reconciliation.status === "reconciled" ? reconciliation.semantic : undefined,
	)
	const preExisting = presentSummaryTriageItems(triage.preExisting, presentationPaths)
	const outsideScope = presentSummaryTriageItems(triage.outsideScope, presentationPaths)
	const edgeCases = triage.edgeCases
		.map((value) => presentSummaryTriageText(value, SUMMARY_TRIAGE_LIMITS.textCodePoints, presentationPaths))
		.filter((value): value is string => value !== undefined)
		.slice(0, SUMMARY_TRIAGE_LIMITS.items)
	return {
		...(preExisting.length === 0 ? {} : { pre_existing: preExisting }),
		...(outsideScope.length === 0 ? {} : { outside_scope: outsideScope }),
		...(edgeCases.length === 0 ? {} : { edge_cases: edgeCases }),
	}
}

function triageSummaryParts(store: ReviewPanelStateStore): string[] {
	const reconciliation = store.state.reconciliation
	const triage = reconciliationSummaryTriage(
		reconciliation.status === "reconciled" ? reconciliation.semantic : undefined,
	)
	const publishedPreExisting = reconciliationPreExistingFindingIds(
		reconciliation.status === "reconciled" ? reconciliation.semantic : undefined,
		reconciliation.provenance,
	).length
	const parts = reconciliationSummaryTriageLines(triage, publishedPreExisting)
	const context = store.state.scope.changeContext
	if (context?.pullRequestUrl) {
		parts.push(
			`Change intent: provider PR/MR ${context.pullRequestUrl}; prior history ${context.files.comments === "written" ? "included" : "unavailable"}.`,
		)
	} else if (context?.sources.includes("context-files")) parts.push("Change intent: user-supplied context files.")
	else if (context?.files.pr === "host" || context?.files.intent === "host") {
		parts.push("Change intent: host-supplied context.")
	} else parts.push("Change intent: no PR/MR context; commit messages remain in Git.")
	return parts
}

async function summaryBody(
	store: ReviewPanelStateStore,
	finalFindings: readonly ReviewFindingRecord[],
	environmentGaps: CollectedEnvironmentGaps,
	presentationPaths: ReviewPresentationPaths,
): Promise<string> {
	const coverage = coverageFor(store.state, finalFindings)
	const lensNames = new Map(
		store.state.lenses.flatMap((lens) =>
			lens.name === undefined ? [] : [[lens.writer, reviewLensDisplayName(lens, store.state.lenses)] as const],
		),
	)
	const displayLens = (id: string) =>
		lensNames
			.get(id)
			?.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
			.trim() || id
	const findingCount = finalFindings.length
	const findings = `${findingCount} final finding${findingCount === 1 ? "" : "s"} from ${coverage.candidate_count} accepted candidate${coverage.candidate_count === 1 ? "" : "s"}.`
	const priorities = Object.entries(coverage.findings_by_priority)
		.filter(([, count]) => count > 0)
		.map(([priority, count]) => `${priority}=${count}`)
		.join(", ")
	const prioritySummary = `Priority counts: ${priorities || "none"}.`
	const base =
		coverage.status === "complete"
			? `Coverage: complete. All ${coverage.selected_lenses} selected reviewers submitted; ${findings} ${prioritySummary}`
			: `Coverage: partial. Unfinished reviewers: ${coverage.unfinished_lenses.map(displayLens).join(", ")}. ${coverage.submitted_lenses}/${coverage.selected_lenses} selected reviewers submitted; ${findings} ${prioritySummary}`
	const [setup, orchestration] = await Promise.all([
		readReviewSetupState(store.state.outputDir),
		readReviewOrchestrationState(store.state.outputDir),
	])
	const verdict = computeReviewVerdict({
		findings: finalFindings,
		preExistingFindingIds: reconciliationPreExistingFindingIds(
			store.state.reconciliation.status === "reconciled" ? store.state.reconciliation.semantic : undefined,
			store.state.reconciliation.provenance,
		),
		deferredFindingIds: reconciliationDeferredFindingIds(
			store.state.reconciliation.status === "reconciled" ? store.state.reconciliation.semantic : undefined,
			store.state.reconciliation.provenance,
		),
		suiteOutcome: orchestration?.suiteOutcome,
		staticReview: orchestration?.execute === false,
		unresolvedEnvironmentGapCount: environmentGaps.unresolved.length,
		coverage,
	})
	if (!setup || !orchestration) {
		return boundSummaryBody(
			replaceReviewPaths(
				[`Verdict: ${verdict.text}`, base, ...triageSummaryParts(store)].join("\n"),
				presentationPaths,
			),
		)
	}
	const parts = [`Verdict: ${verdict.text}`]
	const semanticOrchestration = store.state.reconciliation.semantic?.orchestration
	if (store.state.reconciliation.status === "reconciled" && semanticOrchestration?.reviewed) {
		parts.push(`Reviewed: ${semanticOrchestration.reviewed}`)
	}
	parts.push(base)
	if (store.state.reconciliation.status === "reconciled" && semanticOrchestration?.summary) {
		parts.push(`Orchestrator: ${semanticOrchestration.summary}`)
	}
	parts.push(...triageSummaryParts(store))
	if (!orchestration.execute) {
		parts.push(
			"Static read-only review: no code was run. Execution was unavailable by design; per-lens execution gaps are not expected.",
		)
	}
	const lensSetup = setup.worktrees.filter((entry) => entry.worktree !== "orchestrator")
	const setupFailures = reviewSetupFailures(lensSetup).filter((entry) => entry.status !== "unavailable")
	if (setupFailures.length) {
		parts.push(
			`Setup failures: ${setupFailures.map((entry) => `${displayLens(entry.worktree)}: ${entry.reason ?? entry.note}`).join("; ")}`,
		)
	}
	const setupUnavailable = lensSetup.filter((entry) => entry.status === "unavailable")
	if (setupUnavailable.length) {
		parts.push(
			`Setup unavailable: ${setupUnavailable.map((entry) => `${displayLens(entry.worktree)}: ${entry.reason ?? entry.note}`).join("; ")}`,
		)
	}
	const setupStatusUnknown = lensSetup.filter((entry) => entry.status === "not_reported")
	if (setupStatusUnknown.length) {
		parts.push(
			`Setup status unknown: ${setupStatusUnknown.map((entry) => `${displayLens(entry.worktree)}: ${entry.note}`).join("; ")}`,
		)
	}
	const merged = new Map<string, { text: string; resolved: boolean }>()
	for (const gap of environmentGaps.encountered) {
		merged.set(gapKey(gap), { text: formatEncounteredGap(gap, lensNames), resolved: gap.resolved })
	}
	for (const gap of environmentGaps.coordinator) {
		const key = gapKey(gap)
		const existing = merged.get(key)
		if (existing) {
			existing.text = `coordinator, ${existing.text}`
			existing.resolved = false
		} else {
			merged.set(key, { text: `coordinator ${gap.kind}/${gap.name}: ${gap.note}`, resolved: false })
		}
	}
	const footer = [`Relevant tests: ${orchestration.suiteOutcome.status}. ${orchestration.suiteOutcome.note}`]
	if (hasFailingCommittedTests(orchestration.suiteOutcome, !orchestration.execute)) {
		footer.push(`Failing committed tests/commands: ${orchestration.suiteOutcome.failing_commands?.join(" | ")}`)
	}
	if (orchestration.unresolvedQuestions.length) {
		footer.push(`Unresolved questions: ${orchestration.unresolvedQuestions.join(" | ")}`)
	}
	const composePrefix = (gapParts: readonly string[]) => [...parts, ...gapParts].join("\n")
	const compose = (gapParts: readonly string[]) => [composePrefix(gapParts), ...footer].join("\n")
	const fullGapParts: string[] = []
	if (merged.size > 0) {
		fullGapParts.push("Environment gaps:")
		for (const gap of merged.values())
			fullGapParts.push(`- ${gap.text} ${gap.resolved ? "[resolved]" : "[unresolved]"}`)
	}
	const fullBody = withoutNul(compose(fullGapParts))
	if (Buffer.byteLength(fullBody, "utf8") <= MAX_SUMMARY_BODY_BYTES)
		return replaceReviewPaths(fullBody, presentationPaths)

	for (const [key, gap] of merged) merged.set(key, { ...gap, text: boundedText(gap.text, COMPACT_GAP_NOTE_BYTES) })
	let compactBody = compose(fullGapParts)
	let omitted = 0
	while (Buffer.byteLength(compactBody, "utf8") > MAX_SUMMARY_BODY_BYTES && merged.size > 0) {
		let largestKey: string | undefined
		let largestBytes = -1
		for (const [key, gap] of merged) {
			const bytes = Buffer.byteLength(gap.text, "utf8")
			if (bytes >= largestBytes) {
				largestKey = key
				largestBytes = bytes
			}
		}
		if (largestKey === undefined) break
		merged.delete(largestKey)
		omitted += 1
		const compactGapParts: string[] = []
		if (merged.size > 0) {
			compactGapParts.push("Environment gaps:")
			for (const gap of merged.values())
				compactGapParts.push(`- ${gap.text} ${gap.resolved ? "[resolved]" : "[unresolved]"}`)
		}
		if (omitted > 0) compactGapParts.push(`- …and ${omitted} more (see structured environment_gaps)`)
		compactBody = withoutNul(compose(compactGapParts))
	}
	return boundSummaryBody(
		replaceReviewPaths(compactBody, presentationPaths),
		replaceReviewPaths(footer.join("\n"), presentationPaths),
	)
}

export interface FinalizeReviewPanelOptions {
	store: ReviewPanelStateStore
	outputDir: string
	contextDir: string
	/** Runtime-only pool root used for result presentation redaction. */
	worktreeRoot?: string
	/** Initial result, or a repaired result after receiving validation errors. */
	reconcile?: (validationErrors?: string) => Promise<unknown>
	/** Runtime-only submission result accepted immediately before publication. */
	prevalidatedReconciliation?: PrevalidatedReconciliation
	/** Test override; production checks each cited path at the pinned base with Git. */
	preExistingPathExists?: (path: string, options: ReviewEvidenceGitOptions) => Promise<boolean | ReviewPathLookupResult>
	/** Test override; production validates evidence as non-symlink blobs at the pinned head. */
	headPathExists?: (path: string, options: ReviewEvidenceGitOptions) => Promise<boolean | ReviewPathLookupResult>
	/** Test override; production computes changed paths from the local pinned comparison. */
	pinnedChangedPaths?: (options: ReviewEvidenceGitOptions) => Promise<ReviewChangedPathSet>
	/** @internal Test override for cached recovery against an available pinned head. */
	headIsAvailable?: (options: ReviewEvidenceGitOptions) => Promise<boolean>
	signal?: AbortSignal
	finalWriteDeadline?: number
	/** @internal Test override for the shared evidence-lookup budget. */
	evidenceLookupTimeoutMs?: number
	hasVerifier: boolean
	/** Synchronize source writers immediately before replacing any final artifact. */
	beforePublish?: () => Promise<void>
	/** Trusted sandbox or coordinator environment limitations, merged with reviewer reports. */
	environmentGaps?: EnvironmentGap[]
	/** The manifest preparation cutoff expired before orchestration state could be created. */
	timeLimitReached?: boolean
}

async function finalizationPresentationPaths(
	outputDir: string,
	worktreeRoot: string | undefined,
): Promise<ReviewPresentationPaths> {
	const [setup, orchestration] = await Promise.all([
		readReviewSetupState(outputDir),
		readReviewOrchestrationState(outputDir),
	])
	const checkoutPaths = [
		...new Set([
			...(setup?.worktrees.map((worktree) => worktree.path) ?? []),
			...(orchestration?.followUps.map((followUp) => followUp.worktreePath) ?? []),
			...(orchestration?.orchestrator.worktreePath ? [orchestration.orchestrator.worktreePath] : []),
		]),
	].filter((path) => path.length > 0)
	return {
		checkoutPaths,
		scratchPaths: checkoutPaths.map(reviewWorktreeScratchDir),
		...(worktreeRoot ? { reviewRoot: worktreeRoot } : {}),
	}
}

async function publishValidatedReconciliation(
	store: ReviewPanelStateStore,
	outputDir: string,
	digest: string,
	validated: ValidatedReconciliation,
	replies: PreparedReplyBatch,
	threadHistoryDigest: string | undefined,
	contextHistoryDigest: string,
	presentationPaths: ReviewPresentationPaths,
): Promise<ReviewFindingRecord[]> {
	const published = capFinalReviewFindings({
		records: validated.findings,
		provenance: validated.provenance,
		provenanceTruncatedCount: validated.provenanceTruncatedCount,
	})
	await writePresentedFinalFindings(reviewPanelPaths(outputDir).findingsPath, published.records, presentationPaths)
	if (replies.changed) {
		const contents = serializeReplyBatch(replies.records.map((record) => presentReply(record, presentationPaths)))
		await atomicWriteReviewFile(reviewPanelPaths(outputDir).repliesPath, contents)
	}
	const reason = ["Semantic reconciliation validated and published.", ...(validated.replyRecoveryNotes ?? [])].join(" ")
	await store.update((state) => {
		state.reconciliation = {
			status: "reconciled",
			reason,
			inputDigest: digest,
			threadHistoryDigest,
			contextHistoryDigest,
			provenance: published.provenance,
			provenanceTruncatedCount: published.provenanceTruncatedCount,
			validatedRootCausePatternIds: [...validated.validatedRootCausePatternIds],
			semantic: validated.semantic,
		}
		state.coverage = coverageFor(state, published.records)
	})
	return published.records
}

/** Idempotent finalization from saved candidates. Findings are always replaced
 * before the corresponding summary. A semantic failure never removes fallback. */
export async function finalizeReviewPanel(options: FinalizeReviewPanelOptions): Promise<ReviewPanelResult> {
	const { store } = options
	if (!(await sameFilesystemPath(store.state.outputDir, options.outputDir)))
		throw new Error("Finalization outputDir does not match saved panel state.")
	if (!(await sameFilesystemPath(store.state.contextDir, options.contextDir)))
		throw new Error("Finalization contextDir does not match saved panel state.")
	// Use the established spellings so aliases do not bypass downstream path-safety checks.
	const outputDir = store.state.outputDir
	const contextDir = store.state.contextDir
	const paths = reviewPanelPaths(outputDir)
	const presentationPaths = await finalizationPresentationPaths(outputDir, options.worktreeRoot)
	const candidates = orderedCandidates(
		store.state.candidates,
		store.state.lenses.map((lens) => lens.id),
	)
	const digest = candidateInputDigest(candidates)
	const preExistingPathExists =
		options.preExistingPathExists ??
		((path: string, gitOptions: ReviewEvidenceGitOptions) =>
			preExistingPathLookupAtBase(store.state.scope.checkoutPath, store.state.scope.pinned.baseSha, path, gitOptions))
	const headPathExists =
		options.headPathExists ??
		((path: string, gitOptions: ReviewEvidenceGitOptions) =>
			reviewPathLookupAtHead(store.state.scope.checkoutPath, store.state.scope.pinned.headSha, path, gitOptions))
	const pinnedChangedPaths =
		options.pinnedChangedPaths ??
		((gitOptions: ReviewEvidenceGitOptions) =>
			reviewChangedPathsAtPinnedComparison(
				store.state.scope.checkoutPath,
				store.state.scope.pinned.baseSha,
				store.state.scope.pinned.headSha,
				gitOptions,
			))
	const evidenceValidationOptions = {
		preExistingPathExists,
		headPathExists,
		pinnedChangedPaths,
		evidenceBudget: createReviewEvidenceBudget(options),
		...(options.signal ? { signal: options.signal } : {}),
		finalWriteDeadline: options.finalWriteDeadline,
		evidenceLookupTimeoutMs: options.evidenceLookupTimeoutMs,
	}
	if (store.state.reconciliation.inputDigest !== digest || !(await fileExists(paths.findingsPath))) {
		await checkpointReviewPanelFallback(store, paths.findingsPath, presentationPaths)
	}

	let findings = await readFinalFindings(paths.findingsPath)
	let validated: ValidatedReconciliation | undefined
	let replyBatch: PreparedReplyBatch | undefined
	const sameInput = store.state.reconciliation.inputDigest === digest
	const awaiting =
		store.state.reconciliation.reason === AWAITING_RECONCILIATION || store.state.reconciliation.status === "pending"
	const { orchestrationContext, commentsText, hasThreads, contextHistoryDigest, threadHistoryDigest } =
		await readReconciliationHistory(outputDir, contextDir)
	const sameContextHistory = store.state.reconciliation.contextHistoryDigest === contextHistoryDigest
	const legacyUnscopedContext =
		store.state.reconciliation.contextHistoryDigest === undefined &&
		(store.state.reconciliation.semantic?.findings.every(
			(finding) => finding.triage?.stated_scope === undefined || finding.triage.stated_scope === "within",
		) ??
			false)
	const sameThreadHistory = store.state.reconciliation.threadHistoryDigest === threadHistoryDigest

	if (
		store.state.reconciliation.status === "reconciled" &&
		store.state.reconciliation.semantic &&
		sameInput &&
		sameThreadHistory &&
		(sameContextHistory || legacyUnscopedContext)
	) {
		try {
			const cached = store.state.reconciliation.semantic
			validated = await validateSemanticReconciliation(
				cached,
				candidates,
				{
					writer: "final",
					contextDir,
					outputDir,
				},
				{
					allowLegacyMissingTriage: true,
					allowLegacyReplyRecovery: true,
					...evidenceValidationOptions,
					trustCachedEvidenceForUnavailableHead: true,
					cachedValidatedRootCausePatternIds: store.state.reconciliation.validatedRootCausePatternIds,
					headIsAvailable:
						options.headIsAvailable ??
						((gitOptions) =>
							reviewHeadIsAvailable(store.state.scope.checkoutPath, store.state.scope.pinned.headSha, gitOptions)),
				},
			)
			replyBatch = await prepareReplyBatch(outputDir, validated.semantic.threads, presentationPaths, true)
		} catch (error) {
			validated = undefined
			replyBatch = undefined
			const packed = buildFallbackCheckpoint(candidates)
			findings = packed.records
			await writePresentedFinalFindings(paths.findingsPath, findings, presentationPaths)
			await store.update((state) => {
				state.reconciliation = {
					status: "fallback",
					reason: `Cached semantic reconciliation failed validation; fallback retained: ${error instanceof Error ? error.message : String(error)}`,
					inputDigest: digest,
					threadHistoryDigest,
					contextHistoryDigest,
					provenance: packed.provenance,
					provenanceTruncatedCount: packed.provenanceTruncatedCount,
				}
				state.coverage = coverageFor(state, findings)
			})
		}
	} else if (
		store.state.reconciliation.status === "fallback" &&
		sameInput &&
		!awaiting &&
		sameThreadHistory &&
		sameContextHistory
	) {
		// A failed or unavailable reconciliation for this exact input is final;
		// repeated wrap-up calls reuse the fallback instead of changing IDs.
	} else if (candidates.length === 0 && !hasThreads && (!options.hasVerifier || !options.reconcile)) {
		await store.update((state) => {
			state.reconciliation = {
				status: "fallback",
				reason: "No candidates or thread history require semantic reconciliation.",
				inputDigest: digest,
				threadHistoryDigest,
				contextHistoryDigest,
				provenance: {},
				provenanceTruncatedCount: 0,
			}
		})
	} else if (!options.hasVerifier || !options.reconcile) {
		const packed = buildFallbackCheckpoint(candidates)
		findings = packed.records
		await store.update((state) => {
			state.reconciliation = {
				status: "fallback",
				reason: "Semantic reconciliation was unavailable; the deterministic fallback is final.",
				inputDigest: digest,
				threadHistoryDigest,
				contextHistoryDigest,
				provenance: packed.provenance,
				provenanceTruncatedCount: packed.provenanceTruncatedCount,
			}
		})
	} else {
		const requestPath = paths.reconciliationRequestPath
		const comments = commentsText === undefined ? undefined : JSON.parse(commentsText)
		await writeReviewJson(
			requestPath,
			reconciliationRequest(store.state, contextDir, comments, {
				prPath: join(contextDir, "pr.md"),
				intentPath: join(contextDir, "intent.md"),
				changeBrief: orchestrationContext?.changeBrief,
				contextHistoryDigest,
			}),
		)
		const validate = async (response: unknown) => {
			const prevalidated = options.prevalidatedReconciliation
			if (
				prevalidated &&
				prevalidated.submissionJson === JSON.stringify(response) &&
				prevalidated.pinnedHeadSha === store.state.scope.pinned.headSha &&
				prevalidated.inputDigest === digest &&
				prevalidated.threadHistoryDigest === threadHistoryDigest &&
				prevalidated.contextHistoryDigest === contextHistoryDigest
			) {
				return prevalidated.validated
			}
			return validateSemanticReconciliation(
				typeof response === "string" ? parseSemanticReconciliation(response) : response,
				candidates,
				{ writer: "final", contextDir, outputDir },
				evidenceValidationOptions,
			)
		}
		const fallback = async (reason: string) => {
			const packed = buildFallbackCheckpoint(candidates)
			findings = packed.records
			await store.update((state) => {
				state.reconciliation = {
					status: "fallback",
					reason,
					inputDigest: digest,
					threadHistoryDigest,
					contextHistoryDigest,
					provenance: packed.provenance,
					provenanceTruncatedCount: packed.provenanceTruncatedCount,
				}
				state.coverage = coverageFor(state, findings)
			})
		}
		try {
			try {
				validated = await validate(await options.reconcile())
			} catch (error) {
				if (error instanceof ReconciliationInvocationError) throw error
				const validationReason = `Initial reconciliation failed validation: ${error instanceof Error ? error.message : String(error)}`
				try {
					const repaired = await options.reconcile(validationReason)
					validated = await validate(repaired)
				} catch (repairError) {
					throw new Error(
						`${validationReason}; repair rejected or unavailable: ${repairError instanceof Error ? repairError.message : String(repairError)}`,
					)
				}
			}
			// Aggregate count/size validation happens before semantic publication.
			replyBatch = await prepareReplyBatch(outputDir, validated.semantic.threads, presentationPaths)
		} catch (error) {
			validated = undefined
			replyBatch = undefined
			await fallback(
				`Semantic reconciliation rejected or unavailable; fallback retained: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	await options.beforePublish?.()
	if (validated && replyBatch) {
		findings = await publishValidatedReconciliation(
			store,
			outputDir,
			digest,
			validated,
			replyBatch,
			threadHistoryDigest,
			contextHistoryDigest,
			presentationPaths,
		)
	} else {
		// Fallback records and complete provenance are one deterministic derivation.
		// Always publish both so a rerun converges after a crash between either write.
		const published = buildFinalFallback(candidates)
		await writePresentedFinalFindings(paths.findingsPath, published.records, presentationPaths)
		await store.update((state) => {
			state.reconciliation.provenance = published.provenance
			state.reconciliation.provenanceTruncatedCount = published.provenanceTruncatedCount
		})
		findings = published.records
	}
	const hasReplies = replyBatch ? replyBatch.records.length > 0 : await fileExists(paths.repliesPath)
	const coverage = coverageFor(store.state, findings)
	await store.update((state) => {
		state.coverage = coverage
	})
	const environmentGaps = await collectEnvironmentGaps(store, outputDir, [
		...(options.environmentGaps ?? []),
		...evidenceLookupEnvironmentGaps(validated?.evidenceLookupNotes),
	])
	await writeReviewCoverageArtifact(outputDir, coverage, environmentGaps.unresolved, environmentGaps.encountered)
	const [orchestration, setup] = await Promise.all([
		readReviewOrchestrationState(outputDir),
		readReviewSetupState(outputDir),
	])
	const reviewed =
		store.state.reconciliation.status === "reconciled"
			? store.state.reconciliation.semantic?.orchestration?.reviewed
			: undefined
	const timeLimitReached =
		options.timeLimitReached === true ||
		orchestration?.timeLimitReached === true ||
		(setup?.cutoffFired === true && coverage.unfinished_lenses.length > 0)
	const checks = orchestration
		? reviewChecksForOutcome(
				{
					...orchestration.suiteOutcome,
					note: replaceReviewPaths(orchestration.suiteOutcome.note, presentationPaths),
				},
				!orchestration.execute,
			)
		: undefined
	const input = {
		body: await summaryBody(store, findings, environmentGaps, presentationPaths),
		...publishedSummaryTriage(store, presentationPaths),
		environment_gaps: environmentGaps.unresolved,
		coverage,
		...(reviewed ? { reviewed: replaceReviewPaths(reviewed, presentationPaths) } : {}),
		...(checks ? { checks } : {}),
		relevant_tests_failed: hasFailingCommittedTests(orchestration?.suiteOutcome, orchestration?.execute === false),
		completion: completionForCoverage(coverage, timeLimitReached),
	}
	let summary: ReviewSummaryRecord | undefined
	if (await fileExists(paths.summaryPath)) {
		const existing = JSON.parse(await readFile(paths.summaryPath, "utf8")) as ReviewSummaryRecord
		if (
			existing.schema_version === SUMMARY_SCHEMA_VERSION &&
			existing.writer === "final" &&
			existing.body === input.body &&
			JSON.stringify(existing.environment_gaps) === JSON.stringify(input.environment_gaps) &&
			JSON.stringify(existing.coverage) === JSON.stringify(input.coverage) &&
			existing.reviewed === input.reviewed &&
			JSON.stringify(existing.checks) === JSON.stringify(input.checks) &&
			existing.relevant_tests_failed === input.relevant_tests_failed &&
			JSON.stringify(existing.pre_existing) === JSON.stringify(input.pre_existing) &&
			JSON.stringify(existing.outside_scope) === JSON.stringify(input.outside_scope) &&
			JSON.stringify(existing.edge_cases) === JSON.stringify(input.edge_cases) &&
			JSON.stringify(existing.completion) === JSON.stringify(input.completion)
		) {
			summary = existing
		}
	}
	if (!summary) {
		const result = await submitSummary(input, { writer: "final", contextDir, outputDir })
		if (!result.accepted) throw new Error(`Could not write the final review summary: ${result.message}`)
		summary = JSON.parse(await readFile(paths.summaryPath, "utf8")) as ReviewSummaryRecord
	}
	if (summary.schema_version !== SUMMARY_SCHEMA_VERSION || summary.writer !== "final") {
		throw new Error("Final review summary failed read-back validation.")
	}
	const state = store.state
	return {
		reviewPaths: presentationPaths,
		state,
		progress: {
			phase: "complete",
			lenses: state.lenses.map((lens) => ({
				id: lens.id,
				...(lens.name === undefined ? {} : { name: lens.name }),
				...(lens.source === undefined ? {} : { source: lens.source }),
				writer: lens.writer,
				status: lens.status,
				reasons: [...lens.reasons],
				candidateCount: lens.candidateIds.length,
				...(lens.error ? { error: lens.error } : {}),
			})),
			counts: {
				queued: state.lenses.filter((lens) => lens.status === "queued").length,
				running: state.lenses.filter((lens) => lens.status === "running").length,
				submitted: state.lenses.filter((lens) => lens.status === "submitted").length,
				failed: state.lenses.filter((lens) => lens.status === "failed").length,
				cancelled: state.lenses.filter((lens) => lens.status === "cancelled").length,
				candidates: state.candidates.length,
			},
			coverage,
			reconciliation: { status: state.reconciliation.status, reason: state.reconciliation.reason },
		},
		findings,
		summary,
		findingsPath: paths.findingsPath,
		summaryPath: paths.summaryPath,
		...(hasReplies ? { repliesPath: paths.repliesPath } : {}),
	}
}
