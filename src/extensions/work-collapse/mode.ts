import {
	type CollapseWorkMode,
	readCollapseWorkMode,
	resolveCollapseWorkProjectTrust,
} from "../work-collapse-settings.js"

// The render patches are process-wide, so this module assumes a single
// interactive session per process. `session_start` sets the cwd, which also
// drops both caches.

/** Session cwd captured at `session_start`; `process.cwd()` only before that. */
let sessionCwd: string | undefined

interface CollapseWorkModeCache {
	cwd: string
	projectTrusted: boolean
	mode: CollapseWorkMode
	timestamp: number
}

/** Resolved mode: keeps the render path free of per-component settings reads. */
let collapseWorkModeCache: CollapseWorkModeCache | undefined
let collapseWorkTrustCache: { cwd: string; trusted: boolean } | undefined

/**
 * Mirrors the settings module's own file TTL: after this window we re-resolve
 * (at worst one synchronous read per window, never per component per frame).
 */
export const COLLAPSE_WORK_MODE_TTL_MS = 5_000

export function currentCollapseWorkCwd(): string {
	return sessionCwd ?? process.cwd()
}

export function collapseWorkProjectTrustedFor(cwd: string): boolean {
	if (collapseWorkTrustCache?.cwd === cwd) return collapseWorkTrustCache.trusted
	const trusted = resolveCollapseWorkProjectTrust(cwd)
	collapseWorkTrustCache = { cwd, trusted }
	return trusted
}

/**
 * Effective collapse mode for the current session.
 *
 * Memoized per (cwd, project-trust). Every tool/assistant component asks for it
 * on every frame, but only the first caller in a TTL window, or the first
 * after a write or `session_start`, reads the settings files.
 */
export function getCollapseWorkMode(): CollapseWorkMode {
	const cwd = currentCollapseWorkCwd()
	const projectTrusted = collapseWorkProjectTrustedFor(cwd)
	const now = Date.now()
	const cached = collapseWorkModeCache
	if (
		cached &&
		cached.cwd === cwd &&
		cached.projectTrusted === projectTrusted &&
		now - cached.timestamp < COLLAPSE_WORK_MODE_TTL_MS
	) {
		return cached.mode
	}
	const mode = readCollapseWorkMode(cwd, { projectTrusted })
	collapseWorkModeCache = { cwd, projectTrusted, mode, timestamp: now }
	return mode
}

/** Drop the memoized mode. Call after a write. */
export function invalidateCollapseWorkModeCache(): void {
	collapseWorkModeCache = undefined
}

/** Set the session cwd and drop both caches. Called from `session_start` (and tests). */
export function setCollapseWorkSessionCwd(cwd: string | undefined): void {
	sessionCwd = cwd
	collapseWorkModeCache = undefined
	collapseWorkTrustCache = undefined
}
