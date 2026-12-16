import { homedir } from "node:os"
import { isAbsolute, relative } from "node:path"
import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { formatReviewChecks, reviewChecksPresentation } from "../review-panel/checks.js"
import { compactExcerpt, sentenceParts } from "../review-panel/excerpt.js"
import type { ReviewSuiteOutcome } from "../review-panel/orchestration-state.js"
import { replaceReviewPaths } from "../review-panel/path-placeholders.js"
import {
	type ReconciliationSummaryTriage,
	reconciliationDeferredFindingIds,
	reconciliationPreExistingFindingIds,
	reconciliationSummaryTriage,
	reconciliationSummaryTriageLines,
} from "../review-panel/reconciliation-presentation.js"

export type { ReviewChecksPresentation } from "../review-panel/checks.js"
export { formatReviewChecks, reviewChecksPresentation }

import type { ReviewFindingRecord, ReviewPanelResult, ReviewPresentationPaths } from "../review-panel/types.js"
import { computeReviewVerdict, type ReviewVerdict } from "../review-panel/verdict.js"
import { friendlyRef, sanitizeReviewDisplayText } from "../review-targets/provider-url.js"
import type { ResolvedReviewScope } from "../review-targets/types.js"
import type { ResolvedReviewTrust } from "./trust.js"

export const REVIEW_RESULT_CUSTOM_TYPE = "review-result"

export interface ReviewResultDetails {
	branch: string
	base: string
	headSha?: string
	findings: ReviewFindingRecord[]
	coverage: ReviewPanelResult["progress"]["coverage"]
	summaryPath: string
	reviewSummary?: string
	reviewed?: string
	suiteOutcome?: ReviewSuiteOutcome
	preExistingFindingIds?: readonly string[]
	deferredFindingIds?: readonly string[]
	summaryTriage?: ReconciliationSummaryTriage
	timeLimitReached?: boolean
	unresolvedEnvironmentGapCount?: number
	staticReview?: boolean
	reviewPaths?: ReviewPresentationPaths
	cwd?: string
}

export type ReviewResultInput = Pick<ReviewPanelResult, "progress" | "findings" | "summaryPath" | "summary"> &
	Partial<Pick<ReviewPanelResult, "state" | "reviewPaths">>

export function reviewResultDetails(
	scope: ResolvedReviewScope,
	result: ReviewResultInput,
	baseDisplayRef?: string,
	execution: ResolvedReviewTrust["execution"] = "execute",
	cwd?: string,
): ReviewResultDetails {
	const reconciliation = result.state?.reconciliation
	const semantic = reconciliation?.semantic
	const orchestration = semantic?.orchestration
	const preExistingFindingIds = reconciliationPreExistingFindingIds(semantic, reconciliation?.provenance)
	const deferredFindingIds = reconciliationDeferredFindingIds(semantic, reconciliation?.provenance)
	return {
		branch: friendlyRef(scope.refs.head),
		base: friendlyRef(baseDisplayRef ?? scope.refs.resolvedBase),
		...(scope.pinned.headSha ? { headSha: scope.pinned.headSha.slice(0, 7) } : {}),
		findings: result.findings,
		coverage: result.progress.coverage,
		summaryPath: result.summaryPath,
		reviewSummary: result.summary.body,
		...(orchestration?.reviewed ? { reviewed: orchestration.reviewed } : {}),
		...(orchestration?.suite_outcome ? { suiteOutcome: orchestration.suite_outcome } : {}),
		...(preExistingFindingIds.length > 0 ? { preExistingFindingIds } : {}),
		...(deferredFindingIds.length > 0 ? { deferredFindingIds } : {}),
		summaryTriage: reconciliationSummaryTriage(semantic),
		...(result.summary.environment_gaps
			? { unresolvedEnvironmentGapCount: result.summary.environment_gaps.length }
			: {}),
		...(result.summary.completion ? { timeLimitReached: result.summary.completion.time_limit_reached } : {}),
		staticReview: execution === "static",
		...(result.reviewPaths ? { reviewPaths: result.reviewPaths } : {}),
		...(cwd ? { cwd } : {}),
	}
}

const PRIORITIES = ["P0", "P1", "P2", "P3", "P4"] as const

