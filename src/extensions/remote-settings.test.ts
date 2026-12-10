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

describe("remote settings rows", () => {
	let dir: string
	let restoreAccount = () => {}
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "remote-settings-"))
		writeFileSync(join(dir, "prefs.json"), JSON.stringify({ startLocation: "ask" }))
		vi.stubEnv(PREFERENCES_PATH_ENV, join(dir, "prefs.json"))
		restoreAccount = stubAccount("one")
	})
	afterEach(() => {
		restoreAccount()
		rmSync(dir, { recursive: true, force: true })
	})

	function upstreamItems(): SettingItem[] {
		return [{ id: "autocompact", label: "Auto-compact", currentValue: "true", values: ["true", "false"] }]
	}

	it("omits Local/Remote start-location — bare kimchi is always local", () => {
		const items = buildRemoteSettingItems()
		expect(items.map((item) => item.id)).not.toContain(START_LOCATION_SETTING_ID)
		expect(items.some((item) => item.label.includes("Default environment"))).toBe(false)
	})

	it("never shows the default-workspace row when there is only one workspace", () => {
		const idsFor = (state: "none" | "one") => {
			restoreAccount()
			restoreAccount = stubAccount(state)
			return buildRemoteSettingItems().map((item) => item.id)
		}
		expect(idsFor("one")).toEqual([])
		expect(idsFor("none")).toEqual([])
	})

	describe("saving changes", () => {
		it("still accepts a start-location id for applyRemoteSettingChange when called directly", () => {
			expect(applyRemoteSettingChange(START_LOCATION_SETTING_ID, "Local")).toBe(true)
			expect(readWorkspacePreferences().startLocation).toBe("local")
		})

		it("still accepts a workspace id for applyRemoteSettingChange when called directly", () => {
			expect(applyRemoteSettingChange(DEFAULT_WORKSPACE_SETTING_ID, "storefront-redesign")).toBe(true)
			expect(readWorkspacePreferences().defaultWorkspace).toEqual({
				workspaceName: "storefront-redesign",
				templateName: "team-frontend",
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
		function list(accountState: "one" | "many" = "one") {
			restoreAccount()
			restoreAccount = stubAccount(accountState)
			const onChange = vi.fn()
			const settings = new SettingsList(upstreamItems(), 10, plainTheme, onChange, vi.fn(), { enableSearch: true })
			addRemoteSettings(settings)
			return { settings, onChange }
		}

		it("adds no Local/Remote row; with one workspace only upstream settings remain", () => {
			const text = list("one").settings.render(100).join("\n")
			expect(text).not.toContain("Default environment for new sessions")
			expect(text).toContain("Auto-compact")
		})

		it("lists the default-workspace row first when there are several workspaces", () => {
			const text = list("many").settings.render(100).join("\n")
			expect(text).toContain("Default remote workspace")
			expect(text.indexOf("Default remote workspace")).toBeLessThan(text.indexOf("Auto-compact"))
			expect(text).not.toContain("Default environment for new sessions")
		})

		it("still forwards upstream rows to the original handler", () => {
			const { settings, onChange } = list("one")
			settings.handleInput(ENTER)
			expect(onChange).toHaveBeenCalledWith("autocompact", "false")
		})

		it("keeps the workspace row when the list is searched", () => {
			const { settings } = list("many")
			for (const ch of "workspace") settings.handleInput(ch)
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

		it("adds workspace rows to the selector /settings builds when needed", () => {
			restoreAccount()
			restoreAccount = stubAccount("many")
			applyRemoteSettingsPatch()
			const settings = new SettingsList(upstreamItems(), 10, plainTheme, vi.fn(), vi.fn())
			proto.showSelector(() => ({ component: settingsSelectorWith(settings) }))
			expect(settings.render(100).join("\n")).toContain("Default remote workspace")
			expect(settings.render(100).join("\n")).not.toContain("Default environment for new sessions")
		})

		it("leaves every other selector alone", () => {
			applyRemoteSettingsPatch()
			const settings = new SettingsList(upstreamItems(), 10, plainTheme, vi.fn(), vi.fn())
			proto.showSelector(() => ({ component: settings }))
			expect(settings.render(100).join("\n")).not.toContain("Default remote workspace")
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
