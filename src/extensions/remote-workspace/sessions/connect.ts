import type { BearerCredentials } from "../../../auth/gateway-credentials.js"
import { readGitToken } from "../../../config.js"
import { authenticateWorkspace } from "../../../sandbox/cloud/auth.js"
import { waitForWorkspaceReady } from "../../../sandbox/cloud/readiness.js"
import type { WorkspaceCredentials } from "../../../sandbox/cloud/types.js"
import { getGitRemoteHost, readLocalGitConfig } from "../../../sandbox/git-credentials.js"
import { WorkerClient } from "../../../sandbox/worker/client.js"
import { resolveBaseBranch } from "../../remote-run/git-workflow.js"
// Only the pure message helper: the UI helpers in this file stay out of the surface-free core.
import { authFailureMessage } from "../../teleport/commands/errors.js"
import { ClonePlanError, resolveClonePlan } from "../../teleport/provisioning/clone-plan.js"
import { provisionGitCredential, provisionGitIdentity } from "../../teleport/provisioning/git-provision.js"
import { provisionHarnessConfig } from "../../teleport/provisioning/harness-config.js"
import { formatLocalPackagesWarning } from "../../teleport/provisioning/local-packages.js"
import { repoBasename } from "../../teleport/provisioning/paths.js"
import { isBranchOnOrigin } from "../origin-branch.js"
import type { ClonePlanInput } from "./prepare.js"

export const NOT_READY_REASON = "The workspace did not start in time"
export const NOT_READY_MESSAGE = `${NOT_READY_REASON}. Try again from /remote-workspaces.`

export interface ConnectCallbacks {
	onStep(label: "Authenticating" | "Preparing sandbox" | "Provisioning workspace"): void
	onStepDone(label: string): void
	onNotice(severity: "info" | "warning", message: string): void
}

export interface ConnectInput {
	workspaceId: string
	/** Waking sends this name back to the server. */
	workspaceName: string
	cwd: string
	credentials: BearerCredentials
	endpoint?: string
	configPath?: string
	signal?: AbortSignal
}

export interface ClonePlanResult {
	/** Undefined when the local folder is not a git repo with an origin. */
	clone?: ClonePlanInput
	/** `owner/repo`, for notices. */
	repo?: string
	notices: string[]
}

export type ConnectErrorKind = "auth" | "not-ready"

export class ConnectError extends Error {
	readonly kind: ConnectErrorKind

	constructor(kind: ConnectErrorKind, message: string, options?: { cause?: unknown }) {
		super(message, options)
		this.name = "ConnectError"
		this.kind = kind
	}
}

export interface PlanDeps {
	resolveClonePlan: typeof resolveClonePlan
	isBranchOnOrigin: typeof isBranchOnOrigin
	resolveBaseBranch: typeof resolveBaseBranch
}

export interface ConnectDeps {
	authenticateWorkspace: typeof authenticateWorkspace
	waitForWorkspaceReady: typeof waitForWorkspaceReady
	readLocalGitConfig: typeof readLocalGitConfig
	getGitRemoteHost: typeof getGitRemoteHost
	readGitToken: typeof readGitToken
	provisionGitIdentity: typeof provisionGitIdentity
	provisionGitCredential: typeof provisionGitCredential
	provisionHarnessConfig: typeof provisionHarnessConfig
}

const DEFAULT_PLAN_DEPS: PlanDeps = { resolveClonePlan, isBranchOnOrigin, resolveBaseBranch }

const DEFAULT_CONNECT_DEPS: ConnectDeps = {
	authenticateWorkspace,
	waitForWorkspaceReady,
	readLocalGitConfig,
	getGitRemoteHost,
	readGitToken,
	provisionGitIdentity,
	provisionGitCredential,
	provisionHarnessConfig,
}

