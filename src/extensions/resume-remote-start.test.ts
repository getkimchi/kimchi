import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InteractiveMode, SessionSelectorComponent } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
} from "./remote-workspace-prototype-context.js"
import { PREFERENCES_PATH_ENV, readWorkspacePreferences } from "./remote-workspace-prototype-preferences.js"
import { MOCK_REMOTE_SESSIONS } from "./remote-workspace-prototype-sessions.js"
import {
	applyResumeRemotePatch,
	registerResumeRemoteHost,
	resumeRemoteHostFor,
	startRemoteSessionOnWorkspace,
} from "./resume-remote-start.js"

describe("starting a Remote session from /resume", () => {
	let dir = ""
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		dir = mkdtempSync(join(tmpdir(), "resume-prefs-"))
		writeFileSync(join(dir, "prefs.json"), JSON.stringify({ startLocation: "local" }))
		vi.stubEnv(PREFERENCES_PATH_ENV, join(dir, "prefs.json"))
	})
	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
		clearRemoteWorkspacePresentation()
	})

	const session = MOCK_REMOTE_SESSIONS[0]

	it("presents the new session as that workspace and branch, then closes the selector and starts it", async () => {
		const calls: string[] = []
		await startRemoteSessionOnWorkspace(session as NonNullable<typeof session>, {
			done: () => calls.push("done"),
			newSession: async () => {
				calls.push("newSession")
			},
		})
		expect(calls).toEqual(["done", "newSession"])
		expect(readRemoteWorkspacePresentation()).toMatchObject({
			workspaceName: "storefront-redesign",
			branch: "fix/checkout-tests",
		})
	})

	it("remembers the workspace as the Remote default, without the branch", async () => {
		await startRemoteSessionOnWorkspace(session as NonNullable<typeof session>, {
			done: vi.fn(),
			newSession: async () => {},
		})
		const prefs = readWorkspacePreferences()
		expect(prefs.startLocation).toBe("remote")
		expect(prefs.defaultWorkspace).toMatchObject({ workspaceName: "storefront-redesign" })
		expect(prefs.defaultWorkspace).not.toHaveProperty("branch")
	})

	it("works for a session with no branch", async () => {
		const noBranch = MOCK_REMOTE_SESSIONS.find((candidate) => candidate.branch === undefined)
		await startRemoteSessionOnWorkspace(noBranch as NonNullable<typeof noBranch>, {
			done: vi.fn(),
			newSession: async () => {},
		})
		expect(readRemoteWorkspacePresentation()).not.toHaveProperty("branch")
	})

	describe("hosts and the showSelector wrapper", () => {
		type Proto = {
			showSelector: (create: (done: () => void) => { component: unknown }) => void
			__kimchiResumeRemotePatched?: boolean
		}
		const proto = InteractiveMode.prototype as unknown as Proto & { handleClearCommand?: () => Promise<void> }
		let original: Proto["showSelector"]
		let flag: boolean | undefined
		beforeEach(() => {
			original = proto.showSelector
			flag = proto.__kimchiResumeRemotePatched
			proto.__kimchiResumeRemotePatched = undefined
			proto.showSelector = vi.fn((create) => {
				create(() => {})
			})
			applyResumeRemotePatch()
		})
		afterEach(() => {
			proto.showSelector = original
			proto.__kimchiResumeRemotePatched = flag
		})

		it("registers a host only for the session selector and leaves other selectors alone", () => {
			const selector = Object.create(SessionSelectorComponent.prototype) as object
			const other = {}
			proto.showSelector(() => ({ component: selector }))
			proto.showSelector(() => ({ component: other }))
			expect(resumeRemoteHostFor(selector)).toBeDefined()
			expect(resumeRemoteHostFor(other)).toBeUndefined()
		})

		it("the registered host starts a new session through the app", async () => {
			const selector = Object.create(SessionSelectorComponent.prototype) as object
			const handleClearCommand = vi.fn(async () => {})
			const app = { handleClearCommand, showSelector: proto.showSelector }
			app.showSelector = proto.showSelector
			proto.showSelector.call(app, () => ({ component: selector }))
			await resumeRemoteHostFor(selector)?.newSession()
			expect(handleClearCommand).toHaveBeenCalledOnce()
		})

		it("patches only once", () => {
			const patched = proto.showSelector
			applyResumeRemotePatch()
			expect(proto.showSelector).toBe(patched)
		})

		it("has no host for a selector that was never registered (e.g. --resume)", () => {
			expect(resumeRemoteHostFor({})).toBeUndefined()
			const standalone = {}
			registerResumeRemoteHost(standalone, { done: vi.fn(), newSession: async () => {} })
			expect(resumeRemoteHostFor(standalone)).toBeDefined()
		})
	})
})
