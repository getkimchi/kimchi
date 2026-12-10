import { rm } from "node:fs/promises"
import { resolve } from "node:path"
import { checkReviewDirectory } from "../review-submit/directory-safety.js"
import { resolveReviewDirectories, reviewOwnedDirectories } from "../review-submit/paths.js"
import { localAnchors, selectAnchors } from "./anchors.js"
import {
	clearLocalChangeContext,
	discoverBranchReview,
	emptyChangeContext,
	writeLocalPullRequestContext,
} from "./change-context.js"
import { writeReviewContextFile } from "./context-files.js"
import { reviewDiffLimitations, writeReviewDiff } from "./diff.js"
import {
	errorMessage,
	gitBytes,
	gitResultError,
	gitText,
	OBJECT_ID,
	optionalCommit,
	repositoryRoot,
	resolveCommit,
	withReviewTargetFetchAuthorization,
} from "./git.js"
import { assertNoConversionDrivers } from "./preflight.js"
import { prepareProviderReview } from "./provider.js"
import { writeLocalProviderHistory } from "./provider-history.js"
import { sanitizeReviewDisplayText } from "./provider-url.js"
import { resolveBranchTargetRevision, resolveTargetRevision } from "./refs.js"
import { deleteSnapshotRef, freezeWorkingTree, inspectWorkingTree, removeStaleSnapshots } from "./snapshot.js"
import type {
	BranchReviewRequest,
	CleanupReviewSnapshotOptions,
	CleanupStaleReviewSnapshotsOptions,
	ExplicitReviewRequest,
	ResolvedReviewScope,
	ResolvedReviewTarget,
	ResolveReviewTargetOptions,
	ReviewBaseSuggestion,
	ReviewInvocationOptions,
	ReviewTargetChoice,
	ReviewTargetChoices,
} from "./types.js"
import { REVIEW_TARGET_SYNTAX, ReviewTargetError } from "./types.js"

async function remotes(root: string, signal?: AbortSignal): Promise<string[]> {
	return (await gitText(root, ["remote"], { signal })).split("\n").filter(Boolean).sort()
}

function remoteFromRef(ref: string | undefined, configured: string[]): string | undefined {
	if (!ref) return undefined
	const candidates = configured
		.map((remote) => ({ remote, prefixes: [`refs/remotes/${remote}/`, `${remote}/`] }))
		.flatMap(({ remote, prefixes }) => prefixes.map((prefix) => ({ remote, prefix })))
		.sort((left, right) => right.prefix.length - left.prefix.length)
	return candidates.find(({ prefix }) => ref.startsWith(prefix))?.remote
}

async function selectedRemote(
	root: string,
	options: ReviewInvocationOptions,
	refs: (string | undefined)[] = [],
): Promise<{ name?: string; configured: string[] }> {
	const configured = await remotes(root, options.signal)
	if (options.remote !== undefined) {
		if (!configured.includes(options.remote)) {
			throw new ReviewTargetError("unknown_remote", `Remote "${options.remote}" is not configured in this checkout.`)
		}
		return { name: options.remote, configured }
	}
	for (const ref of refs) {
		const remote = remoteFromRef(ref, configured)
		if (remote) return { name: remote, configured }
	}
	return {
		name: configured.includes("origin") ? "origin" : configured.length === 1 ? configured[0] : undefined,
		configured,
	}
}

async function fetchRemote(root: string, remote: string | undefined, signal?: AbortSignal): Promise<void> {
	if (!remote) {
		throw new ReviewTargetError(
			"remote_required",
			"--fetch needs an unambiguous configured remote. Select a remote or include one in the ref name.",
		)
	}
	await gitText(root, ["fetch", "--no-tags", "--no-recurse-submodules", remote], { signal, lazyFetch: true })
}

