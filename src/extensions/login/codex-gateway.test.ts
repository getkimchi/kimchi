import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	createGatewayCodexProvider,
	filterCodexSubscription,
	offersCodexSubscription,
	withGatewayOptions,
} from "./codex-gateway.js"
import { beginCodexCompaction, endCodexCompaction, resetCodexSession, startCodexTurn } from "./codex-request-context.js"

const { loadConfigMock } = vi.hoisted(() => ({ loadConfigMock: vi.fn() }))

vi.mock("../../config.js", () => ({ loadConfig: loadConfigMock }))

const GATEWAY = "https://gw.example/openai/v1"
const SSO_CREDENTIAL = { type: "oauth", access: "sso-jwt", orgId: "org-1" }

let agentDir: string

function useApiKey(): void {
	loadConfigMock.mockReturnValue({ apiKey: "kimchi-key", customLlmEndpoint: "https://gw.example" })
}

function useSso(credential: Record<string, unknown> = SSO_CREDENTIAL): void {
	loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: "https://gw.example" })
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "kimchi-dev": credential }))
}

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "kimchi-codex-gateway-"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
})

afterEach(() => {
	vi.unstubAllEnvs()
	loadConfigMock.mockReset()
	rmSync(agentDir, { recursive: true, force: true })
})

describe("offersCodexSubscription", () => {
	const registryWith = (...providers: string[]) => ({
		getAll: () => providers.map((provider) => ({ provider })),
	})

	it("is true when the models refresh wrote the chatgpt block", () => {
		expect(offersCodexSubscription(registryWith("kimchi-dev", "kimchi-dev/openai-codex"))).toBe(true)
	})

	it("is false when the feed listed no chatgpt models", () => {
		expect(offersCodexSubscription(registryWith("kimchi-dev", "kimchi-dev/anthropic"))).toBe(false)
	})
})

describe("filterCodexSubscription", () => {
	const providers = [{ id: "anthropic" }, { id: "kimchi-dev/openai-codex" }]

	it("keeps OpenAI Codex when the gateway offers it", () => {
		expect(filterCodexSubscription(providers, true).map((p) => p.id)).toEqual(["anthropic", "kimchi-dev/openai-codex"])
	})

	it("never lists pi's own direct-to-chatgpt.com openai-codex provider", () => {
		expect(filterCodexSubscription([...providers, { id: "openai-codex" }], true).map((p) => p.id)).toEqual([
			"anthropic",
			"kimchi-dev/openai-codex",
		])
	})

	it("drops OpenAI Codex when the feed offered none and keeps the rest", () => {
		expect(filterCodexSubscription(providers, false).map((p) => p.id)).toEqual(["anthropic"])
	})
})

describe("createGatewayCodexProvider", () => {
	it("registers under the Kimchi-prefixed id, not pi's own openai-codex id", () => {
		expect(createGatewayCodexProvider()).toMatchObject({ id: "kimchi-dev/openai-codex", name: "OpenAI Codex" })
	})
})

