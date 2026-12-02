let fermentV2Loaded = false

export function markFermentV2Loaded(): void {
	fermentV2Loaded = true
}

// cli.ts loads Ferment only at startup. A later setting change applies after
// restart, so until then the loaded command keeps working and stays listed.
export function isFermentV2Loaded(): boolean {
	return fermentV2Loaded
}

export function resetFermentV2LoadedForTests(): void {
	fermentV2Loaded = false
}
