import { describe, expect, it } from "vitest"
import type { Node } from "web-tree-sitter"
import type { Draft, ParsedBash, Stage, Word } from "./bash-model.js"
import { parseBash, withBashTree } from "./bash-parser.js"
import { cookWord, isBraceForm } from "./bash-words.js"

function nestedBody(body: Node): Draft<ParsedBash> {
	return {
		statements: [{ stages: [], source: body.text, next: "" }],
		assignments: [],
	}
}

function cookAt(command: string, select: (root: Node) => Node | null): Word | null {
	return withBashTree(command, (root) => {
		const node = select(root)
		if (!node) throw new Error(`test node not found in ${root.toString()}`)
		return cookWord(node, nestedBody)
	})
}

function cook(source: string): Word | null {
	return cookAt(`echo ${source}`, (root) => root.firstNamedChild?.childrenForFieldName("argument").at(-1) ?? null)
}

function commandStage(command: string): Extract<Stage, { kind: "command" }> {
	const parsed = parseBash(command)
	const stage = parsed?.statements[0]?.stages[0]
	if (stage?.kind !== "command") throw new Error(`expected a command stage for ${command}`)
	return stage
}

describe("cookWord cooking", () => {
	it.each([
		[String.raw`a\ b`, "a b"],
		["'c d'", "c d"],
		['"e f"', "e f"],
		["\"a\"'b'c", "abc"],
		[String.raw`\$x`, "$x"],
		[String.raw`"\$x"`, "$x"],
	])("cooks %s to %j", (source, text) => {
		expect(cook(source)).toMatchObject({ text, unknown: false })
	})

	it("keeps a literal dollar before the closing quote", () => {
		expect(cook('"a$"')).toMatchObject({ text: "a$", unknown: false })
	})

	it("keeps a literal dollar followed by whitespace", () => {
		expect(cook('"a$ b"')).toMatchObject({ text: "a$ b", unknown: false })
	})

	it("keeps a trailing literal dollar in a concatenation", () => {
		expect(commandStage("rg foo$ f").words[1]).toMatchObject({ text: "foo$", unknown: false })
	})

	it("cooks a quoted newline literally", () => {
		expect(cook('"a\nb"')).toMatchObject({ text: "a\nb" })
	})

	it("removes a backslash-newline pair", () => {
		expect(commandStage("ls \\\n-la").words.map((word) => word.text)).toEqual(["ls", "-la"])
	})
})

describe("cookWord unknown values", () => {
	it.each(["$x", "${x}", "${x:-y}", '"$x"', "$(x)", "`x`"])("marks %s unknown", (source) => {
		expect(cook(source)?.unknown).toBe(true)
	})

	it.each([
		"${#x}",
		"${x-default}",
		"${x:+alternate}",
		"${x#prefix}",
		"${x%%suffix}",
		"${x//old/new}",
		"${x^^}",
	])("keeps reviewed parameter operator %s unknown instead of refusing it", (source) => {
		expect(cook(source)?.unknown).toBe(true)
	})

	it.each(["$'A'", "plain", "<(ls)"])("keeps %s known", (source) => {
		expect(cook(source)?.unknown).toBe(false)
	})

	it("decodes a known ANSI-C literal", () => {
		expect(cook("$'A'")).toMatchObject({ text: "A", unknown: false })
	})

	it("decodes an ANSI-C tab", () => {
		expect(cook(String.raw`$'a\tb'`)).toMatchObject({ text: "a\tb", unknown: false })
	})
})

