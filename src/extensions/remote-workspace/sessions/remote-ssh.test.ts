import type { ChildProcess, spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createRemoteSsh, RemoteSshError, type RemoteTarget } from "./remote-ssh.js"

const TARGET: RemoteTarget = {
	workspaceId: "ws-1",
	workspaceName: "QA Fix 1",
	host: "ws-1.example",
	credentials: { token: "test-key", organizationId: "org-1" },
}

const PROXY = "kimchi --ssh-proxy %h"

interface FakeChild {
	code?: number | null
	stdout?: string
	stderr?: string
	error?: Error
	/** Never emit close, so the caller's timeout or abort decides. */
	hang?: boolean
}

interface SpawnCall {
	binary: string
	args: string[]
	opts: { env: NodeJS.ProcessEnv; stdio: string[] }
	child: ChildProcess
	stdinWrites: string[]
	stdinEnded: boolean
	knownHostsExisted: boolean
}

function fakeSpawn(result: FakeChild = {}): { spawner: typeof spawn; calls: SpawnCall[] } {
	const calls: SpawnCall[] = []
	const spawner = vi.fn((binary: string, args: string[], opts: SpawnCall["opts"]) => {
		const child = new EventEmitter() as ChildProcess
		child.stdout = new EventEmitter() as ChildProcess["stdout"]
		child.stderr = new EventEmitter() as ChildProcess["stderr"]
		const call: SpawnCall = {
			binary,
			args,
			opts,
			child,
			stdinWrites: [],
			stdinEnded: false,
			knownHostsExisted: false,
		}
		if (opts.stdio[0] === "pipe") {
			const stdin = new EventEmitter() as NonNullable<ChildProcess["stdin"]>
			stdin.end = ((chunk?: string) => {
				if (chunk !== undefined) call.stdinWrites.push(chunk)
				call.stdinEnded = true
				return stdin
			}) as typeof stdin.end
			child.stdin = stdin
		}
		child.kill = vi.fn(() => true)
		call.knownHostsExisted = existsSync(knownHostsPath(call))
		calls.push(call)
		process.nextTick(() => {
			if (result.error) {
				child.emit("error", result.error)
				return
			}
			if (result.hang) return
			if (result.stdout !== undefined) child.stdout?.emit("data", Buffer.from(result.stdout, "utf-8"))
			if (result.stderr !== undefined) child.stderr?.emit("data", Buffer.from(result.stderr, "utf-8"))
			child.emit("close", result.code === undefined ? 0 : result.code)
		})
		return child
	}) as unknown as typeof spawn
	return { spawner, calls }
}

function knownHostsPath(call: SpawnCall): string {
	const opt = call.args.find((arg) => arg.startsWith("UserKnownHostsFile="))
	return opt?.slice("UserKnownHostsFile=".length) ?? ""
}

afterEach(() => {
	vi.useRealTimers()
})

