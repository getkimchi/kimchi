/**
 * Hooks gate: kimchi patches methods of Pi's classes at runtime (`Container.prototype.render = …`).
 * Those patches compile whatever Pi does underneath. The scan derives every hooked member from the
 * source, so there is no list to forget; the comparison says which of them a release changed.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import ts from "typescript"
import { type ChangelogDecision, decisionProblem } from "./changelog.ts"

export interface Hook {
	/** Package the class is imported from. */
	pkg: string
	className: string
	member: string
	/** Kimchi files that patch or read it. */
	files: string[]
}

/** file → class → members, for prototypes the scan cannot follow (tables, other modules). */
export type HooksExtra = Record<string, Record<string, string[]>>

interface PiClass {
	pkg: string
	className: string
}

const PI = /^(@earendil-works\/[^/]+)/
const classKey = (pkg: string, className: string) => `${pkg}:${className}`

function walkFiles(dir: string, keep: (name: string) => boolean, skipDir: (name: string) => boolean): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const path = join(dir, e.name)
		if (e.isDirectory()) return skipDir(e.name) ? [] : walkFiles(path, keep, skipDir)
		return keep(e.name) ? [path] : []
	})
}

function visit(node: ts.Node, fn: (n: ts.Node) => void): void {
	fn(node)
	ts.forEachChild(node, (c) => visit(c, fn))
}

function unwrap(e: ts.Expression): ts.Expression {
	while (
		ts.isParenthesizedExpression(e) ||
		ts.isAsExpression(e) ||
		ts.isNonNullExpression(e) ||
		ts.isSatisfiesExpression(e)
	)
		e = e.expression
	return e
}

/** The outermost wrapper of an expression: `X.prototype` in `(X.prototype as any)`. */
function wrapped(n: ts.Node): ts.Node {
	while (
		ts.isParenthesizedExpression(n.parent) ||
		ts.isAsExpression(n.parent) ||
		ts.isNonNullExpression(n.parent) ||
		ts.isSatisfiesExpression(n.parent)
	)
		n = n.parent
	return n
}

type Declaration = ts.VariableDeclaration | ts.ParameterDeclaration | ts.FunctionDeclaration | ts.BindingElement

/** The nearest declaration of a name, walking out of the enclosing scopes. */
function lookup(id: ts.Identifier): Declaration | undefined {
	for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
		if (ts.isFunctionLike(scope)) {
			const param = scope.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === id.text)
			if (param) return param as ts.ParameterDeclaration
		}
		if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
			for (const s of scope.statements) {
				if (ts.isFunctionDeclaration(s) && s.name?.text === id.text) return s
				if (!ts.isVariableStatement(s)) continue
				for (const d of s.declarationList.declarations) {
					if (ts.isIdentifier(d.name) && d.name.text === id.text) return d
					if (!ts.isObjectBindingPattern(d.name)) continue
					const binding = d.name.elements.find((e) => ts.isIdentifier(e.name) && e.name.text === id.text)
					if (binding) return binding
				}
			}
		}
	}
	return undefined
}

