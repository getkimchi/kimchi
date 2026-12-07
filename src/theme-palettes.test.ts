import { describe, expect, test } from "vitest"
import galaxyJson from "../themes/galaxy.json" with { type: "json" }
import nightOwlJson from "../themes/night-owl.json" with { type: "json" }

type Theme = {
	name: string
	vars: Record<string, string>
	colors: Record<string, string | number>
}

const galaxy: Theme = galaxyJson
const nightOwl: Theme = nightOwlJson

function resolveColor(value: string | number): string {
	if (typeof value !== "string") return ""
	if (/^#[0-9A-F]{6}$/i.test(value)) return value
	const variable = galaxy.vars[value]
	if (variable === undefined || variable === value) return ""
	return resolveColor(variable)
}

function relativeLuminance(hex: string): number {
	const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
	const linear = channels.map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
	return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function resolveToken(token: string): string {
	const value = galaxy.colors[token] ?? galaxy.vars[token]
	if (value === undefined) throw new Error(`Unknown theme token: ${token}`)
	return resolveColor(value)
}

function contrastRatio(foreground: string, background: string): number {
	const foregroundLuminance = relativeLuminance(resolveToken(foreground))
	const backgroundLuminance = relativeLuminance(resolveToken(background))
	const lighter = Math.max(foregroundLuminance, backgroundLuminance)
	const darker = Math.min(foregroundLuminance, backgroundLuminance)
	return (lighter + 0.05) / (darker + 0.05)
}

const canvas = "oscBg"
const canvasForegrounds = [
	"text",
	"accent",
	"success",
	"error",
	"warning",
	"dim",
	"muted",
	"mdHeading",
	"mdLink",
	"mdLinkUrl",
	"mdCode",
	"mdCodeBlock",
	"mdQuote",
	"mdListBullet",
	"toolDiffAdded",
	"toolDiffRemoved",
	"toolDiffContext",
	"syntaxComment",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxVariable",
	"syntaxString",
	"syntaxNumber",
	"syntaxType",
	"syntaxOperator",
	"syntaxPunctuation",
	"thinkingText",
	"bashMode",
]
const readableTextCases: Array<[string, string]> = [
	...canvasForegrounds.map((foreground): [string, string] => [foreground, canvas]),
	["text", "selectedBg"],
	["userMessageText", "userMessageBg"],
	["customMessageText", "customMessageBg"],
	["customMessageLabel", "customMessageBg"],
	...["toolPendingBg", "toolSuccessBg", "toolErrorBg"].flatMap(
		(background): Array<[string, string]> => [
			["toolTitle", background],
			["toolOutput", background],
		],
	),
]
const indicatorCases = [
	"border",
	"borderAccent",
	"borderMuted",
	"mdCodeBlockBorder",
	"mdQuoteBorder",
	"mdHr",
	"thinkingOff",
	"thinkingMinimal",
	"thinkingLow",
	"thinkingMedium",
	"thinkingHigh",
	"thinkingXhigh",
]

describe("galaxy theme", () => {
	test("matches its filename and provides every standard color token", () => {
		expect(galaxy.name).toBe("galaxy")
		expect(Object.keys(galaxy.colors).sort()).toEqual(Object.keys(nightOwl.colors).sort())
	})

	test("resolves every color through vars or directly to a six-digit hex value", () => {
		for (const [token, value] of Object.entries(galaxy.colors)) {
			expect(resolveColor(value), token).toMatch(/^#[0-9A-F]{6}$/i)
		}
	})

	test.each(readableTextCases)("%s on %s has at least 4.5:1 contrast", (foreground, background) => {
		expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5)
	})

	test.each(indicatorCases)("%s has at least 3:1 contrast on the galaxy canvas", (foreground) => {
		expect(contrastRatio(foreground, canvas)).toBeGreaterThanOrEqual(3)
	})
})
