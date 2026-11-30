import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, it, vi } from "vitest"
import { choosePreference, updateSettings } from "./settings.js"

it("coordinates a first-use question across processes and respects an explicit choice during the dialog", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-preference-"))
	const path = join(dir, "session-messages.json")
	const module = new URL("./settings.ts", import.meta.url).href
	const child = promisify(execFile)(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			`
		import { existsSync, writeFileSync } from "node:fs"
		import { setTimeout } from "node:timers/promises"
		import { choosePreference } from ${JSON.stringify(module)}
		const path = process.argv[1]
		const result = await choosePreference(path, async () => {
			writeFileSync(path + ".asked", "ready")
			while (!existsSync(path + ".answer")) await setTimeout(10)
			return false
		})
		console.log(JSON.stringify(result))
	`,
			path,
		],
		{ timeout: 10_000 },
	)
	try {
		await vi.waitFor(() => expect(readFileSync(`${path}.asked`, "utf8")).toBe("ready"))
		const confirm = vi.fn(async () => false)
		const second = choosePreference(path, confirm)
		await Promise.all([updateSettings(path, { limit: 3 }), updateSettings(path, { enabled: true })])
		expect(await second).toEqual({ enabled: true, asked: false })
		expect(confirm).not.toHaveBeenCalled()
		writeFileSync(`${path}.answer`, "done")
		expect(JSON.parse((await child).stdout)).toEqual({ enabled: true, asked: true })
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ enabled: true, limit: 3 })
	} finally {
		writeFileSync(`${path}.answer`, "done")
		try {
			await child
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}
})
