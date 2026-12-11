import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { lock } from "proper-lockfile"
import { readJson, readJsonCached, writeJson } from "../../config/json.js"

/** Who answers a session's questions while it works on another session's request; the words its menu shows. */
const QUESTION_CHOICES = { agent: "Agent decides", requester: "Session that asked", me: "Me" }
/**
 * Who answers a session's tool approvals while it works on another session's request, from the most careful choice
 * to the least: the asking session's agent decides alone only with the last one.
 */
const APPROVAL_CHOICES = { me: "Me", agent: "Asking agent, its user for risky calls", requester: "Asking agent alone" }
/** How long a question or approval sent to another session waits before this session's user is asked. */
const WAIT_CHOICES = { "1": "1 min", "2": "2 min", "5": "5 min", never: "Never" }

/** Each setting's choices, keyed by its field in the settings file, which is also its /session-messages word. */
export const REQUEST_CHOICES = { questions: QUESTION_CHOICES, approvals: APPROVAL_CHOICES, wait: WAIT_CHOICES }

export interface RequestSettings {
	questions: keyof typeof QUESTION_CHOICES
	approvals: keyof typeof APPROVAL_CHOICES
	wait: keyof typeof WAIT_CHOICES
}

/**
 * The 2-minute default is long enough for the requesting agent to answer or ask its user, and short enough that work
 * never stalls unseen.
 */
const DEFAULT_REQUEST_SETTINGS: RequestSettings = { questions: "agent", approvals: "me", wait: "2" }

/** A key of `choices`, or `fallback` for anything else, so a hand-edited file never breaks a session. */
function choiceOf<T extends string>(choices: Record<T, string>, value: unknown, fallback: T): T {
	return typeof value === "string" && Object.hasOwn(choices, value) ? (value as T) : fallback
}

export function readRequestSettings(path: string): RequestSettings {
	let saved: Record<string, unknown> = {}
	try {
		saved = readJsonCached(path)
	} catch {
		// Unreadable settings mean the defaults, like a missing file.
	}
	const defaults = DEFAULT_REQUEST_SETTINGS
	return {
		questions: choiceOf(QUESTION_CHOICES, saved.questions, defaults.questions),
		approvals: choiceOf(APPROVAL_CHOICES, saved.approvals, defaults.approvals),
		wait: choiceOf(WAIT_CHOICES, saved.wait, defaults.wait),
	}
}

/** The wait in milliseconds; undefined keeps waiting. */
export const waitMs = (wait: RequestSettings["wait"]) => (wait === "never" ? undefined : Number(wait) * 60_000)

export async function updateSettings(
	path: string,
	values: { disabled?: boolean; limit?: number | "off" } & Partial<RequestSettings>,
) {
	mkdirSync(dirname(path), { recursive: true })
	const release = await lock(path, { realpath: false, retries: { retries: 20, minTimeout: 10, maxTimeout: 100 } })
	try {
		const settings = readJson(path)
		// Sessions still running an older build read only `enabled`.
		if (values.disabled !== undefined) settings.enabled = !values.disabled
		writeJson(path, { ...settings, ...values })
	} finally {
		await release()
	}
}