type Priority = (typeof PRIORITIES)[number]

function priorityRank(priority: Priority): number {
	return PRIORITIES.indexOf(priority)
}

function sortedFindings(findings: readonly ReviewFindingRecord[]): ReviewFindingRecord[] {
	return [...findings].sort(
		(left, right) =>
			priorityRank(left.priority) - priorityRank(right.priority) ||
			left.path.localeCompare(right.path) ||
			left.line - right.line,
	)
}

function countByPriority(findings: readonly ReviewFindingRecord[], priority: Priority): number {
	return findings.filter((finding) => finding.priority === priority).length
}

function findingLabel(details: ReviewResultDetails): string {
	const total = details.findings.length
	return total === 0 ? "no findings" : `${total} finding${total === 1 ? "" : "s"}`
}

function summaryLine(details: ReviewResultDetails): string {
	const finding = findingLabel(details)
	if (details.coverage.status === "partial" || details.coverage.unfinished_lenses.length > 0) {
		return details.coverage.submitted_lenses === 0
			? `✖ Review could not be completed · ${finding}`
			: `▲ ${details.coverage.submitted_lenses} of ${details.coverage.selected_lenses} reviewers finished · ${finding}`
	}
	return `✔ Review done · ${finding}`
}

// Finding categories are semantic evidence labels, not priority severities.
const FINDING_TYPE_COLORS = {
	security: "error",
	bug: "warning",
	reliability: "accent",
	performance: "accent",
	"test-gap": "muted",
	convention: "muted",
	docs: "muted",
	design: "muted",
} as const

type FindingTypeColor = (typeof FINDING_TYPE_COLORS)[keyof typeof FINDING_TYPE_COLORS]

function findingTypeColor(type: string): FindingTypeColor | "dim" {
	return Object.hasOwn(FINDING_TYPE_COLORS, type)
		? FINDING_TYPE_COLORS[type as keyof typeof FINDING_TYPE_COLORS]
		: "dim"
}

function refsLabel(details: ReviewResultDetails): string {
	return `${details.branch} → ${details.base}${details.headSha ? ` @ ${details.headSha}` : ""}`
}

function priorityHeading(priority: Priority, count: number): string {
	const label =
		priority === "P0" ? "Critical" : priority === "P1" ? "Blocking" : priority === "P2" ? "Worth fixing" : "Minor"
	return `${priority} · ${label} · ${count}`
}

/** The coordinator owns these leading lines; skip only its coverage line. */
function remainderOfReviewSummary(body: string): string {
	const lines = body.split(/\r?\n/)
	const coverage = lines.findIndex((line) => line.startsWith("Coverage: "))
	return coverage < 0 ? body : lines.slice(coverage + 1).join("\n")
}

function cleanText(value: string): string {
	return sanitizeReviewDisplayText(value).trim()
}

