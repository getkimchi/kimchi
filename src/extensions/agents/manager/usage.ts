// `cacheRead` was historically omitted from this shape because the original
// callers (agent-widget headline, prompt-summary) only treated cache-write as
// the "expensive" line. Once Agent results started flowing into prompt-summary
// via `buildDetails` in src/extensions/agents/index.ts, the omission silently
// reported 0 for delegated-agent cache reads — pi's SessionStats actually
// supplies the field (see node_modules/.../agent-session.d.ts). Tracking it
// here gives the prompt-summary subagent line correct cacheRead numbers.
export type LifetimeUsage = { input: number; output: number; cacheRead: number; cacheWrite: number }

export function getLifetimeTotal(u?: LifetimeUsage): number {
	return u ? u.input + u.output + u.cacheWrite : 0
}

export function getOutputTotal(u?: LifetimeUsage): number {
	return u ? u.output : 0
}

export function addUsage(into: LifetimeUsage, delta: LifetimeUsage): void {
	into.input += delta.input
	into.output += delta.output
	into.cacheRead += delta.cacheRead
	into.cacheWrite += delta.cacheWrite
}

export interface ModelIdentity {
	provider: string
	model: string
}

export interface ModelUsage extends ModelIdentity {
	usage: LifetimeUsage
}

/** Run-scoped per-model accounting from assistant deltas. Unlike a projected
 * transcript, these totals deliberately survive compaction. Final session-stats
 * reconciliation is attributed to the active model, or the last projected
 * assistant model only when no message_end supplied one. */
export class ModelUsageAccumulator {
	private readonly models = new Map<string, ModelUsage>()
	private active: ModelIdentity | undefined

	observe(identity: ModelIdentity, delta: LifetimeUsage): void {
		this.active = { provider: identity.provider, model: identity.model }
		this.add(identity, delta)
	}

	reconcile(delta: LifetimeUsage, fallback?: ModelIdentity): void {
		const identity = this.active ?? fallback
		if (identity) this.add(identity, delta)
	}

	snapshot(): ModelUsage[] {
		return [...this.models.entries()]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([, entry]) => ({
				provider: entry.provider,
				model: entry.model,
				usage: { ...entry.usage },
			}))
	}

	private add(identity: ModelIdentity, delta: LifetimeUsage): void {
		const key = JSON.stringify([identity.provider, identity.model])
		const current = this.models.get(key) ?? {
			provider: identity.provider,
			model: identity.model,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}
		addUsage(current.usage, delta)
		this.models.set(key, current)
	}
}

export type SessionStatsLike = {
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }
	contextUsage?: { percent: number | null }
}
export type SessionLike = { getSessionStats(): SessionStatsLike }

export function getSessionUsage(session: SessionLike | undefined): LifetimeUsage | undefined {
	if (!session) return undefined
	try {
		const t = session.getSessionStats().tokens
		return { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite }
	} catch {
		return undefined
	}
}

export function getSessionTokens(session: SessionLike | undefined): number {
	return getLifetimeTotal(getSessionUsage(session))
}

export function getSessionContextPercent(session: SessionLike | undefined): number | null {
	if (!session) return null
	try {
		return session.getSessionStats().contextUsage?.percent ?? null
	} catch {
		return null
	}
}
