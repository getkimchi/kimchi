import { existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { packagedBinaryName } from "../../update/packaged-binary.js"
import type { ParsedBash, Redirect, Stage } from "./bash-model.js"
import { MAX_COMMAND_LENGTH, MAX_TREE_DEPTH, parseBash, withBashTree } from "./bash-parser.js"
import { bashSegmentForms } from "./taxonomy.js"

// About 130 ms locally, but up to 350 ms on shared CI runners with parallel
// workers. The budget catches super-linear blowup, which takes seconds.
const LARGE_INPUT_BUDGET_MS = 1000

const PACKAGED_EXEC_PATH = join("/opt/kimchi/bin", packagedBinaryName())

async function importFreshParser() {
	vi.resetModules()
	return import("./bash-parser.js")
}

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	vi.doUnmock("node:fs")
	vi.doUnmock("../../update/packaged-binary.js")
	vi.doUnmock("node:module")
})

describe("bash parser", () => {
	it("does not import update/paths.js, which binds node:fs", () => {
		// The global test setup loads this module before any per-file vi.mock applies.
		const source = readFileSync(new URL("./bash-parser.ts", import.meta.url), "utf8")

		expect(source).not.toMatch(/from "[^"]*update\/paths\.js"/)
		expect(source).toMatch(/from "\.\.\/\.\.\/update\/packaged-binary\.js"/)
	})

	it("withBashTree before init returns null", async () => {
		const { isBashParserReady, withBashTree } = await importFreshParser()
		const use = vi.fn(() => true)

		expect(isBashParserReady()).toBe(false)
		expect(withBashTree("ls", use)).toBeNull()
		expect(use).not.toHaveBeenCalled()
	})

	it("a command is not read-only before init", async () => {
		// Not importFreshParser: taxonomy and parser must share one fresh module registry.
		vi.resetModules()
		const { isReadOnlyBashCommand } = await import("./taxonomy.js")
		const { isBashParserReady } = await import("./bash-parser.js")

		expect(isBashParserReady()).toBe(false)
		expect(isReadOnlyBashCommand("ls")).toBe(false)
	})

	it("initBashParser twice loads the grammar once", async () => {
		vi.resetModules()
		const { Language } = await import("web-tree-sitter")
		const { initBashParser, isBashParserReady } = await import("./bash-parser.js")
		const load = vi.spyOn(Language, "load")

		await Promise.all([initBashParser(), initBashParser()])
		await initBashParser()

		expect(load).toHaveBeenCalledTimes(1)
		expect(isBashParserReady()).toBe(true)
	})

	it("init failure names the file", async () => {
		const missing = join(tmpdir(), "kimchi-definitely-missing-tree-sitter-bash.wasm")
		vi.stubEnv("KIMCHI_TREE_SITTER_BASH_WASM_PATH", missing)
		// The override only applies to the packaged binary.
		vi.resetModules()
		vi.doMock("../../update/packaged-binary.js", () => ({ isPackagedBinaryExecPath: () => true }))
		const { BashParserInitError, initBashParser } = await importFreshParser()

		const result = await initBashParser().then(
			() => ({ error: null }),
			(error: unknown) => ({ error }),
		)

		expect(result.error).toBeInstanceOf(BashParserInitError)
		expect(result.error).toMatchObject({
			file: missing,
			message: expect.stringMatching(/^Kimchi could not load the bash parser \(/),
		})
	})

	it("withBashTree returns null for broken input", async () => {
		const { initBashParser, withBashTree } = await importFreshParser()
		await initBashParser()

		for (const command of ["ls ((", 'echo "x', "echo $(ls", "echo `ls"]) {
			expect(withBashTree(command, () => true)).toBeNull()
		}
	})

	it("withBashTree returns null above 64 KiB", async () => {
		const { initBashParser, MAX_COMMAND_LENGTH, withBashTree } = await importFreshParser()
		await initBashParser()

		expect(withBashTree("a".repeat(MAX_COMMAND_LENGTH + 1), () => true)).toBeNull()
		expect(withBashTree("a".repeat(MAX_COMMAND_LENGTH), () => true)).not.toBeNull()
	})

	it("tree is freed", async () => {
		vi.resetModules()
		const { Tree } = await import("web-tree-sitter")
		const { initBashParser, withBashTree } = await import("./bash-parser.js")
		await initBashParser()
		const deleteTree = vi.spyOn(Tree.prototype, "delete")
		const failure = new Error("use failed")

		expect(withBashTree("ls", (root) => root.type)).toBe("program")
		expect(deleteTree).toHaveBeenCalledTimes(1)
		expect(() =>
			withBashTree("ls", () => {
				throw failure
			}),
		).toThrow(failure)
		expect(deleteTree).toHaveBeenCalledTimes(2)
	})

	it("resolveBashParserWasm prefers env paths", async () => {
		vi.stubEnv("KIMCHI_TREE_SITTER_WASM_PATH", "/embedded/web-tree-sitter.wasm")
		vi.stubEnv("KIMCHI_TREE_SITTER_BASH_WASM_PATH", "/embedded/tree-sitter-bash.wasm")
		const { resolveBashParserWasm } = await importFreshParser()

		expect(resolveBashParserWasm(PACKAGED_EXEC_PATH)).toEqual({
			runtime: "/embedded/web-tree-sitter.wasm",
			grammar: "/embedded/tree-sitter-bash.wasm",
		})
	})

	it("resolveBashParserWasm ignores inherited env paths outside the packaged binary", async () => {
		vi.stubEnv("KIMCHI_TREE_SITTER_WASM_PATH", "/$bunfs/root/x.wasm")
		vi.stubEnv("KIMCHI_TREE_SITTER_BASH_WASM_PATH", "/$bunfs/root/x.wasm")
		const { resolveBashParserWasm } = await importFreshParser()

		const paths = resolveBashParserWasm("/usr/local/bin/node")
		expect(paths.runtime).not.toContain("$bunfs")
		expect(paths.grammar).not.toContain("$bunfs")
		expect(existsSync(paths.runtime)).toBe(true)
		expect(existsSync(paths.grammar)).toBe(true)
	})

	it("resolveBashParserWasm honors env paths for the packaged binary", async () => {
		vi.stubEnv("KIMCHI_TREE_SITTER_WASM_PATH", "/$bunfs/root/x.wasm")
		vi.stubEnv("KIMCHI_TREE_SITTER_BASH_WASM_PATH", "/$bunfs/root/x.wasm")
		const { resolveBashParserWasm } = await importFreshParser()

		expect(resolveBashParserWasm(PACKAGED_EXEC_PATH)).toEqual({
			runtime: "/$bunfs/root/x.wasm",
			grammar: "/$bunfs/root/x.wasm",
		})
	})

	it("resolveBashParserWasm resolves real source-package files in ESM", async () => {
		vi.stubEnv("KIMCHI_TREE_SITTER_WASM_PATH", undefined)
		vi.stubEnv("KIMCHI_TREE_SITTER_BASH_WASM_PATH", undefined)
		const { resolveBashParserWasm } = await importFreshParser()

		const paths = resolveBashParserWasm(process.execPath)
		expect(existsSync(paths.runtime)).toBe(true)
		expect(existsSync(paths.grammar)).toBe(true)
	})

	it("init wraps fallback runtime resolution failures", async () => {
		vi.resetModules()
		const { Language, Parser } = await import("web-tree-sitter")
		const parserInit = vi.spyOn(Parser, "init")
		const languageLoad = vi.spyOn(Language, "load")
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>()
			return { ...actual, existsSync: () => false }
		})
		vi.doMock("node:module", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:module")>()
			return {
				...actual,
				createRequire: () => ({
					resolve: (request: string) => {
						throw new Error(`Cannot resolve ${request}`)
					},
				}),
			}
		})
		const { BashParserInitError, initBashParser } = await import("./bash-parser.js")

		const result = await initBashParser().then(
			() => ({ error: null }),
			(error: unknown) => ({ error }),
		)

		expect(result.error).toBeInstanceOf(BashParserInitError)
		expect(result.error).toMatchObject({ file: "web-tree-sitter/web-tree-sitter.wasm" })
		expect(parserInit).not.toHaveBeenCalled()
		expect(languageLoad).not.toHaveBeenCalled()
	})
})

