import http from "node:http"
import net from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import WebSocket, { WebSocketServer } from "ws"
import {
	type CountingServer,
	type FakeUpstreamProxy,
	listenOnLoopback,
	startCountingServer,
	startFakeUpstreamProxy,
} from "./__fixtures__/servers.js"
import { createTestNetwork, type TestNetwork } from "./__fixtures__/test-network.js"
import { TEST_TLS_CERT, TEST_TLS_KEY } from "./__fixtures__/tls.js"
import type { EgressPolicy } from "./policy.js"
import { type EgressProxy, type EgressProxyRegistration, startEgressProxy } from "./proxy.js"

const PUBLIC_ADDRESS = "93.184.215.14"
const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }
const PRIVATE_NETWORKS: EgressPolicy = { allowPrivateNetworks: true }

let network: TestNetwork
let publicServer: CountingServer
let internalServer: CountingServer
let publicHandler: http.RequestListener
let proxy: EgressProxy
let credentials: EgressProxyRegistration
let closers: Array<() => Promise<void>>

beforeEach(async () => {
	network = createTestNetwork()
	publicHandler = (_request, response) => response.end("ok")
	publicServer = await startCountingServer((request, response) => publicHandler(request, response))
	internalServer = await startCountingServer()
	network.setRecords("public.test", [PUBLIC_ADDRESS])
	network.route(PUBLIC_ADDRESS, 80, publicServer.port)
	network.route("127.0.0.1", internalServer.port, internalServer.port)
	proxy = await startEgressProxy({
		dial: { lookup: network.lookup, connect: network.connect, proxyEnv: {} },
	})
	credentials = proxy.register(PUBLIC_ONLY)
	closers = [internalServer.close, publicServer.close, () => proxy.stop()]
})

afterEach(async () => {
	for (const close of closers.reverse()) await close()
})

