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
