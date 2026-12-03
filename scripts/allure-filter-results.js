import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export function filterResults(resultsDir) {
	if (!resultsDir) throw new Error("Usage: node scripts/allure-filter-results.js <resultsDir>")
	const root = resolve(resultsDir)
	const names = readdirSync(root)
	const resultNames = names.filter((name) => name.endsWith("-result.json"))
	const containerNames = names.filter((name) => name.endsWith("-container.json"))
	const results = resultNames.map((name) => ({ name, document: readJson(root, name) }))
	const containers = containerNames.map((name) => ({ name, document: readJson(root, name) }))
	const removed = results.filter(({ document }) => isPlainNonSignal(document))
	const kept = results.filter(({ document }) => !isPlainNonSignal(document))
	const removedUuids = new Set(removed.map(resultUuid))
	const documentNames = new Set([...resultNames, ...containerNames])
	const keptSources = new Set()
	const removedSources = new Set()
	for (const result of kept) collectAttachmentSources(result.document, keptSources)
	for (const result of removed) collectAttachmentSources(result.document, removedSources)

	for (const container of containers) {
		const children = container.document.children
		if (!Array.isArray(children) || children.length === 0) {
			collectAttachmentSources(container.document, keptSources)
			continue
		}
		const remainingChildren = children.filter((child) => !removedUuids.has(child))
		if (remainingChildren.length === 0) {
			collectAttachmentSources(container.document, removedSources)
			unlinkSync(join(root, container.name))
			continue
		}
		collectAttachmentSources(container.document, keptSources)
		if (remainingChildren.length !== children.length) {
			container.document.children = remainingChildren
			writeFileSync(join(root, container.name), `${JSON.stringify(container.document, null, 2)}\n`)
		}
	}

	for (const result of removed) unlinkSync(join(root, result.name))
	for (const source of removedSources) {
		if (keptSources.has(source) || documentNames.has(source) || basename(source) !== source) continue
		const path = resolve(root, source)
		if (resolve(root) !== resolve(path, "..")) continue
		unlinkSync(path)
	}
	return { kept: kept.length, removed: removed.length }
}

function isPlainNonSignal(result) {
	return (result.status === "passed" || result.status === "skipped") && result.statusDetails?.flaky !== true
}

function resultUuid(result) {
	return result.document.uuid ?? result.name.slice(0, -"-result.json".length)
}

function readJson(root, name) {
	try {
		return JSON.parse(readFileSync(join(root, name), "utf8"))
	} catch (error) {
		throw new Error(`Could not parse Allure file ${name}: ${error instanceof Error ? error.message : String(error)}`, {
			cause: error,
		})
	}
}

function collectAttachmentSources(value, sources) {
	if (Array.isArray(value)) {
		for (const item of value) collectAttachmentSources(item, sources)
		return
	}
	if (!value || typeof value !== "object") return
	for (const [key, item] of Object.entries(value)) {
		if (key === "attachments" && Array.isArray(item)) {
			for (const attachment of item) {
				if (typeof attachment?.source === "string") sources.add(attachment.source)
			}
		}
		collectAttachmentSources(item, sources)
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const { kept, removed } = filterResults(process.argv[2])
		console.log(`Allure signal filter: kept ${kept}, removed ${removed}`)
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error))
		process.exitCode = 1
	}
}
