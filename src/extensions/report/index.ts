import { join } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { defaultAgentDir } from "../../agent-dir.js"
import {
	isReportingConfigured,
	onFirstIssue,
	reportingGateState,
	sendUserReport,
	userReportGateState,
} from "../../reporting/report.js"
import { offerReport } from "../../reporting/report-offers.js"
import { saveReport } from "../../reporting/save-report.js"
import { sessionSnapshot } from "../../reporting/session-trail.js"
import { currentOrganizationId, gatherSystemFacts } from "../../reporting/start.js"
import { prepareNote } from "../../reporting/user-report.js"
import { isSubagent } from "../prompt-construction/prompt-enrichment.js"
import { listenToMcpStatus, type McpCounts, summarizeMcpSnapshot } from "../status/index.js"
import { registerReportCardController } from "./card-controller.js"
import { showReportCardPicker } from "./card-picker.js"
import { collectDiagnostics } from "./diagnostics.js"
import { deleteReportDraft, findReportDraft, writeReportDraft } from "./drafts.js"
import { type ReportScreenDeps, showReportScreen, UNCHECKED_SAVE_WARNING } from "./screen.js"
import { registerToolFailureOffers } from "./tool-failures.js"

export default function reportExtension(pi: ExtensionAPI): void {
	if (!isReportingConfigured() || isSubagent()) return

	let mcp: McpCounts | undefined
	try {
		listenToMcpStatus(pi, (snapshot) => {
			try {
				mcp = summarizeMcpSnapshot(snapshot)
			} catch {
				// A malformed status update simply leaves the previous counts.
			}
		})
	} catch {
		// The command remains useful when its optional MCP source is unavailable.
	}

	const agentDir = () => process.env.KIMCHI_CODING_AGENT_DIR ?? defaultAgentDir()
	const draftsDir = join(agentDir(), "report-drafts")
	const collect = (ctx: ExtensionContext) => {
		let tools: ReturnType<ExtensionAPI["getAllTools"]> = []
		try {
			tools = pi.getAllTools()
		} catch {
			// Other diagnostics remain available when tool metadata is not.
		}
		return collectDiagnostics(ctx, { mcp, tools })
	}
	const screenDeps: ReportScreenDeps = {
		prepareNote,
		collect,
		context: (ctx) => {
			let organizationId: ReturnType<typeof currentOrganizationId>
			try {
				organizationId = currentOrganizationId()
			} catch {
				// Other facts remain available when the organisation cannot be read.
			}
			let system: ReturnType<typeof gatherSystemFacts>
			try {
				system = gatherSystemFacts()
			} catch {
				// Other facts remain available when system facts cannot be read.
			}
			let snapshot: ReturnType<typeof sessionSnapshot> = {}
			try {
				snapshot = sessionSnapshot(ctx.sessionManager.getSessionId())
			} catch {
				// Other facts remain available when session facts cannot be read.
			}
			return { organizationId, system, ...snapshot }
		},
		send: (report) => sendUserReport(report),
		save: (report, unchecked) =>
			saveReport(join(agentDir(), "reports"), report, unchecked ? [UNCHECKED_SAVE_WARNING] : [], unchecked),
		gateState: userReportGateState,
		now: Date.now,
	}

	registerToolFailureOffers(pi)
	const cardController = registerReportCardController(pi, {
		draftsDir,
		gateState: reportingGateState,
		prepareNote,
		writeDraft: writeReportDraft,
		deleteDraft: deleteReportDraft,
		showScreen: showReportScreen,
		screenOptions: { deps: screenDeps },
		showPicker: showReportCardPicker,
	})

	const stopFirstIssue = onFirstIssue((issue) => {
		try {
			if (issue.site !== "model_request" || !issue.sessionId) return
			const status = issue.values.httpStatusCode
			offerReport({
				kind: "model_failure",
				sessionId: issue.sessionId,
				reason: issue.reason,
				...(typeof status === "number" ? { httpStatusCode: status } : {}),
			})
		} catch {
			// The automatic report remains authoritative if its card cannot be offered.
		}
	})
	pi.on("session_shutdown", () => {
		try {
			stopFirstIssue()
		} catch {
			// Listener cleanup must not delay shutdown.
		}
	})

	pi.registerCommand("report", {
		description: "Report a problem to the Kimchi team",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return
			try {
				const draft =
					args.length === 0
						? (cardController.openDraft(ctx) ?? findReportDraft(draftsDir, ctx.sessionManager.getSessionId()))
						: undefined
				const result = await showReportScreen(ctx, {
					initialNote: args.length > 0 ? args : (draft?.message ?? ""),
					source: "command",
					trigger: draft?.kind,
					previousSessionId: draft?.previousSessionId,
					deps: screenDeps,
				})
				if (draft) cardController.settle(draft.id, result)
			} catch {
				try {
					ctx.ui.notify("The report could not be opened.", "error")
				} catch {
					// Reporting is never allowed to break the underlying session.
				}
			}
		},
	})
}
