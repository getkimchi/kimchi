import { existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

const PROMPT_SEED = "privateReportPromptSeed-b41f70"
const PROVIDER_SEED = "privateReportProviderSeed-a9062c"

interface SinkItem {
	type: string
	payload: Record<string, unknown>
}

function sinkItems(path: string): SinkItem[] {
	if (!existsSync(path)) return []
	const items: SinkItem[] = []
	for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
		const wrapper = JSON.parse(line) as { body: string }
		const envelope = wrapper.body
			.split("\n")
			.filter(Boolean)
			.map((part) => JSON.parse(part) as Record<string, unknown>)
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
			await waitForText(terminal, "Sends this text and the diagnostics, never the conversation.")
			trace.step("report action picker opened with no-conversation explanation")

			terminal.write("\r") // Review
			await waitForText(terminal, "What went wrong?")
			terminal.write(" reviewed")
			terminal.write("\r") // Continue
			await waitForText(terminal, "This is everything that will be sent")
			await waitForText(terminal, "reviewed")
			await waitForText(terminal, "bad_request")
			trace.step("review screen showed the edited note and failure diagnostics")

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
			})
			const raw = readFileSync(sinkPath, "utf8")
			for (const seed of [PROMPT_SEED, PROVIDER_SEED]) expect(raw).not.toContain(seed)
			expect(fullText(terminal)).toContain("Report sent. Reference:")
		},
	)
})
