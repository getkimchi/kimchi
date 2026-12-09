import { describe, expect, it } from "vitest"
import type { RemoteLookupFactsPayload, RemoteLookupFactsResponse, RemoteScoredFact } from "./protocol.js"
import { remoteFactKey } from "./recall-composer.js"
import { createRemoteSearcher } from "./searcher.js"

function rig(response: RemoteScoredFact[] = []) {
	const calls: RemoteLookupFactsPayload[] = []
	return {
		calls,
		searcher: createRemoteSearcher({
			lookup: async (input): Promise<RemoteLookupFactsResponse> => {
				calls.push(input)
				return { facts: response }
			},
			projectId: "castai/kimchi",
			deliveredFactKeys: () => ["a".repeat(40)],
		}),
	}
}

describe("createRemoteSearcher", () => {
	it("uses INITIAL_DIGEST with ALL scope for the turn-1 digest", async () => {
		const { searcher, calls } = rig()
		await searcher.initialDigest("opening prompt", 5)
		expect(calls[0]).toMatchObject({
			prompt: "opening prompt",
			mode: "LOOKUP_MODE_INITIAL_DIGEST",
			retrievalScope: "RETRIEVAL_SCOPE_ALL",
			topK: 5,
			projectId: "castai/kimchi",
		})
	})

	it("uses TOOL_SEARCH for the pull tool without the progressive ledger", async () => {
		const { searcher, calls } = rig()
		await searcher.toolSearch("query")
		expect(calls[0]?.mode).toBe("LOOKUP_MODE_TOOL_SEARCH")
		expect(calls[0]?.deliveredFactKeys).toBeUndefined()
	})

	it("keeps the ledger off INITIAL_DIGEST too", async () => {
		const { searcher, calls } = rig()
		await searcher.initialDigest("query")
		expect(calls[0]?.deliveredFactKeys).toBeUndefined()
	})

	it("batches progressive facets into ONE call with the ledger", async () => {
		const { searcher, calls } = rig([{ fact: { factId: "f", text: "kept" }, score: 0.4 }])
		const facts = await searcher.progressiveRecall("primary", ["facet b", "facet c"])
		expect(calls).toHaveLength(1)
		expect(calls[0]).toMatchObject({
			mode: "LOOKUP_MODE_PROGRESSIVE_RECALL",
			retrievalScope: "RETRIEVAL_SCOPE_ALL",
			additionalPrompts: ["facet b", "facet c"],
			deliveredFactKeys: ["a".repeat(40)],
		})
		expect(facts.map((fact) => fact.fact.text)).toEqual(["kept"])
	})

	it("caps extra facets and topK to the server bounds", async () => {
		const { searcher, calls } = rig()
		await searcher.progressiveRecall("p", ["a", "b", "c", "d"], 100)
		expect(calls[0]?.additionalPrompts).toEqual(["a", "b", "c"])
		expect(calls[0]?.topK).toBe(64)
		await searcher.initialDigest("p", 0)
		expect(calls[1]?.topK).toBe(1)
	})

	it("derives accepted keys from raw text, deduped", async () => {
		const { searcher } = rig()
		const facts: RemoteScoredFact[] = [
			{ fact: { factId: "a", text: "Same" }, score: 1 },
			{ fact: { factId: "b", text: " same " }, score: 1 },
			{ fact: { factId: "c", text: "different" }, score: 1 },
		]
		expect(searcher.acceptedKeys(facts)).toEqual([
			remoteFactKey({ fact: { factId: "a", text: "Same" }, score: 1 }),
			remoteFactKey({ fact: { factId: "c", text: "different" }, score: 1 }),
		])
	})
})
