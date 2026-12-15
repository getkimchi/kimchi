import { createHash, randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import type { OAuthLoginCallbacks } from "@earendil-works/pi-ai/oauth"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { KimchiOAuthConfig } from "../oauth-config.js"
import {
	authorizationCodeFromManualInput,
	buildAuthorizeUrl,
	effectiveStoredOAuthExpiryMs,
	generateCodeChallenge,
	generateCodeVerifier,
	generateOAuthState,
	isInvalidGrantError,
	loginWithKimchiOauth,
	OAuthTokenError,
	refreshKimchiOauth,
	revokeKimchiRefreshToken,
} from "./oauth.js"

// ---------------------------------------------------------------------------
// Mock authorization server (token endpoint), capturing requests for asserts.
// ---------------------------------------------------------------------------

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>()
	return {
		...actual,
		createHash: vi.fn(actual.createHash),
		randomBytes: vi.fn(actual.randomBytes),
	}
})

interface RecordedTokenRequest {
	params: URLSearchParams
}

interface MockTokenServer {
	server: Server
	url: string
	requests: RecordedTokenRequest[]
	respond: (params: URLSearchParams) => { status: number; body: unknown }
	setResponder(fn: (params: URLSearchParams) => { status: number; body: unknown }): void
	/** Organizations served on GET /v1/organizations. */
	organizations: Array<{ id: string; name?: string }>
	setOrganizations: (orgs: Array<{ id: string; name?: string }>) => void
	orgRequests: Array<{ authorization: string | null }>
	/** Names served on GET /v1/organizations/{id} (404 when unset). */
	organizationDetails: Record<string, string>
	setOrganizationDetails: (details: Record<string, string>) => void
	orgDetailRequests: Array<{ id: string; authorization: string | null }>
	close(): Promise<void>
}

function startMockTokenServer(): Promise<MockTokenServer> {
	const mock: Partial<MockTokenServer> = {
		requests: [],
		organizations: [{ id: "org-default", name: "Default Org" }],
		orgRequests: [],
		organizationDetails: {},
		orgDetailRequests: [],
	}
	mock.respond = (params) => {
		expect(params.get("refresh_token")).toBe("rt-1")
		return {
			status: 200,
			body: { access_token: "at-2", id_token: "id-2", refresh_token: "rt-2", expires_in: 3600 },
		}
	}
	mock.setResponder = (fn) => {
		mock.respond = fn
	}
	mock.setOrganizations = (orgs) => {
		mock.organizations = orgs
	}
	mock.setOrganizationDetails = (details) => {
		mock.organizationDetails = details
	}
	return new Promise<MockTokenServer>((resolve, reject) => {
		const server = createServer((req, res) => {
			const path = req.url?.split("?")[0]
			if (req.method === "GET" && path?.startsWith("/v1/organizations/")) {
				const id = decodeURIComponent(path.slice("/v1/organizations/".length))
				mock.orgDetailRequests?.push({ id, authorization: req.headers.authorization ?? null })
				const name = mock.organizationDetails?.[id]
				if (name === undefined) {
					res.writeHead(404).end()
					return
				}
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ id, name }))
				return
			}
			if (req.method === "GET" && path === "/v1/organizations") {
				mock.orgRequests?.push({ authorization: req.headers.authorization ?? null })
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ organizations: mock.organizations }))
				return
			}
			if (req.method !== "POST" || req.url === undefined) {
				res.writeHead(404).end()
				return
			}
			let body = ""
			req.setEncoding("utf-8")
			req.on("data", (chunk) => {
				body += chunk
			})
			req.on("end", () => {
				const params = new URLSearchParams(body)
				mock.requests?.push({ params })
				const { status, body: responseBody } = (mock.respond ?? (() => ({ status: 500, body: {} })))(params)
				if (typeof responseBody === "string") {
					res.writeHead(status, { "content-type": "text/html" })
					res.end(responseBody)
					return
				}
				res.writeHead(status, { "content-type": "application/json" })
				res.end(JSON.stringify(responseBody))
			})
			req.on("error", reject)
		})
		server.on("error", reject)
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo
			resolve({
				server,
				url: `http://127.0.0.1:${port}`,
				requests: mock.requests as RecordedTokenRequest[],
				respond: mock.respond as MockTokenServer["respond"],
				setResponder: mock.setResponder as MockTokenServer["setResponder"],
				organizations: mock.organizations as Array<{ id: string; name?: string }>,
				setOrganizations: mock.setOrganizations as MockTokenServer["setOrganizations"],
				orgRequests: mock.orgRequests as Array<{ authorization: string | null }>,
				organizationDetails: mock.organizationDetails as Record<string, string>,
				setOrganizationDetails: mock.setOrganizationDetails as MockTokenServer["setOrganizationDetails"],
				orgDetailRequests: mock.orgDetailRequests as Array<{ id: string; authorization: string | null }>,
				close: () =>
					new Promise<void>((done) => {
						server.closeAllConnections?.()
						server.close(() => done())
					}),
			})
		})
	})
}

function configFor(tokenUrl: string, overrides: Partial<KimchiOAuthConfig> = {}): KimchiOAuthConfig {
	return {
		region: "us",
		authorizeUrl: "https://login.kimchi.dev/authorize",
		tokenUrl: `${tokenUrl}/token`,
		organizationsUrl: `${tokenUrl}/v1/organizations`,
		clientId: "test-client",
		useIdToken: true,
		...overrides,
	}
}

/** The fixed production port (8765) is the registered Auth0 redirect URI.
 * Tests cannot use it: another Kimchi session may legitimately hold it
 * mid-login on a developer's machine. Every login below binds an ephemeral
 * port instead (callbackPort: 0) — the redirect URI is read back from the
 * bound server, so the flow is identical apart from the port. */
function login(config: KimchiOAuthConfig, callbacks: OAuthLoginCallbacks) {
	return loginWithKimchiOauth(config, callbacks, { callbackPort: 0 })
}

function makeCallbacks(overrides: Partial<OAuthLoginCallbacks> = {}) {
	const authUrls: string[] = []
	const callbacks: OAuthLoginCallbacks = {
		onAuth: (info) => authUrls.push(info.url),
		onPrompt: () => Promise.reject(new Error("unexpected prompt")),
		onSelect: () => Promise.reject(new Error("unexpected select")),
		onDeviceCode: () => {},
		signal: new AbortController().signal,
		...overrides,
	}
	return { callbacks, authUrls }
}

/** Extract the loopback redirect_uri + state out of the surfaced authorize URL. */
function authorizeUrlParts(authUrl: string): { state: string; redirectUri: string } {
	const url = new URL(authUrl)
	return {
		state: url.searchParams.get("state") as string,
		redirectUri: url.searchParams.get("redirect_uri") as string,
	}
}

/** Drive the browser leg: hit the login's loopback server like an IdP redirect
 * would. The advertised redirect URI uses `localhost`; the server binds
 * loopback IPv4, so the probe targets 127.0.0.1 directly. */
async function driveBrowserCallback(redirectUri: string, params: Record<string, string>): Promise<void> {
	const url = new URL(redirectUri)
	url.hostname = "127.0.0.1"
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
	await fetch(url)
}

let mock: MockTokenServer
beforeEach(async () => {
	const actualCrypto = await vi.importActual<typeof import("node:crypto")>("node:crypto")
	vi.mocked(randomBytes).mockReset().mockImplementation(actualCrypto.randomBytes)
	vi.mocked(createHash).mockReset().mockImplementation(actualCrypto.createHash)
	mock = await startMockTokenServer()
})
afterEach(async () => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
	await mock.close()
})

