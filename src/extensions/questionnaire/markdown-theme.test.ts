import type { Theme } from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"
import { createMarkdownTheme } from "./markdown-theme.js"

/** A theme whose styling methods return the text unchanged, so assertions can
 *  check that each markdown element is routed through the right theme call
 *  without depending on ANSI codes. */
function makeStubTheme(): Theme & { calls: string[] } {
	const calls: string[] = []
	return {
		calls,
		fg: (color: string, text: string) => {
			calls.push(`fg:${color}`)
			return text
		},
		bg: (_color: string, text: string) => text,
		bold: (text: string) => {
			calls.push("bold")
			return text
		},
		italic: (text: string) => {
			calls.push("italic")
			return text
		},
		underline: (text: string) => {
			calls.push("underline")
			return text
		},
		strikethrough: (text: string) => {
			calls.push("strikethrough")
			return text
		},
	} as unknown as Theme & { calls: string[] }
}

describe("createMarkdownTheme", () => {
	it("routes each markdown element through its theme token", () => {
		const theme = makeStubTheme()
		const md = createMarkdownTheme(theme)

		md.heading("h")
		md.link("l")
		md.linkUrl("u")
		md.code("c")
		md.codeBlock("cb")
		md.codeBlockBorder("cbb")
		md.quote("q")
		md.quoteBorder("qb")
		md.hr("hr")
		md.listBullet("b")
		md.bold("bo")
		md.italic("i")
		md.underline("un")
		md.strikethrough("st")

		expect(theme.calls).toEqual([
			"fg:mdHeading",
			"fg:mdLink",
			"fg:mdLinkUrl",
			"fg:mdCode",
			"fg:mdCodeBlock",
			"fg:mdCodeBlockBorder",
			"fg:mdQuote",
			"fg:mdQuoteBorder",
			"fg:mdHr",
			"fg:mdListBullet",
			"bold",
			"italic",
			"underline",
			"strikethrough",
		])
	})

	it("returns the text unchanged with a stub theme", () => {
		const md = createMarkdownTheme(makeStubTheme())
		expect(md.code("read")).toBe("read")
		expect(md.bold("b")).toBe("b")
	})

	it("does not require the global theme to be initialized", () => {
		// `getMarkdownTheme()` from pi-coding-agent throws "Theme not initialized"
		// outside interactive mode. Building the theme from an injected instance
		// must work regardless of global state.
		const md = createMarkdownTheme(makeStubTheme())
		expect(() => md.listBullet("1.")).not.toThrow()
	})
})
