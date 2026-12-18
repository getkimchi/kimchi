import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { ALLOWED_CUSTOM_MESSAGE_CONTENT, DECLARED_CUSTOM_MESSAGE_TYPES, WITHHELD_TOOL_NAMES } from "./conversation.js"

const sourceRoot = join(__dirname, "../..")
const extensionRoot = join(sourceRoot, "extensions")

function sourceFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name)
		if (entry.isDirectory()) return sourceFiles(path)
		return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : []
	})
}

const reportDirectory = join(extensionRoot, "report")
const productionFiles = sourceFiles(sourceRoot).filter((path) => !path.startsWith(reportDirectory))

describe("conversation source registries", () => {
	it("keeps declared custom-message types complete against src", () => {
		const sources = productionFiles.map((path) => readFileSync(path, "utf8")).join("\n")
		const declared = new Set<string>()
		for (const match of sources.matchAll(/customType:\s*["']([a-z][a-z0-9_.:-]{0,49})["']/g)) {
			declared.add(match[1])
		}
		for (const match of sources.matchAll(
			/(?:CUSTOM_TYPE|CUSTOM_ENTRY_TYPE|MESSAGE_TYPE)\s*=\s*["']([a-z][a-z0-9_.:-]{0,49})["']/g,
		)) {
			declared.add(match[1])
		}
		for (const customType of ALLOWED_CUSTOM_MESSAGE_CONTENT) expect(declared, customType).toContain(customType)
		const missing = [...declared].filter((customType) => !DECLARED_CUSTOM_MESSAGE_TYPES.has(customType))
		expect(missing).toEqual([])
	})

	it("withholds every memory, subagent, and session tool registered by name", () => {
		const registered = new Set<string>()
		const files = ["memory", "agents", "session-messages", "past-sessions"].flatMap((directory) =>
			sourceFiles(join(extensionRoot, directory)),
		)
		for (const path of files) {
			const source = readFileSync(path, "utf8")
			for (const match of source.matchAll(
				/\bpi\.registerTool\(\s*(?:defineTool\()?\s*\{\s*name:\s*["']([^"']+)["']/g,
			)) {
				registered.add(match[1])
			}
		}
		for (const path of [join(extensionRoot, "memory/tools.ts")]) {
			const source = readFileSync(path, "utf8")
			for (const match of source.matchAll(/\bname:\s*["'](save_memory|memory_search)["']/g)) {
				registered.add(match[1])
			}
		}
		for (const toolName of registered) expect(WITHHELD_TOOL_NAMES.has(toolName), toolName).toBe(true)
		expect([...registered]).toEqual(
			expect.arrayContaining([
				"memory_search",
				"save_memory",
				"Agent",
				"get_subagent_result",
				"resume_subagent",
				"steer_subagent",
				"list_agents",
				"message_agent",
				"watch_session",
				"read_session",
				"list_past_sessions",
			]),
		)
	})
})
