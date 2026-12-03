import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { Language, type Node, Parser, type TreeCursor } from "web-tree-sitter"
import { isPackagedBinaryExecPath } from "../../update/packaged-binary.js"
import type { Assignment, Draft, ParsedBash, Redirect, Stage, Statement } from "./bash-model.js"
import { cookWord, emptyWord, merge } from "./bash-words.js"

export const MAX_COMMAND_LENGTH = 64 * 1024
// Shared with the read-only check, so conversion stops where that check stops.
export const MAX_NESTING_DEPTH = 4
// Conversion and the permission checks recurse over the tree. Real commands
// stay far below this, and deeper input would overflow the call stack.
export const MAX_TREE_DEPTH = 256

export const BASH_PARSER_REINSTALL_HINT = "Reinstall kimchi, or report this bug if it persists."

export class BashParserInitError extends Error {
	constructor(
		public readonly file: string,
		reason: string,
	) {
		super(`Kimchi could not load the bash parser (${file}): ${reason}. ${BASH_PARSER_REINSTALL_HINT}`)
		this.name = "BashParserInitError"
	}
}

let parser: Parser | null = null
let initPromise: Promise<void> | null = null

const requireFromHere = createRequire(import.meta.url)

function distWasmPath(file: string): string {
	return fileURLToPath(new URL(`../../../dist/share/kimchi/tree-sitter/${file}`, import.meta.url))
}

const RUNTIME_WASM_REQUEST = "web-tree-sitter/web-tree-sitter.wasm"
const GRAMMAR_WASM_REQUEST = "tree-sitter-bash/tree-sitter-bash.wasm"

function resolveWasm(override: string | undefined, distFile: string, request: string, execPath: string): string {
	// Child processes inherit these variables, and a source run must not trust them.
	if (override && isPackagedBinaryExecPath(execPath)) return override
	const dist = distWasmPath(distFile)
	return existsSync(dist) ? dist : requireFromHere.resolve(request)
}

function resolveRuntimeWasm(execPath: string): string {
	return resolveWasm(process.env.KIMCHI_TREE_SITTER_WASM_PATH, "web-tree-sitter.wasm", RUNTIME_WASM_REQUEST, execPath)
}

function resolveGrammarWasm(execPath: string): string {
	return resolveWasm(
		process.env.KIMCHI_TREE_SITTER_BASH_WASM_PATH,
		"tree-sitter-bash.wasm",
		GRAMMAR_WASM_REQUEST,
		execPath,
	)
}

export function resolveBashParserWasm(execPath: string): { runtime: string; grammar: string } {
	return { runtime: resolveRuntimeWasm(execPath), grammar: resolveGrammarWasm(execPath) }
}

