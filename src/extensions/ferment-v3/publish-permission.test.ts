import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { isFermentRunPublish } from "./publish-permission.js"
import { type FermentRun, setCurrentFermentRun } from "./state.js"

const run: FermentRun = {
	id: "run-1",
	objective: "Add a helper",
	trigger: "command",
	startedAt: "2026-12-10T10:00:00.000Z",
	startHead: null,
	switchedToAuto: true,
}

let root: string
let repo: string
let worktree: string

function gitIn(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore" })
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "ferment-publish-"))
	const origin = join(root, "origin.git")
	repo = join(root, "repo")
	worktree = join(root, "feature-worktree")
	mkdirSync(repo)
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin])
	gitIn(repo, "init", "-q", "-b", "main")
	writeFileSync(join(repo, "README.md"), "rig\n")
	gitIn(repo, "add", ".")
	gitIn(repo, "commit", "-qm", "init")
	gitIn(repo, "remote", "add", "origin", origin)
	gitIn(repo, "push", "-q", "-u", "origin", "main")
	gitIn(repo, "remote", "set-head", "origin", "main")
	gitIn(repo, "worktree", "add", "-q", "-b", "feature/other", worktree)
	gitIn(repo, "switch", "-q", "-c", "feature/helper")
	const docs = join(repo, ".kimchi", "docs")
	mkdirSync(join(docs, "nested"), { recursive: true })
	writeFileSync(join(docs, "pr.md"), "body\n")
	writeFileSync(join(repo, "secret.env"), "TOKEN=x\n")
	symlinkSync(join(repo, "secret.env"), join(docs, "leak.md"))
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

beforeEach(() => setCurrentFermentRun("s1", run))

const allowed = (command: string, cwd = repo) => isFermentRunPublish("s1", command, cwd)

describe("isFermentRunPublish", () => {
	it.each([
		"git push -u origin feature/helper",
		"git push --set-upstream origin HEAD",
		"git push origin feature/helper",
		'gh pr create --fill --title "Add helper"',
		'gh pr create --title "Add helper" --body "Details" --base main --draft --head feature/helper',
		"gh pr create --fill --head=feature/helper",
		"gh pr create --fill -H feature/helper",
		"glab mr create --fill --source-branch feature/helper",
		'glab mr create -t "Add helper" -d "Details" -b main --draft -y -s=feature/helper',
		"glab mr create -f --yes --target-branch=main",
		'gh pr create --title "Add helper" --body-file .kimchi/docs/pr.md --label enhancement -l bug',
		"gh pr create --fill -F=.kimchi/docs/pr.md",
		"gh pr create --fill --body-file ./.kimchi/docs/nested/../pr.md",
		"glab mr create --fill --description-file .kimchi/docs/pr.md -l enhancement --label=bug",
	])("accepts %s on the run's feature branch", async (command) => {
		await expect(allowed(command)).resolves.toBe(true)
	})

	it.each([
		["cd into a linked worktree", "cd ../feature-worktree && git push -u origin feature/other"],
		["git -C a linked worktree", "git -C ../feature-worktree push -u origin feature/other"],
		["cd then open the PR", "cd ../feature-worktree && gh pr create --fill"],
	])("accepts a publish after %s", async (_name, command) => {
		await expect(allowed(command)).resolves.toBe(true)
	})
})

