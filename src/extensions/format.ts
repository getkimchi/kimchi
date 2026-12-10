export function formatCount(n: number): string {
	if (n >= 10_000_000) return `${Math.round(n / 1_000_000)}M`
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
	if (n >= 10_000) return `${Math.round(n / 1_000)}k`
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
	return String(n)
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`
	return `${(ms / 1000).toFixed(1)}s`
}

/**
 * Used by the "✻ Worked for" line. Below one minute: whole seconds, rounded
 * down. From one minute: minutes and more, seconds rounded to the nearest.
 */
export function formatWorkedDuration(ms: number): string {
	const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0)
	if (safeMs < 60_000) {
		return `${Math.max(0, Math.floor(safeMs / 1000))}s`
	}
	let days = Math.floor(safeMs / 86_400_000)
	let hours = Math.floor((safeMs % 86_400_000) / 3_600_000)
	let minutes = Math.floor((safeMs % 3_600_000) / 60_000)
	let seconds = Math.round((safeMs % 60_000) / 1000)
	if (seconds === 60) {
		seconds = 0
		minutes++
	}
	if (minutes === 60) {
		minutes = 0
		hours++
	}
	if (hours === 24) {
		hours = 0
		days++
	}
	if (days > 0) return `${days}d ${hours}h ${minutes}m`
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`
	return `${minutes}m ${seconds}s`
}

/**
 * A thinking or activity time next to "Worked for". Rounded the same way, so a
 * part never reads longer than the whole.
 */
export function formatThinkingTime(ms: number): string {
	return ms < 1000 ? "<1s" : formatWorkedDuration(ms)
}
