import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import {
	type ExtensionContext,
	type ExtensionToolContext,
	getAgentDir,
	ProjectTrustStore,
} from "@earendil-works/pi-coding-agent"
import { command, LookupError } from "@getkimchi/kimchi-bridge/reconcile"
import { lock } from "proper-lockfile"
import { quote } from "shell-quote"
import { resolvePreMainProjectTrust } from "../../project-trust.js"
import { execFileNoTerminal } from "../../utils/no-terminal-process.js"
import { readPRSource } from "./providers.js"
import type { PRSnapshot } from "./types.js"

const GIT_BUDGET_MS = 5000
const CLONE_TIMEOUT_SECONDS = 120
// A busy agent loop must not look like a dead lease holder.
const LEASE_STALE_MS = 30_000
const CHECKOUT_ENV_EXCLUDES = new Set([
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GH_REPO",
	"GH_HOST",
	"GLAB_REPO",
	"GITLAB_HOST",
	"GL_HOST",
	"GITLAB_URI",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"GH_ENTERPRISE_TOKEN",
	"GITHUB_ENTERPRISE_TOKEN",
	"GITLAB_TOKEN",
	"GLAB_TOKEN",
	"GITLAB_ACCESS_TOKEN",
	"OAUTH_TOKEN",
	"NO_PROMPT",
])

/** Mirror cliEnvironment() in kimchi-bridge's pull-request-status/provider-api.ts for identical repo/token isolation. */
function checkoutEnvironment(): NodeJS.ProcessEnv {
	return {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !CHECKOUT_ENV_EXCLUDES.has(key))),
		GH_PROMPT_DISABLED: "1",
		GH_NO_UPDATE_NOTIFIER: "1",
		GH_TELEMETRY: "false",
		GLAB_NO_PROMPT: "true",
		GLAB_SEND_TELEMETRY: "false",
		GLAB_ENABLE_CI_AUTOLOGIN: "false",
		GLAB_CHECK_UPDATE: "false",
		GLAB_SHOW_WHATS_NEW: "false",
		GIT_TERMINAL_PROMPT: "0",
	}
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex")
}

/** Kimchi's own clones of PRs that are not checked out where the session runs. */
function checkoutsDir(): string {
	return join(getAgentDir(), "pr-watch", "checkouts")
}

export async function checkoutProblem(cwd: string, pr: PRSnapshot, signal: AbortSignal): Promise<string | null> {
	const deadline = Date.now() + GIT_BUDGET_MS
	const git = (...args: string[]) => command("git", ["-C", cwd, ...args], cwd, signal, deadline)
	const branch = await git("symbolic-ref", "--quiet", "--short", "HEAD")
	if (branch !== pr.branch) return "The checked-out branch changed. Enable auto-fix again on the intended PR."
	const head = await git("rev-parse", "HEAD")
	if (head !== pr.headSha) return "Local HEAD differs from the PR. Push or sync your branch before auto-fixing."
	// --branch makes a clean result nonempty, so a failed Git command cannot look clean.
	const status = await git("status", "--porcelain=v1", "--branch", "--untracked-files=normal")
	if (!status?.startsWith("## ")) return "The working tree could not be verified."
	const header = status.split("\n")[0]
	if (header !== `## ${pr.branch}` && !header.startsWith(`## ${pr.branch}...`)) return "The checked-out branch changed."
	// Untracked files under .kimchi/ are Kimchi's own working documents (the Documents directory), not user changes.
	const changes = status
		.split("\n")
		.slice(1)
		.filter((line) => line && !line.startsWith("?? .kimchi/"))
	return changes.length > 0 ? "Commit or stash local changes before auto-fixing this PR." : null
}

