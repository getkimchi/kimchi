// Session-scoped view of background work that a user may stop: managed bash
// processes and background subagents. Feature extensions register providers;
// the TUI asks "what still runs?" and "stop these items" through this module.
//
// A stop through this module is a user stop. The work ends and its card shows
// a final state. The model learns about it on its next turn, but the stop
// itself must not start a new model turn. Providers own that rule.
//
// Providers return raw labels. They are often model-written, so this module
// cleans them in one place before they can reach the terminal.
//
// This module must stay free of imports from src/extensions/** so that shared
// code never depends on a feature.

import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui"
import { safePanelText } from "../components/input-panel.js"

export interface BackgroundProcessItem {
	kind: "process"
	id: string
	label: string
}
export interface BackgroundAgentItem {
	kind: "agent"
	id: string
	label: string
}
export type BackgroundWorkItem = BackgroundProcessItem | BackgroundAgentItem

export type BackgroundWorkKind = BackgroundWorkItem["kind"]

export type BackgroundWorkItemOf<K extends BackgroundWorkKind> = Extract<BackgroundWorkItem, { kind: K }>

/** Every kind, in display order. A kind missing here breaks the type test in
 *  background-work.test.ts, so a new kind cannot be forgotten. */
export const BACKGROUND_WORK_KINDS = ["process", "agent"] as const satisfies readonly BackgroundWorkKind[]

export type KindCounts = Record<BackgroundWorkKind, number>

function emptyCounts(): KindCounts {
	return { process: 0, agent: 0 }
}

export interface BackgroundWorkStopReport {
	/** Ids that ended because of this stop. */
	stopped: string[]
	/** Ids whose stop was accepted but that had not ended when the provider gave up waiting. */
	stillStopping: string[]
}

export interface BackgroundWorkProvider<T extends BackgroundWorkItem = BackgroundWorkItem> {
	/** Work that is still running and that a user stop would end. */
	list(): T[]
	/** Stop the work with these ids as a user stop: no model wake-up. Ids that
	 *  no longer run are skipped, and work not named is never touched. Resolves
	 *  with what happened to each id. */
	stop(ids: readonly string[]): Promise<BackgroundWorkStopReport>
}

const LABEL_MAX_WIDTH = 80

const providersBySession = new Map<string, Map<BackgroundWorkKind, BackgroundWorkProvider>>()

/** Register PROVIDER for SESSIONID under KIND, replacing an earlier one. Stop
 *  requests are routed by item kind, so the provider may list only items of
 *  KIND. The returned function removes only this provider, so a stale
 *  unregister from a replaced session cannot remove its successor. */
export function registerBackgroundWorkProvider<K extends BackgroundWorkKind>(
	sessionId: string,
	kind: K,
	provider: BackgroundWorkProvider<BackgroundWorkItemOf<NoInfer<K>>>,
): () => void {
	let providers = providersBySession.get(sessionId)
	if (!providers) {
		providers = new Map()
		providersBySession.set(sessionId, providers)
	}
	providers.set(kind, provider)
	return () => {
		const current = providersBySession.get(sessionId)
		if (current?.get(kind) !== provider) return
		current.delete(kind)
		if (current.size === 0) providersBySession.delete(sessionId)
	}
}

function orderedProviders(sessionId: string): Array<[BackgroundWorkKind, BackgroundWorkProvider]> {
	const providers = providersBySession.get(sessionId)
	if (!providers) return []
	const ordered: Array<[BackgroundWorkKind, BackgroundWorkProvider]> = []
	for (const kind of BACKGROUND_WORK_KINDS) {
		const provider = providers.get(kind)
		if (provider) ordered.push([kind, provider])
	}
	return ordered
}

/** Shown for work whose label is empty once cleaned, so its dialog row is not blank. */
export const UNNAMED_LABEL = "(unnamed)"

/** Running background work of SESSIONID, in BACKGROUND_WORK_KINDS order, with
 *  labels cleaned through backgroundWorkLabel. */
