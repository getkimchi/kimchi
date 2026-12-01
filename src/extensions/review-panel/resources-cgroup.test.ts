import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir, totalmem } from "node:os"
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

it("ignores the cgroup v1 unlimited sentinel", () => {
	const dir = sandbox("cgroup-v1-unlimited-")
	mkdirSync(join(dir, "memory"))
	writeFileSync(join(dir, "memory", "memory.limit_in_bytes"), "9223372036854771712\n")
	expect(readReviewResources(dir).memoryBytes).toBe(totalmem())
})
