import type { ArgWord, ParsedArgs, ToolSpec } from "./types.js"

type ParseSpec = Pick<ToolSpec, "valueShort" | "valueLong" | "attachedValueShort" | "noValueLong">

export function parseArgs(args: readonly string[], spec: ParseSpec): ParsedArgs {
	const shortFlags: ParsedArgs["shortFlags"] = []
	const longFlags: ParsedArgs["longFlags"] = []
	const operandsGnu: string[] = []
	const operandsBsd: string[] = []
	let optionsEnded = false
	let bsdStopped = false

	for (let i = 0; i < args.length; i++) {
		const token = args[i]

		if (optionsEnded) {
			operandsGnu.push(token)
			operandsBsd.push(token)
			continue
		}

		// After a BSD operand, GNU keeps parsing while BSD copies every token.
		if (bsdStopped) operandsBsd.push(token)

		if (token === "--") {
			optionsEnded = true
			continue
		}

		if (token.startsWith("--")) {
			const equals = token.indexOf("=")
			const typed = token.slice(2, equals === -1 ? undefined : equals)
			if (equals !== -1) {
				longFlags.push({ typed, value: token.slice(equals + 1) })
			} else if (!spec.noValueLong?.includes(typed) && longTakesValue(typed, spec.valueLong) && i + 1 < args.length) {
				const value = args[++i]
				longFlags.push({ typed, value })
				if (bsdStopped) operandsBsd.push(value)
			} else {
				longFlags.push({ typed })
			}
			continue
		}

		if (token.length > 1 && token.startsWith("-")) {
			for (let j = 1; j < token.length; j++) {
				const letter = token[j]
				if (spec.valueShort?.includes(letter)) {
					const attached = token.slice(j + 1)
					if (attached === "") {
						if (i + 1 < args.length) {
							const value = args[++i]
							shortFlags.push({ letter, value })
							if (bsdStopped) operandsBsd.push(value)
						} else {
							shortFlags.push({ letter })
						}
					} else {
						shortFlags.push({ letter, value: attached })
					}
					break
				}
				if (spec.attachedValueShort?.includes(letter)) {
					shortFlags.push({ letter, value: token.slice(j + 1) })
					break
				}
				shortFlags.push({ letter })
			}
			continue
		}

		operandsGnu.push(token)
		if (!bsdStopped) {
			operandsBsd.push(token)
			bsdStopped = true
		}
	}

	return { raw: [...args], shortFlags, longFlags, operandsGnu, operandsBsd }
}

function longTakesValue(typed: string, valueLong: string[] | undefined): boolean {
	return valueLong?.some((name) => hasLongOption(typed, name)) ?? false
}

export function hasLongOption(typed: string, name: string): boolean {
	return typed !== "" && name.startsWith(typed)
}

function hasDeniedFlag(parsed: ParsedArgs, spec: ToolSpec): boolean {
	const { denyShort, denyLong } = spec
	if (denyShort && parsed.shortFlags.some((flag) => denyShort.includes(flag.letter))) return true
	return Boolean(denyLong && parsed.longFlags.some((flag) => denyLong.some((name) => hasLongOption(flag.typed, name))))
}

export function evaluate(spec: ToolSpec, args: readonly string[]): boolean {
	const parsed = parseArgs(args, spec)
	if (hasDeniedFlag(parsed, spec)) return false

	// An undeclared value option may take "--" as its value, so flags after any "--" are still live.
	for (let i = args.indexOf("--"); i !== -1; i = args.indexOf("--", i + 1)) {
		if (hasDeniedFlag(parseArgs(args.slice(i + 1), spec), spec)) return false
	}

	if (
		spec.maxOperands !== undefined &&
		(parsed.operandsGnu.length > spec.maxOperands || parsed.operandsBsd.length > spec.maxOperands)
	) {
		return false
	}

	if (spec.check && !spec.check(parsed)) return false
	return true
}

export function evaluateWords(spec: ToolSpec, words: readonly ArgWord[]): boolean {
	if (!words.some((word) => word.unknown) || !specHasRules(spec)) {
		return evaluate(
			spec,
			words.map((word) => word.text),
		)
	}
	if (!spec.acceptUnknown) return false
	return (
		spec.acceptUnknown(words) &&
		evaluate(
			spec,
			words.map((word) => (word.unknown ? "" : word.text)),
		)
	)
}

export function specHasRules(spec: ToolSpec): boolean {
	return (
		spec.denyShort !== undefined ||
		spec.denyLong !== undefined ||
		spec.maxOperands !== undefined ||
		spec.check !== undefined
	)
}
