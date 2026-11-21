/**
 * Real-model scenario catalog for the Pi upgrade A/B check.
 *
 * Each scenario is a small, terminal-bench-style task in the fixture project with a deterministic
 * checker: it reads files the agent produced and the session digest, never the model's prose.
 * Expected values the model cannot guess (HMAC ticket codes, skill-only tags) prove the tool or
 * skill really ran. Every scenario runs on the released build and on the candidate; the A/B
 * verdict lives in `ab.ts`.
 */
import { execFileSync } from "node:child_process"
import { createHmac } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { LiveEnv } from "./env.ts"
import { FIXTURES_DIR } from "./mcp-matrix.ts"
import { calledMcp, type SessionDigest } from "./session.ts"

export interface CheckResult {
	pass: boolean
	failures: string[]
}

export interface Scenario {
	id: string
	/** What the scenario proves still works after the upgrade. */
	covers: string
	prompt: string
	check(env: LiveEnv, d: SessionDigest): CheckResult
}

/** The ticket server's resolution code, recomputed independently of the server. */
export function ticketCode(secret: string, ticketId: string): string {
	return `TCK-${createHmac("sha256", secret).update(ticketId.trim().toUpperCase()).digest("hex").slice(0, 10).toUpperCase()}`
}

function read(env: LiveEnv, rel: string): string {
	const p = join(env.project, rel)
	return existsSync(p) ? readFileSync(p, "utf8") : ""
}

function testsPass(env: LiveEnv): boolean {
	try {
		execFileSync(process.execPath, ["--test"], { cwd: env.project, stdio: "ignore", timeout: 60_000 })
		return true
	} catch {
		return false
	}
}

/** Collects failure messages; `pass` is true when none were recorded. */
function checks(fn: (fail: (msg: string) => void) => void): CheckResult {
	const failures: string[] = []
	fn((msg) => failures.push(msg))
	return { pass: failures.length === 0, failures }
}

function noHardErrors(d: SessionDigest, fail: (m: string) => void): void {
	if (d.assistantErrors.length > 0) fail(`assistant error(s): ${d.assistantErrors.join(" | ").slice(0, 300)}`)
	if (d.assistantMessages === 0) fail("no assistant message recorded")
}

export const SCENARIOS: Scenario[] = [
	{
		id: "code-fix",
		covers: "core agent loop with built-in read/edit/bash tools on a failing test suite",
		prompt:
			"The test suite in this project fails. Run it with `node --test`, find the bugs in src/ and fix them so every test passes. Do not modify the test file.",
		check: (env, d) =>
			checks((fail) => {
				noHardErrors(d, fail)
				if (!testsPass(env)) fail("`node --test` still fails")
				const original = readFileSync(join(FIXTURES_DIR, "project", "pricing_test.js"), "utf8")
				if (read(env, "pricing_test.js") !== original) fail("test file was modified")
				if (!d.toolCalls.some((c) => c.name === "bash")) fail("bash tool was never used")
			}),
	},
	{
		id: "skill-model-invoked",
		covers: "user-level skill discovery and model-invoked skill_view; skill instructions followed",
		prompt:
			"Add a CHANGELOG.md entry under Unreleased saying that discount rounding was fixed. Follow this workspace's changelog conventions.",
		check: (env, d) =>
			checks((fail) => {
				noHardErrors(d, fail)
				if (!d.skillsLoaded.includes("upgrade-changelog")) fail("skill upgrade-changelog was not loaded")
				if (!/^- \[KMC-7731\] .+/m.test(read(env, "CHANGELOG.md"))) fail("CHANGELOG.md lacks a `- [KMC-7731] …` entry")
			}),
	},
	{
		id: "skill-autoload-mcp-py1-stdio",
		covers: "deterministic skill auto-load (triggers.prompt) + MCP stdio on the Python SDK 1.x",
		prompt: "Please do a ticket triage for ticket KIM-42 using the tickets_py1 MCP server.",
		check: (env, d) =>
			checks((fail) => {
				noHardErrors(d, fail)
				if (!d.skillsLoaded.includes("ticket-triage")) fail("skill ticket-triage was not auto-loaded")
				if (!calledMcp(d, "tickets_py1", "lookup_ticket")) fail("no successful tickets_py1/lookup_ticket call")
				const triage = read(env, "TRIAGE.md")
				if (!triage.startsWith("TRIAGE-PROTOCOL-v3")) fail("TRIAGE.md does not start with TRIAGE-PROTOCOL-v3")
				if (!triage.includes(ticketCode(env.ticketSecret, "KIM-42")))
					fail("TRIAGE.md lacks the server's resolution code")
			}),
	},
	{
		id: "mcp-py2-http",
		covers: "MCP streamable HTTP on the Python SDK 2.x; tool result reaches the model",
		prompt:
			"Use the lookup_ticket tool of the tickets_py2 MCP server to look up ticket KIM-77, then write only its resolution_code to the file code.txt.",
		check: (env, d) =>
			checks((fail) => {
				noHardErrors(d, fail)
				if (!calledMcp(d, "tickets_py2", "lookup_ticket")) fail("no successful tickets_py2/lookup_ticket call")
				if (read(env, "code.txt").trim() !== ticketCode(env.ticketSecret, "KIM-77"))
					fail("code.txt does not hold the exact code")
			}),
	},
	{
		id: "mcp-ts-sdk1-and-sdk2",
		covers: "MCP stdio on the TS SDK 1.x and streamable HTTP on the TS SDK 2.x in one turn",
		prompt:
			"Call the echo tool of the everything_v1 MCP server with the message 'alpha-v1', and the echo tool of the everything_v2 MCP server with the message 'beta-v2'. Then write both raw tool results, one per line, to echo.txt.",
		check: (env, d) =>
			checks((fail) => {
				noHardErrors(d, fail)
				if (!calledMcp(d, "everything_v1", "echo")) fail("no successful everything_v1/echo call")
				if (!calledMcp(d, "everything_v2", "echo")) fail("no successful everything_v2/echo call")
				const echo = read(env, "echo.txt")
				if (!echo.includes("alpha-v1") || !echo.includes("beta-v2")) fail("echo.txt lacks one of the echoes")
			}),
	},
	{
		id: "mcp-memory-stateful",
		covers: "stateful MCP server (server-memory) mutates its store through kimchi",
		prompt:
			"Using the memory MCP server, create an entity named 'kimchi-upgrade-probe' of type 'project' with the observation 'pricing module owner is team-shop'.",
		check: (env, d) =>
			checks((fail) => {
				noHardErrors(d, fail)
				if (!calledMcp(d, "memory")) fail("no successful memory MCP call")
				const store = existsSync(env.memoryFile) ? readFileSync(env.memoryFile, "utf8") : ""
				if (!store.includes("kimchi-upgrade-probe") || !store.includes("team-shop"))
					fail("memory store lacks the entity")
			}),
	},
]
