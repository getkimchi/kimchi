export interface ParsedBash {
	statements: Statement[]
	/** Assignment-only statements, such as `x=$(pwd)` or `FOO=bar;`. */
	assignments: Assignment[]
}

export interface Statement {
	/** A plain command is a pipeline with one stage. */
	stages: Stage[]
	/** Exact source text, without the separator after the statement. */
	source: string
	/** The separator after this statement, or an empty string at the end. */
	next: string
}

export type Stage =
	| { kind: "command"; words: Word[]; env: Assignment[]; redirects: Redirect[] }
	| { kind: "complex"; node: string; inner: ParsedBash; source: string; redirects: Redirect[] }

export interface Word {
	text: string
	unknown: boolean
	quoted: boolean
	/** Bash may expand the word into other text, such as a file name. */
	globs: boolean
	brace: boolean
	nested: ParsedBash[]
	procSubst: boolean
	/** Source offset used to restore legacy token and redirect ordering. */
	start?: number
}

export interface Assignment {
	name: string
	value: Word
}

export interface Redirect {
	op: string
	target: Word | null
	/** The digit target of `>&` / `<&`, such as `1` in `2>&1`. */
	fdTarget?: string
	/** Source fd in `2>&1`, and source offset for legacy argv ordering. */
	fd?: string
	start?: number
	heredocStart?: string
	heredocEnd?: string
}
