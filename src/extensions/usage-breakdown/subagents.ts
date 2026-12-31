import { open, realpath, stat } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"
import { readUsageBreakdownEntries } from "./attribution.js"
import { cleanName } from "./names.js"
import { type PriceList, pricedModelId, priceForEntry } from "./prices.js"

export interface SubagentRun {
	id: string
	type: string
	description: string | undefined
	status: string
	sessionFile: string | undefined
}

export interface SubagentUsage {
	id: string
	/** The agent type, cleaned for display. */
	label: string
	description: string | undefined
	status: string
	/** False when the run has no log this process could read. */
	readable: boolean
	/** Nested runs at any depth whose logs could not be read. */
	nestedUnreadable: number
	calls: number
	/** Input-side tokens: input + cache read + cache write. */
	input: number
	cacheRead: number
	output: number
	/** Model ids of this run's model calls, nested runs included: cleaned, without duplicates, in order of first appearance. */
	models: string[]
	/** Estimated cost in dollars at list prices. */
	cost: number
	unpricedCalls: number
	/** Their model ids, cleaned, without duplicates, in order of first appearance. */
	unpricedModels: string[]
	/** True when a priced call has cache-write tokens, nested runs included. */
	cacheWritesAsInput: boolean
}

export interface SubagentTotals {
	runs: SubagentUsage[]
	calls: number
	input: number
	cacheRead: number
	output: number
	cost: number
	unpricedCalls: number
	unpricedModels: string[]
	cacheWritesAsInput: boolean
	/** Runs with `readable: false`, plus their unreadable nested runs. */
	unreadable: number
}

export const MAX_SUBAGENT_FILES = 200
export const MAX_SUBAGENT_LOG_BYTES = 256 * 1024 * 1024
export const MAX_SUBAGENT_TOTAL_BYTES = 512 * 1024 * 1024
export const MAX_SUBAGENT_DEPTH = 3

type LogTotals = Pick<
	SubagentUsage,
	| "calls"
	| "input"
	| "cacheRead"
	| "output"
	| "models"
	| "cost"
	| "unpricedCalls"
	| "unpricedModels"
	| "cacheWritesAsInput"
> & {
	unreadable: number
}

type LogOutcome = "read" | "failed"

interface ReadLogState {
	outcomes: Map<string, LogOutcome>
	filesOpened: number
	totalBytesRead: number
	maxFiles: number
	maxLogBytes: number
	maxStreamBytes: number
	maxTotalBytes: number
	maxStreamTotalBytes: number
	prices: PriceList | undefined
	signal: AbortSignal | undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined
}

function numberValue(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
		? value
		: 0
}

function emptyTotals(): LogTotals {
	return {
		calls: 0,
		input: 0,
		cacheRead: 0,
		output: 0,
		models: [],
		cost: 0,
		unpricedCalls: 0,
		unpricedModels: [],
		cacheWritesAsInput: false,
		unreadable: 0,
	}
}

function addUnpricedModels(target: { unpricedModels: string[] }, added: readonly string[]): void {
	for (const model of added) {
		if (!target.unpricedModels.includes(model)) target.unpricedModels.push(model)
	}
}

function addModels(target: { models: string[] }, added: readonly string[]): void {
	for (const model of added) {
		if (!target.models.includes(model)) target.models.push(model)
	}
}

function addTotals(target: LogTotals | SubagentTotals, added: LogTotals): void {
	target.calls += added.calls
	target.input += added.input
	target.cacheRead += added.cacheRead
	target.output += added.output
	if ("models" in target) addModels(target, added.models)
	target.cost += added.cost
	target.unpricedCalls += added.unpricedCalls
	addUnpricedModels(target, added.unpricedModels)
	target.cacheWritesAsInput ||= added.cacheWritesAsInput
	target.unreadable += added.unreadable
}

export function listSubagentRuns(entries: readonly unknown[]): SubagentRun[] {
	const runs = new Map<string, SubagentRun>()
	for (const rawEntry of entries) {
		const entry = asRecord(rawEntry)
		if (entry?.type !== "custom" || entry.customType !== "subagents:record") continue
		const data = asRecord(entry.data)
		if (typeof data?.id !== "string") continue
		runs.set(data.id, {
			id: data.id,
			type: nonEmptyString(data.type) ?? "Agent",
			description: nonEmptyString(data.description),
			status: nonEmptyString(data.status) ?? "unknown",
			sessionFile: nonEmptyString(data.sessionFile),
		})
	}
	return [...runs.values()]
}

function parseLine(line: string): unknown {
	try {
		return JSON.parse(line) as unknown
	} catch {
		return undefined
	}
}

function subagentLogPath(sessionFile: string, containingFile: string): string {
	return isAbsolute(sessionFile) ? resolve(sessionFile) : resolve(dirname(containingFile), sessionFile)
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw signal.reason ?? new Error("cancelled")
}

