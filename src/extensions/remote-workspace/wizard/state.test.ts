import { describe, expect, it } from "vitest"
import type { WorkspaceTemplateSummary } from "../../../sandbox/cloud/types.js"
import type { GitApp } from "../git-connect/client.js"
import {
	type CredentialRow,
	type CredentialsState,
	credentialStepRows,
	filterTemplates,
	initialWizardState,
	nextSignInCursor,
	reduceWizard,
	selectedSecretMappings,
	selectedSpec,
	type TemplatesState,
	templateRows,
	type WizardKey,
	type WizardResult,
	type WizardState,
	withCredentials,
	withGitApps,
	withTemplates,
} from "./state.js"
import { WIZARD_STEPS } from "./steps.js"

const NAME = 0
const TEMPLATE = 1
const GIT = 2
const CREDENTIALS = 3
const CREATE = 4

const PYTHON: WorkspaceTemplateSummary = { id: "t-1", name: "python", description: "Python 3.12" }
const NODE: WorkspaceTemplateSummary = { id: "t-2", name: "node", description: "Node and pnpm" }
const LOADED: TemplatesState = { status: "loaded", items: [PYTHON, NODE] }
const SPEC = { resources: { cpu: "500m" }, egressPolicy: { denyByDefault: true, allowed: ["github.com:443"] } }

function start(overrides: Partial<WizardState> = {}): WizardState {
	return { ...withTemplates(initialWizardState({ firstWorkspace: false, name: "proj" }), LOADED), ...overrides }
}

function press(state: WizardState, ...keys: Array<WizardKey | string>): WizardResult {
	let result: WizardResult = { state, effects: [] }
	for (const key of keys) {
		const k: WizardKey = typeof key === "string" ? { kind: "text", text: key } : key
		result = reduceWizard(result.state, k, WIZARD_STEPS)
	}
	return result
}

const next: WizardKey = { kind: "next" }
const prev: WizardKey = { kind: "prev" }
const up: WizardKey = { kind: "up" }
const down: WizardKey = { kind: "down" }
const enter: WizardKey = { kind: "enter" }
const esc: WizardKey = { kind: "escape" }
const backspace: WizardKey = { kind: "backspace" }

describe("initialWizardState", () => {
	it("titles the first workspace differently", () => {
		expect(initialWizardState({ firstWorkspace: true, name: "x" }).title).toBe("Create your first workspace")
		expect(initialWizardState({ firstWorkspace: false, name: "x" }).title).toBe("Create a workspace")
	})

	it("prefills the name and starts on the Name tab with templates loading", () => {
		const state = initialWizardState({ firstWorkspace: false, name: "my-repo" })
		expect(state).toMatchObject({ name: "my-repo", stepIndex: NAME, templates: { status: "loading" } })
	})

	it("starts with the git apps loading and no sign-in", () => {
		const state = initialWizardState({ firstWorkspace: false, name: "x" })
		expect(state).toMatchObject({ git: { status: "loading" }, gitCursor: 0 })
		expect(state.gitSignIn).toBeUndefined()
		expect(state.gitMessage).toBeUndefined()
	})
})

describe("tab order", () => {
	it("puts Connections between Template and Credentials", () => {
		expect(WIZARD_STEPS.map((step) => step.id)).toEqual(["name", "template", "git", "credentials", "create"])
		expect(WIZARD_STEPS[GIT]?.label).toBe("Connections")
		expect(WIZARD_STEPS[GIT]?.required).toBe(false)
	})
})

