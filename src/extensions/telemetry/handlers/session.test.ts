import { beforeEach, describe, expect, it, vi } from "vitest"
import { getMe } from "../../../api/me.js"
import type { TelemetryConfig } from "../../../config.js"
import { createContext } from "../../__mocks__/context.js"
import { createSideChatHost } from "../../__mocks__/side-chat-host.js"
import { logEvents } from "../otlp-test-utils.js"
import { _resetSharedAccumulators, TelemetryContext } from "../session-context.js"
import { emitSessionStartEvent, handleSessionShutdown, handleSessionStart } from "./session.js"

/** The fake side-chat host the mocked getSideChatHost returns; undefined = host unavailable. */
const sideChatHostRef = vi.hoisted(() => ({ host: undefined as unknown }))

vi.mock("../../side-chat/harness.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../side-chat/harness.js")>()
	return {
		...actual,
		getSideChatHost: () => sideChatHostRef.host,
	}
})

vi.mock("../../../api/me.js", () => ({
	getMe: vi.fn(),
}))

beforeEach(() => {
	vi.mocked(getMe).mockReset().mockResolvedValue({ id: "test-user", email: "test@example.com" })
	sideChatHostRef.host = undefined
	const originalFetch = globalThis.fetch
	globalThis.fetch = vi.fn().mockResolvedValue({
		ok: true,
		status: 200,
		text: vi.fn().mockResolvedValue(""),
	} as unknown as Response)
	return () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		vi.restoreAllMocks()
	}
})

function makeConfig(overrides: Partial<TelemetryConfig> = {}): TelemetryConfig {
	return {
		enabled: true,
		endpoint: "https://test.example.com/logs",
		metricsEndpoint: "https://test.example.com/metrics",
		headers: { Authorization: "Bearer test" },
		apiKey: "",
		...overrides,
	}
}

describe("handleSessionStart", () => {
	it("resets context and starts flush timer without emitting session.start", async () => {
		const piCtx = createContext({ model: { id: "claude-opus-4-6" } })
		const ctx = new TelemetryContext(makeConfig())
		expect(ctx.flushTimer).toBeUndefined()

		handleSessionStart(ctx, piCtx)

		expect(ctx.flushTimer).toBeDefined()
		expect(ctx.currentModel).toBe("claude-opus-4-6")

		ctx.flushLogBuffer()
		await Promise.allSettled([...ctx.inFlight])
		ctx.stopFlushTimer()

		// session.start should NOT be emitted by handleSessionStart
		expect(globalThis.fetch).not.toHaveBeenCalled()
	})
})

describe("handleSessionShutdown", () => {
	it("emits kimchi.session.end with duration_ms and ended_by attributes", async () => {
		const piCtx = createContext()
		const ctx = new TelemetryContext(makeConfig())
		await handleSessionShutdown(ctx, piCtx, { reason: "user_exit" })

		expect(globalThis.fetch).toHaveBeenCalled()
		const [, options] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]
		const body = JSON.parse(options.body)
		const logRecord = body.resourceLogs[0].scopeLogs[0].logRecords[0]
		expect(logRecord.eventName).toBe("session.end")

		const attrs = Object.fromEntries(
			logRecord.attributes.map((a: { key: string; value: { stringValue: string } }) => [a.key, a.value.stringValue]),
		)
		expect(attrs.ended_by).toBe("user_exit")
		expect(attrs.model).toBe("unknown")
		expect(attrs.source).toBe("cli")
		expect(attrs.session_type).toBe("coding")
		expect(attrs.ferment_id).toBeUndefined()
		expect(Number(attrs.duration_ms)).toBeGreaterThanOrEqual(0)
	})
})

describe("emitSessionStartEvent", () => {
	it("emits session.start with correct model attribute", async () => {
		const piCtx = createContext({ model: { id: "claude-opus-4-6" } })
		const ctx = new TelemetryContext(makeConfig())
		emitSessionStartEvent(ctx, piCtx)

		ctx.flushLogBuffer()
		await Promise.allSettled([...ctx.inFlight])
		ctx.stopFlushTimer()

		expect(globalThis.fetch).toHaveBeenCalled()
		const [, options] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]
		const body = JSON.parse(options.body)
		const logRecord = body.resourceLogs[0].scopeLogs[0].logRecords[0]
		expect(logRecord.eventName).toBe("session.start")
		const attrs = Object.fromEntries(
			logRecord.attributes.map((a: { key: string; value: { stringValue: string } }) => [a.key, a.value.stringValue]),
		)
		expect(attrs.model).toBe("claude-opus-4-6")
		expect(attrs.source).toBe("cli")
		expect(attrs.ferment_id).toBeUndefined()
	})
})