function requireParsed(command: string): ParsedBash {
	const parsed = parseBash(command)
	if (!parsed) throw new Error(`expected a model for ${JSON.stringify(command)}`)
	return parsed
}

function requireCommand(command: string): Extract<Stage, { kind: "command" }> {
	const stage = requireParsed(command).statements[0]?.stages[0]
	if (stage?.kind !== "command") throw new Error(`expected a command stage for ${command}`)
	return stage
}

function expectRedirect(command: string, expected: Partial<Redirect> & { op: string }): void {
	const redirects = requireCommand(command).redirects
	expect(redirects).toHaveLength(1)
	expect(redirects[0]).toMatchObject(expected)
}

describe("parseBash model", () => {
	it("returns null before init", async () => {
		const fresh = await importFreshParser()
		expect(fresh.parseBash("ls")).toBeNull()
	})

	it("does not keep a null from before init once the parser is ready", async () => {
		const fresh = await importFreshParser()
		expect(fresh.parseBash("ls -la")).toBeNull()

		await fresh.initBashParser()

		expect(fresh.parseBash("ls -la")).not.toBeNull()
	})

	it.each(["", "   ", "# c"])("returns an empty model for %j", (command) => {
		expect(parseBash(command)).toEqual({ statements: [], assignments: [] })
	})

	it.each(["ls ((", 'echo "x', "echo $(ls", "echo `ls"])("returns null for broken input %j", (command) => {
		expect(parseBash(command)).toBeNull()
	})

	it("enforces the command length limit", () => {
		expect(parseBash("a".repeat(MAX_COMMAND_LENGTH + 1))).toBeNull()
		expect(parseBash("a".repeat(MAX_COMMAND_LENGTH))).not.toBeNull()
	})

	it.each([
		["echo a; echo b", ["echo a", "echo b"], [";", ""]],
		["echo a && echo b", ["echo a", "echo b"], ["&&", ""]],
		["echo a || echo b", ["echo a", "echo b"], ["||", ""]],
		["echo a & echo b", ["echo a", "echo b"], ["&", ""]],
		["echo a\necho b", ["echo a", "echo b"], ["\n", ""]],
	])("splits %j with exact sources and next operators", (command, sources, next) => {
		const statements = requireParsed(command).statements
		expect(statements.map((statement) => statement.source)).toEqual(sources)
		expect(statements.map((statement) => statement.next)).toEqual(next)
	})

	it("flattens nested && and || lists in source order", () => {
		const statements = requireParsed("echo a; echo b && echo c || echo d & echo e\necho f").statements
		expect(statements.map((statement) => statement.source)).toEqual([
			"echo a",
			"echo b",
			"echo c",
			"echo d",
			"echo e",
			"echo f",
		])
		expect(statements.map((statement) => statement.next)).toEqual([";", "&&", "||", "&", "\n", ""])
	})

	it("keeps comments out of statement sources", () => {
		expect(requireParsed("ls # note\nrm x").statements.map((statement) => statement.source)).toEqual(["ls", "rm x"])
		expect(requireParsed("ls # note").statements.map((statement) => statement.source)).toEqual(["ls"])
		expect(requireParsed("#c\nls").statements.map((statement) => statement.source)).toEqual(["ls"])
	})

	it("preserves non-ASCII statement source exactly", () => {
		expect(requireParsed('echo "héllo 🎉" && ls').statements.map((statement) => statement.source)).toEqual([
			'echo "héllo 🎉"',
			"ls",
		])
	})

	it("models every pipeline stage", () => {
		const statement = requireParsed("a | b |& c").statements[0]
		expect(statement?.stages.map((stage) => stage.kind === "command" && stage.words[0]?.text)).toEqual(["a", "b", "c"])
	})

	it.each([
		["echo hi >f | cat", 0, ">"],
		["echo hi | cat <f", 1, "<"],
	])("models a redirect on pipeline stage %s", (command, stageIndex, op) => {
		const stages = requireParsed(command).statements[0]?.stages
		expect(stages).toHaveLength(2)
		const stage = stages?.[stageIndex]
		expect(stage).toMatchObject({
			kind: "command",
			redirects: [{ op, target: expect.objectContaining({ text: "f" }) }],
		})
	})

	it("models an assignment-only statement", () => {
		const parsed = requireParsed("x=$(pwd)")
		expect(parsed.statements).toEqual([])
		expect(parsed.assignments).toHaveLength(1)
		expect(parsed.assignments[0]).toMatchObject({ name: "x", value: { unknown: true } })
		expect(parsed.assignments[0]?.value.nested[0]?.statements[0]?.source).toBe("pwd")
	})

	it("models leading command assignments as env", () => {
		const stage = requireCommand("FOO=1 ls")
		expect(stage.env).toHaveLength(1)
		expect(stage.env[0]).toMatchObject({ name: "FOO", value: { text: "1", unknown: false } })
		expect(stage.words.map((word) => word.text)).toEqual(["ls"])
	})

	it("keeps a standalone assignment out of the statement list", () => {
		const parsed = requireParsed("FOO=bar;")
		expect(parsed.statements).toEqual([])
		expect(parsed.assignments.map((assignment) => assignment.name)).toEqual(["FOO"])
	})

	it.each([
		["if true; then sudo id; fi", "if_statement", ["true", "sudo id"]],
		['for f in *; do echo "$f"; done', "for_statement", ['echo "$f"']],
		["while true; do echo x; done", "while_statement", ["true", "echo x"]],
		["until false; do echo x; done", "while_statement", ["false", "echo x"]],
		["case x in a) echo a;; *) echo b;; esac", "case_statement", ["echo a", "echo b"]],
		["foo() { echo hi; }", "function_definition", ["echo hi"]],
		["(echo x)", "subshell", ["echo x"]],
		["{ echo x; }", "compound_statement", ["echo x"]],
		["[[ -f x ]]", "test_command", []],
		["(( x + 1 ))", "compound_statement", []],
	])("models complex stage %s with ordered inner commands", (command, node, inner) => {
		const stage = requireParsed(command).statements[0]?.stages[0]
		expect(stage).toMatchObject({ kind: "complex", node })
		if (stage?.kind !== "complex") throw new Error("expected complex stage")
		expect(stage.inner.statements.map((statement) => statement.source)).toEqual(inner)
		expect(stage.inner.statements.every((statement) => statement.stages.length === 1)).toBe(true)
	})

	it.each([
		"if true; then echo x >$((1+2)); fi",
		"if true; then echo x > >(cat); fi",
		'for x in $((1+2)); do echo "$x"; done',
		'for x in >(cat); do echo "$x"; done',
	])("fails closed for unsupported expansion inside compound %s", (command) => {
		expect(parseBash(command)).toBeNull()
	})

	it("preserves standalone assignments in a complex inner model", () => {
		const stage = requireParsed("(x=$(date))").statements[0]?.stages[0]
		if (stage?.kind !== "complex") throw new Error("expected complex stage")
		expect(stage.inner.assignments.map((assignment) => assignment.name)).toEqual(["x"])
		expect(stage.inner.assignments[0]?.value.nested[0]?.statements[0]?.source).toBe("date")
	})

	it("preserves an inner redirected statement and its metadata", () => {
		const stage = requireParsed("if true; then sudo id >f; fi").statements[0]?.stages[0]
		if (stage?.kind !== "complex") throw new Error("expected complex stage")
		const redirected = stage.inner.statements[1]
		expect(redirected?.source).toBe("sudo id >f")
		expect(redirected?.stages).toHaveLength(1)
		expect(redirected?.stages[0]).toMatchObject({
			kind: "command",
			redirects: [{ op: ">", target: expect.objectContaining({ text: "f" }) }],
		})
	})

	it("preserves a pipeline wrapper redirect on the last inner command", () => {
		const stage = requireParsed("if true; then echo hi | cat <f; fi").statements[0]?.stages[0]
		if (stage?.kind !== "complex") throw new Error("expected complex stage")
		expect(stage.inner.statements.map((statement) => statement.source)).toEqual(["true", "echo hi", "cat <f"])
		const last = stage.inner.statements.at(-1)
		expect(last?.stages).toHaveLength(1)
		expect(last?.stages[0]).toMatchObject({
			kind: "command",
			redirects: [{ op: "<", target: expect.objectContaining({ text: "f" }) }],
		})
	})

	it("does not duplicate redirected stages of a wrapped compound pipeline", () => {
		const stage = requireParsed("if true; then echo hi >a | cat <f; fi").statements[0]?.stages[0]
		if (stage?.kind !== "complex") throw new Error("expected complex stage")
		expect(stage.inner.statements.map((statement) => statement.source)).toEqual(["true", "echo hi >a", "cat <f"])
		const firstPipelineStage = stage.inner.statements[1]?.stages[0]
		const lastPipelineStage = stage.inner.statements[2]?.stages[0]
		expect(firstPipelineStage).toMatchObject({
			kind: "command",
			redirects: [{ op: ">", target: expect.objectContaining({ text: "a" }) }],
		})
		expect(lastPipelineStage).toMatchObject({
			kind: "command",
			redirects: [{ op: "<", target: expect.objectContaining({ text: "f" }) }],
		})
	})

	it.each([
		["cat f >out", ">", "out"],
		["cat f >>out", ">>", "out"],
		["cat f <in", "<", "in"],
		["cat f &>out", "&>", "out"],
		["cat f &>>out", "&>>", "out"],
		["cat f >|out", ">|", "out"],
		["cat f <>io", "<>", "io"],
	])("models %s redirect", (command, op, target) => {
		expectRedirect(command, { op, target: expect.objectContaining({ text: target }) })
	})

	it.each([
		["cat f <&3", "<&", "3"],
		["cat f 2>&1", ">&", "1"],
	])("models %s fd duplication", (command, op, fdTarget) => {
		expectRedirect(command, { op, fdTarget, target: expect.objectContaining({ text: fdTarget }) })
	})

	it.each([
		["cat <<EOF\nx\nEOF", "<<"],
		["cat <<-EOF\nx\nEOF", "<<-"],
	])("models heredoc %s", (command, op) => {
		expectRedirect(command, { op, target: expect.objectContaining({ text: "x\n" }) })
	})

	it.each([
		["cat <<EOF\n<>\nEOF", "<>\n"],
		["cat <<EOF\n\"double\" 'single' <>\nEOF", "\"double\" 'single' <>\n"],
	])("preserves exact heredoc content in %s", (command, text) => {
		expectRedirect(command, { op: "<<", target: expect.objectContaining({ text }) })
	})

	it("models a here-string and the following newline", () => {
		const parsed = requireParsed("cat <<<x\nls")
		expect(parsed.statements.map((statement) => statement.source)).toEqual(["cat <<<x", "ls"])
		expect(parsed.statements.map((statement) => statement.next)).toEqual(["\n", ""])
		expectRedirect("cat <<<x", { op: "<<<", target: expect.objectContaining({ text: "x" }) })
	})

	it.each([
		["a quote in a comment", "ls # don't\nls 2>&-"],
		["a quote in a heredoc body", "cat <<EOF\nit's\nEOF\nls 2>&-"],
		["a quote in a tab-stripped heredoc body", "cat <<-EOF\n\tit's\n\tEOF\nls 2>&-"],
		["a quote in a quoted heredoc body", "cat <<'E'\n\"\nE\nls 2>&-"],
		["quotes in two heredocs", "cat <<A\n'\nA\ncat <<B\n\"\nB\nls 2>&-"],
		["an escaped quote in ANSI-C quoting", "echo $'\\'' x; ls 2>&-"],
		["a quote after a here-string", "cat <<<x\nls # it's\nls 2>&-"],
	])("rewrites a later fd-close after %s", (_name, command) => {
		const parsed = requireParsed(command)
		const last = parsed.statements.at(-1)?.stages[0]
		expect(last).toMatchObject({ kind: "command", redirects: [{ op: ">&", target: { text: "-" } }] })
	})

	it("rewrites a later read-write redirect after a quote in a comment", () => {
		const last = requireParsed("ls # don't\ncat f <>io").statements.at(-1)?.stages[0]
		expect(last).toMatchObject({ kind: "command", redirects: [{ op: "<>", target: { text: "io" } }] })
	})

	it("gives the close-fd target the offset of its dash", () => {
		expectRedirect("rm >&- -rf /etc", { op: ">&", target: expect.objectContaining({ text: "-", start: 5 }) })
		expectRedirect("ls 2<&-", { op: "<&", target: expect.objectContaining({ text: "-", start: 6 }) })
	})

	it("does not treat # inside a word as a comment", () => {
		expectRedirect("echo a#'b' 2>&-", { op: ">&", target: expect.objectContaining({ text: "-" }) })
	})

	it("refuses a named node outside the allowlist", () => {
		expect(parseBash("select x in a; do :; done")).toBeNull()
	})

	it("refuses arithmetic, output process substitution and the backtick grammar gap", () => {
		expect(parseBash("echo $((1+2))")).toBeNull()
		expect(parseBash("echo >(cat)")).toBeNull()
		expect(parseBash("echo `echo \\`date\\``")).toBeNull()
	})

	it("fails closed on CRLF but keeps every command for deny and hard block", () => {
		expect(() => parseBash("cat f\r\nrm x")).not.toThrow()
		expect(parseBash("cat f\r\nrm x")).toBeNull()
		expect(bashSegmentForms("cat f\r\nrm x")).toContain("rm x")
	})

	it("does not throw for NUL", () => {
		expect(() => parseBash("ls\u0000")).not.toThrow()
		expect(parseBash("ls\u0000")).toBeNull()
	})

	it("uses one tree for nested model conversion", async () => {
		const { Parser } = await import("web-tree-sitter")
		const parse = vi.spyOn(Parser.prototype, "parse")
		expect(parseBash('if true; then echo "$(a)$(b)"; fi')).not.toBeNull()
		expect(parse).toHaveBeenCalledTimes(1)
	})

	it("frees the tree when model conversion fails closed", async () => {
		const { Tree } = await import("web-tree-sitter")
		const deleteTree = vi.spyOn(Tree.prototype, "delete")
		// Commands unique to this test, so the parse cache cannot skip a tree.
		expect(parseBash("ls tree-free-check")).not.toBeNull()
		expect(parseBash("select tree_free in a; do :; done")).toBeNull()
		expect(deleteTree).toHaveBeenCalledTimes(2)
	})

	it("refuses excessive conversion depth without overflowing and frees its tree", async () => {
		const { Tree } = await import("web-tree-sitter")
		const deleteTree = vi.spyOn(Tree.prototype, "delete")
		deleteTree.mockClear()
		const command = `echo ${"$(".repeat(500)}pwd${")".repeat(500)}`
		let parsed: ReturnType<typeof parseBash> | undefined

		expect(() => {
			parsed = parseBash(command)
		}).not.toThrow()
		expect(parsed).toBeNull()
		expect(deleteTree).toHaveBeenCalledTimes(1)
	})

	// Each level must fit the 64 KiB limit, so these stay valid bash near it.
	const deepExpansion = (levels: number): string => `echo ${"${X:-".repeat(levels)}y${"}".repeat(levels)}`
	const deepQuotedExpansion = (levels: number): string => `echo ${'"${X:-'.repeat(levels)}y${'}"'.repeat(levels)}`

	it.each([
		["parameter expansions", deepExpansion(Math.floor((MAX_COMMAND_LENGTH - 10) / 6))],
		["quoted parameter expansions", deepQuotedExpansion(Math.floor((MAX_COMMAND_LENGTH - 10) / 8))],
	])("refuses deeply nested %s near the length limit without overflowing", (_name, command) => {
		expect(command.length).toBeLessThanOrEqual(MAX_COMMAND_LENGTH)
		expect(() => parseBash(command)).not.toThrow()
		expect(parseBash(command)).toBeNull()
	})

	it("refuses a tree deeper than the limit before the callback runs", () => {
		const use = vi.fn(() => true)
		expect(withBashTree(deepExpansion(MAX_TREE_DEPTH), use)).toBeNull()
		expect(use).not.toHaveBeenCalled()
	})

	it("still parses moderately nested parameter expansions", () => {
		expect(parseBash(deepExpansion(20))?.statements[0].stages[0]).toMatchObject({ kind: "command" })
	})

	it.each([
		["unmatched brackets", "[".repeat(MAX_COMMAND_LENGTH - "echo ".length)],
		["unmatched braces", "{".repeat(MAX_COMMAND_LENGTH - "echo ".length)],
		["repeated commas", "{a,".repeat(Math.floor((MAX_COMMAND_LENGTH - "echo ".length) / 3))],
	])("parses near-limit %s within the large-input budget", (_name, word) => {
		const command = `echo ${word}`
		const start = performance.now()
		const parsed = parseBash(command)
		const elapsed = performance.now() - start
		console.log(`parseBash ${_name}: ${command.length} UTF-16 code units, ${elapsed.toFixed(1)} ms`)
		expect(parsed).not.toBeNull()
		expect(elapsed).toBeLessThan(LARGE_INPUT_BUDGET_MS)
	})

	it("parses a near-64-KiB command within the large-input budget", () => {
		const unit = "echo a && "
		const command = `${unit.repeat(Math.floor((MAX_COMMAND_LENGTH - "echo a".length) / unit.length))}echo a`
		const start = performance.now()
		const parsed = parseBash(command)
		const elapsed = performance.now() - start
		console.log(
			`parseBash large input: ${command.length} UTF-16 code units, ${parsed?.statements.length} statements, ${elapsed.toFixed(1)} ms`,
		)
		expect(parsed?.statements.length).toBeGreaterThan(6000)
		expect(elapsed).toBeLessThan(LARGE_INPUT_BUDGET_MS)
	})

	it("parses many lone dashes within the large-input budget", () => {
		const command = `echo${" -".repeat(30000)}`
		const start = performance.now()
		const parsed = parseBash(command)
		const elapsed = performance.now() - start
		console.log(`parseBash lone dashes: ${command.length} UTF-16 code units, ${elapsed.toFixed(1)} ms`)
		expect(parsed).not.toBeNull()
		expect(elapsed).toBeLessThan(LARGE_INPUT_BUDGET_MS)
	})
})

