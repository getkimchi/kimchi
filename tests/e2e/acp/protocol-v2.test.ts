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

	it("forks a persisted session", async () => {
		fixture = await startAcpV2Fixture({
			artifactName: "protocol-v2-fork",
			responses: [{ stream: ["to be forked"] }],
		})
		const v2 = fixture
		expect(v2.initializeResponse.capabilities?.session?.fork).toEqual({})
		const { sessionId } = await v2.conn.request(acp.methods.agent.session.new, { cwd: v2.workDir })
		await v2.conn.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "hi" }] })
		await waitFor(
			() => v2.sessionUpdates.filter((n) => n.sessionId === sessionId).map((n) => n.update),
			(all) => all.some((u) => u.sessionUpdate === "state_update" && u.state === "idle"),
		)

		const forked = await v2.conn.request(acp.methods.agent.session.fork, { sessionId, cwd: v2.workDir })

		expect(forked.sessionId).toBeTruthy()
		expect(forked.sessionId).not.toBe(sessionId)
	})

	it("exposes a delegated subagent as a child session without any client capability", async () => {
		const parentRequest = "Delegate the investigation."
		const childTask = "Report that the child finished."
		const childFinal = "Child finished."
		fixture = await startAcpV2Fixture({
			artifactName: "protocol-v2-subagent",
			responses: [
				{
					match: (request) => JSON.stringify(request.body ?? {}).includes(parentRequest),
					stream: ["Delegating."],
					toolCalls: [
						{
							id: "v2-parent-agent",
							function: {
								name: "Agent",
								arguments: JSON.stringify({
									prompt: childTask,
									description: "Child investigation",
									subagent_type: "general-purpose",
								}),
							},
						},
					],
				},
				{
					forSubagent: true,
					match: (request) => JSON.stringify(request.body ?? {}).includes(childTask),
					stream: [childFinal],
				},
				{
					match: (request) => JSON.stringify(request.body ?? {}).includes(childFinal),
					stream: ["Parent done."],
				},
			],
		})
		const v2 = fixture
		const { sessionId } = await v2.conn.request(acp.methods.agent.session.new, { cwd: v2.workDir })
		await v2.conn.request(acp.methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: parentRequest }],
		})

		const announcement = await waitFor(
			() => v2.sessionUpdates,
			(all) => all.some((n) => n.update.sessionUpdate === "subagent_update"),
		).then(() => v2.sessionUpdates.find((n) => n.update.sessionUpdate === "subagent_update"))
		if (announcement?.update.sessionUpdate !== "subagent_update") throw new Error("no subagent_update")
		const childId = announcement.update.sessionId
		expect(announcement.sessionId).toBe(sessionId)

		// The child reports its own foreground state, and ends idle.
		await waitFor(
			() => v2.sessionUpdates.filter((n) => n.sessionId === childId).map((n) => n.update),
			(all) => all.some((u) => u.sessionUpdate === "state_update" && u.state === "idle"),
		)
		// The announcement precedes every update that carries the child's id.
		const firstChildIndex = v2.sessionUpdates.findIndex((n) => n.sessionId === childId)
		expect(v2.sessionUpdates.findIndex((n) => n.update.sessionUpdate === "subagent_update")).toBeLessThan(
			firstChildIndex,
		)
		// The parent's message to the child is a session_message, not a user message.
		const childKinds = v2.sessionUpdates.filter((n) => n.sessionId === childId).map((n) => n.update.sessionUpdate)
		expect(childKinds).toContain("session_message")
		expect(childKinds).not.toContain("user_message")
		// A client cannot give a child new work.
		await expect(
			v2.conn.request(acp.methods.agent.session.prompt, {
				sessionId: childId,
				prompt: [{ type: "text", text: "more" }],
			}),
		).rejects.toMatchObject({ code: -32602 })
	})
})
