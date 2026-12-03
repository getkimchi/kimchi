import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { waitForBashParser } from "../bash-parser-startup.js"
import { notifyUser } from "../utils/notify-user.js"
import { BashParserInitError } from "./permissions/bash-parser.js"

// Startup does not wait for the parser load. Agent runs and `!` commands wait
// here, so permission checks never see a parser that is still loading.
export function bashParserGateExtension(pi: ExtensionAPI): void {
	// The artifact recorder parses at tool_execution_start, before tool_call,
	// so the run must wait before it starts.
	pi.on("before_agent_start", async (_event, ctx) => {
		try {
			await waitForBashParser()
		} catch (error) {
			if (!(error instanceof BashParserInitError)) throw error
			notifyUser(ctx, error.message, "error")
			ctx.abort()
		}
	})

	pi.on("user_bash", async () => {
		try {
			await waitForBashParser()
			return undefined
		} catch (error) {
			if (!(error instanceof BashParserInitError)) throw error
			return { result: { output: error.message, exitCode: 1, cancelled: false, truncated: false } }
		}
	})
}