async function symbolicRef(root: string, ref: string, signal?: AbortSignal): Promise<string | undefined> {
	const result = await gitBytes(root, ["symbolic-ref", "--quiet", ref], { signal, allowFailure: true })
	if (result.exitCode !== 0) {
		if (result.failure && typeof result.failure.code !== "number") throw gitResultError(["symbolic-ref", ref], result)
		return undefined
	}
	return result.stdout.toString("utf8").trim() || undefined
}

async function isUnbornHead(root: string, signal?: AbortSignal): Promise<boolean> {
	const symbolicArgs = ["symbolic-ref", "--quiet", "HEAD"] as const
	const symbolic = await gitBytes(root, symbolicArgs, { signal, allowFailure: true })
	if (symbolic.exitCode !== 0) {
		if (symbolic.exitCode === 1 && symbolic.failure?.code === 1 && !symbolic.stderr) return false
		throw gitResultError(symbolicArgs, symbolic)
	}
	const ref = symbolic.stdout.toString("utf8").trim()
	if (!/^refs\/heads\/.+/.test(ref)) return false

	const showRefArgs = ["show-ref", "--verify", "--quiet", ref] as const
	const target = await gitBytes(root, showRefArgs, { signal, allowFailure: true })
	if (target.exitCode === 0) return false
	if (target.exitCode === 1 && target.failure?.code === 1 && !target.stderr) return true
	throw gitResultError(showRefArgs, target)
}

async function pullRequestBase(
	root: string,
	branch: string | undefined,
	configuredRemotes: string[],
	selected: string | undefined,
	signal?: AbortSignal,
): Promise<ReviewBaseSuggestion | undefined> {
	if (!branch) return undefined
	const orderedRemotes = selected ? [selected] : configuredRemotes
	const candidates = branch.startsWith("refs/")
		? [branch]
		: [...orderedRemotes.map((remote) => `refs/remotes/${remote}/${branch}`), `refs/heads/${branch}`, branch]
	for (const ref of [...new Set(candidates)]) {
		if (await optionalCommit(root, ref, signal)) {
			return { ref, resolvedRef: ref, source: "pull-request-target", remote: selected }
		}
	}
	return undefined
}

async function remoteDefaultBase(
	root: string,
	remote: string | undefined,
	configuredRemotes: string[],
	signal?: AbortSignal,
): Promise<ReviewBaseSuggestion | undefined> {
	const candidates = remote ? [remote] : configuredRemotes
	const suggestions: ReviewBaseSuggestion[] = []
	for (const name of candidates) {
		const ref = `refs/remotes/${name}/HEAD`
		const resolvedRef = await symbolicRef(root, ref, signal)
		if (!resolvedRef || !(await optionalCommit(root, ref, signal))) continue
		suggestions.push({ ref, resolvedRef, source: "remote-default", remote: name })
	}
	return suggestions.length === 1 ? suggestions[0] : undefined
}

async function providerOrRemoteDefaultBase(
	root: string,
	options: ReviewInvocationOptions,
	remote: string | undefined,
	configuredRemotes: string[],
): Promise<ReviewBaseSuggestion | undefined> {
	return (
		(await pullRequestBase(root, options.pullRequestTargetBranch, configuredRemotes, remote, options.signal)) ??
		(await remoteDefaultBase(root, remote, configuredRemotes, options.signal))
	)
}

async function fallbackBases(
	root: string,
	remote: string | undefined,
	signal?: AbortSignal,
): Promise<ReviewBaseSuggestion[]> {
	const candidates: Array<{ suggestion: ReviewBaseSuggestion; sha: string }> = []
	const add = async (suggestion: ReviewBaseSuggestion) => {
		const sha = await optionalCommit(root, suggestion.ref, signal)
		if (sha && !candidates.some((candidate) => candidate.sha === sha)) candidates.push({ suggestion, sha })
	}
	if (remote) {
		for (const branch of ["main", "master"]) {
			await add({ ref: `refs/remotes/${remote}/${branch}`, source: "remote-default", remote })
		}
	}
	for (const branch of ["main", "master"]) {
		await add({ ref: `refs/heads/${branch}`, source: "remote-default", remote })
	}
	return candidates.map((candidate) => candidate.suggestion)
}

