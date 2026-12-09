import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { loadThemeFromPath } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"
import { validateThemeJson } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-schema.js"

const greenThemePath = new URL("../themes/green.json", import.meta.url)

describe("bundled green theme", () => {
	it("is a valid dark theme with HTML export colors", () => {
		const json = JSON.parse(readFileSync(greenThemePath, "utf8")) as unknown

		expect(() => validateThemeJson("green.json", json)).not.toThrow()

		const theme = loadThemeFromPath(fileURLToPath(greenThemePath), "truecolor")
		expect(theme.name).toBe("green")
		expect(theme.appearance).toBe("dark")
	})

	it("is registered for seeding into the user's bundled-theme cache", () => {
		const cliSource = readFileSync(new URL("./cli.ts", import.meta.url), "utf8")
		const bundledThemes = cliSource.match(/const bundledThemes = \[([\s\S]*?)\]/)?.[1]

		expect(bundledThemes).toContain('"green.json"')
	})
})
