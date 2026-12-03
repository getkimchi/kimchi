import { describe, expect, it } from "vitest"
import { ProxyConfigError, type ProxyEnv, proxyForTarget, proxySettingName, resolveProxyEnv } from "./proxy-env.js"

describe("resolveProxyEnv", () => {
	it("prefers KIMCHI_PROXY over HTTP_PROXY and HTTPS_PROXY", () => {
		expect(
			resolveProxyEnv({
				KIMCHI_PROXY: "http://kimchi-proxy:9000",
				HTTP_PROXY: "http://http-proxy:8080",
				HTTPS_PROXY: "http://https-proxy:8443",
				http_proxy: "http://lower-http-proxy:8080",
				https_proxy: "http://lower-https-proxy:8443",
			}),
		).toEqual({
			httpProxy: "http://kimchi-proxy:9000",
			httpsProxy: "http://kimchi-proxy:9000",
			noProxy: undefined,
			httpProxySource: "KIMCHI_PROXY",
			httpsProxySource: "KIMCHI_PROXY",
		})
	})

	it("falls back to lowercase http_proxy and https_proxy", () => {
		expect(
			resolveProxyEnv({
				http_proxy: "http://lower-http-proxy:8080",
				https_proxy: "http://lower-https-proxy:8443",
			}),
		).toEqual({
			httpProxy: "http://lower-http-proxy:8080",
			httpsProxy: "http://lower-https-proxy:8443",
			noProxy: undefined,
			httpProxySource: "http_proxy",
			httpsProxySource: "https_proxy",
		})
	})

	it("prefers KIMCHI_NO_PROXY over NO_PROXY", () => {
		expect(
			resolveProxyEnv({
				KIMCHI_NO_PROXY: "kimchi.internal",
				NO_PROXY: "upper.internal",
				no_proxy: "lower.internal",
			}),
		).toEqual({
			httpProxy: undefined,
			httpsProxy: undefined,
			noProxy: "kimchi.internal",
			httpProxySource: undefined,
			httpsProxySource: undefined,
		})
	})
})

describe("resolveProxyEnv sources", () => {
	it("records the uppercase variables as sources", () => {
		expect(resolveProxyEnv({ HTTP_PROXY: "http://a:1", HTTPS_PROXY: "http://b:2" })).toMatchObject({
			httpProxySource: "HTTP_PROXY",
			httpsProxySource: "HTTPS_PROXY",
		})
	})

	it("prefers uppercase over lowercase", () => {
		expect(
			resolveProxyEnv({
				HTTP_PROXY: "http://upper:1",
				http_proxy: "http://lower:1",
				HTTPS_PROXY: "http://upper:2",
				https_proxy: "http://lower:2",
			}),
		).toMatchObject({
			httpProxy: "http://upper:1",
			httpsProxy: "http://upper:2",
			httpProxySource: "HTTP_PROXY",
			httpsProxySource: "HTTPS_PROXY",
		})
	})

	it("uses KIMCHI_PROXY for one scheme even when only the other standard variable is set", () => {
		expect(resolveProxyEnv({ KIMCHI_PROXY: "http://k:1", HTTPS_PROXY: "http://s:2" })).toMatchObject({
			httpProxy: "http://k:1",
			httpsProxy: "http://k:1",
			httpProxySource: "KIMCHI_PROXY",
			httpsProxySource: "KIMCHI_PROXY",
		})
	})
})