function scanFile(file: string, text: string) {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
	const imports = new Map<string, PiClass>()
	for (const s of source.statements) {
		if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue
		const pkg = PI.exec(s.moduleSpecifier.text)?.[1]
		const named = s.importClause?.namedBindings
		if (!pkg || s.importClause?.isTypeOnly || !named || !ts.isNamedImports(named)) continue
		for (const el of named.elements)
			if (!el.isTypeOnly) imports.set(el.name.text, { pkg, className: (el.propertyName ?? el.name).text })
	}

	const calls = new Map<string, ts.CallExpression[]>()
	visit(source, (n) => {
		if (!ts.isCallExpression(n) || !ts.isIdentifier(n.expression)) return
		calls.set(n.expression.text, [...(calls.get(n.expression.text) ?? []), n])
	})

	/** Expressions a parameter of a named local function is called with in this file. */
	const passedTo = (decl: Declaration): ts.Expression[] => {
		if (!ts.isParameter(decl) || !ts.isFunctionDeclaration(decl.parent) || !decl.parent.name) return []
		const fn = decl.parent
		const index = fn.parameters.indexOf(decl)
		return (calls.get(decl.parent.name.text) ?? [])
			.filter((c) => lookup(c.expression as ts.Identifier) === fn && c.arguments[index])
			.map((c) => c.arguments[index] as ts.Expression)
	}

	const classOf = (expr: ts.Expression, seen = new Set<ts.Node>()): PiClass | undefined => {
		const e = unwrap(expr)
		if (ts.isBinaryExpression(e)) return classOf(e.right, seen) ?? classOf(e.left, seen)
		// A helper that checks a class and hands it back.
		if (ts.isCallExpression(e)) return e.arguments.map((a) => classOf(a, seen)).find((c) => c)
		if (!ts.isIdentifier(e)) return undefined
		const decl = lookup(e)
		if (!decl) return imports.get(e.text)
		if (seen.has(decl) || ts.isFunctionDeclaration(decl)) return undefined
		seen.add(decl)
		const own = decl.initializer ? classOf(decl.initializer, seen) : undefined
		return (
			own ??
			passedTo(decl)
				.map((a) => classOf(a, seen))
				.find((c) => c)
		)
	}

	/** A global, a class declared here, or an import from elsewhere: not one of Pi's classes. */
	const notPi = (expr: ts.Expression): boolean => {
		const e = unwrap(expr)
		return ts.isIdentifier(e) && !lookup(e) && !imports.has(e.text)
	}

	const prototypeOwner = (decl: ts.BindingElement): ts.Expression | undefined => {
		const property = decl.propertyName ?? decl.name
		const owner = decl.parent.parent
		return ts.isIdentifier(property) &&
			property.text === "prototype" &&
			ts.isVariableDeclaration(owner) &&
			owner.initializer
			? owner.initializer
			: undefined
	}

	/** Classes whose prototype an expression may be. */
	const protosOf = (expr: ts.Expression, seen = new Set<ts.Node>()): PiClass[] => {
		const e = unwrap(expr)
		if (ts.isPropertyAccessExpression(e) && e.name.text === "prototype") {
			const c = classOf(e.expression)
			return c ? [c] : []
		}
		if (!ts.isIdentifier(e)) return []
		const decl = lookup(e)
		if (!decl || seen.has(decl) || ts.isFunctionDeclaration(decl)) return []
		seen.add(decl)
		if (ts.isBindingElement(decl)) {
			const owner = prototypeOwner(decl)
			const c = owner ? classOf(owner) : undefined
			return c ? [c] : []
		}
		const own = decl.initializer ? protosOf(decl.initializer, seen) : []
		return [...own, ...passedTo(decl).flatMap((a) => protosOf(a, seen))]
	}

	const members: (PiClass & { member: string })[] = []
	const unfollowed: { cls?: PiClass; expr: string; line: number }[] = []
	const lineOf = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart()).line + 1

	const collectMembers = (n: ts.Node): void => {
		if (ts.isPropertyAccessExpression(n) && n.name.text !== "prototype") {
			for (const c of protosOf(n.expression)) members.push({ ...c, member: n.name.text })
		} else if (ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression)) {
			for (const c of protosOf(n.expression)) members.push({ ...c, member: n.argumentExpression.text })
		}
	}

	/** Whether a prototype escapes into code whose member accesses this file cannot enumerate. */
	const escapesPrototype = (n: ts.Node): boolean => {
		const outer = wrapped(n)
		const parent = outer.parent
		const isVariable = ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n.parent)
		const argument = ts.isCallExpression(parent) && parent.expression !== outer
		const definingCall =
			argument &&
			ts.isPropertyAccessExpression(parent.expression) &&
			["assign", "defineProperty", "defineProperties"].includes(parent.expression.name.text)
		// A variable may be kept in a set or compared; named functions and member definitions can hide members.
		if (isVariable && !(argument && (ts.isIdentifier(parent.expression) || definingCall))) return false
		if (argument && ts.isIdentifier(parent.expression)) {
			const decl = lookup(parent.expression)
			if (decl && ts.isFunctionDeclaration(decl)) return false
		} else if (
			!argument &&
			((ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) ||
				ts.isPropertyAccessExpression(parent) ||
				ts.isElementAccessExpression(parent) ||
				ts.isParameter(parent) ||
				ts.isPrefixUnaryExpression(parent) ||
				ts.isIfStatement(parent) ||
				ts.isTypeOfExpression(parent))
		)
			return false
		return true
	}

	const collectUnfollowed = (n: ts.Node): void => {
		if (imports.size > 0 && ts.isBindingElement(n)) {
			const owner = prototypeOwner(n)
			if (owner && !classOf(owner) && !notPi(owner)) unfollowed.push({ expr: n.name.getText(), line: lineOf(n) })
		}
		if (
			imports.size > 0 &&
			ts.isPropertyAccessExpression(n) &&
			n.name.text === "prototype" &&
			!classOf(n.expression) &&
			!notPi(n.expression)
		)
			unfollowed.push({ expr: n.getText(), line: lineOf(n) })
		const isProto = ts.isPropertyAccessExpression(n) && n.name.text === "prototype"
		const isVariable = ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n.parent)
		if ((!isProto && !isVariable) || !escapesPrototype(n)) return
		for (const cls of protosOf(n as ts.Expression))
			unfollowed.push({ cls, expr: `${cls.className}.prototype`, line: lineOf(n) })
	}

	visit(source, (n) => {
		collectMembers(n)
		collectUnfollowed(n)
	})
	return { members, unfollowed }
}

