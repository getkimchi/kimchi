import { writeFileSync } from "node:fs"
import { expect, it, vi } from "vitest"
import { createCommandProcessLifecycleOperations } from "./command-process-lifecycle.js"

it("does not signal a process that only reused the root PID", async () => {
	const kill = vi.spyOn(process, "kill").mockImplementation(() => true)
	const ops = createCommandProcessLifecycleOperations(
		{
			exec: async (command) => {
				const pidFile = /> '([^']+)'/.exec(command)?.[1]
				if (pidFile) writeFileSync(pidFile, "777\n")
				return { exitCode: 0 }
			},
		},
		{
			platform: "darwin",
			processGroup: "owned",
			pollMs: 10_000,
			snapshot: async () => ({
				entries: [
					{ pid: 777, ppid: 1, pgid: 777, startTime: "Mon Nov 23 09:00:00 2026", state: "S" },
					{ pid: 778, ppid: 777, pgid: 777, startTime: "Mon Nov 23 09:00:01 2026", state: "S" },
				],
				markedIds: new Set<number>(),
				complete: true,
			}),
			revalidate: async () => "same",
		},
	)
	await ops.exec("true", "/tmp", { onData: () => {} })
	expect(kill).not.toHaveBeenCalled()
	kill.mockRestore()
})