describe("proxyForTarget URL forms", () => {
	const plain = { host: "example.com", port: 80, secure: false }
	const secure = { host: "example.com", port: 443, secure: true }

	it.each([
		["proxy.corp:3128", "http://proxy.corp:3128/"],
		["proxy.corp", "http://proxy.corp/"],
		["user:pass@proxy.corp:3128", "http://user:pass@proxy.corp:3128/"],
		["127.0.0.1:3128", "http://127.0.0.1:3128/"],
		["[::1]:3128", "http://[::1]:3128/"],
	])("treats the scheme-less value %s as http://", (value, href) => {
		expect(proxyForTarget({ httpProxy: value, httpProxySource: "HTTP_PROXY" }, plain)?.href).toBe(href)
	})

	it("keeps an explicit http:// value", () => {
		expect(proxyForTarget({ httpsProxy: "HTTP://Proxy.Corp:3128" }, secure)?.href).toBe("http://proxy.corp:3128/")
	})

	it.each([
		["https://proxy.corp:8443", "https://proxy.corp:8443/"],
		["HTTPS://user:pass@Proxy.Corp", "https://user:pass@proxy.corp/"],
	])("keeps the https:// value %s", (value, href) => {
		expect(proxyForTarget({ httpsProxy: value }, secure)?.href).toBe(href)
		expect(proxyForTarget({ httpProxy: value }, plain)?.href).toBe(href)
	})

	it.each([
		["KIMCHI_PROXY", "socks5://proxy.corp:1080", "socks5:"],
		["HTTPS_PROXY", "socks5h://proxy.corp:1080", "socks5h:"],
		["https_proxy", "ftp://proxy.corp:21", "ftp:"],
	] as const)("fails closed for %s with an unsupported scheme and names the variable", (source, value, scheme) => {
		const env: ProxyEnv = { httpsProxy: value, httpsProxySource: source }
		expect(() => proxyForTarget(env, secure)).toThrow(ProxyConfigError)
		expect(() => proxyForTarget(env, secure)).toThrow(
			`${source} uses the unsupported proxy scheme "${scheme}//". Only HTTP and HTTPS proxies are supported. Use the form http://host:port or https://host:port.`,
		)
	})

	it.each([
		["HTTP_PROXY", "http://"],
		["http_proxy", "http://proxy corp:3128"],
		["HTTP_PROXY", "proxy.corp:notaport"],
		["HTTP_PROXY", "http://proxy.corp:99999"],
	] as const)("fails closed for %s with the unparseable value %s and names the variable", (source, value) => {
		const env: ProxyEnv = { httpProxy: value, httpProxySource: source }
		expect(() => proxyForTarget(env, plain)).toThrow(ProxyConfigError)
		expect(() => proxyForTarget(env, plain)).toThrow(
			`${source} is not a valid proxy URL. Use the form http://host:port.`,
		)
	})

	it("never puts proxy credentials in the error message", () => {
		for (const value of ["socks5://alice:hunter2@proxy.corp:1080", "http://alice:hunter2@proxy corp:1"]) {
			let message = ""
			try {
				proxyForTarget({ httpsProxy: value, httpsProxySource: "HTTPS_PROXY" }, secure)
			} catch (error) {
				message = (error as Error).message
			}
			expect(message).toContain("HTTPS_PROXY")
			expect(message).not.toContain("hunter2")
			expect(message).not.toContain("alice")
		}
	})

	it.each([
		["user name", "http://al%ice:hunter2@proxy.corp:3128"],
		["password", "http://alice:hun%ter2@proxy.corp:3128"],
		["password ending in %", "http://alice:hunter2%@proxy.corp:3128"],
	])("fails closed for a bare %% in the %s, names the variable and hides the credentials", (_part, value) => {
		let error: unknown
		try {
			proxyForTarget({ httpsProxy: value, httpsProxySource: "HTTPS_PROXY" }, secure)
		} catch (caught) {
			error = caught
		}
		expect(error).toBeInstanceOf(ProxyConfigError)
		expect((error as Error).message).toBe(
			'HTTPS_PROXY has a proxy user name or password with invalid percent-encoding. Write a literal "%" as "%25".',
		)
		expect((error as Error).message).not.toContain("alice")
		expect((error as Error).message).not.toContain("hunter2")
	})

	it("accepts valid percent-encoding in proxy credentials", () => {
		const url = proxyForTarget({ httpProxy: "http://al%40ice:p%25ss@proxy.corp:3128" }, plain)
		expect(url?.username).toBe("al%40ice")
		expect(url?.password).toBe("p%25ss")
	})

	it("names a generic setting when the source is unknown", () => {
		expect(() => proxyForTarget({ httpsProxy: "socks5://proxy.corp" }, secure)).toThrow(/^the proxy setting uses/)
	})

	it("does not parse the proxy value when NO_PROXY bypasses the target", () => {
		expect(proxyForTarget({ httpsProxy: "socks5://proxy.corp", noProxy: "example.com" }, secure)).toBeUndefined()
	})

	it("resolves end to end from KIMCHI_PROXY over HTTPS_PROXY", () => {
		const env = resolveProxyEnv({ KIMCHI_PROXY: "proxy.corp:3128", HTTPS_PROXY: "https://other:1" })
		expect(proxyForTarget(env, secure)?.href).toBe("http://proxy.corp:3128/")
	})

	it("names KIMCHI_PROXY when it holds the bad value", () => {
		const env = resolveProxyEnv({ KIMCHI_PROXY: "socks5://proxy.corp", HTTPS_PROXY: "http://other:1" })
		expect(() => proxyForTarget(env, secure)).toThrow(/^KIMCHI_PROXY uses/)
	})
})

