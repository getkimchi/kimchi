import type { Api, Model } from "@earendil-works/pi-ai"
import type { ModelRegistry } from "@earendil-works/pi-coding-agent"
import { isKimchiProvider, KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import { findModelByRef, modelIdFromRef } from "../../shared/model-ref.js"

export const DEFAULT_CLASSIFIER_CANDIDATE_REFS = [
	"kimchi-dev/minimax-m3.1-flash",
	"kimchi-dev/ergo-1.0",
	"kimchi-dev/glm-5.3-flash",
] as const

/** Bare ids of the supported models, safe to show to the user. */
export const CLASSIFIER_MODEL_IDS: readonly string[] = DEFAULT_CLASSIFIER_CANDIDATE_REFS.map(modelIdFromRef)

/** The only classifier seam that knows the catalog's model preferences. */
export function resolveClassifierCandidates(registry: ModelRegistry): {
	candidates: Model<Api>[]
	missingRefs: string[]
} {
	const candidates: Model<Api>[] = []
	const missingRefs: string[] = []
	for (const ref of DEFAULT_CLASSIFIER_CANDIDATE_REFS) {
		const model = findModelByRef(registry, ref)
		if (model) candidates.push(model)
		else missingRefs.push(ref)
	}
	// Customers name the models of these providers themselves, so the name is
	// weaker evidence. They are used only when no hosted model exists.
	if (candidates.length === 0) {
		const others = registry
			.getAvailable()
			.filter(({ provider }) => provider.startsWith(`${KIMCHI_PROVIDER_ID}/`) && isKimchiProvider(provider))
		for (const id of CLASSIFIER_MODEL_IDS) {
			const model = others.find((other) => other.id === id)
			if (model) candidates.push(model)
		}
	}
	return { candidates, missingRefs }
}
