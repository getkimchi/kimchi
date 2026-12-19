/**
 * Isolated world for one live run: a throwaway HOME (kimchi config, MCP config, user skills),
 * a project working copy, the two local HTTP MCP servers, and helpers to drive a kimchi binary in
 * print mode or `mcp probe` mode inside it.
 *
 * Nothing here touches the real user HOME: every binary is spawned with HOME pointed at the run.
 */
import { type ChildProcess, spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { FIXTURES_DIR, HTTP_PORTS, type InstalledServers, mcpServersConfig, TICKET_SERVER } from "./mcp-matrix.ts"

export interface LiveEnv {
	home: string
	agentDir: string
	project: string
	memoryFile: string
	ticketSecret: string
	model: string
}

export const DEFAULT_MODEL = "kimchi-dev/kimi-k3.1-pro"

/** Copies the fixture project and skills and writes kimchi config into a fresh HOME. */
export function createLiveEnv(
	root: string,
	installed: InstalledServers,
	opts: { ticketSecret: string; model?: string },
): LiveEnv {
	const home = join(root, "home")
	const agentDir = join(home, ".config", "kimchi", "harness")
	const project = join(root, "project")
	const memoryFile = join(root, "mcp-state", "memory.jsonl")
	mkdirSync(agentDir, { recursive: true })
	mkdirSync(join(root, "mcp-state"), { recursive: true })
	cpSync(join(FIXTURES_DIR, "project"), project, { recursive: true })
	cpSync(join(FIXTURES_DIR, "skills"), join(agentDir, "skills"), { recursive: true })
	// Skip the first-run migration wizard and keep the run hermetic.
	writeFileSync(join(home, ".config", "kimchi", "config.json"), JSON.stringify({ migrationState: "done" }, null, 2))
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify(
			{ mcpServers: mcpServersConfig(installed, { memoryFile, fsRoot: project, ticketSecret: opts.ticketSecret }) },
			null,
			2,
		),
	)
	return { home, agentDir, project, memoryFile, ticketSecret: opts.ticketSecret, model: opts.model ?? DEFAULT_MODEL }
}

const INHERITED_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "TMPDIR", "SHELL"] as const

export function childEnv(env: LiveEnv): NodeJS.ProcessEnv {
	const inherited: NodeJS.ProcessEnv = {}
	for (const key of INHERITED_ENV_KEYS) if (process.env[key] !== undefined) inherited[key] = process.env[key]
	return {
		...inherited,
		HOME: env.home,
		KIMCHI_API_KEY: process.env.KIMCHI_API_KEY || process.env.API_KEY,
		KIMCHI_NO_UPDATE_CHECK: "1",
		KIMCHI_TELEMETRY_ENABLED: "false",
		KIMCHI_MCP_E2E_KEYRING_DIR: join(env.home, "mcp-keyring"),
		// Never let a run open a browser.
		BROWSER: "/bin/false",
		DISPLAY: "",
	}
}

export interface HttpServers {
	stop(): void
}

async function waitForPort(port: number, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		try {
			// Any HTTP answer (405/406/400 included) means the server is listening.
			await fetch(`http://127.0.0.1:${port}/mcp`, { method: "GET", signal: AbortSignal.timeout(1000) })
			return
		} catch {
			await new Promise((r) => setTimeout(r, 250))
		}
	}
	throw new Error(`MCP HTTP server on port ${port} did not come up in ${timeoutMs}ms`)
}

/** Starts the streamable-HTTP servers of the matrix (server-everything v2, Python SDK 2.x). */
export async function startHttpServers(
	installed: InstalledServers,
	ticketSecret: string,
	logDir: string,
): Promise<HttpServers> {
	mkdirSync(logDir, { recursive: true })
	const children: ChildProcess[] = []
	const start = (name: string, cmd: string, args: string[], extraEnv: Record<string, string>) => {
		const child = spawn(cmd, args, {
			env: { ...process.env, ...extraEnv },
			stdio: ["ignore", "pipe", "pipe"],
			detached: false,
		})
		const log: string[] = []
		child.stdout?.on("data", (d) => log.push(String(d)))
		child.stderr?.on("data", (d) => log.push(String(d)))
		child.on("exit", () => writeFileSync(join(logDir, `${name}.log`), log.join("")))
		children.push(child)
	}
	start("everything_v2", process.execPath, [installed.nodeEntry["everything-sdk2"], "streamableHttp"], {
		HOST: "127.0.0.1",
		PORT: String(HTTP_PORTS.everything_v2),
	})
	start("tickets_py2", installed.python["2.3.0"], [TICKET_SERVER, "streamable-http", String(HTTP_PORTS.tickets_py2)], {
		TICKET_SERVER_SECRET: ticketSecret,
	})
	const stop = () => {
		for (const c of children) if (c.exitCode === null) c.kill("SIGTERM")
	}
	try {
		await Promise.all([waitForPort(HTTP_PORTS.everything_v2, 20_000), waitForPort(HTTP_PORTS.tickets_py2, 20_000)])
	} catch (err) {
		stop()
		throw err
	}
	return { stop }
}

export interface RunResult {
	exitCode: number | null
	timedOut: boolean
	durationMs: number
	stdout: string
	stderr: string
}

export function runProcess(
	cmd: string,
	args: string[],
	opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: string },
): Promise<RunResult> {
	return new Promise((resolve) => {
		const started = Date.now()
		const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] })
		const out: string[] = []
		const err: string[] = []
		child.stdout.on("data", (d) => out.push(String(d)))
		child.stderr.on("data", (d) => err.push(String(d)))
		child.stdin.end(opts.input ?? "")
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			child.kill("SIGKILL")
		}, opts.timeoutMs)
		child.on("close", (code) => {
			clearTimeout(timer)
			resolve({
				exitCode: code,
				timedOut,
				durationMs: Date.now() - started,
				stdout: out.join(""),
				stderr: err.join(""),
			})
		})
	})
}

/** Runs one print-mode turn. `session` resumes a specific session file (the continuity check). */
export function runPrint(
	binary: string,
	env: LiveEnv,
	prompt: string,
	opts: { session?: string; continue?: boolean; timeoutMs?: number } = {},
): Promise<RunResult> {
	const args = ["--model", env.model, "--yolo"]
	if (opts.session) args.push("--session", opts.session)
	if (opts.continue) args.push("--continue")
	args.push("-p", prompt)
	return runProcess(binary, args, { cwd: env.project, env: childEnv(env), timeoutMs: opts.timeoutMs ?? 600_000 })
}

/** All session files for the env's project, oldest first. */
export function sessionFiles(env: LiveEnv): string[] {
	const root = join(env.agentDir, "sessions")
	if (!existsSync(root)) return []
	const files: string[] = []
	for (const dir of readdirSync(root)) {
		const d = join(root, dir)
		if (!statSync(d).isDirectory()) continue
		for (const f of readdirSync(d)) if (f.endsWith(".jsonl")) files.push(join(d, f))
	}
	return files.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)
}

export function readJsonl(path: string): Record<string, unknown>[] {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as Record<string, unknown>)
}
