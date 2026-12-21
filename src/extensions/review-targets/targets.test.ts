import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { submitFinding } from "../review-submit/store.js"
import { parseReviewTargetArgs } from "./parser.js"
import { cleanupStaleReviewSnapshots, getReviewTargetChoices, resolveReviewTarget } from "./resolve.js"
import { REVIEW_SNAPSHOT_REF_PREFIX } from "./snapshot.js"
import type { ExplicitReviewRequest, ProviderAnchorMap, ResolveReviewTargetOptions } from "./types.js"

function reviewFinding(path: string, line: number, description: string) {
	return {
		path,
		line,
		title: description,
		description,
		explanation: `Static inspection of ${path}:${line} supports this target fixture finding.`,
		suggestion: "Fix the reviewed behavior.",
		priority: "P2" as const,
		type: "bug" as const,
	}
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

function gitBuffer(cwd: string, ...args: string[]): Buffer {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "buffer",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	})
}

function write(root: string, path: string, contents: string | Buffer): void {
	const destination = join(root, path)
	mkdirSync(dirname(destination), { recursive: true })
	writeFileSync(destination, contents)
}

function fileDigests(root: string): Record<string, string> {
	const result: Record<string, string> = {}
	const visit = (directory: string) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.name === ".git") continue
			const path = join(directory, entry.name)
			const key = relative(root, path)
			const metadata = lstatSync(path)
			if (metadata.isSymbolicLink()) result[key] = `link:${readlinkSync(path)}`
			else if (metadata.isDirectory()) visit(path)
			else result[key] = `${metadata.mode & 0o777}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`
		}
	}
	visit(root)
	return result
}

function checkoutState(root: string) {
	const indexPath = git(root, "rev-parse", "--path-format=absolute", "--git-path", "index")
	return {
		branch: git(root, "symbolic-ref", "--short", "HEAD"),
		head: git(root, "rev-parse", "HEAD"),
		index: readFileSync(indexPath),
		status: gitBuffer(root, "status", "--porcelain=v2", "-z", "--untracked-files=all").toString("base64"),
		stash: gitBuffer(root, "stash", "list", "--format=%H").toString("utf8"),
		files: fileDigests(root),
	}
}

function expectCheckoutState(root: string, before: ReturnType<typeof checkoutState>): void {
	const after = checkoutState(root)
	expect(after.branch).toBe(before.branch)
	expect(after.head).toBe(before.head)
	expect(after.index.equals(before.index)).toBe(true)
	expect(after.status).toBe(before.status)
	expect(after.stash).toBe(before.stash)
	expect(after.files).toEqual(before.files)
}

function snapshotRefs(root: string): string[] {
	const output = git(root, "for-each-ref", "--format=%(refname)", REVIEW_SNAPSHOT_REF_PREFIX)
	return output ? output.split("\n") : []
}

function fixtureFiles(): Record<string, string | Buffer> {
	return {
		".gitignore": "ignored.txt\n",
		"both.txt": "base\nsecond\n",
		"staged.txt": "base\n",
		"deleted.txt": "delete me\n",
		"old-name.txt": "rename base\nshared two\nshared three\n",
		"binary.bin": Buffer.from([0, 1, 2, 3]),
		"mode.sh": "#!/bin/sh\nexit 0\n",
		"stash.txt": "stash base\n",
	}
}

