import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	createGatewayCodexProvider,
	filterCodexSubscription,
	isCodexGatewayAvailable,
	withGatewayOptions,
} from "./codex-gateway.js"
import { beginCodexCompaction, endCodexCompaction, resetCodexSession, startCodexTurn } from "./codex-request-context.js"

const { loadConfigMock } = vi.hoisted(() => ({ loadConfigMock: vi.fn() }))

vi.mock("../../config.js", () => ({ loadConfig: loadConfigMock }))

const GATEWAY = "https://gw.example/openai/v1"
const SSO_AUTH = { "kimchi-dev": { type: "oauth", access: "sso-jwt", orgId: "org-1" } }

let agentDir: string

function writeModels(codexModels: unknown[]): void {
	const providers =
		codexModels.length > 0 ? { "kimchi-dev/openai-codex": { baseUrl: GATEWAY, models: codexModels } } : {}
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers }))
}

function useApiKey(): void {
	loadConfigMock.mockReturnValue({ apiKey: "kimchi-key", customLlmEndpoint: "https://gw.example" })
}

function useSso(): void {
	loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: "https://gw.example" })
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify(SSO_AUTH))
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

describe("isCodexGatewayAvailable", () => {
	it("is true for an API key session", () => {
		useApiKey()
		writeModels([])
		expect(isCodexGatewayAvailable()).toBe(true)
	})

	it("is true for an SSO session, with or without chatgpt rows in models.json", () => {
		useSso()
		writeModels([])
		expect(isCodexGatewayAvailable()).toBe(true)
		writeModels([{ id: "gpt-6-sol" }])
		expect(isCodexGatewayAvailable()).toBe(true)
	})

	it("is false without a Kimchi credential", () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: "https://gw.example" })
		expect(isCodexGatewayAvailable()).toBe(false)
	})
})

describe("filterCodexSubscription", () => {
	const providers = [{ id: "anthropic" }, { id: "kimchi-dev/openai-codex" }]

	it("keeps OpenAI Codex for an API key session", () => {
		useApiKey()
		expect(filterCodexSubscription(providers).map((p) => p.id)).toEqual(["anthropic", "kimchi-dev/openai-codex"])
	})

	it("keeps OpenAI Codex for an SSO session whose feed has no chatgpt rows", () => {
		useSso()
		writeModels([])
		expect(filterCodexSubscription(providers).map((p) => p.id)).toEqual(["anthropic", "kimchi-dev/openai-codex"])
	})

	it("never lists pi's own direct-to-chatgpt.com openai-codex provider", () => {
		useApiKey()
		expect(filterCodexSubscription([...providers, { id: "openai-codex" }]).map((p) => p.id)).toEqual([
			"anthropic",
			"kimchi-dev/openai-codex",
		])
	})

	it("drops OpenAI Codex without a Kimchi credential and keeps the rest", () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: "https://gw.example" })
		expect(filterCodexSubscription(providers).map((p) => p.id)).toEqual(["anthropic"])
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

	it("sends an SSO credential and organization in dedicated headers beside the ChatGPT Authorization", () => {
		useSso()
		const options = withGatewayOptions(
			{ baseUrl: GATEWAY },
			{ sessionId: "s1", headers: { Authorization: "Bearer chatgpt-login" } },
		)
		expect(options.headers).toMatchObject({
			Authorization: "Bearer chatgpt-login",
			"X-Kimchi-Authorization": "Bearer sso-jwt",
			"X-Kimchi-Organization-Id": "org-1",
		})
		expect(options.headers).not.toHaveProperty("X-API-Key")
	})

	it("omits the organization header when an SSO credential has none", () => {
		useSso()
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "kimchi-dev": { type: "oauth", access: "sso-jwt" } }))
		const options = withGatewayOptions({ baseUrl: GATEWAY }, { headers: { "x-extra": "1" } })
		expect(options.headers).toHaveProperty("X-Kimchi-Authorization", "Bearer sso-jwt")
		expect(options.headers).not.toHaveProperty("X-Kimchi-Organization-Id")
	})

	it("sends no SSO or organization headers to chatgpt.com-direct requests", () => {
		useSso()
		const given: StreamOptions = { sessionId: "s1", headers: { "x-extra": "1" } }
		expect(withGatewayOptions({ baseUrl: "https://chatgpt.com/backend-api" }, given)).toBe(given)
	})

	it("leaves gateway options untouched without a Kimchi credential", () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: "https://gw.example" })
		const given: StreamOptions = { sessionId: "s1", headers: { "x-extra": "1" } }
		expect(withGatewayOptions({ baseUrl: GATEWAY }, given)).toBe(given)
	})

	it.each([
		"api-key",
		"sso",
	] as const)("adds no credentials or correlation to non-exact URLs for %s sessions", (source) => {
		const nonGatewayUrls = [
			"https://gw.example.evil.test/openai/v1",
			"https://chatgpt.com.evil.test/backend-api",
			"https://gw.example:444/openai/v1",
			"https://user@gw.example/openai/v1",
			"https://gw.example/openai/v1/chat/completions",
		]
		if (source === "api-key") useApiKey()
		else useSso()
		for (const baseUrl of nonGatewayUrls) {
			const onPayload = vi.fn()
			const given: StreamOptions = {
				sessionId: "s1",
				onPayload,
				headers: { Authorization: "Bearer chatgpt-login", "x-extra": "1" },
			}

			const result = withGatewayOptions({ baseUrl }, given)

			expect(result).toBe(given)
			expect(result).toEqual({
				sessionId: "s1",
				onPayload,
				headers: { Authorization: "Bearer chatgpt-login", "x-extra": "1" },
			})
			expect(result?.headers).not.toHaveProperty("X-API-Key")
			expect(result?.headers).not.toHaveProperty("X-Kimchi-Authorization")
			expect(result?.headers).not.toHaveProperty("X-Kimchi-Organization-Id")
			expect(result?.headers).not.toHaveProperty("originator")
			expect(result?.headers).not.toHaveProperty("thread-id")
		}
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