describe("egress proxy", () => {
	it("CONNECT to an allowed target tunnels bytes", async () => {
		const tunnel = await openConnect("public.test:80")
		expect(tunnel.status).toBe(200)

		tunnel.socket.write("GET /through-tunnel HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n")
		const response = await readSocket(tunnel.socket)

		expect(response).toContain("HTTP/1.1 200 OK")
		expect(response.endsWith("ok")).toBe(true)
		expect(publicServer.requests).toEqual(["GET /through-tunnel"])
	})

	it("CONNECT to a blocked target fails and the target receives nothing", async () => {
		const tunnel = await openConnect(`127.0.0.1:${internalServer.port}`)
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(403)
		expect(internalServer.connections).toBe(0)
	})

	it("absolute-form GET to an allowed target is forwarded", async () => {
		let forwardedHeaders: http.IncomingHttpHeaders = {}
		publicHandler = (request, response) => {
			forwardedHeaders = request.headers
			response.end("forwarded")
		}

		const response = await proxyRequest("http://public.test/hello?query=yes", {
			Connection: "keep-alive, x-hop",
			"X-Hop": "remove me",
			"Proxy-Connection": "keep-alive",
		})

		expect(response.status).toBe(200)
		expect(response.body).toBe("forwarded")
		expect(publicServer.requests).toEqual(["GET /hello?query=yes"])
		expect(forwardedHeaders["proxy-authorization"]).toBeUndefined()
		expect(forwardedHeaders["proxy-connection"]).toBeUndefined()
		expect(forwardedHeaders["x-hop"]).toBeUndefined()
	})

	it("absolute-form GET to a blocked target gets 403 and the target receives nothing", async () => {
		const response = await proxyRequest(`http://127.0.0.1:${internalServer.port}/private`)

		expect(response.status).toBe(403)
		expect(response.body).toBe("Blocked by web_fetch network policy.")
		expect(internalServer.connections).toBe(0)
	})

	it("ws:// through CONNECT reaches an allowed WebSocket server", async () => {
		const webSockets = await startEchoWebSocketServer()
		closers.push(webSockets.close)
		network.route(PUBLIC_ADDRESS, 80, webSockets.port)
		const tunnel = await openConnect("public.test:80")
		expect(tunnel.status).toBe(200)

		const socket = new WebSocket("ws://public.test/socket", { createConnection: () => tunnel.socket })
		const echoed = new Promise<string>((resolve, reject) => {
			socket.once("open", () => socket.send("hello through proxy"))
			socket.once("message", (message) => resolve(message.toString()))
			socket.once("error", reject)
		})
		tunnel.socket.resume()

		await expect(echoed).resolves.toBe("hello through proxy")
		await closeWebSocket(socket)
	})

	it("ws:// through CONNECT to a blocked target fails and the target receives nothing", async () => {
		const webSockets = await startEchoWebSocketServer()
		closers.push(webSockets.close)
		network.route("127.0.0.1", webSockets.port, webSockets.port)

		const tunnel = await openConnect(`127.0.0.1:${webSockets.port}`)
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(403)
		expect(webSockets.connections).toBe(0)
	})

	it("an absolute-form Upgrade request is refused and the target receives nothing", async () => {
		const response = await rawRequest(
			`GET http://public.test/socket HTTP/1.1\r\n` +
				`Host: public.test\r\n${authorizationHeader()}` +
				`Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
		)

		expect(response).toContain("HTTP/1.1 403 Forbidden")
		expect(publicServer.connections).toBe(0)
	})

	it("a request without credentials gets 407 with a Basic challenge", async () => {
		const tunnel = await openConnect("public.test:80", { credentials: false })
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(407)
		expect(tunnel.headers["proxy-authenticate"]).toBe('Basic realm="kimchi-web-fetch"')
		expect(network.connectCalls).toEqual([])
		expect(publicServer.connections).toBe(0)
	})

	it("a request with a wrong password gets 407 and the target receives nothing", async () => {
		const wrongCredentials = `Basic ${Buffer.from(`${credentials.username}:wrong-password`).toString("base64")}`
		const tunnel = await openConnect(`127.0.0.1:${internalServer.port}`, { credentials: wrongCredentials })
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(407)
		expect(tunnel.headers["proxy-authenticate"]).toBe('Basic realm="kimchi-web-fetch"')
		expect(network.connectCalls).toEqual([])
		expect(internalServer.connections).toBe(0)
	})

	it("stop releases the port", async () => {
		const port = proxy.port
		await proxy.stop()

		const replacement = net.createServer()
		await new Promise<void>((resolve, reject) => {
			replacement.once("error", reject)
			replacement.listen(port, "127.0.0.1", resolve)
		})
		await new Promise<void>((resolve, reject) => {
			replacement.close((error) => (error ? reject(error) : resolve()))
		})
	})

	it("listens on 127.0.0.1 only", async () => {
		const socket = net.connect({ host: "127.0.0.2", port: proxy.port })
		const result = await new Promise<"connected" | "unreachable">((resolve) => {
			socket.setTimeout(250, () => resolve("unreachable"))
			socket.once("connect", () => resolve("connected"))
			socket.once("error", () => resolve("unreachable"))
		})
		socket.destroy()

		expect(result).toBe("unreachable")
	})
})

describe("egress proxy registrations", () => {
	const internalTarget = () => `127.0.0.1:${internalServer.port}`
	const internalUrl = () => `http://127.0.0.1:${internalServer.port}/allowed`

	it("CONNECT: a strict registration blocks a private target", async () => {
		const strict = proxy.register(PUBLIC_ONLY)

		const tunnel = await openConnect(internalTarget(), { credentials: authorizationFor(strict) })
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(403)
		expect(internalServer.connections).toBe(0)
	})

	it("CONNECT: an allow-private registration reaches a private target", async () => {
		const optIn = proxy.register(PRIVATE_NETWORKS)

		const tunnel = await openConnect(internalTarget(), { credentials: authorizationFor(optIn) })
		expect(tunnel.status).toBe(200)
		tunnel.socket.write("GET /allowed HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
		const response = await readSocket(tunnel.socket)

		expect(response.endsWith("ok")).toBe(true)
		expect(internalServer.requests).toEqual(["GET /allowed"])
	})

	it("plain HTTP: a strict registration blocks a private target", async () => {
		const strict = proxy.register(PUBLIC_ONLY)

		const response = await proxyRequest(internalUrl(), {}, strict)

		expect(response.status).toBe(403)
		expect(internalServer.connections).toBe(0)
	})

	it("plain HTTP: an allow-private registration reaches a private target", async () => {
		const optIn = proxy.register(PRIVATE_NETWORKS)

		const response = await proxyRequest(internalUrl(), {}, optIn)

		expect(response.status).toBe(200)
		expect(response.body).toBe("ok")
		expect(internalServer.requests).toEqual(["GET /allowed"])
	})

	it("two live registrations each get their own policy, in either order", async () => {
		const optIn = proxy.register(PRIVATE_NETWORKS)
		const strict = proxy.register(PUBLIC_ONLY)

		const [strictTunnel, optInTunnel] = await Promise.all([
			openConnect(internalTarget(), { credentials: authorizationFor(strict) }),
			openConnect(internalTarget(), { credentials: authorizationFor(optIn) }),
		])
		strictTunnel.socket.destroy()
		optInTunnel.socket.destroy()
		const [strictHttp, optInHttp] = await Promise.all([
			proxyRequest(internalUrl(), {}, strict),
			proxyRequest(internalUrl(), {}, optIn),
		])

		expect(strictTunnel.status).toBe(403)
		expect(optInTunnel.status).toBe(200)
		expect(strictHttp.status).toBe(403)
		expect(optInHttp.status).toBe(200)
		expect(internalServer.requests).toEqual(["GET /allowed"])
	})

	it("keeps the policy the caller registered even if the caller's object changes later", async () => {
		const policy = { allowPrivateNetworks: false }
		const strict = proxy.register(policy)
		policy.allowPrivateNetworks = true

		const response = await proxyRequest(internalUrl(), {}, strict)

		expect(response.status).toBe(403)
	})

	it("released credentials get 407 on CONNECT and plain HTTP", async () => {
		const optIn = proxy.register(PRIVATE_NETWORKS)
		optIn.release()

		const tunnel = await openConnect(internalTarget(), { credentials: authorizationFor(optIn) })
		tunnel.socket.destroy()
		const response = await proxyRequest(internalUrl(), {}, optIn)

		expect(tunnel.status).toBe(407)
		expect(tunnel.headers["proxy-authenticate"]).toBe('Basic realm="kimchi-web-fetch"')
		expect(response.status).toBe(407)
		expect(network.connectCalls).toEqual([])
		expect(internalServer.connections).toBe(0)
	})

	it("releasing one registration leaves the others working", async () => {
		const released = proxy.register(PRIVATE_NETWORKS)
		const kept = proxy.register(PRIVATE_NETWORKS)
		released.release()

		const response = await proxyRequest(internalUrl(), {}, kept)

		expect(response.status).toBe(200)
	})

	it("release closes a tunnel that was opened before it", async () => {
		const optIn = proxy.register(PRIVATE_NETWORKS)
		const tunnel = await openConnect(internalTarget(), { credentials: authorizationFor(optIn) })
		expect(tunnel.status).toBe(200)
		const closed = new Promise<void>((resolve) => tunnel.socket.once("close", () => resolve()))
		tunnel.socket.resume()

		optIn.release()

		await closed
	})

	it("release is safe to call twice", () => {
		const optIn = proxy.register(PRIVATE_NETWORKS)
		optIn.release()
		expect(() => optIn.release()).not.toThrow()
	})

	it("unknown credentials get 407 on CONNECT and plain HTTP", async () => {
		const unknown = { username: "nobody", password: "guess", release() {} }

		const tunnel = await openConnect(internalTarget(), { credentials: authorizationFor(unknown) })
		tunnel.socket.destroy()
		const response = await proxyRequest(internalUrl(), {}, unknown)

		expect(tunnel.status).toBe(407)
		expect(response.status).toBe(407)
		expect(network.connectCalls).toEqual([])
	})

	it("the username of one registration with the password of another gets 407", async () => {
		const strict = proxy.register(PUBLIC_ONLY)
		const optIn = proxy.register(PRIVATE_NETWORKS)
		const mixed = { username: strict.username, password: optIn.password, release() {} }

		const response = await proxyRequest(internalUrl(), {}, mixed)

		expect(response.status).toBe(407)
		expect(internalServer.connections).toBe(0)
	})

	it("each registration gets fresh random credentials", () => {
		const first = proxy.register(PUBLIC_ONLY)
		const second = proxy.register(PUBLIC_ONLY)

		expect(first.username).not.toBe(second.username)
		expect(first.password).not.toBe(second.password)
		expect(first.password.length).toBeGreaterThanOrEqual(32)
	})
})

describe("egress proxy blocks per registration", () => {
	const loopbackBlock = { host: "127.0.0.1", address: "127.0.0.1", reason: "loopback", optInHelps: true }

	it("plain HTTP: records the block reason on the registration that made the request", async () => {
		const response = await proxyRequest(`http://127.0.0.1:${internalServer.port}/private`)

		expect(response.status).toBe(403)
		expect(credentials.blockFor("127.0.0.1")).toEqual(loopbackBlock)
	})

	it("CONNECT: records the block reason on the registration that made the request", async () => {
		const tunnel = await openConnect(`127.0.0.1:${internalServer.port}`)
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(403)
		expect(credentials.blockFor("127.0.0.1")).toEqual(loopbackBlock)
	})

	it("does not record a block on another registration", async () => {
		const other = proxy.register(PUBLIC_ONLY)

		const tunnel = await openConnect(`127.0.0.1:${internalServer.port}`)
		tunnel.socket.destroy()
		await proxyRequest(`http://127.0.0.1:${internalServer.port}/private`)

		expect(credentials.blockFor("127.0.0.1")).toEqual(loopbackBlock)
		expect(other.blockFor("127.0.0.1")).toBeUndefined()
	})

	it("an allowed request records no block", async () => {
		const response = await proxyRequest("http://public.test/")

		expect(response.status).toBe(200)
		expect(credentials.blockFor("public.test")).toBeUndefined()
	})

	it("returns no block for a host the registration never tried", async () => {
		await proxyRequest(`http://127.0.0.1:${internalServer.port}/private`)

		expect(credentials.blockFor("public.test")).toBeUndefined()
	})

	it("matches the host without case, trailing dot or IPv6 brackets", async () => {
		network.setRecords("internal.test", ["127.0.0.1"])
		network.setRecords("unique-local.test", ["fd00::abcd"])

		await proxyRequest(`http://internal.test:${internalServer.port}/private`)
		const tunnel = await openConnect("[fd00::abcd]:443")
		tunnel.socket.destroy()

		expect(credentials.blockFor("INTERNAL.TEST.")?.reason).toBe("loopback")
		expect(credentials.blockFor("[FD00::ABCD]")).toMatchObject({ host: "fd00::abcd", optInHelps: true })
		expect(credentials.blockFor("fd00::abcd")).toBeDefined()
	})

	it("keeps one block per host, and the newest one wins", async () => {
		network.setRecords("internal.test", (call) => (call === 1 ? ["127.0.0.1"] : ["10.0.0.1"]))

		await proxyRequest(`http://internal.test:${internalServer.port}/first`)
		expect(credentials.blockFor("internal.test")?.address).toBe("127.0.0.1")
		await proxyRequest(`http://internal.test:${internalServer.port}/second`)

		expect(credentials.blockFor("internal.test")).toMatchObject({ address: "10.0.0.1", reason: "private network" })
	})

	it("keeps the block for a host after more than 64 other hosts were blocked", async () => {
		const navigation = await proxyRequest(`http://127.0.0.1:${internalServer.port}/page`)
		for (let index = 0; index < 70; index += 1) {
			const tunnel = await openConnect(`10.0.0.${index + 1}:443`)
			tunnel.socket.destroy()
		}

		expect(navigation.status).toBe(403)
		expect(credentials.blockFor("127.0.0.1")).toEqual(loopbackBlock)
		expect(credentials.blockFor("10.0.0.70")?.host).toBe("10.0.0.70")
	}, 20_000)

	it("at the limit of 256 hosts, ignores a new host and keeps the first block", async () => {
		const navigation = await proxyRequest(`http://127.0.0.1:${internalServer.port}/page`)
		await blockUniqueHosts(255)
		expect(credentials.blockFor(privateHost(254))).toBeDefined()

		const tunnel = await openConnect("10.200.0.1:443")
		tunnel.socket.destroy()

		expect(navigation.status).toBe(403)
		expect(tunnel.status).toBe(403)
		expect(credentials.blockFor("10.200.0.1")).toBeUndefined()
		expect(credentials.blockFor("127.0.0.1")).toEqual(loopbackBlock)
	}, 20_000)

	it("at the limit of 256 hosts, still updates a host it already has", async () => {
		network.setRecords("internal.test", (call) => (call === 1 ? ["127.0.0.1"] : ["10.250.0.1"]))
		await proxyRequest(`http://internal.test:${internalServer.port}/first`)
		await blockUniqueHosts(255)

		await proxyRequest(`http://internal.test:${internalServer.port}/second`)

		expect(credentials.blockFor("internal.test")).toMatchObject({ address: "10.250.0.1", reason: "private network" })
	}, 20_000)

	it("drops the blocks on release", async () => {
		const registration = proxy.register(PUBLIC_ONLY)
		await proxyRequest(`http://127.0.0.1:${internalServer.port}/private`, {}, registration)
		expect(registration.blockFor("127.0.0.1")).toEqual(loopbackBlock)

		registration.release()

		expect(registration.blockFor("127.0.0.1")).toBeUndefined()
	})
})

describe("egress proxy release while a request is in flight", () => {
	let lookupStarted: Promise<void>
	let openLookup: () => void

	beforeEach(async () => {
		let markStarted = () => {}
		lookupStarted = new Promise((resolve) => {
			markStarted = resolve
		})
		const lookupOpened = new Promise<void>((resolve) => {
			openLookup = resolve
		})
		await proxy.stop()
		proxy = await startEgressProxy({
			dial: {
				lookup: async (hostname) => {
					markStarted()
					await lookupOpened
					return await network.lookup(hostname)
				},
				connect: network.connect,
				proxyEnv: {},
			},
		})
		closers.push(() => proxy.stop())
	})

	it("plain HTTP: release during the dial closes the client and the target gets no request", async () => {
		const registration = proxy.register(PUBLIC_ONLY)
		const outcome = proxyRequest("http://public.test/late", {}, registration).then(
			(response) => `answered ${response.status}`,
			(error: Error) => error.message,
		)
		await lookupStarted

		registration.release()
		openLookup()

		expect(await outcome).toBe("socket hang up")
		expect(publicServer.requests).toEqual([])
	})

	it("CONNECT: release during the dial closes the client without a 200", async () => {
		const registration = proxy.register(PUBLIC_ONLY)
		const socket = net.connect({ host: "127.0.0.1", port: proxy.port })
		let received = ""
		socket.setEncoding("latin1")
		socket.on("data", (chunk) => {
			received += chunk
		})
		const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
		socket.write(
			`CONNECT public.test:80 HTTP/1.1\r\nHost: public.test:80\r\n` +
				`Proxy-Authorization: ${authorizationFor(registration)}\r\n\r\n`,
		)
		await lookupStarted

		registration.release()
		openLookup()
		await closed

		expect(received).toBe("")
		expect(publicServer.requests).toEqual([])
	})

	it("a block that ends after release is not recorded", async () => {
		network.setRecords("internal.test", ["127.0.0.1"])
		const registration = proxy.register(PUBLIC_ONLY)
		const outcome = proxyRequest(`http://internal.test:${internalServer.port}/late`, {}, registration).then(
			(response) => `answered ${response.status}`,
			(error: Error) => error.message,
		)
		await lookupStarted

		registration.release()
		openLookup()
		await outcome

		expect(registration.blockFor("internal.test")).toBeUndefined()
		expect(internalServer.connections).toBe(0)
	})

	it("plain HTTP: release while the target is answering closes the client", async () => {
		openLookup()
		let targetGotRequest = () => {}
		const requestArrived = new Promise<void>((resolve) => {
			targetGotRequest = resolve
		})
		// The target never answers, so only release can end the request.
		publicHandler = () => targetGotRequest()
		const registration = proxy.register(PUBLIC_ONLY)
		const outcome = proxyRequest("http://public.test/slow", {}, registration).then(
			(response) => `answered ${response.status}`,
			(error: Error) => error.message,
		)
		await requestArrived

		registration.release()

		expect(await outcome).toBe("socket hang up")
	})
})

describe("egress proxy truncated upstream responses", () => {
	// Sends a proxied GET to http://public.test/truncated. Resolves when the client response
	// closes, errors or aborts, so it does not wait for a full body. Rejects after 2 s.
	async function awaitClientClose(registration: Pick<EgressProxyRegistration, "username" | "password">): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error("client response not closed within 2000 ms")), 2000)
		})
		try {
			await Promise.race([clientClosed(registration), timeout])
		} finally {
			clearTimeout(timer)
		}
	}

	function clientClosed(registration: Pick<EgressProxyRegistration, "username" | "password">): Promise<void> {
		return new Promise<void>((resolve) => {
			const req = http.request(
				{
					host: "127.0.0.1",
					port: proxy.port,
					method: "GET",
					path: "http://public.test/truncated",
					headers: { "Proxy-Authorization": authorizationFor(registration) },
					agent: false,
				},
				(res) => {
					res.once("close", resolve)
					res.once("aborted", resolve)
					res.resume()
				},
			)
			req.once("error", () => resolve())
			req.end()
		})
	}

	it("plain HTTP: an upstream FIN after a short fixed-length body ends the client response", async () => {
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Length": "100" })
			response.write("short", () => {
				response.socket?.destroy()
			})
		}

		const registration = proxy.register(PUBLIC_ONLY)
		try {
			await awaitClientClose(registration)

			// The registration's credentials must still work after truncation.
			publicHandler = (_request, response) => response.end("ok")
			const followUp = await proxyRequest("http://public.test/follow-up", {}, registration)
			expect(followUp.status).toBe(200)
		} finally {
			registration.release()
		}
	})

	it("plain HTTP: an upstream RST after a short fixed-length body ends the client response", async () => {
		publicHandler = (_request, response) => {
			response.writeHead(200, { "Content-Length": "100" })
			response.write("short", () => {
				response.socket?.resetAndDestroy()
			})
		}

		const registration = proxy.register(PUBLIC_ONLY)
		try {
			await awaitClientClose(registration)

			// The registration's credentials must still work after truncation.
			publicHandler = (_request, response) => response.end("ok")
			const followUp = await proxyRequest("http://public.test/follow-up", {}, registration)
			expect(followUp.status).toBe(200)
		} finally {
			registration.release()
		}
	})
})

