import { describe, expect, it } from "vitest"
import { createContext } from "./context.js"
import { FakeRemoteMemoryGateway } from "./remote-memory-gateway.js"

const SHA = "c".repeat(64)

function ingestInput(overrides: Partial<Parameters<FakeRemoteMemoryGateway["ingestSession"]>[0]> = {}) {
	return {
		ingestionId: "ing-1",
		sessionId: "sess-1",
		turns: [{ role: "user", text: "hello" }],
		contentSha256: SHA,
		...overrides,
	}
}

describe("FakeRemoteMemoryGateway", () => {
	it("records accepted ingests and starts them in the accepted state", async () => {
		const gateway = new FakeRemoteMemoryGateway()
		await gateway.ingestSession(ingestInput())
		expect(gateway.ingestRecords).toHaveLength(1)
		await expect(gateway.getIngestionStatus("ing-1")).resolves.toMatchObject({
			state: "INGESTION_ACCEPTED",
			windowsTotal: 0,
			windowsCommitted: 0,
		})
	})

	it("replays an identical ingestion idempotently and rejects a changed body", async () => {
		const gateway = new FakeRemoteMemoryGateway()
		await gateway.ingestSession(ingestInput())
		await expect(gateway.ingestSession(ingestInput())).resolves.toBeUndefined()
		await expect(gateway.ingestSession(ingestInput({ contentSha256: "d".repeat(64) }))).rejects.toMatchObject({
			kind: "conflict",
		})
	})

	it("keeps scopes and calls isolated between instances", async () => {
		const one = new FakeRemoteMemoryGateway({ organizationId: "org-a" })
		const two = new FakeRemoteMemoryGateway({ organizationId: "org-b" })
		await one.ingestSession(ingestInput({ projectId: "castai/kimchi" }))
		expect(two.ingestRecords).toHaveLength(0)
		expect(one.ingestRecords[0]).toMatchObject({ organizationId: "org-a", projectId: "castai/kimchi" })
	})

	it("exposes lookup facts without sharing the array", async () => {
		const gateway = new FakeRemoteMemoryGateway()
		gateway.setLookupFacts([{ fact: { factId: "f-1", text: "remembered" }, score: 0.7 }])
		const first = await gateway.lookupFactsForPrompt({
			prompt: "q",
			topK: 8,
			mode: "LOOKUP_MODE_INITIAL_DIGEST",
			retrievalScope: "RETRIEVAL_SCOPE_ALL",
		})
		expect(first.facts[0]?.fact.text).toBe("remembered")
		const fact = first.facts[0]
		if (!fact) throw new Error("expected a returned fact")
		fact.fact.text = "mutated"
		const second = await gateway.lookupFactsForPrompt({
			prompt: "q",
			topK: 8,
			mode: "LOOKUP_MODE_INITIAL_DIGEST",
			retrievalScope: "RETRIEVAL_SCOPE_ALL",
		})
		expect(second.facts[0]?.fact.text).toBe("remembered")
	})

	it("schedules failures in order and then succeeds", async () => {
		const gateway = new FakeRemoteMemoryGateway({
			failures: { lookup: [new Error("boom"), undefined] },
		})
		const input = {
			prompt: "q",
			topK: 4,
			mode: "LOOKUP_MODE_TOOL_SEARCH" as const,
			retrievalScope: "RETRIEVAL_SCOPE_ALL" as const,
		}
		await expect(gateway.lookupFactsForPrompt(input)).rejects.toThrow("boom")
		await expect(gateway.lookupFactsForPrompt(input)).resolves.toEqual({ facts: [] })
	})

	it("simulates a restart without inventing prior ingestions", async () => {
		const gateway = new FakeRemoteMemoryGateway()
		await gateway.ingestSession(ingestInput())
		gateway.resetProcess()
		await expect(gateway.getIngestionStatus("ing-1")).rejects.toMatchObject({ kind: "not-found" })
	})

	it("is usable through the shared context helper without global state", () => {
		const ctx = createContext({ cwd: "/tmp/project" })
		expect(ctx.cwd).toBe("/tmp/project")
		expect(new FakeRemoteMemoryGateway().identityVersionSeen()).toBe(0)
	})
})
