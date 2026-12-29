/**
 * Rendered-behavior tests for the /model selector capability table patch
 * (MODEL | PROVIDER | CONTEXT | VISION | DESCRIPTION columns).
 *
 * The tests exercise the INSTALLED, patched selector component — the package's
 * exports map covers neither deep dist paths, so the component is imported
 * through its node_modules file path directly (same pattern as
 * src/extensions/stale-ctx.test.ts). Assertions run against rendered text so a
 * patch that compiles but renders wrong still fails; the source-level hunk
 * location is additionally cross-checked so a rebase that relocates the hunk
 * onto the wrong method fails fast (see src/login-selector-scope.test.ts for
 * the precedent of a silently-misplaced hunk).
 */

import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Api, Model } from "@earendil-works/pi-ai"
import { initTheme } from "@earendil-works/pi-coding-agent"
import { Container, visibleWidth } from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { createChatViewport } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js"
import { ModelSelectorComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/model-selector.js"
import { renderLayoutFrame } from "../node_modules/@earendil-works/pi-tui/dist/layout.js"
import { installModelTableRenderer, renderModelTable } from "./model-selector-table.js"

beforeAll(() => {
	initTheme("default")
	installModelTableRenderer()
})

// biome-ignore lint/suspicious/noControlCharactersInRegex: test-only helper
const ANSI_RE = /\x1b\[[0-9;]*m/g
const stripAnsi = (s: string): string => s.replace(ANSI_RE, "")

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		provider: "kimchi-dev",
		id: "model",
		name: "Model",
		api: "openai-completions",
		contextWindow: 200_000,
		maxTokens: 16_384,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...overrides,
	} as Model<Api>
}

const KIMI = makeModel({ id: "kimi-k2.6", contextWindow: 200_000 })
const GLM = makeModel({ id: "glm-5.3", contextWindow: 128_000, input: ["text"] })
const CLAUDE = makeModel({
	provider: "anthropic",
	id: "claude-sonnet-4-20250514",
	name: "Claude",
	contextWindow: 1_000_000,
})

interface Harness {
	component: ModelSelectorComponent
	renderPlain: (width?: number) => string[]
}

function makeSelector(options: {
	models?: Model<Api>[]
	current?: Model<Api>
	scopedModels?: Model<Api>[]
	cols?: number
	defaultModel?: { provider: string; id: string }
	availableRows?: (width: number) => number
}): Harness {
	const models = options.models ?? [KIMI, GLM, CLAUDE]
	const current = options.current ?? KIMI
	const runtime = {
		getAvailableSnapshot: () => models,
		getModel: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		getError: () => null,
		// Never settles: keeps the constructor's background refresh inert.
		refresh: () => new Promise(() => {}),
	}
	const tui = {
		requestRender: () => {},
		// pi-tui's Terminal exposes `columns` (the patched selector's fallback
		// chain mirrors this).
		terminal: { columns: options.cols ?? 120, rows: 40 },
	}
	const scopedModels = (options.scopedModels ?? []).map((model) => ({ model }))
	// The host-allocation parameter is a kimchi-patch addition the package's
	// .d.ts does not declare, so the patched constructor is invoked untyped.
	const SelectorCtor = ModelSelectorComponent as unknown as new (...args: unknown[]) => ModelSelectorComponent
	const component = new SelectorCtor(
		tui,
		current,
		runtime,
		scopedModels,
		() => {},
		() => {},
		undefined,
		() => {},
		options.defaultModel,
		options.availableRows,
	)
	return {
		component,
		renderPlain: (width = 100) => component.render(width).map(stripAnsi),
	}
}

function renderSelectorFrame(component: ModelSelectorComponent, width: number, height: number): string[] {
	const empty = () => new Container()
	const viewport = createChatViewport({
		document: empty(),
		pendingMessages: empty(),
		status: empty(),
		widgetsAbove: empty(),
		editor: component,
		widgetsBelow: empty(),
		footer: empty(),
	})
	return renderLayoutFrame(viewport.root, width, height, () => {}).lines.map(stripAnsi)
}

function normalizedLayout(lines: string[]): string {
	return lines.join(" ").replace(/\s+/g, " ")
}

