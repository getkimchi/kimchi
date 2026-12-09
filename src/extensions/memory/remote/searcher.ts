/**
 * Mode-aware adapter over LookupFactsForPrompt.
 *
 * Each call carries the caller's mode, retrieval scope, and (for progressive
 * recall) the immutable accepted-delivery ledger. The delivered keys are SHA-1
 * values of raw fact text — the same `factKey` Local uses — so the server can
 * suppress re-delivery without a second client-side dedupe pass.
 */
import { MEMORY_REMOTE_MAX_ADDITIONAL_PROMPTS, MEMORY_REMOTE_MAX_TOP_K, MEMORY_REMOTE_MIN_TOP_K } from "../config.js"
import type {
	RemoteLookupFactsPayload,
	RemoteLookupFactsResponse,
	RemoteRetrievalScope,
	RemoteScoredFact,
} from "./protocol.js"
import { remoteFactKey } from "./recall-composer.js"

export interface RemoteRecallDeps {
	lookup: (input: RemoteLookupFactsPayload) => Promise<RemoteLookupFactsResponse>
	/** Omitted for personal recall. */
	projectId?: string
	/** Accepted-delivery ledger; read at request time. */
	deliveredFactKeys?: () => readonly string[]
}

export interface RemoteSearcher {
	initialDigest(prompt: string, topK?: number): Promise<RemoteScoredFact[]>
	toolSearch(prompt: string, topK?: number): Promise<RemoteScoredFact[]>
	progressiveRecall(prompt: string, additionalPrompts: readonly string[], topK?: number): Promise<RemoteScoredFact[]>
	/** Keys newly delivered by a response, in order, deduped. */
	acceptedKeys(facts: readonly RemoteScoredFact[]): string[]
}

function clampTopK(topK: number | undefined, fallback: number): number {
	const value = topK ?? fallback
	return Math.max(MEMORY_REMOTE_MIN_TOP_K, Math.min(MEMORY_REMOTE_MAX_TOP_K, Math.trunc(value)))
}

export function createRemoteSearcher(deps: RemoteRecallDeps): RemoteSearcher {
	const run = async (
		prompt: string,
		mode: RemoteLookupFactsPayload["mode"],
		scope: RemoteRetrievalScope,
		topK: number | undefined,
		additionalPrompts?: readonly string[],
	): Promise<RemoteScoredFact[]> => {
		// delivered_fact_keys is progressive-only; sending it on digest/tool
		// searches is rejected by the service as an invalid request.
		const ledger = mode === "LOOKUP_MODE_PROGRESSIVE_RECALL" ? (deps.deliveredFactKeys?.() ?? []) : []
		const response = await deps.lookup({
			prompt,
			...(deps.projectId === undefined ? {} : { projectId: deps.projectId }),
			topK: clampTopK(topK, 8),
			mode,
			retrievalScope: scope,
			...(additionalPrompts === undefined || additionalPrompts.length === 0
				? {}
				: { additionalPrompts: additionalPrompts.slice(0, MEMORY_REMOTE_MAX_ADDITIONAL_PROMPTS) }),
			...(ledger.length === 0 ? {} : { deliveredFactKeys: [...ledger] }),
		})
		return response.facts
	}

	return {
		initialDigest: (prompt, topK) => run(prompt, "LOOKUP_MODE_INITIAL_DIGEST", "RETRIEVAL_SCOPE_ALL", topK),
		toolSearch: (prompt, topK) => run(prompt, "LOOKUP_MODE_TOOL_SEARCH", "RETRIEVAL_SCOPE_ALL", topK),
		progressiveRecall: (prompt, additionalPrompts, topK) =>
			run(prompt, "LOOKUP_MODE_PROGRESSIVE_RECALL", "RETRIEVAL_SCOPE_ALL", topK, additionalPrompts),
		acceptedKeys: (facts) => [...new Set(facts.map(remoteFactKey))],
	}
}
