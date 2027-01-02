// CLI logic — imported dynamically by entry.ts after PI_PACKAGE_DIR is set.
// All static imports here (extensions, pi-mono) are safe because the env is already configured.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
	AgentSession,
	type ExtensionAPI,
	InteractiveMode,
	parseArgs as parsePiArgs,
} from "@earendil-works/pi-coding-agent"
import piWorkflowsExtension from "@kimchi-dev/kimchi-workflows/extension"
import { resolveAuxiliaryFilesDir } from "./auxiliary-files/resolver.js"
import { startBashParserInit } from "./bash-parser-startup.js"
import {
	applyDebugPromptsOptOut,
	dropRetiredMultiModelArg,
	extractCliApiKey,
	getCliModeArg,
	getParsedCliArgs,
	hasPrintFlag,
	isCliAtFileArg,
	isExperimentalFeaturesArg,
	isHelpOrVersionArgs,
	isTerminalUiMode,
	normalizeBooleanFlagArgs,
	normalizeResumeIdArgs,
	populateCliArgs,
	printReviewRequiredError,
	resolveAdditionalSkillPaths,
	type SessionResourceFlags,
	stripAdditionalSkillsPathsArg,
	stripExperimentalFeaturesArg,
} from "./cli-args.js"
import { FERMENT_V2_EXTENSION_FACTORIES, FERMENT_V3_EXTENSION_FACTORIES } from "./cli-ferment-extensions.js"
import { applyPostMainInfrastructureExitPolicy } from "./cli-infrastructure-exit.js"
import { applyPostMainRunOutcomeExitPolicy } from "./cli-run-outcome-exit.js"
import { dispatchSubcommand } from "./commands/dispatch.js"
import { isKnownCommand } from "./commands/registry.js"
import { installExtensionErrorReporting } from "./extension-error-reporting.js"
import { createGuidedCodemodeExtension } from "./extensions/codemode/guidance.js"
import { nameExtensions } from "./extensions/extension-names.js"
import { installForeignSessionPatches } from "./foreign-session-patch.js"
import { installModelTableRenderer } from "./model-selector-table.js"
import { installOneShotCustomMessageGuard } from "./one-shot-custom-message-guard.js"
import { pinProjectTrustResolution } from "./project-scope-trust.js"
import { resolvePreMainProjectTrustResolutionWithOverrides } from "./project-trust.js"
import { installThinkingLevelAdvisor } from "./thinking-selection.js"
// IMPORTANT: must be first local import — patches InteractiveMode.prototype
// before any module can construct an InteractiveMode instance.
import "./login-command-patch.js"
// Patches InteractiveMode.prototype so a broken pipe (EPIPE/ECONNRESET) from a
// child process does not crash the CLI. Load early for the same reason as above.
import "./uncaught-epipe-patch.js"
import "./paste-to-editor-patch.js"
import { applyPiTelemetryPatch } from "./pi-telemetry-patch.js"
import "./session-selector-adapter.js"
import { COST_PER_PR_RESOURCE_ID } from "@getkimchi/kimchi-bridge/reconcile"
import { defaultAgentDir } from "./agent-dir.js"
import { installAgentDirCredentials } from "./auth/agent-dir-credentials.js"
import { loginAuthPath, resolveGatewayCredentials } from "./auth/gateway-credentials.js"
import { installOrgPolicyLifecycle, OrgPolicyLifecycle } from "./auth/org-policy-lifecycle.js"
import {
	captureApiKeyFromEnvironment,
	DEFAULT_SKILL_PATHS,
	ensureBuiltinCodemodeDisabled,
	ensureBuiltinMcpDisabled,
	ensureCacheWarmingDefault,
	ensureHideThinkingBlockDefault,
	ensureQuietStartupDefault,
	firstRunSettingsDefaults,
	getApiKeyMismatchWarning,
	loadConfig,
	readTelemetryConfig,
	syncWheelScrollToPiSettings,
	upgradeLegacyRetrySettings,
	writeApiKey,
	writeMigrationState,
	writeSkillPaths,
} from "./config.js"
import { isBunBinary } from "./env.js"
import { discoverEnvironmentModels, installEnvironmentModels, installRuntimeApiKeyGuard } from "./environment-models.js"
import activityExtension from "./extensions/activity.js"
import idleGcExtension from "./extensions/adaptive-gc.js"
import { createAdditionalSkillRootsExtension } from "./extensions/additional-skill-roots.js"
import { installAgentEndWillRetryPatch } from "./extensions/agent-end-will-retry.js"
import agentsExtension from "./extensions/agents/index.js"
import { WEB_TOOL_MANAGED_FACTORIES } from "./extensions/agents/manager/subagent-web-tools.js"
import agentsRulesExtension from "./extensions/agents-rules/index.js"
import createApiKeyWarningExtension from "./extensions/api-key-warning.js"
import { artifactRecorderExtension } from "./extensions/artifacts/recorder.js"
import assistantPrefixExtension from "./extensions/assistant-prefix.js"
import { installAutoModelAdapters } from "./extensions/auto-model/adapters.js"
import { forceBenchmarkProviderRetriesOff } from "./extensions/auto-model/benchmark-bypass.js"
import autoModelRoutingExtension from "./extensions/auto-model/index.js"
import autoUpdateSettingsExtension from "./extensions/auto-update-settings.js"
import backgroundUpdateExtension from "./extensions/background-update.js"
import bashControlExtension from "./extensions/bash-background/bash-control-extension.js"
import { bashBackgroundExtension } from "./extensions/bash-background/index.js"
import { setBackgroundRunsPermitted } from "./extensions/bash-background/session-policy.js"
import { coupleBashControlToolArg } from "./extensions/bash-background/tool-coupling.js"
import bashHooksAdapterExtension from "./extensions/bash-hooks-adapter.js"
import bashTimeoutGuidanceExtension from "./extensions/bash-timeout-guidance.js"
import bashToolGuardExtension from "./extensions/bash-tool-guard.js"
import behavioursExtension from "./extensions/behaviours/index.js"
import budgetCommandExtension from "./extensions/billing/command.js"
import { refreshBillingStatusFromConfig } from "./extensions/billing/status.js"
import branchCommandExtension from "./extensions/branch-command.js"
import bugReportDestinationExtension from "./extensions/bug-report.js"
import buildInfoExtension from "./extensions/build-info.js"
import cacheSummaryExtension from "./extensions/cache-summary.js"
import christmasExtension from "./extensions/christmas/index.js"
import claudeCodeHooksAdapter from "./extensions/claude-code-hook-adapter/index.js"
import claudeCodeSkillsExtension from "./extensions/claude-code-skills/index.js"
import clipboardImageExtension from "./extensions/clipboard-image.js"
import compactionResilienceExtension from "./extensions/compaction-resilience.js"
import contextAssemblyExtension from "./extensions/context-assembly.js"
import customizeStatusLineExtension from "./extensions/customize-status-line-command.js"
import daemonExtension from "./extensions/daemon/index.js"
import dapExtension from "./extensions/dap.js"
import documentIntakeExtension from "./extensions/documents/intake.js"
import { setExperimentalFeaturesEnabled } from "./extensions/experimental.js"
import explorationGuardExtension from "./extensions/exploration-guard.js"
import factoriesExtension, { FACTORIES_RESOURCE_ID } from "./extensions/factories/index.js"
import feedbackExtension from "./extensions/feedback/index.js"
import helpExtension from "./extensions/help.js"
import hiddenToolGuidanceExtension from "./extensions/hidden-tool-guidance.js"
import hideThinkingExtension from "./extensions/hide-thinking.js"
import ideAdapterExtension from "./extensions/ide-adapter/index.js"
import imagePayloadBudgetExtension from "./extensions/image-payload-budget.js"
import infrastructureBreakerExtension from "./extensions/infrastructure-breaker.js"
import inputHistoryExtension from "./extensions/input-history.js"
import {
	applyInteractiveErrorSurfacePatch,
	default as interactiveErrorSurfaceExtension,
} from "./extensions/interactive-error-surface.js"
import { applyInteractiveModelSessionPatch } from "./extensions/interactive-model-session.js"
import { applyInteractiveUserBashPatch } from "./extensions/interactive-user-bash.js"
import { applyInteractiveWorkingIndicatorPatch } from "./extensions/interactive-working-indicator.js"
import kimchiHooksAdapter from "./extensions/kimchi-hooks/index.js"
import kimchiMinimalTintsExtension from "./extensions/kimchi-minimal-tints.js"
import languageCommandExtension from "./extensions/language-command.js"
import llmResponseLogExtension from "./extensions/llm-response-log.js"
import codexCorrelationExtension from "./extensions/login/codex-correlation-extension.js"
import { installKimchiOAuth } from "./extensions/login/flow.js"
import loginExtension from "./extensions/login/index.js"
import { createStartupAuthGate, createStartupAuthGateState } from "./extensions/login/startup-auth.js"
import loopGuardExtension from "./extensions/loop-guard.js"
import lspExtension from "./extensions/lsp.js"
import mcpAdapterExtension, { createKimchiMcpAdapterExtension } from "./extensions/mcp/index.js"
import { UpstreamMcpProbe } from "./extensions/mcp/probe.js"
import { MEMORY_RESOURCE_ID } from "./extensions/memory/config.js"
import memoryExtension from "./extensions/memory/index.js"
import { createModelFailureReportingExtension } from "./extensions/model-failure-reporting.js"
import modelGuardExtension from "./extensions/model-guard.js"
import modelListExtension from "./extensions/model-list.js"
import modelSwitchExtension from "./extensions/model-switch.js"
import modelWindowSnapshotExtension from "./extensions/model-window-snapshot.js"
import { createSessionModeOnboardingForStartup } from "./extensions/onboarding/session-mode-startup.js"
import orphanToolResultSanitizerExtension from "./extensions/orphan-tool-result-sanitizer.js"
import packageInstallGuardExtension from "./extensions/package-install-guard.js"
import pastSessionsExtension from "./extensions/past-sessions/index.js"
import { runPermissionModeMigration } from "./extensions/permissions/config.js"
import permissionsExtension from "./extensions/permissions/index.js"
import { writeKimchiKeybindingDefaults } from "./extensions/permissions/keybindings.js"
import { installPiNativeCompatibilityShim } from "./extensions/pi-package-lookup/native-compat.js"
import piiRedactionExtension from "./extensions/pii-redaction/index.js"
import plannotatorExtension from "./extensions/plannotator/index.js"
import pluginPackageHooksAdapter from "./extensions/plugin-package-hook-adapter/index.js"
import powershellGateExtension from "./extensions/powershell-gate.js"
import prCostReportingExtension from "./extensions/pr-cost-reporting/index.js"
import { prReportingPolicyStartupExtension } from "./extensions/pr-cost-reporting/startup.js"
import prWatchExtension from "./extensions/pr-watch/index.js"
import { setPrintGate } from "./extensions/print-mode.js"
import promptEnrichmentExtension from "./extensions/prompt-construction/prompt-enrichment.js"
import promptSummaryExtension from "./extensions/prompt-summary.js"
import pullRequestStatusExtension from "./extensions/pull-request-status/index.js"
import questionnaireExtension from "./extensions/questionnaire/index.js"
import rateLimitNoticeExtension from "./extensions/rate-limit-notice.js"
import refusedTurnsExtension, { applyRefusalNoticeRenderingPatch } from "./extensions/refused-turns.js"
import remoteRunExtension from "./extensions/remote-run/index.js"
import remoteWorkspaceExtension from "./extensions/remote-workspace/index.js"
import reportExtension from "./extensions/report/index.js"
import { createReportTrailExtension } from "./extensions/report-trail.js"
import requestTimingExtension from "./extensions/request-timing.js"
import { responseRecoveryExtension } from "./extensions/response-recovery.js"
import reviewCommandExtension from "./extensions/review-command/extension.js"
import reviewSubmitExtension from "./extensions/review-submit/index.js"
import { createRunOutcomeTracker } from "./extensions/run-outcome.js"
import sessionMemoryStatsExtension from "./extensions/session-memory-stats.js"
import sessionMessagesExtension from "./extensions/session-messages/index.js"
import sessionMetadataExtension from "./extensions/session-metadata/index.js"
import sessionNameExtension from "./extensions/session-name.js"
import orphanToolResultRepairExtension from "./extensions/session-repair/orphan-tool-result-repair.js"
import settingsTrustSyncExtension from "./extensions/settings-trust-sync.js"
import shellProfileMigrationExtension from "./extensions/shell-profile-migration.js"
import shutdownMarkerExtension from "./extensions/shutdown-marker.js"
import sideChatExtension from "./extensions/side-chat/index.js"
import skillsManagerExtension from "./extensions/skills-manager/index.js"
import startupUpdateExtension from "./extensions/startup-update.js"
import statsExtension from "./extensions/stats/index.js"
import statusExtension from "./extensions/status/index.js"
import { steerAbortTrackerExtension } from "./extensions/steer-events.js"
import { steerOutcomeWatcherExtension } from "./extensions/steer-outcome-watcher.js"
import stripImagesExtension from "./extensions/strip-images.js"
import submitTimingExtension from "./extensions/submit-timing.js"
import surveysExtension from "./extensions/surveys/index.js"
import tagsExtension from "./extensions/tags.js"
import { buildConfigSnapshot } from "./extensions/telemetry/config-snapshot.js"
import telemetryExtension from "./extensions/telemetry/index.js"
import { perfExtension } from "./extensions/telemetry/perf/extension.js"
import { startPerfLane } from "./extensions/telemetry/perf/lane.js"
import { shouldSkipStartupLoad } from "./extensions/telemetry/perf/startup-skip.js"
import { perfSubmitConfirmer, perfSubmitObserver } from "./extensions/telemetry/perf/submit-mark.js"
import { drain as drainPreSessionTelemetry, sendPreSessionEvent } from "./extensions/telemetry/pre-session.js"
import teleportExtension from "./extensions/teleport/index.js"
import terminalColorsExtension from "./extensions/terminal-colors.js"
import { probeKittyKeyboardSupport } from "./extensions/terminal-compat/keyboard-capability.js"
import { emitTerminalCompatWarning } from "./extensions/terminal-compat/startup-warning.js"
import themeSelectorExtension from "./extensions/theme-selector.js"
import thinkingStepsExtension from "./extensions/thinking-steps/index.js"
import transcriptTimestampsExtension from "./extensions/timestamps.js"
import tipsExtension from "./extensions/tips/index.js"
import todosExtension from "./extensions/todos/index.js"
import toolGroupingExtension from "./extensions/tool-grouping.js"
import toolOutputExternalizerExtension from "./extensions/tool-output-externalizer.js"
import toolRenderingExtension from "./extensions/tool-rendering.js"
import traceIdExtension from "./extensions/trace-id.js"
import uiExtension from "./extensions/ui.js"
import undecodableImageSanitizerExtension from "./extensions/undecodable-image-sanitizer.js"
import usageCommandExtension from "./extensions/usage-breakdown/command.js"
import usageBreakdownExtension from "./extensions/usage-breakdown/index.js"
import { installKimchiHostPorts } from "./extensions/work-attribution/host-ports.js"
import { installNativeUsageCapture } from "./extensions/work-attribution/native-usage.js"
import {
	createWorkAttributionExtension,
	prepareProviderRequest,
	recordProviderResponse,
} from "./extensions/work-attribution.js"
import { migrateCollapseWorkDefault } from "./extensions/work-collapse-settings.js"
import { normalizeAtFileArgs } from "./fs-paths.js"
import { installGlobalFetchInstrumentation } from "./http/instrument-fetch.js"
import {
	applyInfrastructureExitPolicy,
	createInfrastructureErrorTracker,
	KIMCHI_INFRA_ERROR_EXIT_CODE,
} from "./infrastructure-error.js"
import {
	injectExperimentalProvider,
	isTransientModelsError,
	ModelsFetchError,
	readExperimentalModels,
	updateModelsConfig,
} from "./models.js"
import { getAcpClientInfo, IS_ACP_MODE } from "./modes/acp/state.js"
import { injectOllamaProvider, readOllamaModelMetadata, resolveOllamaHost } from "./ollama.js"
import { syncPiAuth } from "./pi-auth.js"
import { type CrashInteractiveModeClass, startupFailureClass } from "./reporting/crash-hooks.js"
import { flushReporting, markSessionRun, reportProblem, sendWaitingReports } from "./reporting/report.js"
import { REPORT_SENDER_ARG } from "./reporting/sender.js"
import { startReporting } from "./reporting/start.js"
import resourcesExtension from "./resources/extension.js"
import {
	type ManagedExtensionFactory,
	orgPolicyBindingExtension,
	policyManagedExtensionFactories,
} from "./resources/filter.js"
import { isResourceEnabled } from "./resources/store.js"
import resourceToolBlockerExtension from "./resources/tool-blocker.js"
import { classifyRunOutcome } from "./run-outcome.js"
import { observeAgentSessionPrompts } from "./run-outcome-prompt-patch.js"
import { startSessionLaunch } from "./session-launch.js"
import { runSetupWizard, shouldRunSetupWizard } from "./setup-wizard.js"
import { setAvailableModels } from "./startup-context.js"
import { applyTelemetryPolicy, readEffectiveTelemetryConfig } from "./telemetry-policy.js"
import { probeTerminalBackground } from "./terminal-bg-probe.js"
import { installTuiConsoleLogging } from "./tui-console.js"
import { installInlineCompactPatch } from "./upstream-inline-compact-patch.js"
import { installCompactionRecoveryPatch, installInfrastructureRetryPatch } from "./upstream-retry-patch.js"
import { runSecureExport } from "./utils/export-post-process.js"
import { runExportOffloaded } from "./utils/export-worker.js"
import { captureSessionStart } from "./utils/session-metadata-store.js"
import { resolveExportSystemPrompt } from "./utils/session-system-prompt-store.js"
import { getDetectedVersion, getVersion } from "./utils.js"

