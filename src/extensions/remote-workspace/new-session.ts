import { randomInt } from "node:crypto"
import { basename } from "node:path"
import { readGitToken } from "../../config.js"
import { authenticateWorkspace } from "../../sandbox/cloud/auth.js"
import { waitForWorkspaceReady } from "../../sandbox/cloud/readiness.js"
import type { WorkspaceCredentials, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import { getGitRemoteHost, readLocalGitConfig } from "../../sandbox/git-credentials.js"
import { WorkerClient } from "../../sandbox/worker/client.js"
import { createSession } from "../../sandbox/worker/sessions.js"
import type { CreateSessionRequest, Session, SessionGitDetails } from "../../sandbox/worker/types.js"
import { resolveBaseBranch } from "../remote-run/git-workflow.js"
import { authFailureMessage, info, refuse, warn } from "../teleport/commands/errors.js"
import { createTabsOverlay } from "../teleport/overlay/overlay-component.js"
import { ClonePlanError, resolveClonePlan } from "../teleport/provisioning/clone-plan.js"
import { SANDBOX_HOME } from "../teleport/provisioning/constants.js"
import { provisionGitCredential, provisionGitIdentity } from "../teleport/provisioning/git-provision.js"
import { provisionHarnessConfig } from "../teleport/provisioning/harness-config.js"
import { repoBasename } from "../teleport/provisioning/paths.js"
import type { TeleportContext } from "../teleport/types.js"
import { createTeleportProgress } from "../teleport/ui/progress.js"
import { isBranchOnOrigin } from "./origin-branch.js"
import type { WorkspaceTarget } from "./service.js"

const SESSION_CREATE_TIMEOUT_MS = 10 * 60_000
const SESSION_NAME_MAX = 40
const SUFFIX_LENGTH = 6
const SUFFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

export const PROGRESS_TITLE = "Remote workspace"
export const NOT_READY_MESSAGE = "The workspace did not start in time. Try again from /remote-workspace."

/** Wait copy for the progress overlay: only a hibernated workspace is resumed. */
export function wakeActivityLabel(status: WorkspaceStatus): string {
	if (status === "hibernated") return "Resuming remote workspace"
	if (status === "starting") return "Waiting for the workspace to start"
	return "Starting session"
}

function randomSuffix(): string {
	let out = ""
	for (let i = 0; i < SUFFIX_LENGTH; i++) out += SUFFIX_ALPHABET[randomInt(SUFFIX_ALPHABET.length)]
	return out
}

/** `<folder>-<6 random [a-z0-9]>`, at most 40 characters, safe in a worker URL path. */
export function newSessionName(cwd: string, suffix: string = randomSuffix()): string {
	const slug = basename(cwd)
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
	const prefix = slug.slice(0, SESSION_NAME_MAX - suffix.length - 1).replace(/-+$/, "") || "kimchi"
	return `${prefix}-${suffix}`
}

/** `owner/repo` from an https clone URL, for the notices. */
function repoLabel(httpsUrl: string): string {
	try {
		return new URL(httpsUrl).pathname.replace(/^\/+/, "").replace(/\.git$/, "") || httpsUrl
	} catch {
		return httpsUrl
	}
}

interface SessionPlan {
	git?: SessionGitDetails
	cwd?: string
	repo?: string
	notices: string[]
}

/** Local and offline: decides what the worker clones before the workspace wakes. */
async function planSession(ctx: TeleportContext, target: WorkspaceTarget): Promise<SessionPlan> {
	let plan: Awaited<ReturnType<typeof resolveClonePlan>>
	try {
		plan = await resolveClonePlan(ctx.cwd, undefined, { signal: ctx.signal })
	} catch (err) {
		if (!(err instanceof ClonePlanError)) throw err
		return {
			notices: [
				`Starting a session in ${target.name}. This folder isn't a git repo with an origin, so nothing is cloned.`,
			],
		}
	}

	const notices: string[] = []
	let branch = plan.branch
	if (branch && !(await isBranchOnOrigin(ctx.cwd, branch, ctx.signal))) {
		const fallback = resolveBaseBranch(ctx)
		notices.push(
			`Your branch ${branch} is not on origin, so the session starts on ${fallback ?? "the default branch"}.`,
		)
		branch = fallback
	} else if (!branch) {
		// Detached HEAD: there is no branch to match, so use the default one.
		branch = resolveBaseBranch(ctx)
	}

	const repo = repoLabel(plan.httpsUrl)
	notices.push(`Starting a session in ${target.name} on ${repo}${branch ? ` (${branch})` : ""}.`)
	const targetDirectory = repoBasename(plan.httpsUrl)
	return {
		git: { repo: plan.httpsUrl, branch, targetDirectory, noHistory: true },
		cwd: `${SANDBOX_HOME}/${targetDirectory}`,
		repo,
		notices,
	}
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

/** Copies the local git identity, a saved git token and the harness config. Failures only warn. */
async function provision(ctx: TeleportContext, creds: WorkspaceCredentials): Promise<void> {
	const signal = ctx.signal
	const client = new WorkerClient(creds)
	const [gitConfig, gitHost] = await Promise.all([
		readLocalGitConfig(ctx.cwd).catch((): { name?: string; email?: string } => ({})),
		getGitRemoteHost(ctx.cwd).catch(() => undefined),
	])
	const gitToken = gitHost ? readGitToken(gitHost, ctx.configPath) : undefined
	const warnUnlessAborted = (prefix: string) => (err: unknown) => {
		if (!signal?.aborted) warn(ctx, `${prefix}: ${errorText(err)}`)
	}

	await Promise.all([
		gitConfig.name || gitConfig.email
			? provisionGitIdentity(client, { name: gitConfig.name, email: gitConfig.email }, signal).catch(
					warnUnlessAborted("Could not set git identity on sandbox"),
				)
			: undefined,
		gitHost && gitToken
			? provisionGitCredential(client, { gitHost, gitToken }, signal).catch(
					warnUnlessAborted("Could not configure git credentials on sandbox"),
				)
			: undefined,
		provisionHarnessConfig({ remoteHost: creds.host, credentials: ctx.credentials, signal }).then((result) => {
			if (!result.ok && !signal?.aborted) warn(ctx, `Could not sync harness config to sandbox: ${result.error}`)
		}),
	])
}

async function createWithFallback(
	ctx: TeleportContext,
	creds: WorkspaceCredentials,
	name: string,
	plan: SessionPlan,
): Promise<Session> {
	const client = new WorkerClient(creds)
	const opts = { signal: ctx.signal, timeoutMs: SESSION_CREATE_TIMEOUT_MS }
	const req: CreateSessionRequest = { agentMode: "PTY" }
	if (plan.git) {
		req.cwd = plan.cwd
		req.details = { git: plan.git }
	}
	try {
		return await createSession(client, name, req, opts)
	} catch (err) {
		if (ctx.signal?.aborted) throw err
		if (!plan.git) refuse(ctx, `Could not create session: ${errorText(err)}`)
		// A clone can fail on a private repo without a token; the session is still useful without it.
		let session: Session
		try {
			session = await createSession(client, name, { agentMode: "PTY" }, opts)
		} catch (retryErr) {
			if (ctx.signal?.aborted) throw retryErr
			refuse(ctx, `Could not create session: ${errorText(retryErr)}`)
		}
		// The worker's clone error ends with a newline, which would put the "." on a line of its own.
		const reason = errorText(err).trimEnd()
		warn(ctx, `Could not clone ${plan.repo}: ${reason}. The session started in the workspace home.`)
		return session
	}
}

/** Start a fresh kimchi session in the workspace and attach to it. */
export async function startNewSession(ctx: TeleportContext, target: WorkspaceTarget): Promise<void> {
	const plan = await planSession(ctx, target)
	// One notice: the TUI shows only the latest, so separate ones would hide each other.
	info(ctx, plan.notices.join("\n"))

	const name = newSessionName(ctx.cwd)
	const progress = createTeleportProgress(ctx.ui, {
		title: PROGRESS_TITLE,
		activityLabel: wakeActivityLabel(target.status),
	})
	let creds: WorkspaceCredentials
	let session: Session
	try {
		progress.step("Authenticating")
		try {
			creds = await authenticateWorkspace(target.id, ctx.credentials, target.name, { endpoint: ctx.endpoint })
		} catch (err) {
			refuse(ctx, authFailureMessage(err))
		}
		progress.complete("Authenticated")

		progress.step("Preparing sandbox")
		try {
			await waitForWorkspaceReady({ wsUrl: creds.wsUrl, connectToken: creds.connectToken, signal: ctx.signal })
		} catch (err) {
			if (ctx.signal?.aborted) throw err
			refuse(ctx, NOT_READY_MESSAGE)
		}
		progress.complete("Sandbox ready")

		progress.step("Provisioning workspace")
		await provision(ctx, creds)
		progress.complete("Workspace provisioned")

		progress.step("Starting session")
		session = await createWithFallback(ctx, creds, name, plan)
		progress.complete("Session started")

		progress.finish({ id: target.id, url: `${creds.wsUrl}/session/${name}/connect`, description: target.name })
	} catch (err) {
		progress.stop()
		throw err
	}

	await ctx.ui.custom<undefined>(
		createTabsOverlay({
			creds,
			workspaceId: target.id,
			workspaceName: target.name,
			credentials: ctx.credentials,
			cwd: ctx.cwd,
			endpoint: ctx.endpoint,
			ui: ctx.ui,
			initialSession: session,
		}),
		{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } },
	)
}
