import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type BashOperations, createLocalBashOperations } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	COMMAND_PROCESS_LIFECYCLE_LIMITATION,
	COMMAND_PROCESS_LIFECYCLE_TESTING,
	type CommandCleanupObservation,
	type CommandProcessEntry,
	type CommandProcessLifecycleOptions,
	type CommandProcessSnapshot,
	createCommandProcessLifecycleOperations,
} from "./command-process-lifecycle.js"

const temporaryDirectories: string[] = []
const cleanupPids = new Set<number>()
const { ownedEntries, sameIdentity } = COMMAND_PROCESS_LIFECYCLE_TESTING
const setsidAvailable = (() => {
	try {
		execFileSync("setsid", ["--version"], { stdio: "ignore" })
		return true
	} catch {
		return false
	}
})()

function temporaryDirectory(prefix: string): string {
	const path = mkdtempSync(join(tmpdir(), prefix))
	temporaryDirectories.push(path)
	return path
}

function aliveFromStat(stat: string, platform: NodeJS.Platform): boolean {
	const trimmed = stat.trim()
	if (!trimmed) return false
	const state = platform === "linux" ? trimmed.slice(trimmed.lastIndexOf(")") + 2).trim()[0] : trimmed[0]
	return state !== undefined && state !== "Z"
}

function alive(pid: number): boolean {
	try {
		const stat =
			process.platform === "linux"
				? readFileSync(`/proc/${pid}/stat`, "utf8")
				: execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
		return aliveFromStat(stat, process.platform)
	} catch {
		return false
	}
}

function terminateIfAlive(pid: number | undefined): void {
	if (pid === undefined || !alive(pid)) return
	try {
		process.kill(pid, "SIGKILL")
	} catch {
		// The process may have exited between the identity check and signal.
	}
}

function track(pid: number | undefined): number {
	if (pid === undefined) throw new Error("Fixture process did not return a PID")
	cleanupPids.add(pid)
	return pid
}

function pids(path: string): Record<string, number> {
	const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, number>
	for (const pid of Object.values(value)) track(pid)
	return value
}

function pid(path: string): number {
	return track(Number(readFileSync(path, "utf8").trim()))
}

