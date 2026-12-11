import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../../__mocks__/context.js"
import type { GitApp, GitClient, GitWaitResult } from "../git-connect/client.js"
import { type GitSignInDeps, runGitSignIn } from "./git-sign-in.js"
import { initialWizardState, type WizardState, withGitApps } from "./state.js"

const GITHUB: GitApp = { id: "gh", name: "Github", provider: "github", host: "github.com", state: "never" }
const GITLAB: GitApp = { id: "gl", name: "Gitlab", provider: "gitlab", host: "gitlab.com", state: "never" }
const URL_TEXT = "https://example.test/authorize?app=gh"

function harness(client: Partial<Pick<GitClient, "startLogin" | "waitForConnected">> = {}) {
	const { ui } = createContext()
	let state: WizardState = {
		...withGitApps(initialWizardState({ firstWorkspace: false, name: "p" }), {
			status: "loaded",
			apps: [GITHUB, GITLAB],
		}),
		stepIndex: 2,
		gitSignIn: { app: GITHUB, phase: "opening" },
	}
	const seen: WizardState[] = []
	const update = vi.fn((fn: (s: WizardState) => WizardState) => {
		state = fn(state)
		seen.push(state)
	})
	const open = vi.fn(async () => undefined)
	const deps: GitSignInDeps = {
		client: {
			startLogin: vi.fn(async () => ({ authorizeUri: URL_TEXT })),
			waitForConnected: vi.fn(async (): Promise<GitWaitResult> => "connected"),
			...client,
		},
		ui,
		open,
	}
	return { deps, ui, update, open, seen, state: () => state }
}

function notices(ui: GitSignInDeps["ui"], severity: string): string[] {
	return vi
		.mocked(ui.notify)
		.mock.calls.filter(([, s]) => s === severity)
		.map(([t]) => t)
}

