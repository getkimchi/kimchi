import { randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ReportOffer } from "../../reporting/report-offers.js"
import {
	MAX_NOTE_CHARS,
	type NotePreparation,
	type OfferKind,
	preparedNoteText,
	prepareNote,
} from "../../reporting/user-report.js"

const MAX_DRAFTS = 10
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const MAX_FILE_BYTES = 64 * 1024
const KINDS = new Set<OfferKind>(["tool_failures", "model_failure", "bad_rating", "crash"])

export interface ReportDraft {
	v: 1
	id: string
	at: string
	sessionId: string
	kind: OfferKind
	previousSessionId?: string
	message: string
}

export type PreparedReportDraft = Omit<ReportDraft, "v" | "id" | "at">

export function reportDraftText(offer: ReportOffer): string {
	switch (offer.kind) {
		case "tool_failures":
			return `The ${offer.tool} tool failed ${offer.count} times in a row.`
		case "model_failure": {
			const status = offer.httpStatusCode === undefined ? "" : `, HTTP ${offer.httpStatusCode}`
			return `A model call failed and Kimchi gave up (${offer.reason}${status}).`
		}
		case "bad_rating":
			return offer.reason ? `I rated an answer as bad: ${offer.reason}` : "I rated an answer as bad."
		case "crash":
			return `Kimchi crashed in the previous session${offer.errorType ? ` (${offer.errorType})` : ""}.`
	}
}

/** A draft never exists unless the exact saved message passed secret checks. */
export async function prepareReportDraft(
	offer: ReportOffer,
	currentSessionId: string,
	prepare: (text: string) => Promise<NotePreparation> = prepareNote,
): Promise<PreparedReportDraft | undefined> {
	try {
		const message = preparedNoteText(await prepare(reportDraftText(offer)))
		return {
			sessionId: offer.kind === "crash" ? currentSessionId : offer.sessionId,
			kind: offer.kind,
			...(offer.kind === "crash" && offer.previousSessionId !== undefined
				? { previousSessionId: offer.previousSessionId }
				: {}),
			message,
		}
	} catch {
		return undefined
	}
}

function remove(path: string): void {
	try {
		rmSync(path, { force: true })
	} catch {
		// Draft maintenance is best-effort and never blocks reporting.
	}
}

function parseDraft(path: string, now: number): ReportDraft | undefined {
	try {
		if (statSync(path).size > MAX_FILE_BYTES) {
			remove(path)
			return undefined
		}
		const value = JSON.parse(readFileSync(path, "utf8")) as Partial<ReportDraft>
		const timestamp = typeof value.at === "string" ? Date.parse(value.at) : Number.NaN
		if (
			value.v !== 1 ||
			typeof value.id !== "string" ||
			!Number.isFinite(timestamp) ||
			now - timestamp > MAX_AGE_MS ||
			typeof value.sessionId !== "string" ||
			typeof value.kind !== "string" ||
			!KINDS.has(value.kind as OfferKind) ||
			typeof value.message !== "string" ||
			value.message.length === 0 ||
			value.message.length > MAX_NOTE_CHARS ||
			(value.previousSessionId !== undefined && typeof value.previousSessionId !== "string")
		) {
			remove(path)
			return undefined
		}
		return {
			v: 1,
			id: value.id,
			at: value.at as string,
			sessionId: value.sessionId,
			kind: value.kind as OfferKind,
			...(value.previousSessionId !== undefined ? { previousSessionId: value.previousSessionId } : {}),
			message: value.message,
		}
	} catch {
		remove(path)
		return undefined
	}
}

export function listReportDrafts(dir: string, now = Date.now()): ReportDraft[] {
	try {
		const drafts: ReportDraft[] = []
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue
			const draft = parseDraft(join(dir, name), now)
			if (draft) drafts.push(draft)
		}
		drafts.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))
		while (drafts.length > MAX_DRAFTS) {
			const oldest = drafts.shift()
			if (oldest) removeDraftById(dir, oldest.id)
		}
		return drafts.reverse()
	} catch {
		return []
	}
}

function removeDraftById(dir: string, id: string): void {
	try {
		for (const name of readdirSync(dir)) {
			if (name.endsWith(`-${id}.json`)) remove(join(dir, name))
		}
	} catch {
		// The folder may have disappeared with its session's temporary home.
	}
}

export function findReportDraft(dir: string, sessionId: string): ReportDraft | undefined {
	return listReportDrafts(dir).find((draft) => draft.sessionId === sessionId)
}

export function deleteReportDraft(dir: string, id: string): void {
	try {
		removeDraftById(dir, id)
	} catch {
		// Dismissal still clears the card if storage is unavailable.
	}
}

export function writeReportDraft(dir: string, prepared: PreparedReportDraft): ReportDraft | undefined {
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 })
		const draft: ReportDraft = { v: 1, id: randomUUID(), at: new Date().toISOString(), ...prepared }
		const path = join(dir, `${draft.at.replace(/[:.]/g, "-")}-${draft.id}.json`)
		writeFileSync(path, JSON.stringify(draft), { mode: 0o600, flag: "wx" })
		listReportDrafts(dir)
		return draft
	} catch {
		return undefined
	}
}
