import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
	resolveClonePlan: vi.fn(),
	isBranchOnOrigin: vi.fn(),
	resolveBaseBranch: vi.fn(),
	authenticateWorkspace: vi.fn(),
	waitForWorkspaceReady: vi.fn(),
	createSession: vi.fn(),
	readLocalGitConfig: vi.fn(),
	getGitRemoteHost: vi.fn(),
	readGitToken: vi.fn(),
	provisionGitIdentity: vi.fn(),
	provisionGitCredential: vi.fn(),
	provisionHarnessConfig: vi.fn(),
	createTeleportProgress: vi.fn(),
	createTabsOverlay: vi.fn(),
	progress: {
		step: vi.fn(),
		complete: vi.fn(),
		finish: vi.fn(),
		stop: vi.fn(),
	},
}))

vi.mock("../teleport/provisioning/clone-plan.js", async (importOriginal) => ({
	...(await importOriginal<typeof ClonePlanModule>()),
	resolveClonePlan: m.resolveClonePlan,
}))
vi.mock("./origin-branch.js", () => ({ isBranchOnOrigin: m.isBranchOnOrigin }))
vi.mock("../remote-run/git-workflow.js", () => ({ resolveBaseBranch: m.resolveBaseBranch }))
vi.mock("../../sandbox/cloud/auth.js", () => ({ authenticateWorkspace: m.authenticateWorkspace }))
vi.mock("../../sandbox/cloud/readiness.js", () => ({ waitForWorkspaceReady: m.waitForWorkspaceReady }))
vi.mock("../../sandbox/worker/client.js", () => ({ WorkerClient: class {} }))
vi.mock("../../sandbox/worker/sessions.js", () => ({ createSession: m.createSession }))
vi.mock("../../sandbox/git-credentials.js", () => ({
	readLocalGitConfig: m.readLocalGitConfig,
	getGitRemoteHost: m.getGitRemoteHost,
}))
vi.mock("../../config.js", () => ({ readGitToken: m.readGitToken }))
vi.mock("../teleport/provisioning/git-provision.js", () => ({
	provisionGitIdentity: m.provisionGitIdentity,
	provisionGitCredential: m.provisionGitCredential,
}))
vi.mock("../teleport/provisioning/harness-config.js", () => ({ provisionHarnessConfig: m.provisionHarnessConfig }))
vi.mock("../teleport/ui/progress.js", () => ({ createTeleportProgress: m.createTeleportProgress }))
vi.mock("../teleport/overlay/overlay-component.js", () => ({ createTabsOverlay: m.createTabsOverlay }))

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { RemoteQuotaError } from "../../sandbox/cloud/types.js"
import { createContext } from "../__mocks__/context.js"
import { TeleportRefusal } from "../teleport/commands/errors.js"
import type * as ClonePlanModule from "../teleport/provisioning/clone-plan.js"
import { ClonePlanError } from "../teleport/provisioning/clone-plan.js"
import type { TeleportContext } from "../teleport/types.js"
import { newSessionName, startNewSession, wakeActivityLabel } from "./new-session.js"
import type { WorkspaceTarget } from "./service.js"

const CREDS = { connectToken: "ctok", expiresAt: "2030-01-01T00:00:00Z", wsUrl: "wss://w.example", host: "w.example" }
const TARGET: WorkspaceTarget = { id: "w-1", name: "alpha", status: "active" }
const PLAN = {
	url: "git@github.com:acme/widgets.git",
	httpsUrl: "https://github.com/acme/widgets.git",
	branch: "feat-x",
}

function makeCtx(over: Partial<TeleportContext> = {}): { ctx: TeleportContext; ui: ExtensionUIContext } {
	const { ui } = createContext()
	const ctx: TeleportContext = {
		credentials: { token: "tok" },
		endpoint: "http://api",
		cwd: "/work/My Project",
		mode: "tui",
		ui,
		...over,
	}
	return { ctx, ui }
}

function notices(ui: ExtensionUIContext, severity: "info" | "warning" | "error"): string[] {
	return vi
		.mocked(ui.notify)
		.mock.calls.filter(([, s]) => s === severity)
		.map(([text]) => text)
}

function createdRequests(): unknown[] {
	return m.createSession.mock.calls.map((c) => c[2])
}

