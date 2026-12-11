// ACP integration: a client requesting the draft ACP v2 gets v2 from the
// same `kimchi --mode acp` binary that serves v1 (docs/acp-v2.md). The
// prompt response acknowledges insertion; completion arrives as state updates.

import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable"
import { afterEach, describe, expect, it } from "vitest"
import { type AcpV2Fixture, startAcpV2Fixture } from "./support/acp-fixture.js"
import { waitFor } from "./support/scenarios.js"

describe("ACP integration — protocol v2", () => {
	let fixture: AcpV2Fixture | undefined

	afterEach(async () => {
		await fixture?.stop()
		fixture = undefined
	})

	it("negotiates v2 and runs a prompt through insertion and state updates", async () => {
		fixture = await startAcpV2Fixture({
			artifactName: "protocol-v2-prompt",
			responses: [{ stream: ["Hello ", "from v2"] }],
		})
		const v2 = fixture
		expect(v2.initializeResponse.protocolVersion).toBe(2)
		expect(v2.initializeResponse.info.name).toBe("kimchi")

		const { sessionId } = await v2.conn.request(acp.methods.agent.session.new, { cwd: v2.workDir })
		const { messageId } = await v2.conn.request(acp.methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: "say hello" }],
		})
		expect(messageId).toMatch(/^km\.user\./)

		const updates = () => v2.sessionUpdates.filter((n) => n.sessionId === sessionId).map((n) => n.update)
		await waitFor(updates, (all) =>
			all.some((u) => u.sessionUpdate === "state_update" && u.state === "idle" && u.stopReason === "end_turn"),
		)
		const all = updates()
		expect(all.find((u) => u.sessionUpdate === "user_message")).toEqual({
			sessionUpdate: "user_message",
			messageId,
			content: [{ type: "text", text: "say hello" }],
		})
		const text = all
			.flatMap((u) => {
				if (u.sessionUpdate !== "agent_message_chunk") return []
				const block = (u as acp.ContentChunk).content
				return "text" in block && typeof block.text === "string" ? [block.text] : []
			})
			.join("")
		expect(text).toBe("Hello from v2")
		const states = all.flatMap((u) => (u.sessionUpdate === "state_update" ? [u.state] : []))
		expect(states[0]).toBe("running")
		expect(states.at(-1)).toBe("idle")
	})
})
