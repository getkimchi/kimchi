import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { removeReviewTree } from "./remove-review-tree.js"

describe("removeReviewTree", () => {
	it.skipIf(process.platform === "win32")(
		"retries nested unreadable and unsearchable directories without following symlinks out of the tree",
		async () => {
			const sandbox = await mkdtemp(join(tmpdir(), "remove-review-tree-"))
			const tree = join(sandbox, "tree")
			const readOnly = join(tree, "pkg", "mod", "cache", "download")
			const noAccess = join(readOnly, "nested", "no-access")
			const outside = join(sandbox, "outside")
			await mkdir(noAccess, { recursive: true })
			await mkdir(outside)
			await writeFile(join(noAccess, "module.zip"), "module content")
			await writeFile(join(outside, "preserved.txt"), "outside content")
			await symlink(outside, join(tree, "outside-link"), "dir")
			await chmod(noAccess, 0o000)
			await chmod(readOnly, 0o400)
			await chmod(outside, 0o555)

			try {
				await removeReviewTree(tree)

				await expect(lstat(tree)).rejects.toMatchObject({ code: "ENOENT" })
				await expect(readFile(join(outside, "preserved.txt"), "utf8")).resolves.toBe("outside content")
				expect((await lstat(outside)).mode & 0o777).toBe(0o555)
			} finally {
				await chmod(readOnly, 0o755).catch(() => {})
				await chmod(noAccess, 0o755).catch(() => {})
				await chmod(outside, 0o755)
				await rm(sandbox, { recursive: true, force: true })
			}
		},
	)
})
