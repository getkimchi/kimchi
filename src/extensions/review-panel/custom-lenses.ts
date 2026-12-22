import { sanitizeReviewDisplayText } from "../review-targets/provider-url.js"
import { ReviewTargetError } from "../review-targets/types.js"
import {
	isInternalReviewWriterId,
	REVIEW_FINAL_WRITER_ID,
	REVIEW_FOLLOW_UP_WRITER_ID_PREFIX,
	REVIEW_ORCHESTRATOR_WRITER_ID,
} from "./writer-ids.js"

export const REVIEW_LENS_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
export const CUSTOM_REVIEW_NAME_LIMIT = 40
export const CUSTOM_REVIEW_FOCUS_LIMIT = 1000
export const CUSTOM_REVIEW_LENS_COUNT_LIMIT = 8
const UNICODE_FORMAT_CHARACTER = /\p{Cf}/u
const UNICODE_FORMAT_CHARACTERS = /\p{Cf}/gu

export type CustomReviewLensId = string
export type CustomReviewLensSource = "global" | "project"

export interface CustomReviewLensDefinition {
	id: CustomReviewLensId
	name: string
	focus: string
	source: CustomReviewLensSource
}

export interface CustomReviewLensConfigError {
	id: string
	source: CustomReviewLensSource
	error: string
}

export type CustomReviewLensConfigEntry =
	| { ok: true; definition: CustomReviewLensDefinition }
	| ({ ok: false } & CustomReviewLensConfigError)

function escaped(value: string): string {
	return sanitizeReviewDisplayText(value).replace(UNICODE_FORMAT_CHARACTERS, (character) => {
		const codePoint = character.codePointAt(0)
		return codePoint === undefined ? character : `\\u{${codePoint.toString(16)}}`
	})
}

