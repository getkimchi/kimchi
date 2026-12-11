import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
	ExtensionCommandContext,
	ExtensionUIContext,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent"
import type { Component, TUI } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { type CommandDeps, registerCommands } from "./commands.js"
import type { LoadedConfig } from "./config.js"
import { createPermissionModePicker } from "./mode-picker.js"
import { SessionMemory } from "./session-memory.js"

vi.mock("./mode-picker.js", () => ({ createPermissionModePicker: vi.fn() }))

const mockedPicker = vi.mocked(createPermissionModePicker)

function loadedConfig(overrides: Partial<LoadedConfig> = {}): LoadedConfig {
	return {
		config: { defaultMode: "auto", allow: [], deny: [], classifierTimeoutMs: 8000, classifierMaxTotalMs: 25000 },
		allowBySource: { user: [], project: [], local: [], cli: [] },
		denyBySource: { user: [], project: [], local: [], cli: [] },
		paths: {},
		...overrides,
	}
}

function makeDeps(loaded = loadedConfig()) {
	const deps: CommandDeps = {
		getSession: () => new SessionMemory(),
		getLoaded: () => loaded,
		getPermissionMode: vi.fn(() => "auto" as const),
		setPermissionMode: vi.fn(),
		rebuildConfigRules: vi.fn(),
		reloadConfig: vi.fn(),
		updateStatus: vi.fn(),
	}
	return deps
}

function commandContext(mode: "tui" | "rpc", saveMode?: "plan", selectResponses?: string[]) {
	const custom = vi.fn(
		async <T>(
			factory: (
				tui: TUI,
				theme: Theme,
				keybindings: KeybindingsManager,
				done: (result: T) => void,
			) => Component | Promise<Component>,
		): Promise<T | undefined> => {
			let result: T | undefined
			mockedPicker.mockImplementationOnce((_tui, _theme, _keybindings, options) => {
				if (saveMode) options.onSaveDefault(saveMode)
				return {} as Component
			})
			await factory({} as TUI, {} as Theme, {} as KeybindingsManager, (value) => {
				result = value
			})
			return result
		},
	)
	const responses = [...(selectResponses ?? ["2. ○  plan — read-only exploration"])]
	const select = vi.fn(async () => responses.shift() ?? "1. Session only")
	const ctx = createContext({
		mode,
		ui: { custom: custom as ExtensionUIContext["custom"], select },
	}) as unknown as ExtensionCommandContext
	return { ctx, custom, select }
}

async function invokeMode(ctx: ExtensionCommandContext, deps: CommandDeps) {
	const { api, getRegisteredCommand } = createExtensionApi()
	registerCommands(api, deps)
	await getRegisteredCommand("permissions").handler("mode", ctx)
}

function notifications(ctx: ExtensionCommandContext): string {
	return vi
		.mocked(ctx.ui.notify)
		.mock.calls.map(([message]) => message)
		.join("\n")
}

let agentDir: string

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "permission-command-test-"))
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir)
	mockedPicker.mockReset()
})

afterEach(() => {
	vi.unstubAllEnvs()
	rmSync(agentDir, { recursive: true, force: true })
})

describe("/permissions mode", () => {
	it("retains the select-based session picker for non-TUI clients", async () => {
		const deps = makeDeps()
		const { ctx, custom, select } = commandContext("rpc")

		await invokeMode(ctx, deps)

		// One select for the mode, one for the session-only vs apply-and-save choice.
		expect(select).toHaveBeenCalledTimes(2)
		expect(custom).not.toHaveBeenCalled()
		expect(mockedPicker).not.toHaveBeenCalled()
		expect(deps.setPermissionMode).toHaveBeenCalledExactlyOnceWith(ctx, "plan")
	})

	it("reports an invalid user config without changing it or applying the mode", async () => {
		const path = join(agentDir, "permissions.json")
		const original = '{"deny":["write(.env)"],"futureSetting":true}\n'
		writeFileSync(path, original)
		const deps = makeDeps()
		const { ctx } = commandContext("tui", "plan")

		await invokeMode(ctx, deps)

		expect(readFileSync(path, "utf-8")).toBe(original)
		expect(deps.setPermissionMode).not.toHaveBeenCalled()
		expect(deps.reloadConfig).not.toHaveBeenCalled()
		expect(notifications(ctx)).toContain("couldn't save user default")
		expect(notifications(ctx)).toContain("current mode is unchanged")
	})

	it("saves the user default and names a workspace override in the confirmation", async () => {
		const deps = makeDeps(
			loadedConfig({
				paths: { project: "/work/.kimchi/permissions.json" },
			}),
		)
		const { ctx } = commandContext("tui", "plan")

		await invokeMode(ctx, deps)

		expect(JSON.parse(readFileSync(join(agentDir, "permissions.json"), "utf-8"))).toEqual({ defaultMode: "plan" })
		expect(deps.reloadConfig).toHaveBeenCalledExactlyOnceWith(ctx)
		expect(deps.setPermissionMode).toHaveBeenCalledExactlyOnceWith(ctx, "plan")
		expect(notifications(ctx)).toContain("applied plan and saved user default")
		expect(notifications(ctx)).toContain("workspace config sets its default to auto")
	})

	it("applies and saves the user default through the select picker (non-TUI parity)", async () => {
		const deps = makeDeps()
		const { ctx, custom, select } = commandContext("rpc", undefined, [
			"2. ○  plan — read-only exploration",
			"2. Apply and save as user default",
		])

		await invokeMode(ctx, deps)

		expect(custom).not.toHaveBeenCalled()
		expect(select).toHaveBeenCalledTimes(2)
		expect(JSON.parse(readFileSync(join(agentDir, "permissions.json"), "utf-8"))).toEqual({ defaultMode: "plan" })
		expect(deps.setPermissionMode).toHaveBeenCalledExactlyOnceWith(ctx, "plan")
		expect(deps.reloadConfig).toHaveBeenCalledExactlyOnceWith(ctx)
		expect(notifications(ctx)).toContain("saved user default plan")
	})

	it("keeps the select-picker mode session-only when the save is declined", async () => {
		const deps = makeDeps()
		const { ctx, select } = commandContext("rpc", undefined, ["2. ○  plan — read-only exploration", "1. Session only"])

		await invokeMode(ctx, deps)

		expect(select).toHaveBeenCalledTimes(2)
		expect(deps.setPermissionMode).toHaveBeenCalledExactlyOnceWith(ctx, "plan")
		expect(deps.reloadConfig).not.toHaveBeenCalled()
		expect(existsSync(join(agentDir, "permissions.json"))).toBe(false)
	})

	it("reports a select-picker save failure without changing the session mode decision", async () => {
		const path = join(agentDir, "permissions.json")
		writeFileSync(path, '{"deny":["write(.env)"],"futureSetting":true}\n')
		const deps = makeDeps()
		const { ctx } = commandContext("rpc", undefined, [
			"2. ○  plan — read-only exploration",
			"2. Apply and save as user default",
		])

		await invokeMode(ctx, deps)

		expect(notifications(ctx)).toContain("couldn't save user default")
		expect(deps.setPermissionMode).toHaveBeenCalledExactlyOnceWith(ctx, "plan")
		expect(deps.reloadConfig).not.toHaveBeenCalled()
	})
})