/** Every Pi class member kimchi's source reaches through a prototype. */
export function scanHooks(repoRoot: string, extra: HooksExtra): { hooks: Hook[]; problems: string[] } {
	const found = new Map<string, Hook>()
	const problems: string[] = []
	const add = (file: string, c: PiClass, member: string) => {
		if (/^_+kimchi/.test(member)) return
		const key = `${classKey(c.pkg, c.className)}.${member}`
		const hook = found.get(key) ?? { pkg: c.pkg, className: c.className, member, files: [] }
		if (!hook.files.includes(file)) hook.files.push(file)
		found.set(key, hook)
	}
	const used = new Set<string>()
	const paths = walkFiles(
		join(repoRoot, "src"),
		(name) => name.endsWith(".ts") && !/\.(test|d)\.ts$/.test(name),
		(name) => name === "node_modules" || name === "__mocks__",
	)
	for (const path of paths.sort()) {
		const text = readFileSync(path, "utf8")
		if (!text.includes("prototype") || !text.includes("@earendil-works/")) continue
		const file = relative(repoRoot, path)
		const { members, unfollowed } = scanFile(file, text)
		for (const m of members) add(file, m, m.member)
		for (const u of unfollowed) {
			const listed = extra[file]?.[u.cls?.className ?? ""]
			if (!listed || !u.cls) {
				const why = u.cls
					? `${u.expr} is used in a way the scan cannot follow`
					: `cannot tell which class ${u.expr} belongs to`
				problems.push(`${file}:${u.line} ${why}; list its members in hooks-extra.json`)
				continue
			}
			used.add(`${file} ${u.cls.className}`)
			for (const m of listed) add(file, u.cls, m)
		}
	}
	for (const [file, classes] of Object.entries(extra))
		for (const c of Object.keys(classes))
			if (!used.has(`${file} ${c}`))
				problems.push(`hooks-extra.json lists ${c} in ${file}, which no longer uses its prototype that way`)
	const hooks = [...found.values()].sort((a, b) =>
		`${a.className}.${a.member}`.localeCompare(`${b.className}.${b.member}`),
	)
	return { hooks, problems }
}

export const HookStatus = {
	Identical: "identical",
	Changed: "changed",
	Missing: "missing",
	Unknown: "unknown",
} as const
export type HookStatus = (typeof HookStatus)[keyof typeof HookStatus]
export type ComparedHook = Hook & { status: HookStatus; problem?: string }

const printer = ts.createPrinter({ removeComments: true })

interface ClassSource {
	members: Map<string, string[]>
	parent?: PiClass
}

/** Package/class name → member sources (implementation and declared type) of unpacked packages. */
function indexClasses(pkgDirs: string[]): Map<string, ClassSource> {
	const classes = new Map<string, ClassSource>()
	for (const dir of pkgDirs) {
		const { name: pkg } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string }
		const paths = walkFiles(
			join(dir, "dist"),
			(name) => name.endsWith(".js") || name.endsWith(".d.ts"),
			(name) => name.startsWith("bundle") || name === "node_modules",
		)
		for (const path of paths.sort()) {
			const text = readFileSync(path, "utf8")
			if (!/\bclass\s/.test(text)) continue
			const kind = path.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS
			const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)
			for (const s of source.statements) if (ts.isClassDeclaration(s) && s.name) indexClass(classes, pkg, s, source)
		}
	}
	return classes
}

