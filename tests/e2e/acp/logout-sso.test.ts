// ACP integration — the standard agent `logout` method in a real spawned
// kimchi process. This is the E2E counterpart of the unit suites in
// src/modes/acp/server.test.ts and src/auth/logout.test.ts: it proves the
// full wiring (capability advertisement, gated local detachment, fan-out
// dedupe, revocation at the trusted loopback issuer, default `{}` wire
// response, and the -32000 auth-required after-state) through the actual
// JSON-RPC surface, not a direct handler invocation.

import { readFileSync, writeFileSync } from "node:fs"
import * as acp from "@agentclientprotocol/sdk/unstable"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	chatAuthorization,
	type FakeOAuthRefreshServer,
	seedExpiringOAuthCredential,
	startFakeOAuthRefreshServer,
} from "../tui/support/oauth-refresh.js"
import { type AcpFixture, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession } from "./support/scenarios.js"

/** Fake refresh token shared by the seeded fan-out entries — clearly non-secret. */
const FANOUT_REFRESH_TOKEN = "e2e-original-refresh"

/** Non-Kimchi provider record that logout must preserve untouched. */
const NON_KIMCHI_PROVIDER = "other"
const NON_KIMCHI_CREDENTIAL = { type: "api_key", key: "stage-only" }

describe("ACP integration — agent logout revokes the fan-out token and detaches locally", () => {
	let fixture: AcpFixture
	let oauth: FakeOAuthRefreshServer
	let authPath = ""

	beforeEach(async () => {
		oauth = await startFakeOAuthRefreshServer({ expiresInSeconds: 3600 })
		fixture = await startAcpFixture({
			artifactName: "logout-sso",
			// models.json declares the concrete Kimchi provider, so the seed's
			// canonical entry has a fan-out sibling sharing its refresh token.
			providerId: "kimchi-dev/openai",
			defaultModel: "basic",
			responses: [],
			// Trusted-loopback override for the CHILD process only: the stored
			// credential's tokenUrl is only a trust anchor because it matches
			// this explicit KIMCHI_OAUTH_TOKEN_URL. Merged into the spawned
			// child's env — the runner's process.env stays untouched.
			extraEnv: { KIMCHI_OAUTH_TOKEN_URL: oauth.tokenUrl },
			seedHome: (homeDir) => {
				// Canonical + concrete fan-out entries share one fake refresh
				// token; the non-Kimchi record below must survive the clear.
				authPath = seedExpiringOAuthCredential(homeDir, oauth.tokenUrl)
				const stored = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>
				stored[NON_KIMCHI_PROVIDER] = NON_KIMCHI_CREDENTIAL
				writeFileSync(authPath, JSON.stringify(stored), { mode: 0o600 })
			},
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
		await oauth.close()
	})

	it("returns {}, revokes the shared token once with the exact form, and leaves the agent unauthenticated", async () => {
		// The connection's own initialize response advertises the standard
		// logout method with the minimal capability object — nothing more.
		expect(fixture.initializeResponse.agentCapabilities.auth?.logout).toEqual({})

		// A live session exists when logout runs, so the logout's runtime
		// invalidation (not just the disk clear) is exercised by the prompt below.
		const sessionId = await newSession(fixture, fixture.workDir)

		// The standard SDK logout method (not the unstable delegate). The
		// response resolves only after the whole coordinator — including the
		// revocation fetch — completed inside the credential gate.
		const response = await fixture.conn.request(acp.methods.agent.logout, {})
		expect(response).toEqual({})

		// One revocation despite the two fan-out entries (deduped by the raw
		// refresh string), with the exact Auth0 form shape: client_id + token,
		// no client_secret, no Authorization header.
		expect(oauth.revocations).toHaveLength(1)
		expect(oauth.revocations[0]?.bodyKeys).toEqual(["client_id", "token"])
		expect(oauth.revocations[0]?.clientId).toBe("e2e-client")
		expect(oauth.revocations[0]?.token).toBe(FANOUT_REFRESH_TOKEN)
		expect(oauth.revocations[0]?.hasAuthorizationHeader).toBe(false)
		// The seeded credential never entered its refresh window, so the
		// issuer saw no token grants — logout is the only traffic.
		expect(oauth.grants).toEqual([])

		// Local detach: both Kimchi entries removed, non-Kimchi preserved.
		const stored = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>
		expect(stored["kimchi-dev"]).toBeUndefined()
		expect(stored["kimchi-dev/openai"]).toBeUndefined()
		expect(stored[NON_KIMCHI_PROVIDER]).toEqual(NON_KIMCHI_CREDENTIAL)

		// Unauthenticated after-state through the real ext-method surface: a
		// valid store with no Kimchi credential is a normal signed-out state,
		// not a store failure or an env-backed provider resolution error.
		await expect(fixture.conn.request("_kimchi.dev/auth_status", {})).resolves.toEqual({
			authenticated: false,
		})

		// A NEW session after logout follows the existing auth-required path at
		// creation time: -32000, before any model call.
		await expect(newSession(fixture, fixture.workDir)).rejects.toMatchObject({
			code: -32000,
			message: expect.stringContaining("auth required"),
		})
		// The session that was live across the logout is broken too: its first
		// prompt surfaces the same -32000 path, with no real model calls.
		await expect(
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Use the removed credential" }],
			}),
		).rejects.toMatchObject({ code: -32000, message: expect.stringContaining("auth required") })
		// No model request ever left with a credential.
		expect(fixture.fake.requests.map(chatAuthorization).filter((value) => value !== undefined)).toEqual([])
	})

	it("returns a typed store-unavailable error for corrupt auth.json", async () => {
		writeFileSync(authPath, "{corrupt")
		await expect(fixture.conn.request("_kimchi.dev/auth_status", {})).rejects.toMatchObject({
			code: -32000,
			data: {
				code: "SSO_STORE_UNAVAILABLE",
				message: expect.stringContaining("credential store is unavailable"),
			},
		})
	})
})
