import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import {
	compareParity,
	executeParityCases,
	type ParityCase,
	type ParityCaseResult,
	reworkedParityProblems,
} from "./parity.ts"

function moduleRoot(source: string): string {
	const root = mkdtempSync(join(tmpdir(), "pi-parity-module-"))
	const file = join(root, "node_modules/dist/index.mjs")
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, source)
	return root
}

const fixtureCase: ParityCase = {
	module: "dist/index.mjs",
	exportName: "checkArguments",
	inputs: [
		{
			id: "value",
			tool: { name: "demo", parameters: { type: "object" } },
			args: { value: "7" },
		},
		{
			id: "error",
			tool: { name: "demo", parameters: { type: "object" } },
			args: { fail: true },
		},
	],
}

const fixtureModule = `
export function checkArguments(tool, toolCall) {
  if (toolCall.arguments.fail) throw new TypeError("bad arguments\\nignored detail")
  return { value: toolCall.arguments.value, tool: tool.name }
}
`

function outcomes(candidate: unknown, baseline: unknown): ParityCaseResult {
	const value = (value: unknown) =>
		typeof value === "string" && value.endsWith("Error")
			? { kind: "error" as const, errorClass: value, message: `${value} first line` }
			: { kind: "value" as const, value }
	return {
		case: "demo",
		results: [{ input: "input", candidate: value(candidate), baseline: value(baseline) }],
	}
}

describe("executeParityCases", () => {
	it("runs identical inputs against both roots and keeps values and readable errors", async () => {
		const candidate = moduleRoot(fixtureModule)
		const baseline = moduleRoot(fixtureModule)
		const [run] = await executeParityCases(candidate, baseline, { demo: fixtureCase })
		expect(run).toEqual({
			case: "demo",
			results: [
				{
					input: "value",
					candidate: { kind: "value", value: { value: "7", tool: "demo" } },
					baseline: { kind: "value", value: { value: "7", tool: "demo" } },
				},
				{
					input: "error",
					candidate: { kind: "error", errorClass: "TypeError", message: "bad arguments" },
					baseline: { kind: "error", errorClass: "TypeError", message: "bad arguments" },
				},
			],
		})
	})

	it("fails clearly when a package root does not export the requested function", async () => {
		const candidate = moduleRoot("export const unrelated = true\n")
		const baseline = moduleRoot(fixtureModule)
		await expect(executeParityCases(candidate, baseline, { demo: fixtureCase })).rejects.toThrow(
			"does not export checkArguments",
		)
	})
})

describe("reworkedParityProblems", () => {
	it("accepts named cases and reasoned exemptions in only the target sections", () => {
		const markdown = [
			"## 1.6.0 — upgrade",
			"### `@earendil-works/pi-ai`",
			"- **REWORKED — validator.** New implementation.",
			"  Parity: `validate-tool-arguments`",
			"- **REWORKED — display.** Layout only.",
			"  Parity: none — terminal painting has no exported value-bearing function",
			"## 1.3.0 — old upgrade",
			"- **REWORKED — old entry without an annotation.**",
		].join("\n")
		expect(reworkedParityProblems(markdown, "1.6.0", ["validate-tool-arguments"])).toEqual([])
	})

	it("fails a target REWORKED entry without a parity annotation", () => {
		const markdown = "## 1.6.0\n- **REWORKED — validator.** New implementation.\n"
		expect(reworkedParityProblems(markdown, "1.6.0", ["validate-tool-arguments"])[0]).toContain("names no parity case")
	})

	it("fails a bare REWORKED bullet without a parity annotation", () => {
		const markdown = "## 1.6.0\n- **REWORKED**\n"
		expect(reworkedParityProblems(markdown, "1.6.0", ["validate-tool-arguments"])[0]).toContain("names no parity case")
	})

	it("fails an annotation that names an unknown parity case", () => {
		const markdown = "## 1.6.0\n- **REWORKED — validator.**\n  Parity: `missing-case`\n"
		expect(reworkedParityProblems(markdown, "1.6.0", ["validate-tool-arguments"])[0]).toContain(
			"unknown parity case(s): missing-case",
		)
	})

	it("fails an explicit exemption without a reason", () => {
		const markdown = "## 1.6.0\n- **REWORKED — display.**\n  Parity: none — \n"
		expect(reworkedParityProblems(markdown, "1.6.0", ["validate-tool-arguments"])[0]).toContain(
			"exemption without a reason",
		)
	})
})

describe("compareParity", () => {
	it("reports a value difference with its baseline and candidate outputs", () => {
		const differences = compareParity([outcomes([1, 2], { nested: "[1,2]" })], { allowDifferences: [] }, "1.6.0")
		expect(differences).toHaveLength(1)
		expect(differences[0]).toMatchObject({ case: "demo", input: "input", intended: false })
	})

	it("records an exact target/case/input difference as intended with its reason", () => {
		const differences = compareParity(
			[outcomes([1, 2], { nested: "[1,2]" })],
			{
				allowDifferences: [
					{ target: "1.6.0", case: "demo", input: "input", reason: "upstream now preserves encoded input" },
				],
			},
			"1.6.0",
		)
		expect(differences).toHaveLength(1)
		expect(differences[0]).toMatchObject({
			intended: true,
			reason: "upstream now preserves encoded input",
		})
	})

	it("does not apply an intended difference to another target", () => {
		const differences = compareParity(
			[outcomes([1, 2], [1, 2, 3])],
			{ allowDifferences: [{ target: "1.5.0", case: "demo", input: "input", reason: "old target" }] },
			"1.6.0",
		)
		expect(differences[0].intended).toBe(false)
	})

	it("ignores error class and message wording changes", () => {
		expect(compareParity([outcomes("TypeError", "RangeError")], { allowDifferences: [] }, "1.6.0")).toEqual([])
	})

	it("does not treat a decision without a reason as intended", () => {
		const differences = compareParity(
			[outcomes(1, 2)],
			{ allowDifferences: [{ target: "1.6.0", case: "demo", input: "input", reason: "  " }] },
			"1.6.0",
		)
		expect(differences[0].intended).toBe(false)
	})
})
