import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { __resetUserImagePreviewSettingsForTest, readUserImagePreviewMode } from "./user-image-preview-settings.js"
import { maybeInjectUserImagePreviewSetting } from "./user-image-preview-settings-ui.js"

const agentDir = vi.hoisted(() => {
	const directory = `${process.env.TMPDIR ?? process.env.TEMP ?? "."}/kimchi-preview-settings-ui-${process.pid}`
	process.env.KIMCHI_CODING_AGENT_DIR = directory
	process.env.PI_CODING_AGENT_DIR = directory
	return directory
})

describe("user image preview settings row", () => {
	beforeEach(() => {
		rmSync(agentDir, { recursive: true, force: true })
		mkdirSync(agentDir, { recursive: true })
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir)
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

	it("does not overwrite malformed settings and restores the row to the value in effect", () => {
		const contents = "{ invalid json"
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
