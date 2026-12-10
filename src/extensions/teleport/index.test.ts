import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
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

function getHandler(pi: ExtensionAPI, name: string) {
	const calls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls
	const config = calls.find(([registered]) => registered === name)?.[1] as {
		handler: (args: string, ctx: ReturnType<typeof createCommandContext>) => Promise<void>
	}
	return config.handler
}

describe("teleportExtension", () => {
	beforeEach(() => {
		isInSandboxClusterMock.mockReturnValue(false)
		osTypeMock.mockReturnValue("Linux")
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

	it("registers /remote-workspaces for browsing workspaces and sessions", () => {
		const pi = makePi()
		teleportExtension(pi)
		const calls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls
		expect(calls.some(([name]) => name === "remote-workspaces")).toBe(true)
		expect(calls.some(([name]) => name === "remote")).toBe(false)
		expect(calls.some(([name]) => name === "remote-sessions")).toBe(false)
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

		await getHandler(pi, "remote-workspaces")("", createCommandContext())

		expect(runRemoteSessions).toHaveBeenCalledWith(
			"",
			expect.objectContaining({
				credentials: expect.objectContaining({ token: "tok", organizationId: "org-a" }),
			}),
		)
	})

	it.each(["tui", "rpc"] as const)("passes the %s run mode to /terminal", async (mode) => {
		const pi = makePi()
		teleportExtension(pi)

		await getHandler(pi, "terminal")("ws", { ...createCommandContext(), mode })

		expect(runTerminal).toHaveBeenCalledWith("ws", expect.objectContaining({ mode }))
	})
})
