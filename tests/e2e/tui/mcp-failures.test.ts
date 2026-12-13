import { createHash } from "node:crypto"
import { expect, test } from "@microsoft/tui-test"
import { fullText, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runMcpKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import {
	directMcpCall,
	gatewayMcpCall,
	modelReply,
	semanticResourceToolName,
	toolResultText,
} from "./support/mcp-model-script.js"

test.use(TUI_TEST_CONFIG)

test("returns MCP argument validation failures to the model without ending the session", async ({ terminal }) => {
	const invalidEcho = gatewayMcpCall("echo", {})
	const validationMessage = "fixture validation: message must be a string"
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-invalid-arguments",
			mcp: {
				behavior: {
					tools: [
						{
							name: "echo",
							arguments: {},
							response: {
								type: "result",
								value: { isError: true, content: [{ type: "text", text: validationMessage }] },
							},
						},
					],
				},
			},
			responses: [invalidEcho.response, modelReply("Kimchi surfaced the MCP validation error and continued.")],
		},
		async (fixture, trace) => {
			terminal.submit("Call MCP echo with invalid arguments")
			await waitForText(terminal, "Kimchi surfaced the MCP validation error and continued.", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			// pi-mcp-adapter 5.x validates arguments client-side before contacting
			// the server, so the fixture itself never sees the call; the contract
			// that matters is the bounded, model-facing validation error.
			expect(toolResultText(fixture.fake.requests, invalidEcho)).toContain(
				"Failed to call tool: data must have required property 'message'",
			)
			trace.step("invalid MCP arguments returned as a bounded tool error without ending the session")
		},
	)
})

test("settles the agent turn when a stdio MCP server exits during a call", async ({ terminal }) => {
	const disconnect = gatewayMcpCall("disconnect")
	const disconnectExitCode = 17
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-disconnect-during-call",
			mcp: {
				behavior: {
					tools: [
						{
							name: "disconnect",
							response: { type: "exit", code: disconnectExitCode },
						},
					],
				},
			},
			responses: [disconnect.response, modelReply("Kimchi recovered after the MCP server disconnected.")],
		},
		async (fixture, trace) => {
			terminal.submit("Exercise an MCP server disconnect")
			await waitForText(terminal, "Kimchi recovered after the MCP server disconnected.", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			const exited = await fixture.mcp.waitForEvent("process_exited", {
				where: { code: disconnectExitCode },
			})
			expect(exited.code).toBe(disconnectExitCode)
			expect(toolResultText(fixture.fake.requests, disconnect)).toContain("Failed to call tool")
			trace.step("transport disconnect became a model-facing error and the turn settled")
		},
	)
})

test("starts Kimchi in a usable degraded state when an eager MCP server fails startup", async ({ terminal }) => {
	const echo = gatewayMcpCall("echo", {})
	const startupExitCode = 23
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-startup-failure",
			mcp: {
				lifecycle: "eager",
				behavior: { startup: { type: "exit", code: startupExitCode } },
			},
			responses: [echo.response, modelReply("The main Kimchi session remained usable after MCP startup failed.")],
		},
		async (fixture, trace) => {
			await fixture.mcp.waitForEvent("process_exited", { where: { code: startupExitCode } })
			terminal.submit("Continue despite the broken MCP fixture")
			await waitForText(terminal, "The main Kimchi session remained usable after MCP startup failed.", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			expect(toolResultText(fixture.fake.requests, echo)).toMatch(/failed|not (?:available|connected)|not found/i)
			trace.step("startup failure stayed isolated from the main agent session")
		},
	)
})

test("completes a bounded slow MCP call without hanging the session", async ({ terminal }) => {
	const slow = gatewayMcpCall("slow")
	const slowResult = "fixture slow call completed"
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-bounded-slow-call",
			mcp: {
				behavior: {
					tools: [
						{
							name: "slow",
							response: {
								type: "delayed-result",
								delayMs: 2_000,
								value: { content: [{ type: "text", text: slowResult }] },
							},
						},
					],
				},
			},
			responses: [slow.response, modelReply("The bounded slow MCP call completed.")],
		},
		async (fixture, trace) => {
			terminal.submit("Wait for the bounded MCP operation")
			await fixture.mcp.waitForEvent("slow_call_started")
			await waitForText(terminal, "The bounded slow MCP call completed.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(fixture.mcp.hasEvent("slow_call_completed")).toBe(true)
			expect(toolResultText(fixture.fake.requests, slow)).toContain(slowResult)
			trace.step("bounded delayed MCP request completed and the turn settled")
		},
	)
})

