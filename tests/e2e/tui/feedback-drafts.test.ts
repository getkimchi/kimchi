import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { harnessSettingsPath, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("draft_feedback opens a local queue that supports editing and confirmed discard", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "feedback-drafts-queue",
			responses: [
				{
					toolCalls: [
						{
							id: "feedback-call",
							function: {
								name: "draft_feedback",
								arguments: JSON.stringify({
									title: "Feedback draft from E2E",
									area: "ui",
									details: "Local queue test.",
									evidence: "Redacted tool excerpt.",
									secondThoughts: "Optional corrected context.",
								}),
							},
						},
					],
				},
				{ stream: ["Draft ready for local review."] },
			],
			seedHome(homeDir) {
				const path = harnessSettingsPath(homeDir)
				const settings = JSON.parse(readFileSync(path, "utf8")) as { resources?: Record<string, boolean> }
				settings.resources = { ...settings.resources, "extensions.feedback-drafts": true }
				writeFileSync(path, JSON.stringify(settings, null, "\t"))

				// An older local-only draft keeps queue/edit coverage after the new draft is sent.
				const drafts = join(homeDir, ".config/kimchi/harness/feedback/drafts")
				mkdirSync(drafts, { recursive: true })
				writeFileSync(
					join(drafts, "00000000-0000-4000-8000-000000000001.json"),
					JSON.stringify({
						id: "00000000-0000-4000-8000-000000000001",
						createdAt: new Date().toISOString(),
						title: "Persisted queue E2E",
						area: "ui",
						details: "Local queue test.",
						evidence: "Redacted tool excerpt.",
						secondThoughts: "Optional corrected context.",
						source: "agent",
						trigger: { kind: "agent" },
						environment: { version: "0.0.0", os: "test" },
					}),
				)

				// Intercept the actual gh executable; no report request can leave this fixture.
				const bin = join(homeDir, "fake-bin")
				mkdirSync(bin, { recursive: true })
				writeFileSync(
					join(bin, "gh"),
					`#!/bin/sh
if [ "$1" != "issue" ] || [ "$2" != "create" ]; then exit 64; fi
printf '%s\\0' "$@" >> "$KIMCHI_TEST_GH_CALLS"
printf 'https://github.com/getkimchi/kimchi/issues/4294967\\n'
`,
					{ mode: 0o755 },
				)
				return {
					env: {
						PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
						KIMCHI_TEST_GH_CALLS: join(homeDir, "gh-calls.bin"),
					},
				}
			},
		},
		async (fixture) => {
			const directory = join(fixture.agentDir, "feedback", "drafts")
			const drafts = () =>
				readdirSync(directory)
					.filter((file) => file.endsWith(".json"))
					.map(
						(file) =>
							JSON.parse(readFileSync(join(directory, file), "utf8")) as {
								title: string
								details: string
								evidence?: string
								secondThoughts?: string
							},
					)

			const callsPath = join(fixture.homeDir, "gh-calls.bin")
			terminal.submit("Draft a report for local review.")
			await waitForText(terminal, "Feedback draft: Feedback draft from E2E", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "1 review · 2 show report · 0 dismiss")
			expect(drafts().filter((draft) => draft.title === "Feedback draft from E2E")).toHaveLength(1)

			// Drive the real above-editor widget: inspect, close the dossier, preview, explicitly submit.
			terminal.write("1")
			await waitForText(terminal, "Local draft · not sent")
			await waitForText(terminal, "What happened")
			terminal.keyEscape()
			await waitForText(terminal, "Feedback draft: Feedback draft from E2E")
			// Fit the complete preview and editor into one readable, real terminal viewport.
			terminal.resize(120, 60)
			terminal.write("2")
			await waitForText(terminal, "Title: Feedback draft from E2E")
			await waitForText(terminal, "Area: ui")
			await waitForText(terminal, "No transcript or local paths are included.")
			await waitForText(terminal, "2 again create issue")
			expect(existsSync(callsPath)).toBe(false)
			expect(drafts().filter((draft) => draft.title === "Feedback draft from E2E")).toHaveLength(1)

			// The second 2 is explicit confirmation. Only the local fixture receives this report.
			terminal.write("2")
			await waitForText(terminal, "GitHub issue created: https://github.com/getkimchi/kimchi/issues/4294967")
			expect(drafts().map((draft) => draft.title)).toEqual(["Persisted queue E2E"])
			const args = readFileSync(callsPath, "utf8").split("\0").filter(Boolean)
			expect(args).toEqual([
				"issue",
				"create",
				"--repo",
				"getkimchi/kimchi",
				"--title",
				"Feedback draft from E2E",
				"--body",
				args[7],
			])
			expect(args[7]).toContain("Title: Feedback draft from E2E")
			expect(args[7]).toContain("No transcript or local paths are included.")
			expect(args[7]).not.toContain(fixture.workDir)
			terminal.submit("/feedback")
			await waitForText(terminal, "Feedback drafts (local only)")
			terminal.submit("")
			await waitForText(terminal, "Review / edit")
			await waitForText(terminal, "Local draft · not sent")
			await waitForText(terminal, "What happened")
			await waitForText(terminal, "Second thoughts")
			terminal.submit("")
			await waitForText(terminal, "Feedback title")
			terminal.write("E2EEDIT ")
			terminal.submit("")
			for (const caption of ["Feedback area", "Feedback details", "Feedback evidence", "Second thoughts"]) {
				await waitForText(terminal, caption)
				terminal.submit("")
			}
			await waitForText(terminal, "Discard")
			const saved = drafts()[0]
			expect(saved?.title).toContain("E2EEDIT")
			expect(saved).toMatchObject({
				details: "Local queue test.",
				evidence: "Redacted tool excerpt.",
				secondThoughts: "Optional corrected context.",
			})
			terminal.keyDown()
			terminal.keyDown()
			terminal.submit("")
			await waitForText(terminal, "Discard feedback draft?")
			terminal.submit("")
			await waitForText(terminal, "Feedback draft discarded.")
			expect(drafts()).toEqual([])
		},
	)
})
