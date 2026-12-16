import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TelemetryConfig } from "../../../config.js"
import { REMOTE_WORKSPACE_EVENTS } from "../../remote-workspace/telemetry-events.js"
import telemetryExtension, { _getTelemetryCtx } from "../index.js"
import { logEvents } from "../otlp-test-utils.js"
import { TelemetryContext } from "../session-context.js"
import {
	handleRemoteWorkspaceConnect,
	handleRemoteWorkspaceCreateEnded,
	handleRemoteWorkspaceCreateStarted,
	handleRemoteWorkspaceOpened,
} from "./remote-workspace.js"

const ID = "0b6f2c1e-6a52-4f0b-9d53-2f6f5a1c7e11"
const SECRET = "acme-secret"

function makeConfig(enabled = true): TelemetryConfig {
	return {
		enabled,
		endpoint: "http://localhost:4318/v1/logs",
		metricsEndpoint: "http://localhost:4318/v1/metrics",
		headers: {},
		apiKey: "",
	}
}

type Handler = (tm: TelemetryContext, raw: unknown) => void

describe("remote-workspace telemetry handlers", () => {
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 })
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	const sent = () => logEvents(globalThis.fetch as ReturnType<typeof vi.fn>)

	async function emitted(handler: Handler, ...payloads: unknown[]) {
		const ctx = new TelemetryContext(makeConfig())
		for (const payload of payloads) handler(ctx, payload)
		ctx.flushLogBuffer()
		await Promise.allSettled([...ctx.inFlight])
		return sent()
	}

	it.each<[string, Handler, object, Record<string, string>]>([
		[
			"remote_workspace.opened",
			handleRemoteWorkspaceOpened,
			{ success: true, workspaceCount: 0 },
			{ success: "true", workspace_count: "0" },
		],
		[
			"remote_workspace.opened",
			handleRemoteWorkspaceOpened,
			{ success: false, reason: "auth" },
			{ success: "false", reason: "auth" },
		],
		[
			"remote_workspace.create_started",
			handleRemoteWorkspaceCreateStarted,
			{ firstWorkspace: true },
			{ first_workspace: "true" },
		],
		[
			"remote_workspace.create_ended",
			handleRemoteWorkspaceCreateEnded,
			{ result: "created", lastStep: "create", failedAttempts: 1, ready: false, reason: "not_ready", workspaceId: ID },
			{
				result: "created",
				last_step: "create",
				failed_attempts: "1",
				ready: "false",
				reason: "not_ready",
				workspace_id: ID,
			},
		],
		[
			"remote_workspace.connect",
			handleRemoteWorkspaceConnect,
			{ kind: "saved_chat", afterCreate: false, success: true, workspaceId: ID },
			{ kind: "saved_chat", after_create: "false", success: "true", workspace_id: ID },
		],
	])("sends %s with its attributes", async (name, handler, payload, attrs) => {
		const events = await emitted(handler, payload)
		expect(events.map((e) => e.eventName)).toEqual([name])
		expect(events[0]?.attrs).toMatchObject(attrs)
	})

	it("leaves out attributes the payload does not have", async () => {
		const [event] = await emitted(handleRemoteWorkspaceCreateEnded, { result: "cancelled", failedAttempts: 0 })
		for (const key of ["last_step", "ready", "reason", "workspace_id"]) expect(event?.attrs).not.toHaveProperty(key)
	})

	it.each<[string, Handler, unknown[]]>([
		["opened", handleRemoteWorkspaceOpened, [undefined, null, "x", {}, { success: "yes" }]],
		["create_started", handleRemoteWorkspaceCreateStarted, [undefined, "x", {}, { firstWorkspace: 1 }]],
		[
			"create_ended",
			handleRemoteWorkspaceCreateEnded,
			[undefined, "x", {}, { result: SECRET, failedAttempts: 0 }, { result: "created", failedAttempts: -1 }],
		],
		[
			"connect",
			handleRemoteWorkspaceConnect,
			[
				undefined,
				"x",
				{},
				{ kind: SECRET, afterCreate: false, success: true },
				{ kind: "new", afterCreate: "no", success: true },
				{ kind: "new", afterCreate: false },
			],
		],
	])("drops bad %s payloads", async (_name, handler, payloads) => {
		expect(await emitted(handler, ...payloads)).toEqual([])
	})

	it.each<[string, Handler, object]>([
		["opened", handleRemoteWorkspaceOpened, { success: false, workspaceCount: SECRET }],
		["create_started", handleRemoteWorkspaceCreateStarted, { firstWorkspace: false }],
		["create_ended", handleRemoteWorkspaceCreateEnded, { result: "cancelled", failedAttempts: 0, lastStep: SECRET }],
		["connect", handleRemoteWorkspaceConnect, { kind: "new", afterCreate: false, success: false }],
	])("never sends text from a %s payload", async (_name, handler, base) => {
		const events = await emitted(handler, { ...base, reason: SECRET, workspaceId: SECRET, name: SECRET })
		expect(events).toHaveLength(1)
		expect(JSON.stringify(events)).not.toContain(SECRET)
	})

	describe("wiring", () => {
		function load(enabled: boolean) {
			const listeners = new Map<string, (raw: unknown) => void>()
			const on = vi.fn((channel: string, fn: (raw: unknown) => void) => listeners.set(channel, fn))
			telemetryExtension(makeConfig(enabled))({ on: vi.fn(), events: { on, emit: vi.fn() } } as unknown as ExtensionAPI)
			return listeners
		}

		it("sends a record for every channel", async () => {
			const listeners = load(true)
			listeners.get(REMOTE_WORKSPACE_EVENTS.OPENED)?.({ success: true, workspaceCount: 1 })
			listeners.get(REMOTE_WORKSPACE_EVENTS.CREATE_STARTED)?.({ firstWorkspace: false })
			listeners.get(REMOTE_WORKSPACE_EVENTS.CREATE_ENDED)?.({ result: "cancelled", failedAttempts: 0 })
			listeners.get(REMOTE_WORKSPACE_EVENTS.CONNECT)?.({ kind: "new", afterCreate: false, success: true })
			const ctx = _getTelemetryCtx()
			ctx?.flushLogBuffer()
			await Promise.allSettled([...(ctx?.inFlight ?? [])])
			expect(sent().map((e) => e.eventName)).toEqual([
				"remote_workspace.opened",
				"remote_workspace.create_started",
				"remote_workspace.create_ended",
				"remote_workspace.connect",
			])
		})

		it("listens to nothing when telemetry is off", () => {
			expect(load(false).size).toBe(0)
		})
	})
})