async function suggestBase(
	root: string,
	options: ReviewInvocationOptions,
	remote: string | undefined,
	configuredRemotes: string[],
): Promise<ReviewBaseSuggestion | undefined> {
	const primary = await providerOrRemoteDefaultBase(root, options, remote, configuredRemotes)
	if (primary) return primary
	const fallbacks = await fallbackBases(root, remote, options.signal)
	return fallbacks.length === 1 ? fallbacks[0] : undefined
}

async function currentBranchForBase(
	root: string,
	baseSuggestion: ReviewBaseSuggestion | undefined,
	signal?: AbortSignal,
): Promise<ReviewTargetChoice["currentBranch"]> {
	if (!baseSuggestion) return undefined
	const ref = await symbolicRef(root, "HEAD", signal)
	if (!ref?.startsWith("refs/heads/")) return undefined
	const head = await optionalCommit(root, "HEAD", signal)
	if (!head) return undefined
	try {
		await mergeBase(root, baseSuggestion.ref, head, signal)
	} catch (error) {
		if (error instanceof ReviewTargetError && error.code === "no_merge_base") return undefined
		throw error
	}
	const ahead = await gitText(root, ["rev-list", "--count", "--max-count=1", `${baseSuggestion.ref}..${head}`], {
		signal,
	})
	return { ref, hasCommitsAheadOfBase: ahead === "1" }
}

function workingTreeExclusions(options: ReviewInvocationOptions, contextDir?: string): readonly string[] {
	if (options.excludedDirectories !== undefined) return options.excludedDirectories
	return reviewOwnedDirectories(resolveReviewDirectories(options.root, { contextDir }))
}

/** Return picker data only; selecting and rendering a choice belongs to the surface adapter. */
export async function getReviewTargetChoices(
	request: { kind: "bare"; fetch: boolean },
	options: ReviewInvocationOptions,
): Promise<ReviewTargetChoices> {
	return withReviewTargetFetchAuthorization(request.fetch, async () => {
		const root = await repositoryRoot(options.root, options.signal)
		const excludedDirectories = workingTreeExclusions(options)
		let unavailableReason: string | undefined
		try {
			await assertNoConversionDrivers(root, options.signal, excludedDirectories)
		} catch (error) {
			if (!(error instanceof ReviewTargetError) || error.code !== "unsupported_content_filter") throw error
			unavailableReason = error.message
		}
		const remote = await selectedRemote(root, options)
		if (request.fetch) await fetchRemote(root, remote.name, options.signal)
		const [inspection, baseSuggestion] = await Promise.all([
			unavailableReason === undefined
				? inspectWorkingTree(root, options.signal, excludedDirectories)
				: Promise.resolve(undefined),
			suggestBase(root, options, remote.name, remote.configured),
		])
		const currentBranch = await currentBranchForBase(root, baseSuggestion, options.signal)
		unavailableReason ??=
			inspection?.hasUnmergedPaths === true
				? "Working-tree targets do not support unmerged paths. Resolve the conflicts or choose Branch to review committed changes."
				: inspection?.hasUnsupportedSubmoduleChanges === true
					? "Working-tree targets do not support added, removed, or changed submodule revisions. Choose Branch to review committed changes, or restore the submodule revision before selecting Working tree."
					: undefined
		const available = unavailableReason === undefined
		const dirty = inspection ? inspection.status !== "clean" : false
		return {
			choices: [
				{
					kind: "working-tree",
					available,
					preselected: available && dirty,
					...(unavailableReason === undefined ? {} : { unavailableReason }),
				},
				{
					kind: "branch",
					available: true,
					preselected: !available || !dirty,
					baseSuggestion,
					requiresExplicitBase: baseSuggestion === undefined,
					...(currentBranch ? { currentBranch } : {}),
				},
			],
			syntax: REVIEW_TARGET_SYNTAX,
			workingTreeStatus: inspection?.status ?? "possible-edits",
			flaggedPaths: inspection?.flaggedPaths ?? [],
			flaggedPathCount: inspection?.flaggedPathCount ?? 0,
		}
	})
}

