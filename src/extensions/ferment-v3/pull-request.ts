import { execFile } from "node:child_process"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { lookupFailureReason, type WorkPullRequest } from "@getkimchi/kimchi-bridge/reconcile"
import type { PRWatcher } from "../pr-watch/watcher.js"
import { lookupBranchPullRequest } from "../pull-request-status/branch-status.js"
import { anchorDirectory } from "../pull-request-status/command-anchor.js"
import type { FermentRun } from "./state.js"

export interface FermentPullRequest {
	url: string
	cwd: string
	branch?: string
	pullRequest: WorkPullRequest
}

export function buildPrTurnInstruction(run: FermentRun, opts: { prWatchAvailable: boolean }): string {
	return [
		`The /ferment task is complete: ${run.objective}`,
		"Use the `open-pr` skill now: review your own diff once and fix obvious problems, then commit, push this feature branch and open a pull request ready for review (or, if this branch already has an open PR, push to it and add one comment summarizing this run). Never push the default branch, force-push or merge. Reply with the PR URL.",
		opts.prWatchAvailable
			? undefined
			: "Tell the user that PR Watch isn't available in this client, so CI and review fixes won't start automatically.",
	]
		.filter(Boolean)
		.join(" ")
}

/** A baseline PR predates this run; new work must move the observed head before it counts. */
export function isFermentRunPullRequest(run: FermentRun, pr: FermentPullRequest): boolean {
	return Boolean(pr.pullRequest.headSha && pr.pullRequest.headSha !== run.baseline.head)
}

export function readLocalHead(cwd: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile("git", ["rev-parse", "HEAD"], { cwd, timeout: 2000, encoding: "utf8" }, (_error, stdout) => {
			const head = stdout.trim()
			resolve(head || undefined)
		})
	})
}

/** Accept only a published PR whose API head is the current local tip and differs from the run baseline. */
export async function verifyFermentRunPullRequest(run: FermentRun, pr: FermentPullRequest): Promise<boolean> {
	if (!isFermentRunPullRequest(run, pr)) return false
	const localHead = await readLocalHead(pr.cwd)
	return localHead !== undefined && localHead === pr.pullRequest.headSha && localHead !== run.baseline.head
}

/** True when a remote-tracking ref points at the checkout's HEAD, i.e. the run's commits reached a remote. */
export function isHeadPushed(cwd: string): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["for-each-ref", "--format=%(refname)", "--points-at", "HEAD", "refs/remotes/"],
			{ cwd, timeout: 2000, encoding: "utf8" },
			(error, stdout) => resolve(!error && stdout.trim().length > 0),
		)
	})
}

function firstLine(text: string | undefined): string | undefined {
	const line = text
		?.split("\n")
		.map((item) => item.trim())
		.find(Boolean)
	if (!line) return undefined
	return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

/** Name why no PR was verified after the PR turn: unsupported remote, a failed lookup, no push, or no PR. */
export async function describePullRequestFailure(input: {
	cwd: string
	branch?: string
	lookupError?: unknown
	lastAssistantText?: string
}): Promise<string> {
	if (input.lookupError !== undefined) {
		const message = (
			input.lookupError instanceof Error ? input.lookupError.message : String(input.lookupError)
		).replace(/[.]+$/, "")
		if (lookupFailureReason(input.lookupError) === "unsupported") return `unsupported remote: ${message}`
		return `the PR lookup failed: ${message}`
	}
	const branch = input.branch ? `\`${input.branch}\`` : "the branch"
	if (!(await isHeadPushed(input.cwd))) return `pushing failed: no remote branch has the commits on ${branch}`
	const said = firstLine(input.lastAssistantText)
	return `${branch} is pushed, but no open PR with its commits was found after the agent's turn${
		said ? `. The agent's last message: "${said}"` : ""
	}`
}

export async function findFermentPullRequest(
	cwd: string,
	observed: string | undefined,
	signal: AbortSignal,
): Promise<FermentPullRequest | undefined> {
	const anchor = await anchorDirectory(cwd, observed, signal, Date.now() + 2000)
	const result = await lookupBranchPullRequest(anchor, signal)
	if (result?.pullRequest?.state !== "open") return undefined
	return { url: result.pullRequest.url, cwd: anchor, branch: result.branch, pullRequest: result.pullRequest }
}

export async function watchFermentPR(
	_run: FermentRun,
	pr: { url: string; cwd: string },
	deps: { watcher: Pick<PRWatcher, "add"> | undefined; ctx: ExtensionContext; signal: AbortSignal },
): Promise<{ ok: true } | { ok: false; reason: string }> {
	if (!deps.watcher) {
		return {
			ok: false,
			reason: "PR Watch isn't available in this client; CI and review fixes won't start automatically.",
		}
	}
	try {
		const state = await deps.watcher.add(
			[{ url: pr.url, cwd: pr.cwd }],
			{ autoFix: true, mode: "all", instructions: "" },
			deps.ctx,
			deps.signal,
		)
		const target = state.targets.find((item) => item.url === pr.url)
		if (target?.enabled === true && target.autoFix && target.mode === "all") return { ok: true }
		return {
			ok: false,
			reason: state.message ?? target?.message ?? "PR Watch did not enable auto-fix for CI and review repairs.",
		}
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) }
	}
}
