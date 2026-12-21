import { createHash, randomUUID } from "node:crypto"
import { lstat, open, readdir, readFile, rename, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { ReviewAgentRunMetric } from "../review-runner/agent-metrics.js"
import { checkReviewDirectory } from "../review-submit/directory-safety.js"
import {
	capReviewFindingPriority,
	DEFAULT_WRITER_LIMIT,
	FINDING_SCHEMA_VERSION,
	type FindingInput,
	MAX_DERIVED_FROM_IDS,
	MAX_OUTPUT_FILE_BYTES,
	normalizeFindingInput,
	REVIEW_FINDING_PRIORITIES,
	type ReviewFindingPriority,
	type ReviewFindingRecord,
	type ReviewSubmitContext,
	validateReviewFindingIdentity,
	validateReviewFindingInput,
	validateStoredReviewFinding,
} from "../review-submit/store.js"
import { parseReviewFindingIdentity, REVIEW_LENSES } from "./lenses.js"
import { replaceReviewPaths } from "./path-placeholders.js"
import type { ReviewPanelCandidate, ReviewPresentationPaths } from "./types.js"

export function reviewPanelPaths(outputDir: string) {
	return {
		statePath: join(outputDir, "state", "panel.json"),
		setupPath: join(outputDir, "state", "setup.json"),
		orchestrationPath: join(outputDir, "state", "orchestration.json"),
		coveragePath: join(outputDir, "state", "coverage.json"),
		agentMetricsDir: join(outputDir, "state", "agent-metrics"),
		agentReportsDir: join(outputDir, "state", "agent-reports"),
		reconciliationRequestPath: join(outputDir, "state", "reconciliation-request.json"),
		findingsPath: join(outputDir, "findings", "final.jsonl"),
		summaryPath: join(outputDir, "summary", "final.json"),
		repliesPath: join(outputDir, "replies", "final.jsonl"),
	}
}

async function checkedParent(path: string): Promise<void> {
	const checked = await checkReviewDirectory(dirname(path), { isDefault: false, create: true })
	if (checked.kind !== "ready") throw new Error(`Review output directory ${dirname(path)} is unavailable or unsafe.`)
}

export async function atomicWriteReviewFile(path: string, contents: string): Promise<void> {
	await checkedParent(path)
	const temporaryPath = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
	let handle: Awaited<ReturnType<typeof open>> | undefined
	try {
		handle = await open(temporaryPath, "wx", 0o600)
		await handle.writeFile(contents, "utf8")
		await handle.sync()
		await handle.close()
		handle = undefined
		await rename(temporaryPath, path)
	} finally {
		await handle?.close().catch(() => {})
		await rm(temporaryPath, { force: true }).catch(() => {})
	}
}

export async function writeReviewJson(path: string, value: unknown): Promise<void> {
	await atomicWriteReviewFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

export function reviewAgentMetricPath(
	outputDir: string,
	metric: Pick<ReviewAgentRunMetric, "writer" | "runId" | "sequence">,
): string {
	const attempt = createHash("sha256")
		.update(JSON.stringify([metric.writer, metric.runId, metric.sequence]))
		.digest("hex")
	return join(reviewPanelPaths(outputDir).agentMetricsDir, `${metric.writer}-${attempt}.json`)
}

export async function writeReviewAgentMetric(outputDir: string, metric: ReviewAgentRunMetric): Promise<void> {
	await writeReviewJson(reviewAgentMetricPath(outputDir, metric), metric)
}

function parseAgentMetric(value: unknown, path: string): ReviewAgentRunMetric {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Review agent metric ${path} is not an object.`)
	}
	const metric = value as Record<string, unknown>
	for (const field of ["runId", "writer", "worktreePath", "startedAt", "endedAt"] as const) {
		if (typeof metric[field] !== "string" || !metric[field]) {
			throw new Error(`Review agent metric ${path} has an invalid ${field}.`)
		}
	}
	if (
		!["lens", "orchestrator", "follow-up"].includes(String(metric.role)) ||
		typeof metric.sequence !== "number" ||
		!Number.isSafeInteger(metric.sequence) ||
		metric.sequence < 1 ||
		typeof metric.durationMs !== "number" ||
		!Number.isFinite(metric.durationMs) ||
		typeof metric.durationSeconds !== "number" ||
		!Number.isFinite(metric.durationSeconds) ||
		typeof metric.aborted !== "boolean" ||
		typeof metric.steered !== "boolean" ||
		!Array.isArray(metric.models) ||
		!metric.models.every(
			(entry) =>
				entry !== null &&
				typeof entry === "object" &&
				!Array.isArray(entry) &&
				typeof entry.provider === "string" &&
				typeof entry.model === "string" &&
				entry.usage !== null &&
				typeof entry.usage === "object" &&
				!Array.isArray(entry.usage) &&
				["input", "output", "cacheRead", "cacheWrite"].every(
					(field) =>
						typeof (entry.usage as Record<string, unknown>)[field] === "number" &&
						Number.isFinite((entry.usage as Record<string, unknown>)[field]),
				),
		)
	) {
		throw new Error(`Review agent metric ${path} has invalid attempt or usage fields.`)
	}
	return value as ReviewAgentRunMetric
}

export async function readReviewAgentMetrics(outputDir: string): Promise<ReviewAgentRunMetric[]> {
	const directory = reviewPanelPaths(outputDir).agentMetricsDir
	let names: string[]
	try {
		names = await readdir(directory)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
		throw error
	}
	const metrics: ReviewAgentRunMetric[] = []
	for (const name of names.sort()) {
		if (!name.endsWith(".json")) continue
		const path = join(directory, name)
		const metadata = await lstat(path)
		if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_OUTPUT_FILE_BYTES) {
			throw new Error(`Review agent metric ${path} is not a regular file within the output limit.`)
		}
		const metric = parseAgentMetric(JSON.parse(await readFile(path, "utf8")), path)
		if (reviewAgentMetricPath(outputDir, metric) !== path) {
			throw new Error(`Review agent metric ${path} does not match its attempt identity.`)
		}
		metrics.push(metric)
	}
	return metrics
}

export function serializeFinalFindings(records: readonly ReviewFindingRecord[]): string {
	for (const [index, record] of records.entries()) {
		const invalid =
			validateStoredReviewFinding(record as unknown as Record<string, unknown>) ??
			validateReviewFindingIdentity(record as unknown as Record<string, unknown>, "final", index + 1)
		if (invalid) throw new Error(`Final finding ${record.id} failed validation: ${invalid.message}`)
	}
	const contents = records.map((record) => `${JSON.stringify(record)}\n`).join("")
	if (records.length > DEFAULT_WRITER_LIMIT || Buffer.byteLength(contents, "utf8") > MAX_OUTPUT_FILE_BYTES) {
		throw new Error("Final review findings exceed the shared count or file-size limit.")
	}
	return contents
}

export async function createEmptyFinalCheckpoint(path: string): Promise<void> {
	await checkedParent(path)
	let handle: Awaited<ReturnType<typeof open>> | undefined
	try {
		handle = await open(path, "wx", 0o600)
		await handle.sync()
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new Error("A final review checkpoint already exists; resume it with wrapUpReviewPanel instead.")
		}
		throw error
	} finally {
		await handle?.close().catch(() => {})
	}
}

export async function writeFinalFindings(path: string, records: readonly ReviewFindingRecord[]): Promise<void> {
	await atomicWriteReviewFile(path, serializeFinalFindings(records))
}

/** Only the outward final-finding file is mapped; raw candidate/state objects are unchanged. */
export function presentFinalFindings(
	records: readonly ReviewFindingRecord[],
	paths: ReviewPresentationPaths | undefined,
): ReviewFindingRecord[] {
	return records.map((record) => ({
		...record,
		title: replaceReviewPaths(record.title, paths),
		description: replaceReviewPaths(record.description, paths),
		explanation: replaceReviewPaths(record.explanation, paths),
		suggestion: replaceReviewPaths(record.suggestion, paths),
	}))
}

export async function writePresentedFinalFindings(
	path: string,
	records: readonly ReviewFindingRecord[],
	paths: ReviewPresentationPaths | undefined,
): Promise<void> {
	await writeFinalFindings(path, presentFinalFindings(records, paths))
}

function findingFields(record: ReviewFindingRecord): FindingInput {
	return {
		path: record.path,
		line: record.line,
		title: record.title,
		description: record.description,
		explanation: record.explanation,
		suggestion: record.suggestion,
		priority: record.priority,
		type: record.type,
		...(record.derived_from === undefined ? {} : { derived_from: record.derived_from }),
	}
}

function parseRecord(value: unknown, writer: string, expectedSeq: number): ReviewFindingRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Finding is not an object.")
	const invalid =
		validateStoredReviewFinding(value as Record<string, unknown>) ??
		validateReviewFindingIdentity(value as Record<string, unknown>, writer, expectedSeq)
	if (invalid) throw new Error(`Finding ${expectedSeq} failed field or identity validation: ${invalid.message}`)
	return value as ReviewFindingRecord
}

export async function readFindingWriter(
	path: string,
	writer: string,
	context: ReviewSubmitContext,
): Promise<ReviewFindingRecord[]> {
	let metadata: Awaited<ReturnType<typeof lstat>>
	try {
		metadata = await lstat(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
		throw error
	}
	if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`${path} is not a regular finding writer file.`)
	if (metadata.size > MAX_OUTPUT_FILE_BYTES) throw new Error(`${path} exceeds the 1 MiB writer-file limit.`)
	const contents = await readFile(path, "utf8")
	const records: ReviewFindingRecord[] = []
	let expectedSeq = 1
	for (const line of contents.split("\n")) {
		if (!line.trim()) continue
		if (line.includes("\0")) throw new Error(`${path} contains NUL.`)
		const record = parseRecord(JSON.parse(line), writer, expectedSeq)
		const invalid = await validateReviewFindingInput(findingFields(record), { ...context, writer })
		if (invalid) throw new Error(`${record.id} was rejected during candidate ingest: ${invalid.message}`)
		records.push(record)
		expectedSeq += 1
	}
	return records
}

function candidateLensOrder(lens: string, selected: readonly string[], firstSeen: ReadonlyMap<string, number>): number {
	const builtIn = REVIEW_LENSES.findIndex((definition) => definition.id === lens)
	if (builtIn >= 0) return builtIn
	const selectedIndex = selected.indexOf(lens)
	if (selectedIndex >= 0) return REVIEW_LENSES.length + selectedIndex
	return firstSeen.get(lens) ?? Number.MAX_SAFE_INTEGER
}

function candidateSequence(candidate: ReviewPanelCandidate): number {
	const identity = parseReviewFindingIdentity(candidate.id)
	return identity?.lens === candidate.lens ? identity.seq : candidate.finding.seq
}

function candidateOrder(
	left: ReviewPanelCandidate,
	right: ReviewPanelCandidate,
	selected: readonly string[],
	firstSeen: ReadonlyMap<string, number>,
): number {
	return (
		candidateLensOrder(left.lens, selected, firstSeen) - candidateLensOrder(right.lens, selected, firstSeen) ||
		candidateSequence(left) - candidateSequence(right) ||
		left.id.localeCompare(right.id)
	)
}

export function orderedCandidates(
	candidates: readonly ReviewPanelCandidate[],
	selectedLensOrder: readonly string[] = [],
): ReviewPanelCandidate[] {
	const firstSeen = new Map<string, number>()
	for (const candidate of candidates) {
		if (!firstSeen.has(candidate.lens)) firstSeen.set(candidate.lens, REVIEW_LENSES.length + firstSeen.size)
	}
	return [...candidates].sort((left, right) => candidateOrder(left, right, selectedLensOrder, firstSeen))
}

export function candidateInputDigest(candidates: readonly ReviewPanelCandidate[]): string {
	return createHash("sha256")
		.update(JSON.stringify(orderedCandidates(candidates)))
		.digest("hex")
}

function exactKey(candidate: ReviewPanelCandidate): string {
	const { path, line, title, description, explanation, suggestion, priority, type } = candidate.finding
	return JSON.stringify({ path, line, title, description, explanation, suggestion, priority, type })
}

function rankPriority(priority: ReviewFindingPriority): number {
	return REVIEW_FINDING_PRIORITIES.indexOf(priority)
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

interface FindingGroup {
	candidates: ReviewPanelCandidate[]
	finding: { id: string } & Omit<FindingInput, "derived_from">
}

export interface PackedReviewFindings {
	records: ReviewFindingRecord[]
	/** Complete ordered provenance for every published finding, never truncated in durable state. */
	provenance: Record<string, string[]>
	provenanceTruncatedCount: number
}

function compareGroups(left: FindingGroup, right: FindingGroup): number {
	return (
		rankPriority(left.finding.priority) - rankPriority(right.finding.priority) ||
		compareText(left.finding.path, right.finding.path) ||
		left.finding.line - right.finding.line ||
		compareText(left.finding.type, right.finding.type) ||
		compareText(left.finding.title, right.finding.title) ||
		compareText(left.finding.description, right.finding.description) ||
		compareText(left.finding.explanation, right.finding.explanation) ||
		compareText(left.finding.suggestion, right.finding.suggestion) ||
		compareText(left.finding.id, right.finding.id) ||
		compareText(orderedCandidates(left.candidates)[0]?.id ?? "", orderedCandidates(right.candidates)[0]?.id ?? "")
	)
}

function packGroups(groups: FindingGroup[]): PackedReviewFindings {
	for (const group of groups) {
		group.finding = { id: group.finding.id, ...normalizeFindingInput(group.finding) }
	}
	groups.sort(compareGroups)
	const records: ReviewFindingRecord[] = []
	const provenance: Record<string, string[]> = {}
	let provenanceTruncatedCount = 0
	for (const group of groups) {
		if (records.length >= DEFAULT_WRITER_LIMIT) break
		const sources = orderedCandidates(group.candidates)
		const completeDerivedFrom = [
			...new Set([
				...sources.map((candidate) => candidate.id),
				...sources.flatMap((candidate) => candidate.finding.derived_from ?? []),
			]),
		].sort(compareText)
		const derivedFrom = completeDerivedFrom.slice(0, MAX_DERIVED_FROM_IDS)
		const seq = records.length + 1
		const { path, line, title, description, explanation, suggestion, priority, type, origin, deferred } = group.finding
		const record: ReviewFindingRecord = {
			schema_version: FINDING_SCHEMA_VERSION,
			id: `final-${seq}`,
			writer: "final",
			seq,
			created_at: sources.map((candidate) => candidate.finding.created_at).sort(compareText)[0],
			path,
			line,
			title,
			description,
			explanation,
			suggestion,
			priority,
			type,
			...(origin === undefined ? {} : { origin }),
			...(deferred === true ? { deferred: true } : {}),
			derived_from: derivedFrom,
		}
		const next = [...records, record]
		const nextContents = next.map((finding) => `${JSON.stringify(finding)}\n`).join("")
		if (Buffer.byteLength(nextContents, "utf8") > MAX_OUTPUT_FILE_BYTES) continue
		records.push(record)
		provenance[record.id] = completeDerivedFrom
		provenanceTruncatedCount += completeDerivedFrom.length - derivedFrom.length
	}
	return { records, provenance, provenanceTruncatedCount }
}

function compareFinalRecords(left: ReviewFindingRecord, right: ReviewFindingRecord): number {
	return (
		rankPriority(left.priority) - rankPriority(right.priority) ||
		compareText(left.path, right.path) ||
		left.line - right.line ||
		compareText(left.type, right.type) ||
		compareText(left.title, right.title) ||
		compareText(left.description, right.description) ||
		compareText(left.explanation, right.explanation) ||
		compareText(left.suggestion, right.suggestion) ||
		compareText(left.id, right.id)
	)
}

/** Apply type-based caps only at final publication and keep final IDs and
 * durable provenance aligned after the capped-priority ranking changes. */
export function capFinalReviewFindings(packed: PackedReviewFindings): PackedReviewFindings {
	const capped = packed.records
		.map((record) => ({ ...record, priority: capReviewFindingPriority(record.priority, record.type) }))
		.sort(compareFinalRecords)
	const provenance: Record<string, string[]> = {}
	const records = capped.map((record, index) => {
		const completeDerivedFrom = packed.provenance[record.id]
		if (completeDerivedFrom === undefined) {
			throw new Error(`Missing complete provenance for final finding ${record.id}.`)
		}
		const seq = index + 1
		const id = `final-${seq}`
		provenance[id] = completeDerivedFrom
		return { ...record, id, seq }
	})
	return { records, provenance, provenanceTruncatedCount: packed.provenanceTruncatedCount }
}

/** Exact-duplicate fallback. The source ID set is stable and semantic fields are
 * never merged merely because anchors or descriptions look similar. */
function packFallback(
	candidates: readonly ReviewPanelCandidate[],
	priorityPolicy: "submitted" | "capped",
): PackedReviewFindings {
	const groups = new Map<string, FindingGroup>()
	for (const candidate of orderedCandidates(candidates)) {
		const key = exactKey(candidate)
		const group = groups.get(key)
		if (group) group.candidates.push(candidate)
		else {
			const { path, line, title, description, explanation, suggestion, priority, type } = candidate.finding
			groups.set(key, {
				candidates: [candidate],
				finding: {
					id: key,
					path,
					line,
					title,
					description,
					explanation,
					suggestion,
					priority: priorityPolicy === "capped" ? capReviewFindingPriority(priority, type) : priority,
					type,
				},
			})
		}
	}
	return packGroups([...groups.values()])
}

export function buildFallbackCheckpoint(candidates: readonly ReviewPanelCandidate[]): PackedReviewFindings {
	return packFallback(candidates, "submitted")
}

export function buildFinalFallback(candidates: readonly ReviewPanelCandidate[]): PackedReviewFindings {
	return packFallback(candidates, "capped")
}

export function buildReconciledCheckpoint(
	groups: Array<{ candidates: ReviewPanelCandidate[]; finding: FindingGroup["finding"] }>,
): PackedReviewFindings {
	return packGroups(groups)
}

export function buildReconciledFindings(
	groups: Array<{ candidates: ReviewPanelCandidate[]; finding: FindingGroup["finding"] }>,
): ReviewFindingRecord[] {
	return buildReconciledCheckpoint(groups).records
}

export async function readFinalFindings(path: string): Promise<ReviewFindingRecord[]> {
	let metadata: Awaited<ReturnType<typeof lstat>>
	try {
		metadata = await lstat(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
		throw error
	}
	if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`${path} is not a regular final findings file.`)
	if (metadata.size > MAX_OUTPUT_FILE_BYTES) throw new Error(`${path} exceeds the 1 MiB final findings limit.`)
	const contents = await readFile(path, "utf8")
	if (!contents.trim()) return []
	return contents
		.trim()
		.split("\n")
		.map((line, index) => parseRecord(JSON.parse(line), "final", index + 1))
}
