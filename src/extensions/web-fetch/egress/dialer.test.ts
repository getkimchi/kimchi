import net from "node:net"
import tls from "node:tls"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ProxyConfigError } from "../../../http/proxy-env.js"
import { ADDRESS_TABLE } from "./__fixtures__/address-table.js"
import { rejectionOf, sleep } from "./__fixtures__/promises.js"
import {
	type CountingServer,
	listenOnLoopback,
	proxyUrl,
	startCountingServer,
	startFakeUpstreamProxy,
} from "./__fixtures__/servers.js"
import { createTestNetwork, type TestNetwork } from "./__fixtures__/test-network.js"
import { TEST_TLS_CERT, TEST_TLS_KEY } from "./__fixtures__/tls.js"
import { connectChecked, type DialOptions, type DialTarget, dial } from "./dialer.js"
import { EgressBlockedError } from "./errors.js"
import type { EgressPolicy } from "./policy.js"

const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }
const PRIVATE_NETWORKS: EgressPolicy = { allowPrivateNetworks: true }
const HOSTNAME_CONNECT: EgressPolicy = { ...PUBLIC_ONLY, proxyHostnameConnect: true }
const NAME_RECORDS: Record<string, string> = {
	localhost: "127.0.0.1",
	"foo.localhost": "127.0.0.1",
	"printer.local": "127.0.0.1",
	"metadata.google.internal": "169.254.169.254",
}

let network: TestNetwork
let sink: CountingServer
let closers: Array<() => Promise<void>>

beforeEach(async () => {
	network = createTestNetwork()
	sink = await startCountingServer()
	closers = [sink.close]
	for (const host of ["plain.test", "secure.test", "payload.test", "refused.test"]) {
		network.setRecords(host, ["93.184.215.14"])
	}
})

afterEach(async () => {
	for (const close of closers.reverse()) await close()
})

for (const { label, policy, outcome } of [
	{ label: "public-only", policy: PUBLIC_ONLY, outcome: "publicOnly" as const },
	{ label: "private-networks opt-in", policy: PRIVATE_NETWORKS, outcome: "optIn" as const },
]) {
	describe(label, () => {
		it.each(ADDRESS_TABLE)("dial agrees with the policy for $host", async (row) => {
			const canonicalHost = canonical(row.host)
			const resolvedAddress = net.isIP(canonicalHost) === 0 ? NAME_RECORDS[row.host] : canonicalHost
			if (net.isIP(canonicalHost) === 0) {
				network.setRecords(row.host, [resolvedAddress])
			}
			network.route(resolvedAddress, 80, sink.port)

			const pending = dial(httpTarget(row.host), directOptions({ policy }))
			if (row[outcome] === "block") {
				const error = await rejectionOf(pending)
				expect(error).toBeInstanceOf(EgressBlockedError)
				if (policy === PUBLIC_ONLY) {
					expect((error as EgressBlockedError).block.reason).toBe(row.reason)
				}
				expect(network.connectCalls).toEqual([])
				expect(sink.connections).toBe(0)
				return
			}

			const { socket } = await pending
			socket.destroy()
			expect(network.connectCalls).toHaveLength(1)
		})
	})
}

it("checks literal IP hosts without DNS", async () => {
	network.route("93.184.215.14", 80, sink.port)
	const { socket } = await dial(httpTarget("93.184.215.14"), directOptions())
	socket.destroy()
	expect(network.lookupCalls).toEqual([])
})

it("blocks a host where one of several A/AAAA records is private", async () => {
	network.setRecords("mixed.test", ["93.184.215.14", "10.0.0.5"])
	network.route("93.184.215.14", 80, sink.port)
	network.route("10.0.0.5", 80, sink.port)
	const error = await rejectionOf(dial(httpTarget("mixed.test"), directOptions()))
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect((error as EgressBlockedError).block.address).toBe("10.0.0.5")
	expect(network.connectCalls).toEqual([])
	expect(sink.connections).toBe(0)
})

it("connects to the address it checked", async () => {
	network.setRecords("pinned.test", ["93.184.215.14"])
	network.route("93.184.215.14", 80, sink.port)
	const { socket } = await dial(httpTarget("pinned.test"), directOptions())
	socket.destroy()
	expect(network.lookupCalls).toHaveLength(1)
	expect(network.connectCalls[0]?.host).toBe("93.184.215.14")
})

it("a DNS failure gives a DNS error, not a blocked error", async () => {
	const error = await rejectionOf(dial(httpTarget("unknown.test"), directOptions()))
	expect(error).toMatchObject({ code: "ENOTFOUND" })
	expect(error).not.toBeInstanceOf(EgressBlockedError)
})

it("an empty DNS answer gives a DNS error", async () => {
	network.setRecords("empty.test", [])
	const error = await rejectionOf(dial(httpTarget("empty.test"), directOptions()))
	expect(error).toMatchObject({ code: "ENOTFOUND" })
	expect(error).not.toBeInstanceOf(EgressBlockedError)
})

it("a hostname rule blocks before DNS", async () => {
	network.setRecords("localhost", ["127.0.0.1"])
	network.route("127.0.0.1", 80, sink.port)
	const error = await rejectionOf(dial(httpTarget("localhost"), directOptions()))
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.lookupCalls).toEqual([])
	expect(network.connectCalls).toEqual([])
	expect(sink.connections).toBe(0)
})

it("an allowed hostname rule still checks the resolved addresses", async () => {
	network.setRecords("foo.localhost", ["169.254.169.254"])
	network.route("169.254.169.254", 80, sink.port)
	const error = await rejectionOf(dial(httpTarget("foo.localhost"), directOptions({ policy: PRIVATE_NETWORKS })))
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.connectCalls).toEqual([])
	expect(sink.connections).toBe(0)
})

