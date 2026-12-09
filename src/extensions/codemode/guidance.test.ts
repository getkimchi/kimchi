import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setToolGateSession } from "../../settings-watcher.js"
import { createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { CODEMODE_SELECTION_GUIDANCE, createGuidedCodemodeExtension } from "./guidance.js"

function codemodeDescription(): string | undefined {
	const mock = createExtensionApi()
	createGuidedCodemodeExtension()(mock.api)
	const codemode = mock.getRegisteredTool("codemode")
	// Registered default-active: kimchi owns the default, independent of
	// ferment's idle-profile snapshot (which a disabled ferment resource
	// never applies).
	expect(codemode.defaultActive).toBe(true)
	return codemode.prepareLoadout?.({
		declared: [],
		callable: [],
		registered: [],
		getExposure: () => "direct",
		getNamespace: () => undefined,
		getPromptGuidelines: () => [],
	})?.descriptions?.codemode
}

it("prepends the selection rule to Pi's generated codemode description", () => {
	const description = codemodeDescription()
	expect(description?.startsWith(`${CODEMODE_SELECTION_GUIDANCE}\n\n`)).toBe(true)
	expect(description).toContain("Run JavaScript that calls other tools")
})

it("steers filtering and mechanical chains to codemode, independent full-result calls to direct tools", () => {
	expect(CODEMODE_SELECTION_GUIDANCE).toContain("filter large results")
	expect(CODEMODE_SELECTION_GUIDANCE).toContain("chain calls whose arguments depend on earlier results")
	expect(CODEMODE_SELECTION_GUIDANCE).toContain("call tools directly in one turn")
	// No worked example script: it cost ~250 tokens per request without moving adoption.
	expect(codemodeDescription()).not.toContain("const hits")
	// A chaining script has to parse grep output; the format is stated instead.
	expect(CODEMODE_SELECTION_GUIDANCE).toContain("`path:line: text`")
})

it("asks for a purpose line in every script, not as an optional extra", () => {
	expect(CODEMODE_SELECTION_GUIDANCE).toContain(
		"Start every script with a purpose line: `// @description: <short purpose>` (one line, maximum 120 characters).",
	)
	expect(CODEMODE_SELECTION_GUIDANCE).not.toContain("Optional purpose")
})

it("places required @options before the purpose in model-facing guidance", () => {
	expect(CODEMODE_SELECTION_GUIDANCE).toContain(
		"Source order: `@options` when used → `// @description: <short purpose>` → executable code.",
	)
})

describe("defaultTools exclusion (session_start)", () => {
	let projectDir: string

	function seedProjectSettings(settings: Record<string, unknown>): void {
		mkdirSync(join(projectDir, ".pi"), { recursive: true })
		writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify(settings))
		setToolGateSession(projectDir, true)
	}

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "kimchi-codemode-gate-"))
	})

	afterEach(() => {
		rmSync(projectDir, { recursive: true, force: true })
		// Repoint the gate at a directory with no project layer so later
		// isDefaultToolEnabled lookups in this worker read global settings only.
		setToolGateSession(join(tmpdir(), "codemode-gate-reset"), false)
	})

	it("deactivates the registration-activated tool when defaultTools excludes it", async () => {
		seedProjectSettings({ defaultTools: ["-codemode"] })
		const { api, emit } = createExtensionApi()
		createGuidedCodemodeExtension()(api)
		// Pi force-activates extension tools past the defaultTools filter, so
		// the tool is active after registration; the session_start pass must
		// honor the `-codemode` exclusion.
		expect(api.getActiveTools()).toContain("codemode")
		await emit("session_start", {}, {} as never)
		expect(api.getActiveTools()).not.toContain("codemode")
	})

	it("keeps the tool active when defaultTools names it", async () => {
		seedProjectSettings({ defaultTools: ["+codemode"] })
		const { api, emit } = createExtensionApi()
		createGuidedCodemodeExtension()(api)
		await emit("session_start", {}, {} as never)
		expect(api.getActiveTools()).toContain("codemode")
	})
})

describe("PI_CODEMODE_MAX_WORKERS propagation", () => {
	let started: string[]
	let executions: Promise<AgentToolResult<unknown>>[]
	let releaseHeld: () => void

	beforeEach(() => {
		started = []
		executions = []
		releaseHeld = () => {}
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", undefined)
	})

	afterEach(async () => {
		releaseHeld()
		await Promise.allSettled(executions)
		vi.unstubAllEnvs()
	})

	function startScripts(count: number): void {
		const mock = createExtensionApi()
		createGuidedCodemodeExtension()(mock.api)
		const codemode = mock.getRegisteredTool("codemode")
		const held = new Promise<void>((resolve) => {
			releaseHeld = () => resolve()
		})
		const hold: ExtensionToolContext["tools"][number] = {
			name: "hold",
			label: "hold",
			description: "Hold the script open until the test releases it",
			parameters: Type.Object({}),
			async execute(toolCallId) {
				started.push(toolCallId)
				await held
				return { content: [{ type: "text", text: "released" }], details: {} }
			},
		}
		const ctx = { ...createToolContext(), tools: [hold] }
		let nestedCalls = 0
		ctx.executeTool = vi.fn(async (name) => {
			const id = `nested-${++nestedCalls}`
			const result = await hold.execute(id, {})
			return { toolCall: { type: "toolCall" as const, id, name, arguments: {} }, result, isError: false }
		})
		for (let index = 0; index < count; index++) {
			executions.push(
				codemode.execute(`codemode-${index}`, { code: "await tools.hold({})" }, undefined, undefined, ctx),
			)
		}
	}

	it("defaults to two workers when the variable is unset", async () => {
		startScripts(3)
		await vi.waitFor(() => expect(started).toHaveLength(2), { timeout: 10_000 })
		// The third script cannot enter hold while the first two retain their workers.
		expect(started).toHaveLength(2)
		releaseHeld()
		const results = await Promise.all(executions)
		expect(results.every((result) => !result.isError)).toBe(true)
	}, 20_000)

	it("passes the variable through the guided tool to Pi's executor", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "4")
		startScripts(4)
		await vi.waitFor(() => expect(started).toHaveLength(4), { timeout: 10_000 })
		releaseHeld()
		const results = await Promise.all(executions)
		expect(results.every((result) => !result.isError)).toBe(true)
	}, 20_000)
})
