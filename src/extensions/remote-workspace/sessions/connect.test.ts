import { beforeEach, describe, expect, it, vi } from "vitest"
import { RemoteQuotaError } from "../../../sandbox/cloud/types.js"
import { ClonePlanError } from "../../teleport/provisioning/clone-plan.js"
import { formatLocalPackagesWarning } from "../../teleport/provisioning/local-packages.js"
import {
	type ConnectCallbacks,
	type ConnectDeps,
	ConnectError,
	type ConnectInput,
	connectWorkspace,
	type PlanDeps,
	planClone,
	planResumeDir,
	provisionWorkspace,
} from "./connect.js"

const CREDS = { connectToken: "ctok", expiresAt: "2030-01-01T00:00:00Z", wsUrl: "wss://w.example", host: "w.example" }
const PLAN = {
	url: "git@github.com:acme/widgets.git",
	httpsUrl: "https://github.com/acme/widgets.git",
	branch: "feat-x",
}
const INPUT: ConnectInput = {
	workspaceId: "w-1",
	workspaceName: "alpha",
	cwd: "/work/My Project",
	credentials: { token: "tok" },
	endpoint: "http://api",
	configPath: "/cfg/config.json",
}

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((r) => {
		resolve = r
	})
	return { promise, resolve }
}

function makePlanDeps() {
	return {
		resolveClonePlan: vi.fn<PlanDeps["resolveClonePlan"]>().mockResolvedValue(PLAN),
		isBranchOnOrigin: vi.fn<PlanDeps["isBranchOnOrigin"]>().mockResolvedValue(true),
		resolveBaseBranch: vi.fn<PlanDeps["resolveBaseBranch"]>().mockReturnValue("main"),
	}
}

function makeConnectDeps() {
	return {
		authenticateWorkspace: vi.fn<ConnectDeps["authenticateWorkspace"]>().mockResolvedValue(CREDS),
		waitForWorkspaceReady: vi.fn<ConnectDeps["waitForWorkspaceReady"]>().mockResolvedValue(undefined),
		readLocalGitConfig: vi
			.fn<ConnectDeps["readLocalGitConfig"]>()
			.mockResolvedValue({ name: "Ada", email: "ada@example.com" }),
		getGitRemoteHost: vi.fn<ConnectDeps["getGitRemoteHost"]>().mockResolvedValue("github.com"),
		readGitToken: vi.fn<ConnectDeps["readGitToken"]>().mockReturnValue("saved-token"),
		provisionGitIdentity: vi.fn<ConnectDeps["provisionGitIdentity"]>().mockResolvedValue(undefined),
		provisionGitCredential: vi.fn<ConnectDeps["provisionGitCredential"]>().mockResolvedValue(undefined),
		provisionHarnessConfig: vi.fn<ConnectDeps["provisionHarnessConfig"]>().mockResolvedValue({ ok: true }),
	}
}

function makeCallbacks() {
	const events: string[] = []
	const cb: ConnectCallbacks = {
		onStep: vi.fn((label) => events.push(`step:${label}`)),
		onStepDone: vi.fn((label) => events.push(`done:${label}`)),
		onNotice: vi.fn((severity, message) => events.push(`${severity}:${message}`)),
	}
	return { cb, events }
}

function warnings(cb: ConnectCallbacks): string[] {
	return vi
		.mocked(cb.onNotice)
		.mock.calls.filter(([s]) => s === "warning")
		.map(([, text]) => text)
}

describe("planResumeDir", () => {
	it("names the repo's folder without checking the branch", async () => {
		const deps = makePlanDeps()
		await expect(planResumeDir({ cwd: INPUT.cwd }, deps)).resolves.toBe("widgets")
		expect(deps.isBranchOnOrigin).not.toHaveBeenCalled()
	})

	it.each(["not-a-git-repo", "no-origin", "not-https"] as const)("is undefined for %s", async (code) => {
		const deps = makePlanDeps()
		deps.resolveClonePlan.mockRejectedValue(new ClonePlanError(code, "no"))
		await expect(planResumeDir({ cwd: INPUT.cwd }, deps)).resolves.toBeUndefined()
	})

	it("passes other errors through", async () => {
		const deps = makePlanDeps()
		deps.resolveClonePlan.mockRejectedValue(new Error("boom"))
		await expect(planResumeDir({ cwd: INPUT.cwd }, deps)).rejects.toThrow("boom")
	})
})

