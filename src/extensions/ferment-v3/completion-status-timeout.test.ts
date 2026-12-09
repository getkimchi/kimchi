import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { readBaseline, readPublishState } from "./completion.js"

const mocks = vi.hoisted(() => ({ statusTimesOut: true }))

vi.mock("./git.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./git.js")>()
	return {
		...actual,
		git: vi.fn((cwd: string, args: string[], signal: AbortSignal | undefined, options?: object) =>
			args[0] === "status" && mocks.statusTimesOut
				? Promise.reject(Object.assign(new Error("Command failed: git status"), { killed: true }))
				: actual.git(cwd, args, signal, options),
		),
	}
})

function run(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
}

async function committedRepo(): Promise<string> {
	const repo = await mkdtemp(join(tmpdir(), "ferment-v3-status-timeout-"))
	onTestFinished(() => rm(repo, { recursive: true, force: true }))
	run(repo, "init", "-q", "-b", "main")
	run(repo, "config", "user.email", "test@example.com")
	run(repo, "config", "user.name", "Test")
	run(repo, "config", "commit.gpgSign", "false")
	await writeFile(join(repo, "file.txt"), "before\n")
	run(repo, "add", "file.txt")
	run(repo, "commit", "-qm", "initial")
	return repo
}

describe("readPublishState when git status times out", () => {
	it("still publishes when HEAD moved, without running git status", async () => {
		const repo = await committedRepo()
		const baseline = await readBaseline(repo)
		await writeFile(join(repo, "file.txt"), "after\n")
		run(repo, "commit", "-qam", "work")

		await expect(readPublishState(repo, baseline)).resolves.toEqual({ kind: "publish" })
	})

	it("still publishes a feature branch with commits ahead", async () => {
		const repo = await committedRepo()
		run(repo, "switch", "-qc", "feat/work")
		await writeFile(join(repo, "file.txt"), "after\n")
		run(repo, "commit", "-qam", "work")

		await expect(readPublishState(repo, null)).resolves.toEqual({ kind: "publish" })
	})
})

describe("readPublishState when git status times out and nothing else found work", () => {
	it("reports status_timeout, never no_repository", async () => {
		const repo = await committedRepo()
		const baseline = await readBaseline(repo)

		await expect(readPublishState(repo, baseline)).resolves.toEqual({ kind: "status_timeout" })
	})
})
