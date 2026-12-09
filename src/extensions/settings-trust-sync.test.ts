import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../settings-watcher.js", () => ({
	setSettingsProjectTrusted: vi.fn(),
	setToolGateSession: vi.fn(),
}))

vi.mock("../resources/definitions.js", () => ({
	invalidateResourceDefinitionsCache: vi.fn(),
}))

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import {
	isProjectScopeAllowed,
	isProjectWorkspaceCodeAllowed,
	pinProjectTrustResolution,
	resetProjectScopeTrustForTests,
	setProjectWorkspaceCodeAllowed,
} from "../project-scope-trust.js"
import { invalidateResourceDefinitionsCache } from "../resources/definitions.js"
import { setSettingsProjectTrusted, setToolGateSession } from "../settings-watcher.js"
import settingsTrustSyncExtension from "./settings-trust-sync.js"

const mockSync = vi.mocked(setSettingsProjectTrusted)
const mockToolGate = vi.mocked(setToolGateSession)
const mockInvalidate = vi.mocked(invalidateResourceDefinitionsCache)

let projectDir: string

interface SessionStartCtx {
	isProjectTrusted?: () => boolean
	cwd?: string
}

type SessionStartHandler = (event: unknown, ctx: SessionStartCtx) => void

/** Register the extension against a stub pi and return its session_start handler. */
function sessionStartHandler(): SessionStartHandler {
	let handler: SessionStartHandler | undefined
	const pi = {
		on: vi.fn((event: string, h: SessionStartHandler) => {
			if (event === "session_start") handler = h
		}),
	} as unknown as ExtensionAPI
	settingsTrustSyncExtension(pi)
	if (!handler) throw new Error("extension did not subscribe to session_start")
	return handler
}

beforeEach(() => {
	projectDir = mkdtempSync(join(tmpdir(), "settings-trust-sync-"))
	mockSync.mockReset()
	mockToolGate.mockReset()
	mockInvalidate.mockReset()
	resetProjectScopeTrustForTests()
})

afterEach(() => {
	vi.restoreAllMocks()
	resetProjectScopeTrustForTests()
	rmSync(projectDir, { recursive: true, force: true })
})

