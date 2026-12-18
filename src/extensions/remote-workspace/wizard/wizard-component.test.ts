import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import type { WorkspaceTemplateSummary } from "../../../sandbox/cloud/types.js"
import { testTheme } from "../../__mocks__/theme.js"
import type { GitApp } from "../git-connect/client.js"
import {
	type CredentialRow,
	type GitAppsState,
	initialWizardState,
	type WizardState,
	withCredentials,
	withTemplates,
} from "./state.js"
import { templateSizeText, WIZARD_STEPS } from "./steps.js"
import {
	CONNECTED_HELP,
	CONNECTIONS_HELP,
	createWizardComponent,
	decodeWizardKey,
	renderWizard,
	SIGN_IN_HELP,
	WIZARD_HELP,
	type WizardComponentOptions,
	wizardHelp,
} from "./wizard-component.js"

const BIG: WorkspaceTemplateSummary = {
	id: "t-1",
	name: "python-large",
	description: "Python with a lot of memory for data work",
	spec: { resources: { cpu: "4", memory: "8Gi", pvcSize: "50Gi" } },
}
const PLAIN: WorkspaceTemplateSummary = { id: "t-2", name: "plain", description: "" }
const GITHUB: GitApp = { id: "gh", name: "Github", provider: "github", host: "github.com", state: "never" }
const GITLAB: GitApp = { id: "gl", name: "Gitlab", provider: "gitlab", host: "gitlab.com", state: "never" }
const SENTRY: GitApp = { id: "se", name: "Sentry", provider: "other", host: "sentry.io", state: "never" }

function state(overrides: Partial<WizardState> = {}): WizardState {
	const base = initialWizardState({ firstWorkspace: false, name: "proj" })
	return { ...withTemplates(base, { status: "loaded", items: [BIG, PLAIN] }), ...overrides }
}

function text(s: WizardState, width = 100): string {
	return renderWizard(s, WIZARD_STEPS, testTheme, width).map(stripTerminalSequences).join("\n")
}