async function waitForFile(path: string): Promise<void> {
	await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 10_000, interval: 10 })
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`
}

function entry(pid: number, ppid: number, startTime: string, state = "S", pgid = pid): CommandProcessEntry {
	return { pid, ppid, pgid, startTime, state }
}

function snapshot(entries: CommandProcessEntry[], markedIds: number[] = []): CommandProcessSnapshot {
	return { entries, markedIds: new Set(markedIds), complete: true }
}

afterEach(() => {
	for (const pid of cleanupPids) terminateIfAlive(pid)
	cleanupPids.clear()
	for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
	vi.restoreAllMocks()
})

describe("command process identity", () => {
	it("finds nested live descendants but not unrelated processes", () => {
		const known = new Map<number, CommandProcessEntry>()
		const owned = ownedEntries(
			snapshot([
				entry(100, 1, "root"),
				entry(101, 100, "child"),
				entry(102, 101, "grandchild"),
				entry(200, 1, "other"),
			]),
			100,
			known,
		)
		expect([...owned.keys()].sort((a, b) => a - b)).toEqual([100, 101, 102])
	})

	it("finds detached reparented descendants by inherited ownership marker", () => {
		const owned = ownedEntries(snapshot([entry(200, 1, "detached")], [200]), undefined, new Map())
		expect([...owned.keys()]).toEqual([200])
	})

	it("finds root-group members after the root exited, even without visible environments", () => {
		const owned = ownedEntries(
			snapshot([entry(100, 1, "root", "Z", 100), entry(300, 1, "sleep", "S", 100), entry(400, 1, "other")]),
			100,
			new Map(),
			true,
		)
		expect([...owned.keys()]).toEqual([300])
	})

	it("does not retain a recycled PID with a different start identity", () => {
		const known = new Map<number, CommandProcessEntry>()
		expect(ownedEntries(snapshot([entry(100, 1, "old-root"), entry(101, 100, "old-child")]), 100, known).size).toBe(2)
		const recycled = ownedEntries(snapshot([entry(100, 1, "new-root"), entry(101, 100, "new-child")]), 100, known)
		expect(recycled.size).toBe(0)
		expect(known.get(100)?.startTime).toBe("old-root")
		expect(known.get(101)?.startTime).toBe("old-child")
	})

	it("does not adopt group members when a known root PID has a new identity", () => {
		const known = new Map<number, CommandProcessEntry>()
		const rootA = entry(100, 1, new Date(2_000).toISOString(), "S", 100)
		expect(ownedEntries(snapshot([rootA]), 100, known, true, 1_000).size).toBe(1)

		const rootB = entry(100, 1, new Date(3_000).toISOString(), "S", 100)
		const childB = entry(300, 1, new Date(4_000).toISOString(), "S", 100)
		const owned = ownedEntries(snapshot([rootB, childB]), 100, known, true, 1_000)

		expect(owned.size).toBe(0)
		expect(known.get(100)?.startTime).toBe(rootA.startTime)
		expect(known.has(300)).toBe(false)
	})

	it("rejects a Linux PID recycled within one lstart second when its tick generation changes", () => {
		const original = entry(4242, 1, "Mon Nov 30 16:00:00 2026")
		original.startTicks = "100000"
		const recycled = entry(4242, 1, original.startTime)
		recycled.startTicks = "100001"
		expect(sameIdentity(original, recycled)).toBe(false)
		const known = new Map<number, CommandProcessEntry>([[4242, original]])
		expect(ownedEntries(snapshot([recycled]), 4242, known, true).size).toBe(0)
	})

	it("rejects Darwin elapsed-time evidence inconsistent with the observation interval", () => {
		const original = { ...entry(4242, 1, "start"), elapsedSeconds: 20, observedAtMs: 100_000 }
		const replacement = { ...entry(4242, 1, "start"), elapsedSeconds: 0, observedAtMs: 101_000 }
		expect(sameIdentity(original, replacement)).toBe(false)
	})

	it("treats exited and zombie processes as no longer live", () => {
		const known = new Map<number, CommandProcessEntry>([[100, entry(100, 1, "old-root")]])
		expect(ownedEntries(snapshot([]), 100, known).size).toBe(0)
		expect(ownedEntries(snapshot([entry(100, 1, "old-root", "Z")]), 100, known).size).toBe(0)
	})

	it("parses Darwin zombie and ordinary states without Linux procfs slicing", () => {
		expect(aliveFromStat("Z", "darwin")).toBe(false)
		expect(aliveFromStat("Z+[0052:bf75]", "darwin")).toBe(false)
		expect(aliveFromStat("Ss", "darwin")).toBe(true)
		expect(aliveFromStat("", "darwin")).toBe(false)
		expect(aliveFromStat("(node) Z 1 2 3", "linux")).toBe(false)
	})
})

describe("command process lifecycle failures", () => {
	it("reports unsupported platforms without changing or failing the command", async () => {
		const exec = vi.fn(async () => ({ exitCode: 0 }))
		let observation: CommandCleanupObservation | undefined
		const operations = createCommandProcessLifecycleOperations(
			{ exec },
			{ platform: "win32", onCleanup: (value) => (observation = value) },
		)
		await expect(operations.exec("fixture-command", "/tmp", { onData: () => {} })).resolves.toEqual({ exitCode: 0 })
		expect(exec).toHaveBeenCalledWith("fixture-command", "/tmp", { onData: expect.any(Function) })
		expect(observation).toEqual({ status: "uncertain", reason: "unsupported" })
	})

	it("leaves an undefined command environment for the backend shell fallback", async () => {
		const exec = vi.fn<BashOperations["exec"]>(async () => ({ exitCode: 0 }))
		const operations = createCommandProcessLifecycleOperations(
			{ exec },
			{ platform: "darwin", snapshot: async () => snapshot([]), settleMs: 0 },
		)

		await operations.exec("true", "/tmp", { onData: () => {} })

		const [command, , execOptions] = exec.mock.calls[0] ?? []
		expect(command).toContain("export KIMCHI_COMMAND_OWNER=")
		expect(execOptions?.env).toBeUndefined()
	})

	it("returns early when no process was ever owned", async () => {
		const scan = vi.fn(async () => snapshot([]))
		let observation: CommandCleanupObservation | undefined
		const operations = createCommandProcessLifecycleOperations(
			{ exec: async () => ({ exitCode: 0 }) },
			{
				platform: "darwin",
				snapshot: scan,
				pollMs: 10_000,
				settleMs: 500,
				onCleanup: (value) => (observation = value),
			},
		)
		const started = Date.now()

		await operations.exec("true", "/tmp", { onData: () => {} })

		expect(Date.now() - started).toBeLessThan(400)
		expect(scan.mock.calls.length).toBeLessThanOrEqual(2)
		expect(observation).toEqual({ status: "clean" })
	})

	it("skips settle delays when identity revalidation prevents every signal", async () => {
		let observation: CommandCleanupObservation | undefined
		const operations = createCommandProcessLifecycleOperations(
			{ exec: async () => ({ exitCode: 0 }) },
			{
				platform: "darwin",
				snapshot: async () => snapshot([entry(4242, 1, "owned")], [4242]),
				revalidate: async () => "changed",
				settleMs: 500,
				onCleanup: (value) => (observation = value),
			},
		)
		const started = Date.now()

		await operations.exec("true", "/tmp", { onData: () => {} })

		expect(Date.now() - started).toBeLessThan(400)
		expect(observation).toEqual({ status: "uncertain", reason: "processes-survived" })
	})

	it("backs off process observation after the initial fast polling window", async () => {
		let scans = 0
		let finish: ((result: { exitCode: number }) => void) | undefined
		const operations = createCommandProcessLifecycleOperations(
			{ exec: async () => new Promise<{ exitCode: number }>((resolve) => (finish = resolve)) },
			{
				platform: "darwin",
				snapshot: async () => {
					scans += 1
					return snapshot([])
				},
				pollMs: 5,
			},
		)
		const execution = operations.exec("slow-command", "/tmp", { onData: () => {} })
		await new Promise((resolve) => setTimeout(resolve, 3_200))
		const runningScans = scans
		finish?.({ exitCode: 0 })
		await execution

		expect(runningScans).toBeLessThan(400)
	}, 10_000)

	it("records failed enumeration without replacing the command result", async () => {
		let observation: CommandCleanupObservation | undefined
		const operations = createCommandProcessLifecycleOperations(
			{ exec: async () => ({ exitCode: 0 }) },
			{
				platform: process.platform === "linux" ? "linux" : "darwin",
				snapshot: async () => {
					throw new Error("enumeration unavailable")
				},
				onCleanup: (value) => (observation = value),
			},
		)
		await expect(operations.exec("fixture-command", "/tmp", { onData: () => {} })).resolves.toEqual({ exitCode: 0 })
		expect(observation).toEqual({ status: "uncertain", reason: "enumeration-failed" })
	})

	it("skips signalling and reports uncertainty when identity cannot be revalidated", async () => {
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true)
		const revalidate = vi.fn(async () => "unknown" as const)
		let observation: CommandCleanupObservation | undefined
		const operations = createCommandProcessLifecycleOperations(
			{ exec: async () => ({ exitCode: 0 }) },
			{
				platform: process.platform === "linux" ? "linux" : "darwin",
				snapshot: async () => snapshot([entry(4242, 1, "owned")], [4242]),
				revalidate,
				onCleanup: (value) => (observation = value),
			},
		)
		await expect(operations.exec("fixture-command", "/tmp", { onData: () => {} })).resolves.toEqual({ exitCode: 0 })
		expect(revalidate).toHaveBeenCalled()
		expect(kill).not.toHaveBeenCalled()
		expect(observation).toEqual({ status: "uncertain", reason: "identity-unverified" })
	})

	it("clears unverified identity when the process exits before final verification", async () => {
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true)
		let exited = false
		const revalidate = vi.fn(async () => {
			exited = true
			return "unknown" as const
		})
		let observation: CommandCleanupObservation | undefined
		const operations = createCommandProcessLifecycleOperations(
			{ exec: async () => ({ exitCode: 0 }) },
			{
				platform: process.platform === "linux" ? "linux" : "darwin",
				snapshot: async () => (exited ? snapshot([]) : snapshot([entry(4242, 1, "owned")], [4242])),
				revalidate,
				onCleanup: (value) => (observation = value),
			},
		)
		await expect(operations.exec("fixture-command", "/tmp", { onData: () => {} })).resolves.toEqual({ exitCode: 0 })
		expect(revalidate).toHaveBeenCalled()
		expect(kill).not.toHaveBeenCalled()
		expect(observation).toEqual({ status: "clean" })
	})

	it("bounds a wedged process scan", async () => {
		let observation: CommandCleanupObservation | undefined
		const operations = createCommandProcessLifecycleOperations(
			{ exec: async () => ({ exitCode: 0 }) },
			{
				platform: process.platform === "linux" ? "linux" : "darwin",
				snapshot: async () => new Promise<CommandProcessSnapshot>(() => {}),
				cleanupTimeoutMs: 20,
				pollMs: 1,
				onCleanup: (value) => (observation = value),
			},
		)
		const started = Date.now()
		await expect(operations.exec("fixture-command", "/tmp", { onData: () => {} })).resolves.toEqual({ exitCode: 0 })
		expect(Date.now() - started).toBeLessThan(1_000)
		expect(observation).toEqual({ status: "uncertain", reason: "cleanup-timeout" })
	})
})

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("owned command processes", () => {
	function lifecycle(
		onCleanup: (observation: CommandCleanupObservation) => void,
		overrides: Partial<CommandProcessLifecycleOptions> = {},
	): BashOperations {
		return createCommandProcessLifecycleOperations(createLocalBashOperations(), {
			onCleanup,
			processGroup: "owned",
			settleMs: 25,
			...overrides,
		})
	}

	function writeLingering(root: string, name = "linger.mjs"): { script: string; pidFile: string; termFile: string } {
		const script = join(root, name)
		const pidFile = join(root, `${name}.pids.json`)
		const termFile = join(root, `${name}.term`)
		writeFileSync(
			script,
			`import { spawn } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => { require('node:fs').writeFileSync(process.argv[1], 'term') }); require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000)", process.argv[3]], { stdio: "ignore" })