describe("settingsTrustSyncExtension", () => {
	it("syncs a trusted decision onto the settings watcher at session start", () => {
		sessionStartHandler()({}, { isProjectTrusted: () => true })
		expect(mockSync).toHaveBeenCalledWith(true)
	})

	it("syncs the session cwd and trust onto tool gating", () => {
		sessionStartHandler()({}, { isProjectTrusted: () => true, cwd: "/work/session-a" })
		expect(mockToolGate).toHaveBeenCalledWith("/work/session-a", true)
	})

	it("syncs an untrusted decision at session start", () => {
		sessionStartHandler()({}, { isProjectTrusted: () => false })
		expect(mockSync).toHaveBeenCalledWith(false)
	})

	it("leaves the watcher untouched when the ctx cannot report trust", () => {
		sessionStartHandler()({}, {})
		expect(mockSync).not.toHaveBeenCalled()
	})

	it("opens the kimchi project-scope gate for the session cwd when trusted", () => {
		const cwd = "/private/tmp/kimchi-trusted-project"
		sessionStartHandler()({}, { isProjectTrusted: () => true, cwd })
		expect(isProjectScopeAllowed(cwd)).toBe(true)
		expect(mockInvalidate).toHaveBeenCalledOnce()
	})

	it("closes the kimchi project-scope gate for the session cwd when untrusted", () => {
		const cwd = "/private/tmp/kimchi-untrusted-project"
		sessionStartHandler()({}, { isProjectTrusted: () => false, cwd })
		expect(isProjectScopeAllowed(cwd)).toBe(false)
		expect(mockInvalidate).toHaveBeenCalledOnce()
	})

	it("does not touch the gate for a cwd unrelated to the session", () => {
		const cwd = "/private/tmp/kimchi-trusted-project"
		sessionStartHandler()({}, { isProjectTrusted: () => true, cwd })
		expect(isProjectScopeAllowed("/private/tmp/kimchi-other-project")).toBe(false)
	})

	it("skips the gate when the ctx carries no cwd (trust-only sync)", () => {
		sessionStartHandler()({}, { isProjectTrusted: () => true })
		expect(mockInvalidate).not.toHaveBeenCalled()
	})

	it("stays silent on routine stale-ctx errors", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		sessionStartHandler()(
			{},
			{
				isProjectTrusted: () => {
					// Message prefix matched by isStaleCtxError (see stale-ctx.ts).
					throw new Error("This extension ctx is stale")
				},
			},
		)
		expect(mockSync).not.toHaveBeenCalled()
		expect(warn).not.toHaveBeenCalled()
	})

	it("warns on unexpected trust accessor failures", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		sessionStartHandler()(
			{},
			{
				isProjectTrusted: () => {
					throw new Error("boom")
				},
			},
		)
		expect(mockSync).not.toHaveBeenCalled()
		expect(warn).toHaveBeenCalled()
	})

	describe("project trust propagation", () => {
		it("copies a trusted session decision to both gates when trust resources exist", () => {
			mkdirSync(join(projectDir, ".kimchi"))
			writeFileSync(join(projectDir, ".kimchi", "config.json"), "{}\n")

			sessionStartHandler()({}, { isProjectTrusted: () => true, cwd: projectDir })

			expect(isProjectScopeAllowed(projectDir)).toBe(true)
			expect(isProjectWorkspaceCodeAllowed(projectDir)).toBe(true)
		})

		it("copies an untrusted session decision to both gates when trust resources exist", () => {
			mkdirSync(join(projectDir, ".kimchi"))
			writeFileSync(join(projectDir, ".kimchi", "config.json"), "{}\n")
			setProjectWorkspaceCodeAllowed(projectDir, true)

			sessionStartHandler()({}, { isProjectTrusted: () => false, cwd: projectDir })

			expect(isProjectScopeAllowed(projectDir)).toBe(false)
			expect(isProjectWorkspaceCodeAllowed(projectDir)).toBe(false)
		})

		it.each([
			["--approve", true, true],
			["--no-approve", false, false],
			["always", true, true],
			["never", false, true],
			["ask", false, true],
		])("preserves the preloaded workspace gate without resources for %s", (_origin, preloadedWorkspaceAllowed, sessionTrusted) => {
			setProjectWorkspaceCodeAllowed(projectDir, preloadedWorkspaceAllowed)

			sessionStartHandler()({}, { isProjectTrusted: () => sessionTrusted, cwd: projectDir })

			expect(isProjectScopeAllowed(projectDir)).toBe(sessionTrusted)
			expect(isProjectWorkspaceCodeAllowed(projectDir)).toBe(preloadedWorkspaceAllowed)
		})

		describe("after automatic no-resource trust", () => {
			beforeEach(() => {
				// Pre-main or ACP resolution for a folder without trust resources.
				pinProjectTrustResolution(projectDir, { projectScopeAllowed: true, workspaceCodeAllowed: false })
			})

			it.each([
				"startup",
				"reload",
				"new",
			])("keeps TypeScript denied when a package.json appears before session_start (%s)", (reason) => {
				const handler = sessionStartHandler()
				handler({ type: "session_start", reason: "startup" }, { isProjectTrusted: () => true, cwd: projectDir })
				writeFileSync(join(projectDir, "package.json"), "{}\n")

				handler({ type: "session_start", reason }, { isProjectTrusted: () => true, cwd: projectDir })

				expect(isProjectScopeAllowed(projectDir)).toBe(true)
				expect(isProjectWorkspaceCodeAllowed(projectDir)).toBe(false)
			})

			it("keeps an intentional grant made after the automatic pin", () => {
				// An ACP trust write is an intentional decision.
				setProjectWorkspaceCodeAllowed(projectDir, true)
				writeFileSync(join(projectDir, "package.json"), "{}\n")

				sessionStartHandler()({}, { isProjectTrusted: () => true, cwd: projectDir })

				expect(isProjectWorkspaceCodeAllowed(projectDir)).toBe(true)
			})

			it("still closes the gate when the session becomes untrusted", () => {
				writeFileSync(join(projectDir, "package.json"), "{}\n")

				sessionStartHandler()({}, { isProjectTrusted: () => false, cwd: projectDir })

				expect(isProjectScopeAllowed(projectDir)).toBe(false)
				expect(isProjectWorkspaceCodeAllowed(projectDir)).toBe(false)
			})
		})

		it("opens the gate on a prompt grant when startup pinned an ordinary denial", () => {
			// Resources present with "ask": pre-main denies both, then the
			// interactive prompt grants.
			writeFileSync(join(projectDir, "package.json"), "{}\n")
			pinProjectTrustResolution(projectDir, { projectScopeAllowed: false, workspaceCodeAllowed: false })

			sessionStartHandler()({}, { isProjectTrusted: () => true, cwd: projectDir })

			expect(isProjectWorkspaceCodeAllowed(projectDir)).toBe(true)
		})
	})
})
