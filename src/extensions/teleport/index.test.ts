import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { runRemoteSessions } from "./commands/remote-sessions.js"
import { runTerminal } from "./commands/terminal.js"
import teleportExtension from "./index.js"

const { isInSandboxClusterMock, osTypeMock } = vi.hoisted(() => ({
	isInSandboxClusterMock: vi.fn(),
	osTypeMock: vi.fn(),
}))

vi.mock("node:os", () => ({
	default: { type: osTypeMock },
}))

vi.mock("../../utils/sandbox.js", () => ({
	isInSandboxCluster: isInSandboxClusterMock,
}))

vi.mock("../../config.js", () => ({
	loadConfig: vi.fn(() => ({ apiKey: "" })),
}))

vi.mock("../../auth/gateway-credentials.js", () => ({
	resolveGatewayCredentials: vi.fn(() => ({ token: "tok", organizationId: "org-a", source: "oauth" })),
}))

vi.mock("./commands/teleport.js", () => ({ runTeleport: vi.fn() }))
vi.mock("./commands/terminal.js", () => ({ runTerminal: vi.fn() }))
vi.mock("./commands/sync.js", () => ({ runSync: vi.fn() }))
vi.mock("./commands/remote-sessions.js", () => ({ runRemoteSessions: vi.fn() }))
vi.mock("./commands/ssh-config.js", () => ({ runSshConfig: vi.fn() }))

function makePi() {
	return { registerCommand: vi.fn() } as unknown as ExtensionAPI
}

describe("teleportExtension", () => {
	beforeEach(() => {
		isInSandboxClusterMock.mockReturnValue(false)
		osTypeMock.mockReturnValue("Linux")
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("registers commands on Linux", () => {
		const pi = makePi()
		teleportExtension(pi)
		expect(pi.registerCommand).toHaveBeenCalledTimes(5)
	})

	it("registers the teleport command with flag completions and an enriched description", () => {
		const pi = makePi()
		teleportExtension(pi)
		const calls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls
		const teleportCall = calls.find(([name]) => name === "teleport")
		expect(teleportCall).toBeDefined()
		const config = teleportCall?.[1] as { description: string; getArgumentCompletions: unknown; handler: unknown }
		expect(typeof config.getArgumentCompletions).toBe("function")
		expect(config.description).toContain("--allow-dirty")
		expect(config.description).toContain("--force")
		expect(config.description).toContain("[name]")
	})

	it("registers commands on macOS", () => {
		osTypeMock.mockReturnValue("Darwin")
		const pi = makePi()
		teleportExtension(pi)
		expect(pi.registerCommand).toHaveBeenCalledTimes(5)
	})

	it("registers commands on WSL because WSL reports Linux", () => {
		// WSL returns "Linux" from os.type(), so it is treated as a Linux environment.
		osTypeMock.mockReturnValue("Linux")
		const pi = makePi()
		teleportExtension(pi)
		expect(pi.registerCommand).toHaveBeenCalledTimes(5)
	})

	it("does not register commands on Windows", () => {
		osTypeMock.mockReturnValue("Windows_NT")
		const pi = makePi()
		teleportExtension(pi)
		expect(pi.registerCommand).not.toHaveBeenCalled()
	})

	it("does not register commands inside a sandbox cluster", () => {
		isInSandboxClusterMock.mockReturnValue(true)
		const pi = makePi()
		teleportExtension(pi)
		expect(pi.registerCommand).not.toHaveBeenCalled()
	})

	it("passes the SSO organization from auth.json to the commands", async () => {
		const pi = makePi()
		teleportExtension(pi)
		const calls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls
		const remoteSessions = calls.find(([name]) => name === "remote-sessions")?.[1] as {
			handler: (args: string, ctx: ReturnType<typeof createCommandContext>) => Promise<void>
		}

		await remoteSessions.handler("", createCommandContext())

		expect(runRemoteSessions).toHaveBeenCalledWith(
			"",
			expect.objectContaining({
				credentials: expect.objectContaining({ token: "tok", organizationId: "org-a" }),
			}),
		)
	})

	it.each([
		["tui", true],
		["rpc", true],
		["print", false],
	] as const)("passes the %s run mode and its UI presence to /terminal", async (mode, hasUI) => {
		const pi = makePi()
		teleportExtension(pi)
		const calls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls
		const terminal = calls.find(([name]) => name === "terminal")?.[1] as {
			handler: (args: string, ctx: ReturnType<typeof createCommandContext>) => Promise<void>
		}

		await terminal.handler("ws", { ...createCommandContext(), mode, hasUI })

		expect(runTerminal).toHaveBeenCalledWith("ws", expect.objectContaining({ mode, hasUI }))
	})

	it("prints an unexpected command error to stderr when there is no UI", async () => {
		vi.mocked(runTerminal).mockRejectedValueOnce(new Error("boom"))
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
		const pi = makePi()
		teleportExtension(pi)
		const calls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls
		const terminal = calls.find(([name]) => name === "terminal")?.[1] as {
			handler: (args: string, ctx: ReturnType<typeof createCommandContext>) => Promise<void>
		}
		const ctx = { ...createCommandContext(), mode: "print" as const, hasUI: false }

		await terminal.handler("ws", ctx)

		expect(consoleError).toHaveBeenCalledWith("boom")
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})
