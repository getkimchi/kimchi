import { cleanSessionId } from "./record.js"
import { isCatalogId, isReason, isSite } from "./sites.js"
import { isOwnToolName } from "./tool-names.js"

export type ThinkingLevelFact = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

export interface SessionFacts {
	/** Catalogue id of the model in use, only for a model of our own provider. */
	model?: string
	thirdPartyProvider?: boolean
	thinkingLevel?: ThinkingLevelFact
	subagent?: boolean
	turnCount?: number
	toolCount?: number
	toolFailures?: number
	compactions?: number
	/** Share of the context window in use, 0 to 100, whole number. */
	contextPercent?: number
}

export const TRAIL_STEPS = {
	turn_started: {},
	run_settled: { aborted: "boolean" },
	tool: { name: "toolName", ok: "boolean", durationMs: "duration" },
	model_response: { status: "httpStatus" },
	model_changed: {},
	compaction: { reason: ["manual", "threshold", "overflow"], willRetry: "boolean" },
	compaction_failed: {},
	report: { scope: "site", errorCode: "reason" },
} as const

export type TrailStepKind = keyof typeof TRAIL_STEPS

export interface TrailStep {
	/** When the step happened, ISO time. */
	at: string
	kind: TrailStepKind
	values: Record<string, string | number | boolean>
}

type TrailValue = string | number | boolean
type StepValueRule = "boolean" | "duration" | "httpStatus" | "toolName" | "site" | "reason" | readonly string[]

interface SessionTrailState {
	session: SessionFacts
	trail: TrailStep[]
}