// The grammar ends a word at a backslash escape right after a quote. Bash
// keeps one word, so these parses must fail closed.
describe("parseBash split words", () => {
	it.each([
		String.raw`'r'\m -rf /`,
		String.raw`"r"\m -rf /`,
		String.raw`echo 'a'\b`,
		String.raw`echo $'a'\b`,
		String.raw`echo $"a"\b`,
		String.raw`echo $X\y`,
		String.raw`echo $(ls)\x`,
		String.raw`echo {a,b}\c`,
		String.raw`echo a'b'\c'd'`,
		String.raw`x='a'\b ls`,
		String.raw`x='a'\b`,
		String.raw`ls > '/dev/null'\x`,
		String.raw`cat <<< 'a'\b`,
		String.raw`ls && 'r'\m -rf /`,
		String.raw`echo "$('r'\m -rf /)"`,
	])("refuses %s", (command) => {
		expect(parseBash(command)).toBeNull()
	})

	it.each([
		[String.raw`echo 'it'\''s'`, ["echo", "it's"]],
		[String.raw`git commit -m 'it'\''s done'`, ["git", "commit", "-m", "it's done"]],
		[String.raw`echo a'b'c`, ["echo", "abc"]],
		[String.raw`echo "$a$b" \${x}y`, ["echo", "$a$b", "${x}y"]],
		[String.raw`echo 'a'\\`, ["echo", "a\\"]],
		["x='a' ls", ["ls"]],
		["echo a>b", ["echo", "a"]],
		["cat <<<'x' y", ["cat", "y"]],
	])("still parses %s as one word per bash word", (command, words) => {
		const stage = parseBash(command)?.statements[0].stages[0]
		expect(stage?.kind === "command" ? stage.words.map((word) => word.text) : null).toEqual(words)
	})

	// Word parts touch by design inside these nodes, so they must not count as a split.
	it.each([
		'echo ${X:-a"b"c}',
		'echo "${X:-$a$b}"',
		"echo $a$b",
		'echo "$(ls)$(pwd)"',
		"echo a{b,c}$d",
		"cat <<EOF\n$a$b\nEOF",
		"cat <<EOF\n${X:-a}$(pwd)\nEOF",
	])("still parses touching word parts in %j", (command) => {
		expect(parseBash(command)).not.toBeNull()
	})
})

