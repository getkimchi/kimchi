// ACP integration: memory + resource control ext-methods.
//
// `_kimchi.dev/set_memory_enabled` flips the session-scoped memory runtime
// toggle — observable on the wire as the presence/absence of the memory
// enabled-notice in the model-facing system prompt of the chat requests the
// built binary sends. The store/resource methods (status, search,
// set_resource_enabled round-trip, the reset confirm gate) run against the
// fixture's isolated home.

import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type AcpFixture, PROMPT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const LIST_RESOURCES = "_kimchi.dev/list_resources"
const SET_RESOURCE_ENABLED = "_kimchi.dev/set_resource_enabled"
const MEMORY_STATUS = "_kimchi.dev/memory_status"
const SET_MEMORY_ENABLED = "_kimchi.dev/set_memory_enabled"
const MEMORY_SEARCH = "_kimchi.dev/memory_search"
const REMOVED_MEMORY_LIST = "_kimchi.dev/memory_list"
const MEMORY_RESET = "_kimchi.dev/memory_reset"

/** The stable marker from the memory enabled-notice (inject.ts). */
const NOTICE_MARKER = "Persistent memory is enabled"

describe("ACP integration — memory control ext-methods", () => {
	let fixture: AcpFixture
	const realEnableEnv = process.env.KIMCHI_ENABLE_RESOURCES
	const realCaptureEnv = process.env.KIMCHI_MEMORY_CAPTURE
	const realProcessEnv = process.env.KIMCHI_MEMORY

	beforeEach(() => {
		delete process.env.KIMCHI_MEMORY
		// Transient resource enablement (the documented KIMCHI_ENABLE_RESOURCES
		// layer) so the memory extension loads in the spawned binary; capture
		// stays off so no detached workers are spawned at session shutdown.
		process.env.KIMCHI_ENABLE_RESOURCES = "extensions.memory"
		process.env.KIMCHI_MEMORY_CAPTURE = "off"
	})

	afterEach(async () => {
		if (realEnableEnv === undefined) delete process.env.KIMCHI_ENABLE_RESOURCES
		else process.env.KIMCHI_ENABLE_RESOURCES = realEnableEnv
		if (realCaptureEnv === undefined) delete process.env.KIMCHI_MEMORY_CAPTURE
		else process.env.KIMCHI_MEMORY_CAPTURE = realCaptureEnv
		if (realProcessEnv === undefined) delete process.env.KIMCHI_MEMORY
		else process.env.KIMCHI_MEMORY = realProcessEnv
		await fixture.stop()
	})

	it(
		"set_memory_enabled flips the session's memory on and off from the next turn",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "memory-control-toggle",
				responses: Array.from({ length: 5 }, () => ({ stream: ["ok"] })),
			})
			const sessionId = await newSession(fixture, fixture.workDir)

			/** System prompt of one recorded chat request. */
			const systemPromptOf = (body: unknown): string => {
				const messages = (body as { messages?: Array<{ role: string; content: unknown }> }).messages ?? []
				return messages
					.filter((m) => m.role === "system")
					.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
					.join("\n")
			}

			/**
			 * System prompt of the most recent MAIN chat request. The session-name
			 * extension fires its own title-generation chat call after each turn —
			 * excluded by its distinctive system prompt.
			 */
			const lastSystemPrompt = (): string => {
				const chats = fixture.fake.requests
					.filter((r) => r.url.includes("chat/completions"))
					.filter((r) => !systemPromptOf(r.body).includes("Name the user's actual task"))
				expect(chats.length, "expected at least one recorded main chat request").toBeGreaterThan(0)
				return systemPromptOf(chats[chats.length - 1]?.body)
			}

			// Memory on (feature enabled, no session override): the constant
			// enabled-notice rides along on every start.
			expect(await prompt(fixture, sessionId, "first hello")).toMatchObject({ stopReason: "end_turn" })
			expect(lastSystemPrompt()).toContain(NOTICE_MARKER)

			// Off for this session only — takes effect from the next agent start.
			const off = await fixture.conn.request(SET_MEMORY_ENABLED, { sessionId, enabled: false })
			expect(off).toEqual({ sessionId, enabled: false })
			expect(await prompt(fixture, sessionId, "second hello")).toMatchObject({ stopReason: "end_turn" })
			expect(lastSystemPrompt()).not.toContain(NOTICE_MARKER)

			// Back on: the flip reset the digest state, the notice returns.
			const on = await fixture.conn.request(SET_MEMORY_ENABLED, { sessionId, enabled: true })
			expect(on).toEqual({ sessionId, enabled: true })
			expect(await prompt(fixture, sessionId, "third hello")).toMatchObject({ stopReason: "end_turn" })
			expect(lastSystemPrompt()).toContain(NOTICE_MARKER)
		},
		PROMPT_TIMEOUT_MS * 3,
	)

	it(
		"an internal ACP subprocess cannot activate memory through a resource or session enable",
		async () => {
			process.env.KIMCHI_MEMORY = "off"
			fixture = await startAcpFixture({ artifactName: "memory-process-opt-out", responses: [{ stream: ["ok"] }] })
			const sessionId = await newSession(fixture, fixture.workDir)
			const status = (await fixture.conn.request(MEMORY_STATUS, { sessionId })) as {
				featureEnabled: boolean
				sessionActive: boolean
			}
			expect(status).toMatchObject({ featureEnabled: true, sessionActive: false })
			await expect(fixture.conn.request(SET_MEMORY_ENABLED, { sessionId, enabled: true })).rejects.toMatchObject({
				code: -32602,
			})
			await expect(prompt(fixture, sessionId, "memory must remain off")).resolves.toMatchObject({
				stopReason: "end_turn",
			})
			for (const request of fixture.fake.requests.filter((entry) => entry.url.includes("chat/completions"))) {
				expect(JSON.stringify(request.body)).not.toContain(NOTICE_MARKER)
			}
		},
		PROMPT_TIMEOUT_MS * 2,
	)

	it("list_resources reports graduated Memory with its FORCE_ON lock", async () => {
		fixture = await startAcpFixture({
			artifactName: "memory-resource-force-on",
			responses: [],
			seedHome(homeDir) {
				const fingerprint = createHash("sha256").update("fake").digest("hex")
				writeFileSync(
					join(homeDir, ".config", "kimchi", "org-policy.json"),
					`${JSON.stringify({
						keyFingerprint: fingerprint,
						orgId: "org-e2e",
						fetchedAt: Date.now(),
						policy: { resources: { "extensions.memory": "FORCE_ON" } },
					})}\n`,
				)
			},
		})
		const sessionId = await newSession(fixture, fixture.workDir)

		const listed = (await fixture.conn.request(LIST_RESOURCES, {})) as {
			resources: Array<{
				id: string
				enabled: boolean
				locked: boolean
				orgPolicy: string
				experimental: boolean
				defaultEnabled: boolean
				restartRequired: boolean
			}>
		}
		expect(listed.resources.find((resource) => resource.id === "extensions.memory")).toMatchObject({
			enabled: true,
			locked: true,
			orgPolicy: "FORCE_ON",
			experimental: false,
			defaultEnabled: false,
			restartRequired: true,
		})
		await expect(
			fixture.conn.request(SET_RESOURCE_ENABLED, { resourceId: "extensions.memory", enabled: false }),
		).rejects.toMatchObject({ code: -32600 })
		expect(await fixture.conn.request(MEMORY_STATUS, { sessionId })).toMatchObject({
			featureEnabled: true,
			sessionActive: true,
		})
	})

	it(
		"resource overrides round-trip and the memory store methods behave",
		async () => {
			fixture = await startAcpFixture({ artifactName: "memory-control-methods", responses: [] })
			const sessionId = await newSession(fixture, fixture.workDir)

			// list_resources: the env-enabled memory resource shows enabled.
			const listed = (await fixture.conn.request(LIST_RESOURCES, {})) as {
				resources: Array<{ id: string; enabled: boolean; overridden: boolean; restartRequired: boolean }>
			}
			const memory = listed.resources.find((r) => r.id === "extensions.memory")
			expect(memory).toMatchObject({ enabled: true, overridden: false, restartRequired: true })

			// set_resource_enabled: persistent override reflected by list.
			const off = await fixture.conn.request(SET_RESOURCE_ENABLED, {
				resourceId: "extensions.memory",
				enabled: false,
			})
			expect(off).toEqual({ id: "extensions.memory", enabled: false, restartRequired: true })
			const afterOff = (await fixture.conn.request(LIST_RESOURCES, {})) as {
				resources: Array<{ id: string; enabled: boolean; overridden: boolean }>
			}
			expect(afterOff.resources.find((r) => r.id === "extensions.memory")).toMatchObject({
				enabled: false,
				overridden: true,
			})
			await fixture.conn.request(SET_RESOURCE_ENABLED, { resourceId: "extensions.memory", enabled: true })

			// memory_status: both control layers, empty stores under the
			// isolated home.
			const status = (await fixture.conn.request(MEMORY_STATUS, { sessionId })) as {
				featureEnabled: boolean
				sessionOverride: boolean | null
				sessionActive: boolean
				stores: unknown[]
			}
			expect(status).toMatchObject({ featureEnabled: true, sessionOverride: null, sessionActive: true })
			expect(status.stores).toEqual([])

			// The removed list method is neither advertised nor callable.
			expect(fixture.initializeResponse.agentCapabilities?._meta?.["kimchi.dev"]).not.toHaveProperty("memory_list")
			await expect(fixture.conn.request(REMOVED_MEMORY_LIST, { limit: "all" })).rejects.toMatchObject({
				code: -32601,
			})
			// Targeted search remains available over the empty stores.
			const search = (await fixture.conn.request(MEMORY_SEARCH, { query: "dog" })) as { results: unknown[] }
			expect(search.results).toEqual([])

			// memory_reset without the explicit confirm is rejected.
			await expect(fixture.conn.request(MEMORY_RESET, { scope: "personal" })).rejects.toMatchObject({
				code: -32602,
			})

			// Session-scoped ops reject an unknown session.
			await expect(
				fixture.conn.request(SET_MEMORY_ENABLED, { sessionId: "no-such-session", enabled: true }),
			).rejects.toMatchObject({ code: -32602 })
		},
		STARTUP_TIMEOUT_MS + 20_000,
	)
})
