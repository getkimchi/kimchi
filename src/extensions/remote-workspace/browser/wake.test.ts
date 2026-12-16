import { describe, expect, it, vi } from "vitest"
import type { RemoteWorkspaceNode } from "../service.js"
import { ConnectError, NOT_READY_MESSAGE } from "../sessions/connect.js"
import {
	canWake,
	HIBERNATED_NOTE,
	STARTING_NOTE,
	WAIT_ROW,
	WAITING_NOTE,
	WAKE_ROW,
	WAKING_NOTE,
	Wakes,
	wakeFailedNote,
	wakeNote,
	wakeRowTitle,
} from "./wake.js"

function node(
	status: RemoteWorkspaceNode["row"]["status"],
	over: Partial<RemoteWorkspaceNode> = {},
): RemoteWorkspaceNode {
	return { row: { id: "ws-1", name: "box", status, sessionCount: "?" }, sessions: [], unreachable: false, ...over }
}

describe("wake copy", () => {
	it("drops the final dots of the reason", () => {
		expect(wakeFailedNote("Authentication failed: 403...")).toBe(
			"Could not resume the workspace: Authentication failed: 403. Press Enter to try again.",
		)
		expect(wakeFailedNote("")).toBe("Could not resume the workspace: . Press Enter to try again.")
	})

	it("offers the wake only for hibernated and starting workspaces", () => {
		expect(canWake(node("hibernated"))).toBe(true)
		expect(canWake(node("starting"))).toBe(true)
		for (const status of ["active", "idle", "failed", "deleting", "terminated"] as const) {
			expect(canWake(node(status))).toBe(false)
		}
	})

	it("uses the starting words for a starting workspace", () => {
		expect(wakeRowTitle(node("hibernated"))).toBe(WAKE_ROW)
		expect(wakeRowTitle(node("starting"))).toBe(WAIT_ROW)
		expect(wakeNote(node("hibernated"), undefined)).toBe(HIBERNATED_NOTE)
		expect(wakeNote(node("starting"), undefined)).toBe(STARTING_NOTE)
		const waking = { kind: "waking" as const, controller: new AbortController() }
		expect(wakeNote(node("hibernated"), waking)).toBe(WAKING_NOTE)
		expect(wakeNote(node("starting"), waking)).toBe(WAITING_NOTE)
		expect(wakeNote(node("starting"), { kind: "failed", reason: "boom" })).toBe(wakeFailedNote("boom"))
	})
})

describe("Wakes", () => {
	async function failedWith(err: unknown) {
		const wakes = new Wakes(() => Promise.reject(err), vi.fn(), vi.fn())
		wakes.start(node("hibernated"))
		await new Promise((r) => setTimeout(r, 0))
		return wakes.get("ws-1")
	}

	it("says try again once when the workspace did not start in time", async () => {
		const state = await failedWith(new ConnectError("not-ready", NOT_READY_MESSAGE))
		expect(state).toEqual({ kind: "failed", reason: "The workspace did not start in time" })
		expect(wakeNote(node("hibernated"), state)).toBe(
			"Could not resume the workspace: The workspace did not start in time. Press Enter to try again.",
		)
	})

	it("keeps the own message of an auth connect error", async () => {
		const state = await failedWith(new ConnectError("auth", "Authentication failed: 403."))
		expect(wakeNote(node("hibernated"), state)).toBe(
			"Could not resume the workspace: Authentication failed: 403. Press Enter to try again.",
		)
	})

	it("reports a non-Error rejection as text", async () => {
		const onChange = vi.fn()
		const wakes = new Wakes(() => Promise.reject("plain text"), vi.fn(), onChange)
		wakes.start(node("hibernated"))
		await new Promise((r) => setTimeout(r, 0))
		expect(wakes.get("ws-1")).toEqual({ kind: "failed", reason: "plain text" })
		expect(onChange).toHaveBeenCalledTimes(1)
	})

	it("aborts every running wake on leaveAll, and forgets failures", async () => {
		const signals: AbortSignal[] = []
		let calls = 0
		const wakes = new Wakes(
			(_n, signal) => {
				signals.push(signal)
				calls++
				return calls === 1 ? new Promise(() => {}) : Promise.reject(new Error("x"))
			},
			vi.fn(),
			vi.fn(),
		)
		wakes.start(node("hibernated"))
		wakes.start(node("starting", { row: { id: "ws-2", name: "b", status: "starting", sessionCount: "?" } }))
		await new Promise((r) => setTimeout(r, 0))
		expect(wakes.get("ws-2")?.kind).toBe("failed")
		wakes.leaveAll()
		expect(signals[0]?.aborted).toBe(true)
		expect(wakes.get("ws-1")).toBeUndefined()
		expect(wakes.get("ws-2")).toBeUndefined()
	})
})
