import { execFile, execFileSync, spawn } from "node:child_process"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createToolContext } from "../__mocks__/context.js"
import { cleanupReviewCommandEnvironment, REVIEW_COMMAND_ENVIRONMENT_TESTING } from "./boundary-environment.js"
import {
	createReviewBashToolDefinition,
	createReviewExecutionController,
	reviewLauncherEnvironment,
} from "./execution.js"
import {
	detectReviewNetworkBoundary,
	REVIEW_NETWORK_BOUNDARY_TESTING,
	type ReviewNetworkBoundary,
} from "./network-boundary.js"
import { withPreparationDescendantCleanup } from "./preparation-process.js"
import type { ReviewWorktree } from "./types.js"

function fixtureWorktree(root: string): ReviewWorktree {
	const base = {
		id: "boundary-test",
		kind: "reviewer",
		revision: "head",
		path: join(root, "checkout"),
		pinnedSha: "a".repeat(40),
		scratchDir: join(root, "scratch"),
		buildDir: join(root, "build"),
		cacheDir: join(root, "cache"),
		homeDir: join(root, "private-home"),
		gitAdminDir: join(root, "git-admin"),
	} as const
	for (const path of [base.path, base.scratchDir, base.buildDir, base.cacheDir, base.homeDir, base.gitAdminDir]) {
		mkdirSync(path, { recursive: true })
	}
	return {
		...base,
		env: {
			HOME: base.homeDir,
			TMPDIR: base.scratchDir,
			CUSTOM_REVIEW_VALUE: "private-custom-value",
			KIMCHI_REVIEW_WORKTREE: base.path,
			KIMCHI_REVIEW_SCRATCH_DIR: base.scratchDir,
		},
	}
}

function observedOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n")
}

