import { readFileSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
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
			async (_fixture, trace) => {
				terminal.submit("Check the loopback guard")
				await waitForText(terminal, "Blocked: 127.0.0.1 (loopback).", { timeoutMs: STREAM_TIMEOUT_MS })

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
			async (_fixture, trace) => {
				terminal.submit("Check the redirect guard")
				await waitForText(terminal, "0.0.0.0 (unspecified address).", { timeoutMs: STREAM_TIMEOUT_MS })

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
					// Reserved for the request that carries the fetched page, so this text on screen
					// proves the tool result reached the model.
					{
						match: (request) => JSON.stringify(request.body).includes(PAGE_TEXT),
						stream: ["The fetched page text arrived."],
					},
					{ stream: ["The fetched page text is missing."] },
				],
				seedHome: (homeDir) => {
					const configPath = join(homeDir, ".config", "kimchi", "config.json")
					const config = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>
					config.webFetch = { allowPrivateNetworks: true }
					writeFileSync(configPath, JSON.stringify(config, null, "\t"), "utf-8")
				},
			},
			async (_fixture, trace) => {
				terminal.submit("Check the loopback opt-in")
				await waitForText(terminal, "The fetched page text arrived.", { timeoutMs: STREAM_TIMEOUT_MS })

				expect(server.requests.length).toBeGreaterThanOrEqual(1)
				const screen = fullText(terminal)
				expect(screen).not.toContain("Blocked:")
				expect(screen).not.toContain("Error:")
				expect(screen).not.toContain("The fetched page text is missing.")
				trace.step("global opt-in allowed the loopback fetch")
			},
		)
	} finally {
		await server.close()
	}
})

test("web_fetch warns when an upstream proxy reached a name that local DNS cannot resolve", async ({ terminal }) => {
	// A forward proxy that answers every absolute-form request itself, like a corporate proxy
	// that can resolve internal names. ".invalid" never resolves locally (RFC 6761).
	const proxy = await startCountingServer()
	const unchecked = "Warning: The address of corp-only.invalid was not checked."
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "web-fetch-egress-unchecked-proxy",
				env: { HTTP_PROXY: proxy.url, NO_PROXY: "127.0.0.1,localhost" },
				responses: [
					{
						stream: ["Fetching through the proxy."],
						toolCalls: [
							{
								id: "call_unchecked_proxy",
								function: {
									name: "web_fetch",
									arguments: JSON.stringify({ url: "http://corp-only.invalid/", format: "text" }),
								},
							},
						],
					},
					{
						match: (request) => {
							const body = JSON.stringify(request.body)
							return body.includes(PAGE_TEXT) && body.includes(unchecked)
						},
						stream: ["The page and the address warning arrived."],
					},
					{ stream: ["The page or the address warning is missing."] },
				],
			},
			async (_fixture, trace) => {
				terminal.submit("Fetch through the proxy")
				await waitForText(terminal, "The page and the address warning arrived.", { timeoutMs: STREAM_TIMEOUT_MS })

				expect(proxy.requests).toEqual(["http://corp-only.invalid/"])
				expect(fullText(terminal)).toContain(unchecked)
				trace.step("the proxied fetch worked and the unchecked address is visible")
			},
		)
	} finally {
		await proxy.close()
	}
})
