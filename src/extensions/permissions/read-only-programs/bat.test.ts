import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("bat read-only arguments", () => {
	it.each([
		"bat f",
		"bat -n --style=plain f",
		"bat --paging=never f",
		"bat ./cache",
		"batcat f",
		"batcat -n --style=plain f",
		"batcat --paging=never f",
		"batcat ./cache",
		"batcat --version",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"bat --pager x f",
		"bat --pager=x f",
		"bat --pag=x f",
		"bat cache --build",
		"bat cache --clear",
		"bat -n cache --build",
		"bat --generate-config-file",
		"batcat --pager x f",
		"BAT_PAGER=x bat f",
		"BAT_CONFIG_PATH=x bat f",
		"BAT_CONFIG_DIR=x bat f",
		"BAT_OPTS=x bat f",
		"BAT_PAGER=x cat f",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	it("rejects bat f cache (documented false positive)", () => {
		expect(isReadOnlyBashCommand("bat f cache")).toBe(false)
	})

	it.each(["bat --lessopen f", "batcat --lessopen f", "bat --lesso f"])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	it.each(["bat --no-lessopen f", "bat --paging=never f"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})
})
