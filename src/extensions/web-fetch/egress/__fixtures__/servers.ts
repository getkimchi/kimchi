import http from "node:http"
import https from "node:https"
import net from "node:net"
import tls from "node:tls"
import { TEST_TLS_CERT, TEST_TLS_KEY } from "./tls.js"

export interface CountingServer {
	port: number
	requests: string[]
	/** SNI names after completed TLS handshakes. Always empty for plain HTTP. */
	servernames: Array<string | false | null>
	/** SNI names from ClientHello, including handshakes rejected by the client. */
	clientHelloServernames: string[]
	connections: number
	close(): Promise<void>
}

export async function startCountingServer(
	handler?: http.RequestListener,
	options?: { tls?: boolean },
): Promise<CountingServer> {
	const requests: string[] = []
	const servernames: Array<string | false | null> = []
	const clientHelloServernames: string[] = []
	let connections = 0
	const sockets = new Set<net.Socket>()
	const requestHandler: http.RequestListener = handler ?? ((_request, response) => response.end("ok"))
	const server = options?.tls
		? https.createServer(
				{
					key: TEST_TLS_KEY,
					cert: TEST_TLS_CERT,
					SNICallback(servername, callback) {
						clientHelloServernames.push(servername)
						callback(null, tls.createSecureContext({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }))
					},
				},
				requestHandler,
			)
		: http.createServer(requestHandler)

	server.on("request", (request) => {
		requests.push(`${request.method} ${request.url}`)
	})
	server.on("connection", (socket) => {
		connections += 1
		sockets.add(socket)
		socket.on("close", () => sockets.delete(socket))
	})
	server.on("secureConnection", (socket: tls.TLSSocket) => servernames.push(socket.servername))

	const port = await listenOnLoopback(server)

	return {
		port,
		requests,
		servernames,
		clientHelloServernames,
		get connections() {
			return connections
		},
		// Destroying every tracked socket also ends idle keep-alive and open TLS connections, so close never hangs.
		async close() {
			for (const socket of sockets) socket.destroy()
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
			})
		},
	}
}

/** Listens on an OS-chosen 127.0.0.1 port and returns it. */
export async function listenOnLoopback(server: net.Server): Promise<number> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject)
			resolve()
		})
	})
	const address = server.address()
	if (address === null || typeof address === "string") throw new Error("Test server has no TCP port")
	return address.port
}

export function proxyUrl(port: number): string {
	return `http://127.0.0.1:${port}`
}

export interface ForwardedRequest {
	/** The request target as the proxy received it, for example "http://plain.test/path". */
	target: string
	/** Header names in lower case. */
	headers: Record<string, string>
}

export interface FakeUpstreamProxy {
	port: number
	connects: string[]
	authHeaders: string[]
	/** Absolute-form requests. The proxy rewrites Host from the URL and forwards in origin form. */
	forwards: ForwardedRequest[]
	/** Every connection the proxy accepted. */
	readonly connections: number
	route(name: string, loopbackPort: number): void
	respondWith(status: number): void
	close(): Promise<void>
}