describe("renderWizard", () => {
	it("titles the wizard by firstWorkspace", () => {
		expect(text(state({ title: initialWizardState({ firstWorkspace: true, name: "" }).title }))).toContain(
			"Create your first workspace",
		)
		expect(text(state())).toContain("Create a workspace")
	})

	it("shows done and open boxes on the tabs and the Create tab label", () => {
		const out = text(state({ template: { kind: "default" } }))
		expect(out).toContain("← ")
		expect(out).toContain("■ Name")
		expect(out).toContain("■ Template")
		expect(out).toContain("□ Connections")
		expect(out).toContain("□ Credentials")
		expect(out).toMatch(/□ Credentials {3}Create {2}→/)
		expect(out).not.toContain("✓")
		expect(out).not.toContain("Create workspace")
		expect(out).toContain(" →")
		expect(text(state({ name: "" }))).toContain("□ Name")
	})

	it("labels the Create tab without a marker when it is active", () => {
		const tabs = text(state({ stepIndex: 4 }))
			.split("\n")
			.find((l) => l.includes("Credentials"))
		expect(tabs).toMatch(/Credentials {3}Create {2}→/)
		expect(tabs).not.toMatch(/[✓■□] Create/)
	})

	it("shows the help line", () => {
		expect(text(state())).toContain(WIZARD_HELP)
	})

	describe("the connections step", () => {
		const apps: GitApp[] = Array.from({ length: 7 }, (_, i) => ({
			id: `app-${i + 1}`,
			name: `App${i + 1}`,
			provider: "other",
			host: `host${i + 1}.example`,
			state: "never",
		}))

		it.each([
			["a full window", {}],
			[
				"a full window during a sign-in",
				// A real authorize link with client id, redirect and state is about 250 characters.
				{
					gitSignIn: {
						app: GITHUB,
						phase: "waiting" as const,
						url: `https://github.com/login/oauth/authorize?${"x".repeat(210)}`,
					},
				},
			],
		])("fits 24 lines at 80 columns with %s and keeps the tabs", (_label, overrides) => {
			const s = state({ stepIndex: 2, git: { status: "loaded", apps }, gitCursor: 0, ...overrides })
			const lines = renderWizard(s, WIZARD_STEPS, testTheme, 80)
			expect(lines.length).toBeLessThanOrEqual(24)
			expect(lines.map(stripTerminalSequences).join("\n")).toContain("□ Connections")
		})

		it("shows 5 rows without a sign-in and 3 rows during one", () => {
			const idle = text(state({ stepIndex: 2, git: { status: "loaded", apps }, gitCursor: 0 }), 80)
			expect(idle).toContain("1-5 of 7")
			const signingIn = text(
				state({
					stepIndex: 2,
					git: { status: "loaded", apps },
					gitCursor: 0,
					gitSignIn: { app: GITHUB, phase: "opening" },
				}),
				80,
			)
			expect(signingIn).toContain("1-3 of 7")
			expect(signingIn).toContain("> App1")
			expect(signingIn).not.toContain("App4")
		})

		it("counts only the apps, not Continue, at the end of the list", () => {
			const out = text(state({ stepIndex: 2, git: { status: "loaded", apps }, gitCursor: 7 }), 80)
			expect(out).toContain("> Continue")
			expect(out).toContain("4-7 of 7")
		})

		it("fits 24 lines at 80 columns with the console note under a full window", () => {
			const withConnected = apps.map((app, i) => (i === 0 ? { ...app, state: "connected" as const } : app))
			const s = state({ stepIndex: 2, git: { status: "loaded", apps: withConnected }, gitCursor: 0 })
			const lines = renderWizard(s, WIZARD_STEPS, testTheme, 80)
			expect(lines.length).toBeLessThanOrEqual(24)
			const out = lines.map(stripTerminalSequences).join("\n")
			expect(out).toContain("To use a different account, disconnect the app in the Kimchi console first.")
			expect(out).toContain("■ Connections")
		})
	})

	describe("help on the Connections tab", () => {
		const onConnections = (overrides: Partial<WizardState>) => state({ stepIndex: 2, ...overrides })

		it("says enter connect on an app row", () => {
			expect(CONNECTIONS_HELP).toBe("←→ steps · ↑↓ select · enter connect · esc cancel")
			const s = onConnections({ git: { status: "loaded", apps: [GITHUB, GITLAB] }, gitCursor: 1 })
			expect(wizardHelp(s, WIZARD_STEPS)).toBe(CONNECTIONS_HELP)
			expect(text(s)).toContain(CONNECTIONS_HELP)
		})

		it("leaves out enter on a connected app row", () => {
			expect(CONNECTED_HELP).toBe("←→ steps · ↑↓ select · esc cancel")
			const s = onConnections({ git: { status: "loaded", apps: [{ ...GITHUB, state: "connected" }] }, gitCursor: 0 })
			expect(wizardHelp(s, WIZARD_STEPS)).toBe(CONNECTED_HELP)
			expect(text(s)).toContain(CONNECTED_HELP)
			expect(text(s)).not.toContain("enter")
		})

		it("says enter connect on a reconnect row", () => {
			const s = onConnections({ git: { status: "loaded", apps: [{ ...GITLAB, state: "disconnected" }] }, gitCursor: 0 })
			expect(wizardHelp(s, WIZARD_STEPS)).toBe(CONNECTIONS_HELP)
		})

		it("says enter next on the Continue row", () => {
			const s = onConnections({ git: { status: "loaded", apps: [GITHUB] }, gitCursor: 1 })
			expect(wizardHelp(s, WIZARD_STEPS)).toBe(WIZARD_HELP)
		})

		it("says enter next when there are no apps, while they load, and when they failed", () => {
			const states: GitAppsState[] = [
				{ status: "loaded", apps: [] },
				{ status: "loading" },
				{ status: "failed", message: "HTTP 500" },
			]
			for (const git of states) {
				expect(wizardHelp(onConnections({ git, gitCursor: 0 }), WIZARD_STEPS)).toBe(WIZARD_HELP)
			}
		})

		it("says enter next on the tabs without their own help", () => {
			const apps: GitAppsState = { status: "loaded", apps: [GITHUB] }
			for (const stepIndex of [0, 1, 4]) {
				expect(wizardHelp(state({ stepIndex, git: apps, gitCursor: 0 }), WIZARD_STEPS)).toBe(WIZARD_HELP)
			}
		})
	})

	describe("help while the sign-in waits", () => {
		const signingIn = (phase: "opening" | "waiting") =>
			state({
				stepIndex: 2,
				git: { status: "loaded", apps: [GITHUB] },
				gitSignIn: phase === "opening" ? { app: GITHUB, phase } : { app: GITHUB, phase, url: "https://x.test/a" },
			})

		it("is only esc while the browser opens", () => {
			expect(SIGN_IN_HELP).toBe("esc: cancel sign-in")
			expect(wizardHelp(signingIn("opening"), WIZARD_STEPS)).toBe(SIGN_IN_HELP)
			const out = text(signingIn("opening"))
			expect(out).toContain(SIGN_IN_HELP)
			expect(out).not.toContain("←→ steps")
		})

		it("is only esc while it waits for the browser", () => {
			expect(wizardHelp(signingIn("waiting"), WIZARD_STEPS)).toBe(SIGN_IN_HELP)
			expect(text(signingIn("waiting"))).not.toContain("↑↓ select")
		})

		it("goes back to the normal help when the sign-in ends", () => {
			expect(wizardHelp({ ...signingIn("waiting"), gitSignIn: undefined }, WIZARD_STEPS)).not.toBe(SIGN_IN_HELP)
		})
	})

	it("renders the name input and its error", () => {
		const out = text(state({ nameError: "Enter a name for the workspace." }))
		expect(out).toContain("Workspace name")
		expect(out).toContain("> proj█")
		expect(out).toContain("Enter a name for the workspace.")
	})

	it("renders template rows with description and size, then the console row", () => {
		const out = text(state({ stepIndex: 1 }))
		expect(out).toContain("Which template should this workspace use?")
		expect(out).toContain("Filter: █")
		expect(out).toMatch(/> python-large {2}Python with a lot of memory for data work {2}4 vCPU · 8Gi/)
		expect(out).toMatch(/^ {3}plain$/m)
		expect(out).toContain("+ Create new template…")
	})

	it("shortens a long description so the size stays visible", () => {
		const out = text(state({ stepIndex: 1 }), 50)
		expect(out).toMatch(/> python-large {2}Python with a lo.*\.\.\. {2}4 vCPU · 8Gi/)
	})

	it("drops the description when there is no room for it", () => {
		const out = text(state({ stepIndex: 1 }), 34)
		expect(out).toMatch(/> python-large {2}4 vCPU · 8Gi/)
	})

	it("shows Loading templates… while loading", () => {
		const out = text(state({ stepIndex: 1, templates: { status: "loading" } }))
		expect(out).toContain("Loading templates…")
		expect(out).not.toContain("+ Create new template…")
	})

	it("shows the load error with Default and the console row", () => {
		const out = text(state({ stepIndex: 1, templates: { status: "failed", message: "HTTP 500" } }))
		expect(out).toContain("Could not load templates: HTTP 500")
		expect(out).toContain("Default")
		expect(out).toContain("+ Create new template…")
	})

	it("shows Default for an org without templates", () => {
		const out = text(state({ stepIndex: 1, templates: { status: "loaded", items: [] } }))
		expect(out).toContain("Default  server defaults")
		expect(out).not.toContain("No templates match.")
	})

	describe("with kimchi_workspace.yaml", () => {
		const noTemplates = { stepIndex: 1, templates: { status: "loaded" as const, items: [] } }

		it("says Default uses the file", () => {
			const out = text(state({ ...noTemplates, workspaceFile: { status: "found", spec: { dependencies: ["jq"] } } }))
			expect(out).toContain("Default  from kimchi_workspace.yaml")
			expect(out).not.toContain("server defaults")
		})

		it("marks Default and shows every problem when the file is broken", () => {
			const message = 'Invalid cpu value "x" in kimchi_workspace.yaml\nInvalid dependencies[0] in kimchi_workspace.yaml'
			const out = text(state({ ...noTemplates, workspaceFile: { status: "invalid", message } }))
			expect(out).toContain("Default  kimchi_workspace.yaml has errors")
			expect(out).toContain('Invalid cpu value "x" in kimchi_workspace.yaml')
			expect(out).toContain("Invalid dependencies[0] in kimchi_workspace.yaml")
			expect(out).toContain("Fix kimchi_workspace.yaml, then run /remote-workspaces again.")
		})

		it("shows no file error when templates hide the Default row", () => {
			const out = text(state({ stepIndex: 1, workspaceFile: { status: "invalid", message: "bad file" } }))
			expect(out).not.toContain("bad file")
			expect(out).not.toContain("Fix kimchi_workspace.yaml")
		})

		it("names the file on the Create tab only for Default", () => {
			const found = { status: "found" as const, spec: { dependencies: ["jq"] } }
			expect(text(state({ stepIndex: 4, template: { kind: "default" }, workspaceFile: found }))).toContain(
				"Template: Default (from kimchi_workspace.yaml)",
			)
			expect(
				text(state({ stepIndex: 4, template: { kind: "template", template: BIG }, workspaceFile: found })),
			).not.toContain("kimchi_workspace.yaml")
		})
	})

	it("says when the filter matches nothing", () => {
		expect(text(state({ stepIndex: 1, filter: "zzz" }))).toContain("No templates match.")
	})

	it("shows at most 8 template rows and where the window is", () => {
		const items = Array.from({ length: 20 }, (_, i) => ({ id: `t-${i}`, name: `tpl-${i}`, description: "" }))
		const out = text(state({ stepIndex: 1, templates: { status: "loaded", items }, templateCursor: 15 }))
		expect(out.match(/tpl-\d+/g)).toHaveLength(8)
		expect(out).toContain("> tpl-15")
		expect(out).toMatch(/\d+-\d+ of 21/)
	})

	describe("the credentials step", () => {
		const row = (n: number): CredentialRow => ({ env: `ENV_${n}`, secretId: `s-${n}` })
		const onCredentials = (rows: CredentialRow[], overrides: Partial<WizardState> = {}) =>
			state({ stepIndex: 3, credentials: { status: "loaded", rows }, ...overrides })
		const THREE = [
			{ ...row(1), name: "Github token", host: "github.com" },
			{ ...row(2), name: "npm" },
			{ ...row(3), host: "x.dev" },
		]

		it("shows every credential checked, with its name and host", () => {
			const out = text(onCredentials([...THREE, row(4)]))
			expect(out).toContain("Choose which credentials to add to this workspace.")
			expect(out).toContain("This list is fixed when the workspace is created.")
			expect(out).toMatch(
				/ > \[x\] Github token\n {7}ENV_1 · github\.com\n {3}\[x\] npm\n {7}ENV_2\n {3}\[x\] ENV_3\n {7}x\.dev\n {3}\[x\] ENV_4\n {3}Add more…\n {3}Opens credentials in the console/,
			)
			expect(out).not.toContain("secrets")
			expect(out).not.toContain("Press r to refresh the list.")
			expect(out).toContain("■ Credentials")
		})

		it("shows an unchecked row", () => {
			const out = text(onCredentials(THREE, { credentialsUnchecked: new Set(["s-2"]) }))
			expect(out).toContain("[x] Github token")
			expect(out).toContain("[ ] npm")
		})

		it("titles a named credential with its name and describes it with the env var and host", () => {
			const lines = renderWizard(
				onCredentials([{ env: "GH_TOKEN", secretId: "s-1", name: "Github token", host: "github.com" }]),
				WIZARD_STEPS,
				testTheme,
				100,
			)
			const title = lines.findIndex((l) => stripTerminalSequences(l).includes("[x] Github token"))
			expect(stripTerminalSequences(lines[title + 1] ?? "")).toMatch(/^ {7}GH_TOKEN · github\.com/)
			expect(lines[title + 1]).toContain(testTheme.fg("dim", "GH_TOKEN · github.com"))
		})

		it("describes a named credential without a host with the env var alone", () => {
			const out = text(onCredentials([{ env: "NPM_TOKEN", secretId: "s-1", name: "npm" }]))
			expect(out).toMatch(/> \[x\] npm\n {7}NPM_TOKEN\n/)
		})

		it("titles a credential without a name with its env var and describes it with the host", () => {
			const out = text(onCredentials([{ env: "AWS_KEY", secretId: "s-1", host: "aws.amazon.com" }]))
			expect(out).toMatch(/> \[x\] AWS_KEY\n {7}aws\.amazon\.com\n/)
		})

		it("shows a credential without a name and host on one line", () => {
			const out = text(onCredentials([{ env: "AWS_KEY", secretId: "s-1" }]))
			expect(out).toMatch(/> \[x\] AWS_KEY\n {3}Add more…/)
		})

		it("treats an empty name as no name", () => {
			const out = text(onCredentials([{ env: "AWS_KEY", secretId: "s-1", name: "", host: "aws.amazon.com" }]))
			expect(out).toMatch(/> \[x\] AWS_KEY\n {7}aws\.amazon\.com\n/)
		})

		it("shows 5 rows of a long list around the cursor", () => {
			const rows = Array.from({ length: 12 }, (_, i) => row(i + 1))
			const first = text(onCredentials(rows))
			expect(first.match(/ENV_\d+/g)).toEqual(["ENV_1", "ENV_2", "ENV_3", "ENV_4", "ENV_5"])
			expect(first).toContain("1-5 of 12")
			const middle = text(onCredentials(rows, { credentialsCursor: 6 }))
			expect(middle).toContain("> [x] ENV_7")
			expect(middle).toContain("5-9 of 12")
			const last = text(onCredentials(rows, { credentialsCursor: 12 }))
			expect(last).toContain("> Add more…")
			expect(last).toContain("9-12 of 12")
			expect(last).not.toContain("of 13")
		})

		it("shows no count when every row fits", () => {
			expect(text(onCredentials([1, 2, 3, 4].map(row)))).not.toContain("of 5")
		})

		it("fits 24 lines with a full window", () => {
			const rows = Array.from({ length: 12 }, (_, i) => ({ ...row(i + 1), name: "n" }))
			expect(renderWizard(onCredentials(rows), WIZARD_STEPS, testTheme, 100).length).toBeLessThanOrEqual(24)
		})

		it("says it is loading", () => {
			const out = text(state({ stepIndex: 3 }))
			expect(out).toContain("Loading credentials…")
			expect(out).toContain("> Continue")
			expect(out).toContain("Add more…")
			expect(out).toContain("□ Credentials")
		})

		it.each(["HTTP 500", "HTTP 500."])("says the load failed and what happens then (%s)", (message) => {
			const out = text(state({ stepIndex: 3, credentials: { status: "failed", message } }))
			expect(out).toContain("Could not load credentials: HTTP 500. All your credentials will be added.")
			expect(out).toContain("> Continue")
		})

		it("says there are no credentials", () => {
			const out = text(onCredentials([]))
			expect(out).toContain("You have no credentials yet.")
			expect(out).toContain("> Continue")
		})

		it("keeps the rows and shows the error after a failed refresh", () => {
			const out = text(
				onCredentials(THREE, {
					credentials: { status: "loaded", rows: THREE, reloadError: "offline" },
					credentialsUnchecked: new Set(["s-2"]),
				}),
			)
			expect(out).toContain("[ ] npm")
			expect(out).toContain("Could not refresh credentials: offline. The list above may be out of date.")
		})

		it("explains how to refresh after Add more", () => {
			expect(text(onCredentials(THREE, { credentialsConsoleOpened: true }))).toContain(
				"Added a credential? Press r to refresh the list.",
			)
		})

		it("shortens a long name at 40 columns and keeps the checkbox", () => {
			const out = text(onCredentials([{ env: "E".repeat(128), secretId: "s", name: "n".repeat(255) }]), 40)
			const line = out.split("\n").find((l) => l.includes("[x]")) ?? ""
			expect(line).toMatch(/^ > \[x\] n+(…|\.\.\.)$/)
			expect(visibleWidth(line)).toBeLessThanOrEqual(40)
			const detail = out.split("\n").find((l) => l.includes("EEE")) ?? ""
			expect(detail).toMatch(/^ {7}E+(…|\.\.\.)$/)
			expect(visibleWidth(detail)).toBeLessThanOrEqual(40)
		})

		it("names the keys of the row under the cursor", () => {
			expect(wizardHelp(onCredentials(THREE), WIZARD_STEPS)).toBe(
				"←→ steps · ↑↓ select · space toggle · enter next · r refresh · esc cancel",
			)
			expect(wizardHelp(onCredentials(THREE, { credentialsCursor: 3 }), WIZARD_STEPS)).toBe(
				"←→ steps · ↑↓ select · enter open console · r refresh · esc cancel",
			)
			expect(wizardHelp(onCredentials([]), WIZARD_STEPS)).toBe(
				"←→ steps · ↑↓ select · enter next · r refresh · esc cancel",
			)
		})

		it.each<[string, Partial<WizardState>]>([
			["all (3)", {}],
			["2 of 3", { credentialsUnchecked: new Set(["s-1"]) }],
			["none", { credentialsUnchecked: new Set(["s-1", "s-2", "s-3"]) }],
			["none", { credentials: { status: "loaded", rows: [] } }],
			["all", { credentials: { status: "loading" } }],
			["all", { credentials: { status: "failed", message: "x" } }],
		])("the create summary says %s", (label, overrides) => {
			const out = text(onCredentials(THREE, { stepIndex: 4, ...overrides }))
			expect(out.split("\n").map((l) => l.trim())).toContain(`Credentials: ${label}`)
		})
	})

	it("renders the create summary and the error", () => {
		const out = text(
			state({ stepIndex: 4, template: { kind: "template", template: BIG }, createError: "You've reached it." }),
		)
		expect(out).toContain("Name: proj")
		expect(out).toContain("Template: python-large")
		expect(out).toContain("Press Enter to create workspace")
		expect(out).toContain("You've reached it.")
		expect(text(state({ stepIndex: 4, template: { kind: "default" } }))).toContain("Template: Default")
	})

	const CREATE = "Press Enter to create workspace"
	const NEEDS_NAME = "Enter a name first. Press Enter to go there."
	const NEEDS_TEMPLATE = "Choose a template first. Press Enter to go there."

	it.each<[string, Partial<WizardState>, string]>([
		["name and template", { template: { kind: "default" } }, CREATE],
		["no template", {}, NEEDS_TEMPLATE],
		["no name", { name: "", template: { kind: "default" } }, NEEDS_NAME],
		["a blank name", { name: "  ", template: { kind: "default" } }, NEEDS_NAME],
		["no name and no template", { name: "" }, NEEDS_NAME],
	])("the Create tab says what Enter does with %s", (_label, overrides, expected) => {
		const out = text(state({ stepIndex: 4, ...overrides }))
		expect(out).toContain(expected)
		for (const other of [CREATE, NEEDS_NAME, NEEDS_TEMPLATE]) {
			if (other !== expected) expect(out).not.toContain(other)
		}
	})

	it("shows the connections state in the create summary", () => {
		const loaded = (apps: GitApp[]) => text(state({ stepIndex: 4, git: { status: "loaded", apps } }))
		expect(loaded([GITHUB, { ...GITLAB, state: "connected" }])).toContain(
			"Connections: GitHub not connected, GitLab connected",
		)
		expect(loaded([{ ...GITHUB, state: "connected" }])).toContain("Connections: GitHub connected")
		expect(
			loaded([
				{ ...GITHUB, state: "connected" },
				{ ...SENTRY, state: "connected" },
			]),
		).toContain("Connections: GitHub connected, +1 more connected")
		expect(loaded([])).toContain("Connections: none")
		expect(text(state({ stepIndex: 4 }))).toContain("Connections: Loading…")
		expect(text(state({ stepIndex: 4, git: { status: "failed", message: "x" } }))).toContain(
			"Connections: Could not load",
		)
	})

	it("marks the Connections tab done once a host is connected", () => {
		expect(text(state({ git: { status: "loaded", apps: [{ ...GITHUB, state: "connected" }] } }))).toContain(
			"■ Connections",
		)
		expect(text(state({ git: { status: "loaded", apps: [{ ...SENTRY, state: "connected" }] } }))).toContain(
			"■ Connections",
		)
	})

	it.each([1, 20, 40, 80])("never exceeds width %i on any tab", (width) => {
		const long = "x".repeat(200)
		const longApp: GitApp = { ...GITHUB, name: long }
		for (const stepIndex of [0, 1, 2, 3, 4]) {
			const s = state({
				stepIndex,
				name: long,
				nameError: long,
				createError: long,
				filter: "",
				credentials: {
					status: "loaded",
					rows: [{ env: long, secretId: "s-1", name: long, host: long }],
					reloadError: long,
				},
				credentialsConsoleOpened: true,
				git: { status: "loaded", apps: [longApp, GITLAB] },
				gitSignIn: { app: longApp, phase: "waiting", url: `https://example.test/${long}` },
			})
			for (const line of renderWizard(s, WIZARD_STEPS, testTheme, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width)
			}
		}
	})

	it("survives a zero or negative width", () => {
		for (const line of renderWizard(state(), WIZARD_STEPS, testTheme, 0)) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(1)
		}
	})
})

