import { type ChildProcess, fork } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { stripExpectedNodeSqliteWarning } from "../review-submit/process-test-utils.js"
import { updateReviewJson, withReviewFileLock } from "./output.js"

const PROCESS_ENTRY = fileURLToPath(new URL("./output-lock-process.ts", import.meta.url))

describe("review output synchronization", () => {
	let root: string
	let path: string
	let children: Array<{ child: ChildProcess; done: Promise<void> }>

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "review-output-lock-"))
		path = join(root, "state", "panel.json")
		mkdirSync(dirname(path), { recursive: true })
		children = []
	})

	afterEach(async () => {
		for (const { child, done } of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
			await done.catch(() => {})
		}
		rmSync(root, { recursive: true, force: true })
	})

	function start(mode: "merge" | "hold"): { holding: Promise<void>; done: Promise<void> } {
		let stderr = ""
		const child = fork(PROCESS_ENTRY, [path, mode, "11000"], {
			execArgv: ["--import", "tsx"],
			silent: true,
		})
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += String(chunk)
		})
		const holding = new Promise<void>((resolve, reject) => {
			child.on("message", (message: { type?: string }) => {
				if (message.type === "holding") resolve()
			})
			child.once("error", reject)
		})
		const done = new Promise<void>((resolve, reject) => {
			child.once("error", reject)
			child.once("close", (code) => {
				if (code === 0 && !stripExpectedNodeSqliteWarning(stderr)) resolve()
				else reject(new Error(`Shared-state child failed (code ${code}): ${stderr}`))
			})
		})
		children.push({ child, done })
		void done.catch(() => {})
		return { holding, done }
	}

	it("preserves all 50 parallel read-merge-write updates", async () => {
		const updates = Array.from({ length: 50 }, () =>
			updateReviewJson(path, (current) => ({ count: ((current as { count?: number } | undefined)?.count ?? 0) + 1 })),
		)
		await Promise.all(updates)
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ count: 50 })
	})

	it("preserves updates from independent OS processes writing the same state", async () => {
		const writers = Array.from({ length: 4 }, () => start("merge"))
		await Promise.all(writers.map(({ done }) => done))
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ count: 4 })
	})

	it("does not steal a live holder during a stall longer than the old stale threshold", {
		timeout: 30_000,
	}, async () => {
		const holder = start("hold")
		await holder.holding
		const startedAt = Date.now()
		const waiting = updateReviewJson(path, (current) => {
			const fields = current as { writers?: unknown[] } | undefined
			return { writers: [...(fields?.writers ?? []), "contender"] }
		})
		await expect(waiting).rejects.toMatchObject({ name: "ReviewFileLockError" })
		expect(Date.now() - startedAt).toBeLessThan(11_000)
		await holder.done
		await updateReviewJson(path, (current) => {
			const fields = current as { writers?: string[] } | undefined
			return { writers: [...(fields?.writers ?? []), "retry"] }
		})
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ writers: ["held", "retry"] })
	})

	it("rejects nested writes for one output root instead of deadlocking", async () => {
		await expect(
			withReviewFileLock(path, async () => {
				await Promise.race([
					withReviewFileLock(path, async () => {}),
					new Promise<void>((resolve) => setTimeout(resolve, 30)),
				])
			}),
		).rejects.toMatchObject({ name: "WriterLockReentryError" })
	})

	it("rejects reentry into a different root", async () => {
		await expect(
			withReviewFileLock(path, async () => {
				await withReviewFileLock(join(root, "other", "nested.json"), async () => {})
			}),
		).rejects.toMatchObject({ name: "WriterLockReentryError" })
	})

	it("preserves typed parse failure and releases the writer lock for a subsequent repair", async () => {
		const corrupt = '{"unterminated":'
		writeFileSync(path, corrupt)
		await expect(updateReviewJson(path, () => ({ replacement: true }))).rejects.toMatchObject({
			name: "ReviewStateParseError",
			code: "EINVALIDREVIEWJSON",
			message: expect.stringContaining(path),
			cause: expect.any(SyntaxError),
		})
		expect(readFileSync(path, "utf8")).toBe(corrupt)
		// Simulate explicit operator repair rather than silently recovering bad state.
		writeFileSync(path, '{"repaired":true}')
		await updateReviewJson(path, (current) => ({
			...((current as Record<string, unknown> | undefined) ?? {}),
			subsequent: true,
		}))
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ repaired: true, subsequent: true })
	})
})
