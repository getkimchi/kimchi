import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
	NO_OAUTH_APPS_DESCRIPTION,
	NO_OAUTH_APPS_PROMPT,
} from "./remote-workspace-prototype-connectors.js"
import {
	CREATE_NEW_TEMPLATE,
	NEW_TEMPLATE_OPTION_ID,
	parseWorkspaceCreationAnswers,
	PROTOTYPE_OAUTH_APPS,
	PROTOTYPE_TEMPLATES,
	workspaceCreationQuestions,
} from "./workspace-creation-flow.js"

describe("workspaceCreationQuestions", () => {
	it("lists Name, Template, Connections, Credentials as stepped questions", () => {
		const questions = workspaceCreationQuestions()
		expect(questions.map((q) => q.label)).toEqual(["Name", "Template", "Connections", "Credentials"])
		expect(questions[0]?.type).toBe("text")
		expect(questions[0]?.defaultValue).toBeUndefined()
		expect(questions[0]?.placeholder).toBe("Start typing to enter name")
		expect(questions[1]?.options.some((o) => o.label === CREATE_NEW_TEMPLATE)).toBe(true)
		expect(questions[1]?.options.map((o) => o.id)).toEqual([
			...PROTOTYPE_TEMPLATES.map((t) => t.id),
			NEW_TEMPLATE_OPTION_ID,
		])
		expect(questions[2]?.type).toBe("multi")
		expect(questions[2]?.options.map((o) => o.id)).toEqual(PROTOTYPE_OAUTH_APPS.map((a) => a.id))
		expect(questions[2]?.prompt).toMatch(/Connect your accounts now/)
		expect(questions[2]?.prompt).toMatch(/You can not add them after the workspace is created/)
		expect(questions[2]?.description).toBeUndefined()
		expect(
			questions[2]?.options.every((o) => o.description === "Authenticate git and CLI tools inside remote workspaces"),
		).toBe(true)
		expect(questions[1]?.options.find((o) => o.id === NEW_TEMPLATE_OPTION_ID)?.description).toBeUndefined()
		expect(questions[3]?.prompt).toMatch(/can’t add these after the workspace is created/)
		expect(questions[3]?.options.find((o) => o.id === "skip")?.description).toBeUndefined()
	})

	it("shows the ask-admin Connectors state when no OAuth apps are configured", () => {
		const prev = process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS
		const dir = mkdtempSync(join(tmpdir(), "connectors-none-"))
		const file = join(dir, "connectors.json")
		writeFileSync(file, `${JSON.stringify({ connectors: "none" })}\n`)
		process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS = file
		try {
			const connections = workspaceCreationQuestions().find((q) => q.id === "connections")
			expect(connections?.type).toBe("single")
			expect(connections?.prompt).toBe(NO_OAUTH_APPS_PROMPT)
			expect(connections?.description).toBe(NO_OAUTH_APPS_DESCRIPTION)
			expect(connections?.options).toEqual([{ id: "continue", label: "Continue" }])
		} finally {
			rmSync(dir, { recursive: true, force: true })
			if (prev === undefined) delete process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS
			else process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS = prev
		}
	})
})

describe("parseWorkspaceCreationAnswers", () => {
	it("detects create-new-template", () => {
		expect(
			parseWorkspaceCreationAnswers({
				questions: [],
				cancelled: false,
				answers: [{ id: "template", value: NEW_TEMPLATE_OPTION_ID, label: CREATE_NEW_TEMPLATE, wasCustom: false }],
			}),
		).toEqual({ kind: "new-template" })
	})

	it("parses a ready create payload", () => {
		expect(
			parseWorkspaceCreationAnswers({
				questions: [],
				cancelled: false,
				answers: [
					{ id: "template", value: "team-frontend", label: "team-frontend", wasCustom: false },
					{ id: "name", value: "demo", label: "demo", wasCustom: true },
					{
						id: "connections",
						value: "github",
						label: "GitHub",
						wasCustom: false,
						values: ["github", "gitlab"],
						labels: ["GitHub", "GitLab"],
					},
					{ id: "credentials", value: "skip", label: "Skip", wasCustom: false },
				],
			}),
		).toEqual({
			kind: "ready",
			templateName: "team-frontend",
			workspaceName: "demo",
			connectionIds: ["github", "gitlab"],
			openCredentials: false,
		})
	})

	it("cancelled when form cancelled", () => {
		expect(parseWorkspaceCreationAnswers({ questions: [], cancelled: true, answers: [] })).toEqual({
			kind: "cancelled",
		})
	})
})

