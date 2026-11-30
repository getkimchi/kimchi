import { readFileSync } from "node:fs"
import { availableParallelism, totalmem } from "node:os"
import { join } from "node:path"

export interface ReviewResources {
	cpus: number
	memoryBytes: number
}

/** Budget 1 GiB per parallel lens, while always retaining one slot. */
export function reviewConcurrencyForResources(
	resources: ReviewResources,
	lensCount: number,
): { slotCount: number; reason: string } {
	const memorySlots = Math.max(1, Math.floor(resources.memoryBytes / 1024 ** 3))
	const slotCount = Math.max(1, Math.min(lensCount, memorySlots))
	return {
		slotCount,
		reason: `Resource default: ${slotCount} slot(s) from min(${lensCount} selected lenses, ${memorySlots} memory slots at 1 GiB each).`,
	}
}

function readCgroupMemory(cgroupDir: string): number | undefined {
	try {
		const value = readFileSync(join(cgroupDir, "memory.max"), "utf8").trim()
		if (value === "max") return undefined
		const bytes = Number(value)
		return Number.isFinite(bytes) && bytes > 0 ? bytes : undefined
	} catch {
		return undefined
	}
}

function readCgroupCpus(cgroupDir: string): number | undefined {
	try {
		const [quotaValue, periodValue] = readFileSync(join(cgroupDir, "cpu.max"), "utf8").trim().split(/\s+/)
		if (quotaValue === "max") return undefined
		const quota = Number(quotaValue)
		const period = Number(periodValue)
		return Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0
			? Math.max(1, Math.ceil(quota / period))
			: undefined
	} catch {
		return undefined
	}
}

export function readReviewResources(cgroupDir = "/sys/fs/cgroup"): ReviewResources {
	return {
		cpus: readCgroupCpus(cgroupDir) ?? availableParallelism(),
		memoryBytes: readCgroupMemory(cgroupDir) ?? totalmem(),
	}
}
