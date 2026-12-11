/** Tool categories shared by row counts and the quiet-work status line. Pure, so any module can import it. */

export type Category =
	| "file"
	| "pattern"
	| "directory"
	| "edit"
	| "command"
	| "web-fetch"
	| "web-search"
	| "agent"
	| "operation"

const BASH_DIRECTORY_CMDS = new Set(["ls", "fd", "find"])
const BASH_PATTERN_CMDS = new Set(["grep", "rg"])
const BASH_FILE_CMDS = new Set(["cat", "head", "tail", "read"])

export function classifyTool(toolName: string, args: Record<string, unknown>): Category {
	switch (toolName) {
		case "read":
			return "file"
		case "grep":
		case "find":
			return "pattern"
		case "ls":
			return "directory"
		case "write":
		case "edit":
		case "multiedit":
		case "lsp_rename":
			return "edit"
		case "web_fetch":
			return "web-fetch"
		case "web_search":
			return "web-search"
		case "Agent":
		case "subagent":
			return "agent"
		case "bash": {
			const command = typeof args.command === "string" ? args.command.trim() : ""
			const firstWord = /^\S*/.exec(command)?.[0] ?? ""
			if (BASH_DIRECTORY_CMDS.has(firstWord)) return "directory"
			if (BASH_PATTERN_CMDS.has(firstWord)) return "pattern"
			if (BASH_FILE_CMDS.has(firstWord)) return "file"
			return "command"
		}
		default:
			return "operation"
	}
}
