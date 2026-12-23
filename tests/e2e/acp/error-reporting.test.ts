import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { OWN_TOOL_NAMES } from "../../../src/reporting/tool-names.js"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const PROMPT_SEED = "privateE2ePromptSeed-7f3a91"
const PROVIDER_SEED = "privateE2eProviderBodySeed-58bc20"
const API_KEY_SEED = "privateE2eApiKeySeed-64df7912"
const CLIENT_NAME = "error-reporting-acp-client"
const CONSOLE_MODEL_SEED = ["privateE2eConsole", "ModelSeed-62bf19"].join("")
const responses = [0, 1, 2].map(() => ({
	// Auxiliary caption calls must not consume the three terminal model failures.
	match: (request: { body: unknown }) =>
		Array.isArray((request.body as { tools?: unknown[] } | null)?.tools) &&
		(request.body as { tools: unknown[] }).tools.length > 0 &&
		JSON.stringify(request.body).includes(PROMPT_SEED),
	status: 400,
	body: { error: { message: `Bad request: ${PROVIDER_SEED}` } },
}))

let fixture: AcpFixture | undefined
const directories: string[] = []

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "kimchi-error-reporting-e2e-"))
	directories.push(directory)
	return directory
}

function seedApiKey(homeDir: string): void {
	const configPath = join(homeDir, ".config", "kimchi", "config.json")
	const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>
	config.apiKey = API_KEY_SEED
	writeFileSync(configPath, JSON.stringify(config))

	const modelsPath = join(homeDir, ".config", "kimchi", "harness", "models.json")
	const models = JSON.parse(readFileSync(modelsPath, "utf8")) as {
		providers: Record<string, { apiKey?: string }>
	}
	for (const provider of Object.values(models.providers)) provider.apiKey = API_KEY_SEED
	writeFileSync(modelsPath, JSON.stringify(models))
}

async function startReportingFixture(
	artifactName: string,
	policy?: "USER_CHOICE" | "FORCE_OFF",
	extensionPath?: string,
	modelName?: string,
) {
	const sinkPath = join(temporaryDirectory(), "reports.ndjson")
	fixture = await startAcpFixture({
		artifactName,
		responses,
		...(modelName === undefined ? {} : { models: [{ slug: modelName, displayName: "Reporting console line" }] }),
		extensionPath,
		telemetry: true,
		...(policy === undefined ? {} : { policy: { modes: undefined, usageReporting: policy } }),
		clientInfo: { name: CLIENT_NAME, version: "1.0.0" },
		providerId: "kimchi-dev",
		seedHome: seedApiKey,
		agentDirInHome: ".config/kimchi/harness",
		extraEnv: { KIMCHI_TEST_HARNESS: "1", KIMCHI_E2E_REPORT_SINK: sinkPath },
	})
	return { fixture, sinkPath }
}

async function runThreeFailures(current: AcpFixture): Promise<string> {
	const sessionId = await newSession(current, current.workDir)
	for (let index = 0; index < 3; index++) {
		await prompt(current, sessionId, `${PROMPT_SEED} ${index}`)
	}
	return sessionId
}

async function stopThroughStdin(current: AcpFixture): Promise<void> {
	current.proc.stdin?.end()
	const result = await current.waitForExit()
	expect(result).toEqual({ exitCode: 0, signal: null })
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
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
			const payload = envelope[index + 1]
			if (type === "event") items.push({ type, payload })
			if (type === "log" && Array.isArray(payload.items)) {
				for (const entry of payload.items) if (isRecord(entry)) items.push({ type, payload: entry })
			}
		}
	}
	return items
}

function reportAttribute(payload: Record<string, unknown>, name: string): unknown {
	const attributes = payload.attributes
	if (!isRecord(attributes)) return undefined
	const value = attributes[name]
	if (isRecord(value) && "value" in value) return value.value
	return value
}

