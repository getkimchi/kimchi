import { describe, expect, it, vi } from "vitest"

const { runTerminalMock } = vi.hoisted(() => ({ runTerminalMock: vi.fn() }))
vi.mock("../teleport/commands/terminal.js", () => ({ runTerminal: runTerminalMock }))

import { createContext } from "../__mocks__/context.js"
import type { TeleportContext } from "../teleport/types.js"
import { openShell } from "./shell.js"

describe("openShell", () => {
	it("opens the shell by workspace id, so a renamed or unnamed workspace still resolves", async () => {
		const ctx: TeleportContext = { credentials: { token: "t" }, cwd: "/w", mode: "tui", ui: createContext().ui }
		await openShell(ctx, { id: "w-1", name: "alpha", status: "hibernated" })
		expect(runTerminalMock).toHaveBeenCalledWith(
			"w-1",
			ctx,
			expect.objectContaining({ progressTitle: "Remote workspace" }),
		)
	})

	it("passes the workspace name, so the connecting line names it instead of its ID", async () => {
		const ctx: TeleportContext = { credentials: { token: "t" }, cwd: "/w", mode: "tui", ui: createContext().ui }
		await openShell(ctx, { id: "w-1", name: "alpha", status: "active" })
		expect(runTerminalMock).toHaveBeenCalledWith("w-1", ctx, {
			progressTitle: "Remote workspace",
			workspaceName: "alpha",
		})
	})

	it("passes the connecting callback on", async () => {
		const ctx: TeleportContext = { credentials: { token: "t" }, cwd: "/w", mode: "tui", ui: createContext().ui }
		const onConnecting = vi.fn()
		await openShell(ctx, { id: "w-1", name: "alpha", status: "active" }, onConnecting)
		expect(runTerminalMock).toHaveBeenLastCalledWith("w-1", ctx, expect.objectContaining({ onConnecting }))
	})
})
