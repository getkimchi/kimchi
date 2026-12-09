// ACP black-box sentinel for workspace-provided native TypeScript. The fake
// compiler is a controlled script, not repository TypeScript: executing it
// writes its PID, so an untrusted negative assertion is meaningful only when
// the paired trusted case proves the same fixture executes.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, describe, expect, it } from "vitest"
import { latestAgentChatRequest } from "../tui/support/fake-openai-server.js"
import { type AcpFixture, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt, waitFor } from "./support/scenarios.js"

const SET_PROJECT_TRUST = "_kimchi.dev/set_project_trust"

function seedNativeSentinel(fixture: AcpFixture): { executable: string; pidFile: string } {
	const typescript = join(fixture.workDir, "node_modules", "typescript")
	const executable = join(typescript, "bin", "tsc")
	const pidFile = join(fixture.workDir, "native-execution.pid")
	mkdirSync(join(typescript, "bin"), { recursive: true })
	writeFileSync(join(fixture.workDir, "package.json"), '{"name":"native-sentinel","type":"commonjs"}\n')
	writeFileSync(join(fixture.workDir, "main.ts"), "const before: number = 1\nconst after: number = 2\n")
	writeFileSync(
		executable,
		`#!/usr/bin/env node
const { writeFileSync } = require("node:fs")
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
let input = Buffer.alloc(0)
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk])
  while (true) {
    const end = input.indexOf("\\r\\n\\r\\n")
    if (end < 0) break
    const length = Number(/Content-Length: (\\d+)/i.exec(input.subarray(0, end).toString())?.[1])
    if (!Number.isFinite(length) || input.length < end + 4 + length) break
    const message = JSON.parse(input.subarray(end + 4, end + 4 + length).toString())
    input = input.subarray(end + 4 + length)
    if (message.id !== undefined) {
      const result = message.method === "initialize" ? { capabilities: {} } : {}
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
      process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n"), body]))
    }
  }
})
setInterval(() => {}, 1000)
`,
	)
	chmodSync(executable, 0o755)
	return { executable, pidFile }
}

function editResponses() {
	return [
		{
			stream: ["Editing main.ts."],
			toolCalls: [
				{
					function: {
						name: "edit",
						arguments: JSON.stringify({
							path: "main.ts",
							edits: [{ oldText: "const before: number = 1", newText: "const before: number = 3" }],
						}),
					},
				},
			],
		},
		{ stream: ["done"] },
	]
}

function advertisedLspTools(fixture: AcpFixture): string[] {
	const body = latestAgentChatRequest(fixture.fake.requests)?.body as
		| { tools?: Array<{ function?: { name?: string } }> }
		| undefined
	return (body?.tools ?? []).map((tool) => tool.function?.name ?? "").filter((name) => name.startsWith("lsp_"))
}

function pidIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

describe("ACP integration — TypeScript project trust", () => {
	let fixture: AcpFixture

	afterEach(async () => {
		if (fixture) {
			const pidFile = join(fixture.workDir, "native-execution.pid")
			if (existsSync(pidFile)) {
				try {
					process.kill(Number(readFileSync(pidFile, "utf-8")), "SIGKILL")
				} catch {
					// Revocation or fixture shutdown already reaped the sentinel.
				}
			}
		}
		await fixture?.stop()
	})

	it("does not execute the native payload in an untrusted workspace", async () => {
		fixture = await startAcpFixture({ artifactName: "lsp-native-untrusted", responses: editResponses() })
		const { pidFile } = seedNativeSentinel(fixture)
		const sessionId = await newSession(fixture, fixture.workDir)

		expect((await prompt(fixture, sessionId, "Edit main.ts once.")).stopReason).toBe("end_turn")
		// The edit and its file-sync work have settled before the negative check.
		expect(readFileSync(join(fixture.workDir, "main.ts"), "utf-8")).toContain("before: number = 3")
		await delay(250)
		expect(existsSync(pidFile)).toBe(false)
	})

	it("executes the trusted sentinel, then terminates it before revocation returns", async () => {
		fixture = await startAcpFixture({
			artifactName: "lsp-native-trusted",
			responses: editResponses(),
			pretrustWorkDir: true,
		})
		const { pidFile } = seedNativeSentinel(fixture)
		const sessionId = await newSession(fixture, fixture.workDir)

		expect((await prompt(fixture, sessionId, "Edit main.ts once.")).stopReason).toBe("end_turn")
		const pid = await waitFor(
			() => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf-8")) : 0),
			(value) => value > 0 && pidIsAlive(value),
		)
		// This positive case makes the untrusted sentinel assertion load-bearing.
		expect(pidIsAlive(pid)).toBe(true)

		await fixture.conn.request(SET_PROJECT_TRUST, { sessionId, decision: "deny" })
		// No polling: the trust write must not answer before the tree is gone.
		expect(pidIsAlive(pid)).toBe(false)
	})

	it("stops advertising the TypeScript LSP tools on the turn after a denial, and restores them after a grant", async () => {
		fixture = await startAcpFixture({
			artifactName: "lsp-native-revoke-tools",
			responses: [...editResponses(), { stream: ["denied turn"] }, { stream: ["granted turn"] }],
			pretrustWorkDir: true,
		})
		seedNativeSentinel(fixture)
		const sessionId = await newSession(fixture, fixture.workDir)

		expect((await prompt(fixture, sessionId, "Edit main.ts once.")).stopReason).toBe("end_turn")
		expect(advertisedLspTools(fixture)).toContain("lsp_diagnostics")

		await fixture.conn.request(SET_PROJECT_TRUST, { sessionId, decision: "deny" })
		expect((await prompt(fixture, sessionId, "Say hi.")).stopReason).toBe("end_turn")
		expect(advertisedLspTools(fixture)).toEqual([])

		await fixture.conn.request(SET_PROJECT_TRUST, { sessionId, decision: "trust_session" })
		expect((await prompt(fixture, sessionId, "Say hi again.")).stopReason).toBe("end_turn")
		expect(advertisedLspTools(fixture)).toContain("lsp_diagnostics")
	})

	it(
		"grant stays lazy and a later edit activates the trusted sentinel",
		async () => {
			fixture = await startAcpFixture({ artifactName: "lsp-native-lazy-grant", responses: editResponses() })
			const { pidFile } = seedNativeSentinel(fixture)
			const sessionId = await newSession(fixture, fixture.workDir)

			await fixture.conn.request(SET_PROJECT_TRUST, { sessionId, decision: "trust" })
			await delay(250)
			expect(existsSync(pidFile)).toBe(false)

			expect((await prompt(fixture, sessionId, "Edit main.ts once.")).stopReason).toBe("end_turn")
			await waitFor(
				() => existsSync(pidFile),
				(exists) => exists,
			)
		},
		STARTUP_TIMEOUT_MS + 60_000,
	)
})