// Expected values were taken from bash 4.4 and 5.2.
describe("cookWord ANSI-C escapes", () => {
	it.each([
		[String.raw`$'\x72m'`, "rm"],
		[String.raw`$'r\x6d'`, "rm"],
		[String.raw`$'\x2d'`, "-"],
		[String.raw`$'\162m'`, "rm"],
		[String.raw`$'\1234'`, "S4"],
		[String.raw`$'\'\"\?\\'`, `'"?\\`],
		[String.raw`$'\q'`, String.raw`\q`],
		[String.raw`$'\x'`, String.raw`\x`],
		[String.raw`$'\xZ'`, String.raw`\xZ`],
		[String.raw`$'\u'`, String.raw`\u`],
		[String.raw`$'\c'`, String.raw`\c`],
	])("decodes %s to %j as a known value", (source, text) => {
		expect(cook(source)).toMatchObject({ text, unknown: false, quoted: true })
	})

	it.each([
		[String.raw`$'\u0072m'`, "rm"],
		[String.raw`$'\U00000072m'`, "rm"],
	])("decodes %s to %j but keeps it unknown, because bash 3.2 keeps it literal", (source, text) => {
		expect(cook(source)).toMatchObject({ text, unknown: true })
	})

	it.each([
		[String.raw`$'\a\b\e\E\f\r\v'`, "\u0007\b\u001b\u001b\f\r\v"],
		[String.raw`$'\cA\c?'`, "\u0001\u007f"],
		[String.raw`$'\x01'`, "\u0001"],
	])("decodes control escapes in %s and marks them unknown", (source, text) => {
		expect(cook(source)).toMatchObject({ text, unknown: true })
	})

	it.each([
		String.raw`$'\xe9'`,
		String.raw`$'\351'`,
		String.raw`$'\u00e9'`,
	])("marks the locale-dependent byte %s unknown", (source) => {
		expect(cook(source)?.unknown).toBe(true)
	})

	it.each([
		[String.raw`$'r\0m'`, "r"],
		[String.raw`$'r\x00m'`, "r"],
		[String.raw`$'r\c@m'`, "r"],
	])("ends %s at the NUL byte like bash", (source, text) => {
		expect(cook(source)).toMatchObject({ text })
	})

	it("ends only the ANSI-C part at a NUL byte in a concatenation", () => {
		expect(cook(String.raw`$'r\0m'x`)).toMatchObject({ text: "rx" })
	})

	it("decodes an escaped program name in command position", () => {
		expect(commandStage(String.raw`$'\x72m' -rf /`).words[0]).toMatchObject({ text: "rm", unknown: false })
		expect(commandStage(String.raw`r$'\x6d' -rf /`).words[0]).toMatchObject({ text: "rm", unknown: false })
	})

	it("gives input process substitution a path and marker", () => {
		expect(cook("<(ls)")).toMatchObject({ text: "/dev/fd/63", procSubst: true, unknown: false })
	})

	it.each(["$#", "$1", "$@", "$?", "$$"])("marks special expansion %s unknown", (source) => {
		expect(cook(source)?.unknown).toBe(true)
	})

	it("keeps combined expansion and glob flags on one concatenated word", () => {
		expect(cook("$X*")).toMatchObject({ text: "$X*", unknown: true, globs: true })
	})

	it.each([
		"$",
		"foo$",
		"'foo$'",
		'"foo$"',
		'"$"',
		"'$X'",
		"$'foo$'",
		'"a$"',
	])("keeps literal dollar text in %s known", (source) => {
		expect(cook(source)?.unknown).toBe(false)
	})
})

describe("cookWord locale quotes", () => {
	it.each([
		['$"literal"', "literal"],
		['c$"at"', "cat"],
		['$"a;b"', "a;b"],
		['-$"o"', "-o"],
		['$"-"o', "-o"],
		['x$""', "x"],
		[String.raw`\$"-o"`, "$-o"],
		[String.raw`\\$"-o"`, String.raw`\-o`],
	])("cooks %s as locale-aware literal text %j", (source, text) => {
		expect(commandStage(`echo ${source}`).words[1]).toMatchObject({ text, unknown: false })
	})

	it("uses normal expansion rules inside locale quotes", () => {
		expect(commandStage('echo $"foo$X"').words[1]).toMatchObject({ unknown: true, quoted: true })
	})

	it("keeps an expansion before a locale quote unknown", () => {
		expect(cook('$$"-o"')?.unknown).toBe(true)
	})

	it("keeps a locale-quoted semicolon in one word", () => {
		expect(commandStage('echo $"a;b"').words).toHaveLength(2)
	})
})

describe("cookWord quoted flag", () => {
	it.each([
		['"$(x)"', true],
		["$(x)", false],
		['a"$(x)"', false],
	])("sets quoted for %s to %s", (source, quoted) => {
		expect(cook(source)).toMatchObject({ quoted, unknown: true })
	})
})

describe("cookWord glob detection", () => {
	it.each(["*.ts", "?", "[ab]", "[-]ox", "src/a[bc].txt"])("marks %s as a glob", (source) => {
		expect(cook(source)).toMatchObject({ text: source, globs: true })
	})

	it.each([
		'"*.ts"',
		String.raw`\*`,
		"'[ab]'",
		String.raw`\[ab]`,
	])("does not mark quoted or escaped glob %s", (source) => {
		expect(cook(source)?.globs).toBe(false)
	})

	it("does not expose single-bracket test contents as glob words", () => {
		expect(parseBash("[ -f x ]")?.statements[0]?.stages[0]).toMatchObject({
			kind: "complex",
			inner: { statements: [] },
		})
	})

	it("does not expose test expression contents as simple-command words", () => {
		const parsed = parseBash("[[ -f x ]]")
		expect(parsed?.statements[0]?.stages[0]).toMatchObject({ kind: "complex", inner: { statements: [] } })
	})
})

