import { spawnSync } from "node:child_process"
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildPrepareScript, isSafeCloneDir, parsePrepareOutput, runPrepare } from "./prepare.js"
import type { ExecResult, RemoteSsh, RemoteTarget } from "./remote-ssh.js"
import { CSI_U_CONFIG_LINE, PASSTHROUGH_CONFIG_LINE, tmuxConfigText } from "./tmux.js"

const TARGET: RemoteTarget = {
	workspaceId: "ws-1",
	workspaceName: "QA Fix 1",
	host: "ws-1.example",
	credentials: { token: "test-key" },
}

const PLAN = { httpsUrl: "https://github.com/acme/repo.git", branch: "main", dir: "repo" }

describe("buildPrepareScript", () => {
	it("writes the config heredoc only inside the tmux branch", () => {
		const script = buildPrepareScript()
		const branchStart = script.indexOf('if [ "$ver" != none ]; then')
		const heredocStart = script.indexOf("<<'TMUX_CONF_EOF'")
		const heredocEnd = script.indexOf("\nTMUX_CONF_EOF\n")
		const branchEnd = script.indexOf("\nfi\n", heredocEnd)
		expect(branchStart).toBeGreaterThanOrEqual(0)
		expect(heredocStart).toBeGreaterThan(branchStart)
		expect(heredocEnd).toBeGreaterThan(heredocStart)
		expect(branchEnd).toBeGreaterThan(heredocEnd)
		expect(script.slice(heredocStart, heredocEnd)).toContain(tmuxConfigText().trimEnd())
	})

	it("guards the version-gated lines", () => {
		const script = buildPrepareScript()
		expect(script).toContain(
			`if [ "$num" -ge 3003 ]; then printf '%s\\n' '${PASSTHROUGH_CONFIG_LINE}' >> "$HOME/.config/kimchi/tmux.conf"; fi`,
		)
		expect(script).toContain(
			`if [ "$num" -ge 3005 ]; then printf '%s\\n' '${CSI_U_CONFIG_LINE}' >> "$HOME/.config/kimchi/tmux.conf"; fi`,
		)
	})

	it("keeps child processes off the script's stdin", () => {
		const script = buildPrepareScript(PLAN)
		expect(script).toContain("tmux -V 2>/dev/null </dev/null")
		expect(script).toContain("bash -lc 'command -v kimchi' 2>/dev/null </dev/null")
		expect(script).toMatch(/git clone .* <\/dev\/null\)/)
	})

	it("quotes the URL, branch and folder", () => {
		const script = buildPrepareScript({
			httpsUrl: "https://example.com/it's.git",
			branch: "feat/it's",
			dir: "repo",
		})
		expect(script).toContain(`dir="$HOME"/'repo'`)
		expect(script).toContain(
			`git clone --depth 1 --branch 'feat/it'\\''s' -- 'https://example.com/it'\\''s.git' "$tmp"/'repo'`,
		)
		expect(script).toContain("GIT_TERMINAL_PROMPT=0 $limit git clone")
	})

	it("omits --branch when the plan has no branch", () => {
		const script = buildPrepareScript({ httpsUrl: PLAN.httpsUrl, dir: "repo" })
		expect(script).toContain(`git clone --depth 1 -- '${PLAN.httpsUrl}' "$tmp"/'repo'`)
		expect(script).not.toContain("--branch")
	})

	it.each(["../evil", "a b", "a/b", ".", "..", "", "$(id)"])("refuses the unsafe folder %j", (dir) => {
		const script = buildPrepareScript({ ...PLAN, dir })
		expect(script).toContain("echo clone=failed\necho 'clone_error=Unsafe folder name'")
		expect(script).not.toContain("git clone")
	})

	it("prints clone=none without a plan", () => {
		const script = buildPrepareScript()
		expect(script).toContain("echo clone=none")
		expect(script).not.toContain("git clone")
	})

	it("ends by printing cwd", () => {
		expect(buildPrepareScript().trimEnd().endsWith(`printf 'cwd=%s\\n' "$cwd"`)).toBe(true)
	})
})

