import { arch, platform } from "node:os"
import { join } from "node:path"
import { defaultAgentDir } from "../agent-dir.js"
import { classifyVersion } from "../extensions/build-info.js"
import { readE2eSeam } from "../extensions/e2e-seam.js"
import { type CrashInteractiveModeClass, installCrashHooks } from "./crash-hooks.js"
import { SENTRY_DSN } from "./dsn.js"
import { createReportingGate } from "./gate.js"
import { cleanClientName, type RunMode } from "./record.js"
import { disableReporting, initReporting } from "./report.js"

export function startReporting(options: {
	runMode: RunMode
	version: string
	clientName: () => string | undefined
	interactiveMode?: CrashInteractiveModeClass
}): void {
	try {
		installCrashHooks({ interactiveMode: options.interactiveMode })
		const sinkPath = readE2eSeam("KIMCHI_E2E_REPORT_SINK")
		const classified = classifyVersion(options.version)
		const channel = options.version === "0.0.0" ? "dev" : classified.channel
		const dsn = sinkPath === undefined ? SENTRY_DSN : "http://public@localhost/1"
		if (dsn === undefined || (sinkPath === undefined && channel !== "release" && channel !== "canary")) {
			disableReporting()
			return
		}
		initReporting({
			gate: createReportingGate({ clientName: options.clientName }),
			facts: () => {
				const clientName = cleanClientName(options.clientName())
				return {
					version: options.version,
					channel,
					os: platform(),
					arch: arch(),
					runMode: options.runMode,
					...(clientName !== undefined ? { clientName } : {}),
				}
			},
			pendingDir: join(process.env.KIMCHI_CODING_AGENT_DIR ?? defaultAgentDir(), "pending-reports"),
			loadDestination: async (canSend) => {
				const { createSentryDestination } = await import("./sentry.js")
				return createSentryDestination({
					dsn,
					release: options.version,
					environment: channel,
					canSend,
					...(sinkPath !== undefined ? { sinkPath } : {}),
				})
			},
		})
	} catch {
		disableReporting()
	}
}
