import type {
	AfterProviderResponseEvent,
	BeforeProviderHeadersEvent,
	SessionManager,
} from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import {
	BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE,
	BENCHMARK_ROUTER_ASSIGNMENT_ENV,
	forceBenchmarkProviderRetriesOff,
	ROUTER_ASSIGNMENT_SOURCE_HEADER,
	ROUTER_BYPASS_APPLIED_HEADER,
	ROUTER_BYPASS_RANDOMIZATION_HEADER,
} from "./benchmark-bypass.js"
import { createAutoModelRoutingExtension } from "./index.js"

type Owner = SessionManager

function request(): BeforeProviderHeadersEvent {
	return { type: "before_provider_headers", headers: {} }
}

function response(headers: Record<string, string> | Headers): AfterProviderResponseEvent {
	return { type: "after_provider_response", status: 200, headers: headers as AfterProviderResponseEvent["headers"] }
}

function setup(model = { provider: "kimchi-dev", id: "auto" }) {
	const owner = { getSessionId: () => "benchmark-session" } as unknown as Owner
	const pi = createExtensionApi()
	createAutoModelRoutingExtension()(pi.api)
	return {
		pi,
		ctx: createContext({ sessionManager: owner, model }),
	}
}

afterEach(() => vi.unstubAllEnvs())

describe("Auto benchmark randomization bypass", () => {
	it("pins the external transport protocol to its literal wire strings", () => {
		expect({
			environment: BENCHMARK_ROUTER_ASSIGNMENT_ENV,
			customType: BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE,
			request: ROUTER_BYPASS_RANDOMIZATION_HEADER,
			source: ROUTER_ASSIGNMENT_SOURCE_HEADER,
			applied: ROUTER_BYPASS_APPLIED_HEADER,
		}).toEqual({
			environment: "KIMCHI_BENCHMARK_ROUTER_ASSIGNMENT",
			customType: "kimchi_benchmark_router_assignment",
			request: "X-Kimchi-Router-Bypass-Randomization",
			source: "X-Kimchi-Router-Assignment-Source",
			applied: "X-Kimchi-Router-Bypass-Applied",
		})
	})

	it("disables provider retries only for the selected opted-in Auto model", () => {
		vi.stubEnv(BENCHMARK_ROUTER_ASSIGNMENT_ENV, "1")
		const settings = {
			defaultProvider: "kimchi-dev",
			defaultModel: "kimi-k3",
			retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 3, timeoutMs: 1000 } },
		}
		expect(forceBenchmarkProviderRetriesOff(settings, "kimchi-dev/auto-beta")).toBe(true)
		expect(settings.retry).toEqual({ enabled: true, maxRetries: 2, provider: { maxRetries: 0, timeoutMs: 1000 } })
		expect(forceBenchmarkProviderRetriesOff(settings, "kimchi-dev/auto-beta")).toBe(false)

		const workflow = { defaultProvider: "kimchi-dev", defaultModel: "auto", retry: { provider: { maxRetries: 1 } } }
		expect(forceBenchmarkProviderRetriesOff(workflow)).toBe(true)
		expect(workflow.retry.provider.maxRetries).toBe(0)

		const bareCliModel = { retry: { provider: { maxRetries: 2 } } }
		expect(forceBenchmarkProviderRetriesOff(bareCliModel, "auto", "kimchi-dev")).toBe(true)
		expect(bareCliModel.retry.provider.maxRetries).toBe(0)

		const concrete = { retry: { provider: { maxRetries: 2 } } }
		expect(forceBenchmarkProviderRetriesOff(concrete, "kimchi-dev/kimi-k3")).toBe(false)
		expect(concrete.retry.provider.maxRetries).toBe(2)
	})

	it("leaves retry settings untouched without the exact Auto opt-in", () => {
		const settings = {
			defaultProvider: "kimchi-dev",
			defaultModel: "auto",
			retry: { provider: { maxRetries: 2 } },
		}
		expect(forceBenchmarkProviderRetriesOff(settings)).toBe(false)
		expect(settings.retry.provider.maxRetries).toBe(2)
	})

	it("stamps every opted-in Auto response and preserves raw response evidence", async () => {
		vi.stubEnv(BENCHMARK_ROUTER_ASSIGNMENT_ENV, "1")
		const { pi, ctx } = setup()
		const attempts: (Record<string, string> | Headers)[] = [
			new Headers({
				"X-Kimchi-Router-Assignment-Source": " ROUTER ",
				"X-Kimchi-Router-Bypass-Applied": "1",
			}),
			{ "x-kimchi-router-assignment-source": "random", "x-kimchi-router-bypass-applied": "0" },
			{},
		]
		for (const headers of attempts) {
			const event = request()
			await pi.emit("before_provider_headers", event, ctx)
			expect(event.headers[ROUTER_BYPASS_RANDOMIZATION_HEADER]).toBe("1")
			await pi.emit("after_provider_response", response(headers), ctx)
		}

		expect(pi.getAppendedEntries(BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE)).toEqual([
			{ version: 1, requestedModel: "auto", source: "router", bypassApplied: true, status: 200 },
			{ version: 1, requestedModel: "auto", source: "random", bypassApplied: false, status: 200 },
			{ version: 1, requestedModel: "auto", source: "unknown", bypassApplied: false, status: 200 },
		])
	})

	it("records an earlier attempt as unacknowledged when its HTTP error skips the response hook", async () => {
		vi.stubEnv(BENCHMARK_ROUTER_ASSIGNMENT_ENV, "1")
		const { pi, ctx } = setup()
		await pi.emit("before_provider_headers", request(), ctx)
		await pi.emit("before_provider_headers", request(), ctx)
		const unknown = { version: 1, requestedModel: "auto", source: "unknown", bypassApplied: false }
		expect(pi.getAppendedEntries(BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE)).toEqual([unknown])
		await pi.emit(
			"message_end",
			{ message: { role: "assistant", provider: "kimchi-dev", model: "auto", content: [] } },
			ctx,
		)
		expect(pi.getAppendedEntries(BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE)).toEqual([unknown, unknown])
	})

	it("does not change headers or add entries without the exact opt-in", async () => {
		const { pi, ctx } = setup()
		for (const value of [undefined, "0", "true", " 1"]) {
			if (value === undefined) vi.unstubAllEnvs()
			else vi.stubEnv(BENCHMARK_ROUTER_ASSIGNMENT_ENV, value)
			const event = request()
			await pi.emit("before_provider_headers", event, ctx)
			await pi.emit("after_provider_response", response({ [ROUTER_ASSIGNMENT_SOURCE_HEADER]: "router" }), ctx)
			expect(event.headers).toEqual({})
		}
		expect(pi.getAppendedEntries(BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE)).toEqual([])
	})

	it("leaves concrete models and non-Kimchi providers unchanged even when opted in", async () => {
		vi.stubEnv(BENCHMARK_ROUTER_ASSIGNMENT_ENV, "1")
		for (const model of [
			{ provider: "kimchi-dev", id: "kimi-k3" },
			{ provider: "anthropic", id: "auto" },
		]) {
			const { pi, ctx } = setup(model)
			const event = request()
			await pi.emit("before_provider_headers", event, ctx)
			await pi.emit(
				"after_provider_response",
				response({ [ROUTER_BYPASS_APPLIED_HEADER]: "1", [ROUTER_ASSIGNMENT_SOURCE_HEADER]: "router" }),
				ctx,
			)
			expect(event.headers).toEqual({})
			expect(pi.getAppendedEntries(BENCHMARK_ROUTER_ASSIGNMENT_CUSTOM_TYPE)).toEqual([])
		}
	})
})
