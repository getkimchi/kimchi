import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ADVERTISED_CAPABILITIES } from "../../../src/modes/acp/capabilities.js"
import type { FakeResponseScript } from "../tui/support/fake-openai-server.js"
import { createPRWatchTargets } from "../tui/support/pr-watch-targets.js"
import { chatRequests } from "../tui/support/wire-requests.js"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const PR_URL = "https://github.com/example/kimchi-lab/pull/42"
const GH_LOG = "gh-calls.log"
const PLAN_REVIEW_CAPABILITIES: ClientCapabilities = {
	fs: { readTextFile: false, writeTextFile: false },
	elicitation: { form: {} },
}

function bashCall(id: string, command: string): FakeResponseScript {
	return { toolCalls: [{ id, function: { name: "bash", arguments: JSON.stringify({ command }) } }] }
}

/** Publishes as the open-pr skill says: the push and the PR each as its own command, with literal arguments. */
function responses(watchAvailable: boolean): FakeResponseScript[] {
	return [
		bashCall("implement", "printf 'fixed\\n' > answer.txt"),
		bashCall("commit", "git add answer.txt && git commit -m 'feat: fix parser'"),
		bashCall("push", "git push -u origin feature-42"),
		bashCall("pr", "gh pr create --title 'Fix parser' --body 'Fixes the parser'"),
		{
			stream: [
				`Opened ${PR_URL}.${watchAvailable ? " PR Watch is fixing CI and review feedback." : " PR Watch isn't available in this client, so CI and review fixes won't start automatically."}`,
			],
		},
	]
}

/** The permission cards the client was shown for the run's push or PR command. */
function publishPermissionRequests(fixture: AcpFixture): string[] {
	return fixture.client.permissionRequests
		.map((request) => JSON.stringify(request.toolCall.rawInput ?? ""))
		.filter((input) => input.includes("git push") || input.includes("gh pr create"))
}

