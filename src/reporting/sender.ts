// The detached sender needs spawn's unref handle rather than an awaited exec result.
import { type SpawnOptions, spawn } from "node:child_process"
import { basename } from "node:path"
import { readE2eSeam } from "../extensions/e2e-seam.js"

export interface ReportSenderChild {
	on(event: "error", listener: (error: Error) => void): unknown
	unref(): void
}

export interface ReportSenderOptions {
	/** The API key that start-up removed from the environment, if there was one. */
	apiKey?: string
	/** Defaults to process.execPath. */
	execPath?: string
	/** Defaults to process.env. */
	env?: NodeJS.ProcessEnv
	/** Defaults to node:child_process spawn. */
	spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ReportSenderChild
}

/** The private first argument that routes the binary to the background sender. */
export const REPORT_SENDER_ARG = "report-sender"

/** Starts the detached background sender. Returns true when a start was attempted. Never throws. */
export function startReportSender(options: ReportSenderOptions = {}): boolean {
	try {
		if (readE2eSeam("KIMCHI_E2E_REPORT_SENDER") === "off") return false
		const execPath = options.execPath ?? process.execPath
		const executable = basename(execPath)
			.toLowerCase()
			.replace(/\.exe$/, "")
		// Only the compiled binary can route the private sender subcommand.
		if (executable === "bun" || executable === "node") return false
		const env = {
			...(options.env ?? process.env),
			...(typeof options.apiKey === "string" && options.apiKey.length > 0 ? { KIMCHI_API_KEY: options.apiKey } : {}),
		}
		const child = (options.spawn ?? spawn)(execPath, [REPORT_SENDER_ARG], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			env,
		})
		// An asynchronous spawn failure must not become an unhandled error event.
		child.on("error", () => {})
		child.unref()
		return true
	} catch {
		return false
	}
}
