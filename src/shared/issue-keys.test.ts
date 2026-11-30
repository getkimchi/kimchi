import { describe, expect, it } from "vitest"
import { branchIssueKeys, isIssueKey, MAX_PULL_REQUEST_ISSUE_KEYS, savedBranchIssueKeys } from "./issue-keys.js"

describe("issue keys in a branch name", () => {
	const project = (length: number) => `A${"B".repeat(length - 1)}`
	const number = (length: number) => "9".repeat(length)

	it.each([
		["finds no key without an issue number", "main", []],
		["ignores tracker wording without an issue number", "feature/add-issue", []],
		["normalizes a fully lowercase key", "feat/eng-123-x", ["ENG-123"]],
		["rejects a one-character lowercase project", "feat/a-123-x", []],
		["rejects a key followed by a letter", "ENG-123abc", []],
		["rejects a key starting after a letter", "xENG-123", []],
		["rejects a key starting after a digit", "1ABC-123", []],
		["rejects a key starting after an underscore", "_ENG-123", []],
		["rejects a key followed by an underscore", "ENG-123_fix", []],
		["finds an uppercase key followed by a slug", "feature/ENG-123-add-issue", ["ENG-123"]],
		["finds an uppercase key in its own path segment", "feature/ABC-123", ["ABC-123"]],
		["deduplicates repeated uppercase keys", "ABC-123/ABC-123-follow-up", ["ABC-123"]],
		["deduplicates lowercase and uppercase forms", "feature/abc-123/ABC-123/abc-123", ["ABC-123"]],
		["finds adjacent keys", "ABC-1-ABC-2", ["ABC-1", "ABC-2"]],
		["finds keys across path segments", "release/ABC-12/DEF-3", ["ABC-12", "DEF-3"]],
		["starts a key after a nonnumeric word", "AB-CD-1", ["CD-1"]],
		["treats non-ASCII characters as separators", "éABC-12é", ["ABC-12"]],
		["treats non-ASCII characters as separators around lowercase keys", "éeng-12é", ["ENG-12"]],
		["normalizes lowercase projects with underscores and digits", "my_proj2-10", ["MY_PROJ2-10"]],
		["accepts uppercase projects with underscores and digits", "A_1-9", ["A_1-9"]],
		["rejects a one-character uppercase project", "A-1", []],
		["rejects a zero issue number", "ABC-0", []],
		["rejects an issue number with a leading zero", "ABC-012", []],
		["accepts a 16-digit issue number", `ABC-${number(16)}`, [`ABC-${number(16)}`]],
		["rejects a 17-digit issue number", `ABC-${number(17)}`, []],
		["accepts a 255-character project", `${project(255)}-1`, [`${project(255)}-1`]],
		["rejects a 256-character project", `${project(256)}-1`, []],
		["rejects an initially capitalized mixed-case project", "Eng-123", []],
		["rejects a trailing uppercase letter in a lowercase project", "ABc-123", []],
		["rejects uppercase letters inside a lowercase project", "eNG-123", []],
	])("%s: %s", (_name, input, keys) => {
		expect(branchIssueKeys(input)).toEqual(keys)
	})
})

describe("a canonical issue key", () => {
	it.each(["AB-1", "ABC-123", "A_1-9", `A${"B".repeat(254)}-1`, `ABC-${"9".repeat(16)}`])("accepts %s", (key) => {
		expect(isIssueKey(key)).toBe(true)
	})
	it.each([
		"",
		"ABC",
		"A-1",
		"abc-1",
		"1BC-1",
		"_BC-1",
		"ABC-0",
		"ABC-01",
		"ABC-1-2",
		"ABC-1 ",
		" ABC-1",
		"ABC-",
		"-1",
		`A${"B".repeat(255)}-1`,
		`ABC-${"9".repeat(17)}`,
		"ABÇ-1",
	])("refuses %j", (text) => {
		expect(isIssueKey(text)).toBe(false)
	})
})

describe("saved branch keys", () => {
	it.each([
		["valid keys", ["ABC-1", "DEF-2"], ["ABC-1", "DEF-2"]],
		["no keys", [], []],
		["a missing list", undefined, []],
		["a list with a malformed key", ["ABC-1", "abc-2"], []],
		["a list with a non-text key", ["ABC-1", 2], []],
		["too many keys", Array.from({ length: MAX_PULL_REQUEST_ISSUE_KEYS + 1 }, (_, i) => `ABC-${i + 1}`), []],
	])("reads %s", (_case, saved, keys) => {
		expect(savedBranchIssueKeys(saved)).toEqual(keys)
	})
})