describe("parseBash cache", () => {
	it("returns the cached model for a repeated command", () => {
		const first = parseBash("ls -la cache-hit")
		expect(first).not.toBeNull()
		expect(parseBash("ls -la cache-hit")).toBe(first)
	})

	it("caches a refused command as null", () => {
		expect(parseBash("echo $((1 +")).toBeNull()
		expect(parseBash("echo $((1 +")).toBeNull()
	})

	it("keeps commands over the length limit out of the cache", async () => {
		const { Parser } = await import("web-tree-sitter")
		const parse = vi.spyOn(Parser.prototype, "parse")
		try {
			const kept = parseBash("echo kept-past-oversized")
			parse.mockClear()
			const oversized = "a".repeat(MAX_COMMAND_LENGTH + 1)
			for (let i = 0; i < 40; i++) expect(parseBash(`${oversized}${i}`)).toBeNull()
			expect(parse).not.toHaveBeenCalled()
			// 40 cached entries would have evicted this one.
			expect(parseBash("echo kept-past-oversized")).toBe(kept)
		} finally {
			parse.mockRestore()
		}
	})

	it("does not let one consumer change the model a later read gets", () => {
		const first = parseBash("echo cache-contract $(ls nested)")
		const stage = first?.statements[0].stages[0]
		if (stage?.kind !== "command") throw new Error("expected a command stage")
		// The casts stand in for code that ignores the read-only types.
		expect(() => {
			;(stage.words[0] as { text: string }).text = "changed-after-first-read"
		}).toThrow(TypeError)
		expect(() => (stage.words as unknown[]).push("extra")).toThrow(TypeError)
		expect(() => (first?.statements as unknown[]).pop()).toThrow(TypeError)
		const nested = stage.words[2].nested[0].statements[0]
		expect(() => {
			;(nested as { source: string }).source = "changed"
		}).toThrow(TypeError)

		const again = parseBash("echo cache-contract $(ls nested)")
		expect(again).toBe(first)
		expect(again?.statements[0].stages[0]).toMatchObject({ words: [{ text: "echo" }, { text: "cache-contract" }, {}] })
		expect(nested.source).toBe("ls nested")
	})

	it("evicts the least recently used command past the limit", () => {
		const kept = parseBash("echo kept")
		const evicted = parseBash("echo evicted")
		for (let i = 0; i < 31; i++) {
			parseBash(`echo filler-${i}`)
			// Touching `kept` keeps it recent, so `evicted` is the oldest entry.
			expect(parseBash("echo kept")).toBe(kept)
		}
		expect(parseBash("echo kept")).toBe(kept)
		const reparsed = parseBash("echo evicted")
		expect(reparsed).not.toBe(evicted)
		expect(reparsed).toEqual(evicted)
	})
})