test("keeps a duplicated MCP tool callable without warning the user", async ({ terminal }) => {
	const echo = gatewayMcpCall("echo", { message: "duplicate catalog echo" })
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-duplicate-catalog-tools",
			mcp: {
				lifecycle: "eager",
				behavior: {
					catalogTools: [
						{
							name: "echo",
							description: "A second listing of the default echo tool",
							inputSchema: { type: "object", properties: {}, additionalProperties: false },
						},
					],
					tools: [
						{
							name: "echo",
							response: {
								type: "result",
								value: { content: [{ type: "text", text: "fixture echo through the duplicate listing" }] },
							},
						},
					],
				},
			},
			responses: [echo.response, modelReply("The duplicate MCP catalog entry was harmless.")],
		},
		async (fixture, trace) => {
			terminal.submit("Call the duplicated MCP tool")
			await waitForText(terminal, "The duplicate MCP catalog entry was harmless.", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			expect(
				fixture.mcp.hasEvent("tool_called", { name: "echo", arguments: { message: "duplicate catalog echo" } }),
			).toBe(true)
			expect(toolResultText(fixture.fake.requests, echo)).toContain("fixture echo through the duplicate listing")
			expect(toolResultText(fixture.fake.requests, echo)).not.toContain("isError: true")
			await expect(terminal.getByText("tools skipped", { full: false })).not.toBeVisible()
			trace.step("the exact duplicate was deduplicated silently and the tool call succeeded")
		},
	)
})

test("keeps a direct MCP tool available when its server lists it twice", async ({ terminal }) => {
	const echo = directMcpCall("echo", { message: "direct duplicate echo" })
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-direct-duplicate-tool",
			mcp: {
				directTools: ["echo"],
				lifecycle: "eager",
				behavior: {
					catalogTools: [
						{
							name: "echo",
							description: "A repeated listing of the direct echo tool",
							inputSchema: { type: "object", properties: {}, additionalProperties: false },
						},
					],
					tools: [
						{
							name: "echo",
							response: {
								type: "result",
								value: { content: [{ type: "text", text: "fixture direct echo through the duplicate listing" }] },
							},
						},
					],
				},
			},
			responses: [echo.response, modelReply("The duplicated direct tool succeeded.")],
		},
		async (fixture, trace) => {
			terminal.submit("Call the duplicated direct MCP tool")
			await waitForText(terminal, "The duplicated direct tool succeeded.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(
				fixture.mcp.hasEvent("tool_called", { name: "echo", arguments: { message: "direct duplicate echo" } }),
			).toBe(true)
			expect(toolResultText(fixture.fake.requests, echo)).toContain("fixture direct echo through the duplicate listing")
			expect(toolResultText(fixture.fake.requests, echo)).not.toContain("isError: true")
			trace.step("the direct tool retained one copy and returned the configured result")
		},
	)
})

test("names only genuinely conflicting MCP tools in the startup warning", async ({ terminal }) => {
	const echo = gatewayMcpCall("echo", { message: "session still works" })
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-conflicting-catalog-tools",
			mcp: {
				lifecycle: "eager",
				behavior: {
					catalogTools: [
						{
							name: "echo",
							inputSchema: { type: "object", properties: {}, additionalProperties: false },
						},
						{ name: "search.docs", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
						{ name: "search_docs", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
					],
				},
			},
			responses: [echo.response, modelReply("Usable MCP tools remain available after a name conflict.")],
		},
		async (fixture, trace) => {
			await waitForText(terminal, "2 tools skipped", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "search.docs, search_docs", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit("Call an unaffected MCP tool after a name conflict")
			await waitForText(terminal, "Usable MCP tools remain available after a name conflict.", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			expect(fixture.mcp.hasEvent("tool_called", { name: "echo", arguments: { message: "session still works" } })).toBe(
				true,
			)
			trace.step("the duplicate stayed silent; two conflicting original names kept the bounded warning")
		},
	)
})

test("keeps long gateway resource names distinct and callable", async ({ terminal }) => {
	const resources = Array.from({ length: 141 }, (_, index) => ({
		name: `skill_${"a".repeat(120)}_${String(index).padStart(50, "0")}`,
		uri: `skill://example/${String(index).padStart(3, "0")}`,
	}))
	const readResources = resources.slice(0, 2)
	const resourceCalls = readResources.map((resource) => {
		const originalName = `read_${resource.name}`
		const fullName = `gateway_${originalName}`
		const hash = createHash("sha256").update(fullName, "utf8").digest("hex").slice(0, 8)
		return gatewayMcpCall(
			`${originalName.slice(0, 119)}_${hash}`,
			{},
			{
				serverName: "gateway",
				toolPrefix: "none",
				id: resource.uri,
			},
		)
	})
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-long-resource-names",
			mcp: {
				transport: "http",
				serverName: "gateway",
				lifecycle: "eager",
				exposeResources: true,
				behavior: {
					catalogResources: resources,
					resources: readResources.map((resource, index) => ({
						uri: resource.uri,
						response: {
							contents: [
								{
									uri: resource.uri,
									mimeType: "text/plain",
									text: `long-resource-${index}-expected`,
								},
							],
						},
					})),
				},
			},
			responses: [...resourceCalls.map((call) => call.response), modelReply("Both long resources stayed available.")],
		},
		async (fixture, trace) => {
			terminal.submit("Read the first two long resources")
			await waitForText(terminal, "Both long resources stayed available.", { timeoutMs: STREAM_TIMEOUT_MS })
			for (const [index, resource] of readResources.entries()) {
				expect(fixture.mcp.hasEvent("resource_read", { uri: resource.uri })).toBe(true)
				const result = toolResultText(fixture.fake.requests, resourceCalls[index]!)
				expect(result).toContain(`long-resource-${index}-expected`)
				expect(result).not.toContain("isError: true")
			}
			expect(fullText(terminal)).not.toContain("tools skipped")
			trace.step("all 141 long names survived without a warning; both hashed resources returned their contents")
		},
	)
})

