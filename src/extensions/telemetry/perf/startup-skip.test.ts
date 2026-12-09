import { describe, expect, it } from "vitest"
import { normalizeResumeIdArgs } from "../../../cli-args.js"
import { opensResumePicker, shouldSkipStartupLoad } from "./startup-skip.js"

const UUID = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"

describe("opensResumePicker", () => {
	it.each([[["--resume"]], [["-r"]], [["-r", "fix the bug"]]])("true for %j", (args) => {
		expect(opensResumePicker(args)).toBe(true)
	})

	it.each([[["--session", UUID]], [["--continue"]], [["-c"]], [[]]])("false for %j", (args) => {
		expect(opensResumePicker(args)).toBe(false)
	})

	it("false for a session id after the real normalizer", () => {
		expect(opensResumePicker(normalizeResumeIdArgs(["--resume", UUID]))).toBe(false)
		expect(opensResumePicker(normalizeResumeIdArgs([`--resume=${UUID}`]))).toBe(false)
	})

	it("true for a non-id value after the real normalizer", () => {
		expect(opensResumePicker(normalizeResumeIdArgs(["-r", "fix the bug"]))).toBe(true)
	})
})

describe("shouldSkipStartupLoad", () => {
	it("skips after the wizard", () => {
		expect(shouldSkipStartupLoad({ wizardRan: true, args: [] })).toBe(true)
	})
	it("skips when the resume picker opens", () => {
		expect(shouldSkipStartupLoad({ wizardRan: false, args: ["--resume"] })).toBe(true)
	})
	it("does not skip for an explicit session id", () => {
		expect(shouldSkipStartupLoad({ wizardRan: false, args: ["--session", UUID] })).toBe(false)
	})
	it("does not skip for --continue", () => {
		expect(shouldSkipStartupLoad({ wizardRan: false, args: ["--continue"] })).toBe(false)
	})
})