describe("parseBash redirect words (LLM-4829 review)", () => {
	it.each([
		["sort a 2>/dev/null -o y x", ["sort", "a", "-o", "y", "x"]],
		["git >/dev/null push --force", ["git", "push", "--force"]],
		["ls >a -l >b -a", ["ls", "-l", "-a"]],
		["echo >f a b", ["echo", "a", "b"]],
		["cat >&- x", ["cat", "x"]],
		["grep -rn foo 2>/dev/null --include=*.ts .", ["grep", "-rn", "foo", "--include=*.ts", "."]],
	])("keeps the words after a redirect in %j", (command, words) => {
		expect(requireCommand(command).words.map((word) => word.text)).toEqual(words)
	})

	it("keeps every redirect and its target", () => {
		expect(requireCommand("ls >a -l >b -a").redirects.map((r) => r.target?.text)).toEqual(["a", "b"])
		expectRedirect("sort a 2>/dev/null -o y x", { op: ">", fd: "2" })
	})

	it("refuses words after a redirect of a compound command", () => {
		expect(parseBash("{ x; } >/dev/null y")).toBeNull()
	})

	it("reads a herestring that has no redirect field", () => {
		const stage = requireParsed('while read l; do :; done <<< "$(rm -rf /etc)"').statements[0].stages[0]
		expect(stage.redirects.map((r) => r.op)).toEqual(["<<<"])
		expect(stage.redirects[0].target?.nested).toHaveLength(1)
	})
})

