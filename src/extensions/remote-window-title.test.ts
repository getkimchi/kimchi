import { InteractiveMode } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import {
	applyRemoteWindowTitlePatch,
	applyWindowTitle,
	buildWindowTitle,
	REMOTE_TITLE_ICON,
	remoteWindowTitle,
	sanitizeTitle,
} from "./remote-window-title.js"
import {
	clearRemoteWorkspacePresentation,
	onRemoteWorkspacePresentationChange,
	setRemoteWorkspacePresentation,
} from "./remote-workspace-prototype-context.js"

const remote = { workspaceName: "storefront-redesign", templateName: "team-frontend" }

describe("window title while remote", () => {
	beforeEach(() => clearRemoteWorkspacePresentation())
	afterEach(() => clearRemoteWorkspacePresentation())

	describe("buildWindowTitle", () => {
		it("matches upstream's title when local: no cloud", () => {
			expect(buildWindowTitle(undefined, "/work/shop")).toBe("kimchi - shop")
			expect(buildWindowTitle("fix tests", "/work/shop")).toBe("kimchi - fix tests - shop")
		})

		it("remote with a repo: kimchi - cloud Remote - branch - the folder on the workspace", () => {
			setRemoteWorkspacePresentation({ ...remote, repoFolder: "shop", branch: "main" })
			expect(buildWindowTitle(undefined, "/work/shop")).toBe(`kimchi - ${REMOTE_TITLE_ICON} Remote - main - ~/shop`)
		})

		it("remote worktree: the directory is the worktree folder", () => {
			setRemoteWorkspacePresentation({ ...remote, repoFolder: "shop", branch: "feature/checkout", worktree: true })
			expect(buildWindowTitle(undefined, "/work/shop")).toBe(
				`kimchi - ${REMOTE_TITLE_ICON} Remote - feature/checkout - ~/shop-feature-checkout`,
			)
		})

		it("remote in the home folder: no branch, directory is ~", () => {
			setRemoteWorkspacePresentation({ ...remote, startsInHome: true })
			expect(buildWindowTitle(undefined, "/work/shop")).toBe(`kimchi - ${REMOTE_TITLE_ICON} Remote - ~`)
		})

		it("remote in an empty folder: no branch, directory is the empty sandbox folder", () => {
			setRemoteWorkspacePresentation({ ...remote, emptyFolder: "notes" })
			expect(buildWindowTitle(undefined, "/work/shop")).toBe(
				`kimchi - ${REMOTE_TITLE_ICON} Remote - ~/sandbox/kimchi-studio/notes`,
			)
		})

		it("uses the directory on the workspace, never the local folder", () => {
			setRemoteWorkspacePresentation({ ...remote, repoFolder: "shop", branch: "main" })
			expect(buildWindowTitle(undefined, "/Users/me/Documents/secret-client-project")).not.toContain(
				"secret-client-project",
			)
		})

		it("shows a repo's master as main, like the rest of the Remote flow", () => {
			setRemoteWorkspacePresentation({ ...remote, repoFolder: "shop", branch: "master" })
			expect(buildWindowTitle(undefined, "/work/shop")).toBe(`kimchi - ${REMOTE_TITLE_ICON} Remote - main - ~/shop`)
		})

		it("puts the session name after Remote when there is one", () => {
			setRemoteWorkspacePresentation({ ...remote, repoFolder: "shop", branch: "main" })
			expect(buildWindowTitle("fix tests", "/work/shop")).toBe(
				`kimchi - ${REMOTE_TITLE_ICON} Remote - fix tests - main - ~/shop`,
			)
		})

		it("uses the colour cloud emoji, which the title bar draws as a picture", () => {
			expect(REMOTE_TITLE_ICON).toBe("☁️")
		})
	})

	describe("sanitizeTitle", () => {
		it("replaces C0 and C1 control characters and leaves ordinary text, emoji and accents alone", () => {
			expect(sanitizeTitle("a\u001bb\u0007c\u0085d\u007fe")).toBe("a b c d e")
			expect(sanitizeTitle("fix tests ☁️ café")).toBe("fix tests ☁️ café")
		})
	})

	describe("applyWindowTitle", () => {
		it("sets the title through the UI", () => {
			const ctx = createCommandContext()
			applyWindowTitle(ctx, "fix tests")
			expect(ctx.ui.setTitle).toHaveBeenCalledWith("kimchi - fix tests - tmp")
		})

		it("strips control characters so a session name cannot inject terminal escape sequences", () => {
			const ctx = createCommandContext()
			applyWindowTitle(ctx, "a\u001b]0;evil\u0007b")
			const title = vi.mocked(ctx.ui.setTitle).mock.calls[0]?.[0] ?? ""
			expect(Array.from(title).some((char) => (char.codePointAt(0) ?? 0) < 0x20)).toBe(false)
			expect(title).toContain("a")
			expect(title).toContain("evil")
		})

		it("does nothing without a UI", () => {
			const ctx = createCommandContext()
			;(ctx as { hasUI: boolean }).hasUI = false
			applyWindowTitle(ctx, undefined)
			expect(ctx.ui.setTitle).not.toHaveBeenCalled()
		})
	})

	describe("following the session", () => {
		function wire(sessionName: string | undefined = undefined) {
			const api = createExtensionApi()
			remoteWindowTitle(api.api, onRemoteWorkspacePresentationChange)
			const ctx = createCommandContext()
			ctx.sessionManager.getSessionName = vi.fn(() => sessionName) as never
			return { api, ctx }
		}

		it("sets the title when a session starts, with the cloud if it starts remote", async () => {
			setRemoteWorkspacePresentation(remote)
			const { api, ctx } = wire()
			await api.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			expect(ctx.ui.setTitle).toHaveBeenLastCalledWith(`kimchi - ${REMOTE_TITLE_ICON} Remote - ~`)
		})

		it("adds the cloud when the session switches to remote (ctrl+e), and removes it when it switches back", async () => {
			const { api, ctx } = wire()
			await api.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			expect(ctx.ui.setTitle).toHaveBeenLastCalledWith("kimchi - tmp")
			setRemoteWorkspacePresentation(remote, false)
			expect(ctx.ui.setTitle).toHaveBeenLastCalledWith(`kimchi - ${REMOTE_TITLE_ICON} Remote - ~`)
			clearRemoteWorkspacePresentation()
			expect(ctx.ui.setTitle).toHaveBeenLastCalledWith("kimchi - tmp")
		})

		it("keeps the cloud when the session is renamed, which makes upstream rewrite the title", async () => {
			setRemoteWorkspacePresentation(remote)
			const { api, ctx } = wire()
			await api.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			await api.emit("session_info_changed", { type: "session_info_changed", name: "fix tests" }, ctx)
			expect(ctx.ui.setTitle).toHaveBeenLastCalledWith(`kimchi - ${REMOTE_TITLE_ICON} Remote - fix tests - ~`)
		})

		it("stops updating after the session shuts down", async () => {
			const { api, ctx } = wire()
			await api.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			await api.emit("session_shutdown", { type: "session_shutdown" }, ctx)
			vi.mocked(ctx.ui.setTitle).mockClear()
			setRemoteWorkspacePresentation(remote, false)
			expect(ctx.ui.setTitle).not.toHaveBeenCalled()
		})
	})

	describe("surviving upstream's own title repaints", () => {
		type Proto = { updateTerminalTitle: () => void; __kimchiRemoteTitlePatched?: boolean }
		const proto = InteractiveMode.prototype as unknown as Proto
		let original: Proto["updateTerminalTitle"]
		let flag: boolean | undefined
		const setTitle = vi.fn()
		const instance = {
			sessionManager: { getCwd: () => "/work/shop", getSessionName: () => "fix tests" },
			ui: { terminal: { setTitle } },
		}

		beforeEach(() => {
			original = proto.updateTerminalTitle
			flag = proto.__kimchiRemoteTitlePatched
			proto.__kimchiRemoteTitlePatched = undefined
			proto.updateTerminalTitle = vi.fn(function (this: typeof instance) {
				this.ui.terminal.setTitle("kimchi - fix tests - shop")
			})
			setTitle.mockClear()
			applyRemoteWindowTitlePatch()
		})
		afterEach(() => {
			proto.updateTerminalTitle = original
			proto.__kimchiRemoteTitlePatched = flag
		})

		it("leaves upstream's title alone when local", () => {
			proto.updateTerminalTitle.call(instance)
			expect(setTitle).toHaveBeenCalledWith("kimchi - fix tests - shop")
		})

		it("puts the cloud on every repaint while remote, instead of being overwritten by upstream's plain title", () => {
			setRemoteWorkspacePresentation(remote)
			proto.updateTerminalTitle.call(instance)
			proto.updateTerminalTitle.call(instance)
			expect(setTitle).toHaveBeenCalledTimes(2)
			for (const [title] of setTitle.mock.calls)
				expect(title).toBe(`kimchi - ${REMOTE_TITLE_ICON} Remote - fix tests - ~`)
		})

		it("falls back to upstream's title if the session cannot be read", () => {
			setRemoteWorkspacePresentation(remote)
			const broken = {
				...instance,
				sessionManager: {
					getCwd: () => {
						throw new Error("gone")
					},
					getSessionName: () => undefined,
				},
			}
			expect(() => proto.updateTerminalTitle.call(broken)).not.toThrow()
			expect(setTitle).toHaveBeenCalledWith("kimchi - fix tests - shop")
		})

		it("patches only once", () => {
			const patched = proto.updateTerminalTitle
			applyRemoteWindowTitlePatch()
			expect(proto.updateTerminalTitle).toBe(patched)
		})
	})
})