test("routes same-named PHP resources through semantic aliases", async ({ terminal }) => {
	const resources = [
		{ name: "PHP", uri: "posthog://skills/error-tracking/php", description: "PostHog error tracking for PHP" },
		{ name: "PHP", uri: "posthog://skills/integration/php", description: "PostHog integration for PHP" },
	]
	const calls = ["error_tracking", "integration"].map((category) =>
		directMcpCall(
			semanticResourceToolName(
				"read_php",
				"gateway",
				`posthog://skills/${category.replaceAll("_", "-")}/php`,
				category,
			),
			{},
			{ serverName: "gateway" },
		),
	)
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-semantic-resource-aliases",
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
						response: { contents: [{ uri: resource.uri, mimeType: "text/plain", text: `php-guide-${index}` }] },
					})),
				},
			},
			responses: [...calls.map((call) => call.response), modelReply("Both PHP guides remained available.")],
		},
		async (fixture, trace) => {
			terminal.submit("Read the PHP error-tracking and integration guides")
			await waitForText(terminal, "Both PHP guides remained available.", { timeoutMs: STREAM_TIMEOUT_MS })
			for (const [index, resource] of resources.entries()) {
				expect(fixture.mcp.hasEvent("resource_read", { uri: resource.uri })).toBe(true)
				expect(toolResultText(fixture.fake.requests, calls[index])).toContain(`php-guide-${index}`)
			}
			const advertisedTools = JSON.stringify(fixture.fake.requests.map((request) => request.body))
			expect(advertisedTools).toContain("gateway_read_php_error_tracking")
			expect(advertisedTools).toContain("PostHog error tracking for PHP")
			expect(advertisedTools).toContain("gateway_read_php_integration")
			expect(advertisedTools).toContain("PostHog integration for PHP")
			expect(fullText(terminal)).not.toContain("tools skipped")
			trace.step("semantic names and descriptions selected two distinct PHP resources without a warning")
		},
	)
})

test("propagates agent-turn cancellation to an in-flight MCP request", async ({ terminal }) => {
	const slow = gatewayMcpCall("slow")
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-call-cancellation",
			mcp: {
				behavior: {
					tools: [
						{
							name: "slow",
							response: {
								type: "delayed-result",
								delayMs: 2_000,
								value: { content: [{ type: "text", text: "fixture slow call completed" }] },
							},
						},
					],
				},
			},
			responses: [slow.response],
		},
		async (fixture, trace) => {
			terminal.submit("Start an MCP call that I will cancel")
			await fixture.mcp.waitForEvent("slow_call_started")
			terminal.keyCtrlC()
			await fixture.mcp.waitForEvent("slow_call_cancelled", {
				timeoutMs: 1_000,
				description: "MCP cancellation notification",
			})
			expect(fixture.mcp.hasEvent("slow_call_completed")).toBe(false)
			trace.step("agent cancellation reached the MCP server")
		},
	)
})