function invalid(message: string): ReviewTargetError {
	return new ReviewTargetError("invalid_arguments", escaped(message))
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function assertOnlyFields(value: Record<string, unknown>, fields: readonly string[], label: string): void {
	const unknown = Object.keys(value).filter((field) => !fields.includes(field))
	if (unknown.length > 0) {
		const fieldsList = unknown.map((field) => JSON.stringify(field)).join(", ")
		throw invalid(`${label} has unknown field${unknown.length === 1 ? "" : "s"}: ${fieldsList}.`)
	}
}

function characterLength(value: string): number {
	return [...value].length
}

function lensLabel(id: string): string {
	return `review.lenses[${JSON.stringify(id)}]`
}

function validateLensText(id: string, nameValue: unknown, focusValue: unknown): { name: string; focus: string } {
	const label = lensLabel(id)
	if (typeof nameValue !== "string") throw invalid(`${label} field "name" must be a string.`)
	if (typeof focusValue !== "string") throw invalid(`${label} field "focus" must be a string.`)
	const name = nameValue.trim()
	const focus = focusValue.trim()
	if (characterLength(name) < 1 || characterLength(name) > CUSTOM_REVIEW_NAME_LIMIT) {
		throw invalid(`${label} name must contain 1-${CUSTOM_REVIEW_NAME_LIMIT} characters after trimming.`)
	}
	if (name.includes("/") || name.includes(":")) {
		throw invalid(`${label} name must not contain "/" or ":" environment-gap delimiters.`)
	}
	if (UNICODE_FORMAT_CHARACTER.test(name)) throw invalid(`${label} name must not contain Unicode format characters.`)
	const visibleName = sanitizeReviewDisplayText(name)
	if (!visibleName) throw invalid(`${label} name must contain visible text after sanitization.`)
	// Config loads from the entry point, so this stays free of TUI imports: a name needs one
	// character that is not whitespace, a combining mark or a format character.
	if (!/[^\s\p{M}\p{Cf}]/u.test(visibleName)) throw invalid(`${label} name must have positive visible width.`)
	if (characterLength(focus) < 1 || characterLength(focus) > CUSTOM_REVIEW_FOCUS_LIMIT) {
		throw invalid(`${label} focus must contain 1-${CUSTOM_REVIEW_FOCUS_LIMIT} characters after trimming.`)
	}
	return { name: visibleName, focus }
}

function validateLensId(id: string, reservedIds: readonly string[]): void {
	if (!REVIEW_LENS_ID_PATTERN.test(id)) {
		throw invalid(
			`${lensLabel(id)} key must start with a lowercase letter and contain only lowercase letters, digits, and "-", with 1-32 characters.`,
		)
	}
	if (reservedIds.includes(id)) throw invalid(`${lensLabel(id)} uses a reserved built-in review lens ID.`)
	if (isInternalReviewWriterId(id)) {
		throw invalid(
			`${lensLabel(id)} uses a reserved internal review writer ID (${REVIEW_ORCHESTRATOR_WRITER_ID}, ${REVIEW_FINAL_WRITER_ID}, or ${REVIEW_FOLLOW_UP_WRITER_ID_PREFIX}<n>).`,
		)
	}
}

/** Validate one entry from a single config tier without discarding its error. */
export function parseCustomReviewLensConfigEntry(
	id: string,
	value: unknown,
	source: CustomReviewLensSource,
	reservedIds: readonly string[],
): CustomReviewLensConfigEntry {
	try {
		validateLensId(id, reservedIds)
		if (!object(value)) throw invalid(`${lensLabel(id)} must be an object.`)
		assertOnlyFields(value, ["name", "focus"], lensLabel(id))
		const text = validateLensText(id, value.name === undefined ? id : value.name, value.focus)
		return { ok: true, definition: { id, ...text, source } }
	} catch (error) {
		return {
			ok: false,
			id,
			source,
			error: error instanceof Error ? error.message : String(error),
		}
	}
}

/** Validate selected definitions persisted in panel state or supplied programmatically. */
export function validateCustomReviewLensDefinitions(
	value: unknown,
	reservedIds: readonly string[] = [],
): CustomReviewLensDefinition[] {
	if (!Array.isArray(value)) throw invalid("Persisted custom review lenses must be an array.")
	if (value.length > CUSTOM_REVIEW_LENS_COUNT_LIMIT) {
		throw invalid(`A review can select at most ${CUSTOM_REVIEW_LENS_COUNT_LIMIT} custom lenses.`)
	}
	const definitions = value.map((entry): CustomReviewLensDefinition => {
		if (!object(entry)) throw invalid("Persisted custom review lens entries must be objects.")
		assertOnlyFields(entry, ["id", "name", "focus", "source"], "Persisted custom review lens")
		if (typeof entry.id !== "string") throw invalid("Persisted custom review lens id must be a string.")
		validateLensId(entry.id, reservedIds)
		if (entry.source !== "global" && entry.source !== "project") {
			throw invalid(`${lensLabel(entry.id)} source must be "global" or "project".`)
		}
		const source = entry.source === "global" ? "global" : "project"
		return { id: entry.id, ...validateLensText(entry.id, entry.name, entry.focus), source }
	})
	const ids = new Set<string>()
	for (const definition of definitions) {
		if (ids.has(definition.id)) throw invalid(`Custom lens IDs must be unique: ${definition.id}.`)
		ids.add(definition.id)
	}
	return definitions
}

export function customReviewLensSourceLabel(source: CustomReviewLensSource): string {
	return source === "project" ? "project config" : "global config"
}

export function customReviewLensConfigErrorMessage(error: CustomReviewLensConfigError): string {
	return escaped(`${error.error} Source: ${customReviewLensSourceLabel(error.source)}.`).replace(/\r?\n/g, " ")
}

/** One bounded metric/usage bucket for every custom writer, regardless of its config key. */
export function reviewUsageWriterBucket(writer: string, custom: boolean): string {
	return custom ? "custom" : writer
}
