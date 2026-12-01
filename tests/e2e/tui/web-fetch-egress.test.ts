import { readFileSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const PAGE_TEXT = "Loopback page reached through web_fetch."

interface CountingServer {
	url: string
	requests: string[]
	readonly connections: number
	close(): Promise<void>
}

async function startCountingServer(options?: { host?: string; redirectTo?: string }): Promise<CountingServer> {
	const host = options?.host ?? "127.0.0.1"
	const requests: string[] = []
	let connections = 0
	const server: Server = createServer((request, response) => {
		requests.push(request.url ?? "/")
		if (options?.redirectTo !== undefined) {
			response.writeHead(302, { location: options.redirectTo })
			response.end()
			return
		}
		response.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
		response.end(PAGE_TEXT)
	})
	server.on("connection", () => {
		connections += 1
	})
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen)
		server.listen(0, host, () => resolveListen())
	})
	const { port } = server.address() as AddressInfo
	return {
		url: `http://${host}:${port}/`,
		requests,
		get connections() {
			return connections
		},
		close: () =>
			new Promise<void>((resolveClose) => {
				server.closeAllConnections()
				server.close(() => resolveClose())
			}),
	}
}

function requestContainsToolResult(body: unknown, toolCallId: string): boolean {
	if (!body || typeof body !== "object") return false
	const messages = (body as Record<string, unknown>).messages
	if (!Array.isArray(messages)) return false
	return messages.some(
		(message) =>
			Boolean(message && typeof message === "object") &&
			(message as Record<string, unknown>).role === "tool" &&
			(message as Record<string, unknown>).tool_call_id === toolCallId,
	)
}

test("web_fetch blocks a loopback address in the binary", async ({ terminal }) => {
	const server = await startCountingServer()
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "web-fetch-egress-blocked",
				responses: [
					{
						stream: ["Checking the loopback guard."],
						toolCalls: [
							{
								id: "call_loopback_blocked",
								function: {
									name: "web_fetch",
									arguments: JSON.stringify({ url: server.url, format: "text" }),
								},
							},
						],
					},
					{ stream: ["Loopback guard check complete."] },
				],
			},
			async (fixture, trace) => {
				terminal.submit("Check the loopback guard")
				await waitForText(terminal, "Loopback guard check complete.", { timeoutMs: STREAM_TIMEOUT_MS })

				const continuation = fixture.fake.requests.find((request) =>
					requestContainsToolResult(request.body, "call_loopback_blocked"),
				)
				expect(continuation).toBeDefined()
				const body = JSON.stringify(continuation?.body)
				expect(body).toContain("Blocked: 127.0.0.1 (loopback).")
				expect(body).toContain("kimchi config set webFetch.allowPrivateNetworks true")
				expect(server.connections).toBe(0)
				trace.step("loopback fetch blocked before any connection")
			},
		)
	} finally {
		await server.close()
	}
})

// The URL pre-check never sees redirect hops, so only the dialer can block this one.
test("web_fetch blocks a redirect to 0.0.0.0 even after the global opt-in", async ({ terminal }) => {
	const target = await startCountingServer({ host: "0.0.0.0" })
	const redirector = await startCountingServer({ redirectTo: target.url })
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "web-fetch-egress-redirect-blocked",
				responses: [
					{
						stream: ["Checking the redirect guard."],
						toolCalls: [
							{
								id: "call_redirect_blocked",
								function: {
									name: "web_fetch",
									arguments: JSON.stringify({ url: redirector.url, format: "text" }),
								},
							},
						],
					},
					{ stream: ["Redirect guard check complete."] },
				],
				seedHome: (homeDir) => {
					const configPath = join(homeDir, ".config", "kimchi", "config.json")
					const config = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>
					config.webFetch = { allowPrivateNetworks: true }
					writeFileSync(configPath, JSON.stringify(config, null, "\t"), "utf-8")
				},
			},
			async (fixture, trace) => {
				terminal.submit("Check the redirect guard")
				await waitForText(terminal, "Redirect guard check complete.", { timeoutMs: STREAM_TIMEOUT_MS })

				const continuation = fixture.fake.requests.find((request) =>
					requestContainsToolResult(request.body, "call_redirect_blocked"),
				)
				expect(continuation).toBeDefined()
				const body = JSON.stringify(continuation?.body)
				expect(body).toContain("0.0.0.0 (unspecified address).")
				expect(body).toContain("web_fetch never reaches this address.")
				expect(body).not.toContain(PAGE_TEXT)
				expect(redirector.requests.length).toBeGreaterThanOrEqual(1)
				expect(target.connections).toBe(0)
				trace.step("redirect to 0.0.0.0 blocked by the dialer before any connection")
			},
		)
	} finally {
		await redirector.close()
		await target.close()
	}
})

test("web_fetch reaches a loopback address after the global opt-in", async ({ terminal }) => {
	const server = await startCountingServer()
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "web-fetch-egress-opt-in",
				responses: [
					{
						stream: ["Checking the loopback opt-in."],
						toolCalls: [
							{
								id: "call_loopback_allowed",
								function: {
									name: "web_fetch",
									arguments: JSON.stringify({ url: server.url, format: "text" }),
								},
							},
						],
					},
					{ stream: ["Loopback opt-in check complete."] },
				],
				seedHome: (homeDir) => {
					const configPath = join(homeDir, ".config", "kimchi", "config.json")
					const config = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>
					config.webFetch = { allowPrivateNetworks: true }
					writeFileSync(configPath, JSON.stringify(config, null, "\t"), "utf-8")
				},
			},
			async (fixture, trace) => {
				terminal.submit("Check the loopback opt-in")
				await waitForText(terminal, "Loopback opt-in check complete.", { timeoutMs: STREAM_TIMEOUT_MS })

				const continuation = fixture.fake.requests.find((request) =>
					requestContainsToolResult(request.body, "call_loopback_allowed"),
				)
				expect(continuation).toBeDefined()
				expect(JSON.stringify(continuation?.body)).toContain(PAGE_TEXT)
				expect(server.requests.length).toBeGreaterThanOrEqual(1)
				trace.step("global opt-in allowed the loopback fetch")
			},
		)
	} finally {
		await server.close()
	}
})
