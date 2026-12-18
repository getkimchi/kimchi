import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { testTheme } from "../../__mocks__/theme.js"
import type { GitApp } from "../git-connect/client.js"
import {
	GIT_CONNECTED_NOTE,
	GIT_CONTINUE_ROW,
	GIT_LOADING,
	GIT_NO_APPS,
	GIT_NOTE,
	GIT_PROMPT,
	gitStep,
} from "./git-step.js"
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

	it("colors the selected Continue row with the accent, as on Credentials", () => {
		const selected = gitStep.render(onGit([GITHUB], { gitCursor: 1 }), testTheme, 120)
		expect(selected).toContain(`${testTheme.fg("accent", "> ")}${testTheme.fg("accent", GIT_CONTINUE_ROW)}`)
		const unselected = gitStep.render(onGit([GITHUB], { gitCursor: 0 }), testTheme, 120)
		expect(unselected).toContain(`  ${GIT_CONTINUE_ROW}`)
		expect(unselected.join("\n")).not.toContain(testTheme.fg("accent", GIT_CONTINUE_ROW))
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

		it("shows 5 rows with Continue under the cursor and the 4-7 of 7 line", () => {
			const base = { ...initialWizardState({ firstWorkspace: false, name: "proj" }), stepIndex: GIT }
			const out = text(withGitApps(base, { status: "loaded", apps }))
			expect(out).toMatch(/^> Continue$/m)
			expect(out).toContain("4-7 of 7")
			expect(out).not.toContain("of 8")
			for (const name of ["App4", "App5", "App6", "App7"]) expect(out).toMatch(new RegExp(`^ {2}${name} {2}`, "m"))
			for (const name of ["App1", "App2", "App3"]) expect(out).not.toContain(name)
		})

		it("shows 1-5 of 7 with the cursor on the first row", () => {
			const out = text(onGit(apps))
			expect(out).toContain("1-5 of 7")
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
			expect(out).toContain("1-5 of 7")
			expect(out).toContain("App1")
		})

		it("counts only the apps when the window ends on Continue with 5 apps", () => {
			const out = text(onGit(apps.slice(0, 5), { gitCursor: 5 }))
			expect(out).toMatch(/^> Continue$/m)
			expect(out).toContain("2-5 of 5")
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

	it("keeps the whole title and cuts the status at width 20", () => {
		const out = text(onGit([GITHUB]), 20)
		expect(out).toMatch(/^> Github {2}not con\.\.\.$/m)
		expect(out).toMatch(/^ {6}github\.com$/m)
	})

	it("keeps the first characters of a long title at tiny widths", () => {
		const long: GitApp = { ...GITHUB, name: "Production-github-app" }
		expect(text(onGit([long]), 20)).toMatch(/^> Pro\.\.\. {2}not con\.\.\.$/m)
		expect(text(onGit([long]), 12)).toMatch(/^> Pro\.\.\.$/m)
		expect(text(onGit([long]), 6)).toMatch(/^> P\.\.\.$/m)
	})

	it("drops the status when only dots of it would fit", () => {
		expect(text(onGit([GITHUB]), 12)).toMatch(/^> Github$/m)
		expect(text(onGit([GITHUB]), 13)).toMatch(/^> Github$/m)
		expect(text(onGit([GITHUB]), 14)).toMatch(/^> Github {2}n\.\.\.$/m)
	})

	it("keeps a short title whole at a tiny width", () => {
		const short: GitApp = { ...GITHUB, name: "GH" }
		expect(text(onGit([short]), 6)).toMatch(/^> GH$/m)
	})

	it.each([20, 12, 6])("fits every line in width %i and does not throw", (width) => {
		const long: GitApp = { ...GITHUB, name: "Production-github-app" }
		const states = [
			onGit([long, CONNECTED, GITLAB]),
			onGit([long, CONNECTED, GITLAB], { gitCursor: 1 }),
			onGit([long, CONNECTED, GITLAB], { gitCursor: 3 }),
		]
		for (const state of states) {
			for (const line of gitStep.render(state, testTheme, width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		}
	})

	it("shows the same rows at 80 columns as before the tiny-width rule", () => {
		const long: GitApp = { ...GITHUB, name: "n".repeat(100) }
		const out = text(onGit([CONNECTED, GITHUB, GITLAB, long], { gitCursor: 2 }), 80)
		expect(out).toMatch(/^ {2}Github-kimchi {2}✓ connected$/m)
		expect(out).toMatch(/^ {2}Github {2}not connected$/m)
		expect(out).toMatch(/^> Gitlab {2}reconnect$/m)
		// The old rule gave the title 80 - 4 - 13 columns.
		expect(out).toMatch(new RegExp(`^ {2}${"n".repeat(60)}\\.\\.\\. {2}not connected$`, "m"))
	})

	describe("the last line", () => {
		const lastLines = (state: WizardState) => gitStep.render(state, testTheme, 120).slice(-2)

		it("shows the dim console note on a connected row", () => {
			const lines = lastLines(onGit([CONNECTED, GITHUB], { gitCursor: 0 }))
			expect(GIT_CONNECTED_NOTE).toBe("To use a different account, disconnect the app in the Kimchi console first.")
			expect(lines).toEqual(["", testTheme.fg("dim", GIT_CONNECTED_NOTE)])
		})

		it.each([
			["a not connected row", 1],
			["a reconnect row", 2],
			["the Continue row", 3],
		])("is empty on %s", (_label, gitCursor) => {
			const state = onGit([CONNECTED, GITHUB, GITLAB], { gitCursor })
			expect(lastLines(state)).toEqual(["", ""])
			expect(text(state)).not.toContain(GIT_CONNECTED_NOTE)
		})

		it("shows a sign-in message in place of the note", () => {
			const gitMessage = { text: "Github sign-in did not finish in time. Try again.", severity: "warning" as const }
			const state = onGit([CONNECTED, GITHUB], { gitCursor: 0, gitMessage })
			expect(lastLines(state)).toEqual(["", testTheme.fg("warning", gitMessage.text)])
			expect(text(state)).not.toContain(GIT_CONNECTED_NOTE)
		})

		it("shows the sign-in text in place of the note and adds no line", () => {
			const state = onGit([CONNECTED, GITHUB], { gitCursor: 0, gitSignIn: { app: GITHUB, phase: "opening" } })
			const out = text(state)
			expect(out).not.toContain(GIT_CONNECTED_NOTE)
			expect(out.trimEnd().endsWith("Opening Github in your browser…")).toBe(true)
		})

		it("keeps the step height as the cursor moves between rows", () => {
			const apps = [CONNECTED, GITHUB, GITLAB]
			const heights = [0, 1, 2, 3].map((gitCursor) => gitStep.render(onGit(apps, { gitCursor }), testTheme, 80).length)
			expect(new Set(heights).size).toBe(1)
		})

		it("wraps the note at a narrow width", () => {
			const out = text(onGit([CONNECTED], { gitCursor: 0 }), 30)
			expect(out.replace(/\n/g, " ")).toContain(GIT_CONNECTED_NOTE)
		})

		it("has no slot without listed apps", () => {
			for (const state of [onGit(undefined), onGit([])]) {
				expect(text(state).trimEnd().endsWith("> Continue")).toBe(true)
				expect(gitStep.render(state, testTheme, 120).at(-1)).not.toBe("")
			}
		})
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

	it("Enter on a connected row does nothing", () => {
		const state = onGit([CONNECTED, GITHUB], { gitCursor: 0 })
		expect(press(state, enter)).toEqual({ state, effects: [] })
	})

	it("Enter on a second app of a connected host starts its sign-in", () => {
		const result = press(onGit([CONNECTED, GITHUB], { gitCursor: 1 }), enter)
		expect(result.effects).toEqual([{ kind: "git-sign-in", app: GITHUB }])
		expect(result.state.gitSignIn).toEqual({ app: GITHUB, phase: "opening" })
	})

	it("shows the console note on the tab, before and after Enter on a connected row", () => {
		const state = onGit([CONNECTED, GITHUB], { gitCursor: 0 })
		expect(text(state)).toContain(GIT_CONNECTED_NOTE)
		expect(text(press(state, enter).state)).toContain(GIT_CONNECTED_NOTE)
		expect(text(state)).not.toContain("is already connected")
	})

	it("moving the cursor away from a connected row hides the console note", () => {
		const state = onGit([GITHUB, CONNECTED, GITLAB], { gitCursor: 1 })
		expect(text(press(state, down).state)).not.toContain(GIT_CONNECTED_NOTE)
		expect(text(press(state, up).state)).not.toContain(GIT_CONNECTED_NOTE)
		expect(text(press(state, up, down).state)).toContain(GIT_CONNECTED_NOTE)
	})

	it("moving the cursor clears an info message", () => {
		const state = onGit([GITHUB, GITLAB], { gitMessage: { text: "note", severity: "info" } })
		expect(press(state, down).state.gitMessage).toBeUndefined()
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
