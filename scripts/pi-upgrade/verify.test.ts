import { describe, expect, it } from "vitest"
import { compareVerify, parseFailingTests, type SuiteResult } from "./verify.ts"

const r = (suite: SuiteResult["suite"], pass: boolean, failingTests: string[] = []): SuiteResult => ({
	suite,
	pass,
	exitCode: pass ? 0 : 1,
	durationMs: 1,
	log: "",
	tail: "",
	failingTests,
})

describe("compareVerify", () => {
	it("blames only failures that are new on the candidate", () => {
		const cmp = compareVerify(
			{
				label: "candidate",
				results: [r("unit", false, ["a > x", "b > y"]), r("smoke", false, ["s"]), r("lint", true)],
			},
			{ label: "baseline", results: [r("unit", false, ["a > x"]), r("smoke", false, ["s"]), r("lint", false)] },
		)
		expect(cmp.map((c) => `${c.suite}:${c.verdict}`)).toEqual(["unit:new-failure", "smoke:pre-existing", "lint:fixed"])
		expect(cmp[0].newFailures).toEqual(["b > y"])
	})

	it("treats every failure as new without a baseline", () => {
		expect(compareVerify({ label: "c", results: [r("unit", false, ["a"])] }, null)[0].verdict).toBe("new-failure")
	})
})

describe("parseFailingTests", () => {
	it("reads vitest FAIL lines and tui-test crosses, stripping colour", () => {
		const log = [
			" FAIL  src/a.test.ts > suite > case",
			"  ✘ tests/e2e/tui/x.test.ts:3:1 › opens panel 1200ms",
			" \u001b[31m×\u001b[39m src/b.test.ts > other",
		].join("\n")
		expect(parseFailingTests(log)).toEqual([
			"src/a.test.ts > suite > case",
			"tests/e2e/tui/x.test.ts:3:1 › opens panel",
		])
	})
})
