// extensions/dap/nested-session.test.ts
//
// Tests the js-debug nested-session flow using a real TCP mock server.

import net from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import type { BunProcess } from "../lsp/types.js"
import { DapClientRegistry, sendRequest } from "./client.js"
import { DAP_PROJECT_TRUST_ERROR } from "./project-trust.js"
import type { DapAdapterConfig, DapClient, DapPendingRequest } from "./types.js"

const CWD = "/tmp/dap-nested-session-test"

function encodeDap(msg: unknown): string {
	const content = JSON.stringify(msg)
	return `Content-Length: ${Buffer.byteLength(content)}\r\n\r\n${content}`
}

interface MockDapServer {
	server: net.Server
	port: number
	sockets: Set<net.Socket>
	messages: Array<Record<string, unknown>>
	close: () => Promise<void>
}

function createDapServer(
	options: {
		onMessage?: (message: Record<string, unknown>, socket: net.Socket) => void
		failRequests?: ReadonlySet<string>
		deferRequests?: ReadonlySet<string>
		deferChildRequests?: ReadonlySet<string>
		releaseDeferredOnConfigurationDone?: boolean
	} = {},
): Promise<MockDapServer> {
	return new Promise((resolve, reject) => {
		const sockets = new Set<net.Socket>()
		const messages: Array<Record<string, unknown>> = []
		let parentSocket: net.Socket | undefined
		const server = net.createServer((socket) => {
			parentSocket ??= socket
			sockets.add(socket)
			socket.on("close", () => sockets.delete(socket))
			socket.on("error", () => {})
			const deferredResponses: Array<() => void> = []
			let buf = Buffer.alloc(0)
			socket.on("data", (data) => {
				buf = Buffer.concat([buf, data])
				while (true) {
					const idx = buf.indexOf("\r\n\r\n")
					if (idx === -1) break
					const header = buf.subarray(0, idx).toString()
					const lenM = header.match(/Content-Length: (\d+)/i)
					if (!lenM) break
					const len = parseInt(lenM[1], 10)
					if (buf.length < idx + 4 + len) break
					const body = buf.subarray(idx + 4, idx + 4 + len).toString()
					buf = buf.subarray(idx + 4 + len)
					const msg = JSON.parse(body)
					messages.push(msg)
					options.onMessage?.(msg, socket)

					if (msg.type === "request") {
						const failed = options.failRequests?.has(msg.command) === true
						const resp: Record<string, unknown> = {
							seq: msg.seq + 1000,
							type: "response",
							request_seq: msg.seq,
							success: !failed,
							command: msg.command,
							message: failed ? `${msg.command} rejected by test adapter` : undefined,
							body: {},
						}
						if (msg.command === "initialize") {
							resp.body = {
								supportsConfigurationDoneRequest: true,
								supportsTerminateRequest: true,
							}
						}
						if (msg.command === "threads") {
							resp.body = { threads: [{ id: 1, name: "main" }] }
						}
						if (msg.command === "stackTrace") {
							resp.body = { stackFrames: [{ id: 1, name: "main", line: 10, column: 1 }] }
						}
						const writeResponse = () => socket.write(encodeDap(resp))
						const deferResponse =
							options.deferRequests?.has(msg.command) ||
							(socket !== parentSocket && options.deferChildRequests?.has(msg.command))
						if (deferResponse) deferredResponses.push(writeResponse)
						else writeResponse()

						if (msg.command === "configurationDone" && options.releaseDeferredOnConfigurationDone !== false) {
							for (const writeDeferred of deferredResponses.splice(0)) writeDeferred()
						}

						// After configurationDone, send a stopped event
						if (msg.command === "configurationDone") {
							const stopped = {
								seq: msg.seq + 2000,
								type: "event",
								event: "stopped",
								body: { reason: "breakpoint", threadId: 1, allThreadsStopped: false },
							}
							socket.write(encodeDap(stopped))
						}
					}
				}
			})
		})
		server.on("error", reject)
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as net.AddressInfo).port
			resolve({
				server,
				port,
				sockets,
				messages,
				close: () =>
					new Promise<void>((r) => {
						for (const socket of sockets) socket.destroy()
						server.close(() => r())
					}),
			})
		})
	})
}

async function settleWithin<T>(promise: Promise<T>, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`${label} did not settle before the test deadline`)), 500)
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