describe("PKCE", () => {
	it("generates an RFC 7636 verifier and S256 challenge (appendix B vector)", () => {
		const verifier = generateCodeVerifier()
		expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
		expect(generateCodeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
			"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
		)
	})

	it("generates distinct states", () => {
		expect(generateOAuthState()).not.toBe(generateOAuthState())
	})
})

describe("buildAuthorizeUrl", () => {
	it("builds the authorization-code + PKCE URL with offline_access scope", () => {
		const url = new URL(
			buildAuthorizeUrl(configFor("http://127.0.0.1:1"), {
				codeChallenge: "challenge-x",
				state: "state-y",
				redirectUri: "http://127.0.0.1:1234/callback",
			}),
		)
		expect(url.origin).toBe("https://login.kimchi.dev")
		expect(url.pathname).toBe("/authorize")
		expect(url.searchParams.get("response_type")).toBe("code")
		expect(url.searchParams.get("client_id")).toBe("test-client")
		expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:1234/callback")
		expect(url.searchParams.get("scope")).toBe("openid profile email offline_access")
		expect(url.searchParams.get("state")).toBe("state-y")
		expect(url.searchParams.get("code_challenge")).toBe("challenge-x")
		expect(url.searchParams.get("code_challenge_method")).toBe("S256")
		expect(url.searchParams.has("audience")).toBe(false)
	})

	it("includes audience when configured", () => {
		const url = new URL(
			buildAuthorizeUrl(configFor("http://127.0.0.1:1", { audience: "https://llm.kimchi.dev" }), {
				codeChallenge: "c",
				state: "s",
				redirectUri: "http://127.0.0.1:1/callback",
			}),
		)
		expect(url.searchParams.get("audience")).toBe("https://llm.kimchi.dev")
	})
})

describe("authorizationCodeFromManualInput", () => {
	const redirectUri = "http://127.0.0.1:4321/callback"

	it("extracts the code from a pasted redirect URL", () => {
		expect(authorizationCodeFromManualInput(`${redirectUri}?code=abc&state=st-1`, "st-1", redirectUri).code).toBe("abc")
	})

	it("rejects non-URL input with guidance", () => {
		expect(() => authorizationCodeFromManualInput("not a url", "st-1", redirectUri)).toThrow(/full callback URL/)
	})

	it("rejects a URL for a different login server", () => {
		expect(() =>
			authorizationCodeFromManualInput(`http://127.0.0.1:9999/callback?code=x&state=st-1`, "st-1", redirectUri),
		).toThrow(/must start with/)
	})

	it("rejects a state mismatch", () => {
		expect(() => authorizationCodeFromManualInput(`${redirectUri}?code=x&state=other`, "st-1", redirectUri)).toThrow(
			/state mismatch/,
		)
	})

	it("surfaces IdP errors as OAuthTokenError with their code", () => {
		let error: unknown
		try {
			authorizationCodeFromManualInput(
				`${redirectUri}?error=access_denied&error_description=nope&state=st-1`,
				"st-1",
				redirectUri,
			)
		} catch (err) {
			error = err
		}
		expect(error).toBeInstanceOf(OAuthTokenError)
		expect((error as OAuthTokenError).code).toBe("access_denied")
		expect((error as OAuthTokenError).message).toContain("nope")
	})

	it("rejects URLs without a code", () => {
		expect(() => authorizationCodeFromManualInput(`${redirectUri}?state=st-1`, "st-1", redirectUri)).toThrow(
			/no authorization code/,
		)
	})
})

