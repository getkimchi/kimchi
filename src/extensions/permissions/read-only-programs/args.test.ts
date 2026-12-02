import { describe, expect, it } from "vitest"
import { evaluate, evaluateWords, hasLongOption, parseArgs, specHasRules } from "./args.js"
import { sortSpec } from "./sort.js"
import type { ArgWord, ToolSpec } from "./types.js"

function p(
	args: readonly string[],
	spec?: Pick<ToolSpec, "valueShort" | "valueLong" | "attachedValueShort" | "noValueLong">,
) {
	return parseArgs(args, spec ?? {})
}

describe("parseArgs", () => {
	it("splits a bundle into letters", () => {
		expect(p(["-abc"]).shortFlags.map((f) => f.letter)).toEqual(["a", "b", "c"])
		expect(p(["-Hx"]).shortFlags.map((f) => f.letter)).toEqual(["H", "x"])
	})
	it("takes an attached value for a value letter", () =>
		expect(p(["-oFILE"], { valueShort: "o" }).shortFlags).toEqual([{ letter: "o", value: "FILE" }]))
	it("reads an attached value as letters when the letter takes no value", () =>
		expect(p(["-oFILE"]).shortFlags.map((f) => f.letter)).toEqual(["o", "F", "I", "L", "E"]))
	it("takes the next token as a separate value", () =>
		expect(p(["-f", "1", "a"], { valueShort: "f" }).operandsGnu).toEqual(["a"]))
	it("takes the next token for a value letter at the end of a bundle", () => {
		const r = p(["-cf", "1", "a"], { valueShort: "f" })
		expect(r.shortFlags).toEqual([{ letter: "c" }, { letter: "f", value: "1" }])
		expect(r.operandsGnu).toEqual(["a"])
	})
	it("reads --name=value", () => expect(p(["--output=x"]).longFlags).toEqual([{ typed: "output", value: "x" }]))
	it("takes the next token for a value-taking long flag", () =>
		expect(p(["--output", "x"], { valueLong: ["output"] }).longFlags).toEqual([{ typed: "output", value: "x" }]))
	it("leaves the next token as an operand for a no-value long flag", () =>
		expect(p(["--output", "x"]).operandsGnu).toEqual(["x"]))
	it("keeps an abbreviated typed name", () => expect(p(["--o=x"]).longFlags).toEqual([{ typed: "o", value: "x" }]))
	it("ends options at --", () => expect(p(["--", "-x"]).operandsGnu).toEqual(["-x"]))
	it("treats a lone - as an operand", () => expect(p(["-"]).operandsGnu).toEqual(["-"]))
	it("reads GNU and BSD operand lists differently", () => {
		const r = p(["in", "-c"])
		expect(r.operandsGnu).toEqual(["in"])
		expect(r.operandsBsd).toEqual(["in", "-c"])
	})
	it("treats +N as an operand", () => expect(p(["+3"]).operandsGnu).toEqual(["+3"]))
	it("prefers an exact long match over a prefix match", () => {
		const spec = { valueLong: ["foobar"], noValueLong: ["foo"] }
		expect(p(["--foo", "x"], spec).operandsGnu).toEqual(["x"])
		expect(p(["--foob", "x"], spec).longFlags).toEqual([{ typed: "foob", value: "x" }])
	})
	it("uses the no-value reading for overlapping exact long entries", () =>
		expect(p(["--foo", "x"], { valueLong: ["foo"], noValueLong: ["foo"] }).operandsGnu).toEqual(["x"]))
	it("takes an attached-only value and never the next token", () => {
		const spec = { attachedValueShort: "I" }
		const a = p(["-Iseconds", "x"], spec)
		expect(a.shortFlags).toEqual([{ letter: "I", value: "seconds" }])
		expect(a.operandsGnu).toEqual(["x"])
		const b = p(["-I", "x"], spec)
		expect(b.shortFlags).toEqual([{ letter: "I", value: "" }])
		expect(b.operandsGnu).toEqual(["x"])
	})
	it("scans every letter when no value letters are listed", () => {
		const r = p(["-Lo", "1", "out"])
		expect(r.shortFlags.map((f) => f.letter)).toEqual(["L", "o"])
		expect(r.operandsGnu).toEqual(["1", "out"])
	})
	it("treats -- as a short option's separate value and continues GNU and BSD parsing", () => {
		const r = p(["-f", "--", "-x", "operand"], { valueShort: "f" })
		expect(r.shortFlags).toEqual([{ letter: "f", value: "--" }, { letter: "x" }])
		expect(r.operandsGnu).toEqual(["operand"])
		expect(r.operandsBsd).toEqual(["operand"])
	})
	it("treats -- as a long option's separate value and continues GNU and BSD parsing", () => {
		const r = p(["--output", "--", "-x", "operand"], { valueLong: ["output"] })
		expect(r.longFlags).toEqual([{ typed: "output", value: "--" }])
		expect(r.shortFlags).toEqual([{ letter: "x" }])
		expect(r.operandsGnu).toEqual(["operand"])
		expect(r.operandsBsd).toEqual(["operand"])
	})
	it("treats a dash-prefixed token as a short option's separate value", () => {
		const r = p(["-f", "--denied", "operand"], { valueShort: "f" })
		expect(r.shortFlags).toEqual([{ letter: "f", value: "--denied" }])
		expect(r.longFlags).toEqual([])
		expect(r.operandsGnu).toEqual(["operand"])
		expect(r.operandsBsd).toEqual(["operand"])
	})
	it("treats a dash-prefixed token as a long option's separate value", () => {
		const r = p(["--output", "--denied", "operand"], { valueLong: ["output"] })
		expect(r.longFlags).toEqual([{ typed: "output", value: "--denied" }])
		expect(r.operandsGnu).toEqual(["operand"])
		expect(r.operandsBsd).toEqual(["operand"])
	})
	it("preserves a later -- and subsequent tokens after BSD parsing stops at an operand", () => {
		const r = p(["first", "-c", "--", "-x", "last"])
		expect(r.shortFlags).toEqual([{ letter: "c" }])
		expect(r.operandsGnu).toEqual(["first", "-x", "last"])
		expect(r.operandsBsd).toEqual(["first", "-c", "--", "-x", "last"])
	})
	it("keeps raw unchanged when the caller mutates the input array", () => {
		const args = ["-c", "operand"]
		const r = p(args)
		args[0] = "--changed"
		args.push("added")
		expect(r.raw).toEqual(["-c", "operand"])
	})
	it("handles empty args", () =>
		expect(p([])).toEqual({ raw: [], shortFlags: [], longFlags: [], operandsGnu: [], operandsBsd: [] }))
})

