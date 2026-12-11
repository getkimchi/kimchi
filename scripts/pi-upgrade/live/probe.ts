/**
 * Deterministic MCP compatibility check (no model involved): for each matrix server, run
 * `kimchi mcp probe --json --call <tool>` on a binary and record the tool inventory and the call
 * outcome. Run on the released build and the candidate, the two inventories must match.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { childEnv, type LiveEnv, runProcess } from "./env.ts"
import { MATRIX, type MatrixEntry } from "./mcp-matrix.ts"

export interface ProbeOutcome {
	server: string
	sdk: string
	transport: string
	gating: boolean
	ok: boolean
	toolCount: number
	/** Sorted tool names; compared release vs candidate. */
	tools: string[]
	/** Hash of each tool's input schema, so a schema translation change is visible. */
	schemaHash: string
	callOk: boolean
	callExcerpt: string
	error: string | null
	durationMs: number
}

function serverConfig(env: LiveEnv, name: string): Record<string, unknown> {
	const cfg = JSON.parse(readFileSync(join(env.agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, Record<string, unknown>>
	}
	const server = cfg.mcpServers[name]
	if (!server) throw new Error(`server ${name} missing from mcp.json`)
	return server
}

export async function probeServer(binary: string, env: LiveEnv, entry: MatrixEntry): Promise<ProbeOutcome> {
	const input = `${JSON.stringify({ name: entry.name, server: serverConfig(env, entry.name) })}\n`
	const res = await runProcess(
		binary,
		["mcp", "probe", "--json", "--call", entry.probeCall.tool, "--args", JSON.stringify(entry.probeCall.args)],
		{ cwd: env.project, env: childEnv(env), timeoutMs: 120_000, input },
	)
	let parsed: {
		tools?: { name: string; inputSchema?: unknown }[]
		error?: string | null
		call?: { ok: boolean; error?: string | null; content?: unknown }
	} | null = null
	try {
		parsed = JSON.parse(res.stdout.trim())
	} catch {
		parsed = null
	}
	const tools = (parsed?.tools ?? []).map((t) => t.name).sort()
	const schemaHash = createHash("sha256")
		.update(
			JSON.stringify(
				(parsed?.tools ?? [])
					.map((t) => [t.name, t.inputSchema ?? null])
					.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
			),
		)
		.digest("hex")
		.slice(0, 16)
	const content = parsed?.call?.content === undefined ? "" : JSON.stringify(parsed.call.content)
	const callOk = parsed?.call?.ok === true && content.includes(entry.expect)
	const error =
		parsed === null
			? `probe output unparseable (exit ${res.exitCode}${res.timedOut ? ", timed out" : ""}): ${res.stderr.slice(-400)}`
			: (parsed.error ?? (parsed.call && !parsed.call.ok ? (parsed.call.error ?? "call failed") : null))
	return {
		server: entry.name,
		sdk: entry.sdk,
		transport: entry.transport,
		gating: entry.gating,
		ok: error === null && tools.length > 0 && callOk,
		toolCount: tools.length,
		tools,
		schemaHash,
		callOk,
		callExcerpt: content.slice(0, 160),
		error,
		durationMs: res.durationMs,
	}
}

export async function probeMatrix(binary: string, env: LiveEnv): Promise<ProbeOutcome[]> {
	const out: ProbeOutcome[] = []
	// Sequential: the stdio servers are cheap, and parallel probes would race on the keyring dir.
	for (const entry of MATRIX) out.push(await probeServer(binary, env, entry))
	return out
}

export interface ProbeComparison {
	server: string
	gating: boolean
	release: boolean
	candidate: boolean
	sameTools: boolean
	sameSchemas: boolean
	verdict: "pass" | "regression" | "fixed" | "both-fail" | "drift"
}

export function compareProbes(release: ProbeOutcome[], candidate: ProbeOutcome[]): ProbeComparison[] {
	return release.map((r) => {
		const c = candidate.find((x) => x.server === r.server)
		const sameTools = !!c && JSON.stringify(c.tools) === JSON.stringify(r.tools)
		const sameSchemas = !!c && c.schemaHash === r.schemaHash
		let verdict: ProbeComparison["verdict"]
		if (r.ok && c?.ok) verdict = sameTools && sameSchemas ? "pass" : "drift"
		else if (r.ok && !c?.ok) verdict = "regression"
		else if (!r.ok && c?.ok) verdict = "fixed"
		else verdict = "both-fail"
		return { server: r.server, gating: r.gating, release: r.ok, candidate: !!c?.ok, sameTools, sameSchemas, verdict }
	})
}
