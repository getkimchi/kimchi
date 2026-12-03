import type { Word } from "../bash-model.js"

export type ArgWord = Pick<Word, "text" | "unknown" | "quoted" | "globs" | "brace">

export interface ToolSpec {
	names: string[]
	denyShort?: string
	denyLong?: string[]
	valueShort?: string
	valueLong?: string[]
	/** Exact long options that take no value and win over value-name prefix matching. */
	noValueLong?: string[]
	attachedValueShort?: string
	maxOperands?: number
	unsafeEnv?: string[]
	unsafeEnvPrefixes?: string[]
	check?: (parsed: ParsedArgs) => boolean
	acceptUnknown?: (words: readonly ArgWord[]) => boolean
	audit: string
}

export interface ParsedArgs {
	raw: string[]
	shortFlags: { letter: string; value?: string }[]
	longFlags: { typed: string; value?: string }[]
	operandsGnu: string[]
	operandsBsd: string[]
}
