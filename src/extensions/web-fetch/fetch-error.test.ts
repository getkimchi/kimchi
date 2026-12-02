import { describe, expect, it } from "vitest"
import { fetchErrorLine, uncheckedAddressLine, uncheckedAddressNotice } from "./fetch-error.js"

describe("fetchErrorLine", () => {
	it.each([
		{
			text: "Error: Blocked: 127.0.0.1 (loopback).\nhint",
			expected: "Blocked: 127.0.0.1 (loopback).",
		},
		{ text: "URL: x\n\nError: y", expected: undefined },
		{ text: "", expected: undefined },
		{ text: "Error: ", expected: "" },
	])("extracts only a leading error line from $text", ({ text, expected }) => {
		expect(fetchErrorLine(text)).toBe(expected)
	})
})

describe("uncheckedAddressNotice", () => {
	it.each([
		{ hosts: undefined, expected: undefined },
		{ hosts: [], expected: undefined },
	])("returns nothing for $hosts", ({ hosts, expected }) => {
		expect(uncheckedAddressNotice(hosts)).toBe(expected)
	})

	it("round-trips through uncheckedAddressLine for one and many hosts", () => {
		for (const hosts of [["a.test"], ["a.test", "b.test"], ["a.test", "b.test", "c.test", "d.test"]]) {
			const notice = uncheckedAddressNotice(hosts)
			expect(uncheckedAddressLine(`URL: x\n${notice}\n\nbody`)).toBe(notice)
		}
	})
})

describe("uncheckedAddressLine", () => {
	it.each([
		{ text: "URL: x\nCache: miss\n\nbody", expected: undefined },
		{ text: "URL: x\n\nWarning: The address of evil.test was not checked.", expected: undefined },
		{ text: "", expected: undefined },
	])("finds no warning in $text", ({ text, expected }) => {
		expect(uncheckedAddressLine(text)).toBe(expected)
	})
})
