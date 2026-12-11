import { describe, expect, it, vi } from "vitest"
import type { Workspace } from "../../../sandbox/cloud/types.js"
import { listChats, listRunning } from "./catalog.js"
import { type ExecResult, type RemoteSsh, RemoteSshError } from "./remote-ssh.js"
import { listCommand } from "./tmux.js"

const WORKSPACE: Workspace = {
	id: "ws-1",
	name: "QA Fix 1",
	createdAt: new Date("2026-12-01T00:00:00Z"),
	lastActivityAt: new Date("2026-12-01T00:00:00Z"),
	status: "active",
}
const CREDS = { connectToken: "ctok", expiresAt: "2030-01-01T00:00:00Z", wsUrl: "wss://w", host: "ws-1.example" }

function fakeSsh(exec: () => Promise<ExecResult>): RemoteSsh & { exec: ReturnType<typeof vi.fn> } {
	return { exec: vi.fn(exec), converse: vi.fn(), interactiveArgv: vi.fn() }
}

function ok(stdout: string): () => Promise<ExecResult> {
	return async () => ({ stdout, stderr: "", code: 0 })
}

function run(ssh: RemoteSsh, probe = vi.fn(async () => CREDS), signal?: AbortSignal) {
	return {
		probe,
		result: listRunning(
			{ workspace: WORKSPACE, credentials: { token: "tok" }, endpoint: "http://api", ssh, signal },
			{ authenticateWorkspaceProbe: probe },
		),
	}
}

describe("listRunning", () => {
	it("lists tmux sessions through the non-waking probe", async () => {
		const ssh = fakeSsh(ok("tmux=tmux 3.4\nfix-login\t1700000000\t1700000060\t1\t/home/sandbox/repo\n"))
		const signal = new AbortController().signal
		const { probe, result } = run(ssh, undefined, signal)
		await expect(result).resolves.toEqual({
			keeper: "tmux",
			sessions: [
				{
					name: "fix-login",
					cwd: "/home/sandbox/repo",
					createdAt: new Date(1700000000 * 1000),
					lastActivityAt: new Date(1700000060 * 1000),
					attachedClients: 1,
				},
			],
		})
		expect(probe).toHaveBeenCalledWith("ws-1", { token: "tok" }, { endpoint: "http://api" })
		expect(ssh.exec).toHaveBeenCalledWith(
			{ workspaceId: "ws-1", workspaceName: "QA Fix 1", host: "ws-1.example", credentials: { token: "tok" } },
			listCommand(),
			{ timeoutMs: 8_000, signal },
		)
	})

	it("returns no sessions when tmux runs but has none", async () => {
		const { result } = run(fakeSsh(ok("tmux=tmux 3.4\n")))
		await expect(result).resolves.toEqual({ keeper: "tmux", sessions: [] })
	})

	it("reports plain when tmux is missing", async () => {
		const { result } = run(fakeSsh(ok("tmux=none\n")))
		await expect(result).resolves.toEqual({ keeper: "plain", sessions: [] })
	})

	it("reports plain when tmux is older than 3.2, and ignores its rows", async () => {
		const { result } = run(fakeSsh(ok("tmux=tmux 3.1\nold\t1\t2\t0\t/home\n")))
		await expect(result).resolves.toEqual({ keeper: "plain", sessions: [] })
	})

	it("throws when ssh fails with exit code 255", async () => {
		const ssh = fakeSsh(async () => ({ stdout: "", stderr: "kex_exchange_identification: closed\n", code: 255 }))
		await expect(run(ssh).result).rejects.toThrow(
			"Could not list sessions in QA Fix 1: kex_exchange_identification: closed",
		)
	})

	it("names the exit code when ssh fails without stderr", async () => {
		const ssh = fakeSsh(async () => ({ stdout: "", stderr: "", code: 255 }))
		await expect(run(ssh).result).rejects.toThrow("ssh exited with code 255")
	})

	it("throws when ssh times out", async () => {
		const ssh = fakeSsh(async () => {
			throw new RemoteSshError("timeout", "ssh timed out after 8000 ms")
		})
		await expect(run(ssh).result).rejects.toThrow("ssh timed out after 8000 ms")
	})

	it("throws without calling ssh when the probe fails", async () => {
		const ssh = fakeSsh(ok(""))
		const probe = vi.fn(async () => {
			throw new Error("401")
		})
		await expect(run(ssh, probe).result).rejects.toThrow("401")
		expect(ssh.exec).not.toHaveBeenCalled()
	})
})

describe("listChats", () => {
	const CHAT = { id: "01a263ff-b912-72d9-a558-a5bdb1047e9a", cwd: "/home/sandbox/repo", title: "Fix" }

	function runChats(ssh: RemoteSsh, probe = vi.fn(async () => CREDS), signal?: AbortSignal) {
		return {
			probe,
			result: listChats(
				{ workspace: { id: "ws-1", name: "QA Fix 1" }, credentials: { token: "tok" }, ssh, signal },
				{ authenticateWorkspaceProbe: probe },
			),
		}
	}

	it("lists saved chats and running sessions with one probe", async () => {
		const ssh = fakeSsh(ok("tmux=tmux 3.4\na\t1\t2\t0\t/a\nchat=a\t047e9a\n"))
		vi.mocked(ssh.converse).mockResolvedValue([CHAT])
		const { signal } = new AbortController()
		const { probe, result } = runChats(ssh, undefined, signal)
		await expect(result).resolves.toMatchObject({
			saved: [CHAT],
			running: { keeper: "tmux", sessions: [{ name: "a", chatRef: "047e9a" }] },
		})
		expect(probe).toHaveBeenCalledTimes(1)
		expect(ssh.exec.mock.calls[0]?.[2]).toMatchObject({ signal })
		expect(vi.mocked(ssh.converse).mock.calls[0]?.[2]).toMatchObject({ signal })
	})

	it("keeps the saved chats when the tmux call fails", async () => {
		const ssh = fakeSsh(async () => ({ stdout: "", stderr: "", code: 255 }))
		vi.mocked(ssh.converse).mockResolvedValue([CHAT])
		const listing = await runChats(ssh).result
		expect(listing.saved).toEqual([CHAT])
		expect(listing.running).toBeUndefined()
	})

	it("rejects when the saved chats cannot be listed", async () => {
		const ssh = fakeSsh(ok("tmux=tmux 3.4\n"))
		vi.mocked(ssh.converse).mockRejectedValue(new Error("kimchi did not answer"))
		await expect(runChats(ssh).result).rejects.toThrow("kimchi did not answer")
	})

	it("calls no ssh when the probe fails", async () => {
		const ssh = fakeSsh(ok(""))
		const probe = vi.fn(async () => {
			throw new Error("401")
		})
		await expect(runChats(ssh, probe).result).rejects.toThrow("401")
		expect(ssh.exec).not.toHaveBeenCalled()
		expect(ssh.converse).not.toHaveBeenCalled()
	})
})
