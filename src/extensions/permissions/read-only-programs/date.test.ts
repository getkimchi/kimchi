import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("date read-only arguments", () => {
	it.each([
		"date",
		"date +%s",
		"date -u +%F",
		"date -r f",
		"date -j -f %Y 2020 +%s",
		"date -d yesterday",
		"date -v+1d +%F",
		"date -Iseconds",
		"date --utc",
		"date --iso-8601=seconds",
		"date --date=yesterday",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"date -s 2020-01-01",
		"date --set=x",
		"date 0101120026",
		"date 0101120026 -j",
		"date -f %s 1",
		"date 1 -j -f %s",
		"date -X",
		"date --se=x",
		"date --da=yesterday",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
