import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai"
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { attrsOf, fakeLaneDeps, perfTestConfig, runsOf } from "../../__mocks__/perf-lane.js"
import { perfExtension } from "./extension.js"
import { _resetPerfLaneForTests, startPerfLane } from "./lane.js"
import { perfSubmitConfirmer, perfSubmitObserver } from "./submit-mark.js"

/**
 * Runs one prompt through a real pi session (fake model) whose setup takes 10 s, calling
 * `duringSetup` 9 s in: pi already counts the run as active, but `agent_start` has not fired.
 */
async function runPrompt(
	dir: string,
	duringSetup: (session: AgentSession) => Promise<unknown>,
): Promise<Record<string, string>[]> {
	const agentDir = join(dir, "harness")
	mkdirSync(agentDir)
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "test" } }))

	const clock = { now: 0 }
	const { deps, sent } = fakeLaneDeps({ nowMs: () => clock.now })
	startPerfLane(perfTestConfig(), deps)

	let queueMessage: () => Promise<unknown> = async () => {}
	const slowSetup = (pi: ExtensionAPI) => {
		pi.on("before_agent_start", async () => {
			clock.now += 9_000
			await queueMessage()
			clock.now += 1_000
		})
	}
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir,
		noSkills: true,
		noThemes: true,
		noPromptTemplates: true,
		noContextFiles: true,
		extensionFactories: [perfSubmitObserver, slowSetup, perfExtension, perfSubmitConfirmer],
	})
	await resourceLoader.reload()
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null })
	const faux = fauxProvider()
	faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")])
	modelRuntime.registerNativeProvider(faux.provider)
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir,
		resourceLoader,
		modelRuntime,
		model: faux.getModel(),
	})
	queueMessage = () => duringSetup(session)
	try {
		await session.prompt("first prompt")
	} finally {
		session.dispose()
	}
	return runsOf(sent).map(attrsOf)
}

describe("submit mark with a message queued before agent_start", () => {
	let dir: string

	beforeEach(() => {
		vi.stubEnv("KIMCHI_SUBAGENT", "")
		vi.stubEnv("KIMCHI_PARENT_SESSION_ID", "")
		dir = mkdtempSync(join(tmpdir(), "perf-queued-input-"))
	})

	afterEach(() => {
		_resetPerfLaneForTests()
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	})

	it("reports the full setup time when nothing is queued", async () => {
		const runs = await runPrompt(dir, async () => {})
		expect(runs).toHaveLength(1)
		expect(runs[0]["perf.pre_run_setup_ms"]).toBe("10000")
	})

	it("keeps the first prompt's mark when the user queues a message", async () => {
		const runs = await runPrompt(dir, (session) => session.prompt("also do this", { streamingBehavior: "steer" }))
		expect(runs).toHaveLength(1)
		expect(runs[0]["perf.pre_run_input_ms"]).toBe("0")
		expect(runs[0]["perf.pre_run_setup_ms"]).toBe("10000")
	})

	it("keeps the first prompt's mark when an extension queues a message", async () => {
		const runs = await runPrompt(dir, (session) =>
			session.prompt("also do this", { streamingBehavior: "followUp", source: "extension" }),
		)
		expect(runs).toHaveLength(1)
		expect(runs[0]["perf.pre_run_input_ms"]).toBe("0")
		expect(runs[0]["perf.pre_run_setup_ms"]).toBe("10000")
	})
})
