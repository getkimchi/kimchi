// parseBash caches models and shares them between all permission checks, so
// the public types are read-only. Only the parser builds them, as a Draft.

export interface ParsedBash {
	readonly statements: readonly Statement[]
	/** Assignment-only statements, such as `x=$(pwd)` or `FOO=bar;`. */
	readonly assignments: readonly Assignment[]
}

export interface Statement {
	/** A plain command is a pipeline with one stage. */
	readonly stages: readonly Stage[]
	/** Exact source text, without the separator after the statement. */
	readonly source: string
	/** The separator after this statement, or an empty string at the end. */
	readonly next: string
}

export type Stage =
	| {
			readonly kind: "command"
			readonly words: readonly Word[]
			readonly env: readonly Assignment[]
			readonly redirects: readonly Redirect[]
	  }
	| {
			readonly kind: "complex"
			readonly node: string
			readonly inner: ParsedBash
			readonly source: string
			readonly redirects: readonly Redirect[]
	  }

export interface Word {
	readonly text: string
	readonly unknown: boolean
	readonly quoted: boolean
	/** Bash may expand the word into other text, such as a file name. */
	readonly globs: boolean
	readonly brace: boolean
	readonly nested: readonly ParsedBash[]
	readonly procSubst: boolean
	/** Source offset used to restore legacy token and redirect ordering. */
	readonly start?: number
}

export interface Assignment {
	readonly name: string
	readonly value: Word
}

export interface Redirect {
	readonly op: string
	readonly target: Word | null
	/** The digit target of `>&` / `<&`, such as `1` in `2>&1`. */
	readonly fdTarget?: string
	/** Source fd in `2>&1`, and source offset for legacy argv ordering. */
	readonly fd?: string
	readonly start?: number
	readonly heredocStart?: string
	readonly heredocEnd?: string
}

/** The mutable form of a model type, used only while the parser builds it. */
export type Draft<T> = T extends readonly (infer Item)[]
	? Draft<Item>[]
	: T extends object
		? { -readonly [Key in keyof T]: Draft<T[Key]> }
		: T
