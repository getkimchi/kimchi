import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest"
import {
	BACKGROUND_WORK_KINDS,
	type BackgroundAgentItem,
	type BackgroundProcessItem,
	type BackgroundWorkItem,
	type BackgroundWorkItemOf,
	type BackgroundWorkKind,
	type BackgroundWorkProvider,
	backgroundWorkLabel,
	type KindCounts,
	listBackgroundWork,
	registerBackgroundWorkProvider,
	type StopBackgroundWorkResult,
	stopBackgroundWork,
	UNNAMED_LABEL,
} from "./background-work.js"

const proc = (id: string): BackgroundProcessItem => ({ kind: "process", id, label: id })
const counts = (process = 0, agent = 0) => ({ process, agent })
const agent = (id: string): BackgroundAgentItem => ({ kind: "agent", id, label: id })

// Stopped items leave the list, like a real provider after a successful stop.
function provider<T extends BackgroundWorkItem>(items: T[]): BackgroundWorkProvider<T> {
	const stopped = new Set<string>()
	return {
		list: () => items.filter((item) => !stopped.has(item.id)),
		stop: vi.fn(async (ids) => {
			const done = items.filter((item) => ids.includes(item.id))
			for (const item of done) stopped.add(item.id)
			return { stopped: done.map((item) => item.id), stillStopping: [] }
		}),
	}
}

