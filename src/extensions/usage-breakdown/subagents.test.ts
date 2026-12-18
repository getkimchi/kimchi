import { mkdir, mkdtemp, open, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import type { PriceList } from "./prices.js"
import { collectSubagentUsage, listSubagentRuns, MAX_SUBAGENT_DEPTH } from "./subagents.js"

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>()
	return { ...actual, open: vi.fn(actual.open) }
})

const temporaryDirectories: string[] = []

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "usage-subagents-"))
	temporaryDirectories.push(directory)
	return directory
}

afterEach(async () => {
	vi.mocked(open).mockClear()
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function usageEntry(
	input: number,
	cacheRead = 0,
	cacheWrite = 0,
	output = 0,
	model: unknown = "test-model",
	provider: unknown = "test",
	responseModel?: unknown,
): unknown {
	return {
		type: "custom",
		customType: "usage_breakdown",
		data: {
			schemaVersion: 1,
			model,
			...(responseModel === undefined ? {} : { responseModel }),
			provider,
			timestamp: 1,
			stopReason: "stop",
			usage: { input, cacheRead, cacheWrite, output },
			measured: false,
			charsPerToken: null,
			input: [],
			output: [],
		},
	}
}

function record(id: string, sessionFile?: string, overrides?: Record<string, unknown>): unknown {
	return {
		type: "custom",
		customType: "subagents:record",
		data: {
			id,
			type: "Reviewer",
			status: "completed",
			...(sessionFile === undefined ? {} : { sessionFile }),
			...overrides,
		},
	}
}

async function writeLog(path: string, entries: unknown[]): Promise<void> {
	await writeFile(
		path,
		`${entries.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("\n")}\n`,
	)
}

describe("listSubagentRuns", () => {
	it("keeps first-appearance order and the last record for each id", () => {
		const runs = listSubagentRuns([
			record("a", undefined, { type: "First", description: "old", status: "running" }),
			record("b", "b.jsonl"),
			{ type: "custom", customType: "subagents:record", data: { type: "Missing id" } },
			record("a", "latest.jsonl", { type: "Last", description: "new", status: "completed" }),
			record("c", undefined, { type: "", status: "", description: "", sessionFile: "" }),
		])

		expect(runs.map((run) => run.id)).toEqual(["a", "b", "c"])
		expect(runs[0]).toEqual({
			id: "a",
			type: "Last",
			description: "new",
			status: "completed",
			sessionFile: "latest.jsonl",
		})
		expect(runs[2]).toEqual({
			id: "c",
			type: "Agent",
			description: undefined,
			status: "unknown",
			sessionFile: undefined,
		})
	})
})

describe("collectSubagentUsage", () => {
	it("rejects an already cancelled read before opening a file", async () => {
		const controller = new AbortController()
		const reason = new Error("stop reading")
		controller.abort(reason)

		await expect(
			collectSubagentUsage([record("a", join(tmpdir(), "unused.jsonl"))], {
				baseDir: undefined,
				signal: controller.signal,
			}),
		).rejects.toBe(reason)
		expect(open).not.toHaveBeenCalled()
	})

	it("sums input-side, cache-read, and output tokens per run and overall", async () => {
		const directory = await temporaryDirectory()
		const first = join(directory, "first.jsonl")
		const second = join(directory, "second.jsonl")
		await writeLog(first, [usageEntry(100, 20, 5, 10), usageEntry(50, 5, 0, 7)])
		await writeLog(second, [usageEntry(30, 4, 6, 9)])

		const totals = await collectSubagentUsage([record("a", first), record("b", second)], { baseDir: undefined })

		expect(totals.runs).toMatchObject([
			{ id: "a", readable: true, calls: 2, input: 180, cacheRead: 25, output: 17 },
			{ id: "b", readable: true, calls: 1, input: 40, cacheRead: 4, output: 9 },
		])
		expect(totals).toMatchObject({ calls: 3, input: 220, cacheRead: 29, output: 26, unreadable: 0 })
	})

	it("marks missing, absent, and non-JSONL logs unreadable without rejecting", async () => {
		const directory = await temporaryDirectory()
		const totals = await collectSubagentUsage(
			[
				record("none"),
				record("missing", join(directory, "missing.jsonl")),
				record("wrong-extension", join(directory, "run.txt")),
			],
			{ baseDir: undefined },
		)

		expect(totals.runs).toMatchObject([
			{ readable: false, calls: 0, input: 0, cacheRead: 0, output: 0, models: [] },
			{ readable: false, calls: 0, input: 0, cacheRead: 0, output: 0, models: [] },
			{ readable: false, calls: 0, input: 0, cacheRead: 0, output: 0, models: [] },
		])
		expect(totals).toMatchObject({ calls: 0, input: 0, cacheRead: 0, output: 0, unreadable: 3 })
	})

	it("ignores broken lines and other schema versions and clamps invalid usage fields", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "damaged.jsonl")
		const oldSchema = usageEntry(1000, 100, 100, 100) as {
			data: { schemaVersion: number }
		}
		oldSchema.data.schemaVersion = 2
		await writeLog(file, [
			usageEntry(10, 2, 3, 4),
			'{"customType":"usage_breakdown"',
			oldSchema,
			{
				type: "custom",
				customType: "usage_breakdown",
				data: {
					schemaVersion: 1,
					usage: { input: 1000, cacheRead: 100, cacheWrite: 100, output: 100 },
				},
			},
			{
				type: "custom",
				customType: "usage_breakdown",
				data: {
					schemaVersion: 1,
					usage: { input: -50, cacheRead: 5, cacheWrite: 1, output: "bad" },
					input: [],
					output: [],
				},
			},
		])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined })

		expect(totals).toMatchObject({ calls: 2, input: 21, cacheRead: 7, output: 4, unreadable: 0 })
	})

	it("clamps token counts above the maximum safe integer to zero", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "huge.jsonl")
		await writeLog(file, [usageEntry(1e308)])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined })

		expect(totals).toMatchObject({ calls: 1, input: 0, cacheRead: 0, output: 0, unreadable: 0 })
		expect(Number.isFinite(totals.input)).toBe(true)
		expect(Number.isFinite(totals.cacheRead)).toBe(true)
		expect(Number.isFinite(totals.output)).toBe(true)
	})

	it("includes nested subagent tokens in the run that started them", async () => {
		const directory = await temporaryDirectory()
		const child = join(directory, "child.jsonl")
		const parent = join(directory, "parent.jsonl")
		await writeLog(child, [usageEntry(20, 2, 0, 3)])
		await writeLog(parent, [usageEntry(5, 1, 0, 2), record("child", child)])

		const totals = await collectSubagentUsage([record("parent", parent)], { baseDir: undefined })

		expect(totals.runs[0]).toMatchObject({ readable: true, calls: 2, input: 28, cacheRead: 3, output: 5 })
		expect(totals).toMatchObject({ calls: 2, input: 28, cacheRead: 3, output: 5 })
	})

	it("reads a log that names itself only once", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "loop.jsonl")
		await writeLog(file, [usageEntry(7), record("self", file)])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined })

		expect(totals).toMatchObject({ calls: 1, input: 7, unreadable: 0 })
	})

	it("does not count logs beyond the maximum nesting depth", async () => {
		const directory = await temporaryDirectory()
		const files = Array.from({ length: MAX_SUBAGENT_DEPTH + 1 }, (_, index) =>
			join(directory, `level-${index + 1}.jsonl`),
		)
		for (const [index, file] of files.entries()) {
			const entries = [usageEntry(index + 1)]
			if (index + 1 < files.length) entries.push(record(`level-${index + 2}`, files[index + 1]))
			await writeLog(file, entries)
		}

		const totals = await collectSubagentUsage([record("level-1", files[0])], { baseDir: undefined })

		expect(totals).toMatchObject({ calls: MAX_SUBAGENT_DEPTH, input: 6, unreadable: 1 })
	})

	it("does not report an already-read log as unreadable at the depth limit", async () => {
		const directory = await temporaryDirectory()
		const files = Array.from({ length: MAX_SUBAGENT_DEPTH }, (_, index) =>
			join(directory, `loop-level-${index + 1}.jsonl`),
		)
		for (const [index, file] of files.entries()) {
			const next = files[index + 1] ?? files[0]
			await writeLog(file, [usageEntry(index + 1), record(`loop-level-${index + 2}`, next)])
		}

		const totals = await collectSubagentUsage([record("level-1", files[0])], { baseDir: undefined })

		expect(totals).toMatchObject({ calls: MAX_SUBAGENT_DEPTH, input: 6, unreadable: 0 })
	})

	it("counts a shared log once and gives the second run readable zeros", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "shared.jsonl")
		await writeLog(file, [usageEntry(10, 2, 1, 4)])

		const totals = await collectSubagentUsage([record("a", file), record("b", file)], { baseDir: undefined })

		expect(totals.runs).toMatchObject([
			{ readable: true, calls: 1, input: 13, cacheRead: 2, output: 4 },
			{ readable: true, calls: 0, input: 0, cacheRead: 0, output: 0 },
		])
		expect(totals).toMatchObject({ calls: 1, input: 13, cacheRead: 2, output: 4, unreadable: 0 })
	})

	it("marks every run unreadable when they name the same missing file", async () => {
		const directory = await temporaryDirectory()
		const missing = join(directory, "missing.jsonl")

		const totals = await collectSubagentUsage([record("a", missing), record("b", missing)], { baseDir: undefined })

		expect(totals.runs).toMatchObject([
			{ id: "a", readable: false, nestedUnreadable: 0 },
			{ id: "b", readable: false, nestedUnreadable: 0 },
		])
		expect(totals.unreadable).toBe(2)
	})

	it("normalizes path spellings before counting a readable log once", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "shared.jsonl")
		const alternate = join(directory, "nested", "..", "shared.jsonl")
		await writeLog(file, [usageEntry(10, 2, 1, 4)])

		const totals = await collectSubagentUsage([record("a", file), record("b", alternate)], { baseDir: undefined })

		expect(totals.runs).toMatchObject([
			{ readable: true, calls: 1, input: 13, cacheRead: 2, output: 4 },
			{ readable: true, calls: 0, input: 0, cacheRead: 0, output: 0 },
		])
		expect(totals).toMatchObject({ calls: 1, input: 13, unreadable: 0 })
	})

	it("counts a log named directly and through a symbolic link only once", async ({ skip }) => {
		const directory = await temporaryDirectory()
		const file = join(directory, "shared.jsonl")
		const linked = join(directory, "linked.jsonl")
		await writeLog(file, [usageEntry(10, 2, 1, 4)])
		try {
			await symlink(file, linked)
		} catch {
			skip()
		}

		const totals = await collectSubagentUsage([record("a", file), record("b", linked)], { baseDir: undefined })

		expect(totals.runs).toMatchObject([
			{ readable: true, calls: 1, input: 13, cacheRead: 2, output: 4 },
			{ readable: true, calls: 0, input: 0, cacheRead: 0, output: 0 },
		])
		expect(totals).toMatchObject({ calls: 1, input: 13, cacheRead: 2, output: 4, unreadable: 0 })
	})

	it("marks directories and logs above the byte limit unreadable", async () => {
		const directory = await temporaryDirectory()
		const directoryLog = join(directory, "directory.jsonl")
		const oversizedLog = join(directory, "oversized.jsonl")
		await mkdir(directoryLog)
		await writeLog(oversizedLog, [usageEntry(10)])

		const totals = await collectSubagentUsage([record("directory", directoryLog), record("large", oversizedLog)], {
			baseDir: undefined,
			maxLogBytes: 8,
		})

		expect(totals.runs).toMatchObject([{ readable: false }, { readable: false }])
		expect(totals.unreadable).toBe(2)
	})

	it("marks logs unreadable when they would exceed the total byte budget", async () => {
		const directory = await temporaryDirectory()
		const first = join(directory, "first.jsonl")
		const second = join(directory, "second.jsonl")
		await writeLog(first, [usageEntry(10)])
		await writeLog(second, [usageEntry(20)])
		const firstSize = (await stat(first)).size

		const totals = await collectSubagentUsage([record("first", first), record("second", second)], {
			baseDir: undefined,
			maxTotalBytes: firstSize,
		})

		expect(totals.runs).toMatchObject([
			{ id: "first", readable: true, calls: 1, input: 10 },
			{ id: "second", readable: false, calls: 0, input: 0 },
		])
		expect(totals).toMatchObject({ calls: 1, input: 10, unreadable: 1 })
	})

	it("discards a log whose streaming read exceeds the total byte budget", async () => {
		const directory = await temporaryDirectory()
		const first = join(directory, "first.jsonl")
		const second = join(directory, "second.jsonl")
		await writeLog(first, [usageEntry(10)])
		await writeLog(second, [usageEntry(20)])
		const firstSize = (await stat(first)).size
		const secondSize = (await stat(second)).size

		const totals = await collectSubagentUsage([record("first", first), record("second", second)], {
			baseDir: undefined,
			maxTotalBytes: firstSize + secondSize,
			maxStreamTotalBytes: firstSize,
		})

		expect(totals.runs).toMatchObject([
			{ id: "first", readable: true, calls: 1, input: 10 },
			{ id: "second", readable: false, calls: 0, input: 0 },
		])
		expect(totals).toMatchObject({ calls: 1, input: 10, unreadable: 1 })
	})

	it("discards a log whose streaming read exceeds the per-file byte limit", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "growing.jsonl")
		await writeLog(file, [usageEntry(10)])

		const totals = await collectSubagentUsage([record("a", file)], {
			baseDir: undefined,
			maxStreamBytes: 8,
		})

		expect(totals.runs).toMatchObject([{ readable: false, calls: 0, input: 0 }])
		expect(totals).toMatchObject({ calls: 0, input: 0, unreadable: 1 })
	})

	it("reports nested runs whose session files are missing or absent", async () => {
		const directory = await temporaryDirectory()
		const parent = join(directory, "parent.jsonl")
		await writeLog(parent, [
			usageEntry(7, 2, 1, 3),
			record("missing", join(directory, "missing.jsonl")),
			record("remote"),
		])

		const totals = await collectSubagentUsage([record("parent", parent)], { baseDir: undefined })

		expect(totals.runs[0]).toMatchObject({
			readable: true,
			calls: 1,
			input: 10,
			cacheRead: 2,
			output: 3,
			nestedUnreadable: 2,
		})
		expect(totals).toMatchObject({ calls: 1, input: 10, cacheRead: 2, output: 3, unreadable: 2 })
	})

	it("resolves nested relative paths against the containing log directory", async () => {
		const directory = await temporaryDirectory()
		const logs = join(directory, "logs")
		await mkdir(logs)
		const parent = join(logs, "parent.jsonl")
		await writeLog(join(logs, "child.jsonl"), [usageEntry(12)])
		await writeLog(parent, [usageEntry(5), record("child", "child.jsonl")])

		const totals = await collectSubagentUsage([record("parent", parent)], { baseDir: directory })

		expect(totals.runs[0]).toMatchObject({ readable: true, calls: 2, input: 17, nestedUnreadable: 0 })
		expect(totals.unreadable).toBe(0)
	})

	it("limits distinct opened files without charging repeated paths against the limit", async () => {
		const directory = await temporaryDirectory()
		const files = [join(directory, "first.jsonl"), join(directory, "second.jsonl"), join(directory, "third.jsonl")]
		for (const [index, file] of files.entries()) await writeLog(file, [usageEntry(index + 1)])

		const totals = await collectSubagentUsage(
			[record("first", files[0]), record("second", files[1]), record("repeat", files[0]), record("third", files[2])],
			{ baseDir: undefined, maxFiles: 2 },
		)

		expect(totals.runs).toMatchObject([
			{ id: "first", readable: true, input: 1 },
			{ id: "second", readable: true, input: 2 },
			{ id: "repeat", readable: true, input: 0 },
			{ id: "third", readable: false, input: 0 },
		])
		expect(totals).toMatchObject({ calls: 2, input: 3, unreadable: 1 })
	})

	it("resolves relative paths against baseDir and requires baseDir for parent runs", async () => {
		const directory = await temporaryDirectory()
		await writeLog(join(directory, "relative.jsonl"), [usageEntry(12)])

		const readable = await collectSubagentUsage([record("a", "relative.jsonl")], { baseDir: directory })
		const unreadable = await collectSubagentUsage([record("a", "relative.jsonl")], { baseDir: undefined })

		expect(readable).toMatchObject({ calls: 1, input: 12, unreadable: 0 })
		expect(unreadable.runs[0]).toMatchObject({ readable: false, calls: 0, input: 0 })
		expect(unreadable.unreadable).toBe(1)
	})

	it("records model ids once in first-appearance order", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "models.jsonl")
		await writeLog(file, [usageEntry(1, 0, 0, 0, "a"), usageEntry(1, 0, 0, 0, "a"), usageEntry(1, 0, 0, 0, "b")])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined })

		expect(totals.runs[0]?.models).toEqual(["a", "b"])
	})

	it("records the serving model rather than the chosen model", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "routed-models.jsonl")
		await writeLog(file, [usageEntry(1, 0, 0, 0, "chosen", KIMCHI_PROVIDER_ID, "served")])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined })

		expect(totals.runs[0]?.models).toEqual(["served"])
		expect(totals.runs[0]?.models).not.toContain("chosen")
	})

	it("adds nested models after the parent run's own models", async () => {
		const directory = await temporaryDirectory()
		const child = join(directory, "model-child.jsonl")
		const parent = join(directory, "model-parent.jsonl")
		await writeLog(child, [usageEntry(1, 0, 0, 0, "c")])
		await writeLog(parent, [usageEntry(1, 0, 0, 0, "a"), record("child", child)])

		const totals = await collectSubagentUsage([record("parent", parent)], { baseDir: undefined })

		expect(totals.runs[0]?.models).toEqual(["a", "c"])
	})

	it("does not add a missing model id or change unpriced-model reporting", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "missing-model.jsonl")
		const entry = usageEntry(1) as { data: { model?: unknown } }
		entry.data.model = undefined
		await writeLog(file, [entry])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined }, new Map())

		expect(totals.runs[0]?.models).toEqual([])
		expect(totals).toMatchObject({ unpricedCalls: 1, unpricedModels: ["unknown"] })
	})

	it("prices readable runs and counts calls without a list price", async () => {
		const prices: PriceList = new Map([["priced-model", { input: 0.002, cachedInput: 0.001, output: 0.004 }]])
		const directory = await temporaryDirectory()
		const file = join(directory, "priced.jsonl")
		await writeLog(file, [usageEntry(10, 2, 1, 3, "priced-model", KIMCHI_PROVIDER_ID), usageEntry(20, 0, 0, 1)])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined }, prices)
		const withoutPrices = await collectSubagentUsage([record("a", file)], { baseDir: undefined }, undefined)

		expect(totals.runs[0]?.cost).toBeCloseTo(0.036, 12)
		expect(totals.runs[0]?.unpricedCalls).toBe(1)
		expect(totals).toMatchObject({ calls: 2, unpricedCalls: 1 })
		expect(totals.cost).toBeCloseTo(0.036, 12)
		expect(withoutPrices.runs[0]).toMatchObject({ cost: 0, unpricedCalls: 2 })
		expect(withoutPrices).toMatchObject({ cost: 0, unpricedCalls: 2 })
	})

	it("prices a routed subagent call by the model that served it", async () => {
		const prices: PriceList = new Map([["priced-model", { input: 0.002, cachedInput: 0.001, output: 0.004 }]])
		const directory = await temporaryDirectory()
		const file = join(directory, "routed.jsonl")
		await writeLog(file, [usageEntry(10, 2, 1, 3, "auto", KIMCHI_PROVIDER_ID, "priced-model")])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined }, prices)

		expect(totals.runs[0]?.cost).toBeCloseTo(0.036, 12)
		expect(totals).toMatchObject({ unpricedCalls: 0, unpricedModels: [] })
	})

	it("falls back to the chosen subagent model when the serving spelling is unlisted", async () => {
		const prices: PriceList = new Map([["alpha", { input: 0.002, cachedInput: 0.001, output: 0.004 }]])
		const directory = await temporaryDirectory()
		const file = join(directory, "routed-fallback.jsonl")
		await writeLog(file, [usageEntry(10, 2, 1, 3, "alpha", KIMCHI_PROVIDER_ID, "alpha-2026-01-01")])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined }, prices)

		expect(totals.runs[0]?.cost).toBeCloseTo(0.036, 12)
		expect(totals).toMatchObject({ unpricedCalls: 0, unpricedModels: [] })
	})

	it("names the serving model when a routed subagent call has no list price", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "routed-unlisted.jsonl")
		await writeLog(file, [usageEntry(10, 0, 0, 0, "alpha", KIMCHI_PROVIDER_ID, "alpha-2026-01-01")])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined }, new Map())

		expect(totals).toMatchObject({ unpricedCalls: 1, unpricedModels: ["alpha-2026-01-01"] })
	})

	it("uses the chosen subagent model when there is no response model", async () => {
		const directory = await temporaryDirectory()
		const file = join(directory, "auto.jsonl")
		await writeLog(file, [usageEntry(10, 0, 0, 0, "auto", KIMCHI_PROVIDER_ID)])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined }, new Map())

		expect(totals).toMatchObject({ unpricedCalls: 1, unpricedModels: ["auto"] })
	})

	it("cleans and deduplicates unpriced model names from nested runs", async () => {
		const directory = await temporaryDirectory()
		const child = join(directory, "child.jsonl")
		const parent = join(directory, "parent.jsonl")
		await writeLog(child, [
			usageEntry(1, 0, 0, 0, "missing-two", KIMCHI_PROVIDER_ID),
			usageEntry(1, 0, 0, 0, "missing-one", KIMCHI_PROVIDER_ID),
		])
		await writeLog(parent, [
			usageEntry(1, 0, 0, 0, "\x1b[31mmissing-one\n", KIMCHI_PROVIDER_ID),
			usageEntry(1, 0, 0, 0, "missing-one", KIMCHI_PROVIDER_ID),
			record("child", child),
		])

		const totals = await collectSubagentUsage([record("parent", parent)], { baseDir: undefined }, new Map())

		expect(totals.runs[0]?.unpricedModels).toEqual(["missing-one", "missing-two"])
		expect(totals.unpricedModels).toEqual(["missing-one", "missing-two"])
	})

	it("tracks cache writes only on priced calls, including nested runs", async () => {
		const prices: PriceList = new Map([["priced-model", { input: 0.002, cachedInput: 0.001, output: 0.004 }]])
		const directory = await temporaryDirectory()
		const child = join(directory, "priced-child.jsonl")
		const parent = join(directory, "unpriced-parent.jsonl")
		const unpricedOnly = join(directory, "unpriced-only.jsonl")
		await writeLog(child, [usageEntry(1, 0, 2, 0, "priced-model", KIMCHI_PROVIDER_ID)])
		await writeLog(parent, [usageEntry(1, 0, 7, 0, "unlisted-model", KIMCHI_PROVIDER_ID), record("child", child)])
		await writeLog(unpricedOnly, [usageEntry(1, 0, 7, 0, "unlisted-model", KIMCHI_PROVIDER_ID)])

		const totals = await collectSubagentUsage([record("parent", parent)], { baseDir: undefined }, prices)
		const unpriced = await collectSubagentUsage([record("unpriced", unpricedOnly)], { baseDir: undefined }, prices)

		expect(totals.runs[0]?.cacheWritesAsInput).toBe(true)
		expect(totals.cacheWritesAsInput).toBe(true)
		expect(unpriced.cacheWritesAsInput).toBe(false)
	})

	it.each([
		undefined,
		null,
		42,
		{ id: "priced-model" },
	])("continues pricing a log after an entry whose model is %j", async (model) => {
		const prices: PriceList = new Map([["priced-model", { input: 0.002, cachedInput: 0.001, output: 0.004 }]])
		const directory = await temporaryDirectory()
		const file = join(directory, "damaged-model.jsonl")
		await writeLog(file, [
			usageEntry(20, 0, 0, 1, model, KIMCHI_PROVIDER_ID),
			usageEntry(10, 0, 0, 2, "priced-model", KIMCHI_PROVIDER_ID),
		])

		const totals = await collectSubagentUsage([record("a", file)], { baseDir: undefined }, prices)

		expect(totals).toMatchObject({ calls: 2, input: 30, output: 3, unpricedCalls: 1, unreadable: 0 })
		expect(totals.cost).toBeCloseTo(0.028, 12)
	})

	it("cleans escape sequences and line breaks from labels and descriptions", async () => {
		const totals = await collectSubagentUsage(
			[record("a", undefined, { type: "\x1b[31mReviewer\n", description: "Check\x1b[31m\ncode" })],
			{ baseDir: undefined },
		)

		expect(totals.runs[0]).toMatchObject({ label: "Reviewer", description: "Check code" })
	})
})
