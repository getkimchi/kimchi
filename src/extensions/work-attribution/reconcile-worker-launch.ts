import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import packageJson from "../../../package.json" with { type: "json" }
import { resolveAuxiliaryFilesDir } from "../../auxiliary-files/resolver.js"
import { isPackagedBinaryExecPath } from "../../update/packaged-binary.js"
import { readE2eSeam } from "../e2e-seam.js"
import type { WorkerLaunch } from "./reconcile-worker.js"

/** The bridge commit this build's library is pinned to, or undefined when the dependency is not pinned to a full commit (a development link). */
export function pinnedBridgeCommit(
	spec: string | undefined = packageJson.dependencies["@getkimchi/kimchi-bridge"],
): string | undefined {
	if (typeof spec !== "string") return undefined
	const commit = spec.slice(spec.lastIndexOf("#") + 1)
	return /^[0-9a-f]{40}$/.test(commit) ? commit : undefined
}

function insideTestHarness(env: Record<string, string | undefined>): boolean {
	return env.VITEST !== undefined || env.KIMCHI_TEST_HARNESS === "1"
}

export type WorkerUnavailableReason = "seam" | "source-run" | "unpinned" | "no-worker-file" | "build-mismatch"

export interface WorkerLaunchDeps {
	execPath: string
	/** process.versions.bun */
	bunVersion: string | undefined
	env: Record<string, string | undefined>
	homeDir: string
	platform: NodeJS.Platform
	pinnedCommit: string | undefined
	readSeam: (name: string) => string | undefined
	readFile: (path: string) => string
	exists: (path: string) => boolean
}

/**
 * The worker file is only trusted when its build file names the commit compiled
 * into this binary, so a binary and a share folder from different releases (the
 * moment between the two steps of an update) are never started together. A
 * packaged build defers its passes until the folder matches; only a source run
 * or the test seam reconciles in-process.
 */
export function resolveWorkerLaunchOrReason(
	agentDir: string,
	deps: Partial<WorkerLaunchDeps> = {},
): { launch: WorkerLaunch } | { reason: WorkerUnavailableReason } {
	const resolved: WorkerLaunchDeps = {
		execPath: process.execPath,
		bunVersion: process.versions.bun,
		env: process.env,
		homeDir: homedir(),
		platform: process.platform,
		pinnedCommit: pinnedBridgeCommit(),
		readSeam: readE2eSeam,
		readFile: (path) => readFileSync(path, "utf8"),
		exists: existsSync,
		...deps,
	}
	if (resolved.readSeam("KIMCHI_E2E_RECONCILE_INLINE") === "1") return { reason: "seam" }
	if (resolved.bunVersion === undefined) return { reason: "source-run" }
	if (!isPackagedBinaryExecPath(resolved.execPath, resolved.platform)) return { reason: "source-run" }
	if (resolved.pinnedCommit === undefined) return { reason: "unpinned" }
	const share = resolveAuxiliaryFilesDir(resolved.env, resolved.homeDir, resolved.execPath)
	const workerPath = join(share, "bridge", "lib", "worker.mjs")
	let build: string
	try {
		build = resolved.readFile(join(share, "bridge", "lib", "worker.build")).trim()
	} catch {
		return { reason: "no-worker-file" }
	}
	if (build !== resolved.pinnedCommit) return { reason: "build-mismatch" }
	if (!resolved.exists(workerPath)) return { reason: "no-worker-file" }
	// The worker's KIMCHI_WORKER_* variables are test seams and are passed on only inside a test harness.
	const inheritedEnv = insideTestHarness(resolved.env)
		? resolved.env
		: Object.fromEntries(Object.entries(resolved.env).filter(([name]) => !name.startsWith("KIMCHI_WORKER_")))
	return {
		launch: {
			command: resolved.execPath,
			args: ["--no-env-file", workerPath],
			cwd: dirname(workerPath),
			env: {
				...inheritedEnv,
				BUN_BE_BUN: "1",
				KIMCHI_CODING_AGENT_DIR: agentDir,
			},
			build: resolved.pinnedCommit,
		},
	}
}

export function resolveWorkerLaunch(agentDir: string, deps: Partial<WorkerLaunchDeps> = {}): WorkerLaunch | undefined {
	const result = resolveWorkerLaunchOrReason(agentDir, deps)
	return "launch" in result ? result.launch : undefined
}
