import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("yq read-only arguments", () => {
	it.each([
		"yq '.a' f.yaml",
		"yq -o json '.a' f.yaml",
		"yq -ojson '.a' f.yaml",
		"yq -P '.' f.yaml",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"yq -i '.x=1' f",
		"yq -i=true '.x' f",
		"yq -Pi '.x' f",
		"yq --inplace '.x' f",
		"yq --in-place '.x' f",
		"yq -s '.a' f",
		"yq --split-exp '.a' f",
		"yq --split-exp-file x f",
		"yq --security-enable-system-operator -n 'system(\"x\")'",
		"yq --security-enable=x",
		"yq '.a' f -i",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})

describe("yq flags after --", () => {
	it.each([
		"yq -f -- -i '.a = 2' y.yaml",
		"yq --front-matter -- -i x",
		"yq --lua-prefix -- -i x",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})

describe("yq value options", () => {
	it.each([
		"yq -f extract '.a' f.md",
		"yq -I 4 '.a' y.yaml",
		"yq --input-format json '.a' f",
		// Real yq rejects -i as an indent value and writes nothing.
		"yq -I -i '.a' f",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each(["yq -f process -i '.a=1' f", "yq -I 2 -i '.a=1' f"])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	it("allows a front-matter mode and an expression file", () => {
		expect(isReadOnlyBashCommand("yq --front-matter extract '.a' f.md")).toBe(true)
		expect(isReadOnlyBashCommand("yq --from-file expr.yq f.yaml")).toBe(true)
	})

	// The Python yq passes -f to jq and still reads -i after it.
	it.each([
		"yq -y -f -i filter.jq f.yaml",
		"yq -y -f -i <(echo .a) f.yaml",
		"yq --from-file -i f.jq f.yaml",
		"yq --from-file -Pi f.jq f.yaml",
		"yq -f --in-place f.jq f.yaml",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