async function readLog(file: string, state: ReadLogState, depth: number): Promise<LogTotals | undefined> {
	throwIfCancelled(state.signal)
	let path = resolve(file)
	try {
		path = await realpath(path)
	} catch {
		// The stat below records unresolved paths as failed.
	}
	const previous = state.outcomes.get(path)
	if (previous === "read") return emptyTotals()
	if (previous === "failed") return undefined
	if (depth > MAX_SUBAGENT_DEPTH || !path.endsWith(".jsonl")) return undefined
	if (state.filesOpened >= state.maxFiles) return undefined
	const prices = state.prices

	const totals = emptyTotals()
	try {
		const stats = await stat(path)
		if (!stats.isFile() || stats.size > state.maxLogBytes || state.totalBytesRead + stats.size > state.maxTotalBytes) {
			state.outcomes.set(path, "failed")
			return undefined
		}
		throwIfCancelled(state.signal)
		const handle = await open(path, "r")
		state.filesOpened++
		state.outcomes.set(path, "read")
		const records: unknown[] = []
		let fileBytesRead = 0
		let streamLimitExceeded = false
		try {
			for await (const line of handle.readLines({ autoClose: false })) {
				throwIfCancelled(state.signal)
				const bytesRead = Buffer.byteLength(line) + 1
				fileBytesRead += bytesRead
				state.totalBytesRead += bytesRead
				if (fileBytesRead > state.maxStreamBytes || state.totalBytesRead > state.maxStreamTotalBytes) {
					streamLimitExceeded = true
					break
				}
				if (line.includes('"usage_breakdown"')) {
					const parsed = parseLine(line)
					for (const entry of readUsageBreakdownEntries([parsed])) {
						const usage = asRecord(entry.usage)
						const input = numberValue(usage?.input)
						const cacheRead = numberValue(usage?.cacheRead)
						const cacheWrite = numberValue(usage?.cacheWrite)
						const output = numberValue(usage?.output)
						const modelId = pricedModelId(entry)
						if (typeof modelId === "string" && cleanName(modelId) !== "") addModels(totals, [cleanName(modelId)])
						const price = priceForEntry(prices, entry)
						totals.calls++
						totals.input += input + cacheRead + cacheWrite
						totals.cacheRead += cacheRead
						totals.output += output
						if (price === undefined) {
							totals.unpricedCalls++
							addUnpricedModels(totals, [modelId === undefined ? "unknown" : cleanName(modelId) || "unknown"])
						} else {
							totals.cost +=
								input * price.input + cacheRead * price.cachedInput + cacheWrite * price.input + output * price.output
							if (cacheWrite > 0) totals.cacheWritesAsInput = true
						}
					}
				}
				if (line.includes('"subagents:record"')) records.push(parseLine(line))
			}
		} finally {
			await handle.close()
		}
		if (streamLimitExceeded) {
			state.outcomes.set(path, "failed")
			return undefined
		}

		for (const run of listSubagentRuns(records)) {
			if (run.sessionFile === undefined) {
				totals.unreadable++
				continue
			}
			const nested = await readLog(subagentLogPath(run.sessionFile, path), state, depth + 1)
			if (nested === undefined) totals.unreadable++
			else addTotals(totals, nested)
		}
		return totals
	} catch {
		throwIfCancelled(state.signal)
		state.outcomes.set(path, "failed")
		return undefined
	}
}

export async function collectSubagentUsage(
	sessionEntries: readonly unknown[],
	options: {
		baseDir: string | undefined
		maxFiles?: number
		maxLogBytes?: number
		maxStreamBytes?: number
		maxTotalBytes?: number
		maxStreamTotalBytes?: number
		signal?: AbortSignal
	},
	prices: PriceList | undefined = undefined,
): Promise<SubagentTotals> {
	throwIfCancelled(options.signal)
	const totals: SubagentTotals = {
		runs: [],
		calls: 0,
		input: 0,
		cacheRead: 0,
		output: 0,
		cost: 0,
		unpricedCalls: 0,
		unpricedModels: [],
		cacheWritesAsInput: false,
		unreadable: 0,
	}
	const maxLogBytes = options.maxLogBytes ?? MAX_SUBAGENT_LOG_BYTES
	const maxTotalBytes = options.maxTotalBytes ?? MAX_SUBAGENT_TOTAL_BYTES
	const state: ReadLogState = {
		outcomes: new Map(),
		filesOpened: 0,
		totalBytesRead: 0,
		maxFiles: options.maxFiles ?? MAX_SUBAGENT_FILES,
		maxLogBytes,
		maxStreamBytes: options.maxStreamBytes ?? maxLogBytes,
		maxTotalBytes,
		maxStreamTotalBytes: options.maxStreamTotalBytes ?? maxTotalBytes,
		prices,
		signal: options.signal,
	}
	for (const run of listSubagentRuns(sessionEntries)) {
		throwIfCancelled(options.signal)
		const path =
			run.sessionFile === undefined
				? undefined
				: isAbsolute(run.sessionFile)
					? resolve(run.sessionFile)
					: options.baseDir === undefined
						? undefined
						: resolve(options.baseDir, run.sessionFile)
		const figures = path === undefined ? undefined : await readLog(path, state, 1)
		const usage: SubagentUsage = {
			id: run.id,
			label: cleanName(run.type) || "Agent",
			description: run.description === undefined ? undefined : cleanName(run.description) || undefined,
			status: run.status,
			readable: figures !== undefined,
			nestedUnreadable: figures?.unreadable ?? 0,
			calls: figures?.calls ?? 0,
			input: figures?.input ?? 0,
			cacheRead: figures?.cacheRead ?? 0,
			output: figures?.output ?? 0,
			models: figures?.models ?? [],
			cost: figures?.cost ?? 0,
			unpricedCalls: figures?.unpricedCalls ?? 0,
			unpricedModels: figures?.unpricedModels ?? [],
			cacheWritesAsInput: figures?.cacheWritesAsInput ?? false,
		}
		totals.runs.push(usage)
		if (figures === undefined) {
			totals.unreadable++
			continue
		}
		addTotals(totals, figures)
	}
	throwIfCancelled(options.signal)
	return totals
}
