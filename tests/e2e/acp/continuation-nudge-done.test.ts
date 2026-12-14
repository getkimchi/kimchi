// ACP integration — empty-element continuation acknowledgement.
//
// A nudge answered with `<done></done>` must keep the marker off the raw
// agent_message_chunk stream and settle without another continuation
// request. Mirrors the TUI marker checks in tests/e2e/tui/quiet-work.test.ts.
// Parity coverage, not a red-before case: a pending response is blanked
// while it streams, so the turn settles quietly even without recognizing the
// marker. The recognition itself is pinned by the prompt-enrichment unit test
// "sentinel recognition alone of <done></done>".

import { afterEach, describe, expect, it } from "vitest"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { agentMessageTexts, chatCompletionBodies, sentNudges } from "./support/continuation-nudge.js"
import { newSession, prompt } from "./support/scenarios.js"

describe("ACP integration — empty done acknowledgement", () => {
	let fixture: AcpFixture | undefined

	afterEach(async () => {
		await fixture?.stop()
	})

	it("hides a nudge's empty done acknowledgement and settles without another nudge", async () => {
		const acpFixture = await startAcpFixture({
			artifactName: "acp-continuation-nudge-empty-done",
			responses: [
				{
					stream: ["Running the command."],
					toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "echo hi" }) } }],
				},
				{ stream: ["The command printed: hi."] },
				{ stream: ["I will delegate the implementation to a builder agent next."] },
				{ stream: ["<done>", "</done>"] },
			],
		})
		fixture = acpFixture
		const sessionId = await newSession(acpFixture, acpFixture.workDir)

		const toolCycle = await prompt(acpFixture, sessionId, "run echo hi")
		expect(toolCycle.stopReason, "tool-cycle prompt stop reason").toBe("end_turn")
		const drift = await prompt(acpFixture, sessionId, "continue with the implementation")
		expect(drift.stopReason, "drift prompt stop reason").toBe("end_turn")

		const streamed = agentMessageTexts(acpFixture, sessionId).join("")
		expect(streamed).toContain("delegate the implementation")
		expect(streamed).not.toContain("<done")
		expect(streamed).not.toContain("</done>")
		const bodies = chatCompletionBodies(acpFixture)
		expect(sentNudges(bodies)).toEqual({ continuation: true, second: false, emptyTurn: false })
		expect(bodies, "provider request count").toHaveLength(4)
	})

	const nonPendingExplanation = "Instead, I made a premature comparison."

	/** One tool-call answer with an explanation, then a bare `<done></done>`
	 *  while no nudge is pending. */
	async function runNonPendingEmptyDone(artifactName: string) {
		const acpFixture = await startAcpFixture({
			artifactName,
			responses: [
				{
					stream: [nonPendingExplanation],
					toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "echo hi" }) } }],
				},
				{ stream: ["<done></done>"] },
			],
		})
		fixture = acpFixture
		const sessionId = await newSession(acpFixture, acpFixture.workDir)
		const result = await prompt(acpFixture, sessionId, "run echo hi and explain the result")
		return { acpFixture, sessionId, result }
	}

	it("settles a non-pending empty done response without a nudge", async () => {
		const { acpFixture, sessionId, result } = await runNonPendingEmptyDone("acp-non-pending-empty-done")
		expect(result.stopReason, "non-pending prompt stop reason").toBe("end_turn")
		expect(agentMessageTexts(acpFixture, sessionId).join("")).toContain(nonPendingExplanation)
		const bodies = chatCompletionBodies(acpFixture)
		expect(sentNudges(bodies)).toEqual({ continuation: false, second: false, emptyTurn: false })
		expect(bodies, "provider request count").toHaveLength(2)
	})

	// Known ACP gap, also hit by a bare `<done>` on master: with no nudge
	// pending, raw text deltas reach the client as agent_message_chunk before
	// the message_end fallback can withhold the marker. The stored message is
	// still cleaned. Fixing it means holding back a trailing chunk that could
	// still become a bare marker, in src/modes/acp/live-message-projection.ts.
	// When that lands this test passes unexpectedly: drop `.fails`. Only the
	// marker checks live here, so the gap cannot mask other regressions.
	it.fails("hides a non-pending empty done marker from agent_message_chunk", async () => {
		const { acpFixture, sessionId } = await runNonPendingEmptyDone("acp-non-pending-empty-done-leak")
		const streamed = agentMessageTexts(acpFixture, sessionId).join("")
		expect(streamed).not.toContain("<done")
		expect(streamed).not.toContain("</done>")
	})
})
