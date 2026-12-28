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

	it.each([
		{ flavor: "plain", contents: JSON.stringify({ collapseWork: "tools" }) },
		{ flavor: "JSONC", contents: '// normalized like other harness settings\n{ "collapseWork": "tools" }' },
	])("persists on-click in $flavor settings without clobbering other values", ({ contents }) => {
		writeFileSync(join(agentDir, "settings.json"), contents)
		const onChange = vi.fn()
		const list = { items: [], onChange }

		expect(maybeInjectUserImagePreviewSetting(list)).toBe(true)
		expect(list.items).toHaveLength(1)
		expect(list.items[0]).toMatchObject({
			id: "user-image-previews",
			label: "User image previews",
			description: expect.stringContaining("fullscreen"),
			currentValue: "always",
			values: ["on-click", "always"],
		})

		list.onChange("user-image-previews", "on-click")

		expect(readUserImagePreviewMode()).toBe("on-click")
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({
			collapseWork: "tools",
			userImagePreviews: "on-click",
		})

		list.onChange("collapse-work", "off")
		expect(onChange).toHaveBeenCalledWith("collapse-work", "off")
	})

	it.each([
		{ label: "null root", contents: "null" },
		{ label: "array root", contents: "[]" },
		{ label: "scalar root", contents: "42" },
		{ label: "malformed JSON", contents: "{ invalid json" },
	])("does not replace a $label settings file", ({ contents }) => {
		writeFileSync(join(agentDir, "settings.json"), contents)
		const list = { items: [] as Array<{ currentValue?: string }>, onChange: vi.fn() }
		maybeInjectUserImagePreviewSetting(list)
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			list.onChange("user-image-previews", "on-click")

			expect(list.items[0]?.currentValue).toBe("always")
			expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(contents)
			expect(error).toHaveBeenCalledOnce()
		} finally {
			error.mockRestore()
		}
	})
})
