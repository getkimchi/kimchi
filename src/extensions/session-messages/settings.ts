import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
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

/** An A2A agent sessions can message; its token is read from the environment variable `tokenEnv` names. */
export interface A2aPeerSetting {
	name: string
	url: string
	tokenEnv?: string
}

/**
 * The `a2aPeers` the user listed, leaving out entries that are not a name with an http or https address, so a
 * hand-edited file never breaks a session. Only these addresses are ever contacted.
 */
export function readA2aPeers(path: string): A2aPeerSetting[] {
	let saved: unknown
	try {
		saved = readJsonCached(path).a2aPeers
	} catch {
		return []
	}
	if (!Array.isArray(saved)) return []
	const peers: A2aPeerSetting[] = []
	for (const entry of saved) {
		if (typeof entry !== "object" || entry === null) continue
		const { name, url, tokenEnv } = entry as Record<string, unknown>
		if (typeof name !== "string" || name.trim() === "" || typeof url !== "string") continue
		if (tokenEnv !== undefined && (typeof tokenEnv !== "string" || tokenEnv === "")) continue
		if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) continue
		// The name is the peer's address and keeps its one open task, so a second entry of that name would mix two
		// peers' tasks and tokens; the first one stands.
		if (peers.some((peer) => peer.name === name.trim())) continue
		peers.push({ name: name.trim(), url, ...(tokenEnv ? { tokenEnv } : {}) })
	}
	return peers
}

/** The wait in milliseconds; undefined keeps waiting. */
export const waitMs = (wait: RequestSettings["wait"]) => (wait === "never" ? undefined : Number(wait) * 60_000)

export async function updateSettings(
	path: string,
	values: { enabled?: boolean; limit?: number | "off" } & Partial<RequestSettings>,
	onlyIfUndecided = false,
) {
	mkdirSync(dirname(path), { recursive: true })
	const release = await lock(path, { realpath: false, retries: { retries: 20, minTimeout: 10, maxTimeout: 100 } })
	try {
		const settings = readJson(path)
		if (onlyIfUndecided && typeof settings.enabled === "boolean") return settings.enabled
		writeJson(path, { ...settings, ...values })
		return values.enabled
	} finally {
		await release()
	}
}

/** Serialize first-use questions across processes without holding the settings write lock during a dialog. */
export async function choosePreference(path: string, confirm: () => Promise<boolean>) {
	mkdirSync(dirname(path), { recursive: true })
	for (;;) {
		const { enabled } = readJson(path)
		if (typeof enabled === "boolean") return { enabled, asked: false }
		let release: () => Promise<void>
		try {
			release = await lock(`${path}.question`, { realpath: false, retries: 0 })
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error
			await delay(100)
			continue
		}
		try {
			const current = readJson(path).enabled
			if (typeof current === "boolean") return { enabled: current, asked: false }
			const choice = await updateSettings(path, { enabled: await confirm() }, true)
			return { enabled: choice === true, asked: true }
		} finally {
			await release()
		}
	}
}
