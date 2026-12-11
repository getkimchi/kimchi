import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { join } from "node:path"
import { expect, it } from "vitest"
import { loginInSeparateProcess } from "../tui/support/cli-login.js"
import {
	expireSeededOAuthCredential,
	REPLACEMENT_ACCESS_TOKEN,
	seedExpiringOAuthCredential,
	startFakeOAuthRefreshServer,
} from "../tui/support/oauth-refresh.js"
import {
	POLICY_PACKAGE_TOOL,
	packageLockSettings,
	policyPackageToolLists,
	seedPolicyPackage,
} from "../tui/support/org-policy-package.js"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { waitFor } from "./support/scenarios.js"

const SSO_ORG = "sso-org-picked"
const KEY_ORG = "api-key-org"
const OAUTH_ID = "fixture-id-token"
const VERIFY = "/ai-optimizer/v1beta/api-keys:verify"
const resolvePath = (org: string) => `/ai-optimizer/v1beta/organizations/${org}/settings:resolve`

function readPolicy(fixture: AcpFixture): unknown {
	return JSON.parse(readFileSync(join(fixture.homeDir, ".config/kimchi/org-policy.json"), "utf8"))
}

function selectedModes(result: Awaited<ReturnType<typeof newSession>>): string[] {
	const option = result.configOptions?.find(({ id }) => id === "permissions-mode")
	if (option?.type !== "select") throw new Error("Missing permission modes for new session")
	return option.options.flatMap((entry) =>
		"options" in entry ? entry.options.map(({ value }) => value) : [entry.value],
	)
}

function newSession(fixture: AcpFixture) {
	return fixture.conn.request("session/new", { cwd: fixture.workDir, mcpServers: [] })
}

it("loads the selected SSO policy on first sign-in and sees a separate API-key login on the same host", async () => {
	let challenge: string | null = null
	const send = (res: ServerResponse, status: number, body: unknown): true => {
		res.writeHead(status, { "content-type": "application/json" })
		res.end(JSON.stringify(body))
		return true
	}
	const fixture = await startAcpFixture({
		artifactName: "oauth-org-policy-login",
		responses: [],
		telemetry: false,
		env: (baseUrl) => ({
			KIMCHI_API_KEY: "",
			KIMCHI_SANDBOX: "1",
			KIMCHI_BASE_URL: baseUrl,
			KIMCHI_WEB_APP_URL: baseUrl,
			KIMCHI_OAUTH_AUTHORIZE_URL: `${baseUrl}/authorize`,
			KIMCHI_OAUTH_TOKEN_URL: `${baseUrl}/oauth/token`,
			KIMCHI_ORGANIZATIONS_URL: `${baseUrl}/v1/organizations`,
			KIMCHI_OAUTH_USE_ID_TOKEN: "1",
		}),
		seedHome(home) {
			const path = join(home, ".config/kimchi/config.json")
			const config = JSON.parse(readFileSync(path, "utf8"))
			config.apiKey = undefined
			writeFileSync(path, JSON.stringify(config))
		},
		httpHandler(req, res) {
			if (req.url === "/v1/organizations")
				return send(res, 200, {
					organizations: [
						{ id: KEY_ORG, name: "Other org" },
						{ id: SSO_ORG, name: "Picked org" },
					],
				})
			if (req.url === "/oauth/token") {
				if (!challenge) return send(res, 400, { error: "invalid_grant" })
				return send(res, 200, {
					access_token: "fixture-access",
					id_token: OAUTH_ID,
					refresh_token: "fixture-refresh",
					expires_in: 3600,
				})
			}
			// Deliberately return the wrong org for SSO if the client tries to verify it.
			if (req.url === VERIFY) return send(res, 200, { organizationId: KEY_ORG })
			if (req.url === resolvePath(SSO_ORG)) {
				if (req.headers["x-castai-organization-id"] !== SSO_ORG || req.headers.authorization !== `Bearer ${OAUTH_ID}`)
					return send(res, 403, {})
				return send(res, 200, { settings: { kimchiAllowedPermissionModes: { plan: true } } })
			}
			if (req.url === resolvePath(KEY_ORG))
				return send(res, 200, { settings: { kimchiAllowedPermissionModes: { defaultMode: true } } })
			return false
		},
	})
	try {
		expect(existsSync(join(fixture.homeDir, ".config/kimchi/org-policy.json"))).toBe(false)
		const begin = await fixture.conn.request("_kimchi.dev/sso_begin", { region: "us" })
		if (!begin || typeof begin !== "object" || !("authorizeUrl" in begin) || !("requestId" in begin))
			throw new Error("Missing SSO begin details")
		const browser = new URL(String(begin.authorizeUrl))
		challenge = browser.searchParams.get("code_challenge")
		expect(browser.searchParams.get("code_challenge_method")).toBe("S256")
		expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
		const callback = new URL(String(browser.searchParams.get("redirect_uri")))
		callback.searchParams.set("state", String(browser.searchParams.get("state")))
		callback.searchParams.set("code", "fixture-code")
		expect((await fetch(callback, { signal: AbortSignal.timeout(5_000) })).ok).toBe(true)
		expect(await fixture.conn.request("_kimchi.dev/sso_await", { requestId: begin.requestId })).toMatchObject({
			status: "org_selection_required",
		})
		expect(
			await fixture.conn.request("_kimchi.dev/sso_select_org", { requestId: begin.requestId, orgId: SSO_ORG }),
		).toMatchObject({ status: "authenticated" })
		expect(readPolicy(fixture)).toMatchObject({ orgId: SSO_ORG, credentialKind: "oauth" })
		const session = await newSession(fixture)
		expect(selectedModes(session)).toEqual(["plan"])
		expect(fixture.fake.requests.filter((req) => req.url.endsWith("/settings:resolve")).map((req) => req.url)).toEqual([
			resolvePath(SSO_ORG),
		])

		await loginInSeparateProcess(fixture, "fixture-replacement-key")
		expect(readPolicy(fixture)).toMatchObject({ orgId: KEY_ORG, credentialKind: "api-key" })
		expect(selectedModes(await newSession(fixture))).toEqual(["default"])
		await expect(
			fixture.conn.request("session/prompt", {
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "Do not start stale work" }],
			}),
		).rejects.toThrow(/Close and reopen this session/)
		await expect(
			fixture.conn.request("_kimchi.dev/compact", { sessionId: session.sessionId, force: true }),
		).rejects.toThrow(/Close and reopen this session/)
		await expect(
			fixture.conn.request("session/prompt", {
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "/compact" }],
			}),
		).rejects.toThrow(/Close and reopen this session/)
	} finally {
		await fixture.stop()
	}
})