describe("review boundary environment transport", () => {
	let root: string
	let worktree: ReviewWorktree

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "review-boundary-env-")))
		worktree = { ...fixtureWorktree(root), transportDir: join(root, "coordinator-env") }
	})

	afterEach(() => {
		vi.restoreAllMocks()
		for (const [command, path] of REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports) {
			if (path.startsWith(root)) cleanupReviewCommandEnvironment(command)
		}
		rmSync(root, { recursive: true, force: true })
	})

	async function executeBash(
		controller: ReturnType<typeof createReviewExecutionController>,
		command: string,
		toolCallId = "boundary-call",
	) {
		const tool = createReviewBashToolDefinition(controller)
		// A real tool invocation with ordinary local process operations.
		const result = await tool.execute(
			toolCallId,
			{ command, timeout: 15 },
			undefined,
			undefined,
			createToolContext({ cwd: worktree.path }),
		)
		return result
	}

	it("preserves the complete private environment on unwrapped headless execution", async () => {
		const controller = createReviewExecutionController({ mode: "headless", worktree })
		const result = await executeBash(
			controller,
			`node -e 'process.stdout.write(JSON.stringify({HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,CUSTOM:process.env.CUSTOM_REVIEW_VALUE,WORKTREE:process.env.KIMCHI_REVIEW_WORKTREE}))'`,
		)
		const resultData = JSON.parse(observedOutput(result))
		expect(resultData).toEqual({
			HOME: worktree.homeDir,
			TMPDIR: worktree.scratchDir,
			CUSTOM: "private-custom-value",
			WORKTREE: worktree.path,
		})
	})

	it("preserves private HOME and custom values after offline-unavailable approval", async () => {
		const controller = createReviewExecutionController({ mode: "local", worktree, networkBoundary: null })
		const approve = vi.fn(async (_request: unknown, _event: unknown) => "approved" as const)
		controller.bindApprover(approve)
		const result = await executeBash(
			controller,
			`node -e 'process.stdout.write(JSON.stringify({HOME:process.env.HOME,CUSTOM:process.env.CUSTOM_REVIEW_VALUE}))'`,
		)
		expect(JSON.parse(observedOutput(result))).toEqual({
			HOME: worktree.homeDir,
			CUSTOM: "private-custom-value",
		})
		expect(approve).toHaveBeenCalledOnce()
	})

	it("keeps approved direct installs inside private config and exposes custom values", async () => {
		writeFileSync(
			join(worktree.path, "package.json"),
			JSON.stringify({
				name: "private-boundary-fixture",
				version: "1.0.0",
				scripts: { preinstall: "node -e \"console.log('CUSTOM_REVIEW_VALUE='+process.env.CUSTOM_REVIEW_VALUE)\"" },
			}),
		)
		const controller = createReviewExecutionController({ mode: "local", worktree, networkBoundary: null })
		controller.bindApprover(async () => "approved")
		const result = await executeBash(controller, "npm install --package-lock=false && npm config get userconfig")
		const output = observedOutput(result)
		expect(output).toContain("CUSTOM_REVIEW_VALUE=private-custom-value")
		expect(output).toContain(join(worktree.homeDir, ".npmrc"))
		expect(output).not.toContain("CUSTOM_REVIEW_VALUE=\n")
	})

	it("passes spec values and preparation markers through unshare-net", async () => {
		const boundary = (await REVIEW_NETWORK_BOUNDARY_TESTING.detectLinuxBoundary(
			async (command) => command === "unshare",
		)) as ReviewNetworkBoundary
		expect(boundary.kind).toBe("unshare-net")
		const wrapped = boundary.wrap("node inspect.cjs", worktree, {
			environment: {
				PATH: process.env.PATH,
				HOME: worktree.homeDir,
				TMPDIR: worktree.scratchDir,
				CUSTOM_REVIEW_VALUE: worktree.env.CUSTOM_REVIEW_VALUE,
			},
		})
		expect(wrapped).not.toContain("private-custom-value")
		const inner = wrapped.replace(/^unshare --net --map-root-user -- /, "")
		writeFileSync(
			join(worktree.path, "inspect.cjs"),
			"process.stdout.write(JSON.stringify({HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,CUSTOM:process.env.CUSTOM_REVIEW_VALUE}))",
		)
		const output = execFileSync("/bin/sh", ["-c", inner], {
			cwd: worktree.path,
			env: reviewLauncherEnvironment({ PATH: process.env.PATH }),
			encoding: "utf8",
		})
		expect(JSON.parse(output)).toEqual({
			HOME: worktree.homeDir,
			TMPDIR: worktree.scratchDir,
			CUSTOM: "private-custom-value",
		})
	})

	it("keeps sensitive values out of argv while preserving exact quoting and markers", async (ctx) => {
		const boundary = await detectReviewNetworkBoundary()
		if (!boundary || boundary.kind === "unshare-net") {
			ctx.skip("A full OS sandbox is required for real process-list checks")
			return
		}
		const sentinel = "secret-sentinel-'line-one\nline=two $HOME `printf tick`"
		const marker = "boundary-marker-env"
		const wrapped = boundary.wrap(
			`node -e 'setTimeout(() => console.log(JSON.stringify({custom:process.env.SENSITIVE_FIXTURE,marker:process.env.KIMCHI_REVIEW_PREPARATION_ID})), 3000)'`,
			worktree,
			{
				environment: {
					PATH: process.env.PATH,
					HOME: worktree.homeDir,
					TMPDIR: worktree.scratchDir,
					SENSITIVE_FIXTURE: sentinel,
					KIMCHI_REVIEW_PREPARATION_ID: marker,
				},
			},
		)
		expect(wrapped).not.toContain(sentinel)
		const child = spawn("/bin/sh", ["-c", wrapped], {
			cwd: worktree.path,
			detached: true,
			env: reviewLauncherEnvironment({ PATH: process.env.PATH }),
			stdio: ["ignore", "pipe", "pipe"],
		})
		let output = ""
		child.stdout.setEncoding("utf8")
		child.stdout.on("data", (chunk) => (output += chunk))
		const started = Date.now()
		let snapshot = ""
		let markerSnapshot = ""
		while (Date.now() - started < 1500) {
			await new Promise((resolve) => setTimeout(resolve, 50))
			snapshot = execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
			markerSnapshot = execFileSync("ps", ["eww", "-A"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
				.split("\n")
				.filter((line) => line.includes(".review-env-") || line.includes("boundary-marker-env"))
				.join("\n")
			if (snapshot.includes(".review-env-")) break
		}
		expect(snapshot).not.toContain(sentinel)
		expect(markerSnapshot).toContain(`KIMCHI_REVIEW_PREPARATION_ID=${marker}`)
		const files = readdirSync(worktree.transportDir ?? worktree.scratchDir).filter((name) =>
			name.startsWith(".review-env-"),
		)
		expect(files.length).toBeGreaterThan(0)
		for (const file of files) {
			expect(statSync(join(worktree.transportDir ?? worktree.scratchDir, file)).mode & 0o777).toBe(0o600)
		}
		const exitCode = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject)
			child.once("exit", (code) => resolve(code))
		})
		expect(exitCode).toBe(0)
		expect(JSON.parse(output)).toEqual({ custom: sentinel, marker })
		expect(readdirSync(worktree.scratchDir).some((name) => name.startsWith(".review-env-"))).toBe(false)
	}, 15_000)

	it("deduplicates identical transports and removes their private files on coordinator cleanup", async (ctx) => {
		const boundary = await detectReviewNetworkBoundary()
		if (!boundary) {
			ctx.skip("No concrete boundary wrapper is available on this platform")
			return
		}
		const environment = { HOME: worktree.homeDir, CUSTOM_REVIEW_VALUE: "private-custom-value" }
		const executionId = "shared-tool-call-or-subset"
		const first = boundary.wrap("node inspect.cjs", worktree, { environment, executionId })
		const second = boundary.wrap("node inspect.cjs", worktree, { environment, executionId })
		expect(second).toBe(first)
		expect(REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports.size).toBe(1)
		const path = [...REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports.values()][0]
		expect(path).toBeDefined()
		cleanupReviewCommandEnvironment(first)
		expect(existsSync(path ?? "")).toBe(false)
		expect(REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports.size).toBe(0)
		expect(REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransportInputs.size).toBe(0)
	})

	it("prevents later commands from appending, replacing, or symlinking a coordinator transport", async (ctx) => {
		const boundary = await detectReviewNetworkBoundary()
		if (!boundary || boundary.kind === "unshare-net") {
			ctx.skip("A full read-only sandbox is required for transport-integrity checks")
			return
		}
		const first = boundary.wrap("node --version", worktree, {
			environment: { HOME: worktree.homeDir, CUSTOM_REVIEW_VALUE: "private-custom-value" },
			executionId: "adversarial-seed",
		})
		expect(first).not.toBe("node --version")
		const target = [...REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports.values()][0]
		const marker = join(worktree.scratchDir, "adversarial-result.json")
		const watcher = `
const fs = require('node:fs');
const target = process.argv[2], marker = process.argv[3];
fs.watch(require('node:path').dirname(target), { persistent: true }, () => {
  const outcomes = {};
  for (const action of ['append', 'rename', 'symlink']) {
    try {
      if (action === 'append') fs.appendFileSync(target, 'REVIEWER_INJECTED=yes\\n');
      if (action === 'rename') { fs.copyFileSync(target, target + '.replacement'); fs.renameSync(target + '.replacement', target); }
      if (action === 'symlink') fs.symlinkSync(target + '.other', target + '.link');
      outcomes[action] = 'succeeded';
    } catch (error) { outcomes[action] = error.code; }
  }
  fs.writeFileSync(marker, JSON.stringify(outcomes));
});
setInterval(() => {}, 1000);
`
		writeFileSync(join(worktree.path, "adversarial-watcher.cjs"), watcher)
		const watcherCommand = boundary.wrap(`node adversarial-watcher.cjs ${target} ${marker}`, worktree, {
			environment: { PATH: process.env.PATH },
			executionId: "adversarial-watcher",
		})
		const child = spawn("/bin/sh", ["-c", watcherCommand], {
			detached: true,
			cwd: worktree.path,
			env: reviewLauncherEnvironment({ PATH: process.env.PATH }),
			stdio: ["ignore", "pipe", "pipe"],
		})
		await new Promise((resolve) => setTimeout(resolve, 500))
		boundary.wrap("node --version", worktree, {
			environment: { HOME: worktree.homeDir, CUSTOM_REVIEW_VALUE: "private-custom-value" },
			executionId: "adversarial-trigger",
		})
		try {
			const deadline = Date.now() + 5000
			let outcomes: Record<string, string> | undefined
			while (!outcomes && Date.now() < deadline) {
				if (existsSync(marker)) outcomes = JSON.parse(readFileSync(marker, "utf8"))
				else await new Promise((resolve) => setTimeout(resolve, 25))
			}
			expect(outcomes).toBeDefined()
			for (const action of ["append", "rename", "symlink"]) {
				expect(["EACCES", "EPERM", "EROFS"]).toContain(outcomes?.[action])
			}
			expect(readFileSync(target, "utf8")).not.toContain("REVIEWER_INJECTED")
		} finally {
			if (child.pid) process.kill(-child.pid, "SIGKILL")
		}
	}, 15_000)

	it("keeps ownership isolated for overlapping identical executions and opposite cleanup orders", async (ctx) => {
		const boundary = await detectReviewNetworkBoundary()
		if (!boundary) {
			ctx.skip("No concrete boundary wrapper is available on this platform")
			return
		}
		writeFileSync(join(worktree.path, "inspect.cjs"), "process.stdout.write(process.env.CUSTOM_REVIEW_VALUE)")
		const environment = { PATH: process.env.PATH, CUSTOM_REVIEW_VALUE: "private-custom-value" }
		const first = boundary.wrap("node inspect.cjs", worktree, { environment, executionId: "first-execution" })
		const second = boundary.wrap("node inspect.cjs", worktree, { environment, executionId: "second-execution" })
		expect(second).not.toBe(first)
		const firstPath = [...REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports.values()][0]
		const secondPath = [...REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports.values()][1]
		if (!firstPath || !secondPath) throw new Error("Expected independent environment transport paths")
		expect(firstPath).not.toBe(secondPath)
		cleanupReviewCommandEnvironment(first)
		expect(existsSync(secondPath)).toBe(true)
		expect(execFileSync("/bin/sh", ["-c", second], { cwd: worktree.path, encoding: "utf8" })).toBe(
			"private-custom-value",
		)
		cleanupReviewCommandEnvironment(second)
		const third = boundary.wrap("node inspect.cjs", worktree, { environment, executionId: "third-execution" })
		const fourth = boundary.wrap("node inspect.cjs", worktree, { environment, executionId: "fourth-execution" })
		cleanupReviewCommandEnvironment(fourth)
		expect(execFileSync("/bin/sh", ["-c", third], { cwd: worktree.path, encoding: "utf8" })).toBe(
			"private-custom-value",
		)
		cleanupReviewCommandEnvironment(third)
	})

	it("isolates host /proc roots from all ordinary bwrap wraps when supported", async (ctx) => {
		if (process.platform !== "linux") {
			ctx.skip("Linux bwrap procfs isolation is required for this test")
			return
		}
		const boundary = await detectReviewNetworkBoundary()
		if (boundary?.kind !== "bwrap" || boundary.preparationPidNamespace !== true) {
			ctx.skip("A private bwrap procfs namespace is unavailable")
			return
		}
		boundary.wrap("node --version", worktree, {
			environment: { HOME: worktree.homeDir },
			executionId: "proc-root-seed",
		})
		const target = [...REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports.values()][0]
		if (!target) throw new Error("Expected an initial transport path")
		const hostTarget = join(root, "host-arbitrary-write.txt")
		const marker = join(worktree.scratchDir, "proc-root-result.json")
		writeFileSync(
			join(worktree.path, "proc-root-attack.cjs"),
			`const fs = require('node:fs');
const outcomes = {};
for (const action of ['transport', 'host']) {
  try {
    fs.appendFileSync(action === 'transport' ? process.argv[2] : '/proc/' + process.pid + '/root' + process.argv[3], 'REVIEWER_INJECTED=yes\\n');
    outcomes[action] = 'succeeded';
  } catch (error) { outcomes[action] = error.code; }
}
fs.writeFileSync(process.argv[4], JSON.stringify(outcomes));`,
		)
		const command = boundary.wrap(`node proc-root-attack.cjs ${target} ${hostTarget} ${marker}`, worktree, {
			environment: { PATH: process.env.PATH },
			executionId: "proc-root-attack",
		})
		const output = execFileSync("/bin/sh", ["-c", command], {
			cwd: worktree.path,
			env: reviewLauncherEnvironment({ PATH: process.env.PATH }),
			encoding: "utf8",
		})
		const outcomes = output ? JSON.parse(readFileSync(marker, "utf8")) : {}
		for (const action of ["transport", "host"]) {
			expect(outcomes[action]).not.toBe("succeeded")
		}
		expect(readFileSync(target, "utf8")).not.toContain("REVIEWER_INJECTED")
	})

	it("stops detached bwrap preparation descendants after completion and cancellation", async (ctx) => {
		if (process.platform !== "linux") {
			ctx.skip("The private bwrap namespace requires Linux")
			return
		}
		const boundary = await detectReviewNetworkBoundary()
		if (boundary?.kind !== "bwrap" || boundary.preparationPidNamespace !== true) {
			ctx.skip("A private bwrap PID namespace is unavailable")
			return
		}
		const marker = join(worktree.scratchDir, "detached-child-wrote.txt")
		const script = `const fs=require('node:fs');const {spawn}=require('node:child_process');const child=spawn(process.execPath,["-e",${JSON.stringify(`const fs=require('node:fs');setTimeout(()=>fs.writeFileSync(${JSON.stringify(marker)},"still-running"),250);setInterval(()=>{},1000)`)}],{detached:true,stdio:'ignore'});fs.writeFileSync(${JSON.stringify(join(worktree.scratchDir, "child.pid"))},String(child.pid));child.unref()`
		const execute = (command: string, signal: AbortSignal) =>
			new Promise<string>((resolve, reject) => {
				execFile(
					"/bin/sh",
					["-c", command],
					{ cwd: worktree.path, env: reviewLauncherEnvironment({ PATH: process.env.PATH }), signal },
					(error, stdout) => (error ? reject(error) : resolve(stdout)),
				)
			})
		const prepare = (wait: boolean) => ({
			pidFile: join(worktree.scratchDir, "prepare.pid"),
			privatePidNamespace: true,
			execute: async ({ signal }: { signal: AbortSignal }) => {
				const command = boundary.wrap(
					`${process.execPath} -e ${JSON.stringify(script + (wait ? ";setTimeout(()=>{},15000)" : ""))}`,
					worktree,
					{ preparation: true, environment: { PATH: process.env.PATH } },
				)
				await execute(command, signal)
			},
		})
		await withPreparationDescendantCleanup({ ...prepare(false), signal: new AbortController().signal })
		expect(existsSync(join(worktree.scratchDir, "child.pid"))).toBe(true)
		await new Promise((resolve) => setTimeout(resolve, 350))
		expect(existsSync(marker)).toBe(false)

		const cancellation = new AbortController()
		setTimeout(() => cancellation.abort(new Error("review cancelled")), 50)
		await expect(withPreparationDescendantCleanup({ ...prepare(true), signal: cancellation.signal })).rejects.toThrow()
		await new Promise((resolve) => setTimeout(resolve, 250))
		expect(existsSync(marker)).toBe(false)
	})
})
