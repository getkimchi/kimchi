import { describe, expect, it } from "vitest"
import { REVIEW_LENSES, resolveReviewPanel } from "../review-panel/lenses.js"
import { parseReviewTargetArgs } from "./parser.js"

const defaultPanel = { lenses: [], all: false }

describe("review target parser", () => {
	it("parses every stage 2 invocation with the default panel", () => {
		expect(parseReviewTargetArgs([])).toEqual({ kind: "bare", fetch: false, panel: defaultPanel })
		expect(parseReviewTargetArgs(["--fetch"])).toEqual({ kind: "bare", fetch: true, panel: defaultPanel })
		expect(parseReviewTargetArgs(["working-tree"])).toEqual({ kind: "working-tree", fetch: false, panel: defaultPanel })
		expect(parseReviewTargetArgs(["working-tree", "--fetch"])).toEqual({
			kind: "working-tree",
			fetch: true,
			panel: defaultPanel,
		})
		expect(parseReviewTargetArgs(["branch", "feature", "--base", "origin/main"])).toEqual({
			kind: "branch",
			branch: "feature",
			base: "origin/main",
			includeWorkingTree: false,
			fetch: false,
			panel: defaultPanel,
		})
		expect(
			parseReviewTargetArgs(["branch", "origin/feature", "--fetch", "--include-working-tree", "--base", "origin/main"]),
		).toEqual({
			kind: "branch",
			branch: "origin/feature",
			base: "origin/main",
			includeWorkingTree: true,
			fetch: true,
			panel: defaultPanel,
		})
	})

	it("accepts ordered repeatable context files around every target", () => {
		expect(parseReviewTargetArgs(["--context", "one.md", "working-tree", "--context=two.md"])).toMatchObject({
			kind: "working-tree",
			contextFiles: ["one.md", "two.md"],
		})
		expect(parseReviewTargetArgs(["branch", "feature", "--context", "one.md", "--base", "main"])).toMatchObject({
			kind: "branch",
			branch: "feature",
			base: "main",
			contextFiles: ["one.md"],
		})
		expect(parseReviewTargetArgs(["--context=one.md", "https://github.com/owner/repository/pull/42"])).toMatchObject({
			kind: "pull-request",
			contextFiles: ["one.md"],
		})
		expect(parseReviewTargetArgs(["--context", "one.md"])).toMatchObject({
			kind: "bare",
			contextFiles: ["one.md"],
		})
	})

	it("leaves the base for PR/MR or remote-default suggestion", () => {
		expect(parseReviewTargetArgs(["branch", "feature"])).toMatchObject({ kind: "branch", base: undefined })
	})

	it("accepts bare branches, PR/MR URLs, and an explicit divergence preference", () => {
		expect(parseReviewTargetArgs(["my-branch", "--prefer", "remote"])).toMatchObject({
			kind: "branch",
			branch: "my-branch",
			prefer: "remote",
		})
		expect(parseReviewTargetArgs(["https://github.com/owner/repository/pull/42"])).toMatchObject({
			kind: "pull-request",
			provider: "github",
			project: "owner/repository",
			number: 42,
		})
		expect(
			parseReviewTargetArgs(["https://gitlab.example.test/group/nested/repository/-/merge_requests/7"]),
		).toMatchObject({
			kind: "pull-request",
			provider: "gitlab",
			host: "gitlab.example.test",
			project: "group/nested/repository",
			number: 7,
		})
	})

	it("supports the explicit branch form with --prefer", () => {
		expect(parseReviewTargetArgs(["branch", "feature", "--prefer=local", "--base=main"])).toMatchObject({
			kind: "branch",
			branch: "feature",
			prefer: "local",
			base: "main",
		})
	})

	it("selects the default panel and caps slots at the lens count", () => {
		const resolved = resolveReviewPanel(parseReviewTargetArgs([]).panel)
		expect(resolved.lenses.map((lens) => lens.id)).toEqual(["spec", "standards", "operational", "adversarial"])
		expect(resolved.slotCount).toBe(2)
		expect(resolveReviewPanel({ lenses: ["spec"], concurrency: 8 }).slotCount).toBe(1)
	})

	it("activates repeatable --lens with deduplication", () => {
		const parsed = parseReviewTargetArgs([
			"working-tree",
			"--lens",
			"security",
			"--lens=spec,standards",
			"--lens",
			"security",
			"--concurrency=1",
		])
		expect(parsed.panel).toEqual({ lenses: ["security", "spec", "standards"], all: false, concurrency: 1 })
		const resolved = resolveReviewPanel(parsed.panel)
		expect(resolved.lenses.map((lens) => lens.id)).toEqual(["spec", "standards", "security"])
		expect(resolved.slotCount).toBe(1)
	})

	it("selects every registered lens with --all", () => {
		const resolved = resolveReviewPanel(parseReviewTargetArgs(["working-tree", "--all", "--concurrency", "3"]).panel)
		expect(resolved.lenses.map((lens) => lens.id)).toEqual(REVIEW_LENSES.map((lens) => lens.id))
		expect(resolved.lenses.map((lens) => lens.id)).toContain("security")
		expect(resolved.slotCount).toBe(3)
	})

	it.each([
		{ argument: "–lens", suggestion: "--lens" },
		{ argument: "—lens", suggestion: "--lens" },
		{ argument: "—-lens", suggestion: "--lens" },
	])("suggests ASCII dashes for $argument", ({ argument, suggestion }) => {
		expect(() => parseReviewTargetArgs(["working-tree", argument])).toThrow(
			`Unknown argument "${argument}". Did you mean "${suggestion}"? (A typographic dash replaced "--".)`,
		)
	})

	it("suggests ASCII dashes for a typographic option in the first token", () => {
		expect(() => parseReviewTargetArgs(["—lens", "security"])).toThrow(
			'Unknown argument "—lens". Did you mean "--lens"? (A typographic dash replaced "--".)',
		)
	})

	it("does not suggest a replacement for an unknown typographic-dash option", () => {
		expect(() => parseReviewTargetArgs(["working-tree", "—-mystery"])).toThrow(
			'Unexpected argument "—-mystery" after working-tree.',
		)
		expect(() => parseReviewTargetArgs(["working-tree", "—-mystery"])).not.toThrow("Did you mean")
	})

	it.each(["all", "ALL", "All"])("suggests --all for the lens value %s", (value) => {
		expect(() => resolveReviewPanel(parseReviewTargetArgs(["working-tree", "--lens", value]).panel)).toThrow(
			`Unknown review lens "${value}". Available lenses: spec, standards, operational, adversarial, security. Use --all to run every built-in lens.`,
		)
	})

	it("mentions --all after other unknown lens values", () => {
		expect(() => resolveReviewPanel(parseReviewTargetArgs(["working-tree", "--lens", "unknown"]).panel)).toThrow(
			'Unknown review lens "unknown". Available lenses: spec, standards, operational, adversarial, security. Use --all to run every built-in lens.',
		)
	})

	it("treats --custom-lenses as an unknown flag without a compatibility alias", () => {
		expect(() => parseReviewTargetArgs(["working-tree", "--custom-lenses", "custom.json"])).toThrow(
			'Unknown review target option "--custom-lenses".',
		)
		expect(() => parseReviewTargetArgs(["working-tree", "--custom-lenses=custom.json"])).toThrow(
			'Unknown review target option "--custom-lenses=custom.json".',
		)
	})

	it.each([
		[["working-tree", "--unknown"], "Unknown review target option"],
		[["working-tree", "--base", "main"], "can only be used with a branch target"],
		[["working-tree", "--include-working-tree"], "can only be used with a branch target"],
		[["branch"], "branch requires a ref"],
		[["branch", "--base", "main"], "branch requires a ref"],
		[["branch", "feature", "--base"], "requires a ref value"],
		[["branch", "feature", "--base", "--fetch"], "requires a ref value"],
		[["branch", "feature", "--base", "main", "--base", "other"], "more than once"],
		[["branch", "feature", "extra"], "Unexpected positional argument"],
		[["https://github.com/owner/repository/issues/42"], "Invalid PR/MR URL"],
		[["https://gitlab.example.test/group/project/merge_requests/4"], "Invalid PR/MR URL"],
		[["feature", "--prefer", "elsewhere"], "--prefer must be local or remote"],
		[["--base", "main"], "requires an explicit working-tree or branch target"],
		[["working-tree", "--lens", "spec", "--all"], "cannot be combined"],
		[["working-tree", "--concurrency", "0"], "positive integer"],
		[["working-tree", "--concurrency", "1.5"], "positive integer"],
		[["working-tree", "--concurrency", "many"], "positive integer"],
		[["working-tree", "--lens"], "requires a value"],
		[["working-tree", "--custom-lenses"], "Unknown review target option"],
		[["working-tree", "--custom-lenses="], "Unknown review target option"],
		[["working-tree", "--context"], "requires a file path"],
		[["working-tree", "--context="], "requires a file path"],
		[["working-tree", "--context", "--fetch"], "requires a file path"],
		[["working-tree", ...Array.from({ length: 21 }, (_, index) => `--context=${index}.md`)], "at most 20 files"],
	])("reports invalid invocation %#", (args, message) => {
		expect(() => parseReviewTargetArgs(args)).toThrow(message)
	})
})
