import { once } from "node:events"
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("takes peer messages without a dialog while a questionnaire is open, in arrival order", async ({ terminal }) => {
	// A short HOME alias keeps the inbox below the macOS Unix socket path limit.
	const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ksm-"))
	const home = join(root, "home")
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
				seedHome: (homeDir) => {
					symlinkSync(homeDir, home, "dir")
					writeFileSync(join(homeDir, ".config/kimchi/harness/session-messages.json"), '{"enabled":true}')
					return { env: { HOME: home } }
				},
			},
			async (fixture, trace) => {
				terminal.submit("/session-messages")
				await waitForText(terminal, "Sessions on this machine can message each other.")
				terminal.submit("Ask me about the label.")
				await waitForText(terminal, "1. Yes", { full: false })
				const dir = join(home, ".config/kimchi/live-sessions")
				const [inbox] = readdirSync(dir).filter((file) => file.endsWith(".sock"))
				const send = async (text: string) => {
					const socket = createConnection(join(dir, inbox))
					try {
						const receipt = once(socket, "data")
						socket.write(
							`${JSON.stringify({ protocol: 2, type: "message", from: "Checkout", mode: "default", hops: 1, text })}\n`,
						)
						return JSON.parse(String((await receipt)[0]).split("\n")[0])
					} finally {
						socket.destroy()
					}
				}
				// Messages are on, so each one goes straight in: nothing is held for a yes.
				expect(await send("Check the invoice.")).toEqual({ ok: true })
				expect(await send("Check the receipt.")).toEqual({ ok: true })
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
		rmSync(root, { recursive: true, force: true })
	}
})
