import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { loadThemeFromPath } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"
import { createToolContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { createToolRenderContext } from "./__mocks__/tool-render-context.js"
import toolRenderingExtension from "./tool-rendering.js"

const temporaryDirectories: string[] = []

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const SGR_RE = new RegExp(`${"\x1b"}\\[[0-9;]*m`, "g")
const FOREGROUND_RGB_RE = new RegExp(`${"\x1b"}\\[38;2;(\\d+);(\\d+);(\\d+)m`, "g")
const BACKGROUND_RGB_RE = new RegExp(`${"\x1b"}\\[48;2;(\\d+);(\\d+);(\\d+)m`, "g")

const stripSgr = (line: string): string => line.replace(SGR_RE, "")

function luminance(rgb: number[]): number {
	const channels = rgb.map((channel) => {
		const normalized = channel / 255
		return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
	})
	return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

function contrastRatio(a: number[], b: number[]): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
	return (light + 0.05) / (dark + 0.05)
}

describe("red theme", () => {
	it("keeps deletion gutters readable against the adaptive diff background", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "kimchi-red-theme-"))
		temporaryDirectories.push(cwd)
		const pi = createExtensionApi()
		toolRenderingExtension(pi.api)
		const writeTool = pi.getRegisteredTool("write")
		expect(writeTool?.renderResult).toBeDefined()

		const path = join(cwd, "fixture.ts")
		const args = { path, content: "const new_value = true\n" }
		await writeFile(path, "const old_value = true\n")
		const result = await writeTool.execute("red-theme-write", args, undefined, undefined, createToolContext({ cwd }))
		expect((result.details as { _type?: string })._type).toBe("diff")

		const theme = loadThemeFromPath(resolve("themes/red.json"))
		const context = createToolRenderContext({
			args,
			toolCallId: "red-theme-write",
			cwd,
			expanded: true,
			invalidate: vi.fn(),
		})
		const render = () => {
			const component = writeTool.renderResult?.(result, { isPartial: false, expanded: true }, theme, context)
			expect(component).toBeDefined()
			context.lastComponent = component
			return component?.render(100) ?? []
		}

		let deletionLine = ""
		await vi.waitFor(() => {
			const lines = render()
			deletionLine = lines.find((line) => stripSgr(line).includes("- │")) ?? ""
			expect(deletionLine, JSON.stringify(lines.map(stripSgr))).not.toBe("")
		})

		const prefix = deletionLine.slice(0, deletionLine.indexOf("-"))
		const foreground = [...prefix.matchAll(FOREGROUND_RGB_RE)].at(-1)
		const background = [...prefix.matchAll(BACKGROUND_RGB_RE)].at(-1)
		if (!foreground || !background) throw new Error(`Missing deletion gutter colors: ${JSON.stringify(deletionLine)}`)
		expect(foreground.slice(1).map(Number)).toEqual([255, 147, 138])
		expect(contrastRatio(foreground.slice(1).map(Number), background.slice(1).map(Number))).toBeGreaterThanOrEqual(4.5)
	})
})
