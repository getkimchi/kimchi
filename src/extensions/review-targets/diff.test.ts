import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ensureReviewDiff, materializeReviewDiff, REVIEW_DIFF_FILENAME } from "./diff.js"
import { GitCommandError, gitBytes } from "./git.js"
import type { ResolvedReviewScope, ResolvedReviewTarget } from "./types.js"

vi.mock("./git.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./git.js")>()
	return { ...actual, gitBytes: vi.fn() }
})

const temporaryDirectories: string[] = []

function patchResult(patch: string) {
	return { stdout: Buffer.from(patch), exitCode: 0, stderr: "" }
}

function targetFor(contextDir: string, diff?: ResolvedReviewScope["diff"]): ResolvedReviewTarget {
	return {
		scope: {
			kind: "branch",
			refs: { branch: "head", base: "base", resolvedBase: "base", head: "head" },
			includeWorkingTree: false,
			baseSource: "explicit",
			pinned: { baseSha: "a".repeat(40), headSha: "b".repeat(40), tipSha: "b".repeat(40) },
			headKind: "commit",
			dirty: false,
			files: { changed: 1, anchorable: 1, unanchorable: 0 },
			anchorSource: "local",
			checkoutPath: join(contextDir, "checkout"),
			contextDir,
			commentableLinesPath: join(contextDir, "commentable-lines.json"),
			diff,
			limitations: [],
		},
		cleanup: async () => {},
	}
}

async function contextDirectory(name: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), `kimchi-review-diff-${name}-`))
	temporaryDirectories.push(directory)
	return directory
}

describe("pinned review diff artifacts", () => {
	beforeEach(() => {
		vi.mocked(gitBytes).mockReset()
		vi.mocked(gitBytes).mockResolvedValue(patchResult("regenerated\n"))
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
	})

	it("falls back to a complete default-context patch only when function context exceeds the output cap", async () => {
		const contextDir = await contextDirectory("overflow")
		const overflow = new GitCommandError(["diff"], 1, "", {
			cause: Object.assign(new Error("stdout maxBuffer length exceeded"), {
				code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
			}),
		})
		vi.mocked(gitBytes).mockRejectedValueOnce(overflow).mockResolvedValueOnce(patchResult("default context\n"))

		const target = await materializeReviewDiff(targetFor(contextDir))

		expect(target.scope.diff).toMatchObject({
			path: join(contextDir, REVIEW_DIFF_FILENAME),
			byteSize: Buffer.byteLength("default context\n"),
			format: "default",
			sha256: createHash("sha256").update("default context\n").digest("hex"),
		})
		expect(target.scope.limitations).toContainEqual({
			code: "diff_reduced_context",
			message: "Function-context output exceeded the Git cap; the complete default-context patch is provided instead.",
		})
		expect(vi.mocked(gitBytes)).toHaveBeenCalledTimes(2)
		expect(vi.mocked(gitBytes).mock.calls[0]?.[1]).toContain("--function-context")
		expect(vi.mocked(gitBytes).mock.calls[0]?.[1]).toContain("--unified=3")
		expect(vi.mocked(gitBytes).mock.calls[1]?.[1]).not.toContain("--function-context")
		expect(vi.mocked(gitBytes).mock.calls[1]?.[1]).toContain("--unified=3")
		await expect(readFile(join(contextDir, REVIEW_DIFF_FILENAME), "utf8")).resolves.toBe("default context\n")
	})

	it("reuses an intact artifact without running Git", async () => {
		const contextDir = await contextDirectory("intact")
		const patch = "intact\n"
		const path = join(contextDir, REVIEW_DIFF_FILENAME)
		await writeFile(path, patch)
		const target = targetFor(contextDir, {
			path,
			byteSize: Buffer.byteLength(patch),
			lineCount: 1,
			format: "function-context",
			sha256: createHash("sha256").update(patch).digest("hex"),
		})

		await expect(ensureReviewDiff(target)).resolves.toBe(target)
		expect(vi.mocked(gitBytes)).not.toHaveBeenCalled()
	})

	it("regenerates missing, size-mismatched, same-size-modified, and symlink artifacts", async () => {
		for (const scenario of ["missing", "size", "same-size", "symlink"] as const) {
			const contextDir = await contextDirectory(scenario)
			await mkdir(contextDir, { recursive: true })
			const path = join(contextDir, REVIEW_DIFF_FILENAME)
			const original = "original\n"
			if (scenario === "size") await writeFile(path, "a different length\n")
			if (scenario === "same-size") await writeFile(path, "tampered\n")
			if (scenario === "symlink") {
				const destination = join(contextDir, "elsewhere.patch")
				await writeFile(destination, original)
				await symlink(destination, path)
			}
			const target = targetFor(contextDir, {
				path,
				byteSize: Buffer.byteLength(original),
				lineCount: 1,
				format: "function-context",
				sha256: createHash("sha256").update(original).digest("hex"),
			})

			const regenerated = await ensureReviewDiff(target)

			expect(regenerated.scope.diff?.byteSize).toBe(Buffer.byteLength("regenerated\n"))
			await expect(readFile(path, "utf8")).resolves.toBe("regenerated\n")
			expect((await lstat(path)).isSymbolicLink()).toBe(false)
		}
		expect(vi.mocked(gitBytes)).toHaveBeenCalledTimes(4)
	})
})