it("with the opt-in, blocks a name that resolves to a cloud metadata address", async () => {
	network.setRecords("metadata-v6.test", ["fd00:ec2::254"])
	network.setRecords("metadata-v4.test", ["100.100.100.200"])
	network.route("fd00:ec2::254", 80, sink.port)
	network.route("100.100.100.200", 80, sink.port)
	for (const host of ["metadata-v6.test", "metadata-v4.test"]) {
		const error = await rejectionOf(dial(httpTarget(host), directOptions({ policy: PRIVATE_NETWORKS })))
		expect(error).toBeInstanceOf(EgressBlockedError)
		expect((error as EgressBlockedError).block.reason).toBe("cloud metadata")
	}
	expect(network.connectCalls).toEqual([])
	expect(sink.connections).toBe(0)
})

it("abort destroys the pending connection", async () => {
	const pendingSocket = new net.Socket()
	const controller = new AbortController()
	const pending = dial(
		httpTarget("pending.test"),
		directOptions({
			lookup: async () => [{ address: "93.184.215.14", family: 4 }],
			connect: () => {
				queueMicrotask(() => controller.abort())
				return pendingSocket
			},
			signal: controller.signal,
		}),
	)
	const error = await rejectionOf(pending)
	expect(error).toBeInstanceOf(DOMException)
	expect(error).toMatchObject({ name: "AbortError" })
	expect(pendingSocket.destroyed).toBe(true)
})

it("with an upstream proxy, blocks when local DNS answers with a private address", async () => {
	const proxy = await startProxy()
	network.setRecords("mixed.test", ["93.184.215.14", "10.0.0.5"])
	network.route("93.184.215.14", 443, sink.port)
	network.route("10.0.0.5", 443, sink.port)
	const error = await rejectionOf(dial(httpsTarget("mixed.test"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) })))
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.connectCalls).toEqual([])
	expect(sink.connections).toBe(0)
	expect(proxy.connects).toEqual([])
})

it("with an upstream proxy and the private-network opt-in, still rejects a link-local answer in a mixed set", async () => {
	const proxy = await startProxy()
	network.setRecords("mixed.test", ["93.184.215.14", "169.254.169.254"])
	const error = await rejectionOf(
		dial(httpsTarget("mixed.test"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) }, { policy: PRIVATE_NETWORKS })),
	)
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.connectCalls).toEqual([])
	expect(proxy.connections).toBe(0)
	expect(sink.connections).toBe(0)
})

it("with an upstream proxy, fails closed when local DNS fails", async () => {
	const proxy = await startProxy()
	proxy.route("corp-only.test", sink.port)
	const error = await rejectionOf(
		dial(httpsTarget("corp-only.test"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) })),
	)
	expect(error).toMatchObject({ code: "ENOTFOUND" })
	expect(network.connectCalls).toEqual([])
	expect(proxy.connections).toBe(0)
	expect(proxy.connects).toEqual([])
	expect(sink.connections).toBe(0)
})

it("preserves payload sent with the CONNECT response", async () => {
	const proxy = await startPayloadProxy()
	const { socket } = await dial(httpsTarget("payload.test"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) }))
	const received = new Promise<string>((resolve, reject) => {
		let payload = ""
		socket.setEncoding("utf8")
		socket.on("data", (chunk) => {
			payload += chunk
		})
		socket.once("end", () => resolve(payload))
		socket.once("error", reject)
		socket.resume()
	})
	await expect(received).resolves.toBe("EARLYLATE")
})

it("with an upstream proxy, applies hostname rules when local DNS fails", async () => {
	const proxy = await startProxy()
	const error = await rejectionOf(dial(httpsTarget("localhost"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) })))
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.connectCalls).toEqual([])
	expect(proxy.connects).toEqual([])
})

it("with an upstream proxy, blocks a literal private IP without DNS", async () => {
	const proxy = await startProxy()
	network.route("127.0.0.1", 443, sink.port)
	const error = await rejectionOf(dial(httpsTarget("127.0.0.1"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) })))
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.lookupCalls).toEqual([])
	expect(network.connectCalls).toEqual([])
	expect(sink.connections).toBe(0)
	expect(proxy.connects).toEqual([])
})

it("a NO_PROXY target dials direct and pinned", async () => {
	const proxy = await startProxy()
	network.setRecords("pinned.test", ["93.184.215.14"])
	network.route("93.184.215.14", 443, sink.port)
	const { socket } = await dial(
		httpsTarget("pinned.test"),
		proxyOptions({ httpsProxy: proxyUrl(proxy.port), noProxy: "pinned.test" }),
	)
	socket.destroy()
	expect(proxy.connects).toEqual([])
	expect(network.connectCalls[0]?.host).toBe("93.184.215.14")
})

