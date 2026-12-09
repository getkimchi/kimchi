import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { assertDapProjectTrusted, DapProjectTrustError, isDapProjectTrusted } from "./project-trust.js"

const PROJECT = join("/private", "tmp", "kimchi-dap-trust")

beforeEach(() => {
	resetProjectScopeTrustForTests()
})

afterEach(() => {
	resetProjectScopeTrustForTests()
})

describe("DAP project trust", () => {
	it("fails closed for an unrecorded cwd", () => {
		expect(isDapProjectTrusted(PROJECT)).toBe(false)
		expect(() => assertDapProjectTrusted(PROJECT)).toThrowError(new DapProjectTrustError())
	})

	it("permits a trusted cwd", () => {
		setProjectScopeTrusted(PROJECT, true)
		expect(isDapProjectTrusted(PROJECT)).toBe(true)
		expect(() => assertDapProjectTrusted(PROJECT)).not.toThrow()
	})

	it("denies the same cwd after trust is revoked", () => {
		setProjectScopeTrusted(PROJECT, true)
		expect(() => assertDapProjectTrusted(PROJECT)).not.toThrow()
		setProjectScopeTrusted(PROJECT, false)
		expect(isDapProjectTrusted(PROJECT)).toBe(false)
		expect(() => assertDapProjectTrusted(PROJECT)).toThrowError(new DapProjectTrustError())
	})
})