describe("loginWithKimchiOauth", () => {
	it("aborts before authorization or token exchange when verifier generation fails", async () => {
		vi.mocked(randomBytes).mockImplementationOnce(() => {
			throw new Error("synthetic verifier RNG failure")
		})
		const { callbacks, authUrls } = makeCallbacks()

		await expect(login(configFor(mock.url), callbacks)).rejects.toThrow("synthetic verifier RNG failure")

		expect(authUrls).toEqual([])
		expect(mock.requests).toEqual([])
	})

	it("aborts before authorization or token exchange when state generation fails", async () => {
		const actualCrypto = await vi.importActual<typeof import("node:crypto")>("node:crypto")
		vi.mocked(randomBytes)
			.mockImplementationOnce(actualCrypto.randomBytes)
			.mockImplementationOnce(() => {
				throw new Error("synthetic state RNG failure")
			})
		const { callbacks, authUrls } = makeCallbacks()

		await expect(login(configFor(mock.url), callbacks)).rejects.toThrow("synthetic state RNG failure")

		expect(randomBytes).toHaveBeenCalledTimes(2)
		expect(authUrls).toEqual([])
		expect(mock.requests).toEqual([])
	})

	it("aborts before authorization or token exchange when PKCE hashing fails", async () => {
		// Reserve and release a concrete port so rebinding it below proves the
		// callback listener was never started before PKCE challenge generation.
		const portReservation = createServer()
		await new Promise<void>((resolve, reject) => {
			portReservation.once("error", reject)
			portReservation.listen(0, "127.0.0.1", resolve)
		})
		const callbackPort = (portReservation.address() as AddressInfo).port
		await new Promise<void>((resolve, reject) => {
			portReservation.close((error) => (error ? reject(error) : resolve()))
		})

		vi.mocked(createHash).mockImplementationOnce(() => {
			throw new Error("synthetic SHA-256 failure")
		})
		const { callbacks, authUrls } = makeCallbacks()

		await expect(loginWithKimchiOauth(configFor(mock.url), callbacks, { callbackPort })).rejects.toThrow(
			"synthetic SHA-256 failure",
		)

		expect(authUrls).toEqual([])
		expect(mock.requests).toEqual([])

		const portProbe = createServer()
		try {
			await new Promise<void>((resolve, reject) => {
				portProbe.once("error", reject)
				portProbe.listen(callbackPort, "127.0.0.1", resolve)
			})
		} finally {
			if (portProbe.listening) {
				await new Promise<void>((resolve) => portProbe.close(() => resolve()))
			}
		}
	})

	it("fails with guidance when the chosen callback port is already in use", async () => {
		// Bind a server on an ephemeral port, then point the login at that exact
		// port so its callback server hits EADDRINUSE (the fixed production
		// port cannot be used here — see the login() helper note above).
		const blocker = createServer()
		const blockerPort = await new Promise<number>((resolveListen) =>
			blocker.listen(0, "127.0.0.1", () => resolveListen((blocker.address() as AddressInfo).port)),
		)
		try {
			const { callbacks } = makeCallbacks()
			await expect(loginWithKimchiOauth(configFor(mock.url), callbacks, { callbackPort: blockerPort })).rejects.toThrow(
				new RegExp(`${blockerPort} is in use, probably by an unfinished CAST AI sign-in`),
			)
		} finally {
			await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()))
		}
	})
	it("surfaces the authorize URL with PKCE/scope params through onAuth", async () => {
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)
		// Attach the rejection assertion eagerly: the callback-driven rejection
		// must not settle without a handler (vitest flags those as unhandled).
		const rejection = expect(loginPromise).rejects.toThrow(/access_denied/)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const authUrl = new URL(authUrls[0])
		expect(authUrl.searchParams.get("response_type")).toBe("code")
		expect(authUrl.searchParams.get("scope")).toContain("offline_access")
		expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256")
		// The authorize URL's redirect_uri mirrors the bound ephemeral port and
		// uses the `localhost` host form. The production fixed port (8765,
		// the production fixed redirect URI is exercised via the KIMCHI_SSO_REDIRECT_URI constant.
		expect(authUrl.searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/callback$/)
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { error: "access_denied", error_description: "user cancelled", state })
		await rejection
	})

	it("completes the code exchange and returns a full credential (default: ID token as access)", async () => {
		mock.setResponder((params) => {
			expect(params.get("grant_type")).toBe("authorization_code")
			expect(params.get("client_id")).toBe("test-client")
			expect(params.get("code")).toBe("auth-code-1")
			expect(params.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/)
			return { status: 200, body: { access_token: "at-1", id_token: "id-1", refresh_token: "rt-1", expires_in: 3600 } }
		})
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)

		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "auth-code-1", state })

		const before = Date.now() - 1000
		const credential = await loginPromise
		expect(credential.access).toBe("id-1") // useIdToken default
		expect(credential.refresh).toBe("rt-1")
		expect(credential.expires).toBeGreaterThan(before + 3600_000 - 65_000)
		expect(credential.expires).toBeLessThanOrEqual(Date.now() + 3600_000 - 55_000)
		// Extras required for later refresh.
		expect(credential).toMatchObject({
			region: "us",
			tokenUrl: `${mock.url}/token`,
			clientId: "test-client",
			useIdToken: true,
			idToken: "id-1",
			accessToken: "at-1",
		})
		// A single organization is auto-selected and stored
		// with the credential; the org listing was fetched with the bearer.
		expect(credential.orgId).toBe("org-default")
		expect(credential.orgName).toBe("Default Org")
		expect(mock.orgRequests).toEqual([{ authorization: "Bearer id-1" }])
		expect(mock.requests).toHaveLength(1)
	})

	it("prompts for the organization when the account has several and stores the selection", async () => {
		mock.setOrganizations([
			{ id: "org-a", name: "Alpha Org" },
			{ id: "org-b", name: "Beta Org" },
		])
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-1", id_token: "id-1", refresh_token: "rt-1", expires_in: 3600 },
		}))
		const selections: Array<{ message: string; options: Array<{ id: string; label: string }> }> = []
		const { callbacks, authUrls } = makeCallbacks({
			onSelect: async (prompt) => {
				selections.push({ message: prompt.message, options: prompt.options })
				return "org-b"
			},
		})
		const loginPromise = login(configFor(mock.url), callbacks)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		const credential = await loginPromise
		expect(selections).toEqual([
			{
				message: "Select organization:",
				options: [
					{ id: "org-a", label: "Alpha Org" },
					{ id: "org-b", label: "Beta Org" },
				],
			},
		])
		expect(credential.orgId).toBe("org-b")
		expect(credential.orgName).toBe("Beta Org")
	})

	it("resolves a blank-listed organization name through the detail endpoint before storing it", async () => {
		// The users-API listing ships no name for some organizations (e.g. the
		// personal one) — the picker must not render an empty label for them.
		mock.setOrganizations([{ id: "org-a", name: "Alpha Org" }, { id: "org-personal" }])
		mock.setOrganizationDetails({ "org-personal": "My organization" })
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-1", id_token: "id-1", refresh_token: "rt-1", expires_in: 3600 },
		}))
		const selections: Array<{ message: string; options: Array<{ id: string; label: string }> }> = []
		const { callbacks, authUrls } = makeCallbacks({
			onSelect: async (prompt) => {
				selections.push({ message: prompt.message, options: prompt.options })
				return "org-personal"
			},
		})
		const loginPromise = login(configFor(mock.url), callbacks)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		const credential = await loginPromise
		expect(selections[0]?.options).toEqual([
			{ id: "org-a", label: "Alpha Org" },
			{ id: "org-personal", label: "My organization" },
		])
		// The detail lookup wore the same bearer as the listing.
		expect(mock.orgDetailRequests).toEqual([{ id: "org-personal", authorization: "Bearer id-1" }])
		expect(credential.orgId).toBe("org-personal")
		expect(credential.orgName).toBe("My organization")
	})

	it("labels a nameless organization as My organization when no name can be loaded", async () => {
		// Personal organizations ship without a name on both the listing and
		// the detail endpoint — the picker still needs a label.
		mock.setOrganizations([{ id: "org-blank", name: "" }]) // no detail entry → 404
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-1", id_token: "id-1", refresh_token: "rt-1", expires_in: 3600 },
		}))
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		const credential = await loginPromise
		// A single organization is auto-selected without prompting.
		expect(credential.orgId).toBe("org-blank")
		expect(credential.orgName).toBe("My organization")
		expect(mock.orgDetailRequests).toEqual([{ id: "org-blank", authorization: "Bearer id-1" }])
	})

	it("disambiguates several nameless organizations with id prefixes in the picker", async () => {
		mock.setOrganizations([
			{ id: "aaaaaaaa-0000-0000-0000-000000000001" },
			{ id: "bbbbbbbb-0000-0000-0000-000000000002" },
		])
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-1", id_token: "id-1", refresh_token: "rt-1", expires_in: 3600 },
		}))
		const selections: Array<{ message: string; options: Array<{ id: string; label: string }> }> = []
		const { callbacks, authUrls } = makeCallbacks({
			onSelect: async (prompt) => {
				selections.push({ message: prompt.message, options: prompt.options })
				return "bbbbbbbb-0000-0000-0000-000000000002"
			},
		})
		const loginPromise = login(configFor(mock.url), callbacks)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		const credential = await loginPromise
		expect(selections[0]?.options).toEqual([
			{ id: "aaaaaaaa-0000-0000-0000-000000000001", label: "My organization (aaaaaaaa)" },
			{ id: "bbbbbbbb-0000-0000-0000-000000000002", label: "My organization (bbbbbbbb)" },
		])
		expect(credential.orgName).toBe("My organization (bbbbbbbb)")
	})

	it("pages long organization lists through the selector instead of overflowing it", async () => {
		const orgs = Array.from({ length: 25 }, (_, i) => ({ id: `org-${i + 1}`, name: `Org ${i + 1}` }))
		mock.setOrganizations(orgs)
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-1", id_token: "id-1", refresh_token: "rt-1", expires_in: 3600 },
		}))
		const pages: Array<Array<{ id: string; label: string }>> = []
		let call = 0
		const { callbacks, authUrls } = makeCallbacks({
			onSelect: async (prompt) => {
				pages.push(prompt.options)
				// First page: walk to the "More organizations…" entry (last option).
				if (call === 0) {
					call += 1
					return prompt.options[prompt.options.length - 1]?.id
				}
				// Second page: pick the 13th organization overall.
				call += 1
				return "org-13"
			},
		})
		const loginPromise = login(configFor(mock.url), callbacks)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		const credential = await loginPromise

		// The first page is capped at 10 organizations + the paginator entry —
		// the upstream auth selector does not scroll, so this bounds the dialog.
		expect(pages[0]).toHaveLength(11)
		expect(pages[0]?.[9]).toEqual({ id: "org-10", label: "Org 10" })
		expect(pages[0]?.[10]?.id).toBe("__kimchi_more_organizations__")
		expect(pages[0]?.[10]?.label).toContain("15 more")
		// The second page continues where the first ended.
		expect(pages[1]?.[0]).toEqual({ id: "org-11", label: "Org 11" })
		expect(credential.orgId).toBe("org-13")
		expect(credential.orgName).toBe("Org 13")
	})

	it("cancels the login when the organization selection is dismissed", async () => {
		mock.setOrganizations([
			{ id: "org-a", name: "Alpha Org" },
			{ id: "org-b", name: "Beta Org" },
		])
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-1", id_token: "id-1", refresh_token: "rt-1", expires_in: 3600 },
		}))
		const { callbacks, authUrls } = makeCallbacks({ onSelect: async () => undefined })
		const loginPromise = login(configFor(mock.url), callbacks)
		const rejection = expect(loginPromise).rejects.toThrow("Login cancelled")
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		await rejection
	})

	it("fails with guidance when the account has no organizations", async () => {
		mock.setOrganizations([])
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-1", id_token: "id-1", refresh_token: "rt-1", expires_in: 3600 },
		}))
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)
		const rejection = expect(loginPromise).rejects.toThrow(/no organizations/)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		await rejection
	})

	it("uses the access token as the bearer when useIdToken is false", async () => {
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-9", id_token: "id-9", refresh_token: "rt-9", expires_in: 600 },
		}))
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url, { useIdToken: false }), callbacks)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		expect((await loginPromise).access).toBe("at-9")
	})

	it("fails closed when the response has no refresh token (offline_access missing)", async () => {
		mock.setResponder(() => ({ status: 200, body: { access_token: "at", id_token: "id", expires_in: 60 } }))
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)
		const rejection = expect(loginPromise).rejects.toThrow(/offline_access/)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		await rejection
	})

	it("rejects on callback state mismatch", async () => {
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)
		const rejection = expect(loginPromise).rejects.toThrow(/state mismatch/)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state: "wrong-state" })
		await rejection
		expect(mock.requests).toEqual([])
	})

	it("rejects a callback with missing state before exchanging its code", async () => {
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)
		const rejection = expect(loginPromise).rejects.toThrow(/state mismatch/)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "untrusted-code" })
		await rejection
		expect(mock.requests).toEqual([])
	})

	it("preserves RFC 6749 error codes without reflecting free-form descriptions", async () => {
		mock.setResponder(() => ({ status: 400, body: { error: "invalid_grant", error_description: "expired code" } }))
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)
		const rejection = loginPromise.catch((err: unknown) => err)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "dead-code", state })
		const error = await rejection
		expect(error).toBeInstanceOf(OAuthTokenError)
		expect(error).toMatchObject({ code: "invalid_grant", message: "Token request failed (400): invalid_grant" })
		expect((error as OAuthTokenError).message).not.toContain("expired code")
	})

	it.each([
		{ status: 502, expectedMessage: "Token request failed (502)" },
		{ status: 200, expectedMessage: "Token endpoint returned an invalid response (200)" },
	])("sanitizes a non-JSON authorization-code exchange response with status $status", async (testCase) => {
		const proxyBody = "<html>callback-code-secret refresh-token-secret</html>"
		mock.setResponder(() => ({ status: testCase.status, body: proxyBody }))
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url), callbacks)
		const rejection = loginPromise.catch((err: unknown) => err)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "callback-code-secret", state })

		const error = await rejection

		expect(error).toBeInstanceOf(OAuthTokenError)
		expect(error).toMatchObject({
			code: undefined,
			message: testCase.expectedMessage,
			status: testCase.status,
		})
		const verifier = mock.requests[0]?.params.get("code_verifier") ?? "missing-verifier"
		expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
		const outward = JSON.stringify({ message: (error as OAuthTokenError).message, stack: (error as Error).stack })
		for (const secret of [proxyBody, "callback-code-secret", "refresh-token-secret", verifier]) {
			expect(outward).not.toContain(secret)
		}
	})

	it("completes via the manual paste-back path (SSH/headless)", async () => {
		mock.setResponder((params) => {
			expect(params.get("code")).toBe("manual-code-1")
			return { status: 200, body: { access_token: "at-m", id_token: "id-m", refresh_token: "rt-m", expires_in: 120 } }
		})
		const { callbacks, authUrls } = makeCallbacks({
			onManualCodeInput: () => {
				// Wait for the URL (and thus the loopback port) to be known.
				return new Promise((resolve) => {
					vi.waitFor(() => {
						expect(authUrls).toHaveLength(1)
					}).then(() => {
						const { state, redirectUri } = authorizeUrlParts(authUrls[0])
						resolve(`${redirectUri}?code=manual-code-1&state=${state}`)
					})
				})
			},
		})
		const credential = await login(configFor(mock.url), callbacks)
		expect(credential.refresh).toBe("rt-m")
		expect(mock.requests).toHaveLength(1)
	})

	it("passes the audience to the token request when configured", async () => {
		mock.setResponder((params) => {
			expect(params.get("audience")).toBe("https://llm.kimchi.dev")
			return { status: 200, body: { access_token: "a", id_token: "i", refresh_token: "r", expires_in: 300 } }
		})
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url, { audience: "https://llm.kimchi.dev" }), callbacks)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		await loginPromise
		expect(mock.requests).toHaveLength(1)
	})
})

