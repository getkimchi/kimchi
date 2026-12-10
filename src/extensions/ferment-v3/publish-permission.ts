import { resolve } from "node:path"
import { parseCommandSegments, type Segment } from "../permissions/taxonomy.js"
import { git } from "./git.js"
import { isFermentRunActive } from "./state.js"

const githubPrCreateValueFlags = new Set(["--title", "--body", "--base", "--head", "-H"])

/**
 * `/ferment` authorizes pushing the run's feature branch and opening its PR (spec D12). In auto mode the
 * permission gate accepts exactly these commands without asking the classifier:
 *
 *   [cd <dir> &&] git [-C <dir>] push [-u|--set-upstream] <remote> <branch|HEAD>
 *   [cd <dir> &&] gh pr create …   /   glab mr create …
 *
 * where the checkout is on a branch that is not the remote's default branch, and a pushed `<branch>` is that
 * branch. Every other shape (force, delete, another branch, expansions, redirects, more commands) is left to
 * the classifier.
 */
export async function isFermentRunPublish(
	sessionId: string,
	command: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<boolean> {
	if (!isFermentRunActive(sessionId) || /[\r\n]/.test(command)) return false
	const segments = parseCommandSegments(command)
	if (!segments.every(isStatic)) return false
	let directory = cwd
	let tokens: string[]
	if (segments.length === 1) {
		tokens = segments[0].tokens
	} else if (segments.length === 2 && isCdThenCommand(command, segments[0])) {
		directory = resolve(cwd, segments[0].tokens[1])
		tokens = segments[1].tokens
	} else {
		return false
	}
	try {
		const [program, ...args] = tokens
		if (program === "git") return await isFeatureBranchPush(args, directory, signal)
		if (program === "gh" && args[0] === "pr" && args[1] === "create") {
			const prArgs = args.slice(2)
			return (
				hasOnlyGithubPrCreateFlags(prArgs) &&
				(await isFeatureBranchPullRequest(prArgs, ["--head", "-H"], directory, signal))
			)
		}
		if (program === "glab" && args[0] === "mr" && args[1] === "create")
			return await isFeatureBranchPullRequest(args.slice(2), ["--source-branch", "-s"], directory, signal)
		return false
	} catch {
		return false
	}
}

function isStatic(segment: Segment): boolean {
	const { env, ops, expansion } = segment
	return env.length === 0 && ops.length === 0 && !expansion.param && !expansion.brace && expansion.globs.length === 0
}

/** `cd <dir> && <command>`, joined by exactly one `&&` and nothing else outside quotes. */
function isCdThenCommand(command: string, first: Segment): boolean {
	if (first.tokens[0] !== "cd" || first.tokens.length !== 2) return false
	const connectors = command.replace(/'[^']*'|"[^"]*"/g, "")
	return connectors.split("&&").length === 2 && !/[;|&]/.test(connectors.replace("&&", ""))
}

async function isFeatureBranchPush(args: string[], cwd: string, signal?: AbortSignal): Promise<boolean> {
	let directory = cwd
	let index = 0
	if (args[0] === "-C") {
		if (!args[1]) return false
		directory = resolve(cwd, args[1])
		index = 2
	}
	if (args[index] !== "push") return false
	const positional: string[] = []
	for (const arg of args.slice(index + 1)) {
		if (arg === "-u" || arg === "--set-upstream") continue
		if (arg.startsWith("-")) return false
		positional.push(arg)
	}
	if (positional.length !== 2) return false
	const [remote, ref] = positional
	const branch = await featureBranch(directory, remote, signal)
	return branch !== undefined && (ref === branch || ref === "HEAD")
}

function hasOnlyGithubPrCreateFlags(args: string[]): boolean {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]
		if (arg === "--draft" || arg === "--fill") continue
		const separator = arg.indexOf("=")
		const flag = separator === -1 ? arg : arg.slice(0, separator)
		if (!githubPrCreateValueFlags.has(flag)) return false
		if (separator === -1 && ++index === args.length) return false
	}
	return true
}

async function isFeatureBranchPullRequest(
	args: string[],
	headFlags: string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<boolean> {
	if (args.some((arg) => arg === "--web" || arg === "-w")) return false
	const branch = await featureBranch(cwd, "origin", signal)
	if (branch === undefined) return false
	for (const [index, arg] of args.entries()) {
		const separator = arg.indexOf("=")
		const flag = separator === -1 ? arg : arg.slice(0, separator)
		if (!headFlags.includes(flag)) continue
		const head = separator === -1 ? args[index + 1] : arg.slice(separator + 1)
		if (head?.split(":").pop() !== branch) return false
	}
	return true
}

/** The checkout's current branch, when it is a branch other than the remote's default branch. */
async function featureBranch(cwd: string, remote: string, signal?: AbortSignal): Promise<string | undefined> {
	const branch = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal)).trim()
	await git(cwd, ["remote", "get-url", remote], signal)
	const remoteHead = await git(cwd, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], signal)
		.then((ref) => ref.trim())
		.catch(() => "")
	const defaultBranch = remoteHead.startsWith(`${remote}/`) ? remoteHead.slice(remote.length + 1) : undefined
	if (!branch || branch === defaultBranch) return undefined
	// Without a known default branch, refuse the usual default names.
	if (defaultBranch === undefined && (branch === "main" || branch === "master")) return undefined
	return branch
}