describe("isSafeCloneDir", () => {
	it.each(["repo", "my-repo", "my_repo.v2", ".dotted"])("accepts %j", (dir) => {
		expect(isSafeCloneDir(dir)).toBe(true)
	})

	it.each(["", ".", "..", "a/b", "a b", "a;b"])("rejects %j", (dir) => {
		expect(isSafeCloneDir(dir)).toBe(false)
	})
})

describe("parsePrepareOutput", () => {
	it("parses a full cloned result", () => {
		const out = ["tmux=tmux 3.4", "kimchi=/usr/local/bin/kimchi", "clone=cloned", "cwd=/home/sandbox/repo", ""].join(
			"\n",
		)
		expect(parsePrepareOutput(out)).toEqual({
			tmux: { major: 3, minor: 4, raw: "tmux 3.4" },
			kimchiPath: "/usr/local/bin/kimchi",
			clone: "cloned",
			cwd: "/home/sandbox/repo",
		})
	})

	it("parses an existing folder", () => {
		const out = "tmux=tmux 3.5a\nkimchi=/bin/kimchi\nclone=existing\ncwd=/home/sandbox/repo\n"
		expect(parsePrepareOutput(out)).toMatchObject({ clone: "existing", cwd: "/home/sandbox/repo" })
	})

	it("parses a failed clone with its error lines", () => {
		const out = [
			"tmux=tmux 3.4",
			"kimchi=/bin/kimchi",
			"clone=failed",
			"clone_error=Cloning into '/home/sandbox/repo'...",
			"clone_error=fatal: repository not found",
			"cwd=/home/sandbox",
		].join("\n")
		expect(parsePrepareOutput(out)).toMatchObject({
			clone: "failed",
			cloneError: "Cloning into '/home/sandbox/repo'...\nfatal: repository not found",
			cwd: "/home/sandbox",
		})
	})

	it("keeps at most 20 error lines", () => {
		const errors = Array.from({ length: 25 }, (_, i) => `clone_error=line ${i}`)
		const out = ["clone=failed", ...errors, "cwd=/home/sandbox"].join("\n")
		expect(parsePrepareOutput(out).cloneError?.split("\n")).toHaveLength(20)
	})

	it("keeps an error value that contains =", () => {
		const out = "clone=failed\nclone_error=fatal: a=b\ncwd=/h\n"
		expect(parsePrepareOutput(out).cloneError).toBe("fatal: a=b")
	})

	it("parses clone=none", () => {
		expect(parsePrepareOutput("tmux=none\nkimchi=none\nclone=none\ncwd=/home/sandbox\n")).toEqual({
			clone: "none",
			cwd: "/home/sandbox",
		})
	})

	it("leaves tmux undefined when it is missing", () => {
		expect(parsePrepareOutput("tmux=none\nkimchi=/bin/kimchi\nclone=none\ncwd=/h\n").tmux).toBeUndefined()
	})

	it("leaves kimchiPath undefined when kimchi is missing", () => {
		expect(parsePrepareOutput("tmux=tmux 3.4\nkimchi=none\nclone=none\ncwd=/h\n").kimchiPath).toBeUndefined()
		expect(parsePrepareOutput("kimchi=\ncwd=/h\n").kimchiPath).toBeUndefined()
	})

	it("ignores unknown lines, login noise and CRLF", () => {
		const out = "Welcome to the box\r\nfoo=bar\r\ntmux=tmux 3.4\r\nclone=weird\r\ncwd=/h\r\n"
		expect(parsePrepareOutput(out)).toEqual({ tmux: { major: 3, minor: 4, raw: "tmux 3.4" }, clone: "none", cwd: "/h" })
	})

	it("keeps the first value of a repeated key", () => {
		expect(parsePrepareOutput("cwd=/first\ncwd=/second\n").cwd).toBe("/first")
	})

	it("defaults clone to none when the line is missing", () => {
		expect(parsePrepareOutput("cwd=/h\n").clone).toBe("none")
	})

	it("throws when the cwd line is missing", () => {
		expect(() => parsePrepareOutput("tmux=tmux 3.4\nclone=none\n")).toThrow("no cwd line")
	})

	it("throws when the cwd line is empty", () => {
		expect(() => parsePrepareOutput("cwd=\n")).toThrow("no cwd line")
	})
})