child.unref()
const deadline = Date.now() + 2000
while (!existsSync(process.argv[3]) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2))
if (!existsSync(process.argv[3])) throw new Error("Child did not become ready")
writeFileSync(process.argv[2], JSON.stringify({ child: child.pid, root: process.pid }))
`,
		)
		return { script, pidFile, termFile }
	}

	it("cleans an already-exited command and reports exactly one observation", async () => {
		const root = temporaryDirectory("command-clean-")
		const observations: CommandCleanupObservation[] = []
		const result = await lifecycle((value) => observations.push(value)).exec("true", root, { onData: () => {} })
		expect(result.exitCode).toBe(0)
		expect(observations).toEqual([{ status: "clean" }])
	})

	it("kills a nested child after the root has exited", async () => {
		const root = temporaryDirectory("command-nested-")
		const fixture = writeLingering(root)
		let observation: CommandCleanupObservation | undefined
		await lifecycle((value) => (observation = value)).exec(
			`${process.execPath} ${fixture.script} ${fixture.pidFile} ${fixture.termFile}`,
			root,
			{ onData: () => {} },
		)
		await waitForFile(fixture.pidFile)
		const { child } = pids(fixture.pidFile)
		expect(observation).toEqual({ status: "killed" })
		expect(alive(child)).toBe(false)
	})

	it("kills detached double-fork descendants by ownership marker", async () => {
		const root = temporaryDirectory("command-detached-")
		const script = join(root, "double-fork.mjs")
		const pidFile = join(root, "pids.json")
		writeFileSync(
			script,
			`import { spawn } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"
