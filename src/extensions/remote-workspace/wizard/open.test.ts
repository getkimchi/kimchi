import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Component, stripTerminalSequences } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RemoteAuthError, RemoteNetworkError, RemoteQuotaError } from "../../../sandbox/cloud/types.js"
import { createContext } from "../../__mocks__/context.js"
import { createFakeRemoteWorkspaceService } from "../../__mocks__/remote-workspace-service.js"
import { testTheme } from "../../__mocks__/theme.js"
import { isRawInputCaptureActive } from "../../shared-input.js"
import type { TeleportContext } from "../../teleport/types.js"
import type { GitApp, GitClient } from "../git-connect/client.js"
import type { CreateClient } from "./create-client.js"
import { type CreateWizardDeps, openCreateWizard, type ShowWizardOptions } from "./open.js"
import type { CredentialsState, WizardState } from "./state.js"
import type { WizardExit } from "./wizard-component.js"

const CREATE_TAB = 4

function makeCtx(signal?: AbortSignal): TeleportContext {
	const { ui } = createContext()
	// The progress overlay mounts through ui.custom and stays open until stopped.
	vi.mocked(ui.custom).mockReturnValue(new Promise(() => {}))
	return { credentials: { token: "tok" }, cwd: "/work/proj", mode: "tui", ui, signal }
}

function notices(ctx: TeleportContext, severity: string): string[] {
	return vi
		.mocked(ctx.ui.notify)
		.mock.calls.filter(([, s]) => s === severity)
		.map(([t]) => t)
}

function fakeClient(overrides: Partial<CreateClient> = {}): CreateClient {
	return {
		listTemplates: vi.fn(async () => [{ id: "t-1", name: "python", description: "Python" }]),
		getSecretMappings: vi.fn(async () => ({})),
		listSecretSummaries: vi.fn(async () => []),
		create: vi.fn(async () => {}),
		waitUntilReady: vi.fn(async (_id: string, _signal: AbortSignal, onStep: (step: "starting") => void) => {
			onStep("starting")
		}),
		...overrides,
	}
}

/** Answers each wizard showing in turn and records what it was shown. */
function scriptedWizard(...answers: Array<(options: ShowWizardOptions) => WizardExit>) {
	const shown: ShowWizardOptions[] = []
	const showWizard = vi.fn(async (_ctx: TeleportContext, options: ShowWizardOptions) => {
		shown.push(options)
		const answer = answers[shown.length - 1]
		if (!answer) throw new Error("wizard shown more often than scripted")
		return answer(options)
	})
	return { showWizard, shown }
}

const submitWith =
	(patch: Partial<WizardState> = {}) =>
	(options: ShowWizardOptions): WizardExit => ({
		kind: "submit",
		state: {
			...options.initial,
			template: { kind: "template", template: { id: "t-1", name: "python", description: "" } },
			...patch,
		},
	})

const CREDENTIALS: CredentialsState = {
	status: "loaded",
	rows: [
		{ env: "GH_TOKEN", secretId: "s-gh" },
		{ env: "NPM_TOKEN", secretId: "s-npm" },
	],
}

const GITHUB: GitApp = { id: "gh", name: "Github", provider: "github", host: "github.com", state: "never" }

function fakeGitClient(overrides: Partial<GitClient> = {}): GitClient {
	return {
		listApps: vi.fn(async () => [GITHUB]),
		startLogin: vi.fn(async () => ({ authorizeUri: "https://example.test/authorize" })),
		waitForConnected: vi.fn(async () => "connected" as const),
		...overrides,
	}
}

async function run(ctx: TeleportContext, deps: CreateWizardDeps, firstWorkspace = false) {
	return openCreateWizard(
		ctx,
		createFakeRemoteWorkspaceService({ orgId: "org-7" }),
		{ firstWorkspace },
		{ gitClient: fakeGitClient(), newId: () => "ws-new", newName: () => "proj", ...deps },
	)
}

