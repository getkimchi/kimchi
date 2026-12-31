import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { InlineExtension } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type ResourceLoaderOptions = Record<string, unknown>

const capturedLoaderOptions: ResourceLoaderOptions[] = []
/** ResourceLoaders handed to createAgentSession — the ACP adapter in front of
 *  the main loader (append content is served by the adapter, see
 *  session-resource-loader.ts). */
const capturedSessionLoaders: Array<{ getAppendSystemPrompt(): string[] }> = []

// Partial mock: keep the entire real pi-coding-agent package, but record the
// options handed to DefaultResourceLoader and stub createAgentSession. The
// wiring under test ends at the resource loader; a real session creation
// would pull in model/auth setup unrelated to the _meta → appendSystemPrompt
// thread-through.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()
	class CapturingResourceLoader extends actual.DefaultResourceLoader {
		// biome-ignore lint/suspicious/noExplicitAny: test double forwarding the real ctor options
		constructor(options: any) {
			capturedLoaderOptions.push(options as ResourceLoaderOptions)
			super(options)
		}
	}
	return {
		...actual,
		DefaultResourceLoader: CapturingResourceLoader,
		createAgentSession: async (options: NonNullable<Parameters<typeof actual.createAgentSession>[0]>) => {
			if (options.resourceLoader) capturedSessionLoaders.push(options.resourceLoader)
			// Metadata wiring remains stubbed, but the server's post-create OAuth
			// binding requires the real modelRuntime it supplied to this factory.
			return { session: { sessionId: "stubbed-session", modelRuntime: options.modelRuntime } } as never
		},
	}
})

// Stub the skill-list block: buildSkillListBlock(cwd) would otherwise
// discover the real HOME's skills and pollute the asserted prompt array (the
// block itself is the adapter's contribution appended after the _meta entries).
vi.mock("./skill-commands.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./skill-commands.js")>()
	return { ...actual, buildSkillListBlock: () => "" }
})

import { defaultSessionFactory, defaultSessionLoader, type RunAcpOptions } from "./server.js"