describe("runPrepare", () => {
	function fakeSsh(result: Partial<ExecResult>): RemoteSsh & { exec: ReturnType<typeof vi.fn> } {
		return {
			exec: vi.fn(async () => ({ stdout: "", stderr: "", code: 0, ...result })),
			converse: vi.fn(),
			interactiveArgv: vi.fn(),
		}
	}

	it("sends the script on stdin to bash -s with a 120 s timeout", async () => {
		const ssh = fakeSsh({ stdout: "tmux=tmux 3.4\nkimchi=/k\nclone=cloned\ncwd=/home/sandbox/repo\n" })
		const signal = new AbortController().signal
		const result = await runPrepare(ssh, TARGET, PLAN, signal)
		expect(ssh.exec).toHaveBeenCalledWith(TARGET, "bash -s", {
			stdin: buildPrepareScript(PLAN),
			timeoutMs: 120_000,
			signal,
		})
		expect(result).toMatchObject({ clone: "cloned", cwd: "/home/sandbox/repo", kimchiPath: "/k" })
	})

	it("works without a clone plan", async () => {
		const ssh = fakeSsh({ stdout: "clone=none\ncwd=/home/sandbox\n" })
		await expect(runPrepare(ssh, TARGET)).resolves.toEqual({ clone: "none", cwd: "/home/sandbox" })
		expect(ssh.exec.mock.calls[0]?.[2].stdin).toBe(buildPrepareScript())
	})

	it("throws with the first stderr line when ssh fails", async () => {
		const ssh = fakeSsh({ code: 255, stdout: "cwd=/h\n", stderr: "\nConnection closed by remote host\nmore\n" })
		await expect(runPrepare(ssh, TARGET)).rejects.toThrow(
			"Could not prepare QA Fix 1: Connection closed by remote host",
		)
	})

	it("throws when the cwd line is missing", async () => {
		const ssh = fakeSsh({ code: 0, stdout: "tmux=none\n", stderr: "bash: line 3: oops\n" })
		await expect(runPrepare(ssh, TARGET)).rejects.toThrow("Could not prepare QA Fix 1: bash: line 3: oops")
	})

	it("names the exit code when stderr is empty", async () => {
		const ssh = fakeSsh({ code: 127, stdout: "" })
		await expect(runPrepare(ssh, TARGET)).rejects.toThrow("Could not prepare QA Fix 1: ssh exited with code 127")
	})

	it("accepts a non-255 exit that still printed cwd", async () => {
		const ssh = fakeSsh({ code: 1, stdout: "cwd=/h\n" })
		await expect(runPrepare(ssh, TARGET)).resolves.toMatchObject({ cwd: "/h" })
	})

	it("passes ssh rejections through", async () => {
		const ssh = fakeSsh({})
		ssh.exec.mockRejectedValueOnce(new Error("ssh timed out"))
		await expect(runPrepare(ssh, TARGET)).rejects.toThrow("ssh timed out")
	})
})

// Runs the real script with bash, on a PATH that holds only the tools it needs
// plus optional fake tmux and git.
const bashPath = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf-8" }).stdout?.trim()