export function listBackgroundWork(sessionId: string): BackgroundWorkItem[] {
	return orderedProviders(sessionId).flatMap(([kind, provider]) => {
		try {
			return provider.list().map((item) => ({
				...item,
				label: backgroundWorkLabel(item.label) || UNNAMED_LABEL,
			}))
		} catch (err) {
			console.error(`background-work: ${kind} provider failed to list:`, err)
			return []
		}
	})
}

export interface StopBackgroundWorkResult {
	/** Ended because of this stop. */
	stopped: KindCounts
	/** Requested, and still running after the stop. */
	failed: KindCounts
	/** Stop accepted, but the work had not ended when the provider gave up waiting. */
	stillStopping: KindCounts
	/** Could not tell whether the work ended. */
	unconfirmed: KindCounts
}

/** Stop ITEMS of SESSIONID as a user stop. Only these items are stopped: work
 *  that started after ITEMS was listed may be a foreground call of a new turn.
 *  A failing provider does not keep the others from stopping. Each requested
 *  id ends in one of four outcomes:
 *  - stopped: the report says so, or the stop failed but the work no longer runs.
 *  - stillStopping: the report says the stop was accepted but not finished.
 *  - failed: the work is still listed after the stop.
 *  - unconfirmed: the stop was not reported and we cannot list to check.
 *  An id that the stop skipped and that is no longer listed ended on its own,
 *  so it is not counted. Only requested ids are counted: ids a provider
 *  reports but that were not requested are ignored. */
export async function stopBackgroundWork(
	sessionId: string,
	items: readonly BackgroundWorkItem[],
): Promise<StopBackgroundWorkResult> {
	const providers = orderedProviders(sessionId).flatMap(([kind, provider]) => {
		const ids = [...new Set(items.filter((item) => item.kind === kind).map((item) => item.id))]
		return ids.length > 0 ? [{ kind, provider, ids }] : []
	})
	// The extra then() turns a synchronous throw into a rejection, so it is settled too.
	const results = await Promise.allSettled(
		providers.map(({ provider, ids }) => Promise.resolve().then(() => provider.stop(ids))),
	)
	const total: StopBackgroundWorkResult = {
		stopped: emptyCounts(),
		failed: emptyCounts(),
		stillStopping: emptyCounts(),
		unconfirmed: emptyCounts(),
	}
	providers.forEach(({ kind, provider, ids }, index) => {
		const result = results[index]
		if (result.status === "rejected") {
			console.error(`background-work: ${kind} provider failed to stop:`, result.reason)
		}
		const reportedStopped = new Set(result.status === "fulfilled" ? result.value.stopped : [])
		const reportedStillStopping = new Set(result.status === "fulfilled" ? result.value.stillStopping : [])
		// List again: whatever is still listed without a report could not be stopped.
		let running: Set<string> | undefined
		try {
			running = new Set(provider.list().map((item) => item.id))
		} catch (err) {
			console.error(`background-work: ${kind} provider failed to list:`, err)
		}
		for (const id of ids) {
			if (reportedStopped.has(id)) total.stopped[kind]++
			else if (reportedStillStopping.has(id)) total.stillStopping[kind]++
			else if (!running) total.unconfirmed[kind]++
			else if (running.has(id)) total.failed[kind]++
			else if (result.status === "rejected") total.stopped[kind]++
		}
	})
	return total
}

/** Cut TEXT to at most MAXWIDTH terminal columns, ending with "…" when cut.
 *  Cuts fall between graphemes, so emoji and wide characters stay whole.
 *  Not truncateToWidth: it adds reset codes, and labels must stay plain text. */
export function fitToWidth(text: string, maxWidth: number): string {
	if (visibleWidth(text) <= maxWidth) return text
	if (maxWidth < 1) return ""
	return `${sliceByColumn(text, 0, maxWidth - 1, true)}…`
}

/** One-line label for a dialog row: first non-empty line, capped in width.
 *  TEXT is model-written, so it is cleaned before it reaches the terminal. */
export function backgroundWorkLabel(text: string): string {
	const line =
		safePanelText(text)
			.split("\n")
			.map((part) => part.trim())
			.find((part) => part.length > 0) ?? ""
	return fitToWidth(line, LABEL_MAX_WIDTH)
}
