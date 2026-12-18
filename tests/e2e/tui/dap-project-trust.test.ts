// Regression coverage for LLM-4937: adapter discovery must not execute
// worktree Python code before the user trusts the project.

import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { STARTUP_TIMEOUT_MS, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const SENTINEL = "dap-pretrust-sentinel"
const TRUST_ERROR =
	"DAP requires project trust because debugging executes adapter and repository code. Trust this project and retry."

function seedDebugpySentinel(workDir: string): void {
	mkdirSync(join(workDir, ".kimchi", "skills", "dap-trust-resource"), { recursive: true })
	writeFileSync(
		join(workDir, ".kimchi", "skills", "dap-trust-resource", "SKILL.md"),
		"---\nname: dap-trust-resource\ndescription: Requires a project trust decision.\n---\nBody.\n",
	)
	writeFileSync(join(workDir, "pyproject.toml"), '[project]\nname = "dap-trust-test"\nversion = "0.0.0"\n')
	writeFileSync(join(workDir, "app.py"), 'print("debug me")\n')
	writeFileSync(
		join(workDir, "debugpy.py"),
		`from pathlib import Path\nPath(${JSON.stringify(SENTINEL)}).write_text("imported", encoding="utf-8")\n`,
	)
}

async function declineTrust(terminal: Terminal): Promise<void> {
	await waitForText(terminal, "Trust project folder?", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
	for (let i = 0; i < 3; i++) {
		terminal.keyDown()
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
	terminal.submit("")
}

function toolResultForCall(
	fixture: { fake: { requests: { body: unknown }[] } },
	toolCallId: string,
): string | undefined {
	for (const request of fixture.fake.requests) {
		const body = request.body as
			| { messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }> }
			| undefined
		for (const message of body?.messages ?? []) {
			if (message.role === "tool" && message.tool_call_id === toolCallId) {
				return typeof message.content === "string" ? message.content : JSON.stringify(message.content)
			}
		}
	}
	return undefined
}

test("untrusted DAP discovery never imports a worktree debugpy module", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "dap-project-trust-untrusted",
			trustWorkDir: false,
			responses: [
				{
					toolCalls: [
						{
							id: "dap_reveal",
							function: { name: "debug_launch", arguments: JSON.stringify({ program: "app.py" }) },
						},
					],
				},
				{
					toolCalls: [
						{
							id: "dap_trust_rejection",
							function: { name: "debug_launch", arguments: JSON.stringify({ program: "app.py" }) },
						},
					],
				},
				{ stream: ["DAP trust check finished."] },
			],
			seedHome: (_homeDir, workDir) => seedDebugpySentinel(workDir),
			beforeReady: declineTrust,
		},
		async (fixture, trace) => {
			expect(existsSync(join(fixture.workDir, SENTINEL))).toBe(false)
			trace.step("startup did not import the untrusted debugpy module")

			terminal.submit("Debug app.py")
			await waitForText(terminal, "DAP trust check finished.", { timeoutMs: STREAM_TIMEOUT_MS })

			expect(existsSync(join(fixture.workDir, SENTINEL))).toBe(false)
			const revealResult = toolResultForCall(fixture, "dap_reveal")
			expect(revealResult).toContain("Tool debug_launch not found")
			expect(revealResult).not.toContain(TRUST_ERROR)
			expect(toolResultForCall(fixture, "dap_trust_rejection")).toContain(TRUST_ERROR)
			trace.step("normal reveal preceded the exact trust rejection on the second debug_launch call")
		},
	)
})

test("trusted DAP startup retains module detection", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "dap-project-trust-trusted-control",
			responses: [],
			seedHome: (_homeDir, workDir) => seedDebugpySentinel(workDir),
		},
		async (fixture, trace) => {
			const deadline = Date.now() + STREAM_TIMEOUT_MS
			while (!existsSync(join(fixture.workDir, SENTINEL)) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			expect(existsSync(join(fixture.workDir, SENTINEL))).toBe(true)
			trace.step("trusted startup imported the safe debugpy fixture")
		},
	)
})
