import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { __resetUserImagePreviewSettingsForTest, readUserImagePreviewMode } from "./user-image-preview-settings.js"
import { maybeInjectUserImagePreviewSetting } from "./user-image-preview-settings-ui.js"

describe("user image preview settings row", () => {
	let agentDir: string

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "kimchi-user-image-settings-"))
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		__resetUserImagePreviewSettingsForTest()
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		__resetUserImagePreviewSettingsForTest()
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("adds enum choices and persists a change without clobbering existing settings", () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ collapseWork: "tools" }))
		const onChange = vi.fn()
		const onChanged = vi.fn()
		const list = { items: [], onChange }

		expect(maybeInjectUserImagePreviewSetting(list, onChanged)).toBe(true)
		expect(list.items).toHaveLength(1)
		expect(list.items[0]).toMatchObject({
			id: "user-image-previews",
			label: "User image previews",
			currentValue: "always",
			values: ["on-click", "always"],
		})

		list.onChange("user-image-previews", "always")

		expect(readUserImagePreviewMode()).toBe("always")
		expect(onChanged).toHaveBeenCalledOnce()
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({
			collapseWork: "tools",
			userImagePreviews: "always",
		})

		list.onChange("collapse-work", "off")
		expect(onChange).toHaveBeenCalledWith("collapse-work", "off")
		expect(onChanged).toHaveBeenCalledOnce()
	})

	it("does not replace an unreadable settings file", () => {
		writeFileSync(join(agentDir, "settings.json"), "{ invalid json")
		const list = { items: [] as Array<{ currentValue?: string }>, onChange: vi.fn() }
		maybeInjectUserImagePreviewSetting(list)
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			list.onChange("user-image-previews", "always")

			expect(list.items[0]?.currentValue).toBe("always")
			expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe("{ invalid json")
			expect(error).toHaveBeenCalledOnce()
		} finally {
			error.mockRestore()
		}
	})
})