/** Escape text inserted into the fixed result structure. */
function markdownText(value: string): string {
	const escaped = cleanText(value)
		.replace(/\\/g, "\\\\")
		.replace(/([`*_[\]<>#])/g, "\\$1")
	return escaped.replace(/^([+-])(?=\s)/, "\\$1").replace(/^(\d+)([.)])(?=\s)/, "$1\\$2")
}

function markdownParagraphs(value: string): string {
	return value
		.split(/\r?\n/)
		.map(markdownText)
		.filter((line) => line.length > 0)
		.join("\n\n")
}

function inlineCode(value: string): string {
	const text = cleanText(value)
	if (!text) return ""
	const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length))
	const fence = "`".repeat(longest + 1)
	const padding = text.startsWith("`") || text.endsWith("`") ? " " : ""
	return `${fence}${padding}${text}${padding}${fence}`
}

function displayPath(details: ReviewResultDetails): string {
	if (details.cwd) {
		const fromCwd = relative(details.cwd, details.summaryPath)
		if (fromCwd && !fromCwd.startsWith("..") && !isAbsolute(fromCwd)) return fromCwd
	}
	const home = homedir()
	const value = details.summaryPath
	return value === home || value.startsWith(`${home}/`) ? `~${value.slice(home.length)}` : value
}

function findingDisplayText(details: ReviewResultDetails, value: string): string {
	return replaceReviewPaths(value, details.reviewPaths)
}

function findingMarkdownParagraphs(details: ReviewResultDetails, value: string): string {
	return markdownParagraphs(findingDisplayText(details, value))
}

interface DisplayEnvironmentGap {
	kind: string
	name: string
	who: string
	note: string
	unresolved: boolean
}

interface ReviewSummaryPresentation {
	prose: string[]
	gaps: DisplayEnvironmentGap[]
	preExisting: string[]
	outsideScope: string[]
	edgeCasesConsidered?: string
	relevantTests?: string
}

function parseEnvironmentGap(value: string, unresolved: boolean): DisplayEnvironmentGap | undefined {
	let text = cleanText(value).replace(/^[•*-]\s+/, "")
	const resolution = /\s+\[(resolved|unresolved)\]$/i.exec(text)
	if (resolution) {
		unresolved = resolution[1]?.toLowerCase() !== "resolved"
		text = text.slice(0, resolution.index)
	}
	const match = /^(.+?) ([^/\s]+)\/(.+?):\s*(.*)$/.exec(text)
	if (!match) return undefined
	const [, who, kind, name, note] = match
	if (!who || !kind || !name || !note) return undefined
	return { who, kind, name, note, unresolved }
}

function mergeEnvironmentGap(gaps: Map<string, DisplayEnvironmentGap>, input: DisplayEnvironmentGap): void {
	const key = JSON.stringify([input.kind, input.name, input.note])
	const existing = gaps.get(key)
	if (!existing) {
		gaps.set(key, input)
		return
	}
	existing.who = [...new Set([...existing.who.split(", "), ...input.who.split(", ")])].join(", ")
	existing.unresolved ||= input.unresolved
}

/** Remove the one exact block the coordinator appends after orchestrator prose. */
function withoutCoordinatorTriageBlock(body: string, details: ReviewResultDetails): string {
	const expected = reconciliationSummaryTriageLines(
		details.summaryTriage ?? { preExisting: [], outsideScope: [], edgeCases: [] },
		details.preExistingFindingIds?.length ?? 0,
	).map((line) => findingDisplayText(details, line))
	if (expected.length === 0) return body
	const lines = body.split(/\r?\n/)
	for (let start = lines.length - expected.length; start >= 0; start -= 1) {
		if (expected.every((line, offset) => lines[start + offset] === line)) {
			lines.splice(start, expected.length)
			break
		}
	}
	return lines.join("\n")
}

/** Parse fixed layout only. Structured reconciliation is the sole source for triage facts. */
function presentReviewSummary(details: ReviewResultDetails): ReviewSummaryPresentation {
	const prose: string[] = []
	const gaps = new Map<string, DisplayEnvironmentGap>()
	const preExisting = (details.summaryTriage?.preExisting ?? []).map((item) =>
		findingDisplayText(details, `${item.title} — ${item.path} — ${item.note}`),
	)
	const outsideScope = (details.summaryTriage?.outsideScope ?? []).map((item) =>
		findingDisplayText(details, `${item.title} — ${item.path} — ${item.note}`),
	)
	const edgeCases = details.summaryTriage?.edgeCases ?? []
	const edgeCasesConsidered = edgeCases.length > 0 ? findingDisplayText(details, edgeCases.join("; ")) : undefined
	let relevantTests: string | undefined
	let readingGapBullets = false
	const summaryBody = withoutCoordinatorTriageBlock(remainderOfReviewSummary(details.reviewSummary ?? ""), details)
	for (const line of summaryBody.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed) continue
		if (trimmed === "Environment gaps:") {
			readingGapBullets = true
			continue
		}
		if (readingGapBullets && /^[•*-]\s+/.test(trimmed)) {
			const gap = parseEnvironmentGap(trimmed, false)
			if (gap) mergeEnvironmentGap(gaps, gap)
			continue
		}
		readingGapBullets = false
		const encountered = /^Environment gaps encountered by lenses:\s*(.*)$/.exec(trimmed)
		const unresolved = /^Unresolved environment gaps:\s*(.*)$/.exec(trimmed)
		if (encountered || unresolved) {
			for (const entry of (encountered?.[1] ?? unresolved?.[1] ?? "").split("; ")) {
				const gap = parseEnvironmentGap(entry, unresolved !== null)
				if (gap) mergeEnvironmentGap(gaps, gap)
			}
		} else if (trimmed.startsWith("Relevant tests:")) {
			relevantTests = trimmed
		} else {
			prose.push(trimmed)
		}
	}
	return {
		prose,
		gaps: [...gaps.values()],
		preExisting,
		outsideScope,
		...(edgeCasesConsidered ? { edgeCasesConsidered } : {}),
		...(relevantTests ? { relevantTests } : {}),
	}
}

function environmentGapSource(gap: DisplayEnvironmentGap): string {
	return gap.who
		.split(", ")
		.map((source) => source.replace(/:\d+$/, ""))
		.join(", ")
}

function resolvedGapsText(count: number): string {
	return `${count} gap${count === 1 ? "" : "s"} resolved by the orchestrator`
}

const ENVIRONMENT_GAP_LIMIT = 5

function summarySuiteOutcome(summary: ReviewSummaryPresentation): ReviewSuiteOutcome | undefined {
	const match = /^Relevant tests:\s*(full|partial|not_run|unknown)\.\s*(.*)$/.exec(summary.relevantTests ?? "")
	if (!match) return undefined
	const [, status, note] = match
	return status && note !== undefined ? { status: status as ReviewSuiteOutcome["status"], note } : undefined
}

function resultVerdict(details: ReviewResultDetails, summary: ReviewSummaryPresentation): ReviewVerdict {
	const unresolved = details.unresolvedEnvironmentGapCount ?? summary.gaps.filter((gap) => gap.unresolved).length
	return computeReviewVerdict({
		findings: details.findings,
		preExistingFindingIds: details.preExistingFindingIds,
		deferredFindingIds: details.deferredFindingIds,
		suiteOutcome: details.suiteOutcome ?? summarySuiteOutcome(summary),
		staticReview: details.staticReview,
		unresolvedEnvironmentGapCount: unresolved,
		coverage: details.coverage,
	})
}

function checksValue(details: ReviewResultDetails, summary: ReviewSummaryPresentation): string {
	return formatReviewChecks(
		details.suiteOutcome ?? summarySuiteOutcome(summary),
		details.coverage,
		details.staticReview,
		details.timeLimitReached,
	)
}

/** Safe raw Markdown persisted with the TUI-only custom transcript message. */
export function buildReviewResultMarkdown(details: ReviewResultDetails, expanded: boolean): string {
	const summary = presentReviewSummary(details)
	const verdict = resultVerdict(details, summary)
	const blocks = [
		`## ${markdownText(summaryLine(details))} · ${markdownText(refsLabel(details))}`,
		`**Verdict:** ${markdownText(verdict.text)}`,
	]
	if (details.reviewed) blocks.push(`**Reviewed:** ${markdownText(details.reviewed)}`)
	blocks.push(`**Checks:** ${markdownText(checksValue(details, summary))}`)

	let previousPriority: Priority | undefined
	let number = 0
	const ordered = sortedFindings(details.findings)
	for (const finding of ordered) {
		number += 1
		if (number > 1 && expanded) blocks.push("   ---")
		if (finding.priority !== previousPriority) {
			blocks.push(`### ${priorityHeading(finding.priority, countByPriority(ordered, finding.priority))}`)
			previousPriority = finding.priority
		}
		blocks.push(`**${number}. ${markdownText(finding.title)}**`)
		blocks.push(
			`   ${markdownText(finding.type)} · ${inlineCode(`${finding.path.replace(/^\.\//, "")}:${finding.line}`)}`,
		)
		blocks.push(`   ${findingMarkdownParagraphs(details, finding.description).replace(/\n\n/g, "\n\n   ")}`)
		if (expanded) {
			blocks.push("")
			if (finding.explanation) {
				blocks.push(`   **Explanation**\n\n     ${findingMarkdownParagraphs(details, finding.explanation)}`)
			}
			if (finding.suggestion) {
				blocks.push("")
				blocks.push(`   **Fix**\n\n     ${findingMarkdownParagraphs(details, finding.suggestion)}`)
			}
		}
	}

	if (summary.preExisting.length > 0) {
		blocks.push("### Pre-existing issues")
		for (const item of summary.preExisting) blocks.push(`- ${markdownText(item)}`)
	}
	if (summary.outsideScope.length > 0) {
		blocks.push("### Outside stated scope")
		for (const item of summary.outsideScope) blocks.push(`- ${markdownText(item)}`)
	}
	if (summary.edgeCasesConsidered) {
		blocks.push(`**Edge cases considered:** ${markdownText(summary.edgeCasesConsidered)}`)
	}

	if (expanded) {
		if (summary.prose.length > 0 || details.staticReview) {
			blocks.push("### How it was reviewed")
			if (details.staticReview) blocks.push("Static review: no repository code was run.")
			for (const paragraph of summary.prose) {
				const text = paragraph.startsWith("Orchestrator:") ? paragraph.slice("Orchestrator:".length).trim() : paragraph
				blocks.push(markdownParagraphs(text))
			}
		}
		if (summary.relevantTests) {
			blocks.push("### Tests run")
			blocks.push(markdownParagraphs(summary.relevantTests.slice("Relevant tests: ".length)))
		}
		if (summary.gaps.length > 0) {
			blocks.push("### Environment gaps")
			const unresolved = summary.gaps.filter((gap) => gap.unresolved)
			const resolvedCount = summary.gaps.length - unresolved.length
			if (resolvedCount > 0) blocks.push(`_${resolvedGapsText(resolvedCount)}_`)
			for (const gap of unresolved.slice(0, ENVIRONMENT_GAP_LIMIT)) {
				const metadata = `${gap.kind.replace(/_/g, " ")} · ${environmentGapSource(gap)}`
				blocks.push(
					`- **${markdownText(gap.name)}**\n  ${markdownText(metadata)}\n  ${markdownText(compactExcerpt(gap.note, 1, 160))}`,
				)
			}
			if (unresolved.length > ENVIRONMENT_GAP_LIMIT) {
				blocks.push(markdownText(`+${unresolved.length - ENVIRONMENT_GAP_LIMIT} more in ${displayPath(details)}`))
			}
		}
	}
	blocks.push(`Report: ${inlineCode(displayPath(details))}`)
	blocks.push(`_${expanded ? "ctrl+o to collapse details" : "ctrl+o for full details"}_`)
	return blocks.filter((block) => block.length > 0).join("\n\n")
}

interface InlineTextToken {
	text: string
	code: boolean
}

function inlineTextTokens(value: string): InlineTextToken[] {
	const tokens: InlineTextToken[] = []
	const plain = (text: string, code: boolean) => {
		for (const part of text.split(/(\s+)/)) if (part) tokens.push({ text: part, code })
	}
	let index = 0
	while (index < value.length) {
		const open = value.indexOf("`", index)
		if (open < 0) {
			plain(value.slice(index), false)
			break
		}
		let openingEnd = open + 1
		while (value[openingEnd] === "`") openingEnd += 1
		const fence = value.slice(open, openingEnd)
		const close = value.indexOf(fence, openingEnd)
		if (close < 0) {
			plain(value.slice(index), false)
			break
		}
		plain(value.slice(index, open), false)
		const code = value.slice(openingEnd, close)
		if (code) tokens.push({ text: code, code: true })
		index = close + fence.length
	}
	return tokens
}

function inlineTextLayout(value: string, width: number): InlineTextToken[][] {
	const safeWidth = Math.max(1, width)
	const lines: InlineTextToken[][] = []
	let current: InlineTextToken[] = []
	let currentWidth = 0
	let pendingSpace = false
	const flush = () => {
		if (current.length > 0) lines.push(current)
		current = []
		currentWidth = 0
		pendingSpace = false
	}
	for (const token of inlineTextTokens(value)) {
		if (!token.code && /^\s+$/.test(token.text)) {
			pendingSpace = currentWidth > 0
			continue
		}
		const tokenWidth = visibleWidth(token.text)
		if (tokenWidth > safeWidth) {
			flush()
			const wrapped = wrapTextWithAnsi(token.text, safeWidth)
			for (const [index, text] of wrapped.entries()) {
				if (index < wrapped.length - 1) lines.push([{ text, code: token.code }])
				else {
					current = [{ text, code: token.code }]
					currentWidth = visibleWidth(text)
				}
			}
			continue
		}
		const separator = currentWidth > 0 && pendingSpace ? " " : ""
		const separatorWidth = visibleWidth(separator)
		if (currentWidth + separatorWidth + tokenWidth > safeWidth && currentWidth > 0) {
			flush()
		}
		if (separator && currentWidth > 0) {
			current.push({ text: separator, code: false })
			currentWidth += separatorWidth
		}
		current.push(token)
		currentWidth += tokenWidth
		pendingSpace = false
	}
	flush()
	return lines.length > 0 ? lines : [[]]
}

function explanationParagraphs(details: ReviewResultDetails, value: string, width: number): string[] {
	const text = findingDisplayText(details, value)
	if (inlineTextLayout(text, width).length <= 4) return [text]
	const sentences = sentenceParts(text)
	const paragraphs: string[] = []
	let current = ""
	for (const sentence of sentences) {
		const candidate = current + sentence
		if (current && inlineTextLayout(candidate, width).length > 4) {
			paragraphs.push(current.trim())
			current = sentence
		} else {
			current = candidate
		}
	}
	if (current.trim()) paragraphs.push(current.trim())
	return paragraphs
}

interface WrappedResultLineOptions {
	indent?: number
	continuationIndent?: number
	style?: (text: string) => string
	maxLines?: number
}

function renderResultText(
	details: ReviewResultDetails,
	theme: Theme | undefined,
	expanded: boolean,
	width: number,
	outputPad: number,
): string[] {
	const safeWidth = Math.max(1, width)
	const padding = Math.min(Math.max(0, outputPad), Math.floor((safeWidth - 1) / 2))
	const contentWidth = Math.max(1, safeWidth - padding * 2)
	const bold = (text: string) => theme?.bold(text) ?? text
	const dim = (text: string) => theme?.fg("dim", text) ?? text
	const lines: string[] = []
	const appendLine = (indent: number, content: string) => {
		const line = `${" ".repeat(padding)}${" ".repeat(indent)}${content}${" ".repeat(padding)}`
		lines.push(truncateToWidth(line, safeWidth, ""))
	}
	const blank = () => {
		if (lines.length > 0 && lines.at(-1) !== "") lines.push("")
	}
	const push = (value: string, options: WrappedResultLineOptions = {}): boolean => {
		const indent = Math.min(Math.max(0, options.indent ?? 0), contentWidth - 1)
		const continuation = Math.min(Math.max(0, options.continuationIndent ?? indent), contentWidth - 1)
		const wrapWidth = Math.max(1, contentWidth - Math.max(indent, continuation))
		// Wrap complete plain-text content first: label, prefix, and both indents all
		// reserve terminal cells before styling and output padding are added.
		const text = (options.style ?? ((input: string) => input))(cleanText(value))
		const wrapped = wrapTextWithAnsi(text, wrapWidth)
		const truncated = options.maxLines !== undefined && wrapped.length > options.maxLines
		const visible = options.maxLines === undefined ? wrapped : wrapped.slice(0, Math.max(1, options.maxLines))
		if (truncated && visible.length > 0) {
			const last = visible.length - 1
			visible[last] = truncateToWidth(`${visible[last]}…`, wrapWidth, "…")
		}
		for (const [index, line] of visible.entries()) appendLine(index === 0 ? indent : continuation, line)
		return truncated
	}
	const pushProse = (value: string, options: { indent?: number; style?: (text: string) => string } = {}) => {
		const indent = Math.min(Math.max(0, options.indent ?? 0), contentWidth - 1)
		for (const segments of inlineTextLayout(cleanText(value), contentWidth - indent)) {
			const content = segments
				.map((segment) => {
					if (segment.code) return theme?.fg("accent", segment.text) ?? segment.text
					return options.style?.(segment.text) ?? segment.text
				})
				.join("")
			appendLine(indent, content)
		}
	}

	const complete =
		details.coverage.status !== "partial" &&
		details.coverage.unfinished_lenses.length === 0 &&
		details.coverage.submitted_lenses === details.coverage.selected_lenses &&
		details.coverage.failed_lenses === 0 &&
		details.coverage.cancelled_lenses === 0 &&
		details.timeLimitReached !== true
	const summary = presentReviewSummary(details)
	const verdict = resultVerdict(details, summary)
	const verdictTone =
		verdict.kind === "blocking" || verdict.kind === "not-completed"
			? "error"
			: verdict.kind === "none" && complete
				? "success"
				: "warning"
	const statusTone = complete ? "success" : details.coverage.submitted_lenses === 0 ? "error" : "warning"
	const headlineStyle = (text: string) => {
		const style = (part: string, tone: "success" | "warning" | "error") => bold(theme?.fg(tone, part) ?? part)
		const count = findingLabel(details)
		const start = text.lastIndexOf(count)
		return start < 0
			? style(text, statusTone)
			: `${style(text.slice(0, start), statusTone)}${style(count, verdictTone)}`
	}
	const labelWidth = 10
	const pushLabelled = (
		label: string,
		value: string,
		valueStyle: (text: string) => string = (text) => text,
		maxLines?: number,
	) => {
		const prefix = label.padEnd(labelWidth, " ")
		const sanitized = cleanText(value)
		push(`${prefix}${sanitized}`, {
			continuationIndent: labelWidth,
			maxLines,
			style: () => `${bold(prefix)}${valueStyle(sanitized)}`,
		})
	}
	const headline = summaryLine(details)
	const refs = refsLabel(details)
	const mergedHeadline = `${headline} · ${refs}`
	if (visibleWidth(mergedHeadline) <= contentWidth) {
		push(mergedHeadline, { style: () => `${headlineStyle(headline)} ${bold(dim("·"))} ${bold(refs)}` })
	} else {
		push(headline, { style: headlineStyle })
		push(refs, { indent: 2, style: bold })
	}
	blank()
	pushLabelled("Verdict:", verdict.text, () => theme?.fg(verdictTone, verdict.text) ?? verdict.text)
	if (details.reviewed) pushLabelled("Reviewed:", details.reviewed)
	const checks = reviewChecksPresentation(
		details.suiteOutcome ?? summarySuiteOutcome(summary),
		details.coverage,
		details.staticReview,
		details.timeLimitReached,
	)
	pushLabelled("Checks:", checks.text, (text) => {
		let stateText = text
		if (checks.tone === "muted") stateText = theme?.fg("muted", text) ?? text
		else if (checks.tone !== "normal") stateText = theme?.fg(checks.tone, text) ?? text
		const incomplete = checks.incompleteCoverage ? ` · ${checks.incompleteCoverage}` : ""
		return `${stateText}${incomplete ? (theme?.fg("warning", incomplete) ?? incomplete) : ""}`
	})

	let previousPriority: Priority | undefined
	let number = 0
	const ordered = sortedFindings(details.findings)
	for (const finding of ordered) {
		number += 1
		const bodyIndent = `${number}. `.length
		if (expanded && number > 1) {
			blank()
			push("─".repeat(Math.max(1, contentWidth - bodyIndent)), { indent: bodyIndent, style: dim })
			blank()
		} else {
			blank()
		}
		if (finding.priority !== previousPriority) {
			const heading = priorityHeading(finding.priority, countByPriority(ordered, finding.priority))
			const color =
				finding.priority === "P0" || finding.priority === "P1"
					? "error"
					: finding.priority === "P2"
						? "warning"
						: finding.priority === "P3"
							? "accent"
							: "dim"
			push(heading, { style: (text) => bold(theme?.fg(color, text) ?? text) })
			previousPriority = finding.priority
		}
		push(`${number}. ${finding.title}`, { continuationIndent: bodyIndent, style: bold })
		push(`${finding.type} · ${finding.path.replace(/^\.\//, "")}:${finding.line}`, {
			indent: bodyIndent,
			style: (text) => {
				const boundary = text.indexOf(" · ")
				if (boundary < 0) return dim(text)
				const pathStart = boundary + 3
				const color = findingTypeColor(finding.type)
				return `${theme?.fg(color, text.slice(0, boundary)) ?? text.slice(0, boundary)}${dim(text.slice(boundary, pathStart))}${theme?.fg("accent", text.slice(pathStart)) ?? text.slice(pathStart)}`
			},
		})
		if (expanded) blank()
		pushProse(findingDisplayText(details, finding.description), { indent: bodyIndent })
		if (expanded) {
			if (finding.explanation) {
				blank()
				push("Explanation", { indent: bodyIndent, style: bold })
				const proseIndent = bodyIndent + 2
				const paragraphs = explanationParagraphs(details, finding.explanation, Math.max(1, contentWidth - proseIndent))
				for (const [index, paragraph] of paragraphs.entries()) {
					if (index > 0) blank()
					pushProse(paragraph, { indent: proseIndent })
				}
			}
			if (finding.suggestion) {
				blank()
				push("Fix", { indent: bodyIndent, style: bold })
				pushProse(findingDisplayText(details, finding.suggestion), { indent: bodyIndent + 2 })
			}
		}
	}

	if (summary.preExisting.length > 0) {
		blank()
		push("Pre-existing issues", { style: bold })
		for (const item of summary.preExisting) {
			push(`• ${item}`, { continuationIndent: 2, maxLines: 1 })
		}
	}
	if (summary.outsideScope.length > 0) {
		blank()
		push("Outside stated scope", { style: bold })
		for (const item of summary.outsideScope) {
			push(`• ${item}`, { continuationIndent: 2, maxLines: 1 })
		}
	}
	if (summary.edgeCasesConsidered) {
		blank()
		push(`Edge cases considered: ${summary.edgeCasesConsidered}`, { maxLines: 1, style: dim })
	}

	if (expanded) {
		if (summary.prose.length > 0 || details.staticReview) {
			blank()
			push("How it was reviewed", { style: bold })
			if (details.staticReview) push("Static review: no repository code was run.", { indent: 2 })
			for (const paragraph of summary.prose) {
				const text = paragraph.startsWith("Orchestrator:") ? paragraph.slice("Orchestrator:".length).trim() : paragraph
				push(text, { indent: 2 })
			}
		}
		if (summary.relevantTests) {
			blank()
			push("Tests run", { style: bold })
			push(summary.relevantTests.slice("Relevant tests: ".length), { indent: 2 })
		}
		if (summary.gaps.length > 0) {
			blank()
			push("Environment gaps", { style: bold })
			const unresolved = summary.gaps.filter((gap) => gap.unresolved)
			const resolvedCount = summary.gaps.length - unresolved.length
			if (resolvedCount > 0) push(resolvedGapsText(resolvedCount), { indent: 2, style: dim })
			for (const gap of unresolved.slice(0, ENVIRONMENT_GAP_LIMIT)) {
				push(`• ${gap.name}`, {
					continuationIndent: 2,
					style: (text) => `• ${bold(text.slice(2))}`,
				})
				push(`${gap.kind.replace(/_/g, " ")} · ${environmentGapSource(gap)}`, { indent: 2, style: dim })
				push(compactExcerpt(gap.note, 1, 160), { indent: 2 })
			}
			if (unresolved.length > ENVIRONMENT_GAP_LIMIT) {
				push(`+${unresolved.length - ENVIRONMENT_GAP_LIMIT} more in ${displayPath(details)}`, {
					indent: 2,
					style: dim,
				})
			}
		}
	}
	blank()
	push(`Report: ${displayPath(details)}`)
	blank()
	push(expanded ? "ctrl+o to collapse details" : "ctrl+o for full details", { style: dim })
	return lines
}

/** @internal Test seam for rendered result geometry. */
export function renderReviewResultLines(
	details: ReviewResultDetails,
	theme: Theme | undefined,
	width: number,
	expanded = true,
	outputPad = 0,
): string[] {
	return renderResultText(details, theme, expanded, width, outputPad)
}

/** Raw Markdown persisted with the TUI-only custom transcript message. */
export function renderReviewResult(details: ReviewResultDetails, _theme?: Theme): string {
	return buildReviewResultMarkdown(details, true)
}

export const reviewResultRenderer: MessageRenderer<ReviewResultDetails> = (message, options, theme) => {
	if (!message.details) return undefined
	const details = message.details
	return {
		render(width: number): string[] {
			return renderResultText(details, theme, options.expanded, width, options.outputPad)
		},
		invalidate(): void {},
	}
}