describe("background-work", () => {
	const cleanups: Array<() => void> = []
	const register = <K extends BackgroundWorkKind>(
		sessionId: string,
		kind: K,
		workProvider: BackgroundWorkProvider<BackgroundWorkItemOf<NoInfer<K>>>,
	) => {
		const unregister = registerBackgroundWorkProvider(sessionId, kind, workProvider)
		cleanups.push(unregister)
		return unregister
	}

	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup()
		vi.restoreAllMocks()
	})

	it("lists every kind", () => {
		expectTypeOf<(typeof BACKGROUND_WORK_KINDS)[number]>().toEqualTypeOf<BackgroundWorkKind>()
		expect(BACKGROUND_WORK_KINDS).toEqual(["process", "agent"])
	})

	it("accepts only providers that list items of the registered kind", () => {
		// Stop requests are routed by item kind, so a mismatch would send ids to the wrong provider.
		const mixed: BackgroundWorkItem[] = [proc("p1"), agent("a1")]
		const check = () => {
			// @ts-expect-error an agent item under the process kind
			registerBackgroundWorkProvider("s1", "process", provider([agent("a1")]))
			// @ts-expect-error items of any kind under the agent kind
			registerBackgroundWorkProvider("s1", "agent", provider(mixed))
			registerBackgroundWorkProvider("s1", "process", provider([proc("p1")]))
		}
		expectTypeOf(check).toBeFunction()
	})

	it("is empty and a no-op stop for an unknown session", async () => {
		expect(listBackgroundWork("missing")).toEqual([])
		await expect(stopBackgroundWork("missing", [proc("p1")])).resolves.toEqual({
			stopped: counts(0, 0),
			failed: counts(0, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
	})

	it("lists bash work before agent work, whatever the registration order", () => {
		register("s1", "agent", provider([agent("a1")]))
		register("s1", "process", provider([proc("p1"), proc("p2")]))
		expect(listBackgroundWork("s1").map((item) => item.id)).toEqual(["p1", "p2", "a1"])
		expect(listBackgroundWork("s2")).toEqual([])
	})

	it("sends each provider the ids of its kind and counts per kind", async () => {
		const bash = provider([proc("p1"), proc("p2")])
		const agents = provider([agent("a1")])
		register("s1", "process", bash)
		register("s1", "agent", agents)
		const items = [proc("p1"), proc("p2"), agent("a1")]
		await expect(stopBackgroundWork("s1", items)).resolves.toEqual({
			stopped: counts(2, 1),
			failed: counts(0, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
		expect(bash.stop).toHaveBeenCalledWith(["p1", "p2"])
		expect(agents.stop).toHaveBeenCalledWith(["a1"])
	})

	it("stops only the given items, not work that started later", async () => {
		const bash = provider([proc("p1"), proc("later")])
		register("s1", "process", bash)
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual({
			stopped: counts(1, 0),
			failed: counts(0, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
		expect(bash.stop).toHaveBeenCalledWith(["p1"])
	})

	it("does not call a provider with no items of its kind", async () => {
		const bash = provider([proc("p1")])
		const agents = provider([agent("a1")])
		register("s1", "process", bash)
		register("s1", "agent", agents)
		await expect(stopBackgroundWork("s1", [agent("a1")])).resolves.toEqual({
			stopped: counts(0, 1),
			failed: counts(0, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
		expect(bash.stop).not.toHaveBeenCalled()
	})

	it("keeps going when one provider throws and logs the error", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const agents = provider([agent("a1")])
		register("s1", "process", {
			list: () => {
				throw new Error("list boom")
			},
			stop: () => {
				throw new Error("stop boom")
			},
		})
		register("s1", "agent", agents)

		expect(listBackgroundWork("s1")).toEqual([agent("a1")])
		await expect(stopBackgroundWork("s1", [proc("p1"), agent("a1")])).resolves.toEqual({
			stopped: counts(0, 1),
			failed: counts(0, 0),
			stillStopping: counts(),
			unconfirmed: counts(1, 0),
		})
		expect(agents.stop).toHaveBeenCalledOnce()
		expect(error).toHaveBeenCalledTimes(3)
		expect(String(error.mock.calls[1][1])).toContain("stop boom")
	})

	it("counts a rejected stop's work that no longer runs as stopped", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		register("s1", "process", { list: () => [], stop: () => Promise.reject(new Error("nope")) })
		register("s1", "agent", provider([agent("a1"), agent("a2")]))
		await expect(stopBackgroundWork("s1", [proc("p1"), agent("a1"), agent("a2")])).resolves.toEqual({
			stopped: counts(1, 2),
			failed: counts(0, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
	})

	it("counts requested work that still runs after the stop as failed", async () => {
		register("s1", "process", {
			list: () => [proc("p1")],
			stop: vi.fn(async () => ({ stopped: [], stillStopping: [] })),
		})
		register("s1", "agent", provider([agent("a1")]))
		await expect(stopBackgroundWork("s1", [proc("p1"), agent("a1")])).resolves.toEqual({
			stopped: counts(0, 1),
			failed: counts(1, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
	})

	it("counts a rejected provider's still running items as failed", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		register("s1", "process", {
			list: () => [proc("p1"), proc("p2")],
			stop: () => Promise.reject(new Error("nope")),
		})
		await expect(stopBackgroundWork("s1", [proc("p1"), proc("p2")])).resolves.toEqual({
			stopped: counts(0, 0),
			failed: counts(2, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
	})

	it("does not count work that ended on its own as failed", async () => {
		register("s1", "process", { list: () => [], stop: vi.fn(async () => ({ stopped: [], stillStopping: [] })) })
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual({
			stopped: counts(0, 0),
			failed: counts(0, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
	})

	const boom = () => {
		throw new Error("list boom")
	}
	const only = (key: keyof StopBackgroundWorkResult, c: KindCounts) => ({
		stopped: counts(),
		failed: counts(),
		stillStopping: counts(),
		unconfirmed: counts(),
		[key]: c,
	})

	it("counts work as unconfirmed when the stop rejects and the re-list throws", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		register("s1", "process", { list: boom, stop: () => Promise.reject(new Error("nope")) })
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual(only("unconfirmed", counts(1, 0)))
		expect(error).toHaveBeenCalled()
	})

	it("counts work as unconfirmed when the stop skips it and the re-list throws", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		register("s1", "process", { list: boom, stop: async () => ({ stopped: [], stillStopping: [] }) })
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual(only("unconfirmed", counts(1, 0)))
	})

	it("keeps reported stops when the re-list throws", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		register("s1", "process", { list: boom, stop: async () => ({ stopped: ["p1"], stillStopping: [] }) })
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual(only("stopped", counts(1, 0)))
	})

	it("counts rejected-stop work that no longer runs as stopped", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		register("s1", "process", { list: () => [], stop: () => Promise.reject(new Error("nope")) })
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual(only("stopped", counts(1, 0)))
	})

	it("counts rejected-stop work that still runs as failed", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		register("s1", "process", { list: () => [proc("p1")], stop: () => Promise.reject(new Error("nope")) })
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual(only("failed", counts(1, 0)))
	})

	it("does not count work that ended on its own when the stop skipped it", async () => {
		register("s1", "process", { list: () => [], stop: async () => ({ stopped: [], stillStopping: [] }) })
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual(only("stopped", counts()))
	})

	it("does not count reported ids that were not requested", async () => {
		register("s1", "process", { list: () => [], stop: async () => ({ stopped: ["p1", "p9"], stillStopping: ["p8"] }) })
		await expect(stopBackgroundWork("s1", [proc("p1")])).resolves.toEqual(only("stopped", counts(1, 0)))
	})

	it("counts an id reported as stopped and still stopping as stopped only", async () => {
		register("s1", "agent", { list: () => [], stop: async () => ({ stopped: ["a1"], stillStopping: ["a1"] }) })
		await expect(stopBackgroundWork("s1", [agent("a1")])).resolves.toEqual(only("stopped", counts(0, 1)))
	})

	it("counts still-stopping ids from the report", async () => {
		register("s1", "agent", { list: () => [], stop: async () => ({ stopped: [], stillStopping: ["a1"] }) })
		await expect(stopBackgroundWork("s1", [agent("a1")])).resolves.toEqual(only("stillStopping", counts(0, 1)))
	})

	it("counts still-stopping ids even when the re-list throws", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		register("s1", "agent", { list: boom, stop: async () => ({ stopped: [], stillStopping: ["a1"] }) })
		await expect(stopBackgroundWork("s1", [agent("a1")])).resolves.toEqual(only("stillStopping", counts(0, 1)))
	})

	it("counts an item requested twice as one failure", async () => {
		register("s1", "process", {
			list: () => [proc("p1")],
			stop: vi.fn(async () => ({ stopped: [], stillStopping: [] })),
		})
		await expect(stopBackgroundWork("s1", [proc("p1"), proc("p1")])).resolves.toEqual({
			stopped: counts(0, 0),
			failed: counts(1, 0),
			stillStopping: counts(),
			unconfirmed: counts(),
		})
	})

	it("replaces a provider registered again under the same key", () => {
		register("s1", "process", provider([proc("old")]))
		register("s1", "process", provider([proc("new")]))
		expect(listBackgroundWork("s1").map((item) => item.id)).toEqual(["new"])
	})

	it("an old unregister does not remove a newer provider", () => {
		const unregisterOld = register("s1", "process", provider([proc("old")]))
		const unregisterNew = register("s1", "process", provider([proc("new")]))
		unregisterOld()
		expect(listBackgroundWork("s1").map((item) => item.id)).toEqual(["new"])
		unregisterNew()
		expect(listBackgroundWork("s1")).toEqual([])
	})

	it("builds one-line labels capped at 80 characters", () => {
		expect(backgroundWorkLabel("\n  npm run dev  \nmore")).toBe("npm run dev")
		const long = backgroundWorkLabel("x".repeat(200))
		expect(long).toHaveLength(80)
		expect(long.endsWith("…")).toBe(true)
		expect(backgroundWorkLabel("")).toBe("")
	})

	it("caps labels by display width without splitting emoji or wide characters", () => {
		// The 80th column falls inside the emoji, so it must go whole.
		expect(backgroundWorkLabel(`${"x".repeat(78)}😀 tail`)).toBe(`${"x".repeat(78)}…`)
		const cjk = backgroundWorkLabel("中".repeat(60))
		expect(visibleWidth(cjk)).toBeLessThanOrEqual(80)
		expect(cjk).toBe(`${"中".repeat(39)}…`)
	})

	it("strips terminal sequences and control characters from labels", () => {
		expect(backgroundWorkLabel("\x1b[2Jnpm\x1b[31m run\x1b[0m dev")).toBe("npm run dev")
		expect(backgroundWorkLabel("\x1b]52;c;aGVsbG8=\x07copy")).toBe("copy")
		expect(backgroundWorkLabel("\x1b]8;;https://x.test\x07link\x1b]8;;\x07")).toBe("link")
		expect(backgroundWorkLabel("a\tb\x00c")).toBe("a    bc")
		// A lone CR would move the cursor back over the label; treat it as a line break.
		expect(backgroundWorkLabel("  \rnpm run dev\rhidden")).toBe("npm run dev")
	})

	it("cleans labels from every provider before they are listed", () => {
		register(
			"s1",
			"process",
			provider([
				{ kind: "process", id: "p1", label: "\x1b[2Jnpm\x1b[31m run\x1b[0m dev" },
				{ kind: "process", id: "p2", label: "\x1b]52;c;aGVsbG8=\x07copy" },
				{ kind: "process", id: "p3", label: "  \rnpm run dev\rhidden" },
			]),
		)
		register(
			"s1",
			"agent",
			provider([
				{ kind: "agent", id: "a1", label: "a\tb\x00c" },
				{ kind: "agent", id: "a2", label: "\x1b[0m\x00" },
			]),
		)
		expect(listBackgroundWork("s1").map((item) => item.label)).toEqual([
			"npm run dev",
			"copy",
			"npm run dev",
			"a    bc",
			UNNAMED_LABEL,
		])
	})

	it("lists work with an empty or blank label as unnamed", () => {
		register(
			"s1",
			"process",
			provider([
				{ kind: "process", id: "p1", label: "" },
				{ kind: "process", id: "p2", label: " \n\t " },
			]),
		)
		expect(listBackgroundWork("s1").map((item) => item.label)).toEqual([UNNAMED_LABEL, UNNAMED_LABEL])
	})
})