// Every test runs many real git commands, which a busy runner makes slow.
describe("review target resolution", { timeout: 30_000 }, () => {
	let sandbox: string
	let repo: string

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "kimchi-review-targets-"))
		repo = join(sandbox, "repo")
		mkdirSync(repo)
		const home = join(sandbox, "home")
		const xdg = join(sandbox, "xdg")
		const globalConfig = join(sandbox, "global.gitconfig")
		mkdirSync(home, { recursive: true })
		mkdirSync(xdg, { recursive: true })
		writeFileSync(globalConfig, "")
		for (const [name, value] of Object.entries({
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: globalConfig,
			HOME: home,
			XDG_CONFIG_HOME: xdg,
		}))
			vi.stubEnv(name, value)
		git(repo, "init", "--initial-branch=main")
		git(repo, "config", "user.name", "Test User")
		git(repo, "config", "user.email", "test@example.com")
		git(repo, "config", "commit.gpgsign", "false")
		git(repo, "config", "tag.gpgsign", "false")
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(sandbox, { recursive: true, force: true })
	})

	function initialize(files: Record<string, string | Buffer> = { "file.txt": "one\ntwo\nthree\n" }): string {
		for (const [path, contents] of Object.entries(files)) write(repo, path, contents)
		git(repo, "add", "--all")
		git(repo, "commit", "-m", "initial")
		return git(repo, "rev-parse", "HEAD")
	}

	function options(context = "context"): ResolveReviewTargetOptions {
		return { root: repo, contextDir: join(sandbox, context) }
	}

	async function resolve(request: ExplicitReviewRequest, overrides: Partial<ResolveReviewTargetOptions> = {}) {
		return resolveReviewTarget(request, { ...options(), ...overrides })
	}

	function configureGlobalLfs(name: string): string {
		const marker = join(sandbox, `${name}.log`)
		const driver = join(sandbox, `${name}.sh`)
		writeFileSync(driver, `#!/bin/sh\nprintf ran >> ${JSON.stringify(marker)}\ncat\n`)
		chmodSync(driver, 0o755)
		writeFileSync(
			join(sandbox, "global.gitconfig"),
			`[filter "lfs"]\n\tclean = ${driver}\n\tsmudge = ${driver}\n\tprocess = ${driver}\n`,
		)
		return marker
	}

	it("freezes final working contents, anchors every supported edit type, and preserves the checkout", async () => {
		const tip = initialize(fixtureFiles())
		write(repo, "stash.txt", "stashed version\n")
		git(repo, "add", "stash.txt")
		git(repo, "stash", "push", "-m", "retain this stash")

		write(repo, "staged.txt", "staged final\n")
		git(repo, "add", "staged.txt")
		write(repo, "both.txt", "staged version\n")
		git(repo, "add", "both.txt")
		write(repo, "both.txt", "working tree wins\n")
		rmSync(join(repo, "deleted.txt"))
		git(repo, "mv", "old-name.txt", "new-name.txt")
		write(repo, "new-name.txt", "rename base\nshared two\nshared three\nrenamed working\n")
		write(repo, "binary.bin", Buffer.from([0, 9, 8, 7]))
		chmodSync(join(repo, "mode.sh"), 0o755)
		write(repo, "untracked.txt", "first\nsecond\n")
		write(repo, "ignored.txt", "not part of the review\n")
		git(repo, "config", "diff.context", "20")
		const before = checkoutState(repo)

		const target = await resolveReviewTarget(
			parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest,
			options(),
		)
		const { scope } = target
		expect(scope.pinned.baseSha).toBe(tip)
		expect(scope.pinned.tipSha).toBe(tip)
		expect(scope.pinned.headSha).not.toBe(tip)
		expect(scope.headKind).toBe("working-tree-snapshot")
		expect(scope.dirty).toBe(true)
		expect(scope.pinned.snapshotRef).toMatch(/^refs\/kimchi\/review\/snapshots\//)
		if (scope.pinned.snapshotRef === undefined) throw new Error("expected a private snapshot ref")
		expect(git(repo, "rev-parse", scope.pinned.snapshotRef)).toBe(scope.pinned.headSha)
		expect(git(repo, "rev-parse", `${scope.pinned.headSha}^`)).toBe(tip)
		expect(git(repo, "show", `${scope.pinned.headSha}:staged.txt`)).toBe("staged final")
		expect(git(repo, "show", `${scope.pinned.headSha}:both.txt`)).toBe("working tree wins")
		expect(git(repo, "show", `${scope.pinned.headSha}:new-name.txt`)).toBe(
			"rename base\nshared two\nshared three\nrenamed working",
		)
		expect(git(repo, "show", `${scope.pinned.headSha}:untracked.txt`)).toBe("first\nsecond")
		expect(gitBuffer(repo, "show", `${scope.pinned.headSha}:binary.bin`)).toEqual(Buffer.from([0, 9, 8, 7]))
		expect(git(repo, "ls-tree", scope.pinned.headSha, "--", "mode.sh")).toMatch(/^100755 /)
		expect(() => git(repo, "cat-file", "-e", `${scope.pinned.headSha}:deleted.txt`)).toThrow()
		expect(() => git(repo, "cat-file", "-e", `${scope.pinned.headSha}:ignored.txt`)).toThrow()

		expect(scope.diff).toBeDefined()
		if (!scope.diff) throw new Error("expected pinned diff metadata")
		const diff = readFileSync(scope.diff.path)
		const expectedDiff = gitBuffer(
			repo,
			"diff",
			"--function-context",
			"--unified=3",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--submodule=short",
			"--find-renames",
			`${scope.pinned.baseSha}..${scope.pinned.headSha}`,
			"--",
		)
		expect(diff.equals(expectedDiff)).toBe(true)
		expect(diff.toString("utf8")).toContain("-delete me")
		expect(diff.toString("utf8")).toContain("+working tree wins")
		expect(diff.toString("utf8")).toContain("Binary files")
		expect(scope.diff.byteSize).toBe(diff.length)
		expect(scope.diff.lineCount).toBe(diff.toString("utf8").split("\n").length - 1)

		const map = JSON.parse(readFileSync(scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
		expect(map).toMatchObject({
			schema_version: "commentable-lines/v1",
			commit_sha: scope.pinned.headSha,
			merge_base_sha: tip,
			files_cap_reached: false,
			files: {
				"both.txt": { ranges: [{ start_line: 1, end_line: 1 }] },
				"staged.txt": { ranges: [{ start_line: 1, end_line: 1 }] },
				"new-name.txt": { ranges: [{ start_line: 4, end_line: 4 }] },
				"untracked.txt": { ranges: [{ start_line: 1, end_line: 2 }] },
				"deleted.txt": { reason: "no_patch" },
				"binary.bin": { reason: "no_patch" },
				"mode.sh": { reason: "no_patch" },
			},
		})
		expect(map.files["ignored.txt"]).toBeUndefined()
		expect(map.files["old-name.txt"]).toBeUndefined()
		expect(scope.files).toEqual({ changed: 7, anchorable: 4, unanchorable: 3 })
		expect(scope.anchorSource).toBe("local")
		expect(scope.limitations.map((item) => item.code)).toContain("provider_anchor_map_not_applicable")
		expectCheckoutState(repo, before)

		const outputDir = join(sandbox, "review-output")
		const storeContext = { contextDir: scope.contextDir, outputDir, writer: "spec" }
		const accepted = await submitFinding(
			reviewFinding("both.txt", 1, "The final working-tree content is reviewed."),
			storeContext,
		)
		expect(accepted).toMatchObject({ accepted: true, id: "spec-1", seq: 1 })
		const rejected = await submitFinding(
			reviewFinding("both.txt", 99, "This line is outside the local hunk."),
			storeContext,
		)
		expect(rejected).toMatchObject({ accepted: false, reason: "line_outside_hunks" })

		expectCheckoutState(repo, before)
		await target.cleanup()
		await target.cleanup()
		expect(snapshotRefs(repo)).toEqual([])
		expect(() => git(repo, "cat-file", "-e", scope.pinned.headSha)).not.toThrow()
		expectCheckoutState(repo, before)
		expect(existsSync(join(outputDir, "findings", "spec.jsonl"))).toBe(true)
		expect(existsSync(scope.diff.path)).toBe(false)
	}, 30_000)

	it("captures a normal edit when a staged new file was deleted from disk", async () => {
		initialize({ "file.txt": "base\n" })
		write(repo, "new.txt", "new\n")
		git(repo, "add", "new.txt")
		rmSync(join(repo, "new.txt"))
		write(repo, "file.txt", "edited\n")
		const before = checkoutState(repo)

		const target = await resolve({ kind: "working-tree", fetch: false })
		expect(target.scope.files).toEqual({ changed: 1, anchorable: 1, unanchorable: 0 })
		expect(git(repo, "show", `${target.scope.pinned.headSha}:file.txt`)).toBe("edited")
		expect(() => git(repo, "cat-file", "-e", `${target.scope.pinned.headSha}:new.txt`)).toThrow()
		expectCheckoutState(repo, before)
		await target.cleanup()
		expectCheckoutState(repo, before)
	})

	it("captures a force-added ignored file", async () => {
		initialize({ ".gitignore": "build/\n" })
		write(repo, "build/out.js", "ignored but staged\n")
		git(repo, "add", "--force", "build/out.js")
		const before = checkoutState(repo)

		const target = await resolve({ kind: "working-tree", fetch: false })
		expect(target.scope.files).toEqual({ changed: 1, anchorable: 1, unanchorable: 0 })
		expect(git(repo, "show", `${target.scope.pinned.headSha}:build/out.js`)).toBe("ignored but staged")
		expectCheckoutState(repo, before)
		await target.cleanup()
		expectCheckoutState(repo, before)
	})

	it("returns ordered bare choices, defaults to branch when clean, and working tree only for non-ignored edits", async () => {
		initialize({ ".gitignore": "ignored.txt\n", "file.txt": "base\n" })
		let choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
		expect(choices.choices.map((choice) => [choice.kind, choice.preselected])).toEqual([
			["working-tree", false],
			["branch", true],
		])
		expect(choices.choices[1]).toMatchObject({
			requiresExplicitBase: false,
			currentBranch: { ref: "refs/heads/main", hasCommitsAheadOfBase: false },
		})
		expect(choices.syntax).toContain(
			"/review branch <ref> [--base <ref>] --include-working-tree [--fetch] [--lens <id>]... [--context <file>]...",
		)

		write(repo, "ignored.txt", "ignored\n")
		choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
		expect(choices.choices[1].preselected).toBe(true)
		write(repo, "file.txt", "edited\n")
		choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
		expect(choices.choices[0].preselected).toBe(true)
		expect(choices.choices[1].preselected).toBe(false)
	})

	it("excludes default review-owned directories from bare working-tree discovery", async () => {
		initialize({ "file.txt": "base\n" })
		write(repo, ".kimchi/review-context/runs/old/state/scope.json", "generated\n")
		write(repo, ".kimchi/review-output/runs/old/state/panel.json", "generated\n")

		let choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
		expect(choices).toMatchObject({ workingTreeStatus: "clean", flaggedPathCount: 0 })
		expect(choices.choices[0]).toMatchObject({ available: true, preselected: false })
		expect(choices.choices[1]).toMatchObject({ preselected: true })

		write(repo, "file.txt", "user edit\n")
		choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
		expect(choices.workingTreeStatus).toBe("edits")
		expect(choices.choices[0]).toMatchObject({ available: true, preselected: true })
	})

	it("excludes default review roots from direct snapshots and replaces them on explicit override", async () => {
		const base = initialize({ "file.txt": "base\n" })
		write(repo, ".kimchi/review-context/runs/old/state/scope.json", "generated\n")
		write(repo, ".kimchi/review-output/runs/old/state/panel.json", "generated\n")

		const generatedOnly = await resolveReviewTarget({ kind: "working-tree", fetch: false }, { root: repo })
		expect(generatedOnly.scope.files.changed).toBe(0)
		expect(generatedOnly.scope.pinned).toEqual({ baseSha: base, headSha: base, tipSha: base })
		expect(Object.keys(JSON.parse(readFileSync(generatedOnly.scope.commentableLinesPath, "utf8")).files)).toEqual([])
		await generatedOnly.cleanup()

		write(repo, "file.txt", "user edit\n")
		const userEdit = await resolveReviewTarget({ kind: "working-tree", fetch: false }, { root: repo })
		expect(userEdit.scope.files.changed).toBe(1)
		expect(Object.keys(JSON.parse(readFileSync(userEdit.scope.commentableLinesPath, "utf8")).files)).toEqual([
			"file.txt",
		])
		expect(git(repo, "diff", "--name-only", `${base}..${userEdit.scope.pinned.headSha}`)).toBe("file.txt")
		await userEdit.cleanup()

		write(repo, "file.txt", "base\n")
		write(repo, "custom-context/generated.json", "generated\n")
		write(repo, "custom-output/generated.json", "excluded\n")
		const canonicalRoot = git(repo, "rev-parse", "--show-toplevel")
		const overridden = await resolveReviewTarget(
			{ kind: "working-tree", fetch: false },
			{
				root: canonicalRoot,
				contextDir: join(canonicalRoot, "custom-context"),
				excludedDirectories: [join(canonicalRoot, "custom-output")],
			},
		)
		const overriddenPaths = git(repo, "diff", "--name-only", `${base}..${overridden.scope.pinned.headSha}`).split("\n")
		expect(overriddenPaths).toContain(".kimchi/review-context/runs/old/state/scope.json")
		expect(overriddenPaths).toContain(".kimchi/review-output/runs/old/state/panel.json")
		expect(overriddenPaths).toContain("custom-context/generated.json")
		expect(overriddenPaths).not.toContain("custom-output/generated.json")
		expect(overriddenPaths).not.toContain("file.txt")
		await overridden.cleanup()
	})

	it("reports commits ahead of the suggested base for the current branch", async () => {
		initialize({ "file.txt": "base\n" })
		git(repo, "checkout", "-b", "feature")
		write(repo, "file.txt", "feature\n")
		git(repo, "add", "file.txt")
		git(repo, "commit", "-m", "feature")

		const choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })

		expect(choices.choices[1]).toMatchObject({
			baseSuggestion: { ref: "refs/heads/main" },
			currentBranch: { ref: "refs/heads/feature", hasCommitsAheadOfBase: true },
		})
	})

	it("omits the automatic current branch when the base and HEAD have no merge base", async () => {
		initialize({ "file.txt": "base\n" })
		git(repo, "checkout", "--orphan", "unrelated")
		git(repo, "commit", "--allow-empty", "-m", "unrelated history")

		const choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })

		expect(choices.choices[1].baseSuggestion).toMatchObject({ ref: "refs/heads/main" })
		expect(choices.choices[1].currentBranch).toBeUndefined()
	})

	it("keeps branch choices usable when a filtered working-tree edit is present", async () => {
		initialize({ ".gitattributes": "*.bin filter=lfs\n", "a.txt": "base\n" })
		git(repo, "config", "filter.lfs.clean", "git-lfs clean -- %f")
		git(repo, "checkout", "-b", "feature")
		write(repo, "a.txt", "branch change\n")
		git(repo, "commit", "-am", "change")
		git(repo, "checkout", "main")
		write(repo, "x.bin", "blob\n")

		const choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
		expect(choices.choices[0]).toMatchObject({
			kind: "working-tree",
			available: false,
			preselected: false,
			unavailableReason: expect.stringContaining("x.bin (filter=lfs)"),
		})
		expect(choices.choices[1]).toMatchObject({ kind: "branch", available: true, preselected: true })
		const branch = await resolve({
			kind: "branch",
			branch: "feature",
			base: "main",
			includeWorkingTree: false,
			fetch: false,
		})
		expect(branch.scope.files).toEqual({ changed: 1, anchorable: 1, unanchorable: 0 })
		expect(branch.scope.diff).toBeDefined()
		if (!branch.scope.diff) throw new Error("expected pinned branch diff")
		expect(existsSync(branch.scope.diff.path)).toBe(true)
		await branch.cleanup()
		expect(existsSync(branch.scope.diff.path)).toBe(true)
	})

	it("explains working-tree review before the first commit", async () => {
		write(repo, "file.txt", "untracked\n")
		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
			code: "no_commits",
			message: "No commits yet. Make a first commit before running a working-tree review.",
		})
	})

	it("does not misdiagnose an aborted HEAD lookup as no commits", async () => {
		initialize()
		const controller = new AbortController()
		const failure = await resolve(
			{ kind: "working-tree", fetch: false },
			{
				signal: controller.signal,
				beforeHeadResolution: () => controller.abort(),
			},
		).catch((error: unknown) => error)

		expect(controller.signal.aborted).toBe(true)
		expect(failure).toBeInstanceOf(Error)
		expect(failure).not.toMatchObject({ code: "no_commits" })
	})

	it("does not misdiagnose a detached HEAD naming a missing object as no commits", async () => {
		initialize()
		const gitDir = git(repo, "rev-parse", "--absolute-git-dir")
		writeFileSync(join(gitDir, "HEAD"), `${"1".repeat(40)}\n`)

		const failure = await resolve({ kind: "working-tree", fetch: false }).catch((error: unknown) => error)
		expect(failure).toBeInstanceOf(Error)
		expect(failure).not.toMatchObject({ code: "no_commits" })
		expect(failure).toMatchObject({ code: "unknown_revision" })
	})

	it("propagates a numeric Git failure during unborn HEAD confirmation", async () => {
		initialize()
		const gitDir = git(repo, "rev-parse", "--absolute-git-dir")
		const heldGitDir = `${gitDir}-held`
		let failure: unknown
		try {
			failure = await resolve(
				{ kind: "working-tree", fetch: false },
				{ beforeHeadResolution: () => renameSync(gitDir, heldGitDir) },
			).catch((error: unknown) => error)
		} finally {
			renameSync(heldGitDir, gitDir)
		}

		expect(failure).toBeInstanceOf(Error)
		expect(failure).not.toMatchObject({ code: "no_commits" })
		expect(failure).toMatchObject({ message: expect.stringContaining("symbolic-ref") })
	})

	it("pins a remote tracking comparison at the merge base and suggests remote HEAD or a known target", async () => {
		const base = initialize()
		git(repo, "checkout", "-b", "feature")
		write(repo, "file.txt", "one\ntwo\nthree\nfeature\n")
		git(repo, "commit", "-am", "feature")
		const feature = git(repo, "rev-parse", "HEAD")
		git(repo, "checkout", "main")
		write(repo, "main.txt", "main\n")
		git(repo, "add", "main.txt")
		git(repo, "commit", "-m", "main continues")
		const main = git(repo, "rev-parse", "HEAD")
		git(repo, "remote", "add", "origin", repo)
		git(repo, "update-ref", "refs/remotes/origin/main", main)
		git(repo, "update-ref", "refs/remotes/origin/feature", feature)
		git(repo, "update-ref", "refs/remotes/origin/release", base)
		git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")

		const explicit = await resolve(
			parseReviewTargetArgs(["branch", "origin/feature", "--base", "origin/main"]) as ExplicitReviewRequest,
		)
		expect(explicit.scope).toMatchObject({
			kind: "branch",
			refs: { branch: "origin/feature", base: "origin/main", resolvedBase: "refs/remotes/origin/main" },
			baseSource: "explicit",
			pinned: { baseSha: base, headSha: feature, tipSha: feature },
			headKind: "commit",
			dirty: false,
		})
		expect(explicit.scope.pinned.baseSha).not.toBe(main)
		await explicit.cleanup()

		const explicitHead = await resolve(
			parseReviewTargetArgs(["branch", "origin/feature", "--base", "origin/HEAD"]) as ExplicitReviewRequest,
		)
		expect(explicitHead.scope.refs.resolvedBase).toBe("refs/remotes/origin/HEAD")
		expect(explicitHead.baseDisplayRef).toBe("refs/remotes/origin/main")
		await explicitHead.cleanup()

		const suggested = await resolve(parseReviewTargetArgs(["branch", "origin/feature"]) as ExplicitReviewRequest)
		expect(suggested.scope).toMatchObject({
			baseSource: "remote-default",
			refs: { base: undefined, resolvedBase: "refs/remotes/origin/HEAD" },
			pinned: { baseSha: base },
		})
		expect(suggested.baseDisplayRef).toBe("refs/remotes/origin/main")
		await suggested.cleanup()

		const provider = await resolve(parseReviewTargetArgs(["branch", "origin/feature"]) as ExplicitReviewRequest, {
			pullRequestTargetBranch: "release",
		})
		expect(provider.scope).toMatchObject({
			baseSource: "pull-request-target",
			refs: { resolvedBase: "refs/remotes/origin/release" },
			pinned: { baseSha: base },
		})
		await provider.cleanup()

		const choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
		expect(choices.choices[1].baseSuggestion).toMatchObject({
			ref: "refs/remotes/origin/HEAD",
			resolvedRef: "refs/remotes/origin/main",
		})
		expect(choices.choices[1].requiresExplicitBase).toBe(false)
	})

	it("refreshes the inferred remote base with a narrow refspec before pinning", async () => {
		const base = initialize()
		const upstream = join(sandbox, "upstream.git")
		git(sandbox, "init", "--bare", upstream)
		git(repo, "remote", "add", "origin", upstream)
		git(repo, "push", "--set-upstream", "origin", "main")
		git(repo, "fetch", "origin")
		const advanced = join(sandbox, "advanced")
		git(sandbox, "clone", upstream, advanced)
		git(advanced, "checkout", "-B", "main", "origin/main")
		git(advanced, "config", "user.name", "Upstream Fixture")
		git(advanced, "config", "user.email", "upstream@example.invalid")
		write(advanced, "upstream.txt", "upstream advanced\n")
		git(advanced, "add", "upstream.txt")
		git(advanced, "commit", "-m", "advance upstream")
		const advancedSha = git(advanced, "rev-parse", "HEAD")
		git(advanced, "push", "origin", "main")
		// Cut the feature from the new remote commit without advancing origin/main.
		git(repo, "fetch", "origin", "+refs/heads/main:refs/kimchi-review-test/advanced-base")
		git(repo, "checkout", "-b", "feature", advancedSha)
		git(repo, "update-ref", "-d", "refs/kimchi-review-test/advanced-base")
		git(repo, "update-ref", "refs/remotes/origin/main", base)
		write(repo, "feature.txt", "feature\n")
		git(repo, "add", "feature.txt")
		git(repo, "commit", "-m", "feature")
		const feature = git(repo, "rev-parse", "HEAD")
		expect(git(repo, "rev-parse", "origin/main")).toBe(base)

		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
		const bin = join(sandbox, "instrumented-bin")
		mkdirSync(bin)
		const log = join(sandbox, "git-invocations.log")
		writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$REVIEW_GIT_LOG"\nexec "${realGit}" "$@"\n`)
		chmodSync(join(bin, "git"), 0o755)
		vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`)
		vi.stubEnv("REVIEW_GIT_LOG", log)
		const onWarning = vi.fn()
		const target = await resolve(parseReviewTargetArgs(["feature"]) as ExplicitReviewRequest, { onWarning })

		expect(git(repo, "rev-parse", "origin/main")).toBe(advancedSha)
		expect(target.scope.pinned.baseSha).toBe(advancedSha)
		expect(target.scope.pinned.headSha).toBe(feature)
		expect(target.scope.refs.resolvedBase).toBe("refs/remotes/origin/main")
		expect(git(repo, "diff", "--name-only", `${target.scope.pinned.baseSha}..${target.scope.pinned.headSha}`)).toBe(
			"feature.txt",
		)
		expect(onWarning).not.toHaveBeenCalled()
		const invocations = readFileSync(log, "utf8")
		expect(invocations).toContain(
			"fetch --no-tags --no-recurse-submodules origin +refs/heads/main:refs/remotes/origin/main",
		)
		expect(invocations).not.toContain("+refs/heads/feature:")
		await target.cleanup()
	})

	it("warns once with the local base date and proceeds when the base refresh fails", async () => {
		const base = initialize()
		const upstream = join(sandbox, "upstream.git")
		git(sandbox, "init", "--bare", upstream)
		git(repo, "remote", "add", "origin", upstream)
		git(repo, "push", "--set-upstream", "origin", "main")
		git(repo, "fetch", "origin")
		git(repo, "checkout", "-b", "feature")
		write(repo, "feature.txt", "feature\n")
		git(repo, "add", "feature.txt")
		git(repo, "commit", "-m", "feature")
		renameSync(upstream, `${upstream}-offline`)
		const baseDate = git(repo, "show", "-s", "--format=%cI", base)
		const onWarning = vi.fn()

		const target = await resolve(parseReviewTargetArgs(["feature"]) as ExplicitReviewRequest, { onWarning })

		expect(target.scope.pinned.baseSha).toBe(base)
		expect(onWarning).toHaveBeenCalledExactlyOnceWith(
			`Could not refresh base refs/remotes/origin/main; using the local ref from ${baseDate}, which may be stale.`,
		)
		await target.cleanup()
	})

	it("infers a local main base and requires a choice when no conventional base exists", async () => {
		initialize()
		git(repo, "checkout", "-b", "feature")
		write(repo, "file.txt", "feature\n")
		git(repo, "commit", "-am", "feature")
		const inferred = await resolve(parseReviewTargetArgs(["feature"]) as ExplicitReviewRequest)
		expect(inferred.scope.refs.resolvedBase).toBe("refs/heads/main")
		await inferred.cleanup()

		git(repo, "branch", "-m", "main", "trunk")
		await expect(resolve(parseReviewTargetArgs(["branch", "feature"]) as ExplicitReviewRequest)).rejects.toMatchObject({
			code: "base_required",
		})
		const target = await resolve(
			parseReviewTargetArgs(["branch", "feature", "--base", "trunk"]) as ExplicitReviewRequest,
		)
		expect(target.scope.baseSource).toBe("explicit")
	})

	it("includes the working tree only when the selected tip equals checkout HEAD", async () => {
		const base = initialize()
		git(repo, "checkout", "-b", "feature")
		write(repo, "file.txt", "one\ntwo\nthree\nfeature\n")
		git(repo, "commit", "-am", "feature")
		const feature = git(repo, "rev-parse", "HEAD")
		write(repo, "file.txt", "one\ntwo\nthree\nfeature\nworking\n")
		const before = checkoutState(repo)
		const target = await resolve(
			parseReviewTargetArgs(["branch", "feature", "--base", "main", "--include-working-tree"]) as ExplicitReviewRequest,
		)
		expect(target.scope).toMatchObject({
			includeWorkingTree: true,
			pinned: { baseSha: base, tipSha: feature },
			headKind: "working-tree-snapshot",
		})
		expect(target.scope.pinned.headSha).not.toBe(feature)
		expect(git(repo, "rev-parse", `${target.scope.pinned.headSha}^`)).toBe(feature)
		expect(git(repo, "show", `${target.scope.pinned.headSha}:file.txt`)).toContain("working")
		expectCheckoutState(repo, before)
		await target.cleanup()

		git(repo, "reset", "--hard", feature)
		git(repo, "checkout", "main")
		await expect(
			resolve(
				parseReviewTargetArgs([
					"branch",
					"feature",
					"--base",
					"main",
					"--include-working-tree",
				]) as ExplicitReviewRequest,
			),
		).rejects.toMatchObject({ code: "head_mismatch" })
		expect(snapshotRefs(repo)).toEqual([])
	})

	it("accepts exact provider anchors only for a clean pinned comparison and never transfers them to a snapshot", async () => {
		const base = initialize()
		git(repo, "checkout", "-b", "feature")
		write(repo, "file.txt", "one\nchanged\nthree\n")
		git(repo, "commit", "-am", "feature")
		const feature = git(repo, "rev-parse", "HEAD")
		const provider: ProviderAnchorMap = {
			schema_version: "commentable-lines/v1",
			commit_sha: feature,
			merge_base_sha: base,
			files: { "file.txt": { ranges: [{ start_line: 100, end_line: 100 }] } },
		}
		const clean = await resolve(
			parseReviewTargetArgs(["branch", "feature", "--base", "main"]) as ExplicitReviewRequest,
			{ providerAnchorMap: provider },
		)
		expect(clean.scope.anchorSource).toBe("provider")
		expect(JSON.parse(readFileSync(clean.scope.commentableLinesPath, "utf8"))).toEqual(provider)

		write(repo, "file.txt", "one\nworking snapshot\nthree\n")
		const dirty = await resolveReviewTarget(
			parseReviewTargetArgs(["branch", "feature", "--base", "main", "--include-working-tree"]) as ExplicitReviewRequest,
			{ ...options("dirty-context"), providerAnchorMap: provider },
		)
		expect(dirty.scope.anchorSource).toBe("local")
		expect(dirty.scope.pinned.headSha).not.toBe(provider.commit_sha)
		expect(dirty.scope.limitations.map((item) => item.code)).toContain("provider_anchor_map_not_applicable")
		const dirtyMap = JSON.parse(readFileSync(dirty.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
		expect(dirtyMap.files["file.txt"].ranges).toEqual([{ start_line: 2, end_line: 2 }])
		const store = { contextDir: dirty.scope.contextDir, outputDir: join(sandbox, "dirty-output"), writer: "spec" }
		const localLine = await submitFinding(reviewFinding("file.txt", 2, "The snapshot line is valid locally."), store)
		expect(localLine.accepted).toBe(true)
		const providerOnlyLine = await submitFinding(
			reviewFinding("file.txt", 100, "The provider-only line must not transfer to the snapshot."),
			store,
		)
		expect(providerOnlyLine).toMatchObject({ accepted: false, reason: "line_outside_hunks" })
		await dirty.cleanup()
	})

	it("rejects unmerged paths without touching the conflicted index or source files", async () => {
		initialize()
		git(repo, "checkout", "-b", "feature")
		write(repo, "file.txt", "feature\n")
		git(repo, "commit", "-am", "feature change")
		git(repo, "checkout", "main")
		write(repo, "file.txt", "main\n")
		git(repo, "commit", "-am", "main change")
		expect(() => git(repo, "merge", "feature")).toThrow()
		const before = checkoutState(repo)
		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({ code: "unmerged_paths" })
		expect(snapshotRefs(repo)).toEqual([])
		expectCheckoutState(repo, before)
	})

	it("fetches only when requested, using a local transport in this test", async () => {
		initialize()
		const clone = join(sandbox, "clone")
		git(sandbox, "clone", "--no-hardlinks", repo, clone)
		git(repo, "checkout", "-b", "feature")
		write(repo, "file.txt", "fetched\n")
		git(repo, "commit", "-am", "feature")
		const feature = git(repo, "rev-parse", "HEAD")
		const request = parseReviewTargetArgs([
			"branch",
			"origin/feature",
			"--base",
			"origin/main",
		]) as ExplicitReviewRequest
		await expect(
			resolveReviewTarget(request, { root: clone, contextDir: join(sandbox, "before-fetch") }),
		).rejects.toMatchObject({ code: "unknown_revision" })
		expect(() => git(clone, "rev-parse", "--verify", "refs/remotes/origin/feature")).toThrow()

		const fetched = await resolveReviewTarget(
			{ ...request, fetch: true },
			{ root: clone, contextDir: join(sandbox, "after-fetch") },
		)
		expect(fetched.scope.pinned.headSha).toBe(feature)
		expect(git(clone, "rev-parse", "refs/remotes/origin/feature")).toBe(feature)
		await fetched.cleanup()
	})

	it("reports a concurrent file change and leaves the real index unchanged", async () => {
		initialize()
		write(repo, "file.txt", "before capture\n")
		const indexPath = git(repo, "rev-parse", "--path-format=absolute", "--git-path", "index")
		const index = readFileSync(indexPath)
		await expect(
			resolve(
				{ kind: "working-tree", fetch: false },
				{
					beforeSnapshotCommit: () => {
						write(repo, "file.txt", "changed during capture\n")
					},
				},
			),
		).rejects.toMatchObject({ code: "snapshot_changed" })
		expect(readFileSync(indexPath).equals(index)).toBe(true)
		expect(snapshotRefs(repo)).toEqual([])
		expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("changed during capture\n")
	})

	it("rejects content filters on changed paths instead of reviewing transformed content", async () => {
		initialize({ ".gitattributes": "*.dat filter=lfs\n", "data.dat": "original\n" })
		git(repo, "config", "filter.lfs.clean", "cat")
		write(repo, "data.dat", "changed\n")
		const before = checkoutState(repo)
		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
			code: "unsupported_content_filter",
		})
		expectCheckoutState(repo, before)
	})

	it.each([
		"working-tree",
		"branch",
	] as const)("allows globally configured LFS commands without repository filter attributes during %s resolution", async (targetKind) => {
		initialize()
		if (targetKind === "branch") {
			git(repo, "checkout", "-b", "feature")
			write(repo, "file.txt", "changed\n")
			git(repo, "commit", "-am", "feature")
		} else {
			write(repo, "file.txt", "changed\n")
		}
		const marker = configureGlobalLfs(`global-only-${targetKind}`)
		const target =
			targetKind === "working-tree"
				? await resolve({ kind: "working-tree", fetch: false })
				: await resolve({
						kind: "branch",
						branch: "feature",
						base: "main",
						includeWorkingTree: false,
						fetch: false,
					})
		expect(target.scope.files.changed).toBe(1)
		const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
		expect(map.files["file.txt"].ranges).toEqual([{ start_line: 1, end_line: 1 }])
		expect(existsSync(marker)).toBe(false)
		await target.cleanup()
		expect(existsSync(marker)).toBe(false)
	})

	it("rejects an in-scope path whose global LFS driver applies", async () => {
		initialize({ ".gitattributes": "*.bin filter=lfs\n", "data.bin": "base\n" })
		write(repo, "data.bin", "evil\n")
		const marker = configureGlobalLfs("in-scope-filter")
		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
			code: "unsupported_content_filter",
			message: expect.stringContaining("data.bin (filter=lfs)"),
		})
		expect(existsSync(marker)).toBe(false)
	})

	it("allows a configured filter attribute only on a path outside the comparison", async () => {
		initialize({
			".gitattributes": "outside.bin filter=lfs\n",
			"file.txt": "base\n",
			"outside.bin": "unchanged\n",
		})
		write(repo, "file.txt", "changed\n")
		const marker = configureGlobalLfs("outside-filter")
		const target = await resolve({ kind: "working-tree", fetch: false })
		expect(target.scope.files).toEqual({ changed: 1, anchorable: 1, unanchorable: 0 })
		const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
		expect(map.files["file.txt"].ranges).toEqual([{ start_line: 1, end_line: 1 }])
		expect(map.files["outside.bin"]).toBeUndefined()
		expect(existsSync(marker)).toBe(false)
		await target.cleanup()
	})

	it("allows filter attributes in a committed-only branch comparison without working-tree conversion", async () => {
		const base = initialize({ ".gitattributes": "*.bin filter=lfs\n", "data.bin": "base\n" })
		git(repo, "checkout", "-b", "feature")
		write(repo, "data.bin", "changed\n")
		git(repo, "commit", "-am", "feature")
		const marker = configureGlobalLfs("branch-filter")
		const target = await resolve({
			kind: "branch",
			branch: "feature",
			base: "main",
			includeWorkingTree: false,
			fetch: false,
		})
		expect(target.scope).toMatchObject({
			pinned: { baseSha: base },
			files: { changed: 1, anchorable: 1 },
		})
		expect(existsSync(marker)).toBe(false)
	})

	it("rejects working-tree-encoding on an in-scope path", async () => {
		initialize({ "file.txt": "base\n" })
		write(repo, ".gitattributes", "file.txt working-tree-encoding=UTF-16LE\n")
		write(repo, "file.txt", "evil\n")
		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
			code: "unsupported_content_filter",
			message: expect.stringContaining("file.txt (working-tree-encoding=UTF-16LE)"),
		})
	})

	it("rejects sparse checkouts explicitly", async () => {
		initialize()
		write(repo, "file.txt", "changed\n")
		git(repo, "config", "core.sparseCheckout", "true")
		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
			code: "unsupported_sparse_checkout",
		})
	})

	it("parses a branch diff containing a submodule when diff.submodule=log", async () => {
		initialize()
		const source = join(sandbox, "submodule-source")
		mkdirSync(source)
		git(source, "init", "--initial-branch=main")
		git(source, "config", "user.name", "Test User")
		git(source, "config", "user.email", "test@example.com")
		git(source, "commit", "--allow-empty", "-m", "first submodule commit")
		git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "sub")
		git(repo, "commit", "-m", "add submodule")
		git(repo, "checkout", "-b", "feature")
		git(source, "commit", "--allow-empty", "-m", "second submodule commit")
		git(join(repo, "sub"), "-c", "protocol.file.allow=always", "pull", "--quiet")
		git(repo, "commit", "-am", "bump submodule")
		git(repo, "config", "diff.submodule", "log")

		const target = await resolve({
			kind: "branch",
			branch: "feature",
			base: "main",
			includeWorkingTree: false,
			fetch: false,
		})
		expect(target.scope.files).toEqual({ changed: 1, anchorable: 1, unanchorable: 0 })
		const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
		expect(map.files.sub).toEqual({ ranges: [{ start_line: 1, end_line: 1 }] })
		await target.cleanup()
	})

	it.runIf(process.platform !== "win32")("does not run clean filters configured only inside submodules", async () => {
		initialize({ "file.txt": "base\n" })
		const source = join(sandbox, "filtered-submodule-source")
		mkdirSync(source)
		git(source, "init", "--initial-branch=main")
		git(source, "config", "user.name", "Test User")
		git(source, "config", "user.email", "test@example.com")
		write(source, ".gitattributes", "*.txt filter=evil\n")
		write(source, "s.txt", "submodule\n")
		git(source, "add", ".")
		git(source, "commit", "-m", "filtered submodule")
		git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "sub")
		git(repo, "commit", "-m", "add submodule")
		const nested = join(repo, "sub")
		git(nested, "config", "user.name", "Test User")
		git(nested, "config", "user.email", "test@example.com")
		const marker = join(sandbox, "submodule-filter.log")
		const filter = join(sandbox, "submodule-filter.sh")
		writeFileSync(filter, `#!/bin/sh\nprintf ran >> ${JSON.stringify(marker)}\ncat\n`)
		chmodSync(filter, 0o755)
		git(nested, "config", "filter.evil.clean", filter)
		write(nested, "s.txt", "submodule\n")
		write(repo, "file.txt", "edited\n")
		expect(existsSync(marker)).toBe(false)

		const target = await resolve({ kind: "working-tree", fetch: false })
		expect(target.scope.files).toEqual({ changed: 1, anchorable: 1, unanchorable: 0 })
		expect(existsSync(marker)).toBe(false)
		await target.cleanup()

		git(nested, "-c", "filter.evil.clean=", "commit", "--allow-empty", "-m", "bump submodule")
		await expect(
			resolve({ kind: "working-tree", fetch: false }, { contextDir: join(sandbox, "bump-context") }),
		).rejects.toMatchObject({
			code: "unsupported_submodule",
			message: expect.stringContaining("sub"),
		})
		expect(existsSync(marker)).toBe(false)
	})

	it("rejects changed submodule revisions without touching either checkout", async () => {
		initialize()
		const nested = join(repo, "nested")
		mkdirSync(nested)
		git(nested, "init", "--initial-branch=trunk")
		git(nested, "config", "user.name", "Test User")
		git(nested, "config", "user.email", "[EMAIL_ADDRESS_3]")
		write(nested, "file.txt", "one\n")
		git(nested, "add", "file.txt")
		git(nested, "commit", "-m", "nested initial")
		git(repo, "add", "nested")
		git(repo, "commit", "-m", "add nested checkout")
		write(nested, "file.txt", "two\n")
		git(nested, "commit", "-am", "nested change")
		const before = checkoutState(repo)
		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
			code: "unsupported_submodule",
			message: expect.stringContaining("nested"),
		})
		expectCheckoutState(repo, before)
	})

	it("names an untracked nested repository in the submodule diagnostic", async () => {
		initialize()
		const nested = join(repo, "vendor/lib")
		mkdirSync(nested, { recursive: true })
		git(nested, "init", "--initial-branch=main")
		git(nested, "config", "user.name", "Test User")
		git(nested, "config", "user.email", "test@example.com")
		git(nested, "commit", "--allow-empty", "-m", "nested commit")

		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
			code: "unsupported_submodule",
			message: expect.stringContaining("vendor/lib"),
		})
	})

	it.runIf(process.platform !== "win32")(
		"preserves quoted, non-ASCII, and newline paths in local anchors",
		async () => {
			initialize()
			const unusual = ['dir/a "quote"\\name.txt', "dir/café.txt", "dir/line\nbreak.txt"]
			for (const path of unusual) write(repo, path, "new line\n")
			const target = await resolve({ kind: "working-tree", fetch: false })
			const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
			for (const path of unusual) {
				expect(map.files[path]).toEqual({ ranges: [{ start_line: 1, end_line: 1 }] })
				expect(git(repo, "show", `${target.scope.pinned.headSha}:${path}`)).toBe("new line")
			}
			await target.cleanup()
		},
	)

	it.runIf(process.platform !== "win32")(
		"captures pathspec metacharacters literally without changing committed decoys",
		async () => {
			const decoys = {
				"a1.ts": "committed a1\n",
				"decoy.txt": "committed text\n",
				"q.md": "committed markdown\n",
				x: "committed magic-name decoy\n",
			}
			initialize(decoys)
			const changed = new Map([
				["a[1].ts", "literal brackets\n"],
				["*.txt", "literal star\n"],
				["?.md", "literal question mark\n"],
				[":(glob)x", "literal pathspec magic\n"],
			])
			for (const [path, contents] of changed) write(repo, path, contents)
			const target = await resolve({ kind: "working-tree", fetch: false })
			expect(target.scope.files).toEqual({ changed: changed.size, anchorable: changed.size, unanchorable: 0 })
			const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
			expect(new Set(Object.keys(map.files))).toEqual(new Set(changed.keys()))
			for (const [path, contents] of changed) {
				expect(map.files[path]).toEqual({ ranges: [{ start_line: 1, end_line: 1 }] })
				expect(git(repo, "show", `${target.scope.pinned.headSha}:${path}`)).toBe(contents.trim())
			}
			for (const [path, contents] of Object.entries(decoys)) {
				expect(git(repo, "show", `${target.scope.pinned.headSha}:${path}`)).toBe(contents.trim())
				expect(map.files[path]).toBeUndefined()
			}
			await target.cleanup()
		},
	)

	it("uses stdin pathspec files instead of an argv-sized changed-path list", async () => {
		initialize()
		const paths = Array.from(
			{ length: 5000 },
			(_, index) => `many/${"f".repeat(80)}-${String(index).padStart(4, "0")}.txt`,
		)
		expect(paths.reduce((size, path) => size + Buffer.byteLength(path) + 1, 0)).toBeGreaterThan(256 * 1024)
		for (const path of paths) write(repo, path, "payload\n")
		const target = await resolve({ kind: "working-tree", fetch: false })
		expect(target.scope.files).toEqual({ changed: 5000, anchorable: 5000, unanchorable: 0 })
		const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
		for (const path of [paths[0], paths[2499], paths[4999]]) {
			expect(map.files[path]).toEqual({ ranges: [{ start_line: 1, end_line: 1 }] })
			expect(git(repo, "show", `${target.scope.pinned.headSha}:${path}`)).toBe("payload")
		}
		await target.cleanup()
	}, 60_000)

	it.runIf(process.platform !== "win32").each(["default", "configured"] as const)(
		"never executes %s repository hooks during success, failure, or cleanup",
		async (hookLocation) => {
			initialize()
			write(repo, "file.txt", "dirty\n")
			const marker = join(sandbox, `hooks-${hookLocation}.log`)
			const hooks = hookLocation === "default" ? join(repo, ".git", "hooks") : join(sandbox, "configured-hooks")
			mkdirSync(hooks, { recursive: true })
			if (hookLocation === "configured") git(repo, "config", "core.hooksPath", hooks)
			for (const name of ["post-index-change", "reference-transaction", "post-commit", "post-merge"]) {
				const script = [
					"#!/bin/sh",
					`printf '%s\\n' '${name}' >> ${JSON.stringify(marker)}`,
					`: > ${JSON.stringify(join(repo, "hook-created.txt"))}`,
					"git config --local review.hookRan yes",
				].join("\n")
				writeFileSync(join(hooks, name), `${script}\n`)
				chmodSync(join(hooks, name), 0o755)
			}
			const before = checkoutState(repo)
			const target = await resolve({ kind: "working-tree", fetch: false })
			await target.cleanup()
			expect(existsSync(marker)).toBe(false)
			expect(existsSync(join(repo, "hook-created.txt"))).toBe(false)
			expectCheckoutState(repo, before)

			const unsafeContext = join(sandbox, `unsafe-context-${hookLocation}`)
			symlinkSync(join(sandbox, "context-target"), unsafeContext, "dir")
			await expect(
				resolve({ kind: "working-tree", fetch: false }, { contextDir: unsafeContext }),
			).rejects.toMatchObject({ code: "unsafe_context_dir" })
			expect(snapshotRefs(repo)).toEqual([])
			expect(existsSync(marker)).toBe(false)
			expect(existsSync(join(repo, "hook-created.txt"))).toBe(false)
			expect(() => git(repo, "config", "--local", "--get", "review.hookRan")).toThrow()
			expectCheckoutState(repo, before)
		},
		20_000,
	)

	it.each([
		"choices",
		"resolution",
	] as const)("handles executable conversion filters safely before %s", async (operation) => {
		initialize({ ".gitattributes": "*.txt filter=probe\n", "file.txt": "base\n" })
		const marker = join(sandbox, `filter-${operation}.log`)
		const filter = join(sandbox, `filter-${operation}.sh`)
		writeFileSync(filter, `#!/bin/sh\nprintf ran >> ${JSON.stringify(marker)}\ncat\n`)
		chmodSync(filter, 0o755)
		git(repo, "config", "filter.probe.clean", filter)
		git(repo, "config", "filter.probe.smudge", filter)
		write(repo, "file.txt", "evil\n")
		const indexPath = git(repo, "rev-parse", "--path-format=absolute", "--git-path", "index")
		const index = readFileSync(indexPath)
		const head = git(repo, "rev-parse", "HEAD")
		const files = fileDigests(repo)
		if (operation === "choices") {
			const choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
			expect(choices.choices[0]).toMatchObject({
				available: false,
				preselected: false,
				unavailableReason: expect.stringContaining("file.txt (filter=probe)"),
			})
			expect(choices.choices[1]).toMatchObject({ available: true, preselected: true })
		} else {
			await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
				code: "unsupported_content_filter",
			})
		}
		expect(existsSync(marker)).toBe(false)
		expect(readFileSync(indexPath).equals(index)).toBe(true)
		expect(git(repo, "rev-parse", "HEAD")).toBe(head)
		expect(fileDigests(repo)).toEqual(files)
	})

	it.each([
		"working-tree",
		"branch",
	] as const)("allows configured diff drivers without executing them during %s resolution", async (targetKind) => {
		initialize({ ".gitattributes": "*.txt diff=probe\n", "file.txt": "base\n" })
		if (targetKind === "branch") {
			git(repo, "checkout", "-b", "feature")
			write(repo, "file.txt", "changed\n")
			git(repo, "commit", "-am", "feature")
		} else {
			write(repo, "file.txt", "changed\n")
		}
		const marker = join(sandbox, `diff-driver-${targetKind}.log`)
		const driver = join(sandbox, `diff-driver-${targetKind}.sh`)
		writeFileSync(driver, `#!/bin/sh\nprintf ran >> ${JSON.stringify(marker)}\ncat\n`)
		chmodSync(driver, 0o755)
		git(repo, "config", "diff.probe.command", driver)
		git(repo, "config", "diff.probe.textconv", driver)
		const target =
			targetKind === "working-tree"
				? await resolve({ kind: "working-tree", fetch: false })
				: await resolve({
						kind: "branch",
						branch: "feature",
						base: "main",
						includeWorkingTree: false,
						fetch: false,
					})
		expect(target.scope.files.changed).toBe(1)
		const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
		expect(map.files["file.txt"].ranges).toEqual([{ start_line: 1, end_line: 1 }])
		expect(existsSync(marker)).toBe(false)
		await target.cleanup()
		expect(existsSync(marker)).toBe(false)
	})

	it("reports a tag-only name as a tag rather than an ambiguous branch", async () => {
		initialize()
		git(repo, "tag", "v1")
		await expect(
			resolve({ kind: "branch", branch: "v1", base: "main", includeWorkingTree: false, fetch: false }),
		).rejects.toMatchObject({
			code: "unknown_revision",
			message: '"v1" is a tag, not a branch. Use a branch ref, or pass the tag as --base.',
		})
	})

	it("rejects ambiguous branch names while allowing qualified branches and tag or commit bases", async () => {
		const base = initialize()
		git(repo, "checkout", "-b", "same")
		write(repo, "file.txt", "branch version\n")
		git(repo, "commit", "-am", "branch tip")
		const branchTip = git(repo, "rev-parse", "HEAD")
		git(repo, "tag", "same", base)
		const ambiguous = resolve({
			kind: "branch",
			branch: "same",
			base: "main",
			includeWorkingTree: false,
			fetch: false,
		})
		await expect(ambiguous).rejects.toMatchObject({
			code: "ambiguous_ref",
			message: expect.stringContaining("refs/heads/same, refs/tags/same"),
		})

		git(repo, "tag", "-d", "same")
		git(repo, "tag", "-a", "same", base, "-m", "annotated collision")
		await expect(
			resolve({ kind: "branch", branch: "same", base: "main", includeWorkingTree: false, fetch: false }),
		).rejects.toMatchObject({ code: "ambiguous_ref" })

		const qualified = await resolve({
			kind: "branch",
			branch: "refs/heads/same",
			base: "main",
			includeWorkingTree: false,
			fetch: false,
		})
		expect(qualified.scope).toMatchObject({
			refs: { resolvedBase: "refs/heads/main" },
			pinned: { baseSha: base, headSha: branchTip },
		})

		git(repo, "tag", "-a", "base-tag", base, "-m", "base tag")
		const tagBase = await resolve({
			kind: "branch",
			branch: "refs/heads/same",
			base: "base-tag",
			includeWorkingTree: false,
			fetch: false,
		})
		expect(tagBase.scope).toMatchObject({
			refs: { resolvedBase: "refs/tags/base-tag" },
			pinned: { baseSha: base },
		})
		const commitBase = await resolve({
			kind: "branch",
			branch: "refs/heads/same",
			base,
			includeWorkingTree: false,
			fetch: false,
		})
		expect(commitBase.scope.pinned.baseSha).toBe(base)

		git(repo, "tag", "-d", "same")
		git(repo, "update-ref", "refs/remotes/same", branchTip)
		await expect(
			resolve({ kind: "branch", branch: "same", base: "main", includeWorkingTree: false, fetch: false }),
		).rejects.toMatchObject({ code: "ambiguous_ref", message: expect.stringContaining("refs/remotes/same") })
		await expect(
			resolve({ kind: "branch", branch: "-bad", base: "main", includeWorkingTree: false, fetch: false }),
		).rejects.toMatchObject({ code: "invalid_ref" })
	})

	it.runIf(process.platform !== "win32")(
		"scopes promisor access to the complete --fetch resolution",
		async () => {
			const base = initialize()
			const source = repo
			git(source, "checkout", "-b", "feature")
			write(source, "file.txt", "feature\n")
			git(source, "commit", "-am", "feature")
			const feature = git(source, "rev-parse", "HEAD")
			git(source, "checkout", "main")
			write(source, "main.txt", "main\n")
			git(source, "add", "main.txt")
			git(source, "commit", "-m", "main tip")
			git(source, "config", "uploadpack.allowFilter", "true")
			const hydrated = join(sandbox, "partial-hydrated")
			const offline = join(sandbox, "partial-offline")
			for (const checkout of [hydrated, offline]) {
				git(
					sandbox,
					"-c",
					"protocol.file.allow=always",
					"clone",
					"--filter=blob:none",
					"--no-checkout",
					`file://${source}`,
					checkout,
				)
				expect(() =>
					execFileSync("git", ["-C", checkout, "cat-file", "-e", `${base}:file.txt`], {
						env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
						stdio: "pipe",
					}),
				).toThrow()
			}
			const request = (fetch: boolean) => ({
				kind: "branch" as const,
				branch: "origin/feature",
				base: "origin/main",
				includeWorkingTree: false,
				fetch,
			})
			const target = await resolveReviewTarget(request(true), {
				root: hydrated,
				contextDir: join(sandbox, "hydrated-context"),
			})
			expect(target.scope).toMatchObject({
				pinned: { baseSha: base, headSha: feature, tipSha: feature },
				files: { changed: 1, anchorable: 1 },
			})
			const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
			expect(map.files["file.txt"].ranges).toEqual([{ start_line: 1, end_line: 1 }])
			expect(() =>
				execFileSync("git", ["-C", hydrated, "cat-file", "-e", `${base}:file.txt`], {
					env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
					stdio: "pipe",
				}),
			).not.toThrow()
			expect(git(hydrated, "rev-parse", "refs/remotes/origin/feature")).toBe(feature)
			await target.cleanup()

			renameSync(source, `${source}-unavailable`)
			await expect(
				resolveReviewTarget(request(false), { root: offline, contextDir: join(sandbox, "offline-context") }),
			).rejects.toMatchObject({
				code: "missing_object",
				message: expect.stringContaining("lazy fetching is disabled"),
			})
			const failure = await resolveReviewTarget(request(true), {
				root: offline,
				contextDir: join(sandbox, "unreachable-context"),
			}).catch((error: unknown) => error)
			if (!(failure instanceof Error)) throw new Error("expected the unreachable authorized fetch to fail")
			expect(failure.message.length).toBeGreaterThan(0)
			expect(failure.message).not.toContain("--fetch")
		},
		30_000,
	)

	it.each(["--assume-unchanged", "--skip-worktree"])("reports and rejects %s hidden edits", async (flag) => {
		initialize({ "file.txt": "base\n" })
		git(repo, "update-index", flag, "file.txt")
		write(repo, "file.txt", "evil\n")
		const before = checkoutState(repo)
		const choices = await getReviewTargetChoices({ kind: "bare", fetch: false }, { root: repo })
		expect(choices).toMatchObject({
			workingTreeStatus: "possible-edits",
			flaggedPaths: ["file.txt"],
			flaggedPathCount: 1,
		})
		expect(choices.choices[0].preselected).toBe(true)
		await expect(resolve({ kind: "working-tree", fetch: false })).rejects.toMatchObject({
			code: "unsupported_index_flags",
			message: expect.stringContaining("file.txt"),
		})
		expectCheckoutState(repo, before)
	})

	it("uses a fresh cleanup signal and surfaces actual cleanup failures", async () => {
		initialize()
		write(repo, "file.txt", "dirty\n")
		const controller = new AbortController()
		const target = await resolve({ kind: "working-tree", fetch: false }, { signal: controller.signal })
		const snapshotRef = target.scope.pinned.snapshotRef
		if (!snapshotRef) throw new Error("expected a snapshot ref")
		controller.abort()
		await target.cleanup()
		expect(snapshotRefs(repo)).not.toContain(snapshotRef)

		const second = await resolve(
			{ kind: "working-tree", fetch: false },
			{ contextDir: join(sandbox, "second-cleanup-context") },
		)
		const secondRef = second.scope.pinned.snapshotRef
		if (!secondRef) throw new Error("expected another snapshot ref")
		const gitDir = git(repo, "rev-parse", "--absolute-git-dir")
		const hiddenGitDir = `${gitDir}-held`
		renameSync(gitDir, hiddenGitDir)
		try {
			await expect(second.cleanup()).rejects.toThrow()
		} finally {
			renameSync(hiddenGitDir, gitDir)
		}
		expect(snapshotRefs(repo)).toContain(secondRef)
		await second.cleanup()
	})

	it("reclaims only backdated snapshot and provider refs older than the requested threshold", async () => {
		const tip = initialize()
		write(repo, "file.txt", "dirty\n")
		const current = await resolve({ kind: "working-tree", fetch: false })
		const currentRef = current.scope.pinned.snapshotRef
		if (!currentRef) throw new Error("expected a current snapshot ref")
		const staleRef = `${REVIEW_SNAPSHOT_REF_PREFIX}backdated`
		const tree = git(repo, "rev-parse", `${current.scope.pinned.headSha}^{tree}`)
		const staleSha = execFileSync("git", ["-C", repo, "commit-tree", tree, "-p", tip], {
			input: "stale review snapshot\n",
			encoding: "utf8",
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test",
				GIT_AUTHOR_DATE: "@1 +0000",
				GIT_COMMITTER_DATE: "@1 +0000",
			},
		}).trim()
		const staleProviderRef = "refs/kimchi/review/pr-42-backdated"
		const currentProviderRef = "refs/kimchi/review/pr-43-current"
		git(repo, "update-ref", staleRef, staleSha)
		git(repo, "update-ref", staleProviderRef, staleSha)
		git(repo, "update-ref", currentProviderRef, current.scope.pinned.headSha)
		const removed = await cleanupStaleReviewSnapshots({ root: repo, olderThanMs: 60 * 60 * 1000 })
		expect(removed).toHaveLength(2)
		expect(removed).toEqual(
			expect.arrayContaining([
				{ ref: staleRef, headSha: staleSha },
				{ ref: staleProviderRef, headSha: staleSha },
			]),
		)
		expect(snapshotRefs(repo)).not.toContain(staleRef)
		expect(snapshotRefs(repo)).toContain(currentRef)
		expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/kimchi/review/pr-*")).toBe(currentProviderRef)
		git(repo, "update-ref", "-d", currentProviderRef)
		await current.cleanup()
	})

	it("serializes proto, constructor, prototype, and __proto__ paths and accepts their anchors", async () => {
		initialize()
		const names = ["proto", "constructor", "prototype", "__proto__"]
		for (const name of names) write(repo, name, "first\nsecond\n")
		const target = await resolve({ kind: "working-tree", fetch: false })
		const map = JSON.parse(readFileSync(target.scope.commentableLinesPath, "utf8")) as ProviderAnchorMap
		for (const name of names) {
			expect(Object.hasOwn(map.files, name)).toBe(true)
			expect(map.files[name]).toEqual({ ranges: [{ start_line: 1, end_line: 2 }] })
		}
		const accepted = await submitFinding(
			reviewFinding("__proto__", 2, "A prototype-named path retains its local source anchor."),
			{ contextDir: target.scope.contextDir, outputDir: join(sandbox, "prototype-output"), writer: "spec" },
		)
		expect(accepted).toMatchObject({ accepted: true, id: "spec-1" })
		await target.cleanup()
	})
})
