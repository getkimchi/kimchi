import { homedir } from "node:os"
import { extname, resolve } from "node:path"
import { IMAGE_EXT_TO_MIME, readImageFileFromDisk } from "./image-utils.js"

/**
 * Recognize file drops in the prompt editor.
 *
 * Terminals deliver drag-and-drop as a bracketed paste containing file paths
 * — plain (`/tmp/cat.png`), quoted (`"/tmp/my cat.png"`), or shell-escaped
 * (`/tmp/my\ cat.png`, iTerm2 default). Multiple files arrive in one paste,
 * separated by spaces. This module classifies the whole payload as local
 * image files so the caller can replace the raw paths with inline
 * `[Image #N]` markers, one per file. It is deliberately strict: only a
 * single-line payload whose every token is a readable image qualifies —
 * anything else returns null and the paste falls through to normal text
 * insertion.
 */

export interface DroppedImageMatch {
	/** Absolute path after `~` expansion and cwd resolution. */
	resolvedPath: string
	image: { bytes: Uint8Array; mimeType: string }
}

function expandHome(raw: string): string {
	if (raw === "~") return process.env.HOME || homedir()
	if (raw.startsWith("~/")) return `${process.env.HOME || homedir()}${raw.slice(1)}`
	return raw
}

/**
 * Split a single-line drop into paths and unescape shell-style escapes
 * (`\ `, `\(`, `\'`, …). Only backslash before a NON-alphanumeric is consumed,
 * so Windows-style paths (`C:\dir\img.png`, backslash before alphanumeric)
 * keep their separators intact. Quoted paths keep their inner text verbatim.
 */
function tokenizeDroppedPaths(text: string): string[] | null {
	const tokens: string[] = []
	let i = 0
	while (i < text.length) {
		while (i < text.length && /\s/.test(text[i])) i++
		if (i === text.length) break

		const quote = text[i]
		if (quote === '"' || quote === "'" || quote === "`") {
			const end = text.indexOf(quote, ++i)
			if (end === -1) return null
			tokens.push(text.slice(i, end).trim())
			i = end + 1
			// Separate paths must have whitespace between them.
			if (i < text.length && !/\s/.test(text[i])) return null
			continue
		}

		let token = ""
		while (i < text.length && !/\s/.test(text[i])) {
			const c = text[i]
			if (c === "\\" && i + 1 < text.length) {
				const next = text[i + 1]
				token += /[a-zA-Z0-9]/.test(next) ? c + next : next
				i += 2
			} else {
				token += c
				i++
			}
		}
		tokens.push(token)
	}
	return tokens
}

/**
 * Classify a bracketed-paste payload as dropped local image files, in drop
 * order. Multi-line payloads, URLs, prose, non-image extensions, and
 * unreadable/oversized files invalidate the entire drop. All extensions are
 * checked before reading any file.
 *
 * `cwd` is required (the session cwd from the editor's session context) —
 * resolving relative drops against the long-running process cwd would be
 * wrong whenever the harness process outlives its session (e.g. ACP).
 */
export function droppedImagePathCandidate(pastedText: string, cwd: string): DroppedImageMatch[] | null {
	const trimmed = pastedText.trim()
	if (!trimmed || /[\r\n\u2028\u2029]/.test(trimmed)) return null
	const candidates = tokenizeDroppedPaths(trimmed)
	if (!candidates?.length) return null

	for (const candidate of candidates) {
		if (!candidate || candidate.includes("://") || !IMAGE_EXT_TO_MIME[extname(candidate).toLowerCase()]) {
			return null
		}
	}

	const matches: DroppedImageMatch[] = []
	for (const candidate of candidates) {
		const resolvedPath = resolve(cwd, expandHome(candidate))
		const image = readImageFileFromDisk(resolvedPath)
		if (!image) return null
		matches.push({ resolvedPath, image })
	}
	return matches
}
