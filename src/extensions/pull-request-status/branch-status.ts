/** The checked-out branch and its PR or MR, independent of recorded-work associations. */

import { object } from "../work-attribution/summary.js"
import { api, command, pages, repositoryIdentity, requestJSON } from "./provider-api.js"
import { LookupError, label, pullRequest } from "./provider-records.js"
import { PASS_BUDGET_MS, type WorkPullRequest } from "./pull-requests.js"

export interface BranchPullRequest {
	branch: string
	pullRequest?: WorkPullRequest
	/** Raw author-supplied body for review context; status display does not consume it. */
	description?: string
}

export interface BranchPullRequestLookupOptions {
	/** Look up this source branch instead of resolving its name from HEAD. */
	branch: string
	/** Callers identifying one review target reject ambiguous open matches. */
	requireSingleOpen?: boolean
}

export async function currentBranch(cwd: string, signal: AbortSignal, deadline: number): Promise<string | undefined> {
	return command(
		"git",
		["-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"],
		cwd,
		signal,
		Math.min(deadline, Date.now() + 2000),
	)
}

/** A branch status check has no work identity, ledger, summary, or attribution side effects. */
export async function lookupBranchPullRequest(
	cwd: string,
	signal: AbortSignal,
	options?: BranchPullRequestLookupOptions,
): Promise<BranchPullRequest | undefined> {
	const deadline = Date.now() + PASS_BUDGET_MS
	const branch = options?.branch ?? (await currentBranch(cwd, signal, deadline))
	if (!branch) return undefined
	const requireSingleOpen = options?.requireSingleOpen === true
	let selected: { pullRequest: WorkPullRequest; description?: string } | undefined
	let failure: unknown
	try {
		const remote = await repositoryIdentity(cwd, signal, deadline, new Map(), branch)
		// Default branches are shared, so a branch-name match cannot identify the current work.
		if (remote.defaultBranch && remote.defaultBranch !== branch) {
			const url = api(remote, remote.provider === "github" ? "pulls" : "merge_requests")
			url.search = new URLSearchParams(
				remote.provider === "github"
					? {
							state: "all",
							head: `${remote.name.split("/")[0]}:${branch}`,
							sort: "updated",
							direction: "desc",
							per_page: "30",
						}
					: {
							scope: "all",
							state: "all",
							source_branch: branch,
							// Forks often reuse branch names such as main; older GitLab ignores this filter, so results are checked below.
							source_project_id: String(remote.id),
							order_by: "updated_at",
							sort: "desc",
							per_page: "100",
						},
			).toString()
			const values =
				remote.provider === "gitlab"
					? await pages(remote, url, signal, deadline)
					: (await requestJSON(remote, url, signal, deadline)).value
			if (!Array.isArray(values)) throw new LookupError(`${label(remote)} returned invalid pull requests.`)
			const checkedAt = new Date().toISOString()
			let invalid: unknown
			const pulls = (
				remote.provider === "gitlab"
					? values.filter(
							(value) => object(value) && value.source_project_id === remote.id && value.source_branch === branch,
						)
					: values
			).flatMap((value) => {
				const head = object(value)
					? remote.provider === "gitlab"
						? value.source_branch
						: object(value.head)
							? value.head.ref
							: undefined
					: undefined
				if (head !== branch) throw new LookupError(`${label(remote)} returned a pull request for a different branch.`)
				try {
					const body = object(value) ? (remote.provider === "gitlab" ? value.description : value.body) : undefined
					return [
						{
							pullRequest: pullRequest(value, remote, checkedAt),
							...(typeof body === "string" ? { description: body } : body === null ? { description: "" } : {}),
						},
					]
				} catch (error) {
					// One malformed old record must not hide a valid PR; it fails the lookup only when nothing is shown.
					invalid ??= error
					return []
				}
			})
			const open = pulls.filter((item) => item.pullRequest.state === "open")
			selected = requireSingleOpen && open.length !== 1 ? undefined : open[0]
			if (!selected && pulls.length && !requireSingleOpen) {
				// A branch name can be reused after its PR closes, even from that PR's head after a fast-forward merge.
				// Show a closed or merged PR only if it closed after this local branch was created: the oldest reflog entry.
				const history = await command(
					"git",
					["-C", cwd, "reflog", "show", "--date=unix", "--format=%gd", `refs/heads/${branch}`, "--"],
					cwd,
					signal,
					Date.now() + 2000,
				)
				const created = Number(/@\{(\d+)\}$/.exec(history?.split("\n").at(-1) ?? "")?.[1]) * 1000
				selected = pulls.find(
					(item) => Date.parse(item.pullRequest.closedAt ?? item.pullRequest.mergedAt ?? "") >= created,
				)
			}
			if (!selected && invalid && !requireSingleOpen) throw invalid
		}
	} catch (error) {
		failure = error
	}
	// The checked-out branch can change while the status provider is responding.
	if (!requireSingleOpen && (await currentBranch(cwd, signal, Date.now() + 2000)) !== branch) return undefined
	if (failure) throw failure
	return {
		branch,
		pullRequest: selected?.pullRequest,
		...(selected?.description !== undefined ? { description: selected.description } : {}),
	}
}
