import { afterEach, describe, expect, it, vi } from "vitest"
import { GatewayConnectorError } from "../../mcp/gateway-connections.js"
import {
	APP_NOT_FOUND_MESSAGE,
	BAD_LINK_MESSAGE,
	createGitClient,
	type GitClientDeps,
	listGitApps,
	startGitLogin,
	toGitApp,
	waitForGitConnected,
} from "./client.js"

const BASE = "http://api.test"
const APPS = `${BASE}/ai-optimizer/v1beta/organizations/org-1/oauth-apps`

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>

function deps(handler: Handler, overrides: Partial<GitClientDeps> = {}) {
	const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init ?? {}))
	const credentials = vi.fn(() => ({ token: "tok", source: "api-key" as const }))
	return {
		fetch,
		credentials,
		deps: {
			credentials,
			endpoint: BASE,
			orgId: "org-1",
			webAppUrl: "https://console.test/",
			fetch,
			...overrides,
		} satisfies GitClientDeps,
	}
}

const github = (id: string, extra: Record<string, unknown> = {}) => ({
	id,
	name: id,
	hostPatterns: ["github.com", "api.github.com"],
	...extra,
})

afterEach(() => {
	vi.useRealTimers()
})

describe("toGitApp", () => {
	it("classifies GitHub and GitLab by host pattern, case-insensitive, with wildcards", () => {
		expect(toGitApp({ id: "a", name: "A", hostPatterns: ["GitHub.com"] })).toMatchObject({
			provider: "github",
			host: "github.com",
		})
		expect(toGitApp({ id: "b", name: "B", hostPatterns: ["*.github.com"] })?.provider).toBe("github")
		expect(toGitApp({ id: "c", name: "C", hostPatterns: ["gitlab.com"] })).toMatchObject({
			provider: "gitlab",
			host: "gitlab.com",
		})
		expect(toGitApp({ id: "d", name: "D", hostPatterns: ["*.GITLAB.com"] })?.provider).toBe("gitlab")
	})

	it("keeps apps for other hosts as other, and never classifies look-alike hosts as GitHub or GitLab", () => {
		expect(toGitApp({ id: "a", name: "A", hostPatterns: ["linear.app"] })).toMatchObject({
			provider: "other",
			host: "linear.app",
		})
		expect(toGitApp({ id: "b", name: "B", hostPatterns: ["api.github.com"] })).toMatchObject({
			provider: "other",
			host: "api.github.com",
		})
		expect(toGitApp({ id: "c", name: "C", hostPatterns: ["github.com.evil.test", "notgitlab.com"] })).toMatchObject({
			provider: "other",
			host: "github.com.evil.test",
		})
	})

	it("uses the first host pattern for other apps, without a leading *. and in lower case", () => {
		expect(toGitApp({ id: "s", name: "Sentry", hostPatterns: ["*.example.com"] })?.host).toBe("example.com")
		expect(toGitApp({ id: "s", name: "Sentry", hostPatterns: ["Sentry.io", "*.sentry.io"] })).toMatchObject({
			id: "s",
			name: "Sentry",
			provider: "other",
			host: "sentry.io",
			state: "never",
		})
		expect(toGitApp({ id: "s", name: "S", hostPatterns: ["", "jira.example.com"] })?.host).toBe("jira.example.com")
	})

	it("finds GitHub and GitLab in any position of the host patterns", () => {
		expect(toGitApp({ id: "a", name: "A", hostPatterns: ["api.github.com", "github.com"] })).toMatchObject({
			provider: "github",
			host: "github.com",
		})
	})

	it("drops apps without host patterns", () => {
		expect(toGitApp({ id: "d", name: "D" })).toBeUndefined()
		expect(toGitApp({ id: "e", name: "E", hostPatterns: [] })).toBeUndefined()
		expect(toGitApp({ id: "f", name: "F", hostPatterns: ["", "  "] })).toBeUndefined()
		expect(toGitApp({ id: "g", name: "G", hostPatterns: [42] })).toBeUndefined()
	})

	it("drops MCP-only DCR apps, which carry discovery", () => {
		expect(toGitApp(github("x", { discovery: { mode: "MODE_MCP_DCR" } }))).toBeUndefined()
		expect(toGitApp(github("y", { discovery: null }))).toBeDefined()
		expect(
			toGitApp({ id: "z", name: "Z", hostPatterns: ["mcp.example.com"], discovery: { mode: "MODE_MCP_DCR" } }),
		).toBeUndefined()
	})

	it("drops entries without an id and falls back to the id for a missing name", () => {
		expect(toGitApp({ name: "x", hostPatterns: ["github.com"] })).toBeUndefined()
		expect(toGitApp(null)).toBeUndefined()
		expect(toGitApp({ id: "only-id", hostPatterns: ["github.com"] })?.name).toBe("only-id")
	})

	it("maps the caller state", () => {
		const state = (callerState?: string) => toGitApp(github("a", { callerState }))?.state
		expect(state("CONNECTION_STATE_CONNECTED")).toBe("connected")
		expect(state("CONNECTION_STATE_DISCONNECTED")).toBe("disconnected")
		expect(state("CONNECTION_STATE_ERROR")).toBe("error")
		expect(state("CONNECTION_STATE_UNSPECIFIED")).toBe("never")
		expect(state(undefined)).toBe("never")
	})
})

