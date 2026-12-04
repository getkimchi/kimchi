import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InteractiveMode, SettingsSelectorComponent } from "@earendil-works/pi-coding-agent"
import { type SettingItem, SettingsList, type SettingsListTheme } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { stubAccount } from "./__mocks__/account.js"
import {
	addRemoteSettings,
	applyRemoteSettingChange,
	applyRemoteSettingsPatch,
	buildRemoteSettingItems,
	DEFAULT_WORKSPACE_SETTING_ID,
	START_LOCATION_SETTING_ID,
} from "./remote-settings.js"
import { PREFERENCES_PATH_ENV, readWorkspacePreferences } from "./remote-workspace-prototype-preferences.js"

const plainTheme: SettingsListTheme = {
	label: (text) => text,
	value: (text) => text,
	description: (text) => text,
	cursor: "> ",
	hint: (text) => text,
}

const ENTER = "\r"
const DOWN = "\x1b[B"

describe("remote settings rows", () => {
	let dir: string
	let restoreAccount = () => {}
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "remote-settings-"))
		writeFileSync(join(dir, "prefs.json"), JSON.stringify({ startLocation: "ask" }))
		vi.stubEnv(PREFERENCES_PATH_ENV, join(dir, "prefs.json"))
		// The workspace row only exists when there is a choice to make, so most tests run as a user with several.
		restoreAccount = stubAccount("many")
	})
	afterEach(() => {
		restoreAccount()
		rmSync(dir, { recursive: true, force: true })
	})

	function upstreamItems(): SettingItem[] {
		return [{ id: "autocompact", label: "Auto-compact", currentValue: "true", values: ["true", "false"] }]
	}

	it("shows the saved start location and default workspace", () => {
		writeFileSync(
			join(dir, "prefs.json"),
			JSON.stringify({
				startLocation: "remote",
				defaultWorkspace: { workspaceName: "billing-webhooks", templateName: "team-backend", pinned: true },
			}),
		)
		const [location, workspace] = buildRemoteSettingItems()
		expect(location?.currentValue).toBe("Remote")
		expect(location?.values).toEqual(["Local", "Remote", "Ask"])
		expect(workspace?.currentValue).toBe("billing-webhooks")
		expect(workspace?.values).toEqual(["storefront-redesign", "billing-webhooks", "Ask each time"])
	})

	it("reads Ask / Ask each time before anything has been chosen", () => {
		const [location, workspace] = buildRemoteSettingItems()
		expect(location?.currentValue).toBe("Ask")
		expect(workspace?.currentValue).toBe("Ask each time")
	})

	it("describes Local/Remote as a starting point that ctrl+e can change before the first message", () => {
		const [location] = buildRemoteSettingItems()
		expect(location?.description).toContain("ctrl+e")
		expect(location?.description).toContain("first message")
	})

	it("only shows the default-workspace row when there is a real choice (two or more workspaces)", () => {
		const idsFor = (state: "none" | "one" | "many") => {
			restoreAccount()
			restoreAccount = stubAccount(state)
			return buildRemoteSettingItems().map((item) => item.id)
		}
		expect(idsFor("many")).toEqual([START_LOCATION_SETTING_ID, DEFAULT_WORKSPACE_SETTING_ID])
		// One workspace is simply the default, and with none there is nothing to choose.
		expect(idsFor("one")).toEqual([START_LOCATION_SETTING_ID])
		expect(idsFor("none")).toEqual([START_LOCATION_SETTING_ID])
	})

	describe("saving changes", () => {
		it("saves Local, Remote and Ask as the start location", () => {
			expect(applyRemoteSettingChange(START_LOCATION_SETTING_ID, "Local")).toBe(true)
			expect(readWorkspacePreferences().startLocation).toBe("local")
			applyRemoteSettingChange(START_LOCATION_SETTING_ID, "Remote")
			expect(readWorkspacePreferences().startLocation).toBe("remote")
			applyRemoteSettingChange(START_LOCATION_SETTING_ID, "Ask")
			expect(readWorkspacePreferences().startLocation).toBe("ask")
		})

		it("keeps the chosen workspace when only the start location changes", () => {
			applyRemoteSettingChange(DEFAULT_WORKSPACE_SETTING_ID, "billing-webhooks")
			applyRemoteSettingChange(START_LOCATION_SETTING_ID, "Local")
			expect(readWorkspacePreferences().defaultWorkspace?.workspaceName).toBe("billing-webhooks")
		})

		it("saves a default workspace with its template, and clears it with Ask each time", () => {
			applyRemoteSettingChange(DEFAULT_WORKSPACE_SETTING_ID, "billing-webhooks")
			expect(readWorkspacePreferences().defaultWorkspace).toEqual({
				workspaceName: "billing-webhooks",
				templateName: "team-backend",
				pinned: true,
			})
			applyRemoteSettingChange(DEFAULT_WORKSPACE_SETTING_ID, "Ask each time")
			expect(readWorkspacePreferences().defaultWorkspace).toBeUndefined()
		})

		it("does not touch ids it does not own", () => {
			expect(applyRemoteSettingChange("autocompact", "false")).toBe(false)
			expect(readWorkspacePreferences()).toEqual({ startLocation: "ask" })
		})
	})

	describe("inside a real SettingsList", () => {
		function list() {
			const onChange = vi.fn()
			const settings = new SettingsList(upstreamItems(), 10, plainTheme, onChange, vi.fn(), { enableSearch: true })
			addRemoteSettings(settings)
			return { settings, onChange }
		}

		it("lists the Remote rows first, above the upstream ones", () => {
			const text = list().settings.render(100).join("\n")
			expect(text.indexOf("Default environment for new sessions")).toBeGreaterThanOrEqual(0)
			expect(text.indexOf("Default environment for new sessions")).toBeLessThan(text.indexOf("Auto-compact"))
			expect(text).toContain("Default remote workspace")
		})

		it("cycles the start location with Enter, saves it, and does not reach the upstream handler", () => {
			const { settings, onChange } = list()
			settings.handleInput(ENTER)
			// Ask -> Local (the first value after Ask wraps to Local)
			expect(readWorkspacePreferences().startLocation).toBe("local")
			expect(onChange).not.toHaveBeenCalled()
		})

		it("still forwards upstream rows to the original handler", () => {
			const { settings, onChange } = list()
			settings.handleInput(DOWN)
			settings.handleInput(DOWN)
			settings.handleInput(ENTER)
			expect(onChange).toHaveBeenCalledWith("autocompact", "false")
		})

		it("keeps the rows when the list is searched", () => {
			const { settings } = list()
			for (const ch of "remote") settings.handleInput(ch)
			const text = settings.render(100).join("\n")
			expect(text).toContain("Default remote workspace")
			expect(text).not.toContain("Auto-compact")
		})
	})

	describe("hooking /settings", () => {
		type ShowSelector = (create: (done: () => void) => { component: unknown }) => void
		const proto = InteractiveMode.prototype as unknown as {
			showSelector: ShowSelector
			__kimchiRemoteSettingsPatched?: boolean
		}
		let original: ShowSelector
		let flag: boolean | undefined
		beforeEach(() => {
			original = proto.showSelector
			flag = proto.__kimchiRemoteSettingsPatched
			proto.__kimchiRemoteSettingsPatched = undefined
			proto.showSelector = vi.fn((create) => {
				create(() => {})
			})
		})
		afterEach(() => {
			proto.showSelector = original
			proto.__kimchiRemoteSettingsPatched = flag
		})

		function settingsSelectorWith(settings: SettingsList): SettingsSelectorComponent {
			const selector = Object.create(SettingsSelectorComponent.prototype) as SettingsSelectorComponent
			selector.getSettingsList = () => settings
			return selector
		}

		it("adds the rows to the selector /settings builds", () => {
			applyRemoteSettingsPatch()
			const settings = new SettingsList(upstreamItems(), 10, plainTheme, vi.fn(), vi.fn())
			proto.showSelector(() => ({ component: settingsSelectorWith(settings) }))
			expect(settings.render(100).join("\n")).toContain("Default environment for new sessions")
		})

		it("leaves every other selector alone", () => {
			applyRemoteSettingsPatch()
			const settings = new SettingsList(upstreamItems(), 10, plainTheme, vi.fn(), vi.fn())
			proto.showSelector(() => ({ component: settings }))
			expect(settings.render(100).join("\n")).not.toContain("Default environment for new sessions")
		})

		it("never breaks /settings if the list cannot be extended", () => {
			applyRemoteSettingsPatch()
			const selector = Object.create(SettingsSelectorComponent.prototype) as SettingsSelectorComponent
			selector.getSettingsList = () => {
				throw new Error("upstream changed")
			}
			expect(() => proto.showSelector(() => ({ component: selector }))).not.toThrow()
		})

		it("patches only once", () => {
			applyRemoteSettingsPatch()
			const patched = proto.showSelector
			applyRemoteSettingsPatch()
			expect(proto.showSelector).toBe(patched)
		})
	})
})