describe("egress proxy cancels pending dials", () => {
	const BLACKHOLE = "93.184.215.99"
	let hung: net.Socket[]
	let hungWaiters: Array<() => void>

	beforeEach(async () => {
		hung = []
		hungWaiters = []
		network.setRecords("blackhole.test", [BLACKHOLE])
		await proxy.stop()
		proxy = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: (target) => {
					if (target.host !== BLACKHOLE) return network.connect(target)
					// An unconnected socket never emits connect or error, like a blackholed address.
					const socket = new net.Socket()
					hung.push(socket)
					for (const wake of hungWaiters.splice(0)) wake()
					return socket
				},
				proxyEnv: {},
			},
		})
		credentials = proxy.register(PUBLIC_ONLY)
		closers.push(() => proxy.stop())
	})

	async function waitForHung(count: number): Promise<void> {
		while (hung.length < count) await new Promise<void>((resolve) => hungWaiters.push(resolve))
	}

	it("CONNECT: release aborts the pending dial and closes the client quietly", async () => {
		const registration = proxy.register(PUBLIC_ONLY)
		const client = await openRawConnect("blackhole.test:443", registration)
		await waitForHung(1)

		registration.release()
		await client.closed

		expect(hung[0]?.destroyed).toBe(true)
		expect(client.received()).toBe("")
		expect(registration.blockFor("blackhole.test")).toBeUndefined()
	})

	it("CONNECT: a client reset during the dial aborts the dial and raises no uncaught error", async () => {
		const uncaught: unknown[] = []
		const onUncaught = (error: unknown) => uncaught.push(error)
		process.on("uncaughtException", onUncaught)
		try {
			const client = await openRawConnect("blackhole.test:443", credentials)
			await waitForHung(1)

			client.socket.resetAndDestroy()

			await vi.waitFor(() => expect(hung[0]?.destroyed).toBe(true))
			expect(uncaught).toEqual([])
		} finally {
			process.off("uncaughtException", onUncaught)
		}
	})

	it("plain HTTP: a client that disconnects during the dial aborts the dial", async () => {
		const registration = proxy.register(PUBLIC_ONLY)
		const socket = net.connect({ host: "127.0.0.1", port: proxy.port })
		socket.on("error", () => {})
		socket.write(
			`GET http://blackhole.test/ HTTP/1.1\r\nHost: blackhole.test\r\n` +
				`Proxy-Authorization: ${authorizationFor(registration)}\r\n\r\n`,
		)
		await waitForHung(1)

		socket.destroy()

		await vi.waitFor(() => expect(hung[0]?.destroyed).toBe(true))
	})

	it("plain HTTP: release aborts the pending dial and closes the client without a status", async () => {
		const registration = proxy.register(PUBLIC_ONLY)
		const outcome = proxyRequest("http://blackhole.test/", {}, registration).then(
			(response) => `answered ${response.status}`,
			(error: Error) => error.message,
		)
		await waitForHung(1)

		registration.release()

		expect(await outcome).toBe("socket hang up")
		expect(hung[0]?.destroyed).toBe(true)
	})

	it("release leaves the pending dials of another registration running", async () => {
		const released = proxy.register(PUBLIC_ONLY)
		const kept = proxy.register(PUBLIC_ONLY)
		const releasedClient = await openRawConnect("blackhole.test:443", released)
		await waitForHung(1)
		const keptClient = await openRawConnect("blackhole.test:443", kept)
		await waitForHung(2)

		released.release()
		await releasedClient.closed

		expect(hung[0]?.destroyed).toBe(true)
		expect(hung[1]?.destroyed).toBe(false)
		expect(keptClient.isClosed()).toBe(false)
		keptClient.socket.destroy()
	})

	it("stop aborts pending dials", async () => {
		const client = await openRawConnect("blackhole.test:443", credentials)
		await waitForHung(1)

		await proxy.stop()
		await client.closed

		expect(hung[0]?.destroyed).toBe(true)
	})
})

