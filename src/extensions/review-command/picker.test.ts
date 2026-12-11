import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { getReviewTargetChoices } from "../review-targets/index.js"
import { resolveReviewTarget } from "../review-targets/resolve.js"
import { type BareReviewRequest, REVIEW_TARGET_SYNTAX, type ReviewTargetChoices } from "../review-targets/types.js"
import { selectBareTarget } from "./command.js"

const temporaryDirectories: string[] = []

afterEach(() => {
	vi.unstubAllEnvs()
	for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" })
}

function repository(): string {
	const root = mkdtempSync(join(tmpdir(), "review-bare-picker-"))
	temporaryDirectories.push(root)
	git(root, "init", "--initial-branch=main")
	git(root, "config", "user.name", "Bare fixture")
	git(root, "config", "user.email", "[EMAIL_ADDRESS_1]")
	writeFileSync(join(root, "source.ts"), "export const value = 1\n")
	git(root, "add", "source.ts")
	git(root, "commit", "-m", "base")
	return root
}

function commitFeature(root: string): void {
	git(root, "checkout", "-b", "feature")
	writeFileSync(join(root, "source.ts"), "export const value = 2\n")
	git(root, "add", "source.ts")
	git(root, "commit", "-m", "feature")
}

function addSubmodule(root: string): string {
	const source = repository()
	git(root, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "sub")
	git(root, "add", ".gitmodules", "sub")
	git(root, "commit", "-m", "add submodule")
	return source
}

function advanceSubmodule(root: string, source: string): void {
	writeFileSync(join(source, "source.ts"), "export const value = 3\n")
	git(source, "commit", "-am", "advance submodule")
	const nested = join(root, "sub")
	git(nested, "-c", "protocol.file.allow=always", "fetch", "origin")
	git(nested, "checkout", "--detach", "origin/main")
}

function writeOwned(root: string, path: string): void {
	const destination = join(root, path)
	mkdirSync(join(destination, ".."), { recursive: true })
	writeFileSync(destination, "generated or user-owned")
}

function bare(): BareReviewRequest {
	return { kind: "bare", fetch: false, panel: { lenses: [], all: false, concurrency: 1 } }
}

describe("bare review target selection", () => {
	it("keeps the picker fallback when only generated review files changed", async () => {
		const root = repository()
		writeOwned(root, ".kimchi/review-output/runs/old/state/panel.json")
		const ctx = createCommandContext()
		ctx.cwd = root
		vi.mocked(ctx.ui.select).mockResolvedValue(undefined)
		const selection = await selectBareTarget(bare(), ctx, { choices: getReviewTargetChoices })
		expect(selection.request).toBeUndefined()
		expect(vi.mocked(ctx.ui.select).mock.calls[0]?.[1]).toEqual(["Branch (default)", "Working tree"])
		expect(ctx.ui.notify).not.toHaveBeenCalledWith("Reviewing working tree changes.", "info")
	})

	it.each(["branch", "working-tree"] as const)("reuses discovery fetch for %s", async (targetKind) => {
		const root = repository()
		const remoteSandbox = mkdtempSync(join(tmpdir(), "review-bare-fetch-remote-"))
		temporaryDirectories.push(remoteSandbox)
		const upstream = join(remoteSandbox, "upstream.git")
		git(remoteSandbox, "init", "--bare", upstream)
		git(root, "remote", "add", "origin", upstream)
		git(root, "push", "--set-upstream", "origin", "main")
		git(root, "fetch", "origin")
		if (targetKind === "branch") commitFeature(root)
		else writeFileSync(join(root, "source.ts"), "export const value = 2\n")

		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
		const bin = join(remoteSandbox, "instrumented-bin")
		const log = join(remoteSandbox, "git-invocations.log")
		mkdirSync(bin)
		writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$REVIEW_GIT_LOG"\nexec "${realGit}" "$@"\n`)
		chmodSync(join(bin, "git"), 0o755)
		vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`)
		vi.stubEnv("REVIEW_GIT_LOG", log)
		const ctx = createCommandContext()
		ctx.cwd = root

		const selection = await selectBareTarget({ ...bare(), fetch: true }, ctx, { choices: getReviewTargetChoices })
		if (!selection.request) throw new Error(`Expected an automatically selected ${targetKind}`)
		expect(selection.request).toMatchObject({ kind: targetKind, fetch: true })
		expect(selection.remoteAlreadyFetched).toBe(true)
		const target = await resolveReviewTarget(selection.request, {
			root,
			contextDir: join(remoteSandbox, "context"),
			remoteAlreadyFetched: selection.remoteAlreadyFetched,
		})
		await target.cleanup()

		const fetches = readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line.includes(" fetch "))
		expect(fetches.filter((line) => line.endsWith("fetch --no-tags --no-recurse-submodules origin"))).toHaveLength(1)
		expect(fetches.filter((line) => line.includes("+refs/heads/main:refs/remotes/origin/main"))).toHaveLength(
			targetKind === "branch" ? 1 : 0,
		)
	})

	it("reviews a committed-ahead branch with only generated review files as clean", async () => {
		const root = repository()
		commitFeature(root)
		writeOwned(root, ".kimchi/review-output/runs/old/state/panel.json")
		const ctx = createCommandContext()
		ctx.cwd = root

		const selection = await selectBareTarget(bare(), ctx, { choices: getReviewTargetChoices })

		expect(selection.request).toMatchObject({
			kind: "branch",
			branch: "refs/heads/feature",
			base: "refs/heads/main",
			includeWorkingTree: false,
		})
		expect(ctx.ui.select).not.toHaveBeenCalled()
		expect(ctx.ui.input).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith("Reviewing branch feature against main.", "info")
	})

	it("includes a real user edit alongside generated review files with a committed-ahead branch", async () => {
		const root = repository()
		commitFeature(root)
		writeOwned(root, ".kimchi/review-output/runs/old/state/panel.json")
		writeFileSync(join(root, "source.ts"), "export const value = 3\n")
		const ctx = createCommandContext()
		ctx.cwd = root

		const selection = await selectBareTarget(bare(), ctx, { choices: getReviewTargetChoices })

		expect(selection.request).toMatchObject({
			kind: "branch",
			branch: "refs/heads/feature",
			base: "refs/heads/main",
			includeWorkingTree: true,
		})
		expect(ctx.ui.select).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Reviewing branch feature against main (including uncommitted changes).",
			"info",
		)
	})

	it("keeps the picker when an ahead branch has unresolved conflicts", async () => {
		const root = repository()
		commitFeature(root)
		git(root, "checkout", "main")
		writeFileSync(join(root, "source.ts"), "export const value = 3\n")
		git(root, "commit", "-am", "main change")
		git(root, "checkout", "feature")
		expect(() => git(root, "merge", "main")).toThrow()
		const ctx = createCommandContext()
		ctx.cwd = root
		vi.mocked(ctx.ui.select).mockResolvedValue(undefined)

		const selection = await selectBareTarget(bare(), ctx, { choices: getReviewTargetChoices })

		expect(selection.request).toBeUndefined()
		expect(ctx.ui.select).toHaveBeenCalledOnce()
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(
			"Reviewing branch feature against main (including uncommitted changes).",
			"info",
		)
	})

	it("automatically selects a clean ahead branch with a committed submodule change", async () => {
		const root = repository()
		const source = addSubmodule(root)
		commitFeature(root)
		advanceSubmodule(root, source)
		git(root, "add", "sub")
		git(root, "commit", "-m", "bump submodule")
		const discovered = await getReviewTargetChoices(bare(), { root })
		const ctx = createCommandContext()
		ctx.cwd = root

		const selection = await selectBareTarget(bare(), ctx, { choices: vi.fn(async () => discovered) })

		expect(discovered.workingTreeStatus).toBe("clean")
		expect(selection.request).toMatchObject({
			kind: "branch",
			branch: "refs/heads/feature",
			includeWorkingTree: false,
		})
		expect(ctx.ui.select).not.toHaveBeenCalled()
	})

	it.each([false, true])("keeps the picker for a changed submodule pointer when ahead is %s", async (ahead) => {
		const root = repository()
		const source = addSubmodule(root)
		if (ahead) commitFeature(root)
		advanceSubmodule(root, source)
		const discovered = await getReviewTargetChoices(bare(), { root })
		const ctx = createCommandContext()
		ctx.cwd = root
		vi.mocked(ctx.ui.select).mockResolvedValue(undefined)

		const selection = await selectBareTarget(bare(), ctx, { choices: vi.fn(async () => discovered) })

		expect(discovered.choices[0].available).toBe(false)
		expect(discovered.choices[0].unavailableReason).toContain("submodule")
		expect(discovered.choices[0].unavailableReason).toContain("Branch")
		expect(selection.request).toBeUndefined()
		expect(ctx.ui.select).toHaveBeenCalledOnce()
	})

	it("reviews a dirty working tree when the current branch has nothing ahead", async () => {
		const root = repository()
		writeOwned(root, ".kimchi/review-output/runs/old/state/panel.json")
		writeOwned(root, ".kimchi/notes/user-owned.ts")
		const ctx = createCommandContext()
		ctx.cwd = root

		const selection = await selectBareTarget(bare(), ctx, { choices: getReviewTargetChoices })

		expect(selection.request).toMatchObject({ kind: "working-tree", fetch: false })
		expect(ctx.ui.select).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith("Reviewing working tree changes.", "info")
	})

	it("preserves --fetch when selecting the current branch before the headless fallback", async () => {
		const ctx = createCommandContext()
		ctx.hasUI = false
		const request = { ...bare(), fetch: true }
		const choices = vi.fn(
			async (): Promise<ReviewTargetChoices> => ({
				syntax: REVIEW_TARGET_SYNTAX,
				workingTreeStatus: "clean",
				flaggedPaths: [],
				flaggedPathCount: 0,
				choices: [
					{ kind: "working-tree", available: true, preselected: false },
					{
						kind: "branch",
						available: true,
						preselected: true,
						baseSuggestion: {
							ref: "refs/remotes/origin/HEAD",
							resolvedRef: "refs/remotes/origin/main",
							source: "remote-default",
						},
						currentBranch: { ref: "refs/heads/feature", hasCommitsAheadOfBase: true },
					},
				],
			}),
		)

		const selection = await selectBareTarget(request, ctx, { choices })

		expect(selection.request).toMatchObject({
			kind: "branch",
			branch: "refs/heads/feature",
			base: "refs/remotes/origin/HEAD",
			includeWorkingTree: false,
			fetch: true,
		})
		expect(selection.message).toBeUndefined()
		expect(ctx.ui.select).not.toHaveBeenCalled()
	})

	it("keeps the picker fallback when no base can be inferred", async () => {
		const ctx = createCommandContext()
		vi.mocked(ctx.ui.select).mockResolvedValue(undefined)
		const choices = vi.fn(
			async (): Promise<ReviewTargetChoices> => ({
				syntax: REVIEW_TARGET_SYNTAX,
				workingTreeStatus: "edits",
				flaggedPaths: [],
				flaggedPathCount: 0,
				choices: [
					{ kind: "working-tree", available: true, preselected: true },
					{ kind: "branch", available: true, preselected: false, requiresExplicitBase: true },
				],
			}),
		)

		const selection = await selectBareTarget(bare(), ctx, { choices })

		expect(selection.request).toBeUndefined()
		expect(ctx.ui.select).toHaveBeenCalledOnce()
	})

	it.each([false, true])("keeps the picker when the working tree is unavailable and ahead is %s", async (ahead) => {
		const ctx = createCommandContext()
		vi.mocked(ctx.ui.select).mockResolvedValue(undefined)
		const choices = vi.fn(
			async (): Promise<ReviewTargetChoices> => ({
				syntax: REVIEW_TARGET_SYNTAX,
				workingTreeStatus: "possible-edits",
				flaggedPaths: [],
				flaggedPathCount: 0,
				choices: [
					{ kind: "working-tree", available: false, preselected: false },
					{
						kind: "branch",
						available: true,
						preselected: true,
						baseSuggestion: { ref: "refs/heads/main", source: "remote-default" },
						currentBranch: { ref: "refs/heads/feature", hasCommitsAheadOfBase: ahead },
					},
				],
			}),
		)

		const selection = await selectBareTarget(bare(), ctx, { choices })

		expect(selection.request).toBeUndefined()
		expect(ctx.ui.select).toHaveBeenCalledOnce()
	})

	it.each([false, true])("keeps the picker when paths are flagged and ahead is %s", async (ahead) => {
		const ctx = createCommandContext()
		vi.mocked(ctx.ui.select).mockResolvedValue(undefined)
		const choices = vi.fn(
			async (): Promise<ReviewTargetChoices> => ({
				syntax: REVIEW_TARGET_SYNTAX,
				workingTreeStatus: "possible-edits",
				flaggedPaths: ["source.ts"],
				flaggedPathCount: 1,
				choices: [
					{ kind: "working-tree", available: true, preselected: true },
					{
						kind: "branch",
						available: true,
						preselected: false,
						baseSuggestion: { ref: "refs/heads/main", source: "remote-default" },
						currentBranch: { ref: "refs/heads/feature", hasCommitsAheadOfBase: ahead },
					},
				],
			}),
		)

		const selection = await selectBareTarget(bare(), ctx, { choices })

		expect(selection.request).toBeUndefined()
		expect(ctx.ui.select).toHaveBeenCalledOnce()
	})

	it("cancels branch selection instead of using the suggested base after Esc", async () => {
		const ctx = createCommandContext()
		const choices = vi.fn(
			async () =>
				({
					syntax: [],
					choices: [
						{ kind: "working-tree", preselected: false },
						{ kind: "branch", preselected: true, baseSuggestion: { ref: "origin/main" } },
					],
				}) as unknown as ReviewTargetChoices,
		)
		vi.mocked(ctx.ui.select).mockResolvedValue("Branch (default)")
		vi.mocked(ctx.ui.input).mockResolvedValueOnce("feature").mockResolvedValueOnce(undefined)

		await expect(selectBareTarget(bare(), ctx, { choices })).resolves.toEqual({})
	})

	it("uses the suggested base only when the submitted base is empty", async () => {
		const ctx = createCommandContext()
		const choices = vi.fn(
			async () =>
				({
					syntax: [],
					choices: [
						{ kind: "working-tree", preselected: false },
						{ kind: "branch", preselected: true, baseSuggestion: { ref: "origin/main" } },
					],
				}) as unknown as ReviewTargetChoices,
		)
		vi.mocked(ctx.ui.select).mockResolvedValue("Branch (default)")
		vi.mocked(ctx.ui.input).mockResolvedValueOnce("feature").mockResolvedValueOnce("")

		const selection = await selectBareTarget(bare(), ctx, { choices })
		expect(selection.request).toMatchObject({ kind: "branch", branch: "feature", base: "origin/main" })
	})

	it("rejects malformed choices without a branch entry", async () => {
		const ctx = createCommandContext()
		ctx.hasUI = false
		const malformed = {
			choices: [{ kind: "working-tree", preselected: false }],
			syntax: REVIEW_TARGET_SYNTAX,
			workingTreeStatus: "clean",
			flaggedPaths: [],
			flaggedPathCount: 0,
		} as unknown as ReviewTargetChoices
		await expect(selectBareTarget(bare(), ctx, { choices: vi.fn(async () => malformed) })).rejects.toMatchObject({
			code: "invalid_target_choices",
		})
	})
})
