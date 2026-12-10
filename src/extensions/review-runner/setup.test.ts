import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BashOperations } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_BASH_PROCESS_LIMIT_SECONDS } from "../bash-background/process-registry.js"
import {
	DEFAULT_REVIEW_SETUP_COMMAND_TIMEOUT_MS,
	isNormalizedReviewSetupCwd,
	normalizeReviewSetupCwd,
	replayReviewSetupRecipe,
	reviewSetupCommandTimeoutMs,
	reviewSetupLogPath,
} from "./setup.js"
import type { ReviewWorktree } from "./types.js"

describe("review setup cwd normalization", () => {
	it.each([
		{ cwd: "./packages/app", expected: "packages/app" },
		{ cwd: "packages//app/", expected: "packages/app" },
		{ cwd: ".", expected: "." },
		{ cwd: "./", expected: "." },
		{ cwd: undefined, expected: "." },
	])("normalizes $cwd to $expected", ({ cwd, expected }) => {
		expect(normalizeReviewSetupCwd(cwd)).toBe(expected)
	})

	it.each(["..", "/outside"])("rejects non-normalized or unsafe cwd %s", (cwd) => {
		expect(isNormalizedReviewSetupCwd(cwd)).toBe(false)
	})
})

describe("review setup replay", () => {
	let sandbox: string
	let worktree: ReviewWorktree

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "review-setup-replay-"))
		worktree = {
			id: "spec",
			kind: "reviewer",
			revision: "head",
			path: join(sandbox, "checkout"),
			scratchDir: join(sandbox, "scratch"),
			pinnedSha: "head",
		}
		mkdirSync(worktree.path, { recursive: true })
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
		rmSync(sandbox, { recursive: true, force: true })
	})

	it("runs commands sequentially at resolved relative cwd and captures their output", async () => {
		const calls: Array<{ command: string; cwd: string }> = []
		const operations: BashOperations = {
			exec: async (command, cwd, options) => {
				calls.push({ command, cwd })
				options.onData(Buffer.from(`output:${command}\n`))
				return { exitCode: 0 }
			},
		}
		mkdirSync(join(worktree.path, "packages/app"), { recursive: true })

		const result = await replayReviewSetupRecipe(
			worktree,
			[
				{ command: "install-locked", cwd: "." },
				{ command: "build-needed", cwd: "packages/app" },
			],
			{ headroomMs: 0, operations },
		)

		expect(result).toEqual({
			status: "prepared",
			reason: "Coordinator replay succeeded on attempt 1.",
			logPath: reviewSetupLogPath(worktree),
		})
		expect(calls).toEqual([
			{ command: "install-locked", cwd: realpathSync(worktree.path) },
			{ command: "build-needed", cwd: realpathSync(join(worktree.path, "packages/app")) },
		])
		expect(readFileSync(result.logPath, "utf8")).toContain("output:install-locked")
		expect(readFileSync(result.logPath, "utf8")).toContain("output:build-needed")
	})

	it("allows exact device sink redirects during replay", async () => {
		const commands = [
			"pnpm install --frozen-lockfile >/dev/null 2>&1",
			"npm ci &>/dev/null",
			"cmd 2>/dev/null",
			"cmd >/dev/stdout",
			"cmd 2>/dev/stderr",
			"cmd >/dev/fd/1",
		]
		const exec = vi.fn(async () => ({ exitCode: 0 }))

		const result = await replayReviewSetupRecipe(
			worktree,
			commands.map((command) => ({ command, cwd: "." })),
			{ headroomMs: 0, operations: { exec } },
		)

		expect(result.status).toBe("prepared")
		expect(exec).toHaveBeenCalledTimes(commands.length)
	})

	it.each([
		"pnpm install >/tmp/x",
		"pnpm install >/dev/sda",
	])("rejects the non-sink absolute redirect in %s", async (command) => {
		const exec = vi.fn(async () => ({ exitCode: 0 }))
		const result = await replayReviewSetupRecipe(worktree, [{ command, cwd: "." }], {
			headroomMs: 0,
			operations: { exec },
		})

		expect(result).toMatchObject({
			status: "failed",
			reason: expect.stringMatching(/output redirect.*assigned worktree/i),
		})
		expect(exec).not.toHaveBeenCalled()
	})

	it("rejects an absolute redirect before replay into either worker's roots", async () => {
		const orchestratorScratch = join(sandbox, "orchestrator-scratch")
		mkdirSync(orchestratorScratch)
		const destination = join(orchestratorScratch, "install.log")
		const command = `pnpm install --frozen-lockfile > ${destination} 2>&1`
		const exec = vi.fn(async () => ({ exitCode: 0 }))

		for (const id of ["spec", "standards"]) {
			const worker = {
				...worktree,
				id,
				path: join(sandbox, id, "checkout"),
				scratchDir: join(sandbox, id, "scratch"),
			}
			mkdirSync(worker.path, { recursive: true })
			const result = await replayReviewSetupRecipe(worker, [{ command, cwd: "." }], {
				headroomMs: 0,
				operations: { exec },
			})

			expect(result).toMatchObject({
				status: "failed",
				reason: expect.stringMatching(/output redirect.*assigned worktree/i),
			})
		}
		expect(exec).not.toHaveBeenCalled()
		expect(existsSync(destination)).toBe(false)
	})

	it.each([
		'pnpm install > "$HOME/escaped.txt"',
		"pnpm install > ~/escaped.txt",
		"pnpm install > ../escaped.txt",
		"pnpm install >> ../escaped.txt",
		"pnpm install >| ../escaped.txt",
		"pnpm install >& ../escaped.txt",
		"pnpm install &> ../escaped.txt",
		"pnpm install &>> ../escaped.txt",
		'pnpm install > "$(pwd)/escaped.txt"',
		"pnpm install > ${TMPDIR}/escaped.txt",
		"pnpm install > *.log",
		"sh -c 'printf nested > /tmp/review-setup-nested-escape.txt'",
		"sh.exe -c 'printf nested > ../escaped.txt'",
		"bash.exe -c 'printf nested > ../escaped.txt'",
		"bash5.2 -c 'printf nested > ../escaped.txt'",
		"eval 'printf nested > ~/escaped.txt'",
		"command eval 'printf nested > ../escaped.txt'",
		"/usr/bin/env -S 'sh -c \"printf nested > ../escaped.txt\"'",
		"/usr/bin/env --split-string='sh -c \"printf nested > ../escaped.txt\"'",
	])("rejects the out-of-worktree or dynamic setup redirect spelling %s", async (command) => {
		const exec = vi.fn(async () => ({ exitCode: 0 }))
		const result = await replayReviewSetupRecipe(worktree, [{ command, cwd: "." }], {
			headroomMs: 0,
			operations: { exec },
		})

		expect(result).toMatchObject({
			status: "failed",
			reason: expect.stringMatching(/output redirect.*assigned worktree/i),
		})
		expect(exec).not.toHaveBeenCalled()
	})

	it("rejects symlinked redirect files and missing suffixes below an escaping parent", async () => {
		const outside = join(sandbox, "outside")
		mkdirSync(outside)
		const outsideFile = join(outside, "existing.log")
		writeFileSync(outsideFile, "outside")
		symlinkSync(outsideFile, join(worktree.path, "linked.log"))
		symlinkSync(outside, join(worktree.path, "linked-parent"))
		const exec = vi.fn(async () => ({ exitCode: 0 }))

		for (const target of [join(worktree.path, "linked.log"), join(worktree.path, "linked-parent/new.log")]) {
			const result = await replayReviewSetupRecipe(worktree, [{ command: `pnpm install > ${target}`, cwd: "." }], {
				headroomMs: 0,
				operations: { exec },
			})
			expect(result.status).toBe("failed")
			expect(result.reason).toMatch(/output redirect.*assigned worktree/i)
		}
		expect(exec).not.toHaveBeenCalled()
	})

	it("revalidates redirect ancestors before every replay attempt", async () => {
		const outside = join(sandbox, "outside")
		mkdirSync(outside)
		const linkedParent = join(worktree.path, "linked-parent")
		const exec = vi.fn(async (command: string) => {
			if (command === "stage-symlink" && !existsSync(linkedParent)) symlinkSync(outside, linkedParent, "dir")
			return { exitCode: 0 }
		})

		const result = await replayReviewSetupRecipe(
			worktree,
			[
				{ command: "stage-symlink", cwd: "." },
				{ command: "printf escaped > linked-parent/escaped.txt", cwd: "." },
			],
			{ headroomMs: 0, operations: { exec } },
		)

		expect(result.status).toBe("failed")
		expect(exec.mock.calls.map(([command]) => command)).toEqual(["stage-symlink", "stage-symlink"])
		expect(existsSync(join(outside, "escaped.txt"))).toBe(false)
	})

	it("rejects an absolute destination even when it resolves inside this worktree", async () => {
		const exec = vi.fn(async () => ({ exitCode: 0 }))
		const command = `cmd >> ${join(worktree.path, "absolute-inside.log")}`

		const result = await replayReviewSetupRecipe(worktree, [{ command, cwd: "." }], {
			headroomMs: 0,
			operations: { exec },
		})

		expect(result).toMatchObject({
			status: "failed",
			reason: expect.stringMatching(/output redirect.*assigned worktree/i),
		})
		expect(exec).not.toHaveBeenCalled()
	})

	it("allows normalized relative destinations that remain inside the worktree", async () => {
		const commands = [
			"cmd > nested/../inside.log",
			"cmd >& descriptor-file.log",
			"sh -c 'printf nested > nested-inside.log'",
		]
		const exec = vi.fn(async () => ({ exitCode: 0 }))

		const result = await replayReviewSetupRecipe(
			worktree,
			commands.map((command) => ({ command, cwd: "." })),
			{ headroomMs: 0, operations: { exec } },
		)

		expect(result.status).toBe("prepared")
		expect(exec).toHaveBeenCalledTimes(commands.length)
	})

	it("retries the whole recipe once and reports success on the second attempt", async () => {
		let calls = 0
		const operations: BashOperations = {
			exec: async () => {
				calls += 1
				return { exitCode: calls === 1 ? 7 : 0 }
			},
		}

		const result = await replayReviewSetupRecipe(worktree, [{ command: "flaky-install", cwd: "." }], {
			headroomMs: 0,
			operations,
		})

		expect(calls).toBe(2)
		expect(result.status).toBe("prepared")
		expect(result.reason).toContain("attempt 2")
		expect(readFileSync(result.logPath, "utf8")).toContain("[retrying recipe once]")
	})

	it("marks the worktree failed after the retry also fails and preserves the log", async () => {
		const exec = vi.fn(async () => ({ exitCode: 9 }))
		const result = await replayReviewSetupRecipe(worktree, [{ command: "broken-build", cwd: "." }], {
			headroomMs: 0,
			operations: { exec },
		})

		expect(exec).toHaveBeenCalledTimes(2)
		expect(result).toMatchObject({ status: "failed", logPath: reviewSetupLogPath(worktree) })
		expect(result.reason).toContain("status 9")
		expect(result.reason).toContain("Retry also failed")
		expect(readFileSync(result.logPath, "utf8").split("[attempt 2 failed").length).toBe(2)
	})

	it("bounds each command by remaining deadline/headroom and times out with a retry", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(10_000)
		let markFirstExecStarted!: () => void
		let markSecondExecStarted!: () => void
		const firstExecStarted = new Promise<void>((resolve) => {
			markFirstExecStarted = resolve
		})
		const secondExecStarted = new Promise<void>((resolve) => {
			markSecondExecStarted = resolve
		})
		let execCount = 0
		const exec = vi.fn(
			async (_command: string, _cwd: string, options: { signal?: AbortSignal; onData: (data: Buffer) => void }) => {
				execCount += 1
				if (execCount === 1) markFirstExecStarted()
				if (execCount === 2) markSecondExecStarted()
				await new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }))
				return { exitCode: null }
			},
		)
		const deadline = Date.now() + DEFAULT_REVIEW_SETUP_COMMAND_TIMEOUT_MS + 7_000

		const resultPromise = replayReviewSetupRecipe(worktree, [{ command: "slow-install", cwd: "." }], {
			deadline,
			headroomMs: 2_000,
			operations: { exec },
		})
		await firstExecStarted
		await vi.advanceTimersByTimeAsync(DEFAULT_REVIEW_SETUP_COMMAND_TIMEOUT_MS)
		await secondExecStarted
		await vi.advanceTimersByTimeAsync(5_000)
		const result = await resultPromise

		expect(exec).toHaveBeenCalledTimes(2)
		for (const [, , options] of exec.mock.calls) expect(options.signal?.aborted).toBe(true)
		expect(result.status).toBe("failed")
		expect(result.reason).toContain("timed out after 5000 ms")
	})

	it("does not start a command when the deadline was already reached during setup logging", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(10_000)
		let markFirstWriteStarted!: () => void
		let releaseFirstWrite!: () => void
		const firstWriteStarted = new Promise<void>((resolve) => {
			markFirstWriteStarted = resolve
		})
		const firstWrite = new Promise<void>((resolve) => {
			releaseFirstWrite = resolve
		})
		let writeCount = 0
		const fakeLog = {
			write: vi.fn(async (_data: string | Uint8Array) => {
				writeCount += 1
				if (writeCount === 1) {
					markFirstWriteStarted()
					await firstWrite
				}
			}),
			close: vi.fn(async () => {}),
		}
		const exec = vi.fn(
			async (_command: string, _cwd: string, options: { signal?: AbortSignal; onData: (data: Buffer) => void }) => {
				await new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }))
				return { exitCode: null }
			},
		)

		const resultPromise = replayReviewSetupRecipe(worktree, [{ command: "slow-install", cwd: "." }], {
			deadline: Date.now() - 1,
			headroomMs: 0,
			operations: { exec },
			createLog: async () => fakeLog,
		})
		await firstWriteStarted
		await vi.advanceTimersByTimeAsync(2)
		releaseFirstWrite()
		const result = await resultPromise

		expect(exec).not.toHaveBeenCalled()
		expect(result.status).toBe("failed")
		expect(result.reason).toContain("timed out before starting")
		expect(fakeLog.write.mock.calls.map(([data]) => String(data)).join("")).not.toContain("[retrying recipe once]")
	})

	it("rejects a recipe cwd that resolves through a symlink outside the worktree", async () => {
		const outside = join(sandbox, "outside")
		mkdirSync(outside)
		symlinkSync(outside, join(worktree.path, "escape"), "dir")
		const escaped = join(outside, "escaped.txt")
		const operations: BashOperations = {
			exec: async (_command, cwd) => {
				writeFileSync(join(realpathSync(cwd), "escaped.txt"), "must not be written")
				return { exitCode: 0 }
			},
		}

		const result = await replayReviewSetupRecipe(worktree, [{ command: "probe", cwd: "escape" }], {
			headroomMs: 0,
			operations,
		})

		expect(result.status).toBe("failed")
		expect(result.reason).toContain("escapes its assigned worktree")
		expect(existsSync(escaped)).toBe(false)
	})

	it("records a log write failure instead of emitting an unhandled stream error", async () => {
		const fakeLog = {
			write: vi.fn(async () => {
				throw new Error("ENOSPC: fixture log write failed")
			}),
			close: vi.fn(async () => {}),
		}
		const operations: BashOperations = { exec: async () => ({ exitCode: 0 }) }
		const options = {
			headroomMs: 0,
			operations,
			createLog: async () => fakeLog,
		} as Parameters<typeof replayReviewSetupRecipe>[2]

		const result = await replayReviewSetupRecipe(worktree, [{ command: "install", cwd: "." }], options)

		expect(result.status).toBe("failed")
		expect(result.reason).toContain("ENOSPC")
		expect(fakeLog.close).toHaveBeenCalledOnce()
	})

	it("constructs the default lifecycle backend once for a retried recipe", async () => {
		let constructions = 0
		let executions = 0
		const options = {
			headroomMs: 0,
			deadline: Date.now() + 2_000,
			createOperations: () => {
				constructions += 1
				return {
					exec: async () => {
						executions += 1
						return { exitCode: executions === 1 ? 1 : 0 }
					},
				}
			},
		} as Parameters<typeof replayReviewSetupRecipe>[2]

		const result = await replayReviewSetupRecipe(
			worktree,
			[
				{ command: "exit 0", cwd: "." },
				{ command: "exit 0", cwd: "." },
			],
			options,
		)

		expect(constructions).toBe(1)
		expect(executions).toBe(3)
		expect(result.status).toBe("prepared")
	})

	it("closes replay stdin so a command reading to EOF cannot wait for input", {
		timeout: 5_000,
	}, async () => {
		const command = `node -e "process.stdin.on('end', () => process.exit(0)); process.stdin.resume(); setTimeout(() => process.exit(7), 1000).unref()"`
		const result = await replayReviewSetupRecipe(worktree, [{ command, cwd: "." }], {
			deadline: Date.now() + 2_000,
			headroomMs: 0,
		})

		expect(result.status).toBe("prepared")
	})

	it("honors the review abort without retrying", async () => {
		const controller = new AbortController()
		const exec = vi.fn(async () => {
			controller.abort(new Error("review cancelled"))
			return { exitCode: null }
		})

		const result = await replayReviewSetupRecipe(worktree, [{ command: "install", cwd: "." }], {
			headroomMs: 0,
			signal: controller.signal,
			operations: { exec },
		})

		expect(exec).toHaveBeenCalledTimes(1)
		expect(result).toMatchObject({ status: "failed", reason: "Review setup was aborted." })
	})
})

describe("review setup command timeout", () => {
	it("uses a bounded default without a deadline", () => {
		expect(reviewSetupCommandTimeoutMs(undefined, 5000, 1000)).toBe(DEFAULT_REVIEW_SETUP_COMMAND_TIMEOUT_MS)
		expect(DEFAULT_REVIEW_SETUP_COMMAND_TIMEOUT_MS).toBe(DEFAULT_BASH_PROCESS_LIMIT_SECONDS * 1000)
	})

	it("uses remaining deadline/headroom when it is tighter", () => {
		expect(reviewSetupCommandTimeoutMs(12_000, 2000, 1000)).toBe(9000)
		expect(reviewSetupCommandTimeoutMs(1000, 2000, 3000)).toBe(1)
	})
})
