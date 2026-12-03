import { expect, it, vi } from "vitest"
import { loadPermissionsModule } from "./permissions-loader.js"

const gate = vi.hoisted(() => {
	let open!: () => void
	let entered!: () => void
	const opened = new Promise<void>((r) => {
		open = r
	})
	const reached = new Promise<void>((r) => {
		entered = r
	})
	return { open, opened, entered, reached }
})

vi.mock("../../permissions/escalated-interaction.js", async (importOriginal) => {
	gate.entered()
	await gate.opened
	return importOriginal()
})

it("a second load during the first evaluation gets the fully evaluated module", async () => {
	const first = loadPermissionsModule()
	await gate.reached
	const second = loadPermissionsModule().then((m) => m.getPermissionsExtensionOptions(() => {}))
	gate.open()
	await expect(second).resolves.toBeUndefined()
	await first
})

it("returns the same promise on every call", () => {
	expect(loadPermissionsModule()).toBe(loadPermissionsModule())
})
