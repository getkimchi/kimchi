import type {
	CustomReviewLensConfigError,
	CustomReviewLensDefinition,
	CustomReviewLensSource,
} from "../review-panel/custom-lenses.js"
import type { ReviewCustomLensConfiguration } from "../review-panel/lenses.js"

export function customReviewLensFixture(
	id: string,
	name: string,
	focus: string,
	source: CustomReviewLensSource = "global",
): CustomReviewLensDefinition {
	return { id, name, focus, source }
}

export function customReviewLensConfigFixture(
	definitions: readonly CustomReviewLensDefinition[] = [],
	errors: readonly CustomReviewLensConfigError[] = [],
): ReviewCustomLensConfiguration {
	return {
		lenses: Object.fromEntries([
			...definitions.map((definition) => [definition.id, { ok: true, definition }]),
			...errors.map((error) => [error.id, { ok: false, ...error }]),
		]),
		errors: [],
	}
}