describe("refreshKimchiOauth", () => {
	const storedCredential = {
		type: "oauth" as const,
		access: "id-1",
		refresh: "rt-1",
		expires: Date.now() - 1000,
		region: "us",
		tokenUrl: "",
		clientId: "test-client",
		useIdToken: true,
		idToken: "id-1",
		accessToken: "at-1",
		orgId: "org-default",
		orgName: "Default Org",
	}

	it("renews with grant_type=refresh_token and rotates the refresh token", async () => {
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }
		const before = Date.now() - 1000
		const next = await refreshKimchiOauth(credential, new AbortController().signal)
		expect(mock.requests).toHaveLength(1)
		expect(mock.requests[0].params.get("grant_type")).toBe("refresh_token")
		expect(mock.requests[0].params.get("refresh_token")).toBe("rt-1")
		expect(next.refresh).toBe("rt-2")
		expect(next.access).toBe("id-2")
		expect(next.expires).toBeGreaterThan(before + 3600_000 - 65_000)
		// The organization selection survives token refreshes.
		expect(next.orgId).toBe("org-default")
		expect(next.orgName).toBe("Default Org")
	})

	it("logs secret-free refresh diagnostics for attempts and success", async () => {
		vi.stubEnv("KIMCHI_DEBUG_AUTH", "1")
		const diagnostics = vi.spyOn(console, "info").mockImplementation(() => {})
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }

		await refreshKimchiOauth(credential, new AbortController().signal)

		expect(diagnostics.mock.calls).toEqual([
			[{ event: "kimchi.oauth.refresh", outcome: "started" }],
			[{ event: "kimchi.oauth.refresh", outcome: "succeeded" }],
		])
		const logged = JSON.stringify(diagnostics.mock.calls)
		for (const secret of ["id-1", "rt-1", "at-2", "id-2", "rt-2", "authorization"]) {
			expect(logged).not.toContain(secret)
		}
	})

	it("logs a secret-free refresh failure category", async () => {
		vi.stubEnv("KIMCHI_DEBUG_AUTH", "1")
		mock.setResponder(() => ({ status: 500, body: { error: "server_error" } }))
		const info = vi.spyOn(console, "info").mockImplementation(() => {})
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }

		await expect(refreshKimchiOauth(credential, new AbortController().signal)).rejects.toMatchObject({
			status: 500,
		})
		expect(info).toHaveBeenCalledWith({ event: "kimchi.oauth.refresh", outcome: "started" })
		expect(errors).toHaveBeenCalledWith({ event: "kimchi.oauth.refresh", outcome: "failed", category: "http_5xx" })
		const logged = JSON.stringify([...info.mock.calls, ...errors.mock.calls])
		for (const secret of ["id-1", "rt-1", "authorization"]) expect(logged).not.toContain(secret)
	})

	it("keeps the success path silent when KIMCHI_DEBUG_AUTH is unset", async () => {
		// Startup model discovery renews expired credentials before the TUI mounts,
		// where stdout is the user's terminal: these lines must not print by default.
		vi.stubEnv("KIMCHI_DEBUG_AUTH", undefined)
		expect("KIMCHI_DEBUG_AUTH" in process.env).toBe(false)
		const info = vi.spyOn(console, "info").mockImplementation(() => {})
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }

		const refreshed = await refreshKimchiOauth(credential, new AbortController().signal)
		expect(refreshed.access).toBe("id-2")

		mock.setResponder(() => ({ status: 500, body: { error: "server_error" } }))
		await expect(refreshKimchiOauth(credential, new AbortController().signal)).rejects.toMatchObject({
			status: 500,
		})

		// Success stays silent on both streams; a failure keeps its secret-free
		// category on stderr, which is the auth_status diagnostics contract.
		expect(info).not.toHaveBeenCalled()
		expect(errors).toHaveBeenCalledWith({ event: "kimchi.oauth.refresh", outcome: "failed", category: "http_5xx" })
	})

	// Only the literal "1" enables the signals; other present values stay silent,
	// so a presence- or truthiness-based check would fail here.
	it.each(["", "0", "true", "yes"])("stays silent for KIMCHI_DEBUG_AUTH=%j", async (value) => {
		vi.stubEnv("KIMCHI_DEBUG_AUTH", value)
		const info = vi.spyOn(console, "info").mockImplementation(() => {})
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }

		const refreshed = await refreshKimchiOauth(credential, new AbortController().signal)

		expect(refreshed.access).toBe("id-2")
		expect(info).not.toHaveBeenCalled()
	})

	it("keeps the existing refresh token when the server rotates silently (no refresh_token in response)", async () => {
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-3", id_token: "id-3", expires_in: 3600 },
		}))
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }
		const next = await refreshKimchiOauth(credential, new AbortController().signal)
		expect(next.refresh).toBe("rt-1")
	})

	it("normalizes a safe invalid_grant code for a dead refresh token without reflecting its description", async () => {
		mock.setResponder(() => ({
			status: 400,
			body: { error: " Invalid_Grant ", error_description: "refresh token revoked" },
		}))
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }
		const error = await refreshKimchiOauth(credential, new AbortController().signal).catch((err: unknown) => err)
		expect(isInvalidGrantError(error)).toBe(true)
		expect(error).toMatchObject({ message: "Token request failed (400): invalid_grant", status: 400 })
		expect((error as OAuthTokenError).message).not.toContain("refresh token revoked")
	})

	it("classifies an OAuth error envelope returned with HTTP 200", async () => {
		mock.setResponder(() => ({
			status: 200,
			body: { error: "invalid_grant", error_description: "revoked rt-1" },
		}))
		vi.spyOn(console, "error").mockImplementation(() => {})
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }

		const error = await refreshKimchiOauth(credential, new AbortController().signal).catch((err: unknown) => err)

		expect(isInvalidGrantError(error)).toBe(true)
		expect(error).toMatchObject({ message: "Token request failed (200): invalid_grant", status: 200 })
		expect((error as OAuthTokenError).message).not.toContain("rt-1")
	})

	it("redacts endpoint credentials, query data, and transport details from network errors", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network failed with rt-1 and transport-secret"))
		vi.spyOn(console, "error").mockImplementation(() => {})
		const credential = {
			...storedCredential,
			tokenUrl: "https://oauth-user:oauth-password@example.test/token?client_secret=url-secret#fragment-secret",
		}

		const error = await refreshKimchiOauth(credential, new AbortController().signal).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(OAuthTokenError)
		expect((error as OAuthTokenError).message).toBe("Token request to https://example.test/token failed")
		const outward = JSON.stringify({ message: (error as OAuthTokenError).message, stack: (error as Error).stack })
		for (const secret of [
			"oauth-user",
			"oauth-password",
			"client_secret",
			"url-secret",
			"fragment-secret",
			"transport-secret",
			"rt-1",
		]) {
			expect(outward).not.toContain(secret)
		}
	})

	it("does not reflect a non-JSON proxy body into errors or refresh logs", async () => {
		const proxyBody = "<html>502 proxy failed: rt-1 id-1 at-1 authorization-code-secret</html>"
		mock.setResponder(() => ({ status: 502, body: proxyBody }))
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }

		const error = await refreshKimchiOauth(credential, new AbortController().signal).catch((err: unknown) => err)

		expect(error).toBeInstanceOf(OAuthTokenError)
		expect(error).toMatchObject({ message: "Token request failed (502)", code: undefined, status: 502 })
		expect(isInvalidGrantError(error)).toBe(false)
		expect(errors).toHaveBeenCalledWith({ event: "kimchi.oauth.refresh", outcome: "failed", category: "http_5xx" })
		const outwardAndLogged = JSON.stringify({
			message: (error as OAuthTokenError).message,
			stack: (error as OAuthTokenError).stack,
			log: errors.mock.calls,
		})
		for (const secret of [proxyBody, "proxy failed", "rt-1", "id-1", "at-1", "authorization-code-secret"]) {
			expect(outwardAndLogged).not.toContain(secret)
		}
	})

	it("retains invalid_grant while suppressing descriptions and response secrets", async () => {
		mock.setResponder(() => ({
			status: 400,
			body: {
				error: "invalid_grant",
				error_description: "refresh token rt-1 and access token at-response-secret were revoked",
				access_token: "at-response-secret",
			},
		}))
		vi.spyOn(console, "error").mockImplementation(() => {})
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }

		const error = await refreshKimchiOauth(credential, new AbortController().signal).catch((err: unknown) => err)

		expect(isInvalidGrantError(error)).toBe(true)
		expect(error).toMatchObject({ message: "Token request failed (400): invalid_grant", status: 400 })
		expect((error as OAuthTokenError).message).not.toContain("rt-1")
		expect((error as OAuthTokenError).message).not.toContain("at-response-secret")
	})

	it("suppresses unrecognized provider codes that may themselves be secrets", async () => {
		mock.setResponder(() => ({
			status: 400,
			body: { error: "at-response-secret", error_description: "access token rejected" },
		}))
		vi.spyOn(console, "error").mockImplementation(() => {})
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }

		const error = await refreshKimchiOauth(credential, new AbortController().signal).catch((err: unknown) => err)

		expect(error).toMatchObject({ message: "Token request failed (400)", code: undefined, status: 400 })
		expect((error as OAuthTokenError).message).not.toContain("at-response-secret")
	})

	it("passes transient failures through without the invalid_grant classification", async () => {
		mock.setResponder(() => ({ status: 500, body: { error: "server_error" } }))
		const credential = { ...storedCredential, tokenUrl: `${mock.url}/token` }
		const error = await refreshKimchiOauth(credential, new AbortController().signal).catch((err: unknown) => err)
		expect(isInvalidGrantError(error)).toBe(false)
		expect((error as OAuthTokenError).status).toBe(500)
	})

	it("fails with a re-login guidance error when stored extras are incomplete", async () => {
		const credential = { type: "oauth" as const, access: "x", refresh: "r", expires: 0 }
		await expect(refreshKimchiOauth(credential, new AbortController().signal)).rejects.toThrow(/sign in again/)
	})
})

