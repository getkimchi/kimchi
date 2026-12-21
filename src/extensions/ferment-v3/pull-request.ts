import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import type { PRWatcher } from "../pr-watch/watcher.js"
import { lookupBranchPullRequest } from "../pull-request-status/branch-status.js"
import { git } from "./git.js"
import type { FermentRun } from "./state.js"

export async function findRunPullRequest(
	run: FermentRun,
	cwd: string,
	signal: AbortSignal,
): Promise<{ url: string; cwd: string; provider: "github" | "gitlab" } | undefined> {
	try {
		const result = await lookupBranchPullRequest(cwd, signal)
		const pullRequest = result?.pullRequest
		if (pullRequest?.state !== "open" || !pullRequest.headSha || pullRequest.headSha === run.startHead) return undefined
		// PR Watch needs the checkout's root, not the subdirectory a publish may have run in.
		const [root, localHead] = (await git(cwd, ["rev-parse", "--show-toplevel", "HEAD"], signal)).trim().split("\n")
		if (localHead !== pullRequest.headSha) return undefined
		return {
			url: pullRequest.url,
			cwd: root,
			provider: pullRequest.provider ?? (pullRequest.url.includes("/merge_requests/") ? "gitlab" : "github"),
		}
	} catch (error) {
		console.debug("ferment-v3: run PR check failed", error)
		return undefined
	}
}

export async function watchFermentPR(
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
			{ autoFix: true, mode: "all", instructions: "", origin: "explicit" },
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