describe.skipIf(!bashPath)("prepare script under bash", () => {
	let root: string
	let home: string
	let bin: string

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "kimchi-prepare-"))
		home = join(root, "home")
		bin = join(root, "bin")
		mkdirSync(home)
		mkdirSync(bin)
		for (const tool of ["bash", "awk", "cat", "mkdir", "tail", "sed", "mktemp", "mv", "rm", "rmdir"]) {
			const found = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf-8" }).stdout.trim()
			symlinkSync(found, join(bin, tool))
		}
	})

	afterEach(() => {
		rmSync(root, { recursive: true, force: true })
	})

	function fakeTool(name: string, body: string): void {
		const path = join(bin, name)
		// Writing through a symlink would overwrite the real tool.
		rmSync(path, { force: true })
		writeFileSync(path, `#!${bashPath}\n${body}\n`)
		chmodSync(path, 0o755)
	}

	function run(script: string): { stdout: string; status: number | null } {
		// The real bash runs the script, so a test can fake the inner login shell.
		const result = spawnSync(bashPath ?? "bash", ["-s"], {
			input: script,
			encoding: "utf-8",
			env: { HOME: home, PATH: bin },
		})
		return { stdout: result.stdout, status: result.status }
	}

	const configPath = () => join(home, ".config", "kimchi", "tmux.conf")

	/** Temporary clone folders the script did not remove. */
	const leftovers = () => readdirSync(home).filter((f) => f.startsWith(".kimchi-clone"))
	const gitRan = () => existsSync(join(home, "git-ran"))
	const CLONES = 'for last; do :; done; mkdir -p "$last/.git"'

	it("reports no tmux, no clone and HOME as cwd on a bare machine", () => {
		const { stdout, status } = run(buildPrepareScript())
		expect(status).toBe(0)
		expect(stdout).toContain("tmux=none\n")
		expect(stdout).toContain("clone=none\n")
		expect(stdout).toContain(`cwd=${home}\n`)
		expect(parsePrepareOutput(stdout)).toMatchObject({ clone: "none", cwd: home })
		expect(spawnSync("test", ["-e", configPath()]).status).not.toBe(0)
	})

	it.each([
		["tmux 3.2", false, false],
		["tmux 3.3a", true, false],
		["tmux 3.5a", true, true],
		["tmux next-3.8", true, true],
		["tmux 4.0", true, true],
	])("writes the config for %j with the right gated lines", (version, passthrough, csiU) => {
		fakeTool("tmux", `echo "${version}"`)
		const { stdout } = run(buildPrepareScript())
		expect(stdout).toContain(`tmux=${version}\n`)
		const config = readFileSync(configPath(), "utf-8")
		expect(config.startsWith(tmuxConfigText())).toBe(true)
		expect(config.includes(PASSTHROUGH_CONFIG_LINE)).toBe(passthrough)
		expect(config.includes(CSI_U_CONFIG_LINE)).toBe(csiU)
	})

	it("overwrites an old config instead of appending to it", () => {
		fakeTool("tmux", 'echo "tmux 3.5a"')
		run(buildPrepareScript())
		run(buildPrepareScript())
		const config = readFileSync(configPath(), "utf-8")
		expect(config.split(PASSTHROUGH_CONFIG_LINE)).toHaveLength(2)
	})

	it("treats a tmux that prints nothing as missing", () => {
		fakeTool("tmux", "exit 1")
		const { stdout } = run(buildPrepareScript())
		expect(stdout).toContain("tmux=none\n")
	})

	it("clones into HOME/<dir> and starts there", () => {
		fakeTool("git", 'for last; do :; done; mkdir -p "$last/.git"; echo "Cloning..." >&2')
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout)).toMatchObject({ clone: "cloned", cwd: join(home, "repo") })
	})

	it("passes the clone arguments to git as separate words", () => {
		fakeTool("git", 'printf "%s\\n" "$@" > "$HOME/git-args"; exit 1')
		run(buildPrepareScript({ httpsUrl: "https://example.com/it's.git", branch: "feat/it's", dir: "repo" }))
		expect(readFileSync(join(home, "git-args"), "utf-8").split("\n")).toEqual([
			"clone",
			"--depth",
			"1",
			"--branch",
			"feat/it's",
			"--",
			"https://example.com/it's.git",
			expect.stringMatching(/\/\.kimchi-clone\.[^/]+\/repo$/),
			"",
		])
	})

	it("reuses an existing repo folder without running git", () => {
		mkdirSync(join(home, "repo", ".git"), { recursive: true })
		fakeTool("git", 'touch "$HOME/git-ran"; exit 1')
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout)).toMatchObject({ clone: "existing", cwd: join(home, "repo") })
		expect(spawnSync("test", ["-e", join(home, "git-ran")]).status).not.toBe(0)
	})

	it("reports the last 20 stderr lines of a failed clone and starts in HOME", () => {
		fakeTool("git", 'for i in $(seq 1 25); do echo "err $i" >&2; done; echo "to stdout"; exit 128')
		symlinkSync(spawnSync("bash", ["-c", "command -v seq"], { encoding: "utf-8" }).stdout.trim(), join(bin, "seq"))
		const { stdout } = run(buildPrepareScript(PLAN))
		const result = parsePrepareOutput(stdout)
		expect(result.clone).toBe("failed")
		expect(result.cwd).toBe(home)
		const lines = result.cloneError?.split("\n") ?? []
		expect(lines).toHaveLength(20)
		expect(lines[0]).toBe("err 6")
		expect(lines.at(-1)).toBe("err 25")
		expect(stdout).not.toContain("to stdout")
	})

	it("fails the clone when git is missing", () => {
		const { stdout } = run(buildPrepareScript(PLAN))
		const result = parsePrepareOutput(stdout)
		expect(result).toMatchObject({ clone: "failed", cwd: home })
		expect(result.cloneError).toMatch(/git/)
	})

	it("leaves no temporary folder after a clone", () => {
		fakeTool("git", CLONES)
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout)).toMatchObject({ clone: "cloned", cwd: join(home, "repo") })
		expect(existsSync(join(home, "repo", ".git"))).toBe(true)
		expect(leftovers()).toEqual([])
	})

	it("leaves no half clone after a failure", () => {
		fakeTool("git", `${CLONES}; echo "fatal: no" >&2; exit 128`)
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout)).toEqual({ clone: "failed", cloneError: "fatal: no", cwd: home })
		expect(existsSync(join(home, "repo"))).toBe(false)
		expect(leftovers()).toEqual([])
	})

	it.each([
		["GNU", 124],
		["GNU after SIGKILL", 137],
		["busybox", 143],
	])("stops a slow clone with the %s timeout", (_label, code) => {
		fakeTool("timeout", `printf "%s\\n" "$@" > "$HOME/timeout-args"; echo "Cloning into..." >&2; exit ${code}`)
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout)).toEqual({
			clone: "failed",
			cloneError: "The clone took longer than 100 seconds",
			cwd: home,
		})
		const args = readFileSync(join(home, "timeout-args"), "utf-8").split("\n")
		expect(args.slice(0, 5)).toEqual(["-k", "5", "100", "git", "clone"])
		expect(leftovers()).toEqual([])
	})

	it("does not blame the time limit when there is none", () => {
		fakeTool("git", 'echo "fatal: killed" >&2; exit 143')
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout).cloneError).toBe("fatal: killed")
	})

	it("keeps a non-empty folder that is no clone", () => {
		mkdirSync(join(home, "repo"))
		writeFileSync(join(home, "repo", "notes.txt"), "mine")
		fakeTool("git", 'touch "$HOME/git-ran"')
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout)).toEqual({
			clone: "failed",
			cloneError: "~/repo already exists and is not a git clone",
			cwd: home,
		})
		expect(readFileSync(join(home, "repo", "notes.txt"), "utf-8")).toBe("mine")
		expect(gitRan()).toBe(false)
	})

	it("clones into an empty folder", () => {
		mkdirSync(join(home, "repo"))
		fakeTool("git", CLONES)
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout)).toMatchObject({ clone: "cloned", cwd: join(home, "repo") })
		expect(existsSync(join(home, "repo", ".git"))).toBe(true)
	})

	it("uses a clone that appeared meanwhile", () => {
		fakeTool("git", `${CLONES}; mkdir -p "$HOME/repo/.git"`)
		const { stdout } = run(buildPrepareScript(PLAN))
		expect(parsePrepareOutput(stdout)).toMatchObject({ clone: "existing", cwd: join(home, "repo") })
		expect(existsSync(join(home, "repo", "repo"))).toBe(false)
		expect(leftovers()).toEqual([])
	})

	it("fails without running git when home cannot be written", () => {
		fakeTool("git", 'touch "$HOME/git-ran"')
		// Replace the link, or the write would go to the real tool behind it.
		rmSync(join(bin, "mktemp"))
		fakeTool("mktemp", 'echo "mktemp: No space left on device" >&2; exit 1')
		const { stdout } = run(buildPrepareScript(PLAN))
		const result = parsePrepareOutput(stdout)
		expect(result).toMatchObject({ clone: "failed", cwd: home })
		expect(result.cloneError).toContain("No space left on device")
		expect(gitRan()).toBe(false)
	})

	it("refuses an unsafe folder without running git", () => {
		fakeTool("git", 'touch "$HOME/git-ran"')
		const { stdout } = run(buildPrepareScript({ ...PLAN, dir: ".." }))
		expect(parsePrepareOutput(stdout)).toEqual({
			clone: "failed",
			cloneError: "Unsafe folder name",
			cwd: home,
		})
		expect(spawnSync("test", ["-e", join(home, "git-ran")]).status).not.toBe(0)
	})

	it.each([
		["exists", true, "existing", "repo"],
		["is missing", false, "none", ""],
	])("starts in the reused folder when it %s, and never clones", (_label, exists, clone, dir) => {
		if (exists) mkdirSync(join(home, "repo", ".git"), { recursive: true })
		fakeTool("git", 'touch "$HOME/git-ran"')
		const result = parsePrepareOutput(run(buildPrepareScript({ existingDir: "repo" })).stdout)
		expect(result).toMatchObject({ clone, cwd: dir ? join(home, dir) : home })
		expect(gitRan()).toBe(false)
	})

	it("starts in HOME when the reused folder is no clone", () => {
		mkdirSync(join(home, "repo"))
		const result = parsePrepareOutput(run(buildPrepareScript({ existingDir: "repo" })).stdout)
		expect(result).toEqual({ clone: "none", cwd: home })
	})

	it("starts in HOME for an unsafe reused folder", () => {
		const result = parsePrepareOutput(run(buildPrepareScript({ existingDir: ".." })).stdout)
		expect(result).toEqual({ clone: "none", cwd: home })
	})

	// A fake login shell: a real `bash -l` reads /etc/profile, which can change
	// PATH and find a kimchi installed on this machine.
	it.each([
		["found, no profile output", "echo /opt/kimchi/bin/kimchi", "/opt/kimchi/bin/kimchi"],
		[
			"found, profile output first",
			'echo "Welcome to the sandbox"; echo /opt/kimchi/bin/kimchi',
			"/opt/kimchi/bin/kimchi",
		],
		["missing, profile output", 'echo "Welcome to the sandbox"; exit 1', undefined],
		["missing, no output", "exit 1", undefined],
	])("reports kimchi when %s", (_label, loginShell, kimchiPath) => {
		fakeTool("bash", loginShell)
		const { stdout } = run(buildPrepareScript())
		expect(stdout).toContain(`kimchi=${kimchiPath ?? "none"}\n`)
		expect(parsePrepareOutput(stdout).kimchiPath).toBe(kimchiPath)
	})

	it("is not swallowed by a child that reads stdin", () => {
		fakeTool("tmux", 'cat >/dev/null; echo "tmux 3.4"')
		const { stdout } = run(buildPrepareScript())
		expect(stdout).toContain("tmux=tmux 3.4\n")
		expect(stdout).toContain(`cwd=${home}\n`)
	})
})