installInfrastructureRetryPatch()
installAgentEndWillRetryPatch()
installModelTableRenderer()
installThinkingLevelAdvisor()
installCompactionRecoveryPatch()
installInlineCompactPatch()
installPiNativeCompatibilityShim()
// Wrap InteractiveMode.prototype.showError so retried provider errors are
// suppressed / sanitized before reaching the terminal. Must run before any
// InteractiveMode instance is constructed.
applyInteractiveErrorSurfacePatch()
// Carve AssistantMessageComponent's rendering for refused turns: print the
// notice as warning-colored plain text instead of markdown. Must run before any
// component instance is constructed.
applyRefusalNoticeRenderingPatch()
applyInteractiveModelSessionPatch()
applyInteractiveUserBashPatch()
// Arm the working spinner at prompt acceptance instead of first turn_start,
// so slow before_agent_start hooks (the memory digest's bounded first-turn
// wait) show the regular spinner rather than a parked screen. Must run before
// any InteractiveMode instance is constructed.
applyInteractiveWorkingIndicatorPatch()
// No-op pi's install/update ping (pi.dev/api/report-install) on the
// InteractiveMode prototype — belt-and-braces on top of PI_TELEMETRY=0 in
// entry.ts. Must run before any InteractiveMode instance is constructed.
applyPiTelemetryPatch()

