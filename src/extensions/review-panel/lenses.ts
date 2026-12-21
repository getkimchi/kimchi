import { sanitizeReviewDisplayText } from "../review-targets/provider-url.js"
import { ReviewTargetError } from "../review-targets/types.js"
import {
	CUSTOM_REVIEW_LENS_COUNT_LIMIT,
	type CustomReviewLensConfigEntry,
	type CustomReviewLensDefinition,
	type CustomReviewLensSource,
	customReviewLensConfigErrorMessage,
	REVIEW_LENS_ID_PATTERN,
	validateCustomReviewLensDefinitions,
} from "./custom-lenses.js"
import { type ReviewResources, reviewConcurrencyForResources } from "./resources.js"

export type BuiltInReviewLensId = "spec" | "standards" | "operational" | "adversarial" | "security"
/** Validated against the built-ins and custom definitions configured for one run. */
export type ReviewLensId = BuiltInReviewLensId | string

export interface ReviewLensDefinition {
	id: ReviewLensId
	/** Display name for a custom lens; built-ins use their IDs. */
	name?: string
	focus: string
	/** Config tier for a custom lens; built-ins have no config source. */
	source?: CustomReviewLensSource
}

interface BuiltInReviewLensDefinition extends ReviewLensDefinition {
	id: BuiltInReviewLensId
}

export interface ReviewPanelArguments {
	/** Explicit --lens values, deduplicated in command-line order. Empty means the default panel unless --all is set. */
	lenses: string[]
	all: boolean
	concurrency?: number
	/** Validated custom definitions selected for this run; persisted without rereading config on resume. */
	customLenses?: CustomReviewLensDefinition[]
}

export interface ReviewPanelSelectionInput {
	lenses?: readonly string[]
	all?: boolean
	concurrency?: number
	customLenses?: readonly CustomReviewLensDefinition[]
	/** All valid configured IDs, used for selection errors and not persisted in panel state. */
	availableCustomLenses?: readonly CustomReviewLensDefinition[]
}

export interface ReviewCustomLensConfiguration {
	lenses: Readonly<Record<string, CustomReviewLensConfigEntry>>
	errors: readonly string[]
}

export interface SelectedReviewLens extends ReviewLensDefinition {
	writer: string
	reasons: string[]
}

export interface ResolvedReviewPanel {
	lenses: SelectedReviewLens[]
	customLenses?: CustomReviewLensDefinition[]
	requestedConcurrency: number
	slotCount: number
	concurrencyReason: string
}

export const DEFAULT_REVIEW_PANEL = ["spec", "standards", "operational", "adversarial"] as const
export const DEFAULT_REVIEW_CONCURRENCY = 2

export const REVIEW_LENSES: readonly BuiltInReviewLensDefinition[] = [
	{
		id: "spec",
		focus:
			"Spec and correctness. Assess stated intent when pr.md or intent.md supplies it; otherwise use tests, docs, comments, and code, state no stated intent, and continue with correctness review. Missing spec context is not an environment gap.",
	},
	{
		id: "standards",
		focus:
			"Standards and maintainability. Cite documented standards and flag concrete maintenance costs that tooling does not already catch.",
	},
	{
		id: "operational",
		focus:
			"Operational risk. Examine deployment and production failures, including mixed versions, migrations and rollback, dependency outages, resource use, and whether operators can detect and recover from failures. Flag security concerns that surface in those paths, such as sensitive data in failure logs.",
	},
	{
		id: "adversarial",
		focus:
			"Adversarial correctness. Stress ordinary behavior with boundary inputs, unusual sequences, cancellation, retries, and partial failures. Write targeted regression tests when permitted.",
	},
	{
		id: "security",
		focus:
			"Security. Review authorization, input validation, trust boundaries, and sensitive data handling. Use targeted defensive regression tests when permitted.",
	},
] as const