it("a plain http target behind a proxy gets a numeric CONNECT tunnel with proxy credentials", async () => {
	const proxy = await startProxy()
	proxy.route("93.184.215.14", sink.port)
	const { socket, forwardProxy } = await dial(
		httpTarget("plain.test"),
		proxyOptions({ httpProxy: `http://user:pass@127.0.0.1:${proxy.port}` }),
	)
	socket.destroy()
	expect(forwardProxy).toBeUndefined()
	expect(network.connectCalls).toEqual([{ host: "127.0.0.1", port: proxy.port }])
	expect(proxy.connects).toEqual(["93.184.215.14:80"])
	expect(proxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
})

it("a plain http target behind a proxy without credentials sends no proxy authorization", async () => {
	const proxy = await startProxy()
	proxy.route("93.184.215.14", sink.port)
	const { socket, forwardProxy } = await dial(
		httpTarget("plain.test"),
		proxyOptions({ httpProxy: proxyUrl(proxy.port) }),
	)
	socket.destroy()
	expect(forwardProxy).toBeUndefined()
	expect(proxy.connects).toEqual(["93.184.215.14:80"])
	expect(proxy.authHeaders).toEqual([""])
})

it("a secure target behind a proxy returns a tunnel, not a forward-proxy socket", async () => {
	const proxy = await startProxy()
	proxy.route("93.184.215.14", sink.port)
	const { socket, forwardProxy } = await dial(
		httpsTarget("secure.test"),
		proxyOptions({ httpsProxy: proxyUrl(proxy.port) }),
	)
	socket.destroy()
	expect(forwardProxy).toBeUndefined()
	expect(proxy.connects).toEqual(["93.184.215.14:443"])
})

it("a direct connection has no forward-proxy headers", async () => {
	network.setRecords("pinned.test", ["93.184.215.14"])
	network.route("93.184.215.14", 80, sink.port)
	const { socket, forwardProxy } = await dial(httpTarget("pinned.test"), directOptions())
	socket.destroy()
	expect(forwardProxy).toBeUndefined()
})

it("a plain http target behind a proxy is blocked when local DNS answers with a private address", async () => {
	const proxy = await startProxy()
	network.setRecords("inward.test", ["10.0.0.5"])
	const error = await rejectionOf(dial(httpTarget("inward.test"), proxyOptions({ httpProxy: proxyUrl(proxy.port) })))
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(network.connectCalls).toEqual([])
	expect(proxy.connections).toBe(0)
})

it("a plain http target behind a proxy applies hostname rules when local DNS fails", async () => {
	const proxy = await startProxy()
	const error = await rejectionOf(
		dial(httpTarget("metadata.google.internal"), proxyOptions({ httpProxy: proxyUrl(proxy.port) })),
	)
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(proxy.connections).toBe(0)
})

it("a plain http target behind a proxy fails closed when local DNS fails", async () => {
	const proxy = await startProxy()
	const error = await rejectionOf(dial(httpTarget("corp-only.test"), proxyOptions({ httpProxy: proxyUrl(proxy.port) })))
	expect(error).toMatchObject({ code: "ENOTFOUND" })
	expect(network.lookupCalls).toEqual(["corp-only.test"])
	expect(network.connectCalls).toEqual([])
	expect(proxy.connections).toBe(0)
	expect(sink.connections).toBe(0)
})

describe("upstream proxy destination binding", () => {
	it("rejects an empty DNS answer before connecting to the proxy", async () => {
		const proxy = await startProxy()
		const error = await rejectionOf(
			dial(httpTarget("empty.test"), proxyOptions({ httpProxy: proxyUrl(proxy.port) }, { lookup: async () => [] })),
		)
		expect(error).toMatchObject({ code: "ENOTFOUND" })
		expect(proxy.connections).toBe(0)
	})

	it("uses the first checked numeric answer for CONNECT and brackets IPv6", async () => {
		const proxy = await startProxy()
		network.setRecords("secure.test", ["2606:4700:0:0:0:0:0:1111", "93.184.215.14"])
		proxy.route("[2606:4700::1111]", sink.port)
		const result = await dial(httpsTarget("secure.test"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) }))
		result.socket.destroy()
		expect(result.forwardProxy).toBeUndefined()
		expect(proxy.connects).toEqual(["[2606:4700::1111]:443"])
	})

	it("uses a canonical numeric CONNECT authority and skips DNS for literals", async () => {
		const proxy = await startProxy()
		proxy.route("93.184.215.14", sink.port)
		const result = await dial(httpTarget("0x5db8d70e"), proxyOptions({ httpProxy: proxyUrl(proxy.port) }))
		result.socket.destroy()
		expect(result.forwardProxy).toBeUndefined()
		expect(proxy.connects).toEqual(["93.184.215.14:80"])
		expect(network.lookupCalls).toEqual([])
	})

	it.each([
		"::ffff:0x08.0x08.0x08.0x08",
		"::ffff:0177.0.0.1",
		"::ffff:008.008.008.008",
		"::ffff:0x7f.0.0.1",
	])("fails closed for malformed mapped DNS answer %s before connecting anywhere", async (answer) => {
		const proxy = await startProxy()
		network.setRecords("mapped.test", [answer])
		proxy.route("mapped.test", sink.port)

		const error = await rejectionOf(dial(httpTarget("mapped.test"), proxyOptions({ httpProxy: proxyUrl(proxy.port) })))

		expect(error).toMatchObject({ code: "ENOTFOUND" })
		expect(error).not.toBeInstanceOf(EgressBlockedError)
		expect(network.connectCalls).toEqual([])
		expect(proxy.connections).toBe(0)
		expect(proxy.forwards).toEqual([])
		expect(sink.connections).toBe(0)
	})

	it.each([
		{ answer: "::ffff:10.0.0.5", canonical: "::ffff:a00:5" },
		{ answer: "::ffff:127.0.0.1", canonical: "::ffff:7f00:1" },
		{ answer: "0:0:0:0:0:ffff:127.0.0.1", canonical: "::ffff:7f00:1" },
	])("blocks valid private mapped DNS answer $answer using its canonical address", async ({ answer, canonical }) => {
		const proxy = await startProxy()
		network.setRecords("mapped.test", [answer])
		proxy.route("mapped.test", sink.port)
		proxy.route(`[${canonical}]`, sink.port)

		const error = await rejectionOf(dial(httpTarget("mapped.test"), proxyOptions({ httpProxy: proxyUrl(proxy.port) })))

		expect(error).toBeInstanceOf(EgressBlockedError)
		expect((error as EgressBlockedError).block.address).toBe(canonical)
		expect(network.connectCalls).toEqual([])
		expect(proxy.connections).toBe(0)
		expect(sink.connections).toBe(0)
	})

	it.each([
		{ label: "unusual IPv4", answer: "0x5db8d70e", originHost: "93.184.215.14" },
		{ label: "IPv4-mapped IPv6", answer: "::ffff:93.184.215.14", originHost: "[::ffff:5db8:d70e]" },
	])("uses a canonical numeric origin for a valid public $label DNS answer", async ({ answer, originHost }) => {
		const proxy = await startProxy()
		proxy.route(originHost, sink.port)
		network.setRecords("mapped.test", [answer])

		const result = await dial(httpTarget("mapped.test"), proxyOptions({ httpProxy: proxyUrl(proxy.port) }))
		result.socket.destroy()

		expect(result.forwardProxy).toBeUndefined()
		expect(proxy.connects).toEqual([`${originHost}:80`])
		expect(network.connectCalls).toEqual([{ host: "127.0.0.1", port: proxy.port }])
	})

	it("does not mark successful forwarding as unchecked", async () => {
		const proxy = await startProxy()
		proxy.route("93.184.215.14", sink.port)
		const result = await dial(httpTarget("plain.test"), proxyOptions({ httpProxy: proxyUrl(proxy.port) }))
		result.socket.destroy()
		expect(result).not.toHaveProperty("addressUnchecked")
	})
})

