import { describe, expect, it, vi } from "vitest"
import type { authenticateWorkspaceProbe } from "../../../sandbox/cloud/auth.js"
import type { Workspace, WorkspaceCredentials } from "../../../sandbox/cloud/types.js"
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

function fakeSsh(exec: RemoteSsh["exec"]): RemoteSsh & { exec: ReturnType<typeof vi.fn> } {
	return { exec: vi.fn(exec), converse: vi.fn(), interactiveArgv: vi.fn() }
}

function ok(stdout: string): () => Promise<ExecResult> {
	return async () => ({ stdout, stderr: "", code: 0 })
}

function run(
	ssh: RemoteSsh,
	probe: typeof authenticateWorkspaceProbe = vi.fn(async () => CREDS),
	signal?: AbortSignal,
) {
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
					lastActivityAt: new Date(1700000060 * 1000),
					attachedClients: 1,
				},
			],
		})
		const probeSignal = vi.mocked(probe).mock.calls[0]?.[2]?.signal
		expect(probe).toHaveBeenCalledWith("ws-1", { token: "tok" }, { endpoint: "http://api", signal: probeSignal })
		expect(probeSignal).toBeInstanceOf(AbortSignal)
		expect(probeSignal).not.toBe(signal)
		expect(ssh.exec).toHaveBeenCalledWith(
			{ workspaceName: "QA Fix 1", host: "ws-1.example", credentials: { token: "tok" } },
			listCommand(),
			{ timeoutMs: 8_000, signal: probeSignal },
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

	it("uses one 8-second budget for authentication and ssh", async () => {
		vi.useFakeTimers()
		const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			const controller = new AbortController()
			setTimeout(() => controller.abort(new DOMException("Probe timed out", "TimeoutError")), ms)
			return controller.signal
		})
		try {
			let finishAuthentication: () => void = () => {}
			const probe: typeof authenticateWorkspaceProbe = vi.fn(async (_id, _credentials, options) => {
				return new Promise<WorkspaceCredentials>((resolve, reject) => {
					finishAuthentication = () => resolve(CREDS)
					options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true })
				})
			})
			let sshSignal: AbortSignal | undefined
			let rejectSsh: (reason: unknown) => void = () => {}
			const ssh = fakeSsh((_target, _command, options) => {
				const signal = options.signal
				sshSignal = signal
				return new Promise<ExecResult>((_resolve, reject) => {
					rejectSsh = reject
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
				})
			})
			const outcome = run(ssh, probe).result.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			)
			let settled = false
			void outcome.then(() => {
				settled = true
			})

			await vi.advanceTimersByTimeAsync(4_000)
			finishAuthentication()
			await vi.advanceTimersByTimeAsync(0)
			expect(ssh.exec).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(3_999)
			expect(settled).toBe(false)
			await vi.advanceTimersByTimeAsync(1)
			if (!sshSignal?.aborted) rejectSsh(new Error("test cleanup"))

			const result = await outcome
			expect(timeout).toHaveBeenCalledWith(8_000)
			expect(sshSignal?.aborted).toBe(true)
			expect(result).toHaveProperty("error")
			expect((result as { error: DOMException }).error.name).toBe("TimeoutError")
		} finally {
			timeout.mockRestore()
			vi.useRealTimers()
		}
	})

	it("returns sessions when authentication and ssh finish within the shared budget", async () => {
		vi.useFakeTimers()
		const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			const controller = new AbortController()
			setTimeout(() => controller.abort(new DOMException("Probe timed out", "TimeoutError")), ms)
			return controller.signal
		})
		try {
			const probe: typeof authenticateWorkspaceProbe = vi.fn(
				async () => new Promise<WorkspaceCredentials>((resolve) => setTimeout(() => resolve(CREDS), 4_000)),
			)
			const ssh = fakeSsh(
				async () =>
					new Promise((resolve) =>
						setTimeout(() => resolve({ stdout: "tmux=tmux 3.4\n", stderr: "", code: 0 }), 3_000),
					),
			)
			const result = run(ssh, probe).result

			await vi.advanceTimersByTimeAsync(7_000)

			await expect(result).resolves.toEqual({ keeper: "tmux", sessions: [] })
			expect(timeout).toHaveBeenCalledWith(8_000)
		} finally {
			timeout.mockRestore()
			vi.useRealTimers()
		}
	})

	it("cancels authentication on panel closure without starting ssh", async () => {
		const controller = new AbortController()
		let probeSignal: AbortSignal | undefined
		let finishAuthentication: () => void = () => {}
		const probe: typeof authenticateWorkspaceProbe = vi.fn(async (_id, _credentials, options) => {
			const signal = options?.signal
			probeSignal = signal
			return new Promise<WorkspaceCredentials>((resolve, reject) => {
				finishAuthentication = () => resolve(CREDS)
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
			})
		})
		const ssh = fakeSsh(ok(""))
		const outcome = run(ssh, probe, controller.signal).result.catch((error: unknown) => error)
		await Promise.resolve()

		controller.abort()
		const authenticationAborted = probeSignal?.aborted ?? false
		if (!authenticationAborted) finishAuthentication()
		await outcome

		expect(authenticationAborted).toBe(true)
		expect(ssh.exec).not.toHaveBeenCalled()
	})

	it("forwards a pre-aborted panel signal without starting ssh", async () => {
		const controller = new AbortController()
		controller.abort()
		const probe: typeof authenticateWorkspaceProbe = vi.fn(async (_id, _credentials, options) => {
			options?.signal?.throwIfAborted()
			return CREDS
		})
		const ssh = fakeSsh(ok(""))

		await run(ssh, probe, controller.signal).result.catch(() => {})

		expect(probe).toHaveBeenCalledTimes(1)
		expect(vi.mocked(probe).mock.calls[0]?.[2]?.signal?.aborted).toBe(true)
		expect(ssh.exec).not.toHaveBeenCalled()
	})
})

