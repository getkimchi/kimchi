import { basename } from "node:path"
import { fileURLToPath } from "node:url"

const NON_LOCAL_PREFIXES = ["npm:", "git:", "github:", "http:", "https:", "ssh:", "builtin:"]

/**
 * Mirrors isLocalPath() in dist/utils/paths.js of @earendil-works/pi-coding-agent
 * 1.6.0. Upstream does not export it from the package root.
 */
export function isLocalPackageSource(value: string): boolean {
	const trimmed = value.trim()
	return !NON_LOCAL_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

// The workspace does not need kimchictl, and Kimchi there would install it
// before its UI opens.
const KIMCHICTL_SOURCE = /^npm:@kimchi-dev\/kimchictl(?:@.+)?$/

export function isKimchictlSource(value: string): boolean {
	return KIMCHICTL_SOURCE.test(value.trim())
}

export interface FilteredPackages {
	settings: Record<string, unknown>
	localSources: string[]
	changed: boolean
}

function entrySource(entry: unknown): string | undefined {
	if (typeof entry === "string") return entry
	if (entry !== null && typeof entry === "object") {
		const source = (entry as { source?: unknown }).source
		if (typeof source === "string") return source
	}
	return undefined
}

/** Drops local and kimchictl entries from `packages`. Never mutates the input. */
export function filterPackagesForRemote(settings: Record<string, unknown>): FilteredPackages {
	const packages = settings.packages
	if (!Array.isArray(packages)) return { settings, localSources: [], changed: false }

	const kept: unknown[] = []
	const localSources: string[] = []
	let changed = false
	for (const entry of packages) {
		const source = entrySource(entry)
		if (source === undefined) {
			kept.push(entry)
		} else if (isKimchictlSource(source)) {
			changed = true
		} else if (isLocalPackageSource(source)) {
			changed = true
			localSources.push(source)
		} else {
			kept.push(entry)
		}
	}
	if (!changed) return { settings, localSources, changed }
	return { settings: { ...settings, packages: kept }, localSources, changed }
}

export function formatLocalPackagesWarning(sources: readonly string[]): string {
	const plural = sources.length !== 1
	const list = sources.map((source) => `  ${source}`).join("\n")
	return [
		`${plural ? "Local packages" : "Local package"} not copied to this workspace:`,
		list,
		"",
		`Kimchi will not load ${plural ? "these packages" : "this package"} from the copied settings. Your local settings.json is unchanged.`,
		plural
			? "Use npm:/git: sources, or install and configure the packages in the workspace."
			: "Use an npm:/git: source, or install and configure the package in the workspace.",
	].join("\n")
}

function shortLabel(source: string): string {
	const trimmed = source.trim()
	let path = trimmed
	if (trimmed.startsWith("file://")) {
		try {
			path = fileURLToPath(trimmed)
		} catch {
			path = trimmed
		}
	}
	return basename(path.replace(/[\\/]+$/, "")) || path
}

export function formatLocalPackagesShortNotice(sources: readonly string[]): string {
	const noun = sources.length === 1 ? "local package" : "local packages"
	return `${sources.length} ${noun} not copied: ${sources.map(shortLabel).join(", ")}. Leave to see details.`
}
