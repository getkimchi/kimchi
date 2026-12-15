import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import { derivePlanTitle } from "../../shared/planning/plan-markdown.js"

const MAX_TITLE_LENGTH = 60

function stripOuterQuotes(value: string): string {
	const trimmed = value.trim()
	if (trimmed.length >= 2) {
		const first = trimmed[0]
		const last = trimmed[trimmed.length - 1]
		if ((first === `"` && last === `"`) || (first === "'" && last === "'") || (first === "`" && last === "`")) {
			return trimmed.slice(1, -1).trim()
		}
	}
	return trimmed
}

function truncateTitle(value: string): string {
	if (value.length <= MAX_TITLE_LENGTH) return value
	const truncated = value.slice(0, MAX_TITLE_LENGTH)
	const lastSpace = truncated.lastIndexOf(" ")
	return (lastSpace > 0 ? truncated.slice(0, lastSpace) : truncated).trim()
}

export function normalizeFermentTitle(value: string | undefined): string | undefined {
	const normalized = stripOuterQuotes(value ?? "")
		.replace(/\s+/g, " ")
		.trim()
	return normalized ? truncateTitle(normalized) : undefined
}

export function deriveFermentV2Name(objective: string, preferredName?: string): string {
	const planTitle = derivePlanTitle(objective)
	const title =
		normalizeFermentTitle(preferredName) ??
		normalizeFermentTitle(planTitle === "untitled-plan" ? objective : planTitle) ??
		"Untitled run"
	const words = title.split(" ").slice(0, 6)
	while (words.length > 1 && visibleWidth(words.join(" ")) > 36) words.pop()
	return stripTerminalSequences(truncateToWidth(words.join(" "), 36, "…"))
}