describe("templateSizeText", () => {
	it("shows cpu and memory when both exist", () => {
		expect(templateSizeText(BIG)).toBe("4 vCPU · 8Gi")
	})

	it("shows only what exists", () => {
		expect(templateSizeText({ ...PLAIN, spec: { resources: { cpu: "2" } } })).toBe("2 vCPU")
		expect(templateSizeText({ ...PLAIN, spec: { resources: { memory: "4Gi" } } })).toBe("4Gi")
	})

	it.each([
		["4000m", "4 vCPU"],
		["4", "4 vCPU"],
		["250m", "0.25 vCPU"],
		["2500m", "2.5 vCPU"],
		["100000m", "100 vCPU"],
		["0.5", "0.5 vCPU"],
	])("shows the Kubernetes quantity %s as %s", (cpu, text) => {
		expect(templateSizeText({ ...PLAIN, spec: { resources: { cpu, memory: "8Gi" } } })).toBe(`${text} · 8Gi`)
	})

	it("leaves out a CPU it cannot parse, never NaN", () => {
		expect(templateSizeText({ ...PLAIN, spec: { resources: { cpu: "abc", memory: "8Gi" } } })).toBe("8Gi")
		expect(templateSizeText({ ...PLAIN, spec: { resources: { cpu: "abc" } } })).toBeUndefined()
	})

	it("is undefined without resources", () => {
		expect(templateSizeText(PLAIN)).toBeUndefined()
		expect(templateSizeText({ ...PLAIN, spec: { dependencies: ["git"] } })).toBeUndefined()
	})
})