afterEach(async () => {
	await fixture?.stop()
	fixture = undefined
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("ACP integration — error reporting", () => {
	it("keeps the own-tool list current with the built binary", async () => {
		const directory = temporaryDirectory()
		const inventoryPath = join(directory, "tools.json")
		const extensionPath = join(directory, "tool-inventory.js")
		writeFileSync(
			extensionPath,
			`import { writeFileSync } from "node:fs"
export default (pi) => {
	pi.on("session_start", () => {
		const tools = pi.getAllTools().map((tool) => ({ name: tool.name, path: tool.sourceInfo?.path }))
		writeFileSync(${JSON.stringify(inventoryPath)}, JSON.stringify(tools), "utf8")
	})
}
`,
		)
		const { fixture: current } = await startReportingFixture("error-reporting-tool-names", "FORCE_OFF", extensionPath)
		await newSession(current, current.workDir)
		await stopThroughStdin(current)

		const tools = JSON.parse(readFileSync(inventoryPath, "utf8")) as Array<{ name: unknown; path: unknown }>
		let ownSourceCount = 0
		for (const { name, path } of tools) {
			if (typeof name !== "string" || typeof path !== "string") continue
			if (!(path.startsWith("builtin:") || path.startsWith("<inline:")) || name.startsWith("mcp__")) continue
			ownSourceCount++
			expect(OWN_TOOL_NAMES.has(name), `unlisted own-source tool: ${name}`).toBe(true)
		}
		expect(ownSourceCount).toBeGreaterThan(0)
	})

	it("sends one scrubbed bad-request event and a repeat summary with session and client identity", async () => {
		const { fixture: current, sinkPath } = await startReportingFixture("error-reporting-user-choice", "USER_CHOICE")
		const sessionId = await runThreeFailures(current)
		const request = current.fake.requests.find((entry) => entry.url.startsWith("/openai/v1/chat/completions"))
		const traceparent = request?.headers.traceparent
		expect(typeof traceparent).toBe("string")
		const traceId = typeof traceparent === "string" ? traceparent.split("-")[1] : undefined
		expect(traceId).toMatch(/^[0-9a-f]{32}$/)

		await stopThroughStdin(current)
		const items = sinkItems(sinkPath)
		const events = items.filter((item) => item.type === "event")
		expect(events).toHaveLength(1)
		expect(events[0].payload).toMatchObject({
			message: "model_request: bad_request",
			user: { id: "org-e2e" },
			contexts: {
				os: {},
				device: {},
				runtime: { name: "bun" },
				app: {},
				harness: { run_mode: "acp" },
			},
			tags: {
				scope: "model_request",
				errorCode: "bad_request",
				httpStatusCode: "400",
				sessionId,
				traceId,
				acpClient: CLIENT_NAME,
			},
		})
		if (!Array.isArray(events[0].payload.breadcrumbs)) throw new Error("missing report breadcrumbs")
		const breadcrumbs = events[0].payload.breadcrumbs as Array<{
			category?: unknown
			data?: { status?: unknown }
		}>
		expect(breadcrumbs.some((step) => step.category === "turn_started")).toBe(true)
		expect(breadcrumbs).toEqual(
			expect.arrayContaining([expect.objectContaining({ category: "model_response", data: { status: 400 } })]),
		)
		const contexts = events[0].payload.contexts as
			| { harness?: { model?: unknown; thinking_level?: unknown; turn_count?: unknown } }
			| undefined
		expect(contexts?.harness?.model).toBe("basic")
		expect(typeof contexts?.harness?.thinking_level).toBe("string")
		expect(typeof contexts?.harness?.turn_count).toBe("number")
		expect(contexts?.harness?.turn_count as number).toBeGreaterThanOrEqual(1)

		const repeats = items.filter(
			(item) => item.type === "log" && reportAttribute(item.payload, "eventType") === "repeat",
		)
		expect(repeats).toHaveLength(1)
		const summary = repeats[0].payload
		expect(summary.body).toBe("model_request: bad_request")
		expect({
			httpStatusCode: reportAttribute(summary, "httpStatusCode"),
			retryable: reportAttribute(summary, "retryable"),
			attempts: reportAttribute(summary, "attempts"),
			subagent: reportAttribute(summary, "subagent"),
			thirdPartyProvider: reportAttribute(summary, "thirdPartyProvider"),
			provider: reportAttribute(summary, "provider"),
			model: reportAttribute(summary, "model"),
			sessionModel: reportAttribute(summary, "sessionModel"),
			sessionThinkingLevel: reportAttribute(summary, "sessionThinkingLevel"),
			sessionTurnCount: reportAttribute(summary, "sessionTurnCount"),
			repeatCount: reportAttribute(summary, "repeatCount"),
		}).toEqual({
			httpStatusCode: 400,
			retryable: false,
			attempts: 1,
			subagent: false,
			thirdPartyProvider: false,
			provider: "kimchi-dev/openai",
			model: "basic",
			sessionModel: contexts?.harness?.model,
			sessionThinkingLevel: contexts?.harness?.thinking_level,
			sessionTurnCount: 3,
			repeatCount: 2,
		})
		const raw = readFileSync(sinkPath, "utf8")
		for (const seed of [PROMPT_SEED, PROVIDER_SEED, API_KEY_SEED, current.homeDir]) expect(raw).not.toContain(seed)
	})

	it("sends an own-source console rendering without its printed model name", async () => {
		const { fixture: current, sinkPath } = await startReportingFixture(
			"error-reporting-console-lines",
			"USER_CHOICE",
			undefined,
			CONSOLE_MODEL_SEED,
		)
		await runThreeFailures(current)
		await stopThroughStdin(current)

		const events = sinkItems(sinkPath).filter((item) => item.type === "event")
		expect(events).toHaveLength(1)
		if (!Array.isArray(events[0].payload.breadcrumbs)) throw new Error("missing report breadcrumbs")
		const breadcrumbs = events[0].payload.breadcrumbs as Array<{ category?: unknown; message?: unknown }>
		// Model setup reliably prints this routing warning on every fixture run:
		// [models] OpenAI model '${model.id}' matches no Responses/chat-completions routing pattern; defaulting to chat completions — update the routing tables
		expect(breadcrumbs).toContainEqual(
			expect.objectContaining({
				category: "log",
				message:
					"[models] OpenAI model '<…>' matches no Responses/chat-completions routing pattern; defaulting to chat completions — update the routing tables",
			}),
		)
		expect(readFileSync(sinkPath, "utf8")).not.toContain(CONSOLE_MODEL_SEED)
	})

	it("records a normal exit locally without sending run counts", async () => {
		const { fixture: current, sinkPath } = await startReportingFixture("error-reporting-run-counts", "USER_CHOICE")
		await newSession(current, current.workDir)
		await stopThroughStdin(current)

		const runCountsDir = join(current.homeDir, ".config", "kimchi", "harness", "report-runs")
		const files = readdirSync(runCountsDir)
		expect(files).toHaveLength(1)
		expect(JSON.parse(readFileSync(join(runCountsDir, files[0]), "utf8"))).toEqual({
			v: 1,
			account: expect.stringMatching(/^[A-Za-z0-9]{0,128}$/),
			hour: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/),
			release: expect.any(String),
			channel: expect.stringMatching(/^(release|canary|dev|unknown)$/),
			outcome: "exited",
		})
		expect(!existsSync(sinkPath) || readFileSync(sinkPath, "utf8") === "").toBe(true)
	})

	it("sends nothing when organization policy forces reporting off", async () => {
		const { fixture: current, sinkPath } = await startReportingFixture("error-reporting-force-off", "FORCE_OFF")
		await runThreeFailures(current)
		await stopThroughStdin(current)
		expect(!existsSync(sinkPath) || readFileSync(sinkPath, "utf8") === "").toBe(true)
	})

	it("holds one entry in a pending-report file while organization policy is unknown", async () => {
		const { fixture: current, sinkPath } = await startReportingFixture("error-reporting-policy-unknown")
		const sessionId = await newSession(current, current.workDir)
		await prompt(current, sessionId, PROMPT_SEED)
		await stopThroughStdin(current)
		expect(!existsSync(sinkPath) || readFileSync(sinkPath, "utf8") === "").toBe(true)
		const pendingDir = join(current.homeDir, ".config", "kimchi", "harness", "pending-reports")
		const files = readdirSync(pendingDir)
		expect(files).toHaveLength(1)
		const pending = JSON.parse(readFileSync(join(pendingDir, files[0]), "utf8")) as {
			v: number
			reports: Array<{ account: string; report: Record<string, unknown> }>
		}
		expect(pending.v).toBe(1)
		expect(pending.reports).toHaveLength(1)
		expect(pending.reports[0].account).toMatch(/^[A-Za-z0-9]{0,128}$/)
		expect(pending.reports[0].report).toMatchObject({ v: 1, site: "model_request", reason: "bad_request" })
	})
})
