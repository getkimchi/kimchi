/**
 * MCP compatibility matrix for the Pi upgrade live checks.
 *
 * The matrix deliberately spans the axes an upgrade can break independently:
 *  - SDK implementation and generation: TypeScript SDK v1 (`@modelcontextprotocol/sdk` 1.x,
 *    the generation most deployed servers still run) and v2 (`@modelcontextprotocol/server` 2.x),
 *    Python SDK 1.x (`FastMCP`) and 2.x (`MCPServer`);
 *  - transport: stdio, local streamable HTTP, and a real third-party remote server;
 *  - server state: `server-memory` persists to a file, which the continuity check uses to prove a
 *    session started on the released build keeps talking to the same server after the upgrade.
 *
 * Every server is pinned. Bumping a pin is a deliberate matrix change, not drift.
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export const FIXTURES_DIR = resolve(import.meta.dirname, "fixtures")
export const TICKET_SERVER = join(FIXTURES_DIR, "mcp", "ticket_server.py")

/** npm-distributed reference servers, installed into the run's cache dir (never into the repo). */
export const NPM_SERVERS = {
	"everything-sdk1": { pkg: "@modelcontextprotocol/server-everything", version: "2025.11.25" },
	"everything-sdk2": { pkg: "@modelcontextprotocol/server-everything", version: "2.3.1" },
	memory: { pkg: "@modelcontextprotocol/server-memory", version: "2.2.1" },
	filesystem: { pkg: "@modelcontextprotocol/server-filesystem", version: "2.4.0" },
} as const

export const PYTHON_SDKS = ["1.30.0", "2.3.0"] as const

export type Transport = "stdio" | "http" | "remote"

export interface MatrixEntry {
	/** Server name as configured in mcp.json (and therefore as the model sees it). */
	name: string
	sdk: string
	transport: Transport
	/** A read-only tool + args the deterministic probe calls. */
	probeCall: { tool: string; args: Record<string, unknown> }
	/** Substring the probe call's content must contain. */
	expect: string
	/** Remote entries depend on a third party; their failure is reported, never gating. */
	gating: boolean
}

export const MATRIX: MatrixEntry[] = [
	{
		name: "everything_v1",
		sdk: "ts-sdk 1.x (server-everything 2025.11.25)",
		transport: "stdio",
		probeCall: { tool: "echo", args: { message: "kimchi-upgrade" } },
		expect: "kimchi-upgrade",
		gating: true,
	},
	{
		name: "everything_v2",
		sdk: "ts-sdk 2.x (server-everything 2.3.1)",
		transport: "http",
		probeCall: { tool: "echo", args: { message: "kimchi-upgrade" } },
		expect: "kimchi-upgrade",
		gating: true,
	},
	{
		name: "memory",
		sdk: "ts-sdk 2.x (server-memory 2.2.1)",
		transport: "stdio",
		probeCall: { tool: "read_graph", args: {} },
		expect: "entities",
		gating: true,
	},
	{
		name: "filesystem",
		sdk: "ts-sdk 2.x (server-filesystem 2.4.0)",
		transport: "stdio",
		probeCall: { tool: "list_allowed_directories", args: {} },
		expect: "/",
		gating: true,
	},
	{
		name: "tickets_py1",
		sdk: "python-sdk 1.30.0 (FastMCP)",
		transport: "stdio",
		probeCall: { tool: "server_info", args: {} },
		expect: "python-mcp-sdk=1.30.0",
		gating: true,
	},
	{
		name: "tickets_py2",
		sdk: "python-sdk 2.3.0 (MCPServer)",
		transport: "http",
		probeCall: { tool: "server_info", args: {} },
		expect: "python-mcp-sdk=2.3.0",
		gating: true,
	},
	{
		name: "deepwiki",
		sdk: "third-party remote (mcp.deepwiki.com)",
		transport: "remote",
		probeCall: { tool: "read_wiki_structure", args: { repoName: "expressjs/express" } },
		expect: "",
		gating: false,
	},
]

/** Fixed loopback ports for the HTTP servers (kept out of the ephemeral range). */
export const HTTP_PORTS = { everything_v2: 18731, tickets_py2: 18732 } as const

export interface InstalledServers {
	cacheDir: string
	nodeEntry: Record<keyof typeof NPM_SERVERS, string>
	python: Record<(typeof PYTHON_SDKS)[number], string>
}

function npmEntry(prefix: string, pkg: string): string {
	return join(prefix, "node_modules", pkg, "dist", "index.js")
}

/**
 * Installs every pinned server once into `cacheDir` (idempotent). npm servers each get their own
 * prefix because two versions of server-everything cannot share a node_modules.
 */
export function installServers(cacheDir: string): InstalledServers {
	mkdirSync(cacheDir, { recursive: true })
	const nodeEntry = {} as InstalledServers["nodeEntry"]
	for (const [key, { pkg, version }] of Object.entries(NPM_SERVERS) as [
		keyof typeof NPM_SERVERS,
		{ pkg: string; version: string },
	][]) {
		const prefix = join(cacheDir, `npm-${key}`)
		const entry = npmEntry(prefix, pkg)
		if (!existsSync(entry)) {
			mkdirSync(prefix, { recursive: true })
			writeFileSync(join(prefix, "package.json"), JSON.stringify({ private: true }))
			execFileSync("npm", ["install", "--no-audit", "--no-fund", "--silent", `${pkg}@${version}`], {
				cwd: prefix,
				stdio: "inherit",
			})
		}
		if (!existsSync(entry)) throw new Error(`${pkg}@${version}: entry point not found at ${entry}`)
		nodeEntry[key] = entry
	}
	const python = {} as InstalledServers["python"]
	for (const version of PYTHON_SDKS) {
		const venv = join(cacheDir, `py-${version}`)
		const py = join(venv, "bin", "python")
		if (!existsSync(py)) {
			execFileSync("uv", ["venv", "-q", venv], { stdio: "inherit" })
			execFileSync("uv", ["pip", "install", "-q", `mcp==${version}`], {
				stdio: "inherit",
				env: { ...process.env, VIRTUAL_ENV: venv },
			})
		}
		python[version] = py
	}
	return { cacheDir, nodeEntry, python }
}

export interface McpServerConfig {
	command?: string
	args?: string[]
	env?: Record<string, string>
	url?: string
}

/**
 * The mcp.json server map for one run. `memoryFile` and `fsRoot` are per-HOME so the continuity
 * check can carry their state across the binary swap.
 */
export function mcpServersConfig(
	installed: InstalledServers,
	opts: { memoryFile: string; fsRoot: string; ticketSecret: string },
): Record<string, McpServerConfig> {
	return {
		everything_v1: { command: process.execPath, args: [installed.nodeEntry["everything-sdk1"], "stdio"] },
		everything_v2: { url: `http://127.0.0.1:${HTTP_PORTS.everything_v2}/mcp` },
		memory: {
			command: process.execPath,
			args: [installed.nodeEntry.memory],
			env: { MEMORY_FILE_PATH: opts.memoryFile },
		},
		filesystem: { command: process.execPath, args: [installed.nodeEntry.filesystem, opts.fsRoot] },
		tickets_py1: {
			command: installed.python["1.30.0"],
			args: [TICKET_SERVER, "stdio"],
			env: { TICKET_SERVER_SECRET: opts.ticketSecret },
		},
		tickets_py2: { url: `http://127.0.0.1:${HTTP_PORTS.tickets_py2}/mcp` },
		deepwiki: { url: "https://mcp.deepwiki.com/mcp" },
	}
}