const lensById = new Map<string, BuiltInReviewLensDefinition>(REVIEW_LENSES.map((lens) => [lens.id, lens]))
const builtInIds = REVIEW_LENSES.map((lens) => lens.id)

export function isBuiltInReviewLensId(value: string): value is BuiltInReviewLensId {
	return lensById.has(value)
}

export function isReviewLensId(
	value: string,
	customLenses: readonly CustomReviewLensDefinition[] = [],
): value is ReviewLensId {
	return REVIEW_LENS_ID_PATTERN.test(value) && (lensById.has(value) || customLenses.some((lens) => lens.id === value))
}

function invalidLensArgument(message: string): ReviewTargetError {
	const sanitized = sanitizeReviewDisplayText(message).replace(/\p{Cf}/gu, (character) => {
		const codePoint = character.codePointAt(0)
		return codePoint === undefined ? character : `\\u{${codePoint.toString(16)}}`
	})
	return new ReviewTargetError("invalid_arguments", sanitized)
}

export function assertReviewLensId(
	value: string,
	customLenses: readonly CustomReviewLensDefinition[] = [],
): ReviewLensId {
	if (isReviewLensId(value, customLenses)) return value
	const available = [...builtInIds, ...customLenses.map((lens) => lens.id)]
	throw invalidLensArgument(
		`Unknown review lens ${JSON.stringify(value)}. Available lenses: ${available.join(", ")}. Use --all to run every built-in lens.`,
	)
}

/** Hydrate explicitly named custom lenses from already trust-gated config. */
export function withConfiguredReviewLenses<T extends ReviewPanelSelectionInput>(
	input: T,
	config: ReviewCustomLensConfiguration | undefined,
): T & ReviewPanelSelectionInput {
	const explicit = input.lenses ?? []
	if (!explicit.some((id) => !isBuiltInReviewLensId(id))) return input
	const configured = config?.lenses ?? {}
	const selected: CustomReviewLensDefinition[] = []
	for (const id of new Set(explicit)) {
		if (isBuiltInReviewLensId(id)) continue
		const entry = Object.hasOwn(configured, id) ? configured[id] : undefined
		if (!entry) continue
		if (!entry.ok) throw invalidLensArgument(customReviewLensConfigErrorMessage(entry))
		selected.push(structuredClone(entry.definition))
	}
	if (config?.errors.length) throw invalidLensArgument(`Invalid review lens config: ${config.errors[0]}`)
	const available = Object.values(configured).flatMap((entry) => (entry.ok ? [structuredClone(entry.definition)] : []))
	return { ...input, customLenses: selected, availableCustomLenses: available }
}

export function parseReviewFindingIdentity(id: string): { lens: ReviewLensId; seq: number } | undefined {
	const match = /^(.*)-([1-9][0-9]*)$/.exec(id)
	if (!match?.[1] || !match[2] || !REVIEW_LENS_ID_PATTERN.test(match[1])) return undefined
	const seq = Number(match[2])
	if (!Number.isSafeInteger(seq)) return undefined
	return { lens: match[1], seq }
}

type DisplayLens = Pick<ReviewLensDefinition, "id" | "name">

function reviewLensDisplayNames(lenses: readonly DisplayLens[]): Map<ReviewLensId, string> {
	const baseCounts = new Map<string, number>()
	for (const lens of lenses) {
		if (lens.name === undefined) continue
		const base = sanitizeReviewDisplayText(lens.name)
		baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
	}
	const labels = new Map<ReviewLensId, string>()
	const used = new Set<string>()
	// Built-in IDs are fixed labels and are reserved before assigning custom names.
	for (const lens of lenses) {
		if (lens.name !== undefined) continue
		const label = sanitizeReviewDisplayText(lens.id)
		labels.set(lens.id, label)
		used.add(label)
	}
	for (const lens of lenses) {
		if (lens.name === undefined) continue
		const base = sanitizeReviewDisplayText(lens.name)
		const candidate = (baseCounts.get(base) ?? 0) > 1 ? lens.id : used.has(base) ? `${base} (${lens.id})` : base
		let label = candidate
		let counter = 2
		while (used.has(label)) {
			label = `${candidate} (${counter})`
			counter += 1
		}
		labels.set(lens.id, label)
		used.add(label)
	}
	return labels
}

