import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("rg read-only arguments", () => {
	it.each([
		"rg foo",
		"rg -n -g '*.ts' foo",
		"rg -z foo",
		"rg --pretty foo",
		"rg -l foo .",
		"rg --version",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"rg --pre x p",
		"rg --pre=x p",
		"rg --pr=x p",
		"rg --pre-glob '*' p",
		"rg --hostname-bin x p",
		"rg p . --pre=x",
		"rg --version --pre=x",
		"ls; rg --pre=x p",
		"RIPGREP_CONFIG_PATH=x rg foo",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
