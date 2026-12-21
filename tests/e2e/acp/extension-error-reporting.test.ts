import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const ERROR_SEED = "privateE2eExtensionSeed-91c642"
const ERROR_EXTENSION_PATH = fileURLToPath(new URL("./support/test-error-extension.js", import.meta.url))

let fixture: AcpFixture | undefined
const directories: string[] = []

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "kimchi-extension-error-e2e-"))
	directories.push(directory)
	return directory
}

async function startReportingFixture(artifactName: string): Promise<string> {
	const sinkPath = join(temporaryDirectory(), "reports.ndjson")
	fixture = await startAcpFixture({
		artifactName,
		responses: [],
		telemetry: true,
		policy: { modes: undefined, usageReporting: "USER_CHOICE" },
		extensionPath: ERROR_EXTENSION_PATH,
		extraEnv: { KIMCHI_TEST_HARNESS: "1", KIMCHI_E2E_REPORT_SINK: sinkPath },
	})
	return sinkPath
}

function sinkItems(path: string): Array<{ type: string; payload: Record<string, unknown> }> {
	if (!existsSync(path)) return []
	const items: Array<{ type: string; payload: Record<string, unknown> }> = []
	for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
		const wrapper = JSON.parse(line) as { body: string }
		const envelope = wrapper.body
			.split("\n")
			.filter(Boolean)
			.map((part) => JSON.parse(part) as Record<string, unknown>)
		for (let index = 0; index < envelope.length - 1; index++) {
			const type = envelope[index].type
			if (type === "event" || type === "log") items.push({ type, payload: envelope[index + 1] })
		}
	}
	return items
}

function logEntries(payload: Record<string, unknown>): Array<{ body: string; attributes: Record<string, unknown> }> {
	const serialized = payload as unknown as {
		items?: Array<{ body: string; attributes: Record<string, { value: unknown }> }>
	}
	return (serialized.items ?? []).map((entry) => ({
		body: entry.body,
		attributes: Object.fromEntries(
			Object.entries(entry.attributes).map(([name, attribute]) => [name, attribute.value]),
		),
	}))
}

async function stopThroughStdin(current: AcpFixture): Promise<void> {
	current.proc.stdin?.end()
	expect(await current.waitForExit()).toEqual({ exitCode: 0, signal: null })
}

afterEach(async () => {
	await fixture?.stop()
	fixture = undefined
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("ACP integration — extension error reporting", () => {
	it("reports one content-free third-party handler failure", async () => {
		const sinkPath = await startReportingFixture("extension-error-reporting-single")
		const current = fixture
		if (!current) throw new Error("missing fixture")
		const sessionId = await newSession(current, current.workDir)
		await prompt(current, sessionId, "trigger the failing handler")
		await stopThroughStdin(current)

		const items = sinkItems(sinkPath)
		expect(items).toHaveLength(1)
		expect(items[0]).toMatchObject({
			type: "event",
			payload: {
				tags: {
					scope: "extension_error",
					errorCode: "handler_failed",
					extension: "third_party",
					event: "before_agent_start",
					sessionId,
				},
				exception: { values: [{ type: "extension_error: handler_failed", value: "Error" }] },
			},
		})
		expect(readFileSync(sinkPath, "utf8")).not.toContain(ERROR_SEED)
	})

	it("deduplicates five failures and identifies them in one repeat summary", async () => {
		const sinkPath = await startReportingFixture("extension-error-reporting-repeats")
		const current = fixture
		if (!current) throw new Error("missing fixture")
		const sessionId = await newSession(current, current.workDir)
		for (let index = 0; index < 5; index++) await prompt(current, sessionId, `trigger ${index + 1}`)
		await stopThroughStdin(current)

		const items = sinkItems(sinkPath)
		expect(items).toHaveLength(2)
		expect(items[0].type).toBe("event")
		expect(items[1].type).toBe("log")
		expect(logEntries(items[1].payload)[0]).toMatchObject({
			body: "extension_error: handler_failed",
			attributes: {
				extension: "third_party",
				event: "before_agent_start",
				eventType: "repeat",
				repeatCount: 4,
				sessionId,
			},
		})
		expect(readFileSync(sinkPath, "utf8")).not.toContain(ERROR_SEED)
	})
})