describe("planClone", () => {
	let deps: ReturnType<typeof makePlanDeps>
	beforeEach(() => {
		deps = makePlanDeps()
	})

	it("plans a clone of the current repo and branch into the repo folder", async () => {
		const signal = new AbortController().signal
		const result = await planClone({ cwd: INPUT.cwd, workspaceName: "alpha", signal }, deps)

		expect(deps.resolveClonePlan).toHaveBeenCalledWith("/work/My Project", undefined, { signal })
		expect(deps.isBranchOnOrigin).toHaveBeenCalledWith("/work/My Project", "feat-x", signal)
		expect(deps.resolveBaseBranch).not.toHaveBeenCalled()
		expect(result).toEqual({
			clone: { httpsUrl: "https://github.com/acme/widgets.git", branch: "feat-x", dir: "widgets" },
			repo: "acme/widgets",
			notices: ["Starting a session in alpha on acme/widgets (feat-x)."],
		})
	})

	it("plans nothing when the folder is not a git repo with an origin", async () => {
		deps.resolveClonePlan.mockRejectedValue(new ClonePlanError("not-a-git-repo", "no"))
		const result = await planClone({ cwd: INPUT.cwd, workspaceName: "alpha" }, deps)

		expect(result).toEqual({
			notices: ["Starting a session in alpha. This folder isn't a git repo with an origin, so nothing is cloned."],
		})
		expect(deps.isBranchOnOrigin).not.toHaveBeenCalled()
	})

	it("starts on the default branch when the local branch is not on origin", async () => {
		deps.isBranchOnOrigin.mockResolvedValue(false)
		const result = await planClone({ cwd: INPUT.cwd, workspaceName: "alpha" }, deps)

		expect(deps.resolveBaseBranch).toHaveBeenCalledWith({ cwd: "/work/My Project" })
		expect(result.clone?.branch).toBe("main")
		expect(result.notices).toEqual([
			"Your branch feat-x is not on origin, so the session starts on main.",
			"Starting a session in alpha on acme/widgets (main).",
		])
	})

	it("omits the branch when it is not on origin and no default branch is known", async () => {
		deps.isBranchOnOrigin.mockResolvedValue(false)
		deps.resolveBaseBranch.mockReturnValue(undefined)
		const result = await planClone({ cwd: INPUT.cwd, workspaceName: "alpha" }, deps)

		expect(result.clone).toEqual({ httpsUrl: PLAN.httpsUrl, branch: undefined, dir: "widgets" })
		expect(result.notices).toEqual([
			"Your branch feat-x is not on origin, so the session starts on the default branch.",
			"Starting a session in alpha on acme/widgets.",
		])
	})

	it("uses the default branch on a detached HEAD without a warning", async () => {
		deps.resolveClonePlan.mockResolvedValue({ ...PLAN, branch: undefined })
		const result = await planClone({ cwd: INPUT.cwd, workspaceName: "alpha" }, deps)

		expect(deps.isBranchOnOrigin).not.toHaveBeenCalled()
		expect(deps.resolveBaseBranch).toHaveBeenCalledWith({ cwd: "/work/My Project" })
		expect(result.clone?.branch).toBe("main")
		expect(result.notices).toEqual(["Starting a session in alpha on acme/widgets (main)."])
	})

	it("omits the branch on a detached HEAD when no default branch is known", async () => {
		deps.resolveClonePlan.mockResolvedValue({ ...PLAN, branch: undefined })
		deps.resolveBaseBranch.mockReturnValue(undefined)
		const result = await planClone({ cwd: INPUT.cwd, workspaceName: "alpha" }, deps)

		expect(result.clone?.branch).toBeUndefined()
		expect(result.notices).toEqual(["Starting a session in alpha on acme/widgets."])
	})

	it("rethrows an unexpected clone plan error", async () => {
		const boom = new Error("git exploded")
		deps.resolveClonePlan.mockRejectedValue(boom)
		await expect(planClone({ cwd: INPUT.cwd, workspaceName: "alpha" }, deps)).rejects.toBe(boom)
	})

	it("uses the repo basename without .git as the folder", async () => {
		deps.resolveClonePlan.mockResolvedValue({
			url: "https://gitlab.example/group/sub/my-tool.git",
			httpsUrl: "https://gitlab.example/group/sub/my-tool.git",
			branch: "main",
		})
		const result = await planClone({ cwd: INPUT.cwd, workspaceName: "alpha" }, deps)

		expect(result.clone?.dir).toBe("my-tool")
		expect(result.repo).toBe("group/sub/my-tool")
	})

	it("labels the repo with the full URL when it has no path", async () => {
		deps.resolveClonePlan.mockResolvedValue({
			url: "https://h.example/",
			httpsUrl: "https://h.example/",
			branch: "main",
		})
		const result = await planClone({ cwd: INPUT.cwd, workspaceName: "alpha" }, deps)

		expect(result.repo).toBe("https://h.example/")
	})
})