/** With `tls`, the proxy speaks TLS to its clients, like an https:// proxy URL expects. */
export async function startFakeUpstreamProxy(options: { tls?: tls.TlsOptions } = {}): Promise<FakeUpstreamProxy> {
	const connects: string[] = []
	const authHeaders: string[] = []
	const forwards: ForwardedRequest[] = []
	let connections = 0
	const routes = new Map<string, number>()
	const sockets = new Set<net.Socket>()
	const tunnelSockets = new Set<net.Socket>()
	let forcedStatus: number | undefined

	const onConnection = (socket: net.Socket) => {
		connections += 1
		sockets.add(socket)
		socket.on("close", () => sockets.delete(socket))
		let buffer = Buffer.alloc(0)
		let handled = false

		socket.on("data", (chunk) => {
			if (handled) return
			buffer = Buffer.concat([buffer, chunk])
			const headEnd = buffer.indexOf("\r\n\r\n")
			if (headEnd === -1) return
			handled = true

			const head = buffer.subarray(0, headEnd).toString("latin1")
			const [requestLine = "", ...headerLines] = head.split("\r\n")
			const absolute = /^([A-Z]+) (http:\/\/\S+) HTTP\/1\.1$/.exec(requestLine)
			if (absolute) {
				forward(socket, absolute[1], absolute[2], headerLines, buffer.subarray(headEnd + 4))
				return
			}
			const match = /^CONNECT (\S+) HTTP\/1\.1$/.exec(requestLine)
			if (!match) {
				socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
				return
			}

			const target = match[1]
			connects.push(target)
			const authorization = headerLines.find((line) => /^Proxy-Authorization:/i.test(line))
			authHeaders.push(authorization?.slice(authorization.indexOf(":") + 1).trim() ?? "")

			const lastColon = target.lastIndexOf(":")
			const name = lastColon === -1 ? target : target.slice(0, lastColon)
			const loopbackPort = routes.get(name)
			const status = forcedStatus ?? (loopbackPort === undefined ? 502 : 200)
			if (status !== 200) {
				socket.end(`HTTP/1.1 ${status} ${reasonPhrase(status)}\r\nConnection: close\r\n\r\n`)
				return
			}
			if (loopbackPort === undefined) {
				socket.end("HTTP/1.1 200 Connection Established\r\n\r\n")
				return
			}

			openTunnel(socket, loopbackPort, (upstream) => {
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
				const leftover = buffer.subarray(headEnd + 4)
				if (leftover.length > 0) upstream.write(leftover)
			})
		})
	}
	const server = options.tls ? tls.createServer(options.tls, onConnection) : net.createServer(onConnection)

	function forward(socket: net.Socket, method: string, target: string, headerLines: string[], body: Buffer): void {
		const headers: Record<string, string> = {}
		for (const line of headerLines) {
			const colon = line.indexOf(":")
			if (colon !== -1) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
		}
		forwards.push({ target, headers })
		const url = new URL(target)
		const loopbackPort = routes.get(url.hostname)
		const status = forcedStatus ?? (loopbackPort === undefined ? 502 : 200)
		if (loopbackPort === undefined || status !== 200) {
			socket.end(`HTTP/1.1 ${status} ${reasonPhrase(status)}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
			return
		}
		// RFC 9112 section 3.2.2 requires a proxy to ignore the received Host for absolute-form and
		// replace it with the request-target authority. Keep proxy credentials to the proxy too.
		const forwardedHeaders = headerLines.filter((line) => !/^(?:proxy-|host:)/i.test(line))
		openTunnel(socket, loopbackPort, (upstream) => {
			upstream.write(
				`${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\n${forwardedHeaders.join("\r\n")}\r\n\r\n`,
			)
			if (body.length > 0) upstream.write(body)
		})
	}

	// The first bytes must go out before the pipes start, so each caller writes them in onConnect.
	function openTunnel(socket: net.Socket, loopbackPort: number, onConnect: (upstream: net.Socket) => void): void {
		const upstream = net.connect({ host: "127.0.0.1", port: loopbackPort })
		tunnelSockets.add(upstream)
		upstream.on("close", () => tunnelSockets.delete(upstream))
		upstream.on("error", () => socket.destroy())
		upstream.on("connect", () => {
			onConnect(upstream)
			socket.pipe(upstream)
			upstream.pipe(socket)
		})
	}

	const port = await listenOnLoopback(server)

	return {
		port,
		connects,
		authHeaders,
		forwards,
		get connections() {
			return connections
		},
		route(name, loopbackPort) {
			routes.set(name, loopbackPort)
		},
		respondWith(status) {
			forcedStatus = status
		},
		async close() {
			for (const socket of [...sockets, ...tunnelSockets]) socket.destroy()
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
			})
		},
	}
}

function reasonPhrase(status: number): string {
	switch (status) {
		case 407:
			return "Proxy Authentication Required"
		case 502:
			return "Bad Gateway"
		default:
			return "Error"
	}
}