describe("listGitApps", () => {
	it("follows the page cursor and sorts GitHub first, then GitLab, then by name", async () => {
		const { deps: d, fetch } = deps((url) => {
			if (url.includes("page.cursor=p2")) {
				return json(200, { items: [github("Alpha")], nextPageCursor: "" })
			}
			return json(200, {
				items: [{ id: "gl", name: "Gitlab", hostPatterns: ["gitlab.com"] }, github("Zeta")],
				nextPageCursor: "p2",
			})
		})
		const apps = await listGitApps(d)
		expect(apps.map((a) => a.name)).toEqual(["Alpha", "Zeta", "Gitlab"])
		expect(fetch).toHaveBeenCalledTimes(2)
		expect(fetch.mock.calls[0]?.[0]).toBe(`${APPS}?page.limit=100`)
		expect(fetch.mock.calls[1]?.[0]).toBe(`${APPS}?page.limit=100&page.cursor=p2`)
	})

	it("stops when the cursor repeats", async () => {
		const { deps: d, fetch } = deps(() => json(200, { items: [], nextPageCursor: "same" }))
		await expect(listGitApps(d)).resolves.toEqual([])
		expect(fetch).toHaveBeenCalledTimes(2)
	})

	it("stops after 50 pages", async () => {
		let n = 0
		const { deps: d, fetch } = deps(() => json(200, { items: [], nextPageCursor: `c${n++}` }))
		await listGitApps(d)
		expect(fetch).toHaveBeenCalledTimes(50)
	})

	it("drops DCR apps and apps without hosts, and keeps non-git apps", async () => {
		const { deps: d } = deps(() =>
			json(200, {
				items: [
					github("dcr", { discovery: { mode: "MODE_MCP_DCR" } }),
					{ id: "slack-dcr", name: "Slack MCP", hostPatterns: ["slack.com"], discovery: {} },
					{ id: "nohost", name: "No host", hostPatterns: [] },
					{ id: "slack", name: "Slack", hostPatterns: ["slack.com"] },
					github("real"),
				],
			}),
		)
		expect((await listGitApps(d)).map((a) => a.id)).toEqual(["real", "slack"])
	})

	it("sorts GitHub, then GitLab, then all other apps by name", async () => {
		const { deps: d } = deps(() =>
			json(200, {
				items: [
					{ id: "sentry", name: "Sentry", hostPatterns: ["sentry.io"] },
					{ id: "gl", name: "Gitlab", hostPatterns: ["gitlab.com"] },
					{ id: "atl", name: "Atlassian", hostPatterns: ["*.atlassian.net"] },
					github("Zeta"),
					github("Alpha"),
				],
			}),
		)
		expect((await listGitApps(d)).map((a) => a.name)).toEqual(["Alpha", "Zeta", "Gitlab", "Atlassian", "Sentry"])
	})

	it("treats a 404 as no git apps", async () => {
		const { deps: d } = deps(() => json(404, { message: "not found" }))
		await expect(listGitApps(d)).resolves.toEqual([])
	})

	it("throws on other errors", async () => {
		const { deps: d } = deps(() => json(500, { message: "down" }))
		await expect(listGitApps(d)).rejects.toThrow(/HTTP 500/)
	})

	it("throws on a body that is not JSON", async () => {
		const { deps: d } = deps(() => new Response("<html>", { status: 200 }))
		await expect(listGitApps(d)).rejects.toThrow("The server sent a response kimchi could not read.")
	})

	it("sends the credentials read for each request", async () => {
		const {
			deps: d,
			credentials,
			fetch,
		} = deps((url) => json(200, { items: [], nextPageCursor: url.includes("cursor") ? "" : "p2" }))
		credentials.mockReturnValueOnce({ token: "first", source: "api-key" })
		credentials.mockReturnValueOnce({ token: "second", source: "api-key" })
		await listGitApps(d)
		expect(credentials).toHaveBeenCalledTimes(2)
		expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer first")
		expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("Authorization")).toBe("Bearer second")
	})
})