function commandNoTerminal(
	commandName: string,
	args: string[],
	cwd: string,
	signal: AbortSignal,
	deadline: number,
): Promise<string | undefined> {
	signal.throwIfAborted()
	const remaining = deadline - Date.now()
	if (remaining <= 0) throw new LookupError("Git provider lookup timed out. Kimchi will retry.", "retry")
	return new Promise((resolve, reject) => {
		execFileNoTerminal(
			commandName,
			args,
			{
				cwd,
				env: checkoutEnvironment(),
				signal,
				encoding: "utf8",
				timeout: Math.min(GIT_BUDGET_MS, remaining),
				maxBuffer: 64 * 1024,
			},
			(error, stdout) => {
				if (signal.aborted) reject(signal.reason)
				else if (error) resolve(undefined)
				else resolve(stdout.trim() || undefined)
			},
		)
	})
}

/** Fast-forwards one of Kimchi's own clean clones to the PR head. Other checkouts are never changed. */
export async function syncManagedCheckout(cwd: string, pr: PRSnapshot, signal: AbortSignal): Promise<void> {
	if (dirname(cwd) !== checkoutsDir()) return
	const git = (...args: string[]) =>
		(args[0] === "pull" ? commandNoTerminal : command)(
			"git",
			["-C", cwd, ...args],
			cwd,
			signal,
			Date.now() + GIT_BUDGET_MS,
		)
	if ((await git("rev-parse", "HEAD")) === pr.headSha) return
	if ((await git("symbolic-ref", "--quiet", "--short", "HEAD")) !== pr.branch) return
	if (await git("status", "--porcelain")) return
	await git("pull", "--ff-only", "--quiet")
}

/** One repair per PR across Kimchi sessions and processes. */
export async function acquirePRLease(
	pr: PRSnapshot,
	onCompromised: (error: Error) => void,
): Promise<() => Promise<void>> {
	const directory = join(getAgentDir(), "pr-watch", "leases", digest(pr.url))
	await mkdir(directory, { recursive: true, mode: 0o700 })
	return lock(directory, { retries: 0, stale: LEASE_STALE_MS, onCompromised })
}

/** Asks before allowing automatic repairs in a checkout outside the session's project. */
export async function confirmCheckoutTrust(ctx: ExtensionContext, cwd: string, signal: AbortSignal): Promise<void> {
	if (resolvePreMainProjectTrust(cwd, getAgentDir())) return
	const allowed =
		ctx.hasUI &&
		(await ctx.ui.confirm(
			"Trust PR checkout?",
			`Allow automatic repairs in ${cwd}? Normal tool permissions still apply.`,
			{
				signal,
			},
		))
	if (!allowed) throw new Error(`Trust ${cwd} before enabling auto-fix.`)
	new ProjectTrustStore(getAgentDir()).set(cwd, true)
}

/** Uses the given checkout, or clones the PR's source branch through permission-checked Bash, which needs a tool call. */
export async function preparePRCheckout(
	ctx: ExtensionContext & Partial<Pick<ExtensionToolContext, "executeTool">>,
	url: string,
	signal: AbortSignal,
	directory?: string,
	requireTrust = true,
): Promise<string> {
	const source = await readPRSource(url, signal)
	if (source.state !== "open") throw new Error("This PR is no longer open.")
	const cwd = directory
		? resolve(ctx.cwd, directory)
		: join(checkoutsDir(), digest(`${ctx.sessionManager.getSessionId()}:${source.url}`))
	if (!existsSync(join(cwd, ".git"))) {
		if (directory || existsSync(cwd))
			throw new Error(`No Git checkout at ${cwd}. Choose a checkout or let Kimchi create an isolated one.`)
		if (!ctx.executeTool) throw new Error("Ask Kimchi to watch this PR so it can prepare a checkout.")
		await mkdir(dirname(cwd), { recursive: true, mode: 0o700 })
		const cli = source.provider === "github" ? "gh" : "glab"
		const clone = [cli, "repo", "clone", source.cloneURL, cwd, "--", "--single-branch", "--branch", source.branch]
		const outcome = await ctx.executeTool("bash", { command: quote(clone), timeout: CLONE_TIMEOUT_SECONDS }, { signal })
		if (outcome.isError) {
			const output = outcome.result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
			throw new Error(`Could not prepare ${source.url}. ${output.trim().split("\n").at(-1) ?? ""}`)
		}
	}
	signal.throwIfAborted()
	if (requireTrust) await confirmCheckoutTrust(ctx, cwd, signal)
	return cwd
}