describe("nextSignInCursor", () => {
	const github: GitApp = { id: "gh", name: "gh", provider: "github", host: "github.com", state: "connected" }
	const gitlab: GitApp = { id: "gl", name: "gl", provider: "gitlab", host: "gitlab.com", state: "never" }

	it("is the first row that needs a sign-in", () => {
		expect(nextSignInCursor({ status: "loaded", apps: [github, gitlab] })).toBe(1)
	})

	const second: GitApp = { id: "gh2", name: "gh2", provider: "github", host: "github.com", state: "never" }
	const secondDisconnected: GitApp = { ...second, state: "disconnected" }

	it("skips a second app of a host that already has a connected app", () => {
		expect(nextSignInCursor({ status: "loaded", apps: [github, second, gitlab] })).toBe(2)
	})

	it.each([
		["every app is connected", [github], 1],
		["there is no app", [], 0],
		["every host has a connected app", [github, secondDisconnected], 2],
	])("is Continue when %s", (_label, apps, cursor) => {
		expect(nextSignInCursor({ status: "loaded", apps })).toBe(cursor)
	})
})

describe("withGitApps", () => {
	const app = (id: string, provider: GitApp["provider"], state: GitApp["state"]): GitApp => ({
		id,
		name: id,
		provider,
		host: provider === "github" ? "github.com" : "gitlab.com",
		state,
	})

	it("starts on Continue even when an app needs a sign-in", () => {
		const apps = [app("gh", "github", "connected"), app("gl", "gitlab", "never")]
		expect(withGitApps(start(), { status: "loaded", apps }).gitCursor).toBe(2)
	})

	it("puts the cursor on Continue when nothing needs a sign-in", () => {
		const apps = [app("gh", "github", "connected"), app("gh2", "github", "never")]
		expect(withGitApps(start(), { status: "loaded", apps }).gitCursor).toBe(2)
	})

	it("puts the cursor on Continue without apps or after a load error", () => {
		expect(withGitApps(start(), { status: "loaded", apps: [] }).gitCursor).toBe(0)
		expect(withGitApps(start(), { status: "failed", message: "boom" })).toMatchObject({
			git: { status: "failed", message: "boom" },
			gitCursor: 0,
		})
	})
})

describe("tabs", () => {
	it("moves forward and back with next/prev", () => {
		expect(press(start(), next).state.stepIndex).toBe(TEMPLATE)
		expect(press(start(), next, next, prev).state.stepIndex).toBe(TEMPLATE)
	})

	it("wraps both ways", () => {
		expect(press(start(), prev).state.stepIndex).toBe(CREATE)
		expect(press(start({ stepIndex: CREATE }), next).state.stepIndex).toBe(NAME)
	})

	it("drops the create error when the user leaves the Create tab", () => {
		const state = start({ stepIndex: CREATE, createError: "boom" })
		expect(press(state, prev).state.createError).toBeUndefined()
	})

	it("Esc cancels from any tab without a filter", () => {
		for (const stepIndex of [NAME, TEMPLATE, GIT, CREDENTIALS, CREATE]) {
			expect(press(start({ stepIndex }), esc).effects).toEqual([{ kind: "cancel" }])
		}
	})

	it("ignores up/down on the Name tab", () => {
		expect(press(start(), up, down).state).toEqual(start())
	})
})

describe("name step", () => {
	it("is complete when prefilled", () => {
		expect(WIZARD_STEPS[NAME]?.isComplete(start())).toBe(true)
	})

	it("types and deletes characters", () => {
		expect(press(start(), "-x", backspace, "yz").state.name).toBe("proj-yz")
	})

	it("deletes a whole wide character with Backspace", () => {
		expect(press(start({ name: "a😀" }), backspace).state.name).toBe("a")
	})

	it("Enter goes to the Template tab", () => {
		expect(press(start(), enter).state.stepIndex).toBe(TEMPLATE)
	})

	it("blocks Enter on an empty or blank name with an inline error", () => {
		const blank = press(start({ name: "   " }), enter).state
		expect(blank.stepIndex).toBe(NAME)
		expect(blank.nameError).toBe("Enter a name for the workspace.")
		expect(WIZARD_STEPS[NAME]?.isComplete(blank)).toBe(false)
	})

	it("clears the error when the user types", () => {
		const fixed = press(start({ name: "" }), enter, "a").state
		expect(fixed.nameError).toBeUndefined()
		expect(fixed.name).toBe("a")
	})

	it("Backspace on an empty name keeps it empty", () => {
		expect(press(start({ name: "" }), backspace).state.name).toBe("")
	})
})

