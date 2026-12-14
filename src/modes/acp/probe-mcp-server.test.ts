import type { AgentContext, SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { AgentSession } from "@earendil-works/pi-coding-agent"
import type { ServerEntry } from "pi-mcp-adapter/types"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { McpProbe, ProbeResult } from "../../extensions/mcp/probe.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { AVAILABLE_EXT_METHODS } from "./capabilities.js"
import { type AcpSessionFactory, KimchiAcpAgent } from "./server.js"

class FakeAgentSession {
	readonly sessionId = "probe-test-session"
	readonly model = { provider: "test", id: "test-model" }
	readonly modelRegistry = { getAvailable: () => [{ provider: "test", id: "test-model", name: "Test" }] }
	readonly sessionManager = {
		getBranch: () => [],
		getSessionDir: () => "/tmp",
		getCwd: () => "/tmp",
		getEntries: () => [],
		appendCustomEntry: () => "entry-id",
	}
	readonly extensionRunner = { emit: async () => {} }
	subscribe = () => () => {}
	async bindExtensions(): Promise<void> {}
	async prompt(): Promise<void> {}
	async abort(): Promise<void> {}
	dispose(): void {}
}

function createConnection(): AgentContext {
	return { notify: async (_method: string, _params: SessionNotification) => {} } as unknown as AgentContext
}

function createProbe(result: ProbeResult): McpProbe {
	return { probeTools: vi.fn().mockResolvedValue(result) }
}

function createAgent(mcpProbe?: McpProbe): KimchiAcpAgent {
	const sessionFactory: AcpSessionFactory = async () => new FakeAgentSession() as unknown as AgentSession
	return new KimchiAcpAgent(createConnection(), {
		extensionFactories: [],
		agentDir: "/tmp/fake-agent-dir",
		sessionFactory,
		mcpProbe,
	})
}

describe("KimchiAcpAgent MCP probe extension method", () => {
	afterEach(resetOrgPolicyForTests)

	it("authorizes each queued probe under the current policy on the same connection", async () => {
		const setEnabled = (enabled: boolean) =>
			setOrgPolicyForTests({ resources: { "plugins.mcp-apps": enabled ? "FORCE_ON" : "FORCE_OFF" } })
		await setEnabled(false)
		const result: ProbeResult = { tools: [], needsAuth: false, error: null }
		const probe = createProbe(result)
		const agent = createAgent(probe)
		const request = () =>
			agent.extMethod(AVAILABLE_EXT_METHODS.probe_mcp_server, { server: { url: "https://example.test/mcp" } })

		await expect(request()).rejects.toThrow(/MCP probe is not available/)
		expect(probe.probeTools).not.toHaveBeenCalled()
		await setEnabled(true)
		let finishFirst!: (result: ProbeResult) => void
		vi.mocked(probe.probeTools).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishFirst = resolve
				}),
		)
		const first = request()
		await vi.waitFor(() => expect(probe.probeTools).toHaveBeenCalledOnce())
		const blocked = expect(request()).rejects.toThrow(/MCP probe is not available/)
		try {
			await setEnabled(false)
		} finally {
			finishFirst(result)
		}
		await expect(first).resolves.toEqual(result)
		await blocked
		expect(probe.probeTools).toHaveBeenCalledOnce()
	})

	it("routes probe requests through the configured upstream probe", async () => {
		const server: ServerEntry = { command: "node", args: ["server.js"] }
		const probeResult: ProbeResult = {
			tools: [{ name: "tool_a", description: "Does A" }],
			needsAuth: false,
			error: null,
		}
		const probe = createProbe(probeResult)
		const agent = createAgent(probe)

		expect(await agent.extMethod(AVAILABLE_EXT_METHODS.probe_mcp_server, { server, serverName: "fixture" })).toEqual(
			probeResult,
		)
		expect(probe.probeTools).toHaveBeenCalledWith("fixture", server, { authenticate: true })
	})

	it("passes skipAuth through to the probe", async () => {
		const server: ServerEntry = { url: "https://example.test/mcp" }
		const probe = createProbe({ tools: [], needsAuth: true, error: null })
		const agent = createAgent(probe)

		await agent.extMethod(AVAILABLE_EXT_METHODS.probe_mcp_server, { server, skipAuth: true })
		expect(probe.probeTools).toHaveBeenCalledWith("probe", server, { authenticate: false })
	})

	it("does not advertise or execute probing without the dependency", async () => {
		const agent = createAgent()
		await expect(
			agent.extMethod(AVAILABLE_EXT_METHODS.probe_mcp_server, { server: { command: "node" } }),
		).rejects.toMatchObject({ code: -32602 })
	})

	it("rejects unknown extension methods", async () => {
		await expect(
			createAgent(createProbe({ tools: [], needsAuth: false, error: null })).extMethod("unknown", {}),
		).rejects.toMatchObject({
			code: -32601,
		})
	})
})
