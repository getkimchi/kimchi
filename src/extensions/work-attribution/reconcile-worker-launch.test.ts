import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
	pinnedBridgeCommit,
	resolveWorkerLaunch,
	resolveWorkerLaunchOrReason,
	type WorkerLaunchDeps,
} from "./reconcile-worker-launch.js"

const COMMIT = "c339fc9bc26341179642d656a19b03d4246f07fb"
const SHARE = "/share/kimchi"
const WORKER_PATH = join(SHARE, "bridge", "lib", "worker.mjs")
const BUILD_PATH = join(SHARE, "bridge", "lib", "worker.build")

function makeDeps(overrides: Partial<WorkerLaunchDeps> = {}): WorkerLaunchDeps {
	return {
		execPath: "/opt/kimchi/bin/kimchi",
		bunVersion: "1.3.0",
		env: { PI_PACKAGE_DIR: SHARE, PRESERVED: "value" },
		homeDir: "/home/test",
		platform: "darwin",
		pinnedCommit: COMMIT,
		readSeam: () => undefined,
		readFile: () => COMMIT,
		exists: () => true,
		...overrides,
	}
}

describe("pinnedBridgeCommit", () => {
	it("returns a full commit from the dependency spec", () => {
		expect(pinnedBridgeCommit(`github:getkimchi/kimchi-bridge#${COMMIT}`)).toBe(COMMIT)
	})

	it("rejects a short hash", () => {
		expect(pinnedBridgeCommit("github:getkimchi/kimchi-bridge#c339fc9")).toBeUndefined()
	})

	it("rejects a development link", () => {
		expect(pinnedBridgeCommit("link:../kimchi-bridge")).toBeUndefined()
	})

	it("rejects a non-string spec", () => {
		expect(pinnedBridgeCommit(42 as unknown as string)).toBeUndefined()
	})
})

describe("resolveWorkerLaunchOrReason", () => {
	it("reports the forced in-process test setting", () => {
		expect(resolveWorkerLaunchOrReason("/agent", makeDeps({ readSeam: () => "1" }))).toEqual({ reason: "seam" })
	})

	it("reports a source run", () => {
		expect(resolveWorkerLaunchOrReason("/agent", makeDeps({ bunVersion: undefined }))).toEqual({
			reason: "source-run",
		})
	})

	it("reports an unpinned bridge library", () => {
		expect(resolveWorkerLaunchOrReason("/agent", makeDeps({ pinnedCommit: undefined }))).toEqual({
			reason: "unpinned",
		})
	})

	it("reports an unreadable worker build file", () => {
		const readFile = () => {
			throw new Error("missing")
		}
		expect(resolveWorkerLaunchOrReason("/agent", makeDeps({ readFile }))).toEqual({ reason: "no-worker-file" })
	})

	it("reports a worker from another build", () => {
		expect(resolveWorkerLaunchOrReason("/agent", makeDeps({ readFile: () => "f".repeat(40) }))).toEqual({
			reason: "build-mismatch",
		})
	})

	it("reports a missing worker script", () => {
		expect(resolveWorkerLaunchOrReason("/agent", makeDeps({ exists: () => false }))).toEqual({
			reason: "no-worker-file",
		})
	})

	it("returns the launch when resolution succeeds", () => {
		expect(resolveWorkerLaunchOrReason("/agent", makeDeps())).toEqual({
			launch: {
				command: "/opt/kimchi/bin/kimchi",
				args: ["--no-env-file", WORKER_PATH],
				cwd: join(SHARE, "bridge", "lib"),
				env: {
					PI_PACKAGE_DIR: SHARE,
					PRESERVED: "value",
					BUN_BE_BUN: "1",
					KIMCHI_CODING_AGENT_DIR: "/agent",
				},
				build: COMMIT,
			},
		})
	})
})

