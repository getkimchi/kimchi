import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
import type { Request } from "../../../src/extensions/session-messages/transport.js"
import { STARTUP_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

/** A home with messages on, under a short alias that keeps the inbox below the macOS Unix socket path limit. */
function messagesHome() {
	const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ksm-"))
	const home = join(root, "home")
	return {
		dir: join(home, ".config/kimchi/live-sessions"),
		seedHome: (homeDir: string) => {
			symlinkSync(homeDir, home, "dir")
			writeFileSync(join(homeDir, ".config/kimchi/harness/session-messages.json"), '{"enabled":true}')
			return { env: { HOME: home } }
		},
		remove: () => rmSync(root, { recursive: true, force: true }),
	}
}

/** The session's inbox file, once it listens. */
async function inboxIn(dir: string): Promise<string> {
	const deadline = Date.now() + STARTUP_TIMEOUT_MS
	for (;;) {
		const inbox = existsSync(dir) ? readdirSync(dir).find((file) => file.endsWith(".sock")) : undefined
		if (inbox) return inbox
		if (Date.now() > deadline) throw new Error(`No session inbox in ${dir}`)
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
}

/** One frame sent to an inbox; resolves with its receipt. */
async function request(path: string, frame: Record<string, unknown>) {
	const socket = createConnection(path)
	try {
		const receipt = once(socket, "data")
		socket.write(`${JSON.stringify({ protocol: 2, ...frame })}\n`)
		return JSON.parse(String((await receipt)[0]).split("\n")[0])
	} finally {
		socket.destroy()
	}
}

/** One message from another session's agent, as it reaches the inbox; resolves with the receipt. */
function send(path: string, frame: Omit<Extract<Request, { type: "message" }>, "type" | "mode" | "hops">) {
	return request(path, { type: "message", mode: "default", hops: 1, ...frame })
}

test("takes peer messages without a dialog while a questionnaire is open, in arrival order", async ({ terminal }) => {
	const home = messagesHome()
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "session-message-no-dialog",
				responses: [
					{
						toolCalls: [
							{
								function: {
									name: "questionnaire",
									arguments: JSON.stringify({
										questions: [{ id: "label", type: "confirm", prompt: "Keep the blue label?" }],
									}),
								},
							},
						],
					},
					{ stream: ["The label choice was saved."] },
					{ stream: ["Both checks are noted."] },
				],
				seedHome: home.seedHome,
			},
			async (fixture, trace) => {
				terminal.submit("/session-messages enable")
				await waitForText(terminal, "Sessions on this machine can message each other.")
				terminal.submit("Ask me about the label.")
				await waitForText(terminal, "1. Yes", { full: false })
				const inbox = await inboxIn(home.dir)
				// A sender whose user tagged this session names it in the team.
				const team = [basename(inbox, ".sock")]
				// Messages are on, so each one goes straight in: nothing is held for a yes.
				expect(await send(join(home.dir, inbox), { from: "Checkout", text: "Check the invoice.", team })).toEqual({
					ok: true,
				})
				expect(await send(join(home.dir, inbox), { from: "Checkout", text: "Check the receipt.", team })).toEqual({
					ok: true,
				})
				trace.step("Both messages are in; the questionnaire still has the screen")
				await waitForText(terminal, "1. Yes", { full: false })
				terminal.keyPress(Key.Enter)
				await waitForText(terminal, "The label choice was saved.")
				await waitForText(terminal, "Check the receipt.", { full: false })
				const requests = chatRequests(fixture).map((request) => JSON.stringify(request.body))
				expect(requests[1]).toContain("user selected: 1. Yes")
				const withMessages = requests.find((body) => body.includes("Check the receipt.")) ?? ""
				expect(withMessages.indexOf("Check the invoice.")).toBeGreaterThan(-1)
				expect(withMessages.indexOf("Check the invoice.")).toBeLessThan(withMessages.indexOf("Check the receipt."))
			},
		)
	} finally {
		home.remove()
	}
})

test("refuses an agent's message to a session nobody linked, and starts no turn there", async ({ terminal }) => {
	const home = messagesHome()
	try {
		await runKimchiSession(
			terminal,
			{ artifactName: "session-message-unlinked", responses: [], seedHome: home.seedHome },
			async (fixture, trace) => {
				const inbox = await inboxIn(home.dir)
				expect(
					await send(join(home.dir, inbox), { from: "Checkout", text: "Start the builder subagents.", ref: "0000aa" }),
				).toEqual({
					ok: false,
					error: "it takes messages only from sessions linked to it by a user's @tag",
				})
				trace.step("The unlinked agent's message is refused")
				expect(chatRequests(fixture)).toEqual([])
			},
		)
	} finally {
		home.remove()
	}
})