describe("template step", () => {
	const onTemplate = () => start({ stepIndex: TEMPLATE })

	it("lists the templates and the console row last", () => {
		expect(templateRows(onTemplate())).toEqual([
			{ kind: "template", template: PYTHON },
			{ kind: "template", template: NODE },
			{ kind: "console" },
		])
	})

	it("has no rows while loading", () => {
		expect(templateRows(start({ templates: { status: "loading" } }))).toEqual([])
	})

	it("ignores Enter while loading", () => {
		const state = start({ stepIndex: TEMPLATE, templates: { status: "loading" } })
		expect(press(state, enter)).toEqual({ state, effects: [] })
	})

	it.each<[string, TemplatesState]>([
		["no templates", { status: "loaded", items: [] }],
		["a load failure", { status: "failed", message: "HTTP 500" }],
	])("offers Default and the console row for %s", (_label, templates) => {
		expect(templateRows(start({ templates }))).toEqual([{ kind: "default" }, { kind: "console" }])
	})

	it("filters by name or description, case-insensitive, in catalog order", () => {
		expect(filterTemplates([PYTHON, NODE], "PNPM")).toEqual([NODE])
		expect(filterTemplates([PYTHON, NODE], "o")).toEqual([PYTHON, NODE])
		expect(filterTemplates([PYTHON, NODE], "  ")).toEqual([PYTHON, NODE])
	})

	it("typing filters and resets the cursor; a filter with no match keeps only the console row", () => {
		const typed = press(onTemplate(), down, "no").state
		expect(typed.filter).toBe("no")
		expect(typed.templateCursor).toBe(0)
		expect(templateRows(typed)).toEqual([{ kind: "template", template: NODE }, { kind: "console" }])
		expect(templateRows(press(typed, "zz").state)).toEqual([{ kind: "console" }])
	})

	it("Backspace edits the filter", () => {
		expect(press(onTemplate(), "nox", backspace).state.filter).toBe("no")
	})

	it("Esc clears the filter first, then cancels", () => {
		const filtered = press(onTemplate(), "py").state
		const cleared = press(filtered, esc)
		expect(cleared.state.filter).toBe("")
		expect(cleared.effects).toEqual([])
		expect(press(cleared.state, esc).effects).toEqual([{ kind: "cancel" }])
	})

	it("moves the cursor within the rows and stops at the ends", () => {
		expect(press(onTemplate(), up).state.templateCursor).toBe(0)
		expect(press(onTemplate(), down, down, down, down).state.templateCursor).toBe(2)
	})

	it("Enter picks the template under the cursor and goes on", () => {
		const picked = press(onTemplate(), down, enter).state
		expect(picked.template).toEqual({ kind: "template", template: NODE })
		expect(picked.stepIndex).toBe(GIT)
		expect(WIZARD_STEPS[TEMPLATE]?.isComplete(picked)).toBe(true)
	})

	it("Enter on a filtered row picks that template", () => {
		expect(press(onTemplate(), "node", enter).state.template).toEqual({ kind: "template", template: NODE })
	})

	it("Enter on Default picks the server defaults", () => {
		const state = start({ stepIndex: TEMPLATE, templates: { status: "loaded", items: [] } })
		expect(press(state, enter).state.template).toEqual({ kind: "default" })
	})

	it("starts with no workspace file", () => {
		expect(initialWizardState({ firstWorkspace: false, name: "x" }).workspaceFile).toEqual({ status: "none" })
	})

	it("Enter on Default with a valid workspace file picks Default", () => {
		const state = start({
			stepIndex: TEMPLATE,
			templates: { status: "loaded", items: [] },
			workspaceFile: { status: "found", spec: SPEC },
		})
		const picked = press(state, enter).state
		expect(picked.template).toEqual({ kind: "default" })
		expect(picked.stepIndex).toBe(GIT)
	})

	it("Enter on Default with a broken workspace file does nothing", () => {
		const state = start({
			stepIndex: TEMPLATE,
			templates: { status: "loaded", items: [] },
			workspaceFile: { status: "invalid", message: "bad file" },
		})
		expect(press(state, enter)).toEqual({ state, effects: [] })
	})

	it("a broken workspace file does not block a template or the console row", () => {
		const broken = { status: "invalid" as const, message: "bad file" }
		expect(press(start({ stepIndex: TEMPLATE, workspaceFile: broken }), enter).state.template).toEqual({
			kind: "template",
			template: PYTHON,
		})
		const failed = start({
			stepIndex: TEMPLATE,
			templates: { status: "failed", message: "HTTP 500" },
			workspaceFile: broken,
		})
		expect(press(failed, down, enter).effects).toEqual([{ kind: "open-templates-console" }])
	})

	it("Enter on the console row asks to open the console and keeps the state", () => {
		const state = press(onTemplate(), down, down).state
		const result = press(state, enter)
		expect(result.effects).toEqual([{ kind: "open-templates-console" }])
		expect(result.state).toEqual(state)
	})

	it("withTemplates resets the cursor", () => {
		expect(withTemplates(start({ templateCursor: 2 }), LOADED).templateCursor).toBe(0)
	})
})

