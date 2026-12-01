import { homedir } from "node:os"
import { isAbsolute, relative } from "node:path"
import { getMarkdownTheme, type MessageRenderer, type Theme } from "@earendil-works/pi-coding-agent"
import { Markdown } from "@earendil-works/pi-tui"
import type { ReviewFindingRecord, ReviewPanelResult } from "../review-panel/types.js"
import { sanitizeReviewDisplayText } from "../review-targets/provider-url.js"
import type { ResolvedReviewScope } from "../review-targets/types.js"
import type { ResolvedReviewTrust } from "./trust.js"

export const REVIEW_RESULT_CUSTOM_TYPE = "review-result"

export interface ReviewResultDetails {
	branch: string
	base: string
	findings: ReviewFindingRecord[]
	coverage: ReviewPanelResult["progress"]["coverage"]
	summaryPath: string
	reviewSummary?: string
	staticReview?: boolean
	cwd?: string
}

export type ReviewResultInput = Pick<ReviewPanelResult, "progress" | "findings" | "summaryPath"> &
	Partial<Pick<ReviewPanelResult, "summary">>

function friendlyRef(value: string): string {
	return sanitizeReviewDisplayText(value.replace(/^refs\/(?:heads|remotes)\//, ""))
}

export function reviewResultDetails(
	scope: ResolvedReviewScope,
	result: ReviewResultInput,
	baseDisplayRef?: string,
	execution: ResolvedReviewTrust["execution"] = "execute",
	cwd?: string,
): ReviewResultDetails {
	return {
		branch: friendlyRef(scope.refs.head),
		base: friendlyRef(baseDisplayRef ?? scope.refs.resolvedBase),
		findings: result.findings,
		coverage: result.progress.coverage,
		summaryPath: result.summaryPath,
		reviewSummary: result.summary?.body,
		staticReview: execution === "static",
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

function summaryLine(details: ReviewResultDetails): string {
	const total = details.findings.length
	const counts = PRIORITIES.map((priority) => ({ priority, count: countByPriority(details.findings, priority) }))
		.filter(({ count }) => count > 0)
		.map(({ priority, count }) => `${count} ${priority}`)
		.join(", ")
	const findingLabel =
		total === 0 ? "no findings" : `${total} finding${total === 1 ? "" : "s"}${counts ? ` (${counts})` : ""}`
	if (details.coverage.status === "partial" || details.coverage.unfinished_lenses.length > 0) {
		return details.coverage.submitted_lenses === 0
			? `✖ Review failed · ${findingLabel}`
			: `▲ Review incomplete · ${findingLabel}`
	}
	return `✔ Review done · ${findingLabel}`
}

function partialCoverageLine(details: ReviewResultDetails): string | undefined {
	if (details.coverage.status !== "partial" && details.coverage.unfinished_lenses.length === 0) return undefined
	const lenses = details.coverage.unfinished_lenses.join(", ")
	return `▲ Partial coverage: ${lenses || "one or more stages"} did not finish.`
}

function coverageSummary(details: ReviewResultDetails): string {
	const coverage = details.coverage
	if (coverage.status === "partial" || coverage.unfinished_lenses.length > 0) {
		const unfinished = coverage.unfinished_lenses.join(", ") || "one or more stages"
		return `Coverage: partial. Unfinished lenses: ${unfinished}. ${coverage.submitted_lenses}/${coverage.selected_lenses} selected lenses submitted.`
	}
	return `Coverage: complete. All ${coverage.selected_lenses} selected lenses submitted.`
}

/** The coordinator owns this base-line layout; no count or priority text is parsed. */
function remainderOfReviewSummary(body: string): string {
	if (!body.startsWith("Coverage: ")) return body
	const firstLineBreak = body.indexOf("\n")
	return firstLineBreak < 0 ? "" : body.slice(firstLineBreak + 1)
}

function cleanText(value: string): string {
	return sanitizeReviewDisplayText(value).trim()
}

/** Escape text inserted into the fixed result structure. */
function markdownText(value: string): string {
	const escaped = cleanText(value)
		.replace(/\\/g, "\\\\")
		.replace(/([`*_\[\]<>#])/g, "\\$1")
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

/** Build safe, assistant-style Markdown rather than a row-specific custom layout. */
export function buildReviewResultMarkdown(details: ReviewResultDetails, expanded: boolean): string {
	const blocks: string[] = []
	const complete = details.coverage.status !== "partial" && details.coverage.unfinished_lenses.length === 0
	blocks.push(
		`## ${details.findings.length === 0 && complete ? "No issues found" : markdownText(summaryLine(details))}`,
	)
	blocks.push(`${inlineCode(details.branch)} → ${inlineCode(details.base)}`)
	const partial = partialCoverageLine(details)
	if (partial) blocks.push(markdownText(partial))
	if (details.staticReview) blocks.push("Static review: no repository code was run.")
	blocks.push(markdownText(coverageSummary(details)))
	if (details.reviewSummary) {
		const remaining = remainderOfReviewSummary(details.reviewSummary)
		if (remaining.trim()) blocks.push(markdownParagraphs(remaining))
	}

	let previousPriority: Priority | undefined
	for (const finding of sortedFindings(details.findings)) {
		if (finding.priority !== previousPriority) {
			blocks.push(`### ${finding.priority}`)
			previousPriority = finding.priority
		}
		blocks.push(`**${markdownText(finding.title)}**`)
		blocks.push(`${inlineCode(finding.type)} · ${inlineCode(`${finding.path.replace(/^\.\//, "")}:${finding.line}`)}`)
		blocks.push(markdownParagraphs(finding.description))
		if (expanded) {
			if (finding.explanation) blocks.push(`Explanation: ${markdownParagraphs(finding.explanation)}`)
			if (finding.suggestion) blocks.push(`Fix: ${markdownParagraphs(finding.suggestion)}`)
		}
	}
	blocks.push(`Report: ${inlineCode(displayPath(details))}`)
	blocks.push(`_${expanded ? "ctrl+o to collapse details" : "ctrl+o for full details"}_`)
	return blocks.filter((block) => block.length > 0).join("\n\n")
}

function markdownResultComponent(details: ReviewResultDetails, expanded: boolean, width: number, outputPad: number) {
	const safeWidth = Math.max(1, width)
	const padding = Math.min(Math.max(0, outputPad), safeWidth - 1)
	return new Markdown(buildReviewResultMarkdown(details, expanded), padding, 0, getMarkdownTheme())
}

export function renderReviewResultLines(
	details: ReviewResultDetails,
	_theme: Theme | undefined,
	width: number,
	expanded = true,
	outputPad = 0,
): string[] {
	return markdownResultComponent(details, expanded, width, outputPad).render(Math.max(1, width))
}

/** Raw Markdown persisted with the TUI-only custom transcript message. */
export function renderReviewResult(details: ReviewResultDetails, _theme?: Theme): string {
	return buildReviewResultMarkdown(details, true)
}

export const reviewResultRenderer: MessageRenderer<ReviewResultDetails> = (message, options, _theme) => {
	if (!message.details) return undefined
	const details = message.details
	return {
		render(width: number): string[] {
			return markdownResultComponent(details, options.expanded, width, options.outputPad).render(Math.max(1, width))
		},
		invalidate(): void {},
	}
}
