import { beforeEach, describe, expect, it, vi } from "vitest"

const { listWorkspacesMock, syncSshConfigMock, ensureIncludeDirectiveMock } = vi.hoisted(() => ({
	listWorkspacesMock: vi.fn(),
	syncSshConfigMock: vi.fn(),
	ensureIncludeDirectiveMock: vi.fn(),
}))

vi.mock("../../../sandbox/cloud/workspaces.js", async (importOriginal) => ({
	...(await importOriginal<typeof WorkspacesModule>()),
	listWorkspaces: listWorkspacesMock,
}))
vi.mock("../ssh-config/sync.js", () => ({
	syncSshConfig: syncSshConfigMock,
	ensureIncludeDirective: ensureIncludeDirectiveMock,
}))

import type * as WorkspacesModule from "../../../sandbox/cloud/workspaces.js"
import { LIVE_WORKSPACE_STATUSES } from "../../../sandbox/cloud/workspaces.js"
import { createContext } from "../../__mocks__/context.js"
import type { TeleportContext } from "../types.js"
import { runSshConfig } from "./ssh-config.js"

function makeCtx(): TeleportContext {
	const { ui } = createContext({ cwd: "/work/proj" })
	return { credentials: { token: "tok" }, endpoint: "http://api", cwd: "/work/proj", mode: "tui", ui }
}

beforeEach(() => {
	listWorkspacesMock.mockReset().mockResolvedValue([])
	syncSshConfigMock.mockReset().mockResolvedValue(undefined)
	ensureIncludeDirectiveMock.mockReset().mockResolvedValue(undefined)
})

describe("runSshConfig", () => {
	it("lists only live workspaces, so deleted ones get no alias", async () => {
		const ctx = makeCtx()
		await runSshConfig("", ctx)
		expect(listWorkspacesMock).toHaveBeenCalledWith(ctx.credentials, {
			endpoint: "http://api",
			signal: undefined,
			statuses: LIVE_WORKSPACE_STATUSES,
		})
		expect(syncSshConfigMock).toHaveBeenCalledWith([], ctx)
	})
})