describe("egress proxy behind an upstream proxy", () => {
	let upstream: FakeUpstreamProxy

	beforeEach(async () => {
		upstream = await startFakeUpstreamProxy()
		closers.push(upstream.close)
		upstream.route("public.test", internalServer.port)
		upstream.route(PUBLIC_ADDRESS, publicServer.port)
		await proxy.stop()
		proxy = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: {
					httpProxy: `http://user:pass@127.0.0.1:${upstream.port}`,
					httpsProxy: `http://user:pass@127.0.0.1:${upstream.port}`,
				},
			},
		})
		credentials = proxy.register(PUBLIC_ONLY)
		closers.push(() => proxy.stop())
	})

	it("tunnels a plain http request upstream with numeric CONNECT and original Host", async () => {
		let received: http.IncomingHttpHeaders = {}
		publicHandler = (request, response) => {
			received = request.headers
			response.writeHead(received.host === "public.test" ? 200 : 404)
			response.end(received.host === "public.test" ? "forwarded" : "wrong host")
		}

		const response = await proxyRequest("http://public.test/hello?query=yes")

		expect(response.status).toBe(200)
		expect(response.body).toBe("forwarded")
		expect(received.host).toBe("public.test")
		expect(upstream.connects).toEqual([`${PUBLIC_ADDRESS}:80`])
		expect(upstream.forwards).toEqual([])
		// The upstream proxy gets its own credentials, never the browser's local ones.
		expect(upstream.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
		expect(publicServer.requests).toEqual(["GET /hello?query=yes"])
		expect(internalServer.connections).toBe(0)
		expect(internalServer.requests).toEqual([])
		expect(received["proxy-authorization"]).toBeUndefined()
	})

	it("uses the validated hostname upstream when policy.proxyHostnameConnect is set", async () => {
		let received: http.IncomingHttpHeaders = {}
		publicHandler = (request, response) => {
			received = request.headers
			response.writeHead(received.host === "public.test" ? 200 : 404)
			response.end(received.host === "public.test" ? "forwarded" : "wrong host")
		}
		const registration = proxy.register({ ...PUBLIC_ONLY, proxyHostnameConnect: true })
		try {
			upstream.route("public.test", publicServer.port)
			const response = await proxyRequest("http://public.test/hello?query=yes", {}, registration)

			expect(response.status).toBe(200)
			expect(response.body).toBe("forwarded")
			expect(received.host).toBe("public.test")
			expect(upstream.connects).toEqual(["public.test:80"])
			expect(upstream.forwards).toEqual([])
		} finally {
			registration.release()
		}
	})

	it("CONNECTs to the validated hostname upstream when policy.proxyHostnameConnect is set", async () => {
		const registration = proxy.register({ ...PUBLIC_ONLY, proxyHostnameConnect: true })
		try {
			const tunnel = await openConnectTo(proxy.port, "public.test:443", registration)
			tunnel.socket.destroy()

			expect(tunnel.status).toBe(200)
			expect(upstream.connects).toEqual(["public.test:443"])
		} finally {
			registration.release()
		}
	})

	it("keeps a non-default port in numeric CONNECT and the origin Host", async () => {
		let receivedHost: string | undefined
		publicHandler = (request, response) => {
			receivedHost = request.headers.host
			response.writeHead(receivedHost === "public.test:8080" ? 200 : 404)
			response.end(receivedHost === "public.test:8080" ? "ok" : "wrong host")
		}

		const response = await proxyRequest("http://public.test:8080/p")

		expect(response.status).toBe(200)
		expect(receivedHost).toBe("public.test:8080")
		expect(upstream.connects).toEqual([`${PUBLIC_ADDRESS}:8080`])
		expect(upstream.forwards).toEqual([])
	})

	it("fails closed when the upstream refuses plain HTTP CONNECT without using the hostname route", async () => {
		upstream.respondWith(403)
		upstream.route("public.test", internalServer.port)

		const response = await proxyRequest("http://public.test/")

		expect(response.status).toBe(502)
		// A refused route is a network failure, not a proxy configuration error.
		expect(credentials.proxyErrorFor("public.test")).toBeUndefined()
		expect(upstream.connects).toEqual([`${PUBLIC_ADDRESS}:80`])
		expect(upstream.forwards).toEqual([])
		expect(publicServer.connections).toBe(0)
		expect(internalServer.connections).toBe(0)
	})

	it("blocks a plain http target whose local DNS answer is private; the upstream proxy receives nothing", async () => {
		network.setRecords("inward.test", ["10.0.0.5"])

		const response = await proxyRequest("http://inward.test/")

		expect(response.status).toBe(403)
		expect(upstream.connections).toBe(0)
	})

	it("plain HTTP: fails closed when local DNS fails and never contacts the upstream or its hostname route", async () => {
		upstream.route("corp.test", internalServer.port)

		const response = await proxyRequest("http://corp.test/")

		expect(response.status).toBe(502)
		expect(credentials.dialFailureFor("corp.test")).toBe("dns")
		expect(credentials.uncheckedHosts()).toEqual([])
		expect(upstream.connections).toBe(0)
		expect(upstream.forwards).toEqual([])
		expect(internalServer.connections).toBe(0)
	})

	it("CONNECT: fails closed when local DNS fails and never contacts the upstream or its hostname route", async () => {
		upstream.route("corp.test", internalServer.port)

		const tunnel = await openConnect("corp.test:443")
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(502)
		expect(credentials.dialFailureFor("corp.test")).toBe("dns")
		expect(credentials.uncheckedHosts()).toEqual([])
		expect(upstream.connections).toBe(0)
		expect(upstream.connects).toEqual([])
		expect(internalServer.connections).toBe(0)
	})

	it("rejects mixed public and private answers without using the upstream's public route", async () => {
		network.setRecords("mixed.test", [PUBLIC_ADDRESS, "10.0.0.5"])
		upstream.route("mixed.test", internalServer.port)
		upstream.route(PUBLIC_ADDRESS, publicServer.port)

		const response = await proxyRequest("http://mixed.test/")

		expect(response.status).toBe(403)
		expect(upstream.connections).toBe(0)
		expect(publicServer.connections).toBe(0)
		expect(internalServer.connections).toBe(0)
	})

	it("does not mark successfully checked forwarding as unchecked", async () => {
		await proxyRequest("http://public.test/")

		expect(credentials.uncheckedHosts()).toEqual([])
	})

	it("still uses CONNECT upstream for a browser CONNECT", async () => {
		const tunnel = await openConnect("public.test:443")
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(200)
		expect(upstream.connects).toEqual([`${PUBLIC_ADDRESS}:443`])
		expect(upstream.forwards).toEqual([])
		expect(internalServer.connections).toBe(0)
	})
})

