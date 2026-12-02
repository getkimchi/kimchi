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