describe("selectedSpec", () => {
	const found = { status: "found" as const, spec: SPEC }

	it("is the file's spec when Default was picked", () => {
		expect(selectedSpec(start({ template: { kind: "default" }, workspaceFile: found }))).toEqual(SPEC)
	})

	it("is undefined for Default without a file", () => {
		expect(selectedSpec(start({ template: { kind: "default" } }))).toBeUndefined()
	})

	it("is undefined for Default with a broken file", () => {
		const invalid = { status: "invalid" as const, message: "bad" }
		expect(selectedSpec(start({ template: { kind: "default" }, workspaceFile: invalid }))).toBeUndefined()
	})

	it("is undefined for a template, even with a file", () => {
		expect(selectedSpec(start({ template: { kind: "template", template: PYTHON }, workspaceFile: found }))).toBe(
			undefined,
		)
	})

	it("is undefined before a template is chosen", () => {
		expect(selectedSpec(start({ workspaceFile: found }))).toBeUndefined()
	})
})

const NPM = { env: "NPM_TOKEN", secretId: "s-npm" }
const GH = { env: "GH_TOKEN", secretId: "s-gh", name: "Github token", host: "github.com" }
const AWS = { env: "AWS_KEY", secretId: "s-aws" }
const credentials = (...rows: CredentialRow[]): CredentialsState => ({ status: "loaded", rows })

