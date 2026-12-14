import { lstat, realpath } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path"
import type { ExtensionAPI, ExtensionContext, InlineExtension, ToolCallEvent } from "@earendil-works/pi-coding-agent"
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui"
import { Type } from "typebox"
import { RST_FG, resolvedSemanticFg } from "../../ansi.js"
import { getParsedCliArgs } from "../../cli-args.js"
import { isExistingDirectory } from "../../fs-paths.js"
import { onOrgPolicyChange } from "../../org-policy.js"
import { isResourceEnabled } from "../../resources/store.js"
import { withCommandReplyScope } from "../../shared/command-reply-scope.js"
import { lookupMcpCall } from "../../shared/mcp-call-lookup.js"
import * as EntryTriggerRegistry from "../../shared/planning/entry-trigger-registry.js"
import { derivePlanTitle, slugifyPlanName } from "../../shared/planning/plan-markdown.js"
import {
	consumePlanReviewContext,
	emitPlanReviewDecision,
	emitPlanReviewRequest,
	notifyPlanReviewClosed,
	onPlanReviewDecision,
	type PlanReviewDecisionPayload,
} from "../../shared/planning/plan-review-bus.js"
import {
	contentHasToolCall,
	hasPlanSubmitToolCall,
	isNudgeSuppressed,
	PLAN_MODE_STOP_NUDGE,
	shouldNudge,
} from "../../shared/planning/planning-stop-nudge.js"
import * as PromptSupplementRegistry from "../../shared/planning/prompt-supplement-registry.js"
import { getToolsForProfile, SUBMIT_PLAN_TOOL_NAME } from "../../shared/planning/tool-catalog.js"
import * as ToolProfileManager from "../../shared/planning/tool-profile-manager.js"
import { isCoordinatorReviewOrchestrationTool } from "../../shared/review-orchestration-tools.js"
import { isReviewResultSubmissionToolName } from "../../shared/review-submissions.js"
import { resolveBundledSkillsDir } from "../../shared/skill-discovery/resolve-skill-roots.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isInSandboxCluster } from "../../utils/sandbox.js"
import {
	getLaunchAgentPersona,
	holdAgentWorkerInactivity,
	isAgentWorker,
	runOutsideWorkerContext,
} from "../agent-worker-context.js"
import { WORKER_REPORT_TOOL_NAME } from "../agents/worker-report.js"
import { resolveToolPath } from "../artifacts/paths.js"
import { BASH_CONTROL_TOOL_NAME } from "../bash-background/bash-control-tool.js"
import { readE2eSeam } from "../e2e-seam.js"
import { clearFermentGateDecision, getFermentGateDecision } from "../ferment/elevation-gate.js"
import { CLOUD_DECISION_OPTION, EXECUTE_LOCAL_DECISION_OPTION } from "../ferment/plan-review.js"
import { safeSendMessage } from "../ferment/safe-send.js"
import {
	getActive,
	getActiveId,
	hasActiveFerment,
	notifyFermentActive,
	onActiveFermentChange,
} from "../ferment/state.js"
import { isFermentToolName, isUserFacingFermentToolName } from "../ferment/tool-names.js"
import { FERMENT_V2_RESOURCE_ID, FERMENT_V2_TOOL_NAMES } from "../ferment-v2/constants.js"
import { buildApprovedPlanObjective, getFermentV2PlanExecutor } from "../ferment-v2/plan-executor.js"
import { startFermentRun } from "../ferment-v3/command.js"
import { isFermentRunPublish } from "../ferment-v3/publish-permission.js"
import { createBlockedDialogActivity, withBlocked } from "../herdr-events.js"
import { isIdeConnected } from "../ide-adapter/index.js"
import { isPathWithin } from "../lsp/utils.js"
import { decideAutoMcpCall } from "../mcp/auto-policy.js"
import { shouldSuppressFermentModeTools } from "../print-mode.js"
import { createSystemPromptBlocks } from "../prompt-construction/index.js"
import type { SystemPromptBlock } from "../prompt-construction/system-prompt-blocks.js"
import {
	createToolVisibility,
	getDisabledToolNames,
	type ToolVisibilityAPI,
} from "../prompt-construction/tool-visibility.js"
import { buildRemotePlanPromptWithIntent } from "../remote-run/prompt-builder.js"
import { isRemoteRunEnabled, runCloudAgent } from "../remote-run/runner.js"
import { isRawInputCaptureActive } from "../shared-input.js"
import { isStaleCtxError } from "../stale-ctx.js"
import { markHarnessSteer } from "../steer-marker.js"
import { CONFIRM_TODOS_TOOL_NAME, TODO_TOOL_NAMES } from "../todos/tool.js"
import { saveToolPlan } from "../work-attribution.js"
import { isDocCliCommand, isReadOnlyDocCliCommand, isUnderBundledSkillsDir } from "./bundled-skill-cli.js"
import { type BreakerOutcome, classifyToolCallViaBreaker } from "./classifier-breaker.js"
import {
	CLASSIFIER_RECOVERED_NOTICE,
	CLASSIFIER_UNAVAILABLE_PROMPT_SUBTITLE,
	CLASSIFIER_UNAVAILABLE_SUBAGENT_PROMPT_SUBTITLE,
	classifierBlockedNotice,
	classifierBlockReason,
	classifierBlockReasonCodeTail,
	classifierHealth,
} from "./classifier-health.js"
import { resolveClassifierCandidates } from "./classifier-models.js"
import { registerCommands } from "./commands.js"
import {
	type LoadedConfig,
	loadConfig,
	takeLegacyDefaultMigrationNotice,
	whenConfigWritesSettled,
	writeDefaultModeToUserConfig,
} from "./config.js"
import {
	BUILTIN_DENY,
	DANGEROUS_BYPASS_FLAG,
	DEFAULT_CONFIG,
	ESCALATED_PROMPT_TIMEOUT_MS,
	MODE_SETTLE_MS,
	PERMISSION_MODES_WITH_META as MODES,
	PERMISSIONS_ENV_KEY,
} from "./constants.js"
import { createEscalatedTerminalInteraction, type EscalatedPromptResult } from "./escalated-interaction.js"
import { flagModeFromOptions, parseModeString, resolveMode } from "./mode.js"
import {
	clearInitialPermissionMode,
	getPermissionMode,
	type InitialPermissionModeRegistration,
	persistPermissionModeIfChanged,
	recordInitialPermissionMode,
	resolveInitialPermissionModeDetailed,
	setPermissionMode,
} from "./mode-controller.js"
import { getSessionPermissionFlagController } from "./mode-controller-registry.js"
import { sanitizeIdentity, sanitizePermissionOrigin } from "./origin-text.js"
import {
	cancelEscalatedRequests,
	getParentSurface,
	type ParentSurface,
	type ParentSurfaceLevel,
	registerEscalationAbort,
	registerParentSurface,
	unregisterParentSurface,
} from "./parent-surface-registry.js"
import {
	PERMISSION_EVENTS,
	type PermissionClassifierCallCompletedPayload,
	type PermissionDecision,
	type PermissionDecisionSourceDetail,
	type PermissionToolDecisionPayload,
} from "./permissions-events.js"
import {
	clampMode,
	getAllowedModes,
	hasExecutableMode,
	hasOrgPolicyRestrictions,
	isFermentRunnable,
	isModeAllowed,
	releaseTargetForPlanApproval,
} from "./policy.js"
import { getPermissionPolicySource, registerPermissionPolicySource } from "./policy-source-registry.js"
import { PromptQueue, sessionPromptQueue } from "./prompt-queue.js"
import {
	type EscalatedCallStatus,
	MODE_CHANGED_ABORT_ERROR,
	type PermissionChoice,
	type PermissionOrigin,
	type PermissionRequest,
	type ToolPermissionPrompter,
} from "./prompter.js"
import planModeSupplement from "./prompts/plan-mode-supplement.js"
import {
	type ApprovalOutcome,
	buildPermissionChoices,
	type CompoundApprovalOutcome,
	promptForCompoundApproval,
	terminalPrompter,
	withWorkingHidden,
} from "./prompts.js"
import { routeApproval, routeQuestionnaire } from "./requester-registry.js"
import { evaluateRules, parseRules, stringifyRule } from "./rules.js"
import { SessionMemory } from "./session-memory.js"
import { canPromptThroughSession, resolveSessionPermissionPrompter } from "./session-prompter-registry.js"
import {
	executableName,
	hasHiddenShellEffects,
	isCompoundCommand,
	isDeviceSinkRedirectTarget,
	isHardBlockedBash,
	isOutputRedirectOperator,
	isReadOnlyBashCommand,
	isReadOnlyTool,
	isStaticRedirectWord,
	matchesVersionedExecutable,
	parseCommandSegments,
	SHELL_EVALUATORS,
	splitCompoundCommand,
} from "./taxonomy.js"
import { emitOutcomeDecision, emitToolDecision, ruleSourceDetail } from "./tool-decision-emitter.js"
import type {
	ClassifierResult,
	ModeChangeReason,
	PermissionMode,
	PermissionModeState,
	RiskScore,
	Rule,
	RuleSource,
	WorkerWorkspaceRoots,
} from "./types.js"

/**
 * Check whether a file path is within .kimchi/plans/ relative to cwd.
 * Accepts both relative paths (starting with .kimchi/plans/) and
 * absolute paths under <cwd>/.kimchi/plans/.
 * Path traversal is prevented by resolving to an absolute path first.
 */
export function isWithinKimchiPlans(filePath: string, cwd: string): boolean {
	const normalizedCwd = cwd.endsWith("/") ? cwd : `${cwd}/`
	const plansDir = `${normalizedCwd}.kimchi/plans/`

	// Resolve to absolute, normalizing any ".." components
	const abs = resolve(cwd, filePath)
	return abs.startsWith(plansDir)
}

// Safe default so any event that fires before session_start (and therefore
// before doLoadConfig) doesn't crash reading `loaded.config.*`.
const EMPTY_LOADED_CONFIG: LoadedConfig = {
	config: DEFAULT_CONFIG,
	allowBySource: { user: [], project: [], local: [], cli: [] },
	denyBySource: { user: [], project: [], local: [], cli: [] },
	paths: {},
}

// The unified catalog owns plan-mode visibility, including deliberate
// exceptions such as read-only bash and debugger tools.
const PLAN_MODE_TOOL_SET = new Set(getToolsForProfile("planning-adhoc").map((tool) => tool.name))

/**
 * Explains the live MCP surface on each plan-mode agent run. Without this the
 * model can mistake deliberately restricted writes for connector/auth failure.
 */
const PLAN_MODE_MCP_NOTE =
	"\n\nPlan mode is active: the `mcp` gateway is restricted to read-only operations (status, search, describe, server instructions, and read-only-qualified tool calls). All non-read-only `mcp__*` server tools are hidden while plan mode is on; read-only `mcp__*` tools remain available. Install/auth actions, explicit reconnects, and write-capable gateway calls are blocked. Hidden tools and mutating operations work again after the user leaves plan mode. If the user's request needs a mutating MCP operation, say it is unavailable in plan mode instead of reporting a connection or login problem."

// Tools that auto-approve in headless/auto modes without LLM classification.
// `agent`/`get_subagent_result`/`steer_subagent` are the agents-extension
// surface — `agent` is the canonical delegation tool, allowed without its own
// check because the child session checks its own calls; the other two are
// read-only/control-plane operations on already-approved spawns.
// `codemode` is a dispatcher: its nested calls pass through this same tool_call
// gate individually, so classifying the wrapper's source would double-gate them.
// `bash_control` is the control-plane companion of a background `bash` call: the
// originating command already passed the permission gate (prompt/classifier), so
// checking its state or stopping it needs no second approval.
//
// Names are lowercased because the tool_call handler lowercases event.toolName
// before comparing (see `const toolName = event.toolName.toLowerCase()` below).

/** Fallback for direct `handleConfirm`/`handleCompoundConfirm` callers that do
 *  not pass a per-session queue (tests): still serializes prompts. */
const sharedPromptQueue = new PromptQueue()

const BUILTIN_ALLOW_TOOL_NAMES = [
	"agent",
	"codemode",
	"get_subagent_result",
	"steer_subagent",
	// Like steer_subagent, a message changes nothing here; the receiving
	// session gates whatever it does with its own permission mode.
	"message_agent",
	// A watch only asks another session for one notice when its work ends.
	"watch_session",
	// Plan-review control plane: writes the plan artifact and opens the review
	// flow — there is nothing for permissions to gate here.
	SUBMIT_PLAN_TOOL_NAME,
	BASH_CONTROL_TOOL_NAME,
	...FERMENT_V2_TOOL_NAMES,
	...TODO_TOOL_NAMES,
	CONFIRM_TODOS_TOOL_NAME,
	WORKER_REPORT_TOOL_NAME,
]

export { notifyFermentActive }

/** Open or queued permission prompts per event bus (a session's own and its
 *  subagents'). The prompt queue shows them one at a time, so an escalated
 *  prompt must not count them as foreign dialogs: it would step aside for a
 *  prompt that is queued behind it, and neither would ever be shown. */
const permissionPromptDepth = new WeakMap<ExtensionAPI["events"], number>()

/** `withBlocked` for a prompt that goes through the prompt queue. */
async function withPermissionBlocked<T>(
	events: ExtensionAPI["events"],
	label: string,
	fn: () => Promise<T>,
): Promise<T> {
	permissionPromptDepth.set(events, (permissionPromptDepth.get(events) ?? 0) + 1)
	return withBlocked(events, label, async () => {
		try {
			return await fn()
		} finally {
			// Before the deactivation is emitted: for a moment the tally is one
			// too high, never one too low.
			permissionPromptDepth.set(events, Math.max(0, (permissionPromptDepth.get(events) ?? 1) - 1))
		}
	})
}

function canPrompt(ctx: ExtensionContext, worker = false): boolean {
	// A session host can explicitly expose a direct interaction. An unexposed
	// worker uses the classifier-then-parent-escalation flow so its request
	// carries origin metadata and lifecycle reporting to the parent surface.
	if (canPromptThroughSession(ctx)) return true
	if (worker || isAgentWorker()) return false
	return ctx.hasUI
}

/** Shared classifier fast path; consent-based acceptance has separate guards. */
function canClassifierSafeVerdictSkipPrompt(mode: PermissionMode, promptAvailable: boolean): boolean {
	return mode === "auto" || !promptAvailable
}

/**
 * Whether a classifier answer lets the call run where a "safe" verdict would:
 * a "safe" verdict, or a "requires-confirmation" verdict scored low. A medium
 * or high score, an answer without a score and a failed classification still
 * need a person.
 */
function classifierAnswerRunsUnprompted(verdict: ClassifierResult): boolean {
	if (!verdict.ok) return false
	return verdict.verdict === "safe" || verdict.riskScore === "low"
}

/** What a successful classification answered, for the decision event. Enums only. */
function classifierDecisionFacts(verdict: ClassifierResult): PermissionToolDecisionPayload["classifier"] {
	if (!verdict.ok) return undefined
	return { verdict: verdict.verdict, ...(verdict.riskScore ? { riskScore: verdict.riskScore } : {}) }
}

function isWithinWorkerCwd(cwd: string, candidate: string): boolean {
	const remainder = relative(cwd, candidate)
	return remainder === "" || (!isAbsolute(remainder) && remainder !== ".." && !remainder.startsWith(`..${sep}`))
}

const PATH_EXPORT_PREFIX = /^\s*export\s+PATH=('[^'\n]*'|"(?:[^"\\\n]|\\.)*"|[^\s;&|<>()`"'\\\n]+)\s*&&\s*/

/** Strip only simple PATH exports before the scoped command. Other exports and
 * substitutions keep the ordinary fail-closed path. The classifier still sees
 * and judges the original command, including the chosen toolchain. */
