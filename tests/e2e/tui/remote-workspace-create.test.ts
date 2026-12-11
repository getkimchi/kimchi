import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import {
	type FakeRemoteWorkspace,
	MIXED_OAUTH_APPS,
	startFakeRemoteWorkspace,
} from "./support/fake-remote-workspace.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const TEMPLATES = [
	{
		id: "t-py",
		name: "python",
		description: "Python 3.12",
		spec: { resources: { cpu: "2", memory: "4Gi" } },
	},
	{ id: "t-node", name: "node", description: "Node and pnpm", spec: { resources: { cpu: "4", memory: "8Gi" } } },
]

function puts(fake: FakeRemoteWorkspace) {
	return fake.calls.filter((c) => c.method === "PUT")
}

test("a user with no workspace creates one and stops", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({ workspaces: [], templates: TEMPLATES })
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-create",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForText(terminal, "Workspace name", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("no workspaces opens the wizard on the Name tab")

				// The name starts as the folder name; replace it.
				terminal.write("\x7f".repeat(60))
				terminal.write("shop")
				await waitForText(terminal, "> shop█", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "4 vCPU · 8Gi", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("+ Create new template…")
				trace.step("the template step lists templates with their size")

				terminal.write("pnpm")
				await waitForText(terminal, (text) => text.includes("Filter: pnpm") && !text.includes("Python 3.12"), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				terminal.submit("")
				await waitForText(terminal, "Your organization has no OAuth apps yet", {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				trace.step("filtering picks the node template")

				expect(viewText(terminal)).toContain("□ Connections")
				// The Connections step is optional: Continue goes on.
				terminal.submit("")
				await waitForText(terminal, "You have no credentials yet.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })

				terminal.submit("")
				await waitForText(terminal, "Press Enter to create workspace", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("Template: node")
				terminal.submit("")
				await waitForText(terminal, 'Workspace "shop" is ready', { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				trace.step("create runs and the ready choice shows")

				terminal.keyDown()
				terminal.keyDown()
				terminal.submit("")
				await waitForText(terminal, (text) => !text.includes("is ready"), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				const created = puts(fake)
				expect(created).toHaveLength(1)
				expect(created[0]?.body).toEqual({
					description: "shop",
					options: {},
					spec: { secretMappings: {} },
					templateName: "node",
				})
				expect(fake.calls.some((c) => c.path.endsWith(":resume"))).toBe(false)
				trace.step("Done stops after one PUT with the name and template")
			},
		)
	} finally {
		await fake.close()
	}
})

test("the Connections step lists every manually added OAuth app", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({ workspaces: [], templates: TEMPLATES, oauthApps: MIXED_OAUTH_APPS })
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-create-connections",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Sentry · sentry.io  not connected", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain("Connect your accounts before you create the workspace.")
				const rows = ["Github · github.com", "Gitlab · gitlab.com", "Sentry · sentry.io"].map((r) => view.indexOf(r))
				expect(rows.every((i) => i >= 0)).toBe(true)
				expect(rows).toEqual([...rows].sort((a, b) => a - b))
				expect(view).not.toContain("Sentry MCP server")
				trace.step("GitHub and GitLab come first, then Sentry; the MCP-only app is hidden")

				terminal.keyEscape()
				await waitForText(terminal, "No workspace was created", { timeoutMs: INPUT_TIMEOUT_MS })
				expect(puts(fake)).toEqual([])
			},
		)
	} finally {
		await fake.close()
	}
})

const SECRETS = [
	{ id: "s-npm", env: "NPM_TOKEN", name: "npm publish", hostPattern: "registry.npmjs.org" },
	{ id: "s-gh", env: "GH_TOKEN", name: "Github token", hostPattern: "github.com" },
	{ id: "s-aws", env: "AWS_KEY", name: "aws", hostPattern: "amazonaws.com" },
]

test("unchecking a credential creates the workspace without it", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({ workspaces: [], templates: TEMPLATES, secrets: SECRETS })
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-create-credentials",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Your organization has no OAuth apps yet", {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				terminal.submit("")
				await waitForText(terminal, "> [x] AWS_KEY", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain("[x] GH_TOKEN")
				expect(view).toContain("[x] NPM_TOKEN")
				expect(view).toContain("npm publish · registry.npmjs.org")
				expect(view).toContain("Add more…")
				trace.step("every credential starts checked, sorted by name")

				terminal.keyDown()
				terminal.keyDown()
				await waitForText(terminal, "> [x] NPM_TOKEN", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.write(" ")
				await waitForText(terminal, "> [ ] NPM_TOKEN", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("Space unchecks the row")

				terminal.submit("")
				await waitForText(terminal, "Credentials: 2 of 3", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, 'Workspace "', { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				expect(puts(fake).map((c) => c.body)).toEqual([
					{
						description: expect.any(String),
						options: {},
						spec: { secretMappings: { AWS_KEY: "s-aws", GH_TOKEN: "s-gh" } },
						templateName: "python",
					},
				])
				trace.step("the create request names only the checked credentials")
			},
		)
	} finally {
		await fake.close()
	}
})

test("Enter on the credentials step keeps every credential", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({ workspaces: [], templates: TEMPLATES, secrets: SECRETS })
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-create-all-credentials",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Your organization has no OAuth apps yet", {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				terminal.submit("")
				await waitForText(terminal, "> [x] AWS_KEY", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Credentials: all (3)", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, 'Workspace "', { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				expect(puts(fake).map((c) => c.body)).toEqual([
					{ description: expect.any(String), options: {}, templateName: "python" },
				])
				trace.step("the create request leaves the choice to the server, which adds every credential")
			},
		)
	} finally {
		await fake.close()
	}
})

test("cancelling the wizard creates nothing", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({ workspaces: [], templates: TEMPLATES })
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-create-cancel",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.keyEscape()
				await waitForText(terminal, "No workspace was created", { timeoutMs: INPUT_TIMEOUT_MS })
				expect(puts(fake)).toEqual([])
				trace.step("Esc says nothing was created and makes no PUT")
			},
		)
	} finally {
		await fake.close()
	}
})

test("a failed create keeps the answers and shows the server's reason", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [],
		templates: [],
		createFailure: { status: 403, body: { message: "workspace creation is disabled for this organization" } },
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-create-forbidden",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "server defaults", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("an org without templates offers Default")

				terminal.submit("")
				// Continue on the Connections step, then on Credentials.
				terminal.submit("")
				// The request depends on the list, so it must be loaded.
				await waitForText(terminal, "You have no credentials yet.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Template: Default", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(
					terminal,
					"Workspace creation is disabled for this organization. Ask an admin, or pick another template.",
					{ timeoutMs: STARTUP_TIMEOUT_MS, full: false },
				)
				expect(viewText(terminal)).toContain("Template: Default")
				expect(puts(fake)).toHaveLength(1)
				expect(puts(fake)[0]?.body).toEqual({
					description: expect.any(String),
					options: {},
					spec: { secretMappings: {} },
				})
				trace.step("the 403 reason shows on the Create tab with the answers kept")
			},
		)
	} finally {
		await fake.close()
	}
})