it("retries the same SSO org selection after the active prompt finishes", async () => {
	let releasePrompt = () => {}
	const holdUntil = new Promise<void>((resolve) => {
		releasePrompt = resolve
	})
	const fixture = await startAcpFixture({
		artifactName: "oauth-org-policy-busy-retry",
		responses: [{ stream: ["Finished the active prompt."], holdUntil }],
		env: (baseUrl) => ({
			KIMCHI_API_KEY: "",
			KIMCHI_OAUTH_AUTHORIZE_URL: `${baseUrl}/authorize`,
			KIMCHI_OAUTH_TOKEN_URL: `${baseUrl}/oauth/token`,
			KIMCHI_ORGANIZATIONS_URL: `${baseUrl}/v1/organizations`,
			KIMCHI_OAUTH_USE_ID_TOKEN: "1",
		}),
		httpHandler(req, res) {
			let body: object
			if (req.url === "/v1/organizations") {
				body = {
					organizations: [
						{ id: KEY_ORG, name: "Other org" },
						{ id: SSO_ORG, name: "Picked org" },
					],
				}
			} else if (req.url === "/oauth/token") {
				body = {
					access_token: "fixture-access",
					id_token: OAUTH_ID,
					refresh_token: "fixture-refresh",
					expires_in: 3600,
				}
			} else if (req.url === VERIFY) body = { organizationId: KEY_ORG }
			else if (req.url === resolvePath(SSO_ORG) || req.url === resolvePath(KEY_ORG)) body = { settings: {} }
			else return false
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))
			return true
		},
	})
	try {
		const { sessionId } = await newSession(fixture)
		const begin = await fixture.conn.request("_kimchi.dev/sso_begin", { region: "us" })
		if (!begin || typeof begin !== "object" || !("authorizeUrl" in begin) || !("requestId" in begin))
			throw new Error("Missing SSO begin details")
		const browser = new URL(String(begin.authorizeUrl))
		const callback = new URL(String(browser.searchParams.get("redirect_uri")))
		callback.searchParams.set("state", String(browser.searchParams.get("state")))
		callback.searchParams.set("code", "fixture-code")
		expect((await fetch(callback, { signal: AbortSignal.timeout(5_000) })).ok).toBe(true)
		const selection = { requestId: begin.requestId, orgId: SSO_ORG }
		await expect(fixture.conn.request("_kimchi.dev/sso_await", { requestId: begin.requestId })).resolves.toMatchObject({
			status: "org_selection_required",
		})

		const prompting = fixture.conn.request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: "Hold the session busy" }],
		})
		try {
			await waitFor(
				() => fixture.fake.requests,
				(requests) => requests.some((req) => req.url.includes("/chat/completions")),
			)
			await expect(fixture.conn.request("_kimchi.dev/sso_select_org", selection)).rejects.toThrow(
				/Wait for current work/,
			)
			expect(readPolicy(fixture)).toMatchObject({ credentialKind: "api-key", orgId: KEY_ORG })
		} finally {
			releasePrompt()
			await prompting
		}

		await expect(fixture.conn.request("_kimchi.dev/sso_select_org", selection)).resolves.toMatchObject({
			status: "authenticated",
			org: { id: SSO_ORG },
		})
		expect(readPolicy(fixture)).toMatchObject({ credentialKind: "oauth", orgId: SSO_ORG })
		expect(fixture.fake.requests.filter((req) => req.url === "/oauth/token")).toHaveLength(1)
		await expect(fixture.conn.request("_kimchi.dev/sso_select_org", selection)).rejects.toMatchObject({
			data: { code: "SSO_REQUEST_NOT_FOUND" },
		})
	} finally {
		releasePrompt()
		await fixture.stop()
	}
})

