import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir, totalmem } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { readReviewResources, reviewConcurrencyForResources } from "./resources.js"

const GiB = 1024 ** 3
const directories: string[] = []

function sandbox(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix))
	directories.push(directory)
	return directory
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it("uses a cgroup v1 memory limit", () => {
	const dir = sandbox("cgroup-v1-")
	mkdirSync(join(dir, "memory"))
	writeFileSync(join(dir, "memory", "memory.limit_in_bytes"), String(2 * GiB))
	expect(reviewConcurrencyForResources(readReviewResources(dir), 5).slotCount).toBe(2)
})

it("never reports more memory than the host has", () => {
	const dir = sandbox("cgroup-v2-")
	writeFileSync(join(dir, "memory.max"), String(1024 * GiB))
	expect(readReviewResources(dir).memoryBytes).toBeLessThanOrEqual(totalmem())
})

it("reads a nested cgroup v2 memory limit", () => {
	const dir = sandbox("cgroup-v2-nested-")
	mkdirSync(join(dir, "sandbox"))
	writeFileSync(join(dir, "sandbox", "memory.max"), String(2 * GiB))
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "0::/sandbox\n")
	expect(readReviewResources(dir, membership).memoryBytes).toBe(2 * GiB)
})

it("keeps scanning after an unlimited direct v2 memory value", () => {
	const dir = sandbox("cgroup-v2-direct-unlimited-")
	writeFileSync(join(dir, "memory.max"), "max\n")
	mkdirSync(join(dir, "sandbox"))
	const nestedMemory = Math.max(1, Math.floor(totalmem() / 2))
	writeFileSync(join(dir, "sandbox", "memory.max"), String(nestedMemory))
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "0::/sandbox\n")

	expect(readReviewResources(dir, membership).memoryBytes).toBe(nestedMemory)
})

it("keeps scanning after an unlimited direct v2 CPU quota", () => {
	const dir = sandbox("cgroup-v2-cpu-direct-unlimited-")
	writeFileSync(join(dir, "cpu.max"), "max 100000\n")
	mkdirSync(join(dir, "sandbox"))
	const nestedCpus = availableParallelism() + 1
	writeFileSync(join(dir, "sandbox", "cpu.max"), `${nestedCpus * 100000} 100000\n`)
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "0::/sandbox\n")

	expect(readReviewResources(dir, membership).cpus).toBe(nestedCpus)
})

it("reads a nested cgroup v1 memory limit below the memory controller", () => {
	const dir = sandbox("cgroup-v1-nested-")
	mkdirSync(join(dir, "memory", "sandbox"), { recursive: true })
	writeFileSync(join(dir, "memory", "sandbox", "memory.limit_in_bytes"), String(2 * GiB))
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "2:memory:/sandbox\n")

	expect(readReviewResources(dir, membership).memoryBytes).toBe(2 * GiB)
})

it("uses the smaller nested v2 memory limit", () => {
	const dir = sandbox("cgroup-v2-memory-minimum-")
	mkdirSync(join(dir, "sandbox"))
	const nestedMemory = Math.max(1, Math.floor(totalmem() / 4))
	writeFileSync(join(dir, "memory.max"), String(nestedMemory * 2))
	writeFileSync(join(dir, "sandbox", "memory.max"), String(nestedMemory))
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "0::/sandbox\n")

	expect(readReviewResources(dir, membership).memoryBytes).toBe(nestedMemory)
})

it("uses the smaller nested v2 CPU limit", () => {
	const dir = sandbox("cgroup-v2-cpu-minimum-")
	mkdirSync(join(dir, "sandbox"))
	writeFileSync(join(dir, "cpu.max"), "400000 100000\n")
	writeFileSync(join(dir, "sandbox", "cpu.max"), "200000 100000\n")
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "0::/sandbox\n")

	expect(readReviewResources(dir, membership).cpus).toBe(2)
})

it("uses the smaller nested v1 memory limit", () => {
	const dir = sandbox("cgroup-v1-memory-minimum-")
	mkdirSync(join(dir, "memory", "sandbox"), { recursive: true })
	const nestedMemory = Math.max(1, Math.floor(totalmem() / 4))
	writeFileSync(join(dir, "memory", "memory.limit_in_bytes"), String(nestedMemory * 2))
	writeFileSync(join(dir, "memory", "sandbox", "memory.limit_in_bytes"), String(nestedMemory))
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "2:memory:/sandbox\n")

	expect(readReviewResources(dir, membership).memoryBytes).toBe(nestedMemory)
})

it("ignores the cgroup v1 unlimited sentinel", () => {
	const dir = sandbox("cgroup-v1-unlimited-")
	mkdirSync(join(dir, "memory"))
	writeFileSync(join(dir, "memory", "memory.limit_in_bytes"), "9223372036854771712\n")
	expect(readReviewResources(dir).memoryBytes).toBe(totalmem())
})

it("uses v2 memory and CPU limits from an intermediate ancestor", () => {
	const dir = sandbox("cgroup-v2-intermediate-")
	writeFileSync(join(dir, "memory.max"), "max\n")
	writeFileSync(join(dir, "cpu.max"), "max 100000\n")
	mkdirSync(join(dir, "kubepods.slice", "pod.slice"), { recursive: true })
	const nestedMemory = Math.max(1, Math.min(2 * GiB, totalmem()))
	writeFileSync(join(dir, "kubepods.slice", "pod.slice", "memory.max"), String(nestedMemory))
	writeFileSync(join(dir, "kubepods.slice", "pod.slice", "cpu.max"), "200000 100000\n")
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "0::/kubepods.slice/pod.slice/ctr.scope\n")

	expect(readReviewResources(dir, membership)).toEqual({ cpus: 2, memoryBytes: nestedMemory })
})

it("uses a v1 memory limit from an intermediate ancestor", () => {
	const dir = sandbox("cgroup-v1-intermediate-")
	mkdirSync(join(dir, "memory", "kubepods.slice", "pod.slice"), { recursive: true })
	writeFileSync(join(dir, "memory", "memory.limit_in_bytes"), "9223372036854771712\n")
	const nestedMemory = Math.max(1, Math.min(2 * GiB, totalmem()))
	writeFileSync(join(dir, "memory", "kubepods.slice", "pod.slice", "memory.limit_in_bytes"), String(nestedMemory))
	const membership = join(dir, "self.cgroup")
	writeFileSync(membership, "2:memory:/kubepods.slice/pod.slice/ctr.scope\n")

	expect(readReviewResources(dir, membership).memoryBytes).toBe(nestedMemory)
})