describe("session.start tui_startup_mode", () => {
	let ctx: TelemetryContext

	/** Flush and return the attributes of the single session.start record sent so far. */
	async function flushSessionStartAttrs(): Promise<Record<string, string>> {
		ctx.flushLogBuffer()
		await Promise.allSettled([...ctx.inFlight])
		ctx.stopFlushTimer()
		const starts = logEvents(vi.mocked(globalThis.fetch)).filter((e) => e.eventName === "session.start")
		expect(starts).toHaveLength(1)
		return starts[0].attrs
	}

	/** Install a fake live host whose renderer reports the given mode. */
	function liveHost(fullscreen: boolean) {
		const { host } = createSideChatHost()
		vi.mocked(host.isFullscreen).mockReturnValue(fullscreen)
		sideChatHostRef.host = host
		return host
	}

	beforeEach(() => {
		ctx = new TelemetryContext(makeConfig())
	})

	it.each([
		{ fullscreen: true, expected: "fullscreen" },
		{ fullscreen: false, expected: "regular" },
	])("captures and emits $expected for an interactive TUI", async ({ fullscreen, expected }) => {
		const host = liveHost(fullscreen)
		const piCtx = createContext()
		handleSessionStart(ctx, piCtx)
		emitSessionStartEvent(ctx, piCtx)

		expect(vi.mocked(host.isFullscreen)).toHaveBeenCalled()
		expect((await flushSessionStartAttrs()).tui_startup_mode).toBe(expected)
	})

	it.each([
		"rpc",
		"json",
		"print",
	] as const)("omits the attribute for the non-TUI %s run mode even when a fullscreen host exists", async (mode) => {
		liveHost(true)
		const piCtx = createContext({ mode })
		handleSessionStart(ctx, piCtx)
		emitSessionStartEvent(ctx, piCtx)

		expect((await flushSessionStartAttrs()).tui_startup_mode).toBeUndefined()
	})

	it("omits the attribute when the TUI host/renderer is unavailable", async () => {
		const piCtx = createContext()
		handleSessionStart(ctx, piCtx)
		emitSessionStartEvent(ctx, piCtx)

		expect((await flushSessionStartAttrs()).tui_startup_mode).toBeUndefined()
	})

	it("samples the renderer at session_start, not when session.start is emitted", async () => {
		const piCtx = createContext()
		handleSessionStart(ctx, piCtx)
		// The host only becomes available after session_start: the snapshot must
		// stay empty rather than being sampled at emit time.
		liveHost(true)
		emitSessionStartEvent(ctx, piCtx)

		expect((await flushSessionStartAttrs()).tui_startup_mode).toBeUndefined()
	})

	it("keeps the captured startup value when the renderer switches later", async () => {
		const host = liveHost(true)
		const piCtx = createContext()
		handleSessionStart(ctx, piCtx)
		// The user switches to the regular renderer after startup.
		vi.mocked(host.isFullscreen).mockReturnValue(false)
		emitSessionStartEvent(ctx, piCtx)

		expect((await flushSessionStartAttrs()).tui_startup_mode).toBe("fullscreen")
	})

	it("resets and recaptures per session — no leak into a later session", async () => {
		const host = liveHost(true)
		const piCtx = createContext()
		handleSessionStart(ctx, piCtx)
		emitSessionStartEvent(ctx, piCtx)
		expect((await flushSessionStartAttrs()).tui_startup_mode).toBe("fullscreen")

		vi.mocked(globalThis.fetch).mockClear()
		// Same instance, later harness session — now a non-TUI run.
		const nextCtx = createContext({ mode: "print" })
		handleSessionStart(ctx, nextCtx)
		emitSessionStartEvent(ctx, nextCtx)
		expect((await flushSessionStartAttrs()).tui_startup_mode).toBeUndefined()

		vi.mocked(globalThis.fetch).mockClear()
		// And a fresh TUI session recaptures the now-current renderer.
		vi.mocked(host.isFullscreen).mockReturnValue(false)
		handleSessionStart(ctx, piCtx)
		emitSessionStartEvent(ctx, piCtx)
		expect((await flushSessionStartAttrs()).tui_startup_mode).toBe("regular")
	})
})
