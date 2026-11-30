import { afterEach, describe, expect, it } from "vitest"
import { resetBackgroundRunsPermittedForTest, setBackgroundRunsPermitted } from "../bash-background/session-policy.js"
import { canWakeForegroundCompletionAfterTurn } from "./foreground-continuation.js"

afterEach(() => resetBackgroundRunsPermittedForTest())

describe("canWakeForegroundCompletionAfterTurn", () => {
	it("always allows the interactive TUI", () => {
		expect(canWakeForegroundCompletionAfterTurn({ mode: "tui" })).toBe(true)
	})

	it("allows only opted-in ACP clients, gated by the established process policy", () => {
		expect(canWakeForegroundCompletionAfterTurn({ mode: "rpc" })).toBe(false)
		setBackgroundRunsPermitted(true)
		expect(canWakeForegroundCompletionAfterTurn({ mode: "rpc" })).toBe(true)
		setBackgroundRunsPermitted(false)
		expect(canWakeForegroundCompletionAfterTurn({ mode: "rpc" })).toBe(false)
	})

	it("does not leak ACP's opt-in into print or json sessions", () => {
		setBackgroundRunsPermitted(true)
		expect(canWakeForegroundCompletionAfterTurn({ mode: "print" })).toBe(false)
		expect(canWakeForegroundCompletionAfterTurn({ mode: "json" })).toBe(false)
	})
})
