export type SyncDirection = "up" | "down"

export interface SyncArgs {
	direction: SyncDirection
	workspace: string
	source: string
	target: string
	exclude: string[]
	includeIgnored: boolean
	/** When true, extraneous files at the destination are deleted. Default: false. */
	delete: boolean
	dryRun: boolean
}

/**
 * Parse `/sync up|down --workspace <ref> --source <path> --target <path>
 *                     [--exclude GLOB]… [--include-ignored]
 *                     [--delete | --no-delete] [--dry-run]`.
 *
 * Direction (`up` or `down`) is the only positional and is required. The
 * three flags `--workspace`, `--source`, `--target` are all mandatory.
 *
 * For `up`, `--source` is local and `--target` is remote.
 * For `down`, `--source` is remote and `--target` is local.
 */
export function parseSyncArgs(raw: string): SyncArgs {
	const tokens = tokenize(raw)
	let direction: SyncDirection | undefined
	let workspace: string | undefined
	let source: string | undefined
	let target: string | undefined
	const exclude: string[] = []
	let includeIgnored = false
	let deleteExtraneous = false
	let dryRun = false

	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i] as string
		if (t === "--") {
			throw new Error("Unexpected `--` in /sync arguments")
		}
		if (!t.startsWith("--")) {
			if (direction !== undefined) {
				throw new Error(`Unexpected positional argument: ${t}`)
			}
			if (t !== "up" && t !== "down") {
				throw new Error(`Direction must be "up" or "down" (got "${t}")`)
			}
			direction = t
			continue
		}
		const eqIdx = t.indexOf("=")
		const flag = eqIdx === -1 ? t : t.slice(0, eqIdx)
		let value: string | undefined
		if (eqIdx !== -1) value = t.slice(eqIdx + 1)

		switch (flag) {
			case "--include-ignored":
				includeIgnored = true
				continue
			case "--delete":
				deleteExtraneous = true
				continue
			case "--no-delete":
				deleteExtraneous = false
				continue
			case "--dry-run":
				dryRun = true
				continue
			case "--exclude": {
				if (value === undefined) {
					value = tokens[i + 1]
					if (value === undefined || value.startsWith("--")) {
						throw new Error("--exclude requires a glob argument")
					}
					i++
				}
				exclude.push(value)
				continue
			}
			case "--workspace":
			case "--source":
			case "--target": {
				if (value === undefined) {
					value = tokens[i + 1]
					if (value === undefined || value.startsWith("--")) {
						throw new Error(`${flag} requires a value`)
					}
					i++
				}
				if (value.length === 0) throw new Error(`${flag} requires a non-empty value`)
				if (flag === "--workspace") workspace = value
				else if (flag === "--source") source = value
				else target = value
				continue
			}
			default:
				throw new Error(`Unknown flag: ${flag}`)
		}
	}

	if (direction === undefined) {
		throw new Error("Missing direction. Usage: /sync up|down --workspace <ref> --source <path> --target <path>")
	}
	const missing: string[] = []
	if (workspace === undefined) missing.push("--workspace")
	if (source === undefined) missing.push("--source")
	if (target === undefined) missing.push("--target")
	if (missing.length > 0) {
		throw new Error(`Missing required flag(s): ${missing.join(", ")}`)
	}

	return {
		direction,
		workspace: workspace as string,
		source: source as string,
		target: target as string,
		exclude,
		includeIgnored,
		delete: deleteExtraneous,
		dryRun,
	}
}

function tokenize(raw: string): string[] {
	return raw
		.trim()
		.split(/\s+/)
		.filter((t) => t.length > 0)
}