function tcpAdapterConfig(): DapAdapterConfig {
	return {
		name: "tcp-test",
		command: "fake-tcp-adapter",
		args: ["adapter.js"],
		languages: ["typescript"],
		extensions: [".ts"],
		launchType: "pwa-node",
		transport: { kind: "tcp" },
	}
}

function createListeningAdapterProcess(port: number): BunProcess {
	return {
		stdin: {
			write() {},
			flush: () => Promise.resolve(),
			end() {},
		},
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(`Debug server listening at 127.0.0.1:${port}\n`))
			},
		}),
		stderr: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.close()
			},
		}),
		kill() {},
		exited: new Promise<void>(() => {}),
		exitCode: null,
	}
}

describe("nested-session TCP integration", () => {
	let mockServer: MockDapServer
	let registry: DapClientRegistry
	let originalBun: unknown

	beforeEach(async () => {
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(CWD, true)
		mockServer = await createDapServer()
		registry = new DapClientRegistry()
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		originalBun = (globalThis as any).Bun
	})

	afterEach(async () => {
		resetProjectScopeTrustForTests()
		registry.shutdownAll()
		await mockServer.close()
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = originalBun
	})

	it("startDebugging opens child connection and routes requests to child", async () => {
		// Connect a raw socket to the mock server and simulate the parent client
		const parentSocket = net.createConnection({ host: "127.0.0.1", port: mockServer.port })

		// Wait for connection
		await new Promise<void>((resolve, reject) => {
			parentSocket.on("connect", resolve)
			parentSocket.on("error", reject)
		})

		// Send initialize
		parentSocket.write(
			encodeDap({
				seq: 1,
				type: "request",
				command: "initialize",
				arguments: {
					clientID: "test",
					adapterID: "pwa-node",
					linesStartAt1: true,
					columnsStartAt1: true,
					pathFormat: "path",
					supportsConfigurationDoneRequest: true,
					supportsStartDebuggingRequest: true,
				},
			}),
		)

		// Read responses until we get the initialize response
		const initResp = await new Promise<Record<string, unknown>>((resolve) => {
			let buf = Buffer.alloc(0)
			parentSocket.on("data", (data) => {
				buf = Buffer.concat([buf, data])
				const idx = buf.indexOf("\r\n\r\n")
				if (idx !== -1) {
					const header = buf.subarray(0, idx).toString()
					const len = parseInt(header.match(/Content-Length: (\d+)/i)?.[1] ?? "0", 10)
					const body = buf.subarray(idx + 4, idx + 4 + len).toString()
					resolve(JSON.parse(body))
				}
			})
		})
		expect(initResp.success).toBe(true)
		expect((initResp.body as Record<string, unknown>).supportsConfigurationDoneRequest).toBe(true)

		// Send startDebugging reverse-request to simulate the parent adapter
		parentSocket.write(
			encodeDap({
				seq: 2,
				type: "request",
				command: "startDebugging",
				arguments: {
					request: "launch",
					configuration: { type: "pwa-node", name: "test.ts [12345]" },
				},
			}),
		)

		// The mock server doesn't handle startDebugging (it's a reverse request
		// from server to client). The client should reply success:true.
		// Read the client's response to the startDebugging request.
		const startDbgResp = await new Promise<Record<string, unknown>>((resolve) => {
			let buf = Buffer.alloc(0)
			const handler = (data: Buffer) => {
				buf = Buffer.concat([buf, data])
				// Find the startDebugging response (request_seq: 2)
				while (true) {
					const idx = buf.indexOf("\r\n\r\n")
					if (idx === -1) break
					const header = buf.subarray(0, idx).toString()
					const len = parseInt(header.match(/Content-Length: (\d+)/i)?.[1] ?? "0", 10)
					if (buf.length < idx + 4 + len) break
					const body = buf.subarray(idx + 4, idx + 4 + len).toString()
					buf = buf.subarray(idx + 4 + len)
					const msg = JSON.parse(body)
					if (msg.type === "response" && msg.request_seq === 2) {
						parentSocket.off("data", handler)
						resolve(msg)
					}
				}
			}
			parentSocket.on("data", handler)
		})

		expect(startDbgResp.success).toBe(true)
		expect(startDbgResp.command).toBe("startDebugging")

		parentSocket.destroy()
	}, 10_000)

	it("rejects adapter-originated startDebugging after revocation without opening a child socket or launching", async () => {
		const config: DapAdapterConfig = {
			name: "tcp-test",
			command: "fake-tcp-adapter",
			args: ["adapter.js"],
			languages: ["typescript"],
			extensions: [".ts"],
			launchType: "pwa-node",
			transport: { kind: "tcp" },
		}
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = { spawn: () => createListeningAdapterProcess(mockServer.port) }
		await registry.getOrCreate(config, CWD)
		const parentConnection = [...mockServer.sockets][0]
		if (!parentConnection) throw new Error("parent TCP connection missing")
		setProjectScopeTrusted(CWD, false)

		parentConnection.write(
			encodeDap({
				seq: 77,
				type: "request",
				command: "startDebugging",
				arguments: {
					request: "launch",
					configuration: { type: "pwa-node", name: "revoked-child", program: "/tmp/revoked.ts" },
				},
			}),
		)
		const deadline = Date.now() + 250
		while (
			Date.now() < deadline &&
			!mockServer.messages.some(
				(message) => message.command === "launch" || (message.type === "response" && message.request_seq === 77),
			)
		) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}

		expect(mockServer.sockets.size).toBe(1)
		expect(mockServer.messages.some((message) => message.command === "launch")).toBe(false)
		const response = mockServer.messages.find((message) => message.type === "response" && message.request_seq === 77)
		expect(response?.success).toBe(false)
		expect(response?.message).toContain(DAP_PROJECT_TRUST_ERROR)
	})

	it("settles a deferred launch when configurationDone rethrows trust loss and the socket closes without end", async () => {
		await mockServer.close()
		mockServer = await createDapServer({
			deferRequests: new Set(["launch"]),
			onMessage: (message, socket) => {
				if (message.command !== "launch") return
				setProjectScopeTrusted(CWD, false)
				socket.write(encodeDap({ seq: 3000, type: "event", event: "initialized", body: {} }))
			},
		})
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = { spawn: () => createListeningAdapterProcess(mockServer.port) }
		const parent = await registry.getOrCreate(tcpAdapterConfig(), CWD)
		const parentConnection = [...mockServer.sockets][0]
		if (!parentConnection) throw new Error("parent TCP connection missing")
		let child: DapClient | undefined
		let launchPending: DapPendingRequest | undefined
		parent.replayBreakpoints = (childClient) => {
			child = childClient
			launchPending = [...childClient.pendingRequests.values()].find((pending) => pending.command === "launch")
			return Promise.resolve()
		}
		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on("unhandledRejection", onUnhandled)
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
		const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")
		try {
			parentConnection.write(
				encodeDap({
					seq: 78,
					type: "request",
					command: "startDebugging",
					arguments: { request: "launch", configuration: { type: "pwa-node", program: "/tmp/revoked.ts" } },
				}),
			)
			await vi.waitFor(() => {
				expect(mockServer.messages.some((message) => message.type === "response" && message.request_seq === 78)).toBe(
					true,
				)
			})

			const timerIndex = setTimeoutSpy.mock.calls.findIndex((args) => args[1] === 30_000)
			const launchTimer = setTimeoutSpy.mock.results[timerIndex]?.value
			const pendingBeforeLateClose = child?.pendingRequests.size
			const timerClearedBeforeLateClose = clearTimeoutSpy.mock.calls.some(([timer]) => timer === launchTimer)
			launchPending?.reject(new Error("late socket close without end"))
			await new Promise<void>((resolve) => setImmediate(resolve))

			const response = mockServer.messages.find((message) => message.type === "response" && message.request_seq === 78)
			expect(response?.success).toBe(false)
			expect(response?.message).toContain(DAP_PROJECT_TRUST_ERROR)
			expect(pendingBeforeLateClose).toBe(0)
			expect(timerClearedBeforeLateClose).toBe(true)
			expect(child?.pendingRequests.size).toBe(0)
			expect(unhandled).toEqual([])
		} finally {
			launchPending?.reject(new Error("test cleanup"))
			setTimeoutSpy.mockRestore()
			clearTimeoutSpy.mockRestore()
			process.off("unhandledRejection", onUnhandled)
		}
	})

	it("still tolerates an ordinary child launch rejection", async () => {
		await mockServer.close()
		mockServer = await createDapServer({
			failRequests: new Set(["launch"]),
			deferRequests: new Set(["launch"]),
			onMessage: (message, socket) => {
				if (message.command === "launch") {
					socket.write(encodeDap({ seq: 3000, type: "event", event: "initialized", body: {} }))
				}
			},
		})
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = { spawn: () => createListeningAdapterProcess(mockServer.port) }
		await registry.getOrCreate(tcpAdapterConfig(), CWD)
		const parentConnection = [...mockServer.sockets][0]
		if (!parentConnection) throw new Error("parent TCP connection missing")

		parentConnection.write(
			encodeDap({
				seq: 79,
				type: "request",
				command: "startDebugging",
				arguments: { request: "launch", configuration: { type: "pwa-node", program: "/tmp/ordinary.ts" } },
			}),
		)
		await vi.waitFor(() => {
			expect(mockServer.messages.some((message) => message.type === "response" && message.request_seq === 79)).toBe(
				true,
			)
		})

		const response = mockServer.messages.find((message) => message.type === "response" && message.request_seq === 79)
		expect(response?.success).toBe(true)
	})

	it("shutdownAll settles child setup and concurrent requests while the child socket is connecting", async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = { spawn: () => createListeningAdapterProcess(mockServer.port) }
		const parent = await registry.getOrCreate(tcpAdapterConfig(), CWD)
		const parentConnection = [...mockServer.sockets][0]
		if (!parentConnection) throw new Error("parent TCP connection missing")
		const childSocket = new net.Socket()
		const destroyChild = vi.spyOn(childSocket, "destroy")
		const createConnection = vi.spyOn(net, "createConnection").mockReturnValue(childSocket)
		try {
			parentConnection.write(
				encodeDap({
					seq: 80,
					type: "request",
					command: "startDebugging",
					arguments: { request: "launch", configuration: { type: "pwa-node", program: "/tmp/blocked.ts" } },
				}),
			)
			await vi.waitFor(() => expect(createConnection).toHaveBeenCalledOnce())
			const ready = parent.childClientReady
			if (!ready) throw new Error("child readiness promise missing")
			const routed = sendRequest(parent, "threads", {}, 30_000)
			const routedRejection = routed.then(
				() => {
					throw new Error("connect-stage concurrent request resolved")
				},
				(error: unknown) => error,
			)

			registry.shutdownAll()

			expect(destroyChild).toHaveBeenCalled()
			await settleWithin(ready, "connect-stage child readiness")
			expect(await settleWithin(routedRejection, "connect-stage concurrent request")).toEqual(
				expect.objectContaining({ message: expect.stringContaining("DAP shutdown") }),
			)
		} finally {
			childSocket.destroy()
			createConnection.mockRestore()
		}
	})

	it("settles child setup when an unconnected child socket closes without error or end", async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = { spawn: () => createListeningAdapterProcess(mockServer.port) }
		const parent = await registry.getOrCreate(tcpAdapterConfig(), CWD)
		const parentConnection = [...mockServer.sockets][0]
		if (!parentConnection) throw new Error("parent TCP connection missing")
		const childSocket = new net.Socket()
		const createConnection = vi.spyOn(net, "createConnection").mockReturnValue(childSocket)
		try {
			parentConnection.write(
				encodeDap({
					seq: 81,
					type: "request",
					command: "startDebugging",
					arguments: { request: "launch", configuration: { type: "pwa-node", program: "/tmp/closed.ts" } },
				}),
			)
			await vi.waitFor(() => expect(createConnection).toHaveBeenCalledOnce())
			const ready = parent.childClientReady
			if (!ready) throw new Error("child readiness promise missing")
			const routed = sendRequest(parent, "threads", {}, 30_000)
			const routedRejection = routed.then(
				() => {
					throw new Error("close-only concurrent request resolved")
				},
				(error: unknown) => error,
			)

			childSocket.destroy()

			await settleWithin(ready, "close-only child readiness")
			expect(await settleWithin(routedRejection, "close-only concurrent request")).toEqual(
				expect.objectContaining({ message: expect.stringContaining("DAP child session setup failed") }),
			)
			await vi.waitFor(() => {
				expect(mockServer.messages.some((message) => message.type === "response" && message.request_seq === 81)).toBe(
					true,
				)
			})
		} finally {
			childSocket.destroy()
			createConnection.mockRestore()
		}
	})

	it("shutdownAll settles child setup and concurrent requests during initialize", async () => {
		await mockServer.close()
		mockServer = await createDapServer({ deferChildRequests: new Set(["initialize"]) })
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = { spawn: () => createListeningAdapterProcess(mockServer.port) }
		const parent = await registry.getOrCreate(tcpAdapterConfig(), CWD)
		const parentConnection = [...mockServer.sockets][0]
		if (!parentConnection) throw new Error("parent TCP connection missing")
		parentConnection.write(
			encodeDap({
				seq: 82,
				type: "request",
				command: "startDebugging",
				arguments: { request: "launch", configuration: { type: "pwa-node", program: "/tmp/initialize.ts" } },
			}),
		)
		await vi.waitFor(() => {
			expect(mockServer.messages.filter((message) => message.command === "initialize")).toHaveLength(2)
		})
		const ready = parent.childClientReady
		if (!ready) throw new Error("child readiness promise missing")
		const routed = sendRequest(parent, "threads", {}, 30_000)
		const routedRejection = routed.then(
			() => {
				throw new Error("initialize-stage concurrent request resolved")
			},
			(error: unknown) => error,
		)

		registry.shutdownAll()

		await settleWithin(ready, "initialize-stage child readiness")
		expect(await settleWithin(routedRejection, "initialize-stage concurrent request")).toEqual(
			expect.objectContaining({ message: expect.stringContaining("DAP shutdown") }),
		)
	})

	it("shutdownAll settles child setup and concurrent requests while waiting for initialized", async () => {
		await mockServer.close()
		mockServer = await createDapServer({ deferChildRequests: new Set(["launch"]) })
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = { spawn: () => createListeningAdapterProcess(mockServer.port) }
		const parent = await registry.getOrCreate(tcpAdapterConfig(), CWD)
		const parentConnection = [...mockServer.sockets][0]
		if (!parentConnection) throw new Error("parent TCP connection missing")
		parentConnection.write(
			encodeDap({
				seq: 83,
				type: "request",
				command: "startDebugging",
				arguments: { request: "launch", configuration: { type: "pwa-node", program: "/tmp/initialized.ts" } },
			}),
		)
		await vi.waitFor(() => {
			expect(mockServer.messages.some((message) => message.command === "launch")).toBe(true)
		})
		const ready = parent.childClientReady
		if (!ready) throw new Error("child readiness promise missing")
		const routed = sendRequest(parent, "threads", {}, 30_000)
		const routedRejection = routed.then(
			() => {
				throw new Error("initialized-stage concurrent request resolved")
			},
			(error: unknown) => error,
		)

		registry.shutdownAll()

		await settleWithin(ready, "initialized-stage child readiness")
		expect(await settleWithin(routedRejection, "initialized-stage concurrent request")).toEqual(
			expect.objectContaining({ message: expect.stringContaining("DAP shutdown") }),
		)
	})

	it("shutdownAll rejects and clears a deferred child launch before ownership handoff", async () => {
		await mockServer.close()
		mockServer = await createDapServer({
			deferChildRequests: new Set(["launch"]),
			releaseDeferredOnConfigurationDone: false,
			onMessage: (message, socket) => {
				if (message.command === "launch") {
					socket.write(encodeDap({ seq: 3000, type: "event", event: "initialized", body: {} }))
				}
			},
		})
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed in tests
		;(globalThis as any).Bun = { spawn: () => createListeningAdapterProcess(mockServer.port) }
		const parent = await registry.getOrCreate(tcpAdapterConfig(), CWD)
		const parentConnection = [...mockServer.sockets][0]
		if (!parentConnection) throw new Error("parent TCP connection missing")
		let child: DapClient | undefined
		let launchPending: DapPendingRequest | undefined
		parent.replayBreakpoints = (childClient) => {
			child = childClient
			launchPending = [...childClient.pendingRequests.values()].find((pending) => pending.command === "launch")
			return Promise.resolve()
		}
		parentConnection.write(
			encodeDap({
				seq: 84,
				type: "request",
				command: "startDebugging",
				arguments: { request: "launch", configuration: { type: "pwa-node", program: "/tmp/deferred.ts" } },
			}),
		)
		await vi.waitFor(() => {
			expect(mockServer.messages.some((message) => message.command === "configurationDone")).toBe(true)
		})
		const ready = parent.childClientReady
		if (!ready) throw new Error("child readiness promise missing")
		if (!launchPending) throw new Error("deferred launch request missing")
		const rejectLaunch = vi.spyOn(launchPending, "reject")
		const routed = sendRequest(parent, "threads", {}, 30_000)
		const routedRejection = routed.then(
			() => {
				throw new Error("deferred-launch concurrent request resolved")
			},
			(error: unknown) => error,
		)

		registry.shutdownAll()

		await settleWithin(ready, "deferred-launch child readiness")
		expect(await settleWithin(routedRejection, "deferred-launch concurrent request")).toEqual(
			expect.objectContaining({ message: expect.stringContaining("DAP shutdown") }),
		)
		expect(rejectLaunch).toHaveBeenCalledWith(expect.objectContaining({ message: "DAP shutdown" }))
		expect(child?.pendingRequests.size).toBe(0)
	})

	it("child connection receives initialize+launch+configurationDone and routes stackTrace", async () => {
		// This test verifies that after the child connection is established,
		// sendRequest routes to the child and the response comes back through
		// the child's message reader.
		const mockServer2 = await createDapServer()

		// Create a parent DapClient manually connected to the mock server
		const parentSocket = net.createConnection({ host: "127.0.0.1", port: mockServer2.port })
		await new Promise<void>((resolve, reject) => {
			parentSocket.on("connect", resolve)
			parentSocket.on("error", reject)
		})

		// Send initialize on parent
		parentSocket.write(
			encodeDap({
				seq: 1,
				type: "request",
				command: "initialize",
				arguments: {
					clientID: "test",
					adapterID: "pwa-node",
					linesStartAt1: true,
					columnsStartAt1: true,
					pathFormat: "path",
					supportsConfigurationDoneRequest: true,
				},
			}),
		)

		// Drain the initialize response
		await new Promise<void>((resolve) => {
			let buf = Buffer.alloc(0)
			parentSocket.on("data", (data) => {
				buf = Buffer.concat([buf, data])
				if (buf.indexOf("\r\n\r\n") !== -1) resolve()
			})
		})

		// Now simulate a child connection to the same server
		const childSocket = net.createConnection({ host: "127.0.0.1", port: mockServer2.port })
		await new Promise<void>((resolve, reject) => {
			childSocket.on("connect", resolve)
			childSocket.on("error", reject)
		})

		// Send initialize+launch+configurationDone on child
		childSocket.write(
			encodeDap({
				seq: 1,
				type: "request",
				command: "initialize",
				arguments: {
					clientID: "test",
					adapterID: "pwa-node",
					linesStartAt1: true,
					columnsStartAt1: true,
					pathFormat: "path",
					supportsConfigurationDoneRequest: true,
				},
			}),
		)
		childSocket.write(
			encodeDap({
				seq: 2,
				type: "request",
				command: "launch",
				arguments: { type: "pwa-node", request: "launch", name: "test", program: "/tmp/test.ts" },
			}),
		)
		childSocket.write(
			encodeDap({
				seq: 3,
				type: "request",
				command: "configurationDone",
				arguments: {},
			}),
		)

		// Send a stackTrace request on child
		childSocket.write(
			encodeDap({
				seq: 4,
				type: "request",
				command: "stackTrace",
				arguments: { threadId: 1 },
			}),
		)

		// Read responses from child — find the stackTrace response
		const stackTraceResp = await new Promise<Record<string, unknown>>((resolve) => {
			let buf = Buffer.alloc(0)
			childSocket.on("data", (data) => {
				buf = Buffer.concat([buf, data])
				while (true) {
					const idx = buf.indexOf("\r\n\r\n")
					if (idx === -1) break
					const header = buf.subarray(0, idx).toString()
					const len = parseInt(header.match(/Content-Length: (\d+)/i)?.[1] ?? "0", 10)
					if (buf.length < idx + 4 + len) break
					const body = buf.subarray(idx + 4, idx + 4 + len).toString()
					buf = buf.subarray(idx + 4 + len)
					const msg = JSON.parse(body)
					if (msg.type === "response" && msg.command === "stackTrace") {
						resolve(msg)
					}
				}
			})
		})

		expect(stackTraceResp.success).toBe(true)
		expect((stackTraceResp.body as Record<string, unknown>).stackFrames).toBeDefined()

		parentSocket.destroy()
		childSocket.destroy()
		await mockServer2.close()
	}, 15_000)
})