describe("runWorkspaceCreationFlow wiring", () => {
	function customSequence(results: unknown[]): ReturnType<typeof vi.fn> {
		const custom = vi.fn()
		for (const result of results) {
			custom.mockResolvedValueOnce(result)
		}
		return custom
	}

	it("opens templates console when new-template is chosen", async () => {
		const { runWorkspaceCreationFlow } = await import("./workspace-creation-flow.js")
		const openBrowser = vi.fn(async () => undefined)
		const wait = vi.fn(async () => undefined)
		const ctx = {
			cwd: "/tmp/x",
			ui: {
				custom: customSequence([
					{
						questions: [],
						cancelled: false,
						answers: [
							{ id: "template", value: NEW_TEMPLATE_OPTION_ID, label: CREATE_NEW_TEMPLATE, wasCustom: false },
						],
					},
				]),
				notify: vi.fn(),
				select: vi.fn(),
			},
		}
		const result = await runWorkspaceCreationFlow(ctx as never, { cwd: "/tmp/x" }, { openBrowser, wait })
		expect(result).toEqual({ action: "open-templates-console" })
		expect(openBrowser).not.toHaveBeenCalled()
	})

	it("runs the stepped form once then creates and starts Kimchi", async () => {
		const { runWorkspaceCreationFlow } = await import("./workspace-creation-flow.js")
		const openBrowser = vi.fn(async () => undefined)
		const wait = vi.fn(async () => undefined)
		const notify = vi.fn()
		const chooseEntry = vi.fn(async () => "kimchi" as const)
		const ctx = {
			cwd: "/tmp/not-git",
			ui: {
				custom: customSequence([
					{
						questions: [],
						cancelled: false,
						answers: [
							{ id: "template", value: "team-frontend", label: "team-frontend", wasCustom: false },
							{ id: "name", value: "demo", label: "demo", wasCustom: true },
							{
								id: "connections",
								value: "github",
								label: "GitHub",
								wasCustom: false,
								values: ["github"],
								labels: ["GitHub"],
							},
							{ id: "credentials", value: "skip", label: "Skip", wasCustom: false },
						],
					},
				]),
				notify: vi.fn(),
				select: vi.fn(),
			},
		}
		const result = await runWorkspaceCreationFlow(
			ctx as never,
			{ cwd: "/tmp/not-git" },
			{ openBrowser, wait, notify, chooseEntry },
		)
		expect(ctx.ui.custom).toHaveBeenCalledTimes(1)
		// OAuth opens when the user toggles Connections in the form — not after create.
		expect(openBrowser).not.toHaveBeenCalled()
		expect(chooseEntry).toHaveBeenCalledWith("demo")
		expect(result).toMatchObject({
			action: "start-kimchi",
			workspaceName: "demo",
			templateName: "team-frontend",
			cloned: false,
		})
	})

	it("opens OAuth immediately when a connection is toggled on", async () => {
		const { handleConnectionsMultiToggle } = await import("./workspace-creation-flow.js")
		const openBrowser = vi.fn(async () => undefined)
		const wait = vi.fn(async () => undefined)
		const notify = vi.fn()
		await handleConnectionsMultiToggle(
			{
				questionId: "connections",
				optionId: "github",
				selected: true,
				answers: [{ id: "name", value: "demo", label: "demo", wasCustom: true }],
			},
			{ openBrowser, wait, notify },
		)
		expect(openBrowser).toHaveBeenCalledWith(PROTOTYPE_OAUTH_APPS[0]?.authUrl)
		expect(wait).toHaveBeenCalled()
		expect(notify).toHaveBeenCalledWith("GitHub connected.", "info")
	})

	it("allows create with no connections selected", async () => {
		const { runWorkspaceCreationFlow } = await import("./workspace-creation-flow.js")
		const openBrowser = vi.fn(async () => undefined)
		const chooseEntry = vi.fn(async () => "kimchi" as const)
		const ctx = {
			cwd: "/tmp/x",
			ui: {
				custom: customSequence([
					{
						questions: [],
						cancelled: false,
						answers: [
							{ id: "name", value: "demo", label: "demo", wasCustom: true },
							{ id: "template", value: "kimchi-default", label: "kimchi-default", wasCustom: false },
							{ id: "credentials", value: "skip", label: "Skip", wasCustom: false },
						],
					},
				]),
				notify: vi.fn(),
				select: vi.fn(),
			},
		}
		const result = await runWorkspaceCreationFlow(ctx as never, { cwd: "/tmp/x" }, {
			openBrowser,
			wait: vi.fn(async () => undefined),
			notify: vi.fn(),
			chooseEntry,
		})
		expect(openBrowser).not.toHaveBeenCalled()
		expect(result).toMatchObject({ action: "start-kimchi", workspaceName: "demo" })
	})
})
