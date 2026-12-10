import { describe, expect, it } from "vitest"
import { createModel, createModelRegistry } from "../__mocks__/model-registry.js"
import { DEFAULT_CLASSIFIER_CANDIDATE_REFS, resolveClassifierCandidates } from "./classifier-models.js"

const primary = createModel("minimax-m3.1-flash")
const second = createModel("ergo-1.0")
const fallback = createModel("glm-5.3-flash")
const [primaryRef, secondRef, fallbackRef] = DEFAULT_CLASSIFIER_CANDIDATE_REFS

describe("resolveClassifierCandidates", () => {
	it("pins the ordered kimchi-dev ladder", () => {
		expect(DEFAULT_CLASSIFIER_CANDIDATE_REFS).toEqual([
			"kimchi-dev/minimax-m3.1-flash",
			"kimchi-dev/ergo-1.0",
			"kimchi-dev/glm-5.3-flash",
		])
	})

	it.each([
		{ models: [fallback, second, primary], candidates: [primary, second, fallback], missingRefs: [] },
		{ models: [fallback, second], candidates: [second, fallback], missingRefs: [primaryRef] },
		{ models: [fallback], candidates: [fallback], missingRefs: [primaryRef, secondRef] },
		{ models: [primary], candidates: [primary], missingRefs: [secondRef, fallbackRef] },
		{ models: [], candidates: [], missingRefs: [primaryRef, secondRef, fallbackRef] },
		{
			models: [createModel(primary.id, "custom"), createModel(second.id, "custom"), createModel(fallback.id, "custom")],
			candidates: [],
			missingRefs: [primaryRef, secondRef, fallbackRef],
		},
	])("resolves ordered exact matches from $models", ({ models, candidates, missingRefs }) => {
		const registry = createModelRegistry(models)
		expect(resolveClassifierCandidates(registry)).toEqual({ candidates, missingRefs })
	})
})