it("abort during the local DNS check behind a proxy rejects and never reaches the proxy", async () => {
	const proxy = await startProxy()
	const controller = new AbortController()
	const error = await rejectionOf(
		dial(
			httpTarget("slow.test"),
			directOptions({
				proxyEnv: { httpProxy: proxyUrl(proxy.port) },
				lookup: () => {
					queueMicrotask(() => controller.abort())
					return new Promise(() => {})
				},
				signal: controller.signal,
			}),
		),
	)
	expect(error).toMatchObject({ name: "AbortError" })
	expect(proxy.connections).toBe(0)
})

it("a NO_PROXY match for a plain http target connects direct and is still checked", async () => {
	const proxy = await startProxy()
	network.setRecords("inward.test", ["10.0.0.5"])
	const error = await rejectionOf(
		dial(httpTarget("inward.test"), proxyOptions({ httpProxy: proxyUrl(proxy.port), noProxy: "inward.test" })),
	)
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(proxy.connections).toBe(0)
	expect(network.connectCalls).toEqual([])
})

it("a NO_PROXY CIDR match connects direct and is still checked", async () => {
	const proxy = await startProxy()
	const error = await rejectionOf(
		dial(httpTarget("10.1.2.3"), proxyOptions({ httpProxy: proxyUrl(proxy.port), noProxy: "10.0.0.0/8" })),
	)
	expect(error).toBeInstanceOf(EgressBlockedError)
	expect(proxy.connections).toBe(0)
	expect(network.connectCalls).toEqual([])
})

it("a NO_PROXY match for a plain http target connects direct to the checked address", async () => {
	const proxy = await startProxy()
	network.setRecords("pinned.test", ["93.184.215.14"])
	network.route("93.184.215.14", 80, sink.port)
	const { socket, forwardProxy } = await dial(
		httpTarget("pinned.test"),
		proxyOptions({ httpProxy: proxyUrl(proxy.port), noProxy: "pinned.test" }),
	)
	socket.destroy()
	expect(forwardProxy).toBeUndefined()
	expect(proxy.connections).toBe(0)
	expect(network.connectCalls).toEqual([{ host: "93.184.215.14", port: 80 }])
})

it("sends Proxy-Authorization from the proxy URL credentials", async () => {
	const proxy = await startProxy()
	proxy.route("93.184.215.14", sink.port)
	const { socket } = await dial(
		httpsTarget("secure.test"),
		proxyOptions({ httpsProxy: `http://user:pass@127.0.0.1:${proxy.port}` }),
	)
	socket.destroy()
	expect(proxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
})

it("fails before connecting when proxy credentials cannot be decoded", async () => {
	// Changed on purpose: a bare "%" is a config error found when the proxy URL is parsed, not a URIError.
	const proxy = await startProxy()
	const error = await rejectionOf(
		dial(
			httpsTarget("secure.test"),
			proxyOptions({ httpsProxy: `http://%:pass@127.0.0.1:${proxy.port}`, httpsProxySource: "HTTPS_PROXY" }),
		),
	)
	expect(error).toBeInstanceOf(ProxyConfigError)
	// The exact text shows that no part of the credentials leaks into it.
	expect((error as Error).message).toBe(
		'HTTPS_PROXY has a proxy user name or password with invalid percent-encoding. Write a literal "%" as "%25".',
	)
	expect(network.lookupCalls).toEqual([])
	expect(network.connectCalls).toEqual([])
	expect(proxy.connections).toBe(0)
})

it("fails when the upstream proxy refuses the CONNECT", async () => {
	const proxy = await startProxy()
	proxy.respondWith(407)
	const error = await rejectionOf(dial(httpsTarget("refused.test"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) })))
	expect(error).toBeInstanceOf(Error)
	expect((error as Error).message).toContain(
		"Upstream proxy refused CONNECT to 93.184.215.14:443: HTTP/1.1 407 Proxy Authentication Required",
	)
})

it("rejects a socks5:// upstream proxy URL, names the variable and never connects", async () => {
	const error = await rejectionOf(
		dial(
			httpsTarget("secure.test"),
			proxyOptions({ httpsProxy: "socks5://user:secret@proxy.test:1080", httpsProxySource: "HTTPS_PROXY" }),
		),
	)
	expect(error).toBeInstanceOf(ProxyConfigError)
	expect((error as Error).message).toBe(
		'HTTPS_PROXY uses the unsupported proxy scheme "socks5://". Only HTTP and HTTPS proxies are supported. Use the form http://host:port or https://host:port.',
	)
	expect((error as Error).message).not.toContain("secret")
	expect(network.lookupCalls).toEqual([])
	expect(network.connectCalls).toEqual([])
})