beforeEach(() => {
	vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "")
})

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("runGitSignIn", () => {
	it("starts, opens the link, waits, then marks the app connected and says so", async () => {
		const h = harness()
		await runGitSignIn(h.deps, GITHUB, new AbortController().signal, h.update)
		expect(h.deps.client.startLogin).toHaveBeenCalledWith("gh", expect.any(AbortSignal))
		expect(h.open).toHaveBeenCalledWith(URL_TEXT)
		expect(h.seen[0]?.gitSignIn).toEqual({ app: GITHUB, phase: "waiting", url: URL_TEXT })
		expect(h.deps.client.waitForConnected).toHaveBeenCalledWith("gh", { signal: expect.any(AbortSignal) })
		const end = h.state()
		expect(end.gitSignIn).toBeUndefined()
		expect(end.git).toEqual({ status: "loaded", apps: [{ ...GITHUB, state: "connected" }, GITLAB] })
		// The cursor moves on to the next row that needs a sign-in.
		expect(end.gitCursor).toBe(1)
		expect(notices(h.ui, "info")).toEqual([`Opening Github in your browser: ${URL_TEXT}`, "Github connected."])
	})

	it("shows the link as text even when the browser does not open, and keeps waiting", async () => {
		const h = harness()
		h.open.mockRejectedValue(new Error("no display"))
		await runGitSignIn(h.deps, GITHUB, new AbortController().signal, h.update)
		expect(notices(h.ui, "warning")).toEqual([`Could not open your browser. Open this link yourself: ${URL_TEXT}`])
		expect(h.seen[0]?.gitSignIn).toMatchObject({ phase: "waiting", url: URL_TEXT })
		expect(h.state().git).toMatchObject({ apps: [{ state: "connected" }, GITLAB] })
	})

	it("a timeout clears the status and says to try again", async () => {
		const h = harness({ waitForConnected: vi.fn(async (): Promise<GitWaitResult> => "timeout") })
		await runGitSignIn(h.deps, GITHUB, new AbortController().signal, h.update)
		expect(h.state().gitSignIn).toBeUndefined()
		expect(h.state().gitMessage).toEqual({
			text: "Github sign-in did not finish in time. Try again.",
			severity: "warning",
		})
		expect(h.state().git).toMatchObject({ apps: [GITHUB, GITLAB] })
	})

	it("uses the app's name in the timeout for a GitLab app", async () => {
		const h = harness({ waitForConnected: vi.fn(async (): Promise<GitWaitResult> => "timeout") })
		await runGitSignIn(h.deps, GITLAB, new AbortController().signal, h.update)
		expect(h.state().gitMessage?.text).toBe("Gitlab sign-in did not finish in time. Try again.")
	})

	it("uses the app's name for an other app, in the notices and the timeout", async () => {
		const sentry: GitApp = { id: "se", name: "Sentry", provider: "other", host: "sentry.io", state: "never" }
		const ok = harness()
		await runGitSignIn(ok.deps, sentry, new AbortController().signal, ok.update)
		expect(notices(ok.ui, "info")).toEqual([`Opening Sentry in your browser: ${URL_TEXT}`, "Sentry connected."])
		const late = harness({ waitForConnected: vi.fn(async (): Promise<GitWaitResult> => "timeout") })
		await runGitSignIn(late.deps, sentry, new AbortController().signal, late.update)
		expect(late.state().gitMessage?.text).toBe("Sentry sign-in did not finish in time. Try again.")
	})

	it("a start error shows the client's message and stays in the step", async () => {
		const h = harness({ startLogin: vi.fn(async () => Promise.reject(new Error("This app no longer exists."))) })
		await runGitSignIn(h.deps, GITHUB, new AbortController().signal, h.update)
		expect(h.state().gitMessage).toEqual({
			text: "Could not start the Github sign-in: This app no longer exists.",
			severity: "error",
		})
		expect(h.state().gitSignIn).toBeUndefined()
		expect(h.state().stepIndex).toBe(2)
		expect(h.open).not.toHaveBeenCalled()
		expect(h.deps.client.waitForConnected).not.toHaveBeenCalled()
	})

	it("cancelled leaves the state alone and says nothing", async () => {
		const controller = new AbortController()
		const h = harness({
			waitForConnected: vi.fn(async (): Promise<GitWaitResult> => {
				controller.abort()
				return "cancelled"
			}),
		})
		await runGitSignIn(h.deps, GITHUB, controller.signal, h.update)
		expect(h.seen).toHaveLength(1)
		expect(notices(h.ui, "info")).toHaveLength(1)
	})

	it("aborted during start: no browser, no wait, no message", async () => {
		const controller = new AbortController()
		const h = harness({
			startLogin: vi.fn(async () => {
				controller.abort()
				throw new Error("aborted")
			}),
		})
		await runGitSignIn(h.deps, GITHUB, controller.signal, h.update)
		expect(h.update).not.toHaveBeenCalled()
		expect(h.open).not.toHaveBeenCalled()
		expect(h.deps.client.waitForConnected).not.toHaveBeenCalled()
	})

	it("aborted right after start: no browser and no wait", async () => {
		const controller = new AbortController()
		const h = harness({
			startLogin: vi.fn(async () => {
				controller.abort()
				return { authorizeUri: URL_TEXT }
			}),
		})
		await runGitSignIn(h.deps, GITHUB, controller.signal, h.update)
		expect(h.open).not.toHaveBeenCalled()
		expect(h.deps.client.waitForConnected).not.toHaveBeenCalled()
	})

	it("a connection that lands as the user presses Esc still shows as connected", async () => {
		const controller = new AbortController()
		const h = harness({
			waitForConnected: vi.fn(async (): Promise<GitWaitResult> => {
				controller.abort()
				return "connected"
			}),
		})
		await runGitSignIn(h.deps, GITHUB, controller.signal, h.update)
		expect(h.state().git).toMatchObject({ apps: [{ state: "connected" }, GITLAB] })
	})

	it("tells the caller about a connection, also when Esc came in the same moment", async () => {
		const h = harness()
		const onConnected = vi.fn()
		await runGitSignIn({ ...h.deps, onConnected }, GITHUB, new AbortController().signal, h.update)
		expect(onConnected).toHaveBeenCalledTimes(1)

		const controller = new AbortController()
		const late = harness({
			waitForConnected: vi.fn(async (): Promise<GitWaitResult> => {
				controller.abort()
				return "connected"
			}),
		})
		await runGitSignIn({ ...late.deps, onConnected }, GITHUB, controller.signal, late.update)
		expect(onConnected).toHaveBeenCalledTimes(2)
	})

	it.each(["timeout", "cancelled"] as const)("does not report a connection after %s", async (result) => {
		const h = harness({ waitForConnected: vi.fn(async (): Promise<GitWaitResult> => result) })
		const onConnected = vi.fn()
		await runGitSignIn({ ...h.deps, onConnected }, GITHUB, new AbortController().signal, h.update)
		expect(onConnected).not.toHaveBeenCalled()
	})

	it("does not report a connection when the sign-in cannot start", async () => {
		const h = harness({ startLogin: vi.fn(async () => Promise.reject(new Error("no"))) })
		const onConnected = vi.fn()
		await runGitSignIn({ ...h.deps, onConnected }, GITHUB, new AbortController().signal, h.update)
		expect(onConnected).not.toHaveBeenCalled()
	})

	it("a late connection of a cancelled run keeps a newer sign-in going", async () => {
		const controller = new AbortController()
		const h = harness({
			waitForConnected: vi.fn(async (): Promise<GitWaitResult> => {
				controller.abort()
				// The user pressed Esc and started GitLab meanwhile.
				h.update((s) => ({ ...s, gitSignIn: { app: GITLAB, phase: "opening" }, gitCursor: 1 }))
				return "connected"
			}),
		})
		await runGitSignIn(h.deps, GITHUB, controller.signal, h.update)
		expect(h.state().git).toMatchObject({ apps: [{ state: "connected" }, GITLAB] })
		expect(h.state().gitSignIn).toEqual({ app: GITLAB, phase: "opening" })
		expect(h.state().gitCursor).toBe(1)
	})
})