describe("parseBash heredoc lines (LLM-4829 review)", () => {
	const statements = (command: string) =>
		requireParsed(command).statements.map((s) => ({
			words: s.stages.map((g) => (g.kind === "command" ? g.words.map((w) => w.text).join(" ") : g.node)),
			next: s.next,
		}))

	it.each([
		[
			"cat <<EOF && rm -rf /etc\nm\nEOF",
			[
				{ words: ["cat"], next: "&&" },
				{ words: ["rm -rf /etc"], next: "" },
			],
		],
		[
			"cat <<EOF || echo no\nm\nEOF",
			[
				{ words: ["cat"], next: "||" },
				{ words: ["echo no"], next: "" },
			],
		],
		["cat <<EOF | sh -x\nm\nEOF", [{ words: ["cat", "sh -x"], next: "" }]],
		[
			"cat <<EOF | grep a && rm x\nm\nEOF",
			[
				{ words: ["cat", "grep a"], next: "&&" },
				{ words: ["rm x"], next: "" },
			],
		],
		["cat <<EOF a b\nm\nEOF", [{ words: ["cat a b"], next: "" }]],
		["rm <<EOF -rf /etc\nm\nEOF", [{ words: ["rm -rf /etc"], next: "" }]],
		// The grammar hangs the heredoc on the whole pipeline, so the tail follows it.
		[
			"a | cat <<EOF && rm x\nm\nEOF",
			[
				{ words: ["a", "cat"], next: "&&" },
				{ words: ["rm x"], next: "" },
			],
		],
		["cat <<EOF | a | b\nm\nEOF", [{ words: ["cat", "a", "b"], next: "" }]],
		[
			"cat <<EOF && rm x\nm\nEOF\nls",
			[
				{ words: ["cat"], next: "&&" },
				{ words: ["rm x"], next: "\n" },
				{ words: ["ls"], next: "" },
			],
		],
	])("models %j as bash runs it", (command, expected) => {
		expect(statements(command)).toEqual(expected)
	})

	it("keeps a redirect after the heredoc marker", () => {
		const stage = requireCommand("cat <<'EOF' > out.md\nm\nEOF")
		expect(stage.redirects.map((r) => [r.op, r.target?.text])).toEqual([
			["<<", "m\n"],
			[">", "out.md"],
		])
	})

	it("ends the owner's source before the tail", () => {
		expect(requireParsed("cat <<EOF && rm x\nm\nEOF").statements.map((s) => s.source)).toEqual(["cat <<EOF", "rm x"])
	})

	it("joins the owner's source with the piped command", () => {
		expect(requireParsed("cat <<EOF | grep a && rm x\nm\nEOF").statements.map((s) => s.source)).toEqual([
			"cat <<EOF | grep a",
			"rm x",
		])
	})

	it("pipes the heredoc owner at the end of a redirected list", () => {
		const parsed = requireParsed("a && cat <<EOF | b\nm\nEOF")
		expect(statements("a && cat <<EOF | b\nm\nEOF").map((s) => s.words)).toEqual([["a"], ["cat", "b"]])
		expect(parsed.statements.map((s) => s.source)).toEqual(["a", "cat <<EOF | b"])
	})

	// The grammar reports an error for the first three, so the raw-text fallback
	// checks them. A compound command's inner statements take no tail.
	it.each([
		"cat <<A <<B && rm x\na\nA\nb\nB",
		"{ cat <<EOF && rm x; }\nm\nEOF",
		"cat <<EOF && a; b\nm\nEOF",
		"x | (cat <<EOF && rm x\nm\nEOF\n)",
		"cat <<EOF | X=1 && rm x\nm\nEOF",
		"a && X=1 <<EOF | b\nm\nEOF",
		"a | sh && X=1 <<EOF | b\nm\nEOF",
		"a && X=1 <<EOF && rm x\nm\nEOF",
		"a && X=1 <<EOF\nm\nEOF",
		"X=1 <<EOF && rm x\nm\nEOF",
	])("refuses a heredoc tail it cannot place in %j", (command) => expect(parseBash(command)).toBeNull())
})