describe("credentials step", () => {
	const onCredentials = (overrides: Partial<WizardState> = {}) =>
		start({ stepIndex: CREDENTIALS, credentials: credentials(AWS, GH, NPM), ...overrides })
	const onAdd = () => onCredentials({ credentialsCursor: 3 })

	it("is optional, and done once the list loaded or failed", () => {
		const step = WIZARD_STEPS[CREDENTIALS]
		expect(step?.required).toBe(false)
		expect(step?.isComplete(start())).toBe(false)
		expect(step?.isComplete(onCredentials())).toBe(true)
		expect(step?.isComplete(start({ credentials: { status: "failed", message: "x" } }))).toBe(true)
	})

	it("Space unchecks the row and checks it again", () => {
		const once = press(onCredentials(), down, " ")
		expect([...once.state.credentialsUnchecked]).toEqual(["s-gh"])
		expect(once.effects).toEqual([])
		expect([...press(once.state, " ").state.credentialsUnchecked]).toEqual([])
	})

	it("Space does not change the state it was given", () => {
		const state = onCredentials()
		press(state, " ")
		expect(state.credentialsUnchecked.size).toBe(0)
	})

	it("Space does nothing on Add more and on Continue", () => {
		expect(press(onAdd(), " ")).toEqual({ state: onAdd(), effects: [] })
		const empty = onCredentials({ credentials: credentials() })
		expect(press(empty, " ")).toEqual({ state: empty, effects: [] })
	})

	it("Enter on a credential goes to Create", () => {
		const result = press(onCredentials(), enter)
		expect(result.effects).toEqual([])
		expect(result.state.stepIndex).toBe(CREATE)
	})

	it("Enter on Add more opens the console and stays on the step", () => {
		const result = press(onAdd(), enter)
		expect(result.effects).toEqual([{ kind: "open-secrets" }])
		expect(result.state.stepIndex).toBe(CREDENTIALS)
		expect(result.state.credentialsConsoleOpened).toBe(true)
	})

	it.each<[string, CredentialsState]>([
		["loading", { status: "loading" }],
		["failed", { status: "failed", message: "x" }],
		["empty", { status: "loaded", rows: [] }],
	])("while the list is %s, Enter continues and the next row opens the console", (_label, state) => {
		const s = onCredentials({ credentials: state })
		expect(credentialStepRows(s)).toEqual([{ kind: "continue" }, { kind: "add" }])
		expect(press(s, enter)).toMatchObject({ state: { stepIndex: CREATE }, effects: [] })
		expect(press(s, down, enter).effects).toEqual([{ kind: "open-secrets" }])
	})

	it("r reloads the list from every row", () => {
		expect(press(onCredentials(), "r").effects).toEqual([{ kind: "reload-credentials" }])
		expect(press(onAdd(), "r").effects).toEqual([{ kind: "reload-credentials" }])
	})

	it("ignores other text", () => {
		const state = onCredentials()
		for (const text of ["R", "x", "rr", "  "]) expect(press(state, text)).toEqual({ state, effects: [] })
	})

	it("up and down stay within the rows", () => {
		expect(press(onCredentials(), down, down, down, down, down).state.credentialsCursor).toBe(3)
		expect(press(onCredentials(), down, up, up).state.credentialsCursor).toBe(0)
	})

	it("the arrow keys and Esc keep their wizard meaning", () => {
		expect(press(onCredentials(), next).state.stepIndex).toBe(CREATE)
		expect(press(onCredentials(), prev).state.stepIndex).toBe(GIT)
		expect(press(onCredentials(), esc).effects).toEqual([{ kind: "cancel" }])
	})
})

