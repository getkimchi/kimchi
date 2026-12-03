import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir, totalmem } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resolveReviewPanel } from "./lenses.js"
import { readReviewResources, reviewConcurrencyForResources } from "./resources.js"

const GiB = 1024 ** 3

describe("review resources", () => {
	let cgroupDir: string

	beforeEach(() => {
		cgroupDir = mkdtempSync(join(tmpdir(), "review-resources-"))
	})

	afterEach(() => {
		rmSync(cgroupDir, { recursive: true, force: true })
	})

	it("uses cgroup v2 CPU and memory limits", () => {
		writeFileSync(join(cgroupDir, "cpu.max"), "150000 100000\n")
		writeFileSync(join(cgroupDir, "memory.max"), `${2 * GiB}\n`)

		expect(readReviewResources(cgroupDir)).toEqual({ cpus: 2, memoryBytes: 2 * GiB })
	})

	it("ignores unlimited cgroup values and uses host resources", () => {
		writeFileSync(join(cgroupDir, "cpu.max"), "max 100000\n")
		writeFileSync(join(cgroupDir, "memory.max"), "max\n")

		expect(readReviewResources(cgroupDir)).toEqual({ cpus: availableParallelism(), memoryBytes: totalmem() })
	})

	it("uses host resources when cgroup files are missing", () => {
		expect(readReviewResources(cgroupDir)).toEqual({ cpus: availableParallelism(), memoryBytes: totalmem() })
	})

	it.each([
		{
			name: "runs the default panel together with sufficient memory",
			cpus: 8,
			memoryBytes: 16 * GiB,
			lensCount: 4,
			slotCount: 4,
		},
		{
			name: "runs two lenses on a 1 CPU / 2 GiB sandbox",
			cpus: 1,
			memoryBytes: 2 * GiB,
			lensCount: 4,
			slotCount: 2,
		},
		{
			name: "uses each additional GiB above 2 GiB",
			cpus: 8,
			memoryBytes: 3 * GiB,
			lensCount: 4,
			slotCount: 3,
		},
		{
			name: "retains one slot below 1 GiB",
			cpus: 1,
			memoryBytes: GiB - 1,
			lensCount: 4,
			slotCount: 1,
		},
		{
			name: "caps slots at the selected lens count",
			cpus: 8,
			memoryBytes: 16 * GiB,
			lensCount: 2,
			slotCount: 2,
		},
	])("derives concurrency when it $name", ({ cpus, memoryBytes, lensCount, slotCount }) => {
		const decision = reviewConcurrencyForResources({ cpus, memoryBytes }, lensCount)
		expect(decision.slotCount).toBe(slotCount)
		expect(decision.reason).toContain(`${slotCount} slot`)
		expect(decision.reason).toContain("1 GiB")
		expect(decision.reason).not.toContain("CPU")
	})

	it("keeps explicit concurrency above resource-derived slots", () => {
		const selection = resolveReviewPanel({ concurrency: 3 }, { cpus: 1, memoryBytes: GiB })
		expect(selection.slotCount).toBe(3)
		expect(selection.concurrencyReason).toBe("Explicit --concurrency 3.")
	})
})
