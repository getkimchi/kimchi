// Spawn a kimchi subprocess for internal one-shot agent work, never for a real user session.
// Handles dev (tsx) vs bun-binary vs node-binary invocation. Child memory is always off, even if
// a caller passes KIMCHI_MEMORY itself; reads and capture stay inside eligible user-owned sessions.

import { type ChildProcess, spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { loadConfig } from "../config.js"
import { isBunBinary, isRunningUnderBun } from "../env.js"
import { isAcpSessionHost } from "../modes/acp/state.js"

function readablePath(path: string): boolean {
	try {
		readFileSync(path)
		return true
	} catch {
		return false
	}
}

function resolveTsx(): string | undefined {
	let dir = dirname(process.argv[1])
	while (true) {
		const candidate = resolve(dir, "node_modules/.bin/tsx")
		if (readablePath(candidate)) return candidate
		if (readablePath(resolve(dir, "package.json"))) break
		const parent = dirname(dir)
		if (parent === dir) break
		dir = parent
	}
	return undefined
}

export function getAgentInvocation(args: string[]): { command: string; args: string[] } {
	if (isBunBinary) return { command: process.execPath, args }
	if (isRunningUnderBun) return { command: process.execPath, args: [process.argv[1], ...args] }
	if (process.argv[1].endsWith(".ts")) {
		const tsx = resolveTsx()
		if (tsx) return { command: tsx, args: [process.argv[1], ...args] }
		throw new Error("Dev mode requires tsx to spawn kimchi subprocesses, but node_modules/.bin/tsx was not found.")
	}
	return { command: process.execPath, args: [process.argv[1], ...args] }
}

export interface SpawnKimchiOptions {
	args: string[]
	env?: NodeJS.ProcessEnv
	detached?: boolean
	stdout?: "pipe" | "ignore" | number
	stderr?: "pipe" | "ignore" | number
}

export function spawnKimchiSubprocess(opts: SpawnKimchiOptions): ChildProcess {
	const invocation = getAgentInvocation(opts.args)
	return spawn(invocation.command, invocation.args, {
		stdio: ["ignore", opts.stdout ?? "pipe", opts.stderr ?? "pipe"],
		detached: opts.detached ?? false,
		// Only trusted Kimchi children receive the key stripped from the tool environment.
		// Internal work never gets persistent memory, regardless of a child-env override.
		env: {
			...process.env,
			KIMCHI_API_KEY: loadConfig().apiKey,
			...(isAcpSessionHost() ? { KIMCHI_PARENT_SOURCE: "acp" } : {}),
			...opts.env,
			KIMCHI_MEMORY: "off",
		},
	})
}