describe("Host on forwarded requests", () => {
	it("sets Host from the absolute-form target, not from the client's Host header", async () => {
		let host: string | undefined
		publicHandler = (request, response) => {
			host = request.headers.host
			response.end("ok")
		}

		await proxyRequest("http://public.test/", { Host: "spoofed.test" })

		expect(host).toBe("public.test")
	})
})

describe("User-Agent passthrough", () => {
	it("forwards the browser's own User-Agent unchanged and adds none", async () => {
		let received: http.IncomingMessage | undefined
		publicHandler = (request, response) => {
			received = request
			response.end("ok")
		}

		await proxyRequest("http://public.test/", { "User-Agent": "Mozilla/5.0 Test" })

		expect(received?.headers["user-agent"]).toBe("Mozilla/5.0 Test")
		expect(
			received?.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "user-agent"),
		).toHaveLength(1)
	})

	it("does not add a User-Agent when the browser sends none", async () => {
		let received: http.IncomingHttpHeaders = {}
		publicHandler = (request, response) => {
			received = request.headers
			response.end("ok")
		}

		await proxyRequest("http://public.test/")

		expect(received["user-agent"]).toBeUndefined()
	})
})

describe("egress proxy dial failures", () => {
	async function closedPort(): Promise<number> {
		const server = net.createServer()
		const port = await listenOnLoopback(server)
		await new Promise<void>((resolve) => server.close(() => resolve()))
		return port
	}

	async function proxyWithConnect(connect: () => net.Socket): Promise<EgressProxy> {
		const p = await startEgressProxy({ dial: { lookup: network.lookup, connect, proxyEnv: {} } })
		closers.push(() => p.stop())
		return p
	}

	function socketFailingWith(code: string): net.Socket {
		const socket = new net.Socket()
		queueMicrotask(() => socket.destroy(Object.assign(new Error(`connect ${code}`), { code })))
		return socket
	}

	it("records a DNS failure for an absolute-form request and answers 502", async () => {
		const response = await proxyRequest("http://missing.test/")

		expect(response.status).toBe(502)
		expect(credentials.dialFailureFor("missing.test")).toBe("dns")
	})

	it("records a DNS failure for CONNECT and answers 502", async () => {
		const tunnel = await openConnect("missing.test:443")
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(502)
		expect(credentials.dialFailureFor("missing.test")).toBe("dns")
	})

	it("looks up the failure with any letter case", async () => {
		await proxyRequest("http://missing.test/")

		expect(credentials.dialFailureFor("MISSING.test")).toBe("dns")
	})

	it("records a refused connection", async () => {
		network.route(PUBLIC_ADDRESS, 80, await closedPort())

		const response = await proxyRequest("http://public.test/")

		expect(response.status).toBe(502)
		expect(credentials.dialFailureFor("public.test")).toBe("refused")
	})

	it("records a reset during the dial", async () => {
		const p = await proxyWithConnect(() => socketFailingWith("ECONNRESET"))
		const reg = p.register(PUBLIC_ONLY)
		const tunnel = await openConnectTo(p.port, "public.test:443", reg)
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(502)
		expect(reg.dialFailureFor("public.test")).toBe("reset")
	})

	it("records nothing for an error the native path does not name either", async () => {
		const p = await proxyWithConnect(() => socketFailingWith("EHOSTUNREACH"))
		const reg = p.register(PUBLIC_ONLY)
		const tunnel = await openConnectTo(p.port, "public.test:443", reg)
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(502)
		expect(reg.dialFailureFor("public.test")).toBeUndefined()
	})

	it("records nothing when the site itself answers 502", async () => {
		publicHandler = (_request, response) => {
			response.writeHead(502)
			response.end("from the site")
		}

		const response = await proxyRequest("http://public.test/")

		expect(response).toEqual({ status: 502, body: "from the site" })
		expect(credentials.dialFailureFor("public.test")).toBeUndefined()
	})

	it("records nothing for a blocked host", async () => {
		const response = await proxyRequest(`http://127.0.0.1:${internalServer.port}/private`)

		expect(response.status).toBe(403)
		expect(credentials.dialFailureFor("127.0.0.1")).toBeUndefined()
	})

	it("forgets an absolute-form failure after a dial to the host connects", async () => {
		await proxyRequest("http://late.test/")
		expect(credentials.dialFailureFor("late.test")).toBe("dns")
		network.setRecords("late.test", [PUBLIC_ADDRESS])

		const response = await proxyRequest("http://late.test/")

		expect(response.status).toBe(200)
		expect(credentials.dialFailureFor("late.test")).toBeUndefined()
	})

	it("forgets a CONNECT failure after a tunnel to the host connects", async () => {
		const failed = await openConnect("late.test:80")
		failed.socket.destroy()
		expect(credentials.dialFailureFor("late.test")).toBe("dns")
		network.setRecords("late.test", [PUBLIC_ADDRESS])

		const tunnel = await openConnect("late.test:80")
		tunnel.socket.destroy()

		expect(tunnel.status).toBe(200)
		expect(credentials.dialFailureFor("late.test")).toBeUndefined()
	})

	it("release drops recorded dial failures", async () => {
		await proxyRequest("http://missing.test/")

		credentials.release()

		expect(credentials.dialFailureFor("missing.test")).toBeUndefined()
	})

	it("another registration does not see the dial failure", async () => {
		const other = proxy.register(PUBLIC_ONLY)

		await proxyRequest("http://missing.test/")

		expect(other.dialFailureFor("missing.test")).toBeUndefined()
	})

	it("at the limit of 256 hosts, ignores a new host and keeps the first failure", async () => {
		for (let index = 0; index < 256; index += 1) await proxyRequest(`http://missing-${index}.test/`)

		await proxyRequest("http://one-more.test/")

		expect(credentials.dialFailureFor("missing-0.test")).toBe("dns")
		expect(credentials.dialFailureFor("missing-255.test")).toBe("dns")
		expect(credentials.dialFailureFor("one-more.test")).toBeUndefined()
	}, 20_000)
})

