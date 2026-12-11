import { afterEach, describe, expect, it } from "vitest"
import { directMcpCall, modelReply, semanticResourceToolName, toolResultText } from "../tui/support/mcp-model-script.js"
import { type AcpMcpFixture, startAcpMcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

describe("ACP integration — same-named MCP resources", () => {
	let fixture: AcpMcpFixture | undefined

	afterEach(async () => {
		await fixture?.stop()
		fixture = undefined
	})

	it("advertises semantic aliases and routes them to distinct resources", async () => {
		const resources = [
			{ name: "PHP", uri: "posthog://skills/error-tracking/php", description: "PostHog error tracking for PHP" },
			{ name: "PHP", uri: "posthog://skills/integration/php", description: "PostHog integration for PHP" },
		]
		const aliases = ["error_tracking", "integration"].map((category) =>
			semanticResourceToolName(
				"read_php",
				"gateway",
				`posthog://skills/${category.replaceAll("_", "-")}/php`,
				category,
			),
		)
		const calls = aliases.map((alias) => directMcpCall(alias.replace("gateway_", ""), {}, { serverName: "gateway" }))
		fixture = await startAcpMcpFixture({
			artifactName: "acp-mcp-resource-aliases",
			mcp: {
				transport: "http",
				serverName: "gateway",
				directTools: true,
				lifecycle: "eager",
				exposeResources: true,
				behavior: {
					catalogResources: resources,
					resources: resources.map((resource, index) => ({
						uri: resource.uri,
						response: { contents: [{ uri: resource.uri, mimeType: "text/plain", text: `acp-php-guide-${index}` }] },
					})),
				},
			},
			responses: [...calls.map((call) => call.response), modelReply("ACP read both distinct PHP guides.")],
		})

		const sessionId = await newSession(fixture, fixture.workDir)
		const result = await prompt(fixture, sessionId, "Read the PHP error-tracking and integration guides")
		expect(result.stopReason).toBe("end_turn")

		for (const [index, resource] of resources.entries()) {
			await fixture.mcp.waitForEvent("resource_read", { where: { uri: resource.uri } })
			expect(toolResultText(fixture.fake.requests, calls[index])).toContain(`acp-php-guide-${index}`)
		}
		const toolCalls = fixture.client.sessionUpdates.filter(
			(update) => update.sessionId === sessionId && update.update.sessionUpdate === "tool_call",
		)
		expect(toolCalls).toHaveLength(2)
		for (const [index, update] of toolCalls.entries()) {
			if (update.update.sessionUpdate !== "tool_call") throw new Error("Expected a tool_call update")
			expect(update.update).toMatchObject({ title: calls[index].modelToolName, rawInput: {} })
			expect(update.update.toolCallId).toContain(calls[index].modelToolName)
		}
		const advertisedTools = JSON.stringify(fixture.fake.requests.map((request) => request.body))
		expect(advertisedTools).toContain("gateway_read_php_error_tracking")
		expect(advertisedTools).toContain("PostHog error tracking for PHP")
		expect(advertisedTools).toContain("gateway_read_php_integration")
		expect(advertisedTools).toContain("PostHog integration for PHP")
	})
})
