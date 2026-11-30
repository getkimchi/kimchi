import { once } from "node:events"
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createConnection, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("finishes the open questionnaire before showing peer approvals in arrival order", async ({ terminal }) => {
	// A short HOME alias keeps the inbox below the macOS Unix socket path limit.
	const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ksm-"))
	const home = join(root, "home")
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "session-message-approval",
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
					{ stream: ["The approved message arrived."] },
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
				const first = createConnection(join(dir, inbox))
				const second = createConnection(join(dir, inbox))
				const send = async (socket: Socket, text: string) => {
					const receipt = once(socket, "data")
					socket.write(
						`${JSON.stringify({ protocol: 2, type: "message", from: "Checkout", mode: "default", hops: 1, text })}\n`,
					)
					await receipt
				}
				try {
					await send(first, "Check the invoice.")
					await send(second, "Check the receipt.")
					await waitForText(terminal, "1. Yes", { full: false })
					terminal.keyPress(Key.Enter)
					await waitForText(terminal, "The label choice was saved.")
					await waitForText(terminal, "Check the invoice.", { full: false })
					const beforeApproval = chatRequests(fixture)
					expect(beforeApproval).toHaveLength(2)
					expect(JSON.stringify(beforeApproval[1].body)).toContain("user selected: 1. Yes")
					await waitForText(terminal, /Let this peer message into your\s+conversation\?/, { full: false })
					terminal.keyDown()
					terminal.keyPress(Key.Enter)
					await waitForText(terminal, "Check the receipt.", { full: false })
					expect(chatRequests(fixture)).toHaveLength(beforeApproval.length)
					trace.step("Declining the first request opens the second approval")
					terminal.keyPress(Key.Enter)
					await waitForText(terminal, "The approved message arrived.")
					expect(chatRequests(fixture)).toHaveLength(beforeApproval.length + 1)
					const request = JSON.stringify(chatRequests(fixture).at(-1)?.body)
					expect(request).toContain("Check the receipt.")
					expect(request).not.toContain("Check the invoice.")
				} finally {
					first.destroy()
					second.destroy()
				}
			},
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
