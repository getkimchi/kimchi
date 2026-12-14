import { realpath, stat } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { parseCommandSegments, type Segment } from "../permissions/taxonomy.js"
import { git } from "./git.js"
import { currentFermentRun, type FermentRun } from "./state.js"

/**
 * The flags a run's own PR/MR may carry. Anything else (repository overrides, other file-reading flags, the web
 * flow) goes to the classifier.
 */
interface PullRequestFlags {
	/** Flags taking a value, as `--flag value` or `--flag=value`. */
	value: ReadonlySet<string>
	/** Flags taking no value. */
	boolean: ReadonlySet<string>
	/** Value flags naming the source branch, which must be exactly the run's feature branch. */
	head: readonly string[]
	/** Value flags reading a local file, which must resolve (symlinks included) under the checkout's `.kimchi/docs/`. */
	file: readonly string[]
}

/** Where a run published first: its later publishes must be the same checkout and branch. */
interface PublishTarget {
	checkout: string
	branch: string
}

// Keyed by the run object, so a stopped, replaced or ended run (dropped from the session's active runs) takes its
// binding with it, and each session's run keeps its own.
const publishTargets = new WeakMap<FermentRun, PublishTarget>()

const githubPrCreateFlags: PullRequestFlags = {
	value: new Set(["--title", "--body", "--body-file", "-F", "--base", "--head", "-H", "--label", "-l"]),
	boolean: new Set(["--draft", "--fill"]),
	head: ["--head", "-H"],
	file: ["--body-file", "-F"],
}

// glab's `-H/--head` selects a head *repository*, so it is not allowed; `-s/--source-branch` names the branch.
const gitlabMrCreateFlags: PullRequestFlags = {
	value: new Set([
		"--title",
		"-t",
		"--description",
		"-d",
		"--description-file",
		"--target-branch",
		"-b",
		"--source-branch",
		"-s",
		"--label",
		"-l",
	]),
	boolean: new Set(["--draft", "--fill", "-f", "--yes", "-y"]),
	head: ["--source-branch", "-s"],
	file: ["--description-file"],
}

/**
 * `/ferment` authorizes pushing the run's feature branch and opening its PR (spec D12). In auto mode the
 * permission gate accepts exactly these commands without asking the classifier:
 *
 *   [cd <dir> &&] git [-C <dir>] push [-u|--set-upstream] <remote> <branch|HEAD>
 *   [cd <dir> &&] gh pr create …   /   glab mr create …
 *
 * where the checkout is on a branch that is not the remote's default branch (read from `refs/remotes/<remote>/HEAD`;
 * when that is unset every publish goes to the classifier), and a pushed `<branch>` is that branch. A PR/MR may carry only these flags (`-F`/`--body-file` and `--description-file` only for a file under
 * the checkout's `.kimchi/docs/`; a named source branch must be that branch, with no `owner:` prefix):
 *
 *   gh pr create:   --title --body --body-file/-F --base --head/-H --label/-l --draft --fill
 *   glab mr create: --title/-t --description/-d --description-file --target-branch/-b --source-branch/-s
 *                   --label/-l --draft --fill/-f --yes/-y
 *
 * The run's first accepted publish binds it to that checkout and branch; a later publish from another checkout or
 * branch goes to the classifier. A fresh clone works because nothing is bound before the first publish.
 *
 * Every other shape (force, delete, another branch, other flags, expansions, redirects, more commands) is left
 * to the classifier.
 */
export async function isFermentRunPublish(
	sessionId: string,
	command: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<boolean> {
	const run = currentFermentRun(sessionId)
	if (!run || /[\r\n]/.test(command)) return false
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
		const target = await publishTarget(tokens, directory, signal)
		if (!target) return false
		const bound = publishTargets.get(run)
		if (!bound) {
			publishTargets.set(run, target)
			return true
		}
		return bound.checkout === target.checkout && bound.branch === target.branch
	} catch {
		return false
	}
}

