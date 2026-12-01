import { stripVTControlCharacters } from "node:util"
import { initTheme } from "@earendil-works/pi-coding-agent"
import { beforeAll, expect, it, vi } from "vitest"
import { testTheme } from "../__mocks__/theme.js"
import { menuItems, savedChange, settingsMenu } from "./menu.js"

beforeAll(() => {
	initTheme("default")
})

const saved = { enabled: true, limit: 8, settings: { questions: "agent", approvals: "me", wait: "2" } } as const

it("shows every setting in plain words with its saved value, approvals from the most careful choice", () => {
	expect(menuItems(saved).map(({ label, currentValue, values }) => ({ label, currentValue, values }))).toEqual([
		{ label: "Messages between sessions", currentValue: "On", values: ["On", "Off"] },
		{
			label: "Questions from requests",
			currentValue: "Agent decides",
			values: ["Agent decides", "Session that asked", "Me"],
		},
		{
			label: "Tool approvals",
			currentValue: "Me",
			values: ["Me", "Asking agent, its user for risky calls", "Asking agent alone"],
		},
		{ label: "Wait before asking here", currentValue: "2 min", values: ["1 min", "2 min", "5 min", "Never"] },
		{ label: "Messages in a row", currentValue: "8", values: ["4", "8", "16", "32", "No limit"] },
		{ label: "A2A endpoint", currentValue: "Off", values: ["Off", "On"] },
	])
	// While this session's endpoint is on, the row shows its address.
	expect(menuItems({ ...saved, a2a: "http://127.0.0.1:4100/" })[5].currentValue).toBe("http://127.0.0.1:4100/")
	// A limit set with /session-messages limit stays on offer among the presets.
	expect(menuItems({ ...saved, limit: 20 })[4].values).toEqual(["4", "8", "16", "20", "32", "No limit"])
	const uncapped = menuItems({ ...saved, limit: "off" })[4]
	expect([uncapped.currentValue, uncapped.values]).toEqual(["No limit", ["4", "8", "16", "32", "No limit"]])
	expect(uncapped.description).toContain(
		"With No limit, agents can keep messaging each other until you write in a session or press Esc.",
	)
	expect(menuItems({ ...saved, enabled: undefined })[0].currentValue).toBe("Not asked yet")
})

it("saves each row's new value under its own setting", () => {
	expect(savedChange("enabled", "Off")).toEqual({ enabled: false })
	expect(savedChange("questions", "Session that asked")).toEqual({ questions: "requester" })
	expect(savedChange("approvals", "Asking agent, its user for risky calls")).toEqual({ approvals: "agent" })
	expect(savedChange("approvals", "Asking agent alone")).toEqual({ approvals: "requester" })
	expect(savedChange("wait", "Never")).toEqual({ wait: "never" })
	expect(savedChange("limit", "16")).toEqual({ limit: 16 })
	expect(savedChange("limit", "No limit")).toEqual({ limit: "off" })
	expect(savedChange("a2a", "On")).toEqual({ a2a: true })
	expect(savedChange("a2a", "Off")).toEqual({ a2a: false })
})

it("shows a heading, saves a change as soon as it is made, and closes on Esc", () => {
	const save = vi.fn()
	const done = vi.fn()
	const menu = settingsMenu(saved, save, done, testTheme)
	expect(stripVTControlCharacters(menu.render(80).join("\n"))).toContain("Session messages")
	menu.handleInput?.("\x1b[B")
	menu.handleInput?.("\r")
	expect(save).toHaveBeenCalledWith({ questions: "requester" }, expect.any(Function))
	menu.handleInput?.("\x1b")
	expect(done).toHaveBeenCalled()
})
