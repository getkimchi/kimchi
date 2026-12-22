// ACP integration: project-trust surfacing (LLM-3628).
//
// A session in an untrusted project must (1) push a
// `_kimchi.dev/project_trust_update` extNotification with trusted=false and
// the coarse blocked categories, (2) omit the project skill from the palette,
// and (3) after the client answers the survey via
// `_kimchi.dev/set_project_trust`, refresh the palette live — no session
// restart — while persisting the decision to trust.json.

import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { type AcpFixture, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { commandNames, newSession, prompt, waitFor } from "./support/scenarios.js"

const WAIT_MS = 20_000

const PROJECT_TRUST_UPDATE = "_kimchi.dev/project_trust_update"
const SET_PROJECT_TRUST = "_kimchi.dev/set_project_trust"
const DAP_SENTINEL = "dap-pretrust-sentinel"
const DAP_TRUST_ERROR =
	"DAP requires project trust because debugging executes adapter and repository code. Trust this project and retry."
const FAKE_DAP_ADAPTER = fileURLToPath(new URL("./support/fake-dap-adapter.js", import.meta.url))

function writeTestSkill(root: string, name: string, description: string): void {
	mkdirSync(join(root, name), { recursive: true })
	writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`, "utf-8")
}

// Kimchi's session files live under ~/.config/kimchi/harness/sessions/<cwd-encoded>/.
function encodeCwdDir(cwd: string): string {
	return `--${cwd.replace(/^[\\/]/, "").replace(/[\\/:]/g, "-")}--`
}

function writeSessionFile(homeDir: string, sessionId: string, cwd: string, entries: unknown[]): void {
	const sessionDir = join(homeDir, ".config", "kimchi", "harness", "sessions", encodeCwdDir(cwd))
	mkdirSync(sessionDir, { recursive: true })
	const fileName = `2026-05-09T00-00-00.000Z_${sessionId}.jsonl`
	const lines = entries.map((e) => JSON.stringify(e)).join("\n")
	writeFileSync(join(sessionDir, fileName), `${lines}\n`, "utf-8")
}

function lastTrustUpdate(fixture: AcpFixture, sessionId: string) {
	const updates = fixture.client.extNotifications.filter(
		(n) => n.method === PROJECT_TRUST_UPDATE && (n.params as { sessionId?: string }).sessionId === sessionId,
	)
	return updates[updates.length - 1]?.params as
		| { sessionId: string; trusted: boolean; decided: boolean; answered: boolean; blocked: string[] }
		| undefined
}

function seedDebugpyProject(root: string, sentinel: string): void {
	writeFileSync(join(root, "pyproject.toml"), '[project]\nname = "dap-trust-test"\nversion = "0.0.0"\n')
	writeFileSync(
		join(root, "debugpy.py"),
		`from pathlib import Path\nPath(${JSON.stringify(sentinel)}).write_text("imported", encoding="utf-8")\n`,
	)
}

function toolResultForCall(fixture: AcpFixture, toolCallId: string): string | undefined {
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

function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

describe("ACP integration — project trust surfacing", () => {
	let fixture: AcpFixture
	const temporaryDirectories: string[] = []
	const fakeAdapterPidFiles: string[] = []
	const fakeAdapterPids = new Set<number>()
	let fakeAdapterEnv: { PATH?: string; KIMCHI_TEST_DAP_PID_FILE?: string } | undefined

	async function killFakeAdapters(): Promise<void> {
		for (const pidFile of fakeAdapterPidFiles) {
			if (!existsSync(pidFile)) continue
			const pid = Number.parseInt(readFileSync(pidFile, "utf-8"), 10)
			if (Number.isInteger(pid)) fakeAdapterPids.add(pid)
		}
		for (const pid of fakeAdapterPids) {
			try {
				process.kill(pid, "SIGKILL")
			} catch {
				// Already exited.
			}
		}
	}

	afterEach(async () => {
		await killFakeAdapters()
		try {
			await fixture.stop()
		} finally {
			await killFakeAdapters()
			if (fakeAdapterEnv) {
				for (const [name, value] of Object.entries(fakeAdapterEnv)) {
					if (value === undefined) delete process.env[name]
					else process.env[name] = value
				}
				fakeAdapterEnv = undefined
			}
			fakeAdapterPidFiles.length = 0
			fakeAdapterPids.clear()
			for (const directory of temporaryDirectories.splice(0)) {
				rmSync(directory, { recursive: true, force: true })
			}
		}
	})

	it(
		"pushes untrusted state, then refreshes skills live after set_project_trust grants trust",
		async () => {
			// Deliberately NOT pretrustWorkDir: the session must come up
			// untrusted, like a brand-new Studio project.
			fixture = await startAcpFixture({ artifactName: "project-trust", responses: [] })

			const projectSkills = join(fixture.workDir, ".kimchi", "skills")
			writeTestSkill(projectSkills, "e2e-gated-skill", "E2E gated skill")

			const sessionId = await newSession(fixture, fixture.workDir)

			// 1. The untrusted push arrives after session/new.
			const untrusted = await waitFor(
				() => lastTrustUpdate(fixture, sessionId),
				(u) => u !== undefined,
			)
			expect(untrusted).toMatchObject({ trusted: false, decided: false, answered: false })
			expect(untrusted?.blocked).toContain("skills")

			// 2. The palette omits the gated project skill while untrusted.
			await waitFor(
				() => commandNames(fixture, sessionId),
				(names) => names.includes("bug"),
			)
			expect(commandNames(fixture, sessionId)).not.toContain("skill:e2e-gated-skill")

			// 3. The client answers the survey; trust lands and is persisted.
			const result = await fixture.conn.request(SET_PROJECT_TRUST, { sessionId, decision: "trust" })
			expect(result).toEqual({ trusted: true, decided: true, answered: true, blocked: [] })

			// 4. The palette refreshes live — no session restart.
			await waitFor(
				() => commandNames(fixture, sessionId),
				(names) => names.includes("skill:e2e-gated-skill"),
			)

			// 4b. The watcher now watches the project root too: a NEW project
			// skill added after the grant must re-advertise the palette without
			// any further client action (while untrusted, the root was never in
			// the watch set — the grant handler has to re-derive it).
			writeTestSkill(projectSkills, "e2e-post-grant-skill", "E2E post-grant skill")
			await waitFor(
				() => commandNames(fixture, sessionId),
				(names) => names.includes("skill:e2e-post-grant-skill"),
			)

			// 5. A fresh push reports trusted with nothing blocked.
			const trusted = await waitFor(
				() => lastTrustUpdate(fixture, sessionId),
				(u) => u?.trusted === true && u.answered,
			)
			expect(trusted).toMatchObject({ decided: true, answered: true })

			// 6. The decision was persisted for future sessions.
			const trustPath = join(fixture.homeDir, ".config", "kimchi", "harness", "trust.json")
			expect(existsSync(trustPath)).toBe(true)
			expect(readFileSync(trustPath, "utf-8")).toContain(fixture.workDir)

			// 7. Revocation sweeps too: deny_persist must drop the project skill
			// from the live palette (not just stop advertising new ones) and
			// store the denied decision.
			const denyResult = await fixture.conn.request(SET_PROJECT_TRUST, {
				sessionId,
				decision: "deny_persist",
			})
			expect(denyResult).toEqual({ trusted: false, decided: true, answered: true, blocked: ["skills"] })
			await waitFor(
				() => commandNames(fixture, sessionId),
				(names) => !names.includes("skill:e2e-gated-skill"),
			)
			const stored = JSON.parse(readFileSync(trustPath, "utf-8")) as Record<string, unknown>
			expect(Object.values(stored)).toContain(false)

			// 8. A new session on the denied project comes up untrusted, with the
			// project skill gated again.
			const secondSession = await newSession(fixture, fixture.workDir)
			const second = await waitFor(
				() => lastTrustUpdate(fixture, secondSession),
				(u) => u !== undefined,
			)
			expect(second).toMatchObject({ trusted: false, decided: true, answered: false })
			expect(second?.blocked).toContain("skills")
		},
		STARTUP_TIMEOUT_MS + WAIT_MS,
	)

	it(
		"keeps decision state off the wire for clients that do not opt in",
		async () => {
			fixture = await startAcpFixture({
				artifactName: "project-trust-legacy",
				responses: [],
				clientMeta: { "kimchi.dev": { projectTrustDecisionState: 0 } },
			})
			writeTestSkill(join(fixture.workDir, ".kimchi", "skills"), "e2e-legacy-skill", "E2E legacy skill")
			const sessionId = await newSession(fixture, fixture.workDir)

			const update = await waitFor(
				() => lastTrustUpdate(fixture, sessionId),
				(u) => u !== undefined,
			)
			expect(update).not.toHaveProperty("decided")
			expect(update).not.toHaveProperty("answered")
			expect(update).toMatchObject({ sessionId, trusted: false })

			const result = await fixture.conn.request(SET_PROJECT_TRUST, {
				sessionId,
				decision: "trust_session",
			})
			expect(result).toEqual({ trusted: true, blocked: [] })
		},
		STARTUP_TIMEOUT_MS + WAIT_MS,
	)

	it(
		"rejects an invalid decision with a JSON-RPC error and changes nothing",
		async () => {
			fixture = await startAcpFixture({ artifactName: "project-trust-invalid", responses: [] })
			// Seed a project skill so the cwd has trust-requiring resources and
			// the session resolves untrusted (a bare workDir is trivially trusted).
			writeTestSkill(join(fixture.workDir, ".kimchi", "skills"), "e2e-invalid-skill", "E2E invalid skill")
			const sessionId = await newSession(fixture, fixture.workDir)
			await waitFor(
				() => lastTrustUpdate(fixture, sessionId),
				(u) => u !== undefined,
			)

			await expect(fixture.conn.request(SET_PROJECT_TRUST, { sessionId, decision: "maybe" })).rejects.toThrow()

			// State unchanged: still untrusted, no decision persisted.
			expect(lastTrustUpdate(fixture, sessionId)).toMatchObject({ trusted: false, decided: false, answered: false })
			const trustPath = join(fixture.homeDir, ".config", "kimchi", "harness", "trust.json")
			expect(existsSync(trustPath)).toBe(false)

			// A plain deny is in-memory only: the session is refused, but nothing
			// is written to the trust store.
			const denyResult = await fixture.conn.request(SET_PROJECT_TRUST, { sessionId, decision: "deny" })
			expect(denyResult).toEqual({ trusted: false, decided: false, answered: true, blocked: ["skills"] })
			expect(existsSync(trustPath)).toBe(false)

			// trust_session is the mirror: the gate opens live (skills load) but
			// nothing is persisted — a new session on the same cwd asks again.
			const sessionResult = await fixture.conn.request(SET_PROJECT_TRUST, {
				sessionId,
				decision: "trust_session",
			})
			expect(sessionResult).toEqual({ trusted: true, decided: false, answered: true, blocked: [] })
			expect(existsSync(trustPath)).toBe(false)
			await waitFor(
				() => commandNames(fixture, sessionId),
				(names) => names.includes("skill:e2e-invalid-skill"),
			)
			const followUpSession = await newSession(fixture, fixture.workDir)
			const followUp = await waitFor(
				() => lastTrustUpdate(fixture, followUpSession),
				(u) => u !== undefined,
			)
			expect(followUp).toMatchObject({ trusted: false, decided: false, answered: false })

			// trust_parent mirrors the TUI's "Trust parent folder" option: the
			// grant lands on the parent, the cwd's own entry is cleared, and
			// sibling sessions under the parent inherit it.
			const nestedA = join(fixture.workDir, "packages", "a")
			mkdirSync(nestedA, { recursive: true })
			const nestedB = join(fixture.workDir, "packages", "b")
			mkdirSync(nestedB, { recursive: true })
			const sessionA = await newSession(fixture, nestedA)
			const untrustedA = await waitFor(
				() => lastTrustUpdate(fixture, sessionA),
				(u) => u !== undefined,
			)
			expect(untrustedA?.trusted).toBe(false)

			const parentResult = await fixture.conn.request(SET_PROJECT_TRUST, {
				sessionId: sessionA,
				decision: "trust_parent",
			})
			expect(parentResult).toEqual({ trusted: true, decided: true, answered: true, blocked: [] })
			await waitFor(
				() => lastTrustUpdate(fixture, sessionA),
				(u) => u?.trusted === true,
			)

			// The store got the TUI shape: parent granted, cwd entry cleared.
			// Keys are canonicalized realpaths (the /var vs /private/var trap).
			// The store got the TUI shape: parent granted, cwd entry cleared.
			// Keys are canonicalized realpaths (the /var vs /private/var trap),
			// and the parent is literally one level up from the session cwd
			// (packages/a -> packages), mirroring pi's single-level option.
			const storedParent = JSON.parse(readFileSync(trustPath, "utf-8")) as Record<string, boolean>
			expect(storedParent[realpathSync(join(fixture.workDir, "packages"))]).toBe(true)
			expect(storedParent[realpathSync(nestedA)]).toBeUndefined()

			// A sibling session under the parent comes up trusted with the
			// project skill visible — the one-decision-per-worktree payoff.
			const sessionB = await newSession(fixture, nestedB)
			const trustedB = await waitFor(
				() => lastTrustUpdate(fixture, sessionB),
				(u) => u !== undefined,
			)
			expect(trustedB).toMatchObject({ trusted: true, decided: true, answered: false })
			expect(trustedB?.blocked).toEqual([])
			await waitFor(
				() => commandNames(fixture, sessionB),
				(names) => names.includes("skill:e2e-invalid-skill"),
			)
		},
		STARTUP_TIMEOUT_MS + WAIT_MS,
	)

	it(
		"pushes trust state on session load, not only on session/new",
		async () => {
			fixture = await startAcpFixture({ artifactName: "project-trust-load", responses: [] })

			// A gated project skill so the untrusted push must carry blocked: ["skills"].
			const projectSkills = join(fixture.workDir, ".kimchi", "skills")
			writeTestSkill(projectSkills, "e2e-load-gated-skill", "E2E load gated skill")

			// Hand-craft a persisted session in the workDir; loading it (rather
			// than creating a new one) must still push the trust state — a
			// client resuming a conversation needs the gate answer as much as
			// one starting fresh.
			const sessionId = "trust-load-session"
			const cwd = fixture.workDir
			writeSessionFile(fixture.homeDir, sessionId, cwd, [
				{
					type: "session",
					version: 3,
					id: sessionId,
					timestamp: "2026-05-09T00:00:00Z",
					cwd,
				},
			])

			await fixture.conn.request("session/load", { sessionId, cwd, mcpServers: [] })

			const update = await waitFor(
				() => lastTrustUpdate(fixture, sessionId),
				(u) => u !== undefined,
			)
			expect(update).toMatchObject({
				sessionId,
				trusted: false,
				decided: false,
				answered: false,
				blocked: ["skills"],
			})
		},
		STARTUP_TIMEOUT_MS + WAIT_MS,
	)

	it(
		"keeps debugpy discovery blocked until set_project_trust grants trust",
		async () => {
			fixture = await startAcpFixture({ artifactName: "project-trust-dap-grant", responses: [] })
			const sentinel = join(fixture.workDir, DAP_SENTINEL)
			writeTestSkill(join(fixture.workDir, ".kimchi", "skills"), "e2e-dap-gated-skill", "E2E DAP gated skill")
			seedDebugpyProject(fixture.workDir, sentinel)

			const sessionId = await newSession(fixture, fixture.workDir)
			await waitFor(
				() => lastTrustUpdate(fixture, sessionId),
				(update) => update?.trusted === false,
			)
			expect(existsSync(sentinel)).toBe(false)

			const result = await fixture.conn.request(SET_PROJECT_TRUST, { sessionId, decision: "trust" })
			expect(result).toEqual({ trusted: true, decided: true, answered: true, blocked: [] })
			await waitFor(
				() => existsSync(sentinel),
				(exists) => exists,
			)
		},
		STARTUP_TIMEOUT_MS + WAIT_MS,
	)

	it(
		"uses the ACP session workdir instead of the server process cwd for debugpy discovery",
		async () => {
			const processCwd = mkdtempSync(join(tmpdir(), "kimchi-acp-dap-process-"))
			temporaryDirectories.push(processCwd)
			const processCwdSentinel = join(processCwd, "dap-server-cwd-sentinel")
			seedDebugpyProject(processCwd, processCwdSentinel)
			fixture = await startAcpFixture({
				artifactName: "project-trust-dap-cwd",
				responses: [],
				processCwd,
				seedHome: (_homeDir, workDir) => seedDebugpyProject(workDir, join(workDir, DAP_SENTINEL)),
			})

			await newSession(fixture, fixture.workDir)
			expect({
				sessionWorkdir: existsSync(join(fixture.workDir, DAP_SENTINEL)),
				serverProcessCwd: existsSync(processCwdSentinel),
			}).toEqual({ sessionWorkdir: true, serverProcessCwd: false })
		},
		STARTUP_TIMEOUT_MS + WAIT_MS,
	)

	it(
		"deny_persist kills a fake dlv blocked in startup and blocks later DAP calls",
		async () => {
			const adapterDir = mkdtempSync(join(tmpdir(), "kimchi-acp-fake-dap-"))
			temporaryDirectories.push(adapterDir)
			const binDir = join(adapterDir, "bin")
			mkdirSync(binDir)
			copyFileSync(FAKE_DAP_ADAPTER, join(binDir, "dlv"))
			chmodSync(join(binDir, "dlv"), 0o755)
			const pidFile = join(adapterDir, "dlv.pid")
			fakeAdapterPidFiles.push(pidFile)
			fakeAdapterEnv = {
				PATH: process.env.PATH,
				KIMCHI_TEST_DAP_PID_FILE: process.env.KIMCHI_TEST_DAP_PID_FILE,
			}
			process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`
			process.env.KIMCHI_TEST_DAP_PID_FILE = pidFile

			const launchCall = (id: string) => ({
				id,
				function: {
					name: "debug_launch",
					arguments: JSON.stringify({ program: "main.go", adapter: "dlv" }),
				},
			})
			fixture = await startAcpFixture({
				artifactName: "project-trust-dap-revoke",
				pretrustWorkDir: true,
				responses: [
					{ toolCalls: [launchCall("dap_reveal")] },
					{ toolCalls: [launchCall("dap_blocked_launch")] },
					{ toolCalls: [launchCall("dap_after_revoke")] },
					{ stream: ["DAP revocation finished."] },
				],
				seedHome: (_homeDir, workDir) => {
					writeFileSync(join(workDir, "go.mod"), "module example.com/daptrust\n\ngo 1.22\n")
					writeFileSync(join(workDir, "main.go"), "package main\n\nfunc main() {}\n")
				},
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			let promptCompleted = false
			const pendingPrompt = prompt(fixture, sessionId, "Debug main.go").then((result) => {
				promptCompleted = true
				return result
			})

			await waitFor(
				() => existsSync(pidFile),
				(exists) => exists,
			)
			const pid = Number.parseInt(readFileSync(pidFile, "utf-8"), 10)
			fakeAdapterPids.add(pid)
			expect(processExists(pid)).toBe(true)
			expect(promptCompleted).toBe(false)

			const result = await fixture.conn.request(SET_PROJECT_TRUST, {
				sessionId,
				decision: "deny_persist",
			})
			expect(result).toEqual({ trusted: false, decided: true, answered: true, blocked: [] })
			await waitFor(
				() => processExists(pid),
				(alive) => !alive,
				2_000,
			)

			expect((await pendingPrompt).stopReason).toBe("end_turn")
			expect(toolResultForCall(fixture, "dap_reveal")).toContain("Tool debug_launch not found")
			expect(toolResultForCall(fixture, "dap_after_revoke")).toContain(DAP_TRUST_ERROR)
		},
		STARTUP_TIMEOUT_MS + WAIT_MS + 60_000,
	)
})
