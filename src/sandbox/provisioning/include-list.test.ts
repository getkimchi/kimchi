import type { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import { excludesBaseFilePattern, listGitUntrackedFiles } from "./include-list.js"

interface FakeChild extends EventEmitter {
	stdout: Readable
	stderr: Readable
	stdin: null
}

function makeFakeChild(opts: { stdout?: string; exitCode: number }): FakeChild {
	const child = new EventEmitter() as FakeChild
	child.stdout = Readable.from([opts.stdout ?? ""], { objectMode: false })
	child.stderr = Readable.from([""], { objectMode: false })
	child.stdin = null
	setImmediate(() => child.emit("close", opts.exitCode))
	return child
}

describe("excludesBaseFilePattern", () => {
	it("matches base file exclusions by basename", () => {
		expect(excludesBaseFilePattern(".env")).toBe(true)
		expect(excludesBaseFilePattern("src/.env")).toBe(true)
		expect(excludesBaseFilePattern(".envrc")).toBe(true)
		expect(excludesBaseFilePattern(".DS_Store")).toBe(true)
		expect(excludesBaseFilePattern("nested/dir/.DS_Store")).toBe(true)
	})

	it("matches .env.* basenames anywhere in the tree", () => {
		expect(excludesBaseFilePattern(".env.local")).toBe(true)
		expect(excludesBaseFilePattern("src/.env.production")).toBe(true)
	})

	it("matches *.log and *.tmp extensions anywhere", () => {
		expect(excludesBaseFilePattern("app.log")).toBe(true)
		expect(excludesBaseFilePattern("logs/access.log")).toBe(true)
		expect(excludesBaseFilePattern("scratch/foo.tmp")).toBe(true)
	})

	it("does not match arbitrary files", () => {
		expect(excludesBaseFilePattern("src/index.ts")).toBe(false)
		expect(excludesBaseFilePattern("README.md")).toBe(false)
		expect(excludesBaseFilePattern(".envoy")).toBe(false)
		expect(excludesBaseFilePattern("environment.ts")).toBe(false)
	})
})

describe("listGitUntrackedFiles", () => {
	it("invokes `git ls-files --others --exclude-standard -z`", async () => {
		let calledArgs: readonly string[] | undefined
		const fakeSpawn: typeof spawn = ((_cmd: string, args?: readonly string[]) => {
			calledArgs = args
			return makeFakeChild({ stdout: "scratch/.env\0", exitCode: 0 })
		}) as unknown as typeof spawn
		const result = await listGitUntrackedFiles("/dummy", undefined, fakeSpawn)
		expect(calledArgs).toEqual(["ls-files", "--others", "--exclude-standard", "-z"])
		expect(result).toEqual(["scratch/.env"])
	})

	it("returns an empty list when git is unavailable", async () => {
		const fakeSpawn: typeof spawn = (() => makeFakeChild({ exitCode: 128 })) as unknown as typeof spawn
		expect(await listGitUntrackedFiles("/dummy", undefined, fakeSpawn)).toEqual([])
	})
})
