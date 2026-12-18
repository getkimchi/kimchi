import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import { AgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { normalizeResumeIdArgs, populateCliArgs } from "./cli-args.js"
import {
	neutralizeUserYoloPermissionEntries,
	takeForeignForkSanitizationCount,
} from "./extensions/permissions/foreign-session-log.js"
import {
	finishSessionLaunch,
	isSessionImportActive,
	resetSessionRestoreOriginForTests,
} from "./extensions/permissions/session-restore-origin.js"
import { installForeignSessionPatches } from "./foreign-session-patch.js"

vi.mock("./extensions/permissions/foreign-session-log.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./extensions/permissions/foreign-session-log.js")>()
	return {
		...actual,
		neutralizeUserYoloPermissionEntries: vi.fn(actual.neutralizeUserYoloPermissionEntries),
	}
})

const originalForkFrom = SessionManager.forkFrom
const originalImportFromJsonl = AgentSessionRuntime.prototype.importFromJsonl

describe("installForeignSessionPatches", () => {
	let root: string
	let cwd: string
	let copySessions: string
	let source: SessionManager
	let sourcePath: string
	let sourceBytes: Buffer

	beforeEach(() => {
		SessionManager.forkFrom = originalForkFrom
		AgentSessionRuntime.prototype.importFromJsonl = originalImportFromJsonl
		vi.mocked(neutralizeUserYoloPermissionEntries).mockClear()
		populateCliArgs([])

		root = mkdtempSync(join(tmpdir(), "kimchi-foreign-fork-"))
		cwd = join(root, "project")
		const sourceSessions = join(root, "source-sessions")
		copySessions = join(root, "copy-sessions")
		mkdirSync(cwd, { recursive: true })
		source = SessionManager.create(root, sourceSessions, { id: "source" })
		source.appendMessage({ role: "user", content: "source conversation", timestamp: 1 })
		source.appendCustomEntry("permission_mode", { mode: "yolo", initiatedBy: "user", source: "cli" })
		source.appendCustomEntry("permission_mode", { mode: "plan", initiatedBy: "user", source: "cli" })
		source.appendCustomEntry("permission_mode", { mode: "yolo", initiatedBy: "system", source: "ferment" })
		source.appendCustomEntry("unrelated", { preserve: true })
		const allocatedSourcePath = source.getSessionFile()
		if (!allocatedSourcePath) throw new Error("source session was not persisted")
		sourcePath = allocatedSourcePath
		sourceBytes = readFileSync(sourcePath)
	})

	afterEach(() => {
		resetSessionRestoreOriginForTests()
		vi.unstubAllEnvs()
		SessionManager.forkFrom = originalForkFrom
		AgentSessionRuntime.prototype.importFromJsonl = originalImportFromJsonl
		vi.restoreAllMocks()
		populateCliArgs([])
		rmSync(root, { recursive: true, force: true })
	})

	function fork(): SessionManager {
		return SessionManager.forkFrom(sourcePath, cwd, copySessions)
	}

	function expectSanitizedFork(copy: SessionManager): void {
		const copyPath = copy.getSessionFile()
		expect(copyPath).toBeDefined()
		if (!copyPath) return
		const reopened = SessionManager.open(copyPath)
		expect(reopened.getEntries()).not.toContainEqual(
			expect.objectContaining({
				customType: "permission_mode",
				data: expect.objectContaining({ mode: "yolo", initiatedBy: "user" }),
			}),
		)
		expect(reopened.getEntries()).toContainEqual(
			expect.objectContaining({
				customType: "kimchi:foreign-permission-mode",
				data: expect.objectContaining({ mode: "yolo", initiatedBy: "user", source: "cli" }),
			}),
		)
		expect(reopened.getEntries()).toContainEqual(
			expect.objectContaining({
				customType: "permission_mode",
				data: expect.objectContaining({ mode: "plan", initiatedBy: "user" }),
			}),
		)
		expect(reopened.getEntries()).toContainEqual(
			expect.objectContaining({ customType: "unrelated", data: { preserve: true } }),
		)
		expect(takeForeignForkSanitizationCount(copy.getSessionId())).toBe(1)
		expect(takeForeignForkSanitizationCount(copy.getSessionId())).toBe(0)
		expect(readFileSync(sourcePath)).toEqual(sourceBytes)
	}

	it("consumes the normalized cached session argument instead of original process arguments", () => {
		const rawArgs = normalizeResumeIdArgs(["--resume", sourcePath])
		expect(rawArgs).toEqual(["--session", sourcePath])
		populateCliArgs(rawArgs)
		installForeignSessionPatches()

		expectSanitizedFork(fork())
	})

	it("sanitizes an explicit session path and exposes the notice count once", () => {
		populateCliArgs(["--session", sourcePath])
		installForeignSessionPatches()

		expectSanitizedFork(fork())
	})

	it("sanitizes an explicit fork path and reopens the copied manager", () => {
		populateCliArgs(["--fork", sourcePath])
		installForeignSessionPatches()
		const reopenedOpen = vi.spyOn(SessionManager, "open")

		const copy = fork()

		expect(reopenedOpen).toHaveBeenCalledWith(copy.getSessionFile())
		expectSanitizedFork(copy)
	})

	// Upstream resolves these forms itself, so the launch argument differs from the path it forks.
	it.each([
		["relative", () => relative(cwd, sourcePath)],
		["home", () => `~/${relative(root, sourcePath)}`],
		["file URL", () => pathToFileURL(sourcePath).href],
	])("sanitizes a launch fork given as a %s path", (_form, argument) => {
		vi.stubEnv("HOME", root)
		populateCliArgs(["--fork", argument()])
		installForeignSessionPatches()

		expectSanitizedFork(fork())
	})

	it("after launch, sanitizes a fork of a file outside the session store", () => {
		installForeignSessionPatches()
		finishSessionLaunch(SessionManager.inMemory(cwd))

		expectSanitizedFork(fork())
	})

	it("after a foreign launch, leaves a fork of a stored file untouched", () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", join(root, "agent"))
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"))
		const stored = SessionManager.create(cwd)
		stored.appendMessage({ role: "user", content: "stored conversation", timestamp: 1 })
		stored.appendCustomEntry("permission_mode", { mode: "yolo", initiatedBy: "user", source: "cli" })
		const storedPath = stored.getSessionFile()
		if (!storedPath) throw new Error("stored session was not persisted")
		populateCliArgs(["--session", sourcePath])
		installForeignSessionPatches()
		finishSessionLaunch(SessionManager.inMemory(cwd))

		expect(SessionManager.forkFrom(storedPath, cwd, copySessions).getEntries()).toEqual(stored.getEntries())
		expect(neutralizeUserYoloPermissionEntries).not.toHaveBeenCalled()
	})

	it.each(["source", "sour"])("leaves a managed ID or prefix fork untouched: %s", (managed) => {
		populateCliArgs(["--fork", managed])
		installForeignSessionPatches()

		const copy = fork()
		expect(copy.getEntries()).toEqual(source.getEntries())
		expect(neutralizeUserYoloPermissionEntries).not.toHaveBeenCalled()
	})

	it("leaves an ordinary interactive fork untouched", () => {
		installForeignSessionPatches()

		const copy = fork()
		expect(copy.getEntries()).toEqual(source.getEntries())
		expect(readFileSync(sourcePath)).toEqual(sourceBytes)
	})

	it("sanitizes user yolo while a configured-default yolo entry remains intact", () => {
		source.appendCustomEntry("permission_mode", { mode: "yolo", initiatedBy: "system", source: "config" })
		sourceBytes = readFileSync(sourcePath)
		populateCliArgs(["--session", sourcePath])
		installForeignSessionPatches()

		const copy = fork()
		expectSanitizedFork(copy)
		expect(copy.getEntries()).toContainEqual(
			expect.objectContaining({
				customType: "permission_mode",
				data: expect.objectContaining({ mode: "yolo", initiatedBy: "system", source: "config" }),
			}),
		)
	})

	it("returns the forked manager without reopening when there is no user yolo entry", () => {
		const cleanSource = SessionManager.create(root, join(root, "clean-sessions"), { id: "clean" })
		cleanSource.appendMessage({ role: "user", content: "clean conversation", timestamp: 1 })
		cleanSource.appendCustomEntry("permission_mode", { mode: "plan", initiatedBy: "user", source: "cli" })
		const cleanPath = cleanSource.getSessionFile()
		if (!cleanPath) throw new Error("clean session was not persisted")
		populateCliArgs(["--fork", cleanPath])
		installForeignSessionPatches()
		const open = vi.spyOn(SessionManager, "open")

		const copy = SessionManager.forkFrom(cleanPath, cwd, copySessions)

		expect(neutralizeUserYoloPermissionEntries).toHaveBeenCalledWith(copy.getSessionFile())
		expect(open).not.toHaveBeenCalled()
		expect(copy.getEntries()).toEqual(cleanSource.getEntries())
		expect(takeForeignForkSanitizationCount(copy.getSessionId())).toBe(0)
	})

	it("removes only the new copy and preserves the source when neutralization fails", () => {
		populateCliArgs(["--fork", sourcePath])
		installForeignSessionPatches()
		vi.mocked(neutralizeUserYoloPermissionEntries).mockImplementationOnce(() => {
			throw new Error("malformed copy")
		})

		expect(() => fork()).toThrow("malformed copy")
		expect(readFileSync(sourcePath)).toEqual(sourceBytes)
		expect(existsSync(sourcePath)).toBe(true)
		expect(readdirSync(copySessions)).toEqual([])
	})

	it("removes the new copy when reopening the sanitized file fails", () => {
		populateCliArgs(["--session", sourcePath])
		installForeignSessionPatches()
		vi.spyOn(SessionManager, "open").mockImplementationOnce(() => {
			throw new Error("reopen failed")
		})

		expect(() => fork()).toThrow("reopen failed")
		expect(readFileSync(sourcePath)).toEqual(sourceBytes)
		expect(readdirSync(copySessions)).toEqual([])
	})

	describe("/import", () => {
		function stubImport(impl: AgentSessionRuntime["importFromJsonl"]) {
			const upstream = vi.fn(impl)
			AgentSessionRuntime.prototype.importFromJsonl = upstream
			installForeignSessionPatches()
			const runtime: AgentSessionRuntime = Object.create(AgentSessionRuntime.prototype)
			// The source is in the current session folder, so upstream opens it in place.
			Object.defineProperty(runtime, "session", { value: { sessionManager: source } })
			return { runtime, upstream }
		}

		it("marks an in-place import as active only while it runs and forwards its arguments and result", async () => {
			const activeDuringImport: boolean[] = []
			const { runtime, upstream } = stubImport(async () => {
				await Promise.resolve()
				activeDuringImport.push(isSessionImportActive())
				return { cancelled: true }
			})

			await expect(runtime.importFromJsonl(sourcePath, cwd)).resolves.toEqual({ cancelled: true })

			expect(upstream).toHaveBeenCalledWith(sourcePath, cwd)
			expect(upstream.mock.contexts[0]).toBe(runtime)
			expect(activeDuringImport).toEqual([true])
			expect(isSessionImportActive()).toBe(false)
		})

		it("wraps the import once when installed twice", async () => {
			const { runtime, upstream } = stubImport(async () => ({ cancelled: false }))
			const wrapped = AgentSessionRuntime.prototype.importFromJsonl
			installForeignSessionPatches()

			expect(AgentSessionRuntime.prototype.importFromJsonl).toBe(wrapped)
			await runtime.importFromJsonl(sourcePath)
			expect(upstream).toHaveBeenCalledTimes(1)
		})

		it("sanitizes a fork of the same path after the import fails, but only once", async () => {
			const { runtime } = stubImport(async () => {
				throw new Error("missing cwd")
			})
			await expect(runtime.importFromJsonl(sourcePath)).rejects.toThrow("missing cwd")
			expect(isSessionImportActive()).toBe(false)

			expectSanitizedFork(fork())

			vi.mocked(neutralizeUserYoloPermissionEntries).mockClear()
			expect(fork().getEntries()).toEqual(source.getEntries())
			expect(neutralizeUserYoloPermissionEntries).not.toHaveBeenCalled()
		})

		it("leaves a fork of another path untouched after the import fails", async () => {
			const { runtime } = stubImport(async () => {
				throw new Error("missing cwd")
			})
			await expect(runtime.importFromJsonl(join(root, "other.jsonl"))).rejects.toThrow("missing cwd")

			expect(fork().getEntries()).toEqual(source.getEntries())
			expect(neutralizeUserYoloPermissionEntries).not.toHaveBeenCalled()
		})

		it("leaves a later fork of the same path untouched after the import finishes", async () => {
			const { runtime } = stubImport(async () => ({ cancelled: false }))
			await runtime.importFromJsonl(sourcePath)

			expect(fork().getEntries()).toEqual(source.getEntries())
			expect(neutralizeUserYoloPermissionEntries).not.toHaveBeenCalled()
		})
	})
})
