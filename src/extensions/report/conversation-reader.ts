import { wrapTextWithAnsi } from "@earendil-works/pi-tui"

const MAX_LOGICAL_PIECE_CHARS = 1000

interface ReaderPosition {
	entry: number
	line: number
	piece: number
	wrap: number
}

interface EntryLines {
	logical: string[]
	pieces: Map<number, string[]>
	wrapped: Map<string, string[]>
}

function escapeTerminalControls(text: string): string {
	return text
		.replace(
			// biome-ignore lint/suspicious/noControlCharactersInRegex: raw controls and bidi formatting must never drive the terminal
			/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
			(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`,
		)
		.replace(/[\u200B-\u200D\u2060\uFEFF\u00AD\u{E0000}-\u{E007F}]/gu, (char) => {
			const codePoint = char.codePointAt(0) ?? 0
			return `\\u{${codePoint.toString(16).toUpperCase().padStart(2, "0")}}`
		})
}

/** Render actual newlines for JSON's `\n`, while preserving `\\n` and every other escape. */
function renderJsonEscapes(text: string): string {
	let output = ""
	for (let index = 0; index < text.length; index++) {
		const char = text[index]
		if (char !== "\\") {
			output += char
			continue
		}
		const next = text[index + 1]
		if (next === undefined) {
			output += char
		} else {
			output += next === "n" ? "\n" : char + next
			index++
		}
	}
	return escapeTerminalControls(output)
}

function prettyEntry(raw: string): string[] {
	const parsed: unknown = JSON.parse(raw)
	return renderJsonEscapes(JSON.stringify(parsed, null, 2)).split("\n")
}

function samePosition(left: ReaderPosition, right: ReaderPosition): boolean {
	return (
		left.entry === right.entry && left.line === right.line && left.piece === right.piece && left.wrap === right.wrap
	)
}

/**
 * A virtual, entry-addressable reader. Entries are parsed only when reached,
 * and each 1,000-character logical-line piece is wrapped independently.
 */
export class ConversationReader {
	private readonly rawEntries: readonly string[]
	private readonly plain: boolean
	private readonly cache = new Map<number, EntryLines>()
	private width = 1
	private position: ReaderPosition = { entry: 0, line: 0, piece: 0, wrap: 0 }

	constructor(text: string, options: { plain?: boolean } = {}) {
		this.rawEntries = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n")
		this.plain = options.plain === true
	}

	get entry(): number {
		return this.position.entry
	}

	get entryCount(): number {
		return this.rawEntries.length
	}

	setWidth(width: number): void {
		const next = Math.max(1, Math.floor(width))
		if (next === this.width) return
		this.width = next
		for (const entry of this.cache.values()) entry.wrapped.clear()
		this.position.wrap = 0
	}

	private lines(entry: number): EntryLines {
		const existing = this.cache.get(entry)
		if (existing) return existing
		const raw = this.rawEntries[entry] ?? (this.plain ? "" : "{}")
		const created: EntryLines = {
			logical: this.plain ? [escapeTerminalControls(raw)] : prettyEntry(raw),
			pieces: new Map(),
			wrapped: new Map(),
		}
		this.cache.set(entry, created)
		return created
	}

	private pieces(position: ReaderPosition): string[] {
		const entry = this.lines(position.entry)
		const existing = entry.pieces.get(position.line)
		if (existing) return existing
		const logical = entry.logical[position.line] ?? ""
		const pieces: string[] = []
		for (let start = 0; start < logical.length; ) {
			let end = Math.min(logical.length, start + MAX_LOGICAL_PIECE_CHARS)
			if (end < logical.length && /[\uD800-\uDBFF]/.test(logical[end - 1] ?? "")) end--
			pieces.push(logical.slice(start, end))
			start = end
		}
		if (pieces.length === 0) pieces.push("")
		entry.pieces.set(position.line, pieces)
		return pieces
	}

	private wrapped(position: ReaderPosition): string[] {
		const entry = this.lines(position.entry)
		const key = `${position.line}:${position.piece}`
		const existing = entry.wrapped.get(key)
		if (existing) return existing
		const piece = this.pieces(position)[position.piece] ?? ""
		const rows = wrapTextWithAnsi(piece, this.width)
		entry.wrapped.set(key, rows)
		return rows
	}

	private advance(position: ReaderPosition, delta: number): ReaderPosition {
		const next = { ...position }
		const direction = delta < 0 ? -1 : 1
		for (let count = Math.abs(delta); count > 0; count--) {
			if (direction > 0) {
				if (next.wrap + 1 < this.wrapped(next).length) next.wrap++
				else if (next.piece + 1 < this.pieces(next).length) {
					next.piece++
					next.wrap = 0
				} else if (next.line + 1 < this.lines(next.entry).logical.length) {
					next.line++
					next.piece = 0
					next.wrap = 0
				} else if (next.entry + 1 < this.rawEntries.length) {
					next.entry++
					next.line = 0
					next.piece = 0
					next.wrap = 0
				} else break
			} else {
				if (next.wrap > 0) next.wrap--
				else if (next.piece > 0) {
					next.piece--
					next.wrap = Math.max(0, this.wrapped(next).length - 1)
				} else if (next.line > 0) {
					next.line--
					next.piece = Math.max(0, this.pieces(next).length - 1)
					next.wrap = Math.max(0, this.wrapped(next).length - 1)
				} else if (next.entry > 0) {
					next.entry--
					next.line = Math.max(0, this.lines(next.entry).logical.length - 1)
					next.piece = Math.max(0, this.pieces(next).length - 1)
					next.wrap = Math.max(0, this.wrapped(next).length - 1)
				} else break
			}
		}
		return next
	}

	moveLines(delta: number): void {
		this.position = this.advance(this.position, delta)
	}

	movePages(lines: number): void {
		this.moveLines(Math.sign(lines) * Math.max(1, Math.abs(lines) - 1))
	}

	home(): void {
		this.position = { entry: 0, line: 0, piece: 0, wrap: 0 }
	}

	end(): void {
		const entry = Math.max(0, this.rawEntries.length - 1)
		const line = Math.max(0, this.lines(entry).logical.length - 1)
		this.position = { entry, line, piece: 0, wrap: 0 }
		this.position.piece = Math.max(0, this.pieces(this.position).length - 1)
		this.position.wrap = Math.max(0, this.wrapped(this.position).length - 1)
	}

	private collectRows(
		position: ReaderPosition,
		height: number,
	): { rows: string[]; cursor: ReaderPosition; atEnd: boolean } {
		const rows: string[] = []
		const cursor = { ...position }
		for (let index = 0; index < height; index++) {
			const wrapped = this.wrapped(cursor)
			rows.push(wrapped[cursor.wrap] ?? "")
			const next = this.advance(cursor, 1)
			if (samePosition(next, cursor)) break
			Object.assign(cursor, next)
		}
		const lastEntry = this.rawEntries.length - 1
		const lastLine = Math.max(0, this.lines(lastEntry).logical.length - 1)
		const lastPosition: ReaderPosition = { entry: lastEntry, line: lastLine, piece: 0, wrap: 0 }
		lastPosition.piece = Math.max(0, this.pieces(lastPosition).length - 1)
		lastPosition.wrap = Math.max(0, this.wrapped(lastPosition).length - 1)
		return { rows, cursor, atEnd: samePosition(cursor, lastPosition) }
	}

	visibleRows(height: number): { rows: string[]; before: boolean; after: boolean } {
		const visibleHeight = Math.max(0, Math.floor(height))
		let view = this.collectRows(this.samePosition(), visibleHeight)
		if (visibleHeight > 0 && view.atEnd && view.rows.length < visibleHeight) {
			this.position = this.advance(this.position, -(visibleHeight - view.rows.length))
			view = this.collectRows(this.samePosition(), visibleHeight)
		}
		return {
			rows: view.rows,
			before: !samePosition(this.advance(this.position, -1), this.position),
			after: !view.atEnd,
		}
	}

	private samePosition(): ReaderPosition {
		return { ...this.position }
	}
}