beforeEach(() => {
	for (const fn of Object.values(m)) if (typeof fn === "function") fn.mockReset()
	for (const fn of Object.values(m.progress)) fn.mockReset()
	m.resolveClonePlan.mockResolvedValue(PLAN)
	m.isBranchOnOrigin.mockResolvedValue(true)
	m.resolveBaseBranch.mockReturnValue("main")
	m.authenticateWorkspace.mockResolvedValue(CREDS)
	m.waitForWorkspaceReady.mockResolvedValue(undefined)
	m.createSession.mockImplementation(async (_client, name: string) => ({ name, agentMode: "PTY" }))
	m.readLocalGitConfig.mockResolvedValue({ name: "Ada", email: "ada@example.com" })
	m.getGitRemoteHost.mockResolvedValue("github.com")
	m.readGitToken.mockReturnValue("ghp_saved")
	m.provisionGitIdentity.mockResolvedValue(undefined)
	m.provisionGitCredential.mockResolvedValue(undefined)
	m.provisionHarnessConfig.mockResolvedValue({ ok: true })
	m.createTeleportProgress.mockReturnValue(m.progress)
	m.createTabsOverlay.mockReturnValue("overlay-factory")
})

describe("newSessionName", () => {
	it("slugs the folder name and adds the suffix", () => {
		expect(newSessionName("/work/My Project", "abc123")).toBe("my-project-abc123")
	})

	it("uses kimchi when the folder has no usable characters", () => {
		expect(newSessionName("/", "abc123")).toBe("kimchi-abc123")
		expect(newSessionName("/work/__", "abc123")).toBe("kimchi-abc123")
	})

	it("caps the name at 40 characters without a dangling dash", () => {
		const name = newSessionName(`/work/${"a".repeat(32)}-tail-part`, "abc123")
		expect(name.length).toBeLessThanOrEqual(40)
		expect(name).toBe(`${"a".repeat(32)}-abc123`)
	})

	it("adds six random lowercase letters or digits by default", () => {
		for (let i = 0; i < 20; i++) expect(newSessionName("/work/proj")).toMatch(/^proj-[a-z0-9]{6}$/)
	})
})

describe("wakeActivityLabel", () => {
	it.each([
		["active", "Starting session"],
		["idle", "Starting session"],
		["hibernated", "Resuming remote workspace"],
		["starting", "Waiting for the workspace to start"],
	] as const)("%s → %s", (status, label) => {
		expect(wakeActivityLabel(status)).toBe(label)
	})
})

