import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpAdapter, refreshMcpServerCatalog, registerMcpServer } from "pi-mcp-adapter"
import { computeServerHash } from "pi-mcp-adapter/metadata-cache"
import type { ServerEntry } from "pi-mcp-adapter/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { reconnectServer } from "../../../node_modules/pi-mcp-adapter/commands.ts"
import {
	deleteMetadataCacheServer,
	loadMetadataCache,
	saveMetadataCache,
} from "../../../node_modules/pi-mcp-adapter/dist/metadata-cache.js"
import { McpServerManager } from "../../../node_modules/pi-mcp-adapter/dist/server-manager.js"
import {
	initializeMcp,
	refreshServerCatalog as refreshStateServerCatalog,
} from "../../../node_modules/pi-mcp-adapter/init.ts"
import { logger } from "../../../node_modules/pi-mcp-adapter/logger.ts"

const gatewayTestState = vi.hoisted(() => ({ urls: new Set<string>() }))

vi.mock("../../resources/store.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../resources/store.js")>()),
	isResourceEnabled: () => true,
}))

vi.mock("./gateway.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./gateway.js")>()
	return {
		...actual,
		configuredGatewayServerNames: (config: { mcpServers: Record<string, { url?: string }> }) =>
			Object.entries(config.mcpServers)
				.filter(([, entry]) => typeof entry.url === "string" && gatewayTestState.urls.has(entry.url))
				.map(([name]) => name),
	}
})

import { createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createKimchiMcpAdapterExtension } from "./index.js"

type Method = "initialize" | "tools/list" | "tools/call" | "tasks/get"
type TextResult = { content: Array<{ type: string; text?: string }>; isError?: boolean; details?: { error?: string } }

async function startFixture(
	options: { tasks?: boolean; tool?: { name: string; description?: string }; emptyTools?: boolean } = {},
) {
	const counts: Record<Method, number> = { initialize: 0, "tools/list": 0, "tools/call": 0, "tasks/get": 0 }
	const anonymousMethods: string[] = []
	let failInitialize = false
	let initializeError: string | undefined
	let initializeHtmlBody: string | undefined
	let emptyTools = options.emptyTools === true
	let requireAuthentication = false
	let toolName = options.tool?.name ?? "atlassian_get_issue"
	let listError: string | undefined
	let nextListFailure: { message: string; gate: Promise<void> } | undefined
	let listGate: Promise<void> | undefined
	let releaseList: (() => void) | undefined
	let callGate: Promise<void> | undefined
	let releaseCall: (() => void) | undefined
	let taskGetDelayMs = 0
	const server = createServer(async (req, res) => {
		if (req.method !== "POST") {
			res.writeHead(405)
			res.end()
			return
		}
		let raw = ""
		for await (const chunk of req) raw += String(chunk)
		const body = JSON.parse(raw)
		if (!req.headers.authorization) {
			anonymousMethods.push(body.method ?? req.method)
			if (requireAuthentication) {
				res.writeHead(401, { "content-type": "text/html" })
				res.end("<html>Unauthorized</html>")
				return
			}
		}
		const respond = (result: unknown) => {
			res.writeHead(200, { "content-type": "application/json" })
			res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }))
		}
		if (body.method === "initialize") {
			counts.initialize++
			if (failInitialize) {
				res.writeHead(503)
				res.end()
				return
			}
			if (initializeHtmlBody) {
				res.writeHead(401, { "content-type": "text/html" })
				res.end(initializeHtmlBody)
				return
			}
			if (initializeError) {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(
					JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32603, message: initializeError } }),
				)
				return
			}
			respond({
				protocolVersion: body.params.protocolVersion,
				capabilities: {
					tools: {},
					...(options.tasks ? { extensions: { "io.modelcontextprotocol/tasks": {} } } : {}),
				},
				serverInfo: { name: "gateway-discovery-fixture", version: "1.0.0" },
			})
		} else if (body.method === "notifications/initialized") {
			res.writeHead(202)
			res.end()
		} else if (options.tasks && body.method === "server/discover") {
			respond({
				supportedVersions: ["2026-07-28"],
				capabilities: {
					tools: {},
					...(options.tasks ? { extensions: { "io.modelcontextprotocol/tasks": {} } } : {}),
				},
			})
		} else if (body.method === "tools/list") {
			counts["tools/list"]++
			const failure = nextListFailure
			nextListFailure = undefined
			await (failure?.gate ?? listGate)
			const error = failure?.message ?? listError
			if (error) {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32603, message: error } }))
				return
			}
			respond({
				...(options.tasks ? { resultType: "complete" as const, ttlMs: 0, cacheScope: "private" as const } : {}),
				tools: emptyTools
					? []
					: [
							{
								name: toolName,
								description: options.tool?.description ?? "Get a Jira issue",
								inputSchema: { type: "object", properties: { key: { type: "string" } } },
							},
						],
			})
		} else if (body.method === "tools/call") {
			counts["tools/call"]++
			await callGate
			if (options.tasks) {
				const now = new Date().toISOString()
				respond({
					resultType: "task",
					taskId: "t-1",
					status: "working",
					createdAt: now,
					lastUpdatedAt: now,
					ttlMs: null,
					pollIntervalMs: 10,
				})
			} else {
				respond({ content: [{ type: "text", text: "PROJ-123" }], isError: false })
			}
		} else if (options.tasks && body.method === "tasks/get") {
			counts["tasks/get"]++
			if (taskGetDelayMs > 0) {
				const delay = taskGetDelayMs
				taskGetDelayMs = 0
				await new Promise((resolve) => setTimeout(resolve, delay))
			}
			const now = new Date().toISOString()
			respond({
				resultType: "complete",
				taskId: "t-1",
				status: "completed",
				result: {
					resultType: "complete",
					ttlMs: 0,
					cacheScope: "private",
					content: [{ type: "text", text: "PROJ-123" }],
					isError: false,
				},
				createdAt: now,
				lastUpdatedAt: now,
				ttlMs: null,
			})
		} else {
			respond({})
		}
	})
	const url = await new Promise<string>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)
		})
	})
	return {
		server,
		url,
		counts,
		anonymousMethods,
		requireAuthentication: () => {
			requireAuthentication = true
		},
		failInitialize: () => {
			failInitialize = true
		},
		failInitializeWith: (message: string) => {
			initializeError = message
		},
		failInitializeHtml: (body: string) => {
			initializeHtmlBody = body
		},
		failListsWith: (message?: string) => {
			listError = message
		},
		blockNextListFailure: (message: string) => {
			let release = () => {}
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			nextListFailure = { message, gate }
			return release
		},
		setEmptyTools: (empty: boolean) => {
			emptyTools = empty
		},
		setToolName: (name: string) => {
			toolName = name
		},
		blockLists: () => {
			listGate = new Promise<void>((resolve) => {
				releaseList = resolve
			})
		},
		blockCalls: () => {
			callGate = new Promise<void>((resolve) => {
				releaseCall = resolve
			})
		},
		delayLists: (ms: number) => {
			listGate = new Promise<void>((resolve) => {
				releaseList = resolve
			})
			setTimeout(() => {
				releaseList?.()
				listGate = undefined
			}, ms)
		},
		delayCalls: (ms: number) => {
			callGate = new Promise<void>((resolve) => {
				releaseCall = resolve
			})
			setTimeout(() => {
				releaseCall?.()
				callGate = undefined
			}, ms)
		},
		delayTaskGets: (ms: number) => {
			taskGetDelayMs = ms
		},
		releaseLists: () => {
			releaseList?.()
			listGate = undefined
			releaseCall?.()
			callGate = undefined
			taskGetDelayMs = 0
		},
	}
}