describe("hasLongOption", () => {
	it("matches exact", () => expect(hasLongOption("output", "output")).toBe(true))
	it("matches a prefix", () => expect(hasLongOption("outp", "output")).toBe(true))
	it("is false for empty typed (--=x)", () => expect(hasLongOption("", "output")).toBe(false))
	it("is false when typed is longer than name", () => expect(hasLongOption("outputs", "output")).toBe(false))
	it("is false for a different name", () => expect(hasLongOption("input", "output")).toBe(false))
	it("matches after the = split done by parseArgs", () =>
		expect(hasLongOption(p(["--outp=x"]).longFlags[0].typed, "output")).toBe(true))
})

describe("evaluate", () => {
	const audit = "test"
	it("rejects a denied short letter", () =>
		expect(evaluate({ names: ["t"], audit, denyShort: "o" }, ["-ro"])).toBe(false))
	it("rejects a prefix of a denied long name", () =>
		expect(evaluate({ names: ["t"], audit, denyLong: ["output"] }, ["--outp=x"])).toBe(false))
	it("rejects too many GNU operands", () =>
		expect(evaluate({ names: ["t"], audit, maxOperands: 1 }, ["a", "b"])).toBe(false))
	it("rejects too many BSD operands", () =>
		expect(evaluate({ names: ["t"], audit, maxOperands: 1 }, ["in", "-c"])).toBe(false))
	it("rejects when check returns false", () =>
		expect(evaluate({ names: ["t"], audit, check: () => false }, [])).toBe(false))
	it("rejects a denied short flag after -- following an undeclared value option", () =>
		expect(evaluate({ names: ["t"], audit, denyShort: "o" }, ["-i", "--", "-o", "out"])).toBe(false))
	it("rejects a denied long flag after --", () =>
		expect(evaluate({ names: ["t"], audit, denyLong: ["pre"] }, ["-e", "--", "--pre=x", "f"])).toBe(false))
	it("rejects a denied short flag after a second --", () =>
		expect(evaluate({ names: ["t"], audit, denyShort: "o" }, ["-i", "--", "-j", "--", "-o", "out"])).toBe(false))
	it("rejects a denied long prefix after --", () =>
		expect(evaluate({ names: ["t"], audit, denyLong: ["pre"] }, ["--", "--pr", "f"])).toBe(false))
	it("allows an unrelated short-looking token after --", () =>
		expect(evaluate({ names: ["t"], audit, denyShort: "x" }, ["--", "-foo", "f"])).toBe(true))
	it("allows a plain operand after --", () =>
		expect(evaluate({ names: ["t"], audit, denyShort: "o" }, ["--", "plain", "f"])).toBe(true))
	it("keeps operand counting after --", () =>
		expect(evaluate({ names: ["t"], audit, denyShort: "o", maxOperands: 2 }, ["--", "a", "b"])).toBe(true))
	it("rejects a denied long option after an exact no-value long option", () =>
		expect(
			evaluate({ names: ["t"], audit, valueLong: ["output"], noValueLong: ["output"], denyLong: ["denied"] }, [
				"--output",
				"--denied",
			]),
		).toBe(false))
	it("accepts otherwise", () =>
		expect(evaluate({ names: ["t"], audit, denyShort: "o", maxOperands: 1, check: () => true }, ["-c", "f"])).toBe(
			true,
		))
})