async function publishTarget(tokens: string[], cwd: string, signal?: AbortSignal): Promise<PublishTarget | undefined> {
	const [program, ...args] = tokens
	if (program === "git") return await featureBranchPush(args, cwd, signal)
	if (program === "gh" && args[0] === "pr" && args[1] === "create")
		return await featureBranchPullRequest(args.slice(2), githubPrCreateFlags, cwd, signal)
	if (program === "glab" && args[0] === "mr" && args[1] === "create")
		return await featureBranchPullRequest(args.slice(2), gitlabMrCreateFlags, cwd, signal)
	return undefined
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

async function featureBranchPush(
	args: string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<PublishTarget | undefined> {
	let directory = cwd
	let index = 0
	if (args[0] === "-C") {
		if (!args[1]) return undefined
		directory = resolve(cwd, args[1])
		index = 2
	}
	if (args[index] !== "push") return undefined
	const positional: string[] = []
	for (const arg of args.slice(index + 1)) {
		if (arg === "-u" || arg === "--set-upstream") continue
		if (arg.startsWith("-")) return undefined
		positional.push(arg)
	}
	if (positional.length !== 2) return undefined
	const [remote, ref] = positional
	const target = await featureBranch(directory, remote, signal)
	return target && (ref === target.branch || ref === "HEAD") ? target : undefined
}

/** The PR/MR arguments as `[flag, value]` pairs, or `undefined` when one is not in the table or lacks its value. */
function parseFlags(args: string[], flags: PullRequestFlags): [string, string | undefined][] | undefined {
	const parsed: [string, string | undefined][] = []
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]
		if (flags.boolean.has(arg)) {
			parsed.push([arg, undefined])
			continue
		}
		const separator = arg.indexOf("=")
		const flag = separator === -1 ? arg : arg.slice(0, separator)
		if (!flags.value.has(flag)) return undefined
		if (separator !== -1) parsed.push([flag, arg.slice(separator + 1)])
		else if (++index < args.length) parsed.push([flag, args[index]])
		else return undefined
	}
	return parsed
}

async function featureBranchPullRequest(
	args: string[],
	flags: PullRequestFlags,
	cwd: string,
	signal?: AbortSignal,
): Promise<PublishTarget | undefined> {
	const parsed = parseFlags(args, flags)
	if (parsed === undefined) return undefined
	const target = await featureBranch(cwd, "origin", signal)
	if (target === undefined) return undefined
	for (const [flag, value] of parsed) {
		if (flags.head.includes(flag) && value !== target.branch) return undefined
		if (flags.file.includes(flag) && !(await isRunDocsFile(target.checkout, cwd, value))) return undefined
	}
	return target
}

/**
 * A regular file whose real path lies under the checkout's own `.kimchi/docs/`; a `.kimchi` or `docs` that is a
 * symlink is refused, since it could point anywhere on the machine. Stdin (`-`) and `~` are refused: the shell
 * expands `~`, which the parsed token does not show.
 */
async function isRunDocsFile(checkout: string, cwd: string, path: string | undefined): Promise<boolean> {
	if (!path || path === "-" || path.includes("~")) return false
	const docs = join(checkout, ".kimchi", "docs")
	if ((await realpath(docs)) !== docs) return false
	const file = await realpath(resolve(cwd, path))
	return file.startsWith(docs + sep) && (await stat(file)).isFile()
}

/**
 * The checkout (its real top-level path) and current branch, when that branch is not the remote's default branch.
 */
async function featureBranch(cwd: string, remote: string, signal?: AbortSignal): Promise<PublishTarget | undefined> {
	const checkout = await realpath((await git(cwd, ["rev-parse", "--show-toplevel"], signal)).trim())
	const branch = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal)).trim()
	await git(cwd, ["remote", "get-url", remote], signal)
	const remoteHead = await git(cwd, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], signal)
		.then((ref) => ref.trim())
		.catch(() => "")
	// Without a known default branch (no `refs/remotes/<remote>/HEAD`), any branch could be it: refuse.
	if (!remoteHead.startsWith(`${remote}/`)) return undefined
	const defaultBranch = remoteHead.slice(remote.length + 1)
	if (!branch || branch === defaultBranch) return undefined
	return { checkout, branch }
}
