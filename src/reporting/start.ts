import { arch, cpus, platform, release, totalmem } from "node:os"
import { join } from "node:path"
import { defaultAgentDir } from "../agent-dir.js"
import { getEnvironmentApiKey } from "../config.js"
import { classifyVersion } from "../extensions/build-info.js"
import { readE2eSeam } from "../extensions/e2e-seam.js"
import { getOrgPolicyStatus } from "../org-policy.js"
import { startConsoleLineCapture } from "./console-lines.js"
import { type CrashInteractiveModeClass, installCrashHooks } from "./crash-hooks.js"
import { SENTRY_DSN } from "./dsn.js"
import { createReportingGate } from "./gate.js"
import { cleanClientName, cleanCommandName, cleanSystemFacts, type RunMode, type SystemFacts } from "./record.js"
import { disableReporting, initReporting } from "./report.js"
import { startReportSender } from "./sender.js"

function readSystemFact<K extends keyof SystemFacts>(system: SystemFacts, key: K, read: () => SystemFacts[K]): void {
	try {
		system[key] = read()
	} catch {
		// A system API that is unavailable leaves only its own field out.
	}
}

export function gatherSystemFacts(): SystemFacts | undefined {
	const system: SystemFacts = {}
	readSystemFact(system, "osRelease", release)
	readSystemFact(system, "cpuCount", () => cpus().length)
	readSystemFact(system, "memoryGb", () => Math.round(totalmem() / 2 ** 30))
	readSystemFact(system, "runtime", () => (typeof process.versions.bun === "string" ? "bun" : "node"))
	readSystemFact(system, "runtimeVersion", () =>
		typeof process.versions.bun === "string" ? process.versions.bun : process.versions.node,
	)
	readSystemFact(system, "uptimeSeconds", () => Math.round(process.uptime()))
	readSystemFact(system, "rssMb", () => Math.round(process.memoryUsage().rss / 2 ** 20))
	readSystemFact(system, "heapUsedMb", () => Math.round(process.memoryUsage().heapUsed / 2 ** 20))
	readSystemFact(system, "terminalColumns", () => (process.stdout.isTTY ? process.stdout.columns : undefined))
	readSystemFact(system, "terminalRows", () => (process.stdout.isTTY ? process.stdout.rows : undefined))
	return cleanSystemFacts(system)
}

export function currentOrganizationId(): string | undefined {
	try {
		const policy = getOrgPolicyStatus()
		return policy.kind === "fresh" || policy.kind === "cached" ? policy.orgId : undefined
	} catch {
		return undefined
	}
}

export function startReporting(options: {
	runMode: RunMode
	version: string
	clientName: () => string | undefined
	interactiveMode?: CrashInteractiveModeClass
	backgroundSender?: boolean
	command?: string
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
		startConsoleLineCapture()
		initReporting({
			gate: createReportingGate({ clientName: options.clientName }),
			facts: () => {
				const clientName = cleanClientName(options.clientName())
				const command = cleanCommandName(options.command)
				const system = gatherSystemFacts()
				return {
					version: options.version,
					channel,
					os: platform(),
					arch: arch(),
					runMode: options.runMode,
					...(clientName !== undefined ? { clientName } : {}),
					...(command !== undefined ? { command } : {}),
					...(system !== undefined ? { system } : {}),
				}
			},
			pendingDir: join(process.env.KIMCHI_CODING_AGENT_DIR ?? defaultAgentDir(), "pending-reports"),
			runCountsDir: join(process.env.KIMCHI_CODING_AGENT_DIR ?? defaultAgentDir(), "report-runs"),
			release: options.version,
			channel,
			...(options.backgroundSender === false
				? {}
				: { startSender: () => void startReportSender({ apiKey: getEnvironmentApiKey() }) }),
			loadDestination: async (canSend) => {
				const { createSentryDestination } = await import("./sentry.js")
				return createSentryDestination({
					dsn,
					release: options.version,
					environment: channel,
					canSend,
					organizationId: currentOrganizationId,
					...(sinkPath !== undefined ? { sinkPath } : {}),
				})
			},
		})
	} catch {
		disableReporting()
	}
}