describe("https:// upstream proxy", () => {
	// The test certificate names public.test, so the proxy uses that name.
	const PROXY_PORT = 8443

	async function startTLSProxy() {
		const proxy = await startFakeUpstreamProxy({ tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } })
		closers.push(proxy.close)
		network.route("public.test", PROXY_PORT, proxy.port)
		return proxy
	}

	function tlsProxyOptions(proxyEnv: DialOptions["proxyEnv"], overrides: Partial<DialOptions> = {}): DialOptions {
		return proxyOptions(proxyEnv, { proxyTls: { ca: TEST_TLS_CERT }, ...overrides })
	}

	it("tunnels a secure target with CONNECT inside TLS to the proxy", async () => {
		const proxy = await startTLSProxy()
		proxy.route("93.184.215.14", sink.port)
		const { socket, forwardProxy } = await dial(
			httpsTarget("secure.test"),
			tlsProxyOptions({ httpsProxy: `https://user:pass@public.test:${PROXY_PORT}` }),
		)
		socket.destroy()
		expect(socket).toBeInstanceOf(tls.TLSSocket)
		expect(forwardProxy).toBeUndefined()
		expect(proxy.connects).toEqual(["93.184.215.14:443"])
		expect(proxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
		expect(network.connectCalls).toEqual([{ host: "public.test", port: PROXY_PORT }])
	})

	it("tunnels a plain http target through CONNECT inside TLS to the proxy", async () => {
		const proxy = await startTLSProxy()
		proxy.route("93.184.215.14", sink.port)
		const { socket, forwardProxy } = await dial(
			httpTarget("plain.test"),
			tlsProxyOptions({ httpProxy: `https://user:pass@public.test:${PROXY_PORT}` }),
		)
		socket.destroy()
		expect(socket).toBeInstanceOf(tls.TLSSocket)
		expect(forwardProxy).toBeUndefined()
		expect(proxy.connects).toEqual(["93.184.215.14:80"])
		expect(proxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
	})

	it("checks the certificate of a proxy given by IP address", async () => {
		const proxy = await startFakeUpstreamProxy({ tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } })
		closers.push(proxy.close)
		network.route("93.184.215.14", PROXY_PORT, proxy.port)
		proxy.route("93.184.215.14", sink.port)
		const { socket } = await dial(
			httpsTarget("secure.test"),
			tlsProxyOptions({ httpsProxy: `https://93.184.215.14:${PROXY_PORT}` }),
		)
		socket.destroy()
		expect(proxy.connects).toEqual(["93.184.215.14:443"])
	})

	it("still blocks a private local DNS answer before it connects to the proxy", async () => {
		const proxy = await startTLSProxy()
		network.setRecords("inward.test", ["10.0.0.5"])
		const error = await rejectionOf(
			dial(httpsTarget("inward.test"), tlsProxyOptions({ httpsProxy: `https://public.test:${PROXY_PORT}` })),
		)
		expect(error).toBeInstanceOf(EgressBlockedError)
		expect(proxy.connections).toBe(0)
	})

	it("reports an untrusted proxy certificate as a setting error that names the variable", async () => {
		const proxy = await startTLSProxy()
		const error = await rejectionOf(
			dial(
				httpsTarget("secure.test"),
				proxyOptions({ httpsProxy: `https://user:secret@public.test:${PROXY_PORT}`, httpsProxySource: "HTTPS_PROXY" }),
			),
		)
		expect(error).toBeInstanceOf(ProxyConfigError)
		expect((error as Error).message).toMatch(/^The TLS connection to the proxy in HTTPS_PROXY failed: self.signed/)
		expect((error as Error).message).not.toContain("secret")
		expect(proxy.connects).toEqual([])
	})

	it("reports a proxy certificate for another name as a setting error", async () => {
		const proxy = await startFakeUpstreamProxy({ tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } })
		closers.push(proxy.close)
		const error = await rejectionOf(
			dial(
				httpsTarget("secure.test"),
				tlsProxyOptions({ httpsProxy: `https://127.0.0.1:${proxy.port}`, httpsProxySource: "KIMCHI_PROXY" }),
			),
		)
		expect(error).toBeInstanceOf(ProxyConfigError)
		expect((error as Error).message).toMatch(
			/^The TLS connection to the proxy in KIMCHI_PROXY failed: Hostname\/IP does not match certificate's altnames/,
		)
		expect(proxy.connects).toEqual([])
	})

	it("reports an https:// URL for a plain HTTP proxy as a setting error", async () => {
		// A plain HTTP proxy answers the TLS hello with an HTTP error.
		const plainProxy = net.createServer((socket) =>
			socket.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")),
		)
		const port = await listenOnLoopback(plainProxy)
		closers.push(() => new Promise<void>((resolve) => plainProxy.close(() => resolve())))
		network.route("public.test", PROXY_PORT, port)
		const error = await rejectionOf(
			dial(
				httpsTarget("secure.test"),
				tlsProxyOptions({ httpsProxy: `https://public.test:${PROXY_PORT}`, httpsProxySource: "HTTPS_PROXY" }),
			),
		)
		expect(error).toBeInstanceOf(ProxyConfigError)
		expect((error as Error).message).toMatch(
			/^The TLS connection to the proxy in HTTPS_PROXY failed: ERR_SSL_(?:WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG)$/,
		)
	})

	it("passes a reset during the proxy TLS handshake through as a network error, not a setting error", async () => {
		const resetting = net.createServer((socket) => socket.resetAndDestroy())
		const port = await listenOnLoopback(resetting)
		closers.push(() => new Promise<void>((resolve) => resetting.close(() => resolve())))
		network.route("public.test", PROXY_PORT, port)
		const error = await rejectionOf(
			dial(
				httpsTarget("secure.test"),
				tlsProxyOptions({ httpsProxy: `https://public.test:${PROXY_PORT}`, httpsProxySource: "HTTPS_PROXY" }),
			),
		)
		expect(error).toBeInstanceOf(Error)
		expect(error).not.toBeInstanceOf(ProxyConfigError)
		expect((error as Error).message).not.toContain("HTTPS_PROXY")
	})

	it("abort during the proxy TLS handshake rejects with AbortError, not a setting error", async () => {
		const sockets = new Set<net.Socket>()
		const silent = net.createServer((socket) => sockets.add(socket))
		const port = await listenOnLoopback(silent)
		closers.push(async () => {
			for (const socket of sockets) socket.destroy()
			await new Promise<void>((resolve) => silent.close(() => resolve()))
		})
		network.route("public.test", PROXY_PORT, port)
		const controller = new AbortController()
		const pending = rejectionOf(
			dial(
				httpsTarget("secure.test"),
				tlsProxyOptions({ httpsProxy: `https://public.test:${PROXY_PORT}` }, { signal: controller.signal }),
			),
		)
		await sleep(50)
		controller.abort()
		const error = await pending
		expect(error).toMatchObject({ name: "AbortError" })
		expect(error).not.toBeInstanceOf(ProxyConfigError)
	})
})

