import net from "node:net"
import { describe, expect, it } from "vitest"
import { hostPort, pinnedAgent, requestTarget } from "./request-target.js"

describe("hostPort", () => {
	it("uses port 80 for http and 443 for https when the URL has none", () => {
		expect(hostPort(new URL("http://example.test/a"))).toEqual({ host: "example.test", port: 80 })
		expect(hostPort(new URL("https://example.test/a"))).toEqual({ host: "example.test", port: 443 })
	})

	it("keeps an explicit port", () => {
		expect(hostPort(new URL("http://example.test:8080/"))).toEqual({ host: "example.test", port: 8080 })
		expect(hostPort(new URL("https://example.test:8443/"))).toEqual({ host: "example.test", port: 8443 })
	})

	it("treats an explicit default port like no port", () => {
		expect(hostPort(new URL("http://example.test:80/"))).toEqual({ host: "example.test", port: 80 })
		expect(hostPort(new URL("https://example.test:443/"))).toEqual({ host: "example.test", port: 443 })
	})

	it("strips the brackets from an IPv6 literal", () => {
		expect(hostPort(new URL("http://[::1]/"))).toEqual({ host: "::1", port: 80 })
		expect(hostPort(new URL("https://[2001:db8::1]:8443/"))).toEqual({ host: "2001:db8::1", port: 8443 })
	})
})

describe("requestTarget", () => {
	it("uses origin form without a forward proxy", () => {
		expect(requestTarget(new URL("http://example.test/path?q=1#frag"), {})).toEqual({
			path: "/path?q=1",
			host: "example.test",
			proxyHeaders: {},
		})
	})

	it("uses a numeric absolute-form authority, original Host, and the proxy headers", () => {
		const headers = { "Proxy-Authorization": "Basic dXNlcjpwYXNz" }
		expect(
			requestTarget(new URL("http://example.test:8080/path?q=1"), {
				forwardProxy: { headers, originHost: "93.184.215.14" },
			}),
		).toEqual({
			path: "http://93.184.215.14:8080/path?q=1",
			host: "example.test:8080",
			proxyHeaders: headers,
		})
	})

	it("brackets a numeric IPv6 authority without changing the logical Host", () => {
		const target = requestTarget(new URL("http://example.test:8080/a"), {
			forwardProxy: { headers: {}, originHost: "2606:4700::1111" },
		})
		expect(target.path).toBe("http://[2606:4700::1111]:8080/a")
		expect(target.host).toBe("example.test:8080")
	})

	it("leaves the default port out of Host and the absolute-form target", () => {
		const target = requestTarget(new URL("http://example.test:80/"), {
			forwardProxy: { headers: {}, originHost: "93.184.215.14" },
		})
		expect(target.host).toBe("example.test")
		expect(target.path).toBe("http://93.184.215.14/")
		expect(requestTarget(new URL("https://example.test:443/"), {}).host).toBe("example.test")
	})

	it("keeps the brackets of an IPv6 literal in Host", () => {
		expect(requestTarget(new URL("http://[::1]:8080/"), {}).host).toBe("[::1]:8080")
	})

	it("sends / for a URL with an empty path", () => {
		expect(requestTarget(new URL("http://example.test"), {}).path).toBe("/")
	})
})

describe("pinnedAgent", () => {
	it("hands out the given socket", () => {
		const socket = new net.Socket()
		const agent = pinnedAgent(socket)
		try {
			expect(agent.createConnection({}, () => {})).toBe(socket)
		} finally {
			agent.destroy()
			socket.destroy()
		}
	})
})
