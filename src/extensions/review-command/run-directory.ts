import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { checkReviewDirectory } from "../review-submit/directory-safety.js"

export interface LocalReviewRunDirectory {
	runDir: string
	lockPath: string
}

export async function createLocalReviewRunDirectory(outputRoot: string): Promise<LocalReviewRunDirectory> {
	const checked = async (path: string) => {
		const result = await checkReviewDirectory(path, { isDefault: false, create: true })
		if (result.kind !== "ready") {
			throw new Error(
				`Review output directory ${path} is ${result.kind}${result.kind === "unsafe" ? `: ${result.reason}` : ""}`,
			)
		}
		return result.path
	}
	const ownedRoot = await checked(outputRoot)
	const runsRoot = await checked(join(ownedRoot, "runs"))
	const generatedId = `${new Date().toISOString().replace(/:/g, "-")}-${randomUUID()}`
	const runDir = join(runsRoot, generatedId)
	await mkdir(runDir)
	return { runDir, lockPath: join(ownedRoot, "active-review.json") }
}