const TRAIL_LIMIT = 50
const SESSION_LIMIT = 200
const THINKING_LEVELS = new Set<ThinkingLevelFact>(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
const FACT_KEYS = [
	"model",
	"thirdPartyProvider",
	"thinkingLevel",
	"subagent",
	"turnCount",
	"toolCount",
	"toolFailures",
	"compactions",
	"contextPercent",
] as const

let sessions = new Map<string, SessionTrailState>()

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isThinkingLevel(value: unknown): value is ThinkingLevelFact {
	return typeof value === "string" && THINKING_LEVELS.has(value as ThinkingLevelFact)
}

function integerBetween(minimum: number, maximum: number): (value: unknown) => value is number {
	return (value): value is number =>
		typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum
}

function copyFact<K extends keyof SessionFacts>(
	target: SessionFacts,
	source: Record<string, unknown>,
	key: K,
	accepted: (value: unknown) => value is SessionFacts[K],
): void {
	try {
		const value = source[key]
		if (accepted(value)) target[key] = value
	} catch {
		// An unreadable field does not affect the other facts.
	}
}

export function cleanSessionFacts(value: unknown): SessionFacts | undefined {
	try {
		if (!isObject(value)) return undefined
		const facts: SessionFacts = {}
		copyFact(facts, value, "model", isCatalogId)
		copyFact(facts, value, "thirdPartyProvider", (input): input is boolean => typeof input === "boolean")
		copyFact(facts, value, "thinkingLevel", isThinkingLevel)
		copyFact(facts, value, "subagent", (input): input is boolean => typeof input === "boolean")
		copyFact(facts, value, "turnCount", integerBetween(0, 1_000_000))
		copyFact(facts, value, "toolCount", integerBetween(0, 1_000_000))
		copyFact(facts, value, "toolFailures", integerBetween(0, 1_000_000))
		copyFact(facts, value, "compactions", integerBetween(0, 1_000_000))
		copyFact(facts, value, "contextPercent", integerBetween(0, 100))
		return Object.keys(facts).length > 0 ? facts : undefined
	} catch {
		return undefined
	}
}

function isTrailStepKind(value: unknown): value is TrailStepKind {
	return typeof value === "string" && Object.hasOwn(TRAIL_STEPS, value)
}

function cleanStepValue(value: unknown, rule: StepValueRule): TrailValue | undefined {
	if (rule === "boolean") return typeof value === "boolean" ? value : undefined
	if (rule === "duration") return integerBetween(0, 86_400_000)(value) ? value : undefined
	if (rule === "httpStatus") return integerBetween(100, 599)(value) ? value : undefined
	if (rule === "toolName") {
		return isOwnToolName(value) || value === "mcp" || value === "third_party" || value === "other" ? value : undefined
	}
	if (rule === "site" || rule === "reason") return undefined
	return typeof value === "string" && (rule as readonly string[]).includes(value) ? value : undefined
}

function cleanStepValues(kind: TrailStepKind, input: unknown): Record<string, TrailValue> {
	if (!isObject(input)) return {}
	if (kind === "report") {
		const scope = input.scope
		const errorCode = input.errorCode
		return isSite(scope) && isReason(scope, errorCode) ? { scope, errorCode } : {}
	}
	const values: Record<string, TrailValue> = {}
	const specs = TRAIL_STEPS[kind] as Readonly<Record<string, StepValueRule>>
	for (const [key, rule] of Object.entries(specs)) {
		try {
			if (!Object.hasOwn(input, key)) continue
			const value = cleanStepValue(input[key], rule)
			if (value !== undefined) values[key] = value
		} catch {
			// A single unreadable value leaves only that value out.
		}
	}
	return values
}

function cleanStep(value: unknown): TrailStep | undefined {
	try {
		if (!isObject(value) || typeof value.at !== "string" || !isTrailStepKind(value.kind)) return undefined
		const at = new Date(value.at).toISOString()
		if (at !== value.at) return undefined
		return { at, kind: value.kind, values: cleanStepValues(value.kind, value.values) }
	} catch {
		return undefined
	}
}

export function cleanTrail(value: unknown): TrailStep[] | undefined {
	try {
		if (!Array.isArray(value)) return undefined
		return value
			.slice(-TRAIL_LIMIT)
			.map(cleanStep)
			.filter((step): step is TrailStep => step !== undefined)
	} catch {
		return undefined
	}
}

function touchSession(id: string, create: boolean): SessionTrailState | undefined {
	const existing = sessions.get(id)
	if (existing) {
		sessions.delete(id)
		sessions.set(id, existing)
		return existing
	}
	if (!create) return undefined
	if (sessions.size >= SESSION_LIMIT) {
		const oldest = sessions.keys().next().value
		if (typeof oldest === "string") sessions.delete(oldest)
	}
	const created: SessionTrailState = { session: {}, trail: [] }
	sessions.set(id, created)
	return created
}

/** Add a step to the session's trail. Only the last 50 steps of a session are kept. */
export function recordStep(
	sessionId: string | undefined,
	kind: TrailStepKind,
	values: Record<string, unknown> = {},
	at?: number,
): void {
	try {
		const id = cleanSessionId(sessionId)
		if (id === undefined || !isTrailStepKind(kind)) return
		if (at !== undefined && (typeof at !== "number" || !Number.isFinite(at))) return
		const timestamp = new Date(at ?? Date.now()).toISOString()
		const state = touchSession(id, true)
		if (!state) return
		state.trail.push({ at: timestamp, kind, values: cleanStepValues(kind, values) })
		if (state.trail.length > TRAIL_LIMIT) state.trail.splice(0, state.trail.length - TRAIL_LIMIT)
	} catch {
		// Session observation must never affect the run.
	}
}

/** Replace the given facts of the session; other facts stay. */
export function updateSessionFacts(sessionId: string | undefined, facts: Partial<SessionFacts>): void {
	try {
		const id = cleanSessionId(sessionId)
		if (id === undefined || !isObject(facts)) return
		const state = touchSession(id, true)
		if (!state) return
		const cleaned = cleanSessionFacts(facts)
		if (cleaned) Object.assign(state.session, cleaned)
		for (const key of FACT_KEYS) {
			if (Object.hasOwn(facts, key) && facts[key] === undefined) delete state.session[key]
		}
	} catch {
		// Session observation must never affect the run.
	}
}

/** Add one to a counter of the session. */
export function countSessionEvent(
	sessionId: string | undefined,
	counter: "turnCount" | "toolCount" | "toolFailures" | "compactions",
): void {
	try {
		const id = cleanSessionId(sessionId)
		if (id === undefined) return
		const state = touchSession(id, true)
		if (!state) return
		state.session[counter] = Math.min(1_000_000, (state.session[counter] ?? 0) + 1)
	} catch {
		// Session observation must never affect the run.
	}
}

/** What a report of this session carries: cleaned copies, never the live objects. */
export function sessionSnapshot(sessionId: string | undefined): { session?: SessionFacts; trail?: TrailStep[] } {
	try {
		const id = cleanSessionId(sessionId)
		if (id === undefined) return {}
		const state = touchSession(id, false)
		if (!state) return {}
		const session = cleanSessionFacts(state.session)
		const trail = cleanTrail(state.trail)
		return {
			...(session !== undefined ? { session } : {}),
			...(trail !== undefined ? { trail } : {}),
		}
	} catch {
		return {}
	}
}

/** Forget a session. */
export function endSessionTrail(sessionId: string): void {
	try {
		const id = cleanSessionId(sessionId)
		if (id !== undefined) sessions.delete(id)
	} catch {
		// Session shutdown must not fail because of observation state.
	}
}

export function resetSessionTrailForTests(): void {
	sessions = new Map()
}