it("connects to a scheme-less proxy value as an http:// proxy", async () => {
	const proxy = await startProxy()
	proxy.route("93.184.215.14", sink.port)
	const { socket } = await dial(
		httpsTarget("secure.test"),
		proxyOptions({ httpsProxy: `user:pass@127.0.0.1:${proxy.port}` }),
	)
	socket.destroy()
	expect(proxy.connects).toEqual(["93.184.215.14:443"])
	expect(proxy.authHeaders).toEqual(["Basic dXNlcjpwYXNz"])
})

describe("direct connection race", () => {
	const V6_A = "2606:4700::1111"
	const V6_B = "2606:4700::1001"
	const V4_A = "93.184.215.14"
	const V4_B = "93.184.215.15"

	type Behavior = "hang" | "refuse" | "sink"

	function raceNetwork(behaviors: Record<string, Behavior | { refuseCode: string }>) {
		const calls: string[] = []
		const sockets = new Map<string, net.Socket>()
		const connect = (target: { host: string; port: number }) => {
			calls.push(target.host)
			const behavior = behaviors[target.host]
			let socket: net.Socket
			if (behavior === "sink") {
				socket = net.connect({ host: "127.0.0.1", port: sink.port })
			} else {
				// An unconnected socket never emits "connect", like a blackholed address.
				socket = new net.Socket()
				if (behavior !== "hang") {
					const code = behavior === "refuse" ? "ECONNREFUSED" : behavior.refuseCode
					setImmediate(() => socket.emit("error", Object.assign(new Error(`connect ${code} ${target.host}`), { code })))
				}
			}
			sockets.set(target.host, socket)
			return socket
		}
		return { calls, sockets, connect }
	}

	function lookupOf(...addresses: string[]) {
		return async () => addresses.map((address) => ({ address, family: net.isIP(address) }))
	}

	it("makes only one attempt when the first address connects", async () => {
		const race = raceNetwork({ [V6_A]: "sink", [V4_A]: "sink" })
		const { socket } = await dial(
			httpTarget("dual.test"),
			directOptions({ lookup: lookupOf(V6_A, V4_A), connect: race.connect, attemptDelayMs: 1000 }),
		)
		socket.destroy()
		expect(race.calls).toEqual([V6_A])
	})

	it("starts IPv4 after the delay when IPv6 never answers and destroys the hung socket", async () => {
		const race = raceNetwork({ [V6_A]: "hang", [V4_A]: "sink" })
		const started = Date.now()
		const { socket } = await dial(
			httpTarget("dual.test"),
			directOptions({ lookup: lookupOf(V6_A, V4_A), connect: race.connect, attemptDelayMs: 30 }),
		)
		const elapsed = Date.now() - started
		expect(race.calls).toEqual([V6_A, V4_A])
		expect(socket).toBe(race.sockets.get(V4_A))
		expect(socket.destroyed).toBe(false)
		expect(race.sockets.get(V6_A)?.destroyed).toBe(true)
		expect(elapsed).toBeGreaterThanOrEqual(25)
		socket.destroy()
	})

	it("starts the next attempt at once when an attempt fails", async () => {
		const race = raceNetwork({ [V6_A]: "refuse", [V4_A]: "sink" })
		// The delay is longer than the test timeout, so only the failure can start the second attempt.
		const { socket } = await dial(
			httpTarget("dual.test"),
			directOptions({
				lookup: lookupOf(V6_A, V4_A),
				connect: race.connect,
				attemptDelayMs: 60_000,
			}),
		)
		socket.destroy()
		expect(race.calls).toEqual([V6_A, V4_A])
		expect(race.sockets.get(V6_A)?.destroyed).toBe(true)
	})

	it("rejects with the last error when every attempt fails", async () => {
		const race = raceNetwork({
			[V6_A]: { refuseCode: "EHOSTUNREACH" },
			[V4_A]: { refuseCode: "ENETUNREACH" },
			[V6_B]: { refuseCode: "ECONNREFUSED" },
		})
		const error = await rejectionOf(
			dial(
				httpTarget("down.test"),
				directOptions({
					lookup: lookupOf(V6_A, V6_B, V4_A),
					connect: race.connect,
					attemptDelayMs: 60_000,
				}),
			),
		)
		expect(error).toMatchObject({ code: "ECONNREFUSED" })
		expect(race.calls).toEqual([V6_A, V4_A, V6_B])
		for (const socket of race.sockets.values()) expect(socket.destroyed).toBe(true)
	})

	it("rejects with the error of the attempt that failed last", async () => {
		const race = raceNetwork({ [V6_A]: "hang", [V4_A]: "refuse" })
		const controller = new AbortController()
		const pending = dial(
			httpTarget("down.test"),
			directOptions({
				lookup: lookupOf(V6_A, V4_A),
				connect: race.connect,
				attemptDelayMs: 5,
				signal: controller.signal,
			}),
		)
		// The hung IPv6 attempt keeps the race open after IPv4 fails.
		await sleep(40)
		expect(race.calls).toEqual([V6_A, V4_A])
		race.sockets.get(V6_A)?.emit("error", Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }))
		const error = await rejectionOf(pending)
		expect(error).toMatchObject({ code: "ETIMEDOUT" })
	})

	it("abort during the race destroys every pending socket", async () => {
		const race = raceNetwork({ [V6_A]: "hang", [V4_A]: "hang" })
		const controller = new AbortController()
		const pending = dial(
			httpTarget("dual.test"),
			directOptions({
				lookup: lookupOf(V6_A, V4_A),
				connect: race.connect,
				attemptDelayMs: 5,
				signal: controller.signal,
			}),
		)
		await sleep(40)
		expect(race.calls).toEqual([V6_A, V4_A])
		controller.abort()
		const error = await rejectionOf(pending)
		expect(error).toBeInstanceOf(DOMException)
		expect(error).toMatchObject({ name: "AbortError" })
		expect(race.sockets.get(V6_A)?.destroyed).toBe(true)
		expect(race.sockets.get(V4_A)?.destroyed).toBe(true)
	})

	it("interleaves families starting with the first answer's family", async () => {
		const v6First = raceNetwork({ [V6_A]: "refuse", [V6_B]: "refuse", [V4_A]: "refuse", [V4_B]: "refuse" })
		await rejectionOf(
			dial(
				httpTarget("many.test"),
				directOptions({
					lookup: lookupOf(V6_A, V6_B, V4_A, V4_B),
					connect: v6First.connect,
					attemptDelayMs: 60_000,
				}),
			),
		)
		expect(v6First.calls).toEqual([V6_A, V4_A, V6_B, V4_B])

		const v4First = raceNetwork({ [V6_A]: "refuse", [V6_B]: "refuse", [V4_A]: "refuse" })
		await rejectionOf(
			dial(
				httpTarget("many.test"),
				directOptions({
					lookup: lookupOf(V4_A, V6_A, V6_B),
					connect: v4First.connect,
					attemptDelayMs: 60_000,
				}),
			),
		)
		expect(v4First.calls).toEqual([V4_A, V6_A, V6_B])
	})

	it("a single address makes one attempt and waits for it past the delay", async () => {
		const race = raceNetwork({ [V4_A]: "hang" })
		const pending = dial(
			httpTarget(V4_A),
			directOptions({ lookup: lookupOf(), connect: race.connect, attemptDelayMs: 5 }),
		)
		await sleep(40)
		race.sockets.get(V4_A)?.emit("error", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))
		const error = await rejectionOf(pending)
		expect(error).toMatchObject({ code: "ECONNREFUSED" })
		expect(race.calls).toEqual([V4_A])
	})

	it("a connect function that throws counts as a failed attempt", async () => {
		const race = raceNetwork({ [V4_A]: "sink" })
		const calls: string[] = []
		const { socket } = await dial(
			httpTarget("dual.test"),
			directOptions({
				lookup: lookupOf(V6_A, V4_A),
				connect: (target) => {
					calls.push(target.host)
					if (target.host === V6_A) throw new Error("EAFNOSUPPORT")
					return race.connect(target)
				},
				attemptDelayMs: 60_000,
			}),
		)
		socket.destroy()
		expect(calls).toEqual([V6_A, V4_A])
	})
})

