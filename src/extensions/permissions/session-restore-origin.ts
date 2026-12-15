import { realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent"

type SessionManagerRef = ExtensionContext["sessionManager"]

export type SessionRestoreOrigin = "kimchi-owned" | "foreign"

export function isExplicitSessionPathArgument(value: unknown): value is string {
	return typeof value === "string" && (value.includes("/") || value.includes("\\") || value.endsWith(".jsonl"))
}

export function getLaunchSessionRestoreOrigin(options: Record<string, unknown>): SessionRestoreOrigin {
	return isExplicitSessionPathArgument(options.session) || isExplicitSessionPathArgument(options.fork)
		? "foreign"
		: "kimchi-owned"
}

// Keyed by manager, so a replacement session never inherits the classification
// and a reload, which keeps its manager, does.
const foreignSessions = new WeakSet<SessionManagerRef>()
const cleanedCopies = new WeakSet<SessionManagerRef>()

export function markForeignSession(sessionManager: SessionManagerRef): void {
	foreignSessions.add(sessionManager)
}

export function isForeignSession(sessionManager: SessionManagerRef): boolean {
	return foreignSessions.has(sessionManager)
}

/** A copy whose saved yolo entries were removed is Kimchi-owned, whatever its source was. */
export function markCleanedCopy(sessionManager: SessionManagerRef): void {
	cleanedCopies.add(sessionManager)
}

export function isCleanedCopy(sessionManager: SessionManagerRef): boolean {
	return cleanedCopies.has(sessionManager)
}

// Session folders the user configured outside the default store.
const configuredSessionDirs = new Set<string>()
let launchFinished = false

/** Record a session folder that the user configured with a flag, the environment or settings. */
export function addConfiguredSessionDir(sessionDir: string): void {
	configuredSessionDirs.add(resolve(sessionDir))
}

/**
 * Record that the launch session has started. Its folder is the configured one,
 * unless upstream took it from the foreign file that was opened.
 */
export function finishSessionLaunch(sessionManager: SessionManagerRef): void {
	launchFinished = true
	const file = sessionManager.getSessionFile()
	if (!file) return
	const sessionDir = resolve(sessionManager.getSessionDir())
	if (isForeignSession(sessionManager) && sessionDir === dirname(resolve(file))) return
	addConfiguredSessionDir(sessionDir)
}

export function isSessionLaunchFinished(): boolean {
	return launchFinished
}

function realPath(path: string): string | undefined {
	try {
		return realpathSync(path)
	} catch {
		return undefined
	}
}

function isWithin(parent: string, child: string): boolean {
	const path = relative(parent, child)
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

/** True for files in Kimchi's session store or in a session folder the user configured. */
export function isManagedSessionFile(file: string): boolean {
	const dir = dirname(resolve(file))
	const store = resolve(getAgentDir(), "sessions")
	// The plain check keeps project folders that the user linked into the store.
	if (isWithin(store, dir) || configuredSessionDirs.has(dir)) return true
	const realDir = realPath(dir)
	if (!realDir) return false
	const realStore = realPath(store)
	if (realStore && isWithin(realStore, realDir)) return true
	return [...configuredSessionDirs].some((configured) => realPath(configured) === realDir)
}

export function resetSessionRestoreOriginForTests(): void {
	configuredSessionDirs.clear()
	launchFinished = false
}

let sessionImportActive = false

/** True while `/import` opens a stored file in place, including its `session_start`. */
export function isSessionImportActive(): boolean {
	return sessionImportActive
}

export async function runAsSessionImport<T>(run: () => Promise<T>): Promise<T> {
	sessionImportActive = true
	try {
		return await run()
	} finally {
		sessionImportActive = false
	}
}
