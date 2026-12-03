import { resolve } from "node:path"
import { type FSWatcher, watch } from "chokidar"

import { isRunningUnderBun } from "../../env.js"
import { resolveSkillRoots } from "../../shared/skill-discovery/resolve-skill-roots.js"
import { createDebounce } from "../../utils/debounce.js"
import { REFRESH_DEBOUNCE_MS } from "./commands.js"

/** Minimal session surface the watcher needs (satisfied by SessionRecord). */
export interface SkillWatchSession {
	resourceOptions?: { additionalSkillPaths?: string[] }
	cwd: string
}

export interface SkillWatcher {
	/** Register a session and start watching its skill roots. */
	addSession(session: SkillWatchSession): void
	/** Deregister a session; roots shared with other cwds stay watched. */
	removeSession(session: SkillWatchSession): void
	/** Re-derive watched roots for every registered session (trust grant). */
	refresh(): void
	/** Close all watches (connection shutdown). */
	close(): void
}

/**
 * Skill roots to watch for one session: the central resolver answers which
 * dirs the session's skills actually come from (bundled, harness, agent,
 * config, project — trust-gated). No conventions are re-derived here.
 *
 * Known limit: a *brand-new* project skills dir in a project that had none
 * is filtered out by the resolver and only starts being watched once any
 * other change (or a session restart) re-runs this computation.
 */
function sessionSkillRoots(cwd: string, opts: { agentDir: string; extraPaths: readonly string[] }): string[] {
	return resolveSkillRoots({ cwd, agentDir: opts.agentDir, extraPaths: opts.extraPaths }).map((r) => r.dir)
}

/**
 * Process-scoped --additional-skill-paths roots for one session: explicit
 * user paths, so they resolve against the session cwd and skip the config
 * trust/existence filters the central resolver applies to config paths.
 */
function additionalSkillRoots(cwd: string, paths: readonly string[]): string[] {
	return paths.filter((p) => p !== "").map((p) => resolve(cwd, p))
}

/**
 * Watches skill roots on disk and requests a palette re-advertisement when
 * they change (skill upload/edit/delete). chokidar tolerates roots that do
 * not exist yet and reports cross-platform. Events are coalesced per burst
 * (debounced): the burst then re-derives roots once and kicks the refresher
 * (which debounces again before reloading). One pass refreshes every session
 * — each reloads its own loader, so project-local shadowing stays correct.
 *
 * Watched roots are re-derived on every change event, so roots that appear
 * later (a skills dir created, trust granted) converge without bookkeeping.
 * Roots themselves are never removed until close(): contiguous sessions over
 * a connection's lifetime tend to share roots, and unwatching+rewatching a
 * dir costs more than leaving it watched briefly.
 */
/** Skill roots the watcher should watch that come from outside the standard resolver scopes. */
export interface SkillWatchPathSources {
	/** Kimchi-config `skillPaths`, read per change event so config edits are picked up. */
	configSkillPaths: readonly string[]
	/** Process-scoped `--additional-skill-paths` roots, resolved per session cwd. */
	cliAdditionalSkillPaths: readonly string[]
}

export function createSkillWatcher(opts: {
	agentDir: string
	/** Non-resolver skill roots, read per change event. */
	getSkillPathSources?: () => SkillWatchPathSources
	requestRefresh: () => void
}): SkillWatcher {
	let watcher: FSWatcher | undefined
	let closed = false
	const watched = new Set<string>()
	const sessions = new Map<string, number>()
	const pathSources = (): SkillWatchPathSources =>
		opts.getSkillPathSources?.() ?? { configSkillPaths: [], cliAdditionalSkillPaths: [] }

	// Whole burst → one pass: sync root resolution (existsSync chains,
	// ancestor walks, config read) once per quiet window instead of per event.
	const onChange = createDebounce(() => {
		refreshRoots()
		opts.requestRefresh()
	}, REFRESH_DEBOUNCE_MS)

	const add = (roots: string[]): void => {
		const fresh = roots.filter((r) => !watched.has(r))
		if (fresh.length === 0) return
		for (const r of fresh) watched.add(r)
		ensure().add(fresh)
	}

	const refreshRoots = (): void => {
		const { configSkillPaths, cliAdditionalSkillPaths } = pathSources()
		for (const cwd of sessions.keys()) {
			add(sessionSkillRoots(cwd, { agentDir: opts.agentDir, extraPaths: configSkillPaths }))
			add(additionalSkillRoots(cwd, cliAdditionalSkillPaths))
		}
	}

	const ensure = (): FSWatcher => {
		if (!watcher) {
			// ignoreInitial: true — only real changes report events; entries
			// found by the initial scan fire no kicks, so session creation does
			// not induce a redundant sweep on top of the eager palette. Accepted
			// trade: a skills dir created *during* the initial scan window can
			// be swallowed as initial state; the next change self-heals.
			watcher = watch([], {
				ignoreInitial: true,
				// Bun's native directory notifications can miss skill changes.
				// Polling preserves upload/delete refreshes in the built binary;
				// Node sessions retain the native backend.
				usePolling: isRunningUnderBun,
				// <root>/<name>/SKILL.md is two levels below a watched root.
				depth: 2,
			})
			watcher.on("all", () => onChange.schedule())
			watcher.on("error", (err) => process.stderr.write(`acp skill watcher: ${String(err)}\n`))
		}
		return watcher
	}

	return {
		addSession(session: SkillWatchSession): void {
			// Post-close registrations are ignored (like the refresher's
			// post-cancel kicks): without this, ensure() would silently
			// recreate a watcher that is never closed.
			if (closed) return
			add(additionalSkillRoots(session.cwd, session.resourceOptions?.additionalSkillPaths ?? []))
			const refs = sessions.get(session.cwd) ?? 0
			sessions.set(session.cwd, refs + 1)
			if (refs === 0) {
				const { configSkillPaths, cliAdditionalSkillPaths } = pathSources()
				add(sessionSkillRoots(session.cwd, { agentDir: opts.agentDir, extraPaths: configSkillPaths }))
				add(additionalSkillRoots(session.cwd, cliAdditionalSkillPaths))
			}
		},
		/**
		 * Re-derive watched roots for every registered session. Called after
		 * a mid-session trust grant (LLM-3628): while a project was untrusted,
		 * its skill root was filtered out of the resolver output and never
		 * entered `watched` — and the on-change self-heal cannot fire, because
		 * the change event would have to come from a dir that is already
		 * watched. Without this, post-grant edits to project skills would
		 * never re-advertise palettes.
		 */
		refresh(): void {
			if (closed) return
			refreshRoots()
		},
		removeSession(session: SkillWatchSession): void {
			const refs = sessions.get(session.cwd) ?? 0
			if (refs <= 1) sessions.delete(session.cwd)
			else sessions.set(session.cwd, refs - 1)
		},
		close(): void {
			closed = true
			onChange.cancel()
			void watcher?.close()
			watcher = undefined
			watched.clear()
			sessions.clear()
		},
	}
}