beforeEach(() => {
	vi.stubEnv("KIMCHI_WEB_APP_URL", "https://console.example.com")
	vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
})

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("openCreateWizard", () => {
	it("opens the wizard with the suggested name, the title and the template list", async () => {
		const ctx = makeCtx()
		const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
		await run(ctx, { client: fakeClient(), showWizard, newName: () => "noble-willow-281e" }, true)
		expect(shown[0]?.initial).toMatchObject({
			title: "Create your first workspace",
			name: "noble-willow-281e",
			stepIndex: 0,
		})
		await expect(shown[0]?.templates).resolves.toEqual({
			status: "loaded",
			items: [{ id: "t-1", name: "python", description: "Python" }],
		})
	})

	it("loads the git apps while the wizard is open", async () => {
		const gitClient = fakeGitClient()
		const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
		await run(makeCtx(), { client: fakeClient(), gitClient, showWizard })
		await expect(shown[0]?.gitApps).resolves.toEqual({ status: "loaded", apps: [GITHUB] })
		expect(shown[0]?.initial.git).toEqual({ status: "loading" })
		expect(shown[0]?.gitClient).toBe(gitClient)
	})

	it("turns a git app load failure into a failed state, not an error", async () => {
		const gitClient = fakeGitClient({ listApps: vi.fn(async () => Promise.reject(new Error("HTTP 502"))) })
		const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
		await run(makeCtx(), { client: fakeClient(), gitClient, showWizard })
		await expect(shown[0]?.gitApps).resolves.toEqual({ status: "failed", message: "HTTP 502" })
	})

	it("keeps the git state when the wizard opens again after a failed create", async () => {
		const ctx = makeCtx()
		const client = fakeClient({ create: vi.fn(async () => Promise.reject(new Error("boom"))) })
		const connected = { status: "loaded" as const, apps: [{ ...GITHUB, state: "connected" as const }] }
		const { showWizard, shown } = scriptedWizard(submitWith({ git: connected }), () => ({ kind: "cancel" }))
		await run(ctx, { client, showWizard })
		expect(shown[1]?.initial.git).toEqual(connected)
	})

	it("suggests a console-style name, not the folder name, by default", async () => {
		const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
		await run(makeCtx(), { client: fakeClient(), showWizard, newName: undefined })
		expect(shown[0]?.initial.name).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/)
	})

	it("keeps the suggested name on a retry after a failed create", async () => {
		const client = fakeClient({ create: vi.fn(async () => Promise.reject(new Error("boom"))) })
		const newName = vi.fn(() => "calm-otter-0a1b")
		const { showWizard, shown } = scriptedWizard(submitWith(), () => ({ kind: "cancel" }))
		await run(makeCtx(), { client, showWizard, newName })
		expect(shown[1]?.initial.name).toBe("calm-otter-0a1b")
		expect(newName).toHaveBeenCalledTimes(1)
	})

	it("titles a later workspace 'Create a workspace'", async () => {
		const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
		await run(makeCtx(), { client: fakeClient(), showWizard })
		expect(shown[0]?.initial.title).toBe("Create a workspace")
	})

	it("turns a template load failure into a failed state, not an error", async () => {
		const client = fakeClient({ listTemplates: vi.fn(async () => Promise.reject(new Error("HTTP 500"))) })
		const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
		await run(makeCtx(), { client, showWizard })
		await expect(shown[0]?.templates).resolves.toEqual({ status: "failed", message: "HTTP 500" })
	})

	it("cancel: says nothing was created and returns cancelled", async () => {
		const ctx = makeCtx()
		const client = fakeClient()
		const { showWizard } = scriptedWizard(() => ({ kind: "cancel" }))
		await expect(run(ctx, { client, showWizard })).resolves.toEqual({ kind: "cancelled" })
		expect(notices(ctx, "info")).toEqual(["No workspace was created. Run /remote-workspaces when you're ready."])
		expect(client.create).not.toHaveBeenCalled()
	})

	it("cancel after a failed create says the workspace may exist", async () => {
		const ctx = makeCtx()
		const client = fakeClient({ create: vi.fn(async () => Promise.reject(new Error("This operation was aborted"))) })
		const { showWizard } = scriptedWizard(submitWith(), () => ({ kind: "cancel" }))
		await expect(run(ctx, { client, showWizard })).resolves.toEqual({ kind: "cancelled" })
		expect(notices(ctx, "info")).toEqual([
			"The workspace may have been created. Check /remote-workspaces before you create another one.",
		])
	})

	it("the console template row opens the new-template page and hands off", async () => {
		const ctx = makeCtx()
		const client = fakeClient()
		const { showWizard } = scriptedWizard((o) => ({ kind: "open-templates-console", state: o.initial }))
		await expect(run(ctx, { client, showWizard })).resolves.toEqual({ kind: "handed-off" })
		expect(notices(ctx, "info")).toEqual([
			"Opening the Kimchi console in your browser: https://console.example.com/workspace-templates/new?org=org-7\nCreate the template in the console, then run /remote-workspaces again.",
		])
		expect(client.create).not.toHaveBeenCalled()
	})

	it("the credentials row opens the credentials page of the org", async () => {
		const ctx = makeCtx()
		const { showWizard } = scriptedWizard((o) => {
			o.onOpenSecrets()
			return { kind: "cancel" }
		})
		await run(ctx, { client: fakeClient(), showWizard })
		expect(notices(ctx, "info")[0]).toBe(
			"Opening the credentials page in your browser: https://console.example.com/secrets?org=org-7",
		)
	})

	it("creates with the trimmed name and the picked template, then waits", async () => {
		const ctx = makeCtx()
		const client = fakeClient()
		vi.mocked(ctx.ui.select).mockResolvedValue("Done")
		const { showWizard } = scriptedWizard(submitWith({ name: "  shop  " }))
		await run(ctx, { client, showWizard })
		expect(client.create).toHaveBeenCalledWith({ id: "ws-new", name: "shop", templateName: "python" })
		expect(client.waitUntilReady).toHaveBeenCalledWith("ws-new", expect.any(AbortSignal), expect.any(Function))
	})

	it.each<[string, string[], Record<string, string> | undefined]>([
		["every credential", [], undefined],
		["some credentials", ["s-gh"], { NPM_TOKEN: "s-npm" }],
		["no credential", ["s-gh", "s-npm"], {}],
	])("creates with %s", async (_label, unchecked, secretMappings) => {
		const ctx = makeCtx()
		const client = fakeClient()
		vi.mocked(ctx.ui.select).mockResolvedValue("Done")
		const answers = submitWith({ credentials: CREDENTIALS, credentialsUnchecked: new Set(unchecked) })
		await run(ctx, { client, showWizard: scriptedWizard(answers).showWizard })
		expect(client.create).toHaveBeenCalledWith({ id: "ws-new", name: "proj", templateName: "python", secretMappings })
	})

	it("creates without credentials when the loaded list is empty", async () => {
		const client = fakeClient()
		const { showWizard } = scriptedWizard(submitWith({ credentials: { status: "loaded", rows: [] } }))
		await run(makeCtx(), { client, showWizard })
		expect(client.create).toHaveBeenCalledWith({
			id: "ws-new",
			name: "proj",
			templateName: "python",
			secretMappings: {},
		})
	})

	it("a rejected credential shows the wizard again with the reason and the choices", async () => {
		const client = fakeClient({
			create: vi.fn(async () =>
				Promise.reject(new RemoteAuthError("Forbidden", 403, "secret mapping is not effective for caller")),
			),
		})
		const { showWizard, shown } = scriptedWizard(
			submitWith({ credentials: CREDENTIALS, credentialsUnchecked: new Set(["s-gh"]) }),
			() => ({ kind: "cancel" }),
		)
		await run(makeCtx(), { client, showWizard })
		expect(shown[1]?.initial).toMatchObject({
			stepIndex: CREATE_TAB,
			createError: "A selected credential is no longer available. Refresh the list on the Credentials step.",
			credentials: CREDENTIALS,
			credentialsUnchecked: new Set(["s-gh"]),
		})
	})

	it("loads the credentials while the wizard is open, and again on demand", async () => {
		const getSecretMappings = vi.fn(async () => ({ NPM_TOKEN: "s-npm" }))
		const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
		await run(makeCtx(), { client: fakeClient({ getSecretMappings }), showWizard })
		expect(shown[0]?.initial.credentials).toEqual({ status: "loading" })
		await expect(shown[0]?.credentials).resolves.toMatchObject({ status: "loaded", rows: [{ env: "NPM_TOKEN" }] })
		expect(getSecretMappings).toHaveBeenCalledTimes(1)
		await shown[0]?.loadCredentials()
		expect(getSecretMappings).toHaveBeenCalledTimes(2)
	})

	it("turns a credentials load failure into a failed state, not an error", async () => {
		const client = fakeClient({ getSecretMappings: vi.fn(async () => Promise.reject(new Error("HTTP 500"))) })
		const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
		await run(makeCtx(), { client, showWizard })
		await expect(shown[0]?.credentials).resolves.toEqual({ status: "failed", message: "HTTP 500" })
	})

	describe("in the mounted wizard", () => {
		/** Mounts the real component, without the progress overlay of a create. */
		async function mountWizard(client: CreateClient) {
			const ctx = makeCtx()
			let panel: Component | undefined
			vi.mocked(ctx.ui.custom).mockImplementation(
				(factory) =>
					new Promise((resolve) => {
						panel = factory({ requestRender: vi.fn() } as never, testTheme, {} as never, resolve) as Component
					}),
			)
			const outcome = run(ctx, { client })
			await vi.waitFor(() => expect(panel).toBeDefined())
			const press = (...keys: string[]) => {
				for (const key of keys) panel?.handleInput?.(key)
			}
			const text = () => (panel?.render(100) ?? []).map(stripTerminalSequences).join("\n")
			return { press, text, outcome }
		}
		const RIGHT = "\x1b[C"

		it("shows the credentials once they load", async () => {
			const client = fakeClient({ getSecretMappings: vi.fn(async () => ({ NPM_TOKEN: "s-npm" })) })
			const { press, text, outcome } = await mountWizard(client)
			press(RIGHT, RIGHT, RIGHT)
			await vi.waitFor(() => expect(text()).toContain("> [x] NPM_TOKEN"))
			press("\x1b")
			await expect(outcome).resolves.toEqual({ kind: "cancelled" })
		})

		it("r loads a list that failed before", async () => {
			const getSecretMappings = vi.fn(async (): Promise<Record<string, string>> => ({ NPM_TOKEN: "s-npm" }))
			getSecretMappings.mockRejectedValueOnce(new Error("offline"))
			const { press, text, outcome } = await mountWizard(fakeClient({ getSecretMappings }))
			press(RIGHT, RIGHT, RIGHT)
			await vi.waitFor(() => expect(text()).toContain("Could not load credentials: offline."))
			press("r")
			expect(text()).toContain("Loading credentials…")
			await vi.waitFor(() => expect(text()).toContain("> [x] NPM_TOKEN"))
			press("\x1b")
			await outcome
		})

		it("a git sign-in adds its credential and keeps the unchecked ones", async () => {
			const getSecretMappings = vi.fn(
				async (): Promise<Record<string, string>> => ({ GH_TOKEN: "s-gh", NPM_TOKEN: "s-npm" }),
			)
			getSecretMappings.mockResolvedValueOnce({ NPM_TOKEN: "s-npm" })
			const { press, text, outcome } = await mountWizard(fakeClient({ getSecretMappings }))
			press(RIGHT, RIGHT, RIGHT)
			await vi.waitFor(() => expect(text()).toContain("> [x] NPM_TOKEN"))
			press(" ", "\x1b[D")
			// Connections starts on Continue; the app is the row above.
			await vi.waitFor(() => expect(text()).toContain("> Continue"))
			press("\x1b[A")
			await vi.waitFor(() => expect(text()).toMatch(/> Github {2}not connected\n {7}github\.com/))
			press("\r")
			await vi.waitFor(() => expect(text()).toContain("✓ connected"))
			press(RIGHT)
			await vi.waitFor(() => expect(text()).toContain("[x] GH_TOKEN"))
			expect(text()).toContain("> [ ] NPM_TOKEN")
			expect(getSecretMappings).toHaveBeenCalledTimes(2)
			press("\x1b")
			await outcome
		})
	})

	it("Default sends no template name", async () => {
		const ctx = makeCtx()
		const client = fakeClient()
		vi.mocked(ctx.ui.select).mockResolvedValue("Done")
		await run(ctx, { client, showWizard: scriptedWizard(submitWith({ template: { kind: "default" } })).showWizard })
		expect(client.create).toHaveBeenCalledWith({ id: "ws-new", name: "proj", templateName: undefined })
	})

	describe("with kimchi_workspace.yaml", () => {
		let dir: string
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "wizard-open-"))
		})
		afterEach(() => {
			rmSync(dir, { recursive: true, force: true })
		})

		function ctxWithFile(content: string): TeleportContext {
			writeFileSync(join(dir, "kimchi_workspace.yaml"), content)
			return { ...makeCtx(), cwd: dir }
		}

		const FILE = 'resources:\n  cpu: "500m"\negressPolicy:\n  allowed:\n    - github.com:443\n'
		const SPEC = { resources: { cpu: "500m" }, egressPolicy: { allowed: ["github.com:443"] } }

		it("Default sends the file as the spec, beside the credential choice", async () => {
			const ctx = ctxWithFile(FILE)
			const client = fakeClient()
			vi.mocked(ctx.ui.select).mockResolvedValue("Done")
			const answers = submitWith({
				template: { kind: "default" },
				credentials: CREDENTIALS,
				credentialsUnchecked: new Set(["s-gh"]),
			})
			const { showWizard, shown } = scriptedWizard(answers)
			await run(ctx, { client, showWizard })
			expect(shown[0]?.initial.workspaceFile).toEqual({ status: "found", spec: SPEC })
			expect(client.create).toHaveBeenCalledWith({
				id: "ws-new",
				name: "proj",
				templateName: undefined,
				spec: SPEC,
				secretMappings: { NPM_TOKEN: "s-npm" },
			})
		})

		it("a template sends only the template, not the file", async () => {
			const ctx = ctxWithFile(FILE)
			const client = fakeClient()
			vi.mocked(ctx.ui.select).mockResolvedValue("Done")
			await run(ctx, { client, showWizard: scriptedWizard(submitWith()).showWizard })
			expect(vi.mocked(client.create).mock.calls[0]?.[0]).toEqual({
				id: "ws-new",
				name: "proj",
				templateName: "python",
				spec: undefined,
				secretMappings: undefined,
			})
		})

		it("a broken file opens the wizard with the error that names the file", async () => {
			const ctx = ctxWithFile('resources:\n  cpu: "lots"\n')
			const { showWizard, shown } = scriptedWizard(() => ({ kind: "cancel" }))
			await run(ctx, { client: fakeClient(), showWizard })
			expect(shown[0]?.initial.workspaceFile).toMatchObject({
				status: "invalid",
				message: expect.stringContaining("kimchi_workspace.yaml"),
			})
		})
	})

	it("Default without kimchi_workspace.yaml sends no spec", async () => {
		const ctx = makeCtx()
		const client = fakeClient()
		vi.mocked(ctx.ui.select).mockResolvedValue("Done")
		const { showWizard, shown } = scriptedWizard(submitWith({ template: { kind: "default" } }))
		await run(ctx, { client, showWizard })
		expect(shown[0]?.initial.workspaceFile).toEqual({ status: "none" })
		expect(vi.mocked(client.create).mock.calls[0]?.[0]?.spec).toBeUndefined()
	})

	it.each([
		["Start a new session here", "session"],
		["Open a shell", "shell"],
		["Done", "done"],
		[undefined, "done"],
	])("the ready choice %j maps to next=%s", async (choice, next) => {
		const ctx = makeCtx()
		vi.mocked(ctx.ui.select).mockResolvedValue(choice)
		const { showWizard } = scriptedWizard(submitWith())
		await expect(run(ctx, { client: fakeClient(), showWizard })).resolves.toEqual({
			kind: "created",
			workspace: { id: "ws-new", name: "proj", status: "active" },
			next,
		})
		expect(ctx.ui.select).toHaveBeenCalledWith('Workspace "proj" is ready', [
			"Start a new session here",
			"Open a shell",
			"Done",
		])
	})

	it("a quota error shows the wizard again on Create with every answer kept", async () => {
		const ctx = makeCtx()
		vi.mocked(ctx.ui.select).mockResolvedValue("Done")
		const create = vi
			.fn()
			.mockRejectedValueOnce(new RemoteQuotaError("Unable to provision workspace: user CPU limit exceeded", 429))
			.mockResolvedValueOnce(undefined)
		const client = fakeClient({ create })
		const { showWizard, shown } = scriptedWizard(
			submitWith({
				name: "shop",
				credentials: CREDENTIALS,
				credentialsUnchecked: new Set(["s-gh"]),
				stepIndex: CREATE_TAB,
			}),
			(o) => ({ kind: "submit", state: o.initial }),
		)
		const outcome = await run(ctx, { client, showWizard })
		expect(shown[1]?.initial).toMatchObject({
			name: "shop",
			credentials: CREDENTIALS,
			credentialsUnchecked: new Set(["s-gh"]),
			template: { kind: "template" },
			stepIndex: CREATE_TAB,
			createError: "You've reached your workspace limit: user CPU limit exceeded.",
		})
		expect(client.waitUntilReady).toHaveBeenCalledTimes(1)
		expect(outcome).toMatchObject({ kind: "created", workspace: { id: "ws-new" } })
		expect(notices(ctx, "info")).toEqual([])
	})

	it("every retry uses the same id, so a lost reply cannot make a second workspace", async () => {
		const ctx = makeCtx()
		vi.mocked(ctx.ui.select).mockResolvedValue("Done")
		let n = 0
		const newId = vi.fn(() => `ws-${++n}`)
		const create = vi
			.fn<CreateClient["create"]>()
			.mockRejectedValueOnce(new Error("This operation was aborted"))
			.mockRejectedValueOnce(new RemoteNetworkError("Missing uri in workspace response"))
			.mockResolvedValueOnce(undefined)
		const client = fakeClient({ create })
		const { showWizard } = scriptedWizard(submitWith(), submitWith({ name: "renamed" }), submitWith())
		const outcome = await run(ctx, { client, showWizard, newId })
		expect(create.mock.calls.map(([input]) => input.id)).toEqual(["ws-1", "ws-1", "ws-1"])
		expect(create.mock.calls[1]?.[0].name).toBe("renamed")
		expect(client.waitUntilReady).toHaveBeenCalledWith("ws-1", expect.any(AbortSignal), expect.any(Function))
		expect(outcome).toMatchObject({ kind: "created", workspace: { id: "ws-1" } })
	})

	it("mints a new uuid each time the wizard is opened", async () => {
		const ids: string[] = []
		for (let i = 0; i < 2; i++) {
			const ctx = makeCtx()
			vi.mocked(ctx.ui.select).mockResolvedValue("Done")
			const client = fakeClient({
				create: vi.fn(async ({ id }) => {
					ids.push(id)
				}),
			})
			await run(ctx, { client, showWizard: scriptedWizard(submitWith()).showWizard, newId: undefined })
		}
		expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/)
		expect(ids[1]).toMatch(/^[0-9a-f-]{36}$/)
		expect(ids[0]).not.toBe(ids[1])
	})

	it("a 403 shows the server message on the Create tab", async () => {
		const ctx = makeCtx()
		const client = fakeClient({
			create: vi.fn(async () => Promise.reject(new RemoteAuthError("Forbidden", 403, "template is required"))),
		})
		const { showWizard, shown } = scriptedWizard(submitWith(), () => ({ kind: "cancel" }))
		await expect(run(ctx, { client, showWizard })).resolves.toEqual({ kind: "cancelled" })
		expect(shown[1]?.initial.createError).toBe("Template is required. Ask an admin, or pick another template.")
		expect(shown[1]?.initial.stepIndex).toBe(CREATE_TAB)
	})

	it("a readiness timeout tells the user and does not create again", async () => {
		const ctx = makeCtx()
		const client = fakeClient({
			waitUntilReady: vi.fn(async () =>
				Promise.reject(new RemoteNetworkError("Workspace did not become ready within 600s (last probe: x)")),
			),
		})
		const { showWizard } = scriptedWizard(submitWith())
		await expect(run(ctx, { client, showWizard })).resolves.toEqual({ kind: "cancelled" })
		expect(notices(ctx, "warning")).toEqual(["The workspace did not start in time. Try again from /remote-workspaces."])
		expect(client.create).toHaveBeenCalledTimes(1)
		expect(showWizard).toHaveBeenCalledTimes(1)
		expect(ctx.ui.select).not.toHaveBeenCalled()
	})

	it("another start failure says the workspace exists", async () => {
		const ctx = makeCtx()
		const client = fakeClient({
			waitUntilReady: vi.fn(async () => Promise.reject(new RemoteNetworkError("Missing uri"))),
		})
		await run(ctx, { client, showWizard: scriptedWizard(submitWith()).showWizard })
		expect(notices(ctx, "warning")).toEqual([
			"The workspace was created, but kimchi could not reach it: Missing uri. Try again from /remote-workspaces.",
		])
	})

	it("an abort while starting says the workspace is still starting", async () => {
		const controller = new AbortController()
		const ctx = makeCtx(controller.signal)
		const client = fakeClient({
			waitUntilReady: vi.fn(async () => {
				controller.abort()
				throw new RemoteNetworkError("Aborted while waiting for workspace to become ready")
			}),
		})
		await expect(run(ctx, { client, showWizard: scriptedWizard(submitWith()).showWizard })).resolves.toEqual({
			kind: "cancelled",
		})
		expect(notices(ctx, "info")).toEqual([
			'Workspace "proj" was created and is still starting. Open it later from /remote-workspaces.',
		])
		expect(notices(ctx, "warning")).toEqual([])
	})

	it("Esc on the progress overlay stops the wait", async () => {
		const ctx = makeCtx()
		let progressCancel: (() => void) | undefined
		vi.mocked(ctx.ui.custom).mockImplementation((factory) => {
			const panel = factory({ requestRender: vi.fn() } as never, ctx.ui.theme, {} as never, () => {}) as {
				handleInput?: (data: string) => void
			}
			progressCancel = () => panel.handleInput?.("\x1b")
			return new Promise(() => {})
		})
		const client = fakeClient({
			waitUntilReady: vi.fn(async (_id: string, signal: AbortSignal) => {
				progressCancel?.()
				expect(signal.aborted).toBe(true)
				throw new RemoteNetworkError("Aborted while waiting for workspace to become ready")
			}),
		})
		await expect(run(ctx, { client, showWizard: scriptedWizard(submitWith()).showWizard })).resolves.toEqual({
			kind: "cancelled",
		})
		expect(notices(ctx, "info")[0]).toContain("is still starting")
	})

	describe("raw input capture while the progress is open", () => {
		it("holds it during the create and the wait, and releases it before the next question", async () => {
			const ctx = makeCtx()
			const seen: boolean[] = []
			vi.mocked(ctx.ui.select).mockImplementation(async () => {
				seen.push(isRawInputCaptureActive())
				return "Done"
			})
			const client = fakeClient({
				create: vi.fn(async () => {
					seen.push(isRawInputCaptureActive())
				}),
				waitUntilReady: vi.fn(async () => {
					seen.push(isRawInputCaptureActive())
				}),
			})
			await run(ctx, { client, showWizard: scriptedWizard(submitWith()).showWizard })
			expect(seen).toEqual([true, true, false])
		})

		it("releases it after a failed create, so the wizard shows again without it", async () => {
			const ctx = makeCtx()
			const client = fakeClient({ create: vi.fn(async () => Promise.reject(new Error("HTTP 500"))) })
			const captured: boolean[] = []
			const { showWizard } = scriptedWizard(submitWith(), () => {
				captured.push(isRawInputCaptureActive())
				return { kind: "cancel" }
			})
			await run(ctx, { client, showWizard })
			expect(captured).toEqual([false])
			expect(isRawInputCaptureActive()).toBe(false)
		})

		it("releases it when the workspace does not start", async () => {
			const ctx = makeCtx()
			const client = fakeClient({ waitUntilReady: vi.fn(async () => Promise.reject(new Error("boom"))) })
			await expect(run(ctx, { client, showWizard: scriptedWizard(submitWith()).showWizard })).resolves.toEqual({
				kind: "cancelled",
			})
			expect(isRawInputCaptureActive()).toBe(false)
		})
	})

	describe("progress overlay copy", () => {
		/** Mounts the real progress panel and lets the test press keys and read it. */
		function mountProgress(ctx: TeleportContext) {
			const panel: { current?: Component } = {}
			vi.mocked(ctx.ui.custom).mockImplementation((factory) => {
				panel.current = factory({ requestRender: vi.fn() } as never, ctx.ui.theme, {} as never, () => {}) as Component
				return new Promise(() => {})
			})
			return {
				text: () => stripTerminalSequences((panel.current?.render(100) ?? []).join("\n")),
				press: (data: string) => panel.current?.handleInput?.(data),
			}
		}

		it("says which workspace it creates and that Esc only stops the wait", async () => {
			const ctx = makeCtx()
			const progress = mountProgress(ctx)
			let shown = ""
			const client = fakeClient({
				waitUntilReady: vi.fn(async () => {
					shown = progress.text()
				}),
			})
			vi.mocked(ctx.ui.select).mockResolvedValue("Done")
			await run(ctx, { client, showWizard: scriptedWizard(submitWith({ name: " shop " })).showWizard })
			expect(shown).toMatch(/│ Creating shop\s+│/)
			expect(shown).toContain("Esc stops waiting. The workspace is still created.")
			expect(shown).not.toContain("input disabled")
			expect(shown).not.toContain("Packing the jar")
		})

		it("Esc during the create call waits for it, keeps the workspace and says it is still starting", async () => {
			const ctx = makeCtx()
			const progress = mountProgress(ctx)
			let shown = ""
			const client = fakeClient({
				create: vi.fn(async () => {
					progress.press("\x1b")
					shown = progress.text()
				}),
			})
			await expect(run(ctx, { client, showWizard: scriptedWizard(submitWith()).showWizard })).resolves.toEqual({
				kind: "cancelled",
			})
			expect(shown).toContain("Cancelling…")
			expect(client.create).toHaveBeenCalledTimes(1)
			expect(client.waitUntilReady).not.toHaveBeenCalled()
			expect(notices(ctx, "info")).toEqual([
				'Workspace "proj" was created and is still starting. Open it later from /remote-workspaces.',
			])
		})
	})

	it("fails without showing anything when the identity is unknown", async () => {
		const ctx = makeCtx()
		const { showWizard } = scriptedWizard()
		await expect(
			openCreateWizard(
				ctx,
				createFakeRemoteWorkspaceService({ failures: { identity: new Error("401") } }),
				{ firstWorkspace: true },
				{ client: fakeClient(), showWizard },
			),
		).rejects.toThrow("401")
		expect(showWizard).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})

