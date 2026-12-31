import { readdir, readFile } from "node:fs/promises"
import { dirname, join, relative, sep } from "node:path"
import ts from "typescript"

const SKIPPED_DIRECTORIES = new Set(["__mocks__", "testdata", "node_modules"])
const CONSOLE_METHODS = new Set(["log", "info", "warn", "error", "debug"])
const CONSOLE_SUBSTITUTION = /%[sdifjoO]/g

function fixedMessage(node) {
	if (!ts.isNewExpression(node)) return undefined
	const callee = node.expression
	if (!ts.isIdentifier(callee) && !ts.isPropertyAccessExpression(callee)) return undefined
	const className = ts.isIdentifier(callee) ? callee.text : callee.name.text
	if (!className.endsWith("Error")) return undefined
	const firstArgument = node.arguments?.[0]
	if (firstArgument === undefined) return undefined
	if (!ts.isStringLiteral(firstArgument) && !ts.isNoSubstitutionTemplateLiteral(firstArgument)) return undefined
	const text = firstArgument.text
	if (text.length < 1 || text.length > 200 || /[\r\n\u2028\u2029]/.test(text)) return undefined
	return text
}

/** The fixed error messages of one source file, in the order they appear. */
export function collectFixedErrorMessages(sourceText, fileName) {
	const source = ts.createSourceFile(
		fileName,
		sourceText,
		ts.ScriptTarget.Latest,
		true,
		fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	)
	const messages = []
	function visit(node) {
		const message = fixedMessage(node)
		if (message !== undefined) messages.push(message)
		ts.forEachChild(node, visit)
	}
	visit(source)
	return messages
}

function isSourceFile(name, includeJavaScript = false) {
	if (
		!name.endsWith(".ts") &&
		!name.endsWith(".tsx") &&
		!(includeJavaScript && (name.endsWith(".js") || name.endsWith(".mjs")))
	)
		return false
	return (
		!name.endsWith(".test.ts") && !name.endsWith(".test.tsx") && !name.endsWith(".check.ts") && !name.endsWith(".d.ts")
	)
}

async function sourceFilesUnder(rootDir, includeJavaScript) {
	const files = []
	async function walk(directory) {
		const entries = await readdir(directory, { withFileTypes: true })
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRECTORIES.has(entry.name)) await walk(join(directory, entry.name))
				continue
			}
			if (entry.isFile() && isSourceFile(entry.name, includeJavaScript)) files.push(join(directory, entry.name))
		}
	}
	await walk(rootDir)
	return files
}

/** The fixed error messages of every shipped source file under `rootDir`, unique and sorted. */
export async function collectFixedErrorMessagesFromTree(rootDir) {
	const messages = new Set()
	for (const path of await sourceFilesUnder(rootDir, false)) {
		for (const message of collectFixedErrorMessages(await readFile(path, "utf8"), path)) messages.add(message)
	}
	return [...messages].sort()
}

function appendFixedConsolePart(parts, text) {
	let offset = 0
	let substitutions = 0
	for (const match of text.matchAll(CONSOLE_SUBSTITUTION)) {
		parts[parts.length - 1] += text.slice(offset, match.index)
		parts.push("")
		offset = match.index + match[0].length
		substitutions++
	}
	parts[parts.length - 1] += text.slice(offset)
	return substitutions
}

function fixedLogParts(firstArgument) {
	let fixedChunks
	if (ts.isStringLiteral(firstArgument) || ts.isNoSubstitutionTemplateLiteral(firstArgument)) {
		fixedChunks = [firstArgument.text]
	} else if (ts.isTemplateExpression(firstArgument)) {
		fixedChunks = [firstArgument.head.text, ...firstArgument.templateSpans.map((span) => span.literal.text)]
	} else {
		return undefined
	}
	const parts = [""]
	let substitutions = 0
	for (const [index, chunk] of fixedChunks.entries()) {
		substitutions += appendFixedConsolePart(parts, chunk)
		if (index < fixedChunks.length - 1) parts.push("")
	}
	const fixedText = parts.join("")
	const letters = fixedText.match(/[A-Za-z]/g)?.length ?? 0
	if (letters < 8 || fixedText.length > 400) return undefined
	return { parts, substitutions }
}

function consoleLogText(node) {
	if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined
	if (!ts.isIdentifier(node.expression.expression) || node.expression.expression.text !== "console") return undefined
	if (!CONSOLE_METHODS.has(node.expression.name.text)) return undefined
	const firstArgument = node.arguments[0]
	if (firstArgument === undefined) return undefined
	const fixed = fixedLogParts(firstArgument)
	if (fixed === undefined) return undefined
	if (node.arguments.length > fixed.substitutions + 1) fixed.parts.push("")
	return fixed.parts
}

function noticeLogText(node) {
	if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "logTuiNotice") {
		return undefined
	}
	const firstArgument = node.arguments[0]
	if (firstArgument === undefined) return undefined
	const fixed = fixedLogParts(firstArgument)
	if (fixed === undefined) return undefined
	return [`kimchi: ${fixed.parts[0]}`, ...fixed.parts.slice(1)]
}

/** The fixed parts of one source file's own console log texts, in the order they appear. */
export function collectConsoleLogTexts(sourceText, fileName) {
	const source = ts.createSourceFile(
		fileName,
		sourceText,
		ts.ScriptTarget.Latest,
		true,
		fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	)
	const texts = []
	function visit(node) {
		const text = consoleLogText(node) ?? noticeLogText(node)
		if (text !== undefined) texts.push(text)
		ts.forEachChild(node, visit)
	}
	visit(source)
	return texts
}

/** The fixed parts of every shipped source file's own console log texts, unique and sorted. */
export async function collectConsoleLogTextsFromTree(rootDir) {
	const texts = new Map()
	for (const path of await sourceFilesUnder(rootDir, false)) {
		for (const text of collectConsoleLogTexts(await readFile(path, "utf8"), path)) {
			texts.set(JSON.stringify(text), text)
		}
	}
	return [...texts.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, text]) => text)
}

/** The repository-relative paths, with forward slashes, of every shipped source file under `rootDir`, unique and sorted. Each starts with the name of `rootDir`'s last folder, for example "src/reporting/report.ts". */
export async function collectSourceFilePaths(rootDir) {
	const files = await sourceFilesUnder(rootDir, true)
	const paths = files.map((path) => relative(dirname(rootDir), path).split(sep).join("/"))
	return [...new Set(paths)].sort()
}