function getSubcommand(args: string[]): string {
	const sub = args[0]
	if (sub && !sub.startsWith("-")) {
		// Telemetry allowlist: names reported as the `subcommand` label in the
		// app_started event (getSubcommand's only consumer, below). This is NOT a
		// dispatch table — dispatch happens independently in dispatchSubcommand()
		// via the command registry. The list intentionally includes labels that are
		// not registry commands (logout, doctor, skills, telemetry) so those
		// invocations report their own label instead of the generic "harness"; `mcp`
		// appears here for the same telemetry-accuracy reason even though it is also
		// a registered command.
		// Checked BEFORE the help/version flags: a known subcommand invocation
		// (`kimchi env --help`) reports the subcommand, not "help" — the flags
		// belong to the subcommand, not to the harness.
		if (["setup", "config", "login", "logout", "doctor", "skills", "telemetry", "mcp", "memory", "env"].includes(sub))
			return sub
	}
	if (args.includes("--version") || args.includes("-v")) return "version"
	if (args.includes("--help") || args.includes("-h")) return "help"
	return "harness"
}

/** The subcommand a report names. Only names from closed lists, never free text from the command line. */
function reportingCommand(args: string[]): string | undefined {
	const label = getSubcommand(args)
	if (label !== "harness") return label
	const first = args[0]
	return first !== undefined && isKnownCommand(first) ? first : undefined
}

const originalArgs = process.argv.slice(2)