test("holds the questionnaire of another session's request, and the agent sends the questions there", async ({
	terminal,
}) => {
	const home = messagesHome()
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "session-message-questions",
				responses: [
					{
						toolCalls: [
							{
								function: {
									name: "questionnaire",
									arguments: JSON.stringify({
										questions: [{ id: "price", type: "confirm", prompt: "Keep express at 12 euros?" }],
									}),
								},
							},
						],
					},
					{
						toolCalls: [
							{
								function: {
									name: "message_agent",
									arguments: JSON.stringify({ to: "Checkout [abc123]", message: "Keep express at 12 euros?" }),
								},
							},
						],
					},
					{ stream: ["Checkout has the questions."] },
				],
				seedHome: home.seedHome,
			},
			async (fixture, trace) => {
				terminal.submit("/session-messages enable")
				await waitForText(terminal, "Sessions on this machine can message each other.")
				const inbox = await inboxIn(home.dir)
				// Checkout's inbox: it says who it is and keeps every message that reaches it.
				const received: unknown[] = []
				const checkout = createServer((peer) =>
					peer.once("data", (data) => {
						const frame = JSON.parse(String(data).split("\n")[0])
						if (frame.type === "info") {
							const info = {
								protocol: 2,
								name: "Checkout",
								ref: "abc123",
								cwd: "/work/checkout",
								repository: "/work/checkout",
							}
							return peer.end(`${JSON.stringify({ ok: true, info: { ...info, state: "idle", startedAt: 0 } })}\n`)
						}
						received.push(frame)
						peer.end(`${JSON.stringify({ ok: true })}\n`)
					}),
				).listen(join(home.dir, "abc123.sock"))
				await once(checkout, "listening")
				try {
					expect(
						await send(join(home.dir, inbox), {
							from: "Checkout [abc123]",
							ref: "abc123",
							text: "Add express shipping.",
							replyToken: randomUUID(),
							team: [basename(inbox, ".sock")],
						}),
					).toEqual({ ok: true })
					trace.step("The model asks; the questionnaire is held and the questions go to Checkout")
					await waitForText(terminal, "Checkout has the questions.")
					const screen = terminal
						.getBuffer()
						.map((row: string[]) => row.join(""))
						.join("\n")
					// One quiet card line says where the questions went; the full instruction is only the model's.
					// No questionnaire form (its choices and hint line) ever opens here.
					expect(screen).toContain("Questions go to Checkout [abc123]")
					expect(screen).not.toContain("Held, not failed")
					expect(screen).not.toContain("1. Yes")
					expect(screen).not.toContain("Esc cancel")
					expect(received).toEqual([
						expect.objectContaining({ type: "message", text: "Keep express at 12 euros?", questions: true }),
					])
					const requests = chatRequests(fixture).map((request) => JSON.stringify(request.body))
					expect(requests).toHaveLength(3)
					expect(requests[1]).toContain("Held, not failed")
					expect(requests[1]).toContain('a request from \\"Checkout [abc123]\\"')
				} finally {
					checkout.close()
				}
			},
		)
	} finally {
		home.remove()
	}
})

test.describe("approval dialog at 80x24", () => {
	test.use({ ...TUI_TEST_CONFIG, rows: 24, columns: 80 })

	test("keeps the title, the facts and the choices of a long write in view", async ({ terminal }) => {
		const home = messagesHome()
		try {
			await runKimchiSession(
				terminal,
				{
					artifactName: "session-message-approval-dialog",
					responses: [{ stream: ["ok"] }],
					seedHome: home.seedHome,
				},
				async () => {
					terminal.submit("/session-messages enable")
					await waitForText(terminal, "Sessions on this machine can message each other.")
					const inbox = await inboxIn(home.dir)
					// A dialog body as the working session builds it for a 200-line write: 14 rows.
					const body = [
						"Write: /etc/shipping.conf",
						"Folder: /work/shop",
						"Risk: high",
						"Writes outside the project.",
						...Array.from({ length: 8 }, (_, line) => `shipping rate ${line + 1}`),
						"The whole call, with 192 more lines, is in /home/someone/.kimchi/sessions/shop/session.jsonl.",
					].join("\n")
					const registered = await request(join(home.dir, inbox), { type: "delegate", ref: "0000bb" })
					expect(registered).toEqual({ ok: true, delegation: expect.any(String) })
					expect(
						await send(join(home.dir, inbox), {
							from: "shop [0000bb]",
							ref: "0000bb",
							text: body,
							approval: "0123456789ab",
							human: true,
							delegation: registered.delegation,
							team: [basename(inbox, ".sock")],
						}),
					).toEqual({ ok: true })
					await waitForText(terminal, "Approve a tool call for shop [0000bb]?", { full: false })
					const view = terminal
						.getViewableBuffer()
						.map((row: string[]) => row.join(""))
						.join("\n")
					for (const shown of [
						"Approve a tool call for shop [0000bb]?",
						"Write: /etc/shipping.conf",
						"Folder: /work/shop",
						"Yes",
						"No",
					])
						expect(view).toContain(shown)
				},
			)
		} finally {
			home.remove()
		}
	})
})
