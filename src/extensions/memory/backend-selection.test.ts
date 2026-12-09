import { describe, expect, it, vi } from "vitest"
import {
	describeMemoryBackendSelection,
	hasActiveMemoryBackend,
	MemoryRuntimeGeneration,
	resolveMemoryBackendSelection,
} from "./backend-selection.js"

const ALL_OFF = { localEnabled: false, remoteEnabled: false, processEnabled: true, remoteCapable: true }

describe("resolveMemoryBackendSelection", () => {
	it("keeps Local as the default selection", () => {
		const selection = resolveMemoryBackendSelection({ ...ALL_OFF, localEnabled: true })
		expect(selection).toMatchObject({ kind: "local", reason: "selected" })
		expect(hasActiveMemoryBackend(selection)).toBe(true)
	})

	it("selects Remote only when its resource is on and the transport is capable", () => {
		expect(resolveMemoryBackendSelection({ ...ALL_OFF, remoteEnabled: true })).toMatchObject({
			kind: "remote",
			reason: "selected",
		})
	})

	it("returns no backend when nothing is enabled", () => {
		expect(resolveMemoryBackendSelection(ALL_OFF)).toMatchObject({ kind: "none", reason: "disabled" })
		expect(hasActiveMemoryBackend(resolveMemoryBackendSelection(ALL_OFF))).toBe(false)
	})

	it("refuses to pick a winner when both backends are enabled", () => {
		const selection = resolveMemoryBackendSelection({ ...ALL_OFF, localEnabled: true, remoteEnabled: true })
		expect(selection).toMatchObject({ kind: "none", reason: "conflict" })
	})

	it("lets the process kill switch win over every resource state", () => {
		for (const localEnabled of [true, false]) {
			for (const remoteEnabled of [true, false]) {
				expect(
					resolveMemoryBackendSelection({ localEnabled, remoteEnabled, processEnabled: false, remoteCapable: true }),
				).toMatchObject({ kind: "none", reason: "process-disabled" })
			}
		}
	})

	it("never falls back to Local and does not report a Remote conflict to an incapable client", () => {
		const selection = resolveMemoryBackendSelection({
			...ALL_OFF,
			localEnabled: true,
			remoteEnabled: true,
			remoteCapable: false,
		})
		expect(selection.kind).toBe("none")
		// Capability is checked before the conflict: this client cannot represent
		// Remote at all, so telling it to resolve a Remote conflict leaks a
		// surface it never opted into.
		expect(selection.reason).toBe("capability-required")
	})

	it("requires capability for a Remote-only selection", () => {
		expect(resolveMemoryBackendSelection({ ...ALL_OFF, remoteEnabled: true, remoteCapable: false })).toMatchObject({
			kind: "none",
			reason: "capability-required",
		})
	})

	it("keeps Local working for an incapable transport when Remote is off", () => {
		expect(resolveMemoryBackendSelection({ ...ALL_OFF, localEnabled: true, remoteCapable: false })).toMatchObject({
			kind: "local",
			reason: "selected",
		})
	})
})

describe("describeMemoryBackendSelection", () => {
	it("states an unreachable Remote store is not empty", () => {
		const text = describeMemoryBackendSelection({
			kind: "none",
			reason: "unavailable",
			localEnabled: false,
			remoteEnabled: true,
		})
		expect(text).toContain("not an empty store")
	})

	it("warns that a conflict leaves no active backend", () => {
		const text = describeMemoryBackendSelection({
			kind: "none",
			reason: "conflict",
			localEnabled: true,
			remoteEnabled: true,
		})
		expect(text).toContain("no memory backend is active")
	})
})

describe("MemoryRuntimeGeneration", () => {
	it("invalidates late results from an older generation", async () => {
		const generation = new MemoryRuntimeGeneration()
		const stale = generation.current()
		generation.next()
		const read = vi.fn()
		await generation.readIfCurrent(stale, read)
		expect(read).not.toHaveBeenCalled()
	})

	it("suppresses a read that settles after its generation was bumped", async () => {
		const generation = new MemoryRuntimeGeneration()
		const current = generation.current()
		const late = await generation.readIfCurrent(current, async () => {
			generation.next()
			return "stale"
		})
		// The caller sees undefined, so it cannot apply the stale value.
		expect(late).toBeUndefined()
		expect(await generation.readIfCurrent(current, () => "stale")).toBeUndefined()
	})

	it("blocks a commit when the generation advanced during the read", async () => {
		const generation = new MemoryRuntimeGeneration()
		const current = generation.current()
		await generation.readIfCurrent(current, async () => {
			generation.next()
		})
		const commit = vi.fn()
		expect(generation.commitIfCurrent(current, commit)).toBe(false)
		expect(commit).not.toHaveBeenCalled()
	})

	it("commits while the generation is still current", () => {
		const generation = new MemoryRuntimeGeneration()
		const commit = vi.fn()
		expect(generation.commitIfCurrent(generation.current(), commit)).toBe(true)
		expect(commit).toHaveBeenCalledTimes(1)
	})

	it("advances monotonically so pause/resume never reuses an epoch", () => {
		const generation = new MemoryRuntimeGeneration()
		expect(generation.next()).toBe(1)
		expect(generation.next()).toBe(2)
		expect(generation.isCurrent(1)).toBe(false)
		expect(generation.isCurrent(2)).toBe(true)
	})
})