describe("NO_PROXY extended forms", () => {
	const env = (noProxy: string): ProxyEnv => ({
		httpProxy: "http://proxy:8080",
		httpsProxy: "http://proxy:8080",
		noProxy,
	})
	const bypasses = (noProxy: string, host: string, port = 80) =>
		proxyForTarget(env(noProxy), { host, port, secure: false }) === undefined

	it("matches an IPv4 target inside a CIDR entry", () => {
		expect(bypasses("10.0.0.0/8", "10.1.2.3")).toBe(true)
		expect(bypasses("192.168.0.0/16", "192.168.255.1")).toBe(true)
	})

	it("does not match an IPv4 target outside a CIDR entry", () => {
		expect(bypasses("10.0.0.0/8", "11.0.0.1")).toBe(false)
	})

	it("matches an IPv6 target inside a CIDR entry, with or without brackets", () => {
		expect(bypasses("fd00::/8", "fd12::1")).toBe(true)
		expect(bypasses("fd00::/8", "[fd12::1]")).toBe(true)
		expect(bypasses("fd00::/8", "fe80::1")).toBe(false)
	})

	it("does not match across IP families", () => {
		expect(bypasses("10.0.0.0/8", "::1")).toBe(false)
		expect(bypasses("::/0", "10.0.0.1")).toBe(false)
	})

	it("matches an IPv4-mapped IPv6 target against an IPv4 CIDR", () => {
		expect(bypasses("10.0.0.0/8", "::ffff:10.0.0.1")).toBe(true)
	})

	it("does not apply a CIDR entry to a host name", () => {
		expect(bypasses("10.0.0.0/8", "example.com")).toBe(false)
	})

	it("treats an invalid CIDR entry as a plain name that matches nothing useful", () => {
		expect(bypasses("10.0.0.0/99", "10.0.0.1")).toBe(false)
		expect(bypasses("not-an-ip/8", "example.com")).toBe(false)
	})

	it("matches a bracketed IPv6 target against bare and bracketed entries", () => {
		expect(bypasses("::1", "[::1]")).toBe(true)
		expect(bypasses("[::1]", "[::1]")).toBe(true)
		expect(bypasses("[::1]", "::1")).toBe(true)
		expect(bypasses("0:0:0:0:0:0:0:1", "[::1]")).toBe(true)
		expect(bypasses("::2", "[::1]")).toBe(false)
	})

	it("matches a bracketed IPv6 entry with a port only on that port", () => {
		expect(bypasses("[::1]:8080", "::1", 8080)).toBe(true)
		expect(bypasses("[::1]:8080", "::1", 80)).toBe(false)
	})

	it("matches IPv4 literal entries exactly and never as a suffix", () => {
		expect(bypasses("10.0.0.1", "10.0.0.1")).toBe(true)
		expect(bypasses("0.1", "10.0.0.1")).toBe(false)
		expect(bypasses("10.0.0.2", "10.0.0.1")).toBe(false)
	})

	it("ignores a trailing dot on the target or the entry", () => {
		expect(bypasses("example.com", "example.com.")).toBe(true)
		expect(bypasses("example.com.", "example.com")).toBe(true)
		expect(bypasses("example.com.", "api.example.com.")).toBe(true)
		expect(bypasses(".example.com.", "api.example.com")).toBe(true)
		expect(bypasses("example.com.", "badexample.com")).toBe(false)
	})

	it("ignores an entry that is only a dot", () => {
		expect(bypasses(".", "example.com")).toBe(false)
	})

	it("matches a trailing-dot entry with a port", () => {
		expect(bypasses("example.com.:8080", "example.com", 8080)).toBe(true)
		expect(bypasses("example.com.:8080", "example.com", 80)).toBe(false)
	})

	it("matches a *. wildcard entry against subdomains only, not the apex", () => {
		expect(bypasses("*.corp.com", "api.corp.com")).toBe(true)
		expect(bypasses("*.corp.com", "a.b.corp.com")).toBe(true)
		expect(bypasses("*.corp.com", "corp.com")).toBe(false)
		expect(bypasses("*.corp.com", "badcorp.com")).toBe(false)
	})

	it("matches a *. wildcard entry case-insensitively and with a trailing dot", () => {
		expect(bypasses("*.CORP.com.", "API.corp.COM")).toBe(true)
	})

	it("matches a *. wildcard entry with a port only on that port", () => {
		expect(bypasses("*.corp.com:8080", "api.corp.com", 8080)).toBe(true)
		expect(bypasses("*.corp.com:8080", "api.corp.com", 80)).toBe(false)
	})

	it("matches *:port against every host on that port only", () => {
		expect(bypasses("*:8080", "example.com", 8080)).toBe(true)
		expect(bypasses("*:8080", "10.0.0.1", 8080)).toBe(true)
		expect(bypasses("*:8080", "example.com", 80)).toBe(false)
	})

	it("ignores a wildcard entry with no domain", () => {
		expect(bypasses("*.", "example.com")).toBe(false)
	})
})

