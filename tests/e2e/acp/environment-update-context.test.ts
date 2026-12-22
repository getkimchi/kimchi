import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { chatRequests } from "../tui/support/wire-requests.js"
import { STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const responses = Array.from({ length: 9 }, () => ({
	match: (request: { body: unknown }) => JSON.stringify(request.body).includes("PROBE"),
	stream: ["Done."],
}))
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" })
const seedHome = (_homeDir: string, workDir: string) => git(workDir, "init", "-b", "main")

function lastBranch(fixture: Parameters<typeof chatRequests>[0]): string | undefined {
	const body = JSON.stringify(chatRequests(fixture).at(-1)?.body)
	return [...body.matchAll(/- Git branch(?: \(recorded at session start\))?:\s*([^\s"\\]+)/g)].at(-1)?.[1]
}

function environmentUpdateCount(fixture: Parameters<typeof chatRequests>[0]): number {
	return (JSON.stringify(chatRequests(fixture).at(-1)?.body).match(/Environment update/g) ?? []).length
}

it(
	"refreshes the Git branch after resuming an older session",
	async () => {
		const first = await startAcpFixture({
			artifactName: "environment-resume-before",
			keepDirsOnStop: true,
			seedHome,
			responses,
		})
		const { homeDir: home, workDir: repo } = first
		const sessionId = await newSession(first, repo)
		try {
			await prompt(first, sessionId, "PROBE 1")
			git(repo, "switch", "-c", "feature")
			await prompt(first, sessionId, "PROBE 2")
		} finally {
			await first.stop()
		}

		git(repo, "symbolic-ref", "HEAD", "refs/heads/main")
		const second = await startAcpFixture({
			artifactName: "environment-resume-after",
			homeDirOverride: home,
			workDirOverride: repo,
			responses,
		})
		try {
			await second.conn.loadSession({ sessionId, cwd: repo, mcpServers: [] })
			await prompt(second, sessionId, "PROBE 3")
			expect(lastBranch(second)).toBe("main")
			const afterResume = environmentUpdateCount(second)

			await prompt(second, sessionId, "PROBE 4")
			expect(environmentUpdateCount(second)).toBe(afterResume)
			expect(JSON.stringify(second.client.sessionUpdates)).not.toContain("environment_update")

			await second.conn.loadSession({ sessionId, cwd: repo, mcpServers: [] })
			expect(JSON.stringify(second.client.sessionUpdates)).not.toContain("environment_update")
		} finally {
			await second.stop()
		}
	},
	STARTUP_TIMEOUT_MS * 2,
)

it(
	"resends the current environment after compaction without repeating it on the next turn",
	async () => {
		const fixture = await startAcpFixture({ artifactName: "environment-compaction", seedHome, responses })
		try {
			const sessionId = await newSession(fixture, fixture.workDir)
			await prompt(fixture, sessionId, "PROBE 1")
			git(fixture.workDir, "switch", "-c", "feature")
			for (const n of [2, 3, 4]) await prompt(fixture, sessionId, `PROBE ${n}`)
			const compaction: unknown = await fixture.conn.request("_kimchi.dev/compact", { sessionId, force: true })
			assert.ok(
				typeof compaction === "object" &&
					compaction !== null &&
					"status" in compaction &&
					compaction.status === "completed",
			)

			await prompt(fixture, sessionId, "PROBE 5")
			expect(JSON.stringify(chatRequests(fixture).at(-1)?.body)).toContain("- Git branch: feature")
			const afterCompaction = environmentUpdateCount(fixture)

			await prompt(fixture, sessionId, "PROBE 6")
			expect(environmentUpdateCount(fixture)).toBe(afterCompaction)
			expect(JSON.stringify(fixture.client.sessionUpdates)).not.toContain("environment_update")
		} finally {
			await fixture.stop()
		}
	},
	STARTUP_TIMEOUT_MS,
)

it(
	"includes origin when Git advertises a partial-clone filter",
	async () => {
		const fixture = await startAcpFixture({
			artifactName: "environment-partial-clone",
			seedHome: (_homeDir, repo) => {
				git(repo, "init", "-b", "main")
				git(repo, "remote", "add", "origin", "https://github.com/getkimchi/kimchi.git")
				git(repo, "config", "remote.origin.partialclonefilter", "blob:none")
				git(repo, "config", "remote.origin.promisor", "true")
			},
			responses,
		})
		try {
			const verbose = execFileSync("git", ["remote", "--verbose"], { cwd: fixture.workDir, encoding: "utf8" })
			expect(verbose).toContain("(fetch) [blob:none]")
			const sessionId = await newSession(fixture, fixture.workDir)
			await prompt(fixture, sessionId, "PROBE")
			expect(JSON.stringify(chatRequests(fixture).at(-1)?.body)).toContain(
				"- Git remote (recorded at session start): https://github.com/getkimchi/kimchi.git",
			)
		} finally {
			await fixture.stop()
		}
	},
	STARTUP_TIMEOUT_MS,
)