// No top-level await in the startup graph: `bun build --compile --bytecode`
// (and --minify) reject TLA in bundled modules, so the remaining bootstrap
// runs inside an explicit async main.
async function cliMain(): Promise<void> {
	installAgentDirCredentials()
	// The background report sender is started by a crashing process (see
	// src/reporting/sender.ts). It must never outlive this bound.
	const reportSenderRun = originalArgs[0] === REPORT_SENDER_ARG
	if (reportSenderRun) setTimeout(() => process.exit(0), 30_000).unref()
	// The memory capture worker runs as a detached child of an exiting session.
	// In compiled binaries process.execPath is the kimchi binary itself, so the
	// worker is routed as a subcommand here (capture.ts takes the bun-script
	// path under `bun run`). Routed before telemetry/session setup so worker
	// invocations are invisible to app_started instrumentation.
	if (originalArgs[0] === "memory-capture") {
		const { runCaptureWorkerMain } = await import("./extensions/memory/capture-worker.js")
		// Exit at the dispatch site: the worker returns an exit code, and
		// falling through into the interactive bootstrap below (telemetry,
		// session setup) must never happen for worker invocations.
		process.exit(await runCaptureWorkerMain(originalArgs.slice(1)))
	}

	// Bulk fact import for the memory store (benchmark oracle-capture arm;
	// routes the same way as the capture worker — before telemetry/session
	// setup, exiting at the dispatch site).
	if (originalArgs[0] === "memory-import") {
		const { runImportMain } = await import("./extensions/memory/import.js")
		process.exit(await runImportMain(originalArgs.slice(1)))
	}

	// Export pipeline worker: transforms a pre-created private temp export in
	// place (enrich + strict redaction + encode). Routed as a subcommand in
	// compiled binaries where process.execPath is the kimchi binary itself; the
	// dev runtime spawns the script directly (export-worker.ts). Routed before
	// telemetry/session setup so worker invocations stay invisible to
	// app_started, exactly like the memory workers above.
	if (originalArgs[0] === "export-worker") {
		const { runExportWorkerMain } = await import("./utils/export-worker-main.js")
		process.exit(await runExportWorkerMain(originalArgs.slice(1)))
	}

	// Document-skill CLI route: `kimchi doc-cli <pdf|docx|xlsx|pptx> …` loads the
	// staged bundle in-process — the binary resolves the script, the agent
	// never supplies a path. Routed before telemetry/org-policy like the workers
	// above: the agent calls it repeatedly inside one session, and the route
	// must stay invisible to app_started instrumentation.
	if (originalArgs[0] === "doc-cli") {
		const { runDocCliMain } = await import("./extensions/documents/doc-cli-main.js")
		const code = await runDocCliMain(originalArgs.slice(1))
		// Exit through the event loop, never process.exit(): a hard exit can
		// truncate large piped output — the empty-write drain this route used
		// still lost ~16% of a 3000-line `fields` dump on CI runners (the OS
		// pipe had not drained when the callback fired). exitCode + return lets
		// the runtime keep the process alive until stdio has flushed.
		process.exitCode = code
		return
	}

	// Observes provider transport failures in-process (via message_end) so the
	// exit path can reclassify a failed run as infrastructure (exit 74).
	const infrastructureErrorTracker = createInfrastructureErrorTracker()
	// Detects print/json runs that end without a prompt or final answer.
	const runOutcomeTracker = createRunOutcomeTracker()
	installOneShotCustomMessageGuard()
	installExtensionErrorReporting()
	if (!IS_ACP_MODE) observeAgentSessionPrompts(AgentSession.prototype, runOutcomeTracker.notePrompt)

	// Monkey-patch AgentSession.prototype.exportToJsonl so ALL JSONL exports
	// (interactive, ACP, and teleport mode) go through the secure workspace:
	// the destination resolves against the session cwd (never process.cwd()),
	// upstream generates into a pre-created private 0600 temp, and the
	// single-pass pipeline (enrich + fail-closed strict redaction, offloaded to
	// a child process) transforms it before the single atomic publish. A
	// redaction engine failure aborts the export — never an unredacted file.
	// The wrapper is async; upstream's handleExportCommand awaits it.
	//
	// Both patches share resolveExportSystemPromptFor below: the JSONL header
	// and the HTML payload systemPrompt come from the per-session capture
	// (what the model actually ran with), NOT the session getter — pi 1.3.0
	// never records the forced prompt in the transcript, so the getter resolves
	// to pi's base prompt once the session is idle.
	const resolveExportSystemPromptFor = (session: {
		sessionManager: { getSessionId(): string }
		systemPrompt?: unknown
	}): string | undefined =>
		resolveExportSystemPrompt(
			session.sessionManager.getSessionId(),
			typeof session.systemPrompt === "string" ? session.systemPrompt : undefined,
		)

	// biome-ignore lint/suspicious/noExplicitAny: monkey-patching an abstract class prototype
	const _origExportToJsonl = (AgentSession as any).prototype.exportToJsonl
	// biome-ignore lint/suspicious/noExplicitAny: monkey-patching an abstract class prototype
	;(AgentSession as any).prototype.exportToJsonl = async function (outputPath?: string) {
		return await runSecureExport({
			mode: "jsonl",
			outputPath,
			session: {
				sessionFile: this.sessionManager.getSessionFile(),
				cwd: this.sessionManager.getCwd(),
			},
			upstreamExport: (tempPath) => _origExportToJsonl.call(this, tempPath),
			pipeline: (tempPath) =>
				runExportOffloaded({
					mode: "jsonl",
					filePath: tempPath,
					systemPrompt: resolveExportSystemPromptFor(this),
				}),
		})
	}

	// Monkey-patch AgentSession.prototype.exportToHtml the same way: secure
	// workspace + offloaded single-pass pipeline (trace IDs, sub-agent tabs,
	// fail-closed strict redaction). The upstream options argument (the TUI's
	// /export passes the active theme) is forwarded — the previous wrapper
	// dropped it, silently exporting with the default theme.
	// biome-ignore lint/suspicious/noExplicitAny: monkey-patching an abstract class prototype
	const _origExportToHtml = (AgentSession as any).prototype.exportToHtml
	// biome-ignore lint/suspicious/noExplicitAny: monkey-patching an abstract class prototype
	;(AgentSession as any).prototype.exportToHtml = async function (
		outputPath?: string,
		options?: { themeName?: string } | string,
	) {
		// The HTML payload's top-level systemPrompt is likewise sourced from the
		// per-session capture: upstream embeds `agent.state.systemPrompt`
		// (pi's base prompt) in the payload, which the pipeline overrides.
		return await runSecureExport({
			mode: "html",
			outputPath,
			session: {
				sessionFile: this.sessionManager.getSessionFile(),
				cwd: this.sessionManager.getCwd(),
			},
			upstreamExport: (tempPath) => _origExportToHtml.call(this, tempPath, options),
			pipeline: (tempPath) =>
				runExportOffloaded({
					mode: "html",
					filePath: tempPath,
					systemPrompt: resolveExportSystemPromptFor(this),
				}),
		})
	}
	const helpOrVersion = isHelpOrVersionArgs(originalArgs)

	// Internal control signal: setup cancellation must skip harness/extensions
	// without a hard process.exit(), so clack can restore terminal state normally.
	class SetupCancelled extends Error {}

	try {
		const apiKeyWarning = helpOrVersion ? undefined : getApiKeyMismatchWarning()
		const terminalIo = {
			stdinIsTTY: process.stdin.isTTY === true,
			stdoutIsTTY: process.stdout.isTTY === true,
		}
		// Only chat TUI sessions load the api-key warning extension after startup dialogs.
		// Setup commands render their own Clack warning; other subcommands exit before extensions load.
		if (
			apiKeyWarning &&
			originalArgs[0] !== "setup-tools" &&
			originalArgs[0] !== "setup" &&
			(isKnownCommand(originalArgs[0]) || !isTerminalUiMode(originalArgs, terminalIo))
		) {
			console.warn(`Warning: ${apiKeyWarning}`)
		}
		// Top-level kimchi subcommands (setup, claude, opencode, …) and the
		// top-level --help take ownership before any harness setup runs.
		// `--version` falls through to pi-coding-agent's main below so it prints
		// the version using piConfig.name = "kimchi".
		// Prime the kimchi project-scope gate BEFORE any project-config read and
		// before subcommand dispatch — dispatched commands (e.g. `kimchi resources
		// list`) use the gated discovery functions and previously trusted folders
		// must show their project hooks. Honors pi's run-scoped trust overrides
		// (--no-approve forces untrusted, --approve forces trusted); otherwise the
		// persisted decision (or defaultProjectTrust=always) decides. With no
		// decision recorded this resolves untrusted (fail closed) and the prompt
		// inside pi's main() decides; settingsTrustSyncExtension then syncs the
		// outcome onto the gate at session_start.
		const cliTrustOptions = getParsedCliArgs().options
		const cliTrustOverride =
			cliTrustOptions["no-approve"] === true ? false : cliTrustOptions.approve === true ? true : undefined
		const preMainAgentDir = process.env.KIMCHI_CODING_AGENT_DIR ?? defaultAgentDir()
		const preMainTrust = resolvePreMainProjectTrustResolutionWithOverrides(
			process.cwd(),
			preMainAgentDir,
			cliTrustOverride,
		)
		pinProjectTrustResolution(process.cwd(), preMainTrust)

		// Resolve after trust (project key precedence) and SSO renewal, before any
		// telemetry, policy-aware commands, or runtime factory selection.
		const orgPolicyLifecycle = new OrgPolicyLifecycle(
			{ cwd: process.cwd(), agentDir: preMainAgentDir },
			installKimchiOAuth,
		)
		installOrgPolicyLifecycle(orgPolicyLifecycle)
		// Local help/version still observes reporting policy without renewing an SSO grant.
		const firstArg = originalArgs[0]
		const localHelpOrVersion = firstArg === "version" || (helpOrVersion && firstArg?.startsWith("-"))
		const policyPreflight = await orgPolicyLifecycle.startup({ renewOAuth: !localHelpOrVersion && !reportSenderRun })
		const cliMode = getCliModeArg(originalArgs)
		// The background sender is a private run of the binary; name it so its own failures are not read as a session.
		const command = reportSenderRun ? REPORT_SENDER_ARG : reportingCommand(originalArgs)
		startReporting({
			runMode: IS_ACP_MODE
				? "acp"
				: command !== undefined
					? "command"
					: cliMode === "json" || cliMode === "rpc"
						? cliMode
						: isTerminalUiMode(originalArgs, terminalIo)
							? "tui"
							: "print",
			...(IS_ACP_MODE || command === undefined ? {} : { command }),
			version: getDetectedVersion(),
			clientName: () => getAcpClientInfo()?.name,
			interactiveMode: InteractiveMode as unknown as CrashInteractiveModeClass,
			backgroundSender: !reportSenderRun,
		})
		if (reportSenderRun) {
			// Reports only: run counts keep their own schedule in session runs.
			await sendWaitingReports(15_000, { runCounts: false })
			process.exit(0)
		}
		// --- Telemetry ---
		// The org usage-reporting policy clamp applies at this single construction
		// site: every telemetry consumer below (pre-session events, session
		// accumulator, the in-session extension on both TUI and ACP) reads this one
		// object. Unenforced sessions get the config untouched (fail open).
		const userTelemetryConfig = readTelemetryConfig()
		const telemetryConfig = applyTelemetryPolicy(userTelemetryConfig)
		if (telemetryConfig !== userTelemetryConfig) {
			// The policy flipped the effective state: FORCE_ON beats an opt-out,
			// FORCE_OFF beats an opt-in (or the default-on). One stderr line keeps
			// --print stdout clean; the persisted preference stays for a later
			// USER_CHOICE transition.
			console.error(
				`[policy] usage reporting is enforced ${telemetryConfig.enabled ? "on" : "off"} by your organization; effective telemetry is ${telemetryConfig.enabled ? "enabled" : "disabled"} this session.`,
			)
		}

		// Fire-and-forget app_started on every invocation (respects telemetry opt-out).
		// The promise is tracked internally; drain before process.exit() to reduce
		// the chance of truncated HTTP requests.
		if (telemetryConfig.enabled) {
			sendPreSessionEvent(telemetryConfig, "app_started", {
				subcommand: getSubcommand(originalArgs),
			})
		}

		const dispatch = await dispatchSubcommand(originalArgs)
		if (dispatch.kind === "handled") {
			await drainPreSessionTelemetry()
			process.exit(dispatch.exitCode)
		}

		if (helpOrVersion) {
			const { main } = await import("@earendil-works/pi-coding-agent")
			await main(originalArgs, { extensionFactories: [] })
		} else {
			// Once per session run (terminal, ACP, print, JSON, or RPC); never for
			// dispatched subcommands or help/version exits.
			markSessionRun()
			void sendWaitingReports()
			const sessionLaunch = startSessionLaunch(startBashParserInit)
			const experimentalFeatures = isExperimentalFeaturesArg(originalArgs)
			// Publish to the module-level flag so extensions (daemon tools,
			// steering text) can gate on it — the CLI arg is stripped from the
			// args that reach main(), so pi.getFlag can't discover it.
			setExperimentalFeaturesEnabled(experimentalFeatures)
			installAutoModelAdapters()
			// Publish the print-mode gate so interactive-only tools stay out of
			// headless --print sessions.
			setPrintGate(hasPrintFlag(originalArgs))

			// Permission-mode migration (TUI and ACP share this startup path):
			// remove the legacy product-written "default" from the user's
			// permissions.json once; the done-marker goes in the harness
			// settings.json. Runs BEFORE every permission-mode consumer — the
			// launch-time config snapshot and the session's own mode resolution
			// must both observe the migrated config.
			// A fresh install's settings.json does not exist yet: the first-run
			// seeding further down writes it with the marker.
			try {
				const migration = await runPermissionModeMigration()
				if (!migration.ok) console.error(`Warning: ${migration.error}`)
			} catch {
				/* migration is best-effort */
			}

			// Pre-main trust was primed above, before subcommand dispatch; re-prime
			// is unnecessary (idempotent) but loadConfig below depends on it.

			let config = loadConfig()
			let interactiveBeforeSession = false

			const envKey = captureApiKeyFromEnvironment()

			// Capture the frozen launch-time metadata (OS + config snapshot) for
			// injection into JSONL/HTML exports. Decoupled from the
			// telemetry opt-in below — exports must surface this even when telemetry
			// is disabled.
			captureSessionStart(config, telemetryConfig.enabled)

			// Fire harness_launched (one shot per harness session; respects telemetry opt-out).
			// Sent after loadConfig() so the config snapshot reflects
			// real values rather than defaults.
			if (telemetryConfig.enabled) {
				sendPreSessionEvent(telemetryConfig, "harness_launched", {
					version: getVersion(),
					...buildConfigSnapshot(config, telemetryConfig.enabled),
				})
			}

			const apiKey = config.apiKey

			const needsSkillsSetup = config.skillPaths === undefined
			const needsMigrationCheck = config.migrationState === undefined
			let skillPaths = config.skillPaths ?? []

			if (needsSkillsSetup || needsMigrationCheck) {
				// Only open the wizard in a genuinely interactive session. stdin
				// being a TTY is not sufficient: subprocesses spawned by harnesses
				// (bench drivers, tmux panes, editor integrations) inherit the
				// parent's TTY stdin while their stdout is piped away — the wizard
				// then waits forever on input that can never arrive. See also
				// --print / ACP: those are non-interactive even on a full TTY.
				const interactiveLaunch = shouldRunSetupWizard({
					stdinIsTTY: process.stdin.isTTY === true,
					stdoutIsTTY: process.stdout.isTTY === true,
					acpMode: IS_ACP_MODE,
					printMode: hasPrintFlag(originalArgs),
				})
				if (!interactiveLaunch) {
					if (needsSkillsSetup) {
						skillPaths = DEFAULT_SKILL_PATHS
						writeSkillPaths(skillPaths)
					}
					writeMigrationState("done")
				} else {
					const result = await runSetupWizard({ needsSkillsSetup, needsMigrationCheck })
					interactiveBeforeSession = true
					if (result.cancelled) {
						process.exitCode = 130
						throw new SetupCancelled()
					}
					if (needsSkillsSetup) {
						skillPaths = result.skillPaths
						writeSkillPaths(skillPaths)
					}
					if (result.migrationState !== undefined) {
						writeMigrationState(result.migrationState)
					}
				}
			}

			// Ensure models.json exists with Cast AI provider configuration
			const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
			if (!agentDir) {
				throw new Error("KIMCHI_CODING_AGENT_DIR is not set; cli.ts must be entered via entry.ts")
			}
			const modelsJsonPath = resolve(agentDir, "models.json")
			// The bridge library (ledger + reconcile) resolves credentials, policy and
			// telemetry through HostPorts; install the process default before any
			// extension or instrumentation can reach that code. The ports take the
			// session cwd as a parameter, so one default is correct for the ACP
			// server's many sessions too.
			installKimchiHostPorts()
			installNativeUsageCapture()

			let currentApiKey = apiKey
			// SSO login keeps its credential in auth.json (type: "oauth"), not in
			// config.json. Catalog discovery resolves that credential through the
			// provider's OAuth config so an expiring token is persisted before use.
			// The login is read from the home harness when agentDir's auth.json
			// holds no Kimchi credential; the API-key fan-out below still writes agentDir's.
			const authJsonPath = resolve(agentDir, "auth.json")
			const loginAuthJsonPath = loginAuthPath(agentDir)
			const gatewayCredentials = resolveGatewayCredentials(
				{ apiKey: currentApiKey ?? "" },
				{ authPath: loginAuthJsonPath },
			)
			// A key stored only in auth.json must drive discovery and reach the
			// sync below, which otherwise deletes it as stale.
			if (!currentApiKey && gatewayCredentials.source === "api-key") currentApiKey = gatewayCredentials.token
			const oauthAccessToken = gatewayCredentials.source === "oauth" ? gatewayCredentials.token : undefined
			const oauthOrganizationId = gatewayCredentials.source === "oauth" ? gatewayCredentials.organizationId : undefined
			const rejectedEnvironmentKeyMessage =
				"KIMCHI_API_KEY environment variable contains an invalid API key. Update or delete the environment variable, then restart Kimchi."
			let models: Awaited<ReturnType<typeof updateModelsConfig>>["models"]
			try {
				if (envKey) {
					// Discovery resolves its credential from the live key at call time,
					// so pending recovery after a transient startup failure never
					// authenticates with the startup key once it is forgotten at logout.
					const discover = (apiKey: string) =>
						discoverEnvironmentModels(modelsJsonPath, apiKey, {
							endpoint: config.customLlmEndpoint,
							experimental: experimentalFeatures,
						})
					const discovered = await discover(envKey)
					models = discovered.models
					installEnvironmentModels(envKey, discovered.providers, discovered.refreshed ? undefined : discover)
				} else {
					;({ models } = await updateModelsConfig(modelsJsonPath, currentApiKey || "", {
						endpoint: config.customLlmEndpoint,
						organizationId: currentApiKey ? undefined : oauthOrganizationId,
						...(oauthAccessToken
							? {
									refreshOAuth: {
										authPath: loginAuthJsonPath,
										installOAuth: (runtime) => installKimchiOAuth(runtime, loginAuthJsonPath),
										preflight: policyPreflight,
									},
								}
							: {}),
					}))
					if (experimentalFeatures) {
						injectExperimentalProvider(modelsJsonPath, currentApiKey ?? "")
						models = [...models, ...readExperimentalModels(modelsJsonPath)]
					}
					// Auto-discover a local Ollama server and merge its models into the
					// registry. Probe is silent on failure — startup is never blocked.
					await injectOllamaProvider(modelsJsonPath, resolveOllamaHost())
					models = [...models, ...readOllamaModelMetadata(modelsJsonPath)]
				}
			} catch (err) {
				// A key the models API rejects cannot drive a session: 401 = dead key,
				// 403 = key without the scopes the harness needs (e.g. a token minted by
				// another Kimchi surface). Route both to a login flow instead of crashing.
				const isKeyRejected = err instanceof ModelsFetchError && (err.status === 401 || err.status === 403)
				if (isKeyRejected && envKey) {
					throw new Error(rejectedEnvironmentKeyMessage)
				}
				if (isKeyRejected && process.stdin.isTTY) {
					console.warn(
						err.status === 403
							? "API key does not have the required permissions. Redirecting to setup..."
							: "API key is invalid or expired. Redirecting to setup...",
					)
					writeApiKey("")
					config = loadConfig()
					const { runWizard } = await import("./setup-wizard/index.js")
					const wizardResult = await runWizard()
					interactiveBeforeSession = true
					if (wizardResult.cancelled) {
						await drainPreSessionTelemetry()
						process.exit(130)
					}
					currentApiKey = wizardResult.apiKey ?? ""
					writeApiKey(currentApiKey)
					await orgPolicyLifecycle.refresh({ onlyIfChanged: true })
					config = loadConfig()
					;({ models } = await updateModelsConfig(modelsJsonPath, currentApiKey, {
						endpoint: config.customLlmEndpoint,
					}))
					if (experimentalFeatures) {
						injectExperimentalProvider(modelsJsonPath, currentApiKey)
						models = [...models, ...readExperimentalModels(modelsJsonPath)]
					}
					await injectOllamaProvider(modelsJsonPath, resolveOllamaHost())
					models = [...models, ...readOllamaModelMetadata(modelsJsonPath)]
				} else if (isTransientModelsError(err)) {
					// Rate limit / gateway error with no cached models to fall back on.
					// Don't crash startup over a transient condition — continue with an
					// empty list; the login gate and later refreshes will repopulate it.
					console.warn(
						`Could not load the model list right now (${err instanceof Error ? err.message : String(err)}). Continuing; models will refresh once the service is reachable.`,
					)
					models = []
				} else {
					throw err
				}
			}
			// Keep saved Kimchi credentials aligned with config.json, including after
			// cached-model fallback. Environment keys remain session-only. SSO
			// (OAuth) credentials live only in auth.json: never sync config's
			// (empty) key over them.
			if (!envKey && (currentApiKey || !oauthAccessToken)) await syncPiAuth(authJsonPath, modelsJsonPath, currentApiKey)

			// Must run before main() so the keybindings file is loaded with the
			// override in place.
			writeKimchiKeybindingDefaults(agentDir)

			// Share the discovered model metadata with extensions before main() runs.
			// prompt-enrichment reads this to build ModelRegistry with live model IDs.
			setAvailableModels(models)

			// Write default settings on first run only — respect user's choices afterward
			const settingsPath = resolve(agentDir, "settings.json")
			try {
				readFileSync(settingsPath, "utf-8")
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") {
					writeFileSync(settingsPath, `${JSON.stringify(firstRunSettingsDefaults(), null, 2)}\n`)
				} else {
					console.error(`Warning: could not read ${settingsPath}: ${(err as Error).message}`)
				}
			}

			// Seed Kimchi harness defaults for Pi; Pi handles global/project settings merging.
			try {
				const existing = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>
				let changed = ensureHideThinkingBlockDefault(existing)
				if (ensureQuietStartupDefault(existing)) changed = true
				if (ensureBuiltinMcpDisabled(existing)) changed = true
				if (ensureBuiltinCodemodeDisabled(existing)) changed = true
				if (ensureCacheWarmingDefault(existing)) changed = true
				if (migrateCollapseWorkDefault(existing)) changed = true
				const upgraded = upgradeLegacyRetrySettings(existing.retry)
				if (upgraded) {
					existing.retry = upgraded
					changed = true
				}
				const cliOptions = getParsedCliArgs().options
				if (forceBenchmarkProviderRetriesOff(existing, cliOptions.model, cliOptions.provider)) changed = true
				if (syncWheelScrollToPiSettings(existing, config)) changed = true
				if (changed) {
					writeFileSync(settingsPath, `${JSON.stringify(existing, null, 2)}\n`)
				}
			} catch {
				/* settings sync is best-effort */
			}

			// Bundled themes are write-through cache — owned by the package, not the user.
			// Source edits propagate so packaged upgrades pick up new defaults. Users
			// wanting custom colors should clone+rename (e.g. `my-kimchi.json`), which
			// this loop won't touch. The kimchi-minimal source keeps all six bg tokens
			// as `""` placeholders; the kimchi-minimal-tints extension fills them in
			// per-process at session_start from the OSC 11 probe.
			const themesDir = resolve(agentDir, "themes")
			const bundledThemes = [
				"kimchi.json",
				"kimchi-minimal.json",
				"kimchi-light.json",
				"dark.json",
				"light.json",
				"night-owl.json",
				"nord.json",
				"one-dark.json",
				"monokai.json",
				"catppuccin-macchiato.json",
				"lucent-orng.json",
				"dracula.json",
				"github-dark.json",
				"github-light.json",
				"solarized-dark.json",
				"solarized-light.json",
			]
			// Never fall back to the empty string here: an unset/empty PI_PACKAGE_DIR
			// would cwd-anchor resolve("", "theme") and emit "bundled theme not found"
			// warnings pointing at wherever the user happened to launch kimchi.
			// resolveAuxiliaryFilesDir degrades to the execPath-adjacent share dir,
			// which is where the packaged binary actually keeps its assets.
			const bundledThemesSrcDir = isBunBinary
				? resolve(resolveAuxiliaryFilesDir(process.env, homedir(), process.execPath), "theme")
				: resolve(dirname(fileURLToPath(import.meta.url)), "../themes")
			mkdirSync(themesDir, { recursive: true })

			const supportedArgs = dropRetiredMultiModelArg(originalArgs)
			if (supportedArgs.length !== originalArgs.length) {
				console.warn("Warning: --model multi-model is no longer supported; using your default model.")
			}
			applyDebugPromptsOptOut(supportedArgs, process.env)
			const atFileArgs = normalizeAtFileArgs(
				normalizeResumeIdArgs(normalizeBooleanFlagArgs(stripExperimentalFeaturesArg(supportedArgs))),
				process.cwd(),
				isCliAtFileArg,
			)
			if (atFileArgs.directoryArgs.length > 0) {
				console.error(`Error: @file path must be a file, not a directory: ${atFileArgs.directoryArgs[0]}`)
				process.exit(1)
			}
			// Workflow steps spawn a new Kimchi process with fresh argv and the parent's environment.
			const rawArgs = [
				...(process.env.KIMCHI_INHERIT_NO_SKILLS === "1" ? ["--no-skills"] : []),
				...(process.env.KIMCHI_INHERIT_NO_CONTEXT_FILES === "1" ? ["--no-context-files"] : []),
				...atFileArgs.args,
			]

			// Parse Kimchi-local CLI flags once before upstream pi-mono sees them.
			populateCliArgs(rawArgs)
			installForeignSessionPatches()
			const reviewRequiredError = printReviewRequiredError(rawArgs)
			if (reviewRequiredError) throw new Error(reviewRequiredError)
			const resourceOptions = getParsedCliArgs().options
			if (resourceOptions["no-skills"]) process.env.KIMCHI_INHERIT_NO_SKILLS = "1"
			if (resourceOptions["no-context-files"]) process.env.KIMCHI_INHERIT_NO_CONTEXT_FILES = "1"
			// Couple the background-bash pair BEFORE pi parses the args: a
			// `--tools` allowlist that admits `bash` also admits `bash_control`,
			// exactly as the two extensions are registered together below. Without
			// this, a `--tools bash,…` session keeps the background `bash` tool
			// while pi's name-based registration filter drops its companion
			// control tool — the model cannot disposition background processes and
			// headless runs loop on the completion guard (see
			// extensions/bash-background/tool-coupling.ts). Explicit
			// `--exclude-tools bash_control` is honored: those sessions fall back
			// to plain blocking bash instead (execute-time availability check).
			const piArgs = coupleBashControlToolArg(rawArgs)
			if (getParsedCliArgs().options.review === true && !piArgs.includes("--no-context-files")) {
				// APA supplies review instructions through review-context/. Disable
				// upstream global and ancestor AGENTS.md/CLAUDE.md discovery too.
				piArgs.push("--no-context-files")
			}

			// Probe runs here (before pi-mono takes stdin) so the result is cached for
			// the kimchi-minimal-tints and terminal-colors extensions. Skip non-TUI
			// modes: stdout belongs to the caller, and OSC escapes corrupt it.
			const terminalStartupOutputAllowed = isTerminalUiMode(rawArgs, terminalIo)
			if (terminalStartupOutputAllowed) {
				installTuiConsoleLogging()
				await probeTerminalBackground()
				await probeKittyKeyboardSupport()
			}

			// Emit warnings for terminals that don't support modifier-aware Enter.
			// Runs after the keyboard-capability probe so the result is available.
			if (terminalStartupOutputAllowed) emitTerminalCompatWarning(agentDir)

			// Compare contents and only write when they differ. Restarts in a second
			// terminal must be byte-identical no-ops because pi runs `fs.watch` on the
			// active theme file — any rewrite (even with the same bytes via copyFileSync)
			// fires a reload in every other running instance. The previous version of
			// this loop injected per-process bg tints into kimchi-minimal.json on every
			// startup; that race is what made terminals clobber each other's colors.
			// Tints now live in memory only, applied by the kimchi-minimal-tints
			// extension at session_start.
			for (const file of bundledThemes) {
				const src = resolve(bundledThemesSrcDir, file)
				const dest = resolve(themesDir, file)
				let srcContent: string
				try {
					srcContent = readFileSync(src, "utf-8")
				} catch {
					console.warn(`Warning: bundled theme ${file} not found at ${src}, skipping`)
					continue
				}
				let destContent: string | undefined
				try {
					destContent = readFileSync(dest, "utf-8")
				} catch {
					// dest missing — fall through and write
				}
				if (destContent !== srcContent) writeFileSync(dest, srcContent)
			}

			// Clear the visible viewport and home the cursor so kimchi renders at the top.
			if (terminalStartupOutputAllowed) {
				process.stdout.write("\x1b[2J\x1b[H")
			}

			// Suppress Node.js warnings (same as pi-mono's own cli.js)
			process.emitWarning = () => {}

			installGlobalFetchInstrumentation({
				userAgent: `kimchi/${getVersion()}`,
				onModelRequest: prepareProviderRequest,
				onModelResponse: recordProviderResponse,
				onModelCompletionSettled: (originalFetch) =>
					refreshBillingStatusFromConfig({ fetch: originalFetch, mode: "automatic" }),
			})

			const interactiveStartupContext = {
				nonInteractiveMode: IS_ACP_MODE,
				...terminalIo,
			}
			const startupAuthState = createStartupAuthGateState()
			const startupAuthGate = createStartupAuthGate({
				...interactiveStartupContext,
				state: startupAuthState,
			})
			const sessionModeOnboarding = createSessionModeOnboardingForStartup({
				rawArgs,
				...interactiveStartupContext,
				shouldSkip: () => startupAuthState.cancelled,
			})
			// Terminal chrome extensions need an actual TUI, not just an extension UI protocol.
			const terminalUiExtensionFactories = isTerminalUiMode(rawArgs, terminalIo)
				? [
						terminalColorsExtension,
						kimchiMinimalTintsExtension,
						uiExtension,
						reportExtension,
						...policyManagedExtensionFactories([
							{ id: FACTORIES_RESOURCE_ID, factory: factoriesExtension },
						] satisfies ManagedExtensionFactory[]),
					]
				: []
			// Config-derived skill paths resolve lazily: the trust prompt is resolved
			// inside pi's main() (after this point), and resource discovery re-runs
			// post-trust — a frozen array here would keep a newly trusted project's
			// configured skills invisible until a restart even after trusting.
			// Dedup preserves the pre-change behavior (the old effectiveSkillPaths
			// was [...new Set([...skillPaths])]) so duplicate config entries don't
			// multiply downstream expansion work per discovery.
			const configuredSkillPaths = (): string[] => [...new Set(loadConfig().skillPaths ?? [])]
			const mcpAdapterExtensions = policyManagedExtensionFactories([
				{ id: "plugins.mcp-apps", factory: mcpAdapterExtension },
			] satisfies ManagedExtensionFactory[])
			// Native `--mode rpc` hosts get background runs unconditionally:
			// every run effect (wake turn, steering, tool events) is a native
			// rpc event and the rpc abort command stops the wake turn. ACP
			// decides per client at initialize instead (server.ts). See
			// extensions/bash-background/session-policy.ts.
			if (getCliModeArg(rawArgs) === "rpc") setBackgroundRunsPermitted(true)
			// Process-scoped additional skill roots from --additional-skill-paths,
			// already validated by populateCliArgs. Non-ACP modes contribute them
			// through the inline additional-skill-roots extension below (upstream
			// main() has no additionalSkillPaths parameter); ACP consumes them
			// directly through RunAcpOptions, so it must not load this factory too.
			const additionalSkillRoots = resolveAdditionalSkillPaths()
			const extensionFactories = (resources: SessionResourceFlags = {}) => [
				// --additional-skill-paths roots, non-ACP only, and FIRST among
				// skill-contributing factories: upstream's loader appends extension
				// contributions after settings/native additionalSkillPaths, with
				// first-named-skill-wins, so prepending lands the additional roots
				// exactly where ACP's native additionalSkillPaths sit (after
				// base/settings, before repository contributions). Existing factory
				// order is untouched.
				...(additionalSkillRoots.length > 0 && !IS_ACP_MODE
					? [createAdditionalSkillRootsExtension(() => additionalSkillRoots)]
					: []),
				// First so its session_start handler syncs project trust onto the
				// settings watcher before any other handler reads settings.
				settingsTrustSyncExtension,
				orgPolicyBindingExtension,
				// First input observer: takes the session's submit mark so perf.run can
				// report the pre-run phase separately. The session's final factory confirms it.
				perfSubmitObserver,
				// Immediately after the clock-only perf observer and before every other
				// input/tool_call handler; see RunOutcomeTracker.earlyObserver.
				runOutcomeTracker.earlyObserver,
				// Registers `codemode` with kimchi's selection rule. The settings
				// bootstrap disables pi's replaceable built-in so TUI/print do not
				// emit a conflict warning; ACP loads no pi built-ins at all.
				...policyManagedExtensionFactories([
					{ id: "extensions.codemode", factory: createGuidedCodemodeExtension() },
				] satisfies ManagedExtensionFactory[]),
				autoUpdateSettingsExtension,
				startupUpdateExtension,
				backgroundUpdateExtension,
				packageInstallGuardExtension,
				{ name: "session-name", factory: sessionNameExtension() },
				shutdownMarkerExtension,
				buildInfoExtension,
				// skill_manage (the write side) stays disabled: its autonomous
				// skill-authoring guidance proved noisy (#235); re-enable only
				// deliberately via registerSkillManageTool. Without skill_view (resource
				// off or --no-skills) the skills catalog tells the model to read SKILL.md.
				...policyManagedExtensionFactories([
					{
						id: "extensions.skills-manager",
						name: "skills-manager",
						factory: (pi: ExtensionAPI) => {
							if (!resources.noSkills) skillsManagerExtension(pi, { registerSkillManageTool: false })
						},
					},
				] satisfies ManagedExtensionFactory[]),
				artifactRecorderExtension,
				// APA activates these process-scoped review tools with --review.
				// Loading them through the normal inline extension list puts all three
				// in the initial system message before the first model call.
				reviewSubmitExtension,
				reviewCommandExtension,
				statsExtension,
				statusExtension,
				usageCommandExtension,
				budgetCommandExtension,
				branchCommandExtension,
				...terminalUiExtensionFactories,
				loginExtension,
				codexCorrelationExtension,
				{ name: "startup-auth", factory: startupAuthGate },
				shellProfileMigrationExtension,
				// session_start handlers are awaited in order; warn after the migration dialog closes.
				{ name: "api-key-warning", factory: createApiKeyWarningExtension(apiKeyWarning) },
				...policyManagedExtensionFactories([
					{ id: "extensions.loop-guard", factory: loopGuardExtension },
					{ id: "extensions.exploration-guard", factory: explorationGuardExtension },
					{
						id: "extensions.agents-rules",
						name: "agents-rules",
						factory: (pi) => {
							if (!resources.noContextFiles) agentsRulesExtension(pi)
						},
					},
					{ id: "extensions.lsp", factory: lspExtension },
					{ id: "extensions.dap", factory: dapExtension },
				] satisfies ManagedExtensionFactory[]),
				// Background bash: MUST register before bashToolGuard so its background
				// `execute` wins the first-registration-per-name race (runner.js).
				// Carries the bash-tool-guard description so the steering composes.
				// Long-running commands hand off to the cohort (single review clock,
				// harness-owned --bash-process-limit safety bound).
				bashBackgroundExtension,
				// bash_control companion tool. Tracks background bash processes for
				// lifecycle notices and concurrency context (non-blocking): other tool
				// calls are allowed while a process runs; write/execute calls get a
				// once-per-turn conflict steer, and a normal completion with tracked
				// handles gets one bounded follow-up.
				bashControlExtension,
				// Session-surviving daemons: daemon + daemon_control tools.
				// Deliberate last resort for services that must outlive the session —
				// session_shutdown intentionally kills nothing here.
				// EXPERIMENTAL: gated behind --enable-experimental-features.
				...(experimentalFeatures
					? policyManagedExtensionFactories([
							{ id: "extensions.daemon", factory: daemonExtension },
						] satisfies ManagedExtensionFactory[])
					: []),
				// Re-wires user bash hooks (`applyEnabledBashHooks`) for `tool_call`
				// and `user_bash` events. Must run before bashToolGuardExtension so
				// hooks see the original command and any rewrite/block propagates.
				bashHooksAdapterExtension,
				bashToolGuardExtension,
				...policyManagedExtensionFactories([
					{ id: "extensions.bash-timeout-guidance", factory: bashTimeoutGuidanceExtension },
				] satisfies ManagedExtensionFactory[]),
				// steer:aborted — emits when the user Esc-aborts the turn immediately
				// following a harness steer (the "user vetoed the nudge" signal).
				steerAbortTrackerExtension,
				// steer:outcome for kinds without a bespoke tracker — shared window /
				// expiry mechanics; sites register watches with a classify fn.
				steerOutcomeWatcherExtension,
				// Powershell is Windows-only: hide it when a config activates it on
				// another platform (dead schema weight otherwise).
				powershellGateExtension,
				hiddenToolGuidanceExtension,
				...(IS_ACP_MODE ? [] : mcpAdapterExtensions),
				...policyManagedExtensionFactories([
					{ id: "extensions.ide-adapter", factory: ideAdapterExtension },
				] satisfies ManagedExtensionFactory[]),
				...FERMENT_V3_EXTENSION_FACTORIES,
				...policyManagedExtensionFactories([
					{ id: "extensions.questionnaire", factory: questionnaireExtension },
				] satisfies ManagedExtensionFactory[]),
				// Backend-routed virtual models (`auto`, `auto-beta`, …) learn + display
				// the concrete pick, re-sync capabilities, and (main session) install the
				// catalog-driven Auto default.
				{ name: "auto-model-routing", factory: autoModelRoutingExtension },
				{ name: "response-recovery", factory: responseRecoveryExtension },
				...policyManagedExtensionFactories([
					{
						id: "extensions.claude-code-skills",
						name: "claude-code-skills",
						factory: (pi) => {
							if (!resources.noSkills) claudeCodeSkillsExtension(pi, configuredSkillPaths)
						},
					},
				] satisfies ManagedExtensionFactory[]),
				{
					name: "prompt-enrichment",
					factory: promptEnrichmentExtension(configuredSkillPaths, resources),
				},
				...policyManagedExtensionFactories([
					{ id: "extensions.claude-code-hook-adapter", factory: claudeCodeHooksAdapter },
				] satisfies ManagedExtensionFactory[]),
				// Always-on, not user-visible: injects installed plugin packages'
				// SessionStart steering blocks into the system prompt. Gated per-package
				// by each package's own resource toggle (see pluginPackageHookSources).
				{ name: "plugin-package-hooks", factory: pluginPackageHooksAdapter },
				{ name: "kimchi-hooks", factory: kimchiHooksAdapter },
				plannotatorExtension,
				permissionsExtension,
				resourcesExtension,
				resourceToolBlockerExtension,
				...policyManagedExtensionFactories([
					{ id: "extensions.behaviours", factory: behavioursExtension },
				] satisfies ManagedExtensionFactory[]),
				promptSummaryExtension,
				// Named so startup diagnostics read `<inline:feedback>` rather than a
				// positional `<inline:N>` that shifts whenever the list above changes.
				{ name: "feedback", factory: feedbackExtension },
				...policyManagedExtensionFactories([
					{ id: "extensions.todos", factory: todosExtension },
				] satisfies ManagedExtensionFactory[]),
				hideThinkingExtension,
				thinkingStepsExtension,
				christmasExtension,
				assistantPrefixExtension,
				clipboardImageExtension,
				// Binary document intake: read-tool redirect + @file stubbing. Runs in
				// every permission mode — correctness, not permission.
				documentIntakeExtension,
				{ name: "session-mode-onboarding", factory: sessionModeOnboarding },
				{ name: "tips", factory: tipsExtension() },
				...policyManagedExtensionFactories([
					{ id: "extensions.agents", name: "agents", factory: (pi) => agentsExtension(pi, resources) },
					{ id: "extensions.workflows", factory: piWorkflowsExtension },
				] satisfies ManagedExtensionFactory[]),
				...FERMENT_V2_EXTENSION_FACTORIES,
				helpExtension,
				themeSelectorExtension,
				customizeStatusLineExtension,
				languageCommandExtension,
				inputHistoryExtension,
				bugReportDestinationExtension,
				tagsExtension,
				teleportExtension,
				remoteWorkspaceExtension,
				...policyManagedExtensionFactories([
					{ id: "extensions.remote-run", factory: remoteRunExtension },
					{ id: "extensions.pr-watch", factory: prWatchExtension },
				] satisfies ManagedExtensionFactory[]),
				{
					name: "telemetry",
					factory: (pi: ExtensionAPI) => telemetryExtension(readEffectiveTelemetryConfig())(pi),
				},
				{ name: "session-metadata", factory: sessionMetadataExtension() },
				{ name: "surveys", factory: surveysExtension() },
				{ name: "tool-rendering", factory: toolRenderingExtension },
				toolGroupingExtension,
				// Must stay outside the existing renderers so cached content never
				// absorbs or drops the optional display-only timestamp line.
				transcriptTimestampsExtension,
				...policyManagedExtensionFactories(WEB_TOOL_MANAGED_FACTORIES),
				...policyManagedExtensionFactories([
					{ id: MEMORY_RESOURCE_ID, factory: memoryExtension },
				] satisfies ManagedExtensionFactory[]),
				// Always on: /btw and the side-chat pane are core UI. The resource
				// `extensions.side-chat-pill` gates only the "Add to side chat" pill
				// (inside the extension), not the side chat itself.
				sideChatExtension,
				modelWindowSnapshotExtension,
				modelSwitchExtension,
				modelListExtension,
				modelGuardExtension,
				orphanToolResultRepairExtension,
				orphanToolResultSanitizerExtension,
				// Order matters: refused-turns rewrites a refused assistant message into
				// a normally-stopped notice (text + REFUSAL_MARKER) before
				// interactive-error-surface's message_end runs below, so the refusal never
				// passes through gateway classification, sanitization, or the Retrying
				// placeholder. Keep refused-turns ahead of interactive-error-surface in
				// this list.
				refusedTurnsExtension,
				undecodableImageSanitizerExtension,
				idleGcExtension,
				sessionMemoryStatsExtension,
				piiRedactionExtension,
				stripImagesExtension,
				toolOutputExternalizerExtension,
				traceIdExtension,
				contextAssemblyExtension,
				cacheSummaryExtension,
				prReportingPolicyStartupExtension,
				usageBreakdownExtension,
				...policyManagedExtensionFactories([
					{ id: COST_PER_PR_RESOURCE_ID, name: "work-attribution", factory: createWorkAttributionExtension() },
					{ id: COST_PER_PR_RESOURCE_ID, name: "pull-request-status", factory: pullRequestStatusExtension },
					{ id: COST_PER_PR_RESOURCE_ID, name: "pr-cost-reporting", factory: prCostReportingExtension },
				] satisfies ManagedExtensionFactory[]),
				// Compaction summarization with thinking off + scope-reduction fallback
				// (session_before_compact hook). MUST register after work-attribution:
				// handlers run sequentially in registration order, and work-attribution's
				// session_before_compact handler mutates event.preparation in place
				// (collapses spurious split-turns) — this extension must see the mutated
				// form or that fix is silently defeated.
				{ name: "compaction-resilience", factory: compactionResilienceExtension() },
				requestTimingExtension,
				submitTimingExtension,
				llmResponseLogExtension,
				{ name: "activity", factory: activityExtension },
				// Register before sessionMessagesExtension so TUI `@` folds to: live -> closed -> files,
				// or files -> live -> closed when the `@` text has a slash.
				{ name: "past-sessions", factory: pastSessionsExtension },
				{ name: "session-messages", factory: sessionMessagesExtension },
				infrastructureErrorTracker.extension,
				{ name: "report-trail", factory: createReportTrailExtension({ subagent: false }) },
				{ name: "model-failure-reporting", factory: createModelFailureReportingExtension({ subagent: false }) },
				runOutcomeTracker.extension,
				infrastructureBreakerExtension,
				interactiveErrorSurfaceExtension,
				rateLimitNoticeExtension,
				// Keep last: the byte budget is measured after every other request transform.
				imagePayloadBudgetExtension,
				// Registers no request transform. Keep after every extension that can cancel a session
				// switch or fork, so a cancelled switch never sets the perf pending mark.
				perfExtension,
			]

			// Startup time would include user think time after the wizard or resume picker.
			startPerfLane(
				readEffectiveTelemetryConfig(),
				{},
				{ skipStartupLoad: shouldSkipStartupLoad({ wizardRan: interactiveBeforeSession, args: rawArgs }) },
			)
			// ACP appends its confirmer after its own MCP and subagent factories instead.
			const sessionFactories = (resources?: SessionResourceFlags) =>
				nameExtensions([
					...sessionLaunch.withBashParserGate(extensionFactories(resources)),
					...(IS_ACP_MODE ? [] : [perfSubmitConfirmer]),
				])
			// Provider-scoped guard against post-logout replay of the launch CLI
			// --api-key. Upstream's session factory re-applies parsed.apiKey on every
			// runtime it creates — the initial one and each /new, /resume, /fork
			// recreation — so after a Kimchi logout that replay would re-attach the
			// detached key to a fresh runtime. The guard wraps the outer
			// ModelRuntime.create, after installEnvironmentModels has composed the
			// environment wrapper, and before the ACP server or upstream TUI main()
			// starts creating runtimes. argv itself is never rewritten: upstream keeps
			// its exact model selection, CLI-over-env precedence, and diagnostics;
			// the extracted launch key is observed from the same args upstream main()
			// receives. A logout marks the key retired (config.ts); a fresh explicit
			// capture resets that, so deliberate re-authentication still works.
			installRuntimeApiKeyGuard(extractCliApiKey(stripAdditionalSkillsPathsArg(piArgs)))
			if (IS_ACP_MODE) {
				const { runAcpMode } = await import("./modes/acp/server.js")
				const parsedPiArgs = parsePiArgs(stripAdditionalSkillsPathsArg(piArgs))
				await runAcpMode({
					extensionFactories: sessionFactories,
					agentDir,
					mcpExtensionFactory: (options) => (pi) => {
						if (isResourceEnabled("plugins.mcp-apps")) return createKimchiMcpAdapterExtension(options)(pi)
					},
					mcpProbe: new UpstreamMcpProbe(),
					appendSystemPrompt: parsedPiArgs.appendSystemPrompt,
					systemPrompt: parsedPiArgs.systemPrompt,
					noSkills: parsedPiArgs.noSkills,
					noContextFiles: parsedPiArgs.noContextFiles,
					// Pi's --skill paths are relative to launch cwd. Kimchi's additional roots are relative to each session.
					explicitSkillPaths: parsedPiArgs.skills?.map((path) => resolve(path)),
					additionalSkillPaths: additionalSkillRoots,
				})
			} else {
				// Delegate to pi-mono's CLI main function, injecting the kimchi extension.
				// --additional-skill-paths is Kimchi-local: strip it so non-ACP modes
				// never see the raw flag; its roots are contributed additively by the
				// prepended additional-skill-roots inline extension instead (never
				// rewritten to --skill).
				const { main } = await import("@earendil-works/pi-coding-agent")
				await main(stripAdditionalSkillsPathsArg(piArgs), { extensionFactories: sessionFactories() })
			}
			applyPostMainInfrastructureExitPolicy(
				infrastructureErrorTracker.getFailure(),
				process.exit,
				Boolean(process.exitCode) || hasPrintFlag(rawArgs),
			)
			applyPostMainRunOutcomeExitPolicy(classifyRunOutcome(runOutcomeTracker.getSnapshot()))
		}
	} catch (err) {
		await drainPreSessionTelemetry()
		if (err instanceof SetupCancelled) {
			process.exitCode = 130
		} else {
			console.error(err instanceof Error ? err.message : String(err))
			reportProblem({ site: "startup", reason: "failed", class: startupFailureClass(err), error: err })
			await flushReporting()
			const isInfraFailure = applyInfrastructureExitPolicy(infrastructureErrorTracker.getFailure())
			process.exit(isInfraFailure ? KIMCHI_INFRA_ERROR_EXIT_CODE : 1)
		}
	}
}

void cliMain()