async function mergeBase(root: string, baseSha: string, tipSha: string, signal?: AbortSignal): Promise<string> {
	const args = ["merge-base", baseSha, tipSha] as const
	const result = await gitBytes(root, args, { signal, allowFailure: true })
	const sha = result.stdout.toString("utf8").trim()
	if (result.exitCode !== 0 && (result.exitCode !== 1 || result.failure?.code !== 1)) {
		throw gitResultError(args, result)
	}
	if (result.exitCode !== 0 || !OBJECT_ID.test(sha)) {
		throw new ReviewTargetError(
			"no_merge_base",
			`The selected base and branch have no usable merge base${result.stderr.trim() ? `: ${result.stderr.trim()}` : "."}`,
		)
	}
	return sha
}

async function writeAnchorMap(contextDir: string, contents: unknown): Promise<string> {
	return writeReviewContextFile(contextDir, "commentable-lines.json", `${JSON.stringify(contents, null, 2)}\n`)
}

const REMOTE_BASE_FETCH_TIMEOUT_MS = 60_000

async function refreshRemoteBase(
	root: string,
	ref: string | undefined,
	baseSha: string,
	fallbackRemote: string | undefined,
	configuredRemotes: string[],
	options: ResolveReviewTargetOptions,
): Promise<void> {
	if (!ref?.startsWith("refs/remotes/")) return
	const remote = remoteFromRef(ref, configuredRemotes) ?? fallbackRemote
	if (!remote) return
	let branch = ref.slice(`refs/remotes/${remote}/`.length)
	if (branch === "HEAD")
		branch = (await symbolicRef(root, ref, options.signal))?.slice(`refs/remotes/${remote}/`.length) ?? branch
	if (!branch || branch === "HEAD") return
	const targetRef = `refs/remotes/${remote}/${branch}`
	const timeout = AbortSignal.timeout(REMOTE_BASE_FETCH_TIMEOUT_MS)
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
	try {
		await gitText(
			root,
			["fetch", "--no-tags", "--no-recurse-submodules", remote, `+refs/heads/${branch}:${targetRef}`],
			{
				signal,
				lazyFetch: true,
			},
		)
	} catch (error) {
		if (options.signal?.aborted) throw error
		const commitDate = await gitText(root, ["show", "-s", "--format=%cI", baseSha], {
			signal: options.signal,
		}).catch(() => "an unknown date")
		options.onWarning?.(
			`Could not refresh base ${targetRef}; using the local ref from ${commitDate}, which may be stale.`,
		)
	}
}

