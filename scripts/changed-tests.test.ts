import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const script = fileURLToPath(new URL("./changed-tests.js", import.meta.url))
const roots: string[] = []

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("changed-tests CLI", () => {
	it("writes changed tests by suite using the PR merge-base and excludes deleted files", () => {
		const repo = createRepository()
		write(repo, "src/existing.test.ts", "original\n")
		write(repo, "src/deleted.test.ts", "deleted\n")
		write(repo, "tests/e2e/tui/existing.test.ts", "original\n")
		git(repo, "add", ".")
		git(repo, "commit", "-m", "base")

		git(repo, "checkout", "-b", "feature")
		write(repo, "src/existing.test.ts", "changed\n")
		write(repo, "scripts/new.test.ts", "new\n")
		write(repo, "tests/setup/setup.test.ts", "new\n")
		write(repo, "tests/e2e/acp/new.test.ts", "new\n")
		write(repo, "tests/e2e/tui/existing.test.ts", "changed\n")
		write(repo, "src/not-a-test.ts", "changed\n")
		rmSync(join(repo, "src/deleted.test.ts"))
		git(repo, "add", ".")
		git(repo, "commit", "-m", "change tests")

		git(repo, "checkout", "master")
		write(repo, "src/base-only.test.ts", "base only\n")
		git(repo, "add", ".")
		git(repo, "commit", "-m", "advance base")
		git(repo, "update-ref", "refs/remotes/origin/master", "master")
		git(repo, "checkout", "feature")

		const output = join(repo, "github-output")
		const result = run(repo, [], { GITHUB_BASE_REF: "master", GITHUB_OUTPUT: output })
		const expected = [
			"unit=scripts/new.test.ts src/existing.test.ts tests/setup/setup.test.ts",
			"acp=tests/e2e/acp/new.test.ts",
			"tui=tests/e2e/tui/existing.test.ts",
			"has_unit=true",
			"has_acp=true",
			"has_tui=true",
			"",
		].join("\n")

		expect(result.status).toBe(0)
		expect(readFileSync(output, "utf8")).toBe(expected)
		expect(result.stdout).toBe(expected)
	})

	it("caps each suite at 20 files and logs the dropped paths", () => {
		const repo = createRepository()
		write(repo, "README.md", "base\n")
		git(repo, "add", ".")
		git(repo, "commit", "-m", "base")
		git(repo, "update-ref", "refs/remotes/origin/master", "master")
		git(repo, "checkout", "-b", "feature")
		for (let index = 0; index < 22; index += 1) {
			write(repo, `src/cap-${String(index).padStart(2, "0")}.test.ts`, "test\n")
		}
		git(repo, "add", ".")
		git(repo, "commit", "-m", "many tests")

		const result = run(repo, ["origin/master"])
		const unitFiles = Array.from({ length: 20 }, (_, index) => `src/cap-${String(index).padStart(2, "0")}.test.ts`)
		expect(result.status).toBe(0)
		expect(result.stdout).toBe(
			[`unit=${unitFiles.join(" ")}`, "acp=", "tui=", "has_unit=true", "has_acp=false", "has_tui=false", ""].join("\n"),
		)
		expect(result.stderr).toContain("src/cap-20.test.ts")
		expect(result.stderr).toContain("src/cap-21.test.ts")
	})

	it("skips test paths with shell metacharacters", () => {
		const repo = createRepository()
		write(repo, "README.md", "base\n")
		git(repo, "add", ".")
		git(repo, "commit", "-m", "base")
		git(repo, "update-ref", "refs/remotes/origin/master", "master")
		git(repo, "checkout", "-b", "feature")
		write(repo, "src/safe.test.ts", "test\n")
		write(repo, "src/a$(touch pwned).test.ts", "test\n")
		write(repo, "src/b;id.test.ts", "test\n")
		git(repo, "add", ".")
		git(repo, "commit", "-m", "unsafe names")

		const result = run(repo, ["origin/master"])
		expect(result.status).toBe(0)
		expect(result.stdout).toBe(
			["unit=src/safe.test.ts", "acp=", "tui=", "has_unit=true", "has_acp=false", "has_tui=false", ""].join("\n"),
		)
		expect(result.stderr).toContain("skipped unsafe path")
	})

	it("rejects a missing PR base", () => {
		const repo = createRepository()
		const result = run(repo, [])
		expect(result.status).toBe(2)
		expect(result.stderr).toContain("usage: node scripts/changed-tests.js [base-ref]")
	})

	it("returns a clear error when the Git diff cannot be computed", () => {
		const root = createRoot()
		const result = run(root, ["origin/master"])
		expect(result.status).toBe(1)
		expect(result.stderr).toContain("changed-tests:")
		expect(result.stderr).toContain("not a git repository")
	})
})

function createRoot() {
	const root = mkdtempSync(join(tmpdir(), "kimchi-changed-tests-"))
	roots.push(root)
	return root
}

function createRepository() {
	const root = createRoot()
	git(root, "init", "--quiet", "--initial-branch=master")
	git(root, "config", "user.email", "tests@example.com")
	git(root, "config", "user.name", "Tests")
	return root
}

function write(root: string, path: string, contents: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true })
	writeFileSync(join(root, path), contents)
}

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function run(cwd: string, args: string[], environment: Record<string, string> = {}) {
	const env = { ...process.env, GITHUB_BASE_REF: undefined, GITHUB_OUTPUT: undefined, ...environment }
	return spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8" })
}