describe("RemoteSsh.exec", () => {
	it("runs ssh through the proxy with the sandbox user and the command last", async () => {
		const { spawner, calls } = fakeSpawn({ stdout: "ok\n" })
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		await ssh.exec(TARGET, "echo hi", { timeoutMs: 5_000 })
		const [call] = calls
		expect(call?.binary).toBe("ssh")
		expect(call?.args).toContain(`ProxyCommand=${PROXY}`)
		expect(call?.args).toContain("BatchMode=yes")
		expect(call?.args.at(-2)).toBe("sandbox@ws-1.example")
		expect(call?.args.at(-1)).toBe("echo hi")
	})

	it("hides ssh warnings, so the first stderr line is the real error", async () => {
		const { spawner, calls } = fakeSpawn()
		await createRemoteSsh({ spawn: spawner, proxyCommand: PROXY }).exec(TARGET, "true", { timeoutMs: 5_000 })
		const args = calls[0]?.args ?? []
		expect(args[args.indexOf("LogLevel=ERROR") - 1]).toBe("-o")
		expect(args.indexOf("LogLevel=ERROR")).toBeLessThan(args.indexOf("sandbox@ws-1.example"))
	})

	it("leaves TERM alone", async () => {
		vi.stubEnv("TERM", "xterm-ghostty")
		try {
			const { spawner, calls } = fakeSpawn()
			await createRemoteSsh({ spawn: spawner, proxyCommand: PROXY }).exec(TARGET, "true", { timeoutMs: 5_000 })
			expect(calls[0]?.opts.env.TERM).toBe("xterm-ghostty")
		} finally {
			vi.unstubAllEnvs()
		}
	})

	it("passes the target credentials in the env and not on the command line", async () => {
		const { spawner, calls } = fakeSpawn()
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		await ssh.exec(TARGET, "true", { timeoutMs: 5_000 })
		const env = calls[0]?.opts.env
		expect(env?.KIMCHI_API_KEY).toBe("test-key")
		expect(env?.KIMCHI_ORGANIZATION_ID).toBe("org-1")
		expect(calls[0]?.args.join(" ")).not.toContain("test-key")
	})

	it("drops an inherited organization when the target has none", async () => {
		vi.stubEnv("KIMCHI_ORGANIZATION_ID", "inherited-org")
		try {
			const { spawner, calls } = fakeSpawn()
			const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
			await ssh.exec({ ...TARGET, credentials: { token: "k" } }, "true", { timeoutMs: 5_000 })
			expect(calls[0]?.opts.env.KIMCHI_ORGANIZATION_ID).toBeUndefined()
		} finally {
			vi.unstubAllEnvs()
		}
	})

	it("uses a temp known_hosts that exists during the call and is removed after", async () => {
		const { spawner, calls } = fakeSpawn()
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		await ssh.exec(TARGET, "true", { timeoutMs: 5_000 })
		const call = calls[0] as SpawnCall
		const path = knownHostsPath(call)
		expect(path).not.toBe("")
		expect(call.knownHostsExisted).toBe(true)
		expect(existsSync(path)).toBe(false)
	})

	it("ignores stdin when none is given", async () => {
		const { spawner, calls } = fakeSpawn()
		await createRemoteSsh({ spawn: spawner, proxyCommand: PROXY }).exec(TARGET, "true", { timeoutMs: 5_000 })
		expect(calls[0]?.opts.stdio).toEqual(["ignore", "pipe", "pipe"])
	})

	it("writes stdin and closes it", async () => {
		const { spawner, calls } = fakeSpawn()
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		await ssh.exec(TARGET, "bash -s", { timeoutMs: 5_000, stdin: "echo hi\n" })
		expect(calls[0]?.opts.stdio).toEqual(["pipe", "pipe", "pipe"])
		expect(calls[0]?.stdinWrites).toEqual(["echo hi\n"])
		expect(calls[0]?.stdinEnded).toBe(true)
	})

	it("writes an empty stdin too", async () => {
		const { spawner, calls } = fakeSpawn()
		await createRemoteSsh({ spawn: spawner, proxyCommand: PROXY }).exec(TARGET, "cat", { timeoutMs: 5_000, stdin: "" })
		expect(calls[0]?.stdinEnded).toBe(true)
	})

	it("survives a stdin error after ssh has gone", async () => {
		const { spawner, calls } = fakeSpawn({ code: 255 })
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		const pending = ssh.exec(TARGET, "bash -s", { timeoutMs: 5_000, stdin: "x" })
		calls[0]?.child.stdin?.emit("error", new Error("EPIPE"))
		await expect(pending).resolves.toMatchObject({ code: 255 })
	})

	it.each([0, 1, 255])("resolves with exit code %i", async (code) => {
		const { spawner } = fakeSpawn({ code, stdout: "out", stderr: "err" })
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		await expect(ssh.exec(TARGET, "x", { timeoutMs: 5_000 })).resolves.toEqual({
			stdout: "out",
			stderr: "err",
			code,
		})
	})

	it("reports -1 when ssh ends by a signal", async () => {
		const { spawner } = fakeSpawn({ code: null })
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		await expect(ssh.exec(TARGET, "x", { timeoutMs: 5_000 })).resolves.toMatchObject({ code: -1 })
	})

	it("kills ssh and rejects with timeout", async () => {
		vi.useFakeTimers()
		const { spawner, calls } = fakeSpawn({ hang: true })
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		const pending = ssh.exec(TARGET, "sleep 99", { timeoutMs: 1_000 })
		const assertion = expect(pending).rejects.toMatchObject({ kind: "timeout" })
		await vi.waitFor(() => expect(calls).toHaveLength(1))
		await vi.advanceTimersByTimeAsync(1_000)
		await assertion
		expect(calls[0]?.child.kill).toHaveBeenCalled()
	})

	it("kills ssh and rejects with aborted when the signal fires", async () => {
		const { spawner, calls } = fakeSpawn({ hang: true })
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		const controller = new AbortController()
		const pending = ssh.exec(TARGET, "sleep 99", { timeoutMs: 60_000, signal: controller.signal })
		await vi.waitFor(() => expect(calls).toHaveLength(1))
		controller.abort()
		const err = await pending.catch((e: unknown) => e)
		expect(err).toBeInstanceOf(RemoteSshError)
		expect((err as RemoteSshError).kind).toBe("aborted")
		expect(calls[0]?.child.kill).toHaveBeenCalled()
	})

	it("rejects with aborted without spawning when the signal already fired", async () => {
		const { spawner, calls } = fakeSpawn()
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		const controller = new AbortController()
		controller.abort()
		await expect(ssh.exec(TARGET, "x", { timeoutMs: 5_000, signal: controller.signal })).rejects.toMatchObject({
			kind: "aborted",
		})
		expect(calls).toHaveLength(0)
	})

	it("ignores a close that arrives after a timeout", async () => {
		vi.useFakeTimers()
		const { spawner, calls } = fakeSpawn({ hang: true })
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		const pending = ssh.exec(TARGET, "x", { timeoutMs: 10 })
		const assertion = expect(pending).rejects.toMatchObject({ kind: "timeout" })
		await vi.waitFor(() => expect(calls).toHaveLength(1))
		await vi.advanceTimersByTimeAsync(10)
		calls[0]?.child.emit("close", 0)
		await assertion
	})

	it("rejects with spawn when ssh cannot start", async () => {
		const { spawner } = fakeSpawn({ error: Object.assign(new Error("spawn ssh ENOENT"), { code: "ENOENT" }) })
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		const err = await ssh.exec(TARGET, "x", { timeoutMs: 5_000 }).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(RemoteSshError)
		expect(err).toMatchObject({ kind: "spawn", message: "Could not start ssh: spawn ssh ENOENT" })
	})

	it("rejects with spawn when the spawner throws", async () => {
		const spawner = vi.fn(() => {
			throw new Error("boom")
		}) as unknown as typeof spawn
		const ssh = createRemoteSsh({ spawn: spawner, proxyCommand: PROXY })
		await expect(ssh.exec(TARGET, "x", { timeoutMs: 5_000 })).rejects.toMatchObject({
			kind: "spawn",
			message: "Could not start ssh: boom",
		})
	})

	it("builds the default proxy command when none is given", async () => {
		const { spawner, calls } = fakeSpawn()
		await createRemoteSsh({ spawn: spawner }).exec(TARGET, "x", { timeoutMs: 5_000 })
		expect(calls[0]?.args.find((a) => a.startsWith("ProxyCommand="))).toContain("--ssh-proxy")
	})
})

