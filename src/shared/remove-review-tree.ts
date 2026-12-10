import type { Stats } from "node:fs"
import { chmod, lstat, readdir, rm } from "node:fs/promises"
import { join } from "node:path"

const WRITABLE_RETRY_CODES = new Set(["EACCES", "EPERM", "ENOTEMPTY"])

async function makeDirectoriesOwnerAccessible(path: string): Promise<void> {
	let metadata: Stats
	try {
		metadata = await lstat(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		throw error
	}
	if (metadata.isSymbolicLink() || !metadata.isDirectory()) return
	await chmod(path, metadata.mode | 0o700)
	let entries: string[]
	try {
		entries = await readdir(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		throw error
	}
	for (const entry of entries) await makeDirectoriesOwnerAccessible(join(path, entry))
}

/** Remove a review-owned tree, repairing inaccessible directory modes after a failed plain removal. */
export async function removeReviewTree(path: string): Promise<void> {
	try {
		await rm(path, { recursive: true, force: true })
		return
	} catch (error) {
		if (!WRITABLE_RETRY_CODES.has((error as NodeJS.ErrnoException).code ?? "")) throw error
	}
	await makeDirectoriesOwnerAccessible(path)
	await rm(path, { recursive: true, force: true })
}
