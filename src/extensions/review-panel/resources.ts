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

interface CgroupMembership {
	v2Path?: string
	v1MemoryPath?: string
}

function readCgroupMembership(path: string): CgroupMembership {
	const membership: CgroupMembership = {}
	try {
		for (const line of readFileSync(path, "utf8").split("\n")) {
			const [hierarchy, controllers, relative] = line.trim().split(":", 3)
			if (hierarchy === "0" && controllers === "") membership.v2Path = relative
			if (controllers?.split(",").includes("memory")) membership.v1MemoryPath = relative
		}
	} catch {
		// Non-Linux hosts and restricted procfs use direct files/host resources.
	}
	return membership
}

function nestedCgroupFile(cgroupDir: string, relative: string | undefined, filename: string): string | undefined {
	if (!relative) return undefined
	const parts = relative.split("/").filter(Boolean)
	if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) return undefined
	return join(cgroupDir, ...parts, filename)
}

function readCgroupMemory(paths: readonly string[]): number | undefined {
	let minimum: number | undefined
	for (const path of paths) {
		try {
			const value = readFileSync(path, "utf8").trim()
			if (value === "max") continue
			const bytes = Number(value)
			// v1 reports PAGE_COUNTER_MAX rather than "max" when unlimited.
			if (bytes >= 2 ** 60) continue
			if (Number.isFinite(bytes) && bytes > 0) minimum = Math.min(minimum ?? bytes, bytes)
		} catch {
			// Try the next direct/nested representation.
		}
	}
	return minimum
}

function readCgroupCpus(paths: readonly string[]): number | undefined {
	let minimum: number | undefined
	for (const path of paths) {
		try {
			const [quotaValue, periodValue] = readFileSync(path, "utf8").trim().split(/\s+/)
			if (quotaValue === "max") continue
			const quota = Number(quotaValue)
			const period = Number(periodValue)
			if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
				const cpus = Math.max(1, Math.ceil(quota / period))
				minimum = Math.min(minimum ?? cpus, cpus)
			}
		} catch {
			// Try the nested representation when a cgroup namespace is absent.
		}
	}
	return minimum
}

export function readReviewResources(
	cgroupDir = "/sys/fs/cgroup",
	selfCgroupFile = "/proc/self/cgroup",
): ReviewResources {
	const membership = readCgroupMembership(selfCgroupFile)
	const v2Memory = nestedCgroupFile(cgroupDir, membership.v2Path, "memory.max")
	const v1Memory = nestedCgroupFile(join(cgroupDir, "memory"), membership.v1MemoryPath, "memory.limit_in_bytes")
	const v2Cpu = nestedCgroupFile(cgroupDir, membership.v2Path, "cpu.max")
	const memoryLimit = readCgroupMemory([
		join(cgroupDir, "memory.max"),
		...(v2Memory ? [v2Memory] : []),
		join(cgroupDir, "memory", "memory.limit_in_bytes"),
		...(v1Memory ? [v1Memory] : []),
	])
	return {
		cpus: readCgroupCpus([join(cgroupDir, "cpu.max"), ...(v2Cpu ? [v2Cpu] : [])]) ?? availableParallelism(),
		memoryBytes: Math.min(memoryLimit ?? totalmem(), totalmem()),
	}
}
