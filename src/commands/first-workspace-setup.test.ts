import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ACCOUNT_PATH_ENV, accountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import { takeStartupChoice } from "../extensions/remote-workspace-prototype-context.js"
import { PREFERENCES_PATH_ENV, readWorkspacePreferences } from "../extensions/remote-workspace-prototype-preferences.js"
import { NEW_TEMPLATE_OPTION_ID } from "../extensions/workspace-creation-flow.js"
import {
	credentialsConsoleUrl,
	DEFAULT_TEMPLATE_NAME,
	deferFirstWorkspaceSetupToSession,
	type FirstWorkspaceSessionUi,
	GIT_AUTH_URL,
	offerStartRemoteSession,
	prototypeOauthAppIds,
	prototypeTemplateIds,
	runFirstWorkspaceSetupInSession,
	START_REMOTE_KIMCHI,
	suggestWorkspaceName,
	templatesConsoleUrl,
} from "./first-workspace-setup.js"

function creationAnswers(overrides: {
	template?: string
	name?: string
	cancelled?: boolean
	connectionIds?: string[]
	credentials?: string
}) {
	if (overrides.cancelled) return { questions: [], answers: [], cancelled: true }
	const template = overrides.template ?? "team-frontend"
	const name = overrides.name ?? "project"
	const connectionIds = overrides.connectionIds ?? []
	const credentials = overrides.credentials ?? "skip"
	return {
		questions: [],
		cancelled: false,
		answers: [
			{ id: "template", value: template, label: template, wasCustom: false },
			{ id: "name", value: name, label: name, wasCustom: true },
			...(connectionIds.length > 0
				? [
						{
							id: "connections",
							value: connectionIds[0] ?? "",
							label: connectionIds[0] ?? "",
							wasCustom: false,
							values: connectionIds,
							labels: connectionIds,
						},
					]
				: []),
			{ id: "credentials", value: credentials, label: "Skip", wasCustom: false },
		],
	}
}

function customSequence(results: unknown[]) {
	const custom = vi.fn()
	for (const result of results) custom.mockResolvedValueOnce(result)
	return custom
}

describe("first workspace setup (to-be)", () => {
	it("suggests a workspace name from a folder or repo path", () => {
		expect(suggestWorkspaceName("https://github.com/acme/Shop-App.git")).toBe("shop-app")
		expect(suggestWorkspaceName("acme/checkout")).toBe("checkout")
		expect(suggestWorkspaceName("")).toBe("workspace")
	})

	it("uses the GitHub select-account OAuth link", () => {
		expect(GIT_AUTH_URL).toContain("github.com/login/oauth/select_account")
		expect(GIT_AUTH_URL).toContain("client_id=Iv23ctyZcC4tO2BPCByD")
	})

	it("exposes mock templates and OAuth apps for the stepped flow", () => {
		expect(prototypeTemplateIds()).toContain("team-frontend")
		expect(prototypeTemplateIds()).toContain(DEFAULT_TEMPLATE_NAME)
		expect(prototypeOauthAppIds()).toContain("github")
		expect(templatesConsoleUrl("https://app.example.com/")).toBe("https://app.example.com/templates")
		expect(credentialsConsoleUrl("https://app.example.com/")).toBe("https://app.example.com/credentials")
	})

	it("defers setup into a Kimchi session instead of running it pre-session", async () => {
		takeStartupChoice()
		await deferFirstWorkspaceSetupToSession()
		expect(takeStartupChoice()).toBe("first-workspace")
	})

	describe("in-session setup", () => {
		let dir: string
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "first-ws-"))
			writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: "none" }))
			writeFileSync(join(dir, "prefs.json"), JSON.stringify({ startLocation: "ask" }))
			vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
			vi.stubEnv(PREFERENCES_PATH_ENV, join(dir, "prefs.json"))
		})
		afterEach(() => {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		})

		function sessionUi(results: unknown[], entry = START_REMOTE_KIMCHI): FirstWorkspaceSessionUi {
			return {
				cwd: "/repo/project",
				ui: {
					custom: customSequence(results) as FirstWorkspaceSessionUi["ui"]["custom"],
					notify: vi.fn(),
					select: vi.fn(async () => entry),
				},
			}
		}

		it("marks the workspace ready after Connections OAuth and create", async () => {
			const ctx = sessionUi([
				creationAnswers({ name: "project", template: "team-frontend", connectionIds: ["github"] }),
			])
			const openBrowser = vi.fn(async () => undefined)
			const ready = await runFirstWorkspaceSetupInSession(ctx, {
				openBrowser,
				wait: async () => undefined,
			})
			expect(ready).toMatchObject({
				workspaceName: "project",
				templateName: "team-frontend",
				entry: "kimchi",
			})
			expect(ctx.ui.custom).toHaveBeenCalledTimes(1)
			// OAuth opens on Connections toggle in the live form; mocked answers skip that side effect.
			expect(ctx.ui.select).toHaveBeenCalledWith(
				expect.stringContaining("Workspace “project” is ready"),
				expect.any(Array),
			)
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Workspace “project” is ready"), "info")
			expect(accountWorkspaces()).toBe("one")
			expect(JSON.parse(readFileSync(join(dir, "account.json"), "utf8"))).toEqual({ workspaces: "one" })
			expect(readWorkspacePreferences()).toMatchObject({
				startLocation: "remote",
				defaultWorkspace: { workspaceName: "project", templateName: "team-frontend" },
			})
		})

		it("saves defaults when the user chooses SSH instead of Kimchi", async () => {
			const ctx = sessionUi([creationAnswers({})], "SSH into this workspace")
			const ready = await runFirstWorkspaceSetupInSession(ctx, {
				openBrowser: vi.fn(async () => undefined),
				wait: async () => undefined,
			})
			expect(ready).toMatchObject({ entry: "ssh", workspaceName: "project" })
			expect(accountWorkspaces()).toBe("one")
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("SSH would open"), "info")
		})

		it("opens the templates console when the user creates a new template", async () => {
			const ctx = sessionUi([creationAnswers({ template: NEW_TEMPLATE_OPTION_ID })])
			const openBrowser = vi.fn(async () => undefined)
			const ready = await runFirstWorkspaceSetupInSession(ctx, {
				openBrowser,
				wait: async () => undefined,
			})
			expect(ready).toBeUndefined()
			expect(openBrowser).toHaveBeenCalledWith(expect.stringContaining("/templates"))
			expect(accountWorkspaces()).toBe("none")
		})

		it("exits when the flow is cancelled", async () => {
			const ctx = sessionUi([creationAnswers({ cancelled: true })])
			const openBrowser = vi.fn(async () => undefined)
			const ready = await runFirstWorkspaceSetupInSession(ctx, {
				openBrowser,
				wait: async () => undefined,
			})
			expect(ready).toBeUndefined()
			expect(openBrowser).not.toHaveBeenCalled()
		})

		it("offers to start a Remote Kimchi session after the workspace is ready", async () => {
			const select = vi.fn(async () => START_REMOTE_KIMCHI)
			expect(await offerStartRemoteSession({ ui: { select } as never })).toBe(true)
			select.mockResolvedValueOnce("Not now")
			expect(await offerStartRemoteSession({ ui: { select } as never })).toBe(false)
		})
	})
})
