import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { testTheme } from "../../__mocks__/theme.js"
import type { GitApp } from "../git-connect/client.js"
import { GIT_LOADING, GIT_NO_APPS, GIT_NOTE, GIT_PROMPT, gitAlreadyConnectedText, gitStep } from "./git-step.js"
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
		expect(out).toContain(GIT_PROMPT)
		expect(out).toContain(GIT_NOTE)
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
		expect(out).toMatch(/^ {2}Github-kimchi {2}✓ connected\n {6}github\.com$/m)
		expect(out).toMatch(/^ {2}Github {2}not connected\n {6}github\.com$/m)
		expect(out).toMatch(/^> Gitlab {2}reconnect\n {6}gitlab\.com$/m)
		expect(out).toMatch(/^ {2}Continue$/m)
	})

	it("shows each app as a title line with its status and a dim host line", () => {
		const lines = gitStep.render(onGit([GITHUB], { gitCursor: 1 }), testTheme, 120)
		const title = lines.findIndex((line) => stripTerminalSequences(line) === "  Github  not connected")
		expect(title).toBeGreaterThan(-1)
		expect(stripTerminalSequences(lines[title + 1] ?? "")).toBe("      github.com")
		expect(lines[title + 1]).toContain(testTheme.fg("dim", "github.com"))
	})

	it("shows Continue on one line", () => {
		const out = text(onGit([GITHUB], { gitCursor: 1 }))
		expect(out).toMatch(/^> Continue$/m)
		expect(out.trimEnd().endsWith("> Continue")).toBe(true)
	})

	it("lists other apps below GitHub and GitLab", () => {
		const out = text(onGit([GITHUB, GITLAB, SENTRY]))
		expect(out).toMatch(/^ {2}Sentry {2}not connected\n {6}sentry\.io$/m)
		expect(out.indexOf("Gitlab")).toBeLessThan(out.indexOf("Sentry"))
	})

	it("explains why to connect before create", () => {
		expect(GIT_PROMPT).toBe("Connect your accounts before you create the workspace.")
		expect(GIT_NOTE).toBe("A workspace only gets the tokens that exist when it is created.")
		expect(GIT_LOADING).toBe("Loading OAuth apps…")
	})

	it("shows the prompt, then the dim note, then a blank line", () => {
		const lines = gitStep.render(onGit([GITHUB]), testTheme, 120)
		expect(lines[0]).toBe(testTheme.fg("text", GIT_PROMPT))
		expect(lines[1]).toBe(testTheme.fg("dim", GIT_NOTE))
		expect(lines[2]).toBe("")
	})

	describe("scroll window", () => {
		const apps: GitApp[] = Array.from({ length: 7 }, (_, i) => ({
			id: `app-${i + 1}`,
			name: `App${i + 1}`,
			provider: "other",
			host: `host${i + 1}.example`,
			state: "never",
		}))

		it("shows 5 rows with Continue under the cursor and the 4-8 of 8 line", () => {
			const base = { ...initialWizardState({ firstWorkspace: false, name: "proj" }), stepIndex: GIT }
			const out = text(withGitApps(base, { status: "loaded", apps }))
			expect(out).toMatch(/^> Continue$/m)
			expect(out).toContain("4-8 of 8")
			for (const name of ["App4", "App5", "App6", "App7"]) expect(out).toMatch(new RegExp(`^ {2}${name} {2}`, "m"))
			for (const name of ["App1", "App2", "App3"]) expect(out).not.toContain(name)
		})

		it("shows 1-5 of 8 with the cursor on the first row", () => {
			const out = text(onGit(apps))
			expect(out).toContain("1-5 of 8")
			expect(out).toMatch(/^> App1 {2}not connected$/m)
			expect(out).toContain("App5")
			expect(out).not.toContain("App6")
			expect(out).not.toMatch(/Continue/)
		})

		it("moves the window up with the cursor", () => {
			const base = { ...initialWizardState({ firstWorkspace: false, name: "proj" }), stepIndex: GIT }
			let state = withGitApps(base, { status: "loaded", apps })
			for (let i = 0; i < 5; i++) state = press(state, up).state
			const out = text(state)
			expect(state.gitCursor).toBe(2)
			expect(out).toMatch(/^> App3 {2}not connected$/m)
			expect(out).toContain("1-5 of 8")
			expect(out).toContain("App1")
		})

		it("has no position line with 5 rows or fewer", () => {
			const out = text(onGit(apps.slice(0, 4)))
			expect(out).not.toMatch(/\d+-\d+ of \d+/)
			expect(out).toContain("App4")
			expect(out).toMatch(/^ {2}Continue$/m)
		})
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

	it("keeps the status visible at a tiny width", () => {
		const out = text(onGit([GITHUB]), 20)
		expect(out).toMatch(/^> .+ {2}not connected$/m)
		expect(out).toMatch(/^ {6}github\.com$/m)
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

	it("Enter on a second app of a connected host starts its sign-in", () => {
		const result = press(onGit([CONNECTED, GITHUB], { gitCursor: 1 }), enter)
		expect(result.effects).toEqual([{ kind: "git-sign-in", app: GITHUB }])
		expect(result.state.gitSignIn).toEqual({ app: GITHUB, phase: "opening" })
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
