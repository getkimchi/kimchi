/** Whole-number wire string, or undefined when the value is not a safe non-negative integer. */
export function formatInt(v: number): string | undefined {
	const floored = Math.floor(v)
	return Number.isSafeInteger(floored) && floored >= 0 ? String(floored) : undefined
}

/** Decimal wire string with at most 3 decimals, or undefined when negative or not finite. */
export function formatFloat(v: number): string | undefined {
	if (!Number.isFinite(v) || v < 0) return undefined
	return String(Math.round(v * 1000) / 1000)
}
