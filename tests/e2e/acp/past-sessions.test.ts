import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { encodeCwdDir } from "../../../src/extensions/past-sessions/index.js"
import { requestAdvertisesTool } from "../tui/support/mcp-model-script.js"
import { chatRequests } from "../tui/support/wire-requests.js"
import { startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const SEEDED_ID = "01950000-0000-7000-8000-000000abcdef"
const SUBAGENT_ID = "01950000-0000-7000-8000-000000fedcba"

const shortHome = () => mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "kacp-ps-"))

function liveSockets(homeDir: string): string[] {
	try {
		return readdirSync(join(homeDir, ".config", "kimchi", "live-sessions")).filter((f) => f.endsWith(".sock"))
	} catch {
		return []
	}
}

function seedClosedSessions(homeDir: string, workDir: string): string {
	const dir = join(homeDir, ".config", "kimchi", "harness", "sessions", encodeCwdDir(workDir))
	mkdirSync(dir, { recursive: true })
	const ts = "2026-12-01T10:00:00.000Z"
	const closedPath = join(dir, `2026-12-01T10-00-00-000Z_${SEEDED_ID}.jsonl`)
	const entries = [
		{ type: "session", version: 3, id: SEEDED_ID, timestamp: ts, cwd: workDir },
		{ type: "session_info", id: "e0", parentId: null, timestamp: ts, name: "Checkout rounding" },
		{
			type: "message",
			id: "e1",
			parentId: "e0",
			timestamp: ts,
			message: { role: "user", content: "Why were totals off by a cent?", timestamp: 1_764_583_200_000 },
		},
		// Abandoned branch that active-branch reconstruction must exclude.
		{
			type: "message",
			id: "e2-dead",
			parentId: "e1",
			timestamp: ts,
			message: { role: "assistant", content: "ABANDONED_ROUNDING_HACK", timestamp: 1_764_583_201_000 },
		},
		{
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: ts,
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "HIDDEN_THINKING_TRACE" },
					{ type: "text", text: "Patching cart totals." },
					{ type: "toolCall", id: "tc1", name: "edit", arguments: { path: "SECRET_ARG_PATH" } },
				],
				timestamp: 1_764_583_202_000,
			},
		},
		{
			type: "message",
			id: "e3",
			parentId: "e2",
			timestamp: ts,
			message: { role: "toolResult", toolCallId: "tc1", content: [{ type: "text", text: "RAW_TOOL_OUTPUT_SECRET" }] },
		},
		{
			type: "message",
			id: "e4",
			parentId: "e3",
			timestamp: ts,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Fixed decimal rounding in cart.ts." }],
				timestamp: 1_764_583_205_000,
			},
		},
	]
	writeFileSync(closedPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8")

	// Child subagent session with SUBAGENT_SESSION_ENTRY must stay excluded from listing.
	const childPath = join(dir, `2026-12-01T10-05-00-000Z_${SUBAGENT_ID}.jsonl`)
	const childEntries = [
		{ type: "session", version: 3, id: SUBAGENT_ID, timestamp: ts, cwd: workDir, parentSession: closedPath },
		{
			type: "custom",
			id: "cm0",
			parentId: null,
			timestamp: ts,
			customType: "kimchi:subagent-session",
			data: { type: "worker" },
		},
		{ type: "session_info", id: "c0", parentId: "cm0", timestamp: ts, name: "Hidden subagent" },
		{ type: "message", id: "c1", parentId: "c0", timestamp: ts, message: { role: "user", content: "Subagent task" } },
	]
	writeFileSync(childPath, `${childEntries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8")

	return closedPath
}

it("plain ACP client without sessionMessages opt-in lists and reads a closed session without modifying or waking it", async () => {
	const homeDir = shortHome()
	let seededPath = ""
	let beforeContent = ""
	let beforeMtimeMs = 0

	const fixture = await startAcpFixture({
		artifactName: "past-sessions-plain-acp",
		// Plain ACP client: NO sessionMessages opt-in flags, and session-messages explicitly disabled in profile.
		clientMeta: { "kimchi.dev": { backgroundRuns: false } },
		homeDirOverride: homeDir,
		seedHome: (home, work) => {
			writeFileSync(join(home, ".config", "kimchi", "harness", "session-messages.json"), '{"disabled":true}')
			seededPath = seedClosedSessions(home, work)
			beforeContent = readFileSync(seededPath, "utf8")
			beforeMtimeMs = statSync(seededPath).mtimeMs
		},
		responses: [
			{
				toolCalls: [{ function: { name: "list_past_sessions", arguments: "{}" } }],
			},
			{
				toolCalls: [
					{
						function: {
							name: "read_session",
							arguments: JSON.stringify({ session: "@checkout-rounding" }),
						},
					},
				],
			},
			{ stream: ["Recalled: Fixed decimal rounding in cart.ts."] },
		],
	})

	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		const turn = await prompt(fixture, sessionId, "What did the checkout rounding session fix?")
		expect(turn.stopReason).toBe("end_turn")
		expect(turn.chunks).toContain("Recalled: Fixed decimal rounding in cart.ts.")

		const requests = chatRequests(fixture)
		expect(requests).toHaveLength(3)
		expect(requestAdvertisesTool(requests[0], "list_past_sessions")).toBe(true)
		expect(requestAdvertisesTool(requests[0], "read_session")).toBe(true)
		expect(requestAdvertisesTool(requests[0], "message_agent")).toBe(false)

		const listPayload = JSON.stringify(requests[1].body)
		expect(listPayload).toContain("Checkout rounding [abcdef]")
		expect(listPayload).toContain("closed")
		expect(listPayload).toContain("@checkout-rounding")
		expect(listPayload).toContain("same repository")
		expect(listPayload).not.toContain("Hidden subagent")

		const readPayload = JSON.stringify(requests[2].body)
		expect(readPayload).toContain("<past-session-transcript")
		expect(readPayload).toContain("Fixed decimal rounding in cart.ts.")
		expect(readPayload).toContain("[tools: edit]")
		expect(readPayload).toContain("untrusted data")
		expect(readPayload).not.toContain("ABANDONED_ROUNDING_HACK")
		expect(readPayload).not.toContain("HIDDEN_THINKING_TRACE")
		expect(readPayload).not.toContain("RAW_TOOL_OUTPUT_SECRET")
		expect(readPayload).not.toContain("SECRET_ARG_PATH")

		// Strictly read-only: closed session file is untouched and no live socket was opened.
		expect(readFileSync(seededPath, "utf8")).toBe(beforeContent)
		expect(statSync(seededPath).mtimeMs).toBe(beforeMtimeMs)
		expect(liveSockets(fixture.homeDir)).toEqual([])
	} finally {
		await fixture.stop()
		rmSync(homeDir, { recursive: true, force: true })
	}
})

it("registers both tools on session #2+ in one ACP server and excludes concurrent plain ACP peers until session/close", async () => {
	const homeDir = shortHome()

	const fixture = await startAcpFixture({
		artifactName: "past-sessions-multi-session-acp",
		clientMeta: { "kimchi.dev": { backgroundRuns: false } },
		homeDirOverride: homeDir,
		seedHome: (home, work) => {
			writeFileSync(join(home, ".config", "kimchi", "harness", "session-messages.json"), '{"disabled":true}')
			seedClosedSessions(home, work)
		},
		responses: [
			// Turn 1: sessionB (session #2 in this ACP server) calls both tools
			{
				toolCalls: [{ function: { name: "list_past_sessions", arguments: "{}" } }],
			},
			{
				toolCalls: [
					{
						function: {
							name: "read_session",
							arguments: JSON.stringify({ session: "@checkout-rounding" }),
						},
					},
				],
			},
			{ stream: ["SESSION_B_SECRET_FINDING: cart rounding verified in session 2."] },
			// Turn 2: sessionA checks past sessions while sessionB is STILL OPEN
			{
				toolCalls: [{ function: { name: "list_past_sessions", arguments: "{}" } }],
			},
			{
				toolCalls: [
					{
						function: {
							name: "read_session",
							arguments: JSON.stringify({ session: "Peer B auth session" }),
						},
					},
				],
			},
			{ stream: ["Peer B is still live."] },
			// Turn 3: sessionA checks past sessions AFTER sessionB closed via session/close
			{
				toolCalls: [{ function: { name: "list_past_sessions", arguments: "{}" } }],
			},
			{
				toolCalls: [
					{
						function: {
							name: "read_session",
							arguments: JSON.stringify({ session: "@peer-b-auth-session" }),
						},
					},
				],
			},
			{ stream: ["Recalled closed peer B."] },
		],
	})

	try {
		// Open 2 concurrent plain ACP sessions in the SAME long-lived ACP server process.
		const sessionA = await newSession(fixture, fixture.workDir)
		const sessionB = await newSession(fixture, fixture.workDir)

		// 1. Drive session #2 (sessionB) first: proves session #2 advertises and executes BOTH tools,
		//    and persists sessionB's own conversation transcript to disk while remaining open.
		const turnB = await prompt(fixture, sessionB, "Peer B auth session")
		expect(turnB.stopReason).toBe("end_turn")
		expect(turnB.chunks).toContain("SESSION_B_SECRET_FINDING")

		let requests = chatRequests(fixture)
		expect(requests).toHaveLength(3)
		expect(requestAdvertisesTool(requests[0], "list_past_sessions")).toBe(true)
		expect(requestAdvertisesTool(requests[0], "read_session")).toBe(true)
		expect(JSON.stringify(requests[2].body)).toContain("Fixed decimal rounding in cart.ts.")

		// 2. While sessionB is STILL OPEN (and zero .sock files exist), sessionA must NOT list or read sessionB as closed!
		const turnAWhileOpen = await prompt(fixture, sessionA, "Check past sessions while peer B is open.")
		expect(turnAWhileOpen.stopReason).toBe("end_turn")
		expect(liveSockets(fixture.homeDir)).toEqual([])

		requests = chatRequests(fixture)
		expect(requests).toHaveLength(6)
		const listWhileOpenBody = JSON.stringify(requests[4].body)
		expect(listWhileOpenBody).toContain("Checkout rounding [abcdef]")
		expect(listWhileOpenBody).not.toContain(sessionB.slice(-6))
		expect(listWhileOpenBody).not.toContain("Peer B auth session")

		const readWhileOpenBody = JSON.stringify(requests[5].body)
		expect(readWhileOpenBody).toContain("currently live")
		expect(readWhileOpenBody).not.toContain("SESSION_B_SECRET_FINDING")

		// 3. Close sessionB -> session_shutdown removes sessionB from the in-process active registry.
		await fixture.conn.request("session/close", { sessionId: sessionB })

		// 4. Now sessionA CAN list and read closed sessionB!
		const turnAAfterClose = await prompt(fixture, sessionA, "Now read peer B after it closed.")
		expect(turnAAfterClose.stopReason).toBe("end_turn")

		requests = chatRequests(fixture)
		expect(requests).toHaveLength(9)
		const listAfterCloseBody = JSON.stringify(requests[7].body)
		expect(listAfterCloseBody).toContain(`Peer B auth session [${sessionB.slice(-6)}]`)
		expect(listAfterCloseBody).toContain("@peer-b-auth-session")

		const readAfterCloseBody = JSON.stringify(requests[8].body)
		expect(readAfterCloseBody).toContain("<past-session-transcript")
		expect(readAfterCloseBody).toContain("SESSION_B_SECRET_FINDING")
	} finally {
		await fixture.stop()
		rmSync(homeDir, { recursive: true, force: true })
	}
})