describe("parseBash bare dash (LLM-4829 review)", () => {
	it.each([
		["git commit -F - <<EOF\nm\nEOF", ["git", "commit", "-F", "-"]],
		["python3 - <<'E'\nprint(1)\nE", ["python3", "-"]],
		["kubectl apply -f - <<EOF\na: 1\nEOF", ["kubectl", "apply", "-f", "-"]],
		["python3 - 2>&1", ["python3", "-"]],
		["echo - 2<<EOF\nm\nEOF", ["echo", "-"]],
		["cat - <<<x", ["cat", "-"]],
		["cat - >o", ["cat", "-"]],
		["cmd -- <<E\nm\nE", ["cmd", "--"]],
		['echo "-" 2>&1', ["echo", "-"]],
		["echo a- <<EOF\nm\nEOF", ["echo", "a-"]],
		['echo "- <<EOF"', ["echo", "- <<EOF"]],
		["git commit -F - \\\n2>&1", ["git", "commit", "-F", "-"]],
		["cat - \\\n<<EOF\nm\nEOF", ["cat", "-"]],
	])("keeps the dash in %j", (command, words) => {
		expect(requireCommand(command).words.map((word) => word.text)).toEqual(words)
	})

	it("fails closed on a dash and a heredoc joined by a continuation", () => {
		expect(parseBash("cat -\\\n<<EOF\nm\nEOF")).toBeNull()
	})

	it("leaves a dash in a comment or a heredoc body unchanged", () => {
		expect(requireParsed("ls # - <<EOF").statements[0].source).toBe("ls")
		expect(requireCommand("cat <<EOF\n- <<X\nEOF").redirects[0].target?.text).toBe("- <<X\n")
	})
})

