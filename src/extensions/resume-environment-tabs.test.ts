import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { stubAccount } from "./__mocks__/account.js"
import { EnvironmentTabs } from "./resume-environment-tabs.js"

const LEFT = "\x1b[D"
const RIGHT = "\x1b[C"
const UP = "\x1b[A"
const DOWN = "\x1b[B"

describe("Local/Remote tabs in /resume", () => {
	let restore = () => {}
	beforeEach(() => {
		restore = stubAccount("many")
	})
	afterEach(() => restore())

	it("starts on Local", () => {
		expect(new EnvironmentTabs().tab).toBe("local")
	})

	it("right goes to Remote and left goes back to Local", () => {
		const tabs = new EnvironmentTabs()
		expect(tabs.handleSwitchKey(RIGHT, true)).toBe(true)
		expect(tabs.tab).toBe("remote")
		expect(tabs.handleSwitchKey(LEFT, true)).toBe(true)
		expect(tabs.tab).toBe("local")
	})

	it("a press toward the edge stays put instead of wrapping", () => {
		const tabs = new EnvironmentTabs()
		tabs.handleSwitchKey(LEFT, true)
		expect(tabs.tab).toBe("local")
		tabs.handleSwitchKey(RIGHT, true)
		tabs.handleSwitchKey(RIGHT, true)
		expect(tabs.tab).toBe("remote")
	})

	it("leaves the arrows alone when switching is not allowed (the search box has text)", () => {
		const tabs = new EnvironmentTabs()
		expect(tabs.handleSwitchKey(RIGHT, false)).toBe(false)
		expect(tabs.tab).toBe("local")
	})

	it("ignores every other key", () => {
		const tabs = new EnvironmentTabs()
		for (const key of ["a", "\r", UP, DOWN, "\t"]) expect(tabs.handleSwitchKey(key, true)).toBe(false)
	})

	it("starts the Remote list at the top each time the tab is entered", () => {
		const tabs = new EnvironmentTabs()
		tabs.switchTo("remote")
		tabs.handleRemoteNavigation(DOWN)
		tabs.handleRemoteNavigation(DOWN)
		expect(tabs.selected).toBe(2)
		tabs.switchTo("local")
		tabs.switchTo("remote")
		expect(tabs.selected).toBe(0)
	})

	it("moves through the remote sessions and stops at both ends", () => {
		const tabs = new EnvironmentTabs()
		tabs.switchTo("remote")
		const count = tabs.remoteSessions.length
		for (let i = 0; i < count + 3; i++) tabs.handleRemoteNavigation(DOWN)
		expect(tabs.selected).toBe(count - 1)
		for (let i = 0; i < count + 3; i++) tabs.handleRemoteNavigation(UP)
		expect(tabs.selected).toBe(0)
		expect(tabs.handleRemoteNavigation("x")).toBe(false)
	})

	it("lists remote sessions only for the workspaces the account has", () => {
		const tabs = new EnvironmentTabs()
		expect(new Set(tabs.remoteSessions.map((session) => session.workspaceName))).toEqual(
			new Set(["storefront-redesign", "billing-webhooks"]),
		)
		restore()
		restore = stubAccount("one")
		expect(new Set(new EnvironmentTabs().remoteSessions.map((session) => session.workspaceName))).toEqual(
			new Set(["storefront-redesign"]),
		)
		restore()
		restore = stubAccount("none")
		const empty = new EnvironmentTabs()
		expect(empty.remoteSessions).toEqual([])
		expect(empty.selectedRemoteSession()).toBeUndefined()
		expect(() => empty.handleRemoteNavigation(DOWN)).not.toThrow()
		vi.restoreAllMocks()
	})
})