function indexClass(
	classes: Map<string, ClassSource>,
	pkg: string,
	node: ts.ClassDeclaration,
	source: ts.SourceFile,
): void {
	const name = classKey(pkg, node.name?.text as string)
	const entry: ClassSource = classes.get(name) ?? { members: new Map() }
	const add = (member: string, n: ts.Node) => {
		const text = printer.printNode(ts.EmitHint.Unspecified, n, source).replace(/\s+/g, " ")
		entry.members.set(member, [...(entry.members.get(member) ?? []), text])
	}
	const base = node.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression
	if (base && ts.isIdentifier(base)) {
		entry.parent = { pkg, className: base.text }
		for (const s of source.statements) {
			if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue
			const importedPkg = PI.exec(s.moduleSpecifier.text)?.[1]
			const named = s.importClause?.namedBindings
			if (!importedPkg || !named || !ts.isNamedImports(named)) continue
			const imported = named.elements.find((el) => el.name.text === base.text)
			if (imported) {
				entry.parent = { pkg: importedPkg, className: (imported.propertyName ?? imported.name).text }
				break
			}
		}
	}
	for (const m of node.members) {
		if (m.name) add(m.name.getText(source), m)
		if (!ts.isConstructorDeclaration(m) || !m.body) continue
		// Fields set in the constructor: `this._retryAttempt = 0`.
		visit(m.body, (n) => {
			if (
				ts.isBinaryExpression(n) &&
				n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isPropertyAccessExpression(n.left) &&
				n.left.expression.kind === ts.SyntaxKind.ThisKeyword
			)
				add(n.left.name.text, n)
		})
	}
	classes.set(name, entry)
}

function memberSource(
	classes: Map<string, ClassSource>,
	pkg: string,
	className: string,
	member: string,
): string | undefined {
	const seen = new Set<string>()
	let current: PiClass | undefined = { pkg, className }
	while (current) {
		const key = classKey(current.pkg, current.className)
		if (seen.has(key)) break
		seen.add(key)
		const own = classes.get(key)?.members.get(member)
		if (own) return [...own].sort().join("\n")
		current = classes.get(key)?.parent
	}
	return undefined
}

/** Compares hooked members; those neither version defines are kimchi's own additions and left out. */
export function compareHooks(hooks: Hook[], pinnedDirs: string[], targetDirs: string[]): ComparedHook[] {
	const pinned = indexClasses(pinnedDirs)
	const target = indexClasses(targetDirs)
	return hooks.flatMap((h): ComparedHook[] => {
		if (!pinned.has(classKey(h.pkg, h.className)))
			return [{ ...h, status: "unknown", problem: `${h.className} is not a class in the pinned Pi packages` }]
		const before = memberSource(pinned, h.pkg, h.className, h.member)
		const after = memberSource(target, h.pkg, h.className, h.member)
		if (before === undefined && after === undefined) return []
		const status: HookStatus = after === undefined ? "missing" : before === after ? "identical" : "changed"
		return [{ ...h, status }]
	})
}

export type HooksPolicy = Record<string, ChangelogDecision & { since?: string }>
export type ClassifiedHook = ComparedHook & { policy?: HooksPolicy[string]; problem?: string }

/** Every changed or missing member needs a decision made for this target. */
export function classifyHooks(
	hooks: ComparedHook[],
	policy: HooksPolicy,
	repoRoot: string,
	range: { from: string; to: string },
): ClassifiedHook[] {
	return hooks.map((h) => {
		if (h.status === "identical" || h.problem) return h
		const d = policy[`${h.className}.${h.member}`]
		const problem =
			decisionProblem(d, "hooks-policy.json", repoRoot) ??
			(d?.since === range.to ? undefined : `decided for ${d?.since ?? "no version"}, decide again for ${range.to}`)
		return { ...h, ...(d ? { policy: d } : {}), ...(problem ? { problem } : {}) }
	})
}