async function comparison(
	root: string,
	request: BranchReviewRequest,
	options: ResolveReviewTargetOptions,
): Promise<{
	baseRef: string
	baseDisplayRef?: string
	baseSha: string
	tipSha: string
	tipRef: string
	configuredRemotes: string[]
	source: ResolvedReviewScope["baseSource"]
}> {
	const remote = await selectedRemote(root, options, [request.branch, request.base])
	if (request.fetch && !options.remoteAlreadyFetched) await fetchRemote(root, remote.name, options.signal)
	const tip = await resolveBranchTargetRevision(root, request.branch, {
		remote: remote.name,
		configuredRemotes: remote.configured,
		prefer: request.prefer,
		interactions: options.interactions,
		autoFetch: !request.fetch,
		signal: options.signal,
	})
	const tipSha = tip.commitSha
	if (request.includeWorkingTree) {
		const checkoutHead = await resolveCommit(root, "HEAD", options.signal)
		if (checkoutHead !== tipSha) {
			throw new ReviewTargetError(
				"head_mismatch",
				`--include-working-tree requires ${request.branch} (${tipSha}) to equal the checkout HEAD (${checkoutHead}).`,
			)
		}
	}
	let baseRef = request.base
	let baseSuggestion: ReviewBaseSuggestion | undefined
	if (baseRef === undefined) {
		baseSuggestion = await providerOrRemoteDefaultBase(root, options, remote.name, remote.configured)
		if (!baseSuggestion) {
			const candidates = await fallbackBases(root, remote.name, options.signal)
			let selected: string | undefined
			if (options.interactions?.chooseBase) {
				selected = await options.interactions.chooseBase({ branch: request.branch, candidates })
				if (!selected) {
					throw new ReviewTargetError("selection_cancelled", "Review base selection was cancelled.")
				}
			} else if (candidates.length === 1) {
				selected = candidates[0].ref
				options.onBaseSelected?.(candidates[0])
			} else {
				throw new ReviewTargetError(
					"base_required",
					candidates.length
						? `More than one default base is available: ${candidates.map((candidate) => candidate.ref).join(", ")}. Choose one with --base <ref>.`
						: "No remote HEAD, remote main/master, or local main/master base is available. Supply --base <ref> explicitly.",
				)
			}
			baseSuggestion = candidates.find((candidate) => candidate.ref === selected)
			baseRef = selected
		} else {
			baseRef = baseSuggestion.ref
		}
	}
	if (!baseRef) throw new ReviewTargetError("base_required", "Supply --base <ref> explicitly.")
	const baseRevision = await resolveTargetRevision(root, baseRef, "base", options.signal)
	const baseDisplayRef =
		baseSuggestion?.resolvedRef ??
		(baseRevision.ref.startsWith("refs/remotes/") && baseRevision.ref.endsWith("/HEAD")
			? await symbolicRef(root, baseRevision.ref, options.signal)
			: undefined)
	if (!options.providerBaseRefreshed) {
		await refreshRemoteBase(
			root,
			baseDisplayRef ?? baseRevision.ref,
			baseRevision.commitSha,
			remote.name,
			remote.configured,
			options,
		)
	}
	const refreshedBaseRevision = await resolveTargetRevision(root, baseRevision.ref, "base", options.signal)
	return {
		baseRef: refreshedBaseRevision.ref,
		baseDisplayRef,
		baseSha: await mergeBase(root, refreshedBaseRevision.commitSha, tipSha, options.signal),
		tipSha,
		tipRef: tip.ref,
		configuredRemotes: remote.configured,
		source: request.base !== undefined ? "explicit" : (baseSuggestion?.source ?? "explicit"),
	}
}

