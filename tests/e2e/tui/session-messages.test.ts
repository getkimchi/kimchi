import { once } from "node:events"
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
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

/** One message from another session's agent, as it reaches the inbox; resolves with the receipt. */
async function send(path: string, frame: { text: string; ref?: string; team?: string[] }) {
	const socket = createConnection(path)
	try {
		const receipt = once(socket, "data")
		socket.write(
			`${JSON.stringify({ protocol: 2, type: "message", from: "Checkout", mode: "default", hops: 1, ...frame })}\n`,
		)
		return JSON.parse(String((await receipt)[0]).split("\n")[0])
	} finally {
		socket.destroy()
	}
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
				terminal.submit("/session-messages")
				await waitForText(terminal, "Sessions on this machine can message each other.")
				terminal.submit("Ask me about the label.")
				await waitForText(terminal, "1. Yes", { full: false })
				const inbox = await inboxIn(home.dir)
				// A sender whose user tagged this session names it in the team.
				const team = [basename(inbox, ".sock")]
				// Messages are on, so each one goes straight in: nothing is held for a yes.
				expect(await send(join(home.dir, inbox), { text: "Check the invoice.", team })).toEqual({ ok: true })
				expect(await send(join(home.dir, inbox), { text: "Check the receipt.", team })).toEqual({ ok: true })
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
				expect(await send(join(home.dir, inbox), { text: "Start the builder subagents.", ref: "0000aa" })).toEqual({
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
