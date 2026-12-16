import { afterEach, describe, expect, it, vi } from "vitest"

const { osTypeMock } = vi.hoisted(() => ({ osTypeMock: vi.fn() }))
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof NodeOs>()
	return { ...actual, default: { ...actual, type: osTypeMock } }
})

import type * as NodeOs from "node:os"
import { isRemoteWorkspaceAvailable } from "./availability.js"

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("isRemoteWorkspaceAvailable", () => {
	it.each(["Linux", "Darwin"])("is available on %s", (os) => {
		osTypeMock.mockReturnValue(os)
		vi.stubEnv("KIMCHI_SANDBOX", "")
		expect(isRemoteWorkspaceAvailable()).toBe(true)
	})

	it("is not available on Windows", () => {
		osTypeMock.mockReturnValue("Windows_NT")
		vi.stubEnv("KIMCHI_SANDBOX", "")
		expect(isRemoteWorkspaceAvailable()).toBe(false)
	})

	it("is not available inside a sandbox workspace", () => {
		osTypeMock.mockReturnValue("Linux")
		vi.stubEnv("KIMCHI_SANDBOX", "1")
		expect(isRemoteWorkspaceAvailable()).toBe(false)
	})
})