describe("listChats", () => {
	const CHAT = { id: "01a263ff-b912-72d9-a558-a5bdb1047e9a", cwd: "/home/sandbox/repo", title: "Fix" }

	function runChats(
		ssh: RemoteSsh,
		probe: typeof authenticateWorkspaceProbe = vi.fn(async () => CREDS),
		signal?: AbortSignal,
	) {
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
		expect(probe).toHaveBeenCalledWith("ws-1", { token: "tok" }, { endpoint: undefined, signal })
		expect(ssh.exec.mock.calls[0]?.[2]).toMatchObject({ signal })
		expect(vi.mocked(ssh.converse).mock.calls[0]?.[2]).toMatchObject({ signal })
	})

	it("rejects when the tmux call fails: without it, a running chat would also show as saved", async () => {
		const ssh = fakeSsh(async () => ({ stdout: "", stderr: "connection lost\n", code: 255 }))
		vi.mocked(ssh.converse).mockResolvedValue([CHAT])
		await expect(runChats(ssh).result).rejects.toThrow("connection lost")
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

	it("cancels authentication on panel closure without starting exec or converse", async () => {
		const controller = new AbortController()
		let probeSignal: AbortSignal | undefined
		let finishAuthentication: () => void = () => {}
		const probe: typeof authenticateWorkspaceProbe = vi.fn(async (_id, _credentials, options) => {
			const signal = options?.signal
			probeSignal = signal
			return new Promise<WorkspaceCredentials>((resolve, reject) => {
				finishAuthentication = () => resolve(CREDS)
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
			})
		})
		const ssh = fakeSsh(ok(""))
		const outcome = runChats(ssh, probe, controller.signal).result.catch((error: unknown) => error)
		await Promise.resolve()

		controller.abort()
		const authenticationAborted = probeSignal?.aborted ?? false
		if (!authenticationAborted) finishAuthentication()
		await outcome

		expect(authenticationAborted).toBe(true)
		expect(ssh.exec).not.toHaveBeenCalled()
		expect(ssh.converse).not.toHaveBeenCalled()
	})

	it("does not add an 8-second whole-operation deadline", async () => {
		vi.useFakeTimers()
		const timeout = vi.spyOn(AbortSignal, "timeout")
		try {
			const probe: typeof authenticateWorkspaceProbe = vi.fn(
				async () => new Promise<WorkspaceCredentials>((resolve) => setTimeout(() => resolve(CREDS), 9_000)),
			)
			const ssh = fakeSsh(ok("tmux=tmux 3.4\n"))
			vi.mocked(ssh.converse).mockResolvedValue([])
			const result = runChats(ssh, probe).result

			await vi.advanceTimersByTimeAsync(9_000)

			await expect(result).resolves.toEqual({ saved: [], running: { keeper: "tmux", sessions: [] } })
			expect(timeout).not.toHaveBeenCalled()
		} finally {
			timeout.mockRestore()
			vi.useRealTimers()
		}
	})
})