describe("startNewSession", () => {
	it("clones the current repo and branch, then attaches to the new session", async () => {
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)

		expect(notices(ui, "info")).toEqual(["Starting a session in alpha on acme/widgets (feat-x)."])
		expect(m.createSession).toHaveBeenCalledTimes(1)
		const [, name, req, opts] = m.createSession.mock.calls[0] ?? []
		expect(name).toMatch(/^my-project-[a-z0-9]{6}$/)
		expect(req).toEqual({
			agentMode: "PTY",
			cwd: "/home/sandbox/widgets",
			details: {
				git: { repo: PLAN.httpsUrl, branch: "feat-x", targetDirectory: "widgets", noHistory: true },
			},
		})
		expect(opts).toEqual({ signal: undefined, timeoutMs: 600_000 })
		expect(m.progress.finish).toHaveBeenCalledWith({
			id: "w-1",
			url: `wss://w.example/session/${name}/connect`,
			description: "alpha",
		})
		expect(m.createTabsOverlay).toHaveBeenCalledWith(
			expect.objectContaining({
				creds: CREDS,
				workspaceId: "w-1",
				workspaceName: "alpha",
				initialSession: { name, agentMode: "PTY" },
			}),
		)
		expect(ui.custom).toHaveBeenCalledWith("overlay-factory", expect.objectContaining({ overlay: true }))
	})

	it("wakes the workspace with its name and waits until it is ready", async () => {
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(m.authenticateWorkspace).toHaveBeenCalledWith("w-1", ctx.credentials, "alpha", { endpoint: "http://api" })
		expect(m.waitForWorkspaceReady).toHaveBeenCalledWith({
			wsUrl: CREDS.wsUrl,
			connectToken: CREDS.connectToken,
			signal: undefined,
		})
	})

	it.each([
		["active", "Starting session"],
		["hibernated", "Resuming remote workspace"],
		["starting", "Waiting for the workspace to start"],
	] as const)("shows the %s wake copy in the progress overlay", async (status, label) => {
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, { ...TARGET, status })
		expect(m.createTeleportProgress).toHaveBeenCalledWith(ui, { title: "Remote workspace", activityLabel: label })
	})

	it("starts on the default branch when the local branch is not on origin", async () => {
		m.isBranchOnOrigin.mockResolvedValue(false)
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(m.isBranchOnOrigin).toHaveBeenCalledWith("/work/My Project", "feat-x", undefined)
		expect(notices(ui, "info")).toEqual([
			"Your branch feat-x is not on origin, so the session starts on main.\nStarting a session in alpha on acme/widgets (main).",
		])
		expect(createdRequests()[0]).toMatchObject({ details: { git: { branch: "main" } } })
	})

	it("omits the branch when it is not on origin and no default branch is known", async () => {
		m.isBranchOnOrigin.mockResolvedValue(false)
		m.resolveBaseBranch.mockReturnValue(undefined)
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "info")).toEqual([
			"Your branch feat-x is not on origin, so the session starts on the default branch.\nStarting a session in alpha on acme/widgets.",
		])
		const req = createdRequests()[0] as { details: { git: { branch?: string } } }
		expect(req.details.git.branch).toBeUndefined()
	})

	it("uses the default branch on a detached HEAD without a warning", async () => {
		m.resolveClonePlan.mockResolvedValue({ ...PLAN, branch: undefined })
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(m.isBranchOnOrigin).not.toHaveBeenCalled()
		expect(notices(ui, "info")).toEqual(["Starting a session in alpha on acme/widgets (main)."])
	})

	it.each([
		["not-a-git-repo" as const],
		["no-origin" as const],
		["not-https" as const],
	])("clones nothing when the clone plan fails with %s", async (code) => {
		m.resolveClonePlan.mockRejectedValue(new ClonePlanError(code, "nope"))
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "info")).toEqual([
			"Starting a session in alpha. This folder isn't a git repo with an origin, so nothing is cloned.",
		])
		expect(createdRequests()).toEqual([{ agentMode: "PTY" }])
		expect(m.createTabsOverlay).toHaveBeenCalled()
	})

	it("rethrows an unexpected clone plan error before waking anything", async () => {
		m.resolveClonePlan.mockRejectedValue(new Error("spawn git ENOENT"))
		const { ctx } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toThrow("spawn git ENOENT")
		expect(m.authenticateWorkspace).not.toHaveBeenCalled()
	})

	it("retries without the clone when the first create fails, and warns", async () => {
		m.createSession.mockRejectedValueOnce(new Error("repository not found"))
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(createdRequests()).toEqual([expect.objectContaining({ details: expect.anything() }), { agentMode: "PTY" }])
		expect(m.createSession.mock.calls[1]?.[1]).toBe(m.createSession.mock.calls[0]?.[1])
		expect(notices(ui, "warning")).toContain(
			"Could not clone acme/widgets: repository not found. The session started in the workspace home.",
		)
		expect(m.createTabsOverlay).toHaveBeenCalled()
	})

	it.each([
		["a trailing newline", "repository not found\n"],
		["trailing CRLF and spaces", "repository not found\r\n  "],
	])("trims %s from the clone error in the warning", async (_label, message) => {
		m.createSession.mockRejectedValueOnce(new Error(message))
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "warning")).toContain(
			"Could not clone acme/widgets: repository not found. The session started in the workspace home.",
		)
	})

	it("keeps a line break inside the clone error", async () => {
		m.createSession.mockRejectedValueOnce(new Error("fatal: clone failed\nexit 128\n"))
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "warning")).toContain(
			"Could not clone acme/widgets: fatal: clone failed\nexit 128. The session started in the workspace home.",
		)
	})

	it("refuses when the retry without the clone fails too", async () => {
		m.createSession.mockRejectedValueOnce(new Error("clone failed")).mockRejectedValueOnce(new Error("worker down"))
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["Could not create session: worker down"])
		expect(m.progress.stop).toHaveBeenCalled()
		expect(m.createTabsOverlay).not.toHaveBeenCalled()
	})

	it("refuses without a retry when a create without a clone fails", async () => {
		m.resolveClonePlan.mockRejectedValue(new ClonePlanError("not-a-git-repo", "nope"))
		m.createSession.mockRejectedValue(new Error("worker down"))
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(m.createSession).toHaveBeenCalledTimes(1)
		expect(notices(ui, "error")).toEqual(["Could not create session: worker down"])
	})

	it("rethrows an aborted create without retrying", async () => {
		const controller = new AbortController()
		m.createSession.mockImplementation(async () => {
			controller.abort()
			throw new Error("aborted")
		})
		const { ctx } = makeCtx({ signal: controller.signal })
		await expect(startNewSession(ctx, TARGET)).rejects.toThrow("aborted")
		expect(m.createSession).toHaveBeenCalledTimes(1)
	})

	it("refuses with the authentication message when the wake fails", async () => {
		m.authenticateWorkspace.mockRejectedValue(new Error("403"))
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["Authentication failed: 403"])
		expect(m.progress.stop).toHaveBeenCalled()
		expect(m.createSession).not.toHaveBeenCalled()
	})

	it("passes a quota error through verbatim", async () => {
		m.authenticateWorkspace.mockRejectedValue(new RemoteQuotaError("Unable to provision workspace: CPU limit", 429))
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["Unable to provision workspace: CPU limit"])
	})

	it("refuses with the retry hint when the workspace does not start in time", async () => {
		m.waitForWorkspaceReady.mockRejectedValue(new Error("Workspace did not become ready within 600s"))
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["The workspace did not start in time. Try again from /remote-workspace."])
		expect(m.createSession).not.toHaveBeenCalled()
	})

	it("rethrows an abort while waiting for the workspace", async () => {
		const controller = new AbortController()
		controller.abort()
		m.waitForWorkspaceReady.mockRejectedValue(new Error("Aborted while waiting"))
		const { ctx, ui } = makeCtx({ signal: controller.signal })
		await expect(startNewSession(ctx, TARGET)).rejects.toThrow("Aborted while waiting")
		expect(notices(ui, "error")).toEqual([])
	})

	it("copies the git identity, the saved git token and the harness config", async () => {
		const { ctx } = makeCtx({ configPath: "/cfg.json" })
		await startNewSession(ctx, TARGET)
		expect(m.provisionGitIdentity).toHaveBeenCalledWith(
			expect.anything(),
			{ name: "Ada", email: "ada@example.com" },
			undefined,
		)
		expect(m.readGitToken).toHaveBeenCalledWith("github.com", "/cfg.json")
		expect(m.provisionGitCredential).toHaveBeenCalledWith(
			expect.anything(),
			{ gitHost: "github.com", gitToken: "ghp_saved" },
			undefined,
		)
		expect(m.provisionHarnessConfig).toHaveBeenCalledWith({
			remoteHost: "w.example",
			credentials: ctx.credentials,
			signal: undefined,
		})
	})

	it("skips the identity and the token when there is nothing local to copy", async () => {
		m.readLocalGitConfig.mockResolvedValue({})
		m.readGitToken.mockReturnValue(undefined)
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(m.provisionGitIdentity).not.toHaveBeenCalled()
		expect(m.provisionGitCredential).not.toHaveBeenCalled()
		expect(m.provisionHarnessConfig).toHaveBeenCalled()
	})

	it("skips the token lookup when the folder has no git host", async () => {
		m.getGitRemoteHost.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(m.readGitToken).not.toHaveBeenCalled()
		expect(m.provisionGitCredential).not.toHaveBeenCalled()
	})

	it("only warns when provisioning fails, and still starts the session", async () => {
		m.provisionGitIdentity.mockRejectedValue(new Error("id boom"))
		m.provisionGitCredential.mockRejectedValue(new Error("cred boom"))
		m.provisionHarnessConfig.mockResolvedValue({ ok: false, error: "rsync missing" })
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "warning")).toEqual(
			expect.arrayContaining([
				"Could not set git identity on sandbox: id boom",
				"Could not configure git credentials on sandbox: cred boom",
				"Could not sync harness config to sandbox: rsync missing",
			]),
		)
		expect(m.createSession).toHaveBeenCalled()
		expect(m.createTabsOverlay).toHaveBeenCalled()
	})

	it("treats failing local git reads as nothing to copy", async () => {
		m.readLocalGitConfig.mockRejectedValue(new Error("no git"))
		m.getGitRemoteHost.mockRejectedValue(new Error("no git"))
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(m.provisionGitIdentity).not.toHaveBeenCalled()
		expect(m.provisionGitCredential).not.toHaveBeenCalled()
		expect(m.createSession).toHaveBeenCalled()
	})
})