it("an already-aborted signal on the direct path rejects before DNS or connect", async () => {
	network.setRecords("pinned.test", ["93.184.215.14"])
	network.route("93.184.215.14", 80, sink.port)
	const controller = new AbortController()
	controller.abort()
	const error = await rejectionOf(dial(httpTarget("pinned.test"), directOptions({ signal: controller.signal })))
	expect(error).toBeInstanceOf(DOMException)
	expect(error).toMatchObject({ name: "AbortError" })
	expect(network.lookupCalls).toEqual([])
	expect(network.connectCalls).toEqual([])
	expect(sink.connections).toBe(0)
})

describe("upstream proxy connect", () => {
	const PROXY_PORT = 3128

	function proxyDial(connect: DialOptions["connect"], signal?: AbortSignal) {
		return dial(
			httpsTarget("corp-only.test"),
			directOptions({
				proxyEnv: { httpsProxy: proxyUrl(PROXY_PORT) },
				lookup: async () => [{ address: "93.184.215.14", family: 4 }],
				connect,
				signal,
			}),
		)
	}

	it("an already-aborted signal rejects before the proxy is dialed", async () => {
		const calls: Array<{ host: string; port: number }> = []
		const controller = new AbortController()
		controller.abort()
		const error = await rejectionOf(
			proxyDial((target) => {
				calls.push(target)
				return new net.Socket()
			}, controller.signal),
		)
		expect(error).toMatchObject({ name: "AbortError" })
		expect(calls).toEqual([])
	})

	it("abort while the proxy connect is pending destroys the socket", async () => {
		const pendingSocket = new net.Socket()
		const calls: Array<{ host: string; port: number }> = []
		const controller = new AbortController()
		const error = await rejectionOf(
			proxyDial((target) => {
				calls.push(target)
				queueMicrotask(() => controller.abort())
				return pendingSocket
			}, controller.signal),
		)
		expect(error).toBeInstanceOf(DOMException)
		expect(error).toMatchObject({ name: "AbortError" })
		expect(pendingSocket.destroyed).toBe(true)
		expect(calls).toEqual([{ host: "127.0.0.1", port: PROXY_PORT }])
	})

	it("abort fired inside the connect call destroys the returned socket", async () => {
		const pendingSocket = new net.Socket()
		const controller = new AbortController()
		const error = await rejectionOf(
			proxyDial(() => {
				controller.abort()
				return pendingSocket
			}, controller.signal),
		)
		expect(error).toMatchObject({ name: "AbortError" })
		expect(pendingSocket.destroyed).toBe(true)
	})

	it("a proxy connect error destroys the socket and rejects with that error", async () => {
		const failingSocket = new net.Socket()
		const error = await rejectionOf(
			proxyDial(() => {
				setImmediate(() =>
					failingSocket.emit("error", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })),
				)
				return failingSocket
			}),
		)
		expect(error).toMatchObject({ code: "ECONNREFUSED" })
		expect(failingSocket.destroyed).toBe(true)
	})

	it("a connect function that throws rejects with the thrown error", async () => {
		const thrown = new Error("EAFNOSUPPORT")
		const error = await rejectionOf(
			proxyDial(() => {
				throw thrown
			}),
		)
		expect(error).toBe(thrown)
	})
})