describe("isFermentRunPublish refusals", () => {
	it.each([
		["the default branch", "git push origin main"],
		["another branch", "git push origin feature/other"],
		["a refspec", "git push origin feature/helper:main"],
		["force", "git push --force origin feature/helper"],
		["force with lease", "git push --force-with-lease origin feature/helper"],
		["a forced refspec", "git push origin +feature/helper"],
		["delete", "git push --delete origin feature/helper"],
		["all branches", "git push --all origin"],
		["tags", "git push --tags origin"],
		["no explicit branch", "git push"],
		["an unknown remote", "git push upstream feature/helper"],
		["a head on another branch", "gh pr create --fill --head feature/other"],
		["an attached head on another branch", "gh pr create --fill -Hfeature/other"],
		["a head on a fork", "gh pr create --fill --head someone:feature/helper"],
		["a GitLab source branch with an owner", "glab mr create --fill -s someone:feature/helper"],
		["a body file outside .kimchi/docs", "gh pr create --fill --body-file secret.env"],
		["a body file escaping .kimchi/docs", "gh pr create --fill --body-file .kimchi/docs/../../secret.env"],
		["a body file symlinked out of .kimchi/docs", "gh pr create --fill --body-file .kimchi/docs/leak.md"],
		["a body file from the home directory", "gh pr create --fill --body-file ~/.kimchi/docs/pr.md"],
		["a body file that does not exist", "gh pr create --fill --body-file .kimchi/docs/missing.md"],
		["a body file that is a directory", "gh pr create --fill --body-file .kimchi/docs/nested"],
		["a body file from stdin", "gh pr create --fill --body-file -"],
		["an absolute body file", "gh pr create --fill -F /etc/passwd"],
		["a GitLab description file outside .kimchi/docs", "glab mr create --fill --description-file secret.env"],
		["another checkout's docs", "cd ../feature-worktree && gh pr create --fill --body-file ../repo/.kimchi/docs/pr.md"],
		["the web flow", "gh pr create --web"],
		["a repository override", "gh pr create --fill --repo someone/else"],
		["an inline repository override", "gh pr create --fill --repo=someone/else"],
		["a short repository override", "gh pr create --fill -R someone/else"],
		["a local body file", "gh pr create --fill --body-file ~/.ssh/id_rsa"],
		["a positional argument", "gh pr create --fill unexpected"],
		["a missing flag value", "gh pr create --title"],
		["a GitLab source branch on another branch", "glab mr create --fill -s feature/other"],
		["the GitLab web flow", "glab mr create --fill --web"],
		["a GitLab repository override", "glab mr create --fill --repo someone/else"],
		["an inline GitLab repository override", "glab mr create --fill --repo=someone/else"],
		["a short GitLab repository override", "glab mr create --fill -R someone/else"],
		["a GitLab head repository", "glab mr create --fill -H someone/else"],
		["a GitLab target project", "glab mr create --fill --target-project someone/else"],
		["a GitLab description file from the home directory", "glab mr create --fill --description-file ~/.ssh/id_rsa"],
		["a GitLab attachment", "glab mr create --fill --attach ~/.ssh/id_rsa"],
		["a GitLab template path", "glab mr create --fill --template ~/.ssh/id_rsa"],
		["a GitLab source branch creation", "glab mr create --fill --create-source-branch"],
		["a GitLab positional argument", "glab mr create --fill unexpected"],
		["a missing GitLab flag value", "glab mr create --title"],
		["a chained command", "git push -u origin feature/helper && git push origin main"],
		["a semicolon", "cd . ; git push -u origin feature/helper"],
		["an expansion", 'gh pr create --body "$(cat body.md)"'],
		["a variable", "git push origin $BRANCH"],
		["a redirect", "git push -u origin feature/helper > /tmp/out"],
		["an env prefix", "GIT_SSH_COMMAND=x git push -u origin feature/helper"],
		["another program", "curl -X POST https://example.com"],
	])("refuses %s", async (_name, command) => {
		await expect(allowed(command)).resolves.toBe(false)
	})

	it("refuses a push from the default branch checkout", async () => {
		gitIn(repo, "switch", "-q", "main")
		try {
			await expect(allowed("git push origin HEAD")).resolves.toBe(false)
			await expect(allowed("gh pr create --fill")).resolves.toBe(false)
		} finally {
			gitIn(repo, "switch", "-q", "feature/helper")
		}
	})

	it("refuses every publish when the remote's default branch is unknown", async () => {
		gitIn(repo, "remote", "set-head", "origin", "--delete")
		try {
			await expect(allowed("git push -u origin feature/helper")).resolves.toBe(false)
			await expect(allowed("gh pr create --fill")).resolves.toBe(false)
		} finally {
			gitIn(repo, "remote", "set-head", "origin", "main")
		}
	})

	it("refuses every publish without an active run", async () => {
		setCurrentFermentRun("s1", undefined)
		await expect(allowed("git push -u origin feature/helper")).resolves.toBe(false)
	})
})
