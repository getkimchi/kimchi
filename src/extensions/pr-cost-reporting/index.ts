import { mkdir } from "node:fs/promises"
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent"
import { Text } from "@earendil-works/pi-tui"
import { readOutboxStatus } from "@getkimchi/kimchi-bridge/ledger"
import {
	dueLimitNotices,
	readReportingState,
	takeLimitNotices,
	takeReportingNotice,
} from "@getkimchi/kimchi-bridge/reconcile"
import { prReportingConsentAgentDir } from "../../agent-dir.js"
import { hasPrReportingConflict, inspectPrReportingConsent } from "../../config.js"
import { IS_ACP_MODE } from "../../modes/acp/state.js"
import { isTelemetryEnabled } from "../../telemetry-policy.js"
import { readReconciliationStatus, reconciliationHealth } from "../work-attribution/reconcile-status.js"
import {
	reconciliationStartedAt,
	requestWorkReconciliation,
	subscribeReportingReconciliation,
} from "../work-attribution/reconcile-supervisor.js"
import { WORK_CHANGED_EVENT, WORK_STATE_REQUEST_EVENT, type WorkStateRequest } from "../work-attribution.js"
import { uploadSkipReason } from "./automation.js"
import {
	type ConsentMigrationOutcome,
	choosePrReportingConsent,
	reconcilePrReportingConsent,
	settlePrReportingConsent,
} from "./consent-migration.js"
import { effectivePrReportingConsent, prReportingConsentHeld, prReportingEnforcement } from "./policy.js"
import { limitNoticeTexts, statusText } from "./status.js"

const ARGUMENT_COMPLETIONS = [
	{ value: "on", label: "on", description: "Report PR costs to your account" },
	{ value: "off", label: "off", description: "Pause reporting and retain pending uploads" },
	{ value: "status", label: "status", description: "Show the setting, queued reports and problems" },
]

const CONFLICT_WARNING =
	"Stored PR-reporting consent choices conflict. Reporting is paused. Run /pr-reporting on|off to choose explicitly."
const ACTIVATION_WARNING =
	"PR reporting activation is waiting for valid local enforcement state. Existing pending events are being held."

/** Where consent is reconciled: the default agent directory, whichever one the session runs in. */
function consentAgentDir(): string {
	return prReportingConsentAgentDir(getAgentDir())
}

async function migrateReportingConsent(): Promise<ConsentMigrationOutcome> {
	const agentDir = consentAgentDir()
	// A session given another agent directory can be the first to need the default one, and the
	// legacy state cannot be read or written in a directory that does not exist.
	if (agentDir !== getAgentDir()) await mkdir(agentDir, { recursive: true, mode: 0o700 }).catch(() => {})
	return reconcilePrReportingConsent(agentDir)
}

/**
 * True while the live consent read answers "off" only because it cannot vouch for the stored
 * choice. The library writes the answer it is given into state.json on every queue write, and a
 * later start would read that "off" as a choice made elsewhere, so the session leaves the
 * reporting channel out of a pass while this holds. The answer is "off" then, so no upload is
 * skipped that would have run.
 */
function consentHeld(): boolean {
	return prReportingConsentHeld(undefined, consentAgentDir())
}