describe("RemoteSsh.interactiveArgv", () => {
	const ssh = createRemoteSsh({ proxyCommand: PROXY })

	it("builds a terminal ssh argv with keepalive and the command after --", () => {
		const { cmd, args } = ssh.interactiveArgv(TARGET, "exec tmux attach")
		expect(cmd).toBe("ssh")
		expect(args).toEqual([
			"-o",
			`ProxyCommand=${PROXY}`,
			"-o",
			"StrictHostKeyChecking=no",
			"-o",
			"UserKnownHostsFile=/dev/null",
			"-o",
			"LogLevel=ERROR",
			"-o",
			"ServerAliveInterval=15",
			"-o",
			"ServerAliveCountMax=3",
			"-t",
			"sandbox@ws-1.example",
			"--",
			"exec tmux attach",
		])
	})

	it.each([
		"xterm-ghostty",
		"xterm-kitty",
		"",
		undefined,
	])("sends a TERM every workspace knows when the local one is %j", (term) => {
		vi.stubEnv("TERM", term)
		try {
			expect(ssh.interactiveArgv(TARGET, "x").env.TERM).toBe("xterm-256color")
		} finally {
			vi.unstubAllEnvs()
		}
	})

	it("never sets BatchMode", () => {
		expect(ssh.interactiveArgv(TARGET, "x").args.join(" ")).not.toContain("BatchMode")
	})

	it("passes the credentials in the env", () => {
		const { env, args } = ssh.interactiveArgv(TARGET, "x")
		expect(env.KIMCHI_API_KEY).toBe("test-key")
		expect(env.KIMCHI_ORGANIZATION_ID).toBe("org-1")
		expect(env.PATH).toBe(process.env.PATH)
		expect(args.join(" ")).not.toContain("test-key")
	})
})