describe("evaluateWords", () => {
	it("allows an unknown word for a plain spec", () => {
		const spec: ToolSpec = { names: ["plain"], audit: "plain" }
		const words: ArgWord[] = [{ text: "", unknown: true, quoted: true, globs: false, brace: false }]

		expect(evaluateWords(spec, words)).toBe(true)
	})

	it("rejects an unknown word for a spec with rules and no acceptUnknown", () => {
		const words: ArgWord[] = [{ text: "", unknown: true, quoted: true, globs: false, brace: false }]

		expect(evaluateWords(sortSpec, words)).toBe(false)
	})

	it("sanitizes non-empty unknown raw text without reordering ruled-spec arguments", () => {
		let raw: readonly string[] | undefined
		const spec: ToolSpec = {
			names: ["ruled"],
			audit: "test",
			acceptUnknown: () => true,
			check: (parsed) => {
				raw = parsed.raw
				return true
			},
		}
		const words: ArgWord[] = [
			{ text: "before", unknown: false, quoted: false, globs: false, brace: false },
			{ text: "--output=evil", unknown: true, quoted: true, globs: false, brace: false },
			{ text: "-n", unknown: false, quoted: false, globs: false, brace: false },
			{ text: "after", unknown: false, quoted: false, globs: false, brace: false },
		]

		expect(evaluateWords(spec, words)).toBe(true)
		expect(raw).toEqual(["before", "", "-n", "after"])
	})

	it("matches evaluate when every word is known", () => {
		const texts = ["--numeric-sort", "input"]
		const words = texts.map((text) => ({ text, unknown: false, quoted: false, globs: false, brace: false }))

		expect(evaluateWords(sortSpec, words)).toBe(evaluate(sortSpec, texts))
	})
})

describe("specHasRules", () => {
	it("is false for names and audit only", () => expect(specHasRules({ names: ["t"], audit: "x" })).toBe(false))
	it.each([
		{ denyShort: "o" },
		{ denyLong: ["x"] },
		{ maxOperands: 1 },
		{ check: () => true },
	])("is true for %o", (extra) => expect(specHasRules({ names: ["t"], audit: "x", ...extra })).toBe(true))
})