/** Presentation-only disambiguation; stable IDs remain unchanged in state and wire events. */
export function reviewLensDisplayName(lens: DisplayLens, lenses: readonly DisplayLens[]): string {
	return reviewLensDisplayNames(lenses).get(lens.id) ?? sanitizeReviewDisplayText(lens.name ?? lens.id)
}

/** Resolve CLI-style selection without consulting reviewed-tree input. */
export function resolveReviewPanel(
	input: ReviewPanelSelectionInput = {},
	resources?: ReviewResources,
): ResolvedReviewPanel {
	const explicit = [...new Set(input.lenses ?? [])]
	const availableCustomLenses = input.availableCustomLenses ?? input.customLenses ?? []
	for (const lens of explicit) assertReviewLensId(lens, availableCustomLenses)
	if (input.all && explicit.length > 0)
		throw new ReviewTargetError("invalid_arguments", "--lens cannot be combined with --all.")
	if (input.concurrency !== undefined && (!Number.isSafeInteger(input.concurrency) || input.concurrency < 1)) {
		throw new ReviewTargetError("invalid_arguments", "--concurrency must be a positive integer.")
	}
	if ((input.customLenses?.length ?? 0) > CUSTOM_REVIEW_LENS_COUNT_LIMIT) {
		throw new ReviewTargetError(
			"invalid_arguments",
			`--lens accepts at most ${CUSTOM_REVIEW_LENS_COUNT_LIMIT} custom lenses per run.`,
		)
	}
	const customLenses = validateCustomReviewLensDefinitions(input.customLenses ?? [], builtInIds)
	const customById = new Map(customLenses.map((lens) => [lens.id, lens]))
	const reasons = new Map<ReviewLensId, string[]>()
	const select = (id: ReviewLensId, reason: string) => {
		const existing = reasons.get(id) ?? []
		if (!existing.includes(reason)) existing.push(reason)
		reasons.set(id, existing)
	}
	if (input.all) {
		for (const lens of REVIEW_LENSES) select(lens.id, "Selected with --all.")
	} else if (explicit.length > 0) {
		for (const id of explicit) select(id, "Selected with --lens.")
	} else {
		for (const id of DEFAULT_REVIEW_PANEL) select(id, "Selected by the default panel.")
	}
	// Built-ins retain registry order; custom lenses follow their first --lens occurrence.
	const builtIns = REVIEW_LENSES.filter((lens) => reasons.has(lens.id)).map((lens) => ({
		...lens,
		writer: lens.id,
		reasons: reasons.get(lens.id) ?? [],
	}))
	const custom = explicit.flatMap((id) => {
		const lens = customById.get(id)
		if (!lens || !reasons.has(id)) return []
		return [{ ...lens, writer: lens.id, reasons: reasons.get(id) ?? [] }]
	})
	const lenses = [...builtIns, ...custom]
	const automatic =
		input.concurrency === undefined && resources ? reviewConcurrencyForResources(resources, lenses.length) : undefined
	const concurrency = input.concurrency ?? automatic?.slotCount ?? DEFAULT_REVIEW_CONCURRENCY
	const concurrencyReason =
		input.concurrency !== undefined
			? `Explicit --concurrency ${input.concurrency}.`
			: (automatic?.reason ?? `Default concurrency ${DEFAULT_REVIEW_CONCURRENCY}.`)
	return {
		lenses,
		...(input.customLenses === undefined ? {} : { customLenses: structuredClone(customLenses) }),
		requestedConcurrency: concurrency,
		slotCount: Math.min(concurrency, lenses.length),
		concurrencyReason,
	}
}
