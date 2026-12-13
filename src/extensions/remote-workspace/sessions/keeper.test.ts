import { describe, expect, it, vi } from "vitest"
import { KeeperError, PlainKeeper, selectKeeper, TmuxKeeper } from "./keeper.js"
import type { ExecResult, RemoteSsh, RemoteTarget } from "./remote-ssh.js"
import {
	attachCommand,
	createCommand,
	existsCommand,
	listCommand,
	plainAttachCommand,
	type StartSpec,
	stopCommand,
} from "./tmux.js"

const TARGET: RemoteTarget = {
	workspaceId: "ws-1",
	workspaceName: "QA Fix 1",
	host: "ws-1.example",
	credentials: { token: "test-key" },
}

const SPEC: StartSpec = { name: "fix-login", cwd: "/home/sandbox/repo", resume: false, workspaceName: "QA Fix 1" }
const FEATURES = { rgb: true, extkeys: true, clipboard: false }

function fakeSsh(result: Partial<ExecResult> = {}): RemoteSsh & { exec: ReturnType<typeof vi.fn> } {
	return {
		exec: vi.fn(async () => ({ stdout: "", stderr: "", code: 0, ...result })),
		converse: vi.fn(),
		interactiveArgv: vi.fn(),
	}
}

describe("selectKeeper", () => {
	const ssh = fakeSsh()

	it.each([
		[undefined, "plain"],
		[{ major: 3, minor: 1, raw: "tmux 3.1" }, "plain"],
		[{ major: 3, minor: 2, raw: "tmux 3.2" }, "tmux"],
		[{ major: 3, minor: 5, raw: "tmux 3.5a" }, "tmux"],
	])("%j -> %s", (version, kind) => {
		const keeper = selectKeeper(version, ssh)
		expect(keeper.kind).toBe(kind)
		expect(keeper).toBeInstanceOf(kind === "tmux" ? TmuxKeeper : PlainKeeper)
	})
})