function expectDescriptionReachable(component: ModelSelectorComponent, height: number, description: string): void {
	let lines = renderSelectorFrame(component, 80, height)
	expect(normalizedLayout(lines)).toContain(`Description: ${description.slice(0, 40)}`)
	expect(normalizedLayout(lines)).toContain("Enter to select")
	const ending = description.slice(-50)
	for (let attempt = 0; attempt < 20 && !normalizedLayout(lines).includes(ending); attempt++) {
		component.handleInput("\x1b[1;2B")
		lines = renderSelectorFrame(component, 80, height)
	}
	expect(normalizedLayout(lines)).toContain(ending)
}

function modelRows(lines: string[]): string[] {
	// Candidate rows carry a ✓/✗ VISION cell, optionally followed by the
	// DESCRIPTION column (two-space separator + content).
	return lines.filter((l) => /[✓✗](\u0020\u0020.*)?$/.test(l.trimEnd()))
}

describe("/model selector capability table (installed patch)", () => {
	it("budgets Unicode identifiers and descriptions by terminal cells", () => {
		const rows = [
			{
				model: KIMI,
				id: "視覚モデル".repeat(20),
				provider: "提供者".repeat(20),
				selected: true,
				description: "画像認識モデル".repeat(20),
				warning: true,
				annotation: "⚠ compact first",
			},
		]
		for (const width of [8, 20, 34, 50, 80, 120]) {
			for (const vision of [false, true]) {
				const lines = renderModelTable(rows, width, { fg: (_color, text) => text }, vision)
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				if (width >= 20) expect(lines[1]).toContain("⚠")
			}
		}
	})
	it("renders MODEL | PROVIDER | CONTEXT | VISION header and per-row values", () => {
		const { renderPlain } = makeSelector({})
		const lines = renderPlain(100)
		const header = lines.find((l) => l.includes("MODEL") && l.includes("PROVIDER"))
		expect(header).toBeDefined()
		expect(header).toContain("CONTEXT")
		expect(header).toContain("VISION")
		expect(header).toContain("DESCRIPTION")

		const rows = modelRows(lines)
		expect(rows).toHaveLength(3)
		expect(rows.some((r) => r.includes("kimi-k2.6"))).toBe(true)
		expect(rows.some((r) => r.includes("kimchi-dev"))).toBe(true)
		expect(rows.some((r) => r.includes("anthropic"))).toBe(true)
	})

	it("prefers model matches over provider-only matches without breaking provider queries", () => {
		const searchRows = (query: string, models?: Model<Api>[], defaultModel?: { provider: string; id: string }) => {
			const { component, renderPlain } = makeSelector({ models, defaultModel })
			for (const key of query) component.handleInput(key)
			return modelRows(renderPlain(120))
		}

		const kimiRows = searchRows("kimi")
		expect(kimiRows).toHaveLength(1)
		expect(kimiRows[0]).toContain("kimi-k2.6")

		// Provider-only matching remains available when no model ID/name matches.
		const partialProviderRows = searchRows("kimchi")
		expect(partialProviderRows).toHaveLength(2)
		expect(partialProviderRows.some((row) => row.includes("kimi-k2.6"))).toBe(true)
		expect(partialProviderRows.some((row) => row.includes("glm-5.3"))).toBe(true)

		const proxyClaude = makeModel({ id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet" })
		const exactProviderRows = searchRows("anthropic", [CLAUDE, proxyClaude])
		expect(exactProviderRows).toHaveLength(2)
		expect(exactProviderRows.some((row) => row.includes("claude-sonnet-4-20250514"))).toBe(true)
		expect(exactProviderRows.some((row) => row.includes("anthropic/claude-sonnet-4-5"))).toBe(true)

		const qualifiedRows = searchRows("kimchi-dev/glm")
		expect(qualifiedRows).toHaveLength(1)
		expect(qualifiedRows[0]).toContain("glm-5.3")

		// Model-first filtering must retain the default model's searchable tag.
		const geminiFlash = makeModel({ id: "gemini-2.5-flash", name: "Gemini Flash" })
		const defaultRows = searchRows("fl", [KIMI, geminiFlash, GLM], { provider: GLM.provider, id: GLM.id })
		expect(defaultRows).toHaveLength(2)
		expect(defaultRows.some((row) => row.includes("gemini-2.5-flash"))).toBe(true)
		expect(defaultRows.some((row) => row.includes("glm-5.3"))).toBe(true)

		// Whitespace-qualified searches are equivalent to slash-qualified ones.
		const spaceQualifiedRows = searchRows("anthropic claude", [CLAUDE, proxyClaude])
		expect(spaceQualifiedRows).toHaveLength(2)
		expect(spaceQualifiedRows.some((row) => row.includes("claude-sonnet-4-20250514"))).toBe(true)
		expect(spaceQualifiedRows.some((row) => row.includes("anthropic/claude-sonnet-4-5"))).toBe(true)
	})

	it("humanizes context windows left-aligned (200k, 128k, 1M)", () => {
		withDescriptions(
			{
				"kimchi-dev/kimi-k2.6": "Flagship vision model.",
				"kimchi-dev/glm-5.3": "Balanced everyday model.",
				"anthropic/claude-sonnet-4-20250514": "Frontier general model.",
			},
			() => {
				const { renderPlain } = makeSelector({})
				const rows = modelRows(renderPlain(120))
				const contextValues = rows.map((r) => r.trimEnd().match(/\b(200k|128k|1M)\b/)?.[1])
				expect(contextValues).toContain("200k")
				expect(contextValues).toContain("128k")
				expect(contextValues).toContain("1M")
				// Aligned: every description starts at the same column, so the
				// context/VISION/description columns line up across rows (the ✓ next to
				// the cursor is the current-model marker, not the VISION cell).
				const descs = ["Flagship vision model.", "Balanced everyday model.", "Frontier general model."]
				const descStarts = new Set(rows.map((r) => descs.map((d) => r.indexOf(d)).find((i) => i >= 0)))
				expect(descStarts.size).toBe(1)
			},
		)
	})

	it("shows ✓ for vision models and ✗ for text-only models", () => {
		withDescriptions(
			{
				"kimchi-dev/kimi-k2.6": "Flagship vision model.",
				"kimchi-dev/glm-5.3": "Balanced everyday model.",
				"anthropic/claude-sonnet-4-20250514": "Frontier general model.",
			},
			() => {
				const { renderPlain } = makeSelector({})
				const rows = modelRows(renderPlain(120))
				const glmRow = rows.find((r) => r.includes("glm-5.3"))
				const kimiRow = rows.find((r) => r.includes("kimi-k2.6"))
				// The VISION cell sits between the context and description columns.
				expect(glmRow).toMatch(/✗ {7}Balanced/)
				expect(kimiRow).toMatch(/✓ {7}Flagship/)
			},
		)
	})

	it("orders the THINKING column between CONTEXT and VISION and renders curated levels canonically", () => {
		withLevels({ "kimchi-dev/kimi-k2.6": ["max", "high", "off", "low"] }, () => {
			const { renderPlain } = makeSelector({})
			const lines = renderPlain(120)
			const header = lines.find((l) => l.includes("MODEL") && l.includes("PROVIDER"))
			const contextAt = header?.indexOf("CONTEXT") ?? -1
			const thinkingAt = header?.indexOf("THINKING") ?? -1
			const visionAt = header?.indexOf("VISION") ?? -1
			expect(contextAt).toBeGreaterThanOrEqual(0)
			expect(contextAt).toBeLessThan(thinkingAt)
			expect(thinkingAt).toBeLessThan(visionAt)

			// Unsorted registry data renders in canonical rank order.
			const kimiRow = lines.find((l) => l.includes("kimi-k2.6"))
			expect(kimiRow).toContain("off, low, high, max")
		})
	})

	it("renders all five THINKING cell states aligned across rows", () => {
		const curated = makeModel({ id: "kimi-k2.6", reasoning: true })
		const curatedOff = makeModel({ id: "glm-5.3", input: ["text"], reasoning: true })
		const curatedNone = makeModel({ id: "no-levels", reasoning: true })
		const uncurated = makeModel({
			provider: "anthropic",
			id: "claude-sonnet-4-20250514",
			name: "Claude",
			contextWindow: 1_000_000,
			reasoning: true,
		})
		const noThinking = makeModel({ id: "sllm", input: ["text"], reasoning: false })
		withLevels(
			{
				// Deliberately unsorted: the renderer must normalize.
				"kimchi-dev/kimi-k2.6": ["max", "high", "off", "low"],
				"kimchi-dev/glm-5.3": ["off"],
				// Curated-none: the explicit empty array — thinking exists, no
				// distinct levels.
				"kimchi-dev/no-levels": [],
			},
			() => {
				const { renderPlain } = makeSelector({
					models: [curated, curatedOff, curatedNone, uncurated, noThinking],
				})
				const lines = renderPlain(160)
				const kimiRow = lines.find((l) => l.includes("kimi-k2.6"))
				const glmRow = lines.find((l) => l.includes("glm-5.3"))
				const noneRow = lines.find((l) => l.includes("no-levels"))
				const claudeRow = lines.find((l) => l.includes("claude-sonnet"))
				const sllmRow = lines.find((l) => l.includes("sllm"))

				// Curated levels win over the reasoning flag, in canonical order.
				expect(kimiRow).toMatch(/off, low, high, max {2}✓/)
				// Curated ["off"] renders off even for a reasoning model.
				expect(glmRow).toMatch(/off {18}✗/)
				// Curated [] renders on — the backend-confirmed no-levels state.
				expect(noneRow).toMatch(/on {19}✓/)
				// Uncurated: levels must not be inferred — "not curated" when it
				// reasons...
				expect(claudeRow).toMatch(/not curated {10}✓/)
				// ...and a hard "off" when it does not.
				expect(sllmRow).toMatch(/off {18}✗/)

				// Every cell starts at the same column.
				const cellStart = (row: string | undefined, pattern: RegExp) => row?.match(pattern)?.index
				const starts = [
					kimiRow?.indexOf("off, low, high, max"),
					cellStart(glmRow, /off {18}✗/),
					cellStart(noneRow, /on {19}✓/),
					cellStart(claudeRow, /not curated {10}✓/),
					cellStart(sllmRow, /off {18}✗/),
				]
				expect(new Set(starts).size).toBe(1)
			},
		)
	})

	it("yields description space first when curated level lists run long", () => {
		withLevels({ "kimchi-dev/kimi-k2.6": ["off", "minimal", "low", "medium", "high", "xhigh", "max"] }, () => {
			const { renderPlain } = makeSelector({ cols: 80 })
			const lines = renderPlain(100)
			// The full six-level list crowds the description out entirely.
			expect(lines.find((l) => l.includes("kimi-k2.6"))).toMatch(/max {2}✓\s*$/)
		})
	})

	it("colors the ✗ marker in the warn color", () => {
		const { component } = makeSelector({})
		const raw = component.render(100)
		const glmRaw = raw.find((l) => l.includes("glm-5.3"))
		expect(glmRaw).toBeDefined()
		// The ✗ is wrapped in a color escape; the ✓ rows are unstyled.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: asserting the warn-color ANSI wrapper
		expect(glmRaw).toMatch(/\x1b\[[0-9;]*m✗/)
	})

	it("renders the same table for the scoped scope", () => {
		const { renderPlain } = makeSelector({
			scopedModels: [KIMI, GLM],
			current: GLM,
		})
		const lines = renderPlain(100)
		const header = lines.find((l) => l.includes("MODEL") && l.includes("PROVIDER"))
		expect(header).toBeDefined()
		const rows = modelRows(lines)
		expect(rows).toHaveLength(2)
		expect(rows.some((r) => r.includes("kimi-k2.6"))).toBe(true)
		expect(rows.some((r) => r.includes("glm-5.3"))).toBe(true)
	})

	type PatchedProcess = NodeJS.Process & {
		__kimchiModelDescriptions?: Map<string, string>
		__kimchiModelThinkingLevels?: Map<string, string[]>
		__kimchiThinkingEngageable?: Map<string, boolean>
	}
	const patchedProcess = process as PatchedProcess

	/** Sets the description registry around a test body, restoring it after. */
	function withDescriptions(entries: Record<string, string>, body: () => void): void {
		patchedProcess.__kimchiModelDescriptions = new Map(Object.entries(entries))
		try {
			body()
		} finally {
			patchedProcess.__kimchiModelDescriptions = undefined
		}
	}

	/** Sets the curated thinking-levels registry around a test body. */
	function withLevels(entries: Record<string, string[]>, body: () => void): void {
		patchedProcess.__kimchiModelThinkingLevels = new Map(Object.entries(entries))
		try {
			body()
		} finally {
			patchedProcess.__kimchiModelThinkingLevels = undefined
		}
	}

	/** Sets both the thinking-levels and the engageability registries. */
	function withEngageable(
		entries: Record<string, string[]>,
		engageable: Record<string, boolean>,
		body: () => void,
	): void {
		patchedProcess.__kimchiModelThinkingLevels = new Map(Object.entries(entries))
		patchedProcess.__kimchiThinkingEngageable = new Map(Object.entries(engageable))
		try {
			body()
		} finally {
			patchedProcess.__kimchiModelThinkingLevels = undefined
			patchedProcess.__kimchiThinkingEngageable = undefined
		}
	}

	it("should render off for a curated-none reasoning model whose thinking cannot be engaged", () => {
		// The platform-managed KT shape: reasoning is inherent, no level map on
		// the config — /thinking is inert, so the THINKING cell must not claim
		// "on". The engageable sibling keeps the curated-none "on".
		const inherent = makeModel({ id: "kimi-k3", reasoning: true })
		const engageable = makeModel({ id: "no-levels", reasoning: true })
		withEngageable(
			{
				"kimchi-dev/kimi-k3": [],
				"kimchi-dev/no-levels": [],
			},
			{ "kimchi-dev/kimi-k3": false, "kimchi-dev/no-levels": true },
			() => {
				const { renderPlain } = makeSelector({ models: [inherent, engageable] })
				const lines = renderPlain(160)
				const inherentRow = lines.find((l) => l.includes("kimi-k3"))
				const engageableRow = lines.find((l) => l.includes("no-levels"))
				expect(inherentRow).toMatch(/off\s+✓/)
				expect(engageableRow).toMatch(/on\s+✓/)
			},
		)
	})

	it("truncates the description column first on narrow terminals", () => {
		withDescriptions(
			{
				"anthropic/claude-sonnet-4-20250514": "Frontier general model for hard problems.",
				"kimchi-dev/kimi-k2.6": "Flagship vision model.",
				"kimchi-dev/glm-5.3": "Balanced everyday model.",
			},
			() => {
				// 65 columns fits model id + truncated provider + the THINKING
				// cell under the new fixed budget; the description is the first
				// casualty (descW < 4 → hidden).
				const { renderPlain } = makeSelector({ cols: 65 })
				const rows = modelRows(renderPlain(100))
				const claudeRow = rows.find((r) => r.includes("claude-sonnet"))
				expect(claudeRow).toBeDefined()
				// The description column hides entirely; provider truncates next
				// (anthropic → anthro…); the model id and the THINKING fallback
				// cell (no registry entry → reasoning flag → off) are kept whole.
				expect(claudeRow).not.toContain("Frontier")
				expect(claudeRow).toContain("anthrop…")
				expect(claudeRow).toContain("claude-sonnet-4-20250514")
				expect(claudeRow).toContain("1M")
				expect(claudeRow).toContain("off")
			},
		)
	})

	it("DESCRIPTION combines the default annotation with the model description", () => {
		// Default + description → "Default for new sessions. <desc>";
		// description only (not default) → "<desc>".
		withDescriptions(
			{
				"kimchi-dev/kimi-k2.6": "Flagship vision model.",
				"kimchi-dev/glm-5.3": "Balanced everyday model.",
				"anthropic/claude-sonnet-4-20250514": "Frontier general model.",
			},
			() => {
				const { renderPlain } = makeSelector({ defaultModel: { provider: "kimchi-dev", id: "kimi-k2.6" } })
				const rows = modelRows(renderPlain(120))
				const kimiRow = rows.find((r) => r.includes("kimi-k2.6"))
				const glmRow = rows.find((r) => r.includes("glm-5.3"))
				expect(kimiRow).toContain("Default for new sessions. Flagship vision model.")
				expect(glmRow).toContain("Balanced everyday model.")
				expect(glmRow).not.toContain("Default for new sessions.")
			},
		)

		// Default without description → the annotation alone; neither → empty.
		withDescriptions({}, () => {
			const { renderPlain } = makeSelector({ defaultModel: { provider: "kimchi-dev", id: "kimi-k2.6" } })
			const rows = modelRows(renderPlain(120))
			const kimiRow = rows.find((r) => r.includes("kimi-k2.6"))
			const glmRow = rows.find((r) => r.includes("glm-5.3"))
			expect(kimiRow).toContain("Default for new sessions.")
			expect(kimiRow).not.toContain("Default for new sessions. .")
			expect(glmRow).not.toContain("Default for new sessions.")
		})
	})

	it("shows the selected model's full description below Model Name and updates it with selection", () => {
		const kimiDescription = "Flagship vision model with detailed capabilities that cannot fit in the table."
		const glmDescription = "Balanced everyday model with a longer explanation for the selected footer."
		const claudeDescription = "Frontier general model with a complete explanation for difficult problems."
		withDescriptions(
			{
				"kimchi-dev/kimi-k2.6": kimiDescription,
				"kimchi-dev/glm-5.3": glmDescription,
				"anthropic/claude-sonnet-4-20250514": claudeDescription,
			},
			() => {
				const { component, renderPlain } = makeSelector({})
				const expectFooter = (lines: string[], modelName: string, description: string) => {
					const modelNameIndex = lines.findIndex((line) => line.trimEnd() === `  Model Name:  ${modelName}`)
					expect(modelNameIndex).toBeGreaterThanOrEqual(0)
					expect(lines[modelNameIndex + 1]?.trimEnd()).toBe(`  Description: ${description}`)
					expect(lines.filter((line) => line.startsWith("  Description: "))).toHaveLength(1)
				}

				let lines = renderPlain(120)
				expect(lines.find((line) => line.includes("MODEL") && line.includes("PROVIDER"))).toContain("DESCRIPTION")
				expect(modelRows(lines).find((line) => line.includes("kimi-k2.6"))).not.toContain(kimiDescription)
				expectFooter(lines, "Model", kimiDescription)

				component.handleInput("\x1b[B")
				lines = renderPlain(120)
				expectFooter(lines, "Claude", claudeDescription)

				for (const key of "glm") component.handleInput(key)
				lines = renderPlain(120)
				expectFooter(lines, "Model", glmDescription)
			},
		)
	})

	it("keeps only the Model Name footer when the selected model has no description", () => {
		withDescriptions({}, () => {
			const { renderPlain } = makeSelector({})
			const lines = renderPlain(120)
			expect(lines.some((line) => line.trimEnd() === "  Model Name:  Model")).toBe(true)
			expect(lines.some((line) => line.startsWith("  Description:"))).toBe(false)
		})
	})

	it("preserves ten-row pagination and page navigation with the description footer", () => {
		const models = Array.from({ length: 12 }, (_, index) => makeModel({ id: `model-${index}`, name: `Model ${index}` }))
		const descriptions = Object.fromEntries(
			models.map((model, index) => [`${model.provider}/${model.id}`, `Description for model ${index}.`]),
		)
		withDescriptions(descriptions, () => {
			const { component, renderPlain } = makeSelector({ models })
			let lines = renderPlain(120)
			let rows = modelRows(lines)
			expect(rows).toHaveLength(10)
			expect(rows[0]).toContain("model-0")
			expect(rows[9]).toContain("model-9")
			expect(lines.some((line) => line.trimEnd() === "  (1/12)")).toBe(true)
			expect(lines.some((line) => line.trimEnd() === "  Description: Description for model 0.")).toBe(true)

			component.handleInput("\x1b[6~")
			lines = renderPlain(120)
			rows = modelRows(lines)
			expect(rows).toHaveLength(10)
			expect(rows[0]).toContain("model-2")
			expect(rows[9]).toContain("model-11")
			expect(lines.some((line) => line.trimEnd() === "  (11/12)")).toBe(true)
			expect(lines.some((line) => line.trimEnd() === "  Description: Description for model 10.")).toBe(true)

			component.handleInput("\x1b[5~")
			lines = renderPlain(120)
			rows = modelRows(lines)
			expect(rows).toHaveLength(10)
			expect(rows[0]).toContain("model-0")
			expect(lines.some((line) => line.trimEnd() === "  (1/12)")).toBe(true)
			expect(lines.some((line) => line.trimEnd() === "  Description: Description for model 0.")).toBe(true)
		})
	})

	it("keeps the description visible and scrollable in an 80x22 fullscreen layout", () => {
		const description =
			"Use for architecture, hard debugging and long tasks with enough detail to wrap beyond the available footer rows."
		const models = Array.from({ length: 12 }, (_, index) => makeModel({ id: `model-${index}`, name: `Model ${index}` }))
		withDescriptions({ "kimchi-dev/model-0": description }, () => {
			const { component } = makeSelector({ models, cols: 80, availableRows: () => 22 })
			expectDescriptionReachable(component, 22, description)
		})
	})

	it("keeps long description endings reachable in an 80x24 fullscreen layout", () => {
		const description =
			"This selected-model description intentionally wraps across many rows in a short fullscreen terminal. "
				.repeat(4)
				.trim()
		const models = Array.from({ length: 12 }, (_, index) => makeModel({ id: `model-${index}`, name: `Model ${index}` }))
		withDescriptions({ "kimchi-dev/model-0": description, "kimchi-dev/model-10": "Description for model 10." }, () => {
			const { component } = makeSelector({ models, cols: 80, availableRows: () => 24 })
			expectDescriptionReachable(component, 24, description)
			component.handleInput("\x1b[6~")
			const lines = normalizedLayout(renderSelectorFrame(component, 80, 24))
			expect(lines).toContain("Model Name: Model 10")
			expect(lines).toContain("Description: Description for model 10.")
			expect(lines).toContain("(11/12)")
			expect(lines).toContain("Enter to select")
		})
	})

	it("restores the ten-row model window after filtering clears a short layout", () => {
		const models = Array.from({ length: 12 }, (_, index) => makeModel({ id: `model-${index}`, name: `Model ${index}` }))
		const description = "Long selected-model description that forces a smaller list window. ".repeat(4)
		withDescriptions({ "kimchi-dev/model-0": description }, () => {
			const { component, renderPlain } = makeSelector({
				models,
				cols: 80,
				availableRows: (width) => (width >= 120 ? 40 : 24),
			})
			renderSelectorFrame(component, 80, 24)
			component.handleInput("z")
			component.handleInput("\x7f")
			expect(modelRows(renderPlain(120))).toHaveLength(10)
		})
	})

	it("still renders the footer-only empty state when nothing matches", () => {
		const { component, renderPlain } = makeSelector({})
		component.handleInput("z")
		component.handleInput("z")
		component.handleInput("z")
		const lines = renderPlain(100)
		expect(lines.some((l) => l.includes("No matching models"))).toBe(true)
	})

	it("applies the patch hunk inside updateList of the installed dist (source cross-check)", () => {
		const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
		const distFile = resolve(
			projectRoot,
			"node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/model-selector.js",
		)
		const source = readFileSync(distFile, "utf-8")
		const updateList = source.slice(source.indexOf("updateList() {"), source.indexOf("handleSelect(model) {"))
		expect(updateList).toContain("__kimchiRenderModelTable")
		expect(updateList).toContain("__kimchiModelDescriptions")
		expect(updateList).toContain('"Default for new sessions."')
	})
})

// Keep vi referenced for the future use of mocks in this file's helpers.
void vi

describe("provider labels for models offered by more than one provider", () => {
	const theme = { fg: (_color: string, text: string) => text }
	const row = (model: Model<Api>) => ({
		model,
		id: model.id,
		provider: model.provider,
		selected: false,
		description: "",
	})
	const codex = makeModel({ provider: "openai-codex", id: "gpt-5.5" })
	const openai = makeModel({ provider: "kimchi-dev/openai", id: "gpt-5.5" })
	const glm = makeModel({ id: "glm-5.3" })

	it("labels each entry with its provider instance name; the chatgpt row also says subscription", () => {
		const labels = new Map([
			["openai-codex/gpt-5.5", "gpt-5.5 (Team Codex, subscription)"],
			["kimchi-dev/openai/gpt-5.5", "gpt-5.5 (OpenAI prod)"],
		])
		const lines = renderModelTable([row(codex), row(openai), row(glm)], 140, theme, false, undefined, (ref) =>
			labels.get(ref),
		)
		expect(lines[1]).toContain("gpt-5.5 (Team Codex, subscription)")
		expect(lines[2]).toContain("gpt-5.5 (OpenAI prod)")
		expect(lines[3]).not.toContain("(")
	})
})