describe("egress proxy with a broken upstream proxy setting", () => {
	// These tests create their own proxies and do not use the outer proxy variable.
	function requestViaProxy(
		port: number,
		url: string,
		reg: Pick<EgressProxyRegistration, "username" | "password">,
	): Promise<{ status: number; body: string }> {
		return new Promise((resolve, reject) => {
			const req = http.request(
				{
					host: "127.0.0.1",
					port,
					method: "GET",
					path: url,
					headers: { "Proxy-Authorization": authorizationFor(reg) },
					agent: false,
				},
				(res) => {
					let body = ""
					res.setEncoding("utf8")
					res.on("data", (chunk: string) => {
						body += chunk
					})
					res.once("end", () => resolve({ status: res.statusCode ?? 0, body }))
				},
			)
			req.once("error", reject)
			req.end()
		})
	}

	async function connectViaProxy(
		port: number,
		target: string,
		reg: Pick<EgressProxyRegistration, "username" | "password">,
	): Promise<{ socket: net.Socket; status: number; headers: Record<string, string> }> {
		const socket = net.connect({ host: "127.0.0.1", port })
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve)
			socket.once("error", reject)
		})
		const auth = authorizationFor(reg)
		socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${auth}\r\n\r\n`)
		return readResponseHead(socket)
	}

	it("plain HTTP: an unsupported proxy scheme gets 502 and records the error", async () => {
		const p = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: { httpProxy: "socks5://user:secret@proxy.example:1080", httpProxySource: "HTTP_PROXY" },
			},
		})
		const reg = p.register(PUBLIC_ONLY)
		try {
			const response = await requestViaProxy(p.port, "http://public.test/", reg)

			expect(response.status).toBe(502)
			const proxyError = reg.proxyErrorFor("public.test")
			expect(proxyError).toBeDefined()
			expect(proxyError).toContain("HTTP_PROXY")
			expect(proxyError).toContain("unsupported proxy scheme")
			expect(proxyError).not.toContain("secret")
			expect(proxyError).not.toContain("user")
			expect(proxyError).not.toContain("proxy.example")
		} finally {
			await p.stop()
		}
	})

	it("CONNECT: tunnels through an https:// upstream proxy", async () => {
		const upstream = await startFakeUpstreamProxy({ tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } })
		closers.push(upstream.close)
		upstream.route("public.test", internalServer.port)
		upstream.route(PUBLIC_ADDRESS, publicServer.port)
		// The test certificate names public.test, so the upstream proxy uses that name.
		network.route("public.test", 8443, upstream.port)
		const p = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: { httpsProxy: "https://public.test:8443", httpsProxySource: "HTTPS_PROXY" },
				proxyTls: { ca: TEST_TLS_CERT },
			},
		})
		const reg = p.register(PUBLIC_ONLY)
		try {
			const tunnel = await connectViaProxy(p.port, "public.test:443", reg)
			expect(tunnel.status).toBe(200)
			tunnel.socket.write("GET /through-tls-proxy HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n")
			const response = await readSocket(tunnel.socket)

			expect(response).toContain("ok")
			expect(upstream.connects).toEqual([`${PUBLIC_ADDRESS}:443`])
			expect(publicServer.requests).toEqual(["GET /through-tls-proxy"])
		} finally {
			await p.stop()
		}
	})

	it("plain HTTP: tunnels through an https:// upstream proxy with numeric CONNECT", async () => {
		const upstream = await startFakeUpstreamProxy({ tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } })
		closers.push(upstream.close)
		upstream.route("public.test", internalServer.port)
		upstream.route(PUBLIC_ADDRESS, publicServer.port)
		// The test certificate names public.test, so the upstream proxy uses that name.
		network.route("public.test", 8443, upstream.port)
		const p = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: { httpProxy: "https://user:pass@public.test:8443", httpProxySource: "HTTP_PROXY" },
				proxyTls: { ca: TEST_TLS_CERT },
			},
		})
		const reg = p.register(PUBLIC_ONLY)
		try {
			const response = await requestViaProxy(p.port, "http://public.test/through-tls-proxy", reg)

			expect(response.status).toBe(200)
			expect(response.body).toBe("ok")
			expect(upstream.connects).toEqual([`${PUBLIC_ADDRESS}:80`])
			expect(upstream.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
			expect(upstream.forwards).toEqual([])
			expect(publicServer.requests).toEqual(["GET /through-tls-proxy"])
		} finally {
			await p.stop()
		}
	})

	it("CONNECT: an untrusted https:// upstream proxy fails the tunnel and records the error", async () => {
		const upstream = await startFakeUpstreamProxy({ tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } })
		closers.push(upstream.close)
		network.route("public.test", 8443, upstream.port)
		const p = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: { httpsProxy: "https://user:secret@public.test:8443", httpsProxySource: "HTTPS_PROXY" },
			},
		})
		const reg = p.register(PUBLIC_ONLY)
		try {
			const tunnel = await connectViaProxy(p.port, "public.test:443", reg)
			tunnel.socket.destroy()

			expect(tunnel.status).toBe(502)
			const proxyError = reg.proxyErrorFor("public.test")
			expect(proxyError).toMatch(/^The TLS connection to the proxy in HTTPS_PROXY failed: /)
			expect(proxyError).not.toContain("secret")
			expect(upstream.connects).toEqual([])
		} finally {
			await p.stop()
		}
	})

	it("CONNECT: malformed proxy credentials fail the tunnel and record the error", async () => {
		const p = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: { httpsProxy: "http://us%zzer:pw@127.0.0.1:1", httpsProxySource: "HTTPS_PROXY" },
			},
		})
		const reg = p.register(PUBLIC_ONLY)
		try {
			const tunnel = await connectViaProxy(p.port, "public.test:443", reg)
			tunnel.socket.destroy()

			expect(tunnel.status).toBe(502)
			const proxyError = reg.proxyErrorFor("public.test")
			expect(proxyError).toBeDefined()
			expect(proxyError).toContain("HTTPS_PROXY")
			expect(proxyError).toContain("percent-encoding")
			expect(proxyError).not.toContain("pw")
		} finally {
			await p.stop()
		}
	})

	it("a proxy error is not recorded after release", async () => {
		let release = () => {}
		const p = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: {
					get httpProxy() {
						// Run release before the rejected dial resumes the proxy's catch block.
						queueMicrotask(release)
						return "socks5://user:secret@proxy.example:1080"
					},
					httpProxySource: "HTTP_PROXY",
				},
			},
		})
		const reg = p.register(PUBLIC_ONLY)
		release = () => reg.release()
		try {
			const outcome = requestViaProxy(p.port, "http://public.test/", reg).then(
				(response) => `answered ${response.status}`,
				(error: Error) => error.message,
			)

			expect(await outcome).toBe("socket hang up")
			expect(reg.proxyErrorFor("public.test")).toBeUndefined()
		} finally {
			await p.stop()
		}
	})

	it("release drops recorded proxy errors", async () => {
		const p = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: { httpProxy: "socks5://user:secret@proxy.example:1080", httpProxySource: "HTTP_PROXY" },
			},
		})
		const reg = p.register(PUBLIC_ONLY)
		try {
			await requestViaProxy(p.port, "http://public.test/", reg)
			expect(reg.proxyErrorFor("public.test")).toBeDefined()

			reg.release()

			expect(reg.proxyErrorFor("public.test")).toBeUndefined()
		} finally {
			await p.stop()
		}
	})

	it("another registration does not see the proxy error", async () => {
		const p = await startEgressProxy({
			dial: {
				lookup: network.lookup,
				connect: network.connect,
				proxyEnv: { httpProxy: "socks5://user:secret@proxy.example:1080", httpProxySource: "HTTP_PROXY" },
			},
		})
		const reg1 = p.register(PUBLIC_ONLY)
		const reg2 = p.register(PUBLIC_ONLY)
		try {
			await requestViaProxy(p.port, "http://public.test/", reg1)

			expect(reg1.proxyErrorFor("public.test")).toBeDefined()
			expect(reg2.proxyErrorFor("public.test")).toBeUndefined()
		} finally {
			reg1.release()
			reg2.release()
			await p.stop()
		}
	})
})

function authorizationFor(registration: Pick<EgressProxyRegistration, "username" | "password">): string {
	return `Basic ${Buffer.from(`${registration.username}:${registration.password}`).toString("base64")}`
}

function authorizationValue(): string {
	return authorizationFor(credentials)
}

function authorizationHeader(): string {
	return `Proxy-Authorization: ${authorizationValue()}\r\n`
}

async function blockUniqueHosts(count: number): Promise<void> {
	for (let index = 0; index < count; index += 1) {
		const tunnel = await openConnect(`${privateHost(index)}:443`)
		tunnel.socket.destroy()
	}
}

function privateHost(index: number): string {
	return `10.0.${Math.floor(index / 250)}.${(index % 250) + 1}`
}

/** Sends CONNECT without waiting for a response head, for dials that never finish. */
async function openRawConnect(
	target: string,
	registration: Pick<EgressProxyRegistration, "username" | "password">,
): Promise<{ socket: net.Socket; closed: Promise<void>; received(): string; isClosed(): boolean }> {
	const socket = net.connect({ host: "127.0.0.1", port: proxy.port })
	let received = ""
	let isClosed = false
	socket.setEncoding("latin1")
	socket.on("data", (chunk) => {
		received += chunk
	})
	socket.on("error", () => {})
	const closed = new Promise<void>((resolve) =>
		socket.once("close", () => {
			isClosed = true
			resolve()
		}),
	)
	await new Promise<void>((resolve) => socket.once("connect", () => resolve()))
	socket.write(
		`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${authorizationFor(registration)}\r\n\r\n`,
	)
	return { socket, closed, received: () => received, isClosed: () => isClosed }
}

async function proxyRequest(
	target: string,
	headers: http.OutgoingHttpHeaders = {},
	registration: Pick<EgressProxyRegistration, "username" | "password"> = credentials,
): Promise<{ status: number; body: string }> {
	return await new Promise((resolve, reject) => {
		const request = http.request(
			{
				host: "127.0.0.1",
				port: proxy.port,
				method: "GET",
				path: target,
				headers: { ...headers, "Proxy-Authorization": authorizationFor(registration) },
				agent: false,
			},
			(response) => {
				let body = ""
				response.setEncoding("utf8")
				response.on("data", (chunk) => {
					body += chunk
				})
				response.once("end", () => resolve({ status: response.statusCode ?? 0, body }))
			},
		)
		request.once("error", reject)
		request.end()
	})
}

async function openConnectTo(
	port: number,
	target: string,
	registration: Pick<EgressProxyRegistration, "username" | "password">,
): Promise<{ socket: net.Socket; status: number; headers: Record<string, string> }> {
	const socket = net.connect({ host: "127.0.0.1", port })
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve)
		socket.once("error", reject)
	})
	socket.write(
		`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${authorizationFor(registration)}\r\n\r\n`,
	)
	return await readResponseHead(socket)
}

async function openConnect(
	target: string,
	options?: { credentials?: false | string },
): Promise<{ socket: net.Socket; status: number; headers: Record<string, string> }> {
	const socket = net.connect({ host: "127.0.0.1", port: proxy.port })
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve)
		socket.once("error", reject)
	})
	const credentials = options?.credentials === false ? "" : (options?.credentials ?? authorizationValue())
	const authorization = credentials === "" ? "" : `Proxy-Authorization: ${credentials}\r\n`
	socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authorization}\r\n`)
	return await readResponseHead(socket)
}