// ---------------------------------------------------------------------------
// Selected bearer expiry — shared rule (gateway-bearer-expiry plan).
// ---------------------------------------------------------------------------

/** Same constant as the implementation's safety margin (60s). */
const EXPIRY_MARGIN_MS = 60_000
/** Fixed fake-clock instant for exact timestamp assertions. */
const FAKE_NOW = new Date("2025-01-02T03:04:05.678Z").getTime()

/** Secret-free synthetic JWT from a raw JSON payload string (so fixtures can
 * express payloads JSON.stringify cannot, e.g. a non-finite numeric exp). */
function jwtFromPayloadJson(payloadJson: string): string {
	return `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
		payloadJson,
	).toString("base64url")}.fixture-signature`
}

/** Secret-free synthetic JWT with a numeric epoch-seconds exp. */
function jwtWithExp(expSeconds: number): string {
	return jwtFromPayloadJson(JSON.stringify({ exp: expSeconds }))
}

describe("effectiveStoredOAuthExpiryMs", () => {
	it("returns the stored expires in raw-access-token mode even with an earlier ID-token exp", () => {
		const expires = FAKE_NOW + 86_400_000
		expect(
			effectiveStoredOAuthExpiryMs({ access: jwtWithExp(FAKE_NOW / 1000 + 600), expires, useIdToken: false }),
		).toBe(expires)
	})

	it("returns the stored expires when the bearer is opaque or lacks usable numeric exp metadata", () => {
		const expires = FAKE_NOW + 86_400_000
		for (const bearer of [
			"opaque-bearer",
			jwtFromPayloadJson("{}"),
			jwtFromPayloadJson('{"sub":"u"}'),
			jwtFromPayloadJson('{"exp":"3600"}'),
			jwtFromPayloadJson('{"exp":null}'),
			jwtFromPayloadJson('{"exp":1e999}'), // parses to Infinity — not finite
			"not-a-jwt",
			"a.b",
			`h.${Buffer.from("not json").toString("base64url")}.s`,
		]) {
			expect(effectiveStoredOAuthExpiryMs({ access: bearer, expires, useIdToken: true })).toBe(expires)
		}
	})

	it("narrows a stored expiry to an earlier selected ID-token exp minus the margin", () => {
		const expires = FAKE_NOW + 86_400_000
		const expMs = FAKE_NOW + 3_600_000
		expect(effectiveStoredOAuthExpiryMs({ access: jwtWithExp(expMs / 1000), expires, useIdToken: true })).toBe(
			expMs - EXPIRY_MARGIN_MS,
		)
	})

	it("never extends a stored expiry when the selected ID-token exp is later", () => {
		const expires = FAKE_NOW + 3_600_000
		expect(
			effectiveStoredOAuthExpiryMs({ access: jwtWithExp(FAKE_NOW / 1000 + 86_400), expires, useIdToken: true }),
		).toBe(expires)
	})

	it("treats a credential without the useIdToken flag as raw-access-token mode", () => {
		const expires = FAKE_NOW + 86_400_000
		expect(effectiveStoredOAuthExpiryMs({ access: jwtWithExp(FAKE_NOW / 1000 + 600), expires })).toBe(expires)
	})
})

