import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type AutocompleteItem, CombinedAutocompleteProvider } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseReviewTargetArgs } from "../review-targets/parser.js"
import { reviewArgumentCompletions } from "./completions.js"

const temporaryDirectories: string[] = []
afterEach(() => {
	for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
	vi.unstubAllEnvs()
})

function repository(): string {
	const root = mkdtempSync(join(tmpdir(), "review-completions-"))
	temporaryDirectories.push(root)
	const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" })
	git("init", "--initial-branch=main")
	git("config", "user.name", "Review Fixture")
	git("config", "user.email", "review@example.invalid")
	writeFileSync(join(root, "value.txt"), "base\n")
	git("add", "value.txt")
	git("commit", "-m", "base")
	git("branch", "feature")
	git("branch", "master")
	git("update-ref", "refs/remotes/origin/remote-only", "HEAD")
	return root
}

async function suggestions(root: string, line: string) {
	const provider = new CombinedAutocompleteProvider(
		[{ name: "review", getArgumentCompletions: (prefix) => reviewArgumentCompletions(prefix, root) }],
		root,
	)
	return provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal, force: false })
}

function apply(provider: CombinedAutocompleteProvider, line: string, item: AutocompleteItem, prefix: string): string {
	return provider.applyCompletion([line], 0, line.length, item, prefix).lines[0]
}

function labeled(items: AutocompleteItem[], label: string): AutocompleteItem {
	const item = items.find((candidate) => candidate.label === label)
	if (!item) throw new Error(`Missing completion ${label} in ${JSON.stringify(items)}`)
	return item
}

describe("review completion application through Pi", () => {
	it("completes an option name and root argument", async () => {
		const root = repository()
		const result = await suggestions(root, "/review feature --")
		if (!result) throw new Error("Expected --base suggestion")
		expect(
			apply(
				new CombinedAutocompleteProvider([], root),
				"/review feature --",
				labeled(result.items, "--base"),
				result.prefix,
			),
		).toBe("/review feature --base")
	})

	it("completes an equals-form base without erasing the target", async () => {
		const root = repository()
		const result = await suggestions(root, "/review feature --base=ma")
		if (!result) throw new Error("Expected a base suggestion")
		expect(
			apply(
				new CombinedAutocompleteProvider([], root),
				"/review feature --base=ma",
				labeled(result.items, "master"),
				result.prefix,
			),
		).toBe("/review feature --base=master")
	})

	it("offers local and remote preferences only for branch targets", async () => {
		const root = repository()
		for (const value of ["local", "remote"]) {
			const result = await suggestions(root, "/review feature --prefer ")
			if (!result) throw new Error("Expected preference suggestions")
			expect(
				apply(
					new CombinedAutocompleteProvider([], root),
					"/review feature --prefer ",
					labeled(result.items, value),
					result.prefix,
				),
			).toBe(`/review feature --prefer ${value}`)
		}
	})

	it("avoids Git subprocesses for preference and lens values, but fetches refs for a base", async () => {
		const root = repository()
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
		const bin = join(root, "instrumented-bin")
		mkdirSync(bin)
		const log = join(root, "git-invocations.log")
		writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$REVIEW_GIT_LOG"\nexec "${realGit}" "$@"\n`)
		chmodSync(join(bin, "git"), 0o755)
		vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`)
		vi.stubEnv("REVIEW_GIT_LOG", log)

		expect(await suggestions(root, "/review feature --prefer ")).not.toBeNull()
		expect((await suggestions(root, "/review feature --lens spec"))?.items).not.toHaveLength(0)
		expect(existsSync(log)).toBe(false)

		expect(await suggestions(root, "/review feature --base=ma")).not.toBeNull()
		expect(readFileSync(log, "utf8")).toContain("for-each-ref")
	})

	it("does not offer preferences on working-tree or PR targets", async () => {
		const root = repository()
		expect(await suggestions(root, "/review --lens spec working-tree --prefer ")).toBeNull()
		expect(await suggestions(root, "/review working-tree --base=ma")).toBeNull()
		expect(await suggestions(root, "/review https://github.com/owner/repository/pull/42 --prefer ")).toBeNull()
	})

	it.each([
		"/review feature --lens",
		"/review feature --lens ",
		"/review feature --lens sp",
		"/review feature --lens=sp",
		"/review feature --concurrency",
		"/review feature --concurrency ",
		"/review feature --concurrency=sp",
	])("does not reject while completing %s", async (line) => {
		const root = repository()
		await expect(suggestions(root, line)).resolves.toBeDefined()
	})

	it.each([
		"/review feature --lens ",
		"/review feature --lens sp",
		"/review feature --lens=sp",
	])("offers lens values for %s", async (line) => {
		const root = repository()
		const result = await suggestions(root, line)
		expect(result?.items.map((item) => item.label)).toContain("spec")
	})

	it("retains the full target when completing later flags", async () => {
		const root = repository()
		const result = await suggestions(root, "/review working-tree --f")
		if (!result) throw new Error("Expected --fetch suggestion")
		expect(
			apply(
				new CombinedAutocompleteProvider([], root),
				"/review working-tree --f",
				labeled(result.items, "--fetch"),
				result.prefix,
			),
		).toBe("/review working-tree --fetch")
	})

	it("does not offer the removed --custom-lenses flag", async () => {
		const root = repository()
		expect((await suggestions(root, "/review working-tree --"))?.items.map((item) => item.label)).not.toContain(
			"--custom-lenses",
		)
		await expect(suggestions(root, "/review working-tree --custom-lenses ")).resolves.toBeNull()
		await expect(suggestions(root, "/review working-tree --custom-lenses lenses")).resolves.toBeNull()
		await expect(suggestions(root, "/review working-tree --custom-lenses=lenses")).resolves.toBeNull()
	})

	it("treats context values as files and resumes target option completion afterward", async () => {
		const root = repository()
		expect((await suggestions(root, "/review working-tree --"))?.items.map((item) => item.label)).toContain("--context")
		await expect(suggestions(root, "/review working-tree --context ")).resolves.toBeNull()
		await expect(suggestions(root, "/review working-tree --context=notes.md")).resolves.toBeNull()
		const result = await suggestions(root, "/review feature --context notes.md --")
		expect(result?.items.map((item) => item.label)).toContain("--base")
	})

	it.each(["--concurrency=2", "--lens=spec"])("completes --base with the earlier %s option intact", async (option) => {
		const root = repository()
		const line = `/review ${option} feature --base=ma`
		const result = await suggestions(root, line)
		if (!result) throw new Error("Expected a base suggestion")
		expect(
			apply(new CombinedAutocompleteProvider([], root), line, labeled(result.items, "master"), result.prefix),
		).toBe(`/review ${option} feature --base=master`)
	})
})

describe("review target grammar completions", () => {
	it("rejects a working-tree preference under the shared parser", () => {
		expect(() => parseReviewTargetArgs(["working-tree", "--prefer", "local"])).toThrow(
			/can only be used with a branch target/,
		)
		expect(() => parseReviewTargetArgs(["feature", "--prefer", "local"])).not.toThrow()
	})
})