// Mirror of server.ts's private encodeCwdDir — the encoding is a public
// on-disk format (see its comment).
function encodeCwdDir(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

// The append content is served by the ACP adapter's getAppendSystemPrompt()
// (computed per call: configured base + the skill-list block). Reading it the
// way the session's prompt rebuild does keeps these wiring tests on the
// served contract rather than loader constructor options.
function servedAppend(index = 0): string[] {
	const loader = capturedSessionLoaders[index]
	if (!loader) throw new Error("expected createAgentSession to receive a resourceLoader")
	return loader.getAppendSystemPrompt()
}

describe("default session factory/loader _meta wiring", () => {
	let agentDir: string
	let cwd: string
	const tempDirs: string[] = []

	beforeEach(() => {
		capturedLoaderOptions.length = 0
		capturedSessionLoaders.length = 0
		agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-wiring-agent-"))
		cwd = mkdtempSync(join(tmpdir(), "kimchi-acp-wiring-cwd-"))
		tempDirs.push(agentDir, cwd)
	})

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	})

	function makeOptions(extra?: Partial<RunAcpOptions>): RunAcpOptions {
		return { extensionFactories: [], agentDir, ...extra }
	}

	it("defaultSessionFactory threads _meta['kimchi.dev'].appendSystemPrompt into the served append prompt", async () => {
		const factory = defaultSessionFactory(makeOptions())
		await factory({
			cwd,
			mcpServers: [],
			_meta: { "kimchi.dev": { appendSystemPrompt: "You are a worker under AO supervision." } },
		})
		expect(capturedLoaderOptions).toHaveLength(1)
		expect(servedAppend()).toEqual(["You are a worker under AO supervision."])
	})

	it("defaultSessionFactory appends meta content after --append-system-prompt CLI flag content", async () => {
		const factory = defaultSessionFactory(makeOptions({ appendSystemPrompt: ["cli base prompt"] }))
		await factory({
			cwd,
			mcpServers: [],
			_meta: { "kimchi.dev": { appendSystemPrompt: "meta prompt" } },
		})
		expect(capturedLoaderOptions).toHaveLength(1)
		expect(servedAppend()).toEqual(["cli base prompt", "meta prompt"])
	})

	it("defaultSessionFactory hands --system-prompt, --no-skills and --skill to the main loader", async () => {
		const factory = defaultSessionFactory(
			makeOptions({
				systemPrompt: "stage prompt",
				noSkills: true,
				explicitSkillPaths: ["/skills/stage"],
				additionalSkillPaths: ["session-skills"],
			}),
		)
		await factory({ cwd, mcpServers: [] })
		expect(capturedLoaderOptions[0]).toMatchObject({
			systemPrompt: "stage prompt",
			noSkills: true,
			additionalSkillPaths: ["/skills/stage", "session-skills"],
		})
	})

	it("defaultSessionFactory serves no append content when no meta is present (backward compat)", async () => {
		const factory = defaultSessionFactory(makeOptions())
		await factory({ cwd, mcpServers: [] })
		expect(capturedLoaderOptions).toHaveLength(1)
		// Only the adapter's skill-list block may be appended — and an empty
		// temp cwd yields no skills (the block is stubbed to "" here), so the
		// result must be empty.
		expect(servedAppend()).toEqual([])
	})

	it("defaultSessionLoader threads _meta['kimchi.dev'].appendSystemPrompt identically", async () => {
		const sessionId = "wiring-load-1"
		const sessionDir = join(agentDir, "sessions", encodeCwdDir(cwd))
		mkdirSync(sessionDir, { recursive: true })
		writeFileSync(
			join(sessionDir, `2026-05-09T00-00-00.000Z_${sessionId}.jsonl`),
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: sessionId,
				timestamp: "2026-05-09T00:00:00Z",
				cwd,
			})}\n`,
		)
		const loader = defaultSessionLoader(makeOptions())
		await loader({
			sessionId,
			cwd,
			mcpServers: [],
			_meta: { "kimchi.dev": { appendSystemPrompt: "Loaded sessions get the same prompt." } },
		})
		expect(capturedLoaderOptions).toHaveLength(1)
		expect(servedAppend()).toEqual(["Loaded sessions get the same prompt."])
	})

	it("threads additionalSkillPaths into the main resource loader options", async () => {
		const factory = defaultSessionFactory(
			makeOptions({ additionalSkillPaths: ["/tmp/private-skills-a", "/tmp/private-skills-b"] }),
		)
		await factory({ cwd, mcpServers: [] })
		expect(capturedLoaderOptions).toHaveLength(1)
		// The main loader receives the process-scoped roots exactly as passed.
		expect(capturedLoaderOptions[0].additionalSkillPaths).toEqual(["/tmp/private-skills-a", "/tmp/private-skills-b"])
	})

	it("does not invent additional skill paths when the flag is absent", async () => {
		const factory = defaultSessionFactory(makeOptions())
		await factory({ cwd, mcpServers: [] })
		expect(capturedLoaderOptions).toHaveLength(1)
		// An absent --additional-skill-paths yields an effective empty array,
		// never a fabricated root (e.g. the shared harness skills dir).
		expect(capturedLoaderOptions[0].additionalSkillPaths).toEqual([])
	})

	for (const existingFile of [true, false]) {
		it(`defaultSessionLoader adds the child observer, then the perf submit confirmer, when existingFile=${existingFile}`, async () => {
			const sessionId = `wiring-child-${existingFile}`
			const sessionDir = join(agentDir, "sessions", encodeCwdDir(cwd))
			if (existingFile) {
				mkdirSync(sessionDir, { recursive: true })
				writeFileSync(
					join(sessionDir, `2026-05-09T00-00-00.000Z_${sessionId}.jsonl`),
					`${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-05-09T00:00:00Z", cwd })}\n`,
				)
			}
			await defaultSessionLoader(makeOptions(), vi.fn(), vi.fn())({ sessionId, cwd, mcpServers: [] })
			const factories = capturedLoaderOptions.at(-1)?.extensionFactories as InlineExtension[] | undefined
			expect(factories).toHaveLength(2)
			// The confirmer closes the pre-run input phase, so it stays after every other input handler.
			expect(factories?.map((extension) => (typeof extension === "function" ? undefined : extension.name))).toEqual([
				"acp-subagents",
				"perf-submit-confirmer",
			])
			const observer = factories?.[0]
			if (!observer || typeof observer === "function") throw new Error("expected a named subagent observer")
			const on = vi.fn()
			observer.factory({ events: { on } } as never)
			expect(on).toHaveBeenCalledWith("subagents:session_created", expect.any(Function))
			expect(on).toHaveBeenCalledWith("subagents:failed", expect.any(Function))
		})
	}
})