async function readResponseHead(
	socket: net.Socket,
): Promise<{ socket: net.Socket; status: number; headers: Record<string, string> }> {
	return await new Promise((resolve, reject) => {
		let buffer = Buffer.alloc(0)
		socket.on("data", onData)
		socket.once("error", onError)

		function cleanup() {
			socket.off("data", onData)
			socket.off("error", onError)
		}
		function onError(error: Error) {
			cleanup()
			reject(error)
		}
		function onData(chunk: Buffer) {
			buffer = Buffer.concat([buffer, chunk])
			const headEnd = buffer.indexOf("\r\n\r\n")
			if (headEnd === -1) return
			cleanup()
			const lines = buffer.subarray(0, headEnd).toString("latin1").split("\r\n")
			const status = Number(lines[0]?.split(" ")[1])
			const headers: Record<string, string> = {}
			for (const line of lines.slice(1)) {
				const colon = line.indexOf(":")
				if (colon !== -1) headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim()
			}
			const remainder = buffer.subarray(headEnd + 4)
			socket.pause()
			if (remainder.length > 0) socket.unshift(remainder)
			resolve({ socket, status, headers })
		}
	})
}

async function readSocket(socket: net.Socket): Promise<string> {
	return await new Promise((resolve, reject) => {
		let data = ""
		socket.setEncoding("utf8")
		socket.on("data", (chunk) => {
			data += chunk
		})
		socket.once("end", () => resolve(data))
		socket.once("error", reject)
		socket.resume()
	})
}