function stripLeadingPathExports(command: string): string | null {
	let remaining = command
	while (/^\s*export\b/.test(remaining)) {
		const match = PATH_EXPORT_PREFIX.exec(remaining)
		const value = match?.[1]
		if (!match || !value || value.includes("`") || value.includes("$(")) return null
		const unquoted = !value.startsWith("'") && !value.startsWith('"')
		const withoutPathReferences = value.replace(/\$\{PATH\}|\$PATH(?![A-Za-z0-9_])/g, "")
		if (unquoted && /[{}*?[~]/.test(withoutPathReferences)) return null
		if (withoutPathReferences.includes("$")) return null
		remaining = remaining.slice(match[0].length)
	}
	return remaining
}

/** Resolve a destination through symlinks. Missing components are appended to
 * the nearest existing ancestor's real path; dangling symlinks and every other
 * filesystem error fail closed. */
async function canonicalizeDestination(target: string): Promise<string | undefined> {
	let ancestor = target
	const missing: string[] = []
	while (true) {
		try {
			await lstat(ancestor)
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return undefined
			const parent = dirname(ancestor)
			if (parent === ancestor) return undefined
			missing.unshift(basename(ancestor))
			ancestor = parent
			continue
		}
		try {
			return resolve(await realpath(ancestor), ...missing)
		} catch {
			return undefined
		}
	}
}

const INTERPRETER_FAMILIES = {
	deno: ["deno"],
	javascript: ["node", "nodejs", "bun"],
	perl: ["perl"],
	php: ["php"],
	python: ["python"],
	ruby: ["ruby"],
	shell: SHELL_EVALUATORS,
} as const
const MAX_INSTALL_EVAL_DEPTH = 3

type InterpreterFamily = keyof typeof INTERPRETER_FAMILIES

const BUN_PACKAGE_MANAGER_SUBCOMMANDS = new Set(["add", "install"])
const INTERPRETER_EVALUATION_FLAGS: Record<Exclude<InterpreterFamily, "deno">, readonly string[]> = {
	javascript: ["-e", "--eval", "-p", "--print"],
	perl: ["-e", "-E"],
	php: ["-r", "--run"],
	python: ["-c"],
	ruby: ["-e"],
	shell: ["-c"],
}

/** A numeric suffix that we do not recognize is not a new safe interpreter:
 * re-check it without consent rather than guessing which flags it accepts. */
function classifyInterpreter(executable: string): InterpreterFamily | "unknown" | undefined {
	for (const [family, basenames] of Object.entries(INTERPRETER_FAMILIES) as Array<
		[InterpreterFamily, readonly string[]]
	>) {
		if (matchesVersionedExecutable(executable, basenames)) return family
		if (
			basenames.some((basename) => executable.startsWith(basename) && /^\d/.test(executable[basename.length] ?? ""))
		) {
			return "unknown"
		}
	}
	return undefined
}

/** Return a payload only for the simple forms whose nested command can be
 * parsed without guessing at interpreter flags. Other forms fail closed. */
function nestedShellCommand(tokens: readonly string[]): string | undefined {
	if (tokens[0] === "eval" && tokens.length > 1) return tokens.slice(1).join(" ")
	if (
		matchesVersionedExecutable(executableName(tokens[0] ?? ""), SHELL_EVALUATORS) &&
		tokens[1] === "-c" &&
		tokens.length === 3
	) {
		return tokens[2]
	}
	return undefined
}

function hasUnsupportedInterpreterEvaluation(tokens: readonly string[]): boolean {
	return tokens.some((token, index) => {
		const executable = executableName(token)
		const args = tokens.slice(index + 1)
		if (executable === "eval") return true
		// env -S/--split-string hides the interpreter and its flags in one word.
		// Other env options can likewise change execution; do not guess them.
		if (executable === "env") return args.some((arg) => arg.startsWith("-"))
		const family = classifyInterpreter(executable)
		if (family === "unknown") return true
		if (family === undefined) return false
		if (family === "deno") return args[0] === "eval"
		// Package-operation flags belong to the package manager, not Bun's JS
		// interpreter. Other interpreters check only their actual inline-eval forms.
		if (executable === "bun" && BUN_PACKAGE_MANAGER_SUBCOMMANDS.has(args[0] ?? "")) return false
		return args.some((arg) =>
			INTERPRETER_EVALUATION_FLAGS[family].some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
		)
	})
}

/**
 * Consent can remove a prompt only for a simple shell call whose execution cwd
 * and command paths stay under the canonical checkout root. Output redirects
 * may use any host-authorized root or an exact device sink; anything harder to
 * prove keeps the ordinary prompt or headless block. This is defense-in-depth,
 * not a shell sandbox.
 */
async function hasDeterministicUserApprovalScope(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	workspaceRoots?: WorkerWorkspaceRoots,
	depth = 0,
): Promise<boolean> {
	if (toolName !== "bash" || typeof input.command !== "string" || depth >= MAX_INSTALL_EVAL_DEPTH) return false
	// Newlines can execute a separate command outside the parsed install prefix,
	// and a final backslash leaves shell parsing incomplete. Keep consent static.
	if (/[\r\n]/.test(input.command) || input.command.endsWith("\\")) return false
	const checkoutRoot = resolve(cwd, workspaceRoots?.checkoutRoot ?? cwd)
	const outputRoots = (workspaceRoots?.outputRoots ?? []).map((root) => resolve(cwd, root))
	const roots = [checkoutRoot, ...outputRoots]
	const executionCwd = input.cwd === undefined ? cwd : typeof input.cwd === "string" ? resolve(cwd, input.cwd) : null
	if (!executionCwd || !isWithinWorkerCwd(checkoutRoot, executionCwd)) return false
	const command = stripLeadingPathExports(input.command)
	if (command === null) return false
	const segments = parseCommandSegments(command)
	if (segments.length !== 1) return false
	const segment = segments[0]
	if (!segment || segment.tokens.length === 0 || segment.env.length > 0) return false
	if (segment.expansion.param || segment.expansion.brace || segment.expansion.globs.length > 0) return false
	if (["cd", "pushd", "popd"].includes(segment.tokens[0] ?? "")) return false
	const hasAttachedShortOption = segment.tokens.some(
		(token) =>
			token.startsWith("-") &&
			!token.startsWith("--") &&
			(token.includes("=") || (token.length > 2 && /^-[A-Za-z][^=]/.test(token))),
	)
	if (hasAttachedShortOption) return false
	const isScopedPath = (value: string, scopedRoots: readonly string[]): boolean => {
		if (value.startsWith("~") || value.split(/[\\/]/).includes("..")) return false
		return !isAbsolute(value) || scopedRoots.some((root) => isWithinWorkerCwd(root, resolve(value)))
	}
	const commandTokenValue = (token: string): string =>
		token.startsWith("--") && token.includes("=") ? token.slice(token.indexOf("=") + 1) : token
	const tokensAreScoped = segment.tokens.every((token) => isScopedPath(commandTokenValue(token), [checkoutRoot]))
	if (!tokensAreScoped) return false
	const nestedCommand = nestedShellCommand(segment.tokens)
	if (nestedCommand === undefined && hasUnsupportedInterpreterEvaluation(segment.tokens)) return false
	if (
		nestedCommand !== undefined &&
		!(await hasDeterministicUserApprovalScope(
			toolName,
			{ ...input, command: nestedCommand },
			cwd,
			workspaceRoots,
			depth + 1,
		))
	) {
		return false
	}
	let realCheckoutRoot: string
	let realOutputRoots: string[]
	try {
		realCheckoutRoot = await realpath(checkoutRoot)
		realOutputRoots = await Promise.all(outputRoots.map((root) => realpath(root)))
	} catch {
		return false
	}
	let realExecutionCwd: string
	try {
		realExecutionCwd = await realpath(executionCwd)
	} catch {
		return false
	}
	if (!isWithinWorkerCwd(realCheckoutRoot, realExecutionCwd)) return false
	// A nested payload was checked as command text above, not as a pathname.
	// Only the outer interpreter executable remains to canonicalize here.
	const pathTokens = nestedCommand === undefined ? segment.tokens : [segment.tokens[0] ?? ""]
	for (const token of pathTokens) {
		const tokenPath = resolve(realExecutionCwd, commandTokenValue(token))
		const realTokenPath = await canonicalizeDestination(tokenPath)
		if (realTokenPath === undefined || !isWithinWorkerCwd(realCheckoutRoot, realTokenPath)) return false
	}
	const realRoots = [realCheckoutRoot, ...realOutputRoots]
	for (const op of segment.ops) {
		if (op.op === ">&") {
			if (op.target === "-") return false
			if (op.target !== undefined && /^\d+$/.test(op.target)) continue
		}
		if (!isOutputRedirectOperator(op.op) || !op.target || !op.targetWord) return false
		if (!isStaticRedirectWord(op.targetWord)) return false
		if (isDeviceSinkRedirectTarget(op.target)) continue
		if (!isScopedPath(op.target, roots)) return false
		const target = await canonicalizeDestination(resolve(executionCwd, op.target))
		if (target === undefined || !realRoots.some((root) => isWithinWorkerCwd(root, target))) return false
	}
	return true
}

function resolvePrompter(ctx: ExtensionContext, worker = false): ToolPermissionPrompter | undefined {
	const sessionPrompter = resolveSessionPermissionPrompter(ctx)
	if (sessionPrompter) return sessionPrompter
	if (worker || isAgentWorker()) return undefined

	return ctx.hasUI ? terminalPrompter(ctx) : undefined
}

/**
 * Build the plan-mode prompt supplement system-prompt block. The mode
 * resolver is injected so tests can drive the block deterministically
 * without booting the full extension — the block's ONLY declared input
 * is the runtime permission mode (see system-prompt-stability tests).
 */
export function buildPlanModeSupplementBlock(getMode: () => PermissionModeState): SystemPromptBlock {
	return {
		id: "plan-mode-supplement",
		render: () => {
			if (getMode().mode !== "plan") return undefined
			return planModeSupplement.trim()
		},
	}
}

export interface PermissionsExtensionOptions {
	/**
	 * Pre-approves a tool call once deny rules, the plan gate, and the read-only
	 * checks have run — it never overrides a deny. For host-spawned agents whose
	 * narrowly scoped operations would otherwise hit the classifier (e.g. the
	 * Ferment V2 verifier creating new probe files).
	 */
	preApproved?: (toolName: string, input: Record<string, unknown>) => boolean
}

export interface WorkerPermissionsOptions extends PermissionsExtensionOptions {
	parentSessionId: string
	persona: string
	/** Manager-owned agent ID used for prompt identity and ACP call-ID namespacing. */
	agentId?: string
	/** User-facing task summary that distinguishes parallel workers of one persona. */
	description?: string
	/**
	 * `false` keeps this worker failing closed: a call the classifier does not
	 * clear is blocked instead of being put to the user in the main session.
	 * For hidden host-run subagents (the Ferment V2 verifier), whose contract is
	 * that they never prompt. Defaults to asking.
	 */
	askParent?: boolean
	/** Fixed mode for this worker only; parent mode changes and session persistence are untouched. */
	modeOverride?: PermissionModeState
	/** Trusted-host facts about explicit user approvals and their scope, supplied to the classifier. */
	userApprovals?: readonly string[]
	/**
	 * Host-controlled roots for this worker. Ordinary classifier decisions treat
	 * all roots as project-local; consent-backed install execution stays checkout-scoped
	 * and uses additional roots only for output redirects. Relative roots resolve against its cwd.
	 */
	workspaceRoots?: WorkerWorkspaceRoots
}

type GateOptions = ({ role: "main" } & PermissionsExtensionOptions) | ({ role: "worker" } & WorkerPermissionsOptions)

const hostGateOptions = new WeakMap<object, PermissionsExtensionOptions>()

/**
 * The permissions extension with host-specific options (the default export
 * uses none). Passed to a subagent spawn, this factory is not loaded: the
 * runner folds its options into the subagent's own gate, so the child keeps a
 * single gate that follows the parent session's policy.
 */
export function createPermissionsExtension(options: PermissionsExtensionOptions = {}): (pi: ExtensionAPI) => void {
	const extension = (pi: ExtensionAPI): void => registerPermissions(pi, { ...options, role: "main" })
	hostGateOptions.set(extension, options)
	return extension
}

/** The options of a gate built by {@link createPermissionsExtension}; undefined for any other extension. */
export function getPermissionsExtensionOptions(extension: InlineExtension): PermissionsExtensionOptions | undefined {
	return hostGateOptions.get(typeof extension === "function" ? extension : extension.factory)
}

export default function permissionsExtension(pi: ExtensionAPI): void {
	registerPermissions(pi, { role: "main" })
}

export function createWorkerPermissionsExtension(options: WorkerPermissionsOptions): (pi: ExtensionAPI) => void {
	return (pi) => registerPermissions(pi, { ...options, role: "worker" })
}

function isRegisteredReviewResultSubmission(pi: ExtensionAPI, toolName: string): boolean {
	return isReviewResultSubmissionToolName(toolName) && ToolProfileManager.isProviderReadOnlyTool(pi, toolName)
}

function isRegisteredReviewOrchestrationTool(pi: ExtensionAPI, toolName: string): boolean {
	return isCoordinatorReviewOrchestrationTool(pi, toolName)
}

function registerPermissions(pi: ExtensionAPI, options: GateOptions): void {
	const isWorker = options.role === "worker"
	const configuredModeOverride = options.role === "worker" ? options.modeOverride : undefined
	// Every worker-mode entry point applies org policy, including exported factory callers.
	const modeOverride = configuredModeOverride
		? { ...configuredModeOverride, mode: clampMode(configuredModeOverride.mode) }
		: undefined
	const userApprovals = options.role === "worker" ? options.userApprovals : undefined
	const workspaceRoots = options.role === "worker" ? options.workspaceRoots : undefined
	const classifierWorkspaceRoots = workspaceRoots
		? [workspaceRoots.checkoutRoot, ...workspaceRoots.outputRoots]
		: undefined
	if (!isWorker) {
		pi.registerFlag("plan", {
			description: "Start in plan mode (read-only exploration).",
			type: "boolean",
			default: false,
		})
		pi.registerFlag("yolo", {
			description: "Start in YOLO mode (auto-approve everything, no classifier — your deny rules still apply).",
			type: "boolean",
			default: false,
		})
		pi.registerFlag("auto", {
			description: "Start in autonomous mode (YOLO with classifier).",
			type: "boolean",
			default: false,
		})
		pi.registerFlag(DANGEROUS_BYPASS_FLAG, {
			description:
				"DANGER: Skip ALL permission checks including denylist (sudo, .env writes), rules, classifier, and prompts. Intended for throwaway/sandbox environments only.",
			type: "boolean",
			default: false,
		})
		pi.registerFlag("permissions-config", {
			description: "Path to a permissions.json file that replaces user/project configs.",
			type: "string",
		})
		pi.registerFlag("allow-tool", {
			description: "Add a session allow rule (may repeat via comma-separated list).",
			type: "string",
		})
		pi.registerFlag("deny-tool", {
			description: "Add a session deny rule (may repeat via comma-separated list).",
			type: "string",
		})
	}

	const session = new SessionMemory()
	const classifierWarnings = new Set<string>()
	// This session's parent surface, registered while it can reach its user so
	// subagents can hand it their classifier warnings and escalate permission
	// prompts when their classifier fails or requires confirmation.
	let parentSurface: ParentSurface | undefined
	let parentSurfaceSessionId: string | undefined

	/**
	 * Route a classifier notice to a human. A subagent worker has no UI of its
	 * own: its warning goes to the parent session's registered sink, prefixed
	 * with the subagent persona when known, falling back to stderr when the
	 * parent is gone or its context is stale. Sessions with a UI get a toast;
	 * every other context gets stderr, so a blocked call is never silent.
	 */
	function reportClassifierNotice(ctx: ExtensionContext, message: string, level: ParentSurfaceLevel): void {
		// Identity comes from this worker extension's immutable role arguments;
		// parallel workers cannot overwrite one another's parent or persona.
		if (options.role === "worker") {
			const surface = getParentSurface(options.parentSessionId)
			if (surface) {
				const prefixed = `[${sanitizeIdentity(options.persona) ?? "assistant"}] ${message}`
				try {
					surface.notify(prefixed, level)
					return
				} catch (err) {
					// The parent session was replaced mid-run — its UI surface is
					// gone. Fall through to stderr rather than failing the gate.
					if (!isStaleCtxError(err)) throw err
				}
			}
		}
		if (ctx.hasUI) {
			ctx.ui.notify(message, level)
		} else {
			// stderr for both levels: stdout is program output in print runs.
			console.error(message)
		}
	}

	/** Emit health for a real classifier call, plus recovery and prompt notices. */
	function reportClassifierHealth(
		ctx: ExtensionContext,
		outcome: BreakerOutcome,
		candidates: Parameters<typeof classifierHealth>[1],
		missingRefs: string[],
		promptAvailable: boolean,
	): void {
		const { result, tripped, recovered, fromBreaker } = outcome
		// Health events describe real classifier calls; a stored breaker failure
		// is a cache hit, not a new failure.
		if (!fromBreaker) {
			const health = classifierHealth(result, candidates, missingRefs, ctx.signal)
			if (health) {
				pi.events.emit(health.channel, health.payload)
				// A degraded result (a fallback model answered, or a model ref is
				// missing) is an event only: the call was classified and the user
				// can do nothing about it, so nothing is shown.
				if (health.channel === PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE && promptAvailable) {
					// The health line is for the prompt path only: without a
					// prompt the call is blocked below, and that notice names the
					// cause — sending both would warn twice for one call. A trip
					// warns every time; failures the breaker ignores (bad output,
					// no candidates, no API key) warn once per session.
					if (tripped) {
						reportClassifierNotice(ctx, health.message, "warning")
					} else if (!classifierWarnings.has(health.notifyKey)) {
						classifierWarnings.add(health.notifyKey)
						reportClassifierNotice(ctx, health.message, "warning")
					}
				}
			}
		}
		if (recovered) {
			// A probe succeeded and closed the breaker — say so once.
			reportClassifierNotice(ctx, CLASSIFIER_RECOVERED_NOTICE, "info")
		}
	}

	// Calls this worker asked its parent about. The parent's surface may keep
	// a card for each of them; an entry stays until the parent has been told
	// how the call ended.
	const escalatedCalls = new Set<string>()

	/**
	 * Tell the parent surface where an escalated call stands. The answer to a
	 * permission request does not say this: an allowed call can still fail,
	 * and a request withdrawn by a mode change is decided again.
	 */
	function reportEscalatedCall(toolCallId: string | undefined, status: EscalatedCallStatus): void {
		if (options.role !== "worker" || toolCallId === undefined || !escalatedCalls.has(toolCallId)) return
		if (status !== "running") escalatedCalls.delete(toolCallId)
		try {
			getParentSurface(options.parentSessionId)?.reportEscalatedCall?.({
				toolCallId,
				agentId: options.agentId,
				status,
			})
		} catch {
			// Reporting is display only; it must never change the call's outcome.
		}
	}

	/**
	 * Try the parent surface for a worker's unapproved call. A wrapped result
	 * distinguishes an allow (`result === undefined`) from an unavailable or
	 * failed route (`undefined`), which must fall back to the existing block.
	 */
	async function requestWorkerApproval(
		event: ToolCallEvent,
		ctx: ExtensionContext,
		permissionMode: PermissionMode,
		toolName: string,
		input: Record<string, unknown>,
		subtitle: string,
		riskScore?: RiskScore,
		classifierFailureCode?: ConfirmOptions["classifierFailureCode"],
		signal?: AbortSignal,
	): Promise<{ result: PromptOutcome } | undefined> {
		if (options.role !== "worker" || options.askParent === false) return undefined
		const requestPermission = getParentSurface(options.parentSessionId)?.requestPermission
		if (!requestPermission) return undefined
		const origin: PermissionOrigin =
			sanitizePermissionOrigin({
				persona: options.persona,
				agentId: options.agentId,
				description: options.description,
			}) ?? {}
		let releaseHold = () => {}
		// Without an id the tool's result cannot be matched to this call later.
		if (event.toolCallId !== undefined) escalatedCalls.add(event.toolCallId)
		try {
			releaseHold = holdAgentWorkerInactivity()
			// One prompt for the whole call, including compounds. Remembered rules
			// land in this worker's own session memory and survive its resume cycle.
			const choices = buildPermissionChoices(toolName, input, "for this subagent")
			const result = await handleConfirm(event, {
				ctx,
				pi,
				input,
				subtitle,
				signal,
				riskScore,
				classifierFailureCode,
				session,
				activeAborts: activeAbortControllers,
				promptToolCalls: activePromptToolCalls,
				allRules,
				permissionMode,
				worker: true,
				promptQueue: sessionPromptQueue(ctx.sessionManager),
				prompter: { request: (request) => requestPermission({ ...request, origin }) },
				// Keep the main session's option order. The parent TUI waits for
				// an idle editor instead of relying on deny-first ordering.
				choices,
			})
			return { result }
		} catch {
			// No parent, a stale surface, an unanswered prompt, an abort, or any
			// other route error fails closed through the caller's existing block.
			return undefined
		} finally {
			releaseHold()
		}
	}

	const builtinRules: Rule[] = parseRules(BUILTIN_DENY, "deny", "builtin")
	// Base KIMCHI_PERMISSIONS env var used as a launch-time default. Subagent
	// inheritance is handled separately in session_start via the parent session's
	// per-session env key.
	const permissionsEnvFlag = process.env[PERMISSIONS_ENV_KEY]
	let loaded: LoadedConfig = EMPTY_LOADED_CONFIG
	let configRules: Rule[] = []
	let currentCtx: ExtensionContext | undefined
	let initialPermissionModeRegistration: InitialPermissionModeRegistration | undefined
	// The bundled skills dir the binary ships — the dir the doc-cli route loads
	// its staged CLI bundles from. Resolved per session; process-constant in
	// practice. The doc-cli allow itself needs no anchor (the binary resolves
	// the script, not the model); this root backs the write/edit denial that
	// keeps the load path unplantable.
	let bundledSkillCliRoot: string | null = null
	let appliedPermissionMode: PermissionModeState | undefined
	let applyingPermissionMode = false
	let preFermentMode: PermissionModeState | undefined
	let lastActiveFermentId: string | undefined
	let cliMode: PermissionMode | undefined
	// Session-held slug of the plan currently being drafted. Kept across rework
	// turns so rewrites overwrite the same file even if the plan title changes;
	// released when the plan is approved (execute / start-as-ferment) or the
	// session restarts.
	let activePlanSlug: string | undefined
	// Per-session count of plan-mode stall nudges (model stopped after tool
	// calls without calling submit_plan). Keyed by session ID so concurrent
	// sessions don't share a budget. Reset when submit_plan is called, when
	// the mode leaves plan, and on session restart.
	const planStopNudgeCounts = new Map<string, number>()
	let planModeApplied = false
	let planModeHiddenTools: string[] = []
	let restoreMcpAfterPlan = false
	const planToolVisibility: ToolVisibilityAPI | undefined = isWorker ? undefined : createToolVisibility(pi)
	/** Tracks all active permission prompt abort controllers for concurrent tool calls. */
	const activeAbortControllers = new Set<AbortController>()
	/** Associates each open permission prompt's abort controller with its tool
	 *  call, so mode changes that dismiss prompts can be attributed per call. */
	const activePromptToolCalls = new Map<AbortController, string>()
	const dialogActivity = isWorker
		? undefined
		: createBlockedDialogActivity(pi.events, () => permissionPromptDepth.get(pi.events) ?? 0)
	/** Mode-change reasons queued per tool call whose prompt a mode change
	 *  dismissed. Consumed when the re-evaluation loop observes the "aborted"
	 *  return; entries never survive the tool call's evaluation. */
	const pendingModeChangeDismissals = new Map<string, ModeChangeReason[]>()
	let unsubscribeTerminalInput: (() => void) | null = null
	let lastTerminalInputAt = Number.NEGATIVE_INFINITY
	/** When this session's mode last changed; see `whenModeSettled`. */
	let lastModeChangeAt = Number.NEGATIVE_INFINITY
	let unsubscribePermissionFlagController: (() => void) | undefined
	let unregisterMainPolicy: (() => void) | undefined
	const registerParentAbort: ConfirmOptions["registerParentAbort"] = isWorker
		? (controller, toolCallId) => {
				return registerEscalationAbort(options.parentSessionId, toolCallId, controller, options.agentId)
			}
		: undefined
	let workerMode: PermissionModeState | undefined
	let workerRules: Rule[] | undefined
	let workerDangerBypass: boolean | undefined

	// Plan completion menu state: tracks whether the agent used tools during the
	// current user-input cycle so we can detect text-only turns (plan output).

	function rebuildConfigRules(): void {
		configRules = [
			...parseRules(loaded.allowBySource.local, "allow", "local"),
			...parseRules(loaded.allowBySource.project, "allow", "project"),
			...parseRules(loaded.allowBySource.user, "allow", "user"),
			...parseRules(loaded.denyBySource.local, "deny", "local"),
			...parseRules(loaded.denyBySource.project, "deny", "project"),
			...parseRules(loaded.denyBySource.user, "deny", "user"),
		]
	}

	/**
	 * Returns the current permission mode flag or falls back to a user default.
	 */
	function getRuntimePermissionMode(): PermissionModeState {
		if (isWorker) {
			const state =
				modeOverride ?? workerMode ?? resolveMode({ env: permissionsEnvFlag, config: loaded.config.defaultMode })
			return isModeAllowed(state.mode) ? state : { ...state, mode: clampMode(state.mode) }
		}
		const runtimeMode = currentCtx && getPermissionMode(currentCtx.sessionManager.getSessionId())
		return resolveMode({
			runtime: runtimeMode,
			flag: cliMode,
			env: permissionsEnvFlag,
			config: loaded.config.defaultMode,
		})
	}

	/**
	 * Set current permission mode, keeps the controller in sync, and
	 * persists the env key for sub-agents.
	 */
	function setRuntimePermissionMode(ctx: ExtensionContext, mode: PermissionModeState, skipNotify?: boolean): void {
		setPermissionMode(ctx.sessionManager.getSessionId(), mode, skipNotify)
	}

	/**
	 * Persist the current permission mode to the session log if it diverges from
	 * the last logged value, or if there is no logged value yet.
	 */
	function maybePersistPermissionMode(ctx: ExtensionContext, reason?: ModeChangeReason): void {
		const mode = getRuntimePermissionMode()
		if (mode.reason === "org_policy") return
		persistPermissionModeIfChanged(ctx.sessionManager, pi.appendEntry, mode, reason)
	}

	/** Mode-change reasons that count as the user changing a setting. The sticky
	 *  user-config write must not fire for lifecycle-driven moves — ferment
	 *  elevation/restore, plan-approval release, org-policy clamps, questionnaire
	 *  promotion, spawn-failure reverts — those are per-session state, not a
	 *  preference the user wants every future session to start in.
	 *
	 *  A controller set (an ACP client's set_config_option) is not saved either:
	 *  an ACP client keeps its own default mode and sends it with each new
	 *  session (Kimchi Studio does, from its Chat/Code settings), so saving it
	 *  would overwrite the mode the user picked in the TUI every time. */
	const STICKY_USER_MODE_REASONS: ReadonlySet<ModeChangeReason> = new Set(["user_shift_tab", "command"])

	/**
	 * Persist a user-chosen mode as `defaultMode` in the user's global
	 * permissions.json so it survives restarts and new sessions, and warn when
	 * a higher-precedence source (KIMCHI_PERMISSIONS env, a trusted project or
	 * local config, a --permissions-config override) will keep the saved choice
	 * from being the effective mode of new sessions. Never throws: a refused or
	 * failed write degrades to a warning and the session keeps its runtime mode.
	 * The write runs in the background (it may wait for another process's
	 * lock); saves queue in call order, and session shutdown waits for them.
	 */
	function persistStickyDefaultMode(ctx: ExtensionContext, mode: PermissionMode): void {
		void writeDefaultModeToUserConfig(mode)
			.then((result) => {
				if (!result.written) {
					warnStickyOnce(ctx, `permissions: could not save default mode: ${result.error}`)
					return
				}
				const override = stickyDefaultOverrideFor(ctx, mode)
				if (override) warnStickyOnce(ctx, `permissions: default mode saved, but ${override}`)
			})
			.catch(() => {
				// The session may have ended before the save settled: nowhere to report.
			})
	}

	/** Sticky-save warnings already shown in this session. Cycling with
	 *  shift+tab saves on every step; the same override or failure is reported
	 *  once instead of on every keypress. */
	const shownStickyWarnings = new Set<string>()

	function warnStickyOnce(ctx: ExtensionContext, message: string): void {
		if (shownStickyWarnings.has(message)) return
		shownStickyWarnings.add(message)
		notifyUser(ctx, message, "warning")
	}

	/** Human-readable name of the higher-precedence source that wins new sessions
	 *  over the saved user default, or undefined when the save takes effect.
	 *  Exactly one warning names the single highest-precedence source that
	 *  applies — a matching source is silent and masks every lower one, since
	 *  the lower source cannot be effective anyway. */
	function stickyDefaultOverrideFor(ctx: ExtensionContext, mode: PermissionMode): string | undefined {
		// Precedence order: a direct CLI mode flag beats the env var beats the
		// config files — a session launched with any of them ignores the saved
		// user default, so the warning names the highest one that applies.
		if (cliMode) {
			if (cliMode === mode) return undefined
			const flagName =
				cliMode === "plan" ? "--plan" : cliMode === "auto" ? "--auto" : "--yolo / --dangerously-skip-permissions"
			return `the ${flagName} launch flag overrides it in sessions launched with that flag`
		}
		const envMode = parseModeString(process.env[PERMISSIONS_ENV_KEY])
		if (envMode) {
			if (envMode === mode) return undefined
			return `the KIMCHI_PERMISSIONS=${envMode} environment variable overrides it in new sessions`
		}
		const cliConfigPath = cliPermissionsConfigPath()
		const { loaded } = loadConfig({ cwd: ctx.cwd, cliConfigPath })
		// A file that fails to load above every file setting a mode forces
		// "default" (loadConfig), whatever the user's file says.
		if (loaded.brokenModeFile && loaded.config.defaultMode !== mode)
			return `${loaded.brokenModeFile} fails to load, so new sessions start in "default" until it is fixed`
		if (cliConfigPath) {
			// A --permissions-config file replaces the global choice entirely: a
			// sparse file with no defaultMode of its own (defaultModeSource "builtin")
			// still keeps the saved mode from applying, because the effective mode
			// falls back to the built-in default instead of the user's file. Only a
			// matching effective mode stays silent.
			if (loaded.config.defaultMode === mode) return undefined
			return `the --permissions-config file (${loaded.paths.cliOverride ?? cliConfigPath}) replaces the global choice in new sessions`
		}
		if (loaded.config.defaultMode === mode) return undefined
		switch (loaded.defaultModeSource) {
			case "local":
				return `${loaded.paths.local} overrides it in new sessions`
			case "project":
				return `${loaded.paths.project} overrides it in new sessions`
			default:
				return undefined
		}
	}

	/** A permissions CLI flag. A worker has no flags of its own registered, so
	 *  it reads the parent process's parsed arguments. */
	function readCliFlag(name: "permissions-config" | "allow-tool" | "deny-tool"): string | boolean | undefined {
		if (!isWorker) return pi.getFlag(name)
		const value = getParsedCliArgs().options[name]
		return Array.isArray(value) ? value.join(",") : value
	}

	function cliPermissionsConfigPath(): string | undefined {
		const value = readCliFlag("permissions-config")
		return typeof value === "string" ? value : undefined
	}

	function allRules(): Rule[] {
		if (isWorker) return [...session.all(), ...(workerRules ?? [...configRules, ...builtinRules])]
		return [...session.all(), ...configRules, ...builtinRules]
	}

	function isDangerBypass(): boolean {
		if (isWorker) return workerDangerBypass ?? isInSandboxCluster()
		return pi.getFlag(DANGEROUS_BYPASS_FLAG) === true || isInSandboxCluster()
	}

	function refreshWorkerPolicy(ctx: ExtensionContext): void {
		if (options.role !== "worker") return
		const source = getPermissionPolicySource(options.parentSessionId)
		if (source) {
			workerMode = modeOverride ?? source.getMode()
			workerRules = source.getRules()
			loaded = source.getConfig()
			workerDangerBypass = source.isDangerBypass()
			return
		}
		// A vanished parent keeps the last snapshot. With no snapshot, fail into
		// the ordinary config/mode resolution chain rather than allowing the call.
		if (workerMode) return
		doLoadConfig(ctx)
		session.addMany(parseRules(loaded.allowBySource.cli, "allow", "cli"))
		session.addMany(parseRules(loaded.denyBySource.cli, "deny", "cli"))
		workerRules = [...configRules, ...builtinRules]
		workerMode =
			modeOverride ??
			resolveInitialPermissionModeDetailed(ctx.sessionManager, permissionsEnvFlag, undefined, loaded).state
		workerDangerBypass = isInSandboxCluster()
	}

	/**
	 * Wait until the mode has stayed unchanged for MODE_SETTLE_MS. Shift+Tab
	 * cycles default → plan → auto → yolo, so reaching a mode means passing
	 * through others. A call whose prompt was withdrawn by a mode change is
	 * decided after this wait, under the mode the user stopped on: a passing
	 * yolo must not approve it and a passing plan must not block it. A worker
	 * waits on its parent's clock; with no parent there is nothing to wait for.
	 */
	async function whenModeSettled(signal?: AbortSignal): Promise<void> {
		if (options.role === "worker") {
			await getPermissionPolicySource(options.parentSessionId)?.whenModeSettled(signal)
			return
		}
		while (!signal?.aborted) {
			const remaining = lastModeChangeAt + MODE_SETTLE_MS - Date.now()
			if (remaining <= 0) return
			await abortableDelay(remaining, signal)
		}
	}

	function isPlanModeTool(name: string): boolean {
		return (
			PLAN_MODE_TOOL_SET.has(name.toLowerCase()) ||
			ToolProfileManager.isProviderReadOnlyTool(pi, name) ||
			isReadOnlyTool(name)
		)
	}

	function applyPlanModeTools(): void {
		if (planModeApplied || !planToolVisibility) return
		try {
			// Track which tools plan mode is removing so `restoreToolsFromPlanMode`
			// can re-enable them. Without this snapshot, restore would be a no-op
			// because `ToolProfileManager.apply` (via `pi.setActiveTools`) does
			// not preserve the prior active-tool set.
			restoreMcpAfterPlan = pi.getActiveTools().includes("mcp")
			planModeHiddenTools = pi.getActiveTools().filter((name) => name !== "mcp" && !isPlanModeTool(name))
			// Register the disable vote with the cooperative visibility layer so
			// `restoreToolsFromPlanMode`'s `planToolVisibility.enable(...)` call
			// matches the matching disable vote (and so the snapshot below does
			// not re-surface these tools when `getDisabledToolNames` is read by
			// other extensions' `setActiveTools` calls).
			planToolVisibility.disable(planModeHiddenTools)
			ToolProfileManager.apply("planning-adhoc", "adhoc", pi)
			planModeApplied = true
		} catch {
			// Tool visibility may be unavailable; tool_call handler still enforces the policy.
		}
	}

	function restoreToolsFromPlanMode(): void {
		if (!planModeApplied || !planToolVisibility) return
		try {
			planToolVisibility.enable(planModeHiddenTools)
		} catch {
			// best-effort restore
		}
		if (restoreMcpAfterPlan && !getDisabledToolNames(pi).has("mcp")) {
			pi.setActiveTools([...new Set([...pi.getActiveTools(), "mcp"])])
		}
		restoreMcpAfterPlan = false
		planModeHiddenTools = []
		planModeApplied = false
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return
		const { mode } = getRuntimePermissionMode()
		const active = MODES.find((m) => m.mode === mode) ?? MODES[0]
		const name = `${resolvedSemanticFg(ctx.ui.theme, active.color)}${active.tuiLabel}${RST_FG}`
		const hint = ctx.ui.theme.fg("dim", "→ shift+tab")
		ctx.ui.setStatus("permissions-mode", `${name} ${hint}`)
	}

	function maybeShowPolicyWarning(ctx: ExtensionContext) {
		if (!ctx.hasUI) return
		const { mode, initiatedBy } = getRuntimePermissionMode()
		if (mode === "yolo" && initiatedBy === "user") {
			// The DANGER flag keeps the full bypass (deny rules included) — say so
			// instead of the yolo-mode wording, which is only true without it.
			// LENGTH CONSTRAINT: the yolo wording shares the TUI info line with
			// the update-restart notice ("Update installed · Restart to update");
			// the e2e test renders both at 160 columns, so keep this string short
			// enough for the notice to fit beside it (see
			// tests/e2e/tui/update-restart-notice.test.ts).
			const dangerBypass = isDangerBypass()
			ctx.ui.setStatus(
				"permissions-warning",
				dangerBypass
					? "WARNING: ALL permission checks disabled, including your deny rules. Use only in throwaway/sandbox environments."
					: "WARNING: prompts and classifier disabled in yolo mode. Your deny rules still apply. For sandbox use only.",
			)
		} else if (!hasExecutableMode()) {
			// Org policy is plan-only: no approved plan can ever proceed to
			// execution and shift+tab has nowhere to go. Surface that from session
			// start, persistently (ferment's degraded gate does the same), instead
			// of only a one-shot notify when the plan review menu opens.
			ctx.ui.setStatus("permissions-warning", "Org policy is plan-only — execution isn't available in this session.")
		} else {
			ctx.ui.setStatus("permissions-warning", undefined)
		}
	}

	function changeMode(
		ctx: ExtensionContext,
		current: PermissionMode,
		next: PermissionModeState,
		reason: ModeChangeReason,
		skipNotify?: boolean,
	): void {
		if (!isModeAllowed(next.mode)) {
			// Policy backstop: every entry seam rejects disallowed modes with proper
			// UX; anything that slips through is dropped here, keeping the current mode.
			const message = `permissions: mode "${next.mode}" is not allowed by your organization's policy`
			if (next.initiatedBy === "user") notifyUser(ctx, message, "warning")
			else console.error(message)
			return
		}
		const from = appliedPermissionMode ?? getRuntimePermissionMode()
		applyingPermissionMode = true
		try {
			setRuntimePermissionMode(ctx, next, skipNotify)
		} finally {
			applyingPermissionMode = false
		}
		if (current === "plan" && next.mode !== "plan") {
			restoreToolsFromPlanMode()
			// Leaving plan mode must also forget the profile-snapshot state. Do
			// NOT drop this clear as dead bookkeeping: removal looks safe — the vote
			// restore above keeps the surface correct for this very turn — but the
			// failure is delayed. The first MCP keep-alive/tool-metadata resync
			// (within a minute) calls reapplyCurrentProfile, which re-imposes the
			// stale read-only "planning-adhoc" profile on the executing session,
			// stripping edit/write/Agent/MCP permanently — and the symptom reads as
			// model behavior (the model "prefers" bash heredocs), not as an error,
			// which is why this survived a month of user reports before diagnosis.
			// The regression test "leaving plan mode forgets the profile snapshot so
			// keep-alive resyncs cannot re-impose the plan surface" fails without
			// it. Only the planning profile is ours to clear: a ferment profile
			// (e.g. applied mid-turn by activate_ferment_phase under an org-policy
			// restriction) is owned by the ferment lifecycle and its own re-apply
			// paths.
			try {
				if (ToolProfileManager.getCurrentProfile(pi) === "planning-adhoc") {
					ToolProfileManager.clearCurrentProfile(pi)
				}
			} catch (error) {
				// The vote restore above still covers this turn, but a failed clear
				// means the stale planning-adhoc profile persists and the MCP resyncs
				// will re-impose it — surface that degradation, not just the console.
				const message = `permissions: failed to clear the plan-mode tool profile — the read-only surface may be re-imposed by MCP resyncs (${error instanceof Error ? error.message : String(error)})`
				if (ctx.hasUI) ctx.ui.notify(message, "warning")
				else console.error(message)
			}
			activePlanSlug = undefined
			planStopNudgeCounts.delete(ctx.sessionManager.getSessionId())
		}
		if (next.mode === "plan") applyPlanModeTools()
		// Dismiss all active permission prompts so tool_call handlers re-evaluate
		// under the new mode. Record the dismissal reason per open prompt's tool
		// call — the re-evaluation loop attributes it to that call's mode-flap
		// diagnostics when it observes the "aborted" return. Unrelated mode
		// changes (no open prompts) record nothing.
		for (const toolCallId of activePromptToolCalls.values()) {
			const reasons = pendingModeChangeDismissals.get(toolCallId) ?? []
			reasons.push(reason)
			pendingModeChangeDismissals.set(toolCallId, reasons)
		}
		// The prompts go away at once; the calls behind them are decided again
		// only after the mode has settled (whenModeSettled).
		lastModeChangeAt = Date.now()
		for (const ctrl of activeAbortControllers) ctrl.abort()
		cancelEscalatedRequests(ctx.sessionManager.getSessionId(), MODE_CHANGED_ABORT_ERROR)
		activeAbortControllers.clear()
		activePromptToolCalls.clear()
		updateStatus(ctx)
		maybeShowPolicyWarning(ctx)
		appliedPermissionMode = next
		if (reason !== "session_start" && reason !== "org_policy" && next.initiatedBy === "user")
			maybePersistPermissionMode(ctx, reason)
		if (!isWorker && next.initiatedBy === "user" && STICKY_USER_MODE_REASONS.has(reason))
			persistStickyDefaultMode(ctx, next.mode)
		pi.events.emit(PERMISSION_EVENTS.MODE_CHANGED, { from, to: next, reason })
	}

	function cycleMode(ctx: ExtensionContext): void {
		const { mode: current } = getRuntimePermissionMode()
		const allowedModes = MODES.filter((m) => isModeAllowed(m.mode))
		const idx = allowedModes.findIndex((m) => m.mode === current)
		const next = allowedModes[(idx + 1) % allowedModes.length].mode
		changeMode(ctx, current, { mode: next, initiatedBy: "user", source: "runtime" }, "user_shift_tab")
	}

	/**
	 * Release an approved plan from plan mode into the highest execution mode the
	 * org policy allows. Returns false (with a user-facing message) when the
	 * policy allows no execution mode, so callers can skip execution. With no
	 * policy this preserves the historical release to auto.
	 */
	function releaseFromPlanForApproval(ctx: ExtensionContext): boolean {
		const target = releaseTargetForPlanApproval()
		if (!target) {
			ctx.ui.notify(
				"Your organization's policy only allows plan mode, so the approved plan cannot be executed.",
				"warning",
			)
			// A policy-blocked approval closes the review with no follow-up turn;
			// surfaces holding the prompt open across the review (ACP) need the close.
			notifyPlanReviewClosed(ctx.sessionManager.getSessionId())
			return false
		}
		if (getRuntimePermissionMode().mode === "plan") {
			changeMode(ctx, "plan", { mode: target, initiatedBy: "user", source: "runtime" }, "plan_approval")
		}
		return true
	}

	// Ferment calls notifyFermentActive() when a ferment is activated or cleared,
	// so permissions can switch to/from the highest policy-allowed execution mode.
	//
	// FIXME: ferment isn't tracked per session ID, so we assume that active
	// ferment change applies to the current session. This is fine for CLI usage,
	// but incorrect for ACP use where a single process may have multiple sessions (and therefore ferments)
	// running at the same time. Fix this when introducing ferment commands to ACP.
	if (!isWorker)
		onActiveFermentChange((hasActive) => {
			// Scoped decision teardown runs before ANY early return (including the
			// no-session and CLI-flag ones): a deactivation or an A→B active-ferment
			// switch must drop the deactivated ferment's own decision and degraded
			// marker — never another ferment's (ACP runs several per process).
			if (!hasActive) {
				if (lastActiveFermentId) clearFermentGateDecision(lastActiveFermentId)
				lastActiveFermentId = undefined
			} else {
				const nextId = getActiveId()
				// A→B switch: no deactivation event fires for A, so without this its
				// decision would leak — it is never read again (only the active
				// ferment's decision is) and never torn down.
				if (lastActiveFermentId && lastActiveFermentId !== nextId) {
					clearFermentGateDecision(lastActiveFermentId)
				}
				lastActiveFermentId = nextId
			}
			if (!currentCtx) return // No active session
			const current = getRuntimePermissionMode()
			if (current.source === "flag") return // explicit CLI flag always wins (post-clamp)
			if (!hasActive) {
				if (preFermentMode) {
					const saved = preFermentMode
					preFermentMode = undefined
					// Only restore the pre-ferment mode while the session is still on the
					// ferment elevation. If the user changed mode manually mid-ferment,
					// their choice wins over the restore.
					if (current.initiatedBy === "ferment") {
						changeMode(currentCtx, current.mode, saved, "ferment_restore")
					}
				}
				return
			}
			// Policy-aware elevation. Without a policy this preserves the historical
			// behavior (activation → yolo). With a policy the elevation follows the
			// gate decision recorded for this ferment (elevation-gate.ts); no decision
			// (e.g. draft-scoping activation before the execution gate ran) means no
			// mode change. A degraded decision drops plan → default once the ferment
			// is actually executing (plan cannot run steps; default is policy-allowed).
			const restricted = hasOrgPolicyRestrictions()
			const decision = restricted ? getFermentGateDecision(lastActiveFermentId) : undefined
			if (restricted && decision?.kind !== "elevated") {
				const activeFerment = getActive()
				const executing = activeFerment?.status === "running" || activeFerment?.status === "planned"
				if (decision?.kind === "degraded" && executing && current.mode === "plan" && isModeAllowed("default")) {
					if (current.initiatedBy === "user") preFermentMode = current
					changeMode(
						currentCtx,
						current.mode,
						{ mode: "default", source: "runtime", initiatedBy: "ferment" },
						"ferment_elevation",
					)
				}
				return
			}
			const target = restricted && decision?.kind === "elevated" ? decision.mode : "yolo"
			if (current.initiatedBy === "user") preFermentMode = current
			changeMode(
				currentCtx,
				current.mode,
				{
					mode: target,
					source: "runtime",
					initiatedBy: "ferment",
				},
				"ferment_elevation",
			)
		})

	function doLoadConfig(ctx: ExtensionContext): { errors: string[] } {
		const { loaded: lc, errors } = loadConfig({
			cwd: ctx.cwd,
			cliConfigPath: cliPermissionsConfigPath(),
			cliAllow: splitFlag(readCliFlag("allow-tool")),
			cliDeny: splitFlag(readCliFlag("deny-tool")),
		})
		loaded = lc
		rebuildConfigRules()
		pi.events.emit(PERMISSION_EVENTS.CONFIG_LOADED, {
			cwd: ctx.cwd,
			ruleCount: configRules.length + builtinRules.length,
			errors,
		})
		return { errors }
	}

	function approvedPlanTitle(planText: string, planPath: string | undefined, planSlug: string | undefined): string {
		const title = derivePlanTitle(planText)
		if (title !== "untitled-plan") return title
		if (planPath) return basename(planPath, extname(planPath))
		return planSlug ?? "Plan"
	}

	async function executePlan(
		ctx: ExtensionContext,
		planPath: string | undefined,
		planText: string,
		planSlug: string | undefined,
	): Promise<void> {
		// Notify subscribers (e.g. the ACP plan tracker) that planning ended and
		// the approved plan is now executing — pre-approval planning todos must
		// not be reported as plan progress.
		pi.events.emit(PERMISSION_EVENTS.PLAN_APPROVED, { planPath })
		if (isResourceEnabled(FERMENT_V2_RESOURCE_ID)) {
			const executor = getFermentV2PlanExecutor(pi)
			if (!executor) {
				ctx.ui.notify("Could not start the approved plan automatically.", "error")
				return
			}
			try {
				await executor(
					{
						objective: buildApprovedPlanObjective(planPath, planText),
						title: approvedPlanTitle(planText, planPath, planSlug),
						planText,
						...(planPath ? { planPath } : {}),
					},
					ctx,
				)
			} catch {
				ctx.ui.notify("Could not start the approved plan automatically.", "error")
			}
			return
		}
		// Send the approved plan as the execution trigger. No compaction needed —
		// the plan text is already in context from the planning conversation.
		const planRef = planPath ? `\n\nApproved plan saved to: ${planPath}` : ""
		pi.sendMessage(
			{
				customType: "plan-execute",
				content: markHarnessSteer(`The user approved the plan. Execute it now.${planRef}\n\n---\n\n${planText}`),
				display: false,
			},
			{ triggerTurn: true },
		)
	}

	let unsubscribePolicy: (() => void) | undefined
	pi.on("session_start", async (_event, ctx) => {
		bundledSkillCliRoot = resolveBundledSkillsDir()
		if (isWorker) {
			// Keep child approvals and the last parent snapshot across runs of the
			// same child. Resume may follow fork adoption, when the old parent
			// source no longer exists; the next tool call refreshes live policy.
			refreshWorkerPolicy(ctx)
			return
		}
		classifierWarnings.clear()
		currentCtx = ctx
		appliedPermissionMode = undefined
		applyingPermissionMode = false
		cliMode = undefined
		activePlanSlug = undefined
		planStopNudgeCounts.delete(ctx.sessionManager.getSessionId())
		const { errors } = doLoadConfig(ctx)
		if (bundledSkillCliRoot === null) {
			// Fail-open visibility: without the root the write/edit deny over the
			// doc-cli load path is inactive. Should only happen on a broken
			// install (staged dir missing) — say so instead of degrading silently.
			const msg = "permissions: bundled skills dir not found — the doc-cli write deny is inactive this session"
			notifyUser(ctx, msg, "warning")
		}

		for (const err of errors) {
			notifyUser(ctx, `permissions: ${err}`, "warning")
		}

		// Register a global terminal input listener so that the shift+tab shortcut
		// works even when a permission prompt (ExtensionSelectorComponent) has focus.
		if (unsubscribeTerminalInput) unsubscribeTerminalInput()
		if (ctx.hasUI) {
			unsubscribeTerminalInput = ctx.ui.onTerminalInput((data) => {
				lastTerminalInputAt = Date.now()
				if (matchesKey(data, "shift+tab")) {
					// Defer to a foreground UI that is forwarding raw terminal input
					// (e.g. the teleport overlay), so its consumer sees Shift+Tab.
					if (isRawInputCaptureActive()) return undefined
					// Kitty keyboard protocol sends both press and release events;
					// ignore the release to avoid cycling the mode twice per keystroke.
					if (!isKeyRelease(data)) {
						cycleMode(ctx)
					}
					return { consume: true }
				}
				return undefined
			})
		}

		// CLI-flag rules live in session memory so /permissions list shows them.
		session.addMany(parseRules(loaded.allowBySource.cli, "allow", "cli"))
		session.addMany(parseRules(loaded.denyBySource.cli, "deny", "cli"))

		// YOLO mode: --yolo and --dangerously-skip-permissions both set yolo mode (no classifier, auto-approve all)
		cliMode = flagModeFromOptions(getParsedCliArgs().options)

		const initial = resolveInitialPermissionModeDetailed(ctx.sessionManager, permissionsEnvFlag, cliMode, loaded)
		if (initialPermissionModeRegistration) {
			clearInitialPermissionMode(initialPermissionModeRegistration.sessionId, initialPermissionModeRegistration)
		}
		const sessionId = ctx.sessionManager.getSessionId()
		initialPermissionModeRegistration = recordInitialPermissionMode(sessionId, initial)
		const current: PermissionModeState =
			initial.requested === initial.state.mode ? initial.state : { ...initial.state, reason: "org_policy" }
		// The built-in default is not a request: when the org policy disallows
		// it, the session starts in the nearest allowed mode without a warning
		// every session — nobody asked for the mode that was refused.
		const requestedBuiltinDefault = initial.state.source === "config" && loaded.defaultModeConfigured !== true
		if (initial.requested !== current.mode && !requestedBuiltinDefault) {
			// The org policy silently downgraded the requested startup mode (CLI
			// flag, env, persisted entry, config default). Say so — the status line
			// shows the effective mode, but nothing else explains the difference.
			const message =
				`mode "${initial.requested}" is not allowed by your organization's policy — starting in "${current.mode}". ` +
				`Allowed: ${[...getAllowedModes()].join(", ")}`
			notifyUser(ctx, message, "warning")
		}
		// UI-only: a print session's stdout is its answer. It stays pending for
		// the next session with a UI in this process (ACP hosts many).
		if (ctx.hasUI && takeLegacyDefaultMigrationNotice()) {
			ctx.ui.notify(
				"Permissions: Kimchi now starts in auto mode. Safe tool calls run without asking, while others still require approval.\n" +
					"To change the mode, run /permissions or press Shift+Tab.",
				"info",
			)
		}
		let next = current
		// Active ferment → elevate so scoping/lifecycle work can proceed without
		// approval prompts. With a policy this follows the recorded gate decision;
		// at session start there is none yet, so the session keeps its resolved
		// mode and the resume gate (resumeFerment) asks before re-activation.
		// Without a policy this preserves the historical yolo elevation. The
		// elevation is persisted at the next before_agent_start as a ferment-owned
		// entry; resume skips ferment-owned entries, so the session restores the
		// previous user mode. Only applies when no explicit CLI mode flag was given.
		const restricted = hasOrgPolicyRestrictions()
		const gateDecision = restricted ? getFermentGateDecision(lastActiveFermentId) : undefined
		if (current.source !== "flag" && hasActiveFerment() && (!restricted || gateDecision?.kind === "elevated")) {
			if (current.initiatedBy === "user") preFermentMode = current
			next = {
				mode: restricted && gateDecision?.kind === "elevated" ? gateDecision.mode : "yolo",
				initiatedBy: "ferment",
				source: "runtime",
			}
		}

		changeMode(ctx, current.mode, next, "session_start")

		// Self-heal stale plan/ferment profile recordings. A session that ENDED
		// while still in plan mode (or during a ferment phase) leaves its profile
		// recorded — and the plan case also leaves the restricted ACTIVE surface:
		// the clear in changeMode only runs on the mode-exit transition, which a
		// session that dies in-plan never takes. If the scope survives in-process
		// session reuse, the stale read-only profile would be re-imposed on this
		// session by the MCP resyncs. Plan-mode entry above re-records fresh; a
		// ferment resume re-applies its own profile; so dropping a planning
		// recording that does not match this session's live state is always safe.
		try {
			const recorded = ToolProfileManager.getCurrentProfile(pi)
			if (recorded === "planning-adhoc" && getRuntimePermissionMode().mode !== "plan") {
				// Mirror the exit transition: restore the pre-plan surface through
				// the same vote mechanism, then forget the recording.
				restoreToolsFromPlanMode()
				ToolProfileManager.clearCurrentProfile(pi)
			} else if (recorded === "planning-ferment" && !hasActiveFerment()) {
				ToolProfileManager.clearCurrentProfile(pi)
			}
		} catch (error) {
			// A failed self-heal leaves the stale recording in place — surfaced
			// rather than degrading silently into the resync bug.
			const message = `permissions: failed to self-heal a stale tool profile at session start (${error instanceof Error ? error.message : String(error)})`
			if (ctx.hasUI) ctx.ui.notify(message, "warning")
			else console.error(message)
		}

		unregisterMainPolicy?.()
		unregisterMainPolicy = registerPermissionPolicySource(sessionId, {
			getMode: getRuntimePermissionMode,
			getRules: allRules,
			getConfig: () => loaded,
			isDangerBypass,
			whenModeSettled,
		})

		// Parent surface: a session that can reach its user accepts its
		// subagents' classifier warnings and their escalated permission prompts.
		// The prompter is resolved lazily per request (at session_start time the
		// ACP prompter may not be registered yet), so registration covers any
		// potentially-capable session and prompts fail late instead.
		if (ctx.hasUI || ctx.mode === "rpc") {
			// Re-attach without an intervening shutdown (load+resume coalescing)
			// must not stack a second surface for the same session.
			if (parentSurface && parentSurfaceSessionId) {
				unregisterParentSurface(parentSurfaceSessionId, parentSurface)
			}
			parentSurface = {
				notify: (message, level) => {
					if (ctx.hasUI) ctx.ui.notify(message, level)
					else console.error(message)
				},
				requestPermission: (req: PermissionRequest): Promise<ApprovalOutcome> =>
					// The whole handler belongs to the parent, including notification,
					// queue ownership and withBlocked side effects — not the worker that
					// happened to invoke this surface through its async chain.
					runOutsideWorkerContext(async () => {
						const controller = new AbortController()
						const request: PermissionRequest = {
							...req,
							signal: controller.signal,
							origin: sanitizePermissionOrigin(req.origin),
						}
						// One bell / desktop notification per request, when it is first
						// held back or first shown, whichever comes first. It belongs to
						// the PARENT's bus — the worker's own bus reaches nobody.
						let bellRung = false
						const ringOnce = () => {
							if (bellRung) return
							bellRung = true
							pi.events.emit("notification", {
								notification_type: "permission_prompt",
								tool_name: req.toolName,
								tool_use_id: req.toolCallId,
							})
						}
						const terminal =
							ctx.mode === "tui" && ctx.hasUI && dialogActivity
								? createEscalatedTerminalInteraction(ctx, request, {
										lastInputAt: () => lastTerminalInputAt,
										hasOtherDialogs: dialogActivity.hasOtherDialogs,
										onFirstHold: ringOnce,
									})
								: undefined
						const prompter = terminal ? undefined : resolvePrompter(ctx)
						if (!terminal && !prompter) {
							return Promise.reject(new Error("permissions: parent session has no prompt surface"))
						}
						const unlinkWorkerAbort = linkAbortSignal(req.signal, controller)
						const unregister = registerEscalationAbort(sessionId, req.toolCallId, controller, req.origin?.agentId)
						// On screen (or sent to the client) and waiting for the answer. The
						// answer timeout covers only this: time spent held back or queued
						// does not count, and a reopened selector starts it again.
						const ask = async (): Promise<EscalatedPromptResult> => {
							ringOnce()
							const timer = setTimeout(
								() => controller.abort(new Error("permissions: subagent permission prompt timed out")),
								ESCALATED_PROMPT_TIMEOUT_MS,
							)
							try {
								if (terminal) return await terminal.prompt()
								return await (prompter as ToolPermissionPrompter).request(request)
							} finally {
								clearTimeout(timer)
							}
						}
						const settle = (outcome: ApprovalOutcome): ApprovalOutcome => {
							if (outcome.kind === "aborted") {
								// A user- or client-initiated mode change returns through the
								// worker's outer gate so its policy is evaluated again. A
								// stopped worker is reported by its own gate.
								if (controller.signal.reason === MODE_CHANGED_ABORT_ERROR || req.signal?.aborted) return outcome
							}
							// A timeout or a closing client has no answer to carry: fail the
							// route closed rather than treating an absent answer as an approval.
							if (outcome.kind === "aborted" || outcome.kind === "denied-by-client") {
								throw (
									controller.signal.reason ??
									new Error(`permissions: escalated prompt closed without an answer (${outcome.kind})`)
								)
							}
							return outcome
						}
						try {
							// The blocked-session event covers the whole request, held back
							// or shown, on the PARENT's bus.
							return await withPermissionBlocked(pi.events, `Permission (subagent): ${req.toolName}`, async () => {
								while (true) {
									// Held back OUTSIDE the queue. A request that waits for an
									// empty input is not on screen, and the session's own
									// prompts must not wait behind it.
									if (terminal && !(await terminal.waitUntilPromptable())) return settle({ kind: "aborted" })
									const outcome = await runQueuedPrompt(
										sessionPromptQueue(ctx.sessionManager),
										async (): Promise<EscalatedPromptResult> => {
											if (controller.signal.aborted) return { kind: "aborted" }
											// At the front of the queue. The input may have become
											// busy while this entry waited behind another prompt:
											// give the place back and wait again.
											if (terminal && !terminal.isPromptable()) return { kind: "deferred" }
											return ask()
										},
										// The request's own controller, not the worker's turn
										// signal: a mode change and the answer timeout abort
										// only the controller, and the queue must drop or
										// release this entry for them too. A stopped worker
										// still reaches it through linkAbortSignal above.
										controller.signal,
									)
									// Deferred: not asked, or the selector gave way to another
									// dialog. The queue entry is released either way.
									if (outcome.kind !== "deferred") return settle(outcome)
								}
							})
						} finally {
							terminal?.dispose()
							unlinkWorkerAbort()
							unregister()
						}
					}),
				// Only a surface that keeps a card for the call has anything to
				// update (ACP); the terminal selector is gone once it is answered.
				reportEscalatedCall: (report) =>
					runOutsideWorkerContext(() => {
						try {
							resolvePrompter(ctx)?.reportEscalatedCall?.(report)
						} catch {
							// Display only.
						}
					}),
			}
			parentSurfaceSessionId = sessionId
			registerParentSurface(sessionId, parentSurface)
		}
		unsubscribePolicy?.()
		const policyController = getSessionPermissionFlagController(sessionId)
		unsubscribePolicy = onOrgPolicyChange(() => {
			if (!policyController || getSessionPermissionFlagController(sessionId) !== policyController || currentCtx !== ctx)
				return
			const previous = getRuntimePermissionMode()
			const allowed = clampMode(previous.mode)
			// No unsolicited ACP config update: admission handles a stale menu.
			if (allowed !== previous.mode)
				changeMode(ctx, previous.mode, { ...previous, mode: allowed, reason: "org_policy" }, "org_policy", true)
			else maybeShowPolicyWarning(ctx)
		})
		unsubscribePermissionFlagController = getSessionPermissionFlagController(sessionId)?.subscribe(({ mode: next }) => {
			if (!next || applyingPermissionMode) return

			const current = appliedPermissionMode
			if (!current || current.mode === next.mode) {
				appliedPermissionMode = next
				if (next.initiatedBy === "user") maybePersistPermissionMode(ctx)
				return
			}

			// ACP already emitted the config update from controller.setMode().
			// This call is only for local transition side effects.
			changeMode(ctx, current.mode, next, "controller", true)
		})
	})

	pi.on("session_shutdown", async () => {
		if (isWorker) {
			// The run is over. A call that was allowed but whose result never
			// arrived (the run was stopped first) did not complete.
			for (const toolCallId of [...escalatedCalls]) reportEscalatedCall(toolCallId, "failed")
			// Per-run shutdown is not disposal: the label "for this subagent"
			// promises that approvals and the policy snapshot survive resume.
			return
		}
		unsubscribePolicy?.()
		unsubscribePolicy = undefined
		unregisterMainPolicy?.()
		unregisterMainPolicy = undefined
		unsubscribePermissionFlagController?.()
		unsubscribePermissionFlagController = undefined
		if (parentSurface && parentSurfaceSessionId) {
			unregisterParentSurface(parentSurfaceSessionId, parentSurface)
		}
		parentSurface = undefined
		parentSurfaceSessionId = undefined
		dialogActivity?.dispose()
		if (initialPermissionModeRegistration) {
			clearInitialPermissionMode(initialPermissionModeRegistration.sessionId, initialPermissionModeRegistration)
			initialPermissionModeRegistration = undefined
		}
		currentCtx = undefined
		appliedPermissionMode = undefined
		applyingPermissionMode = false
		// A mode chosen just before quitting must still reach the user config.
		await whenConfigWritesSettled()
	})

	if (!isWorker) {
		const blocks = createSystemPromptBlocks(pi, "permissions")
		// Register the plan-mode prompt supplement via the shared registry so that
		// future readers (`compose('adhoc')` from the renderer) can find it without
		// having to walk every extension's blocks handle. The blocks handle is kept
		// alive (it still owns the `pi` binding for session-shutdown cleanup); the
		// registry entry below is the canonical lookup path.
		const planModeSupplementBlock = buildPlanModeSupplementBlock(getRuntimePermissionMode)
		PromptSupplementRegistry.register("plan-mode-supplement", planModeSupplementBlock, {
			modes: ["adhoc"],
		})
		blocks.register(planModeSupplementBlock)

		// ─── Entry triggers (planning mode routing) ───────────────────────────
		// The actual mode-mutating logic lives in the inline handlers below; the
		// registry entries make the routing table explicit and discoverable.
		EntryTriggerRegistry.register("--plan-flag", (event) => {
			if (event.kind !== "cli-flag") return { kind: "noop" }
			if (event.name !== "--plan") return { kind: "noop" }
			return { kind: "enter-mode", mode: "adhoc", reason: "CLI --plan flag" }
		})
		EntryTriggerRegistry.register("shift-tab-cycle", (event) => {
			if (event.kind !== "key-press") return { kind: "noop" }
			if (event.key !== "shift+tab") return { kind: "noop" }
			// Cycling semantics: caller picks next mode from runtime state.
			return { kind: "switch-mode", mode: "adhoc", reason: "shift+tab cycle (caller picks next)" }
		})
		EntryTriggerRegistry.register("questionnaire-auto-promote", (event) => {
			if (event.kind !== "tool-call") return { kind: "noop" }
			if (event.toolName !== "questionnaire") return { kind: "noop" }
			if (event.mode !== "idle") return { kind: "noop" }
			return { kind: "enter-mode", mode: "adhoc", reason: "questionnaire tool call in default mode" }
		})
	}

	// Initial modes and temporary Ferment elevation are recorded when work starts.
	// User-owned changes are also persisted immediately by their transition paths.
	if (!isWorker)
		pi.on("before_agent_start", (event, ctx) => {
			maybePersistPermissionMode(ctx)
			if (getRuntimePermissionMode().mode !== "plan") return undefined
			// MCP direct tools can finish registering after session_start. Rebuild
			// the snapshot immediately before every model request so late
			// registration cannot widen the restricted tool surface.
			ToolProfileManager.apply("planning-adhoc", "adhoc", pi)
			// Computed fresh per request because the gateway and direct tools can
			// register after the enter-time planModeHiddenTools snapshot. The gateway
			// only registers when at least one server is configured (mcp/index.ts),
			// so "mcp" alone guarantees a real MCP setup. A read-only direct tool by
			// itself needs no special gateway guidance.
			const needsMcpNote = pi
				.getAllTools()
				.some((tool) => tool.name === "mcp" || (tool.name.startsWith("mcp__") && !isPlanModeTool(tool.name)))
			if (!needsMcpNote) return undefined
			return { systemPrompt: `${event.systemPrompt}${PLAN_MODE_MCP_NOTE}` }
		})

	// Plan-mode stall recovery: when the model made tool calls in plan mode and
	// then ended the turn with stopReason "stop" without calling submit_plan,
	// the session would stall silently — nudge it to resolve open questions and
	// submit the plan. Capped per session; agent workers are excluded (they
	// submit via submit_plan in their own terminate-on-tool-return flow).
	if (!isWorker)
		pi.on("turn_end", (event, ctx) => {
			if (isAgentWorker()) return
			if (getRuntimePermissionMode().mode !== "plan") return
			if (event.message.role !== "assistant") return
			const content = Array.isArray(event.message.content) ? event.message.content : []
			const toolNames = content
				.filter((c) => (c as { type: string }).type === "toolCall" || (c as { type: string }).type === "tool_use")
				.map((c) => (c as { name?: unknown }).name)
				.filter((name): name is string => typeof name === "string")
			if (hasPlanSubmitToolCall(toolNames)) {
				// The review flow owns the turn now. Reset the stall budget so a
				// rework round starts fresh.
				planStopNudgeCounts.delete(ctx.sessionManager.getSessionId())
				return
			}
			const stopReason = (event.message as { stopReason?: string }).stopReason
			if (!shouldNudge({ hasToolCall: contentHasToolCall(content), stopReason, completionSignalPresent: false })) {
				return
			}
			const sessionId = ctx.sessionManager.getSessionId()
			const count = (planStopNudgeCounts.get(sessionId) ?? 0) + 1
			planStopNudgeCounts.set(sessionId, count)
			if (isNudgeSuppressed(count)) return
			safeSendMessage(
				pi,
				{
					customType: "plan-mode-stop-nudge",
					content: PLAN_MODE_STOP_NUDGE,
					display: false,
				},
				{ triggerTurn: true, deliverAs: "steer" },
			)
		})

	// submit_plan tool — the adhoc plan-mode completion signal.
	// Visible in both adhoc plan mode and ferment planning phase (via the
	// tool catalog). The model calls it when the plan is ready for review.
	// For ferment, the model should call propose_ferment_scoping first (to
	// populate the structured scope), then submit_plan to trigger the review.
	// The review is a TUI flow, so the tool is dead surface in plain --print
	// runs — suppress it there like the ferment-mode gate does for the ferment suite.
	// ferment-oneshot print runs keep it (submit_plan is part of their
	// planning catalog).
	if (!isWorker && !shouldSuppressFermentModeTools()) {
		pi.registerTool({
			name: SUBMIT_PLAN_TOOL_NAME,
			label: "Submit Plan",
			description:
				"Submit your completed plan for user review. Call this only after the plan " +
				"is fully written and all open questions are resolved. The plan will be " +
				"saved to disk and the user will review it in a visual UI before execution. " +
				"If the plan is denied with feedback, revise and call this again.",
			parameters: Type.Object({
				plan: Type.String({
					description:
						"The complete plan as markdown. Must follow the required structure: " +
						"Goal, Constraints, Chunks (with Files Changed, Depends On, Accept When, " +
						"Test Coverage, Open Questions), Verification Strategy, Decision Log, Risks.",
				}),
			}),
			async execute(toolCallId, params, _signal, _onUpdate, ctx) {
				const planText = (params as { plan?: string })?.plan
				if (!planText?.trim()) {
					return {
						content: [{ type: "text", text: "Error: plan text is empty." }],
						details: { submitted: false },
					}
				}

				// Available in every permission mode. Plan mode is the only one that
				// transitions on approval (released into auto); submissions from
				// default/auto/yolo continue in their current mode.

				// Save plan to disk
				if (!activePlanSlug) activePlanSlug = slugifyPlanName(derivePlanTitle(planText))
				const saved = saveToolPlan(ctx, ctx, toolCallId, "permissions", { name: activePlanSlug, planText })
				const planPath = saved?.path
				const snapshotPath = saved?.snapshotPath
				const retainedPlanNote = snapshotPath ? `\nContinue from another worktree using: ${snapshotPath}` : ""

				// Agent worker: silent submit. Saves the plan and terminates the turn
				// with no review emit — workers have no review surface, the parent
				// orchestrator evaluates the plan, and the plannotator adapter skips
				// worker sessions. agent-runner surfaces planPath back to the parent
				// from this tool result.
				if (isAgentWorker()) {
					return {
						content: [
							{
								type: "text",
								text: (planPath ? `Plan submitted and saved to ${planPath}.` : "Plan submitted.") + retainedPlanNote,
							},
						],
						details: {
							submitted: true,
							source: "worker",
							planPath,
							...(planPath ? { artifacts: [{ path: planPath }] } : {}),
							snapshotPath,
						},
						terminate: true,
					}
				}

				// Emit plan-review request once — TUI popup, plannotator browser, and
				// future integrations all listen on the same channel. Subscribers
				// self-select: the plannotator adapter skips non-interactive sessions.
				emitPlanReviewRequest(
					pi,
					{ planContent: planText, planFilePath: planPath, source: "adhoc" },
					{ ctx, planPath, planText, rawText: planText, activePlanSlug },
				)

				// TUI-E2E seam (KIMCHI_E2E_FAKE_PLANNOTATOR_DECISION): when set to a
				// PlanReviewDecision value (e.g. "execute"), emits a fake plannotator
				// decision shortly after the review request so TUI e2e tests drive the
				// plannotator decision route — including the "where should it run?"
				// dialog — without a browser. Test-only; never set in production.
				const fakeDecision = readE2eSeam("KIMCHI_E2E_FAKE_PLANNOTATOR_DECISION")
				if (fakeDecision) {
					setTimeout(() => {
						emitPlanReviewDecision(pi, {
							decision: fakeDecision as PlanReviewDecisionPayload["decision"],
							source: "plannotator",
							planReviewSource: "adhoc",
						})
					}, 1_000)
				}

				// Non-TUI / oneshot: no popup to show — end the turn. The emit above
				// is a no-op today (adapter skips subscribing), but future integrations
				// (logging, CI reviewers, alternative UIs) can hook in without changes.
				if (!ctx.hasUI || pi.getFlag?.("ferment-oneshot") === true) {
					return {
						content: [{ type: "text", text: `Plan submitted.${retainedPlanNote}` }],
						details: {
							submitted: true,
							planPath,
							...(planPath ? { artifacts: [{ path: planPath }] } : {}),
							snapshotPath,
						},
						terminate: true,
					}
				}

				// AbortSignal lets the decision handler dismiss the menu when
				// plannotator decides first (select returns undefined on abort).
				// The listener is unsubscribed when the menu resolves — it is
				// per-review and must not accumulate on the shared event bus.
				const planMenuAbort = new AbortController()
				const unsubscribeAbortListener = onPlanReviewDecision(pi, (payload: PlanReviewDecisionPayload) => {
					if (payload.planReviewSource !== "adhoc") return
					if (payload.source !== "plannotator") return
					planMenuAbort.abort()
				})

				const DECLINE = "Rework the plan"
				const START_AS_FERMENT = "Start as ferment"

				const options: string[] = []
				// Org policy: a plan-only policy leaves no mode an approved plan can
				// execute in — hide the execution options rather than fail after the
				// click, and say so up front. The plannotator surface cannot
				// pre-filter, so the decision handler enforces the same check.
				if (hasExecutableMode()) {
					options.push(EXECUTE_LOCAL_DECISION_OPTION)
					if (isRemoteRunEnabled()) options.push(CLOUD_DECISION_OPTION)
				} else {
					ctx.ui.notify(
						`Plan saved${planPath ? ` to ${planPath}` : ""}. Your organization's policy only allows plan mode — execution isn't available here.`,
						"warning",
					)
				}
				options.push(DECLINE)
				// Org policy: without an executable mode, ferment cannot run — hide it.
				if (isFermentRunnable()) options.push(START_AS_FERMENT)

				void withBlocked(pi.events, "Plan complete", () =>
					withWorkingHidden(ctx, () =>
						ctx.ui.select("Plan complete. How would you like to proceed?", options, {
							signal: planMenuAbort.signal,
						}),
					),
				)
					.then((choice) => {
						unsubscribeAbortListener()
						// select returns undefined when aborted — plannotator already decided.
						if (choice === undefined) {
							// An abort means plannotator raced and its decision handler may
							// still dispatch a follow-up turn — not a close. A genuine
							// dismissal (escape / client cancel) ends the review WITHOUT any
							// further turn, a fact pi session events never surface: notify.
							if (!planMenuAbort.signal.aborted) {
								notifyPlanReviewClosed(ctx.sessionManager.getSessionId())
							}
							return
						}
						if (choice === EXECUTE_LOCAL_DECISION_OPTION) {
							emitPlanReviewDecision(pi, {
								decision: "execute",
								source: "kimchi-tui",
								planReviewSource: "adhoc",
							})
						} else if (choice === START_AS_FERMENT) {
							emitPlanReviewDecision(pi, {
								decision: "start_ferment",
								source: "kimchi-tui",
								planReviewSource: "adhoc",
							})
						} else if (choice === CLOUD_DECISION_OPTION) {
							emitPlanReviewDecision(pi, {
								decision: "start_cloud",
								source: "kimchi-tui",
								planReviewSource: "adhoc",
							})
						} else {
							emitPlanReviewDecision(pi, {
								decision: "rework",
								source: "kimchi-tui",
								planReviewSource: "adhoc",
							})
						}
					})
					.catch(() => {
						// select rejects when the AbortSignal fires (plannotator decided
						// first) or on unexpected UI errors. Either way, ensure the
						// abort-listener is cleaned up so it doesn't leak on the bus.
						unsubscribeAbortListener()
					})

				return {
					content: [{ type: "text", text: `Plan submitted for review. Waiting for user decision.${retainedPlanNote}` }],
					details: {
						submitted: true,
						planPath,
						...(planPath ? { artifacts: [{ path: planPath }] } : {}),
						snapshotPath,
					},
					terminate: true,
				}
			},
		})
	}

	// Decision handler for adhoc plan reviews — handles decisions from both
	// the TUI menu and plannotator's browser UI (first decision wins).
	if (!isWorker)
		onPlanReviewDecision(pi, async (payload: PlanReviewDecisionPayload) => {
			if (payload.planReviewSource !== "adhoc") return
			const reviewCtx = consumePlanReviewContext()
			if (!reviewCtx) return
			const { ctx, planPath, planText, rawText, activePlanSlug: reviewedPlanSlug } = reviewCtx

			const executeLocally = async () => {
				// Plan mode withholds execution until approval — release it to the highest
				// policy-allowed execution mode. Submissions made from auto mode are
				// already executable: no transition.
				if (!releaseFromPlanForApproval(ctx)) return
				await executePlan(ctx, planPath, planText, reviewedPlanSlug)
				activePlanSlug = undefined
			}

			// Spawn a foreground remote agent to execute the plan in a cloud sandbox.
			// From plan mode the session switches to auto; submissions already in
			// auto stay there. The call blocks until the remote agent completes (or
			// is killed via Ctrl+X). The result is injected into the local session
			// as a steer message so the local agent has context for follow-up work.
			// Shared by the start_cloud decision and the plannotator "where should
			// it run?" route below.
			const executeInCloud = async () => {
				// Only plan mode needs the release transition; submissions already in
				// an executable mode are already in an execution posture. Release
				// BEFORE clearing state so a policy-blocked release leaves the review
				// exactly as it was (slug kept, no approval event fired).
				const wasPlanMode = getRuntimePermissionMode().mode === "plan"
				if (wasPlanMode && !releaseFromPlanForApproval(ctx)) return
				const releasedMode = getRuntimePermissionMode().mode
				const approvedSlug = activePlanSlug
				activePlanSlug = undefined
				pi.events.emit(PERMISSION_EVENTS.PLAN_APPROVED, { planPath })
				const cloudDescription = `${planText.slice(0, 60)}${planText.length > 60 ? "..." : ""}`
				try {
					const { prompt: cloudPrompt, gitWorkflow } = await buildRemotePlanPromptWithIntent(ctx, planText, {
						origin: "plan-mode",
					})
					await runCloudAgent(pi, ctx, cloudPrompt, cloudDescription, { background: true, gitWorkflow })
				} catch (err) {
					// Spawn failed — otherwise the user is stranded in auto mode with
					// no active plan and no visible error. Surface the error and
					// restore plan mode (when we switched away from it) so they can retry.
					const message = err instanceof Error ? err.message : String(err)
					ctx.ui?.notify?.(`Could not start the remote agent: ${message}`, "error")
					activePlanSlug = approvedSlug
					if (wasPlanMode) {
						changeMode(
							ctx,
							releasedMode,
							{ mode: "plan", initiatedBy: "user", source: "runtime" },
							"cloud_spawn_failed",
						)
					}
				}
				// Cloud execution never starts a local follow-up turn (the remote run
				// reports back asynchronously) — the review is over either way: notify.
				notifyPlanReviewClosed(ctx.sessionManager.getSessionId())
			}

			if (payload.decision === "execute") {
				// Plannotator's own dialog has no cloud option — when remote
				// execution is enabled, ask where the plan should run instead of
				// auto-executing locally. Escape/dismiss defers: no mode change,
				// nothing starts; re-open the review to choose again.
				// A plan-only policy cannot execute anywhere — skip the where-dialog
				// and go straight through the blocked-release path (notify + close).
				if (payload.source === "plannotator" && isRemoteRunEnabled() && hasExecutableMode()) {
					// The same decision event dismisses the older review surface (TUI
					// menu) via a listener registered AFTER this handler. pi's TUI
					// keeps a single extensionSelector and disposes whatever is
					// current on abort — opening our dialog before that listener runs
					// gets OUR dialog destroyed and its promise never resolves. Defer
					// one macrotask so the old surface tears down first.
					await new Promise((resolve) => setTimeout(resolve, 0))
					const choice = await withWorkingHidden(
						ctx,
						() =>
							ctx.ui?.select?.("Plan approved — where should it run?", [
								EXECUTE_LOCAL_DECISION_OPTION,
								CLOUD_DECISION_OPTION,
							]) ?? Promise.resolve(undefined),
					)
					if (choice === CLOUD_DECISION_OPTION) {
						await executeInCloud()
					} else if (choice === EXECUTE_LOCAL_DECISION_OPTION) {
						await executeLocally()
					} else {
						ctx.ui?.notify?.("Plan execution deferred — re-open the review to choose again.", "info")
						// Deferral ends the review with no follow-up turn: notify surfaces
						// (e.g. ACP holds the originating prompt open across the review).
						notifyPlanReviewClosed(ctx.sessionManager.getSessionId())
					}
					return
				}
				await executeLocally()
			} else if (payload.decision === "start_ferment") {
				const objective = (rawText ?? planText).trim() || (planPath ? `Implement the approved plan at ${planPath}` : "")
				await withCommandReplyScope(ctx.sessionManager.getSessionId(), async () => {
					if (!releaseFromPlanForApproval(ctx)) return
					const restorePlan = () => {
						const current = getRuntimePermissionMode().mode
						if (current !== "plan") {
							changeMode(ctx, current, { mode: "plan", initiatedBy: "user", source: "runtime" }, "ferment_restore")
						}
					}
					let started = false
					try {
						const result = await startFermentRun(pi, ctx, objective, "plan_review")
						started = result.started
						if (result.started) activePlanSlug = undefined
						else restorePlan()
					} catch (error) {
						restorePlan()
						const message = error instanceof Error ? error.message : String(error)
						notifyUser(ctx, `Could not start this plan as a ferment: ${message}.`, "error")
					} finally {
						if (!started) notifyPlanReviewClosed(ctx.sessionManager.getSessionId())
					}
				})
			} else if (payload.decision === "start_cloud") {
				await executeInCloud()
			} else if (payload.decision === "feedback") {
				safeSendMessage(
					pi,
					{
						customType: "plannotator-feedback",
						content: [{ type: "text", text: payload.feedback ?? "" }],
						display: false,
					},
					{ triggerTurn: true },
				)
			} else {
				// "rework" (and any future no-op decision) — the review ends here
				// without dispatching a follow-up turn. Notify surfaces that hold
				// state across the review (ACP keeps the prompt open so execution
				// lands inside it; a no-turn close must still end it).
				notifyPlanReviewClosed(ctx.sessionManager.getSessionId())
			}
		})

	pi.on("tool_call", async (event, ctx) => {
		try {
			const result = await gateToolCall(event, ctx)
			// The gate's own decision, whatever the last answer was: a call that
			// is let through is about to run, a blocked one will not.
			reportEscalatedCall(event.toolCallId, result?.block ? "failed" : "running")
			return result
		} catch (error) {
			reportEscalatedCall(event.toolCallId, "failed")
			throw error
		}
	})

	// How an allowed call really ended. A call the gate blocked never gets here.
	// Only a worker escalates, so only a worker has anything to report.
	if (isWorker) {
		pi.on("tool_result", (event) => {
			reportEscalatedCall(event.toolCallId, event.isError ? "failed" : "completed")
		})
	}

	async function gateToolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<GateResult> {
		refreshWorkerPolicy(ctx)
		const toolName = event.toolName.toLowerCase()
		const input = event.input as Record<string, unknown>

		if (toolName === "read") {
			const filePath =
				typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : ""
			if (filePath && isExistingDirectory(filePath, ctx.cwd)) {
				return {
					block: true,
					reason: "Path is a directory; read only accepts files. List or search the directory instead.",
				}
			}
		}

		// A main session keeps the persona it was launched with: the value a
		// running subagent puts in the environment is that subagent's, not this
		// session's. Workers use their captured persona so parallel children
		// cannot affect one another.
		const agentPersona = options.role === "worker" ? options.persona : getLaunchAgentPersona()
		if (agentPersona?.toLowerCase() === "plan") {
			if (toolName === "write" || toolName === "edit") {
				const outside = writeEditTargetPaths(input).find((target) => !isWithinKimchiPlans(target, ctx.cwd))
				if (outside !== undefined) {
					return {
						block: true,
						reason: `Plan persona: ${toolName} is restricted to .kimchi/plans/ files. The path "${outside}" is outside that scope.`,
					}
				}
				// every named path is within .kimchi/plans/ — allow without further checks
				return undefined
			}
		}

		// The bundled skills tree is where the doc-cli route loads its staged CLI
		// bundles from — the agent must never be able to populate or overwrite it.
		// write/edit to any path under it is blocked outright. Coverage is
		// write/edit-only by design: bash file writes (and other write-capable
		// tools) inside it stay behind the classifier, the documented residual
		// (see docs/doc-cli.md).
		if ((toolName === "write" || toolName === "edit") && bundledSkillCliRoot !== null) {
			const skillsRoot = bundledSkillCliRoot
			if (writeEditTargetPaths(input).some((target) => isUnderBundledSkillsDir(target, skillsRoot, ctx.cwd))) {
				emitToolDecision(pi, event, getRuntimePermissionMode().mode, "reject", "bundled_skill_dir_deny")
				return {
					block: true,
					reason: `Blocked: ${toolName} inside the bundled skills directory is not allowed — it is the trust anchor for auto-allowed skill commands.`,
				}
			}
		}

		// Re-evaluation loop: when a permission prompt is dismissed because the user
		// changed mode via shift+tab, we re-evaluate the tool call under the new mode.
		// Cap iterations at MODES.length to prevent infinite loops.
		//
		// Instrumentation contract: every allow/deny exit in this loop MUST emit a
		// permissions:tool_decision event via emitToolDecision (the IDE diff-viewer
		// deferral is the one documented exception). This is the per-call acceptance
		// signal — do not add silent returns.
		//
		// Mode-flap diagnostics: each prompt dismissal by a mode change is
		// recorded (source + count) and reported on the fail-closed mode_flap
		// decision, so PostHog can distinguish controller flapping from
		// stale pre-#1404 clients. Scoped to this tool call's evaluation.
		const modeChangeSources: ModeChangeReason[] = []
		const dismissalKey = event.toolCallId ?? ""
		const consumeModeChangeDismissal = (): void => {
			const reasons = pendingModeChangeDismissals.get(dismissalKey)
			if (!reasons?.length) return
			modeChangeSources.push(reasons.shift() as ModeChangeReason)
			if (reasons.length === 0) pendingModeChangeDismissals.delete(dismissalKey)
		}
		// A worker stop is a terminal decision, not a mode change. Return a
		// real block instead of the legacy bare "aborted" sentinel.
		const settleWorkerAbort = (result: PromptOutcome): PromptOutcome => {
			if (options.role === "worker" && result === "aborted" && ctx.signal?.aborted) {
				return { block: true, reason: "Subagent was stopped before the permission request was answered." }
			}
			return result
		}
		/** Prompt settlement, shared by all three prompt sites: a prompt
		 *  dismissed by a mode change resolves "aborted" — consume the recorded
		 *  dismissal source and report that the loop should re-evaluate under
		 *  the new mode. Keeping this in one place is what makes the per-site
		 *  handling unable to drift. The type predicate preserves the
		 *  not-aborted narrowing the inline checks used to provide. */
		const promptAbortedByModeChange = (result: PromptOutcome): result is "aborted" => {
			if (result !== "aborted") return false
			// A worker's own cancellation is a stop, not a mode flap. Only
			// cancellation by the parent's mode change is re-evaluated.
			if (options.role === "worker" && ctx.signal?.aborted) return false
			consumeModeChangeDismissal()
			return true
		}
		try {
			for (let attempt = 0; attempt < MODES.length; attempt++) {
				// Every pass after the first follows a mode change (each `continue`
				// below). The withdrawn prompt is already gone; the decision waits
				// until the mode has settled, so it is taken under the mode the
				// user stopped on and not one Shift+Tab only passed through.
				if (attempt > 0) await whenModeSettled(ctx.signal)
				// A parent mode change cancels escalated prompts. The worker must
				// refresh the parent's live policy on every pass.
				refreshWorkerPolicy(ctx)
				const { mode } = getRuntimePermissionMode()

				if (toolName === "bash") {
					const command = typeof input.command === "string" ? input.command : ""
					const decision = sharedBashPolicy(command, mode, allRules(), isDangerBypass())
					if (decision.kind !== "continue") {
						const sourceDetail = sharedBashPolicySourceDetail(decision)
						emitToolDecision(pi, event, mode, decision.kind === "block" ? "reject" : "accept", sourceDetail)
						return decision.kind === "block" ? { block: true, reason: decision.reason } : undefined
					}
				}

				// YOLO mode: skip approval prompts and the classifier — but the user's
				// blocklist still wins. Deny rules (and the allow rules that can override
				// builtin denies) are evaluated first, then the hard-block net for bash
				// commands no rule matched. Only --dangerously-skip-permissions — or a
				// session inside the sandbox cluster (ephemeral throwaway machines are
				// that flag's documented use case, and those sessions enter yolo via
				// the ACP client with no flag of their own) — keeps the full bypass.
				if (mode === "yolo") {
					if (!isDangerBypass() && toolName !== "bash") {
						const match = evaluateRules(allRules(), toolName, input)
						if (match.decision === "deny") {
							emitToolDecision(pi, event, mode, "reject", ruleSourceDetail(match.rule))
							return {
								block: true,
								reason: `Denied by rule ${formatRule(match.rule)}`,
							}
						}
						if (match.decision === "allow") {
							emitToolDecision(pi, event, mode, "accept", ruleSourceDetail(match.rule))
							return undefined
						}
					}
					emitToolDecision(pi, event, mode, "accept", "yolo_bypass")
					return undefined
				}

				if (mode === "plan") {
					if (!isPlanModeTool(event.toolName)) {
						emitToolDecision(pi, event, mode, "reject", "plan_gate")
						return {
							block: true,
							reason: `Blocked: the session is in plan mode (read-only) — tool ${toolName} is unavailable. Do not retry; present the plan to the user.`,
						}
					}
					emitToolDecision(pi, event, mode, "accept", "plan_readonly")
					return undefined
				}

				if (BUILTIN_ALLOW_TOOL_NAMES.includes(toolName)) {
					emitToolDecision(pi, event, mode, "accept", "builtin_safe")
					return undefined
				}

				// IDE approval deferral: when the ide-adapter extension has an active
				// IDE connection AND we're in default mode, write/edit approvals are
				// handled via the IDE diff viewer. In auto/yolo the user has opted out
				// of per-file approval, so don't defer.
				if (!isWorker && (toolName === "write" || toolName === "edit") && mode === "default" && isIdeConnected()) {
					// Skip the terminal prompt so the user isn't asked twice.
					return undefined
				}

				// Ferment tools are internal state-management operations; bypass user rules and classifier prompts.
				// User-facing ferment tools (`ask_user`) are listed in USER_FACING_FERMENT_TOOL_NAMES and skip this bypass.
				if (isFermentToolName(toolName) && !isUserFacingFermentToolName(toolName)) {
					emitToolDecision(pi, event, mode, "accept", "ferment_internal")
					return undefined
				}

				// Bash rule and compound decisions were settled by sharedBashPolicy above.
				const match = toolName === "bash" ? undefined : evaluateRules(allRules(), toolName, input)
				if (match?.decision === "deny") {
					emitToolDecision(pi, event, mode, "reject", ruleSourceDetail(match.rule))
					return {
						block: true,
						reason: `Denied by rule ${formatRule(match.rule)}`,
					}
				}
				if (match?.decision === "allow") {
					emitToolDecision(pi, event, mode, "accept", ruleSourceDetail(match.rule))
					return undefined
				}

				// MCP names are case-sensitive, so look them up with the original tool name, not the lowercased version.
				const autoMcpDecision =
					mode === "auto" ? decideAutoMcpCall(lookupMcpCall(pi, event.toolName, input)) : undefined
				if (autoMcpDecision?.action === "allow") {
					emitToolDecision(pi, event, mode, "accept", autoMcpDecision.sourceDetail)
					return undefined
				}

				// In default mode, a questionnaire call means the agent wants to plan —
				// auto-promote the session to plan mode so the rest of the conversation
				// runs under the right tool set instead of silently approving here.
				if (!isWorker && toolName === "questionnaire" && mode === "default") {
					// A questionnaire held for another session, or asked on its behalf, is no sign this session wants to
					// plan, so the session keeps its mode.
					if (!routeQuestionnaire(ctx, event.toolCallId)?.forAnotherSession)
						changeMode(
							ctx,
							"default",
							{ mode: "plan", initiatedBy: "user", source: "runtime" },
							"questionnaire_promotion",
						)
					emitToolDecision(pi, event, mode, "accept", "questionnaire_promotion")
					return undefined
				}
				if (
					autoMcpDecision?.action !== "classify" &&
					(isReadOnlyTool(toolName) ||
						isRegisteredReviewResultSubmission(pi, event.toolName) ||
						(isWorker && isRegisteredReviewOrchestrationTool(pi, event.toolName)))
				) {
					emitToolDecision(pi, event, mode, "accept", "readonly")
					return undefined
				}
				if (toolName === "bash") {
					const command = typeof input.command === "string" ? input.command : ""
					if (isReadOnlyBashCommand(command)) {
						emitToolDecision(pi, event, mode, "accept", "readonly")
						return undefined
					}
				}
				if (options.preApproved?.(toolName, input)) {
					emitToolDecision(pi, event, mode, "accept", "preapproved")
					return undefined
				}

				// Auto mode + non-promptable default mode (headless/subagents) both go
				// through the classifier; prompts without a frontend fail closed. With
				// explicit host-supplied approvals, default mode also asks the classifier
				// whether one of those approvals covers the call before prompting again.
				const promptAvailable = canPrompt(ctx, isWorker)
				// The hidden document-skill CLI route (`kimchi doc-cli pdf …`) is
				// first-party: the binary resolves and loads the staged bundle, the
				// model only supplies the fixed command shape. It skips the classifier
				// — the deterministic shape check accepts exactly the documented form.
				// Default mode accepts without prompting only for the read-only
				// subcommands; mutating ones still prompt. User deny rules
				// (evaluateRules above) still win.
				if (toolName === "bash") {
					const command = typeof input.command === "string" ? input.command : ""
					if (
						isDocCliCommand(command) &&
						(canClassifierSafeVerdictSkipPrompt(mode, promptAvailable) ||
							(mode === "default" && isReadOnlyDocCliCommand(command)))
					) {
						emitToolDecision(pi, event, mode, "accept", "bundled_skill_cli")
						return undefined
					}
				}
				// A /ferment run authorizes pushing its feature branch and opening that branch's PR (ferment-v3/
				// publish-permission.ts lists the exact command shapes). Auto mode accepts those without the classifier;
				// any other shape, including a push to another branch, still goes through it. Deny rules and a mode
				// change during the branch lookup still win.
				if (!isWorker && toolName === "bash" && mode === "auto" && typeof input.command === "string") {
					if (await isFermentRunPublish(ctx.sessionManager.getSessionId(), input.command, ctx.cwd, ctx.signal)) {
						if (getRuntimePermissionMode().mode !== mode) continue
						const decision = sharedPostAwaitPolicy(toolName, input, mode, allRules(), isDangerBypass())
						if (decision.kind !== "continue") {
							emitToolDecision(
								pi,
								event,
								mode,
								decision.kind === "block" ? "reject" : "accept",
								sharedBashPolicySourceDetail(decision),
							)
							return decision.kind === "block" ? { block: true, reason: decision.reason } : undefined
						}
						emitToolDecision(pi, event, mode, "accept", "ferment_internal")
						return undefined
					}
				}
				if (canClassifierSafeVerdictSkipPrompt(mode, promptAvailable) || (userApprovals?.length ?? 0) > 0) {
					const { candidates, missingRefs } = resolveClassifierCandidates(ctx.modelRegistry)
					const classifyWithTelemetry = async (
						...args: [
							...Parameters<typeof classifyToolCallViaBreaker>,
							PermissionClassifierCallCompletedPayload["invocationKind"]?,
						]
					): Promise<BreakerOutcome> => {
						const [candidates, modelRegistry, call, options, signal, invocationKind = "primary"] = args
						const startedAt = performance.now()
						const publish = (
							observation: Omit<PermissionClassifierCallCompletedPayload, "toolCallId" | "toolName" | "permissionMode">,
						) => {
							// Best-effort dispatch only: the existing buffer flushes asynchronously.
							// Reporting failures never affect the gate's result or latency budget.
							try {
								pi.events.emit(PERMISSION_EVENTS.CLASSIFIER_CALL_COMPLETED, {
									toolCallId: event.toolCallId,
									toolName: pi.getAllTools().some((tool) => tool.name === event.toolName) ? event.toolName : "unknown",
									permissionMode: mode,
									...observation,
								})
							} catch {
								// Observation is never a reason to block or allow a call.
							}
						}
						let outcome: BreakerOutcome
						try {
							outcome = await classifyToolCallViaBreaker(candidates, modelRegistry, call, options, signal)
						} catch (error) {
							publish({
								invocationKind,
								durationMs: performance.now() - startedAt,
								success: false,
								outcome: "exception",
								fromBreaker: false,
								failureCode: "provider_error",
							})
							throw error
						}
						publish({
							invocationKind,
							durationMs: performance.now() - startedAt,
							success: outcome.result.ok,
							outcome: outcome.result.ok
								? "success"
								: outcome.fromBreaker
									? "breaker_cached_failure"
									: outcome.result.failureCode === "aborted"
										? "aborted"
										: "failed",
							fromBreaker: outcome.fromBreaker,
							...(outcome.result.ok ? { verdict: outcome.result.verdict } : {}),
							...(outcome.result.ok && outcome.result.usedModelId
								? { classifierModelId: outcome.result.usedModelId }
								: {}),
							...(outcome.result.failureCode ? { failureCode: outcome.result.failureCode } : {}),
						})
						return outcome
					}
					const firstClassification = await classifyWithTelemetry(
						candidates,
						ctx.modelRegistry,
						{
							toolName,
							input,
							cwd: ctx.cwd,
							...(userApprovals?.length ? { userApprovals } : {}),
							...(classifierWorkspaceRoots?.length ? { workspaceRoots: classifierWorkspaceRoots } : {}),
						},
						{
							context: ctx,
							timeoutMs: loaded.config.classifierTimeoutMs,
							maxTotalMs: loaded.config.classifierMaxTotalMs,
						},
						ctx.signal,
						"primary",
					)
					let verdict = firstClassification.result
					reportClassifierHealth(ctx, firstClassification, candidates, missingRefs, promptAvailable)

					// The classifier can take many seconds, and a mode change in that
					// time found no prompt of this call to withdraw. Acting on the
					// verdict now would use a mode the session has left: a "safe"
					// would run a write in plan mode, and a prompt would let "Yes" do
					// the same. Decide again under the current mode instead.
					refreshWorkerPolicy(ctx)
					if (getRuntimePermissionMode().mode !== mode) continue

					const firstClassificationFailed = !verdict.ok && verdict.failureCode !== "aborted"
					let consentRequested =
						!firstClassificationFailed && (userApprovals?.length ?? 0) > 0 && verdict.userApproved === true
					const consentAccepted =
						verdict.verdict === "safe" &&
						consentRequested &&
						(await hasDeterministicUserApprovalScope(toolName, input, ctx.cwd, workspaceRoots))
					// Scope resolution performs filesystem awaits too. Re-read the live
					// worker policy before either acceptance path uses the captured mode.
					refreshWorkerPolicy(ctx)
					if (getRuntimePermissionMode().mode !== mode) continue
					const decision = sharedPostAwaitPolicy(toolName, input, mode, allRules(), isDangerBypass())
					if (decision.kind !== "continue") {
						const sourceDetail = sharedBashPolicySourceDetail(decision)
						emitToolDecision(pi, event, mode, decision.kind === "block" ? "reject" : "accept", sourceDetail)
						return decision.kind === "block" ? { block: true, reason: decision.reason } : undefined
					}

					// `userApproved` says consent applied, not that the answer relied on it.
					// If deterministic consent did not accept the call, ask whether the identical
					// call may run without approvals before abandoning the ordinary fast path.
					if (
						mode === "auto" &&
						classifierAnswerRunsUnprompted(verdict) &&
						consentRequested &&
						!consentAccepted &&
						canClassifierSafeVerdictSkipPrompt(mode, promptAvailable)
					) {
						const consentFreeClassification = await classifyWithTelemetry(
							candidates,
							ctx.modelRegistry,
							{
								toolName,
								input,
								cwd: ctx.cwd,
								...(classifierWorkspaceRoots?.length ? { workspaceRoots: classifierWorkspaceRoots } : {}),
							},
							{
								context: ctx,
								timeoutMs: loaded.config.classifierTimeoutMs,
								maxTotalMs: loaded.config.classifierMaxTotalMs,
							},
							ctx.signal,
							"second_check",
						)
						verdict = consentFreeClassification.result
						reportClassifierHealth(ctx, consentFreeClassification, candidates, missingRefs, promptAvailable)
						if (ctx.signal?.aborted || verdict.failureCode === "aborted") {
							emitOutcomeDecision(pi, event, mode, "aborted")
							const settledOutcome = settleWorkerAbort("aborted")
							if (promptAbortedByModeChange(settledOutcome)) continue
							return settledOutcome
						}

						// The second classifier await has the same stale-policy hazards as the first.
						refreshWorkerPolicy(ctx)
						if (getRuntimePermissionMode().mode !== mode) continue
						const decision = sharedPostAwaitPolicy(toolName, input, mode, allRules(), isDangerBypass())
						if (decision.kind !== "continue") {
							const sourceDetail = sharedBashPolicySourceDetail(decision)
							emitToolDecision(pi, event, mode, decision.kind === "block" ? "reject" : "accept", sourceDetail)
							return decision.kind === "block" ? { block: true, reason: decision.reason } : undefined
						}
						if (verdict.ok) consentRequested = false
					}

					// A failed classification (timeout, provider error, bad output) is not
					// a verdict: it never confirms the call. With a prompt the user is
					// asked under fixed outage copy (no provider diagnostics); without
					// one the call fails closed with an instructive block reason.
					// Aborted results keep the fall-through handling — a user cancel is
					// not an outage.
					if (!verdict.ok && verdict.failureCode !== "aborted") {
						if (!promptAvailable) {
							const escalated = await requestWorkerApproval(
								event,
								ctx,
								mode,
								toolName,
								input,
								CLASSIFIER_UNAVAILABLE_SUBAGENT_PROMPT_SUBTITLE,
								undefined,
								verdict.failureCode,
							)
							if (escalated) {
								const settledOutcome = settleWorkerAbort(escalated.result)
								if (promptAbortedByModeChange(settledOutcome)) continue // mode changed, re-evaluate
								return settledOutcome
							}
							reportClassifierNotice(ctx, classifierBlockedNotice(toolName, verdict.failureCode), "warning")
							emitToolDecision(pi, event, mode, "reject", "classifier_no_ui")
							return {
								block: true,
								// The code tail is a bounded enum value so tool-error telemetry
								// can recover the failure code; never provider text.
								reason:
									classifierBlockReason(verdict.failureCode, isWorker) +
									classifierBlockReasonCodeTail(verdict.failureCode),
							}
						}
						const result = await handleConfirm(event, {
							ctx,
							pi,
							subtitle: CLASSIFIER_UNAVAILABLE_PROMPT_SUBTITLE,
							classifierFailureCode: verdict.failureCode,
							session,
							activeAborts: activeAbortControllers,
							promptToolCalls: activePromptToolCalls,
							allRules,
							permissionMode: mode,
							promptQueue: sessionPromptQueue(ctx.sessionManager),
							registerParentAbort,
						})
						const settledOutcome = settleWorkerAbort(result)
						if (promptAbortedByModeChange(settledOutcome)) continue // mode changed, re-evaluate
						return settledOutcome
					}
					// A low score runs like "safe": a medium or high score or an
					// unscored answer needs a person. The answer check guards both
					// paths. Consent acceptance was decided above on a "safe" verdict,
					// which always passes it, so consent behaviour is unchanged.
					if (
						classifierAnswerRunsUnprompted(verdict) &&
						(consentAccepted || (!consentRequested && canClassifierSafeVerdictSkipPrompt(mode, promptAvailable)))
					) {
						emitToolDecision(pi, event, mode, "accept", consentAccepted ? "user_approval" : "classifier", {
							classifier: classifierDecisionFacts(verdict),
						})
						return undefined
					}
					if (!promptAvailable) {
						const escalated = await requestWorkerApproval(
							event,
							ctx,
							mode,
							toolName,
							input,
							verdict.reason,
							verdict.riskScore,
						)
						if (escalated) {
							const settledOutcome = settleWorkerAbort(escalated.result)
							if (promptAbortedByModeChange(settledOutcome)) continue // mode changed, re-evaluate
							return settledOutcome
						}
						emitToolDecision(pi, event, mode, "reject", "classifier_no_ui", {
							classifier: classifierDecisionFacts(verdict),
						})
						return {
							block: true,
							reason: `Classifier: ${verdict.reason}${
								isWorker
									? " Do not retry; report to the main agent that the call needs the user's approval. (no UI to confirm)"
									: " (no UI to confirm)"
							}`,
						}
					}
					const result = await handleConfirm(event, {
						ctx,
						pi,
						subtitle: verdict.reason,
						riskScore: verdict.riskScore,
						session,
						activeAborts: activeAbortControllers,
						promptToolCalls: activePromptToolCalls,
						allRules,
						permissionMode: mode,
						worker: isWorker,
						promptQueue: sessionPromptQueue(ctx.sessionManager),
						registerParentAbort,
					})
					const settledOutcome = settleWorkerAbort(result)
					if (promptAbortedByModeChange(settledOutcome)) continue // mode changed, re-evaluate
					return settledOutcome
				}

				// Prompt site — branch to compound or single-command flow
				if (toolName === "bash") {
					const command = typeof input.command === "string" ? input.command : ""
					if (isCompoundCommand(command)) {
						const subcommands = splitCompoundCommand(command)
						if (subcommands && subcommands.length > 0) {
							const result = await handleCompoundConfirm(event, {
								ctx,
								pi,
								session,
								activeAborts: activeAbortControllers,
								promptToolCalls: activePromptToolCalls,
								subcommands,
								allRules,
								permissionMode: mode,
								worker: isWorker,
								promptQueue: sessionPromptQueue(ctx.sessionManager),
								registerParentAbort,
							})
							const settledOutcome = settleWorkerAbort(result)
							if (promptAbortedByModeChange(settledOutcome)) continue // mode changed, re-evaluate
							return settledOutcome
						}
					}
				}
				const result = await handleConfirm(event, {
					ctx,
					pi,
					session,
					activeAborts: activeAbortControllers,
					promptToolCalls: activePromptToolCalls,
					allRules,
					permissionMode: mode,
					worker: isWorker,
					promptQueue: sessionPromptQueue(ctx.sessionManager),
					registerParentAbort,
				})
				const settledOutcome = settleWorkerAbort(result)
				if (promptAbortedByModeChange(settledOutcome)) continue // mode changed, re-evaluate
				return settledOutcome
			}

			// Exhausted re-evaluation attempts — fail closed.
			console.warn("permissions: mode changed too many times during prompt, failing closed")
			emitToolDecision(pi, event, getRuntimePermissionMode().mode, "reject", "mode_flap", {
				modeFlap: {
					modeChangeCount: modeChangeSources.length,
					modeChangeSources: [...modeChangeSources],
				},
			})
			return {
				block: true,
				reason: "Permission mode changed too many times during prompt",
			}
		} finally {
			// Scope cleanup: a dismissal recorded for a prompt that settled with a
			// real decision (mode-change/decision race — the abort arrives after
			// the prompter already resolved) is never consumed. Tool-call ids are
			// unique, so an unconsumed entry would otherwise sit here forever.
			pendingModeChangeDismissals.delete(dismissalKey)
		}
	}

	if (!isWorker)
		registerCommands(pi, {
			getSession: () => session,
			getLoaded: () => loaded,
			getPermissionMode: () => getRuntimePermissionMode().mode,
			// Read fresh: a sticky save lands in the background, after the picker opened.
			getSavedDefaultMode: (ctx) =>
				clampMode(loadConfig({ cwd: ctx.cwd, cliConfigPath: cliPermissionsConfigPath() }).loaded.config.defaultMode),
			setPermissionMode: (ctx, mode) =>
				changeMode(ctx, getRuntimePermissionMode().mode, { mode, initiatedBy: "user", source: "runtime" }, "command"),
			rebuildConfigRules,
			reloadConfig: (ctx) => {
				const { errors } = doLoadConfig(ctx)
				if (errors.length && ctx.hasUI) {
					for (const err of errors) ctx.ui.notify(`permissions: ${err}`, "warning")
				}
			},
			updateStatus,
		})
}

/** What a permission prompt settles to: a decision to apply, "aborted"
 *  (dismissed by a mode change — re-evaluate), or undefined (allow). */
type PromptOutcome = { block: true; reason: string } | "aborted" | undefined

/** What the gate hands back to the tool loop: a block, or nothing (let it run). */
type GateResult = Exclude<PromptOutcome, "aborted">

interface ConfirmOptions {
	ctx: ExtensionContext
	session: SessionMemory
	/** Presentation override for host approvals that include extra review evidence. */
	input?: Record<string, unknown>
	subtitle?: string
	/** Risk score from the classifier LLM, for display in the prompt. */
	riskScore?: RiskScore
	/** A failed classifier prompted this specific call. Optional per-call
	 * provenance, never shared globally or inferred from visible prompt text. */
	classifierFailureCode?: PermissionToolDecisionPayload["classifierFailureCode"]
	/** Additional cancellation supplied by review execution. */
	signal?: AbortSignal
	activeAborts: Set<AbortController>
	/** Associates open prompts with their tool call for mode-change dismissal
	 *  attribution (mode-flap diagnostics). */
	promptToolCalls: Map<AbortController, string>
	allRules?: () => Rule[]
	pi: ExtensionAPI
	/** Permission mode the prompt is opened under (reported with the decision). */
	permissionMode: PermissionMode
	/** Inline workers never resolve a prompt directly; escalations supply a parent prompter. */
	worker?: boolean
	/** Serializes prompts so only one is shown at a time; defaults to the module-level queue. */
	promptQueue?: PromptQueue
	/** Override the resolved prompter — escalated subagent calls forward to the
	 *  parent session's surface instead of the worker's (nonexistent) UI. */
	prompter?: ToolPermissionPrompter
	/** Link a direct worker prompt to its parent's mode-change cancellations.
	 *  Escalated prompts already register through the parent surface. */
	registerParentAbort?: (controller: AbortController, toolCallId: string) => () => void
	/** Prebuilt choices for the prompt (escalated prompts carry
	 *  "for this subagent" remember labels). */
	choices?: PermissionChoice[]
	/** Part of a call another session was already asked about: this prompt asks here. */
	askedElsewhere?: boolean
}

/**
 * Run a prompt task through the queue and map a queue-level abort (the entry
 * was dropped while waiting) to the same `{kind: "aborted"}` outcome a
 * visible prompt produces when its signal fires — downstream
 * mode-change-dismissal accounting stays identical.
 */
async function runQueuedPrompt<T extends { kind: string }>(
	queue: PromptQueue,
	task: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T | { kind: "aborted" }> {
	try {
		return await queue.enqueue(task, signal)
	} catch (err) {
		if (signal?.aborted) return { kind: "aborted" }
		throw err
	}
}

function createConfirmAbort(
	opts: ConfirmOptions,
	toolCallId: string | undefined,
): {
	controller: AbortController
	cleanup: () => void
} {
	const controller = new AbortController()
	const unlinkAbort = linkAbortSignal(opts.ctx.signal, controller)
	const unlinkExecutionAbort = linkAbortSignal(opts.signal, controller)
	opts.activeAborts.add(controller)
	opts.promptToolCalls.set(controller, toolCallId ?? "")
	const unregister = opts.prompter ? undefined : opts.registerParentAbort?.(controller, toolCallId ?? "")
	return {
		controller,
		cleanup: () => {
			unregister?.()
			unlinkExecutionAbort()
			unlinkAbort()
			opts.activeAborts.delete(controller)
			opts.promptToolCalls.delete(controller)
		},
	}
}

/**
 * Every path a write/edit call names. The tools write to `path`;
 * `file_path` is an alias a call can carry next to it. A path check must
 * hold for all of them, so that a call carrying both is never judged on
 * the one that is not written.
 */
const writeEditTargetPaths = (input: Record<string, unknown>): string[] =>
	[input.path, input.file_path].filter((value): value is string => typeof value === "string")

/**
 * Whether another session's agent may decide this call, or only that session's user. The signals are the ones the
 * gate already has: the classifier's risk score, and whether a write or edit stays in this session's folder. Each
 * path is resolved as the write and edit tools resolve it (resolveToolPath mirrors pi's resolveToCwd: `~`, `@`,
 * file URLs, relative paths) and compared as the lsp tools compare their workspace (isPathWithin). A shell command
 * or any other tool can push, publish, delete or spend, so only a low classifier score lets its agent decide it.
 */
function needsPerson(toolName: string, input: Record<string, unknown>, cwd: string, riskScore?: RiskScore): boolean {
	if (riskScore === "medium" || riskScore === "high") return true
	const lower = toolName.toLowerCase()
	if (lower === "write" || lower === "edit")
		return writeEditTargetPaths(input).some((target) => !isPathWithin(resolveToolPath(target, cwd), cwd))
	return riskScore !== "low"
}

/**
 * Lets another session decide a prompt this session would show (session messages asks the session whose request
 * this one works on). "ask-here" means no decision came, so the prompt shows here and nothing is allowed by
 * silence; an aborted turn cancels the call without a bell or a prompt.
 */
async function decideElsewhere(
	event: ToolCallEvent,
	opts: ConfirmOptions,
	input: Record<string, unknown>,
	signal: AbortSignal,
): Promise<{ block: true; reason: string } | "aborted" | undefined | "ask-here"> {
	if (opts.askedElsewhere) return "ask-here"
	const call = {
		toolName: event.toolName,
		input,
		subtitle: opts.subtitle,
		riskScore: opts.riskScore,
		needsPerson: needsPerson(event.toolName, input, opts.ctx.cwd, opts.riskScore),
	}
	const routing = routeApproval(opts.ctx, call, signal)
	const decision =
		routing && (await withPermissionBlocked(opts.pi.events, `Permission: ${event.toolName}`, () => routing))
	if (!decision) return "ask-here"
	const outcome: ApprovalOutcome = { kind: decision.kind === "allow" ? "allow-once" : decision.kind }
	opts.pi.events.emit(PERMISSION_EVENTS.AFTER_DECISION, {
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		decision: approvalOutcomeToDecision(outcome),
	})
	if (decision.kind === "aborted") {
		emitOutcomeDecision(opts.pi, event, opts.permissionMode, "aborted", {
			classifierFailureCode: opts.classifierFailureCode,
		})
		return "aborted"
	}
	emitToolDecision(
		opts.pi,
		event,
		opts.permissionMode,
		decision.kind === "allow" ? "accept" : "reject",
		"another_session",
		{ classifierFailureCode: opts.classifierFailureCode },
	)
	return decision.kind === "allow" ? undefined : { block: true, reason: decision.reason }
}

async function handleConfirm(
	event: ToolCallEvent,
	opts: ConfirmOptions,
): Promise<{ block: true; reason: string } | "aborted" | undefined> {
	const { controller: abort, cleanup } = createConfirmAbort(opts, event.toolCallId)
	try {
		const prompter = opts.prompter ?? resolvePrompter(opts.ctx, opts.worker)
		if (!prompter) {
			emitToolDecision(opts.pi, event, opts.permissionMode, "reject", "no_ui")
			return { block: true, reason: "No UI to confirm permission" }
		}

		// The escalated route emits the notification and withBlocked on the
		// PARENT's bus (its handler does so before prompting); re-emitting them
		// on the worker's bus would reach nobody and double the bell when the
		// worker does have a prompt surface of its own.
		if (!opts.prompter) {
			const routed = await decideElsewhere(event, opts, opts.input ?? event.input, abort.signal)
			if (routed !== "ask-here") return routed
			opts.pi.events.emit("notification", {
				notification_type: "permission_prompt",
				tool_name: event.toolName,
				tool_use_id: event.toolCallId,
			})
		}

		return await withPermissionBlocked(opts.pi.events, `Permission: ${event.toolName}`, async () => {
			opts.pi.events.emit(PERMISSION_EVENTS.BEFORE_PROMPT, {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				compound: false,
				riskScore: opts.riskScore,
				classifierReason: opts.subtitle,
			})

			const input = opts.input ?? event.input
			const outcome = await runQueuedPrompt(
				opts.promptQueue ?? sharedPromptQueue,
				() =>
					prompter.request({
						toolCallId: event.toolCallId ?? `${event.toolName}-permission`,
						toolName: event.toolName,
						input,
						subtitle: opts.subtitle,
						riskScore: opts.riskScore,
						choices: opts.choices ?? buildPermissionChoices(event.toolName, input),
						signal: abort.signal,
					}),
				abort.signal,
			)

			opts.pi.events.emit(PERMISSION_EVENTS.AFTER_DECISION, {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				decision: approvalOutcomeToDecision(outcome),
				ruleAdded:
					outcome.kind === "allow-remember" || outcome.kind === "allow-remember-wildcard"
						? { toolName: event.toolName, behavior: "allow" as const, source: "session" as RuleSource }
						: undefined,
			})
			emitOutcomeDecision(opts.pi, event, opts.permissionMode, outcome.kind, {
				classifierFailureCode: opts.classifierFailureCode,
			})

			return applyApprovalOutcome(outcome, opts.session)
		})
	} finally {
		cleanup()
	}
}

/**
 * Split parts lose env and expansions from other parts, so the read-only
 * shortcut is trusted only when the whole command hides nothing.
 */
function isReadOnlyCompoundPart(hidden: boolean, subcommand: string): boolean {
	return !hidden && isReadOnlyBashCommand(subcommand)
}

export async function handleCompoundConfirm(
	event: ToolCallEvent,
	opts: ConfirmOptions & { subcommands: string[] },
): Promise<{ block: true; reason: string } | "aborted" | undefined> {
	const { controller: abort, cleanup } = createConfirmAbort(opts, event.toolCallId)
	const originalCommand = "command" in event.input ? String(event.input.command) : ""
	try {
		const prompter = resolvePrompter(opts.ctx, opts.worker)
		if (!prompter) {
			emitToolDecision(opts.pi, event, opts.permissionMode, "reject", "no_ui")
			return { block: true, reason: "No UI to confirm permission" }
		}
		const routed = await decideElsewhere(event, opts, event.input, abort.signal)
		if (routed !== "ask-here") return routed

		opts.pi.events.emit("notification", {
			notification_type: "permission_prompt",
			tool_name: event.toolName,
			tool_use_id: event.toolCallId,
		})

		return await withPermissionBlocked(opts.pi.events, `Permission: ${event.toolName} (compound)`, async () => {
			opts.pi.events.emit(PERMISSION_EVENTS.BEFORE_PROMPT, {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				compound: true,
				riskScore: opts.riskScore,
				classifierReason: opts.subtitle,
			})

			if (opts.ctx.mode !== "tui") {
				// Non-TUI transports (chiefly ACP) present compound commands as one
				// permission card. They do not offer TUI's per-subcommand picker, so
				// remembered rules are scoped to the compound call's suggested scope
				// rather than each segment.
				const input = event.input
				const outcome = await runQueuedPrompt(
					opts.promptQueue ?? sharedPromptQueue,
					() =>
						prompter.request({
							toolCallId: event.toolCallId ?? `${event.toolName}-permission`,
							toolName: event.toolName,
							input,
							subtitle: opts.subtitle,
							choices: buildPermissionChoices(event.toolName, input),
							signal: abort.signal,
						}),
					abort.signal,
				)
				opts.pi.events.emit(PERMISSION_EVENTS.AFTER_DECISION, {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					decision: approvalOutcomeToDecision(outcome),
					ruleAdded:
						outcome.kind === "allow-remember" || outcome.kind === "allow-remember-wildcard"
							? { toolName: event.toolName, behavior: "allow" as const, source: "session" as RuleSource }
							: undefined,
				})
				emitOutcomeDecision(opts.pi, event, opts.permissionMode, outcome.kind, {
					classifierFailureCode: opts.classifierFailureCode,
				})
				return applyApprovalOutcome(outcome, opts.session)
			}

			const outcome = await runQueuedPrompt(
				opts.promptQueue ?? sharedPromptQueue,
				() =>
					promptForCompoundApproval({
						toolName: event.toolName,
						command: originalCommand,
						ctx: opts.ctx,
						signal: abort.signal,
					}),
				abort.signal,
			)

			opts.pi.events.emit(PERMISSION_EVENTS.AFTER_DECISION, {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				decision: compoundOutcomeToDecision(outcome),
				ruleAdded:
					outcome.kind === "allow-all-remember" && outcome.rules.length > 0
						? { toolName: event.toolName, behavior: "allow" as const, source: "session" as RuleSource }
						: undefined,
			})
			emitOutcomeDecision(opts.pi, event, opts.permissionMode, outcome.kind, {
				classifierFailureCode: opts.classifierFailureCode,
			})

			if (outcome.kind === "aborted") return "aborted"
			if (outcome.kind === "allow-all-once") return undefined

			if (outcome.kind === "allow-all-remember") {
				for (const rule of outcome.rules) {
					opts.session.add(rule)
				}
				return undefined
			}

			if (outcome.kind === "pick-per-subcommand") {
				// For each subcommand, evaluate rules and prompt if needed.
				// Rebuilt parts lost env assignments and expansions, so a part can look
				// read-only alone while the original command hides effects.
				const hidden = hasHiddenShellEffects(originalCommand)
				for (const subcommand of opts.subcommands) {
					// Re-evaluate rules first (user may have added rules during the prompt).
					// Rules win over the read-only skip, same precedence as the main gate:
					// a deny added while the prompt is open must still block a read-only
					// segment.
					const match = evaluateRules(opts.allRules ? opts.allRules() : opts.session.all(), "bash", {
						command: subcommand,
					})
					// Create a fake bash event for this subcommand. Also used for
					// per-segment permissions:tool_decision emissions below.
					const subEvent: ToolCallEvent = {
						...event,
						input: { command: subcommand },
					}
					if (match.decision === "allow") {
						emitToolDecision(opts.pi, subEvent, opts.permissionMode, "accept", ruleSourceDetail(match.rule))
						continue
					}
					if (match.decision === "deny") {
						emitToolDecision(opts.pi, subEvent, opts.permissionMode, "reject", ruleSourceDetail(match.rule))
						return {
							block: true,
							reason: `Subcommand blocked by rule: ${subcommand}`,
						}
					}
					// Read-only segments, including cd/pushd/popd, need no approval
					// or remembered rule, just as in standalone calls.
					if (isReadOnlyCompoundPart(hidden, subcommand)) {
						emitToolDecision(opts.pi, subEvent, opts.permissionMode, "accept", "readonly")
						continue
					}

					// The whole command already had its chance elsewhere: its parts ask here.
					const result = await handleConfirm(subEvent, { ...opts, askedElsewhere: true })
					if (result === "aborted") return "aborted"
					if (result !== undefined) {
						// Blocked
						return { block: true, reason: result.reason }
					}
				}
				return undefined
			}

			if (outcome.kind === "deny-with-feedback") {
				return {
					block: true,
					reason: `The user declined this action before execution and said: ${outcome.feedback}`,
				}
			}

			return { block: true, reason: "Declined by user" }
		})
	} finally {
		cleanup()
	}
}

function applyApprovalOutcome(
	outcome: Awaited<ReturnType<ToolPermissionPrompter["request"]>>,
	session: SessionMemory,
): { block: true; reason: string } | "aborted" | undefined {
	if (outcome.kind === "aborted") return "aborted"
	if (outcome.kind === "denied-by-client") {
		return {
			block: true,
			reason:
				"Denied by the connected client's permission policy (the request was cancelled without approval). Ask the user to approve this action in the client, or use an approach the client permits.",
		}
	}
	if (outcome.kind === "allow-once") return undefined
	if (outcome.kind === "allow-remember") {
		session.addMany(outcome.rules)
		return undefined
	}
	if (outcome.kind === "allow-remember-wildcard") {
		session.addMany(outcome.rules)
		return undefined
	}
	if (outcome.kind === "deny-with-feedback") {
		return {
			block: true,
			reason: `The user declined this action before execution and said: ${outcome.feedback}`,
		}
	}
	return { block: true, reason: "Declined by user" }
}

/** Resolves after `ms`, or at once when `signal` aborts. Never rejects. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer)
			signal?.removeEventListener("abort", done)
			resolve()
		}
		const timer = setTimeout(done, ms)
		signal?.addEventListener("abort", done, { once: true })
	})
}

function linkAbortSignal(signal: AbortSignal | undefined, controller: AbortController): () => void {
	if (!signal) return () => {}
	if (signal.aborted) {
		controller.abort()
		return () => {}
	}
	const abort = () => controller.abort()
	signal.addEventListener("abort", abort, { once: true })
	return () => signal.removeEventListener("abort", abort)
}

function approvalOutcomeToDecision(outcome: ApprovalOutcome): PermissionDecision {
	switch (outcome.kind) {
		case "allow-once":
			return "allow_once"
		case "allow-remember":
			return "allow_remember"
		case "allow-remember-wildcard":
			return "allow_remember_wildcard"
		case "deny-with-feedback":
			return "deny_with_feedback"
		case "deny":
			return "deny"
		case "denied-by-client":
			return "denied_by_client"
		case "aborted":
			return "aborted"
		default: {
			const _exhaustive: never = outcome
			throw new Error(`Unhandled approval outcome: ${(_exhaustive as ApprovalOutcome).kind}`)
		}
	}
}

function compoundOutcomeToDecision(outcome: CompoundApprovalOutcome): PermissionDecision {
	switch (outcome.kind) {
		case "allow-all-once":
			return "allow_once"
		case "allow-all-remember":
			return "allow_remember"
		case "pick-per-subcommand":
			return "pick_per_subcommand"
		case "deny-with-feedback":
			return "deny_with_feedback"
		case "deny":
			return "deny"
		case "denied-by-client":
			return "denied_by_client"
		case "aborted":
			return "aborted"
		default: {
			const _exhaustive: never = outcome
			throw new Error(`Unhandled compound approval outcome: ${(_exhaustive as CompoundApprovalOutcome).kind}`)
		}
	}
}

function splitFlag(raw: boolean | string | undefined): string[] {
	if (typeof raw !== "string" || !raw) return []
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
}

function formatRule(rule: Rule): string {
	return `${stringifyRule(rule)} [${rule.source}]`
}

type SharedBashPolicyDecision =
	| { kind: "continue" }
	| { kind: "allow"; source: "plan" | "compound" | "rule"; rule?: Rule }
	| { kind: "block"; source: "plan" | "compound" | "hard-block" | "rule"; reason: string; rule?: Rule }

function sharedBashPolicySourceDetail(
	decision: Exclude<SharedBashPolicyDecision, { kind: "continue" }>,
): PermissionDecisionSourceDetail {
	if (decision.source === "plan") return decision.kind === "block" ? "plan_gate" : "plan_readonly"
	if (decision.source === "compound") return "compound_rule"
	if (decision.source === "hard-block") return "yolo_hard_block"
	return ruleSourceDetail(decision.rule)
}

/** Reapply both allow and deny rules after every classifier or filesystem await. */
function sharedPostAwaitPolicy(
	toolName: string,
	input: Record<string, unknown>,
	mode: PermissionMode,
	rules: Rule[],
	dangerBypass: boolean,
): SharedBashPolicyDecision {
	if (toolName === "bash") {
		const command = typeof input.command === "string" ? input.command : ""
		return sharedBashPolicy(command, mode, rules, dangerBypass)
	}
	const match = evaluateRules(rules, toolName, input)
	if (match.decision === "no-match") return { kind: "continue" }
	return {
		kind: match.decision === "deny" ? "block" : "allow",
		source: "rule",
		reason: `Denied by rule ${formatRule(match.rule)}`,
		rule: match.rule,
	}
}

/** Deterministic bash policy shared by ordinary main-session and worker gates. */
function sharedBashPolicy(
	command: string,
	mode: PermissionMode,
	rules: Rule[],
	dangerBypass: boolean,
): SharedBashPolicyDecision {
	if (mode === "plan") {
		if (!isReadOnlyBashCommand(command) && !isReadOnlyDocCliCommand(command)) {
			return {
				kind: "block",
				source: "plan",
				reason:
					"Blocked: the session is in plan mode (read-only). Do not retry writes — present the plan to the user; if they want it executed now, they can switch mode (/permissions mode default or auto).",
			}
		}
		return { kind: "allow", source: "plan" }
	}

	if (mode === "yolo") {
		if (dangerBypass) return { kind: "continue" }
		const match = evaluateRules(rules, "bash", { command })
		if (match.decision === "deny") {
			return { kind: "block", source: "rule", rule: match.rule, reason: `Denied by rule ${formatRule(match.rule)}` }
		}
		if (match.decision === "allow") return { kind: "allow", source: "rule", rule: match.rule }
		if (isHardBlockedBash(command)) {
			return {
				kind: "block",
				source: "hard-block",
				reason: `Blocked in yolo mode (hard-blocked command): ${command}`,
			}
		}
		return { kind: "continue" }
	}

	if (isCompoundCommand(command)) {
		const compound = checkCompoundCommand(command, rules)
		if (compound.decision === "deny") {
			return { kind: "block", source: "compound", reason: compound.deniedReason ?? "Subcommand denied" }
		}
		if (compound.decision === "allow") return { kind: "allow", source: "compound" }
	}

	const match = evaluateRules(rules, "bash", { command })
	if (match.decision === "deny") {
		return { kind: "block", source: "rule", rule: match.rule, reason: `Denied by rule ${formatRule(match.rule)}` }
	}
	if (match.decision === "allow") return { kind: "allow", source: "rule", rule: match.rule }

	return { kind: "continue" }
}

interface CompoundCheckResult {
	decision: "allow" | "deny" | "prompt"
	deniedReason?: string
	subcommands?: string[]
}

/**
 * Check if a compound bash command can be allowed, denied, or needs prompting.
 * Exported for testing.
 */
export function checkCompoundCommand(command: string, rules: Rule[]): CompoundCheckResult {
	// First check for hard-blocked programs
	if (isHardBlockedBash(command)) {
		return {
			decision: "deny",
			deniedReason: `Hard-blocked program in command: ${command}`,
		}
	}

	// If not compound, fall through to normal flow
	if (!isCompoundCommand(command)) {
		return { decision: "prompt" }
	}

	// Honor whole-command denies before segment approval can bypass the normal rule check.
	const match = evaluateRules(rules, "bash", { command })
	if (match.decision === "deny") {
		return {
			decision: "deny",
			deniedReason: `Command blocked by rule: ${command}`,
		}
	}

	// Split into subcommands
	const subcommands = splitCompoundCommand(command)
	if (!subcommands || subcommands.length === 0) {
		return { decision: "prompt" }
	}

	// Check each subcommand — track if all are allowed or any denied
	// Split parts lose env and expansions from other parts, so trust the
	// per-part read-only shortcut only when the whole command hides nothing.
	const hidden = hasHiddenShellEffects(command)
	let allAllowed = true
	for (const subcommand of subcommands) {
		// Check for hard-blocked programs in subcommand
		if (isHardBlockedBash(subcommand)) {
			return {
				decision: "deny",
				deniedReason: `Hard-blocked program in command: ${subcommand}`,
			}
		}
		const match = evaluateRules(rules, "bash", { command: subcommand })
		if (match.decision === "deny") {
			return {
				decision: "deny",
				deniedReason: `Subcommand blocked by rule: ${subcommand}`,
			}
		}
		if (match.decision === "allow") continue
		// Read-only segments never ask even standalone (ls/git status…), so
		// treat them as allowed: remembering only the mutable segments then
		// settles the compound (picker flow and "Allow all" become equivalent).
		// Rules were evaluated first, so an explicit deny on a read-only program
		// still wins. This includes cd/pushd/popd; command rules do not scope
		// approval to the directory where a command runs.
		if (isReadOnlyCompoundPart(hidden, subcommand)) continue
		allAllowed = false
	}

	// Allow when every segment is rule-allowed or implicitly read-only.
	if (allAllowed) {
		return { decision: "allow" }
	}

	return { decision: "prompt", subcommands }
}