describe("withGatewayOptions", () => {
	it("adds the Kimchi key, SSE and the kimchi user agent for a gateway model", () => {
		useApiKey()
		expect(withGatewayOptions({ baseUrl: GATEWAY }, { headers: { "x-extra": "1" } })).toEqual({
			transport: "sse",
			headers: {
				"User-Agent": expect.stringMatching(/^kimchi\//),
				"x-extra": "1",
				originator: "kimchi",
				"X-API-Key": "kimchi-key",
			},
		})
	})

	it("matches the gateway URL however the endpoint was written", () => {
		loadConfigMock.mockReturnValue({ apiKey: "kimchi-key", customLlmEndpoint: "gw.example/" })
		expect(withGatewayOptions({ baseUrl: GATEWAY }, undefined)).toMatchObject({
			headers: { "X-API-Key": "kimchi-key" },
		})
	})

	it("sends no Kimchi key to a model outside the gateway (old Codex login pointing at chatgpt.com)", () => {
		useApiKey()
		const options = withGatewayOptions({ baseUrl: "https://chatgpt.com/backend-api" }, { headers: { "x-extra": "1" } })
		expect(options).toEqual({ headers: { "x-extra": "1" } })
	})

	it("leaves a model outside the gateway without correlation fields or an onPayload wrapper", () => {
		useApiKey()
		const onPayload = vi.fn()
		const given: StreamOptions = { sessionId: "s1", onPayload, headers: { "x-extra": "1" } }
		const options = withGatewayOptions({ baseUrl: "https://chatgpt.com/backend-api" }, given)
		expect(options).toBe(given)
		expect(options.headers).not.toHaveProperty("originator")
		expect(options.headers).not.toHaveProperty("thread-id")
		expect(options.onPayload).toBe(onPayload)
	})

	it("sends an SSO session's credential and organization in the Kimchi headers, leaving Authorization to the ChatGPT login", () => {
		useSso()
		const options = withGatewayOptions(
			{ baseUrl: GATEWAY },
			{ sessionId: "s1", headers: { Authorization: "Bearer chatgpt-login" } },
		)
		const headers = options.headers as Record<string, string>
		expect(headers["X-Kimchi-Authorization"]).toBe("Bearer sso-jwt")
		expect(headers["X-Kimchi-Organization-Id"]).toBe("org-1")
		expect(headers.Authorization).toBe("Bearer chatgpt-login")
		expect(headers).not.toHaveProperty("X-API-Key")
	})

	it("sends no organization header when the credential carries none", () => {
		useSso({ type: "oauth", access: "sso-jwt" })
		const options = withGatewayOptions({ baseUrl: GATEWAY }, { sessionId: "s1" }) as StreamOptions
		const headers = options.headers as Record<string, string>
		expect(headers["X-Kimchi-Authorization"]).toBe("Bearer sso-jwt")
		expect(headers).not.toHaveProperty("X-Kimchi-Organization-Id")
	})

	it("leaves a session with no Kimchi credential untouched", () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: "https://gw.example" })
		const given: StreamOptions = { sessionId: "s1", headers: { "x-extra": "1" } }
		expect(withGatewayOptions({ baseUrl: GATEWAY }, given)).toBe(given)
	})
})