describe("upstream proxy hostname connect opt-in", () => {
	it("uses the validated hostname for CONNECT when enabled", async () => {
		const proxy = await startProxy()
		proxy.route("secure.test", sink.port)
		const { socket } = await dial(
			httpsTarget("secure.test"),
			proxyOptions({ httpsProxy: proxyUrl(proxy.port) }, { policy: HOSTNAME_CONNECT }),
		)
		socket.destroy()
		expect(network.lookupCalls).toEqual(["secure.test"])
		expect(proxy.connects).toEqual(["secure.test:443"])
	})

	it("uses the validated hostname for plain http CONNECT too", async () => {
		const proxy = await startProxy()
		proxy.route("plain.test", sink.port)
		const { socket, forwardProxy } = await dial(
			httpTarget("plain.test"),
			proxyOptions({ httpProxy: proxyUrl(proxy.port) }, { policy: HOSTNAME_CONNECT }),
		)
		socket.destroy()
		expect(forwardProxy).toBeUndefined()
		expect(proxy.connects).toEqual(["plain.test:80"])
	})

	it("still blocks private and mixed DNS answers before contacting the proxy", async () => {
		const proxy = await startProxy()
		network.setRecords("mixed.test", ["93.184.215.14", "10.0.0.5"])
		proxy.route("93.184.215.14", sink.port)
		const error = await rejectionOf(
			dial(httpsTarget("mixed.test"), proxyOptions({ httpsProxy: proxyUrl(proxy.port) }, { policy: HOSTNAME_CONNECT })),
		)
		expect(error).toBeInstanceOf(EgressBlockedError)
		expect(network.lookupCalls).toEqual(["mixed.test"])
		expect(proxy.connects).toEqual([])
		expect(proxy.connections).toBe(0)
	})

	it("still fails closed when local DNS fails", async () => {
		const proxy = await startProxy()
		proxy.route("corp-only.test", sink.port)
		const error = await rejectionOf(
			dial(
				httpsTarget("corp-only.test"),
				proxyOptions({ httpsProxy: proxyUrl(proxy.port) }, { policy: HOSTNAME_CONNECT }),
			),
		)
		expect(error).toMatchObject({ code: "ENOTFOUND" })
		expect(proxy.connections).toBe(0)
	})

	it("keeps canonical numeric CONNECT for literal IP targets", async () => {
		const proxy = await startProxy()
		network.route("93.184.215.14", 443, sink.port)
		proxy.route("93.184.215.14", sink.port)
		const { socket } = await dial(
			httpsTarget("93.184.215.14"),
			proxyOptions({ httpsProxy: proxyUrl(proxy.port) }, { policy: HOSTNAME_CONNECT }),
		)
		socket.destroy()
		expect(proxy.connects).toEqual(["93.184.215.14:443"])
	})
})

describe("connectChecked", () => {
	it("rejects with a clear error when there are no addresses", async () => {
		const calls: string[] = []
		const error = await rejectionOf(
			connectChecked([], 80, {
				connect: (target) => {
					calls.push(target.host)
					return new net.Socket()
				},
				attemptDelayMs: 5,
			}),
		)
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toBe("No addresses to connect to on port 80")
		expect(calls).toEqual([])
	})
})

function directOptions(overrides: Partial<DialOptions> = {}): DialOptions {
	return { policy: PUBLIC_ONLY, proxyEnv: {}, lookup: network.lookup, connect: network.connect, ...overrides }
}

function proxyOptions(proxyEnv: DialOptions["proxyEnv"], overrides: Partial<DialOptions> = {}): DialOptions {
	return directOptions({ proxyEnv, ...overrides })
}

function httpTarget(host: string): DialTarget {
	return { host, port: 80, secure: false }
}

function httpsTarget(host: string): DialTarget {
	return { host, port: 443, secure: true }
}

async function startProxy() {
	const proxy = await startFakeUpstreamProxy()
	closers.push(proxy.close)
	return proxy
}

async function startPayloadProxy(): Promise<{ port: number }> {
	const sockets = new Set<net.Socket>()
	const server = net.createServer((socket) => {
		sockets.add(socket)
		socket.once("close", () => sockets.delete(socket))
		socket.once("data", () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\nEARLY")
			setImmediate(() => socket.end("LATE"))
		})
	})
	const port = await listenOnLoopback(server)
	closers.push(async () => {
		for (const socket of sockets) socket.destroy()
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()))
		})
	})
	return { port }
}

function canonical(host: string): string {
	return new URL(`http://${host}/`).hostname.replace(/^\[(.*)\]$/, "$1")
}