describe("proxyForTarget", () => {
	it("uses httpsProxy for secure targets and httpProxy for plain targets", () => {
		const env = {
			httpProxy: "http://http-proxy:8080",
			httpsProxy: "http://https-proxy:8443",
		}

		expect(proxyForTarget(env, { host: "example.com", port: 443, secure: true })?.href).toBe("http://https-proxy:8443/")
		expect(proxyForTarget(env, { host: "example.com", port: 80, secure: false })?.href).toBe("http://http-proxy:8080/")
	})

	it("returns undefined when no proxy is set", () => {
		expect(proxyForTarget({}, { host: "example.com", port: 443, secure: true })).toBeUndefined()
		expect(proxyForTarget({}, { host: "example.com", port: 80, secure: false })).toBeUndefined()
	})

	it("NO_PROXY * bypasses every host", () => {
		const env = {
			httpProxy: "http://http-proxy:8080",
			httpsProxy: "http://https-proxy:8443",
			noProxy: "*",
		}

		expect(proxyForTarget(env, { host: "example.com", port: 80, secure: false })).toBeUndefined()
		expect(proxyForTarget(env, { host: "other.test", port: 443, secure: true })).toBeUndefined()
	})

	it("NO_PROXY matches an exact host and its subdomains, with or without a leading dot", () => {
		const env = { httpProxy: "http://proxy:8080" }

		expect(
			proxyForTarget({ ...env, noProxy: "example.com" }, { host: "example.com", port: 80, secure: false }),
		).toBeUndefined()
		expect(
			proxyForTarget({ ...env, noProxy: "example.com" }, { host: "api.example.com", port: 80, secure: false }),
		).toBeUndefined()
		expect(
			proxyForTarget({ ...env, noProxy: ".example.com" }, { host: "example.com", port: 80, secure: false }),
		).toBeUndefined()
		expect(
			proxyForTarget({ ...env, noProxy: ".example.com" }, { host: "api.example.com", port: 80, secure: false }),
		).toBeUndefined()
	})

	it("NO_PROXY does not match a partial label", () => {
		expect(
			proxyForTarget(
				{ httpProxy: "http://proxy:8080", noProxy: "example.com" },
				{ host: "badexample.com", port: 80, secure: false },
			)?.href,
		).toBe("http://proxy:8080/")
	})

	it("NO_PROXY host:port matches only that port", () => {
		const env = { httpProxy: "http://proxy:8080", noProxy: "example.com:8080" }

		expect(proxyForTarget(env, { host: "example.com", port: 8080, secure: false })).toBeUndefined()
		expect(proxyForTarget(env, { host: "example.com", port: 8081, secure: false })?.href).toBe("http://proxy:8080/")
	})

	it("NO_PROXY accepts comma and space separated lists, case-insensitively", () => {
		const env = {
			httpProxy: "http://proxy:8080",
			noProxy: "EXAMPLE.COM, api.other.test INTERNAL.TEST",
		}

		expect(proxyForTarget(env, { host: "example.com", port: 80, secure: false })).toBeUndefined()
		expect(proxyForTarget(env, { host: "API.OTHER.TEST", port: 80, secure: false })).toBeUndefined()
		expect(proxyForTarget(env, { host: "internal.test", port: 80, secure: false })).toBeUndefined()
	})
})

describe("proxySettingName", () => {
	const env: ProxyEnv = { httpProxySource: "http_proxy", httpsProxySource: "KIMCHI_PROXY" }

	it("names the variable for the target's scheme", () => {
		expect(proxySettingName(env, false)).toBe("http_proxy")
		expect(proxySettingName(env, true)).toBe("KIMCHI_PROXY")
	})

	it("falls back to a generic name when the source is unknown", () => {
		expect(proxySettingName({}, true)).toBe("the proxy setting")
		expect(proxySettingName({}, false)).toBe("the proxy setting")
	})
})