function encodeCwdDir(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

function sessionLog(homeDir: string, sessionId: string): string {
	const root = join(homeDir, ".config", "kimchi", "harness", "sessions")
	const file = readdirSync(root)
		.flatMap((dir) => readdirSync(join(root, dir)).map((entry) => join(root, dir, entry)))
		.find((entry) => entry.endsWith(`_${sessionId}.jsonl`))
	if (!file) throw new Error("Missing Ferment session log")
	return file
}

function customEntries(homeDir: string, sessionId: string, customType: string): Array<Record<string, unknown>> {
	return readFileSync(sessionLog(homeDir, sessionId), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === "custom" && entry.customType === customType)
}

describe("Ferment V3 ACP flow", () => {
	const fixtures: AcpFixture[] = []
	const roots: string[] = []

	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.stop()
		for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
		vi.unstubAllEnvs()
	})

	async function start(optedIn: boolean): Promise<{ fixture: AcpFixture; sessionId: string; root: string }> {
		const root = mkdtempSync(join(tmpdir(), `ferment-v3-acp-${optedIn ? "watch" : "plain"}-`))
		roots.push(root)
		const [target] = createPRWatchTargets(root, [42])
		// The remote's default branch must be known (and not the feature branch) for /ferment to approve the publish.
		execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: target.cwd })
		const stateFile = join(root, "state.json")
		writeFileSync(stateFile, JSON.stringify({ targets: [{ ...target, kind: "passed" }] }))
		vi.stubEnv("GH_TOKEN", "pr-watch-fixture-token")
		vi.stubEnv("KIMCHI_TEST_PR_WATCH", stateFile)
		const fixture = await startAcpFixture({
			artifactName: `ferment-v3-acp-${optedIn ? "watch" : "plain"}`,
			workDirOverride: target.cwd,
			pretrustWorkDir: true,
			clientMeta: { "kimchi.dev": { prMonitoring: optedIn, backgroundRuns: optedIn } },
			extensionPath: fileURLToPath(new URL("../fixtures/pr-watch-github-api.js", import.meta.url)),
			responses: responses(optedIn),
			seedHome: (homeDir) => {
				const bin = join(homeDir, "gh-bin")
				mkdirSync(bin, { recursive: true })
				writeFileSync(
					join(bin, "gh"),
					`#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(root, GH_LOG)}'\nif [ "$1" = pr ] && [ "$2" = create ]; then\n  printf '%s\\n' '${PR_URL}'\nelif [ "$1" = auth ] && [ "$2" = token ]; then\n  printf '%s\\n' pr-watch-fixture-token\nelse\n  printf 'unexpected gh args: %s\\n' "$*" >&2\n  exit 1\nfi\n`,
				)
				chmodSync(join(bin, "gh"), 0o755)
				vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`)
			},
		})
		fixtures.push(fixture)
		const sessionId = await newSession(fixture, target.cwd)
		return { fixture, sessionId, root }
	}

	it("gives a plain client one ordinary prompt and no watch", async () => {
		const { fixture, sessionId, root } = await start(false)

		const result = await prompt(fixture, sessionId, "/ferment fix the parser")
		expect(result.stopReason).toBe("end_turn")
		expect(chatRequests(fixture)).toHaveLength(5)
		// The run's own push and PR are approved without a card (ferment_internal).
		expect(publishPermissionRequests(fixture)).toEqual([])
		expect(readFileSync(join(root, GH_LOG), "utf8")).toContain("pr create")
		const requestBodies = chatRequests(fixture).map((request) => JSON.stringify(request.body))
		expect(requestBodies[0]).toContain("## /ferment run")
		expect(requestBodies.join("\n")).not.toContain("The /ferment task is complete")
		expect(requestBodies.join("\n")).not.toContain("list_ferments")
		expect(result.chunks).toContain(PR_URL)
		expect(result.chunks).toContain("PR Watch isn't available in this client")
		expect(result.chunks).not.toContain("The /ferment task is complete")
		expect(customEntries(fixture.homeDir, sessionId, "pr_watch")).toEqual([])
	})

	it("starts PR Watch with auto-fix for CI and review comments for an opted-in client", async () => {
		const { fixture, sessionId } = await start(true)

		const result = await prompt(fixture, sessionId, "/ferment fix the parser")
		expect(result.stopReason).toBe("end_turn")
		await expect.poll(() => customEntries(fixture.homeDir, sessionId, "pr_watch").length).toBeGreaterThan(0)
		const entries = customEntries(fixture.homeDir, sessionId, "pr_watch")
		expect(entries.at(-1)?.data).toMatchObject({
			targets: [{ url: PR_URL, enabled: true, autoFix: true, mode: "all" }],
		})
	})

	async function startBusy(artifactName: string) {
		let release!: () => void
		const hold = new Promise<void>((resolve) => {
			release = resolve
		})
		const fixture = await startAcpFixture({
			artifactName,
			responses: [{ holdUntil: hold, stream: ["Original turn complete."] }],
		})
		fixtures.push(fixture)
		const sessionId = await newSession(fixture, fixture.workDir)
		return { fixture, sessionId, release }
	}

	it("refuses a /ferment sent while a prompt is in progress, like any other prompt", async () => {
		const { fixture, sessionId, release } = await startBusy("ferment-v3-busy-refused")
		const first = prompt(fixture, sessionId, "hold the ordinary turn")
		await expect.poll(() => chatRequests(fixture)).toHaveLength(1)

		const busy = await prompt(fixture, sessionId, "/ferment queue this objective")
		expect(busy.stopReason).toBe("ERROR")
		expect(String(busy.error)).toContain("a prompt is already in progress for this session")
		expect(busy.chunks).toBe("")
		release()
		await expect(first).resolves.toMatchObject({ stopReason: "end_turn" })
		expect(chatRequests(fixture)).toHaveLength(1)
	})

	it("returns usage and refusals as ordinary text to a plain client", async () => {
		const fixture = await startAcpFixture({ artifactName: "ferment-v3-command-replies", responses: [] })
		fixtures.push(fixture)
		const sessionId = await newSession(fixture, fixture.workDir)

		const usage = await prompt(fixture, sessionId, "/ferment")
		expect(usage.chunks).toContain("Usage: /ferment <what to build or fix>")
		await fixture.conn.request("session/set_config_option", {
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})
		const plan = await prompt(fixture, sessionId, "/ferment do work")
		expect(plan.chunks).toContain("Leave Plan mode to start a /ferment run.")
		expect(chatRequests(fixture)).toHaveLength(0)
	})

	it("keeps the original Plan-review prompt open through Start as ferment and allows a follow-up", async () => {
		const fixture = await startAcpFixture({
			artifactName: "ferment-v3-plan-review",
			extraArgs: ["--plan"],
			responses: [
				{
					stream: ["Here is my plan."],
					toolCalls: [
						{
							function: {
								name: "submit_plan",
								arguments: JSON.stringify({ plan: "# Plan: Cache Layer\n\n## Goal\nAdd a cache layer." }),
							},
						},
					],
				},
				{ stream: ["Ferment output inside the original prompt."] },
				{ stream: ["Follow-up output."] },
			],
			clientCapabilities: PLAN_REVIEW_CAPABILITIES,
			clientMeta: { "kimchi.dev": { ...ADVERTISED_CAPABILITIES } },
		})
		fixtures.push(fixture)
		const sessionId = await newSession(fixture, fixture.workDir)
		fixture.client.answerNextElicitationWith({ action: "accept", content: { value: "Start as ferment" } })

		const first = await prompt(fixture, sessionId, "Make me a plan and ferment it")
		expect(first.stopReason).toBe("end_turn")
		expect(first.chunks).toContain("Ferment output inside the original prompt.")

		const followUp = await prompt(fixture, sessionId, "Confirm the session still works")
		expect(followUp.stopReason).toBe("end_turn")
		expect(followUp.chunks).toContain("Follow-up output.")
	})

	it("replays the visible PR answer but not the custom run entry", async () => {
		const fixture = await startAcpFixture({ artifactName: "ferment-v3-replay", responses: [] })
		fixtures.push(fixture)
		const sessionId = "tui-created-ferment-v3"
		const cwd = fixture.workDir
		const dir = join(fixture.homeDir, ".config", "kimchi", "harness", "sessions", encodeCwdDir(cwd))
		mkdirSync(dir, { recursive: true })
		const assistantUsage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}
		writeFileSync(
			join(dir, `2026-12-09T00-00-00.000Z_${sessionId}.jsonl`),
			`${[
				{ type: "session", version: 3, id: sessionId, timestamp: "2026-12-09T00:00:00Z", cwd },
				{
					type: "message",
					id: "user-1",
					parentId: null,
					timestamp: "2026-12-09T00:00:01Z",
					message: { role: "user", content: "fix the parser", timestamp: 1 },
				},
				{
					type: "custom",
					id: "run-1",
					parentId: "user-1",
					timestamp: "2026-12-09T00:00:02Z",
					customType: "kimchi_ferment_run",
					data: {
						id: "run-1",
						objective: "fix the parser",
						trigger: "command",
						startedAt: "2026-12-09T00:00:02Z",
						startHead: "before",
						switchedToAuto: true,
						outcome: "pr_opened",
					},
				},
				{
					type: "message",
					id: "assistant-1",
					parentId: "run-1",
					timestamp: "2026-12-09T00:00:04Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: `Opened ${PR_URL}` }],
						api: "openai-responses",
						provider: "fake",
						model: "basic",
						usage: assistantUsage,
						stopReason: "stop",
						timestamp: 1,
					},
				},
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		)

		await fixture.conn.request("session/load", { sessionId, cwd, mcpServers: [] })
		const text = fixture.client.agentTextBySession().get(sessionId) ?? ""
		expect(text).toContain(`Opened ${PR_URL}`)
		expect(text).not.toContain("The /ferment task is complete")
		expect(text).not.toContain("pr_opened")
		expect(chatRequests(fixture)).toHaveLength(0)
	})
})
