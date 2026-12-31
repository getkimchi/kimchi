import { describe, expect, it } from "vitest"
import { createModel, createModelRegistry } from "../__mocks__/model-registry.js"
import {
	CLASSIFIER_MODEL_IDS,
	DEFAULT_CLASSIFIER_CANDIDATE_REFS,
	resolveClassifierCandidates,
} from "./classifier-models.js"

const primary = createModel("minimax-m3.1-flash")
const second = createModel("ergo-1.0")
const fallback = createModel("glm-5.3-flash")
const [primaryRef, secondRef, fallbackRef] = DEFAULT_CLASSIFIER_CANDIDATE_REFS
const allRefs = [...DEFAULT_CLASSIFIER_CANDIDATE_REFS]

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

	it("derives the bare model ids from the hosted refs", () => {
		expect(CLASSIFIER_MODEL_IDS).toEqual(["minimax-m3.1-flash", "ergo-1.0", "glm-5.3-flash"])
	})

	it.each([
		"kimchi-dev/custom",
		"kimchi-dev/bedrock",
	])("uses ergo-1.0 from %s when no hosted model exists", (provider) => {
		const model = createModel("ergo-1.0", provider)
		expect(resolveClassifierCandidates(createModelRegistry([model]))).toEqual({
			candidates: [model],
			missingRefs: allRefs,
		})
	})

	it("uses only the hosted model when a custom model also exists", () => {
		const registry = createModelRegistry([createModel(primary.id, "kimchi-dev/custom"), fallback])
		expect(resolveClassifierCandidates(registry)).toEqual({
			candidates: [fallback],
			missingRefs: [primaryRef, secondRef],
		})
	})

	it("returns several custom models in the fixed order", () => {
		const [a, b, c] = ["minimax-m3.1-flash", "ergo-1.0", "glm-5.3-flash"].map((id) =>
			createModel(id, "kimchi-dev/custom"),
		)
		expect(resolveClassifierCandidates(createModelRegistry([c, b, a])).candidates).toEqual([a, b, c])
	})

	it("uses the first model in catalog order when two providers have the same id", () => {
		const bedrock = createModel("ergo-1.0", "kimchi-dev/bedrock")
		const custom = createModel("ergo-1.0", "kimchi-dev/custom")
		expect(resolveClassifierCandidates(createModelRegistry([bedrock, custom])).candidates).toEqual([bedrock])
		expect(resolveClassifierCandidates(createModelRegistry([custom, bedrock])).candidates).toEqual([custom])
	})

	it.each([
		{ name: "the user's own custom provider", model: createModel("ergo-1.0", "custom") },
		{ name: "the ChatGPT login provider", model: createModel("ergo-1.0", "kimchi-dev/openai-codex") },
		{ name: "the experimental provider", model: createModel("ergo-1.0", "kimchi-experimental") },
		{ name: "a longer model id", model: createModel("my-ergo-1.0", "kimchi-dev/custom") },
		{ name: "a hosted model id with a slash", model: createModel("custom/ergo-1.0", "kimchi-dev") },
	])("does not accept $name", ({ model }) => {
		expect(resolveClassifierCandidates(createModelRegistry([model]))).toEqual({ candidates: [], missingRefs: allRefs })
	})

	it("skips the user's own provider when a Kimchi provider has the same id", () => {
		const kimchi = createModel("ergo-1.0", "kimchi-dev/custom")
		const registry = createModelRegistry([createModel("ergo-1.0", "custom"), kimchi])
		expect(resolveClassifierCandidates(registry).candidates).toEqual([kimchi])
	})

	it("finds a model that appears after an earlier empty lookup", () => {
		const registry = createModelRegistry([])
		expect(resolveClassifierCandidates(registry).candidates).toEqual([])
		const added = createModel("ergo-1.0", "kimchi-dev/custom")
		registry.getAvailable.mockReturnValue([added])
		expect(resolveClassifierCandidates(registry).candidates).toEqual([added])
	})
})
