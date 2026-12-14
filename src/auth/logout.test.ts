import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OAuthCredentials } from "@earendil-works/pi-ai/oauth"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { revokeKimchiRefreshToken } from "../cli-auth/oauth.js"
import { captureApiKeyFromEnvironment, clearApiKey, forgetRuntimeApiKey, getEnvironmentApiKey } from "../config.js"
import { clearExperimentalApiKey } from "../models.js"
import { clearPiAuth, collectDistinctKimchiOAuthCredentials } from "../pi-auth.js"
import { performKimchiLogout } from "./logout.js"

// All tokens/keys in this file are fake test data — no real credentials, and
// every provider interaction is mocked; nothing touches the network.

/** Ordered record of coordinator steps, shared with the hoisted mocks below. */
const { events } = vi.hoisted(() => ({ events: [] as string[] }))

vi.mock("../cli-auth/oauth.js", () => ({
	revokeKimchiRefreshToken: vi.fn(async (credential: OAuthCredentials) => {
		events.push(`revoke:${credential.refresh}`)
	}),
}))

vi.mock("../config.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../config.js")>()
	return {
		...actual,
		// The real in-process detachment is the behavior under test; wrap it
		// only to record ordering.
		forgetRuntimeApiKey: vi.fn(() => {
			events.push("forgetRuntimeApiKey")
			actual.forgetRuntimeApiKey()
		}),
		// Never touch the developer's real config.json in unit tests.
		clearApiKey: vi.fn(() => {
			events.push("clearApiKey")
		}),
	}
})

vi.mock("../pi-auth.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../pi-auth.js")>()
	return {
		...actual,
		// Real by default so dedupe / non-Kimchi-survival run against seeded
		// temp auth files; individual tests override behavior or failures.
		collectDistinctKimchiOAuthCredentials: vi.fn(async (authPath: string) => {
			events.push("collect")
			return actual.collectDistinctKimchiOAuthCredentials(authPath)
		}),
		clearPiAuth: vi.fn(async (authPath: string) => {
			events.push("clearPiAuth")
			return actual.clearPiAuth(authPath)
		}),
	}
})

// Real scrub against the temp models path by default (wrapped only to record
// ordering); individual tests override with mockRejectedValueOnce.
vi.mock("../models.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../models.js")>()
	return {
		...actual,
		clearExperimentalApiKey: vi.fn(async (modelsPath: string) => {
			events.push("clearExperimentalApiKey")
			return actual.clearExperimentalApiKey(modelsPath)
		}),
	}
})

const collectMock = vi.mocked(collectDistinctKimchiOAuthCredentials)
const clearPiAuthMock = vi.mocked(clearPiAuth)
const revokeMock = vi.mocked(revokeKimchiRefreshToken)
const clearApiKeyMock = vi.mocked(clearApiKey)
const clearExperimentalApiKeyMock = vi.mocked(clearExperimentalApiKey)
const forgetRuntimeApiKeyMock = vi.mocked(forgetRuntimeApiKey)

let dir: string
let authPath: string
let modelsPath: string

function makeInvalidateRuntime() {
	return vi.fn(async () => {
		events.push("invalidateRuntime")
	})
}

function fakeCredential(refresh: string): OAuthCredentials {
	return {
		type: "oauth",
		access: `fake-access-${refresh}`,
		refresh,
		expires: 1893456000000,
		region: "eu",
		tokenUrl: "https://fake-eu.example.auth0.com/oauth/token",
		clientId: "fake-client-id",
	}
}

function seedAuth(entries: Record<string, unknown>): void {
	writeFileSync(authPath, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
}

function readAuth(): Record<string, unknown> {
	return JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, unknown>
}

beforeEach(() => {
	vi.clearAllMocks()
	events.length = 0
	dir = mkdtempSync(join(tmpdir(), "kimchi-logout-"))
	authPath = join(dir, "auth.json")
	// Independent temp models path: the scrub must never silently target the
	// developer's real models.json or the resolved login store.
	modelsPath = join(dir, "models.json")
})

afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
	vi.unstubAllEnvs()
})