describe("withGatewayOptions correlation", () => {
	const model = { baseUrl: GATEWAY }

	beforeEach(() => {
		useApiKey()
		resetCodexSession("s1")
		startCodexTurn("s1", 0)
	})

	it("adds Codex correlation headers", () => {
		const options: StreamOptions | undefined = withGatewayOptions(model, { sessionId: "s1" })
		const headers = options?.headers as Record<string, string>
		expect(headers.originator).toBe("kimchi")
		expect(headers["thread-id"]).toBe("s1")
		expect(headers["x-codex-window-id"]).toBe("s1:0")
		const metadata = JSON.parse(headers["x-codex-turn-metadata"])
		expect(Object.keys(metadata).sort()).toEqual(
			["session_id", "thread_id", "turn_id", "request_kind", "window_id", "window_number"].sort(),
		)
		expect(metadata).toMatchObject({
			session_id: "s1",
			thread_id: "s1",
			request_kind: "turn",
			window_id: "s1:0",
			window_number: 0,
		})
	})

	it("adds client_metadata to the payload after the caller's onPayload", async () => {
		const callerOnPayload = vi.fn(async (p: unknown) => ({ ...(p as object), marker: 1 }))
		const options: StreamOptions | undefined = withGatewayOptions(model, {
			sessionId: "s1",
			onPayload: callerOnPayload,
		})
		const payload = (await options?.onPayload?.({ model: "m" }, model as unknown as Model<Api>)) as Record<
			string,
			unknown
		>
		expect(callerOnPayload).toHaveBeenCalledOnce()
		expect(payload.marker).toBe(1)
		const clientMetadata = payload.client_metadata as Record<string, string>
		expect(Object.keys(clientMetadata).sort()).toEqual(
			["session_id", "thread_id", "turn_id", "x-codex-window-id"].sort(),
		)
		expect(clientMetadata["x-codex-window-id"]).toBe("s1:0")
	})

	it("keeps the payload when the caller's onPayload returns undefined", async () => {
		const options: StreamOptions | undefined = withGatewayOptions(model, {
			sessionId: "s1",
			onPayload: () => undefined,
		})
		const payload = (await options?.onPayload?.({ model: "m" }, model as unknown as Model<Api>)) as Record<
			string,
			unknown
		>
		expect(payload).toMatchObject({ model: "m" })
		expect(payload.client_metadata).toBeDefined()
	})

	it("adds nothing without a session id", () => {
		const onPayload = vi.fn()
		const options: StreamOptions | undefined = withGatewayOptions(model, { onPayload })
		const headers = options?.headers as Record<string, string>
		expect(headers.originator).toBe("kimchi")
		expect(headers).not.toHaveProperty("thread-id")
		expect(headers).not.toHaveProperty("x-codex-window-id")
		expect(headers).not.toHaveProperty("x-codex-turn-metadata")
		expect(options?.onPayload).toBe(onPayload)
	})

	it("passes the parent session header through unchanged", () => {
		const options: StreamOptions | undefined = withGatewayOptions(model, {
			sessionId: "s1",
			headers: { "X-Parent-Session-Id": "p1" },
		})
		expect((options?.headers as Record<string, string>)["X-Parent-Session-Id"]).toBe("p1")
	})

	it("gives a compaction request with an unknown session id the compacting session's correlation", () => {
		startCodexTurn("s1", 3)
		beginCodexCompaction("s1")
		const options: StreamOptions | undefined = withGatewayOptions(model, { sessionId: "random-uuid" })
		const headers = options?.headers as Record<string, string>
		expect(headers["thread-id"]).toBe("s1")
		expect(headers["x-codex-window-id"]).toBe("s1:3")
		expect(JSON.parse(headers["x-codex-turn-metadata"])).toMatchObject({ thread_id: "s1", request_kind: "compaction" })
		endCodexCompaction("s1", 3)
		resetCodexSession("s1")
	})

	it("gives an unknown session id with no compaction the originator only", () => {
		const options: StreamOptions | undefined = withGatewayOptions(model, { sessionId: "random-uuid" })
		const headers = options?.headers as Record<string, string>
		expect(headers.originator).toBe("kimchi")
		expect(headers).not.toHaveProperty("thread-id")
		expect(headers).not.toHaveProperty("x-codex-turn-metadata")
		expect(options?.onPayload).toBeUndefined()
	})

	it("treats cacheRetention none like a missing session id (pi drops it upstream)", () => {
		startCodexTurn("s1", 0)
		const options: StreamOptions | undefined = withGatewayOptions(model, { sessionId: "s1", cacheRetention: "none" })
		const headers = options?.headers as Record<string, string>
		expect(headers.originator).toBe("kimchi")
		expect(headers).not.toHaveProperty("thread-id")
		expect(headers).not.toHaveProperty("x-codex-window-id")
		expect(headers).not.toHaveProperty("x-codex-turn-metadata")
		expect(options?.onPayload).toBeUndefined()
		resetCodexSession("s1")
	})

	it("still maps a cacheRetention none compaction request to the compacting session", () => {
		startCodexTurn("s1", 1)
		beginCodexCompaction("s1")
		const options: StreamOptions | undefined = withGatewayOptions(model, {
			sessionId: "random-uuid",
			cacheRetention: "none",
		})
		const headers = options?.headers as Record<string, string>
		expect(headers["thread-id"]).toBe("s1")
		expect(JSON.parse(headers["x-codex-turn-metadata"])).toMatchObject({ request_kind: "compaction" })
		endCodexCompaction("s1", 1)
		resetCodexSession("s1")
	})
})