describe("openCreateWizard: usage facts", () => {
	const STARTED = "remote-workspace:create_started"
	const ENDED = "remote-workspace:create_ended"

	async function facts(ctx: TeleportContext, deps: CreateWizardDeps, firstWorkspace = false) {
		const publish = vi.fn()
		await openCreateWizard(
			ctx,
			createFakeRemoteWorkspaceService({ orgId: "org-7" }),
			{ firstWorkspace, publish },
			{ gitClient: fakeGitClient(), newId: () => "ws-new", newName: () => "proj", ...deps },
		)
		return publish.mock.calls
	}

	const cancelOn =
		(stepIndex: number) =>
		(o: ShowWizardOptions): WizardExit => ({ kind: "cancel", state: { ...o.initial, stepIndex } })

	it.each([
		[0, "name"],
		[1, "template"],
		[2, "git"],
		[3, "credentials"],
		[4, "create"],
	])("a cancel on tab %i reports the step %s", async (stepIndex, lastStep) => {
		const { showWizard } = scriptedWizard(cancelOn(stepIndex))
		expect(await facts(makeCtx(), { client: fakeClient(), showWizard }, true)).toEqual([
			[STARTED, { firstWorkspace: true }],
			[ENDED, { result: "cancelled", lastStep, failedAttempts: 0 }],
		])
	})

	it("leaves the step out when the session ended the wizard", async () => {
		const { showWizard } = scriptedWizard(() => ({ kind: "cancel" }))
		const calls = await facts(makeCtx(), { client: fakeClient(), showWizard })
		expect(calls[1]).toEqual([ENDED, { result: "cancelled", lastStep: undefined, failedAttempts: 0 }])
	})

	it("a cancel after failed creates reports the count and the last reason", async () => {
		const create = vi
			.fn()
			.mockRejectedValueOnce(new Error("boom"))
			.mockRejectedValueOnce(new RemoteQuotaError("CPU limit", 429))
		const { showWizard, shown } = scriptedWizard(submitWith(), submitWith(), cancelOn(CREATE_TAB))
		const calls = await facts(makeCtx(), { client: fakeClient({ create }), showWizard })
		expect(shown).toHaveLength(3)
		expect(calls).toEqual([
			[STARTED, { firstWorkspace: false }],
			[ENDED, { result: "cancelled", lastStep: "create", failedAttempts: 2, reason: "quota" }],
		])
	})

	it("a retry that works reports one created workspace, without a reason", async () => {
		const create = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(undefined)
		const { showWizard } = scriptedWizard(submitWith(), submitWith({ stepIndex: CREATE_TAB }))
		const calls = await facts(makeCtx(), { client: fakeClient({ create }), showWizard })
		expect(calls[1]).toEqual([
			ENDED,
			{ result: "created", lastStep: "create", ready: true, workspaceId: "ws-new", failedAttempts: 1 },
		])
		expect(calls).toHaveLength(2)
	})

	it("counts a workspace that was created but did not start in time", async () => {
		const waitUntilReady = vi.fn(async () =>
			Promise.reject(new RemoteNetworkError("Workspace did not become ready within 600s (last probe: x)")),
		)
		const { showWizard } = scriptedWizard(submitWith({ stepIndex: CREATE_TAB }))
		const calls = await facts(makeCtx(), { client: fakeClient({ waitUntilReady }), showWizard })
		expect(calls[1]?.[1]).toEqual({
			result: "created",
			lastStep: "create",
			ready: false,
			reason: "not_ready",
			workspaceId: "ws-new",
			failedAttempts: 0,
		})
	})

	it("counts a workspace when the wait was stopped", async () => {
		const abort = new AbortController()
		const waitUntilReady = vi.fn(async () => {
			abort.abort()
			throw new RemoteNetworkError("Aborted while waiting for workspace to become ready")
		})
		const { showWizard } = scriptedWizard(submitWith())
		const calls = await facts(makeCtx(abort.signal), { client: fakeClient({ waitUntilReady }), showWizard })
		expect(calls[1]?.[1]).toMatchObject({ result: "created", ready: false, reason: "aborted" })
	})

	it("reports the hand-off to the template console", async () => {
		const { showWizard } = scriptedWizard((o) => ({
			kind: "open-templates-console",
			state: { ...o.initial, stepIndex: 1 },
		}))
		const calls = await facts(makeCtx(), { client: fakeClient(), showWizard })
		expect(calls[1]).toEqual([ENDED, { result: "template_console", lastStep: "template", failedAttempts: 0 }])
	})
})
