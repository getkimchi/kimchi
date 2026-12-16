import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { readWorkspaceFile } from "./workspace-file.js"

let dir: string

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wizard-workspace-file-"))
})

afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

function writeFile(content: string): void {
	writeFileSync(join(dir, "kimchi_workspace.yaml"), content)
}

describe("readWorkspaceFile", () => {
	it("is none when there is no file", () => {
		expect(readWorkspaceFile(dir)).toEqual({ status: "none" })
	})

	it("is none when the file sets no section", () => {
		writeFile("{}\n")
		expect(readWorkspaceFile(dir)).toEqual({ status: "none" })
	})

	it("returns every section of a valid file as the spec", () => {
		writeFile(
			[
				"resources:",
				'  cpu: "500m"',
				"dependencies:",
				"  - jq",
				"egressPolicy:",
				"  denyByDefault: true",
				"  allowed:",
				"    - github.com:443",
			].join("\n"),
		)
		expect(readWorkspaceFile(dir)).toEqual({
			status: "found",
			spec: {
				resources: { cpu: "500m" },
				dependencies: ["jq"],
				egressPolicy: { denyByDefault: true, allowed: ["github.com:443"] },
			},
		})
	})

	it("is invalid, naming the file, when the YAML does not parse", () => {
		writeFile("resources: [\n")
		const state = readWorkspaceFile(dir)
		expect(state.status).toBe("invalid")
		expect(state.status === "invalid" && state.message).toContain("kimchi_workspace.yaml")
	})

	it("is invalid, naming the file and the field, when a value breaks the rules", () => {
		writeFile('resources:\n  cpu: "lots"\n')
		const state = readWorkspaceFile(dir)
		expect(state.status).toBe("invalid")
		expect(state.status === "invalid" && state.message).toMatch(/cpu.*kimchi_workspace\.yaml/)
	})
})
