import { describe, expect, it } from "vitest"
import galaxy from "../themes/galaxy.json" with { type: "json" }

const tokens: Record<string, string> = { ...galaxy.vars, ...galaxy.colors, ...galaxy.export }

function resolveHex(token: string): string {
	const visited = new Set<string>()
	let value = token
	while (!/^#[\dA-Fa-f]{6}$/.test(value)) {
		if (visited.has(value)) throw new Error(`Circular color reference: ${value}`)
		visited.add(value)
		const reference = tokens[value]
		if (reference === undefined) throw new Error(`Unknown color reference: ${value}`)
		value = reference
	}
	return value
}

function relativeLuminance(hex: string): number {
	const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
	const [red, green, blue] = channels.map((channel) =>
		channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
	)
	return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(foreground: string, background: string): number {
	const foregroundLuminance = relativeLuminance(resolveHex(foreground))
	const backgroundLuminance = relativeLuminance(resolveHex(background))
	return (
		(Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
		(Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
	)
}

const colorTokens = [
	"text",
	"accent",
	"success",
	"error",
	"warning",
	"dim",
	"muted",
	"border",
	"borderAccent",
	"borderMuted",
	"selectedBg",
	"userMessageBg",
	"userMessageText",
	"customMessageBg",
	"customMessageText",
	"customMessageLabel",
	"toolPendingBg",
	"toolSuccessBg",
	"toolErrorBg",
	"toolTitle",
	"toolOutput",
	"mdHeading",
	"mdLink",
	"mdLinkUrl",
	"mdCode",
	"mdCodeBlock",
	"mdCodeBlockBorder",
	"mdQuote",
	"mdQuoteBorder",
	"mdHr",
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
	"thinkingOff",
	"thinkingMinimal",
	"thinkingLow",
	"thinkingMedium",
	"thinkingHigh",
	"thinkingXhigh",
	"thinkingText",
	"bashMode",
] as const

const textOnDefaultBackground = [
	"text",
	"dim",
	"muted",
	"accent",
	"success",
	"error",
	"warning",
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
	"thinkingOff",
	"thinkingMinimal",
	"thinkingLow",
	"thinkingMedium",
	"thinkingHigh",
	"thinkingXhigh",
	"thinkingText",
	"bashMode",
] as const

const normalTextPairs: Array<readonly [string, string]> = [
	...textOnDefaultBackground.map((foreground) => [foreground, "textBg"] as const),
	...(["text", "dim", "muted"] as const).flatMap((foreground) =>
		["pageBg", "cardBg", "infoBg"].map((background) => [foreground, background] as const),
	),
	["userMessageText", "userMessageBg"],
	["customMessageText", "customMessageBg"],
	["customMessageLabel", "customMessageBg"],
	...(["toolPendingBg", "toolSuccessBg", "toolErrorBg"] as const).flatMap((background) =>
		["toolTitle", "toolOutput"].map((foreground) => [foreground, background] as const),
	),
]

const uiIndicatorPairs: Array<readonly [string, string]> = [
	"border",
	"borderAccent",
	"borderMuted",
	"mdCodeBlockBorder",
	"mdQuoteBorder",
	"mdHr",
].flatMap((foreground) =>
	["textBg", "pageBg", "cardBg", "infoBg"].map((background) => [foreground, background] as const),
)

describe("galaxy theme", () => {
	it("uses its filename as its lowercase theme name", () => {
		expect(galaxy.name).toBe("galaxy")
	})

	it("contains the complete Pi theme color shape and terminal/export references", () => {
		expect(Object.keys(galaxy.colors).sort()).toEqual([...colorTokens].sort())
		expect(galaxy.vars.oscFg).toBe("fg-primary")
		expect(galaxy.vars.oscBg).toBe("bg-primary")
		expect(galaxy.vars.textBg).toBe("bg-primary")
		expect(galaxy.export).toEqual({
			pageBg: galaxy.vars["bg-primary"],
			cardBg: galaxy.vars["bg-secondary"],
			infoBg: galaxy.vars["bg-tertiary"],
		})
	})

	it.each(Object.keys(tokens))("resolves %s to a six-digit hex color", (token) => {
		expect(resolveHex(token)).toMatch(/^#[\dA-Fa-f]{6}$/)
	})

	it.each(normalTextPairs)("%s on %s meets the 4.5:1 normal-text contrast ratio", (foreground, background) => {
		expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5)
	})

	it.each(uiIndicatorPairs)("%s on %s meets the 3:1 UI-indicator contrast ratio", (foreground, background) => {
		expect(contrast(foreground, background)).toBeGreaterThanOrEqual(3)
	})
})