function errorReason(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

async function initialize(): Promise<void> {
	let runtime = RUNTIME_WASM_REQUEST
	try {
		runtime = resolveRuntimeWasm(process.execPath)
		await Parser.init({ locateFile: () => runtime })
	} catch (error) {
		throw new BashParserInitError(runtime, errorReason(error))
	}

	let grammar = GRAMMAR_WASM_REQUEST
	try {
		grammar = resolveGrammarWasm(process.execPath)
		const language = await Language.load(grammar)
		const initializedParser = new Parser()
		initializedParser.setLanguage(language)
		parser = initializedParser
	} catch (error) {
		throw new BashParserInitError(grammar, errorReason(error))
	}
}

export function initBashParser(): Promise<void> {
	if (!initPromise) {
		initPromise = initialize().catch((error: unknown) => {
			initPromise = null
			throw error
		})
	}
	return initPromise
}

export function isBashParserReady(): boolean {
	return parser !== null
}

function someNode(root: Node, predicate: (node: Node) => boolean): boolean {
	const cursor = root.walk()
	try {
		while (true) {
			if (predicate(cursor.currentNode)) return true
			if (cursor.gotoFirstChild()) continue
			while (!cursor.gotoNextSibling()) {
				if (!cursor.gotoParent()) return false
			}
		}
	} finally {
		cursor.delete()
	}
}

// The grammar nests `a && b && c` lists to the left, but conversion walks a
// list in a loop. So list nodes do not count toward the depth.
function exceedsTreeDepth(root: Node): boolean {
	const cursor = root.walk()
	const counted: boolean[] = []
	let depth = 0
	try {
		while (true) {
			const counts = cursor.nodeType !== "list"
			if (cursor.gotoFirstChild()) {
				counted.push(counts)
				if (counts && ++depth > MAX_TREE_DEPTH) return true
				continue
			}
			while (!cursor.gotoNextSibling()) {
				if (!cursor.gotoParent()) return false
				if (counted.pop()) depth--
			}
		}
	} finally {
		cursor.delete()
	}
}

export function withBashTree<T>(command: string, use: (root: Node) => T): T | null {
	const activeParser = parser
	// Startup does not wait for the load. Callers treat null as unparseable,
	// which fails closed.
	if (!activeParser) return null
	if (command.length > MAX_COMMAND_LENGTH) return null

	const tree = activeParser.parse(command)
	if (!tree) return null
	try {
		const root = tree.rootNode
		if (root.hasError || someNode(root, (node) => node.isMissing) || exceedsTreeDepth(root)) return null
		return use(root)
	} finally {
		tree.delete()
	}
}

const COMPLEX_NODES = new Set([
	"if_statement",
	"for_statement",
	"while_statement",
	"case_statement",
	"function_definition",
	"subshell",
	"compound_statement",
	"test_command",
])

const COOKABLE_WORD_NODE_TYPES = [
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
]
const COOKABLE_WORD_NODES = new Set(COOKABLE_WORD_NODE_TYPES)

const NAMED_NODE_ALLOWLIST = new Set([
	"program",
	"comment",
	"list",
	"command",
	"command_name",
	"pipeline",
	"variable_assignment",
	"variable_name",
	"special_variable_name",
	"redirected_statement",
	"file_redirect",
	"file_descriptor",
	"heredoc_redirect",
	"heredoc_start",
	"heredoc_body",
	"heredoc_content",
	"heredoc_end",
	"herestring_redirect",
	"number",
	"string_content",
	"do_group",
	"elif_clause",
	"else_clause",
	"case_item",
	"extglob_pattern",
	"unary_expression",
	"binary_expression",
	"test_operator",
	...COOKABLE_WORD_NODE_TYPES,
	...COMPLEX_NODES,
])

const REDIRECT_OPERATORS = new Set([">", ">>", "<", "&>", "&>>", ">|", "<>", "<&", ">&", "<<", "<<-", "<<<"])
// The grammar lexes `>&-` as one token. Words after it are argv, not a target.
const CLOSE_FD_OPERATORS = new Set([">&-", "<&-"])
const REDIRECT_CHILD_NODES = new Set(["file_redirect", "heredoc_redirect", "herestring_redirect"])

// The model and the argv split must agree on whether `>&-` took a target.
function redirectOperator(node: Node): { node: Node; closesFd: boolean } | null {
	const operator = node.children.find(
		(child) => !child.isNamed && (REDIRECT_OPERATORS.has(child.type) || CLOSE_FD_OPERATORS.has(child.type)),
	)
	return operator ? { node: operator, closesFd: CLOSE_FD_OPERATORS.has(operator.type) } : null
}

// A heredoc line can go on after the delimiter with `&&`, `||` or `|` and the
// next command. The grammar keeps that inside the heredoc node.
type Tail = { op: "&&" | "||" | "|"; node: Node; start: number }

const STATEMENT_TYPES = [
	"command",
	"redirected_statement",
	"list",
	"pipeline",
	"variable_assignment",
	"comment",
	...COMPLEX_NODES,
]
const REDIRECT_TYPES = [...REDIRECT_CHILD_NODES]
const WORD_TYPES = [...COOKABLE_WORD_NODE_TYPES, "number"]
const FILE_REDIRECT_OPERATORS = [">", ">>", "<", "&>", "&>>", ">|", "<&", ">&", ...CLOSE_FD_OPERATORS]

// The converter reads these parents child by child, so a child it does not
// know would drop out of the model. Each entry is `field:type`, with an empty
// field when the grammar sets none and anonymous types in JSON quotes.
const CHILD_SCHEMA: Record<string, ReadonlySet<string>> = {
	program: schema([["", [...STATEMENT_TYPES, ";", "&"]]]),
	command_substitution: schema([["", [...STATEMENT_TYPES, ";", "&", "$(", ")", "`"]]]),
	process_substitution: schema([["", [...STATEMENT_TYPES, ";", "&", "<(", ")"]]]),
	list: schema([["", [...STATEMENT_TYPES, "&&", "||"]]]),
	pipeline: schema([["", [...STATEMENT_TYPES, "|", "|&"]]]),
	redirected_statement: schema([
		["body", STATEMENT_TYPES],
		["redirect", REDIRECT_TYPES],
		["", ["herestring_redirect"]],
	]),
	command: schema([
		["name", ["command_name"]],
		["argument", [...WORD_TYPES, "$"]],
		["redirect", REDIRECT_TYPES],
		["", ["variable_assignment"]],
	]),
	command_name: schema([["", WORD_TYPES]]),
	variable_assignment: schema([
		["name", ["variable_name"]],
		["value", WORD_TYPES],
		["", ["="]],
	]),
	file_redirect: schema([
		["descriptor", ["file_descriptor"]],
		["destination", WORD_TYPES],
		["", FILE_REDIRECT_OPERATORS],
	]),
	heredoc_redirect: schema([
		["descriptor", ["file_descriptor"]],
		["", ["<<", "<<-", "heredoc_start", "heredoc_body", "heredoc_end", "pipeline", "comment"]],
		["argument", WORD_TYPES],
		["redirect", REDIRECT_TYPES],
		["operator", ["&&", "||"]],
		["right", STATEMENT_TYPES],
	]),
	herestring_redirect: schema([
		["descriptor", ["file_descriptor"]],
		["", ["<<<", ...WORD_TYPES]],
	]),
}

// Every type outside the named allowlist here is an anonymous token.
function schema(entries: [field: string, types: string[]][]): ReadonlySet<string> {
	const keys = new Set<string>()
	for (const [field, types] of entries) {
		for (const type of types) keys.add(`${field}:${NAMED_NODE_ALLOWLIST.has(type) ? type : JSON.stringify(type)}`)
	}
	return keys
}

function childKey(cursor: TreeCursor): string {
	const type = cursor.nodeIsNamed ? cursor.nodeType : JSON.stringify(cursor.nodeType)
	return `${cursor.currentFieldName ?? ""}:${type}`
}

const WORD_LIKE_NODES = new Set([...COOKABLE_WORD_NODE_TYPES, "number", "command_name", "variable_assignment"])
const REDIRECT_NODES = new Set(["file_redirect", "herestring_redirect"])
// The children of these nodes are parts of one word, so they touch by design.
const WORD_PART_PARENTS = new Set([
	"concatenation",
	"string",
	"translated_string",
	"expansion",
	"simple_expansion",
	"brace_expression",
	"arithmetic_expansion",
	"heredoc_body",
])
// The converter takes the text of these nodes from the source as one piece.
const OPAQUE_PARENTS = new Set(["word", "raw_string", "ansi_c_string", "heredoc_start", "heredoc_end", "comment"])
// The cooker reads the text around these children as part of the same word,
// but a gap between two children would be a blank that bash splits on.
const TOUCHING_PARENTS = new Set(["simple_expansion", "concatenation", "number"])

// The grammar skips a lone `\r` and some other bytes as blanks, but bash
// keeps them in a word. Text that no node holds is never in the model.
const BLANK_GAP = /^(?:[ \t\n]|\\\n)*$/

function isBlankGap(source: string, from: number, to: number, parentType: string): boolean {
	// A number keeps its base prefix, as in `10#$(x)`, outside any child.
	if (to <= from || WORD_PART_PARENTS.has(parentType) || OPAQUE_PARENTS.has(parentType) || parentType === "number") {
		return true
	}
	return BLANK_GAP.test(source.slice(from, to))
}

// One walk over the tree after the grammar reported no error. It fails closed
// on any shape where the model could differ from what bash runs, so the
// raw-text fallback checks the command instead.
function checkTree(root: Node, source: string): boolean {
	// A cursor walk reads only types and offsets. Node objects are too slow
	// for a 64 KiB command.
	const cursor = root.walk()
	const parents: { type: string; end: number }[] = []
	try {
		if (!isBlankGap(source, 0, root.startIndex, "")) return false
		while (true) {
			if (!checkNode(cursor, source, parents.at(-1)?.type)) return false
			const type = cursor.nodeType
			const start = cursor.startIndex
			const end = cursor.endIndex
			if (cursor.gotoFirstChild()) {
				parents.push({ type, end })
				if (!isBlankGap(source, start, cursor.startIndex, type)) return false
				continue
			}
			let previousType = type
			let previousEnd = end
			while (true) {
				const parent = parents.at(-1)?.type ?? ""
				if (cursor.gotoNextSibling()) {
					if (!isBlankGap(source, previousEnd, cursor.startIndex, parent)) return false
					// Parts of one word that do not touch are two words in bash.
					if (TOUCHING_PARENTS.has(parent) && previousEnd !== cursor.startIndex) return false
					if (isSplitWord(previousType, previousEnd, cursor, parent)) return false
					break
				}
				if (!cursor.gotoParent()) return isBlankGap(source, previousEnd, source.length, "")
				const closed = parents.pop()
				if (closed && !isBlankGap(source, previousEnd, closed.end, closed.type)) return false
				previousType = cursor.nodeType
				previousEnd = cursor.endIndex
			}
		}
	} finally {
		cursor.delete()
	}
}

function checkNode(cursor: TreeCursor, source: string, parent: string | undefined): boolean {
	if (parent !== undefined) {
		const known = CHILD_SCHEMA[parent]
		if (known) {
			// A child outside the schema is a child the converter never reads.
			if (!known.has(childKey(cursor))) return false
		} else if (cursor.nodeIsNamed && !NAMED_NODE_ALLOWLIST.has(cursor.nodeType)) return false
	}
	const type = cursor.nodeType
	const start = cursor.startIndex
	const end = cursor.endIndex
	// The grammar takes `-o2` in `sort -o2>f` as a descriptor, but bash
	// passes `-o2` to the command and redirects stdout.
	if (type === "file_descriptor" && cursor.nodeIsNamed) return /^\d+$/.test(source.slice(start, end))
	if (cursor.nodeIsNamed || WORD_PART_PARENTS.has(parent ?? "")) return true
	// The scanner can put a leading `-o` into the `$` of `-o$"x"`. The
	// converter cooks that token from the source, so the prefix is kept.
	if (type === "$") return BARE_DOLLAR_TEXT.test(source.slice(start, end))
	if (end - start === type.length && source.startsWith(type, start)) return true
	// A token can swallow the text before it, as `-delete<<` does for `<<`.
	// Only blanks may come first, as in the ` \`` of `"$d \`e\`"`.
	return (
		end - start > type.length &&
		source.startsWith(type, end - type.length) &&
		BLANK_GAP.test(source.slice(start, end - type.length))
	)
}

const BARE_DOLLAR_TEXT = /^(?:-\p{L}*)?\$$/u

// This grammar release ends a word at a backslash escape right after a quote:
// `'r'\m` becomes `'r'` and `\m`, but bash runs `rm`. The same split moves
// an assignment value into the command name and cuts a redirect target. Two
// word nodes that touch outside a word are such a split, so the parse fails
// closed and the raw-text fallback checks the command.
function isSplitWord(previousType: string, previousEnd: number, cursor: TreeCursor, parent: string): boolean {
	return (
		previousEnd === cursor.startIndex &&
		WORD_LIKE_NODES.has(cursor.nodeType) &&
		(WORD_LIKE_NODES.has(previousType) || REDIRECT_NODES.has(previousType)) &&
		!WORD_PART_PARENTS.has(parent)
	)
}

function convertBashTree(root: Node, source: string): ParsedBash | null {
	const sourceText = (node: Node): string => source.slice(node.startIndex, node.endIndex)
	const cook = (node: Node) => cookWord(node, convertBody, source)

	const convertAssignment = (node: Node): Draft<Assignment> | null => {
		const name = node.childForFieldName("name")
		if (!name) return null
		const valueNode = node.childForFieldName("value")
		const value = valueNode ? cook(valueNode) : emptyWord()
		return value ? { name: name.text, value } : null
	}

	const extraWords = (node: Node): Node[] => {
		if (node.type === "heredoc_redirect") return node.childrenForFieldName("argument")
		if (node.type !== "file_redirect") return []
		return node.childrenForFieldName("destination").slice(redirectOperator(node)?.closesFd ? 0 : 1)
	}

	// The grammar puts the words after a redirect target or a heredoc marker
	// into the redirect node, but bash passes them to the command as argv. Only
	// a top level statement can take a tail, so other callers pass no `tails`.
	const appendRedirect = (node: Node, stage: Draft<Stage>, tails?: Tail[]): boolean => {
		const redirect = convertRedirect(node)
		if (!redirect) return false
		stage.redirects.push(redirect)
		const extra = extraWords(node)
		if (extra.length > 0) {
			if (stage.kind !== "command") return false
			for (const wordNode of extra) {
				const word = cook(wordNode)
				if (!word) return false
				stage.words.push(word)
			}
		}
		if (node.type !== "heredoc_redirect") return true
		for (const nested of node.childrenForFieldName("redirect")) {
			if (!appendRedirect(nested, stage)) return false
		}
		const tail = heredocTail(node)
		if (!tail) return true
		if (!tails) return false
		tails.push(tail)
		return true
	}

	const heredocTail = (node: Node): Tail | null => {
		const operator = node.childForFieldName("operator")
		const right = node.childForFieldName("right")
		if (operator && right && (operator.type === "&&" || operator.type === "||")) {
			return { op: operator.type, node: right, start: operator.startIndex }
		}
		const pipe = node.namedChildren.find((child) => child.type === "pipeline")
		return pipe ? { op: "|", node: pipe, start: pipe.startIndex } : null
	}

	const appendRedirects = (node: Node, stage: Draft<Stage> | undefined, tails?: Tail[]): boolean => {
		const body = node.childForFieldName("body")
		for (const child of node.namedChildren) {
			if (!REDIRECT_CHILD_NODES.has(child.type) || (body && child.id === body.id)) continue
			if (!stage || !appendRedirect(child, stage, tails)) return false
		}
		if (stage?.kind === "command") stage.words.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
		return true
	}

	const convertRedirect = (node: Node): Draft<Redirect> | null => {
		const operator = redirectOperator(node)
		if (!operator) return null
		const { node: operatorNode, closesFd } = operator
		let op = operatorNode.type
		if (closesFd) op = op.slice(0, 2)
		if (source.slice(operatorNode.startIndex, operatorNode.startIndex + 2) === "<>") op = "<>"
		const named = node.namedChildren
		const fd = named.find(
			(child) => child.type === "file_descriptor" && child.endIndex <= operatorNode.startIndex,
		)?.text
		const base = { op, start: node.startIndex, fd }
		if (node.type === "heredoc_redirect") {
			const body = named.find((child) => child.type === "heredoc_body")
			const target = body ? cook(body) : null
			const start = named.find((child) => child.type === "heredoc_start")?.text
			const end = named.find((child) => child.type === "heredoc_end")?.text
			return body && !target
				? null
				: { ...base, target, heredocStart: start?.replace(/^['"]|['"]$/g, ""), heredocEnd: end }
		}
		if (node.type === "herestring_redirect") {
			const targetNode = node.firstNamedChild
			const target = targetNode ? cook(targetNode) : null
			return targetNode && !target ? null : { ...base, target }
		}
		if (node.type !== "file_redirect") return null
		const targetNode = closesFd ? null : node.childForFieldName("destination")
		const fdClose =
			closesFd || ((op === ">&" || op === "<&") && source.slice(operatorNode.endIndex).trimStart().startsWith("-"))
		// The placeholder word `0` in the tree is the `-` here, so it keeps that offset.
		const target = fdClose
			? { ...emptyWord(), text: "-", start: targetNode?.startIndex }
			: targetNode
				? cook(targetNode)
				: null
		if (targetNode && !target) return null
		const redirect: Draft<Redirect> = { ...base, target }
		if (!fdClose && (op === ">&" || op === "<&") && targetNode?.type === "number" && /^\d+$/.test(targetNode.text)) {
			redirect.fdTarget = targetNode.text
		}
		return redirect
	}

	const convertCommand = (node: Node): Draft<Stage> | null => {
		const words = []
		const name = node.childForFieldName("name")
		if (name) {
			const nameWordNode = name.type === "command_name" ? name.firstNamedChild : name
			const word = nameWordNode ? cook(nameWordNode) : emptyWord()
			if (!word) return null
			words.push(word)
		}
		const argumentsAndPrefixes = node.childrenForFieldName("argument")
		for (let index = 0; index < argumentsAndPrefixes.length; index++) {
			const argument = argumentsAndPrefixes[index]
			const next = argumentsAndPrefixes[index + 1]
			if (argument.type === "$" && !argument.isNamed && (next?.type === "string" || next?.type === "concatenation")) {
				const prefix = cook(argument)
				const quoted = cook(next)
				if (!prefix || !quoted) return null
				prefix.text = prefix.text.slice(0, -1)
				merge(prefix, quoted)
				prefix.quoted = argument.text === "$" ? quoted.quoted : false
				words.push(prefix)
				index++
				continue
			}
			if (!argument.isNamed && argument.type !== "$") return null
			const word = cook(argument)
			if (!word) return null
			words.push(word)
		}
		const env: Draft<Assignment>[] = []
		for (const child of node.namedChildren) {
			if (child.type !== "variable_assignment") continue
			const assignment = convertAssignment(child)
			if (!assignment) return null
			env.push(assignment)
		}
		const stage: Draft<Stage> = { kind: "command", words, env, redirects: [] }
		return appendRedirects(node, stage) ? stage : null
	}

	const convertComplex = (node: Node): Draft<Stage> | null => {
		if (node.type === "for_statement" && /^select\b/.test(sourceText(node))) return null
		for (const word of node.descendantsOfType(COOKABLE_WORD_NODE_TYPES)) {
			let parent = word.parent
			let alreadyCooked = false
			while (parent && parent.id !== node.id) {
				if (parent.type === "command" || COOKABLE_WORD_NODES.has(parent.type)) {
					alreadyCooked = true
					break
				}
				parent = parent.parent
			}
			if (!alreadyCooked && !cook(word)) return null
		}
		const inner: Draft<ParsedBash> = { statements: [], assignments: [] }
		for (const assignmentNode of node.descendantsOfType(["variable_assignment"])) {
			if (assignmentNode.parent?.type === "command") continue
			const assignment = convertAssignment(assignmentNode)
			if (!assignment) return null
			inner.assignments.push(assignment)
		}
		const statements = node.descendantsOfType(["command", "redirected_statement"]).filter((statement) => {
			const parent = statement.parent
			if (parent?.type === "pipeline" && parent.parent?.type === "redirected_statement") {
				return parent.parent.childForFieldName("body")?.id !== parent.id
			}
			if (statement.type === "redirected_statement") {
				const bodyType = statement.childForFieldName("body")?.type
				return bodyType === "command" || bodyType === "pipeline"
			}
			return parent?.type !== "redirected_statement" || parent.childForFieldName("body")?.id !== statement.id
		})
		const claimed = new Set<number>()
		for (const statementNode of statements) {
			const statement = convertStatement(statementNode, "")
			if (!statement) return null
			const owners = listRedirectOwners(statementNode)
			for (const owner of owners) {
				if (!appendRedirects(owner, statement.stages.at(-1))) return null
				claimed.add(owner.id)
			}
			const outer = owners.at(-1)
			if (outer) statement.source = source.slice(statementNode.startIndex, outer.endIndex).trimEnd()
			if (statement.stages.length === 1) {
				inner.statements.push(statement)
				continue
			}
			const body = statementNode.childForFieldName("body")
			if (body?.type !== "pipeline") return null
			const stageNodes = body.namedChildren.filter((child) => child.type !== "comment")
			if (stageNodes.length !== statement.stages.length) return null
			statement.stages.forEach((stage, index) => {
				const stageNode = stageNodes[index]
				const source =
					index === stageNodes.length - 1
						? statement.source.slice(stageNode.startIndex - statementNode.startIndex)
						: sourceText(stageNode)
				inner.statements.push({ stages: [stage], source, next: "" })
			})
		}
		// A list that ends with an assignment has no command to take its redirects.
		const lists = node.descendantsOfType("redirected_statement")
		if (lists.some((list) => list.childForFieldName("body")?.type === "list" && !claimed.has(list.id))) return null
		return { kind: "complex", node: node.type, inner, source: sourceText(node), redirects: [] }
	}

	// Inside a compound command the grammar hangs the redirects of a list's last
	// command, and the words after them, on the whole list. Bash gives them to
	// that last command. Returns the redirected lists, innermost first.
	const listRedirectOwners = (statementNode: Node): Node[] => {
		const owners: Node[] = []
		let node = statementNode
		let parent = node.parent
		while (parent) {
			if (parent.type === "list" || parent.type === "pipeline") {
				const last = parent.namedChildren.filter((child) => child.type !== "comment").at(-1)
				if (last?.id !== node.id) break
			} else if (
				parent.type === "redirected_statement" &&
				node.type === "list" &&
				parent.childForFieldName("body")?.id === node.id
			) {
				owners.push(parent)
			} else break
			node = parent
			parent = node.parent
		}
		return owners
	}

	const convertStage = (node: Node, tails?: Tail[]): Draft<Stage> | null => {
		if (node.type === "command") return convertCommand(node)
		if (COMPLEX_NODES.has(node.type)) return convertComplex(node)
		if (node.type !== "redirected_statement") return null
		const body = node.childForFieldName("body")
		if (!body) return null
		const stage = convertStage(body)
		return stage && appendRedirects(node, stage, tails) ? stage : null
	}

	const convertStatementStages = (node: Node, tails?: Tail[]): Draft<Stage>[] | null => {
		const body = node.type === "redirected_statement" ? node.childForFieldName("body") : null
		if (body?.type === "pipeline") {
			const stages = convertStatementStages(body)
			return stages && appendRedirects(node, stages.at(-1), tails) ? stages : null
		}
		if (node.type === "pipeline") {
			const stages: Draft<Stage>[] = []
			for (const child of node.namedChildren) {
				if (child.type === "comment") continue
				const stage = convertStage(child)
				if (!stage) return null
				stages.push(stage)
			}
			return stages
		}
		const stage = convertStage(node, tails)
		return stage ? [stage] : null
	}

	const convertStatement = (node: Node, next: string, tails?: Tail[]): Draft<Statement> | null => {
		const stages = convertStatementStages(node, tails)
		if (!stages) return null
		return { stages, source: source.slice(node.startIndex, tails?.[0]?.start ?? node.endIndex).trimEnd(), next }
	}

	// The last statement of a list starts at the list's last leaf.
	const lastLeafStart = (node: Node): number => {
		let leaf = node
		while (true) {
			const body = leaf.type === "redirected_statement" ? leaf.childForFieldName("body") : null
			const last = leaf.type === "list" ? leaf.namedChildren.filter((child) => child.type !== "comment").at(-1) : body
			if (!last || (leaf.type !== "list" && last.type !== "list")) return leaf.startIndex
			leaf = last
		}
	}

	const convertContainer = (container: Node): Draft<ParsedBash> | null => {
		const parsed: Draft<ParsedBash> = { statements: [], assignments: [] }

		const convertLeaf = (node: Node, next: string): boolean => {
			const body = node.type === "redirected_statement" ? node.childForFieldName("body") : null
			const tails: Tail[] = []
			if (body?.type === "list") {
				const inner = convertContainer(body)
				const last = inner?.statements.at(-1)
				const ownerStart = lastLeafStart(body)
				// When the list ends with an assignment, `last` is an earlier command
				// and the redirects are not its own.
				if (!inner || !last || !source.startsWith(last.source, ownerStart)) return false
				if (!appendRedirects(node, last.stages.at(-1), tails)) return false
				last.next = next
				last.source += source.slice(body.endIndex, tails[0]?.start ?? node.endIndex).trimEnd()
				parsed.assignments.push(...inner.assignments)
				parsed.statements.push(...inner.statements)
				return convertTails(tails, next, ownerStart)
			}
			if (node.type === "variable_assignment") {
				const assignment = convertAssignment(node)
				if (!assignment) return false
				parsed.assignments.push(assignment)
				return true
			}
			const statement = convertStatement(node, next, tails)
			if (!statement) return false
			parsed.statements.push(statement)
			return convertTails(tails, next, node.startIndex)
		}

		// The owner of the heredoc is the last statement pushed, and it starts at
		// `ownerStart`. Every statement source is one slice from its node's start.
		const convertTails = (tails: Tail[], next: string, ownerStart: number): boolean => {
			if (tails.length === 0) return true
			const owner = parsed.statements.at(-1)
			const [tail] = tails
			if (tails.length > 1 || !owner || !tail) return false
			if (tail.op !== "|") {
				owner.next = tail.op
				return convertNode(tail.node, next)
			}
			const piped = tail.node.namedChildren.filter((child) => child.type !== "comment")
			const count = parsed.statements.length
			if (piped.length !== 1 || !convertNode(piped[0], next)) return false
			const [first] = parsed.statements.splice(count, 1)
			// An assignment converts to no statement, so `first` would be a later one.
			if (!first || !source.startsWith(first.source, piped[0].startIndex)) return false
			owner.stages.push(...first.stages)
			owner.source = source.slice(ownerStart, piped[0].startIndex + first.source.length)
			owner.next = first.next
			return true
		}

		const convertNode = (node: Node, next: string): boolean => {
			const pending: { node: Node; next: string }[] = [{ node, next }]
			while (pending.length > 0) {
				const current = pending.pop()
				if (!current) break
				if (current.node.type !== "list") {
					if (!convertLeaf(current.node, current.next)) return false
					continue
				}
				const children = current.node.namedChildren.filter((child) => child.type !== "comment")
				const operator = current.node.children.find(
					(child) => !child.isNamed && (child.type === "&&" || child.type === "||"),
				)
				if (children.length !== 2 || !operator) return false
				pending.push({ node: children[1], next: current.next })
				pending.push({ node: children[0], next: operator.type })
			}
			return true
		}

		for (const child of container.namedChildren) {
			if (child.type === "comment") continue
			let nextNode = child.nextSibling
			while (nextNode?.isNamed && nextNode.type === "comment") nextNode = nextNode.nextSibling
			let next = ""
			if (nextNode && !nextNode.isNamed && (nextNode.type === ";" || nextNode.type === "&")) next = nextNode.type
			else {
				let following = child.nextNamedSibling
				while (following?.type === "comment") following = following.nextNamedSibling
				if (following && source.slice(child.endIndex, following.startIndex).includes("\n")) next = "\n"
			}
			if (!convertNode(child, next)) return null
		}
		return parsed
	}

	let conversionDepth = 0
	const convertBody = (node: Node): Draft<ParsedBash> | null => {
		if (
			(node.type !== "command_substitution" && node.type !== "process_substitution") ||
			conversionDepth >= MAX_NESTING_DEPTH
		) {
			return null
		}
		conversionDepth++
		try {
			return convertContainer(node)
		} finally {
			conversionDepth--
		}
	}

	return convertContainer(root)
}

// Sticky, so a scan does not copy the rest of the command for every dash.
// Bash joins a backslash-newline, so the redirect may follow one.
const REDIRECT_AFTER_DASH = /(?:[ \t]|\\\n)*(?:\d*<<(?!<)|\d+[<>])/y

function startsRedirect(command: string, index: number): boolean {
	REDIRECT_AFTER_DASH.lastIndex = index
	return REDIRECT_AFTER_DASH.test(command)
}

// This grammar release misses Bash's `<>` and treats an fd-close target as
// missing. Same-length placeholders keep offsets; conversion restores both.
// Exported for the invariant test, which must read the tree that parseBash reads.
export function normalizeReadWriteRedirects(command: string): string {
	let quote: "'" | '"' | "ansi-c" | undefined
	let normalized = ""
	const heredocs: { delimiter: string; stripTabs: boolean }[] = []
	for (let i = 0; i < command.length; i++) {
		const char = command[i]
		if (quote) {
			normalized += char
			const escapes = quote === '"' || quote === "ansi-c"
			if (char === "\\" && escapes && i + 1 < command.length) normalized += command[++i]
			else if (char === (quote === "ansi-c" ? "'" : quote)) quote = undefined
		} else if (char === "#" && (i === 0 || /[\s;&|()]/.test(command[i - 1]))) {
			// Quotes inside a comment are text, so they must not open a quote.
			const end = command.indexOf("\n", i)
			const stop = end === -1 ? command.length : end
			normalized += command.slice(i, stop)
			i = stop - 1
		} else if (char === "\n" && heredocs.length > 0) {
			// Heredoc bodies are text too. Copy them as they are.
			let cursor = i + 1
			for (const { delimiter, stripTabs } of heredocs.splice(0)) {
				while (cursor < command.length) {
					const end = command.indexOf("\n", cursor)
					const lineEnd = end === -1 ? command.length : end
					const line = command.slice(cursor, lineEnd)
					cursor = lineEnd + 1
					if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break
				}
			}
			const stop = Math.min(cursor, command.length)
			normalized += command.slice(i, stop)
			i = stop - 1
		} else if (char === "<" && command[i + 1] === "<" && command[i + 2] !== "<" && command[i - 1] !== "<") {
			const match = /^<<(-?)[ \t]*((?:[^\s;&|<>()'"\\]|'[^']*'|"[^"]*"|\\.)+)/.exec(command.slice(i))
			if (match) {
				heredocs.push({ delimiter: match[2].replace(/['"\\]/g, ""), stripTabs: match[1] === "-" })
				normalized += match[0]
				i += match[0].length - 1
			} else normalized += char
		} else if (char === "$" && command[i + 1] === "'") {
			quote = "ansi-c"
			normalized += "$'"
			i++
		} else if (char === "\\") {
			normalized += char
			if (i + 1 < command.length) normalized += command[++i]
		} else if (char === "'" || char === '"') {
			quote = char
			normalized += char
		} else if (char === "<" && command[i + 1] === ">") {
			normalized += "< "
			i++
		} else if (
			char === "-" &&
			(i === 0 || command[i - 1] === " " || command[i - 1] === "\t") &&
			startsRedirect(command, i + 1)
		) {
			// tree-sitter-bash 0.25.1 drops a lone `-` before a heredoc or a numbered
			// redirect, with no error. Conversion reads the original source.
			normalized += "_"
		} else if (char === "-" && command[i - 1] === "&" && (command[i - 2] === ">" || command[i - 2] === "<")) {
			normalized += "0"
		} else normalized += char
	}
	return normalized
}

// One tool call checks the same command in many places (hard block, rules,
// read-only, guard), and they all share one cached model.
const PARSE_CACHE_SIZE = 32
const parseCache = new Map<string, ParsedBash | null>()

export function parseBash(command: string): ParsedBash | null {
	// A null from before the load must not stay in the cache after it.
	if (!parser) return null
	// The cache limits entries, not bytes, so an oversized key must not enter it.
	if (command.length > MAX_COMMAND_LENGTH) return null
	const parsed = parseCache.has(command) ? (parseCache.get(command) ?? null) : deepFreeze(parseBashUncached(command))
	// Re-insert so the Map's insertion order is least recently used first.
	parseCache.delete(command)
	parseCache.set(command, parsed)
	const oldest = parseCache.keys().next().value
	if (parseCache.size > PARSE_CACHE_SIZE && oldest !== undefined) parseCache.delete(oldest)
	return parsed
}

// The types are read-only too, but a cast or a test helper can bypass them.
// A frozen model makes a stray write throw instead of changing later checks.
function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value
	Object.freeze(value)
	for (const child of Object.values(value)) deepFreeze(child)
	return value
}

function parseBashUncached(command: string): ParsedBash | null {
	if (command.includes("\u0000")) return null
	const normalized = normalizeReadWriteRedirects(command)
	return withBashTree(normalized, (root) => {
		if (!checkTree(root, normalized)) return null
		return convertBashTree(root, command)
	})
}