it("requires reopening an ACP session when the same login loses a package", async () => {
	const oauth = await startFakeOAuthRefreshServer()
	let fixture: AcpFixture | undefined
	let authPath: string | undefined
	let lockPackage = false
	try {
		const running = await startAcpFixture({
			artifactName: "acp-org-policy-package-rebind",
			providerId: "kimchi-dev/openai",
			defaultModel: "basic",
			clientMeta: { "kimchi.dev": { sso_credential: true } },
			env: { KIMCHI_API_KEY: "" },
			responses: [{ stream: ["Package initially available."] }, { stream: ["Continued after reopening."] }],
			seedHome(homeDir) {
				authPath = seedExpiringOAuthCredential(homeDir, oauth.tokenUrl, SSO_ORG)
				seedPolicyPackage(join(homeDir, ".config/kimchi/harness/settings.json"))
			},
			httpHandler(req, res) {
				if (req.url !== resolvePath(SSO_ORG)) return false
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(packageLockSettings(lockPackage)))
				return true
			},
		})
		fixture = running
		const { sessionId } = await newSession(running)
		const prompt = (id: string, text: string) =>
			running.conn.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text }] })
		await expect(prompt(sessionId, "Start work with the package loaded")).resolves.toMatchObject({
			stopReason: "end_turn",
		})
		expect(policyPackageToolLists(running.fake.requests)[0]).toContain(POLICY_PACKAGE_TOOL)

		// Export renews the same login so admission rechecks policy without an account switch.
		lockPackage = true
		if (!authPath) throw new Error("OAuth fixture did not write a credential store")
		expireSeededOAuthCredential(authPath)
		await expect(running.conn.request("_kimchi.dev/sso_credential", {})).resolves.toMatchObject({
			credential: REPLACEMENT_ACCESS_TOKEN,
		})
		await expect(prompt(sessionId, "Do not start work with the stale package")).rejects.toThrow(
			/Close and reopen this session/,
		)
		expect(policyPackageToolLists(running.fake.requests)).toHaveLength(1)

		await running.conn.request("session/close", { sessionId })
		await running.conn.request("session/load", { sessionId, cwd: running.workDir, mcpServers: [] })
		await expect(prompt(sessionId, "Continue with the package disabled")).resolves.toMatchObject({
			stopReason: "end_turn",
		})
		const toolLists = policyPackageToolLists(running.fake.requests)
		expect(toolLists).toHaveLength(2)
		expect(toolLists[1]).not.toContain(POLICY_PACKAGE_TOOL)
	} finally {
		try {
			await fixture?.stop()
		} finally {
			await oauth.close()
		}
	}
})

it("does not remove a newer cache when another process finishes verifying a revoked key", async () => {
	const home = await startAcpFixture({
		artifactName: "oauth-org-policy-cache-owner",
		responses: [],
		keepDirsOnStop: true,
	})
	const shared = { homeDirOverride: home.homeDir, workDirOverride: home.workDir }
	let oldLaunch: Promise<AcpFixture> | undefined
	let newer: AcpFixture | undefined
	let reply: ServerResponse | undefined
	let started!: () => void
	const verifyStarted = new Promise<void>((resolve) => {
		started = resolve
	})
	try {
		await home.stop()
		oldLaunch = startAcpFixture({
			...shared,
			artifactName: "oauth-org-policy-cache-revoked",
			responses: [],
			env: { KIMCHI_API_KEY: "revoked-key" },
			httpHandler(req, res) {
				if (req.url !== VERIFY) return false
				reply = res
				started()
				return true
			},
		})
		await Promise.race([
			verifyStarted,
			oldLaunch.then(() => {
				throw new Error("Missing verify request")
			}),
		])
		newer = await startAcpFixture({
			...shared,
			artifactName: "oauth-org-policy-cache-newer",
			responses: [],
			env: { KIMCHI_API_KEY: "newer-key" },
			policy: { modes: { default: true, plan: false, auto: false, yolo: false } },
		})
		expect(readPolicy(newer)).toMatchObject({ orgId: "org-e2e", endpoint: newer.fake.baseUrl })
		reply?.writeHead(401).end()
		await oldLaunch
		expect(readPolicy(newer)).toMatchObject({ orgId: "org-e2e", endpoint: newer.fake.baseUrl })
	} finally {
		if (reply && !reply.writableEnded) reply.end()
		await oldLaunch?.then(
			(fixture) => fixture.stop(),
			() => undefined,
		)
		await newer?.stop()
		for (const path of [home.homeDir, home.workDir]) rmSync(path, { recursive: true, force: true })
	}
})