describe("resolveWorkerLaunch", () => {
	it("returns undefined when the in-process e2e seam is forced", () => {
		expect(resolveWorkerLaunch("/agent", makeDeps({ readSeam: () => "1" }))).toBeUndefined()
	})

	it("returns undefined outside the Bun runtime", () => {
		expect(resolveWorkerLaunch("/agent", makeDeps({ bunVersion: undefined }))).toBeUndefined()
	})

	it("returns undefined for a source run", () => {
		expect(resolveWorkerLaunch("/agent", makeDeps({ execPath: "/usr/local/bin/bun" }))).toBeUndefined()
	})

	it("returns undefined without a pinned bridge commit", () => {
		expect(resolveWorkerLaunch("/agent", makeDeps({ pinnedCommit: undefined }))).toBeUndefined()
	})

	it("returns undefined when the worker build file cannot be read", () => {
		const readFile = () => {
			throw new Error("missing")
		}
		expect(resolveWorkerLaunch("/agent", makeDeps({ readFile }))).toBeUndefined()
	})

	it("returns undefined when the worker build names another bridge commit", () => {
		expect(resolveWorkerLaunch("/agent", makeDeps({ readFile: () => "f".repeat(40) }))).toBeUndefined()
	})

	it("returns undefined when the worker script is missing", () => {
		expect(resolveWorkerLaunch("/agent", makeDeps({ exists: () => false }))).toBeUndefined()
	})

	it("returns the complete worker launch", () => {
		const deps = makeDeps()
		const launch = resolveWorkerLaunch("/agent", deps)
		expect(launch).toEqual({
			command: "/opt/kimchi/bin/kimchi",
			args: ["--no-env-file", WORKER_PATH],
			cwd: join(SHARE, "bridge", "lib"),
			env: {
				PI_PACKAGE_DIR: SHARE,
				PRESERVED: "value",
				BUN_BE_BUN: "1",
				KIMCHI_CODING_AGENT_DIR: "/agent",
			},
			build: COMMIT,
		})
		expect(launch?.cwd).toBe(join(SHARE, "bridge", "lib"))
		expect(launch?.cwd).not.toBe("/agent")
	})

	it("passes KIMCHI_WORKER_* tuning variables only inside a test harness", () => {
		const env = {
			PI_PACKAGE_DIR: SHARE,
			KIMCHI_WORKER_HEARTBEAT_TIMEOUT_MS: "0",
			KIMCHI_WORKER_IDLE_EXIT_MS: "5",
			PATH: "/x",
		}
		const outsideHarness = resolveWorkerLaunch("/agent", makeDeps({ env }))
		expect(outsideHarness?.env).toEqual({
			PI_PACKAGE_DIR: SHARE,
			PATH: "/x",
			BUN_BE_BUN: "1",
			KIMCHI_CODING_AGENT_DIR: "/agent",
		})

		for (const harnessMarker of [{ KIMCHI_TEST_HARNESS: "1" }, { VITEST: "true" }]) {
			const launch = resolveWorkerLaunch("/agent", makeDeps({ env: { ...env, ...harnessMarker } }))
			expect(launch?.env).toMatchObject({
				KIMCHI_WORKER_HEARTBEAT_TIMEOUT_MS: "0",
				KIMCHI_WORKER_IDLE_EXIT_MS: "5",
				PATH: "/x",
			})
		}
	})

	it("accepts worker.build content with a trailing newline", () => {
		const readFile = vi.fn(() => `${COMMIT}\n`)
		const exists = vi.fn(() => true)
		expect(resolveWorkerLaunch("/agent", makeDeps({ readFile, exists }))).toMatchObject({ build: COMMIT })
		expect(readFile).toHaveBeenCalledExactlyOnceWith(BUILD_PATH)
		expect(exists).toHaveBeenCalledExactlyOnceWith(WORKER_PATH)
	})

	it("recognizes a packaged Windows binary", () => {
		const execPath = "C:\\Program Files\\kimchi\\kimchi.exe"
		const launch = resolveWorkerLaunch("/agent", makeDeps({ execPath, platform: "win32" }))
		expect(launch).toMatchObject({ command: execPath, args: ["--no-env-file", WORKER_PATH], build: COMMIT })
	})
})