describe("selected bearer expiry on issuance (login + refresh)", () => {
	/** A stored credential the refresh path accepts (extras complete). */
	const storedForRefresh = {
		type: "oauth" as const,
		access: "id-1",
		refresh: "rt-1",
		expires: FAKE_NOW - 1_000,
		region: "us",
		tokenUrl: "",
		clientId: "test-client",
		useIdToken: true,
		idToken: "id-1",
		accessToken: "at-1",
		orgId: "org-default",
		orgName: "Default Org",
	}

	beforeEach(() => {
		// Only Date is faked: the loopback server / fetch keep real timers, so
		// the whole token flow runs while `Date.now()` is pinned for exact
		// expiry assertions.
		vi.useFakeTimers({ toFake: ["Date"] })
		vi.setSystemTime(FAKE_NOW)
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	/** Drive a full browser login against the mock server with a canned token response. */
	async function driveLogin(tokenBody: Record<string, unknown>, overrides: Partial<KimchiOAuthConfig> = {}) {
		mock.setResponder(() => ({ status: 200, body: tokenBody }))
		const { callbacks, authUrls } = makeCallbacks()
		const loginPromise = login(configFor(mock.url, overrides), callbacks)
		await vi.waitFor(() => expect(authUrls).toHaveLength(1))
		// vi.waitFor advances the fake clock by its poll interval between checks;
		// re-pin the instant so the token exchange below reads an exact Date.now().
		vi.setSystemTime(FAKE_NOW)
		const { state, redirectUri } = authorizeUrlParts(authUrls[0])
		await driveBrowserCallback(redirectUri, { code: "c", state })
		return await loginPromise
	}

	it("stores the ID-token JWT exp when it is shorter than the response lifetime", async () => {
		const idToken = jwtWithExp(FAKE_NOW / 1000 + 10 * 3600)
		const credential = await driveLogin({
			access_token: "at-1",
			id_token: idToken,
			refresh_token: "rt-1",
			expires_in: 24 * 3600,
		})
		expect(credential.access).toBe(idToken)
		expect(credential.expires).toBe(FAKE_NOW + 10 * 3600_000 - EXPIRY_MARGIN_MS)
	})

	it("keeps the response lifetime when the ID-token JWT exp is longer", async () => {
		const credential = await driveLogin({
			access_token: "at-1",
			id_token: jwtWithExp(FAKE_NOW / 1000 + 24 * 3600),
			refresh_token: "rt-1",
			expires_in: 10 * 3600,
		})
		expect(credential.expires).toBe(FAKE_NOW + 10 * 3600_000 - EXPIRY_MARGIN_MS)
	})

	it("raw-access-token mode ignores the ID-token JWT lifetime and keeps the response-derived expiry", async () => {
		const credential = await driveLogin(
			{
				access_token: "at-1",
				id_token: jwtWithExp(FAKE_NOW / 1000 + 600),
				refresh_token: "rt-1",
				expires_in: 3600,
			},
			{ useIdToken: false },
		)
		expect(credential.access).toBe("at-1")
		expect(credential.expires).toBe(FAKE_NOW + 3600_000 - EXPIRY_MARGIN_MS)
	})

	it("raw-access-token mode succeeds with no ID token at all and keeps the response-derived expiry", async () => {
		const credential = await driveLogin(
			{ access_token: "at-1", refresh_token: "rt-1", expires_in: 1800 },
			{ useIdToken: false },
		)
		expect(credential.access).toBe("at-1")
		expect(credential.expires).toBe(FAKE_NOW + 1800_000 - EXPIRY_MARGIN_MS)
	})

	it("falls back to the response lifetime for opaque tokens and unusable expiry metadata", async () => {
		const bearers = [
			"opaque-id-token",
			jwtFromPayloadJson("{}"),
			jwtFromPayloadJson('{"exp":"3600"}'),
			jwtFromPayloadJson('{"exp":null}'),
			jwtFromPayloadJson('{"exp":1e999}'),
			"not-a-jwt",
			`h.${Buffer.from("not json").toString("base64url")}.s`,
		]
		for (const idToken of bearers) {
			const credential = await driveLogin({
				access_token: "at-1",
				id_token: idToken,
				refresh_token: "rt-1",
				expires_in: 7200,
			})
			expect(credential.access).toBe(idToken)
			expect(credential.expires).toBe(FAKE_NOW + 7200_000 - EXPIRY_MARGIN_MS)
		}
	})

	it("applies the same rule to refresh issuance with identical timestamps and margin", async () => {
		const idToken = jwtWithExp(FAKE_NOW / 1000 + 1800)
		const body = { access_token: "at-1", id_token: idToken, refresh_token: "rt-1", expires_in: 7200 }
		const loginCredential = await driveLogin(body)

		mock.setResponder(() => ({ status: 200, body: { ...body, refresh_token: "rt-2" } }))
		const refreshed = await refreshKimchiOauth(
			{ ...storedForRefresh, tokenUrl: `${mock.url}/token` },
			new AbortController().signal,
		)
		expect(refreshed.access).toBe(idToken)
		expect(refreshed.expires).toBe(loginCredential.expires)
		expect(refreshed.expires).toBe(FAKE_NOW + 1800_000 - EXPIRY_MARGIN_MS)
		// Metadata and grant rotation behavior are unchanged by the rule.
		expect(refreshed.refresh).toBe("rt-2")
		expect(refreshed.orgId).toBe("org-default")
		expect(refreshed.orgName).toBe("Default Org")
		expect(refreshed.useIdToken).toBe(true)
		expect(refreshed.idToken).toBe(idToken)
		expect(refreshed.accessToken).toBe("at-1")
	})

	it("keeps the response-derived expiry on refresh when the rotated ID token is opaque", async () => {
		mock.setResponder(() => ({
			status: 200,
			body: { access_token: "at-2", id_token: "id-2", refresh_token: "rt-2", expires_in: 3600 },
		}))
		const refreshed = await refreshKimchiOauth(
			{ ...storedForRefresh, tokenUrl: `${mock.url}/token` },
			new AbortController().signal,
		)
		expect(refreshed.access).toBe("id-2")
		expect(refreshed.expires).toBe(FAKE_NOW + 3600_000 - EXPIRY_MARGIN_MS)
	})
})

// ---------------------------------------------------------------------------
// revokeKimchiRefreshToken (logout revocation)
// ---------------------------------------------------------------------------

/** A stored-credential shape matching a real saved Kimchi SSO credential
 * (fake token material only — these tests never touch live Auth0). */
function storedRevokeCredential(tokenUrl: string) {
	return {
		type: "oauth" as const,
		access: "id-1",
		refresh: "rt-1",
		expires: Date.now() - 1000,
		region: "us" as const,
		tokenUrl,
		clientId: "test-client",
		useIdToken: true,
		idToken: "id-1",
		accessToken: "at-1",
		orgId: "org-default",
		orgName: "Default Org",
	}
}

interface Auth0Emulator {
	url: string
	/** Tokens accepted through POST /oauth/revoke. */
	revoked: Set<string>
	requests: Array<{ method: string; path: string; params: URLSearchParams }>
	close(): Promise<void>
}

/**
 * Controlled in-memory Auth0 EMULATOR bound to loopback only — boundary
 * evidence, NOT live Auth0 proof. `/oauth/revoke` records the token and
 * answers Auth0's documented empty 200; `/oauth/token` then rejects refresh
 * grants for revoked tokens as `invalid_grant`, mirroring the documented
 * native-client contract (form-encoded `client_id` + `token`, no secret).
 */
function startAuth0Emulator(): Promise<Auth0Emulator> {
	return new Promise<Auth0Emulator>((resolve, reject) => {
		const revoked = new Set<string>()
		const requests: Auth0Emulator["requests"] = []
		const server = createServer((req, res) => {
			let body = ""
			req.setEncoding("utf-8")
			req.on("data", (chunk) => {
				body += chunk
			})
			req.on("end", () => {
				const params = new URLSearchParams(body)
				const path = req.url?.split("?")[0] ?? ""
				requests.push({ method: req.method ?? "", path, params })
				if (req.method === "POST" && path === "/oauth/revoke") {
					const token = params.get("token")
					if (token) revoked.add(token)
					res.writeHead(200).end() // Auth0 answers an empty 200
					return
				}
				if (req.method === "POST" && path === "/oauth/token") {
					const refreshToken = params.get("refresh_token")
					if (refreshToken && revoked.has(refreshToken)) {
						res.writeHead(400, { "content-type": "application/json" })
						res.end(JSON.stringify({ error: "invalid_grant", error_description: "Token has been revoked" }))
						return
					}
					res.writeHead(200, { "content-type": "application/json" })
					res.end(
						JSON.stringify({
							access_token: "at-e",
							id_token: "id-e",
							refresh_token: "rt-e",
							expires_in: 3600,
						}),
					)
					return
				}
				res.writeHead(404).end()
			})
			req.on("error", reject)
		})
		server.on("error", reject)
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo
			resolve({
				url: `http://127.0.0.1:${port}`,
				revoked,
				requests,
				close: () =>
					new Promise<void>((done) => {
						server.closeAllConnections?.()
						server.close(() => done())
					}),
			})
		})
	})
}

