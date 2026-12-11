import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { testTheme } from "../../__mocks__/theme.js"
import type { GitApp } from "../git-connect/client.js"
import { GIT_LOADING, GIT_NO_APPS, GIT_PROMPT, gitAlreadyConnectedText, gitStep } from "./git-step.js"
import {
	initialWizardState,
	reduceWizard,
	type WizardKey,
	type WizardResult,
	type WizardState,
	withGitApps,
} from "./state.js"
import { WIZARD_STEPS } from "./steps.js"

const GIT = 2
const CREDENTIALS = 3

const GITHUB: GitApp = { id: "gh", name: "Github", provider: "github", host: "github.com", state: "never" }
const GITLAB: GitApp = { id: "gl", name: "Gitlab", provider: "gitlab", host: "gitlab.com", state: "disconnected" }
const SENTRY: GitApp = { id: "se", name: "Sentry", provider: "other", host: "sentry.io", state: "never" }
const CONNECTED: GitApp = {
	id: "gh2",
	name: "Github-kimchi",
	provider: "github",
	host: "github.com",
	state: "connected",
}

function onGit(apps: GitApp[] | undefined, overrides: Partial<WizardState> = {}): WizardState {
	const base = { ...initialWizardState({ firstWorkspace: false, name: "proj" }), stepIndex: GIT }
	const loaded = apps ? withGitApps(base, { status: "loaded", apps }) : base
	// The key tests start on the first row; the real start row has its own test.
	return { ...loaded, gitCursor: 0, ...overrides }
}

function press(state: WizardState, ...keys: WizardKey[]): WizardResult {
	let result: WizardResult = { state, effects: [] }
	for (const key of keys) result = reduceWizard(result.state, key, WIZARD_STEPS)
	return result
}

function text(state: WizardState, width = 120): string {
	return gitStep.render(state, testTheme, width).map(stripTerminalSequences).join("\n")
}

const up: WizardKey = { kind: "up" }
const down: WizardKey = { kind: "down" }
const enter: WizardKey = { kind: "enter" }
const esc: WizardKey = { kind: "escape" }
const next: WizardKey = { kind: "next" }
const prev: WizardKey = { kind: "prev" }

