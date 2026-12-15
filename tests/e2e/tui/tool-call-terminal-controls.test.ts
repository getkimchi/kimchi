import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { viewText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { captureRawTerminalOutput } from "./support/raw-terminal.js"

test.use(TUI_TEST_CONFIG)

// Kimchi writes its own SGR and OSC 133 codes, so the tests check only for these exact sequences.
const READ_SGR = "\x1b[48;2;10;11;12m"
const READ_OSC0_BEL = "\x1b]0;attack-read-path-bel\x07" // OSC 0 — BEL terminator
const READ_OSC52_ST = "\x1b]52;c;read-path-attack-st\x1b\\" // OSC 52 — ST terminator

// The hostile filename contains the attack sequences as literal bytes.
// Printable prefix/suffix make path fragments visible after sanitization.
const HOSTILE_FILENAME = `start-rdpath${READ_SGR}${READ_OSC0_BEL}${READ_OSC52_ST}end-rdpath.txt`

test("read header does not emit argument terminal controls", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "tool-call-terminal-controls-read",
			extraArgs: ["--plan=false"],
			responses: [
				{
					toolCalls: [
						{
							id: "read-attack",
							function: { name: "read", arguments: JSON.stringify({ path: HOSTILE_FILENAME }) },
						},
					],
				},
				{ stream: ["Read path controls test complete."] },
			],
			seedHome: (_homeDir, workDir) => {
				// Create the file so the read tool succeeds — the injection point is
				// the displayed path in the tool header, not the file content.
				writeFileSync(join(workDir, HOSTILE_FILENAME), "fixture content")
			},
		},
		async (_fixture, trace) => {
			const getRaw = captureRawTerminalOutput(terminal)

			terminal.submit("Run the read path terminal controls test")
			await waitForText(terminal, "Read path controls test complete.", { full: false })

			const raw = getRaw()

			expect(raw).not.toContain(READ_SGR)
			expect(raw).not.toContain(READ_OSC0_BEL)
			expect(raw).not.toContain(READ_OSC52_ST)

			const view = viewText(terminal)
			expect(view).toContain("Read path controls test complete.")
			expect(view).toContain("start-rdpath")

			trace.step("read tool header contains no attack sequences in raw PTY output")
		},
	)
})

const CODEMODE_SGR = "\x1b[48;2;7;8;9m"
const CODEMODE_OSC0_BEL = "\x1b]0;attack-codemode-bel\x07" // OSC 0 — BEL terminator
const CODEMODE_OSC52_ST = "\x1b]52;c;codemode-attack-st\x1b\\" // OSC 52 — ST terminator

test("collapsed codemode error does not emit result terminal controls", async ({ terminal }) => {
	// The script throws with unique attack sequences embedded in the error
	// message so codemodeFailureReason picks them up for the collapsed row.
	// The purpose is benign to isolate the error-row sink.
	const script = [
		"// @description: benign-codemode-purpose",
		`throw new Error("Error: begin-sgr${CODEMODE_SGR}end-sgr begin-osc0bel${CODEMODE_OSC0_BEL}end-osc0bel begin-osc52st${CODEMODE_OSC52_ST}end-osc52st");`,
	].join("\n")

	await runKimchiSession(
		terminal,
		{
			artifactName: "tool-call-terminal-controls-codemode",
			extraArgs: ["--plan=false"],
			responses: [
				{
					toolCalls: [
						{
							id: "codemode-attack",
							function: { name: "codemode", arguments: JSON.stringify({ code: script }) },
						},
					],
				},
				{ stream: ["Codemode controls test complete."] },
			],
		},
		async (_fixture, trace) => {
			const getRaw = captureRawTerminalOutput(terminal)

			terminal.submit("Run the codemode terminal controls test")
			await waitForText(terminal, "Codemode controls test complete.", { full: false })

			const raw = getRaw()

			expect(raw).not.toContain(CODEMODE_SGR)
			expect(raw).not.toContain(CODEMODE_OSC0_BEL)
			expect(raw).not.toContain(CODEMODE_OSC52_ST)

			// Assert the collapsed row still carries the failure label and
			// readable error fragments so the fix does not make the row empty.
			// Use fragments that appear early in the reason (before 120-col truncation).
			const view = viewText(terminal)
			expect(view).toContain("Script failed:")
			expect(view).toContain("begin-sgr")
			expect(view).toContain("begin-osc0bel")

			trace.step("collapsed codemode error row contains no attack sequences in raw PTY output")
		},
	)
})