async function rawRequest(requestText: string): Promise<string> {
	const socket = net.connect({ host: "127.0.0.1", port: proxy.port })
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve)
		socket.once("error", reject)
	})
	socket.write(requestText)
	return await readSocket(socket)
}

async function startEchoWebSocketServer(): Promise<{ port: number; connections: number; close(): Promise<void> }> {
	const sockets = new Set<net.Socket>()
	let connections = 0
	const server = http.createServer()
	const webSockets = new WebSocketServer({ noServer: true })
	webSockets.on("connection", (socket) => {
		socket.on("message", (message) => socket.send(message))
	})
	server.on("upgrade", (request, socket, head) => {
		webSockets.handleUpgrade(request, socket, head, (webSocket) => {
			webSockets.emit("connection", webSocket, request)
		})
	})
	server.on("connection", (socket) => {
		connections += 1
		sockets.add(socket)
		socket.once("close", () => sockets.delete(socket))
	})
	const port = await listenOnLoopback(server)
	return {
		port,
		get connections() {
			return connections
		},
		async close() {
			for (const client of webSockets.clients) client.terminate()
			for (const socket of sockets) socket.destroy()
			await new Promise<void>((resolve, reject) => {
				webSockets.close((error) => (error ? reject(error) : resolve()))
			})
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
			})
		},
	}
}

async function closeWebSocket(socket: WebSocket): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		socket.once("close", () => resolve())
		socket.once("error", reject)
		socket.close()
	})
}
