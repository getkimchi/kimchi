import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
	osType: vi.fn(),
	resolveGatewayCredentials: vi.fn(),
	runRemoteWorkspace: vi.fn(),
	createRemoteWorkspaceService: vi.fn(),
	ensureIncludeDirective: vi.fn(),
	syncSshConfig: vi.fn(),
}))

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof NodeOs>()
	return { ...actual, default: { ...actual, type: m.osType } }
})
vi.mock("../../config.js", async (importOriginal) => ({
	...(await importOriginal<typeof ConfigModule>()),
	loadConfig: vi.fn(() => ({ apiKey: "" })),
}))
vi.mock("../../auth/gateway-credentials.js", () => ({ resolveGatewayCredentials: m.resolveGatewayCredentials }))
vi.mock("./flow.js", () => ({ runRemoteWorkspace: m.runRemoteWorkspace }))
vi.mock("./service.js", () => ({ createRemoteWorkspaceService: m.createRemoteWorkspaceService }))
vi.mock("../teleport/ssh-config/sync.js", () => ({
	ensureIncludeDirective: m.ensureIncludeDirective,
	syncSshConfig: m.syncSshConfig,
}))

import type * as NodeOs from "node:os"
import type * as ConfigModule from "../../config.js"
import type { Workspace } from "../../sandbox/cloud/types.js"
import { createCommandContext } from "../__mocks__/context.js"
import { createFakeRemoteWorkspaceService } from "../__mocks__/remote-workspace-service.js"
import { TeleportRefusal } from "../teleport/commands/errors.js"
import type { TeleportContext } from "../teleport/types.js"
import remoteWorkspaceExtension from "./index.js"
import type { RemoteWorkspaceServiceDeps } from "./service.js"
import type { PublishRemoteWorkspaceEvent } from "./telemetry-events.js"

const emitMock = vi.fn()

function register(): ReturnType<typeof vi.fn> {
	const registerCommand = vi.fn()
	remoteWorkspaceExtension({ registerCommand, events: { emit: emitMock } } as unknown as ExtensionAPI)
	return registerCommand
}

function handlerOf(registerCommand: ReturnType<typeof vi.fn>) {
	const config = registerCommand.mock.calls[0]?.[1] as {
		description: string
		handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>
	}
	return config
}

const fakeService = createFakeRemoteWorkspaceService()

beforeEach(() => {
	for (const fn of Object.values(m)) fn.mockReset()
	m.osType.mockReturnValue("Linux")
	m.resolveGatewayCredentials.mockReturnValue({ token: "tok", organizationId: "org-a" })
	m.createRemoteWorkspaceService.mockReturnValue(fakeService)
	m.runRemoteWorkspace.mockResolvedValue(undefined)
	vi.stubEnv("KIMCHI_SANDBOX", "")
	vi.stubEnv("KIMCHI_REMOTE_ENDPOINT", "http://fake-api")
})

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("remoteWorkspaceExtension", () => {
	it.each(["Linux", "Darwin"])("registers /remote-workspaces on %s", (os) => {
		m.osType.mockReturnValue(os)
		const registerCommand = register()
		expect(registerCommand).toHaveBeenCalledTimes(1)
		expect(registerCommand.mock.calls[0]?.[0]).toBe("remote-workspaces")
		expect(handlerOf(registerCommand).description).toBe("Access remote workspaces and their kimchi sessions")
	})

	it("does not register on Windows", () => {
		m.osType.mockReturnValue("Windows_NT")
		expect(register()).not.toHaveBeenCalled()
	})

	it("does not register inside a sandbox workspace", () => {
		vi.stubEnv("KIMCHI_SANDBOX", "1")
		expect(register()).not.toHaveBeenCalled()
	})

	it.each(["rpc", "json", "print"] as const)("explains that %s mode cannot run it", async (mode) => {
		const ctx = { ...createCommandContext(), mode, hasUI: true }
		await handlerOf(register()).handler("", ctx)
		expect(ctx.ui.notify).toHaveBeenCalledWith("/remote-workspaces needs the interactive terminal.", "error")
		expect(m.runRemoteWorkspace).not.toHaveBeenCalled()
	})

	it("asks the user to sign in when there is no token", async () => {
		m.resolveGatewayCredentials.mockReturnValue({ token: "" })
		const ctx = createCommandContext()
		await handlerOf(register()).handler("", ctx)
		expect(ctx.ui.notify).toHaveBeenCalledWith("Sign in first: run /login.", "error")
		expect(m.runRemoteWorkspace).not.toHaveBeenCalled()
	})

	it("runs the flow with a context and a service that read fresh credentials", async () => {
		const ctx = createCommandContext()
		await handlerOf(register()).handler("", ctx)

		const [tctx, service] = m.runRemoteWorkspace.mock.calls[0] as [TeleportContext, unknown]
		expect(service).toBe(fakeService)
		expect(tctx).toMatchObject({ endpoint: "http://fake-api", cwd: ctx.cwd, mode: "tui" })

		m.resolveGatewayCredentials.mockReturnValue({ token: "refreshed" })
		expect(tctx.credentials).toEqual({ token: "refreshed" })
		const deps = m.createRemoteWorkspaceService.mock.calls[0]?.[0] as RemoteWorkspaceServiceDeps
		expect(deps.endpoint).toBe("http://fake-api")
		expect(deps.credentials()).toEqual({ token: "refreshed" })
	})

	it("publishes usage facts on the event bus", async () => {
		await handlerOf(register()).handler("", createCommandContext())
		const publish = m.runRemoteWorkspace.mock.calls[0]?.[2] as PublishRemoteWorkspaceEvent
		publish("remote-workspace:opened", { success: true, workspaceCount: 2 })
		expect(emitMock).toHaveBeenCalledWith("remote-workspace:opened", { success: true, workspaceCount: 2 })
	})

	it("syncs the ssh aliases from each listing", async () => {
		await handlerOf(register()).handler("", createCommandContext())
		const deps = m.createRemoteWorkspaceService.mock.calls[0]?.[0] as RemoteWorkspaceServiceDeps
		const workspaces: Workspace[] = []
		await deps.onListed?.(workspaces)
		expect(m.ensureIncludeDirective).toHaveBeenCalledWith(expect.anything(), { quiet: true })
		expect(m.syncSshConfig).toHaveBeenCalledWith(workspaces, expect.anything(), { quiet: true })
	})

	it("swallows a refusal, which was already shown", async () => {
		m.runRemoteWorkspace.mockRejectedValue(new TeleportRefusal("shown"))
		const ctx = createCommandContext()
		await expect(handlerOf(register()).handler("", ctx)).resolves.toBeUndefined()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("shows any other error", async () => {
		m.runRemoteWorkspace.mockRejectedValue(new Error("socket hang up"))
		const ctx = createCommandContext()
		await handlerOf(register()).handler("", ctx)
		expect(ctx.ui.notify).toHaveBeenCalledWith("socket hang up", "error")
	})
})