describe("decodeWizardKey", () => {
	it.each([
		["\x1b", "escape"],
		["\x03", "escape"],
		["\r", "enter"],
		["\t", "next"],
		["\x1b[C", "next"],
		["\x1b[Z", "prev"],
		["\x1b[D", "prev"],
		["\x1b[A", "up"],
		["\x1b[B", "down"],
		["\x7f", "backspace"],
	])("decodes %j as %s", (data, kind) => {
		expect(decodeWizardKey(data)?.kind).toBe(kind)
	})

	it("decodes printable text and a bracketed paste", () => {
		expect(decodeWizardKey("a")).toEqual({ kind: "text", text: "a" })
		expect(decodeWizardKey("\x1b[200~my\nname\x1b[201~")).toEqual({ kind: "text", text: "my name" })
	})

	it("ignores other control input", () => {
		expect(decodeWizardKey("\x01")).toBeUndefined()
		expect(decodeWizardKey("\x1b[200~\x1b[201~")).toBeUndefined()
	})
})

describe("createWizardComponent", () => {
	function mount(initial = state(), signIn: WizardComponentOptions["signInGit"] = () => new Promise<void>(() => {})) {
		const tui = { requestRender: vi.fn() }
		const done = vi.fn()
		const onOpenSecrets = vi.fn()
		const signInGit = vi.fn(signIn)
		const reloadCredentials = vi.fn<WizardComponentOptions["reloadCredentials"]>()
		let push: ((fn: (s: WizardState) => WizardState) => void) | undefined
		const component = createWizardComponent(
			tui,
			testTheme,
			{
				initial,
				steps: WIZARD_STEPS,
				onOpenSecrets,
				reloadCredentials,
				signInGit,
				subscribe: (update) => {
					push = update
				},
			},
			done,
		)
		const render = () => component.render(100).map(stripTerminalSequences).join("\n")
		return {
			component,
			tui,
			done,
			onOpenSecrets,
			reloadCredentials,
			signInGit,
			render,
			push: (fn: (s: WizardState) => WizardState) => push?.(fn),
		}
	}

	it("re-renders after input", () => {
		const { component, tui, render } = mount()
		component.handleInput?.("x")
		expect(tui.requestRender).toHaveBeenCalled()
		expect(render()).toContain("> projx█")
	})

	it("Esc ends with cancel, once", () => {
		const { component, done } = mount()
		component.handleInput?.("\x1b")
		component.handleInput?.("\x1b")
		expect(done).toHaveBeenCalledTimes(1)
		expect(done).toHaveBeenCalledWith({
			kind: "cancel",
			state: expect.objectContaining({ stepIndex: expect.any(Number) }),
		})
	})

	it.each([0, 1, 2, 3, 4])("cancel keeps the tab the user left from (%i)", (stepIndex) => {
		const { component, done } = mount(state({ stepIndex }))
		component.handleInput?.("\x1b")
		expect(done.mock.calls[0]?.[0]).toMatchObject({ kind: "cancel", state: { stepIndex } })
	})

	it("submit ends with the answers", () => {
		const { component, done } = mount(state({ stepIndex: 4, template: { kind: "default" } }))
		component.handleInput?.("\r")
		expect(done).toHaveBeenCalledWith({ kind: "submit", state: expect.objectContaining({ name: "proj" }) })
	})

	it("the console row ends the wizard with the answers", () => {
		const { component, done } = mount(state({ stepIndex: 1, templateCursor: 2 }))
		component.handleInput?.("\r")
		expect(done).toHaveBeenCalledWith({ kind: "open-templates-console", state: expect.any(Object) })
	})

	it("opening secrets keeps the wizard open", () => {
		const { component, done, onOpenSecrets, render } = mount(state({ stepIndex: 3, credentialsCursor: 1 }))
		component.handleInput?.("\r")
		expect(onOpenSecrets).toHaveBeenCalledTimes(1)
		expect(done).not.toHaveBeenCalled()
		expect(render()).toContain("Added a credential? Press r to refresh the list.")
	})

	it("Space toggles a credential, also with the Kitty keyboard protocol", () => {
		const credentials = { status: "loaded" as const, rows: [{ env: "NPM_TOKEN", secretId: "s-1" }] }
		const { component, render } = mount(state({ stepIndex: 3, credentials }))
		component.handleInput?.(" ")
		expect(render()).toContain("> [ ] NPM_TOKEN")
		component.handleInput?.("\x1b[32u")
		expect(render()).toContain("> [x] NPM_TOKEN")
	})

	it("r reloads the credentials with the updater and opens nothing", () => {
		const { component, reloadCredentials, onOpenSecrets, done, render } = mount(state({ stepIndex: 3 }))
		component.handleInput?.("r")
		expect(reloadCredentials).toHaveBeenCalledTimes(1)
		expect(onOpenSecrets).not.toHaveBeenCalled()
		expect(done).not.toHaveBeenCalled()
		reloadCredentials.mock.calls[0]?.[0]((s) => withCredentials(s, { status: "loaded", rows: [] }))
		expect(render()).toContain("You have no credentials yet.")
	})

	it("applies outside updates, such as templates that finished loading", () => {
		const { push, render } = mount(state({ stepIndex: 1, templates: { status: "loading" } }))
		expect(render()).toContain("Loading templates…")
		push((s) => withTemplates(s, { status: "loaded", items: [PLAIN] }))
		expect(render()).toContain("> plain")
	})

	describe("git sign-in", () => {
		const onGit = () => state({ stepIndex: 2, git: { status: "loaded", apps: [GITHUB] }, gitCursor: 0 })

		it("Enter on a row that needs a sign-in runs it with a live signal and the updater", () => {
			const { component, signInGit, render } = mount(onGit())
			component.handleInput?.("\r")
			expect(signInGit).toHaveBeenCalledWith(GITHUB, expect.any(AbortSignal), expect.any(Function))
			expect(signInGit.mock.calls[0]?.[1].aborted).toBe(false)
			expect(render()).toContain("Opening Github in your browser…")
		})

		it("the updater changes what the wizard shows", () => {
			const { component, signInGit, render } = mount(onGit())
			component.handleInput?.("\r")
			const update = signInGit.mock.calls[0]?.[2]
			update?.((s) => ({ ...s, gitSignIn: { app: GITHUB, phase: "waiting", url: "https://example.test/a" } }))
			expect(render()).toContain("https://example.test/a")
		})

		it("Esc while signing in aborts the sign-in and keeps the wizard open", () => {
			const { component, signInGit, done, render } = mount(onGit())
			component.handleInput?.("\r")
			component.handleInput?.("\x1b")
			expect(signInGit.mock.calls[0]?.[1].aborted).toBe(true)
			expect(done).not.toHaveBeenCalled()
			expect(render()).not.toContain("Opening Github")
			expect(render()).toContain("Connect your accounts before you create the workspace.")
		})

		it("closing the wizard aborts a running sign-in", () => {
			const { component, signInGit, done } = mount(onGit())
			component.handleInput?.("\r")
			const signal = signInGit.mock.calls[0]?.[1]
			// Esc clears the wait first, so close with a second Esc.
			component.handleInput?.("\x1b")
			component.handleInput?.("\x1b")
			expect(signal?.aborted).toBe(true)
			expect(done).toHaveBeenCalledWith({
				kind: "cancel",
				state: expect.objectContaining({ stepIndex: expect.any(Number) }),
			})
		})

		it("dispose aborts a running sign-in and ignores later updates", () => {
			const { component, signInGit, tui } = mount(onGit())
			component.handleInput?.("\r")
			const [, signal, update] = signInGit.mock.calls[0] ?? []
			component.dispose()
			expect(signal?.aborted).toBe(true)
			tui.requestRender.mockClear()
			update?.((s) => ({ ...s, name: "changed" }))
			expect(tui.requestRender).not.toHaveBeenCalled()
		})

		it("a sign-in that throws shows its message in the step", async () => {
			const { component, render } = mount(onGit(), async () => {
				throw new Error("boom")
			})
			component.handleInput?.("\r")
			await vi.waitFor(() => expect(render()).toContain("boom"))
			expect(render()).not.toContain("Opening Github")
		})
	})
})
