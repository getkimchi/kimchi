import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

const PROMPT_SEED = ["privateReportPromptSeed", "b41f70"].join("-")
const PROVIDER_SEED = ["privateReportProviderSeed", "a9062c"].join("-")

interface SinkItem {
	type: string
	payload: Record<string, unknown>
}

function sinkItems(path: string): SinkItem[] {
	if (!existsSync(path)) return []
	const items: SinkItem[] = []
	for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
		const wrapper = JSON.parse(line) as { body: string }
		const envelope: Record<string, unknown>[] = []
		for (const part of wrapper.body.split("\n").filter(Boolean)) {
			try {
				envelope.push(JSON.parse(part) as Record<string, unknown>)
			} catch {
				// Plain-text attachment lines are not envelope objects.
			}
		}
		for (let index = 0; index < envelope.length - 1; index++) {
			const type = envelope[index].type
			const payload = envelope[index + 1]
			// Envelope and attachment headers are not events. Event payloads have
			// their own id, which excludes both before content assertions run.
			if ((type === "event" || type === "feedback") && typeof payload.event_id === "string") {
				items.push({ type, payload })
			}
		}
	}
	return items
}

async function waitForSink(path: string): Promise<SinkItem[]> {
	const deadline = Date.now() + STREAM_TIMEOUT_MS
	while (Date.now() < deadline) {
		const items = sinkItems(path)
		if (items.some((item) => item.type === "event") && items.some((item) => item.type === "feedback")) return items
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	return sinkItems(path)
}

test.use(TUI_TEST_CONFIG)

test("User reviews and sends a prepared failure report without sending conversation text", async ({ terminal }) => {
	const sinkPath = join(tmpdir(), `kimchi-report-command-${process.pid}-${Date.now()}.ndjson`)
	await runKimchiSession(
		terminal,
		{
			artifactName: "report-command",
			providerId: "kimchi-dev",
			builtinGateway: true,
			models: [{ slug: "basic", displayName: "Fake Basic", provider: "ai-enabler" }],
			policy: { modes: undefined, usageReporting: "USER_CHOICE" },
			// The fixture leaves telemetry on by default; pin both user switches so
			// this workflow is independent of the launching shell's environment.
			env: {
				KIMCHI_TEST_HARNESS: "1",
				KIMCHI_TELEMETRY_ENABLED: "true",
				KIMCHI_ERROR_REPORTING: "1",
				KIMCHI_E2E_REPORT_SINK: sinkPath,
			},
			responses: [
				{
					match: (request) =>
						Array.isArray((request.body as { tools?: unknown[] } | null)?.tools) &&
						JSON.stringify(request.body).includes(PROMPT_SEED),
					status: 400,
					body: { error: { message: `Bad request: ${PROVIDER_SEED}` } },
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit(PROMPT_SEED)
			await waitForText(terminal, "Something went wrong: A model call failed and Kimchi gave up", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			trace.step("model failure card shown after the turn settled")

			terminal.write("\x0e")
			await waitForText(terminal, "You see everything before it is sent.")
			expect(viewText(terminal)).not.toContain("╭")
			trace.step("report action picker opened with no-conversation explanation")

			terminal.write("\r") // Edit first
			await waitForText(terminal, "What went wrong?")
			expect(viewText(terminal)).not.toContain("╭")
			terminal.write(" reviewed")
			terminal.write("\r") // Continue
			await waitForText(terminal, "Include the conversation and the log?")
			terminal.write("\r") // No
			await waitForText(terminal, "This is everything that will be sent")
			await waitForText(terminal, "reviewed")
			await waitForText(terminal, "bad_request")
			trace.step("review screen showed the edited note and failure diagnostics")

			for (let page = 0; page < 20 && !viewText(terminal).includes("Recent steps (oldest first):"); page++) {
				terminal.write("\x1b[6~")
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			expect(viewText(terminal)).toContain("Recent steps (oldest first):")
			trace.step("review screen paged to the session trail")

			await new Promise((resolve) => setTimeout(resolve, 1_100))
			terminal.write("\r") // Send
			await waitForText(terminal, "Report sent. Reference:", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("confirmed feedback accepted by the local sink")

			const items = await waitForSink(sinkPath)
			const events = items.filter((item) => item.type === "event")
			const feedback = items.filter((item) => item.type === "feedback")
			expect(events).toHaveLength(1)
			expect(feedback).toHaveLength(1)
			const eventTags = events[0].payload.tags as { sessionId?: string }
			const feedbackTags = feedback[0].payload.tags as Record<string, string | undefined>
			expect(eventTags.sessionId).toMatch(/^[0-9a-f-]{36}$/)
			expect(feedbackTags).toMatchObject({
				sessionId: eventTags.sessionId,
				reportSource: "card",
				trigger: "model_failure",
				sessionLogsIncluded: "false",
			})
			expect(feedback[0].payload.contexts).toMatchObject({
				feedback: {
					message: "A model call failed and Kimchi gave up (bad_request, HTTP 400). reviewed",
					source: "kimchi-report",
				},
				device: {},
				runtime: {},
			})
			const breadcrumbs = feedback[0].payload.breadcrumbs
			expect(breadcrumbs).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ category: "turn_started" }),
					expect.objectContaining({ category: "model_response" }),
				]),
			)
			const harness = (feedback[0].payload.contexts as { harness?: { turn_count?: number } }).harness
			expect(harness?.turn_count).toBeGreaterThanOrEqual(1)
			expect(feedback[0].payload.user).toMatchObject({ id: "org-e2e" })
			const raw = readFileSync(sinkPath, "utf8")
			for (const seed of [PROMPT_SEED, PROVIDER_SEED]) expect(raw).not.toContain(seed)
			expect(fullText(terminal)).toContain("Report sent. Reference:")
		},
	)
})

test("A report card appears after the same tool fails three times", async ({ terminal }) => {
	const sinkPath = join(tmpdir(), `kimchi-report-command-tool-failures-${process.pid}-${Date.now()}.ndjson`)
	const script = [
		"// @description: Fail deliberately for the report card regression",
		'throw new Error("intentional report failure")',
	].join("\n")
	await runKimchiSession(
		terminal,
		{
			artifactName: "report-command-tool-failures",
			providerId: "kimchi-dev",
			builtinGateway: true,
			models: [{ slug: "basic", displayName: "Fake Basic", provider: "ai-enabler" }],
			policy: { modes: undefined, usageReporting: "USER_CHOICE" },
			env: {
				KIMCHI_TEST_HARNESS: "1",
				KIMCHI_TELEMETRY_ENABLED: "true",
				KIMCHI_ERROR_REPORTING: "1",
				KIMCHI_E2E_REPORT_SINK: sinkPath,
			},
			extraArgs: ["--plan=false"],
			responses: [
				...[0, 1, 2].map((index) => ({
					toolCalls: [
						{
							id: `codemode-failure-${index}`,
							function: { name: "codemode", arguments: JSON.stringify({ code: script }) },
						},
					],
				})),
				{ stream: ["Repeated tool failure scenario complete."] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Run the repeated tool failure scenario")
			await waitForText(terminal, "Repeated tool failure scenario complete.", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			await waitForText(terminal, "Ctrl+N to review", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(viewText(terminal)).toContain("Ctrl+N to review")
			trace.step("tool failure card remained available after the final model answer")
		},
	)
})

test("User sends the card's draft as written and is asked about the conversation first", async ({ terminal }) => {
	const sinkPath = join(tmpdir(), `kimchi-report-send-as-written-${process.pid}-${Date.now()}.ndjson`)
	await runKimchiSession(
		terminal,
		{
			artifactName: "report-command-send-as-written",
			providerId: "kimchi-dev",
			builtinGateway: true,
			models: [{ slug: "basic", displayName: "Fake Basic", provider: "ai-enabler" }],
			policy: { modes: undefined, usageReporting: "USER_CHOICE" },
			env: {
				KIMCHI_TEST_HARNESS: "1",
				KIMCHI_TELEMETRY_ENABLED: "true",
				KIMCHI_ERROR_REPORTING: "1",
				KIMCHI_E2E_REPORT_SINK: sinkPath,
			},
			responses: [
				{
					match: (request) =>
						Array.isArray((request.body as { tools?: unknown[] } | null)?.tools) &&
						JSON.stringify(request.body).includes(PROMPT_SEED),
					status: 400,
					body: { error: { message: `Bad request: ${PROVIDER_SEED}` } },
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit(PROMPT_SEED)
			await waitForText(terminal, "Something went wrong: A model call failed and Kimchi gave up", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			trace.step("model failure card shown after the turn settled")

			terminal.write("\x0e")
			await waitForText(terminal, "You see everything before it is sent.")
			terminal.write("\x1b[B")
			terminal.write("\r") // Send as written
			await waitForText(terminal, "Include the conversation and the log?")
			expect(viewText(terminal)).not.toContain("What went wrong?")
			trace.step("conversation question followed Send as written without the note step")

			terminal.write("\r") // No
			await waitForText(terminal, "This is everything that will be sent")
			await new Promise((resolve) => setTimeout(resolve, 1_100))
			terminal.write("\r") // Send
			await waitForText(terminal, "Report sent. Reference:", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("confirmed written draft accepted by the local sink")

			const items = await waitForSink(sinkPath)
			const feedback = items.filter((item) => item.type === "feedback")
			expect(feedback).toHaveLength(1)
			expect(feedback[0].payload.tags).toMatchObject({ sessionLogsIncluded: "false" })
			const raw = readFileSync(sinkPath, "utf8")
			for (const seed of [PROMPT_SEED, PROVIDER_SEED]) expect(raw).not.toContain(seed)
		},
	)
})

test("User opts in, reads both redacted attachments, and sends exactly their text", async ({ terminal }) => {
	const sinkPath = join(tmpdir(), `kimchi-report-conversation-${process.pid}-${Date.now()}.ndjson`)
	const marker = "reportConversationMarker-e2e"
	const address = ["alice", "example.com"].join("@")
	const fakeKey = ["sk-", "fakeConversationKey123456"].join("")
	const logMarker = ["reportHarnessLogMarker", "d570"].join("-")
	const logSeed = ["reportLogPassword", "c639"].join("-")
	const prompt = `${marker} ${address} ${fakeKey}`
	const extensionDir = mkdtempSync(join(tmpdir(), "report-log-extension-"))
	const extensionPath = join(extensionDir, "emit-report-log.mjs")
	writeFileSync(
		extensionPath,
		[
			"export default function emitReportLog(pi) {",
			"  pi.registerCommand('emit-report-log', {",
			"    description: 'Emit report diagnostics',",
			"    handler: async (_args, ctx) => {",
			`      console.log(${JSON.stringify(logMarker)})`,
			`      console.log(${JSON.stringify(`password: ${logSeed}`)})`,
			"      ctx.ui.notify('Report log emitted', 'info')",
			"    }",
			"  })",
			"}",
		].join("\n"),
	)
	await runKimchiSession(
		terminal,
		{
			artifactName: "report-command-conversation",
			providerId: "kimchi-dev",
			builtinGateway: true,
			models: [{ slug: "basic", displayName: "Fake Basic", provider: "ai-enabler" }],
			policy: { modes: undefined, usageReporting: "USER_CHOICE" },
			env: {
				KIMCHI_TEST_HARNESS: "1",
				KIMCHI_TELEMETRY_ENABLED: "true",
				KIMCHI_ERROR_REPORTING: "1",
				KIMCHI_E2E_REPORT_SINK: sinkPath,
			},
			responses: [
				{
					match: (request) => JSON.stringify(request.body).includes(marker),
					status: 400,
					body: { error: { message: `Bad request near ${marker}` } },
				},
			],
			extraArgs: ["--extension", extensionPath],
		},
		async (_fixture, trace) => {
			terminal.submit("/emit-report-log")
			await waitForText(terminal, "Report log emitted")
			terminal.submit(prompt)
			await waitForText(terminal, "Something went wrong: A model call failed and Kimchi gave up", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			terminal.submit("/report Investigated the failure")
			await waitForText(terminal, "What went wrong?")
			terminal.write("\r")
			await waitForText(terminal, "Include the conversation and the log?")
			trace.step("conversation and log question opened after the note")

			terminal.write("\x1b[B")
			terminal.write("\r")
			await waitForText(terminal, "Read the conversation", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "Read the log")
			trace.step("conversation and log prepared after the explicit opt-in")

			terminal.write("\x1b[B")
			terminal.write("\r")
			await waitForText(terminal, "The conversation that will be sent")
			for (let page = 0; page < 30 && !viewText(terminal).includes(marker); page++) {
				expect(viewText(terminal)).not.toContain(address)
				expect(viewText(terminal)).not.toContain(fakeKey)
				terminal.write("\x1b[6~")
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			await waitForText(terminal, marker)
			expect(viewText(terminal)).not.toContain(address)
			expect(viewText(terminal)).not.toContain(fakeKey)
			trace.step("conversation reader paged to the marker without revealing the address or fake key")

			terminal.write("\x1b")
			await waitForText(terminal, "This is everything that will be sent")
			terminal.write("\x1b[B")
			terminal.write("\x1b[B")
			terminal.write("\r")
			await waitForText(terminal, "The log that will be sent")
			expect(viewText(terminal)).toMatch(/Line 1 of \d+/)
			for (let page = 0; page < 100 && !viewText(terminal).includes(logMarker); page++) {
				expect(viewText(terminal)).not.toContain(logSeed)
				terminal.write("\x1b[6~")
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			await waitForText(terminal, logMarker)
			expect(viewText(terminal)).toMatch(/Line \d+ of \d+/)
			expect(viewText(terminal)).not.toContain(logSeed)
			trace.step("log reader paged to the marker without revealing the password")

			terminal.write("\x1b")
			await waitForText(terminal, "This is everything that will be sent")
			terminal.write("\x1b[A")
			await new Promise((resolve) => setTimeout(resolve, 1_100))
			terminal.write("\r")
			await waitForText(terminal, "Report sent. Reference:", { timeoutMs: STREAM_TIMEOUT_MS })
			const items = await waitForSink(sinkPath)
			const feedback = items.filter((item) => item.type === "feedback")
			expect(feedback).toHaveLength(1)
			expect(feedback[0].payload.tags).toMatchObject({ sessionLogsIncluded: "true", harnessLogIncluded: "true" })
			const raw = readFileSync(sinkPath, "utf8")
			expect(raw).toContain("session.jsonl")
			expect(raw).toContain("harness.log")
			expect(raw).toContain(marker)
			expect(raw).toContain(logMarker)
			expect(raw).not.toContain(address)
			expect(raw).not.toContain(fakeKey)
			expect(raw).not.toContain(logSeed)
			trace.step("sink contained both redacted attachments and included tags")
		},
	)
})

test("Typing /report hides its card and sends the prepared draft only once", async ({ terminal }) => {
	const sinkPath = join(tmpdir(), `kimchi-report-command-typed-${process.pid}-${Date.now()}.ndjson`)
	await runKimchiSession(
		terminal,
		{
			artifactName: "report-command-typed",
			providerId: "kimchi-dev",
			builtinGateway: true,
			models: [{ slug: "basic", displayName: "Fake Basic", provider: "ai-enabler" }],
			policy: { modes: undefined, usageReporting: "USER_CHOICE" },
			env: {
				KIMCHI_TEST_HARNESS: "1",
				KIMCHI_TELEMETRY_ENABLED: "true",
				KIMCHI_ERROR_REPORTING: "1",
				KIMCHI_E2E_REPORT_SINK: sinkPath,
			},
			responses: [
				{
					match: (request) =>
						Array.isArray((request.body as { tools?: unknown[] } | null)?.tools) &&
						JSON.stringify(request.body).includes(PROMPT_SEED),
					status: 400,
					body: { error: { message: `Bad request: ${PROVIDER_SEED}` } },
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit(PROMPT_SEED)
			await waitForText(terminal, "Something went wrong: A model call failed and Kimchi gave up", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			trace.step("model failure card shown after the turn settled")

			terminal.submit("/report")
			await waitForText(terminal, "What went wrong?")
			expect(viewText(terminal)).not.toContain("Something went wrong:")
			expect(viewText(terminal)).toContain("A model call failed and Kimchi gave up (bad_request, HTTP 400).")
			trace.step("typed command opened the card draft and removed the card")

			terminal.write("\r") // Continue
			await waitForText(terminal, "Include the conversation and the log?")
			terminal.write("\r") // No
			await waitForText(terminal, "This is everything that will be sent")
			await new Promise((resolve) => setTimeout(resolve, 1_100))
			terminal.write("\r") // Send
			await waitForText(terminal, "Report sent. Reference:", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("prepared draft sent from the typed command")

			terminal.write("\x0e")
			await new Promise((resolve) => setTimeout(resolve, 350))
			expect(fullText(terminal)).not.toContain("You see everything before it is sent.")
			const items = await waitForSink(sinkPath)
			const feedback = items.filter((item) => item.type === "feedback")
			expect(feedback).toHaveLength(1)
			expect(feedback[0].payload.contexts).toMatchObject({
				feedback: {
					message: "A model call failed and Kimchi gave up (bad_request, HTTP 400).",
					source: "kimchi-report",
				},
			})
		},
	)
})

test("User pages the review in full-screen mode without scrolling the chat", async ({ terminal }) => {
	const sinkPath = join(tmpdir(), `kimchi-report-fullscreen-paging-${process.pid}-${Date.now()}.ndjson`)
	await runKimchiSession(
		terminal,
		{
			artifactName: "report-command-fullscreen-paging",
			providerId: "kimchi-dev",
			builtinGateway: true,
			models: [{ slug: "basic", displayName: "Fake Basic", provider: "ai-enabler" }],
			policy: { modes: undefined, usageReporting: "USER_CHOICE" },
			env: {
				KIMCHI_TEST_HARNESS: "1",
				KIMCHI_TELEMETRY_ENABLED: "true",
				KIMCHI_ERROR_REPORTING: "1",
				KIMCHI_E2E_REPORT_SINK: sinkPath,
			},
			sessionTuiMode: "fullscreen",
			responses: [
				{
					match: (request) =>
						Array.isArray((request.body as { tools?: unknown[] } | null)?.tools) &&
						JSON.stringify(request.body).includes(PROMPT_SEED),
					status: 400,
					body: { error: { message: `Bad request: ${PROVIDER_SEED}` } },
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("/report full-screen paging check")
			await waitForText(terminal, "What went wrong?", { full: false })
			terminal.write("\r")
			await waitForText(terminal, "Include the conversation and the log?", { full: false })
			terminal.write("\r") // No
			await waitForText(terminal, "This is everything that will be sent", { full: false })
			expect(
				viewText(terminal)
					.split("\n")
					.some((row) => row.trimStart().startsWith("↓") && row.includes("more")),
			).toBe(true)
			expect(viewText(terminal)).not.toContain("Conversation: not included")
			trace.step("full-screen review opened above the first page")

			for (let page = 0; page < 10 && !viewText(terminal).includes("Conversation: not included"); page++) {
				terminal.write("\x1b[6~")
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			expect(viewText(terminal)).toContain("Conversation: not included")
			expect(viewText(terminal)).not.toContain("Jump to latest message")
			trace.step("PageDown reached the report footer without scrolling the chat")

			for (
				let page = 0;
				page < 10 &&
				viewText(terminal)
					.split("\n")
					.some((row) => row.trimStart().startsWith("↑") && row.includes("more"));
				page++
			) {
				terminal.write("\x1b[5~")
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			expect(
				viewText(terminal)
					.split("\n")
					.some((row) => row.trimStart().startsWith("↑") && row.includes("more")),
			).toBe(false)
			expect(viewText(terminal)).toContain("Reported at:")
			trace.step("PageUp returned to the first report row")

			terminal.write("\x1b")
			expect(sinkItems(sinkPath).filter((item) => item.type === "feedback")).toHaveLength(0)
		},
	)
})