describe("startGitLogin", () => {
	it("posts the org, the app and the console callback, and returns the link", async () => {
		const { deps: d, fetch } = deps(() => json(200, { authorizeUri: "https://github.com/login?x=1", state: "s" }))
		await expect(startGitLogin(d, "app/1")).resolves.toEqual({ authorizeUri: "https://github.com/login?x=1" })
		const [url, init] = fetch.mock.calls[0] ?? []
		expect(url).toBe(`${APPS}/app%2F1/login:start`)
		expect(init?.method).toBe("POST")
		expect(JSON.parse(String(init?.body))).toEqual({
			organizationId: "org-1",
			id: "app/1",
			redirectUri: "https://console.test/oauth/callback",
		})
	})

	it("rejects a link that is not https", async () => {
		const { deps: d } = deps(() => json(200, { authorizeUri: "http://github.com/login", state: "s" }))
		await expect(startGitLogin(d, "a")).rejects.toThrow(BAD_LINK_MESSAGE)
	})

	it("rejects a missing or broken link", async () => {
		await expect(startGitLogin(deps(() => json(200, { state: "s" })).deps, "a")).rejects.toThrow(BAD_LINK_MESSAGE)
		await expect(startGitLogin(deps(() => json(200, { authorizeUri: "::" })).deps, "a")).rejects.toThrow(
			BAD_LINK_MESSAGE,
		)
	})

	it("rejects a reply without a login state", async () => {
		const { deps: d } = deps(() => json(200, { authorizeUri: "https://github.com/login" }))
		await expect(startGitLogin(d, "a")).rejects.toThrow(BAD_LINK_MESSAGE)
	})

	it("says the app is gone on 404", async () => {
		const { deps: d } = deps(() => json(404, { message: "not found" }))
		await expect(startGitLogin(d, "a")).rejects.toThrow(APP_NOT_FOUND_MESSAGE)
	})

	it("passes other HTTP errors on", async () => {
		vi.useFakeTimers()
		const { deps: d } = deps(() => json(500, { message: "down" }))
		const result = startGitLogin(d, "a").catch((err: unknown) => err)
		// The gateway client retries a 500 twice before it gives up.
		await vi.advanceTimersByTimeAsync(5_000)
		const err = await result
		expect(err).toBeInstanceOf(GatewayConnectorError)
		expect(err).toMatchObject({ status: 500, message: "down" })
	})

	it("reads the credentials for the request", async () => {
		const { deps: d, credentials, fetch } = deps(() => json(200, { authorizeUri: "https://x.test/a", state: "s" }))
		credentials.mockReturnValueOnce({ token: "fresh", source: "api-key" })
		await startGitLogin(d, "a")
		expect(credentials).toHaveBeenCalledTimes(1)
		expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer fresh")
	})
})

