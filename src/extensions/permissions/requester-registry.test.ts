import { describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import {
	type RequesterHooks,
	registerRequesterHooks,
	routeApproval,
	routeQuestionnaire,
	takeQuestionnaireRoute,
} from "./requester-registry.js"

function makeHooks(label: string): RequesterHooks {
	return {
		routeQuestionnaire: vi.fn(() => ({ forAnotherSession: true, held: { reason: label, to: label } })),
		takeQuestionnaireRoute: vi.fn(() => ({ forAnotherSession: true, held: { reason: label, to: label } })),
		routeApproval: vi.fn(() => Promise.resolve({ kind: "allow" as const })),
	}
}

describe("requester-registry", () => {
	it("preserves a still-live predecessor when its same-session successor unregisters", async () => {
		const sessionId = "requester-stack-successor-first"
		const ctx = createContext({ sessionManager: { getSessionId: () => sessionId } })
		const first = makeHooks("first")
		const second = makeHooks("second")

		const releaseFirst = registerRequesterHooks(sessionId, first)
		const releaseSecond = registerRequesterHooks(sessionId, second)
		expect(routeQuestionnaire(ctx, "call-1")?.held?.to).toBe("second")
		expect(takeQuestionnaireRoute(ctx, "call-1")?.held?.to).toBe("second")

		releaseSecond()
		// Releasing again must not remove the predecessor.
		releaseSecond()
		expect(routeQuestionnaire(ctx, "call-2")?.held?.to).toBe("first")
		expect(
			await routeApproval(ctx, { toolName: "bash", input: {}, needsPerson: false }, new AbortController().signal),
		).toEqual({
			kind: "allow",
		})
		expect(first.routeApproval).toHaveBeenCalledTimes(1)

		releaseFirst()
		expect(routeQuestionnaire(ctx, "call-3")).toBeUndefined()
		expect(
			routeApproval(ctx, { toolName: "bash", input: {}, needsPerson: false }, new AbortController().signal),
		).toBeUndefined()
	})

	it("keeps a live successor routable when an older registration unregisters first", () => {
		const sessionId = "requester-stack-predecessor-first"
		const ctx = createContext({ sessionManager: { getSessionId: () => sessionId } })
		const first = makeHooks("first")
		const second = makeHooks("second")

		const releaseFirst = registerRequesterHooks(sessionId, first)
		const releaseSecond = registerRequesterHooks(sessionId, second)

		releaseFirst()
		expect(routeQuestionnaire(ctx, "call-1")?.held?.to).toBe("second")

		releaseSecond()
		expect(routeQuestionnaire(ctx, "call-2")).toBeUndefined()
	})
})