describe("connectWorkspace", () => {
	let deps: ReturnType<typeof makeConnectDeps>
	beforeEach(() => {
		deps = makeConnectDeps()
	})

	it("wakes the workspace, waits until it is ready and reports each step", async () => {
		const { cb, events } = makeCallbacks()
		const signal = new AbortController().signal
		const creds = await connectWorkspace({ ...INPUT, signal }, cb, deps)

		expect(creds).toBe(CREDS)
		expect(deps.authenticateWorkspace).toHaveBeenCalledWith("w-1", { token: "tok" }, "alpha", {
			endpoint: "http://api",
		})
		expect(deps.waitForWorkspaceReady).toHaveBeenCalledWith({
			wsUrl: "wss://w.example",
			connectToken: "ctok",
			signal,
		})
		expect(events).toEqual([
			"step:Authenticating",
			"done:Authenticated",
			"step:Preparing sandbox",
			"done:Sandbox ready",
		])
	})

	it("fails with an auth error carrying the authentication message", async () => {
		deps.authenticateWorkspace.mockRejectedValue(new Error("401 Unauthorized"))
		const { cb, events } = makeCallbacks()

		const err = await connectWorkspace(INPUT, cb, deps).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(ConnectError)
		expect(err).toMatchObject({ kind: "auth", message: "Authentication failed: 401 Unauthorized" })
		expect(deps.waitForWorkspaceReady).not.toHaveBeenCalled()
		expect(events).toEqual(["step:Authenticating"])
	})

	it("passes a quota error through verbatim", async () => {
		deps.authenticateWorkspace.mockRejectedValue(new RemoteQuotaError("Unable to provision workspace: quota", 429))
		const err = await connectWorkspace(INPUT, makeCallbacks().cb, deps).catch((e: unknown) => e)

		expect(err).toMatchObject({ kind: "auth", message: "Unable to provision workspace: quota" })
	})

	it("fails with a not-ready error when the workspace does not start in time", async () => {
		deps.waitForWorkspaceReady.mockRejectedValue(new Error("timeout"))
		const { cb, events } = makeCallbacks()

		const err = await connectWorkspace(INPUT, cb, deps).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(ConnectError)
		expect(err).toMatchObject({
			kind: "not-ready",
			message: "The workspace did not start in time. Try again from /remote-workspaces.",
		})
		expect(events).toEqual(["step:Authenticating", "done:Authenticated", "step:Preparing sandbox"])
	})

	it("rethrows the original error when aborted while waiting", async () => {
		const controller = new AbortController()
		const abortErr = new Error("Aborted while waiting")
		deps.waitForWorkspaceReady.mockImplementation(async () => {
			controller.abort()
			throw abortErr
		})

		await expect(connectWorkspace({ ...INPUT, signal: controller.signal }, makeCallbacks().cb, deps)).rejects.toBe(
			abortErr,
		)
	})
})

