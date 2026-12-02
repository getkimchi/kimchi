// ACP integration: Ferment loads only for a client that opts in with
// `_meta["kimchi.dev"].ferment`. Legacy Ferment (V1) never loads over ACP.
//
// A client that opts into nothing sees no /ferment in the palette, gets no
// Ferment tools, and a typed /ferment goes to the model as an ordinary prompt,
// the same as other opt-in commands such as /pr-watch.

import { appendFileSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, describe, expect, it } from "vitest"
import {
	FERMENT_V2_CUSTOM_ENTRY_TYPE,
	UPDATE_FERMENT_V2_TOOL_NAME,
} from "../../../src/extensions/ferment-v2/constants.js"
import { putFermentV2Entry } from "../../../src/extensions/ferment-v2/reducer.js"
import { chatRequests } from "../tui/support/wire-requests.js"
import { type AcpFixture, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { commandNames, newSession, prompt, waitFor } from "./support/scenarios.js"

// The fixture adds backgroundRuns: true unless the meta sets it.
const FERMENT_META = { "kimchi.dev": { ferment: true } } as const
const RUN_START_METHOD = "_kimchi.dev/background_run_start"
const RUN_END_METHOD = "_kimchi.dev/background_run_end"
const RESUME_STEER = "resumed a persistent objective"
const RESUME_REPLY = "Resumed the seeded objective."
/** Quiet window that proves no resume turn starts (same as run-boundary.test.ts). */
const QUIET_MS = 2_000

function paletteOf(fixture: AcpFixture, sessionId: string): Promise<string[]> {
	return waitFor(
		() => commandNames(fixture, sessionId),
		(found) => found.includes("bug"),
	)
}

function sessionLogFile(homeDir: string, sessionId: string): string {
	const sessionsRoot = join(homeDir, ".config", "kimchi", "harness", "sessions")
	for (const dir of readdirSync(sessionsRoot)) {
		for (const file of readdirSync(join(sessionsRoot, dir))) {
			if (file.endsWith(`_${sessionId}.jsonl`)) return join(sessionsRoot, dir, file)
		}
	}
	throw new Error(`no session log for ${sessionId} under ${sessionsRoot}`)
}

/**
 * Persist a session in a first CLI process, then append an active Ferment
 * objective to its log, as if the process died mid-run. A second process that
 * loads it sees what a client sees after a restart.
 *
 * Load restores the active tools saved in the transcript. With
 * `fermentInFirstProcess: false` they do not include the Ferment tools, and
 * the second process must turn them back on before the resume can start.
 */
async function seedActiveFermentSession({
	fermentInFirstProcess,
}: {
	fermentInFirstProcess: boolean
}): Promise<{ homeDir: string; workDir: string; sessionId: string }> {
	const first = await startAcpFixture({
		artifactName: `acp-ferment-opt-in-seed-${fermentInFirstProcess ? "with" : "without"}-ferment`,
		responses: [{ stream: ["Seed reply."] }],
		...(fermentInFirstProcess ? { clientMeta: FERMENT_META } : {}),
		pretrustWorkDir: true,
		keepDirsOnStop: true,
	})
	let sessionId: string
	try {
		sessionId = await newSession(first, first.workDir)
		expect((await prompt(first, sessionId, "hello")).stopReason).toBe("end_turn")
	} finally {
		await first.stop()
	}

	const logFile = sessionLogFile(first.homeDir, sessionId)
	const lines = readFileSync(logFile, "utf-8").trim().split("\n")
	const leaf = JSON.parse(lines[lines.length - 1] ?? "{}") as { id?: string }
	const now = new Date().toISOString()
	const entry = {
		type: "custom",
		customType: FERMENT_V2_CUSTOM_ENTRY_TYPE,
		data: putFermentV2Entry({
			schemaVersion: 1,
			id: "ferment-seeded",
			revision: 1,
			objective: "Finish the seeded objective",
			status: "active",
			tokensUsed: 0,
			timeUsedMs: 0,
			createdAt: now,
			updatedAt: now,
		}),
		id: "fermseed",
		// The branch is the parent chain from the last entry, so link to the leaf.
		parentId: leaf.id,
		timestamp: now,
	}
	appendFileSync(logFile, `${JSON.stringify(entry)}\n`)
	return { homeDir: first.homeDir, workDir: first.workDir, sessionId }
}

describe("ACP integration — Ferment opt-in", () => {
	let fixture: AcpFixture | undefined
	let previousEnableResources: string | undefined

	afterEach(async () => {
		await fixture?.stop()
		fixture = undefined
		if (previousEnableResources === undefined) Reflect.deleteProperty(process.env, "KIMCHI_ENABLE_RESOURCES")
		else process.env.KIMCHI_ENABLE_RESOURCES = previousEnableResources
		previousEnableResources = undefined
	})

	it("advertises the ferment capability so clients can detect the gate", async () => {
		fixture = await startAcpFixture({ artifactName: "acp-ferment-opt-in-advertised", responses: [] })
		expect(fixture.initializeResponse.agentCapabilities?._meta?.["kimchi.dev"]).toMatchObject({ ferment: true })
	})

	it("without the opt-in: no /ferment, no Ferment tools, and /ferment reaches the model as text", async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-ferment-opt-in-off",
			responses: [{ stream: ["Plain reply."] }],
		})
		const active = fixture
		const sessionId = await newSession(active, active.workDir)

		expect(await paletteOf(active, sessionId)).not.toContain("ferment")

		const result = await prompt(active, sessionId, "/ferment refactor auth")
		expect(result.stopReason).toBe("end_turn")
		expect(result.chunks).toContain("Plain reply.")

		const requests = chatRequests(active)
		expect(requests).toHaveLength(1)
		const body = JSON.stringify(requests[0]?.body)
		expect(body).toContain("/ferment refactor auth")
		expect(body).not.toContain(UPDATE_FERMENT_V2_TOOL_NAME)
	})

	it("with ferment but without backgroundRuns: no /ferment and no Ferment tools", async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-ferment-opt-in-no-background-runs",
			responses: [{ stream: ["Plain reply."] }],
			clientMeta: { "kimchi.dev": { ferment: true, backgroundRuns: false } },
		})
		const active = fixture
		const sessionId = await newSession(active, active.workDir)

		expect(await paletteOf(active, sessionId)).not.toContain("ferment")

		const result = await prompt(active, sessionId, "/ferment refactor auth")
		expect(result.stopReason).toBe("end_turn")
		expect(result.chunks).toContain("Plain reply.")

		const requests = chatRequests(active)
		expect(requests).toHaveLength(1)
		const body = JSON.stringify(requests[0]?.body)
		expect(body).toContain("/ferment refactor auth")
		expect(body).not.toContain(UPDATE_FERMENT_V2_TOOL_NAME)
	})

	it("with the opt-in: /ferment is listed once and its tools reach the model", async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-ferment-opt-in-on",
			responses: [{ stream: ["Acknowledged."] }],
			clientMeta: FERMENT_META,
		})
		const active = fixture
		const sessionId = await newSession(active, active.workDir)

		const names = await paletteOf(active, sessionId)
		expect(names.filter((name) => name === "ferment")).toHaveLength(1)

		await prompt(active, sessionId, "Hello.")
		expect(JSON.stringify(chatRequests(active)[0]?.body)).toContain(UPDATE_FERMENT_V2_TOOL_NAME)
	})

	it("updates the palette when extensions.ferment is turned off and on over ACP", async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-ferment-opt-in-toggle",
			responses: [],
			clientMeta: FERMENT_META,
		})
		const active = fixture
		const sessionId = await newSession(active, active.workDir)

		// Confirm /ferment is in the palette before toggling.
		expect(await paletteOf(active, sessionId)).toContain("ferment")

		// Turn ferment off; the palette must drop /ferment.
		await active.conn.request("_kimchi.dev/set_resource_enabled", {
			resourceId: "extensions.ferment",
			enabled: false,
		})
		await waitFor(
			() => commandNames(active, sessionId),
			(names) => !names.includes("ferment"),
		)

		// Turn ferment back on; the palette must include /ferment again.
		await active.conn.request("_kimchi.dev/set_resource_enabled", {
			resourceId: "extensions.ferment",
			enabled: true,
		})
		await waitFor(
			() => commandNames(active, sessionId),
			(names) => names.includes("ferment"),
		)
		// The fixture's isolated home dir contains the override; it is cleaned
		// up when the fixture stops in afterEach.
	})

	// Legacy Ferment is not supported over ACP: no palette entry and no stub,
	// even with legacy on at startup and the Ferment opt-in set.
	it("never loads legacy Ferment, even with legacy on and the opt-in set", async () => {
		previousEnableResources = process.env.KIMCHI_ENABLE_RESOURCES
		process.env.KIMCHI_ENABLE_RESOURCES = "extensions.ferment-legacy"
		fixture = await startAcpFixture({
			artifactName: "acp-ferment-opt-in-legacy",
			responses: [{ stream: ["Plain reply."] }],
			clientMeta: FERMENT_META,
		})
		const active = fixture
		const sessionId = await newSession(active, active.workDir)

		expect(await paletteOf(active, sessionId)).not.toContain("ferment-legacy")

		const result = await prompt(active, sessionId, "/ferment-legacy list")
		expect(result.stopReason).toBe("end_turn")
		expect(result.chunks).toContain("Plain reply.")
		expect(chatRequests(active)).toHaveLength(1)
		// No "needs the legacy Ferment" hint: the stub is not loaded either.
		const notifies = active.client.extNotifications.map((n) => JSON.stringify(n.params))
		expect(notifies.some((params) => params.includes("legacy Ferment"))).toBe(false)
	})

	describe("session/load of a session with an active objective", () => {
		let seeded: { homeDir: string; workDir: string; sessionId: string } | undefined

		// Inner hooks run before the outer one, so stop the process before
		// deleting the dirs it still uses.
		afterEach(async () => {
			await fixture?.stop()
			fixture = undefined
			if (!seeded) return
			rmSync(seeded.homeDir, { recursive: true, force: true })
			rmSync(seeded.workDir, { recursive: true, force: true })
			seeded = undefined
		})

		it.each([
			{ fermentInFirstProcess: true, saved: "saved with the Ferment tools active" },
			{ fermentInFirstProcess: false, saved: "saved without the Ferment tools" },
		])(
			"with ferment and backgroundRuns ($saved): the resume turn runs inside background_run_start and background_run_end",
			async ({ fermentInFirstProcess }) => {
				seeded = await seedActiveFermentSession({ fermentInFirstProcess })
				const { homeDir, workDir, sessionId } = seeded
				fixture = await startAcpFixture({
					artifactName: `acp-ferment-opt-in-load-resume-${fermentInFirstProcess ? "tools-saved" : "tools-not-saved"}`,
					// Match the resume steer so no other model call can take the reply.
					responses: [
						{
							match: (request) => JSON.stringify(request.body).includes(RESUME_STEER),
							stream: [RESUME_REPLY],
						},
					],
					clientMeta: { "kimchi.dev": { ferment: true, backgroundRuns: true } },
					homeDirOverride: homeDir,
					workDirOverride: workDir,
					pretrustWorkDir: true,
				})
				const active = fixture
				await active.conn.request("session/load", { sessionId, cwd: workDir, mcpServers: [] })

				await waitFor(
					() => active.client.extNotifications,
					(notifications) => notifications.some((n) => n.method === RUN_END_METHOD),
					45_000,
				)

				const starts = active.client.extNotifications.filter((n) => n.method === RUN_START_METHOD)
				const ends = active.client.extNotifications.filter((n) => n.method === RUN_END_METHOD)
				expect(starts[0]?.params).toMatchObject({ sessionId, state: "running" })
				expect(ends[0]?.params).toMatchObject({ sessionId, state: "idle", stopReason: "end_turn" })

				const resumeRequest = chatRequests(active).find((request) =>
					JSON.stringify(request.body).includes(RESUME_STEER),
				)
				expect(resumeRequest).toBeDefined()

				// Replay also streams the seed reply, so locate each text chunk on the
				// wire. The k-th session update label in the arrival order is
				// sessionUpdates[k].
				const order = active.client.wireArrivalOrder
				const startIdx = order.indexOf(`ext-notification:${RUN_START_METHOD}`)
				const endIdx = order.indexOf(`ext-notification:${RUN_END_METHOD}`)
				expect(startIdx).toBeGreaterThanOrEqual(0)
				expect(endIdx).toBeGreaterThan(startIdx)
				const textAt: Array<{ index: number; text: string }> = []
				let updateIndex = 0
				order.forEach((label, index) => {
					if (!label.startsWith("session-update:")) return
					const update = active.client.sessionUpdates[updateIndex++]?.update
					if (update?.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
						textAt.push({ index, text: update.content.text })
					}
				})
				const textBetween = (from: number, to: number) =>
					textAt
						.filter(({ index }) => index > from && index < to)
						.map(({ text }) => text)
						.join("")
				expect(textBetween(-1, startIdx)).not.toContain(RESUME_REPLY)
				expect(textBetween(startIdx, endIdx)).toContain(RESUME_REPLY)
			},
			STARTUP_TIMEOUT_MS * 2 + 60_000,
		)

		it(
			"with ferment but without backgroundRuns: no resume turn and no /ferment",
			async () => {
				seeded = await seedActiveFermentSession({ fermentInFirstProcess: true })
				const { homeDir, workDir, sessionId } = seeded
				fixture = await startAcpFixture({
					artifactName: "acp-ferment-opt-in-load-no-background-runs",
					responses: [{ stream: [RESUME_REPLY] }],
					clientMeta: { "kimchi.dev": { ferment: true, backgroundRuns: false } },
					homeDirOverride: homeDir,
					workDirOverride: workDir,
					pretrustWorkDir: true,
				})
				const active = fixture
				await active.conn.request("session/load", { sessionId, cwd: workDir, mcpServers: [] })

				expect(await paletteOf(active, sessionId)).not.toContain("ferment")
				// The resume kick fires on a zero-delay timer once the load
				// response is ready, so this window is long enough for it to
				// reach the model.
				await delay(QUIET_MS)

				expect(chatRequests(active)).toHaveLength(0)
				const methods = active.client.extNotifications.map((n) => n.method)
				expect(methods).not.toContain(RUN_START_METHOD)
				expect(methods).not.toContain(RUN_END_METHOD)
				const agentText = active.client.agentTextBySession().get(sessionId) ?? ""
				expect(agentText).not.toContain(RESUME_REPLY)
			},
			STARTUP_TIMEOUT_MS * 2 + 60_000,
		)
	})
})