describe("git step render", () => {
	it("shows the prompt and Loading while the apps load, with Continue", () => {
		const out = text(onGit(undefined))
		expect(out.replace(/\n/g, " ")).toContain(GIT_PROMPT)
		expect(out).toContain(GIT_LOADING)
		expect(out).toContain("> Continue")
	})

	it("shows a load error and Continue", () => {
		const out = text(withGitApps(onGit(undefined), { status: "failed", message: "HTTP 500" }))
		expect(out).toContain("Could not load OAuth apps: HTTP 500")
		expect(out).toContain("> Continue")
	})

	it("tells the user to ask an admin when the org has no OAuth app", () => {
		const out = text(onGit([]))
		expect(GIT_NO_APPS).toBe(
			"Your organization has no OAuth apps yet. Ask an admin to add one in Kimchi Console → Connectors.",
		)
		expect(out.replace(/\n/g, " ")).toContain(GIT_NO_APPS)
		expect(out).toContain("> Continue")
	})

	it("lists the apps with their status and marks the selected one", () => {
		const out = text(onGit([CONNECTED, GITHUB, GITLAB], { gitCursor: 2 }))
		expect(out).toMatch(/^ {2}Github-kimchi · github\.com {2}✓ connected$/m)
		expect(out).toMatch(/^ {2}Github · github\.com {2}not needed$/m)
		expect(out).toMatch(/^> Gitlab · gitlab\.com {2}reconnect$/m)
		expect(out).toMatch(/^ {2}Continue$/m)
	})

	it("lists other apps below GitHub and GitLab", () => {
		const out = text(onGit([GITHUB, GITLAB, SENTRY]))
		expect(out).toMatch(/^ {2}Sentry · sentry\.io {2}not connected$/m)
		expect(out.indexOf("Gitlab · gitlab.com")).toBeLessThan(out.indexOf("Sentry · sentry.io"))
	})

	it("explains why to connect before create", () => {
		expect(GIT_PROMPT).toBe(
			"Connect your accounts before you create the workspace. A workspace only gets the tokens that exist when it is created.",
		)
		expect(GIT_LOADING).toBe("Loading OAuth apps…")
	})

	it("shows Opening while the sign-in starts", () => {
		const out = text(onGit([GITHUB], { gitSignIn: { app: GITHUB, phase: "opening" } }))
		expect(out).toContain("Opening Github in your browser…")
	})

	it("shows Waiting with Esc and the whole link while waiting", () => {
		const url = `https://example.test/authorize?app=gh&${"x".repeat(150)}`
		const out = text(onGit([GITHUB], { gitSignIn: { app: GITHUB, phase: "waiting", url } }), 60)
		expect(out.replace(/\n/g, " ")).toContain(
			"Waiting for Github in the browser. Come back here when you're done. (Esc to cancel)",
		)
		expect(out.replace(/\n/g, "")).toContain(url)
	})

	it("uses the app's name in the texts for a GitLab app", () => {
		expect(text(onGit([GITLAB], { gitSignIn: { app: GITLAB, phase: "opening" } }))).toContain(
			"Opening Gitlab in your browser…",
		)
	})

	it("uses the app's name in the texts for an other app", () => {
		expect(text(onGit([SENTRY], { gitSignIn: { app: SENTRY, phase: "opening" } }))).toContain(
			"Opening Sentry in your browser…",
		)
		const url = "https://sentry.io/oauth/authorize"
		expect(text(onGit([SENTRY], { gitSignIn: { app: SENTRY, phase: "waiting", url } }))).toContain(
			"Waiting for Sentry in the browser.",
		)
	})

	it("shows the last sign-in message", () => {
		const out = text(
			onGit([GITHUB], {
				gitMessage: { text: "GitHub sign-in did not finish in time. Try again.", severity: "warning" },
			}),
		)
		expect(out).toContain("GitHub sign-in did not finish in time. Try again.")
	})

	it.each([1, 10, 30])("never exceeds width %i", (width) => {
		const long: GitApp = { ...GITHUB, name: "n".repeat(100) }
		const state = onGit([long, GITLAB], {
			gitSignIn: { app: long, phase: "waiting", url: `https://example.test/${"u".repeat(100)}` },
		})
		for (const line of gitStep.render(state, testTheme, width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
	})

	it("keeps the status visible when the name is long", () => {
		const long: GitApp = { ...GITHUB, name: "n".repeat(100) }
		expect(text(onGit([long]), 40)).toMatch(/not connected$/m)
	})
})

describe("git step keys", () => {
	it("is optional and complete once any host is connected", () => {
		expect(gitStep.required).toBe(false)
		expect(gitStep.isComplete(onGit(undefined))).toBe(false)
		expect(gitStep.isComplete(onGit([GITHUB]))).toBe(false)
		expect(gitStep.isComplete(onGit([GITHUB, CONNECTED]))).toBe(true)
	})

	it("moves the cursor within the rows", () => {
		const state = onGit([GITHUB, GITLAB])
		expect(press(state, down, down, down).state.gitCursor).toBe(2)
		expect(press(state, down, up, up).state.gitCursor).toBe(0)
	})

	it("Enter on a not connected row starts the sign-in", () => {
		const result = press(onGit([GITHUB]), enter)
		expect(result.effects).toEqual([{ kind: "git-sign-in", app: GITHUB }])
		expect(result.state.gitSignIn).toEqual({ app: GITHUB, phase: "opening" })
		expect(result.state.stepIndex).toBe(GIT)
	})

	it("Enter on a reconnect row starts the sign-in and clears an old message", () => {
		const state = onGit([GITLAB], { gitMessage: { text: "old", severity: "warning" } })
		const result = press(state, enter)
		expect(result.effects).toEqual([{ kind: "git-sign-in", app: GITLAB }])
		expect(result.state.gitMessage).toBeUndefined()
	})

	it("Enter on a connected row says it is already connected", () => {
		const state = onGit([CONNECTED, GITHUB], { gitCursor: 0 })
		const result = press(state, enter)
		expect(result.effects).toEqual([])
		expect(result.state.gitSignIn).toBeUndefined()
		expect(result.state.stepIndex).toBe(GIT)
		expect(result.state.gitMessage).toEqual({ text: "Github-kimchi is already connected.", severity: "info" })
		expect(gitAlreadyConnectedText("Sentry")).toBe("Sentry is already connected.")
	})

	it("Enter on a not needed row does nothing", () => {
		const notNeeded = onGit([CONNECTED, GITHUB], { gitCursor: 1 })
		expect(press(notNeeded, enter)).toEqual({ state: notNeeded, effects: [] })
	})

	it("shows the already connected message on the tab", () => {
		const state = press(onGit([CONNECTED, GITHUB], { gitCursor: 0 }), enter).state
		expect(text(state)).toContain("Github-kimchi is already connected.")
	})

	it("moving the cursor clears the already connected message", () => {
		const state = press(onGit([CONNECTED, GITHUB], { gitCursor: 0 }), enter).state
		expect(press(state, down).state.gitMessage).toBeUndefined()
		expect(press(state, up).state.gitMessage).toBeUndefined()
	})

	it("moving the cursor keeps a timeout or error message", () => {
		for (const severity of ["warning", "error"] as const) {
			const state = onGit([GITHUB, GITLAB], { gitMessage: { text: "timed out", severity } })
			expect(press(state, down).state.gitMessage).toEqual({ text: "timed out", severity })
		}
	})

	it("Enter on Continue goes to Credentials", () => {
		expect(press(onGit([GITHUB], { gitCursor: 1 }), enter).state.stepIndex).toBe(CREDENTIALS)
		expect(press(onGit([]), enter).state.stepIndex).toBe(CREDENTIALS)
		expect(press(onGit(undefined), enter).state.stepIndex).toBe(CREDENTIALS)
	})

	it("Enter goes on without a sign-in when the apps just loaded", () => {
		const base = { ...initialWizardState({ firstWorkspace: false, name: "proj" }), stepIndex: GIT }
		const result = press(withGitApps(base, { status: "loaded", apps: [GITHUB, GITLAB] }), enter)
		expect(result.effects).toEqual([])
		expect(result.state.stepIndex).toBe(CREDENTIALS)
	})

	it("Esc without a sign-in cancels the wizard", () => {
		expect(press(onGit([GITHUB]), esc).effects).toEqual([{ kind: "cancel" }])
	})

	describe("while signing in", () => {
		const signingIn = () => press(onGit([GITHUB, GITLAB]), enter).state

		it("Esc cancels the wait only and stays in the step", () => {
			const result = press(signingIn(), esc)
			expect(result.effects).toEqual([{ kind: "git-cancel-sign-in" }])
			expect(result.state.gitSignIn).toBeUndefined()
			expect(result.state.stepIndex).toBe(GIT)
		})

		it("ignores every other key", () => {
			const state = signingIn()
			for (const key of [up, down, enter, next, prev, { kind: "text", text: "x" } as const]) {
				expect(press(state, key)).toEqual({ state, effects: [] })
			}
		})

		it("ignores keys while waiting too", () => {
			const state = { ...signingIn(), gitSignIn: { app: GITHUB, phase: "waiting" as const, url: "https://x.test" } }
			expect(press(state, next, enter, down)).toEqual({ state, effects: [] })
		})
	})
})
