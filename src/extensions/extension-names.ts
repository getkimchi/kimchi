import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent"
import { reportProblem } from "../reporting/report.js"
import { isOwnExtension } from "../reporting/sites.js"

const wrappedFactories = new WeakSet<ExtensionFactory>()
const generatedUnstableNames = new Set<string>()

/** Names generated from an entry's position because it had no usable name. */
export function unstableExtensionNames(): string[] {
	return [...generatedUnstableNames]
}

function inferredName(factory: ExtensionFactory): string | undefined {
	const withoutSuffix = factory.name.replace(/Extension$/, "")
	if (!withoutSuffix) return undefined
	const kebab = withoutSuffix
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
		.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
		.replace(/[\s_]+/g, "-")
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "")
		.slice(0, 60)
		.replace(/[-._]+$/g, "")
	return kebab || undefined
}

function wrapLoadFailure(name: string, factory: ExtensionFactory): ExtensionFactory {
	return async (pi: ExtensionAPI) => {
		try {
			return await factory(pi)
		} catch (error) {
			try {
				reportProblem({
					site: "extension_load",
					reason: "failed",
					class: "issue",
					values: { extension: isOwnExtension(name) ? name : "third_party" },
					error,
				})
			} catch {
				// Extension loading must still fail with the original error.
			}
			throw error
		}
	}
}

export function nameExtensions(list: readonly InlineExtension[]): InlineExtension[] {
	const used = new Set<string>()
	const counts = new Map<string, number>()
	let unnamed = 0
	const unique = (base: string): string => {
		let count = (counts.get(base) ?? 0) + 1
		let name = count === 1 ? base : `${base}-${count}`
		while (used.has(name)) {
			count++
			name = `${base}-${count}`
		}
		counts.set(base, count)
		used.add(name)
		return name
	}

	return list.map((input) => {
		const factory = typeof input === "function" ? input : input.factory
		if (wrappedFactories.has(factory)) {
			if (typeof input !== "function") used.add(input.name)
			return input
		}
		let base = typeof input === "function" ? inferredName(factory) : input.name.trim() ? input.name : undefined
		const needsPositionalName = !base
		if (!base) base = `unnamed-${++unnamed}`
		const name = unique(base)
		if (needsPositionalName) generatedUnstableNames.add(name)
		const wrapped = wrapLoadFailure(name, factory)
		wrappedFactories.add(wrapped)
		return typeof input === "function" ? { name, factory: wrapped } : { ...input, name, factory: wrapped }
	})
}
