import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { restrictedProgramNames } from "../taxonomy.js"
import { specHasRules } from "./args.js"
import { getProgramSpec, TOOL_MODULES } from "./registry.js"

const all = Object.values(TOOL_MODULES).flat()

describe("read-only program registry", () => {
	it("every spec has a non-empty audit", () => {
		for (const s of all) expect(s.audit.trim()).not.toBe("")
	})

	it("every spec accepting unknown values audits them", () => {
		for (const s of all) {
			if (s.acceptUnknown) expect(s.audit).toMatch(/unknown/i)
		}
	})

	it("no name is in two specs", () => {
		const n = all.flatMap((s) => s.names)
		expect(new Set(n).size).toBe(n.length)
	})

	it("no registry name is in RESTRICTED_PROGRAMS or READ_ONLY_SUBCOMMANDS", () => {
		const other = new Set(restrictedProgramNames())
		for (const s of all) for (const n of s.names) expect(other.has(n)).toBe(false)
	})

	it("lists every registry name", () =>
		expect(all.flatMap((s) => s.names).sort()).toMatchInlineSnapshot(`
		[
		  "[",
		  "b3sum",
		  "base64",
		  "basename",
		  "bat",
		  "batcat",
		  "cal",
		  "cat",
		  "cd",
		  "cksum",
		  "cmp",
		  "column",
		  "comm",
		  "cut",
		  "date",
		  "df",
		  "diff",
		  "dirname",
		  "du",
		  "echo",
		  "egrep",
		  "eza",
		  "false",
		  "fd",
		  "fdfind",
		  "fgrep",
		  "file",
		  "find",
		  "findstr",
		  "free",
		  "grep",
		  "head",
		  "hexdump",
		  "hostname",
		  "id",
		  "jq",
		  "ls",
		  "md5",
		  "md5sum",
		  "nl",
		  "od",
		  "popd",
		  "printenv",
		  "printf",
		  "ps",
		  "pushd",
		  "pwd",
		  "readlink",
		  "realpath",
		  "rg",
		  "sha1sum",
		  "sha224sum",
		  "sha256sum",
		  "sha384sum",
		  "sha512sum",
		  "shasum",
		  "sleep",
		  "sort",
		  "stat",
		  "strings",
		  "tac",
		  "tail",
		  "test",
		  "top",
		  "tr",
		  "tree",
		  "true",
		  "tty",
		  "type",
		  "uname",
		  "uniq",
		  "uptime",
		  "wc",
		  "whereis",
		  "which",
		  "who",
		  "whoami",
		  "yq",
		]
	`))

	it("every tool file with rules has a sibling test file", () => {
		for (const [file, specs] of Object.entries(TOOL_MODULES))
			if (specs.some(specHasRules))
				expect(existsSync(fileURLToPath(new URL(`./${file}.test.ts`, import.meta.url)))).toBe(true)
	})

	it("plain.ts holds only rule-less specs", () => {
		for (const s of TOOL_MODULES.plain) expect(specHasRules(s)).toBe(false)
	})

	it("no value letter is also a denied letter", () => {
		for (const s of all)
			for (const l of (s.valueShort ?? "") + (s.attachedValueShort ?? "")) expect(s.denyShort ?? "").not.toContain(l)
	})

	it("tree has no value entries", () => {
		const spec = getProgramSpec("tree")
		expect(spec?.valueShort).toBeUndefined()
		expect(spec?.valueLong).toBeUndefined()
		expect(spec?.attachedValueShort).toBeUndefined()
	})

	it("getProgramSpec ignores prototype keys", () => {
		expect(getProgramSpec("toString")).toBeUndefined()
		expect(getProgramSpec("constructor")).toBeUndefined()
	})
})
