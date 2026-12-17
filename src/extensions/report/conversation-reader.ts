import { wrapTextWithAnsi } from "@earendil-works/pi-tui"

const MAX_LOGICAL_PIECE_CHARS = 1000

interface ReaderPosition {
	entry: number
	line: number
	wrap: number
}

interface EntryLines {
	logical: string[]
	wrapped: Map<number, string[]>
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
	return output.replace(
		// biome-ignore lint/suspicious/noControlCharactersInRegex: raw controls and bidi formatting must never drive the terminal
		/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`,
	)
}

function prettyEntry(raw: string): string[] {
	const parsed: unknown = JSON.parse(raw)
	return renderJsonEscapes(JSON.stringify(parsed, null, 2)).split("\n")
}

/**
 * A virtual, entry-addressable reader. Entries and their wrappings are parsed
 * only when reached; opening or paging a large JSONL file never materializes a
 * second full, wrapped transcript.
 */
export class ConversationReader {
	private readonly rawEntries: readonly string[]
	private readonly cache = new Map<number, EntryLines>()
	private width = 1
	private position: ReaderPosition = { entry: 0, line: 0, wrap: 0 }

	constructor(text: string) {
		this.rawEntries = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n")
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
		const created: EntryLines = { logical: prettyEntry(this.rawEntries[entry] ?? "{}"), wrapped: new Map() }
		this.cache.set(entry, created)
		return created
	}

	private wrapped(position: ReaderPosition): string[] {
		const entry = this.lines(position.entry)
		const existing = entry.wrapped.get(position.line)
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
		const rows = pieces.flatMap((piece) => wrapTextWithAnsi(piece, this.width))
		entry.wrapped.set(position.line, rows)
		return rows
	}

	private samePosition(): ReaderPosition {
		return { ...this.position }
	}

	private advance(position: ReaderPosition, delta: number): ReaderPosition {
		const next = { ...position }
		const direction = delta < 0 ? -1 : 1
		for (let count = Math.abs(delta); count > 0; count--) {
			if (direction > 0) {
				if (next.wrap + 1 < this.wrapped(next).length) next.wrap++
				else if (next.line + 1 < this.lines(next.entry).logical.length) {
					next.line++
					next.wrap = 0
				} else if (next.entry + 1 < this.rawEntries.length) {
					next.entry++
					next.line = 0
					next.wrap = 0
				} else break
			} else {
				if (next.wrap > 0) next.wrap--
				else if (next.line > 0) {
					next.line--
					next.wrap = Math.max(0, this.wrapped(next).length - 1)
				} else if (next.entry > 0) {
					next.entry--
					next.line = Math.max(0, this.lines(next.entry).logical.length - 1)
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
		this.position = { entry: 0, line: 0, wrap: 0 }
	}

	end(): void {
		const entry = Math.max(0, this.rawEntries.length - 1)
		const line = Math.max(0, this.lines(entry).logical.length - 1)
		this.position = { entry, line, wrap: 0 }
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
			if (next.entry === cursor.entry && next.line === cursor.line && next.wrap === cursor.wrap) break
			cursor.entry = next.entry
			cursor.line = next.line
			cursor.wrap = next.wrap
		}
		const atEnd =
			cursor.entry === this.rawEntries.length - 1 &&
			cursor.line === this.lines(cursor.entry).logical.length - 1 &&
			cursor.wrap === this.wrapped(cursor).length - 1
		return { rows, cursor, atEnd }
	}

	visibleRows(height: number): { rows: string[]; before: boolean; after: boolean } {
		const visibleHeight = Math.max(0, Math.floor(height))
		let view = this.collectRows(this.samePosition(), visibleHeight)
		if (visibleHeight > 0 && view.atEnd && view.rows.length < visibleHeight) {
			this.position = this.advance(this.position, -(visibleHeight - view.rows.length))
			view = this.collectRows(this.samePosition(), visibleHeight)
		}
		const beforePosition = this.advance(this.position, -1)
		return {
			rows: view.rows,
			before:
				beforePosition.entry !== this.position.entry ||
				beforePosition.line !== this.position.line ||
				beforePosition.wrap !== this.position.wrap,
			after: !view.atEnd,
		}
	}
}
