import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import ts from "typescript"

const SKIPPED_DIRECTORIES = new Set(["__mocks__", "testdata", "node_modules"])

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

function isSourceFile(name) {
	if (!name.endsWith(".ts") && !name.endsWith(".tsx")) return false
	return (
		!name.endsWith(".test.ts") && !name.endsWith(".test.tsx") && !name.endsWith(".check.ts") && !name.endsWith(".d.ts")
	)
}

/** The fixed error messages of every shipped source file under `rootDir`, unique and sorted. */
export async function collectFixedErrorMessagesFromTree(rootDir) {
	const messages = new Set()
	async function walk(directory) {
		const entries = await readdir(directory, { withFileTypes: true })
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRECTORIES.has(entry.name)) await walk(join(directory, entry.name))
				continue
			}
			if (!entry.isFile() || !isSourceFile(entry.name)) continue
			const path = join(directory, entry.name)
			for (const message of collectFixedErrorMessages(await readFile(path, "utf8"), path)) messages.add(message)
		}
	}
	await walk(rootDir)
	return [...messages].sort()
}