export default function prCostReportingExtension(pi: ExtensionAPI): void {
	// A custom entry preserves other startup notices and stays out of model context.
	pi.registerEntryRenderer<string>("pr-cost-reporting-notice", (entry, _options, theme) =>
		typeof entry.data === "string" ? new Text(theme.fg("dim", entry.data), 1, 0) : undefined,
	)

	let context: ExtensionContext | undefined
	/** CI, print, JSON and benchmark runs keep local attribution but never upload. */
	let skipReason: string | undefined
	let started = false
	let activeKey = ""
	let stop: (() => Promise<void>) | undefined
	let draining = Promise.resolve()
	/** Runs once per process; the config key it seeds is the migration's completion mark. */
	let consentMigration: Promise<ConsentMigrationOutcome> | undefined

	async function reportingEnabled(): Promise<boolean> {
		try {
			const state = await readReportingState(getAgentDir())
			const ctx = context
			if (ctx?.hasUI && state.enabled && state.followsTelemetry && !state.defaultNoticeShown)
				if (await takeReportingNotice(getAgentDir())) {
					const text =
						"PR costs are reported to your account (repository/PR details and request/billing IDs). Turn off with /pr-reporting off."
					// Studio shows notifications but not custom entries.
					if (IS_ACP_MODE) ctx.ui.notify(text, "info")
					else pi.appendEntry("pr-cost-reporting-notice", text)
				}
			const due = dueLimitNotices(state)
			if (ctx?.hasUI && (due.repositories.length || due.pauses.length))
				for (const text of limitNoticeTexts(await takeLimitNotices(getAgentDir()))) ctx.ui.notify(text, "warning")
			return state.enabled
		} catch (error) {
			console.error(
				`kimchi: could not read PR reporting state: ${error instanceof Error ? error.message : String(error)}`,
			)
			return false
		}
	}

	function synchronize(ctx = context): void {
		if (!started || !ctx) return
		const request: WorkStateRequest = {}
		pi.events.emit(WORK_STATE_REQUEST_EVENT, request)
		const next = request.current?.ctx ?? ctx
		const key = JSON.stringify([next.cwd, next.sessionManager.getSessionId()])
		if (activeKey && activeKey !== key && stop) {
			draining = Promise.all([draining, stop()]).then(() => {})
			stop = undefined
		}
		context = next
		activeKey = key
		// Sessions that never upload (CI, print or JSON mode, benchmarks) skip the pass; the next interactive
		// session builds the same reports from the same journals.
		if (request.tracking && request.current && !skipReason) {
			// Read at every pass: a held consent skips the reporting channel for that pass only.
			stop ??= subscribeReportingReconciliation(() => (consentHeld() ? undefined : context?.cwd))
		} else if (stop) {
			draining = Promise.all([draining, stop()]).then(() => {})
			stop = undefined
		}
	}
	pi.events.on(WORK_CHANGED_EVENT, () => synchronize())

	pi.on("session_start", async (event, ctx) => {
		consentMigration ??= migrateReportingConsent()
		const pending = consentMigration
		const migration = await pending
		if (migration === "error" && consentMigration === pending) consentMigration = undefined
		if (
			prReportingEnforcement() &&
			(migration === "error" || migration === "conflict" || migration === "blocked") &&
			consentHeld() &&
			event.reason !== "resume" &&
			ctx.hasUI
		) {
			ctx.ui.notify(ACTIVATION_WARNING, "warning")
		}
		if (
			(migration === "conflict" || migration === "blocked") &&
			!prReportingEnforcement() &&
			event.reason !== "resume" &&
			ctx.hasUI
		)
			ctx.ui.notify(CONFLICT_WARNING, "warning")
		started = true
		skipReason = uploadSkipReason(ctx.mode)
		synchronize(ctx)
		// Studio drops notifications for a session it has not registered yet, so it gets the notice after a turn.
		if (stop && !IS_ACP_MODE) await reportingEnabled()
	})

	pi.on("agent_end", (_event, ctx) => {
		// Disk reads must not hold turn completion or the dialogs waiting for idle.
		draining = draining.then(async () => {
			if (!started) return
			// A choice that could not be settled at start or by its command is retried here, before
			// the pass this turn requests.
			const migration = await settlePrReportingConsent(consentAgentDir())
			if (
				prReportingEnforcement() &&
				(migration === "error" || migration === "conflict" || migration === "blocked") &&
				consentHeld() &&
				ctx.hasUI
			)
				ctx.ui.notify(ACTIVATION_WARNING, "warning")
			if (migration === "conflict" && !prReportingEnforcement() && ctx.hasUI) ctx.ui.notify(CONFLICT_WARNING, "warning")
			if (stop && (await reportingEnabled())) requestWorkReconciliation()
		})
	})

	pi.on("session_shutdown", async () => {
		started = false
		await Promise.all([draining, stop?.()])
		stop = undefined
		context = undefined
	})

	pi.registerCommand("pr-reporting", {
		description: "PR cost reporting: on, off, or status (defaults to the SaaS telemetry setting)",
		getArgumentCompletions: (prefix) =>
			ARGUMENT_COMPLETIONS.filter((item) => item.value.startsWith(prefix.trimStart().toLowerCase())),
		handler: async (args, ctx) => {
			const command = args.trim() || "status"
			if (!["on", "off", "status"].includes(command)) {
				ctx.ui.notify("Usage: /pr-reporting on|off|status", "info")
				return
			}
			try {
				if (command === "on" || command === "off") {
					const enforcement = prReportingEnforcement()
					if (enforcement) {
						if (command === "on" && enforcement === "on" && started && stop) requestWorkReconciliation()
						ctx.ui.notify(
							`PR reporting is ${enforcement === "on" ? "enabled" : "disabled"} by your organization's Cost to PR attribution policy. The saved preference is unchanged.`,
							"info",
						)
						return
					}
					const result = await choosePrReportingConsent(consentAgentDir(), command)
					if (result !== "synchronized") {
						if (hasPrReportingConflict()) {
							ctx.ui.notify(CONFLICT_WARNING, "warning")
							return
						}
						throw new Error("PR reporting choice could not be applied")
					}
					if (command === "on" && started && stop) requestWorkReconciliation()
					if (command === "on") {
						ctx.ui.notify(
							"PR reporting on. Kimchi will send observed usage, work and repository/PR metadata, request and billing IDs, timestamps, and matching evidence to your account. Prompts, plan contents, local paths, and file contents stay local. Delivery runs in the background.",
							"info",
						)
					} else {
						ctx.ui.notify(
							"PR reporting off. Pending uploads are paused and retained locally. Previously accepted reports remain on the server.",
							"info",
						)
					}
				} else {
					await consentMigration
					// The same read the upload path makes, so the status cannot say enabled while uploads are held.
					const { consent, hold, stored } = inspectPrReportingConsent(undefined, consentAgentDir())
					const enforcement = prReportingEnforcement()
					const effectiveConsent = effectivePrReportingConsent(undefined, consentAgentDir())
					if (!enforcement && hasPrReportingConflict()) ctx.ui.notify(CONFLICT_WARNING, "warning")
					const now = Date.now()
					const startedAt = reconciliationStartedAt()
					const reconciliationStatus = readReconciliationStatus(getAgentDir())
					const health = reconciliationHealth(reconciliationStatus, startedAt, now)
					const status = statusText(
						await readReportingState(getAgentDir()),
						uploadSkipReason(ctx.mode),
						now,
						readOutboxStatus(getAgentDir()),
						// The config key wins once it exists; before that the legacy state.json
						// value is the only recorded choice.
						(consent || enforcement) && {
							value: effectiveConsent ?? "off",
							telemetryEnabled: isTelemetryEnabled(),
							paused: stored && (hold === "pending" || hold === "mismatch") ? { stored, hold } : undefined,
							enforcement: effectiveConsent === enforcement ? enforcement : undefined,
							enforcementError:
								enforcement && effectiveConsent !== enforcement
									? "PR reporting activation is waiting for valid local enforcement state. Existing pending events are being held."
									: undefined,
						},
						{
							status: reconciliationStatus,
							...health,
							running: startedAt !== undefined,
						},
					)
					ctx.ui.notify(status.text, status.warning ? "warning" : "info")
				}
			} catch (error) {
				console.error(`kimchi: PR reporting command failed: ${error instanceof Error ? error.message : String(error)}`)
				ctx.ui.notify("PR reporting state could not be saved or read. Existing reports were retained.", "warning")
			}
		},
	})
}
