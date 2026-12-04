import { InteractiveMode } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { applyPrototypeQuietStartup, isRemoteWorkspacePrototype } from "./remote-workspace-prototype-quiet.js"

// biome-ignore lint/suspicious/noExplicitAny: the protected upstream methods are private by design
const proto = InteractiveMode.prototype as any

/** Exercise the small guarded wrapper without constructing a complete upstream InteractiveMode. */
describe("quiet startup in the Remote Workspace prototype", () => {
	const tmuxCheck = vi.fn(async () => "tmux warning")
	const resources = vi.fn()
	let originalTmuxCheck: unknown
	let originalResources: unknown
	let originalPatched: unknown

	beforeEach(() => {
		originalTmuxCheck = proto.checkTmuxKeyboardSetup
		originalResources = proto.showLoadedResources
		originalPatched = proto.__kimchiPrototypeQuietStartupPatched
		proto.checkTmuxKeyboardSetup = tmuxCheck
		proto.showLoadedResources = resources
		delete proto.__kimchiPrototypeQuietStartupPatched
		tmuxCheck.mockClear()
		resources.mockClear()
		vi.unstubAllEnvs()
		applyPrototypeQuietStartup()
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		proto.checkTmuxKeyboardSetup = originalTmuxCheck
		proto.showLoadedResources = originalResources
		proto.__kimchiPrototypeQuietStartupPatched = originalPatched
	})

	it("only enables for a prototype-specific environment, not for a normal Kimchi session", () => {
		expect(isRemoteWorkspacePrototype()).toBe(false)
		vi.stubEnv("KIMCHI_REMOTE_PROTOTYPE_PREFS", "/tmp/demo/preferences.json")
		expect(isRemoteWorkspacePrototype()).toBe(true)
	})

	it("suppresses the demo's tmux warning but keeps the original behavior outside it", async () => {
		vi.stubEnv("KIMCHI_REMOTE_PROTOTYPE_ACCOUNT", "/tmp/demo/account.json")
		await expect(proto.checkTmuxKeyboardSetup()).resolves.toBeUndefined()
		expect(tmuxCheck).not.toHaveBeenCalled()
		vi.unstubAllEnvs()
		await expect(proto.checkTmuxKeyboardSetup()).resolves.toBe("tmux warning")
		expect(tmuxCheck).toHaveBeenCalledOnce()
	})

	it("hides incidental quiet-startup skill diagnostics, including when a caller requested them", () => {
		vi.stubEnv("KIMCHI_REMOTE_PROTOTYPE_FOLDER", "/tmp/demo/folder.json")
		proto.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true })
		expect(resources).toHaveBeenCalledWith({ force: false, showDiagnosticsWhenQuiet: false })
	})

	it("preserves deliberately verbose diagnostics", () => {
		vi.stubEnv("KIMCHI_REMOTE_PROTOTYPE_FOLDER", "/tmp/demo/folder.json")
		proto.showLoadedResources({ force: true, showDiagnosticsWhenQuiet: true })
		// Upstream still uses force to render them, but the demo wrapper does not claim to alter the listing.
		expect(resources).toHaveBeenCalledWith({ force: true, showDiagnosticsWhenQuiet: false })
	})

	it("does not filter other warnings or change behavior without the prototype environment", () => {
		proto.showLoadedResources({ showDiagnosticsWhenQuiet: true })
		expect(resources).toHaveBeenCalledWith({ showDiagnosticsWhenQuiet: true })
	})
})
