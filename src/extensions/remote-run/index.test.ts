import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { withPrintGate } from "../print-mode.js"
import { DISPATCH_TO_CLOUD_AGENT_TOOL } from "./dispatch-tool.js"
import remoteRunExtension from "./index.js"
import { isRemoteRunEnabled } from "./runner.js"

vi.mock("./runner.js", () => ({
	runCloudAgent: vi.fn(),
	isRemoteRunEnabled: vi.fn(() => true),
}))

vi.mock("../agents/index.js", () => ({
	getActiveManager: vi.fn(),
}))

interface CapturedTool {
	name: string
}

interface CapturedCommand {
	description: string
	handler: (args: string, ctx: ExtensionContext) => Promise<void>
}

function makePi(): {
	pi: ExtensionAPI
	tools: CapturedTool[]
	commands: Map<string, CapturedCommand>
	handlers: Map<string, Array<() => void>>
} {
	const tools: CapturedTool[] = []
	const commands = new Map<string, CapturedCommand>()
	const handlers = new Map<string, Array<() => void>>()
	const pi = {
		registerTool: (tool: CapturedTool) => tools.push(tool),
		registerCommand: (name: string, command: CapturedCommand) => commands.set(name, command),
		registerEntryRenderer: vi.fn(),
		on: (event: string, handler: () => void) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler])
		},
	} as unknown as ExtensionAPI
	return { pi, tools, commands, handlers }
}

describe("remoteRunExtension", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(isRemoteRunEnabled).mockReturnValue(true)
	})

	it("registers nothing when remote run is disabled", () => {
		vi.mocked(isRemoteRunEnabled).mockReturnValue(false)
		const { pi, tools, commands, handlers } = makePi()
		remoteRunExtension(pi)
		expect(tools).toEqual([])
		expect(commands.size).toBe(0)
		expect(handlers.size).toBe(0)
	})

	it("registers the dispatch tool and no slash commands when enabled", () => {
		const { pi, tools, commands, handlers } = makePi()
		remoteRunExtension(pi)
		expect(tools.map((t) => t.name)).toEqual([DISPATCH_TO_CLOUD_AGENT_TOOL])
		expect([...commands.keys()]).toEqual([])
		expect(handlers.has("session_shutdown")).toBe(false)
	})

	it("registers neither the dispatch tool nor slash commands in --print runs", async () => {
		await withPrintGate({ print: true }, () => {
			const { pi, tools, commands, handlers } = makePi()
			remoteRunExtension(pi)
			expect(tools).toEqual([])
			expect([...commands.keys()]).toEqual([])
			expect(handlers.has("session_shutdown")).toBe(false)
		})
	})
})
