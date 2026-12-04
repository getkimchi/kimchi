/** Focused tests for the workflow's Node selection and command diagnostics. No upgrade commands run. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resolveNode, runResultCommand } from "./workflow-helpers.ts"

let dir: string
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-upgrade-node-"))
})
afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

/** A local executable that reports a version without invoking Node or an upgrade. */
function fakeVersion(name: string, version: string, parent = dir): string {
	const path = join(parent, name)
	writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 })
	return path
}

describe("workflow Node resolution success", () => {
	it("uses PI_UPGRADE_NODE when it names a Node 22+ binary", () => {
		const node = fakeVersion("custom-node", "v22.14.0")

		expect(resolveNode({ ...process.env, PI_UPGRADE_NODE: node })).toBe(node)
	})

	it("defaults to node from PATH", () => {
		const bin = join(dir, "bin")
		mkdirSync(bin)
		const node = fakeVersion("node", "v22.0.0", bin)
		const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin }
		env.PI_UPGRADE_NODE = undefined

		expect(resolveNode(env)).toBe("node")
		expect(readFileSync(node, "utf8")).toContain("#!/bin/sh")
	})
})

describe("workflow Node resolution errors", () => {
	it("rejects a binary older than Node 22", () => {
		const node = fakeVersion("old-node", "v20.19.1")

		expect(() => resolveNode({ ...process.env, PI_UPGRADE_NODE: node })).toThrow(
			/PI_UPGRADE_NODE.*is not Node 22\+[\s\S]*v20\.19\.1/,
		)
	})

	it("rejects a binary that does not report a Node version", () => {
		const node = fakeVersion("not-node", "kimchi 1.0.0")

		expect(() => resolveNode({ ...process.env, PI_UPGRADE_NODE: node })).toThrow(
			/is not Node 22\+[\s\S]*kimchi 1\.0\.0/,
		)
	})
})

describe("workflow command errors", () => {
	it("includes stdout and stderr when a tolerated exit writes no result", () => {
		const resultPath = join(dir, "surface.json")
		const script = [
			"console.log('checking upstream surface')",
			"console.error('Error: Unknown option: --target')",
			"process.exit(1)",
		].join(";")

		try {
			runResultCommand(resolveNode(), ["-e", script], {
				cwd: dir,
				label: "surface gate",
				resultPath,
				okExit: [0, 1],
			})
			expect.unreachable("the missing result must fail")
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			expect(message).toContain(`surface gate exited 1 without writing a new ${resultPath}`)
			expect(message).toContain("checking upstream surface")
			expect(message).toContain("Error: Unknown option: --target")
		}
	})
})

describe("workflow command wiring", () => {
	it("never uses the current executable to run workflow scripts", () => {
		for (const name of ["pi-upgrade.workflow.ts", "workflow-helpers.ts"]) {
			const source = readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8")
			expect(source).not.toContain("process.execPath")
		}
	})
})
