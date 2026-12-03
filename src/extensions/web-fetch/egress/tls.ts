import net from "node:net"
import tls from "node:tls"
import { abortError } from "./errors.js"

export interface ConnectTLSOptions {
	/** Extra trusted CA, for tests. Production uses the default trust store. */
	ca?: string
	signal?: AbortSignal
}

/** Runs a TLS handshake over a socket from `dial()` and resolves when it completes. */
export async function connectTLS(
	rawSocket: net.Socket,
	host: string,
	{ ca, signal }: ConnectTLSOptions,
): Promise<tls.TLSSocket> {
	const socket = tls.connect({
		socket: rawSocket,
		// host is what the certificate is checked against. SNI must be a name, so an IP literal sends none.
		host,
		servername: net.isIP(host) ? undefined : host,
		ca,
		ALPNProtocols: ["http/1.1"],
	})

	await new Promise<void>((resolve, reject) => {
		const cleanup = () => {
			socket.off("secureConnect", onSecureConnect)
			socket.off("error", fail)
			socket.off("close", onClose)
			signal?.removeEventListener("abort", onAbort)
		}
		const fail = (error: Error) => {
			cleanup()
			socket.destroy()
			reject(error)
		}
		const onSecureConnect = () => {
			cleanup()
			resolve()
		}
		const onClose = () => fail(new Error("TLS socket closed before the handshake completed"))
		const onAbort = () => fail(abortError())
		socket.once("secureConnect", onSecureConnect)
		socket.once("error", fail)
		socket.once("close", onClose)
		signal?.addEventListener("abort", onAbort, { once: true })
		if (signal?.aborted) {
			onAbort()
			return
		}
		// A CONNECT tunnel is paused until its consumer installs handlers.
		rawSocket.resume()
	})
	return socket
}