describe("revokeKimchiRefreshToken", () => {
	it("POSTs exactly client_id and token (no secret) to /oauth/revoke with the two-field form body", async () => {
		const emulator = await startAuth0Emulator()
		try {
			// The emulator is a plain-HTTP loopback endpoint: production trust for
			// it comes only from the explicit development override — never weakened.
			vi.stubEnv("KIMCHI_OAUTH_TOKEN_URL", `${emulator.url}/oauth/token`)
			await expect(
				revokeKimchiRefreshToken(storedRevokeCredential(`${emulator.url}/oauth/token`)),
			).resolves.toBeUndefined()
			expect(emulator.requests).toEqual([
				{
					method: "POST",
					path: "/oauth/revoke",
					params: new URLSearchParams({ client_id: "test-client", token: "rt-1" }),
				},
			])
			// Exactly the two documented fields — no client_secret, no audience,
			// no grant_type in the body.
			expect([...emulator.requests[0].params.keys()].sort()).toEqual(["client_id", "token"])
		} finally {
			await emulator.close()
		}
	})

	it("derives the /oauth/revoke origin from the saved regional token URL (US and EU)", async () => {
		const calls: Array<{ url: string; method: string; body: URLSearchParams }> = []
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({
				url: String(input),
				method: init?.method ?? "",
				body: new URLSearchParams(String(init?.body)),
			})
			return new Response(null, { status: 200 })
		})
		await revokeKimchiRefreshToken(storedRevokeCredential("https://login.kimchi.dev/oauth/token"))
		await revokeKimchiRefreshToken(storedRevokeCredential("https://login.eu.kimchi.dev/oauth/token"))
		expect(calls.map((call) => call.url)).toEqual([
			"https://login.kimchi.dev/oauth/revoke",
			"https://login.eu.kimchi.dev/oauth/revoke",
		])
		for (const call of calls) {
			expect(call.method).toBe("POST")
			expect([...call.body.keys()].sort()).toEqual(["client_id", "token"])
			expect(call.body.get("client_id")).toBe("test-client")
			expect(call.body.get("token")).toBe("rt-1")
		}
	})

	it("performs no provider call when the credential has no usable refresh token", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		for (const refresh of ["", "   \t "]) {
			await expect(revokeKimchiRefreshToken({ ...storedRevokeCredential(mock.url), refresh })).resolves.toBeUndefined()
		}
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it("fails closed with re-login guidance (and no request) when stored extras are incomplete", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		const credential = { type: "oauth" as const, access: "id-1", refresh: "rt-1", expires: 0 }
		await expect(revokeKimchiRefreshToken(credential)).rejects.toThrow(/sign in again/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it("surfaces a fixed sanitized error on timeout (no token, no raw transport text)", async () => {
		vi.stubEnv("KIMCHI_OAUTH_TOKEN_URL", `${mock.url}/token`)
		const timeoutError = new Error("The operation was aborted due to timeout rt-1 leaked")
		timeoutError.name = "TimeoutError"
		const fetchMock = vi.fn(async () => {
			throw timeoutError
		})
		vi.stubGlobal("fetch", fetchMock)
		const error = await revokeKimchiRefreshToken(storedRevokeCredential(mock.url)).catch((err: unknown) => err)
		expect(error).toBeInstanceOf(OAuthTokenError)
		expect((error as OAuthTokenError).message).toBe("Revoking the Kimchi refresh token timed out after 15s")
	})

	it("surfaces a fixed sanitized error on transport failure (no token, no raw transport text)", async () => {
		vi.stubEnv("KIMCHI_OAUTH_TOKEN_URL", `${mock.url}/token`)
		const fetchMock = vi.fn(async () => {
			throw new Error("fetch failed: ECONNREFUSED 127.0.0.1:443 (token rt-1)")
		})
		vi.stubGlobal("fetch", fetchMock)
		const error = await revokeKimchiRefreshToken(storedRevokeCredential(mock.url)).catch((err: unknown) => err)
		expect(error).toBeInstanceOf(OAuthTokenError)
		expect((error as OAuthTokenError).message).toBe("Revoking the Kimchi refresh token failed")
	})

	it("surfaces a fixed sanitized error on HTTP failure (status only, no response body)", async () => {
		// A provider-side failure whose body embeds a secret-looking string:
		// the sanitized message must carry only the numeric status.
		vi.stubEnv("KIMCHI_OAUTH_TOKEN_URL", `${mock.url}/token`)
		const fetchMock = vi.fn(
			async () =>
				new Response("token rt-1 could not be revoked: server-secret-xyz", {
					status: 503,
					headers: { "content-type": "text/plain" },
				}),
		)
		vi.stubGlobal("fetch", fetchMock)
		const error = await revokeKimchiRefreshToken(storedRevokeCredential(mock.url)).catch((err: unknown) => err)
		expect(error).toBeInstanceOf(OAuthTokenError)
		expect((error as OAuthTokenError).message).toBe("Revoking the Kimchi refresh token failed (HTTP 503)")
		expect((error as OAuthTokenError).status).toBe(503)
	})

	it("surfaces a fixed sanitized error when the caller aborts the revocation", async () => {
		vi.stubEnv("KIMCHI_OAUTH_TOKEN_URL", `${mock.url}/token`)
		const controller = new AbortController()
		controller.abort()
		const fetchMock = vi.fn(async () => {
			throw new Error("this operation was aborted (token rt-1)")
		})
		vi.stubGlobal("fetch", fetchMock)
		const error = await revokeKimchiRefreshToken(storedRevokeCredential(mock.url), controller.signal).catch(
			(err: unknown) => err,
		)
		expect(error).toBeInstanceOf(OAuthTokenError)
		expect((error as OAuthTokenError).message).toBe(
			"Kimchi logout was aborted before the refresh token could be revoked",
		)
	})

	it("rejects an untrusted saved token endpoint before any network request (fixed error, zero fetch)", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		// No KIMCHI_OAUTH_TOKEN_URL override is set: a development endpoint is
		// untrusted in its absence, and regional trust is exact-origin only.
		const untrusted = [
			"https://login.kimchi.dev.evil.com/oauth/token",
			"https://evil-login.kimchi.dev/oauth/token",
			"http://login.kimchi.dev/oauth/token",
			"https://login.kimchi.dev:8443/oauth/token",
			"https://user@login.kimchi.dev/oauth/token",
			"http://127.0.0.1:9876/oauth/token",
			"https://sso.selfhosted.example/oauth/token",
			"ftp://login.kimchi.dev/oauth/token",
			"not a url",
		]
		for (const tokenUrl of untrusted) {
			const error = await revokeKimchiRefreshToken(storedRevokeCredential(tokenUrl)).catch((err: unknown) => err)
			expect(error, tokenUrl).toBeInstanceOf(OAuthTokenError)
			expect((error as OAuthTokenError).message).toBe(
				"The saved Kimchi sign-in endpoint is not trusted for refresh-token revocation — sign in again",
			)
		}
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it("rejects a loopback endpoint whose port differs from the explicit override (exact origin)", async () => {
		vi.stubEnv("KIMCHI_OAUTH_TOKEN_URL", "http://127.0.0.1:9876/oauth/token")
		const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		const error = await revokeKimchiRefreshToken(storedRevokeCredential("http://127.0.0.1:9877/oauth/token")).catch(
			(err: unknown) => err,
		)
		expect(error).toBeInstanceOf(OAuthTokenError)
		expect((error as OAuthTokenError).message).toBe(
			"The saved Kimchi sign-in endpoint is not trusted for refresh-token revocation — sign in again",
		)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('sends the revocation request with redirect: "error" — token requests never do', async () => {
		const inits: Array<RequestInit | undefined> = []
		vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
			inits.push(init)
			return new Response(
				JSON.stringify({ access_token: "at-2", id_token: "id-2", refresh_token: "rt-2", expires_in: 3600 }),
				{
					status: 200,
					headers: { "content-type": "application/json" },
				},
			)
		})

		await revokeKimchiRefreshToken(storedRevokeCredential("https://login.kimchi.dev/oauth/token"))
		expect(inits).toHaveLength(1)
		expect(inits[0]?.redirect).toBe("error")

		// The token endpoint (login/refresh) keeps the default redirect mode —
		// only the revocation request forbids redirects.
		inits.length = 0
		await refreshKimchiOauth(
			storedRevokeCredential("https://login.kimchi.dev/oauth/token"),
			new AbortController().signal,
		)
		expect(inits).toHaveLength(1)
		expect(inits[0]?.redirect).toBeUndefined()
	})

	it("rejects a 307/308 revocation redirect without following: zero second-emulator requests, no disclosure", async () => {
		// Second emulator (the redirect target): must never receive a request.
		// Its body carries secret-looking marker text so the test would catch any
		// forwarded request body or read response content.
		const secondRequests: string[] = []
		const second = createServer((req, res) => {
			secondRequests.push(req.url ?? "")
			res.writeHead(200, { "content-type": "text/plain" })
			res.end("redirect-target-secret-marker-xyz token rt-1")
		})
		const secondUrl = await new Promise<string>((resolveListen) =>
			second.listen(0, "127.0.0.1", () => resolveListen(`http://127.0.0.1:${(second.address() as AddressInfo).port}`)),
		)
		try {
			for (const status of [307, 308] as const) {
				const first = createServer((_req, res) => {
					res.writeHead(status, { location: `${secondUrl}/oauth/revoke` })
					res.end()
				})
				const firstUrl = await new Promise<string>((resolveListen) =>
					first.listen(0, "127.0.0.1", () =>
						resolveListen(`http://127.0.0.1:${(first.address() as AddressInfo).port}`),
					),
				)
				try {
					// Explicit development override makes the redirecting emulator a
					// trusted origin; the redirect target itself is not.
					vi.stubEnv("KIMCHI_OAUTH_TOKEN_URL", `${firstUrl}/oauth/token`)
					const error = await revokeKimchiRefreshToken(storedRevokeCredential(`${firstUrl}/oauth/token`)).catch(
						(err: unknown) => err,
					)
					expect(error).toBeInstanceOf(OAuthTokenError)
					// Fixed sanitized transport error: no redirect following, so no
					// token body was forwarded and no target content was read.
					expect((error as OAuthTokenError).message).toBe("Revoking the Kimchi refresh token failed")
					expect((error as OAuthTokenError).message).not.toContain("rt-1")
					expect((error as OAuthTokenError).message).not.toContain("redirect-target-secret-marker-xyz")
				} finally {
					await new Promise<void>((resolveClose) => {
						first.closeAllConnections?.()
						first.close(() => resolveClose())
					})
				}
			}
			expect(secondRequests).toEqual([])
		} finally {
			await new Promise<void>((resolveClose) => {
				second.closeAllConnections?.()
				second.close(() => resolveClose())
			})
		}
	})

	it("EMULATOR BOUNDARY EVIDENCE (not live Auth0): after revocation, a refresh with the same token is rejected as invalid_grant", async () => {
		const emulator = await startAuth0Emulator()
		try {
			vi.stubEnv("KIMCHI_OAUTH_TOKEN_URL", `${emulator.url}/oauth/token`)
			const credential = storedRevokeCredential(`${emulator.url}/oauth/token`)
			// Sanity: the fake token still refreshes before revocation.
			const before = await refreshKimchiOauth(credential, new AbortController().signal)
			expect(before.refresh).toBe("rt-e")

			await revokeKimchiRefreshToken(credential)
			expect(emulator.revoked).toEqual(new Set(["rt-1"]))

			// The emulator now rejects the revoked token exactly like the
			// documented Auth0 behavior — a local negative control, not proof of
			// the live tenant's configuration.
			const error = await refreshKimchiOauth(credential, new AbortController().signal).catch((err: unknown) => err)
			expect(isInvalidGrantError(error)).toBe(true)
			expect((error as OAuthTokenError).code).toBe("invalid_grant")
		} finally {
			await emulator.close()
		}
	})
})