describe("TmuxKeeper", () => {
	it("create sends the create command with a 20 s timeout and the signal", async () => {
		const ssh = fakeSsh()
		const signal = new AbortController().signal
		await new TmuxKeeper(ssh).create(TARGET, SPEC, signal)
		expect(ssh.exec).toHaveBeenCalledWith(TARGET, createCommand(SPEC), { timeoutMs: 20_000, signal })
	})

	it("create throws KeeperError with stderr on failure", async () => {
		const ssh = fakeSsh({ code: 1, stderr: "duplicate session: fix-login\n" })
		const err = await new TmuxKeeper(ssh).create(TARGET, SPEC).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(KeeperError)
		expect(err).toMatchObject({
			message: "Could not start session fix-login: duplicate session: fix-login",
			stderr: "duplicate session: fix-login\n",
			code: 1,
		})
	})

	it("create failure without stderr names the exit code", async () => {
		const ssh = fakeSsh({ code: 255 })
		await expect(new TmuxKeeper(ssh).create(TARGET, SPEC)).rejects.toThrow(
			"Could not start session fix-login (exit code 255)",
		)
	})

	it("create refuses an invalid name before any ssh call", async () => {
		const ssh = fakeSsh()
		await expect(new TmuxKeeper(ssh).create(TARGET, { ...SPEC, name: "Bad" })).rejects.toThrow("Invalid session name")
		expect(ssh.exec).not.toHaveBeenCalled()
	})

	it("attachCommand is the tmux attach command", () => {
		expect(new TmuxKeeper(fakeSsh()).attachCommand(SPEC, FEATURES)).toBe(attachCommand(SPEC, FEATURES))
	})

	it("attachCommand passes the notice to the tmux attach command", () => {
		expect(new TmuxKeeper(fakeSsh()).attachCommand(SPEC, FEATURES, "Note.")).toBe(
			attachCommand(SPEC, FEATURES, "Note."),
		)
	})

	it("list sends the list command with an 8 s timeout and parses sessions", async () => {
		const ssh = fakeSsh({ stdout: "tmux=tmux 3.4\nfix-login\t10\t20\t1\t/home/sandbox/repo\n" })
		const sessions = await new TmuxKeeper(ssh).list(TARGET)
		expect(ssh.exec).toHaveBeenCalledWith(TARGET, listCommand(), { timeoutMs: 8_000, signal: undefined })
		expect(sessions).toEqual([
			{
				name: "fix-login",
				cwd: "/home/sandbox/repo",
				createdAt: new Date(10_000),
				lastActivityAt: new Date(20_000),
				attachedClients: 1,
			},
		])
	})

	it("list returns no sessions when tmux is missing", async () => {
		const ssh = fakeSsh({ stdout: "tmux=none\n" })
		expect(await new TmuxKeeper(ssh).list(TARGET)).toEqual([])
	})

	it("list throws KeeperError when ssh fails", async () => {
		const ssh = fakeSsh({ code: 255, stderr: "Connection closed\n" })
		await expect(new TmuxKeeper(ssh).list(TARGET)).rejects.toMatchObject({
			name: "KeeperError",
			message: "Could not list sessions: Connection closed",
			code: 255,
		})
	})

	it.each([
		[0, true],
		[1, false],
		[255, undefined],
		[-1, undefined],
	])("exists maps exit code %i to %s", async (code, expected) => {
		const ssh = fakeSsh({ code })
		expect(await new TmuxKeeper(ssh).exists(TARGET, "fix-login")).toBe(expected)
		expect(ssh.exec).toHaveBeenCalledWith(TARGET, existsCommand("fix-login"), {
			timeoutMs: 8_000,
			signal: undefined,
		})
	})

	it("stop sends the stop command", async () => {
		const ssh = fakeSsh()
		await new TmuxKeeper(ssh).stop(TARGET, "fix-login")
		expect(ssh.exec).toHaveBeenCalledWith(TARGET, stopCommand("fix-login"), { timeoutMs: 8_000, signal: undefined })
	})

	it("stop resolves when the session is already gone", async () => {
		const ssh = fakeSsh({ code: 1, stderr: "can't find session: fix-login\n" })
		await expect(new TmuxKeeper(ssh).stop(TARGET, "fix-login")).resolves.toBeUndefined()
	})

	it("stop resolves when no tmux server runs", async () => {
		const ssh = fakeSsh({ code: 1, stderr: "no server running on /tmp/tmux-1000/kimchi\n" })
		await expect(new TmuxKeeper(ssh).stop(TARGET, "fix-login")).resolves.toBeUndefined()
	})

	it("stop throws KeeperError on other failures", async () => {
		const ssh = fakeSsh({ code: 255, stderr: "ssh: connect failed\n" })
		await expect(new TmuxKeeper(ssh).stop(TARGET, "fix-login")).rejects.toMatchObject({
			name: "KeeperError",
			message: "Could not stop session fix-login: ssh: connect failed",
			stderr: "ssh: connect failed\n",
			code: 255,
		})
	})

	it("passes rejections from ssh through", async () => {
		const ssh = fakeSsh()
		ssh.exec.mockRejectedValueOnce(new Error("timeout"))
		await expect(new TmuxKeeper(ssh).exists(TARGET, "fix-login")).rejects.toThrow("timeout")
	})
})

describe("PlainKeeper", () => {
	const keeper = new PlainKeeper()

	it("create does nothing", async () => {
		await expect(keeper.create()).resolves.toBeUndefined()
	})

	it("list is empty", async () => {
		expect(await keeper.list()).toEqual([])
	})

	it("exists is unknown", async () => {
		expect(await keeper.exists()).toBeUndefined()
	})

	it("stop throws", async () => {
		await expect(keeper.stop()).rejects.toThrow("Plain ssh sessions cannot be stopped from here")
	})

	it("attachCommand starts kimchi in the folder and ignores features", () => {
		expect(keeper.attachCommand(SPEC, FEATURES)).toBe(plainAttachCommand(SPEC))
		expect(keeper.attachCommand({ ...SPEC, resume: true }, FEATURES)).toBe(
			"cd '/home/sandbox/repo' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi --resume'",
		)
	})

	it("attachCommand passes the notice to the plain command", () => {
		expect(keeper.attachCommand(SPEC, FEATURES, "Note.")).toBe(plainAttachCommand(SPEC, "Note."))
	})
})
