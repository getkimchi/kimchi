import { randomUUID } from "node:crypto"
import { open, rename, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

/** Atomically replace one coordinator-owned artifact in the validated review context directory. */
export async function writeReviewContextFile(
	contextDir: string,
	filename: string,
	contents: string | Buffer,
): Promise<string> {
	const destination = join(contextDir, filename)
	const temporary = join(dirname(destination), `.${basename(destination)}.${process.pid}.${randomUUID()}.tmp`)
	let handle: Awaited<ReturnType<typeof open>> | undefined
	try {
		handle = await open(temporary, "wx", 0o600)
		await handle.writeFile(contents)
		await handle.sync()
		await handle.close()
		handle = undefined
		await rename(temporary, destination)
		return destination
	} finally {
		await handle?.close().catch(() => {})
		await rm(temporary, { force: true }).catch(() => {})
	}
}
