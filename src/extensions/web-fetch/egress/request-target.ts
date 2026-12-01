import http from "node:http"
import type net from "node:net"
import type { DialResult } from "./dialer.js"

/** The socket host (no IPv6 brackets) and port for an http: or https: URL. */
export function hostPort(url: URL): { host: string; port: number } {
	const host = url.hostname.replace(/^\[|\]$/g, "")
	const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port)
	return { host, port }
}

export interface RequestTarget {
	/** Origin form, or absolute form when the socket reaches a forward proxy. */
	path: string
	/** Host header value. URL.host already leaves out a default port. */
	host: string
	/** Headers the forward proxy needs, such as its Proxy-Authorization. */
	proxyHeaders: Record<string, string>
}

export function requestTarget(url: URL, dialed: Pick<DialResult, "forwardProxy">): RequestTarget {
	const path = `${url.pathname}${url.search}`
	if (dialed.forwardProxy === undefined) return { path, host: url.host, proxyHeaders: {} }
	// A forward proxy needs the absolute URL to know where to send the request.
	return { path: `${url.protocol}//${url.host}${path}`, host: url.host, proxyHeaders: dialed.forwardProxy.headers }
}

/** A fresh Agent pins the request to the checked socket without pooling or Node's own DNS lookup. */
export function pinnedAgent(socket: net.Socket): http.Agent {
	const agent = new http.Agent({ keepAlive: false })
	agent.createConnection = () => socket
	return agent
}