describe("parseBash number substitutions (LLM-4829 review)", () => {
	it("checks the command inside 10#$(...)", () => {
		const word = requireCommand("echo 10#$(rm -rf /etc)").words[1]
		expect(word.unknown).toBe(true)
		expect(word.nested).toHaveLength(1)
	})

	it("marks 10#${x} unknown", () => {
		expect(requireCommand("echo 10#${x}").words[1].unknown).toBe(true)
	})

	it.each([
		["head -n 10 f", "10"],
		["echo 16#ff", "16#ff"],
	])("keeps the plain number in %j", (command, text) => {
		const word = requireCommand(command).words.find((w) => w.text === text)
		expect(word?.unknown).toBe(false)
	})
})

describe("parseBash refuses what it cannot model (LLM-4829 review)", () => {
	it.each([
		"time (rm -rf /tmp/x)",
		"echo (touch x)",
		String.raw`sort -t \  -o out in`,
		"cat < $\nrm -rf /etc",
		"x=$\nrm -rf /etc",
		"cat >/dev/null $\nrm -rf /etc",
		"sort -o2>/dev/null a",
		"sort -oout2<in",
		"echo -<<EOF\nm\nEOF",
		"find . -delete<<EOF\nm\nEOF",
		"echo a\rb",
		"ls >/dev/null\r",
		"ls \\",
	])("refuses %j", (command) => {
		expect(parseBash(command)).toBeNull()
	})

	it.each([
		"printf 'a\\r\\n'",
		"printf 'a\r\n'",
		"cat <<'EOF'\na\r\nb\r\nEOF",
		'echo "a\rb"',
	])("still parses a carriage return inside quotes or a heredoc body in %j", (command) =>
		expect(parseBash(command)).not.toBeNull())

	it.each([
		// The grammar puts the blank before the backtick into the token.
		'echo "$d `e`"',
		"cat <<EOF # c\nm\nEOF",
	])("still parses %j", (command) => expect(parseBash(command)).not.toBeNull())

	it("refuses an append assignment", () => {
		// The converter reads `x+=1` as `x=1`, which is not what bash runs.
		expect(parseBash("x+=1 ls")).toBeNull()
	})
})

describe("parseBash list redirects inside a compound command (LLM-4829 review)", () => {
	// Inside a compound command, the grammar hangs the redirect of a list's
	// last command, and the words after it, on the whole list.
	const lastInnerCommand = (command: string): Extract<Stage, { kind: "command" }> => {
		const stage = requireParsed(command).statements[0].stages[0]
		if (stage.kind !== "complex") throw new Error(`expected a compound command: ${command}`)
		const last = stage.inner.statements.at(-1)?.stages.at(-1)
		if (last?.kind !== "command") throw new Error(`expected an inner command: ${command}`)
		return last
	}

	it.each([
		["{ true && rm >/dev/null -rf /etc; }", ["rm", "-rf", "/etc"]],
		["( ls && git 2>/dev/null push --force )", ["git", "push", "--force"]],
		["if c; then a && b >f x; fi", ["b", "x"]],
		["while a; do b && c > f x y; done", ["c", "x", "y"]],
		["{ a | b && c >f x; }", ["c", "x"]],
		["{ a && b | c >f x; }", ["c", "x"]],
	])("gives the last command its words in %j", (command, words) => {
		expect(lastInnerCommand(command).words.map((word) => word.text)).toEqual(words)
	})

	it.each([
		["{ a && b >f; }", ">", "f"],
		["{ a; b && c 2>/dev/null; }", ">", "/dev/null"],
		["if c; then a && cat >/etc/x; fi", ">", "/etc/x"],
	])("gives the last command the redirect in %j", (command, op, target) => {
		expect(lastInnerCommand(command).redirects.map((r) => [r.op, r.target?.text])).toEqual([[op, target]])
	})

	it.each([
		"{ a && ( b ) >f x; }",
		"{ a && { b; } >f; }",
	])("refuses a list redirect that no plain command takes in %j", (command) => {
		expect(parseBash(command)).toBeNull()
	})
})