describe("withCredentials", () => {
	const loaded = (overrides: Partial<WizardState> = {}) =>
		start({ credentials: credentials(AWS, GH, NPM), ...overrides })

	it("keeps unchecked ids and leaves new rows checked", () => {
		const state = withCredentials(
			start({ credentials: credentials(GH), credentialsUnchecked: new Set(["s-gh"]) }),
			credentials(GH, NPM),
		)
		expect([...state.credentialsUnchecked]).toEqual(["s-gh"])
		expect(selectedSecretMappings(state)).toEqual({ NPM_TOKEN: "s-npm" })
	})

	it("keeps the choice by id when the env name changes", () => {
		const state = withCredentials(
			loaded({ credentialsUnchecked: new Set(["s-gh"]) }),
			credentials(AWS, { ...GH, env: "GH_TOKEN_1" }),
		)
		expect(selectedSecretMappings(state)).toEqual({ AWS_KEY: "s-aws" })
	})

	it("drops unchecked ids that are gone", () => {
		const state = withCredentials(loaded({ credentialsUnchecked: new Set(["s-gh", "s-npm"]) }), credentials(AWS, GH))
		expect([...state.credentialsUnchecked]).toEqual(["s-gh"])
	})

	it("keeps the cursor on the same credential and on Add more", () => {
		expect(withCredentials(start({ credentials: credentials(NPM) }), credentials(AWS, GH, NPM)).credentialsCursor).toBe(
			2,
		)
		const onAdd = start({ credentials: credentials(NPM), credentialsCursor: 1 })
		expect(withCredentials(onAdd, credentials(AWS, GH, NPM)).credentialsCursor).toBe(3)
	})

	it("clamps the cursor when its credential is gone", () => {
		expect(withCredentials(loaded({ credentialsCursor: 2 }), credentials(AWS)).credentialsCursor).toBe(1)
		expect(withCredentials(loaded({ credentialsCursor: 2 }), credentials()).credentialsCursor).toBe(1)
	})

	it("moves from Continue to the first credential", () => {
		expect(withCredentials(start(), credentials(AWS, GH)).credentialsCursor).toBe(0)
	})

	it("a failed refresh keeps the rows and the choices", () => {
		const state = withCredentials(loaded({ credentialsUnchecked: new Set(["s-gh"]) }), {
			status: "failed",
			message: "offline",
		})
		expect(state.credentials).toEqual({ status: "loaded", rows: [AWS, GH, NPM], reloadError: "offline" })
		expect(selectedSecretMappings(state)).toEqual({ AWS_KEY: "s-aws", NPM_TOKEN: "s-npm" })
		expect(withCredentials(state, credentials(AWS)).credentials).toEqual(credentials(AWS))
	})

	it("a first load that fails shows as failed", () => {
		expect(withCredentials(start(), { status: "failed", message: "x" }).credentials).toEqual({
			status: "failed",
			message: "x",
		})
	})
})

describe("selectedSecretMappings", () => {
	const select = (state: CredentialsState, ...unchecked: string[]) =>
		selectedSecretMappings(start({ credentials: state, credentialsUnchecked: new Set(unchecked) }))

	it("sends nothing when every credential is checked", () => {
		expect(select(credentials(AWS, GH))).toBeUndefined()
	})

	it("sends the checked ones when some are unchecked", () => {
		expect(select(credentials(AWS, GH, NPM), "s-gh")).toEqual({ AWS_KEY: "s-aws", NPM_TOKEN: "s-npm" })
	})

	it("sends an empty map when none is checked", () => {
		expect(select(credentials(AWS, GH), "s-aws", "s-gh")).toEqual({})
	})

	it("sends an empty map when the user has no credentials", () => {
		expect(select(credentials())).toEqual({})
	})

	it.each<[string, CredentialsState]>([
		["loading", { status: "loading" }],
		["failed", { status: "failed", message: "x" }],
	])("sends nothing while the list is %s", (_label, state) => {
		expect(select(state, "s-gh")).toBeUndefined()
	})
})

describe("create step", () => {
	it("submits when name and template are set, even before the credentials load", () => {
		const state = start({ stepIndex: CREATE, template: { kind: "default" } })
		expect(press(state, enter).effects).toEqual([{ kind: "submit" }])
	})

	it("jumps to the template step when no template was picked", () => {
		const result = press(start({ stepIndex: CREATE }), enter)
		expect(result.effects).toEqual([])
		expect(result.state.stepIndex).toBe(TEMPLATE)
	})

	it("jumps to the name step first, with the name error", () => {
		const result = press(start({ stepIndex: CREATE, name: " " }), enter)
		expect(result.state.stepIndex).toBe(NAME)
		expect(result.state.nameError).toBe("Enter a name for the workspace.")
	})

	it("ignores other keys", () => {
		const state = start({ stepIndex: CREATE })
		expect(press(state, "x", up, backspace).state).toEqual(state)
	})
})

describe("a full keyboard walk", () => {
	it("goes from Name to submit with Enter, a filter and Continue twice", () => {
		const result = press(start(), enter, "py", enter, enter, enter, enter)
		expect(result.effects).toEqual([{ kind: "submit" }])
		expect(result.state).toMatchObject({ name: "proj", template: { kind: "template", template: PYTHON } })
	})
})
