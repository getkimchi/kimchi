import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SessionManager } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	finishSessionLaunch,
	getLaunchSessionRestoreOrigin,
	isExplicitSessionPathArgument,
	isManagedSessionFile,
	isSessionImportActive,
	isSessionLaunchFinished,
	markForeignSession,
	resetSessionRestoreOriginForTests,
	runAsSessionImport,
} from "./session-restore-origin.js"

describe("isExplicitSessionPathArgument", () => {
	it.each([
		"/tmp/s.jsonl",
		"./managed/sessions/s.jsonl",
		"sessions/foreign",
		"C:\\tmp\\foreign.jsonl",
		"folder\\foreign",
		"foreign.jsonl",
	])("recognizes the explicit path %s", (value) => {
		expect(isExplicitSessionPathArgument(value)).toBe(true)
	})

	it.each([
		"019f1780-8034-7435-85aa-3e86037676ee",
		"019f1780",
		"recent",
		"",
		"jsonl",
	])("does not treat the managed reference %s as a path", (value) => {
		expect(isExplicitSessionPathArgument(value)).toBe(false)
	})

	it.each([undefined, null, 42, true, {}, ["foreign.jsonl"]])("rejects non-string input %s", (value) => {
		expect(isExplicitSessionPathArgument(value)).toBe(false)
	})
})

describe("getLaunchSessionRestoreOrigin", () => {
	it("classifies either an explicit session path or an explicit fork path as foreign", () => {
		expect(getLaunchSessionRestoreOrigin({ session: "./managed/sessions/s.jsonl" })).toBe("foreign")
		expect(getLaunchSessionRestoreOrigin({ fork: "C:\\tmp\\foreign.jsonl" })).toBe("foreign")
		expect(getLaunchSessionRestoreOrigin({ session: "019f1780", fork: "/tmp/foreign.jsonl" })).toBe("foreign")
	})

	it("keeps managed IDs, prefixes, empty options, and invalid values Kimchi-owned", () => {
		expect(getLaunchSessionRestoreOrigin({ session: "019f1780-8034-7435-85aa-3e86037676ee" })).toBe("kimchi-owned")
		expect(getLaunchSessionRestoreOrigin({ fork: "019f1780" })).toBe("kimchi-owned")
		expect(getLaunchSessionRestoreOrigin({ session: 42, fork: null })).toBe("kimchi-owned")
		expect(getLaunchSessionRestoreOrigin({})).toBe("kimchi-owned")
	})
})

describe("runAsSessionImport", () => {
	it("is active only during the import and returns its result", async () => {
		expect(isSessionImportActive()).toBe(false)
		await expect(runAsSessionImport(async () => isSessionImportActive())).resolves.toBe(true)
		expect(isSessionImportActive()).toBe(false)
	})

	it("ends when the import fails", async () => {
		await expect(
			runAsSessionImport(async () => {
				throw new Error("failed")
			}),
		).rejects.toThrow("failed")
		expect(isSessionImportActive()).toBe(false)
	})
})

describe("isManagedSessionFile", () => {
	let root: string
	let store: string

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "kimchi-restore-origin-"))
		store = join(root, "agent", "sessions")
		mkdirSync(join(store, "--project--"), { recursive: true })
		mkdirSync(join(root, "custom"))
		mkdirSync(join(root, "foreign"))
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", join(root, "agent"))
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"))
		resetSessionRestoreOriginForTests()
	})

	afterEach(() => {
		resetSessionRestoreOriginForTests()
		vi.unstubAllEnvs()
		rmSync(root, { recursive: true, force: true })
	})

	it("accepts any project folder in the store and rejects other folders", () => {
		expect(isManagedSessionFile(join(store, "--project--", "s.jsonl"))).toBe(true)
		expect(isManagedSessionFile(join(root, "foreign", "s.jsonl"))).toBe(false)
		expect(isManagedSessionFile(join(root, "missing", "s.jsonl"))).toBe(false)
	})

	it("rejects paths that only look like they are in the store", () => {
		expect(isManagedSessionFile(`${store}/--project--/../../../foreign/s.jsonl`)).toBe(false)
		expect(isManagedSessionFile(join(`${store}-copy`, "s.jsonl"))).toBe(false)
	})

	it("follows links to the store and links inside the store", () => {
		symlinkSync(store, join(root, "store-link"))
		symlinkSync(join(root, "custom"), join(store, "--linked--"))
		expect(isManagedSessionFile(join(root, "store-link", "--project--", "s.jsonl"))).toBe(true)
		expect(isManagedSessionFile(join(store, "--linked--", "s.jsonl"))).toBe(true)
	})

	it("accepts the configured folder of an owned launch, but not its subfolders", () => {
		expect(isSessionLaunchFinished()).toBe(false)
		finishSessionLaunch(SessionManager.create(root, join(root, "custom")))
		expect(isSessionLaunchFinished()).toBe(true)
		expect(isManagedSessionFile(join(root, "custom", "s.jsonl"))).toBe(true)
		expect(isManagedSessionFile(join(root, "custom", "nested", "s.jsonl"))).toBe(false)
	})

	it("does not trust the folder of a foreign launch file", () => {
		const manager = SessionManager.open(join(root, "foreign", "s.jsonl"))
		markForeignSession(manager)
		finishSessionLaunch(manager)
		expect(isManagedSessionFile(join(root, "foreign", "sibling.jsonl"))).toBe(false)
	})

	it("trusts a configured folder when the foreign launch file is somewhere else", () => {
		const manager = SessionManager.open(join(root, "foreign", "s.jsonl"), join(root, "custom"))
		markForeignSession(manager)
		finishSessionLaunch(manager)
		expect(isManagedSessionFile(join(root, "custom", "s.jsonl"))).toBe(true)
		expect(isManagedSessionFile(join(root, "foreign", "s.jsonl"))).toBe(false)
	})

	it("trusts no folder for an in-memory launch", () => {
		finishSessionLaunch(SessionManager.inMemory(root))
		expect(isManagedSessionFile(join(process.cwd(), "s.jsonl"))).toBe(false)
	})
})
