import { describe, expect, it } from "vitest"
import type { Node } from "web-tree-sitter"
import type { ParsedBash, Redirect, Stage, Word } from "./bash-model.js"
import { normalizeReadWriteRedirects, parseBash, withBashTree } from "./bash-parser.js"
import { BASH_SHAPE_FIXTURES } from "./bash-shape-fixtures.js"

const WORD_TYPES = new Set([
	"word",
	"string",
	"raw_string",
	"translated_string",
	"ansi_c_string",
	"simple_expansion",
	"expansion",
	"command_substitution",
	"process_substitution",
	"arithmetic_expansion",
	"concatenation",
	"brace_expression",
	"number",
])

const OWNER_TYPES = new Set([
	"command",
	"command_name",
	"file_redirect",
	"heredoc_redirect",
	"herestring_redirect",
	"variable_assignment",
])

// A test command holds only words that a test node owns.
const OWNS_NO_WORD = new Set(["[[ -f x && -d y ]]"])

function collectModelStarts(model: ParsedBash): Set<number> {
	const starts = new Set<number>()
	const addWord = (word: Word | null) => {
		if (!word) return
		if (word.start !== undefined) starts.add(word.start)
		for (const nested of word.nested) walk(nested)
	}
	const addRedirect = (redirect: Redirect) => {
		if (redirect.start !== undefined) starts.add(redirect.start)
		addWord(redirect.target)
	}
	const addStage = (stage: Stage) => {
		for (const redirect of stage.redirects) addRedirect(redirect)
		if (stage.kind === "complex") return walk(stage.inner)
		for (const word of stage.words) addWord(word)
		for (const env of stage.env) addWord(env.value)
	}
	const walk = (parsed: ParsedBash) => {
		for (const statement of parsed.statements) for (const stage of statement.stages) addStage(stage)
		for (const assignment of parsed.assignments) addWord(assignment.value)
	}
	walk(model)
	return starts
}

function ownedWordStarts(command: string): number[] {
	const normalized = normalizeReadWriteRedirects(command)
	return (
		withBashTree(normalized, (root) => {
			const starts: number[] = []
			const visit = (node: Node) => {
				if (WORD_TYPES.has(node.type) && node.parent && OWNER_TYPES.has(node.parent.type)) {
					// The converter merges `$"..."` into one word that starts at the `$`.
					const previous = node.previousSibling
					starts.push(previous && !previous.isNamed && previous.type === "$" ? previous.startIndex : node.startIndex)
				}
				for (const child of node.children) visit(child)
			}
			visit(root)
			return starts
		}) ?? []
	)
}

describe("bash model holds every word the tree owns", () => {
	it("has a fixture for each shape family", () => {
		expect(BASH_SHAPE_FIXTURES.length).toBeGreaterThanOrEqual(120)
		expect(BASH_SHAPE_FIXTURES.some((fixture) => fixture.parses)).toBe(true)
		expect(BASH_SHAPE_FIXTURES.some((fixture) => !fixture.parses)).toBe(true)
	})

	it("has no duplicate commands", () => {
		const commands = BASH_SHAPE_FIXTURES.map((fixture) => fixture.command)
		expect(new Set(commands).size).toBe(commands.length)
	})

	it.each(BASH_SHAPE_FIXTURES)("$command", ({ command, parses }) => {
		const model = parseBash(command)
		expect(model !== null).toBe(parses)
		if (!model) return
		const modelStarts = collectModelStarts(model)
		// Words owned by for, case, test and function nodes are not covered here.
		const owned = ownedWordStarts(command)
		// An empty list would pass for any model, so only the listed rows may own no word.
		expect(owned.length === 0).toBe(OWNS_NO_WORD.has(command))
		for (const start of owned) expect(modelStarts).toContain(start)
	})
})