// Discovery requests must finish inside DISCOVERY_TIMEOUT_MS, so it needs a wide
// margin on a loaded CI runner. Later requests are held for longer than that, so
// they only succeed when the normal timeout was restored after discovery.
const DISCOVERY_TIMEOUT_MS = 1_000
// Derived, so the delay can never drop to or below the discovery timeout.
const SLOWER_THAN_DISCOVERY_MS = DISCOVERY_TIMEOUT_MS + 500
const NORMAL_TIMEOUT_MS = 30_000
const SLOW_TEST_TIMEOUT_MS = 15_000

async function settle() {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

describe("built-in gateway discovery", () => {
	let rootDir: string
	let fixture: Awaited<ReturnType<typeof startFixture>>
	let host: ReturnType<typeof createExtensionApi>
	let ctx: ReturnType<typeof createToolContext>

	beforeEach(async () => {
		gatewayTestState.urls.clear()
		rootDir = mkdtempSync(join(tmpdir(), "kimchi-gateway-discovery-"))
		vi.stubEnv("PI_CODING_AGENT_DIR", join(rootDir, "agent"))
		vi.stubEnv("HOME", rootDir)
		fixture = await startFixture()
		host = createExtensionApi()
		ctx = createToolContext({ cwd: rootDir, hasUI: false })
	})

	afterEach(async () => {
		fixture.releaseLists()
		await host.emit("session_shutdown", { type: "session_shutdown" }, ctx)
		fixture.server.closeAllConnections()
		await new Promise<void>((resolve) => fixture.server.close(() => resolve()))
		vi.unstubAllEnvs()
		rmSync(rootDir, { recursive: true, force: true })
	})

	function installHost(lazyGatewayConnect = false, entryOverrides: Partial<ServerEntry> = {}) {
		const extension = createKimchiMcpAdapterExtension({
			cwd: rootDir,
			suppressWarnings: true,
			lazyGatewayConnect,
			builtinGateway: {
				name: "gateway",
				entry: {
					url: fixture.url,
					headers: { Authorization: "Bearer fixture-secret" },
					lifecycle: "keep-alive",
					...entryOverrides,
				},
			},
		})
		extension(host.api)
		return () => host.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
	}

	function startHost(lazyGatewayConnect = false, entryOverrides: Partial<ServerEntry> = {}) {
		return installHost(lazyGatewayConnect, entryOverrides)()
	}

	function writeConfig(config: Record<string, unknown>) {
		mkdirSync(join(rootDir, "agent"), { recursive: true })
		writeFileSync(join(rootDir, "agent", "mcp.json"), JSON.stringify(config))
	}

	async function waitFor(method: Method) {
		await vi.waitFor(
			() => {
				expect(fixture.counts[method]).toBeGreaterThan(0)
			},
			{ timeout: 10_000, interval: 20 },
		)
	}

	async function search(server = "gateway", query = "atlassian") {
		const mcp = await vi.waitFor(() => host.getRegisteredTool("mcp"), { timeout: 10_000, interval: 20 })
		const result = (await mcp.execute(
			"gateway-search",
			{ search: query, server },
			undefined,
			undefined,
			ctx,
		)) as TextResult
		return result.content.map((entry) => entry.text).join("\n")
	}

	async function callFixtureTool() {
		const mcp = await vi.waitFor(() => host.getRegisteredTool("mcp"), { timeout: 10_000, interval: 20 })
		return (await mcp.execute(
			"gateway-call",
			{ tool: "atlassian_get_issue", server: "gateway", args: { key: "PROJ-123" } },
			undefined,
			undefined,
			ctx,
		)) as TextResult
	}

	it("keeps the main-session keep-alive registration converging before the model turn", async () => {
		await startHost()
		await host.emit("input", {}, ctx)
		expect(await search()).toContain("atlassian_get_issue")
		const result = await callFixtureTool()
		expect(result.isError).not.toBe(true)
		expect(fixture.counts["tools/call"]).toBe(1)
		expect(fixture.counts.initialize).toBe(1)
	}, 15_000)

	it("publishes a lazy child's catalog without explicit connect and closes discovery before tool use", async () => {
		await startHost(true)
		expect(await search()).toContain("atlassian_get_issue")
		expect(fixture.counts["tools/list"]).toBe(1)
		expect(host.getRegisteredTools().map((tool) => tool.name)).not.toContain("gateway_atlassian_get_issue")
		const result = await callFixtureTool()
		expect(result.isError).not.toBe(true)
		expect(fixture.counts["tools/call"]).toBe(1)
		expect(fixture.counts.initialize).toBe(2)
	})

	it("holds the lazy child's first input until deferred metadata discovery completes", async () => {
		fixture.blockLists()
		await startHost(true)
		await waitFor("tools/list")
		let inputSettled = false
		const input = host.emit("input", {}, ctx).finally(() => {
			inputSettled = true
		})
		await settle()
		expect(inputSettled).toBe(false)
		fixture.releaseLists()
		await input
		expect(await search()).toContain("atlassian_get_issue")
	})

	it("keeps the compiled adapter's default diagnostic probe but skips it for optional discovery", async () => {
		fixture.requireAuthentication()
		fixture.failInitializeWith("aggregation failed")
		const manager = new McpServerManager()
		const entry: ServerEntry = { url: fixture.url, headers: { Authorization: "Bearer fixture-secret" } }
		try {
			await expect(manager.connect("optional", entry, undefined, { skipDiagnosticProbe: true })).rejects.toThrow(
				"aggregation failed",
			)
			expect(fixture.anonymousMethods).toEqual([])
			await expect(manager.connect("configured", entry)).rejects.toThrow("probe:")
			expect(fixture.anonymousMethods.length).toBeGreaterThan(0)
		} finally {
			await manager.closeAll()
		}
	})

	it("deletes only the named server through the compiled metadata cache", () => {
		const entry = { configHash: "fixture", cachedAt: 1, tools: [], resources: [] }
		saveMetadataCache({ version: 1, servers: { gateway: entry, sibling: entry } })

		deleteMetadataCacheServer("gateway")
		expect(loadMetadataCache()?.servers).toEqual({ sibling: entry })
	})

	it("keeps startup quiet and dormant after authenticated aggregation failure", async () => {
		fixture.requireAuthentication()
		fixture.failInitializeWith(
			"capability aggregation failed: failed to query backends: no backends returned capabilities",
		)
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await startHost()
			await host.emit("input", {}, ctx)
			expect(errors).not.toHaveBeenCalledWith(expect.stringContaining("capability aggregation failed"))
			expect(fixture.anonymousMethods).toEqual([])
			expect(host.api.getActiveTools()).not.toContain("mcp")
		} finally {
			errors.mockRestore()
		}
	})

	it("forwards transformConfig through createMcpAdapter into initialization", async () => {
		const seen: string[] = []
		const adapter = createMcpAdapter({
			config: { mcpServers: { gateway: { url: fixture.url } } },
			transformConfig: (config) => {
				seen.push(Object.keys(config.mcpServers).join(","))
				return config
			},
		})
		adapter(host.api)
		await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx)

		await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 10_000, interval: 20 })
		expect(seen[0]).toContain("gateway")
	})

	describe("direct tools restart notice", () => {
		const RESTART_NOTICE = "will be available after restart"
		const SEEDED_AT = 1

		// A cache entry already marked private makes startup skip the server, so the
		// direct-tools bootstrap connects it afterwards and decides whether to announce a restart.
		async function startWithPrivateCache(options: { serverStaysPrivate: boolean }) {
			const direct = await startFixture({ tasks: options.serverStaysPrivate })
			const definition = { url: direct.url, directTools: true }
			mkdirSync(join(rootDir, "agent"), { recursive: true })
			const cachePath = join(rootDir, "agent", "mcp-cache.json")
			writeFileSync(
				cachePath,
				JSON.stringify({
					version: 1,
					servers: {
						direct: {
							configHash: computeServerHash(definition),
							cachedAt: SEEDED_AT,
							tools: [{ name: "get_issue", description: "Get a Jira issue", inputSchema: { type: "object" } }],
							resources: [],
							cacheScope: "private",
							ttlMs: 0,
						},
					},
				}),
			)
			const uiCtx = createToolContext({ cwd: rootDir, hasUI: true })
			const notices = uiCtx.ui.notify as ReturnType<typeof vi.fn>
			createMcpAdapter({ config: { mcpServers: { direct: definition } } })(host.api)
			await host.emit("session_start", { type: "session_start", reason: "startup" }, uiCtx)
			await vi.waitFor(
				() => {
					expect(direct.counts["tools/list"]).toBeGreaterThan(0)
					expect(JSON.parse(readFileSync(cachePath, "utf8")).servers.direct.cachedAt).toBeGreaterThan(SEEDED_AT)
				},
				{ timeout: 10_000, interval: 20 },
			)
			await settle()
			return {
				notices,
				messages: () => notices.mock.calls.map(([message]) => String(message)),
				close: async () => {
					direct.server.closeAllConnections()
					await new Promise<void>((resolve) => direct.server.close(() => resolve()))
				},
			}
		}

		it("tells the user to restart when the refreshed catalog can be cached", async () => {
			const session = await startWithPrivateCache({ serverStaysPrivate: false })
			try {
				await vi.waitFor(() => expect(session.messages()).toContain(`MCP: direct tools for direct ${RESTART_NOTICE}`), {
					timeout: 10_000,
					interval: 20,
				})
			} finally {
				await session.close()
			}
		})

		it("does not promise direct tools after restart when the server keeps its tool list private", async () => {
			const session = await startWithPrivateCache({ serverStaysPrivate: true })
			try {
				await settle()
				expect(session.messages().filter((message) => message.includes(RESTART_NOTICE))).toEqual([])
			} finally {
				await session.close()
			}
		})
	})

	it("keeps HTTP response bodies and callback details out of dormant debug diagnostics", async () => {
		fixture.requireAuthentication()
		fixture.failInitializeHtml(
			'<html>expired token secret</html><a href="https://localhost/callback?code=fixture-secret">sign in</a>',
		)
		logger.clearHandlers()
		logger.setLevel("debug")
		const messages: string[] = []
		logger.addHandler((entry) => messages.push(entry.message))
		try {
			await startHost()
			await host.emit("input", {}, ctx)
			const diagnostics = messages.join("\n")
			expect(diagnostics).toContain("stayed dormant")
			expect(diagnostics).toContain("Error POSTing to endpoint")
			expect(diagnostics).not.toContain("expired token secret")
			expect(diagnostics).not.toContain("callback")
			expect(diagnostics).not.toContain("fixture-secret")
			expect(fixture.anonymousMethods).toEqual([])
		} finally {
			logger.clearHandlers()
			logger.setLevel("info")
		}
	})

	it("treats a healthy empty built-in catalog as dormant without gateway-first guidance", async () => {
		fixture.setEmptyTools(true)
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await startHost()
			await host.emit("input", {}, ctx)
			expect(errors).not.toHaveBeenCalled()
			expect(host.api.getActiveTools()).not.toContain("mcp")
		} finally {
			errors.mockRestore()
		}
	})

	it("falls back to local tools and returns an ordinary scoped-empty result while dormant", async () => {
		fixture.requireAuthentication()
		fixture.failInitializeWith(
			"capability aggregation failed: failed to query backends: no backends returned capabilities",
		)
		const local = await startFixture()
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			writeConfig({ mcpServers: { local: { url: local.url } } })
			await startHost()
			await host.emit("input", {}, ctx)
			expect(await search("local")).toContain("atlassian_get_issue")
			expect(await search("gateway")).toContain('No tools matching "atlassian" in "gateway"')
			expect(errors).not.toHaveBeenCalledWith(expect.stringContaining("capability aggregation failed"))
			expect(fixture.anonymousMethods).toEqual([])
		} finally {
			errors.mockRestore()
			local.server.closeAllConnections()
			await new Promise<void>((resolve) => local.server.close(() => resolve()))
		}
	})

	it("keeps a manually configured gateway failure diagnostic", async () => {
		fixture.failInitializeWith(
			"capability aggregation failed: failed to query backends: no backends returned capabilities",
		)
		writeConfig({ mcpServers: { gateway: { url: fixture.url } } })
		gatewayTestState.urls.add(fixture.url)
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await startHost()
			await host.emit("input", {}, ctx)
			expect(errors).toHaveBeenCalledWith(expect.stringContaining("capability aggregation failed"))
		} finally {
			errors.mockRestore()
		}
	})

	it("contains lazy discovery failure without preventing session start", async () => {
		fixture.failInitialize()
		await startHost(true)
		expect(host.api.getActiveTools()).not.toContain("mcp")
	})

	it("closes lazy discovery even when global idle timeout is zero", async () => {
		writeConfig({ mcpServers: {}, settings: { idleTimeout: 0 } })
		await startHost(true)
		expect(await search()).toContain("atlassian_get_issue")
		const result = await callFixtureTool()
		expect(result.isError).not.toBe(true)
		expect(fixture.counts.initialize).toBe(2)
	})

	it("promotes and demotes the built-in gateway through explicit refresh in one session", async () => {
		const local = await startFixture()
		try {
			fixture.setEmptyTools(true)
			writeConfig({ mcpServers: { local: { url: local.url } } })
			await startHost()
			await host.emit("input", {}, ctx)
			expect(await search()).toContain('No tools matching "atlassian" in "gateway"')
			expect(host.getRegisteredTool("mcp").description).not.toContain("Check the gateway before other servers")

			fixture.setEmptyTools(false)
			const admitted = await refreshMcpServerCatalog({ pi: host.api, serverName: "gateway", signal: ctx.signal })
			expect(admitted?.tools).toHaveLength(1)
			expect(await search()).toContain("atlassian_get_issue")
			expect(host.getRegisteredTool("mcp").description).toContain("Check the gateway before other servers")
			const call = await callFixtureTool()
			expect(call.isError).not.toBe(true)

			fixture.setEmptyTools(true)
			await expect(
				refreshMcpServerCatalog({ pi: host.api, serverName: "gateway", signal: ctx.signal }),
			).resolves.toBeUndefined()
			expect(await search()).toContain('No tools matching "atlassian" in "gateway"')
			const failed = await callFixtureTool()
			expect(failed.details?.error).toBe("server_not_found")
		} finally {
			local.server.closeAllConnections()
			await new Promise<void>((resolve) => local.server.close(() => resolve()))
		}
	}, 15_000)

	it("coalesces concurrent dormant catalog retries", async () => {
		fixture.setEmptyTools(true)
		await startHost()
		await host.emit("input", {}, ctx)
		fixture.setEmptyTools(false)
		fixture.delayLists(100)

		const [first, second] = await Promise.all([
			refreshMcpServerCatalog({ pi: host.api, serverName: "gateway" }),
			refreshMcpServerCatalog({ pi: host.api, serverName: "gateway" }),
		])

		expect(first?.tools).toHaveLength(1)
		expect(second?.tools).toHaveLength(1)
		expect(fixture.counts["tools/list"]).toBe(2)
	})

	it.each([
		"first",
		"second",
	] as const)("isolates cancellation of the %s concurrent gateway retry", async (cancelled) => {
		fixture.setEmptyTools(true)
		await startHost()
		await host.emit("input", {}, ctx)
		fixture.setEmptyTools(false)
		fixture.blockLists()
		const controller = new AbortController()
		const reason = new Error("Retry cancelled")
		const refresh = (signal?: AbortSignal) =>
			refreshMcpServerCatalog({ pi: host.api, serverName: "gateway", ...(signal ? { signal } : {}) })
		const first = refresh(cancelled === "first" ? controller.signal : undefined)
		await vi.waitFor(() => expect(fixture.counts["tools/list"]).toBe(2))
		const second = refresh(cancelled === "second" ? controller.signal : undefined)
		await settle()

		const outcomes = Promise.allSettled(cancelled === "first" ? [first, second] : [second, first])
		controller.abort(reason)
		fixture.releaseLists()

		expect(await outcomes).toMatchObject([
			{ status: "rejected", reason: cancelled === "second" ? reason : expect.any(Error) },
			{ status: "fulfilled", value: { tools: [expect.objectContaining({ name: "atlassian_get_issue" })] } },
		])
		expect(fixture.counts["tools/list"]).toBe(cancelled === "first" ? 3 : 2)
	})

	it("keeps admitted tools when a disconnect refresh is aborted", async () => {
		await startHost()
		await host.emit("input", {}, ctx)
		expect(await search()).toContain("atlassian_get_issue")
		fixture.blockLists()
		const abort = new AbortController()
		const pending = refreshMcpServerCatalog({
			pi: host.api,
			serverName: "gateway",
			signal: abort.signal,
			invalidateOnError: true,
		}).catch((error) => error as unknown)
		await vi.waitFor(() => {
			expect(fixture.counts["tools/list"]).toBe(2)
		})

		abort.abort(new Error("Panel closed before refresh completed"))
		fixture.releaseLists()
		expect(await pending).toBeInstanceOf(Error)
		expect(await search()).toContain("atlassian_get_issue")
	}, 15_000)

	it("demotes an admitted optional gateway through the documented reconnect control", async () => {
		const state = await initializeMcp(host.api, ctx, undefined, {
			config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
			optionalRuntimeServers: { gateway: { url: fixture.url, lifecycle: "keep-alive", directTools: false } },
			initialRuntimeDiscoveryTimeoutMs: 2_000,
		})
		try {
			expect(state.config.mcpServers.gateway).toBeDefined()
			fixture.setEmptyTools(true)
			const connected = await reconnectServer(state, ctx, "gateway")
			expect(connected).toBe(false)
			expect(state.config.mcpServers.gateway).toBeUndefined()
			expect(state.optionalRuntime?.admitted.has("gateway")).toBe(false)
			expect(state.toolMetadata.has("gateway")).toBe(false)
			expect(state.manager.getConnection("gateway")).toBeUndefined()
		} finally {
			await state.owner.stop("test complete")
		}
	}, 15_000)

	it("completes empty demotion without masking the refresh result when close fails", async () => {
		const state = await initializeMcp(host.api, ctx, undefined, {
			config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
			optionalRuntimeServers: { gateway: { url: fixture.url, lifecycle: "keep-alive", directTools: false } },
			initialRuntimeDiscoveryTimeoutMs: 2_000,
		})
		state.manager.close = vi.fn(async () => {
			throw new Error("close failed")
		})
		try {
			expect(state.config.mcpServers.gateway).toBeDefined()
			fixture.setEmptyTools(true)
			await expect(refreshStateServerCatalog(state, "gateway")).resolves.toBeUndefined()
			expect(state.config.mcpServers.gateway).toBeUndefined()
			expect(state.optionalRuntime?.admitted.has("gateway")).toBe(false)
			expect(state.toolMetadata.has("gateway")).toBe(false)
		} finally {
			await state.owner.stop("test complete")
		}
	}, 15_000)

	it("gives actionable organization recovery guidance on an explicit reconnect failure", async () => {
		const state = await initializeMcp(host.api, ctx, undefined, {
			config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
			optionalRuntimeServers: {
				gateway: {
					url: fixture.url,
					headers: { Authorization: "Bearer fixture-secret" },
					lifecycle: "keep-alive",
					directTools: false,
				},
			},
			initialRuntimeDiscoveryTimeoutMs: 2_000,
		})
		fixture.requireAuthentication()
		fixture.failListsWith("capability aggregation failed: no backends returned capabilities")
		ctx = createToolContext({ cwd: rootDir, hasUI: true })
		const notifications = vi.spyOn(ctx.ui, "notify")
		try {
			const connected = await reconnectServer(state, ctx, "gateway")
			expect(connected).toBe(false)
			const message = notifications.mock.calls.map((call) => call[0]).join("\n")
			expect(message).toContain("capability aggregation failed")
			expect(message).toContain("Retry later or contact your organization admin")
			expect(message).not.toContain("probe")
		} finally {
			await state.owner.stop("test complete")
		}
	}, 15_000)

	it("invalidates a configured runtime catalog after an explicit disconnect failure", async () => {
		const state = await initializeMcp(host.api, ctx, undefined, {
			config: {
				mcpServers: { gateway: { url: fixture.url, lifecycle: "keep-alive", directTools: false } },
				settings: { autoAuth: false, directTools: false },
			},
			initialRuntimeDiscoveryTimeoutMs: 2_000,
		})
		const originalDefinition = state.config.mcpServers.gateway
		try {
			expect(state.toolMetadata.get("gateway")?.length).toBeGreaterThan(0)
			fixture.server.closeAllConnections()
			await expect(refreshStateServerCatalog(state, "gateway", undefined, true)).rejects.toThrow()
			expect(state.config.mcpServers.gateway).toBe(originalDefinition)
			expect(state.toolMetadata.has("gateway")).toBe(false)
			expect(state.manager.getConnection("gateway")).toBeUndefined()
			const cache = JSON.parse(readFileSync(join(rootDir, "agent", "mcp-cache.json"), "utf8"))
			expect(cache.servers.gateway).toBeUndefined()
		} finally {
			await state.owner.stop("test complete")
		}
	}, 15_000)

	it("removes the last server proxy from active tools on confirmed empty refresh", async () => {
		fixture.setEmptyTools(true)
		await startHost()
		await host.emit("input", {}, ctx)
		fixture.setEmptyTools(false)
		await refreshMcpServerCatalog({ pi: host.api, serverName: "gateway" })
		await vi.waitFor(() => {
			expect(host.api.getActiveTools()).toContain("mcp")
		})
		fixture.setEmptyTools(true)
		await refreshMcpServerCatalog({ pi: host.api, serverName: "gateway" })
		await vi.waitFor(() => {
			expect(host.api.getActiveTools()).not.toContain("mcp")
		})
	}, 15_000)

	it("applies disconnect intent to a shared refresh error and deletes private catalog metadata", async () => {
		const removed: string[] = []
		const state = await initializeMcp(host.api, ctx, undefined, {
			config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
			optionalRuntimeServers: { gateway: { url: fixture.url, lifecycle: "keep-alive", directTools: false } },
			onSessionMetadata: (serverName, entry) => {
				if (entry === null) removed.push(serverName)
			},
			initialRuntimeDiscoveryTimeoutMs: 2_000,
		})
		try {
			expect(state.config.mcpServers.gateway).toBeDefined()
			expect(state.optionalRuntime?.admitted.has("gateway")).toBe(true)
			fixture.failListsWith("capability aggregation failed")
			fixture.blockLists()
			const refreshing = refreshStateServerCatalog(state, "gateway")
			const invalidating = refreshStateServerCatalog(state, "gateway", undefined, true)
			await vi.waitFor(() => {
				expect(fixture.counts["tools/list"]).toBeGreaterThanOrEqual(2)
			})
			fixture.releaseLists()
			const outcomes = await Promise.allSettled([refreshing, invalidating])
			expect(outcomes).toMatchObject([{ status: "rejected" }, { status: "rejected" }])
			expect(state.toolMetadata.has("gateway")).toBe(false)
			expect(state.optionalRuntime?.admitted.has("gateway")).toBe(false)
			expect(fixture.counts["tools/list"]).toBe(3)
			expect(removed).toEqual(["gateway"])
		} finally {
			await state.owner.stop("test complete")
		}
	}, 15_000)

	it("finishes an invalidating refresh before a newer recovery publishes its catalog", async () => {
		const state = await initializeMcp(host.api, ctx, undefined, {
			config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
			optionalRuntimeServers: { gateway: { url: fixture.url, lifecycle: "keep-alive", directTools: false } },
			initialRuntimeDiscoveryTimeoutMs: 2_000,
		})
		const releaseFailedList = fixture.blockNextListFailure("disconnect listing failed")
		try {
			const invalidating = refreshStateServerCatalog(state, "gateway", undefined, true).catch((error: unknown) => error)
			await vi.waitFor(() => expect(fixture.counts["tools/list"]).toBe(2))
			fixture.setToolName("recovered_tool")
			const recovering = refreshStateServerCatalog(state, "gateway")
			const outcomes = Promise.allSettled([invalidating, recovering])
			await settle()
			releaseFailedList()

			const [failure, recovery] = await outcomes
			expect(failure).toMatchObject({
				status: "fulfilled",
				value: { message: expect.stringContaining("disconnect listing failed") },
			})
			expect(recovery).toMatchObject({
				status: "fulfilled",
				value: { tools: [expect.objectContaining({ name: "recovered_tool" })] },
			})
			expect(state.optionalRuntime?.admitted.has("gateway")).toBe(true)
			expect(state.sessionMetadata?.get("gateway")?.tools.map((tool) => tool.name)).toEqual(["recovered_tool"])
			expect(fixture.counts["tools/list"]).toBe(3)
		} finally {
			releaseFailedList()
			await state.owner.stop("test complete")
		}
	})

	it("refreshes a newly configured owner instead of invalidating a shadowed optional candidate", async () => {
		fixture.setEmptyTools(true)
		const state = await initializeMcp(host.api, ctx, undefined, {
			config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
			optionalRuntimeServers: { gateway: { url: fixture.url, lifecycle: "keep-alive", directTools: false } },
			initialRuntimeDiscoveryTimeoutMs: 2_000,
		})
		try {
			expect(state.optionalRuntime?.admitted.has("gateway")).toBe(false)
			fixture.setEmptyTools(false)
			const configured: ServerEntry = { url: fixture.url, lifecycle: "keep-alive", directTools: false }
			state.config.mcpServers.gateway = configured
			const connection = await state.manager.connect("gateway", configured)

			const refreshed = await refreshStateServerCatalog(state, "gateway", undefined, true)
			expect(refreshed?.tools.map((tool) => tool.name)).toEqual(["atlassian_get_issue"])
			expect(state.config.mcpServers.gateway).toBe(configured)
			expect(state.manager.getConnection("gateway")).toBe(connection)
			expect(state.optionalRuntime?.admitted.has("gateway")).toBe(false)
			expect(fixture.counts["tools/list"]).toBe(3)
		} finally {
			await state.owner.stop("test complete")
		}
	})

	it("does not demote a configured server that takes over an optional name during discovery", async () => {
		const state = await initializeMcp(host.api, ctx, undefined, {
			config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
			optionalRuntimeServers: { gateway: { url: fixture.url, lifecycle: "keep-alive", directTools: false } },
			initialRuntimeDiscoveryTimeoutMs: 2_000,
		})
		try {
			expect(state.optionalRuntime?.admitted.has("gateway")).toBe(true)
			fixture.setEmptyTools(true)
			fixture.blockLists()
			const pending = refreshStateServerCatalog(state, "gateway", undefined, true).catch((error: unknown) => error)
			await vi.waitFor(() => {
				expect(fixture.counts["tools/list"]).toBe(2)
			})

			const configured: ServerEntry = { url: fixture.url, lifecycle: "keep-alive" }
			state.config.mcpServers.gateway = configured
			const connection = state.manager.getConnection("gateway")
			fixture.releaseLists()
			expect(await pending).toBeInstanceOf(Error)
			expect(state.config.mcpServers.gateway).toBe(configured)
			expect(state.manager.getConnection("gateway")).toBe(connection)
		} finally {
			await state.owner.stop("test complete")
		}
	}, 15_000)

	it("does not route a late runtime registration through the candidate's in-flight connection", async () => {
		fixture.setEmptyTools(true)
		const configured = await startFixture({ tool: { name: "configured_read" } })
		try {
			createMcpAdapter({
				config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
				optionalRuntimeServers: { gateway: { url: fixture.url, lifecycle: "keep-alive" } },
			})(host.api)
			await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			await host.emit("input", {}, ctx)
			fixture.setEmptyTools(false)
			fixture.blockLists()
			const pending = refreshMcpServerCatalog({ pi: host.api, serverName: "gateway" }).catch((error: unknown) => error)
			await vi.waitFor(() => expect(fixture.counts["tools/list"]).toBe(2))

			const registration = registerMcpServer({
				pi: host.api,
				name: "gateway",
				definition: { url: configured.url, lifecycle: "keep-alive" },
			})
			try {
				fixture.releaseLists()
				expect(await pending).toBeInstanceOf(Error)
				const refreshed = await refreshMcpServerCatalog({ pi: host.api, serverName: "gateway" })
				expect(refreshed?.tools.map((tool) => tool.name)).toEqual(["configured_read"])
				expect(fixture.counts["tools/list"]).toBe(2)
				expect(configured.counts["tools/list"]).toBe(1)
			} finally {
				await registration.dispose()
			}
		} finally {
			fixture.releaseLists()
			configured.server.closeAllConnections()
			await new Promise<void>((resolve) => configured.server.close(() => resolve()))
		}
	})

	it("does not publish running or queued refreshes after session replacement", async () => {
		fixture.setEmptyTools(true)
		await startHost()
		await host.emit("input", {}, ctx)
		fixture.setEmptyTools(false)
		fixture.blockLists()
		const first = refreshMcpServerCatalog({ pi: host.api, serverName: "gateway" })
		await vi.waitFor(() => expect(fixture.counts["tools/list"]).toBe(2))
		const controller = new AbortController()
		const second = refreshMcpServerCatalog({
			pi: host.api,
			serverName: "gateway",
			signal: controller.signal,
			invalidateOnError: true,
		})
		const third = refreshMcpServerCatalog({ pi: host.api, serverName: "gateway" })
		const outcomes = Promise.allSettled([first, second, third])
		await settle()
		controller.abort()

		await host.emit("session_shutdown", { type: "session_shutdown" }, ctx)
		fixture.releaseLists()
		expect((await outcomes).map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"])
		expect(fixture.counts["tools/list"]).toBe(2)
		fixture.setToolName("replacement_tool")
		host = createExtensionApi()
		await startHost()
		expect(await search("gateway", "replacement")).toContain("replacement_tool")
		expect(await search()).toContain('No tools matching "atlassian" in "gateway"')
	}, 15_000)

	it("does not leak healthy cached gateway tools into a dormant replacement", async () => {
		await startHost()
		expect(await search()).toContain("atlassian_get_issue")
		fixture.setEmptyTools(true)
		host = createExtensionApi()
		await startHost(true)
		expect(host.api.getActiveTools()).not.toContain("mcp")
	})

	it("rediscovers the lazy child's gateway despite a valid but empty cached catalog", async () => {
		await startHost()
		expect(await search()).toContain("atlassian_get_issue")
		const cachePath = join(rootDir, "agent", "mcp-cache.json")
		const cache = JSON.parse(readFileSync(cachePath, "utf8"))
		expect(cache.servers?.gateway?.tools?.length).toBeGreaterThan(0)
		cache.servers.gateway.tools = []
		writeFileSync(cachePath, JSON.stringify(cache))
		host = createExtensionApi()
		await startHost(true)
		expect(await search()).toContain("atlassian_get_issue")
	})

	it("reuses a healthy configured gateway cache without another discovery", async () => {
		writeConfig({ mcpServers: { gateway: { url: fixture.url } } })
		gatewayTestState.urls.add(fixture.url)
		await startHost()
		await waitFor("tools/list")
		expect(fixture.counts["tools/list"]).toBe(1)

		await host.emit("session_shutdown", { type: "session_shutdown" }, ctx)
		host = createExtensionApi()
		await startHost()
		await settle()
		expect(fixture.counts["tools/list"]).toBe(1)
	})

	it("ranks organization gateway matches ahead of a higher-scoring local server", async () => {
		const local = await startFixture({
			tool: {
				name: "getJiraIssue",
				description:
					"Get a Jira issue by key or ID. Use for one known issue; reports linked objects, comments and status.",
			},
		})
		try {
			writeConfig({
				mcpServers: {
					gateway: { url: fixture.url },
					__studio__atlassian: { url: local.url },
				},
			})
			gatewayTestState.urls.add(fixture.url)
			createKimchiMcpAdapterExtension({ cwd: rootDir, suppressWarnings: true })(host.api)
			await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx)

			const mcp = await vi.waitFor(() => host.getRegisteredTool("mcp"), { timeout: 10_000, interval: 20 })
			const search = async (server?: string) => {
				const result = await mcp.execute(
					"gateway-ranked-search",
					{ search: "jira issue", includeSchemas: false, ...(server ? { server } : {}) },
					undefined,
					undefined,
					ctx,
				)
				return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")
			}
			await vi.waitFor(async () => {
				const output = await search()
				expect(output).toContain("gateway_atlassian_get_issue")
				expect(output).toContain("__studio__atlassian_getJiraIssue")
				expect(output.indexOf("gateway_atlassian_get_issue")).toBeLessThan(
					output.indexOf("__studio__atlassian_getJiraIssue"),
				)
			})
			expect(mcp.description).toContain("Check the gateway before other servers")
			expect(await search("__studio__atlassian")).toContain("__studio__atlassian_getJiraIssue")
			expect(await search("__studio__atlassian")).not.toContain("gateway_atlassian_get_issue")
		} finally {
			local.server.closeAllConnections()
			await new Promise<void>((resolve) => local.server.close(() => resolve()))
		}
	})

	it("rediscovers a configured lazy gateway despite a valid but empty cached catalog", async () => {
		await startHost()
		expect(await search()).toContain("atlassian_get_issue")
		const cachePath = join(rootDir, "agent", "mcp-cache.json")
		const cache = JSON.parse(readFileSync(cachePath, "utf8"))
		expect(cache.servers?.gateway?.tools?.length).toBeGreaterThan(0)
		await host.emit("session_shutdown", { type: "session_shutdown" }, ctx)
		cache.servers.gateway.tools = []
		writeFileSync(cachePath, JSON.stringify(cache))
		writeConfig({ mcpServers: { gateway: { url: fixture.url, headers: { Authorization: "Bearer fixture-secret" } } } })
		gatewayTestState.urls.add(fixture.url)
		host = createExtensionApi()
		await startHost()
		await host.emit("input", {}, ctx)
		expect(await search()).toContain("atlassian_get_issue")
		expect(fixture.counts["tools/list"]).toBe(2)
	})

	it("contains an overall deferred discovery timeout inside the first-input wait", async () => {
		fixture.blockLists()
		await startHost(true, { requestTimeoutMs: 25 })
		await host.emit("input", {}, ctx)
		expect(host.api.getActiveTools()).not.toContain("mcp")
	})

	it("reloads file-backed config when a lazy child resumes", async () => {
		writeConfig({ mcpServers: {} })
		const start = installHost(true)
		await start()
		await host.emit("session_shutdown", { type: "session_shutdown" }, ctx)
		writeConfig({ mcpServers: { extra: { url: fixture.url } } })
		await start()
		expect(await search("extra")).toContain("atlassian_get_issue")
	})

	it("installs through file-backed config without persisting the runtime gateway or credentials", async () => {
		writeConfig({ mcpServers: {} })
		await startHost(true)
		const mcp = await vi.waitFor(() => host.getRegisteredTool("mcp"), { timeout: 10_000, interval: 20 })
		const result = (await mcp.execute(
			"gateway-install",
			{ action: "install", url: `${fixture.url}/other`, target: "global", server: "extra" },
			undefined,
			undefined,
			ctx,
		)) as TextResult
		expect(result.isError).not.toBe(true)
		const saved = readFileSync(join(rootDir, "agent", "mcp.json"), "utf8")
		expect(saved).toContain('"extra"')
		expect(saved).not.toContain('"gateway"')
		expect(saved).not.toContain("fixture-secret")
	})

	it(
		"restores normal request timeouts on resident initial runtime connections",
		async () => {
			createMcpAdapter({
				config: {
					mcpServers: {},
					settings: { autoAuth: false, directTools: false, requestTimeoutMs: NORMAL_TIMEOUT_MS },
				},
				initialRuntimeServers: { gateway: { url: fixture.url, lifecycle: "lazy", idleTimeout: 0 } },
				initialRuntimeDiscoveryTimeoutMs: DISCOVERY_TIMEOUT_MS,
			})(host.api)
			await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			await host.emit("input", {}, ctx)
			fixture.delayCalls(SLOWER_THAN_DISCOVERY_MS)
			const result = await callFixtureTool()
			expect(result.details?.error).toBeUndefined()
			expect(result.content.some((entry) => entry.text?.includes("PROJ-123"))).toBe(true)
			expect(fixture.counts["tools/call"]).toBe(1)
		},
		SLOW_TEST_TIMEOUT_MS,
	)

	it(
		"restores normal task-channel timeouts on resident initial runtime connections",
		async () => {
			await new Promise<void>((resolve) => fixture.server.close(() => resolve()))
			fixture = await startFixture({ tasks: true })
			createMcpAdapter({
				config: { mcpServers: {}, settings: { autoAuth: false, directTools: false } },
				defaultProtocolVersion: "2026-07-28",
				initialRuntimeServers: { gateway: { url: fixture.url, lifecycle: "lazy", idleTimeout: 0 } },
				initialRuntimeDiscoveryTimeoutMs: DISCOVERY_TIMEOUT_MS,
			})(host.api)
			await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			await host.emit("input", {}, ctx)
			fixture.delayTaskGets(SLOWER_THAN_DISCOVERY_MS)
			const result = await callFixtureTool()
			expect(result.details?.error).toBeUndefined()
			expect(result.content.some((entry) => entry.text?.includes("PROJ-123"))).toBe(true)
			expect(fixture.counts["tasks/get"]).toBe(1)
		},
		SLOW_TEST_TIMEOUT_MS,
	)

	it(
		"does not apply runtime discovery timeout to a configured server with the same name",
		async () => {
			createMcpAdapter({
				config: {
					mcpServers: { gateway: { url: fixture.url, requestTimeoutMs: NORMAL_TIMEOUT_MS } },
					settings: { autoAuth: false, directTools: false },
				},
				initialRuntimeServers: { gateway: { url: `${fixture.url}/other` } },
				initialRuntimeDiscoveryTimeoutMs: DISCOVERY_TIMEOUT_MS,
			})(host.api)
			await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			fixture.delayLists(SLOWER_THAN_DISCOVERY_MS)
			await host.emit("input", {}, ctx)
			expect(await search()).toContain("atlassian_get_issue")
		},
		SLOW_TEST_TIMEOUT_MS,
	)
})