/** `owner/repo` from an https clone URL, for the notices. */
function repoLabel(httpsUrl: string): string {
	try {
		return new URL(httpsUrl).pathname.replace(/^\/+/, "").replace(/\.git$/, "") || httpsUrl
	} catch {
		return httpsUrl
	}
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

/** Local and offline: decides what to clone before the workspace wakes. */
export async function planClone(
	input: Pick<ConnectInput, "cwd" | "workspaceName" | "signal">,
	deps: Partial<PlanDeps> = {},
): Promise<ClonePlanResult> {
	const d = { ...DEFAULT_PLAN_DEPS, ...deps }
	let plan: Awaited<ReturnType<typeof resolveClonePlan>>
	try {
		plan = await d.resolveClonePlan(input.cwd, undefined, { signal: input.signal })
	} catch (err) {
		if (!(err instanceof ClonePlanError)) throw err
		return {
			notices: [
				`Starting a session in ${input.workspaceName}. This folder isn't a git repo with an origin, so nothing is cloned.`,
			],
		}
	}

	const notices: string[] = []
	const baseCtx = { cwd: input.cwd }
	let branch = plan.branch
	if (branch && !(await d.isBranchOnOrigin(input.cwd, branch, input.signal))) {
		const fallback = d.resolveBaseBranch(baseCtx)
		notices.push(
			`Your branch ${branch} is not on origin, so the session starts on ${fallback ?? "the default branch"}.`,
		)
		branch = fallback
	} else if (!branch) {
		// Detached HEAD: there is no branch to match, so use the default one.
		branch = d.resolveBaseBranch(baseCtx)
	}

	const repo = repoLabel(plan.httpsUrl)
	notices.push(`Starting a session in ${input.workspaceName} on ${repo}${branch ? ` (${branch})` : ""}.`)
	return {
		clone: { httpsUrl: plan.httpsUrl, branch, dir: repoBasename(plan.httpsUrl) },
		repo,
		notices,
	}
}

/** Local and offline: the folder a clone of the current repo has in a workspace, if this is a repo. */
export async function planResumeDir(
	input: Pick<ConnectInput, "cwd" | "signal">,
	deps: Partial<PlanDeps> = {},
): Promise<string | undefined> {
	const d = { ...DEFAULT_PLAN_DEPS, ...deps }
	try {
		const plan = await d.resolveClonePlan(input.cwd, undefined, { signal: input.signal })
		return repoBasename(plan.httpsUrl)
	} catch (err) {
		if (err instanceof ClonePlanError) return undefined
		throw err
	}
}

/** Wakes the workspace (a hibernated one resumes) and waits until it takes traffic. */
export async function connectWorkspace(
	input: Omit<ConnectInput, "cwd">,
	cb: ConnectCallbacks,
	deps: Partial<ConnectDeps> = {},
): Promise<WorkspaceCredentials> {
	const d = { ...DEFAULT_CONNECT_DEPS, ...deps }

	cb.onStep("Authenticating")
	let creds: WorkspaceCredentials
	try {
		creds = await d.authenticateWorkspace(input.workspaceId, input.credentials, input.workspaceName, {
			endpoint: input.endpoint,
		})
	} catch (err) {
		throw new ConnectError("auth", authFailureMessage(err), { cause: err })
	}
	cb.onStepDone("Authenticated")

	cb.onStep("Preparing sandbox")
	try {
		await d.waitForWorkspaceReady({ wsUrl: creds.wsUrl, connectToken: creds.connectToken, signal: input.signal })
	} catch (err) {
		if (input.signal?.aborted) throw err
		throw new ConnectError("not-ready", NOT_READY_MESSAGE, { cause: err })
	}
	cb.onStepDone("Sandbox ready")
	return creds
}

/**
 * Copies the local git identity, a saved git token and the harness config. Failures only warn.
 * Resolves to the local package sources left out of the remote config.
 */
export async function provisionWorkspace(
	input: ConnectInput,
	creds: WorkspaceCredentials,
	cb: ConnectCallbacks,
	deps: Partial<ConnectDeps> = {},
): Promise<string[]> {
	const d = { ...DEFAULT_CONNECT_DEPS, ...deps }
	const signal = input.signal
	const omittedLocalPackages: string[] = []
	cb.onStep("Provisioning workspace")

	const client = new WorkerClient(creds)
	const [gitConfig, gitHost] = await Promise.all([
		d.readLocalGitConfig(input.cwd).catch((): { name?: string; email?: string } => ({})),
		d.getGitRemoteHost(input.cwd).catch(() => undefined),
	])
	const gitToken = gitHost ? d.readGitToken(gitHost, input.configPath) : undefined
	const warnUnlessAborted = (prefix: string) => (err: unknown) => {
		if (!signal?.aborted) cb.onNotice("warning", `${prefix}: ${errorText(err)}`)
	}

	await Promise.all([
		gitConfig.name || gitConfig.email
			? d
					.provisionGitIdentity(client, { name: gitConfig.name, email: gitConfig.email }, signal)
					.catch(warnUnlessAborted("Could not set git identity on sandbox"))
			: undefined,
		gitHost && gitToken
			? d
					.provisionGitCredential(client, { gitHost, gitToken }, signal)
					.catch(warnUnlessAborted("Could not configure git credentials on sandbox"))
			: undefined,
		d.provisionHarnessConfig({ remoteHost: creds.host, credentials: input.credentials, signal }).then((result) => {
			if (signal?.aborted) return
			if (!result.ok) {
				cb.onNotice("warning", `Could not sync harness config to sandbox: ${result.error}`)
				return
			}
			const omitted = result.omittedLocalPackages ?? []
			if (omitted.length === 0) return
			omittedLocalPackages.push(...omitted)
			cb.onNotice("warning", formatLocalPackagesWarning(omitted))
		}),
	])
	cb.onStepDone("Workspace provisioned")
	return omittedLocalPackages
}