describe("performKimchiLogout", () => {
	it("collects credentials before any mutation, runs every local step, then revokes sequentially", async () => {
		const invalidateRuntime = makeInvalidateRuntime()
		collectMock.mockImplementationOnce(async () => {
			events.push("collect")
			return [fakeCredential("fake-refresh-a"), fakeCredential("fake-refresh-b")]
		})

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime })

		expect(result).toEqual({ revocation: { status: "confirmed" } })
		expect(events).toEqual([
			"collect",
			"forgetRuntimeApiKey",
			"clearApiKey",
			"clearPiAuth",
			"clearExperimentalApiKey",
			"invalidateRuntime",
			"revoke:fake-refresh-a",
			"revoke:fake-refresh-b",
		])
	})

	it("clears runtime and disk credentials on success, including a captured startup API key", async () => {
		vi.stubEnv("KIMCHI_API_KEY", "fake-env-api-key")
		expect(captureApiKeyFromEnvironment()).toBe("fake-env-api-key")
		seedAuth({ "kimchi-dev": fakeCredential("fake-refresh-live") })
		const invalidateRuntime = makeInvalidateRuntime()

		const result = await performKimchiLogout({
			authPath,
			modelsPath,
			configPath: join(dir, "config.json"),
			invalidateRuntime,
		})

		expect(result).toEqual({ revocation: { status: "confirmed" } })
		expect(getEnvironmentApiKey()).toBeUndefined()
		expect(invalidateRuntime).toHaveBeenCalledTimes(1)
		expect(revokeMock).toHaveBeenCalledTimes(1)
		// Disk credentials are gone before the successful result is returned.
		const after = readAuth()
		expect(Object.keys(after).filter((id) => id.startsWith("kimchi"))).toEqual([])
	})

	it("returns confirmed when every distinct revocation succeeds", async () => {
		const first = fakeCredential("fake-refresh-a")
		const second = fakeCredential("fake-refresh-b")
		collectMock.mockResolvedValueOnce([first, second])

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(result).toEqual({ revocation: { status: "confirmed" } })
		expect(revokeMock).toHaveBeenCalledTimes(2)
		expect(revokeMock).toHaveBeenNthCalledWith(1, first, undefined)
		expect(revokeMock).toHaveBeenNthCalledWith(2, second, undefined)
	})

	it("returns unconfirmed when a revocation fails but still clears disk and runtime without leaking secrets", async () => {
		vi.stubEnv("KIMCHI_API_KEY", "fake-env-api-key")
		expect(captureApiKeyFromEnvironment()).toBe("fake-env-api-key")
		seedAuth({ "kimchi-dev": fakeCredential("fake-refresh-leaky") })
		revokeMock.mockRejectedValueOnce(
			new Error('HTTP 500 body={"error":"server"} for token=fake-refresh-leaky raw connect ECONNRESET'),
		)
		const invalidateRuntime = makeInvalidateRuntime()

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime })

		// Revocation failure alone never throws.
		expect(result).toEqual({ revocation: { status: "unconfirmed" } })
		expect(JSON.stringify(result)).not.toContain("fake-refresh-leaky")
		// Local cleanup still ran.
		expect(getEnvironmentApiKey()).toBeUndefined()
		expect(invalidateRuntime).toHaveBeenCalledTimes(1)
		const after = readAuth()
		expect(Object.keys(after).filter((id) => id.startsWith("kimchi"))).toEqual([])
	})

	it("attempts every remaining revocation after an earlier revocation failure", async () => {
		collectMock.mockResolvedValueOnce([fakeCredential("fake-refresh-a"), fakeCredential("fake-refresh-b")])
		revokeMock.mockRejectedValueOnce(new Error("fake-refresh-a revocation failed"))
		const invalidateRuntime = makeInvalidateRuntime()

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime })

		expect(result).toEqual({ revocation: { status: "unconfirmed" } })
		expect(revokeMock).toHaveBeenCalledTimes(2)
	})

	it("returns not_required and performs no revocation calls for no-token logout", async () => {
		// authPath does not exist: no saved refresh tokens at all.
		const invalidateRuntime = makeInvalidateRuntime()

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime })

		expect(result).toEqual({ revocation: { status: "not_required" } })
		expect(revokeMock).not.toHaveBeenCalled()
		expect(forgetRuntimeApiKeyMock).toHaveBeenCalledTimes(1)
		expect(clearApiKeyMock).toHaveBeenCalledTimes(1)
		expect(clearPiAuthMock).toHaveBeenCalledTimes(1)
		expect(invalidateRuntime).toHaveBeenCalledTimes(1)
	})

	it("API-key-only logout performs no revocation calls and detaches the stored keys", async () => {
		seedAuth({
			"kimchi-dev": { type: "api_key", key: "fake-stored-key" },
			"kimchi-dev/anthropic": { type: "api_key", key: "fake-stored-key" },
		})

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(result).toEqual({ revocation: { status: "not_required" } })
		expect(revokeMock).not.toHaveBeenCalled()
		const after = readAuth()
		expect(Object.keys(after).filter((id) => id.startsWith("kimchi"))).toEqual([])
	})

	it("revokes once per distinct token: fan-out duplicates share one revocation and non-Kimchi records survive", async () => {
		seedAuth({
			"kimchi-dev": fakeCredential("fake-refresh-shared"),
			"kimchi-dev/anthropic": fakeCredential("fake-refresh-shared"),
			"kimchi-experimental": fakeCredential("fake-refresh-distinct"),
			// Non-Kimchi providers (including the ChatGPT-subscription codex
			// block) must survive logout untouched.
			openai: { type: "api_key", key: "fake-openai-key" },
			"kimchi-dev/openai-codex": { type: "oauth", access: "fake-access", refresh: "fake-codex-refresh" },
		})

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(result).toEqual({ revocation: { status: "confirmed" } })
		expect(revokeMock).toHaveBeenCalledTimes(2)
		expect(revokeMock.mock.calls.map(([credential]) => credential.refresh)).toEqual([
			"fake-refresh-shared",
			"fake-refresh-distinct",
		])
		const after = readAuth()
		expect(Object.keys(after).sort()).toEqual(["kimchi-dev/openai-codex", "openai"])
	})

	it("revokes the union of the initial snapshot and the credentials the clear actually removed (A→B replacement)", async () => {
		// Cross-process replacement race: another process swapped credential B
		// in between this logout's initial snapshot and its locked clear, so the
		// initial collection saw only A while the clear removed B. Both raw
		// tokens must be revoked — exactly once each, initial order first.
		const initial = fakeCredential("fake-refresh-a")
		const replacement = fakeCredential("fake-refresh-b")
		seedAuth({ "kimchi-dev": replacement })
		collectMock.mockResolvedValueOnce([initial])

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(result).toEqual({ revocation: { status: "confirmed" } })
		expect(events.slice(-2)).toEqual(["revoke:fake-refresh-a", "revoke:fake-refresh-b"])
		expect(revokeMock).toHaveBeenCalledTimes(2)
		expect(revokeMock.mock.calls.map(([credential]) => credential.refresh)).toEqual([
			"fake-refresh-a",
			"fake-refresh-b",
		])
	})

	it("revokes a refresh token shared between the initial and removed sets exactly once", async () => {
		// The replaced fan-out entry carries the same raw refresh string as the
		// initially collected one (plus a genuinely distinct removal): the union
		// deduplicates by raw string, so the shared token fires one revocation.
		collectMock.mockResolvedValueOnce([fakeCredential("fake-refresh-shared")])
		clearPiAuthMock.mockResolvedValueOnce([
			{ ...fakeCredential("fake-refresh-shared"), access: "fake-access-replaced" },
			fakeCredential("fake-refresh-distinct"),
		])

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(result).toEqual({ revocation: { status: "confirmed" } })
		expect(revokeMock).toHaveBeenCalledTimes(2)
		expect(revokeMock.mock.calls.map(([credential]) => credential.refresh)).toEqual([
			"fake-refresh-shared",
			"fake-refresh-distinct",
		])
	})

	it("revokes a token reported only by the removed set (removed-only path)", async () => {
		// The initial snapshot saw nothing, but the locked clear removed a
		// credential installed in between — the removed half of the union.
		collectMock.mockResolvedValueOnce([])
		clearPiAuthMock.mockResolvedValueOnce([fakeCredential("fake-refresh-removed-only")])

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(result).toEqual({ revocation: { status: "confirmed" } })
		expect(revokeMock).toHaveBeenCalledTimes(1)
		expect(revokeMock.mock.calls[0]?.[0].refresh).toBe("fake-refresh-removed-only")
	})

	it("does not revoke a credential that first appears only after the clear", async () => {
		// The clear removes the initially collected token; a concurrent login
		// then writes a fresh credential after the clear's lock was released.
		// The post-clear write is a documented residual concern: it is neither
		// collected nor reported as removed, so it must not be fabricated into a
		// revocation target.
		seedAuth({ "kimchi-dev": fakeCredential("fake-refresh-initial") })
		clearPiAuthMock.mockImplementationOnce(async (_path: string) => {
			// The locked clear removed the initial credential, then a login
			// landed after the lock was released (post-clear write).
			seedAuth({ "kimchi-dev": fakeCredential("fake-refresh-post-clear") })
			return [fakeCredential("fake-refresh-initial")]
		})

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(result).toEqual({ revocation: { status: "confirmed" } })
		expect(revokeMock).toHaveBeenCalledTimes(1)
		expect(revokeMock.mock.calls.map(([credential]) => credential.refresh)).toEqual(["fake-refresh-initial"])
		// The post-clear credential is untouched: this logout never removed it.
		expect(readAuth()["kimchi-dev"]).toEqual(fakeCredential("fake-refresh-post-clear"))
	})

	it("treats a malformed credential store as unconfirmed: no revocation, all local cleanup still runs", async () => {
		writeFileSync(authPath, "{ not valid json", { mode: 0o600 })
		const invalidateRuntime = makeInvalidateRuntime()
		// A malformed store also breaks the real clearPiAuth read; stub that
		// step so this test isolates the collection-failure classification.
		clearPiAuthMock.mockResolvedValueOnce([])

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime })

		expect(result).toEqual({ revocation: { status: "unconfirmed" } })
		expect(revokeMock).not.toHaveBeenCalled()
		expect(forgetRuntimeApiKeyMock).toHaveBeenCalledTimes(1)
		expect(clearApiKeyMock).toHaveBeenCalledTimes(1)
		expect(clearPiAuthMock).toHaveBeenCalledTimes(1)
		expect(invalidateRuntime).toHaveBeenCalledTimes(1)
	})

	it.each([
		["null document", "null"],
		["array document", "[]"],
		["string document", '"not an auth store"'],
		["number document", "42"],
		["boolean document", "false"],
		["truncated JSON", '{ "kimchi-dev": { "type": "oauth", '],
	])("treats a malformed store (%s) as a combined local-cleanup and unconfirmed-revocation failure", async (_description, content) => {
		writeFileSync(authPath, content, { mode: 0o600 })
		const invalidateRuntime = makeInvalidateRuntime()

		const thrown = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime }).catch(
			(error: unknown) => error,
		)

		// Local cleanup failed closed (the malformed store cannot be cleared by
		// a silent rewrite) and the revocation outcome is unconfirmed — never
		// not_required, because no token could be enumerated either.
		expect(thrown).toBeInstanceOf(AggregateError)
		const aggregate = thrown as AggregateError
		// The top-level message carries the combined uncertainty suffix.
		expect(aggregate.message).toBe(
			"Kimchi logout could not complete local credential cleanup; server-side revocation could not be confirmed",
		)
		const messages = aggregate.errors.map((error) => (error as Error).message)
		expect(messages).toContain("Clearing the saved Kimchi OAuth credentials from the auth file failed")
		expect(messages).toContain("server-side revocation could not be confirmed")
		expect(revokeMock).not.toHaveBeenCalled()
		// No file mutation before a valid read: the malformed bytes survive.
		expect(readFileSync(authPath, "utf-8")).toBe(content)
	})

	it("throws one generic AggregateError but still runs remaining cleanup and revocation when a local step fails", async () => {
		clearPiAuthMock.mockRejectedValueOnce(new Error("clearPiAuth failed while removing fake-refresh-secret"))
		collectMock.mockResolvedValueOnce([fakeCredential("fake-refresh-secret")])
		const invalidateRuntime = makeInvalidateRuntime()

		const thrown = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime }).catch(
			(error: unknown) => error,
		)

		expect(thrown).toBeInstanceOf(AggregateError)
		const aggregate = thrown as AggregateError
		expect(aggregate.message).toBe("Kimchi logout could not complete local credential cleanup")
		expect(aggregate.errors).toHaveLength(1)
		expect((aggregate.errors[0] as Error).message).toBe(
			"Clearing the saved Kimchi OAuth credentials from the auth file failed",
		)
		expect(`${aggregate.message}${aggregate.errors.map((error) => (error as Error).message).join()}`).not.toContain(
			"fake-refresh-secret",
		)
		// Later local steps and every revocation still ran.
		expect(invalidateRuntime).toHaveBeenCalledTimes(1)
		expect(revokeMock).toHaveBeenCalledTimes(1)
	})

	it("collects every failed local step into the AggregateError with fixed secret-free messages", async () => {
		clearApiKeyMock.mockImplementationOnce(() => {
			throw new Error("config write failed while deleting fake-config-key")
		})
		const invalidateRuntime = vi.fn(async () => {
			throw new Error("runtime refresh failed for fake-refresh-secret")
		})
		collectMock.mockResolvedValueOnce([fakeCredential("fake-refresh-secret")])

		const thrown = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime }).catch(
			(error: unknown) => error,
		)

		expect(thrown).toBeInstanceOf(AggregateError)
		const aggregate = thrown as AggregateError
		expect(aggregate.message).toBe("Kimchi logout could not complete local credential cleanup")
		expect(aggregate.errors).toHaveLength(2)
		const messages = aggregate.errors.map((error) => (error as Error).message).join("\n")
		expect(messages).toContain("Clearing the saved Kimchi API key from the config file failed")
		expect(messages).toContain("Invalidating live Kimchi auth runtimes failed")
		// No credential values or raw underlying error text leak into messages.
		expect(messages).not.toContain("fake-refresh-secret")
		expect(messages).not.toContain("fake-config-key")
		expect(aggregate.message).not.toContain("fake-refresh-secret")
		// Steps after the first failure still ran.
		expect(clearPiAuthMock).toHaveBeenCalledTimes(1)
		expect(revokeMock).toHaveBeenCalledTimes(1)
	})

	it("adds the fixed secret-free server-side entry when a local failure combines with a failed revocation", async () => {
		clearPiAuthMock.mockRejectedValueOnce(new Error("clearPiAuth failed while removing fake-refresh-leaky"))
		collectMock.mockResolvedValueOnce([fakeCredential("fake-refresh-leaky")])
		revokeMock.mockRejectedValueOnce(new Error('HTTP 500 body={"error":"server"} for token=fake-refresh-leaky'))
		const invalidateRuntime = makeInvalidateRuntime()

		const thrown = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime }).catch(
			(error: unknown) => error,
		)

		expect(thrown).toBeInstanceOf(AggregateError)
		const aggregate = thrown as AggregateError
		expect(aggregate.message).toBe(
			"Kimchi logout could not complete local credential cleanup; server-side revocation could not be confirmed",
		)
		expect(aggregate.errors).toHaveLength(2)
		const messages = aggregate.errors.map((error) => (error as Error).message)
		expect(messages[0]).toBe("Clearing the saved Kimchi OAuth credentials from the auth file failed")
		expect(messages[1]).toBe("server-side revocation could not be confirmed")
		// No token material, provider body, or raw underlying error text leaks.
		expect(`${aggregate.message}${messages.join()}`).not.toContain("fake-refresh-leaky")
		// The revocation was still attempted despite the local failure, and
		// every local step after the failing one still ran.
		expect(revokeMock).toHaveBeenCalledTimes(1)
		expect(invalidateRuntime).toHaveBeenCalledTimes(1)
	})

	it("adds the fixed server-side entry when an unreadable store combines with a local failure", async () => {
		writeFileSync(authPath, "{ not valid json", { mode: 0o600 })
		clearApiKeyMock.mockImplementationOnce(() => {
			throw new Error("config write failed while deleting fake-config-key")
		})
		// The malformed store also breaks the real clearPiAuth read; stub that
		// step so this test isolates the read-failure classification.
		clearPiAuthMock.mockResolvedValueOnce([])

		const thrown = await performKimchiLogout({
			authPath,
			modelsPath,
			invalidateRuntime: makeInvalidateRuntime(),
		}).catch((error: unknown) => error)

		expect(thrown).toBeInstanceOf(AggregateError)
		const aggregate = thrown as AggregateError
		expect(aggregate.message).toBe(
			"Kimchi logout could not complete local credential cleanup; server-side revocation could not be confirmed",
		)
		expect(aggregate.errors).toHaveLength(2)
		const messages = aggregate.errors.map((error) => (error as Error).message)
		expect(messages[0]).toBe("Clearing the saved Kimchi API key from the config file failed")
		expect(messages[1]).toBe("server-side revocation could not be confirmed")
		expect(`${aggregate.message}${messages.join()}`).not.toContain("fake-config-key")
		// No token could be read, so no revocation was attempted at all.
		expect(revokeMock).not.toHaveBeenCalled()
	})

	it.each([
		{ description: "confirmed revocation", credentials: [fakeCredential("fake-refresh-a")], expectedRevocations: 1 },
		{ description: "no saved tokens (not_required)", credentials: [] as never[], expectedRevocations: 0 },
	])("omits the server-side entry for a combined local failure with $description", async ({
		credentials,
		expectedRevocations,
	}) => {
		clearPiAuthMock.mockRejectedValueOnce(new Error("clearPiAuth failed while removing fake-refresh-a"))
		collectMock.mockResolvedValueOnce(credentials)

		const thrown = await performKimchiLogout({
			modelsPath,
			authPath,
			invalidateRuntime: makeInvalidateRuntime(),
		}).catch((error: unknown) => error)

		expect(thrown).toBeInstanceOf(AggregateError)
		const aggregate = thrown as AggregateError
		expect(aggregate.message).toBe("Kimchi logout could not complete local credential cleanup")
		expect(aggregate.errors).toHaveLength(1)
		expect((aggregate.errors[0] as Error).message).toBe(
			"Clearing the saved Kimchi OAuth credentials from the auth file failed",
		)
		// The combined-failure entry appears only when the server-side
		// outcome is unknown; confirmed and not_required stay without it.
		expect(JSON.stringify(aggregate)).not.toContain("server-side revocation could not be confirmed")
		expect(revokeMock).toHaveBeenCalledTimes(expectedRevocations)
	})

	it("a failing runtime-key forget does not skip later cleanup or revocation", async () => {
		forgetRuntimeApiKeyMock.mockImplementationOnce(() => {
			throw new Error("forget failed")
		})
		collectMock.mockResolvedValueOnce([fakeCredential("fake-refresh-a")])

		await expect(
			performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() }),
		).rejects.toThrow(AggregateError)

		expect(clearApiKeyMock).toHaveBeenCalledTimes(1)
		expect(clearPiAuthMock).toHaveBeenCalledTimes(1)
		expect(revokeMock).toHaveBeenCalledTimes(1)
	})

	it("a failing runtime invalidation still attempts revocation and reports a caller-visible failure", async () => {
		const invalidateRuntime = vi.fn(async () => {
			throw new Error("refresh failed")
		})
		collectMock.mockResolvedValueOnce([fakeCredential("fake-refresh-a")])

		await expect(performKimchiLogout({ authPath, modelsPath, invalidateRuntime })).rejects.toThrow(AggregateError)

		expect(revokeMock).toHaveBeenCalledTimes(1)
	})

	it("forgets the captured runtime API key (local detach-only semantics)", async () => {
		vi.stubEnv("KIMCHI_API_KEY", "fake-env-api-key")
		expect(captureApiKeyFromEnvironment()).toBe("fake-env-api-key")

		const result = await performKimchiLogout({ authPath, modelsPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(result).toEqual({ revocation: { status: "not_required" } })
		expect(forgetRuntimeApiKeyMock).toHaveBeenCalledTimes(1)
		expect(getEnvironmentApiKey()).toBeUndefined()
		// Deliberate detach-only policy: a fresh capture with an explicitly
		// supplied key re-authenticates; logout must not prevent that.
		vi.stubEnv("KIMCHI_API_KEY", "fake-env-api-key")
		expect(captureApiKeyFromEnvironment()).toBe("fake-env-api-key")
	})

	it("clears the saved config API key at the provided config path", async () => {
		const configPath = join(dir, "config.json")

		await performKimchiLogout({ authPath, modelsPath, configPath, invalidateRuntime: makeInvalidateRuntime() })

		expect(clearApiKeyMock).toHaveBeenCalledWith(configPath)
	})

	it("passes the caller signal to every revocation request", async () => {
		const controller = new AbortController()
		collectMock.mockResolvedValueOnce([fakeCredential("fake-refresh-a")])

		await performKimchiLogout({
			modelsPath,
			authPath,
			invalidateRuntime: makeInvalidateRuntime(),
			signal: controller.signal,
		})

		expect(revokeMock).toHaveBeenCalledTimes(1)
		expect(revokeMock).toHaveBeenCalledWith(fakeCredential("fake-refresh-a"), controller.signal)
	})

	it("no-ops the models scrub when the file is missing: no file is created", async () => {
		const result = await performKimchiLogout({
			modelsPath,
			authPath,
			invalidateRuntime: makeInvalidateRuntime(),
		})

		expect(result).toEqual({ revocation: { status: "not_required" } })
		expect(clearExperimentalApiKeyMock).toHaveBeenCalledWith(modelsPath)
		expect(existsSync(modelsPath)).toBe(false)
	})

	it("scrubs a legacy raw experimental key to the placeholder while preserving every unrelated provider and field", async () => {
		const legacy = {
			providers: {
				"kimchi-dev": {
					baseUrl: "https://llm.kimchi.dev/openai/v1",
					apiKey: "$KIMCHI_API_KEY",
					api: "openai-completions",
					models: [{ id: "kimi-k2.5", name: "Kimi K2.5" }],
				},
				"kimchi-experimental": {
					baseUrl: "https://llm.kimchi.dev/experimental/openai/v1",
					apiKey: "fake-legacy-raw-key",
					api: "openai-completions",
					models: [{ id: "kimi-k2.5-exp", name: "Kimi K2.5 Exp" }],
				},
				"my-custom": {
					baseUrl: "https://custom.example.com",
					apiKey: "fake-unrelated-key",
					models: [{ id: "custom-model", name: "Custom" }],
				},
			},
		}
		writeFileSync(modelsPath, JSON.stringify(legacy, null, 2))

		const result = await performKimchiLogout({
			modelsPath,
			authPath,
			invalidateRuntime: makeInvalidateRuntime(),
		})

		expect(result).toEqual({ revocation: { status: "not_required" } })
		const after = JSON.parse(readFileSync(modelsPath, "utf-8"))
		expect(after.providers["kimchi-experimental"].apiKey).toBe("$KIMCHI_API_KEY")
		expect(after.providers["kimchi-experimental"].baseUrl).toBe("https://llm.kimchi.dev/experimental/openai/v1")
		expect(after.providers["kimchi-experimental"].models).toEqual(legacy.providers["kimchi-experimental"].models)
		expect(after.providers["kimchi-dev"]).toEqual(legacy.providers["kimchi-dev"])
		expect(after.providers["my-custom"]).toEqual(legacy.providers["my-custom"])
		// No residue anywhere in the file: a restarted process with no explicit
		// login has no offline path back to the removed raw key.
		expect(readFileSync(modelsPath, "utf-8")).not.toContain("fake-legacy-raw-key")
	})

	it.each([
		["non-object document (null)", "null"],
		["non-object document (array)", "[]"],
		["non-object document (string)", '"not a models store"'],
		["truncated JSON", '{ "providers": { "kimchi-experimental": { "apiKey": "fake-raw'],
	])("treats a malformed models store (%s) as a fixed secret-free local failure without rewriting it", async (_description, content) => {
		writeFileSync(modelsPath, content as string)
		seedAuth({ "kimchi-dev": fakeCredential("fake-refresh-a") })
		const invalidateRuntime = makeInvalidateRuntime()

		const thrown = await performKimchiLogout({
			modelsPath,
			authPath,
			invalidateRuntime,
		}).catch((error: unknown) => error)

		expect(thrown).toBeInstanceOf(AggregateError)
		const aggregate = thrown as AggregateError
		const messages = aggregate.errors.map((error) => (error as Error).message)
		expect(messages).toContain("Clearing the Kimchi API key from the models file failed")
		// Fixed, secret-free label only: no raw file bytes or paths leak.
		expect(`${aggregate.message}${messages.join()}`).not.toContain("models store")
		// No rewrite: the malformed bytes survive untouched.
		expect(readFileSync(modelsPath, "utf-8")).toBe(content)
		// Remaining local cleanup and the revocation still ran.
		expect(invalidateRuntime).toHaveBeenCalledTimes(1)
		expect(revokeMock).toHaveBeenCalledTimes(1)
	})

	it("a failing experimental-key clear still attempts all remaining cleanup and revocation with the fixed label", async () => {
		clearExperimentalApiKeyMock.mockRejectedValueOnce(new Error("models scrub failed for fake-legacy-raw-key"))
		seedAuth({ "kimchi-dev": fakeCredential("fake-refresh-a") })
		const invalidateRuntime = makeInvalidateRuntime()

		const thrown = await performKimchiLogout({
			modelsPath,
			authPath,
			invalidateRuntime,
		}).catch((error: unknown) => error)

		expect(thrown).toBeInstanceOf(AggregateError)
		const messages = (thrown as AggregateError).errors.map((error) => (error as Error).message)
		expect(messages).toContain("Clearing the Kimchi API key from the models file failed")
		expect(messages.join()).not.toContain("fake-legacy-raw-key")
		expect(invalidateRuntime).toHaveBeenCalledTimes(1)
		expect(revokeMock).toHaveBeenCalledTimes(1)
		// The auth-file clear still ran.
		const after = readAuth()
		expect(Object.keys(after).filter((id) => id.startsWith("kimchi"))).toEqual([])
	})
})
