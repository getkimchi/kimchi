import { createHash, randomUUID } from "node:crypto"
import {
	chmodSync,
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	realpathSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import type { ReviewWorktree } from "./types.js"

const pendingTransports = new Map<string, string>()
const pendingTransportInputs = new Map<string, string>()

function contained(parent: string, candidate: string): boolean {
	const remainder = relative(parent, candidate)
	return remainder === "" || (!remainder.startsWith("..") && !isAbsolute(remainder))
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`
}

function assertEnvironmentEntry(name: string, value: string): void {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.includes("\0") || value.includes("\0")) {
		throw new Error(`Environment entry ${JSON.stringify(name)} cannot be transported safely through its private file.`)
	}
}

/** A coordinator transport must never be sourced from any reviewer-writable
 * directory. bwrap's ro root and macOS' write deny then make it immutable to
 * later commands in the same sandbox; unshare-net keeps its explicit weaker boundary. */
function coordinatorTransportRoot(worktree: ReviewWorktree): string {
	if (!worktree.transportDir) {
		throw new Error(`Reviewer worktree ${worktree.id} has no coordinator-owned environment transport directory.`)
	}
	const root = worktree.transportDir
	mkdirSync(root, { recursive: true, mode: 0o700 })
	const canonical = realpathSync(root)
	const privatePaths = [
		worktree.path,
		worktree.scratchDir,
		worktree.buildDir,
		worktree.cacheDir,
		worktree.homeDir,
		...(worktree.gitAdminDir ? [worktree.gitAdminDir] : []),
		...(worktree.readOnlyCachePaths ?? []),
	]
	for (const privatePath of privatePaths) {
		const canonicalPrivate = realpathSync(privatePath)
		if (canonical === canonicalPrivate || contained(canonicalPrivate, canonical)) {
			throw new Error(`Coordinator environment transport ${canonical} would be writable inside the review boundary.`)
		}
	}
	return canonical
}

function writeEnvironmentFile(worktree: ReviewWorktree, environment: NodeJS.ProcessEnv): string {
	const transportRoot = coordinatorTransportRoot(worktree)
	const path = join(transportRoot, `.review-env-${randomUUID()}.sh`)
	const temporary = `${path}.${randomUUID()}.tmp`
	let descriptor: number | undefined
	try {
		descriptor = openSync(temporary, "wx", 0o600)
		for (const [name, value] of Object.entries(environment).sort(([left], [right]) => left.localeCompare(right))) {
			if (value === undefined) continue
			assertEnvironmentEntry(name, value)
			writeSync(descriptor, `${name}=${shellQuote(value)}\n`, undefined, "utf8")
		}
		fsyncSync(descriptor)
		closeSync(descriptor)
		descriptor = undefined
		chmodSync(temporary, 0o600)
		renameSync(temporary, path)
		return path
	} catch (error) {
		if (descriptor !== undefined) closeSync(descriptor)
		rmSync(temporary, { force: true })
		throw error
	}
}

/** Reuse only preflight/spawn transport for one tool-call identity. Unidentified
 * invocations get independent ownership instead of an unrefcounted shared file. */
export function wrapReviewCommandEnvironment(
	worktree: ReviewWorktree,
	command: string,
	environment: NodeJS.ProcessEnv | undefined,
	executionId?: string,
): string {
	if (!environment) return command
	const inputKey = createHash("sha256")
		.update(executionId ?? randomUUID())
		.update(command)
		.update(JSON.stringify(environment))
		.digest("hex")
	const existing = pendingTransportInputs.get(inputKey)
	if (existing) return existing
	const result = wrapCommandWithEnvironmentFile(worktree, command, environment)
	pendingTransportInputs.set(inputKey, result)
	return result
}

function wrapCommandWithEnvironmentFile(
	worktree: ReviewWorktree,
	command: string,
	environment: NodeJS.ProcessEnv,
): string {
	const path = writeEnvironmentFile(worktree, environment)
	const quoted = shellQuote(path)
	const wrapped = `set -a; . ${quoted} || exit $?; ${command}; review_status=$?; exit $review_status`
	pendingTransports.set(wrapped, path)
	return wrapped
}

function pendingTransportKey(command: string): string | undefined {
	if (pendingTransports.has(command)) return command
	for (const [wrapped, path] of pendingTransports) {
		if (command.includes(path)) return wrapped
	}
	return undefined
}

export function cleanupReviewCommandEnvironment(command: string): void {
	const key = pendingTransportKey(command)
	if (!key) return
	const path = pendingTransports.get(key)
	if (!path) return
	for (const [inputKey, wrapped] of pendingTransportInputs) {
		if (wrapped === key) pendingTransportInputs.delete(inputKey)
	}
	pendingTransports.delete(key)
	rmSync(path, { force: true })
	removeTransportRootIfEmpty(path)
}

function removeTransportRootIfEmpty(path: string): void {
	const directory = dirname(path)
	for (const pending of pendingTransports.values()) {
		if (dirname(pending) === directory) return
	}
	rmSync(directory, { recursive: true, force: true })
}

export const REVIEW_COMMAND_ENVIRONMENT_TESTING = {
	pendingTransports,
	pendingTransportInputs,
	shellQuote,
	writeEnvironmentFile,
}
