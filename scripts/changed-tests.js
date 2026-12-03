// Lists test files added or changed on the PR branch, using the merge-base so
// commits that only advanced the base branch are not rerun. Deleted files and
// non-test changes are ignored. Writes suite lists and flags to GITHUB_OUTPUT.
import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { matchesGlob } from "node:path"

const MAX_FILES_PER_SUITE = 20
// The lists are pasted into shell commands in ci.yml, so only plain path
// characters are allowed through.
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/
const SUITE_GLOBS = {
	unit: ["src/**/*.test.ts", "scripts/**/*.test.ts", "tests/setup/**/*.test.ts"],
	acp: ["tests/e2e/acp/**/*.test.ts"],
	tui: ["tests/e2e/tui/**/*.test.ts"],
}

const baseRef = process.argv[2] ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : undefined)
if (!baseRef) {
	console.error("usage: node scripts/changed-tests.js [base-ref] (or set GITHUB_BASE_REF)")
	process.exit(2)
}

try {
	const mergeBase = git("merge-base", "HEAD", baseRef).trim()
	const changedFiles = git("diff", "--name-only", "--diff-filter=d", mergeBase, "HEAD")
		.split("\n")
		.filter(Boolean)
		.sort()
	const suites = Object.fromEntries(Object.keys(SUITE_GLOBS).map((suite) => [suite, []]))
	for (const file of changedFiles) {
		if (!SAFE_PATH.test(file)) {
			console.error(`changed-tests: skipped unsafe path ${JSON.stringify(file)}`)
			continue
		}
		const suite = Object.entries(SUITE_GLOBS).find(([, globs]) => globs.some((glob) => matchesGlob(file, glob)))?.[0]
		if (suite) suites[suite].push(file)
	}

	const lines = []
	for (const [suite, files] of Object.entries(suites)) {
		const selected = files.slice(0, MAX_FILES_PER_SUITE)
		const dropped = files.slice(MAX_FILES_PER_SUITE)
		if (dropped.length > 0) {
			console.error(`changed-tests: ${suite} cap ${MAX_FILES_PER_SUITE}; dropped: ${dropped.join(" ")}`)
		}
		lines.push(`${suite}=${selected.join(" ")}`)
	}
	for (const [suite, files] of Object.entries(suites)) lines.push(`has_${suite}=${files.length > 0}`)

	const output = `${lines.join("\n")}\n`
	process.stdout.write(output)
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output)
} catch (error) {
	const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr).trim() : ""
	const message = error instanceof Error ? error.message : String(error)
	console.error(`changed-tests: ${stderr || message}`)
	process.exitCode = 1
}

function git(...args) {
	return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}