/** Resolve an explicit target to immutable object IDs and materialize its applicable anchor map. */
export async function resolveReviewTarget(
	request: ExplicitReviewRequest,
	options: ResolveReviewTargetOptions,
): Promise<ResolvedReviewTarget> {
	if (request.kind === "pull-request") {
		const prepared = await prepareProviderReview(request, options)
		try {
			await options.beforeProviderResolution?.(prepared)
			const target = await withReviewTargetFetchAuthorization(
				true,
				() =>
					resolveReviewTarget(
						{
							kind: "branch",
							branch: prepared.headRef,
							base: prepared.explicitBaseRef ?? request.base,
							includeWorkingTree: false,
							fetch: request.fetch,
							panel: request.panel,
						},
						{
							...options,
							root: prepared.root,
							remote: prepared.remote,
							pullRequestTargetBranch: prepared.baseRefName,
							providerBaseRefreshed: request.base === undefined,
						},
					),
				prepared.gitOptions,
			)
			target.repositoryRelation = prepared.repositoryRelation
			target.scope.refs.branch = sanitizeReviewDisplayText(prepared.headRefName)
			target.scope.refs.head = target.scope.refs.branch
			target.scope.pullRequest = {
				provider: request.provider,
				url: prepared.metadata.url,
				number: request.number,
				title: sanitizeReviewDisplayText(prepared.metadata.title),
				reportedHeadSha: prepared.metadata.headRefOid,
				headMoved: prepared.headSha !== prepared.metadata.headRefOid,
			}
			const changeContext = emptyChangeContext("local")
			try {
				const truncated = await writeLocalPullRequestContext(target.scope.contextDir, prepared.metadata)
				changeContext.sources = ["provider"]
				changeContext.pullRequestUrl = prepared.metadata.url
				changeContext.files.pr = "written"
				if (truncated) changeContext.note = "Provider PR/MR context was truncated."
			} catch (error) {
				await target.cleanup().catch(() => {})
				throw error
			}
			target.scope.changeContext = changeContext
			try {
				await writeLocalProviderHistory(target.scope, request, options.signal)
			} catch (error) {
				await target.cleanup().catch(() => {})
				throw error
			}
			if (target.scope.pullRequest.headMoved) {
				options.onWarning?.(
					`The ${request.provider === "github" ? "PR" : "MR"} moved while it was fetched; reviewing ${prepared.headSha.slice(0, 7)} instead of reported head ${prepared.metadata.headRefOid.slice(0, 7)}.`,
				)
			}
			const cleanupTarget = target.cleanup
			let cleanupPromise: Promise<void> | undefined
			target.cleanup = () => {
				cleanupPromise ??= (async () => {
					try {
						await cleanupTarget()
					} finally {
						await prepared.cleanup()
					}
				})()
				return cleanupPromise
			}
			return target
		} catch (error) {
			await prepared.cleanup().catch(() => {})
			throw error
		}
	}
	return withReviewTargetFetchAuthorization(request.fetch, async () => {
		const root = await repositoryRoot(options.root, options.signal)
		const excludedDirectories = workingTreeExclusions(options, options.contextDir)
		let baseRef = "HEAD"
		let baseDisplayRef: string | undefined
		let baseSha: string
		let tipSha: string
		let baseSource: ResolvedReviewScope["baseSource"] = "head"
		let branchDiscovery: { ref: string; remotes: readonly string[]; tipSha: string } | undefined
		if (request.kind === "branch") {
			const selected = await comparison(root, request, options)
			baseRef = selected.baseRef
			baseDisplayRef = selected.baseDisplayRef
			baseSha = selected.baseSha
			tipSha = selected.tipSha
			baseSource = selected.source
			branchDiscovery = { ref: selected.tipRef, remotes: selected.configuredRemotes, tipSha }
		} else {
			const remote = await selectedRemote(root, options)
			if (request.fetch && !options.remoteAlreadyFetched) await fetchRemote(root, remote.name, options.signal)
			await options.beforeHeadResolution?.()
			try {
				tipSha = await resolveCommit(root, "HEAD", options.signal)
			} catch (error) {
				if (!(error instanceof ReviewTargetError) || error.code !== "unknown_revision") throw error
				// Only a symbolic refs/heads/... HEAD whose target is verifiably absent
				// is unborn; detached HEADs and confirmation failures are not no-commit states.
				if (!(await isUnbornHead(root, options.signal))) throw error
				throw new ReviewTargetError(
					"no_commits",
					"No commits yet. Make a first commit before running a working-tree review.",
				)
			}
			baseSha = tipSha
		}

		const snapshot =
			request.kind === "working-tree" || request.includeWorkingTree
				? await freezeWorkingTree(root, tipSha, {
						signal: options.signal,
						excludedDirectories,
						beforeSnapshotCommit: options.beforeSnapshotCommit,
					})
				: { tipSha, headSha: tipSha, dirty: false, ref: undefined, cleanup: async () => {} }
		try {
			const projectDir = resolve(options.root)
			const directories = resolveReviewDirectories(projectDir, { contextDir: options.contextDir })
			const checked = await checkReviewDirectory(directories.contextDir, {
				projectDir,
				isDefault: directories.contextDirIsDefault === true,
				create: true,
			})
			if (checked.kind !== "ready") {
				throw new ReviewTargetError(
					"unsafe_context_dir",
					`Review context directory ${directories.contextDir} is ${checked.kind}${checked.kind === "unsafe" ? `: ${checked.reason}` : "."}`,
				)
			}
			await clearLocalChangeContext(checked.path)
			const [local, diff] = await Promise.all([
				localAnchors(root, baseSha, snapshot.headSha, options.signal),
				writeReviewDiff(root, checked.path, baseSha, snapshot.headSha, options.signal),
			])
			const selection = selectAnchors(local.map, options.providerAnchorMap, snapshot.dirty, baseSha, snapshot.headSha)
			const commentableLinesPath = await writeAnchorMap(checked.path, selection.map)
			const cleanup = async () => {
				if (snapshot.dirty) {
					try {
						await rm(diff.path, { force: true })
					} finally {
						await snapshot.cleanup()
					}
				} else {
					await snapshot.cleanup()
				}
			}
			const scope: ResolvedReviewScope = {
				kind: request.kind,
				refs: {
					...(request.kind === "branch" ? { branch: request.branch, base: request.base } : {}),
					resolvedBase: baseRef,
					head: request.kind === "branch" ? request.branch : "working-tree",
				},
				includeWorkingTree: request.kind === "working-tree" || request.includeWorkingTree,
				baseSource,
				pinned: {
					baseSha,
					headSha: snapshot.headSha,
					tipSha,
					...(snapshot.ref ? { snapshotRef: snapshot.ref } : {}),
				},
				headKind: snapshot.ref ? "working-tree-snapshot" : "commit",
				dirty: snapshot.dirty,
				files: local.files,
				anchorSource: selection.source,
				checkoutPath: root,
				contextDir: checked.path,
				commentableLinesPath,
				diff,
				limitations: [...selection.limitations, ...reviewDiffLimitations(diff)],
			}
			const changeContext = emptyChangeContext("local")
			scope.changeContext = changeContext
			if (branchDiscovery) {
				const discovered = await discoverBranchReview(
					root,
					branchDiscovery.ref,
					branchDiscovery.remotes,
					branchDiscovery.tipSha,
					options.signal,
				)
				if (discovered.match) {
					const truncated = await writeLocalPullRequestContext(checked.path, discovered.match.metadata)
					changeContext.sources = ["branch-provider"]
					changeContext.pullRequestUrl = discovered.match.request.url
					changeContext.files.pr = "written"
					if (truncated) changeContext.note = "Provider PR/MR context was truncated."
					await writeLocalProviderHistory(scope, discovered.match.request, options.signal)
				} else {
					changeContext.sources = ["none"]
					changeContext.note = discovered.note
				}
			} else changeContext.sources = ["none"]
			return { scope, ...(baseDisplayRef ? { baseDisplayRef } : {}), cleanup }
		} catch (error) {
			await snapshot.cleanup().catch(() => {})
			if (error instanceof ReviewTargetError) throw error
			throw new ReviewTargetError("target_resolution", `Could not resolve the review target: ${errorMessage(error)}`)
		}
	})
}

/** Recovery entry point for callers that persisted the scope instead of retaining its cleanup closure. */
export async function cleanupReviewSnapshot(options: CleanupReviewSnapshotOptions): Promise<void> {
	const root = await repositoryRoot(options.root, options.signal)
	await deleteSnapshotRef(root, options.ref, options.expectedHeadSha, { signal: options.signal })
}

/** Reclaim private refs left when a resolver was interrupted before returning its scope. */
export async function cleanupStaleReviewSnapshots(options: CleanupStaleReviewSnapshotsOptions) {
	const root = await repositoryRoot(options.root, options.signal)
	return removeStaleSnapshots(root, options.olderThanMs, options.signal)
}