describe("brace detection and cooking", () => {
	it.each([
		["{a,b}", 0, true],
		["{a..c}", 0, true],
		["x{a,b}y", 1, true],
		["a{2,3}", 1, true],
		["{}", 0, false],
		["{a}", 0, false],
	])("isBraceForm(%s, %s) is %s", (text, openIndex, expected) => {
		expect(isBraceForm(text, openIndex)).toBe(expected)
	})

	it.each([
		"{a,b}",
		"{1..3}",
		"a{b,c}d",
		"{a..c}",
		"x{a,b}y",
		"a{2,3}",
		"{{a,b}}",
		"{x,{a}}",
	])("marks unquoted brace form %s without changing its text", (source) => {
		expect(cook(source)).toMatchObject({ text: source, brace: true })
	})

	it.each([
		"'{a,b}'",
		'"{a,b}"',
		String.raw`\{a,b}`,
		"$'{a,b}'",
		String.raw`$'x\'y{a,b}'`,
		String.raw`\$'{a,b}'`,
		"{}",
		"{a}",
		"{{a}}",
		"${X}",
	])("does not mark non-brace form %s", (source) => {
		expect(cook(source)?.brace).toBe(false)
	})

	it("keeps NBSP inside a brace word", () => {
		expect(cook("{--pre=sh,\u00a0}")).toMatchObject({ text: "{--pre=sh,\u00a0}", brace: true })
	})

	it("finds a brace after an ANSI-C quoted apostrophe", () => {
		expect(commandStage(String.raw`rg $'x\'y' {--pre=bash,z} input`).words[2]).toMatchObject({
			text: "{--pre=bash,z}",
			brace: true,
		})
	})

	it("tracks an ANSI-C quote inside a brace candidate", () => {
		expect(cook(String.raw`{x,$'y\'z'}`)).toMatchObject({ text: "{x,y'z}", brace: true })
	})

	it("recognizes ANSI-C quotes after an escaped backslash", () => {
		expect(commandStage(String.raw`\\$'x\'y' {a,b}`).words[1]).toMatchObject({ text: "{a,b}", brace: true })
	})

	it("keeps an escaped dollar separate from an unquoted brace", () => {
		expect(cook(String.raw`\${a,b}`)).toMatchObject({ text: "${a,b}", brace: true, unknown: false })
	})

	it("does not mark exec's empty braces", () => {
		expect(commandStage(String.raw`find . -exec x {} \;`).words.every((word) => !word.brace)).toBe(true)
	})

	it("does not decode locale quotes while finding braces", () => {
		expect(commandStage('$"rm" {a,b}').words[1]).toMatchObject({ text: "{a,b}", brace: true })
	})
})

describe("cookWord nested bodies", () => {
	it("keeps two quoted substitutions in source order", () => {
		const word = cook('"$(a)$(b)"')
		expect(word?.nested.map((body) => body.statements[0]?.source)).toEqual(["$(a)", "$(b)"])
	})

	it("finds a substitution inside parameter expansion", () => {
		const word = cook('"${x:-$(y)}"')
		expect(word?.nested).toHaveLength(1)
		expect(word?.nested[0]?.statements[0]?.source).toBe("$(y)")
	})

	it("puts a heredoc substitution on the redirect target", () => {
		const redirect = commandStage("cat <<EOF\n$(id)\nEOF").redirects[0]
		expect(redirect?.op).toBe("<<")
		expect(redirect?.target?.nested).toHaveLength(1)
	})

	it("finds a substitution followed by a literal path", () => {
		expect(cook('"$(git rev-parse --show-toplevel)/x"')?.nested).toHaveLength(1)
	})

	it.each(["'$(x)'", "$"])("does not create a nested body for %s", (source) => {
		expect(cook(source)?.nested).toEqual([])
	})

	it.each([
		String.raw`echo \$(x)`,
		"echo $ (x)",
	])("rejects invalid parenthesis syntax without substitution in %s", (command) => {
		expect(parseBash(command)).toBeNull()
	})
})

