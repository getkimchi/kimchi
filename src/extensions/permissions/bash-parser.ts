import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { Language, type Node, Parser } from "web-tree-sitter"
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

function hasOnlyAllowedNodes(root: Node): boolean {
	return !someNode(root, (node) => node.isNamed && !NAMED_NODE_ALLOWLIST.has(node.type))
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

// This grammar release ends a word at a backslash escape right after a quote:
// `'r'\m` becomes `'r'` and `\m`, but bash runs `rm`. The same split moves
// an assignment value into the command name and cuts a redirect target. Two
// word nodes that touch outside a word are such a split, so the parse fails
// closed and the raw-text fallback checks the command.
function hasSplitWord(root: Node): boolean {
	// A cursor walk reads only types and offsets. Node objects are too slow
	// for a 64 KiB command.
	const cursor = root.walk()
	const parents: string[] = []
	try {
		while (true) {
			const type = cursor.nodeType
			const end = cursor.endIndex
			if (cursor.gotoFirstChild()) {
				parents.push(type)
				continue
			}
			let previousType = type
			let previousEnd = end
			while (true) {
				if (cursor.gotoNextSibling()) {
					if (
						previousEnd === cursor.startIndex &&
						WORD_LIKE_NODES.has(cursor.nodeType) &&
						(WORD_LIKE_NODES.has(previousType) || REDIRECT_NODES.has(previousType)) &&
						!WORD_PART_PARENTS.has(parents.at(-1) ?? "")
					) {
						return true
					}
					break
				}
				if (!cursor.gotoParent()) return false
				parents.pop()
				previousType = cursor.nodeType
				previousEnd = cursor.endIndex
			}
		}
	} finally {
		cursor.delete()
	}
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

	const appendRedirects = (node: Node, stage: Draft<Stage> | undefined): boolean => {
		for (const redirectNode of node.childrenForFieldName("redirect")) {
			const redirect = convertRedirect(redirectNode)
			if (!redirect || !stage) return false
			stage.redirects.push(redirect)
		}
		return true
	}

	const convertRedirect = (node: Node): Draft<Redirect> | null => {
		const operatorNode = node.children.find((child) => !child.isNamed && REDIRECT_OPERATORS.has(child.type))
		let op = operatorNode?.type
		if (!op || !operatorNode) return null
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
		const targetNode = node.childForFieldName("destination")
		const fdClose = (op === ">&" || op === "<&") && source.slice(operatorNode.endIndex).trimStart().startsWith("-")
		const target = fdClose ? { ...emptyWord(), text: "-" } : targetNode ? cook(targetNode) : null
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
		for (const statementNode of statements) {
			const statement = convertStatement(statementNode, "")
			if (!statement) return null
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
						? sourceText(statementNode).slice(stageNode.startIndex - statementNode.startIndex)
						: sourceText(stageNode)
				inner.statements.push({ stages: [stage], source, next: "" })
			})
		}
		return { kind: "complex", node: node.type, inner, source: sourceText(node), redirects: [] }
	}

	const convertStage = (node: Node): Draft<Stage> | null => {
		if (node.type === "command") return convertCommand(node)
		if (COMPLEX_NODES.has(node.type)) return convertComplex(node)
		if (node.type !== "redirected_statement") return null
		const body = node.childForFieldName("body")
		if (!body) return null
		const stage = convertStage(body)
		return stage && appendRedirects(node, stage) ? stage : null
	}

	const convertStatementStages = (node: Node): Draft<Stage>[] | null => {
		const body = node.type === "redirected_statement" ? node.childForFieldName("body") : null
		if (body?.type === "pipeline") {
			const stages = convertStatementStages(body)
			return stages && appendRedirects(node, stages.at(-1)) ? stages : null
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
		const stage = convertStage(node)
		return stage ? [stage] : null
	}

	const convertStatement = (node: Node, next: string): Draft<Statement> | null => {
		const stages = convertStatementStages(node)
		if (!stages) return null
		return { stages, source: sourceText(node), next }
	}

	const convertContainer = (container: Node): Draft<ParsedBash> | null => {
		const parsed: Draft<ParsedBash> = { statements: [], assignments: [] }

		const convertLeaf = (node: Node, next: string): boolean => {
			const body = node.type === "redirected_statement" ? node.childForFieldName("body") : null
			if (body?.type === "list") {
				const inner = convertContainer(body)
				const last = inner?.statements.at(-1)
				if (!inner || !last || !appendRedirects(node, last.stages.at(-1))) return false
				last.next = next
				last.source += source.slice(body.endIndex, node.endIndex)
				parsed.assignments.push(...inner.assignments)
				parsed.statements.push(...inner.statements)
				return true
			}
			if (node.type === "variable_assignment") {
				const assignment = convertAssignment(node)
				if (!assignment) return false
				parsed.assignments.push(assignment)
				return true
			}
			const statement = convertStatement(node, next)
			if (!statement) return false
			parsed.statements.push(statement)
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

// This grammar release misses Bash's `<>` and treats an fd-close target as
// missing. Same-length placeholders keep offsets; conversion restores both.
function normalizeReadWriteRedirects(command: string): string {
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
	return withBashTree(normalizeReadWriteRedirects(command), (root) => {
		if (!hasOnlyAllowedNodes(root) || hasSplitWord(root)) return null
		return convertBashTree(root, command)
	})
}
