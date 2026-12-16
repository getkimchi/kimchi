import { writeFileSync } from "node:fs"
import { join } from "node:path"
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
				terminal.submit("/remote-workspaces")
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
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Sentry  not connected", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				await waitForText(terminal, "sentry.io", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain("Connect your accounts before you create the workspace.")
				expect(view).toContain("A workspace only gets the tokens that exist when it is created.")
				expect(view).toMatch(/Github {2}not connected\n {6,}github\.com/)
				expect(view).toMatch(/Gitlab {2}not connected\n {6,}gitlab\.com/)
				expect(view).toMatch(/Sentry {2}not connected\n {6,}sentry\.io/)
				const rows = ["Github  not connected", "Gitlab  not connected", "Sentry  not connected"].map((r) =>
					view.indexOf(r),
				)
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
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Your organization has no OAuth apps yet", {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				terminal.submit("")
				await waitForText(terminal, "> [x] aws", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain("[x] Github token")
				expect(view).toContain("[x] npm publish")
				expect(view).toContain("AWS_KEY · amazonaws.com")
				expect(view).toContain("GH_TOKEN · github.com")
				expect(view).toContain("NPM_TOKEN · registry.npmjs.org")
				const order = ["[x] aws", "[x] Github token", "[x] npm publish"].map((r) => view.indexOf(r))
				expect(order).toEqual([...order].sort((a, b) => a - b))
				expect(view).toContain("Add more…")
				trace.step("every credential starts checked, sorted by name")

				terminal.keyDown()
				terminal.keyDown()
				await waitForText(terminal, "> [x] npm publish", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.write(" ")
				await waitForText(terminal, "> [ ] npm publish", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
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
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Your organization has no OAuth apps yet", {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				terminal.submit("")
				await waitForText(terminal, "> [x] aws", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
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
				terminal.submit("/remote-workspaces")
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
				terminal.submit("/remote-workspaces")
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

test("Default creates the workspace from the repo's kimchi_workspace.yaml", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({ workspaces: [], templates: [] })
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-create-workspace-file",
				responses: [],
				seedHome: (_home, workDir) => {
					writeFileSync(
						join(workDir, "kimchi_workspace.yaml"),
						'resources:\n  cpu: "500m"\negressPolicy:\n  denyByDefault: true\n  allowed:\n    - github.com:443\n',
					)
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }
				},
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "from kimchi_workspace.yaml", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("server defaults")
				trace.step("the Default row says it uses the file")

				terminal.submit("")
				terminal.submit("")
				await waitForText(terminal, "You have no credentials yet.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Template: Default (from kimchi_workspace.yaml)", {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				terminal.submit("")
				await waitForText(terminal, "is ready", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				expect(puts(fake)).toHaveLength(1)
				expect(puts(fake)[0]?.body).toEqual({
					description: expect.any(String),
					options: {},
					spec: {
						resources: { cpu: "500m" },
						egressPolicy: { denyByDefault: true, allowed: ["github.com:443"] },
						secretMappings: {},
					},
				})
				trace.step("the create sends the file's values under spec")
			},
		)
	} finally {
		await fake.close()
	}
})