describe("cookWord refuses unsupported grammar", () => {
	it.each(["`echo \\`date\\``", "$((1+2))", ">(cat)"])("returns null for %s", (source) => {
		expect(cook(source)).toBeNull()
	})

	it.each([
		"${x@P}",
		"${!ref}",
		"${s:x}",
		"${GIT_DIR:=/tmp/example}",
		"${GIT_SSH_COMMAND:=evil}",
		"${x=assigned}",
		"${x[0]}",
		"${x@Q}",
	])("fails closed for unreviewed parameter operator %s", (source) => {
		expect(cook(source)).toBeNull()
	})
})

describe("cookWord refuses substitutions the grammar leaves unparsed", () => {
	it.each([
		"${X:-`touch p`}",
		'"${X:-`touch p`}"',
		"${X:+`touch p`}",
		"${X:?`touch p`}",
		"${X/a/`touch p`}",
		"${X#`touch p`}",
		"${X:-${Y:-`touch p`}}",
		"${X:-<(touch p)}",
		"${X:->(touch p)}",
		'"${X:-a\\"`touch p`\\"}"',
		"${X:-\\`touch p\\`}",
		"${Z:-x$[Y]y}",
		'"${Z:+$[Y]}"',
	])("returns null for %s", (source) => {
		expect(cook(source)).toBeNull()
	})

	it("refuses a backtick inside a multi-word operator value", () => {
		expect(parseBash("echo ${X:+a b `touch p`}")).toBeNull()
	})

	it("exposes a backtick inside a quoted operator word as a nested body", () => {
		expect(cook('${X:-"`touch p`"}')?.nested).toHaveLength(1)
	})

	it("still cooks a parsed substitution and a plain default value", () => {
		expect(cook('"${X:-$(y)}"')?.nested).toHaveLength(1)
		expect(cook("${X:-plain}")).toMatchObject({ unknown: true, nested: [] })
	})
})

describe("heredoc bodies", () => {
	it.each([
		"cat <<EOF\n`id`\nEOF",
		"cat <<-EOF\n\t`id`\n\tEOF",
		"cat <<EOF\n${X:-`id`}\nEOF",
	])("refuses a backtick in an unquoted heredoc: %s", (command) => {
		expect(parseBash(command)).toBeNull()
	})

	it.each([
		["a locale-quoted delimiter", 'cat <<$"EOF"\nx\nEOF\nsudo id\n$"EOF"'],
		["an ANSI-C quoted delimiter", "cat <<$'EOF'\nx\nEOF\nsudo id\n$'EOF'"],
		["a delimiter joined by backslash-newline", "cat <<EOF\nx\nEO\\\nF\nsudo id\nEOF"],
	])("refuses a heredoc whose end bash finds earlier: %s", (_name, command) => {
		expect(parseBash(command)).toBeNull()
	})

	it.each([
		"cat <<'EOF'\n`id` $(id)\nEOF",
		'cat <<"EOF"\n`id` $(id)\nEOF',
		"cat <<\\EOF\n`id` $(id)\nEOF",
	])("keeps a quoted heredoc literal: %s", (command) => {
		expect(commandStage(command).redirects[0]?.target).toMatchObject({ text: "`id` $(id)\n", nested: [] })
	})

	it("keeps text between parsed parts of an unquoted heredoc", () => {
		const target = commandStage("cat <<EOF\nbefore $(id) after\nEOF").redirects[0]?.target
		expect(target?.text).toBe("before $(id) after\n")
		expect(target?.nested).toHaveLength(1)
	})
})

describe("legacy scan cases retain their meaning", () => {
	it.each([
		["x#", "x#"],
		["a#b", "a#b"],
		[String.raw`\#`, "#"],
	])("keeps non-comment hash text in %s", (source, text) => {
		expect(cook(source)?.text).toBe(text)
	})

	it("keeps a hash inside single quotes", () => {
		expect(cook("'a # b'")?.text).toBe("a # b")
	})

	it("cooks a quoted concatenation with parameter text preserved", () => {
		expect(cook('"$"rm')).toMatchObject({ text: "$rm", unknown: false })
	})

	it("cooks npm's quoted literal without expansion flags", () => {
		expect(commandStage('npm audit "signatures"').words[2]).toMatchObject({
			text: "signatures",
			unknown: false,
			globs: false,
			brace: false,
		})
	})

	it("uses typed flags instead of leaking private-use marker characters", () => {
		for (const source of ["{a,b}", "$X", "[a]"]) {
			const word = cook(source)
			expect(word?.text).not.toMatch(/[\uE000-\uF8FF]/)
		}
	})
})