describe("waitForGitConnected", () => {
	function states(...sequence: Array<string | Error>) {
		let i = 0
		return deps(() => {
			const next = sequence[Math.min(i++, sequence.length - 1)]
			if (next instanceof Error) throw next
			return json(200, { id: "a", callerState: next })
		})
	}

	it("returns connected once the state is CONNECTED", async () => {
		vi.useFakeTimers()
		const { deps: d, fetch } = states("CONNECTION_STATE_UNSPECIFIED", "CONNECTION_STATE_CONNECTED")
		const result = waitForGitConnected(d, "a", { signal: new AbortController().signal })
		await vi.advanceTimersByTimeAsync(1_500)
		await expect(result).resolves.toBe("connected")
		expect(fetch).toHaveBeenCalledTimes(2)
		expect(fetch.mock.calls[0]?.[0]).toBe(`${APPS}/a`)
	})

	it("keeps waiting through ERROR and DISCONNECTED left over from earlier refreshes", async () => {
		vi.useFakeTimers()
		const { deps: d } = states("CONNECTION_STATE_ERROR", "CONNECTION_STATE_DISCONNECTED", "CONNECTION_STATE_CONNECTED")
		const result = waitForGitConnected(d, "a", { signal: new AbortController().signal })
		await vi.advanceTimersByTimeAsync(3_000)
		await expect(result).resolves.toBe("connected")
	})

	it("keeps polling after a failed poll", async () => {
		vi.useFakeTimers()
		// Three errors: the first attempt and the gateway client's two retries all fail.
		const err = new Error("socket hang up")
		const { deps: d, fetch } = states(err, err, err, "CONNECTION_STATE_CONNECTED")
		const result = waitForGitConnected(d, "a", { signal: new AbortController().signal })
		await vi.advanceTimersByTimeAsync(5_000)
		await expect(result).resolves.toBe("connected")
		expect(fetch).toHaveBeenCalledTimes(4)
	})

	it("keeps polling after a poll that fails with an HTTP error", async () => {
		vi.useFakeTimers()
		let i = 0
		const { deps: d } = deps(() =>
			i++ === 0 ? json(403, { message: "no" }) : json(200, { callerState: "CONNECTION_STATE_CONNECTED" }),
		)
		const result = waitForGitConnected(d, "a", { signal: new AbortController().signal })
		await vi.advanceTimersByTimeAsync(1_500)
		await expect(result).resolves.toBe("connected")
	})

	it("times out after 10 minutes by default, polling every 1.5 s", async () => {
		vi.useFakeTimers()
		const { deps: d, fetch } = states("CONNECTION_STATE_UNSPECIFIED")
		const result = waitForGitConnected(d, "a", { signal: new AbortController().signal })
		await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
		let settled = false
		void result.then(() => {
			settled = true
		})
		await Promise.resolve()
		expect(settled).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		await expect(result).resolves.toBe("timeout")
		expect(fetch).toHaveBeenCalledTimes(401)
	})

	it("honours a custom timeout and interval", async () => {
		vi.useFakeTimers()
		const { deps: d, fetch } = states("CONNECTION_STATE_UNSPECIFIED")
		const result = waitForGitConnected(d, "a", {
			signal: new AbortController().signal,
			timeoutMs: 1_000,
			pollIntervalMs: 400,
		})
		await vi.advanceTimersByTimeAsync(1_000)
		await expect(result).resolves.toBe("timeout")
		expect(fetch).toHaveBeenCalledTimes(4)
	})

	it("returns cancelled when aborted before the first poll", async () => {
		const controller = new AbortController()
		controller.abort()
		const { deps: d, fetch } = states("CONNECTION_STATE_CONNECTED")
		await expect(waitForGitConnected(d, "a", { signal: controller.signal })).resolves.toBe("cancelled")
		expect(fetch).not.toHaveBeenCalled()
	})

	it("returns cancelled when aborted during the sleep", async () => {
		vi.useFakeTimers()
		const controller = new AbortController()
		const { deps: d, fetch } = states("CONNECTION_STATE_UNSPECIFIED")
		const result = waitForGitConnected(d, "a", { signal: controller.signal })
		await vi.advanceTimersByTimeAsync(500)
		controller.abort()
		await expect(result).resolves.toBe("cancelled")
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it("returns cancelled when aborted during a poll", async () => {
		const controller = new AbortController()
		const { deps: d } = deps((_url, init) => {
			controller.abort()
			throw init.signal?.reason ?? new Error("aborted")
		})
		await expect(waitForGitConnected(d, "a", { signal: controller.signal })).resolves.toBe("cancelled")
	})

	it("reads the credentials for every poll", async () => {
		vi.useFakeTimers()
		const { deps: d, credentials } = states("CONNECTION_STATE_UNSPECIFIED", "CONNECTION_STATE_CONNECTED")
		const result = waitForGitConnected(d, "a", { signal: new AbortController().signal })
		await vi.advanceTimersByTimeAsync(1_500)
		await result
		expect(credentials).toHaveBeenCalledTimes(2)
	})

	it("sends the credentials read for each poll", async () => {
		vi.useFakeTimers()
		const { deps: d, credentials, fetch } = states("CONNECTION_STATE_UNSPECIFIED", "CONNECTION_STATE_CONNECTED")
		credentials.mockReturnValueOnce({ token: "first", source: "api-key" })
		credentials.mockReturnValueOnce({ token: "second", source: "api-key" })
		const result = waitForGitConnected(d, "a", { signal: new AbortController().signal })
		await vi.advanceTimersByTimeAsync(1_500)
		await expect(result).resolves.toBe("connected")
		expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer first")
		expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("Authorization")).toBe("Bearer second")
	})
})

describe("createGitClient", () => {
	it("binds the functions to the deps", async () => {
		const { deps: d, fetch } = deps((url) => {
			if (url.endsWith("login:start")) return json(200, { authorizeUri: "https://x.test/a", state: "s" })
			if (url.includes("page.limit")) return json(200, { items: [github("gh")] })
			return json(200, { callerState: "CONNECTION_STATE_CONNECTED" })
		})
		const client = createGitClient(d)
		expect((await client.listApps()).map((a) => a.id)).toEqual(["gh"])
		expect(await client.startLogin("gh")).toEqual({ authorizeUri: "https://x.test/a" })
		expect(await client.waitForConnected("gh", { signal: new AbortController().signal })).toBe("connected")
		expect(fetch).toHaveBeenCalledTimes(3)
	})
})