if (process.argv[3] === "intermediate") {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })
	child.unref()
	writeFileSync(process.argv[2], JSON.stringify({ intermediate: process.pid, detached: child.pid }))
	setTimeout(() => process.exit(0), 25)
} else {
	const intermediate = spawn(process.execPath, [process.argv[1], process.argv[2], "intermediate"], { detached: true, stdio: "ignore" })
	intermediate.unref()
	const deadline = Date.now() + 2000
	while (!existsSync(process.argv[2]) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2))
	if (!existsSync(process.argv[2])) throw new Error("Detached chain did not become ready")
}
`,
		)
		let observation: CommandCleanupObservation | undefined
		await lifecycle((value) => (observation = value)).exec(`${process.execPath} ${script} ${pidFile}`, root, {
			onData: () => {},
		})
		await waitForFile(pidFile)
		const { detached, intermediate } = pids(pidFile)
		expect(observation).toEqual({ status: "killed" })
		expect(alive(intermediate)).toBe(false)
		expect(alive(detached)).toBe(false)
	})

	it.skipIf(process.platform !== "darwin")(
		"kills a fast-root detached Apple platform binary by owned PGID",
		async () => {
			const root = temporaryDirectory("command-darwin-pgid-")
			const pidFile = join(root, "sleep.pid")
			let observation: CommandCleanupObservation | undefined
			await lifecycle((value) => (observation = value)).exec(
				`/bin/sleep 60 </dev/null >/dev/null 2>&1 & printf '%s\\n' "$!" > ${shellQuote(pidFile)}`,
				root,
				{ onData: () => {} },
			)
			const child = pid(pidFile)
			expect(observation).toEqual({ status: "killed" })
			expect(alive(child)).toBe(false)
		},
	)

	it.skipIf(!setsidAvailable)("documents setsid plus hidden environment as unattributable", async () => {
		const root = temporaryDirectory("command-hidden-setsid-")
		const pidFile = join(root, "sleep.pid")
		const inner = `printf '%s\\n' "$$" > ${shellQuote(pidFile)}; exec /bin/sleep 60`
		const detached = `exec /usr/bin/env -i /bin/sh -c ${shellQuote(inner)}`
		let observation: CommandCleanupObservation | undefined
		await lifecycle((value) => (observation = value), { pollMs: 5_000 }).exec(
			`setsid -f /bin/sh -c ${shellQuote(detached)} </dev/null >/dev/null 2>&1 & while [ ! -s ${shellQuote(pidFile)} ]; do /bin/sleep 0.01; done`,
			root,
			{
				onData: () => {},
			},
		)
		await waitForFile(pidFile)
		const child = pid(pidFile)
		// This fixture deliberately survives: no supported ownership proof remains.
		expect(COMMAND_PROCESS_LIFECYCLE_LIMITATION).toContain("cannot be attributed")
		expect(observation).toEqual({ status: "clean" })
		expect(alive(child)).toBe(true)
		terminateIfAlive(child)
		await vi.waitFor(() => expect(alive(child)).toBe(false))
	})

	it("escalates a TERM-ignoring descendant to KILL and verifies exit", async () => {
		const root = temporaryDirectory("command-escalation-")
		const fixture = writeLingering(root)
		let observation: CommandCleanupObservation | undefined
		await lifecycle((value) => (observation = value)).exec(
			`${process.execPath} ${fixture.script} ${fixture.pidFile} ${fixture.termFile}`,
			root,
			{ onData: () => {} },
		)
		await waitForFile(fixture.pidFile)
		const { child } = pids(fixture.pidFile)
		expect(readFileSync(fixture.termFile, "utf8")).toBe("term")
		expect(alive(child)).toBe(false)
		expect(observation).toEqual({ status: "killed" })
	})

	it("preserves cancellation and cleans the owned tree", async () => {
		const root = temporaryDirectory("command-cancel-")
		const fixture = writeLingering(root)
		const controller = new AbortController()
		let observation: CommandCleanupObservation | undefined
		const execution = lifecycle((value) => (observation = value)).exec(
			`${process.execPath} -e "setInterval(() => {}, 1000)" & ${process.execPath} ${fixture.script} ${fixture.pidFile} ${fixture.termFile} && wait`,
			root,
			{ onData: () => {}, signal: controller.signal },
		)
		await waitForFile(fixture.pidFile)
		const { child } = pids(fixture.pidFile)
		controller.abort()
		await expect(execution).rejects.toThrow("aborted")
		expect(alive(child)).toBe(false)
		expect(observation?.status).not.toBe("uncertain")
	})

	it("preserves timeout errors and cleans descendants", async () => {
		const root = temporaryDirectory("command-timeout-")
		const fixture = writeLingering(root)
		let observation: CommandCleanupObservation | undefined
		const execution = lifecycle((value) => (observation = value)).exec(
			`${process.execPath} ${fixture.script} ${fixture.pidFile} ${fixture.termFile} && ${process.execPath} -e "setInterval(() => {}, 1000)"`,
			root,
			{ onData: () => {}, timeout: 0.2 },
		)
		await expect(execution).rejects.toThrow("timeout:0.2")
		await waitForFile(fixture.pidFile)
		const { child } = pids(fixture.pidFile)
		expect(alive(child)).toBe(false)
		expect(observation?.status).not.toBe("uncertain")
	})

	it("isolates parallel commands and leaves unrelated processes alive", async () => {
		const root = temporaryDirectory("command-parallel-")
		const first = writeLingering(root, "first.mjs")
		const second = writeLingering(root, "second.mjs")
		const unrelated = track(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid)
		const observations: CommandCleanupObservation[] = []
		const operations = lifecycle((value) => observations.push(value))
		await Promise.all(
			[first, second].map((fixture) =>
				operations.exec(`${process.execPath} ${fixture.script} ${fixture.pidFile} ${fixture.termFile}`, root, {
					onData: () => {},
				}),
			),
		)
		await Promise.all([waitForFile(first.pidFile), waitForFile(second.pidFile)])
		const owned = [pids(first.pidFile).child, pids(second.pidFile).child]
		expect(observations).toHaveLength(2)
		expect(observations).toEqual([{ status: "killed" }, { status: "killed" }])
		for (const ownedPid of owned) expect(alive(ownedPid)).toBe(false)
		expect(alive(unrelated)).toBe(true)
	})
})