describe("provisionWorkspace", () => {
	let deps: ReturnType<typeof makeConnectDeps>
	beforeEach(() => {
		deps = makeConnectDeps()
	})

	it("copies the git identity, the saved git token and the harness config", async () => {
		const { cb, events } = makeCallbacks()
		const signal = new AbortController().signal
		await provisionWorkspace({ ...INPUT, signal }, CREDS, cb, deps)

		expect(deps.readLocalGitConfig).toHaveBeenCalledWith("/work/My Project")
		expect(deps.getGitRemoteHost).toHaveBeenCalledWith("/work/My Project")
		expect(deps.readGitToken).toHaveBeenCalledWith("github.com", "/cfg/config.json")
		expect(deps.provisionGitIdentity).toHaveBeenCalledWith(
			expect.anything(),
			{ name: "Ada", email: "ada@example.com" },
			signal,
		)
		expect(deps.provisionGitCredential).toHaveBeenCalledWith(
			expect.anything(),
			{ gitHost: "github.com", gitToken: "saved-token" },
			signal,
		)
		expect(deps.provisionHarnessConfig).toHaveBeenCalledWith({
			remoteHost: "w.example",
			credentials: { token: "tok" },
			signal,
		})
		expect(events).toEqual(["step:Provisioning workspace", "done:Workspace provisioned"])
	})

	it("sets the identity when only the email is known", async () => {
		deps.readLocalGitConfig.mockResolvedValue({ email: "ada@example.com" })
		await provisionWorkspace(INPUT, CREDS, makeCallbacks().cb, deps)

		expect(deps.provisionGitIdentity).toHaveBeenCalledWith(
			expect.anything(),
			{ name: undefined, email: "ada@example.com" },
			undefined,
		)
	})

	it("skips the identity and the token when there is nothing local to copy", async () => {
		deps.readLocalGitConfig.mockResolvedValue({})
		deps.readGitToken.mockReturnValue(undefined)
		await provisionWorkspace(INPUT, CREDS, makeCallbacks().cb, deps)

		expect(deps.provisionGitIdentity).not.toHaveBeenCalled()
		expect(deps.provisionGitCredential).not.toHaveBeenCalled()
		expect(deps.provisionHarnessConfig).toHaveBeenCalled()
	})

	it("skips the token lookup when the folder has no git host", async () => {
		deps.getGitRemoteHost.mockResolvedValue(undefined)
		await provisionWorkspace(INPUT, CREDS, makeCallbacks().cb, deps)

		expect(deps.readGitToken).not.toHaveBeenCalled()
		expect(deps.provisionGitCredential).not.toHaveBeenCalled()
	})

	it("treats failing local git reads as nothing to copy", async () => {
		deps.readLocalGitConfig.mockRejectedValue(new Error("no git"))
		deps.getGitRemoteHost.mockRejectedValue(new Error("no git"))
		const { cb, events } = makeCallbacks()
		await provisionWorkspace(INPUT, CREDS, cb, deps)

		expect(deps.provisionGitIdentity).not.toHaveBeenCalled()
		expect(deps.provisionGitCredential).not.toHaveBeenCalled()
		expect(events).toEqual(["step:Provisioning workspace", "done:Workspace provisioned"])
	})

	it("only warns when provisioning fails, and still finishes the step", async () => {
		deps.provisionGitIdentity.mockRejectedValue(new Error("identity down"))
		deps.provisionGitCredential.mockRejectedValue("secret down")
		deps.provisionHarnessConfig.mockResolvedValue({ ok: false, error: "rsync failed" })
		const { cb, events } = makeCallbacks()
		await provisionWorkspace(INPUT, CREDS, cb, deps)

		expect(warnings(cb).sort()).toEqual([
			"Could not configure git credentials on sandbox: secret down",
			"Could not set git identity on sandbox: identity down",
			"Could not sync harness config to sandbox: rsync failed",
		])
		expect(events.at(-1)).toBe("done:Workspace provisioned")
	})

	it("does not warn about failures after an abort", async () => {
		const controller = new AbortController()
		controller.abort()
		deps.provisionGitIdentity.mockRejectedValue(new Error("aborted"))
		deps.provisionGitCredential.mockRejectedValue(new Error("aborted"))
		deps.provisionHarnessConfig.mockResolvedValue({ ok: false, error: "aborted" })
		const { cb } = makeCallbacks()
		await provisionWorkspace({ ...INPUT, signal: controller.signal }, CREDS, cb, deps)

		expect(cb.onNotice).not.toHaveBeenCalled()
	})

	it("rethrows when the harness config sync rejects", async () => {
		const boom = new Error("aborted rsync")
		deps.provisionHarnessConfig.mockRejectedValue(boom)
		const { cb, events } = makeCallbacks()

		await expect(provisionWorkspace(INPUT, CREDS, cb, deps)).rejects.toBe(boom)
		expect(events).toEqual(["step:Provisioning workspace"])
	})

	it("warns once about omitted local packages and returns them", async () => {
		const sources = ["./local-package", "/Users/me/other"]
		deps.provisionHarnessConfig.mockResolvedValue({ ok: true, omittedLocalPackages: sources })
		const { cb } = makeCallbacks()
		const result = await provisionWorkspace(INPUT, CREDS, cb, deps)

		expect(result).toEqual(sources)
		expect(cb.onNotice).toHaveBeenCalledTimes(1)
		expect(cb.onNotice).toHaveBeenCalledWith("warning", formatLocalPackagesWarning(sources))
	})

	it("returns no sources and no package warning when nothing was omitted", async () => {
		const { cb } = makeCallbacks()
		expect(await provisionWorkspace(INPUT, CREDS, cb, deps)).toEqual([])
		deps.provisionHarnessConfig.mockResolvedValue({ ok: true, omittedLocalPackages: [] })
		expect(await provisionWorkspace(INPUT, CREDS, cb, deps)).toEqual([])
		expect(cb.onNotice).not.toHaveBeenCalled()
	})

	it("returns no sources when the config sync fails", async () => {
		deps.provisionHarnessConfig.mockResolvedValue({ ok: false, error: "rsync failed" })
		const { cb } = makeCallbacks()

		expect(await provisionWorkspace(INPUT, CREDS, cb, deps)).toEqual([])
		expect(warnings(cb)).toEqual(["Could not sync harness config to sandbox: rsync failed"])
	})

	it("shows no package warning and returns no sources when aborted", async () => {
		const controller = new AbortController()
		deps.provisionHarnessConfig.mockImplementation(async () => {
			controller.abort()
			return { ok: true, omittedLocalPackages: ["./local-package"] }
		})
		const { cb } = makeCallbacks()

		expect(await provisionWorkspace({ ...INPUT, signal: controller.signal }, CREDS, cb, deps)).toEqual([])
		expect(cb.onNotice).not.toHaveBeenCalled()
	})

	it("runs the three copies in parallel", async () => {
		const identity = deferred<void>()
		const credential = deferred<void>()
		const harness = deferred<{ ok: boolean }>()
		deps.provisionGitIdentity.mockReturnValue(identity.promise)
		deps.provisionGitCredential.mockReturnValue(credential.promise)
		deps.provisionHarnessConfig.mockReturnValue(harness.promise)
		const { cb, events } = makeCallbacks()

		const run = provisionWorkspace(INPUT, CREDS, cb, deps)
		await vi.waitFor(() => {
			expect(deps.provisionGitIdentity).toHaveBeenCalled()
			expect(deps.provisionGitCredential).toHaveBeenCalled()
			expect(deps.provisionHarnessConfig).toHaveBeenCalled()
		})
		expect(events).toEqual(["step:Provisioning workspace"])

		identity.resolve()
		credential.resolve()
		harness.resolve({ ok: true })
		await run
		expect(events).toEqual(["step:Provisioning workspace", "done:Workspace provisioned"])
	})
})
